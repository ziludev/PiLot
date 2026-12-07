package app

import (
	"context"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/theme"
)

// The new-chat dialog exists because a chat's branch is now a person's choice: one
// requirement can span several projects, and the name is what ties them together.
// The default stays one click away — an empty field keeps the derived branch.

type newChatState struct {
	open    bool
	project string
	branch  string
	busy    bool
	failed  string
}

// openNewChat shows the dialog with the built-in workspace already chosen.
func (a *App) openNewChat() {
	a.newChatPanel.open = true
	a.newChatPanel.branch = ""
	a.newChatPanel.failed = ""
	a.newChatPanel.busy = false
	if !a.projects.loaded {
		a.loadProjects()
	}
	a.invalidate()
}

// createNewChat starts the chat the dialog describes, then closes it.
func (a *App) createNewChat() {
	if a.newChatPanel.busy || a.api == nil {
		return
	}
	project := a.newChatPanel.project
	branch := strings.TrimSpace(a.newChatPanel.branch)
	a.newChatPanel.busy = true
	a.newChatPanel.failed = ""
	a.invalidate()
	client := a.api
	ctx := a.ctx
	go func() {
		call, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		convID, _, err := client.NewConversationWithBranch(call, project, branch)
		a.post(event{kind: evNewChat, convID: convID, err: err})
	}()
}

// applyNewChat closes the dialog and opens the chat it made.
func (a *App) applyNewChat(convID int, err error) {
	a.newChatPanel.busy = false
	if err != nil {
		a.newChatPanel.failed = err.Error()
		a.invalidate()
		return
	}
	a.newChatPanel.open = false
	a.newChatPanel.branch = ""
	a.requestRefresh()
	a.post(event{kind: evSelect, convID: convID})
	a.invalidate()
}

// newChatDialog draws the dialog: which project, which branch, and the two answers.
func (a *App) newChatDialog(t theme.Tokens) {
	if !a.newChatPanel.open {
		return
	}
	// TODO(mygo 1.0): ui.Modal takes a signal in 1.0, not a pointer: keep a.newChatPanel.open in a *ui.Signal and pass it
	// TODO(mygo 1.0): ui.Modal is gone: use ui.Dialog(open, func(panel ui.Element) { … })
	ui.Dialog(a.bindBool(&a.newChatPanel.open), func(panel ui.Element) {
		// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		// TODO(mygo 1.0): .Style(s.Border(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Column().Style(s.Width(400), s.Padding(16), s.Gap(12), s.Radius(theme.RadiusWindow), s.Background(t.Surface), s.BorderWidth(1), s.BorderColor(t.Line), s.Shadow(s.BoxShadow{X: 0, Y: 12, Blur: 40, Spread: 0, Color: s.RGBA(0, 0, 0, 0.18)})).
			Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("newChatTitle")).Style(s.FontSize(theme.TextTitle), s.FontWeight(600), s.TextColor(t.Ink))
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("newChatProject")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					a.newChatProjectRow(t, "", i18n.T("newChatSandbox"))
					for _, project := range a.projects.items {
						a.newChatProjectRow(t, project.ID, project.Name)
					}
				})
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("newChatBranch")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
				// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				// TODO(mygo 1.0): .Style(s.Border(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Row().Style(s.Width(s.Fill), s.Height(34), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Align(s.Center), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft)).Children(func() {
					// TODO(mygo 1.0): ui.TextInputBase takes a signal in 1.0, not a pointer: keep a.newChatPanel.branch in a *ui.Signal and pass it
					field := ui.TextInput(a.bindStr(&a.newChatPanel.branch)).
						Placeholder(i18n.T("branchNamePlaceholder"))
					field.Style(s.FontSize(theme.TextRow), s.Height(24), s.Grow(1), s.Font(monoFont))
					field.OnSubmit(func() { a.createNewChat() })
				})
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("newChatBranchHint")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(2))
				// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
				if a.newChatPanel.failed != "" {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Red)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(a.newChatPanel.failed).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Red), s.MaxLines(3))
				}
				ui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Align(s.Center), s.Gap(8)).Children(func() {
					// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
					if a.newChatPanel.busy {
						// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
						ui.Spinner().Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
					}
					a.dialogButton(t, i18n.T("cancel"), false, func() { a.newChatPanel.open = false })
					a.dialogButton(t, i18n.T("newChatCreate"), true, a.createNewChat)
				})
			})
	})
}

// newChatProjectRow is one choice of project, with the chosen one filled in.
func (a *App) newChatProjectRow(t theme.Tokens, id, label string) {
	on := a.newChatPanel.project == id
	row := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(28), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Align(s.Center), s.Justify(s.Start), s.Cursor(s.CursorPointer))
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	if on {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		row = row.Style(s.Background(t.Field))
	} else {
		row = row.Style(s.Hover(s.Background(t.Hover)))
	}
	row.OnClick(func() {
		a.newChatPanel.project = id
		a.invalidate()
	})
	row.Children(func() {
		colour, weight := t.Ink2, 500
		if on {
			colour, weight = t.Ink, 600
		}
		// TODO(mygo 1.0): .Style(s.TextColor(colour)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(label).Style(s.FontSize(theme.TextRow), s.FontWeight(s.Weight(weight)), s.TextColor(colour), s.MaxLines(1))
	})
}
