package app

import (
	"strings"

	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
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

type watchDownEvent struct{ convID int }

func (e watchDownEvent) apply(a *App) {
	if e.convID == a.active {
		a.wsLive = false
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
	a.notice = e.notice
	a.noticeOK = e.ok
}

type filesEvent struct{ images []imageRef }

func (e filesEvent) apply(a *App) { a.addImages(e.images) }

type draftEvent struct{ text string }

func (e draftEvent) apply(a *App) {
	// Appended rather than replacing: a file dropped on a half-written
	// message is one more thing to say, not a reason to lose the first.
	switch {
	case strings.TrimSpace(a.draft) == "":
		a.draft = e.text
	default:
		a.draft = a.draft + "\n\n" + e.text
	}
	a.histIndex = len(a.history)
}

type decidedEvent struct{ callID string }

func (e decidedEvent) apply(a *App) { delete(a.busy, e.callID) }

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
	err    error
}

func (e modelSetEvent) apply(a *App) { a.applyModelSet(e.convID, e.err) }

type memoryEvent struct {
	convID int
	seq    int
	memory *protocol.Memory
	err    error
}

func (e memoryEvent) apply(a *App) { a.applyMemory(e.convID, e.seq, e.memory, e.err) }

type curateEvent struct {
	curation *protocol.Curation
	err      error
}

func (e curateEvent) apply(a *App) { a.applyCuration(e.curation, e.err) }

type memorySavedEvent struct {
	applied *protocol.MemoryApplied
	err     error
}

func (e memorySavedEvent) apply(a *App) { a.applyMemorySaved(e.applied, e.err) }

type changesEvent struct {
	convID  int
	gen     uint64
	changes *protocol.Changes
	err     error
}

func (e changesEvent) apply(a *App) { a.applyChangesAt(e.convID, e.gen, e.changes, e.err) }

type gitEvent struct {
	convID int
	git    *protocol.Git
	err    error
}

func (e gitEvent) apply(a *App) { a.applyGit(e.convID, e.git, e.err) }

type branchesEvent struct {
	convID   int
	branches *protocol.Branches
	err      error
}

func (e branchesEvent) apply(a *App) { a.applyBranches(e.convID, e.branches, e.err) }

type branchWriteEvent struct {
	convID    int
	notice    string
	branchOut *api.BranchResult
	err       error
}

func (e branchWriteEvent) apply(a *App) { a.applyBranchWrite(e.convID, e.notice, e.branchOut, e.err) }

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

func (e usageEvent) apply(a *App) { a.applyUsage(e.seq, e.usage, e.err) }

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

func (e fileEvent) apply(a *App) { a.applyFileText(e.convID, e.path, e.content, e.truncated, e.err) }

type writeEvent struct {
	convID int
	kind   writeKind
	text   string
	bad    bool
}

func (e writeEvent) apply(a *App) { a.applyWrite(e.convID, e.kind, e.text, e.bad) }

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

func (e projectsEvent) apply(a *App) { a.applyProjects(e.seq, e.projects, e.err) }

type straysEvent struct {
	seq       int
	project   string
	worktrees []protocol.Worktree
	err       error
}

func (e straysEvent) apply(a *App) { a.applyStrays(e.seq, e.project, e.worktrees, e.err) }

type adoptEvent struct {
	path   string
	convID int
	err    error
}

func (e adoptEvent) apply(a *App) { a.applyAdopt(e.path, e.convID, e.err) }

type extensionsEvent struct {
	seq        int
	convID     int
	extensions []protocol.Extension
	err        error
}

func (e extensionsEvent) apply(a *App) { a.applyExtensions(e.seq, e.convID, e.extensions, e.err) }

type extToggleEvent struct {
	convID     int
	name       string
	extensions []protocol.Extension
	err        error
}

func (e extToggleEvent) apply(a *App) { a.applyExtToggle(e.convID, e.name, e.extensions, e.err) }

type workflowEvent struct {
	convID   int
	workflow *protocol.Workflow
	err      error
}

func (e workflowEvent) apply(a *App) { a.applyWorkflow(e.convID, e.workflow, e.err) }

type workflowSetEvent struct {
	project  string
	workflow *protocol.Workflow
	err      error
}

func (e workflowSetEvent) apply(a *App) { a.applyWorkflowSet(e.project, e.workflow, e.err) }

type mergeEvent struct {
	convID int
	merge  *protocol.MRStatus
	err    error
}

func (e mergeEvent) apply(a *App) { a.applyMerge(e.convID, e.merge, e.err) }

type mergeWriteEvent struct {
	convID     int
	mergeWrite *protocol.MRWrite
	err        error
}

func (e mergeWriteEvent) apply(a *App) { a.applyMergeWrite(e.convID, e.mergeWrite, e.err) }

type pipelineEvent struct {
	convID   int
	pipeline *protocol.Pipeline
	err      error
}

func (e pipelineEvent) apply(a *App) { a.applyPipeline(e.convID, e.pipeline, e.err) }

type jobLogEvent struct {
	jobID int
	text  string
	cut   bool
	tail  string
}

func (e jobLogEvent) apply(a *App) { a.applyJobLog(e.jobID, e.text, e.cut, e.tail) }

type pipelineWriteEvent struct{ text string }

func (e pipelineWriteEvent) apply(a *App) { a.applyPipelineWrite(e.text) }

type branchNameEvent struct {
	convID     int
	branchName *protocol.BranchName
	err        error
}

func (e branchNameEvent) apply(a *App) { a.applyBranchName(e.convID, e.branchName, e.err) }

type newChatEvent struct {
	convID int
	err    error
}

func (e newChatEvent) apply(a *App) { a.applyNewChat(e.convID, e.err) }

type stagesEvent struct {
	convID int
	stages *protocol.Stages
	err    error
}

func (e stagesEvent) apply(a *App) { a.applyStages(e.convID, e.stages, e.err) }

type projectAddEvent struct {
	path string
	text string
	bad  bool
}

func (e projectAddEvent) apply(a *App) { a.applyProjectAdd(e.path, e.text, e.bad) }

type projectRemoveEvent struct {
	text string
	bad  bool
}

func (e projectRemoveEvent) apply(a *App) { a.applyProjectRemove(e.text, e.bad) }
