package app

import (
	"context"
	"encoding/json"
	"errors"
	"hash/fnv"
	"reflect"
	"strconv"
	"sync"
	"time"

	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

type snapshotResult struct {
	state       *protocol.State
	tasks       []protocol.Task
	pending     []protocol.PendingApproval
	activeTools []protocol.ActiveTool
	outbox      *protocol.Outbox
	queued      map[int]int
	running     map[int]bool
	ok          bool
	tasksOK     bool
	pendingOK   bool
	toolsOK     bool
	outboxOK    bool
	err         error
}

type pageResult struct {
	convID  int
	entries []protocol.Entry
	// model and thinking belong to the chat, not the window: the picker in the
	// composer draws them, and this page is where the bridge states them.
	model          *protocol.ModelRef
	thinking       string
	usage          *protocol.Usage
	hasMore        bool
	pendingClarify *protocol.PendingClarify
	pendingPages   []protocol.PendingPage
	ledger         *protocol.Ledger
	handoff        *protocol.Handoff
	agents         []protocol.Agent
	doneClaim      *protocol.DoneClaim
	err            error
}

type frameResult struct {
	convID int
	frame  protocol.Frame
}

type tailResult struct {
	convID int
	at     time.Time
}

// reconcileLoop checks every 5s while active or disconnected, and backs off to
// 15s when idle with a healthy WebSocket so quiet windows stop hammering the bridge.
func (a *App) reconcileLoop() {
	a.requestRefresh()
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	idleTicks := 0
	for {
		select {
		case <-a.sync.ctx.Done():
			return
		case <-ticker.C:
			active := a.sync.isRunning.Load() || a.sync.flowActive.Load()
			if !active {
				idleTicks++
				if idleTicks%3 != 0 {
					continue
				}
			} else {
				idleTicks = 0
			}
			a.requestRefresh()
		}
	}
}

// elapsedLoop is the one-second heartbeat behind the running turn's clock: a
// five-second refresh is fine for the rail, but a stopwatch that jumps by fives
// is not a stopwatch.
func (a *App) elapsedLoop() {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-a.sync.ctx.Done():
			return
		case <-ticker.C:
			// Only the frame goroutine writes these flags, so these loads are race-free.
			if a.sync.isRunning.Load() || a.sync.flowActive.Load() {
				a.invalidateBackground()
			}
		}
	}
}

// requestRefresh reads the bridge snapshot in one round-trip, falling back to
// the six legacy endpoints when connected to an older bridge or minimal mock server.
func (a *App) requestRefresh() {
	if !a.sync.refreshBusy.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer a.sync.refreshBusy.Store(false)
		ctx, cancel := context.WithTimeout(a.sync.ctx, 8*time.Second)
		defer cancel()
		result := &snapshotResult{}
		parseHealth := func(health *protocol.Health) {
			queued := make(map[int]int, len(health.Queued))
			for id, count := range health.Queued {
				if conversation, err := strconv.Atoi(id); err == nil && conversation > 0 {
					queued[conversation] = count
				}
			}
			result.queued = queued
			running := make(map[int]bool, len(health.RunningNow))
			for id, on := range health.RunningNow {
				if conversation, err := strconv.Atoi(id); err == nil && conversation > 0 && on {
					running[conversation] = true
				}
			}
			result.running = running
		}
		snap, err := a.api.Snapshot(ctx)
		if err == nil && snap != nil && snap.State != nil {
			result.state, result.ok = snap.State, true
			result.tasks, result.tasksOK = snap.Tasks, true
			result.pending, result.pendingOK = snap.Approvals, true
			result.activeTools, result.toolsOK = snap.ActiveTools, true
			if snap.Health != nil {
				parseHealth(snap.Health)
			}
			if snap.Outbox != nil {
				result.outbox, result.outboxOK = snap.Outbox, true
			}
			a.postBackground(snapshotEvent{snapshot: result})
			return
		}
		var se *api.StatusError
		if err != nil && (!errors.As(err, &se) || se.Code != 404) {
			result.err = err
			a.postBackground(snapshotEvent{snapshot: result})
			return
		}
		var wg sync.WaitGroup
		wg.Add(6)
		go func() {
			defer wg.Done()
			state, err := a.api.State(ctx)
			if err != nil {
				result.err = err
				return
			}
			result.state, result.ok = state, true
		}()
		go func() {
			defer wg.Done()
			tools, err := a.api.ActiveTools(ctx)
			if err == nil {
				result.activeTools, result.toolsOK = tools, true
			}
		}()
		go func() {
			defer wg.Done()
			tasks, err := a.api.Tasks(ctx)
			if err == nil {
				result.tasks, result.tasksOK = tasks, true
			}
		}()
		go func() {
			defer wg.Done()
			pending, err := a.api.Approvals(ctx)
			if err == nil {
				result.pending, result.pendingOK = pending, true
			}
		}()
		go func() {
			defer wg.Done()
			health, err := a.api.Health(ctx)
			if err == nil {
				parseHealth(health)
			}
		}()
		go func() {
			defer wg.Done()
			outbox, err := a.api.Outbox(ctx)
			if err == nil {
				result.outbox, result.outboxOK = outbox, true
			}
		}()
		wg.Wait()
		a.postBackground(snapshotEvent{snapshot: result})
	}()
}

// tailLoop re-probes every chat's newest entry once a minute, so the rail's
// relative times stay true as the window sits open.
func (a *App) tailLoop() {
	ticker := time.NewTicker(60 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-a.sync.ctx.Done():
			return
		case <-ticker.C:
			// The prober reads the view-model, so it is asked for on the frame
			// goroutine rather than run from this one.
			a.postBackground(probeTailsEvent{})
		}
	}
}

// probeTails reads the newest entry of every chat without a known time yet, or
// of all of them, one request every 150ms.
func (a *App) probeTails() {
	if !a.sync.tailBusy.CompareAndSwap(false, true) {
		return
	}
	// Snapshot on the frame goroutine before starting the worker: reading these maps
	// from the worker raced with frame-goroutine writes.
	known := a.tailTimes()
	var pending []protocol.Surface
	for _, s := range a.surfaceSnapshot() {
		if _, ok := known[s.ConversationID]; !ok {
			pending = append(pending, s)
		}
	}
	go func() {
		defer a.sync.tailBusy.Store(false)
		// A window that has never run holds no times at all, and the rail sorts
		// by them: probing one chat every 150ms means a hundred chats take a
		// quarter of a minute to settle, with rows hopping under the cursor the
		// whole way. Six at a time lands the same set in about a second.
		work := make(chan protocol.Surface)
		var wg sync.WaitGroup
		for range tailProbes {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for s := range work {
					ctx, cancel := context.WithTimeout(a.sync.ctx, 4*time.Second)
					page, err := a.api.ConversationTail(ctx, s.ConversationID)
					cancel()
					if err == nil {
						a.postRail(tailEvent{tail: &tailResult{convID: s.ConversationID, at: newestTime(page.Entries)}})
					}
				}
			}()
		}
		for _, s := range pending {
			select {
			case <-a.sync.ctx.Done():
			case work <- s:
			}
		}
		close(work)
		wg.Wait()
	}()
}

// tailProbes is how many chats' newest times are asked for at once.
const tailProbes = 6

// tailTimes is a snapshot of which chats already have a time, taken on the
// frame goroutine so the prober does not read the view-model.
type tailMap map[int]struct{}

func (a *App) tailTimes() tailMap {
	out := tailMap{}
	for _, s := range a.surfaceSnapshot() {
		if at, ok := a.workspace.vm.tails[s.ConversationID]; ok && !at.IsZero() {
			out[s.ConversationID] = struct{}{}
		}
	}
	return out
}

// loadThread reads one chat's newest page; the watch follows it.
// One read per chat is in flight at a time; a request that arrives meanwhile is
// folded into a single reload once the reply lands.
func (a *App) loadThread(convID int) {
	if convID == 0 {
		return
	}
	th := a.thread(convID)
	if th.pageLoading {
		th.pageQueued = true
		return
	}
	th.pageLoading = true
	th.pageQueued = false
	th.pageAt = time.Now()
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		conversation, err := a.api.Conversation(ctx, convID)
		result := &pageResult{convID: convID, err: err}
		if err == nil {
			result.entries = conversation.Entries
			result.model = conversation.Model
			result.thinking = conversation.ThinkingLevel
			result.usage = conversation.Usage
			result.hasMore = conversation.HasMore
			result.pendingClarify = conversation.PendingClarify
			result.pendingPages = conversation.PendingPages
			result.ledger = conversation.Ledger
			result.handoff = conversation.Handoff
			result.agents = conversation.Agents
			result.doneClaim = conversation.DoneClaim
		}
		a.post(threadEvent{page: result})
	}()
}

// threadRefreshGap is the shortest interval between frame-triggered page reads,
// so a burst of streaming frames collapses into one reload.
const threadRefreshGap = 400 * time.Millisecond

// refreshThread asks for the page after a frame says kernel state moved. It is
// queued behind an in-flight read and throttled per chat.
func (a *App) refreshThread(convID int) {
	if convID == 0 {
		return
	}
	th := a.thread(convID)
	if th.pageLoading {
		th.pageQueued = true
		return
	}
	if !th.pageAt.IsZero() {
		if wait := threadRefreshGap - time.Since(th.pageAt); wait > 0 {
			if th.pageTimer {
				return
			}
			th.pageTimer = true
			go func() {
				select {
				case <-a.sync.ctx.Done():
					return
				case <-time.After(wait):
				}
				a.post(threadRefreshEvent{convID: convID})
			}()
			return
		}
	}
	a.loadThread(convID)
}

// watch keeps the active chat live until it is replaced or the app closes.
func (a *App) watch(convID int) {
	if a.sync.watchCancel != nil {
		a.sync.watchCancel()
		a.sync.watchCancel = nil
	}
	a.sync.watchConv = convID
	a.sync.wsLive = false
	if convID == 0 {
		return
	}
	ctx, cancel := context.WithCancel(a.sync.ctx)
	a.sync.watchCancel = cancel
	frames := a.api.WatchStatus(ctx, convID, func() { a.post(watchDownEvent{convID: convID}) })
	go func() {
		for frame := range frames {
			// A frame changes the transcript and nothing else: it rebuilds
			// that region, not the rail and not the field being typed in.
			a.postThread(frameEvent{frame: &frameResult{convID: convID, frame: frame}})
		}
		a.post(watchDownEvent{convID: convID})
	}()
}

func (a *App) applySnapshot(result *snapshotResult) {
	if result.ok {
		a.sync.online = true
		a.setSurfaces(result.state.Surfaces)
		a.sync.stamp++
	} else {
		a.sync.online = false
	}
	if result.tasksOK {
		a.workspace.tasks = result.tasks
		a.sync.stamp++
		if a.workspace.workspace == wsTasks {
			a.ensureMissionSelection()
		}
	}
	if result.pendingOK {
		a.workspace.pending = result.pending
		a.sync.stamp++
	}
	if result.toolsOK {
		a.workspace.activeTools = result.activeTools
		a.sync.stamp++
	}
	if result.outboxOK {
		a.sync.outbox = result.outbox
		if a.sync.outbox == nil || len(a.sync.outbox.Dead) == 0 {
			a.sync.outboxOpen = false
		}
		a.sync.stamp++
	}
	if result.queued != nil {
		a.sync.queued = result.queued
		a.sync.stamp++
	}
	if result.running != nil {
		a.sync.runningConvs = result.running
		a.sync.stamp++
	}

	// Banners read the whole snapshot, so they come after every part of it is
	// in: a chat whose turn ended is only knowable against both the task list
	// and the surfaces that name it.
	for _, al := range a.sync.notes.observe(a.surfaceSnapshot(), a.workspace.tasks, a.workspace.pending, a.watchingChat) {
		if !a.sync.delivery.spend(al, a.sync.delivery.at()) {
			continue
		}
		a.sync.banner(al)
	}

	if result.ok {
		// The first snapshot names the chats; without this the rail would wait
		// a minute for its times.
		a.probeTails()
	}
	if a.workspace.active == 0 && a.sync.online {
		if surfaces := a.surfaceSnapshot(); len(surfaces) > 0 {
			a.selectConversation(surfaces[0].ConversationID)
		}
	}
	if a.workspace.active != 0 && !a.sync.wsLive {
		// The socket is not carrying this chat, so the five-second tick is the
		// only source of new entries and it reloads the page.
		a.loadThread(a.workspace.active)
	}
}

func (a *App) applyPage(result *pageResult) {
	th := a.thread(result.convID)
	th.pageLoading = false
	if th.pageQueued {
		th.pageQueued = false
		a.loadThread(result.convID)
	}
	if result.convID != a.workspace.active {
		return
	}
	if result.err != nil {
		th.failed = true
		return
	}
	th.failed = false
	first := !th.loaded || len(th.entries) == 0
	th.loaded = true
	th.model = result.model
	th.thinking = result.thinking
	th.usage = result.usage
	th.pendingClarify = result.pendingClarify
	th.pendingPages = result.pendingPages
	th.ledger = result.ledger
	th.handoff = result.handoff
	th.agents = result.agents
	th.doneClaim = result.doneClaim
	// A one-time page's value belongs to that page only: keep it in memory and
	// drop it as soon as the page is gone or replaced.
	if len(th.pendingPages) > 0 {
		if th.pendingPages[0].Token != a.composer.secretToken {
			a.composer.secretInput = ""
			a.composer.secretToken = th.pendingPages[0].Token
		}
	} else if a.composer.secretToken != "" {
		a.composer.secretInput = ""
		a.composer.secretToken = ""
	}
	// Merge rather than replace: a reload after reconnect must not drop older pages
	// the reader already loaded.
	for _, entry := range result.entries {
		th.rev[entry.ID] = fingerprint(entry)
		th.upsert(entry)
		a.noteSeen(result.convID, entry.ID)
	}
	if first {
		th.hasMore = result.hasMore
		th.prefetched = 0
		// The reader is at the newest page, most likely reading it: the page behind
		// is fetched now rather than the moment they reach for it.
		a.prefetchOlder(result.convID)
	}
	th.version++
}

// applyFrame merges the socket's window into the page already held. It never
// replaces the list: the bridge's window is shorter than the page, so a
// wholesale swap would walk the transcript back.
func (a *App) applyFrame(result *frameResult) {
	if result.convID != a.workspace.active {
		return
	}
	wasLive := a.sync.wsLive
	th := a.thread(result.convID)
	a.sync.wsLive = true
	if !wasLive {
		// Reconnected: the socket window only carries the tail; reload the page to fill
		// entries missed while the socket was down.
		a.loadThread(result.convID)
	}
	if result.frame.Value == nil {
		return
	}
	prevRunning := string(th.live.Run)
	entriesChanged := false
	changed := false
	for _, entry := range result.frame.Value.Entries {
		stamp := fingerprint(entry)
		if prev, seen := th.rev[entry.ID]; seen && prev == stamp {
			continue
		}
		th.rev[entry.ID] = stamp
		th.upsert(entry)
		a.noteSeen(result.convID, entry.ID)
		entriesChanged = true
		changed = true
	}
	if result.frame.Value.Docs != nil {
		live := result.frame.Value.Docs["pi.live"]
		inbox := result.frame.Value.Docs["pi.inbox"].Items
		// A frame repeating the same live docs must not bump the version: the
		// bridge sends the docs map on every value frame, changed or not.
		if !reflect.DeepEqual(live, th.live) || !reflect.DeepEqual(inbox, th.inbox) {
			th.live = live
			th.inbox = inbox
			changed = true
		}
	}
	if changed {
		th.version++
	}
	// Kernel state (clarify card, page prompt, ledger, collaborators, verdict)
	// lives on the conversation page, not in the streamed entries: a new entry
	// or a running/idle flip means the page must be re-read while the socket is
	// still healthy.
	runningChanged := string(th.live.Run) != prevRunning
	if (entriesChanged || runningChanged) && wasLive {
		a.refreshThread(result.convID)
	}
}

func (a *App) applyTail(result *tailResult) {
	if result.at.IsZero() {
		return
	}
	prev := a.workspace.vm.tails[result.convID]
	if !prev.IsZero() && result.at.After(prev) && result.convID != a.workspace.active {
		// Activity grew in a chat the user is not looking at. The probe is the
		// only witness, so this flag is a heuristic and does not survive a
		// restart — P0 takes that.
		a.workspace.vm.unread[result.convID] = true
	}
	if prev.IsZero() || result.at.After(prev) {
		a.workspace.vm.tails[result.convID] = result.at
		a.sync.stamp++
	}
}

// fingerprint of an entry, for deciding whether a frame carried a new version.
func fingerprint(entry protocol.Entry) uint64 {
	h := fnv.New64a()
	h.Write([]byte(entry.Kind))
	h.Write(entry.Model)
	h.Write(entry.Data)
	return h.Sum64()
}

func newestTime(entries []protocol.Entry) time.Time {
	var newest time.Time
	for _, entry := range entries {
		for _, msg := range messagesOf(entry) {
			if at := unixTime(msg.Timestamp); at.After(newest) {
				newest = at
			}
		}
	}
	return newest
}

func messagesOf(entry protocol.Entry) []modelMessage {
	if len(entry.Model) == 0 {
		return nil
	}
	var messages []modelMessage
	if err := json.Unmarshal(entry.Model, &messages); err != nil {
		return nil
	}
	return messages
}

// prefetchPages is how far ahead of the reader a chat is read: three pages of
// 120 is a few screens of scrolling, without fetching a year of history nobody
// scrolls to.
const prefetchPages = 2

// olderResult is one page read backwards from the oldest entry on screen.
type olderResult struct {
	convID   int
	entries  []protocol.Entry
	hasMore  bool
	prefetch bool
	err      error
}

// loadOlder reads the page before the oldest entry on screen. The bridge pages
// backwards by entry id, so a chat longer than one page is read whole by
// walking up rather than by asking for everything at once.
func (a *App) loadOlder(convID int) {
	a.readOlder(convID, false)
}

// prefetchOlder reads the page behind the newest one once per chat, while the
// reader is still at the bottom. It draws nothing and waits for nobody; its
// only job is that walking up does not pause.
func (a *App) prefetchOlder(convID int) {
	th := a.workspace.threads[convID]
	if th == nil || th.prefetched >= prefetchPages || !th.hasMore || th.loadingOlder {
		return
	}
	th.prefetched++
	a.readOlder(convID, true)
}

func (a *App) readOlder(convID int, prefetch bool) {
	th := a.workspace.threads[convID]
	if th == nil || !th.hasMore || th.loadingOlder || len(th.entries) == 0 {
		return
	}
	oldest := th.entries[0].ID
	for _, entry := range th.entries {
		if entry.ID < oldest {
			oldest = entry.ID
		}
	}
	th.loadingOlder = true
	th.prefetching = prefetch
	if !prefetch {
		a.invalidate()
	}
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 20*time.Second)
		defer cancel()
		page, err := a.api.ConversationBefore(ctx, convID, oldest)
		result := &olderResult{convID: convID, err: err, prefetch: prefetch}
		if err == nil {
			result.entries = page.Entries
			result.hasMore = page.HasMore
		}
		a.post(olderEvent{older: result})
	}()
}

// applyOlder prepends the page read backwards, keeping the entries already on
// screen: a page overlaps nothing by the bridge's contract, but the check is
// cheap and a duplicate would double a message.
func (a *App) applyOlder(result *olderResult) {
	if result == nil {
		return
	}
	th := a.workspace.threads[result.convID]
	if th == nil {
		return
	}
	th.loadingOlder = false
	th.prefetching = false
	if result.err != nil {
		// A prefetch that fails is not news: the reader has not asked for that
		// page yet, and walking up will try again.
		if !result.prefetch {
			a.composer.notice = i18n.T("loadOlderFailed") + " · " + result.err.Error()
			a.composer.noticeOK = false
		}
		a.invalidate()
		return
	}
	for _, entry := range result.entries {
		stamp := fingerprint(entry)
		if prev, seen := th.rev[entry.ID]; seen && prev == stamp {
			continue
		}
		th.rev[entry.ID] = stamp
		th.upsert(entry)
	}
	th.hasMore = result.hasMore
	th.version++
	a.invalidate()
	// One page ahead is not enough for a chat read over a while: the next one
	// is already on its way by the time the reader reaches this page's top.
	if result.prefetch && th.hasMore {
		a.prefetchOlder(result.convID)
	}
}
