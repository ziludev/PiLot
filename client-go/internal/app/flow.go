package app

import (
	"context"
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
	"pilot/internal/i18n"
	"pilot/internal/protocol"
	"pilot/internal/theme"
	"strings"
	"time"
)

// flowState is the live execution graph pane: open toggles the main area, seq
// retires stale replies and polls, and picked remembers a manual node choice.
type flowState struct {
	open     bool
	seq      int
	conv     int
	taskID   int
	flow     *protocol.TaskFlow
	loading  bool
	failed   string
	selected string
	picked   bool
	scroll   *ui.ScrollState
	stop     chan struct{}
}

const flowPollEvery = 1500 * time.Millisecond

const (
	flowCardWidth      float32 = 236
	flowCardGap        float32 = 16
	flowEdgeBandHeight float32 = 48
)

// flowRunning is whether there is any work in flight worth opening the flow for.
func (a *App) flowRunning() bool {
	if a.running() {
		return true
	}
	for _, task := range a.workspace.tasks {
		switch task.State {
		case "running", "working", "queued":
			return true
		}
	}
	return false
}

// flowBlocked is whether anything in the graph is waiting at a gate.
func (a *App) flowBlocked() bool {
	if len(a.workspace.pending) > 0 {
		return true
	}
	if th := a.workspace.threads[a.workspace.active]; th != nil {
		if len(th.pendingPages) > 0 || th.pendingClarify != nil {
			return true
		}
	}
	if a.panels.flow.flow != nil {
		for _, node := range a.panels.flow.flow.Nodes {
			if node.State == "blocked" {
				return true
			}
		}
	}
	return false
}

// flowChip is the header's way into the live flow view; its dot is green while
// work runs and orange when the flow is blocked on a gate.
func (a *App) flowChip(t theme.Tokens) {
	if !a.panels.flow.open && !a.flowRunning() {
		return
	}
	color := t.Green
	if a.flowBlocked() {
		color = t.Orange
	}
	btn := ui.ButtonBase().Key("flow-chip").Style(style.Height(24), style.Radius(theme.RadiusChip), style.Padding(0, 8), style.Gap(4), style.Shrink(0), style.Background(t.Surface), style.BorderWidth(1), style.BorderColor(t.Line), style.Align(style.Center), style.Cursor(style.CursorPointer))
	if a.panels.flow.open {
		btn.Style(style.Background(t.Secondary))
	}
	btn.Children(func() {
		ui.Box().Style(style.Width(6), style.Height(6), style.Radius(3), style.Background(color))
		ui.Text(i18n.T("flowChip")).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
	})
	btn.OnClick(func() {
		if a.panels.flow.open {
			a.closeFlow()
		} else {
			a.openFlow()
		}
	})
}

// openFlow opens the live graph for the active conversation.
func (a *App) openFlow() {
	if a.workspace.active == 0 {
		return
	}
	a.stopFlowPolling()
	a.panels.flow.open = true
	a.sync.flowActive.Store(true)
	a.panels.flow.seq++
	a.panels.flow.conv = a.workspace.active
	a.panels.flow.taskID = 0
	a.panels.flow.flow = nil
	a.panels.flow.loading = false
	a.panels.flow.failed = ""
	a.panels.flow.selected = ""
	a.panels.flow.picked = false
	if a.panels.flow.scroll == nil {
		a.panels.flow.scroll = ui.NewScrollState()
	}
	seq := a.panels.flow.seq
	a.loadFlow(seq)
	a.startFlowPolling(seq)
	a.invalidate()
}

// openTaskFlow jumps from the task dialog into that task's live graph.
func (a *App) openTaskFlow(taskID int) {
	if taskID == 0 {
		return
	}
	a.closeModal(modalTaskDetail)
	a.stopFlowPolling()
	a.panels.flow.open = true
	a.sync.flowActive.Store(true)
	a.panels.flow.seq++
	a.panels.flow.conv = 0
	a.panels.flow.taskID = taskID
	a.panels.flow.flow = nil
	a.panels.flow.loading = false
	a.panels.flow.failed = ""
	a.panels.flow.selected = ""
	a.panels.flow.picked = false
	if a.panels.flow.scroll == nil {
		a.panels.flow.scroll = ui.NewScrollState()
	}
	seq := a.panels.flow.seq
	a.loadFlow(seq)
	a.startFlowPolling(seq)
	a.invalidate()
}

func (a *App) closeFlow() {
	a.sync.flowActive.Store(false)
	if !a.panels.flow.open {
		return
	}
	a.panels.flow.open = false
	a.panels.flow.seq++
	a.stopFlowPolling()
	a.invalidate()
}

func (a *App) stopFlowPolling() {
	if a.panels.flow.stop != nil {
		close(a.panels.flow.stop)
		a.panels.flow.stop = nil
	}
}

func (a *App) startFlowPolling(seq int) {
	a.stopFlowPolling()
	stop := make(chan struct{})
	a.panels.flow.stop = stop
	go func() {
		ticker := time.NewTicker(flowPollEvery)
		defer ticker.Stop()
		for {
			select {
			case <-a.sync.ctx.Done():
				return
			case <-stop:
				return
			case <-ticker.C:
				a.post(flowPollEvent{seq: seq})
			}
		}
	}()
}

func (a *App) loadFlow(seq int) {
	if a.panels.flow.loading {
		return
	}
	if a.panels.flow.taskID > 0 {
		a.loadFlowTask(a.panels.flow.taskID, seq)
		return
	}
	if a.panels.flow.conv > 0 {
		a.loadFlowConversation(a.panels.flow.conv, seq)
	}
}

func (a *App) loadFlowTask(taskID, seq int) {
	if a.api == nil {
		a.panels.flow.loading = false
		a.panels.flow.failed = i18n.T("flowLoadFailed")
		return
	}
	a.panels.flow.loading = true
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		flow, err := a.api.TaskFlow(ctx, taskID)
		a.post(flowEvent{seq: seq, flow: flow, err: err})
	}()
}

func (a *App) loadFlowConversation(convID, seq int) {
	if a.api == nil {
		a.panels.flow.loading = false
		a.panels.flow.failed = i18n.T("flowLoadFailed")
		return
	}
	a.panels.flow.loading = true
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		flow, err := a.api.ConversationFlow(ctx, convID)
		a.post(flowEvent{seq: seq, flow: flow, err: err})
	}()
}

type flowEvent struct {
	seq  int
	flow *protocol.TaskFlow
	err  error
}

func (e flowEvent) apply(a *App) { a.applyFlow(e) }

type flowPollEvent struct{ seq int }

func (e flowPollEvent) apply(a *App) { a.applyFlowPoll(e) }

type flowStopEvent struct {
	taskID int
	seq    int
	err    error
}

func (e flowStopEvent) apply(a *App) { a.applyFlowStop(e) }

func (a *App) flowSurfaceOpen() bool {
	if a.panels.flow.open {
		return true
	}
	return a.workspace.workspace == wsTasks && a.workspace.missionTaskID > 0 && a.panels.flow.taskID == a.workspace.missionTaskID
}

func (a *App) applyFlow(e flowEvent) {
	if !a.flowSurfaceOpen() || e.seq != a.panels.flow.seq {
		return
	}
	a.sync.flowActive.Store(true)
	a.panels.flow.loading = false
	if e.err != nil {
		a.panels.flow.failed = e.err.Error()
		a.invalidate()
		return
	}
	if e.flow == nil {
		return
	}
	a.panels.flow.failed = ""
	a.panels.flow.flow = e.flow
	if e.flow.TaskID > 0 {
		a.panels.flow.taskID = e.flow.TaskID
		a.panels.flow.conv = 0
	}
	a.ensureFlowSelection(e.flow)
	if flowTerminalStatus(e.flow.Status) {
		a.stopFlowPolling()
		a.sync.flowActive.Store(false)
	}
	a.invalidate()
}

func (a *App) applyFlowPoll(e flowPollEvent) {
	if !a.flowSurfaceOpen() || e.seq != a.panels.flow.seq {
		return
	}
	if a.panels.flow.flow != nil && flowTerminalStatus(a.panels.flow.flow.Status) {
		a.stopFlowPolling()
		return
	}
	a.loadFlow(e.seq)
}

func (a *App) applyFlowStop(e flowStopEvent) {
	delete(a.composer.busy, "flow-stop")
	if e.err != nil {
		a.composer.notice = i18n.T("stopFailed") + " · " + e.err.Error()
		a.composer.noticeOK = false
		a.invalidate()
		return
	}
	a.composer.notice = i18n.T("taskStopRequested")
	a.composer.noticeOK = true
	if a.flowSurfaceOpen() && e.seq == a.panels.flow.seq {
		a.loadFlow(e.seq)
	}
	a.invalidate()
}

func flowTerminalStatus(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "done", "finished", "terminal", "failed", "error", "aborted", "cancelled", "canceled", "closed", "complete", "completed":
		return true
	}
	return false
}

func (a *App) ensureFlowSelection(f *protocol.TaskFlow) {
	if f == nil {
		a.panels.flow.selected = ""
		return
	}
	if a.panels.flow.picked {
		for _, node := range f.Nodes {
			if node.ID == a.panels.flow.selected {
				return
			}
		}
	}
	a.panels.flow.selected = ""
	for _, want := range []string{"running", "blocked"} {
		for _, node := range f.Nodes {
			if node.State == want {
				a.panels.flow.selected = node.ID
				return
			}
		}
	}
	if len(f.Nodes) > 0 {
		a.panels.flow.selected = f.Nodes[0].ID
	}
}

func (a *App) selectedFlowNode(f *protocol.TaskFlow) *protocol.FlowNode {
	if f == nil {
		return nil
	}
	if a.panels.flow.selected != "" {
		for i := range f.Nodes {
			if f.Nodes[i].ID == a.panels.flow.selected {
				return &f.Nodes[i]
			}
		}
	}
	if len(f.Nodes) > 0 {
		return &f.Nodes[0]
	}
	return nil
}
