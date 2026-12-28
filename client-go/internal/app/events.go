package app

import (
	"errors"
	"strings"

	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

// appEvent is a typed result posted from background work to the frame goroutine.
// Each event carries only its own payload and applies itself to App on the UI thread.
type appEvent interface {
	apply(a *App)
}

type snapshotEvent struct{ snapshot *snapshotResult }

func (e snapshotEvent) apply(a *App) { a.applySnapshot(e.snapshot) }

type threadEvent struct{ page *pageResult }

func (e threadEvent) apply(a *App) { a.applyPage(e.page) }

type olderEvent struct{ older *olderResult }

func (e olderEvent) apply(a *App) { a.applyOlder(e.older) }

type frameEvent struct{ frame *frameResult }

func (e frameEvent) apply(a *App) { a.applyFrame(e.frame) }

type threadRefreshEvent struct{ convID int }

func (e threadRefreshEvent) apply(a *App) {
	if th, ok := a.workspace.threads[e.convID]; ok {
		th.pageTimer = false
	}
	a.refreshThread(e.convID)
}

type watchDownEvent struct{ convID int }

func (e watchDownEvent) apply(a *App) {
	if e.convID == a.workspace.active {
		a.sync.wsLive = false
		a.loadThread(e.convID)
	}
}

type tailEvent struct{ tail *tailResult }

func (e tailEvent) apply(a *App) { a.applyTail(e.tail) }

type noticeEvent struct {
	notice string
	ok     bool
}

func (e noticeEvent) apply(a *App) {
	a.composer.notice = e.notice
	a.composer.noticeOK = e.ok
}

type filesEvent struct{ images []imageRef }

func (e filesEvent) apply(a *App) { a.addImages(e.images) }

type draftEvent struct{ text string }

func (e draftEvent) apply(a *App) {
	// Appended rather than replacing: a file dropped on a half-written
	// message is one more thing to say, not a reason to lose the first.
	switch {
	case strings.TrimSpace(a.composer.draft) == "":
		a.composer.draft = e.text
	default:
		a.composer.draft = a.composer.draft + "\n\n" + e.text
	}
	a.composer.histIndex = len(a.composer.history)
}

type decidedEvent struct{ callID string }

func (e decidedEvent) apply(a *App) {
	delete(a.composer.busy, e.callID)
	if a.panels.flow.open {
		a.loadFlow(a.panels.flow.seq)
	}
}

type selectEvent struct{ convID int }

func (e selectEvent) apply(a *App) { a.selectConversation(e.convID) }

type probeTailsEvent struct{}

func (e probeTailsEvent) apply(a *App) { a.probeTails() }

type renameChatEvent struct{ convID int }

func (e renameChatEvent) apply(a *App) { a.openRename(e.convID) }

type archiveChatEvent struct {
	convID   int
	archived bool
}

func (e archiveChatEvent) apply(a *App) { a.setArchived(e.convID, e.archived) }

type pinChatEvent struct {
	convID int
	pinned bool
}

func (e pinChatEvent) apply(a *App) {
	a.prefs.pinChat(e.convID, e.pinned)
	savePrefs(a.prefs)
	a.invalidate()
}

type metaFailedEvent struct{ undo *surfaceUndo }

func (e metaFailedEvent) apply(a *App) { a.undoSurface(e.undo) }

type searchEvent struct {
	seq   int
	query string
}

func (e searchEvent) apply(a *App) { a.startSearch(e.seq, e.query) }

type searchDoneEvent struct {
	seq   int
	query string
	hits  []protocol.SearchHit
}

func (e searchDoneEvent) apply(a *App) { a.applySearch(e.seq, e.query, e.hits) }

type modelsEvent struct {
	models *protocol.Models
	err    error
}

func (e modelsEvent) apply(a *App) { a.applyModels(e.models, e.err) }

type modelSetEvent struct {
	convID int
	kind   string
	entry  protocol.ModelEntry
	level  string
	force  bool
	err    error
}

func (e modelSetEvent) apply(a *App) { a.applyModelEvent(e) }

type memoryEvent struct {
	convID int
	seq    int
	memory *protocol.Memory
	err    error
}

func (e memoryEvent) apply(a *App) {
	a.panels.mem.apply(a.workspace.active, e.convID, e.seq, e.memory, e.err)
}

type curateEvent struct {
	curation *protocol.Curation
	err      error
}

func (e curateEvent) apply(a *App) { a.panels.mem.applyCuration(e.curation, e.err) }

type memorySavedEvent struct {
	applied *protocol.MemoryApplied
	err     error
}

func (e memorySavedEvent) apply(a *App) {
	if a.panels.mem.applySaved(e.applied, e.err) {
		a.loadMemory()
	}
}

type memoryWriteEvent struct {
	convID   int
	tab      int
	text     string
	deleting bool
	err      error
}

func (e memoryWriteEvent) apply(a *App) { a.applyMemoryWrite(e) }

type outboxEvent struct {
	outbox *protocol.Outbox
	err    error
}

func (e outboxEvent) apply(a *App) {
	if e.err != nil || e.outbox == nil {
		return
	}
	a.sync.outbox = e.outbox
	if len(e.outbox.Dead) == 0 {
		a.sync.outboxOpen = false
	}
}

type outboxActionEvent struct {
	retry bool
	err   error
}

func (e outboxActionEvent) apply(a *App) {
	if e.err != nil {
		notice := i18n.T("outboxFailed")
		var refused *api.StatusError
		if errors.As(e.err, &refused) && refused.Reason != "" {
			notice += " · " + refused.Reason
		}
		a.post(noticeEvent{notice: notice})
		return
	}
	a.post(noticeEvent{notice: i18n.T("outboxDone"), ok: true})
	a.loadOutbox()
}

type changesEvent struct {
	convID  int
	gen     uint64
	changes *protocol.Changes
	err     error
}

func (e changesEvent) apply(a *App) {
	if a.panels.changes.apply(a.workspace.active, e.convID, e.gen, e.changes, e.err) {
		a.invalidate()
	}
}

type taskDetailEvent struct {
	taskID int
	seq    int
	task   *api.TaskDetail
	err    error
}

func (e taskDetailEvent) apply(a *App) { a.applyTaskDetail(e.taskID, e.seq, e.task, e.err) }

type taskLogEvent struct {
	taskID int
	seq    int
	stages []api.TaskLogStage
	err    error
}

func (e taskLogEvent) apply(a *App) { a.applyTaskLog(e.taskID, e.seq, e.stages, e.err) }

type taskStopEvent struct {
	taskID  int
	seq     int
	closing bool
	err     error
}

func (e taskStopEvent) apply(a *App) { a.applyTaskStop(e.taskID, e.seq, e.closing, e.err) }

type taskCancelEvent struct{ taskID int }

func (e taskCancelEvent) apply(a *App) { a.cancelTaskOffRail(e.taskID) }

type taskRescheduleEvent struct {
	taskID int
	seq    int
	newID  int
	err    error
}

func (e taskRescheduleEvent) apply(a *App) { a.applyTaskReschedule(e.taskID, e.seq, e.newID, e.err) }

type usageEvent struct {
	seq   int
	usage []api.UsageDay
	err   error
}

func (e usageEvent) apply(a *App) {
	if !(a.panels.modal == modalUsage || (a.workspace.workspace == wsMemory && a.panels.opsTab == opsUsage)) {
		return
	}
	if a.panels.usage.apply(e.seq, e.usage, e.err) {
		a.invalidate()
	}
}

type zoomEvent struct {
	zoom *ui.Bitmap
	err  error
}

func (e zoomEvent) apply(a *App) { a.applyZoom(e.zoom, e.err) }

type fileEvent struct {
	convID    int
	path      string
	content   string
	truncated bool
	err       error
}

func (e fileEvent) apply(a *App) {
	a.panels.changes.applyFile(e.convID, e.path, e.content, e.truncated, e.err)
}

type repoFilesEvent struct {
	convID int
	seq    int
	root   string
	files  []string
	err    error
}

func (e repoFilesEvent) apply(a *App) { a.applyRepoFiles(e.convID, e.seq, e.root, e.files, e.err) }

type projectsEvent struct {
	seq      int
	projects []protocol.Project
	err      error
}

func (e projectsEvent) apply(a *App) {
	if a.panels.projects.apply(e.seq, e.projects, e.err) {
		a.invalidate()
	}
}

type newChatEvent struct {
	convID int
	err    error
}

func (e newChatEvent) apply(a *App) { a.applyNewChat(e.convID, e.err) }

type projectAddEvent struct {
	path string
	text string
	bad  bool
}

func (e projectAddEvent) apply(a *App) {
	if a.panels.projects.applyAdd(e.text, e.bad) {
		a.loadProjects()
	}
	a.invalidate()
}

type projectRemoveEvent struct {
	text string
	bad  bool
}

func (e projectRemoveEvent) apply(a *App) {
	if a.panels.projects.applyRemove(e.text, e.bad) {
		a.loadProjects()
	}
	a.invalidate()
}
