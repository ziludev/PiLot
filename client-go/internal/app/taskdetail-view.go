package app

import (
	"context"
	"encoding/json"
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
	"strings"
	"time"
	"unicode/utf8"
)

// taskDetailDialog draws the task the rail's list opened.
func (a *App) taskDetailDialog(t theme.Tokens) {
	if !(a.panels.modal == modalTaskDetail) {
		return
	}
	ui.Dialog(a.modalSignal(), func(panel ui.Element) {
		ui.Column().Key("task-detail-panel").Style(style.Width(460), style.Padding(16), style.Gap(12), style.Radius(theme.RadiusWindow), style.MaxHeight(taskDialogMaxHeight), style.Background(t.Surface), style.BorderWidth(1), style.BorderColor(t.Line), style.Shadow(style.BoxShadow{X: 0, Y: 12, Blur: 40, Spread: 0, Color: style.RGBA(0, 0, 0, 0.22)})).Children(func() {
			title := a.detailTitle()
			ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
				ui.Text(title).Key("task-detail-title").Style(style.FontSize(theme.TextTitle), style.FontWeight(600), style.TextColor(t.Ink), style.MaxLines(2), style.Grow(1)).Style(flyTransition("task-title:"+itoa(a.panels.detail.id), 240, true)).
					ContentTransition(ui.ContentTransition{Morph: true})
				a.taskStateBadge(t)
			})
			ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
				view := ui.ButtonBase().Key("task-flow-open").Style(style.Height(24), style.Radius(theme.RadiusChip), style.Padding(0, 8), style.Background(t.Surface), style.BorderWidth(1), style.BorderColor(t.Line), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer))
				view.Children(func() {
					ui.Text(i18n.T("flowChip")).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
				})
				view.OnClick(func() { a.openTaskFlow(a.panels.detail.id) })
				ui.Spacer()
			})
			// The body scrolls, the title and the buttons do not: a task's input
			// is JSON of whatever length its kind wanted, and a dialog that
			// clipped it to a dozen lines showed a text it could not finish.
			ui.ScrollView().Style(style.Width(style.Fill), style.Grow(1)).TrackScroll(a.panels.detail.scroll).Children(func() {
				ui.Column().Style(style.Width(style.Fill), style.Gap(12)).Children(func() {
					if a.panels.detail.busy && a.panels.detail.task == nil {
						ui.Text(i18n.T("loading")).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3))
					}
					if a.panels.detail.failed != "" {
						ui.Text(a.panels.detail.failed).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Destructive), style.MaxLines(4))
					}
					if task := a.panels.detail.task; task != nil {
						a.taskFacts(t, task)
						// How far along it is comes before what it was asked: the input can be
						// four hundred lines of JSON, and the stages pushed under it were only
						// reachable by scrolling past the one thing nobody opens this for.
						a.taskAsked(t, task)
						a.taskActiveTools(t, task)
						a.taskStages(t, task)
						a.taskRawInput(t, task)
						a.taskOutcome(t, task)
					}
				})
			})
			// Stopping is the one thing here that cannot be undone, so it does not sit
			// eight points from the button every hand reaches for: it takes the far
			// end of the row, and close keeps the near one.
			// A routine asleep on a clock is the one task whose setting a person can
			// change from here, so it takes the far end beside stop. While the
			// picker is open it replaces the row: a schedule written as a command
			// line is a syntax to remember, and the shape of a routine's clock is
			// four choices deep.
			if a.panels.detail.editing {
				ui.Column().Style(style.Width(style.Fill), style.Gap(8)).Children(func() {
					ui.Segmented(a.bindInt(&a.panels.detail.freq),
						i18n.T("freqDaily"), i18n.T("freqWeekdays"),
						i18n.T("freqWeekly"), i18n.T("freqEvery"))
					ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
						if a.panels.detail.freq == 3 {
							ui.NumberInput(a.bindFloat(&a.panels.detail.every), 1, 24, 1)
							ui.Text(i18n.T("freqHours")).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3))
						} else {
							ui.TimeInput(a.bindTime(&a.panels.detail.at))
						}
						ui.Row().Style(style.Grow(1))
						a.dialogButton(t, i18n.T("save"), true, func() {
							a.submitReschedule()
						})
						a.dialogButton(t, i18n.T("cancel"), false, func() {
							a.panels.detail.editing = false
							a.panels.detail.saveErr = ""
							a.invalidate()
						})
					})
				})
				if a.panels.detail.saveErr != "" {
					ui.Text(a.panels.detail.saveErr).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Destructive), style.MaxLines(3))
				}
			} else {
				// Right-aligned like every other dialog: the verbs a person came for
				// sit together, and the dismiss keeps the near corner. Stopping used to
				// float in the middle of the row, which read as a third option rather
				// than an action on the task.
				ui.Row().Style(style.Width(style.Fill), style.Justify(style.End), style.Gap(8)).Children(func() {
					if a.panels.detail.canReschedule() {
						a.dialogButton(t, i18n.T("taskReschedule"), false, func() {
							if a.panels.detail.startReschedule(a.workspace.now) {
								a.invalidate()
							}
						})
					}
					if a.canStop() {
						a.dialogButton(t, i18n.T("taskStop"), false, func() {
							a.stopTask(a.panels.detail.id, false)
						})
					}
					if a.canClose() {
						a.dialogButton(t, i18n.T("taskClose"), false, func() {
							a.stopTask(a.panels.detail.id, true)
						})
					}
					// Dismiss, not close: 关闭任务 now means what it says.
					a.dialogButton(t, i18n.T("taskDismiss"), true, func() {
						a.closeModal(modalTaskDetail)
					})
				})
			}
		})
	})
}

// detailTitle names what the dialog is about before anything has arrived: the
// bridge's title when it has one, the task's kind until then.
func (a *App) detailTitle() string {
	if a.panels.detail.task != nil && a.panels.detail.task.Title != "" {
		return a.panels.detail.task.Title
	}
	for _, task := range a.workspace.tasks {
		if task.ID == a.panels.detail.id {
			if title := a.taskTitle(task); title != "" {
				return title
			}
		}
	}
	return i18n.T("taskDetail")
}

// canStop is whether stopping would do anything: a terminal task has nothing
// left to abort, and a stop already in flight needs no second one.
func (a *App) canStop() bool {
	task := a.panels.detail.task
	if task == nil || task.AbortRequested || a.panels.detail.stopping {
		return false
	}
	return taskStoppable(task.Status)
}

// canClose is whether closing would do anything: an asleep task or one waiting
// at a gate has no work in flight to abort, only a place in the list to give up.
func (a *App) canClose() bool {
	task := a.panels.detail.task
	if task == nil || task.AbortRequested || a.panels.detail.stopping {
		return false
	}
	return taskClosable(task.Status)
}

// cancelTaskOffRail is a stop or a close asked for from a rail row. There is no
// dialog to fill, so the answer becomes a notice; the row itself leaves on the
// next snapshot, when the bridge has marked the task terminal.
func (a *App) cancelTaskOffRail(id int) {
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		if err := a.api.CancelTask(ctx, id); err != nil {
			a.post(noticeEvent{notice: i18n.T("taskCloseFailed") + ": " + err.Error()})
			return
		}
		a.post(noticeEvent{notice: i18n.T("taskCloseRequested")})
	}()
}

// taskStateBadge is the task's liveness in one word, colored like the rail's
// running dot.
func (a *App) taskStateBadge(t theme.Tokens) {
	if a.panels.detail.task == nil {
		return
	}
	label, color := taskStatusLabel(t, a.panels.detail.task)
	ui.Text(label).Style(style.FontSize(theme.TextMicro), style.FontWeight(600), style.TextColor(color), style.Height(20), style.Padding(0, 8), style.Radius(theme.RadiusChip), style.Background(t.Field))
}

// taskFacts is the four answers a task's header should give: what kind, which
// chat, since when, until when.
func (a *App) taskFacts(t theme.Tokens, task *api.TaskDetail) {
	ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
		a.fact(t, i18n.T("taskKind"), taskKindLabel(task.Kind))
		if task.ConversationID != 0 {
			a.fact(t, i18n.T("taskChat"), a.chatName(task.ConversationID))
		}
		if task.StartedAt > 0 {
			a.fact(t, i18n.T("taskStarted"),
				unixTime(task.StartedAt).Format("01-02 15:04")+" · "+since(a.workspace.now, unixTime(task.StartedAt)))
		}
		if task.Until > 0 {
			a.fact(t, i18n.T("taskNext"), unixTime(task.Until).Format("01-02 15:04"))
		}
		if line := scheduleText(task.Input); line != "" {
			a.fact(t, i18n.T("taskSchedule"), line)
		}
		if task.Background {
			a.fact(t, i18n.T("taskMode"), i18n.T("taskBackground"))
		}
		a.fact(t, i18n.T("taskID"), itoa(task.ID))
		// A stop is not a close: the turn ends, the chat and the files stay where
		// they are. Saying it out loud is the difference between a paused task
		// and one the user thinks they threw away.
		if task.AbortRequested || task.Status == "aborted" || task.Status == "canceled" {
			a.fact(t, i18n.T("taskStopped"), i18n.T("taskStopLeaves"))
		}
	})
}

func (a *App) fact(t theme.Tokens, label, value string) {
	ui.Row().Style(style.Width(style.Fill), style.Gap(12), style.Align(style.Start)).Children(func() {
		ui.Text(label).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.Width(66))
		ui.Text(value).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink), style.MaxLines(2), style.Grow(1))
	})
}

// taskActiveTools lists the toolbox calls the bridge reports as running, each
// with its own interrupt button so one command can be stopped without aborting
// the task.
func (a *App) taskActiveTools(t theme.Tokens, task *api.TaskDetail) {
	if len(task.ActiveTools) == 0 {
		return
	}
	ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
		ui.Text(i18n.T("activeTool")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3))
		for _, tool := range task.ActiveTools {
			ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
				ui.Text(tool.Tool).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink), style.MaxLines(1))
				ui.Text(shortDuration(time.Duration(tool.ElapsedMs)*time.Millisecond)).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
				if tool.LastLine != "" {
					ui.Text(oneLine(tool.LastLine)).Style(style.Grow(1), style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
				} else {
					ui.Row().Style(style.Grow(1))
				}
				a.cardButton(t, i18n.T("interruptTool"), false, tool.CallID, func() { a.interruptTool(tool.CallID) })
			})
		}
	})
}

// taskBrief is the words a task carried, pulled out of its input: the sentence
// a person wrote, and the command a watch runs. A routine's input is config —
// schedule, surface, anchor, notifier — and the two fields worth reading were
// buried in the middle of a screen of JSON.
func taskBrief(input json.RawMessage) (asked, watch string) {
	var raw struct {
		Text   json.RawMessage `json:"text"`
		Prompt json.RawMessage `json:"prompt"`
		Watch  *struct {
			Cmd string `json:"cmd"`
		} `json:"watch"`
	}
	if len(input) == 0 || json.Unmarshal(input, &raw) != nil {
		return "", ""
	}
	asked = jsonWords(raw.Text)
	if asked == "" {
		asked = jsonWords(raw.Prompt)
	}
	if raw.Watch != nil {
		watch = strings.TrimSpace(raw.Watch.Cmd)
	}
	return asked, watch
}

// jsonWords is a field read as prose: the string itself when the kind kept one,
// and nothing when it kept a structure this dialog would have to guess at.
func jsonWords(field json.RawMessage) string {
	var text string
	if len(field) == 0 || json.Unmarshal(field, &text) != nil {
		return ""
	}
	return strings.TrimSpace(text)
}

// taskAsked is what the task was asked, in the words it was asked in.
func (a *App) taskAsked(t theme.Tokens, task *api.TaskDetail) {
	asked, watch := taskBrief(task.Input)
	if asked == "" && watch == "" {
		return
	}
	ui.Column().Style(style.Width(style.Fill), style.Gap(8)).Children(func() {
		if asked != "" {
			ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
				ui.Text(i18n.T("taskAsked")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3))
				ui.Text(asked).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink), style.MaxLines(16))
			})
		}
		if watch != "" {
			ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
				ui.Text(i18n.T("taskWatch")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3))
				ui.Text(watch).Style(style.Font(monoFont), style.FontSize(theme.TextMicro), style.TextColor(t.Ink2), style.MaxLines(6), style.Padding(8), style.Radius(theme.RadiusControl), style.Background(t.Field))
			})
		}
	})
}

// taskRawInput is the input as the bridge kept it, folded: it is JSON because a
// kind decides its own shape, and a dialog that guessed at fields would show
// nothing for the kinds it guessed wrong about — but the record is a reference,
// not the thing most tasks are read for.
func (a *App) taskRawInput(t theme.Tokens, task *api.TaskDetail) {
	text := rawText(task.Input)
	if text == "" {
		return
	}
	if !a.panels.detail.rawInput {
		a.foldLink(t, icons.ChevronRight, i18n.T("taskRawInput"), func() {
			a.panels.detail.rawInput = true
		})
		return
	}
	ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
		a.foldLink(t, icons.ChevronDown, i18n.T("taskRawHide"), func() {
			a.panels.detail.rawInput = false
		})
		// 400 lines is a guard against a pasted file, not a summary: the dialog
		// scrolls, so the whole input is one flick away.
		ui.Text(clipLines(text, 400)).Style(style.Font(monoFont), style.FontSize(theme.TextMicro), style.TextColor(t.Ink), style.MaxLines(400), style.Padding(8), style.Radius(theme.RadiusControl), style.Background(t.Field))
	})
}

// foldLink is a quiet way in and out of a block: a caret and a word, sized to
// the word, so it reads as a link rather than as a third button in the row.
func (a *App) foldLink(t theme.Tokens, caret *ui.SVG, label string, onToggle func()) {
	link := ui.ButtonBase().Style(style.Height(20), style.Padding(0, 4), style.Radius(theme.RadiusChip), style.Justify(style.Start), style.Align(style.Center), style.Gap(4), style.Cursor(style.CursorPointer))
	link = link.Style(style.Hover(style.Background(t.Field)))
	link.Children(func() {
		ui.Icon(caret).Style(style.Width(10), style.Height(10)).Style(style.TextColor(t.Ink3))
		ui.Text(label).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
	})
	link.OnClick(func() {
		onToggle()
		a.invalidate()
	})
}

// taskOutcome is what the last run produced, which is the only evidence a
// finished task leaves behind.
func (a *App) taskOutcome(t theme.Tokens, task *api.TaskDetail) {
	text := rawText(task.Outcome)
	if text == "" {
		return
	}
	ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
		ui.Text(i18n.T("taskOutcome")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3))
		ui.Text(clipLines(text, 120)).Style(style.Font(monoFont), style.FontSize(theme.TextMicro), style.TextColor(t.Ink), style.MaxLines(120), style.Padding(8), style.Radius(theme.RadiusControl), style.Background(t.Field))
	})
}

// taskStageRow is one line of the run as the dialog draws it: a child, or the
// task's own turn when it spawned nothing.
type taskStageRow struct {
	conv   int
	title  string
	state  string
	status stageStatus
	steps  []api.TaskLogStep
	more   int
	open   bool

	// inline rows have nowhere to open to: they are one step, and hiding it
	// behind a click would cost the answer more than it saves the dialog.
	inline bool
}

// The two columns a stage's trailing facts sit in. Fixed, because a state word
// that shifts 13 points left on the one row carrying a failure count stops
// reading as a column — and that is the row the eye goes to first.
const (
	stageStateWidth float32 = 34
	stageFailWidth  float32 = 22
)

// taskStages reads the run as a timeline. The child list said how far each stage
// got; these rows say what it did, because "写测试 · 跑了 · 2 步" never told
// anyone which command went red at 03:40.
func (a *App) taskStages(t theme.Tokens, task *api.TaskDetail) {
	rows := a.stageRows(task)
	if len(rows) == 0 {
		return
	}
	ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
		ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
			// Indented to where the stage titles start, so the heading names the
			// list under it instead of sitting 18 points out in the margin.
			ui.Row().Style(style.Gap(8), style.Align(style.Center), style.Padding(0, 0, 0, 20)).Children(func() {
				ui.Text(i18n.T("taskSteps")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3))
				if a.anyClickable(rows) {
					// The dot keeps the hint from reading as one sentence with the label
					// ("步骤点一行看它做了什么") — same size and colour, 8pt apart.
					ui.Text("· "+i18n.T("taskStepsHint")).Style(style.FontSize(theme.TextFine), style.TextColor(t.Ink3), style.MaxLines(1))
				}
			})
			// The count sits at the row's end, on the same edge as the badge above
			// it: "how far along" is a header fact, not part of the hint.
			ui.Row().Style(style.Grow(1))
			taskProgress(t, task.SubAgents)
		})
		for i := range rows {
			row := rows[i]
			clickable := len(row.steps) > 0 && row.conv != 0 && !row.inline
			// Left padding only: the right padding kept this row's content on 799
			// while every other column in the dialog ended on 803.
			line := ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center), style.Height(22), style.Radius(theme.RadiusChip), style.Padding(0, 4))
			if clickable {
				line = line.Style(style.Cursor(style.CursorPointer))
				if row.open {
					line = line.Style(style.Background(t.Field))
				}
				conv := row.conv
				line.OnClick(func() {
					if a.panels.detail.expanded == conv {
						a.panels.detail.expanded = 0
					} else {
						a.panels.detail.expanded = conv
					}
					a.invalidate()
				})
			}
			line.Children(func() {
				glyph := " "
				if clickable {
					glyph = "▸"
					if row.open {
						glyph = "▾"
					}
				}
				ui.Text(glyph).Style(style.FontSize(theme.TextFine), style.TextColor(t.Ink3), style.Width(8))
				ui.Text(row.title).Style(style.FontSize(theme.TextRow), style.TextColor(t.Ink), style.MaxLines(1), style.Grow(1))
				// The state word is the only thing on this row that says whether
				// to stop reading, so it carries the colour the bar gives it. All
				// four words in muted grey made "阶段 2 失败" look like "已结束".
				color := t.Ink3
				switch row.status {
				case stageFailed:
					color = t.Destructive
				case stageRunning:
					color = t.Warning
				}
				ui.Text(row.state).Style(style.FontSize(theme.TextFine), style.TextColor(color), style.MaxLines(1), style.Width(stageStateWidth), style.TextAlign(style.End), style.NoShrink(true))
				failures := failedSteps(row.steps)
				mark := ""
				if failures > 0 {
					mark = "✗ " + itoa(failures)
				}
				ui.Text(mark).Style(style.FontSize(theme.TextFine), style.TextColor(t.Destructive), style.MaxLines(1), style.Width(stageFailWidth), style.TextAlign(style.End), style.NoShrink(true))
			})
			if row.open || row.inline {
				ui.Column().Key("task-stage:" + itoa(row.conv)).Style(style.Width(style.Fill)).Style(collapseTransition()).Children(func() {
					a.taskStepList(t, row.steps, row.more)
				})
			}
		}
	})
}

// stageRows is the list a task's dialog draws. A task with children is read
// through them — that is where a pipeline's work happens. A task without them
// is its own transcript, which is every ordinary turn.
func (a *App) stageRows(task *api.TaskDetail) []taskStageRow {
	rows := []taskStageRow{}
	// The row that started the task comes first, above its stages: "this ran
	// because the agent picked the delegate skill" is the sentence a step list
	// without it cannot say.
	for _, stage := range a.panels.detail.log {
		if !stage.Start || len(stage.Steps) == 0 {
			continue
		}
		rows = append(rows, taskStageRow{
			title:  i18n.T("taskStartedFrom"),
			steps:  stage.Steps,
			inline: true,
		})
	}
	if len(task.SubAgents) > 0 {
		for _, child := range task.SubAgents {
			row := taskStageRow{conv: child.ConversationID, title: child.Title,
				state: taskStateText(child.State), status: stageStatusOf(child.State)}
			if stage := a.stageOf(child.ConversationID); stage != nil {
				row.steps, row.more = stage.Steps, stage.More
				if row.title == "" {
					row.title = stage.Role
				}
			}
			if row.title == "" {
				row.title = i18n.T("taskKind")
			}
			row.open = row.conv != 0 && a.panels.detail.expanded == row.conv
			rows = append(rows, row)
		}
		return rows
	}
	for _, stage := range a.panels.detail.log {
		if !stage.Parent || stage.Start {
			continue
		}
		rows = append(rows, taskStageRow{
			conv:   stage.ConversationID,
			title:  i18n.T("taskDid"),
			state:  taskStateText(task.Status),
			status: stageStatusOf(task.Status),
			steps:  stage.Steps,
			more:   stage.More,
			open:   a.panels.detail.expanded == stage.ConversationID,
		})
	}
	return rows
}

// stageOf is a conversation's part of the run, once the log has arrived.
func (a *App) stageOf(conv int) *api.TaskLogStage {
	for i := range a.panels.detail.log {
		if a.panels.detail.log[i].ConversationID == conv {
			return &a.panels.detail.log[i]
		}
	}
	return nil
}

// anyClickable is whether the hint under the header is true: a list of inline
// rows has nothing to open.
func (a *App) anyClickable(rows []taskStageRow) bool {
	for _, row := range rows {
		if len(row.steps) > 0 && !row.inline {
			return true
		}
	}
	return false
}

func failedSteps(steps []api.TaskLogStep) int {
	n := 0
	for _, step := range steps {
		if step.State == "failed" {
			n++
		}
	}
	return n
}

// taskStepList is one stage's calls, indented under its row. Twenty is the most
// a dialog can hold beside everything else; the tail is what survives, because a
// run ends where the trouble is.
func (a *App) taskStepList(t theme.Tokens, steps []api.TaskLogStep, more int) {
	const shown = 20
	kept := steps
	if len(kept) > shown {
		more += len(kept) - shown
		kept = kept[len(kept)-shown:]
	}
	ui.Column().Style(style.Width(style.Fill), style.Gap(4), style.Padding(0, 0, 0, 20)).Children(func() {
		for _, step := range kept {
			a.taskStepRow(t, step)
		}
		if more > 0 {
			ui.Text(i18n.TF("taskStepMore", map[string]any{"n": more})).
				Style(style.FontSize(theme.TextFine), style.TextColor(t.Ink3))
		}
	})
}

// taskStepRow is one call. A tool call that has something to show opens: the
// row is the index line, and what the tool was told and answered sits under it.
// A reply in words has nothing to open and stays one line.
func (a *App) taskStepRow(t theme.Tokens, step api.TaskLogStep) {
	openable := step.Kind == "tool" && (step.Args != "" || step.Output != "")
	open := openable && a.panels.detail.stepOpen[step.ID]
	line := ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Start))
	if openable {
		line = line.Style(style.Cursor(style.CursorPointer))
		line.OnClick(func() {
			if a.panels.detail.stepOpen == nil {
				a.panels.detail.stepOpen = map[int]bool{}
			}
			a.panels.detail.stepOpen[step.ID] = !a.panels.detail.stepOpen[step.ID]
			a.invalidate()
		})
	}
	line.Children(func() {
		glyph, color := "✓", t.Ink3
		switch step.State {
		case "failed":
			glyph, color = "✗", t.Destructive
		case "running":
			glyph, color = "·", t.Warning
		}
		ui.Text(glyph).Style(style.FontSize(theme.TextFine), style.TextColor(color), style.Width(10))
		if step.Kind == "say" {
			ui.Text(step.Text).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(2), style.Grow(1))
			return
		}
		ui.Text(step.Tool).Style(style.Font(monoFont), style.FontSize(theme.TextFine), style.TextColor(t.Ink), style.MaxLines(1))
		ui.Text(step.Label).Style(style.Font(monoFont), style.FontSize(theme.TextFine), style.TextColor(t.Ink3), style.MaxLines(1), style.Grow(1))
		caret := " "
		if openable {
			caret = "▸"
			if open {
				caret = "▾"
			}
		}
		// Brighter than the label: at 8pt muted grey the caret read as dirt at
		// the end of the row, and a row nobody can tell is openable is a row
		// nobody opens.
		caretColor := t.Ink3
		if openable {
			caretColor = t.Ink.Alpha(0.7)
		}
		ui.Text(caret).Style(style.FontSize(theme.TextSmall), style.TextColor(caretColor), style.Width(11), style.NoShrink(true))
	})
	if !open {
		return
	}
	// Indented to where the tool's name starts, so the blocks read as part of
	// the row they belong to rather than as another step.
	ui.Column().Style(style.Width(style.Fill), style.Gap(4), style.Padding(4, 0, 4, 32)).Children(func() {
		if step.Args != "" {
			ui.Text(i18n.T("taskStepArgs")).Style(style.FontSize(theme.TextFine), style.TextColor(t.Ink3))
			ui.Text(clipLines(step.Args, 10)).Style(style.Font(monoFont), style.FontSize(theme.TextFine), style.TextColor(t.Ink3), style.MaxLines(10), style.Width(style.Fill), style.Padding(8), style.Radius(theme.RadiusChip), style.Background(t.Field))
		}
		if step.Output != "" {
			label, color := i18n.T("taskStepOutput"), t.Ink3
			if step.State == "failed" {
				label, color = i18n.T("taskStepError"), t.Destructive
			}
			ui.Text(label).Style(style.FontSize(theme.TextFine), style.TextColor(color))
			ui.Text(clipLines(step.Output, 12)).Style(style.Font(monoFont), style.FontSize(theme.TextFine), style.TextColor(t.Ink3), style.MaxLines(12), style.Width(style.Fill), style.Padding(8), style.Radius(theme.RadiusChip), style.Background(t.Field))
		}
	})
}

// taskStatusLabel puts a state into words and gives it the color the rail would
// have used: running is amber, a sleep is quiet, an end is a check.
func taskStatusLabel(t theme.Tokens, task *api.TaskDetail) (string, style.Color) {
	fg, dim := t.Warning, t.Ink3
	switch task.Status {
	case "running", "working":
		return i18n.T("taskRunning"), fg
	case "waiting", "queued":
		return i18n.T("taskQueued"), fg
	case "sleeping":
		if task.Until > 0 {
			return i18n.T("taskSleeping"), dim
		}
		return i18n.T("taskSleepingNoTime"), dim
	}
	if task.AbortRequested {
		return i18n.T("taskAborted"), dim
	}
	return i18n.T("taskDone"), dim
}

// taskStateText puts a child's state into the same words as the parent's: a
// Chinese interface with an English "running" in it reads like a bug.
func taskStateText(state string) string {
	switch state {
	case "running", "working":
		return i18n.T("taskRunning")
	case "waiting", "queued", "pending":
		return i18n.T("taskQueued")
	case "done", "finished", "terminal":
		return i18n.T("taskDone")
	case "failed", "error":
		return i18n.T("taskFailed")
	}
	return state
}

// chatName is a rail title for a conversation id, for the one place a dialog
// needs to say which chat a task belongs to.
func (a *App) chatName(convID int) string {
	for _, s := range a.surfaceSnapshot() {
		if s.ConversationID == convID {
			if s.Title != "" {
				return s.Title
			}
			return "#" + itoa(convID)
		}
	}
	return "#" + itoa(convID)
}

// since says how long ago something started, in the rail's own words.
func since(now, at time.Time) string {
	if at.IsZero() || now.Before(at) {
		return i18n.T("justNow")
	}
	gap := now.Sub(at)
	switch {
	case gap < time.Minute:
		return i18n.T("justNow")
	case gap < time.Hour:
		return i18n.TF("minutesAgo", map[string]any{"n": int(gap.Minutes())})
	case gap < 24*time.Hour:
		return i18n.TF("hoursAgo", map[string]any{"n": int(gap.Hours())})
	}
	return i18n.TF("daysAgo", map[string]any{"n": int(gap.Hours() / 24)})
}

// rawText is a raw message as the dialog shows it: the value re-indented when it
// is JSON, and nothing at all when the bridge kept nothing.
func rawText(raw json.RawMessage) string {
	text := strings.TrimSpace(string(raw))
	if text == "" || text == "null" || text == "{}" || text == "[]" {
		return ""
	}
	return prettyJSON(text)
}

// clipLines keeps the first n lines of a block. The callers pick n as a guard
// against a pasted document, not as a summary: the dialog scrolls, so a task's
// input is readable down to its last field.
func clipLines(text string, n int) string {
	lines := strings.Split(text, "\n")
	if len(lines) <= n {
		return text
	}
	kept := strings.Join(lines[:n], "\n")
	if utf8.RuneCountInString(kept) > 4000 {
		kept = string([]rune(kept)[:4000])
	}
	return kept + "\n…"
}
