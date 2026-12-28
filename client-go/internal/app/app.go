// Package app is the desktop window: a rail of chats and tasks, one read-only
// transcript, and a composer that turns into an approval card when a tool call
// is waiting. Every frame draws from the mirror of the bridge kept current by
// the events below; nothing here decides what the agent should do, it only
// shows and forwards.
package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"sort"
	"strconv"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// Config is what the window needs to find its bridge.
type Config struct {
	BaseURL string
	Token   string
}

// New builds the window state and starts the work that feeds it: a five-second
// reconcile and a staggered tail probe for the rail's relative times.
func New(cfg Config) *App {
	a := newApp(cfg)
	// The saved language and theme are the window's own, read once at startup so
	// the frames a test draws by hand stay independent of the owner's settings.
	a.prefs = loadPrefs()
	a.prefs.applyLang()
	a.sync.delivery = deliveryFor(a.prefs, time.Now)
	a.ui.railW = a.prefs.railWidth()
	for key, entry := range a.prefs.Seen {
		if convID, err := strconv.Atoi(key); err == nil {
			a.workspace.vm.seen[convID] = entry
		}
	}
	go a.reconcileLoop()
	go a.elapsedLoop()
	go a.tailLoop()
	return a
}

// newApp is New without the goroutines, for the frames a test draws by hand.
func newApp(cfg Config) *App {
	ctx, cancel := context.WithCancel(context.Background())
	a := &App{
		cfg: cfg,
		api: api.New(cfg.BaseURL, cfg.Token),
		ui: uiState{
			rev:         ui.NewSignal(0),
			railRev:     ui.NewSignal(0),
			threadRev:   ui.NewSignal(0),
			composerRev: ui.NewSignal(0),
			modalRev:    ui.NewSignal(0),
			overlayRev:  ui.NewSignal(0),
			railSig:     ui.NewSignal[float32](railWidth),
			countSig:    ui.NewSignal[float32](0),
			hoverChat:   ui.NewSignal(0),
			hoverTask:   ui.NewSignal(0),
			hoverMsg:    ui.NewSignal(""),
			railW:       railWidth,
		},
		sync: syncState{
			ctx:    ctx,
			cancel: cancel,
			inbox:  make(chan appEvent, 256),
		},
		workspace: workspaceState{
			threads:   map[int]*threadStore{},
			workspace: wsChat,
			vm: viewModel{
				tails:      map[int]time.Time{},
				unread:     map[int]bool{},
				seen:       map[int]int{},
				newFrom:    map[int]int{},
				folds:      map[string]bool{},
				groups:     map[string]bool{},
				longOpen:   map[any]bool{},
				projection: map[int]projectionCache{},
			},
		},
		composer: composerState{
			busy:      map[string]bool{},
			histIndex: -1,
		},
		panels: panelsState{
			modalSig: ui.NewSignal(false),
			detail:   taskDetailPanel{scroll: ui.NewScrollState()},
		},
	}
	a.sync.banner = a.showBanner
	return a
}

// Attach gives the app its window, so background work can ask for a repaint.
func (a *App) Attach(win *mygo.Window) { a.ui.win = win }

// Close stops every goroutine the app owns.
func (a *App) Close() {
	a.sync.cancel()
	if a.sync.watchCancel != nil {
		a.sync.watchCancel()
	}
}

func (a *App) invalidate() {
	if a.ui.rev == nil {
		return
	}
	// Signals are the UI thread's: Update runs the bump there, whether this is
	// called from a handler, a build, or a goroutine reading the bridge.
	if a.ui.win != nil {
		a.ui.win.Update(a.bump)
		return
	}
	// A test has no window to run on: the frame the test draws is what builds.
	a.ui.revDirty.Store(true)
}

// bump is one build's worth of change, on the UI thread.
func (a *App) bump() {
	if a.ui.building {
		a.ui.revDirty.Store(true)
		return
	}
	for _, sig := range a.regionSignals() {
		sig.Set(sig.Get() + 1)
	}
	if a.ui.win != nil {
		a.ui.win.Invalidate()
	}
}

// forceBuild builds whatever the state is now, and is how a test says so.
func (a *App) forceBuild() {
	if a.ui.rev == nil {
		return
	}
	a.ui.revDirty.Store(false)
	a.ui.rev.Set(a.ui.rev.Get() + 1)
	if a.ui.modalRev != nil {
		a.ui.modalRev.Set(a.ui.modalRev.Get() + 1)
	}
}

// setRailW is how the seam moves the rail: the number the preference saves and
// the signal the layout reads, kept in step.
func (a *App) setRailW(w float32) {
	a.ui.railW = w
	if a.ui.railSig != nil {
		a.ui.railSig.Set(w)
	}
}

// post hands one result to the frame goroutine. A full inbox means the window
// is not drawing at all, and dropping the event is the only thing left to do.
func (a *App) post(ev appEvent) {
	select {
	case a.sync.inbox <- ev:
	default:
	}
	// A build is what drains the inbox, so every event asks for one; without
	// this the window would only catch up on the next mouse move.
	a.invalidate()
}

// postThread is post for an event that only the transcript shows.
func (a *App) postThread(ev appEvent) {
	select {
	case a.sync.inbox <- ev:
	default:
	}
	a.invalidateThread()
}

// postRail is post for an event that only the rail shows: a tail probe must not
// rebuild an open model picker or the composer.
func (a *App) postRail(ev appEvent) {
	select {
	case a.sync.inbox <- ev:
	default:
	}
	a.invalidateRail()
}

// postBackground is post for periodic background work. It keeps an open modal
// region intact so a tick cannot flicker the dialog the reader is using.
func (a *App) postBackground(ev appEvent) {
	select {
	case a.sync.inbox <- ev:
	default:
	}
	a.invalidateBackground()
}

func (a *App) surfaceSnapshot() []protocol.Surface {
	a.sync.mu.RLock()
	defer a.sync.mu.RUnlock()
	out := make([]protocol.Surface, len(a.sync.surfaces))
	copy(out, a.sync.surfaces)
	return out
}

func (a *App) setSurfaces(surfaces []protocol.Surface) {
	a.sync.mu.Lock()
	a.sync.surfaces = surfaces
	a.sync.mu.Unlock()
}

// drain applies everything that arrived since the last frame.
func (a *App) drain() {
	for {
		select {
		case ev := <-a.sync.inbox:
			a.apply(ev)
		default:
			return
		}
	}
}

func (a *App) apply(ev appEvent) {
	ev.apply(a)
	a.sync.isRunning.Store(a.running())
}

// remember writes the read mark of a chat to disk, on the way out of it: the map
// is touched on every frame, and a write per frame is a write per keystroke.
func (a *App) remember(convID int) {
	if convID == 0 || a.workspace.vm.seen[convID] == 0 {
		return
	}
	key := strconv.Itoa(convID)
	if a.prefs.Seen == nil {
		a.prefs.Seen = map[string]int{}
	}
	if a.workspace.vm.seen[convID] <= a.prefs.Seen[key] {
		return
	}
	a.prefs.Seen[key] = a.workspace.vm.seen[convID]
	savePrefs(a.prefs)
}

// noteSeen records that the user has had this entry on screen. Only the open
// chat counts: the rest is what the line in the transcript is about.
func (a *App) noteSeen(convID, entry int) {
	if convID != a.workspace.active || entry <= a.workspace.vm.seen[convID] {
		return
	}
	a.workspace.vm.seen[convID] = entry
}

// thread is the store for one chat, created on first use.
func (a *App) thread(convID int) *threadStore {
	if th, ok := a.workspace.threads[convID]; ok {
		return th
	}
	th := &threadStore{convID: convID, rev: map[int]uint64{}}
	a.workspace.threads[convID] = th
	return th
}

func (th *threadStore) upsert(entry protocol.Entry) {
	i := sort.Search(len(th.entries), func(i int) bool { return th.entries[i].ID >= entry.ID })
	if i < len(th.entries) && th.entries[i].ID == entry.ID {
		th.entries[i] = entry
		return
	}
	th.entries = append(th.entries, protocol.Entry{})
	copy(th.entries[i+1:], th.entries[i:])
	th.entries[i] = entry
}

// selectConversation opens a chat: its page, its live socket, and no unread.
func (a *App) selectConversation(convID int) {
	if convID == 0 {
		return
	}
	if convID == a.workspace.active {
		a.openChatWorkspace()
		return
	}
	a.openChatWorkspace()
	a.remember(a.workspace.active)
	// The draft belongs to the chat being left, so it is filed before the
	// window starts pointing at the one being opened.
	a.prefs.setDraft(a.workspace.active, a.composer.draft)
	a.workspace.active = convID
	a.composer.draft, a.composer.draftImage = a.prefs.draftAt(convID), nil
	savePrefs(a.prefs)
	a.resetConversationState(convID)
	a.sync.stamp++
	if a.sync.watchConv != convID {
		a.watch(convID)
	}
	if th, ok := a.workspace.threads[convID]; !ok || !th.loaded {
		a.loadThread(convID)
	}
	if a.panels.inspectorOpen && a.panels.inspectorTab == inspectorMemory {
		a.loadMemory()
	}
	if a.panels.inspectorOpen && a.panels.inspectorTab == inspectorChanges {
		a.refreshChanges()
	}
	a.sync.isRunning.Store(a.running())
	a.invalidate()
}

// resetConversationState resets every conversation-scoped field on a chat
// switch: flow polling/navigation, panels, mention/memory inputs, read cursor,
// composer history/focus, and collaborator jump state. Keeping this in one
// place makes leaks between chats a reviewable change rather than a hunt.
func (a *App) resetConversationState(convID int) {
	a.panels.flow.open = false
	a.sync.flowActive.Store(false)
	a.stopFlowPolling()
	a.panels.flow.seq++
	if !a.workspace.agentJump {
		a.workspace.agentReturn = 0
		a.workspace.agentLabel = ""
	}
	a.workspace.vm.newFrom[convID] = a.workspace.vm.seen[convID]
	a.revealChatSection(convID)
	a.workspace.vm.unread[convID] = false
	delete(a.workspace.vm.unread, convID)
	a.workspace.ledgerOpen = false
	a.workspace.handoffOpen = false
	a.workspace.resetOpen = false
	a.workspace.resetNote = ""
	a.workspace.agentsOpen = false
	a.panels.changes.resetForConversation(convID)
	a.resetRepoFilesForConversation(convID)
	a.composer.mention.reset()
	a.panels.mem.resetForConversation(convID)
	a.composer.histIndex = len(a.composer.history)
	a.workspace.vm.followEnd = true
	a.composer.focusComposer = true
}

// activeConv is the chat on screen.
func (a *App) activeConv() (protocol.Surface, bool) {
	for _, s := range a.surfaceSnapshot() {
		if s.ConversationID == a.workspace.active {
			return s, true
		}
	}
	return protocol.Surface{}, false
}

// surfaceOf is the chat row for a conversation, so a link can check the chat it
// points at still exists before offering to open it.
func (a *App) surfaceOf(convID int) *protocol.Surface {
	for _, s := range a.surfaceSnapshot() {
		if s.ConversationID == convID {
			found := s
			return &found
		}
	}
	return nil
}

// running reports whether the active chat has a turn in flight.
func (a *App) running() bool {
	th, ok := a.workspace.threads[a.workspace.active]
	if !ok {
		return false
	}
	run := th.live.Run
	return len(run) > 0 && string(run) != "null"
}

// runSoFar is how long the turn on screen has been going, taken from the task
// it runs on: the harness stamps startedAt when it takes the work, so this
// survives opening the chat mid-turn and reloading the window.
func (a *App) runSoFar() (time.Duration, bool) {
	th, ok := a.workspace.threads[a.workspace.active]
	if !ok || len(th.live.Run) == 0 {
		return 0, false
	}
	var run struct {
		TaskID int `json:"taskId"`
	}
	if json.Unmarshal(th.live.Run, &run) != nil || run.TaskID == 0 {
		return 0, false
	}
	for _, task := range a.workspace.tasks {
		if task.ID == run.TaskID && task.StartedAt > 0 {
			return a.workspace.now.Sub(unixTime(task.StartedAt)), true
		}
	}
	return 0, false
}

func (a *App) View() {
	a.drain()
	ui.DynamicOn(func() int { return a.ui.rev.Get() }, func(int) {
		a.ui.building = true
		defer func() {
			a.ui.building = false
			if a.ui.revDirty.Load() {
				a.ui.revDirty.Store(false)
				a.invalidate()
			}
		}()
		// What the widgets wrote back. The lists remember where they stood
		// inside their own regions, so a rebuild of one leaves the other alone.
		a.syncBinds()
		// The colors a build bakes into its styles are the ones the window had
		// then, so a window following the system's appearance asks for a build
		// when the system turns it over to dark or back.
		ui.Effect(func() {
			dark := ui.Current().Theme().Dark
			if a.ui.builtDarkSet && dark != a.ui.builtDark {
				a.invalidate()
			}
			a.ui.builtDark, a.ui.builtDarkSet = dark, true
		})
		c := ui.Current()
		a.fitWindowToDrawer()
		// The menus the rail opens — the row's ⋯ and the others — are drawn by the
		// window rather than by the system, so their items take the theme's type and
		// colors instead of macOS's.
		c.SetMenuPresentation(ui.PopoverMenus)
		a.drain()
		a.workspace.now = time.Now()
		a.ui.dark = a.prefs.dark(c.Theme().Dark)
		t := theme.Use(a.ui.dark)
		// ⌘K is the way in: the window has more verbs than fit on a rail, and a
		// reader who knows the name of a chat should not have to hunt for it.
		ui.Shortcut(ui.Super, ui.KeyK, a.openPalette)
		ui.Shortcut(ui.Super|ui.Shift, ui.KeyE, a.exportMarkdown)
		ui.Shortcut(ui.Super, ui.KeyJ, a.scrollToLatest)
		ui.Shortcut(ui.Super, ui.KeyF, a.ToggleFind)
		// One key per drawer, on shift so they cannot be typed into a message by
		// accident: the drawers are places to go, not characters.
		ui.Shortcut(ui.Super|ui.Shift, ui.KeyM, a.toggleMemory)
		ui.Shortcut(ui.Super|ui.Shift, ui.KeyC, a.toggleChanges)
		ui.Shortcut(ui.Super, ui.KeyBackslash, a.toggleRailCollapsed)
		ui.Shortcut(ui.Super|ui.Shift, ui.KeySlash, a.toggleCheatsheet)
		a.shell(t)
		// Dialogs and the floating drawer are the window's layer over the
		// chat: they build on their own count, so a streaming frame does not
		// rebuild a sheet that is open over it.
		a.region(a.ui.modalRev, func() {
			a.paletteDialog(t)
			a.modelDialog(t)
			a.cheatsheetDialog(t)
			a.renameDialog(t)
			a.newChatDialog(t)
			a.settingsDialog(t)
			a.taskDetailDialog(t)
			a.zoomDialog(t)
			a.usageDialog(t)
			a.projectsDialog(t)
		})
	})
}

func attachmentImages(images []imageRef) []api.Image {
	out := make([]api.Image, 0, len(images))
	for _, img := range images {
		out = append(out, api.Image{
			Data:     base64.StdEncoding.EncodeToString(img.data),
			MimeType: img.mime,
		})
	}
	return out
}

// NewChat, AttachImages and RestartAgent are the menu's verbs; they run the
