package app

import (
	"sort"
	"time"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

const (
	missionListWidth = 300
	missionTabFlow   = 0
	missionTabDetail = 1
)

// ensureMissionSelection picks a task when Mission Control opens or reloads:
// something running first, then waiting, then the first task in the list.
func (a *App) ensureMissionSelection() {
	if len(a.workspace.tasks) == 0 {
		a.workspace.missionTaskID = 0
		a.stopFlowPolling()
		return
	}
	if a.workspace.missionTaskID != 0 {
		for _, task := range a.workspace.tasks {
			if task.ID == a.workspace.missionTaskID {
				return
			}
		}
	}
	pick := a.workspace.tasks[0].ID
	for _, want := range []string{"working", "running", "queued", "waiting", "pending"} {
		found := false
		for _, task := range a.workspace.tasks {
			if task.State == want {
				pick = task.ID
				found = true
				break
			}
		}
		if found {
			break
		}
	}
	a.workspace.missionTaskID = pick
	a.selectMissionTask(pick)
}

// selectMissionTask makes id the task shown on the right: its live graph is
// polled and its detail record is loaded for the detail tab.
func (a *App) selectMissionTask(id int) {
	if id == 0 {
		return
	}
	if a.workspace.missionTaskID == id && a.panels.flow.taskID == id && a.panels.flow.flow != nil {
		return
	}
	a.workspace.missionTaskID = id
	a.stopFlowPolling()
	a.panels.flow.seq++
	a.panels.flow.conv = 0
	a.panels.flow.taskID = id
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
	a.panels.detail = taskDetailPanel{id: id, busy: true, scroll: ui.NewScrollState()}
	a.loadTaskDetail(id)
	a.invalidate()
}

// missionView is the full-width Mission Control workspace: task list on the
// left, the selected task's flow or detail on the right.
func (a *App) missionView(t theme.Tokens) {
	ui.Row().Key("mission-workspace").Style(style.Grow(1), style.Height(style.Fill), style.Radius(theme.RadiusWindow), style.BorderWidth(1), style.BorderColor(t.Line), style.Background(t.Surface), style.Overflow(style.Clip)).Children(func() {
		a.missionList(t)
		a.missionDetail(t)
	})
}

func (a *App) missionList(t theme.Tokens) {
	// Keep one crisp right vertical hairline instead of wrapping the column in a nested border.
	ui.Column().Key("mission-list-column").Style(style.Width(missionListWidth), style.Height(style.Fill), style.Background(t.Canvas), style.Position(style.Relative)).Children(func() {
		ui.Box().Style(style.Position(style.Absolute), style.Right(0), style.Top(0), style.Bottom(0), style.Width(1), style.Background(t.Line))
		ui.Box().Style(style.Width(style.Fill), style.Height(titleBar)).DragWindow()
		ui.Row().Style(style.Width(style.Fill), style.Height(36), style.Padding(0, 12), style.Align(style.Center), style.Gap(8)).DragWindow().Children(func() {
			ui.Text(i18n.T("tasks")).Style(style.FontSize(theme.TextRow), style.FontWeight(600), style.TextColor(t.Ink), style.MaxLines(1), style.Grow(1))
			ui.Text(itoa(len(a.workspace.tasks))).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3))
		})
		ui.Box().Style(style.Width(style.Fill), style.Height(1), style.Background(t.LineSoft))
		ui.Column().Style(style.Width(style.Fill), style.Padding(8, 8, 8, 8), style.Gap(8)).Children(func() {
			a.missionFilterRow(t)
		})
		tasks := a.missionTasks()
		if len(tasks) == 0 {
			label := i18n.T("noTasks")
			if a.workspace.filter != "" || a.workspace.taskFilter != "" {
				label = i18n.T("noMatches")
			}
			ui.Column().Style(style.Width(style.Fill), style.Grow(1), style.Padding(16, 12), style.Align(style.Center), style.Justify(style.Center)).Children(func() {
				ui.Text(label).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3))
			})
			return
		}
		ui.ScrollView().Style(style.Width(style.Fill), style.Grow(1)).Children(func() {
			ui.Column().Style(style.Width(style.Fill), style.Padding(0, 8, 12, 8), style.Gap(4)).Children(func() {
				for idx, task := range tasks {
					if idx > 0 {
						ui.Box().Style(style.Width(style.Fill), style.Height(1), style.Background(t.LineSoft))
					}
					a.missionTaskRow(t, task)
				}
			})
		})
	})
}

// missionTasks applies the state filter and keeps the same order as the task
// rail: in-flight first, then blocked, then sleeping, soonest first.
func (a *App) missionTasks() []protocol.Task {
	order := map[string]int{"working": 0, "running": 0, "queued": 0, "waiting": 1, "pending": 1, "sleeping": 2}
	out := make([]protocol.Task, 0, len(a.workspace.tasks))
	for _, task := range a.workspace.tasks {
		if a.workspace.taskFilter != "" && taskState(task) != a.workspace.taskFilter {
			continue
		}
		out = append(out, task)
	}
	sort.SliceStable(out, func(i, j int) bool {
		oi, oj := order[out[i].State], order[out[j].State]
		if oi != oj {
			return oi < oj
		}
		if (out[i].Until == 0) != (out[j].Until == 0) {
			return out[i].Until == 0
		}
		return out[i].Until < out[j].Until
	})
	return out
}

func (a *App) missionFilterRow(t theme.Tokens) {
	segments := []taskSegment{
		{"", i18n.T("taskAll")},
		{"working", i18n.T("groupWorking")},
		{"waiting", i18n.T("groupWaiting")},
		{"sleeping", i18n.T("groupSleeping")},
	}
	ui.Row().Style(style.Width(style.Fill), style.Height(32), style.Padding(4), style.Gap(4), style.Radius(theme.RadiusControl), style.Background(t.Hover)).Children(func() {
		for _, segment := range segments {
			segment := segment
			active := a.workspace.taskFilter == segment.state
			btn := ui.ButtonBase().Key("mission-filter-"+map[bool]string{true: segment.state, false: "all"}[segment.state != ""]).
				Style(style.Grow(1), style.Height(24), style.Radius(theme.RadiusChip), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer))
			if active {
				btn = btn.Style(style.Background(t.Surface))
			}
			btn.Children(func() {
				color := t.Ink2
				weight := 500
				if active {
					color, weight = t.Ink, 600
				}
				ui.Text(segment.label).Style(style.FontSize(theme.TextMicro), style.FontWeight(style.Weight(weight)), style.TextColor(color), style.MaxLines(1))
			})
			btn.OnClick(func() {
				a.workspace.taskFilter = segment.state
				a.invalidate()
			})
		}
	})
}

func (a *App) missionTaskRow(t theme.Tokens, task protocol.Task) {
	selected := task.ID == a.workspace.missionTaskID
	tone := taskTone(t, task.State)
	row := ui.Row().Key("mission-task:"+itoa(task.ID)).
		Style(style.Width(style.Fill), style.Gap(8), style.Padding(8, 12), style.Radius(theme.RadiusControl), style.Position(style.Relative), style.Overflow(style.Clip), style.Cursor(style.CursorPointer)).
		OnClick(func() { a.selectMissionTask(task.ID) })
	if selected {
		row = row.Style(style.Background(t.BrandTint))
	} else {
		row = row.Style(style.Hover(style.Background(t.Hover2)))
	}
	row.Children(func() {
		if selected {
			ui.Box().Style(style.Position(style.Absolute), style.Left(0), style.Top(0), style.Bottom(0), style.Width(3), style.Background(t.Brand))
		}
		ui.Column().Style(style.Grow(1), style.Gap(4)).Children(func() {
			ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
				ui.Box().Style(style.Width(6), style.Height(6), style.Radius(3), style.Background(tone.color))
				ui.Text(a.taskTitle(task)).Style(style.FontSize(theme.TextRow), style.FontWeight(500), style.TextColor(t.Ink), style.MaxLines(2), style.Grow(1))
				ui.Text(taskStateLabel(task.State)).Style(style.FontSize(theme.TextMicro), style.FontWeight(500), style.TextColor(tone.color), style.MaxLines(1))
			})
			ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
				ui.Text(a.missionTaskMeta(task)).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1), style.Grow(1))
				if spend := money(task.Spend); spend != "" {
					ui.Text(spend).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
				}
			})
		})
	})
}

func (a *App) missionTaskMeta(task protocol.Task) string {
	parts := []string{taskKindLabel(task.Kind)}
	switch {
	case task.State == "sleeping" && task.Until > 0:
		parts = append(parts, i18n.T("taskNext")+" "+clockTime(unixTime(task.Until)))
	case task.StartedAt > 0:
		now := a.workspace.now
		if now.IsZero() {
			now = time.Now()
		}
		if elapsed := now.Sub(unixTime(task.StartedAt)); elapsed > 0 {
			parts = append(parts, shortDuration(elapsed))
		}
	}
	out := ""
	for _, part := range parts {
		if part == "" {
			continue
		}
		if out != "" {
			out += " · "
		}
		out += part
	}
	return out
}

func (a *App) missionElapsed(task protocol.Task) time.Duration {
	if task.StartedAt <= 0 {
		return 0
	}
	now := a.workspace.now
	if now.IsZero() {
		now = time.Now()
	}
	elapsed := now.Sub(unixTime(task.StartedAt))
	if elapsed < 0 {
		return 0
	}
	return elapsed
}

func (a *App) missionActionButton(t theme.Tokens, label, key string, primary bool, onClick func()) {
	btn := ui.ButtonBase().Key(key).Style(style.Height(24), style.Padding(0, 8), style.Radius(theme.RadiusChip), style.Shrink(0), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer))
	if primary {
		btn = btn.Style(style.Background(t.Brand))
	} else {
		btn = btn.Style(style.Background(t.Surface), style.BorderWidth(1), style.BorderColor(t.Line))
	}
	btn.Children(func() {
		color := t.Ink2
		if primary {
			color = style.RGBA(255, 255, 255, 1)
		}
		ui.Text(label).Style(style.FontSize(theme.TextMicro), style.FontWeight(500), style.TextColor(color), style.MaxLines(1))
	})
	btn.OnClick(onClick)
}

func (a *App) missionSelectedTask() *protocol.Task {
	for i := range a.workspace.tasks {
		if a.workspace.tasks[i].ID == a.workspace.missionTaskID {
			return &a.workspace.tasks[i]
		}
	}
	return nil
}

func (a *App) missionDetail(t theme.Tokens) {
	ui.Column().Key("mission-detail-column").Style(style.Grow(1), style.Height(style.Fill), style.Background(t.Surface)).Children(func() {
		if a.workspace.missionTaskID == 0 {
			ui.Column().Style(style.Width(style.Fill), style.Grow(1), style.Align(style.Center), style.Justify(style.Center)).Children(func() {
				ui.Text(i18n.T("missionEmpty")).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3))
			})
			return
		}
		a.missionHeader(t)
		ui.Box().Style(style.Width(style.Fill), style.Height(1), style.Background(t.LineSoft))
		if a.workspace.missionTab == missionTabDetail {
			a.missionDetailBody(t)
		} else {
			a.flowBody(t)
		}
	})
}

func (a *App) missionHeader(t theme.Tokens) {
	task := a.missionSelectedTask()
	title := i18n.T("taskDetail")
	convID := 0
	state := ""
	statusLabel := ""
	statusColor := t.Ink3
	if task != nil {
		title = a.taskTitle(*task)
		convID = task.ConversationID
		state = task.State
		statusLabel = taskStateLabel(state)
		statusColor = taskTone(t, state).color
	}
	if a.panels.detail.task != nil && a.panels.detail.id == a.workspace.missionTaskID {
		if a.panels.detail.task.Title != "" {
			title = a.panels.detail.task.Title
		}
		if a.panels.detail.task.ConversationID != 0 {
			convID = a.panels.detail.task.ConversationID
		}
		statusLabel, statusColor = taskStatusLabel(t, a.panels.detail.task)
	}
	ui.Row().Style(style.Width(style.Fill), style.Height(48), style.Padding(0, 16), style.Gap(8), style.Align(style.Center), style.Background(t.Surface)).DragWindow().Children(func() {
		// Let only the title shrink/truncate so the right-hand segmented toggle and action buttons never collide.
		ui.Row().Style(style.Grow(1), style.MinWidth(0), style.Gap(8), style.Align(style.Center), style.Overflow(style.Clip)).Children(func() {
			ui.Text(title).Key("mission-title").Style(style.FontSize(theme.TextTitle), style.FontWeight(600), style.TextColor(t.Ink), style.MaxLines(1), style.Shrink(1), style.MinWidth(0))
			if statusLabel != "" {
				ui.Text(statusLabel).Style(style.FontSize(theme.TextMicro), style.FontWeight(600), style.TextColor(statusColor), style.Height(20), style.Padding(0, 8), style.Radius(theme.RadiusChip), style.Background(t.Field), style.Shrink(0))
			}
			elapsed := a.missionHeaderElapsed(task)
			if elapsed > 0 {
				ui.Text(shortDuration(elapsed)).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3), style.MaxLines(1), style.Shrink(0))
			}
		})
		ui.Row().Style(style.Height(32), style.Padding(4), style.Gap(4), style.Radius(theme.RadiusControl), style.Background(t.Hover), style.Shrink(0)).Children(func() {
			for _, tab := range []struct {
				id    int
				label string
				key   string
			}{{missionTabFlow, i18n.T("missionTabFlow"), "mission-tab-flow"}, {missionTabDetail, i18n.T("missionTabDetail"), "mission-tab-detail"}} {
				tab := tab
				active := a.workspace.missionTab == tab.id
				btn := ui.ButtonBase().Key(tab.key).Style(style.Height(24), style.Padding(0, 8), style.Radius(theme.RadiusChip), style.Shrink(0), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer))
				if active {
					btn = btn.Style(style.Background(t.Surface))
				}
				btn.Children(func() {
					color := t.Ink2
					weight := 500
					if active {
						color, weight = t.Ink, 600
					}
					ui.Text(tab.label).Style(style.FontSize(theme.TextMicro), style.FontWeight(style.Weight(weight)), style.TextColor(color), style.MaxLines(1))
				})
				btn.OnClick(func() { a.switchMissionTab(tab.id) })
			}
		})
		if convID > 0 {
			a.missionActionButton(t, i18n.T("flowViewChat"), "mission-jump-chat", false, func() {
				a.openChatWorkspace()
				a.selectConversation(convID)
			})
		}
		if task != nil && (taskStoppable(task.State) || taskClosable(task.State)) {
			a.missionActionButton(t, taskCancelLabel(task.State), "mission-cancel", false, func() {
				a.stopTask(task.ID, taskClosable(task.State))
			})
		}
	})
}

func (a *App) missionHeaderElapsed(task *protocol.Task) time.Duration {
	if a.panels.flow.taskID == a.workspace.missionTaskID && a.panels.flow.flow != nil {
		if elapsed := a.flowElapsed(a.panels.flow.flow); elapsed > 0 {
			return elapsed
		}
	}
	if task != nil {
		return a.missionElapsed(*task)
	}
	return 0
}

func (a *App) switchMissionTab(tab int) {
	if a.workspace.missionTab == tab {
		return
	}
	a.workspace.missionTab = tab
	if a.workspace.missionTaskID > 0 && a.panels.detail.id != a.workspace.missionTaskID {
		a.panels.detail = taskDetailPanel{id: a.workspace.missionTaskID, busy: true, scroll: ui.NewScrollState()}
		a.loadTaskDetail(a.workspace.missionTaskID)
	}
	a.invalidate()
}

func (a *App) missionDetailBody(t theme.Tokens) {
	ui.ScrollView().Style(style.Width(style.Fill), style.Grow(1)).TrackScroll(a.panels.detail.scroll).Children(func() {
		ui.Column().Style(style.Width(style.Fill), style.Padding(16, 16), style.Gap(12)).Children(func() {
			if a.panels.detail.busy && a.panels.detail.task == nil {
				ui.Text(i18n.T("loading")).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3))
			}
			if a.panels.detail.failed != "" {
				ui.Text(a.panels.detail.failed).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Destructive), style.MaxLines(4))
			}
			if task := a.panels.detail.task; task != nil {
				a.taskFacts(t, task)
				a.taskAsked(t, task)
				a.taskActiveTools(t, task)
				a.taskStages(t, task)
				a.taskRawInput(t, task)
				a.taskOutcome(t, task)
			}
		})
	})
}
