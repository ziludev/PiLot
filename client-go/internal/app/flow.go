package app

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
	"pilot/internal/theme"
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
	for _, task := range a.tasks {
		switch task.State {
		case "running", "working", "queued":
			return true
		}
	}
	return false
}

// flowBlocked is whether anything in the graph is waiting at a gate.
func (a *App) flowBlocked() bool {
	if len(a.pending) > 0 {
		return true
	}
	if th := a.threads[a.active]; th != nil {
		if len(th.pendingPages) > 0 || th.pendingClarify != nil {
			return true
		}
	}
	if a.flow.flow != nil {
		for _, node := range a.flow.flow.Nodes {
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
	if !a.flow.open && !a.flowRunning() {
		return
	}
	color := t.Green
	if a.flowBlocked() {
		color = t.Orange
	}
	btn := ui.ButtonBase().Key("flow-chip").Style(style.Height(24), style.Radius(theme.RadiusChip), style.Padding(0, 8), style.Gap(4), style.Background(t.Surface), style.BorderWidth(1), style.BorderColor(t.Line), style.Align(style.Center), style.Cursor(style.CursorPointer))
	if a.flow.open {
		btn.Style(style.Background(t.Secondary))
	}
	btn.Children(func() {
		ui.Box().Style(style.Width(6), style.Height(6), style.Radius(3), style.Background(color))
		ui.Text(i18n.T("flowChip")).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
	})
	btn.OnClick(func() {
		if a.flow.open {
			a.closeFlow()
		} else {
			a.openFlow()
		}
	})
}

// openFlow opens the live graph for the active conversation.
func (a *App) openFlow() {
	if a.active == 0 {
		return
	}
	a.stopFlowPolling()
	a.flow.open = true
	a.flowActive.Store(true)
	a.flow.seq++
	a.flow.conv = a.active
	a.flow.taskID = 0
	a.flow.flow = nil
	a.flow.loading = false
	a.flow.failed = ""
	a.flow.selected = ""
	a.flow.picked = false
	if a.flow.scroll == nil {
		a.flow.scroll = ui.NewScrollState()
	}
	seq := a.flow.seq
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
	a.flow.open = true
	a.flowActive.Store(true)
	a.flow.seq++
	a.flow.conv = 0
	a.flow.taskID = taskID
	a.flow.flow = nil
	a.flow.loading = false
	a.flow.failed = ""
	a.flow.selected = ""
	a.flow.picked = false
	if a.flow.scroll == nil {
		a.flow.scroll = ui.NewScrollState()
	}
	seq := a.flow.seq
	a.loadFlow(seq)
	a.startFlowPolling(seq)
	a.invalidate()
}

func (a *App) closeFlow() {
	a.flowActive.Store(false)
	if !a.flow.open {
		return
	}
	a.flow.open = false
	a.flow.seq++
	a.stopFlowPolling()
	a.invalidate()
}

func (a *App) stopFlowPolling() {
	if a.flow.stop != nil {
		close(a.flow.stop)
		a.flow.stop = nil
	}
}

func (a *App) startFlowPolling(seq int) {
	a.stopFlowPolling()
	stop := make(chan struct{})
	a.flow.stop = stop
	go func() {
		ticker := time.NewTicker(flowPollEvery)
		defer ticker.Stop()
		for {
			select {
			case <-a.ctx.Done():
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
	if a.flow.loading {
		return
	}
	if a.flow.taskID > 0 {
		a.loadFlowTask(a.flow.taskID, seq)
		return
	}
	if a.flow.conv > 0 {
		a.loadFlowConversation(a.flow.conv, seq)
	}
}

func (a *App) loadFlowTask(taskID, seq int) {
	if a.api == nil {
		a.flow.loading = false
		a.flow.failed = i18n.T("flowLoadFailed")
		return
	}
	a.flow.loading = true
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
		defer cancel()
		flow, err := a.api.TaskFlow(ctx, taskID)
		a.post(flowEvent{seq: seq, flow: flow, err: err})
	}()
}

func (a *App) loadFlowConversation(convID, seq int) {
	if a.api == nil {
		a.flow.loading = false
		a.flow.failed = i18n.T("flowLoadFailed")
		return
	}
	a.flow.loading = true
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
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
	if a.flow.open {
		return true
	}
	return a.workspace == wsTasks && a.missionTaskID > 0 && a.flow.taskID == a.missionTaskID
}

func (a *App) applyFlow(e flowEvent) {
	if !a.flowSurfaceOpen() || e.seq != a.flow.seq {
		return
	}
	a.flowActive.Store(true)
	a.flow.loading = false
	if e.err != nil {
		a.flow.failed = e.err.Error()
		a.invalidate()
		return
	}
	if e.flow == nil {
		return
	}
	a.flow.failed = ""
	a.flow.flow = e.flow
	if e.flow.TaskID > 0 {
		a.flow.taskID = e.flow.TaskID
		a.flow.conv = 0
	}
	a.ensureFlowSelection(e.flow)
	if flowTerminalStatus(e.flow.Status) {
		a.stopFlowPolling()
		a.flowActive.Store(false)
	}
	a.invalidate()
}

func (a *App) applyFlowPoll(e flowPollEvent) {
	if !a.flowSurfaceOpen() || e.seq != a.flow.seq {
		return
	}
	if a.flow.flow != nil && flowTerminalStatus(a.flow.flow.Status) {
		a.stopFlowPolling()
		return
	}
	a.loadFlow(e.seq)
}

func (a *App) applyFlowStop(e flowStopEvent) {
	delete(a.busy, "flow-stop")
	if e.err != nil {
		a.notice = i18n.T("stopFailed") + " · " + e.err.Error()
		a.noticeOK = false
		a.invalidate()
		return
	}
	a.notice = i18n.T("taskStopRequested")
	a.noticeOK = true
	if a.flowSurfaceOpen() && e.seq == a.flow.seq {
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
		a.flow.selected = ""
		return
	}
	if a.flow.picked {
		for _, node := range f.Nodes {
			if node.ID == a.flow.selected {
				return
			}
		}
	}
	a.flow.selected = ""
	for _, want := range []string{"running", "blocked"} {
		for _, node := range f.Nodes {
			if node.State == want {
				a.flow.selected = node.ID
				return
			}
		}
	}
	if len(f.Nodes) > 0 {
		a.flow.selected = f.Nodes[0].ID
	}
}

func (a *App) selectedFlowNode(f *protocol.TaskFlow) *protocol.FlowNode {
	if f == nil {
		return nil
	}
	if a.flow.selected != "" {
		for i := range f.Nodes {
			if f.Nodes[i].ID == a.flow.selected {
				return &f.Nodes[i]
			}
		}
	}
	if len(f.Nodes) > 0 {
		return &f.Nodes[0]
	}
	return nil
}

func (a *App) flowView(t theme.Tokens) {
	ui.Column().Style(style.Width(style.Fill), style.Height(style.Fill)).Children(func() {
		a.flowHeader(t)
		a.flowBody(t)
	})
}

func (a *App) flowBody(t theme.Tokens) {
	if a.flow.failed != "" {
		ui.Row().Style(style.Width(style.Fill), style.Padding(8, gutter), style.Gap(8), style.Align(style.Center)).Children(func() {
			ui.Text(a.flow.failed).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Destructive), style.MaxLines(2), style.Grow(1))
			a.cardButton(t, i18n.T("retry"), false, "", func() {
				a.flow.failed = ""
				a.loadFlow(a.flow.seq)
				a.invalidate()
			})
		})
	}
	if a.flow.flow == nil {
		ui.Column().Style(style.Width(style.Fill), style.Grow(1), style.Padding(24, gutter), style.Align(style.Center), style.Justify(style.Center)).Children(func() {
			ui.Text(i18n.T("loading")).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3))
		})
		return
	}
	a.flowTelemetry(t, a.flow.flow)
	a.flowCanvas(t, a.flow.flow)
	a.flowFooter(t, a.flow.flow)
}

// flowTelemetry is the strip between the header and the canvas: live status,
// node and tool totals, unique reads/writes and the step currently in flight.
func (a *App) flowTelemetry(t theme.Tokens, f *protocol.TaskFlow) {
	if f == nil {
		return
	}
	tools := 0
	for _, node := range f.Nodes {
		if node.Kind == "tool" {
			tools++
		}
	}
	reads, writes := flowFileTotals(f)
	status := flowStateText(f.Status)
	statusColor := flowStatusColor(t, f.Status)
	summary := ""
	if node := a.flowActiveNode(f); node != nil {
		summary = node.Title
		if node.Subtitle != "" {
			summary += " · " + node.Subtitle
		} else if node.LastLine != "" {
			summary += " · " + oneLine(node.LastLine)
		}
		summary = clip(summary, 70)
	}
	ui.Row().Key("flow-telemetry").Style(style.Width(style.Fill), style.Height(38), style.Padding(0, gutter), style.Gap(8), style.Align(style.Center), style.Background(t.Inset), style.BorderWidth(1), style.BorderColor(t.LineSoft)).Children(func() {
		ui.Box().Style(style.Width(7), style.Height(7), style.Radius(4), style.Background(statusColor))
		ui.Text(status).Style(style.FontSize(theme.TextMicro), style.FontWeight(600), style.TextColor(statusColor), style.MaxLines(1))
		ui.Box().Style(style.Width(1), style.Height(14), style.Background(t.LineSoft))
		ui.Text(i18n.TF("flowNodes", map[string]any{"n": len(f.Nodes)})).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink2), style.MaxLines(1))
		ui.Text(i18n.TF("flowTools", map[string]any{"n": tools})).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink2), style.MaxLines(1))
		ui.Text(fmt.Sprintf("R %d / W %d", reads, writes)).Style(style.FontSize(theme.TextMicro), style.FontWeight(500), style.TextColor(t.Ink3), style.MaxLines(1))
		if summary != "" {
			ui.Text(i18n.T("flowNow")+" · "+summary).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink2), style.MaxLines(1), style.Grow(1), style.TextAlign(style.End))
		}
	})
}

// flowActiveNode picks the node worth summarizing: a running tool if one is
// live, otherwise any running or blocked step, finally the selected node.
func (a *App) flowActiveNode(f *protocol.TaskFlow) *protocol.FlowNode {
	if f == nil {
		return nil
	}
	var running, blocked *protocol.FlowNode
	for i := range f.Nodes {
		node := &f.Nodes[i]
		switch node.State {
		case "running", "working":
			if running == nil || (running.Kind != "tool" && node.Kind == "tool") {
				running = node
			}
		case "blocked":
			if blocked == nil {
				blocked = node
			}
		}
	}
	if running != nil {
		return running
	}
	if blocked != nil {
		return blocked
	}
	return a.selectedFlowNode(f)
}

// flowFileTotals counts distinct paths read and written across the graph.
func flowFileTotals(f *protocol.TaskFlow) (int, int) {
	reads := map[string]bool{}
	writes := map[string]bool{}
	for _, node := range f.Nodes {
		for _, path := range node.Reads {
			if path != "" {
				reads[path] = true
			}
		}
		for _, path := range node.Writes {
			if path != "" {
				writes[path] = true
			}
		}
	}
	if len(reads) == 0 && len(writes) == 0 {
		for _, file := range f.TouchedFiles {
			switch file.Op {
			case "read":
				reads[file.Path] = true
			case "write":
				writes[file.Path] = true
			}
		}
	}
	return len(reads), len(writes)
}

func (a *App) flowHeader(t theme.Tokens) {
	f := a.flow.flow
	title := i18n.T("flowChip")
	status := ""
	if f != nil {
		if f.Title != "" {
			title = f.Title
		} else if surface, ok := a.activeConv(); ok && surface.Title != "" {
			title = surface.Title
		}
		status = f.Status
	}
	ui.Row().Style(style.Width(style.Fill), style.Height(48), style.Padding(0, gutter), style.Gap(8), style.Align(style.Center), style.Background(t.Surface)).Children(func() {
		ui.Text(title).Style(style.FontSize(theme.TextTitle), style.FontWeight(600), style.TextColor(t.Ink), style.MaxLines(1), style.Grow(1))
		if status != "" {
			ui.Text(flowStateText(status)).Style(style.FontSize(theme.TextMicro), style.FontWeight(600), style.TextColor(flowStatusColor(t, status)), style.Height(20), style.Padding(0, 8), style.Radius(theme.RadiusChip), style.Background(t.Field))
		}
		if f != nil {
			if elapsed := a.flowElapsed(f); elapsed > 0 {
				ui.Text(shortDuration(elapsed)).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3), style.MaxLines(1))
			}
		}
		a.cardButton(t, i18n.T("flowViewChat"), false, "", func() {
			if f != nil && f.ConversationID > 0 {
				a.openFlowConversation(f.ConversationID)
				return
			}
			a.closeFlow()
		})
		if f != nil && !flowTerminalStatus(f.Status) && f.TaskID > 0 {
			a.cardButton(t, i18n.T("taskStop"), false, "flow-stop", a.stopFlowTask)
		}
		a.cardButton(t, i18n.T("flowClose"), false, "", a.closeFlow)
	})
}

func (a *App) stopFlowTask() {
	if a.busy["flow-stop"] || a.api == nil {
		return
	}
	f := a.flow.flow
	if f == nil || f.TaskID == 0 || flowTerminalStatus(f.Status) {
		return
	}
	a.busy["flow-stop"] = true
	seq := a.flow.seq
	taskID := f.TaskID
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
		defer cancel()
		err := a.api.CancelTask(ctx, taskID)
		a.post(flowStopEvent{taskID: taskID, seq: seq, err: err})
	}()
}

func (a *App) flowElapsed(f *protocol.TaskFlow) time.Duration {
	var start int64
	var end int64
	for _, node := range f.Nodes {
		if node.StartedAt != nil && *node.StartedAt > 0 && (start == 0 || *node.StartedAt < start) {
			start = *node.StartedAt
		}
		if node.EndedAt != nil && *node.EndedAt > end {
			end = *node.EndedAt
		}
	}
	if start == 0 {
		return 0
	}
	if end == 0 {
		now := time.Now()
		if !a.now.IsZero() {
			now = a.now
		}
		end = now.UnixMilli()
		if !flowTerminalStatus(f.Status) {
			// A terminal flow with no node end still stops at its update time.
		} else if f.UpdatedAt > 0 {
			end = f.UpdatedAt
		}
	}
	if end < start {
		return 0
	}
	return time.Duration(end-start) * time.Millisecond
}

func (a *App) flowCanvas(t theme.Tokens, f *protocol.TaskFlow) {
	ui.ScrollView().Style(style.Width(style.Fill), style.Grow(1)).TrackScroll(a.flow.scroll).Children(func() {
		canvas := ui.Column().Style(style.Width(style.Fill), style.Padding(16, gutter), style.Position(style.Relative)).Children(func() {
			ui.Box().Key("flow-dots").Style(style.Position(style.Absolute), style.Top(0), style.Left(0), style.Right(0), style.Bottom(0)).Draw(func(p *ui.Painter, r ui.Rect) {
				a.flowDotMatrix(p, r, t)
			})
			if len(f.Nodes) == 0 {
				ui.Text(i18n.T("flowNoNodes")).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3))
				return
			}
			layers := flowLayers(f.Nodes, f.Edges)
			for index, layer := range layers {
				if index > 0 {
					a.flowEdges(t, f, layers[index-1], layer)
				}
				ui.Row().Style(style.Width(style.Fill), style.Gap(flowCardGap), style.Justify(style.Center), style.Align(style.Start)).Children(func() {
					for _, node := range layer {
						a.flowNodeCard(t, node)
					}
				})
			}
		})
		canvas.Style(style.MinHeight(style.Fill))
	})
}

// flowDotMatrix draws the subtle 20pt grid behind the nodes.
func (a *App) flowDotMatrix(p *ui.Painter, r ui.Rect, t theme.Tokens) {
	color := flowWithAlpha(t.Ink3, 0.16)
	for y := r.Y + 10; y < r.Y+r.H; y += 20 {
		for x := r.X + 10; x < r.X+r.W; x += 20 {
			p.Fill(ui.Rect{X: x - 1.1, Y: y - 1.1, W: 2.2, H: 2.2}, color, 1.1)
		}
	}
}

func (a *App) flowEdges(t theme.Tokens, f *protocol.TaskFlow, prev, layer []protocol.FlowNode) {
	inLayer := map[string]bool{}
	for _, node := range layer {
		inLayer[node.ID] = true
	}
	var edges []protocol.FlowEdge
	seen := map[string]bool{}
	labels := []protocol.FlowEdge{}
	for _, edge := range f.Edges {
		if !inLayer[edge.To] {
			continue
		}
		edges = append(edges, edge)
		if edge.Label == "" {
			continue
		}
		key := edge.Label + "|" + map[bool]string{true: "1", false: "0"}[edge.Active]
		if !seen[key] {
			seen[key] = true
			labels = append(labels, edge)
		}
	}
	if len(edges) == 0 {
		return
	}
	ui.Column().Key("flow-edges:"+layer[0].ID).Style(style.Width(style.Fill), style.Height(flowEdgeBandHeight), style.Position(style.Relative)).Draw(func(p *ui.Painter, r ui.Rect) {
		a.drawFlowEdges(p, r, t, prev, layer, edges)
	}).Children(func() {
		ui.Row().Style(style.Width(style.Fill), style.Height(flowEdgeBandHeight), style.Gap(8), style.Justify(style.Center), style.Align(style.Center)).Children(func() {
			for _, edge := range labels {
				color := t.Ink2
				background := t.Field
				if edge.Active {
					color = t.Brand
					background = t.BrandTint
				}
				ui.Row().Style(style.Height(20), style.Padding(0, 8), style.Radius(theme.RadiusChip), style.Background(background), style.Align(style.Center)).Children(func() {
					ui.Text(edge.Label).Style(style.FontSize(theme.TextMicro), style.FontWeight(500), style.TextColor(color), style.MaxLines(1))
				})
			}
		})
	})
}

// flowCardCenters mirrors the centered card row geometry: fixed 236pt cards
// with a 16pt gap, so each curve lands on the middle of its source and target.
func flowCardCenters(layer []protocol.FlowNode, width float32) map[string]float32 {
	centers := map[string]float32{}
	if len(layer) == 0 {
		return centers
	}
	total := float32(len(layer))*flowCardWidth + float32(len(layer)-1)*flowCardGap
	start := (width - total) / 2
	if start < 0 {
		start = 0
	}
	for i, node := range layer {
		centers[node.ID] = start + float32(i)*(flowCardWidth+flowCardGap) + flowCardWidth/2
	}
	return centers
}

func (a *App) drawFlowEdges(p *ui.Painter, r ui.Rect, t theme.Tokens, prev, layer []protocol.FlowNode, edges []protocol.FlowEdge) {
	from := flowCardCenters(prev, r.W)
	to := flowCardCenters(layer, r.W)
	const yTop, yBottom = float32(3), float32(45)
	yStart, yEnd := r.Y+yTop, r.Y+yBottom
	span := yEnd - yStart
	phase := a.flowPhase()
	for _, edge := range edges {
		x1, ok1 := from[edge.From]
		x2, ok2 := to[edge.To]
		if !ok1 || !ok2 {
			continue
		}
		x1 += r.X
		x2 += r.X
		path := func() *ui.Path {
			p0 := &ui.Path{}
			p0.MoveTo(x1, yStart).CubeTo(x1, yStart+span*0.55, x2, yEnd-span*0.45, x2, yEnd-6)
			return p0
		}
		color := flowWithAlpha(t.Ink3, 0.72)
		width := float32(1.5)
		if edge.Active {
			color = t.Brand
			width = 2
			p.StrokePath(path(), 5, flowWithAlpha(t.Brand, 0.18))
		}
		p.StrokePath(path(), width, color)
		if edge.Active {
			pulse := path().Dash(phase, 6, 7)
			p.StrokePath(pulse, 2, flowWithAlpha(t.Surface, 0.92))
		}
		arrow := &ui.Path{}
		arrow.MoveTo(x2, yEnd).LineTo(x2-4.5, yEnd-7).LineTo(x2+4.5, yEnd-7).Close()
		p.FillPath(arrow, color)
		p.Fill(ui.Rect{X: x1 - 3, Y: yStart - 3, W: 6, H: 6}, color, 3)
		p.Fill(ui.Rect{X: x1 - 1.4, Y: yStart - 1.4, W: 2.8, H: 2.8}, t.Surface, 1.4)
		p.Fill(ui.Rect{X: x2 - 3, Y: yEnd - 3, W: 6, H: 6}, color, 3)
		p.Fill(ui.Rect{X: x2 - 1.4, Y: yEnd - 1.4, W: 2.8, H: 2.8}, t.Surface, 1.4)
	}
}

func (a *App) flowPhase() float32 {
	now := a.now
	if now.IsZero() {
		now = time.Now()
	}
	return float32(now.UnixNano()/int64(time.Millisecond)%10000) / 24
}

func flowWithAlpha(c style.Color, alpha float32) style.Color {
	if c.A == 0 {
		c.A = 255
	}
	c.A = uint8(float32(c.A) * alpha)
	return c
}

func flowKindColor(t theme.Tokens, node protocol.FlowNode) style.Color {
	switch strings.ToLower(strings.TrimSpace(node.Kind)) {
	case "tool":
		return t.Green
	case "gate":
		return t.Orange
	case "output":
		if node.State == "failed" || node.State == "error" {
			return t.Destructive
		}
		return t.Green
	}
	return t.Brand
}

func (a *App) flowNodeCard(t theme.Tokens, node protocol.FlowNode) {
	selected := node.ID == a.flow.selected
	kindColor := flowKindColor(t, node)
	card := ui.Column().Key("flow-node:"+node.ID).Style(style.Width(flowCardWidth), style.Padding(12, 16), style.Gap(4), style.Radius(theme.RadiusControl), style.BorderWidth(1), style.BorderColor(t.LineSoft), style.Background(t.Surface), style.Position(style.Relative), style.Overflow(style.Clip), style.Cursor(style.CursorPointer))
	if selected {
		card.Style(style.BorderColor(t.Brand), style.Background(t.BrandTint))
	}
	if node.State == "running" || node.State == "working" || node.State == "blocked" {
		glow := flowNodeColor(t, node.State)
		card.Style(style.Shadow(style.BoxShadow{X: 0, Y: 4, Blur: 18, Spread: 0, Color: flowWithAlpha(glow, 0.30)}))
	}
	card.OnClick(func() {
		a.flow.selected = node.ID
		a.flow.picked = true
		a.invalidate()
	})
	card.Children(func() {
		ui.Box().Style(style.Position(style.Absolute), style.Top(0), style.Bottom(0), style.Left(0), style.Width(3), style.Background(kindColor))
		ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
			kind := strings.ToUpper(node.Kind)
			if kind == "" {
				kind = "STEP"
			}
			ui.Text(kind).Style(style.FontSize(theme.TextFine), style.FontWeight(700), style.TextColor(kindColor), style.Height(16), style.Padding(0, 8), style.Radius(5), style.Background(flowWithAlpha(kindColor, 0.14)), style.MaxLines(1))
			ui.Box().Style(style.Width(7), style.Height(7), style.Radius(4), style.Background(flowNodeColor(t, node.State)))
			ui.Text(node.Title).Style(style.FontSize(theme.TextSmall), style.FontWeight(600), style.TextColor(t.Ink), style.MaxLines(1), style.Grow(1))
		})
		if node.Subtitle != "" {
			ui.Text(node.Subtitle).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink2), style.MaxLines(2))
		}
		if node.LastLine != "" {
			ui.Row().Style(style.Width(style.Fill), style.Padding(4, 8), style.Radius(6), style.Background(t.Inset), style.BorderWidth(1), style.BorderColor(t.LineSoft)).Children(func() {
				ui.Text(oneLine(node.LastLine)).Style(style.Font(monoFont), style.FontSize(theme.TextMicro), style.TextColor(t.Ink2), style.MaxLines(1))
			})
		}
		ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
			if node.ElapsedMs > 0 {
				ui.Text(shortDuration(time.Duration(node.ElapsedMs)*time.Millisecond)).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
			}
			if node.Steps > 0 {
				ui.Text(i18n.TF("steps", map[string]any{"n": node.Steps})).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
			}
			if len(node.Reads) > 0 {
				ui.Text(fmt.Sprintf("R %d", len(node.Reads))).Style(style.FontSize(theme.TextMicro), style.FontWeight(600), style.TextColor(t.Brand), style.Height(18), style.Padding(0, 8), style.Radius(5), style.Background(t.Field), style.MaxLines(1))
			}
			if len(node.Writes) > 0 {
				ui.Text(fmt.Sprintf("W %d", len(node.Writes))).Style(style.FontSize(theme.TextMicro), style.FontWeight(600), style.TextColor(t.Green), style.Height(18), style.Padding(0, 8), style.Radius(5), style.Background(t.Field), style.MaxLines(1))
			}
		})
	})
}

func (a *App) flowFooter(t theme.Tokens, f *protocol.TaskFlow) {
	ui.Row().Style(style.Width(style.Fill), style.Height(220), style.Padding(12, gutter), style.Gap(16), style.Background(t.Inset), style.BorderWidth(1), style.BorderColor(t.LineSoft)).Children(func() {
		ui.Column().Style(style.Grow(2), style.Height(style.Fill), style.Gap(8)).Children(func() {
			node := a.selectedFlowNode(f)
			if node == nil {
				return
			}
			a.flowNodeDetail(t, *node)
		})
		ui.Column().Style(style.Width(300), style.Height(style.Fill), style.Gap(4)).Children(func() {
			ui.Text(i18n.T("flowFiles")).Style(style.FontSize(theme.TextMicro), style.FontWeight(600), style.TextColor(t.Ink3))
			if len(f.TouchedFiles) == 0 {
				ui.Text(i18n.T("flowNoFiles")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3))
				return
			}
			ui.ScrollView().Style(style.Width(style.Fill), style.Grow(1)).Children(func() {
				ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
					for _, file := range f.TouchedFiles {
						a.flowFileRow(t, file)
					}
				})
			})
		})
	})
}

func (a *App) flowNodeDetail(t theme.Tokens, node protocol.FlowNode) {
	ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
		ui.Text(node.Title).Style(style.FontSize(theme.TextRow), style.FontWeight(600), style.TextColor(t.Ink), style.MaxLines(1), style.Grow(1))
		ui.Text(flowStateText(node.State)).Style(style.FontSize(theme.TextMicro), style.FontWeight(600), style.TextColor(flowNodeColor(t, node.State)))
		ui.Text(node.Kind).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3))
	})
	if node.Subtitle != "" {
		ui.Text(node.Subtitle).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink2), style.MaxLines(2))
	}
	if node.LastLine != "" {
		ui.Text(clipLines(node.LastLine, 3)).Style(style.Font(monoFont), style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(3))
	}
	if len(node.Reads) > 0 || len(node.Writes) > 0 {
		var parts []string
		if len(node.Reads) > 0 {
			parts = append(parts, "R "+clipLines(strings.Join(node.Reads, ", "), 2))
		}
		if len(node.Writes) > 0 {
			parts = append(parts, "W "+clipLines(strings.Join(node.Writes, ", "), 2))
		}
		ui.Text(strings.Join(parts, " · ")).Style(style.Font(monoFont), style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(2))
	}
	ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
		if node.Kind == "tool" && node.CallID != "" {
			a.cardButton(t, i18n.T("interruptTool"), false, node.CallID, func() { a.interruptTool(node.CallID) })
		}
		if node.Kind == "gate" && node.CallID != "" {
			a.cardButton(t, i18n.T("allow"), true, node.CallID, func() { a.decide(node.CallID, true) })
			a.cardButton(t, i18n.T("deny"), false, node.CallID, func() { a.decide(node.CallID, false) })
		}
		if node.ConversationID != nil && *node.ConversationID > 0 {
			convID := *node.ConversationID
			a.cardButton(t, i18n.T("flowGoto"), false, "", func() { a.openFlowConversation(convID) })
		}
		ui.Spacer()
	})
}

func (a *App) flowFileRow(t theme.Tokens, file protocol.TouchedFile) {
	badge := "R"
	color := t.Ink3
	if file.Op == "write" {
		badge = "W"
		color = t.Brand
	}
	row := ui.Row().Key("flow-file:"+file.Path).Style(style.Width(style.Fill), style.Height(24), style.Gap(8), style.Padding(0, 4), style.Radius(theme.RadiusChip), style.Align(style.Center), style.Cursor(style.CursorPointer))
	row.OnClick(func() { a.openFlowFile(file.Path) })
	row.Children(func() {
		ui.Text(badge).Style(style.FontSize(theme.TextMicro), style.FontWeight(600), style.TextColor(color), style.Width(16), style.Height(16), style.TextAlign(style.Center), style.Background(t.Field), style.Radius(4))
		ui.Text(file.Path).Style(style.Font(monoFont), style.FontSize(theme.TextMicro), style.TextColor(t.Ink), style.MaxLines(1), style.Grow(1))
		if file.By != "" {
			ui.Text(file.By).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
		}
	})
}

func (a *App) openFlowFile(path string) {
	if a.flow.flow != nil && a.flow.flow.ConversationID > 0 && a.flow.flow.ConversationID != a.active {
		a.selectConversation(a.flow.flow.ConversationID)
	}
	if a.workspace != wsChat {
		a.setWorkspace(wsChat)
	}
	a.drawer = drawerNone
	a.inspectorOpen = true
	a.inspectorTab = inspectorChanges
	a.changes.pendingFile = path
	if a.changes.conv == a.active && filePatch(a.changes.patch, path) != nil {
		a.changes.pendingFile = ""
		a.openChangeFile(path)
	} else {
		a.refreshChanges()
	}
	a.invalidate()
}

func (a *App) openFlowConversation(convID int) {
	if convID <= 0 {
		return
	}
	a.closeFlow()
	if convID != a.active {
		a.selectConversation(convID)
	} else {
		a.invalidate()
	}
}

func flowStateText(state string) string {
	switch strings.ToLower(strings.TrimSpace(state)) {
	case "running", "working":
		return i18n.T("taskRunning")
	case "queued", "waiting", "pending":
		return i18n.T("taskQueued")
	case "blocked":
		return i18n.T("flowBlocked")
	case "failed", "error":
		return i18n.T("taskFailed")
	case "done", "finished", "terminal", "complete", "completed":
		return i18n.T("taskDone")
	case "aborted", "cancelled", "canceled":
		return i18n.T("taskAborted")
	case "":
		return i18n.T("loading")
	}
	return state
}

func flowNodeColor(t theme.Tokens, state string) style.Color {
	switch strings.ToLower(strings.TrimSpace(state)) {
	case "running", "working":
		return t.Green
	case "blocked", "queued", "waiting", "pending":
		return t.Orange
	case "failed", "error":
		return t.Destructive
	}
	return t.Ink3
}

func flowStatusColor(t theme.Tokens, status string) style.Color {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "running", "working":
		return t.Green
	case "blocked", "queued", "waiting", "pending":
		return t.Orange
	case "failed", "error":
		return t.Destructive
	}
	return t.Ink3
}

// flowLayers groups nodes by longest edge depth so parallel branches share a row.
func flowLayers(nodes []protocol.FlowNode, edges []protocol.FlowEdge) [][]protocol.FlowNode {
	index := map[string]int{}
	for i, node := range nodes {
		index[node.ID] = i
	}
	level := make([]int, len(nodes))
	for pass := 0; pass < len(nodes); pass++ {
		changed := false
		for _, edge := range edges {
			from, okFrom := index[edge.From]
			to, okTo := index[edge.To]
			if !okFrom || !okTo || from == to {
				continue
			}
			if level[to] < level[from]+1 {
				level[to] = level[from] + 1
				changed = true
			}
		}
		if !changed {
			break
		}
	}
	maxLevel := 0
	for _, value := range level {
		if value > maxLevel {
			maxLevel = value
		}
	}
	layers := make([][]protocol.FlowNode, maxLevel+1)
	for i, node := range nodes {
		layers[level[i]] = append(layers[level[i]], node)
	}
	out := make([][]protocol.FlowNode, 0, len(layers))
	for _, layer := range layers {
		if len(layer) > 0 {
			out = append(out, layer)
		}
	}
	return out
}
