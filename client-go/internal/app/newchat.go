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
	ui.Dialog(a.bindBool(&a.newChatPanel.open), func(panel ui.Element) {
		ui.Column().Style(s.Width(400), s.Padding(16), s.Gap(12), s.Radius(theme.RadiusWindow), s.Background(t.Surface), s.BorderWidth(1), s.BorderColor(t.Line), s.Shadow(s.BoxShadow{X: 0, Y: 12, Blur: 40, Spread: 0, Color: s.RGBA(0, 0, 0, 0.18)})).
			Children(func() {
				ui.Text(i18n.T("newChatTitle")).Style(s.FontSize(theme.TextTitle), s.FontWeight(600), s.TextColor(t.Ink))
				ui.Text(i18n.T("newChatProject")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					a.newChatProjectRow(t, "", i18n.T("newChatSandbox"))
					for _, project := range a.projects.items {
						a.newChatProjectRow(t, project.ID, project.Name)
					}
				})
				ui.Text(i18n.T("newChatBranch")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
				ui.Row().Style(s.Width(s.Fill), s.Height(34), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Align(s.Center), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft)).Children(func() {
					field := ui.TextInput(a.bindStr(&a.newChatPanel.branch)).
						Placeholder(i18n.T("branchNamePlaceholder"))
					field.Style(s.FontSize(theme.TextRow), s.Height(24), s.Grow(1), s.Font(monoFont))
					field.OnSubmit(func() { a.createNewChat() })
				})
				ui.Text(i18n.T("newChatBranchHint")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(2))
				if a.newChatPanel.failed != "" {
					ui.Text(a.newChatPanel.failed).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Red), s.MaxLines(3))
				}
				ui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Align(s.Center), s.Gap(8)).Children(func() {
					if a.newChatPanel.busy {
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
	if on {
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
		ui.Text(label).Style(s.FontSize(theme.TextRow), s.FontWeight(s.Weight(weight)), s.TextColor(colour), s.MaxLines(1))
	})
}
