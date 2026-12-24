package app

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/protocol"
)

// App holds the mirror of the bridge and the view-model that hangs off it.
//
// Everything is mutated on the frame goroutine: background work posts events to
// inbox and View drains them before drawing. That is the whole synchronization
// story — no frame ever sees a half-applied page. The one exception is the
// surface list, which the tail prober reads under mu, because probing every
// chat is too much work to hand back to the frame.
type App struct {
	cfg   Config
	api   *api.Client
	prefs prefs

	ui        uiState
	sync      syncState
	workspace workspaceState
	composer  composerState
	panels    panelsState
}

type uiState struct {
	binds map[any]any
	// rev counts the changes the view is built for: mygo 1.0 builds a view
	// once, so a change that has to show bumps the count and the body is built
	// again. building is true while it is, so state a build sets does not set
	// it off from inside.
	rev      *ui.Signal[int]
	revDirty atomic.Bool
	building bool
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
	win          *mygo.Window
	// windowGrew is the width this app has added to the window for the open
	// drawer, so closing it gives back exactly that and no more.
	windowGrew float32
	// drawerOverlay is true when the window could not grow for the open drawer:
	// the drawer then floats above the chat instead of narrowing it.
	drawerOverlay bool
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
	// md is the transcript's Markdown options, rebuilt only when the theme's
	// colours change: markdown.View throws its state away when the pointer does.
	md mdCache
}

type syncState struct {
	isRunning  atomic.Bool
	flowActive atomic.Bool
	ctx        context.Context
	cancel     context.CancelFunc
	inbox      chan appEvent
	mu         sync.RWMutex
	surfaces   []protocol.Surface
	// watch is the live subscription for the active chat.
	watchCancel context.CancelFunc
	watchConv   int
	wsLive      bool
	refreshBusy atomic.Bool
	tailBusy    atomic.Bool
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
	// notes is what the last snapshot said about the chats nobody is looking at.
	// It only exists to tell a finished turn from one that finished long ago.
	notes notifier
	// delivery is when and how often an alert may interrupt: quiet hours, and a
	// ceiling on finished turns a day.
	delivery delivery
	// banner is where an alert goes. The window hands it to the system; tests
	// keep it, because whether a banner is right is a question about snapshots,
	// not about Notification Center.
	banner func(alert)
	// outbox is the bridge's Feishu delivery queue; only dead letters surface
	// in the bottom bar.
	outbox     *protocol.Outbox
	outboxOpen bool
}

type workspaceState struct {
	tasks       []protocol.Task
	pending     []protocol.PendingApproval
	activeTools []protocol.ActiveTool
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
	agentLabel    string
	active        int
	threads       map[int]*threadStore
	now           time.Time
	vm            viewModel
	workspace     workspaceKind
	missionTaskID int
	missionTab    int
	rail          railSection
	filter        string
	// taskFilter narrows the task tab to one state; empty means all three.
	taskFilter string
	// defaultModel is the window's default; each chat keeps its own model and
	// thinking level in its threadStore so switching chats cannot leak them.
	defaultModel *protocol.ModelRef
}

type composerState struct {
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
	// repoFiles is the checkout's paths, fetched for @ mentions.
	repoFiles repoFiles
	// mention is the @ popover in the composer.
	mention mentionState
	// secretInput belongs to the one pending secure page (secretToken); it is
	// never written to prefs, draft or logs.
	secretInput string
	secretToken string
}

type panelsState struct {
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
	// zoom is the picture opened from a message, if one is open over the window.
	zoom zoomState
	// palette is the ⌘K field: find a chat, or name an action.
	palette paletteState
	// search is the cross-chat search behind the filter box. Its hits belong to
	// query, and seq retires the replies of queries the user has typed past.
	search searchState
	// rename is the dialog the row menu opens: which chat it renames and the
	// text in it, so a frame that redraws the dialog keeps what was typed.
	rename renameState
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
	// memoryInputs are the quick-add fields per memory scope tab.
	memoryInputs [3]string
	memoryBusy   bool
	// modelRefusal remembers a 422 probe failure so the picker can show the
	// bridge's reason and offer a forced retry.
	modelRefusal *modelRefusal
	pick         modelPick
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
	if a.workspace.active == 0 {
		return nil
	}
	return a.thread(a.workspace.active).model
}
func (a *App) thinkingLevel() string {
	if a.workspace.active == 0 {
		return ""
	}
	return a.thread(a.workspace.active).thinking
}
func (a *App) setModelRef(ref *protocol.ModelRef) {
	if a.workspace.active != 0 {
		a.thread(a.workspace.active).model = ref
	}
}
func (a *App) setThinking(level string) {
	if a.workspace.active != 0 {
		a.thread(a.workspace.active).thinking = level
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
