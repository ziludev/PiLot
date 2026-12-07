package app

import (
	"sort"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// The task half of the rail: three groups, in the order the agent's day moves,
// and rows that name the task and its next fire.

// taskGroups is the order the rail draws them in.
var taskGroups = []struct {
	state string
	label string
}{
	{"working", "groupWorking"},
	{"waiting", "groupWaiting"},
	{"sleeping", "groupSleeping"},
}

// taskRows projects the task list: one header per non-empty group, then its
// rows, filtered by the rail's search box.
func (a *App) taskRows(filter, state string) []railRow {
	rows := make([]railRow, 0, len(a.tasks)+len(taskGroups))
	for _, group := range taskGroups {
		if state != "" && state != group.state {
			continue
		}
		var tasks []railRow
		for _, task := range a.tasks {
			if taskState(task) != group.state {
				continue
			}
			title := a.taskTitle(task)
			if filter != "" && !containsFold(title, filter) {
				continue
			}
			tasks = append(tasks, railRow{
				kind: railTask,
				task: task,
				when: clockTime(unixTime(task.Until)),
				cost: money(task.Spend),
			})
		}
		if len(tasks) == 0 {
			continue
		}
		// Soonest first: a group is a queue of what happens next, so the task
		// that runs in a minute belongs at the top. A task with no time at all
		// (one running now, or one waiting on a human) goes above the timed
		// ones — it is the one asking for something.
		sort.SliceStable(tasks, func(i, j int) bool {
			a, b := tasks[i].task.Until, tasks[j].task.Until
			if (a == 0) != (b == 0) {
				return a == 0
			}
			return a < b
		})
		rows = append(rows, railRow{kind: railGroup, label: i18n.T(group.label), count: len(tasks)})
		rows = append(rows, tasks...)
	}
	if len(rows) == 0 {
		label := i18n.T("noTasks")
		if filter != "" {
			label = i18n.T("noMatches")
		}
		rows = append(rows, railRow{kind: railHint, label: label})
	}
	return rows
}

// taskState folds the bridge's task states into the rail's three groups: a task
// whose time has passed is about to run, so it is working.
func taskState(task protocol.Task) string {
	switch task.State {
	case "waiting":
		return "waiting"
	case "sleeping":
		return "sleeping"
	}
	return "working"
}

// taskTitle is what the row says about a task. The bridge names a task when the
// task knows what it is about; otherwise the chat it belongs to is the honest
// answer, because a turn's kind — "pi.generation" — is the same for every turn
// ever run, and says nothing about this one.
func (a *App) taskTitle(task protocol.Task) string {
	if task.Title != "" {
		return task.Title
	}
	if task.ConversationID != 0 {
		for _, s := range a.surfaceSnapshot() {
			if s.ConversationID == task.ConversationID && s.Title != "" {
				return s.Title
			}
		}
	}
	return taskKindLabel(task.Kind)
}

// taskKindLabel puts the scheduler's name for a kind into words.
func taskKindLabel(kind string) string {
	switch kind {
	case "pi.generation":
		return i18n.T("taskTurn")
	case "pi.tool":
		return i18n.T("taskTool")
	case "app.routine":
		return i18n.T("taskRoutine")
	case "app.digest":
		return i18n.T("taskDigest")
	case "app.usage-sampler":
		return i18n.T("taskSampler")
	case "app.reminder":
		return i18n.T("taskReminder")
	case "app.feature":
		return i18n.T("taskFeature")
	}
	return kind
}

// taskStoppable is a state a stop has something to end in: work in flight.
func taskStoppable(state string) bool {
	switch state {
	case "working", "running", "queued":
		return true
	}
	return false
}

// taskClosable is a state with nothing in flight: an asleep routine or a task
// held at a gate. It keeps its place in the list until someone closes it, and
// closing is the same abort — but it is the end of a routine that would come
// back tomorrow, so the row names the verb for what it does.
func taskClosable(state string) bool {
	switch state {
	case "sleeping", "waiting", "pending":
		return true
	}
	return false
}

// taskCancelLabel is the one verb a task has, named for its state.
func taskCancelLabel(state string) string {
	if taskStoppable(state) {
		return i18n.T("taskStop")
	}
	return i18n.T("taskClose")
}

// railTaskMenu is the task row's ⋯: a task at work is stopped, one asleep or
// waiting is closed. Both are the same abort on the bridge; only the promise
// differs, and the label is where that difference has to live.
func (a *App) railTaskMenu(t theme.Tokens, task protocol.Task) {
	button := ui.ButtonBase().Style(style.Width(14), style.Height(14)).Style(style.Radius(3), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer)).Tooltip(i18n.T("taskMenu"))
	button.Children(func() {
		// TODO(mygo 1.0): .Style(style.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text("⋯").Style(style.FontSize(theme.TextSmall), style.FontWeight(600), style.TextColor(t.Ink3))
	})
	label := taskCancelLabel(task.State)
	id := task.ID
	button.Menu(func(m *ui.Menu) {
		m.Item(label).OnClick(func() {
			// A menu build must not write: the click queues, the frame after it
			// is where the bridge hears about it.
			a.post(event{kind: evTaskCancel, taskID: id})
		})
	})
}

func (a *App) railTaskRow(t theme.Tokens, row railRow) {
	// Beautiful UI's TaskRows: 44 tall, a 24px badge, the name at 13 medium,
	// the amount right-aligned in tabular figures, and one pill for the state.
	item := ui.ButtonBase().Style(style.Width(style.Fill), style.Height(44), style.Radius(theme.RadiusControl), style.Padding(4, 8), style.Cursor(style.CursorPointer), style.Gap(12), style.Align(style.Center)).
		OnClick(func() { a.openTaskDetail(row.task.ID) })
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	item = item.Style(style.Hover(style.Background(t.Hover)))
	// The ⋯ belongs to the row under the pointer and to the task at work — the
	// one a reader is looking for a stop on. Its space is kept either way, so a
	// pill never jumps as the pointer crosses.
	menuShown := row.task.State == "working" || row.task.State == "running" || a.hoverTask == row.task.ID
	if row.task.State != "working" && row.task.State != "running" {
		taskID := row.task.ID
		item.OnHover(func(in bool) {
			if in {
				if a.hoverTask != taskID {
					a.hoverTask = taskID
					a.invalidate()
				}
				return
			}
			if a.hoverTask == taskID {
				a.hoverTask = 0
				a.invalidate()
			}
		})
	}
	cancellable := taskStoppable(row.task.State) || taskClosable(row.task.State)
	name := a.taskTitle(row.task)
	tone := taskTone(t, row.task.State)
	// The rail is 232 wide: a name, a pill and a time column do not fit, so the
	// time joins the second line the way TaskRows keeps its own second line.
	sub := taskKindLabel(row.task.Kind)
	if sub == name {
		// 用量采样 over 用量采样: the kind said nothing the name did not.
		sub = ""
	}
	if row.when != "" {
		if sub != "" {
			sub += " · "
		}
		sub += row.when
	}
	item.Children(func() {
		ui.Box().Style(style.Width(24), style.Height(24)).Style(style.Justify(style.Center), style.Align(style.Center)).Children(func() {
			// A running task gets a spinner rather than a glyph: the badge is
			// 24 points of answer to "is anything happening".
			if row.task.State == "working" || row.task.State == "running" {
				// TODO(mygo 1.0): .Style(style.TextColor(t.Brand)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Spinner().Style(style.Width(13), style.Height(13)).Style(style.TextColor(t.Brand))
				return
			}
			// TODO(mygo 1.0): .Style(style.TextColor(tone.color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(tone.icon).Style(style.Width(14), style.Height(14)).Style(style.TextColor(tone.color))
		})
		ui.Column().Style(style.Grow(1), style.Gap(4)).Children(func() {
			// TODO(mygo 1.0): .Style(style.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			// TODO(mygo 1.0): transitions are the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…), in 1.0
			ui.Text(name).Key("task-row-title:"+itoa(row.task.ID)).Style(style.FontSize(theme.TextBody), style.FontWeight(500), style.TextColor(t.Ink), style.MaxLines(1)).Style(flyTransition("task-title:"+itoa(row.task.ID), 240, true)).
				ContentTransition(ui.ContentTransition{Morph: true})
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if sub != "" {
				// TODO(mygo 1.0): .Style(style.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(sub).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
			}
		})
		// The pill and the ⋯ share the right edge: the state stays readable, and
		// the action costs 12 points of the name rather than 24.
		ui.Row().Style(style.Gap(4), style.Align(style.Center)).Children(func() {
			taskStatePill(t, row.task.State)
			ui.Box().Style(style.Width(12), style.Height(12)).Children(func() {
				if menuShown && cancellable {
					a.railTaskMenu(t, row.task)
				}
			})
		})
	})
}

// taskStatePill is the one word that says what the row is doing, on a tinted
// pill 22 tall — the shape TaskRows uses instead of a second text line.
func taskStatePill(t theme.Tokens, state string) {
	tone := taskTone(t, state)
	// TODO(mygo 1.0): .Style(style.Background(tone.tint)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Row().Style(style.Height(22), style.Padding(0, 8), style.Radius(11), style.Align(style.Center), style.Background(tone.tint)).Children(func() {
		// TODO(mygo 1.0): .Style(style.TextColor(tone.color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(taskStateLabel(state)).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(tone.color), style.MaxLines(1))
	})
}

// taskStateLabel is the pill's one word. The group headings above the rows use
// the same words, so a row and its heading cannot name the same state twice.
func taskStateLabel(state string) string {
	switch state {
	case "working", "running":
		return i18n.T("groupWorking")
	case "waiting":
		return i18n.T("groupWaiting")
	case "sleeping":
		return i18n.T("groupSleeping")
	}
	return i18n.T("groupWorking")
}

// taskTone is one state's icon, ink and tint, so a row and its pill cannot
// disagree about what colour running is.
type taskToneDef struct {
	icon  *ui.SVG
	color style.Color
	tint  style.Color
}

func taskTone(t theme.Tokens, state string) taskToneDef {
	switch state {
	case "working", "running":
		return taskToneDef{icons.Clock, t.Brand, t.BrandTint}
	case "waiting":
		return taskToneDef{icons.Clock, t.Orange, t.OrangeTint}
	case "sleeping":
		return taskToneDef{icons.Moon, t.Ink3, t.Field}
	}
	return taskToneDef{icons.Check, t.Green, t.GreenTint}
}

// taskTableFoot is the task table's foot: how much work there is, and how much
// of it is running. The per-state counts live on the filter chips, which is
// where they are actionable; the foot only totals.
func (a *App) taskTableFoot(t theme.Tokens) {
	working := 0
	for _, task := range a.tasks {
		if task.State == "working" || task.State == "running" {
			working++
		}
	}
	// TODO(mygo 1.0): .Style(style.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Box().Style(style.Width(style.Fill), style.Height(1), style.Background(t.Line))
	// TODO(mygo 1.0): .Style(style.Background(t.Inset)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Row().Style(style.Width(style.Fill), style.Height(30), style.Padding(0, 8), style.Gap(8), style.Align(style.Center), style.Background(t.Inset)).Children(func() {
		// TODO(mygo 1.0): .Style(style.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.TF("taskSum", map[string]any{"n": len(a.tasks)})).
			Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2), style.Grow(1), style.MaxLines(1))
		if working > 0 {
			// TODO(mygo 1.0): .Style(style.TextColor(t.Brand)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(itoa(working)+" "+i18n.T("groupWorking")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Brand), style.MaxLines(1))
		}
	})
}

// taskSegNarrow is the rail width under which the four segments stop sharing one
// row. At 224 the widest label has nothing left for the gap beside it, so the
// row folds into two; the default rail is wider and keeps one.
const taskSegNarrow = 224

// taskSegment is one filter choice: the state it selects (empty is 全部) and the
// words it is drawn with.
type taskSegment struct {
	state string
	label string
}

// taskFilterRow is the task tab's filter: one segment per state. The counts live
// in the group headings below, where the rows they count are; repeating them
// here made "Sleeping 7" wider than the rail could hold.
// It only exists on that tab — the chat tab is filtered by the search box.
func (a *App) taskFilterRow(t theme.Tokens) {
	segments := []taskSegment{
		{"", i18n.T("taskAll")},
		{"working", i18n.T("groupWorking")},
		{"waiting", i18n.T("groupWaiting")},
		{"sleeping", i18n.T("groupSleeping")},
	}
	perRow := len(segments)
	if a.railW <= taskSegNarrow {
		perRow = 2
	}
	// TODO(mygo 1.0): .Style(style.Background(t.Hover)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	track := ui.Column().Style(style.Width(style.Fill), style.Padding(4), style.Gap(4), style.Radius(theme.RadiusControl), style.Background(t.Hover))
	track.Children(func() {
		for start := 0; start < len(segments); start += perRow {
			end := start + perRow
			if end > len(segments) {
				end = len(segments)
			}
			a.taskSegmentRow(t, segments[start:end])
		}
	})
}

// taskTableHead is Records Table's header row over the task list: a name column
// that grows, a time column on the right, and a hairline under both. Two labels
// and a rule are what turn a list of rows into a table.
func (a *App) taskTableHead(t theme.Tokens) {
	ui.Column().Style(style.Width(style.Fill)).Children(func() {
		// Records Table's header row: 35 tall, 12.5 at 500 in the second ink.
		ui.Row().Style(style.Width(style.Fill), style.Height(35), style.Padding(0, 12), style.Align(style.Center), style.Gap(8)).Children(func() {
			// TODO(mygo 1.0): .Style(style.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("tasks")).Style(style.Grow(1), style.FontSize(theme.TextRow), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
			// TODO(mygo 1.0): .Style(style.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("taskNextRun")).Style(style.FontSize(theme.TextRow), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
		})
		// TODO(mygo 1.0): .Style(style.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Box().Style(style.Width(style.Fill), style.Height(1), style.Background(t.Line))
	})
}

// taskSegmentRow draws one line of the filter: each segment grows equally, so
// the row is as wide as the rail and no wider.
func (a *App) taskSegmentRow(t theme.Tokens, segments []taskSegment) {
	ui.Row().Style(style.Width(style.Fill), style.Height(24), style.Gap(4), style.Align(style.Center)).Children(func() {
		for _, segment := range segments {
			segment := segment
			active := a.taskFilter == segment.state
			btn := ui.ButtonBase().Style(style.Grow(1), style.Height(24), style.Radius(theme.RadiusChip), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer))
			// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
			if active {
				// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
				btn = btn.Style(style.Background(t.Surface))
			} else {
				btn = btn.Style(style.Hover(style.Background(t.Hover2)))
			}
			btn.Children(func() {
				color := t.Ink2
				weight := 500
				if active {
					color, weight = t.Ink, 600
				}
				// TODO(mygo 1.0): .Style(style.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(segment.label).Style(style.FontSize(theme.TextMicro), style.FontWeight(style.Weight(weight)), style.TextColor(color), style.MaxLines(1))
			})
			btn.OnClick(func() {
				a.taskFilter = segment.state
				a.invalidate()
			})
		}
	})
}
