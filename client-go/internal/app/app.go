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
	"sync"
	"sync/atomic"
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

// App holds the mirror of the bridge and the view-model that hangs off it.
//
// Everything is mutated on the frame goroutine: background work posts events to
// inbox and View drains them before drawing. That is the whole synchronization
// story — no frame ever sees a half-applied page. The one exception is the
// surface list, which the tail prober reads under mu, because probing every
// chat is too much work to hand back to the frame.

type App struct {
	binds map[any]any
	// rev counts the changes the view is built for: mygo 1.0 builds a view
	// once, so a change that has to show bumps the count and the body is built
	// again. building is true while it is, so state a build sets does not set
	// it off from inside.
	rev        *ui.Signal[int]
	revDirty   atomic.Bool
	isRunning  atomic.Bool
	flowActive atomic.Bool
	building   bool
	// builtDark is the appearance the last build baked into its styles, so a
	// change of the system's appearance is what asks for the next one.
	builtDark    bool
	builtDarkSet bool
	// Each part of the window builds on its own count, so a frame of a running
	// turn rebuilds the transcript and leaves the rail, the composer and the
	// menus holding the elements they have. invalidate() bumps them all.
	railRev     *ui.Signal[int]
	threadRev   *ui.Signal[int]
	composerRev *ui.Signal[int]
	modalRev    *ui.Signal[int]
	overlayRev  *ui.Signal[int]
	// railSig and countSig are where the two dragged widths live: a pointer
	// drag writes them and the layout follows frame by frame, without a build
	// per move. The plain floats beside them are what gets saved.
	railSig  *ui.Signal[float32]
	countSig *ui.Signal[float32]
	// hoverChat, hoverTask and hoverMsg are what the pointer is over right now
	// — the ⋯ of a row, the bar under a message. They are signals, so what they
	// show is rebuilt without a build of the whole view: a menu closing under
	// the pointer because the pointer crossed a row is not a thing to ship.
	hoverChat *ui.Signal[int]
	hoverTask *ui.Signal[int]
	hoverMsg  *ui.Signal[string]
	// seamX is where the pointer held the seam last, so a move knows its step
	menus map[string]*ui.Signal[bool]
	tips  map[string]*ui.Signal[bool]
	seamX float32
	// anchorRail and anchorThread are where the two lists stood when the last
	// build began: a build makes new elements, and a list that is new starts at
	// its top, so where the reader was is put back afterwards.
	anchorRail   int
	anchorThread int
	railAtEnd    bool
	threadAtEnd  bool
	cfg          Config
	api          *api.Client
	win          *mygo.Window
	// windowGrew is the width this app has added to the window for the open
	// drawer, so closing it gives back exactly that and no more.
	windowGrew float32
	// drawerOverlay is true when the window could not grow for the open drawer:
	// the drawer then floats above the chat instead of narrowing it.
	drawerOverlay bool

	ctx    context.Context
	cancel context.CancelFunc
	inbox  chan appEvent

	mu       sync.RWMutex
	surfaces []protocol.Surface

	tasks       []protocol.Task
	pending     []protocol.PendingApproval
	activeTools []protocol.ActiveTool
	// secretInput belongs to the one pending secure page (secretToken); it is
	// never written to prefs, draft or logs.
	secretInput string
	secretToken string
	// memoryInputs are the quick-add fields per memory scope tab.
	memoryInputs [3]string
	memoryBusy   bool
	// ledgerOpen folds the task ledger bar, and handoffOpen its note block.
	ledgerOpen  bool
	handoffOpen bool
	resetOpen   bool
	resetNote   string
	// agentsOpen shows the collaborator panel, and agentReturn remembers the
	// main conversation while viewing one collaborator's transcript.
	agentsOpen  bool
	agentReturn int
	agentJump   bool
	// agentLabel names the collaborator whose chat is open, for the header.
	agentLabel string
	// queued is the bridge's queue split by conversation: the rail badges the
	// chat a waiting message sits behind.
	queued map[int]int
	// runningConvs is the chats with a turn in flight, from the bridge's
	// health: the rail marks them so a chat that is working does not look
	// idle.
	runningConvs map[int]bool
	online       bool
	// stamp changes whenever the rail's inputs change, so railRows can be cached.
	stamp uint64

	active  int
	threads map[int]*threadStore

	// md is the transcript's Markdown options, rebuilt only when the theme's
	// colours change: markdown.View throws its state away when the pointer does.
	md mdCache

	// modal is the one dialog currently above the chat; drawer is the one
	// right-hand panel. Both are enums so opening one closes the previous one
	// by construction instead of by every toggle remembering its siblings.
	modal         modalKind
	drawer        drawerKind
	inspectorOpen bool
	inspectorTab  inspectorTabKind
	// modalSig is the visibility signal Dialog widgets bind to; syncBinds
	// reflects a dialog's own dismissal back into modal.
	modalSig *ui.Signal[bool]

	// prefs is what the window keeps between launches: language and theme, which
	// have no dialog of their own.
	prefs prefs
	// notes is what the last snapshot said about the chats nobody is looking at.
	// It only exists to tell a finished turn from one that finished long ago.
	notes notifier
	// zoom is the picture opened from a message, if one is open over the window.
	zoom zoomState
	// delivery is when and how often an alert may interrupt: quiet hours, and a
	// ceiling on finished turns a day.
	delivery delivery
	// banner is where an alert goes. The window hands it to the system; tests
	// keep it, because whether a banner is right is a question about snapshots,
	// not about Notification Center.
	banner func(alert)
	// dark is the theme the last frame drew with, so a toggle flips what is on
	// screen rather than what macOS says.
	dark bool
	// railW is the rail's width now, which the saved preference seeds and the
	// edge drags; dragging is true while the pointer holds it.
	railW    float32
	dragging bool
	// railSearch is true while the rail's search field is open: Beautiful UI's
	// sidebar keeps it folded behind its icon until it is asked for, so the chat
	// list has the width when nobody is typing.
	railSearch bool
	// railCollapsed folds the rail to its icons. railWide is the width it had
	// before, so expanding puts it back rather than back to the default.
	railCollapsed bool
	railWide      float32

	// watch is the live subscription for the active chat.
	watchCancel context.CancelFunc
	watchConv   int
	wsLive      bool
	refreshBusy atomic.Bool
	tailBusy    atomic.Bool

	workspace     workspaceKind
	missionTaskID int
	missionTab    int
	rail          railSection
	filter        string
	// taskFilter narrows the task tab to one state; empty means all three.
	taskFilter string
	now        time.Time
	vm         viewModel
	// focusComposer asks the next frame to put the cursor in the composer.
	focusComposer bool

	// composer
	draft      string
	draftImage []imageRef
	history    []string
	histIndex  int
	notice     string
	// noticeOK marks the notice as news rather than a complaint, so the line is
	// not painted in the color of failure.
	noticeOK bool
	busy     map[string]bool // call id → decision in flight

	// palette is the ⌘K field: find a chat, or name an action.
	palette paletteState

	// repoFiles is the checkout's paths, fetched for @ mentions.
	repoFiles repoFiles
	// mention is the @ popover in the composer.
	mention mentionState

	// search is the cross-chat search behind the filter box. Its hits belong to
	// query, and seq retires the replies of queries the user has typed past.
	search searchState
	// rename is the dialog the row menu opens: which chat it renames and the
	// text in it, so a frame that redraws the dialog keeps what was typed.
	rename renameState

	// defaultModel is the window's default; each chat keeps its own model and
	// thinking level in its threadStore so switching chats cannot leak them.
	defaultModel *protocol.ModelRef
	// modelRefusal remembers a 422 probe failure so the picker can show the
	// bridge's reason and offer a forced retry.
	modelRefusal *modelRefusal
	// outbox is the bridge's Feishu delivery queue; only dead letters surface
	// in the bottom bar.
	outbox     *protocol.Outbox
	outboxOpen bool
	pick       modelPick

	// mem is the memory drawer: closed until the header button opens it.
	mem memoryPanel
	// settings is the preferences dialog, closed until the footer gear opens it.
	settings settingsPanel
	// find is the Cmd-F bar over the transcript.
	find findState
	// changes is the changes drawer: the worktree patch and the branch.
	changes changesPanel
	// detail is the dialog a task row opens, and usage the calendar of what the
	// last four months cost.
	detail taskDetailPanel
	usage  usagePanel
	// opsTab is the active tab of the full-width Memory & Ops workspace.
	opsTab opsTabKind
	// projects is the drawer of repositories a chat can live in.
	projects projectsPanel
	// flow is the live execution graph view for running tasks.
	flow flowState
	// newChatPanel is the dialog that picks a project and a branch before a chat
	// starts: the branch name is what ties one requirement across projects.
	newChatPanel newChatState
}

type viewModel struct {
	railList   *ui.ListElement[indexed[railRow], int]
	threadList *ui.ListElement[threadRow, string]
	followEnd  bool
	// tails is the newest entry time per chat, as probed from the bridge.
	tails  map[int]time.Time
	unread map[int]bool
	// seen is the newest entry the user has had on screen in a chat, and newFrom
	// is where that stood when they opened the chat they are in now. The line
	// that marks what arrived while they were away is drawn from the gap.
	seen    map[int]int
	newFrom map[int]int
	// folds is the disclosure state of folded step rows, keyed by
	// (conversationID, turnID).
	folds map[string]bool
	// groups is the disclosure state of a run's per-tool groups, keyed by
	// (row id, tool name). A group not in the map is closed: the first thing
	// an opened run shows is what it used, not every call it made.
	groups map[string]bool
	// longOpen is whether a long answer has been opened to its full length,
	// keyed by row id. A message not in the map is folded to a preview.
	longOpen   map[any]bool
	projection map[int]projectionCache
	railCache  []railRow
	railStamp  uint64
	railFilter string
	// railState is the task tab's state filter the cache was built with.
	railState string
}

// modelRef and thinkingLevel read the active chat's own state; writes go to
// that chat's threadStore, never a window-wide field.
func (a *App) modelRef() *protocol.ModelRef {
	if a.active == 0 {
		return nil
	}
	return a.thread(a.active).model
}
func (a *App) thinkingLevel() string {
	if a.active == 0 {
		return ""
	}
	return a.thread(a.active).thinking
}
func (a *App) setModelRef(ref *protocol.ModelRef) {
	if a.active != 0 {
		a.thread(a.active).model = ref
	}
}
func (a *App) setThinking(level string) {
	if a.active != 0 {
		a.thread(a.active).thinking = level
	}
}

type threadStore struct {
	convID   int
	model    *protocol.ModelRef
	thinking string
	entries  []protocol.Entry
	rev      map[int]uint64
	live     protocol.LiveDoc
	// inbox is pi.inbox for this chat: messages waiting behind the running turn.
	inbox   []protocol.InboxItem
	loaded  bool
	failed  bool
	version uint64
	// usage is the chat's running total: what it has cost and spent, as the
	// bridge last stated it on the page.
	usage          *protocol.Usage
	pendingClarify *protocol.PendingClarify
	pendingPages   []protocol.PendingPage
	ledger         *protocol.Ledger
	handoff        *protocol.Handoff
	agents         []protocol.Agent
	doneClaim      *protocol.DoneClaim
	// hasMore says the bridge holds entries older than this page, and
	// loadingOlder keeps one fetch of them in flight.
	hasMore      bool
	loadingOlder bool
	// olderTried is when the last read backwards started: a page that failed
	// must not be retried on every frame.
	olderTried time.Time
	// prefetched counts the pages read ahead for this chat: the pages behind
	// the newest one are fetched while the reader is still at the bottom, so
	// walking up finds them already here instead of a pause.
	prefetched int
	// prefetching marks the read ahead in flight, which draws no line: nothing
	// is waiting on it yet.
	prefetching bool
	// pageLoading and pageQueued keep one conversation-page read in flight and
	// fold a refresh that arrives meanwhile into one follow-up read.
	pageLoading bool
	pageQueued  bool
	pageAt      time.Time
	pageTimer   bool
}

// New builds the window state and starts the work that feeds it: a five-second
// reconcile and a staggered tail probe for the rail's relative times.
func New(cfg Config) *App {
	a := newApp(cfg)
	// The saved language and theme are the window's own, read once at startup so
	// the frames a test draws by hand stay independent of the owner's settings.
	a.prefs = loadPrefs()
	a.prefs.applyLang()
	a.delivery = deliveryFor(a.prefs, time.Now)
	a.railW = a.prefs.railWidth()
	for key, entry := range a.prefs.Seen {
		if convID, err := strconv.Atoi(key); err == nil {
			a.vm.seen[convID] = entry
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
		cfg:         cfg,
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
		modalSig:    ui.NewSignal(false),
		api:         api.New(cfg.BaseURL, cfg.Token),
		ctx:         ctx,
		cancel:      cancel,
		inbox:       make(chan appEvent, 256),
		threads:     map[int]*threadStore{},
		busy:        map[string]bool{},
		histIndex:   -1,
		railW:       railWidth,
		workspace:   wsChat,
		detail:      taskDetailPanel{scroll: ui.NewScrollState()},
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
	}
	a.banner = a.showBanner
	return a
}

// Attach gives the app its window, so background work can ask for a repaint.
func (a *App) Attach(win *mygo.Window) { a.win = win }

// Close stops every goroutine the app owns.
func (a *App) Close() {
	a.cancel()
	if a.watchCancel != nil {
		a.watchCancel()
	}
}

func (a *App) invalidate() {
	if a.rev == nil {
		return
	}
	// Signals are the UI thread's: Update runs the bump there, whether this is
	// called from a handler, a build, or a goroutine reading the bridge.
	if a.win != nil {
		a.win.Update(a.bump)
		return
	}
	// A test has no window to run on: the frame the test draws is what builds.
	a.revDirty.Store(true)
}

// bump is one build's worth of change, on the UI thread.
func (a *App) bump() {
	if a.building {
		a.revDirty.Store(true)
		return
	}
	for _, sig := range a.regionSignals() {
		sig.Set(sig.Get() + 1)
	}
	if a.win != nil {
		a.win.Invalidate()
	}
}

// forceBuild builds whatever the state is now, and is how a test says so.
func (a *App) forceBuild() {
	if a.rev == nil {
		return
	}
	a.revDirty.Store(false)
	a.rev.Set(a.rev.Get() + 1)
	if a.modalRev != nil {
		a.modalRev.Set(a.modalRev.Get() + 1)
	}
}

// setRailW// setRailW is how the seam moves the rail: the number the preference saves and
// the signal the layout reads, kept in step.
func (a *App) setRailW(w float32) {
	a.railW = w
	if a.railSig != nil {
		a.railSig.Set(w)
	}
}

// post hands one result to the frame goroutine. A full inbox means the window
// is not drawing at all, and dropping the event is the only thing left to do.
func (a *App) post(ev appEvent) {
	select {
	case a.inbox <- ev:
	default:
	}
	// A build is what drains the inbox, so every event asks for one; without
	// this the window would only catch up on the next mouse move.
	a.invalidate()
}

// postThread is post for an event that only the transcript shows.
func (a *App) postThread(ev appEvent) {
	select {
	case a.inbox <- ev:
	default:
	}
	a.invalidateThread()
}

// postRail is post for an event that only the rail shows: a tail probe must not
// rebuild an open model picker or the composer.
func (a *App) postRail(ev appEvent) {
	select {
	case a.inbox <- ev:
	default:
	}
	a.invalidateRail()
}

// postBackground is post for periodic background work. It keeps an open modal
// region intact so a tick cannot flicker the dialog the reader is using.
func (a *App) postBackground(ev appEvent) {
	select {
	case a.inbox <- ev:
	default:
	}
	a.invalidateBackground()
}

func (a *App) surfaceSnapshot() []protocol.Surface {
	a.mu.RLock()
	defer a.mu.RUnlock()
	out := make([]protocol.Surface, len(a.surfaces))
	copy(out, a.surfaces)
	return out
}

func (a *App) setSurfaces(surfaces []protocol.Surface) {
	a.mu.Lock()
	a.surfaces = surfaces
	a.mu.Unlock()
}

// drain applies everything that arrived since the last frame.
func (a *App) drain() {
	for {
		select {
		case ev := <-a.inbox:
			a.apply(ev)
		default:
			return
		}
	}
}

func (a *App) apply(ev appEvent) {
	ev.apply(a)
	a.isRunning.Store(a.running())
}

// remember writes the read mark of a chat to disk, on the way out of it: the map
// is touched on every frame, and a write per frame is a write per keystroke.
func (a *App) remember(convID int) {
	if convID == 0 || a.vm.seen[convID] == 0 {
		return
	}
	key := strconv.Itoa(convID)
	if a.prefs.Seen == nil {
		a.prefs.Seen = map[string]int{}
	}
	if a.vm.seen[convID] <= a.prefs.Seen[key] {
		return
	}
	a.prefs.Seen[key] = a.vm.seen[convID]
	savePrefs(a.prefs)
}

// noteSeen records that the user has had this entry on screen. Only the open
// chat counts: the rest is what the line in the transcript is about.
func (a *App) noteSeen(convID, entry int) {
	if convID != a.active || entry <= a.vm.seen[convID] {
		return
	}
	a.vm.seen[convID] = entry
}

// thread is the store for one chat, created on first use.
func (a *App) thread(convID int) *threadStore {
	if th, ok := a.threads[convID]; ok {
		return th
	}
	th := &threadStore{convID: convID, rev: map[int]uint64{}}
	a.threads[convID] = th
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
	if convID == a.active {
		a.openChatWorkspace()
		return
	}
	a.openChatWorkspace()
	a.remember(a.active)
	// The draft belongs to the chat being left, so it is filed before the
	// window starts pointing at the one being opened.
	a.prefs.setDraft(a.active, a.draft)
	a.flow.open = false
	a.flowActive.Store(false)
	a.stopFlowPolling()
	a.flow.seq++
	a.active = convID
	if !a.agentJump {
		a.agentReturn = 0
		a.agentLabel = ""
	}
	a.vm.newFrom[convID] = a.vm.seen[convID]
	a.revealChatSection(convID)
	a.vm.unread[convID] = false
	delete(a.vm.unread, convID)
	a.draft, a.draftImage = a.prefs.draftAt(convID), nil
	savePrefs(a.prefs)
	a.resetConversationPanels(convID)
	a.histIndex = len(a.history)
	a.vm.followEnd = true
	a.focusComposer = true
	a.stamp++
	if a.watchConv != convID {
		a.watch(convID)
	}
	if th, ok := a.threads[convID]; !ok || !th.loaded {
		a.loadThread(convID)
	}
	if a.inspectorOpen && a.inspectorTab == inspectorMemory {
		a.loadMemory()
	}
	if a.inspectorOpen && a.inspectorTab == inspectorChanges {
		a.refreshChanges()
	}
	a.isRunning.Store(a.running())
	a.invalidate()
}

// resetConversationPanels clears every panel whose state is scoped to a single
// conversation so switching chats cannot leak stale UI or in-flight reads.
func (a *App) resetConversationPanels(convID int) {
	a.ledgerOpen = false
	a.handoffOpen = false
	a.resetOpen = false
	a.resetNote = ""
	a.agentsOpen = false
	a.resetChangesForConversation(convID)
	a.resetRepoFilesForConversation(convID)
	a.mention.reset()
	a.mem.resetForConversation(convID)
}

// activeConv is the chat on screen.
func (a *App) activeConv() (protocol.Surface, bool) {
	for _, s := range a.surfaceSnapshot() {
		if s.ConversationID == a.active {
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
	th, ok := a.threads[a.active]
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
	th, ok := a.threads[a.active]
	if !ok || len(th.live.Run) == 0 {
		return 0, false
	}
	var run struct {
		TaskID int `json:"taskId"`
	}
	if json.Unmarshal(th.live.Run, &run) != nil || run.TaskID == 0 {
		return 0, false
	}
	for _, task := range a.tasks {
		if task.ID == run.TaskID && task.StartedAt > 0 {
			return a.now.Sub(unixTime(task.StartedAt)), true
		}
	}
	return 0, false
}

func (a *App) View() {
	a.drain()
	ui.DynamicOn(func() int { return a.rev.Get() }, func(int) {
		a.building = true
		defer func() {
			a.building = false
			if a.revDirty.Load() {
				a.revDirty.Store(false)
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
			if a.builtDarkSet && dark != a.builtDark {
				a.invalidate()
			}
			a.builtDark, a.builtDarkSet = dark, true
		})
		c := ui.Current()
		a.fitWindowToDrawer()
		// The menus the rail opens — the row's ⋯ and the others — are drawn by the
		// window rather than by the system, so their items take the theme's type and
		// colors instead of macOS's.
		c.SetMenuPresentation(ui.PopoverMenus)
		a.drain()
		a.now = time.Now()
		a.dark = a.prefs.dark(c.Theme().Dark)
		t := theme.Use(a.dark)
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
		a.region(a.modalRev, func() {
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
