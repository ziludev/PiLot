package app

import (
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// agentsChip is the header's way into the named collaborators for this chat.
// A green dot means one is working, a red dot means one failed.
func (a *App) agentsChip(t theme.Tokens, agents []protocol.Agent) {
	working, failed := false, false
	for _, agent := range agents {
		if agent.Status == "working" {
			working = true
		}
		if agent.Status == "failed" {
			failed = true
		}
	}
	background := t.Surface
	if a.workspace.agentsOpen {
		background = t.Secondary
	}
	chip := ui.ButtonBase().Key("agents-chip").Style(style.Height(24), style.Padding(0, 8), style.Radius(theme.RadiusChip), style.Background(background), style.BorderWidth(1), style.BorderColor(t.Line), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer), style.Gap(4))
	chip.Children(func() {
		ui.Icon(icons.Checklist).Style(style.Width(11), style.Height(11)).Style(style.TextColor(t.Ink2))
		ui.Text(i18n.TF("agentsChip", map[string]any{"n": len(agents)})).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
		if working {
			ui.Box().Style(style.Width(6), style.Height(6), style.Radius(3), style.Background(t.Green))
		}
		if failed {
			ui.Box().Style(style.Width(6), style.Height(6), style.Radius(3), style.Background(t.Red))
		}
	})
	chip.OnClick(func() {
		a.workspace.agentsOpen = !a.workspace.agentsOpen
		a.invalidate()
	})
}

// agentsPanel lists the collaborators under the header. Clicking a row opens
// that collaborator's own transcript and the header offers a way back.
func (a *App) agentsPanel(t theme.Tokens) {
	th := a.workspace.threads[a.workspace.active]
	if !a.workspace.agentsOpen || th == nil || len(th.agents) == 0 {
		return
	}
	ui.Column().Key("agents-panel").Style(style.Width(style.Fill), style.Padding(8, 16, 12, 16), style.Gap(4), style.Background(t.Surface), style.BorderWidth(1), style.BorderColor(t.LineSoft)).Children(func() {
		for _, agent := range th.agents {
			a.agentRow(t, agent)
		}
	})
}

func (a *App) agentRow(t theme.Tokens, agent protocol.Agent) {
	row := ui.ButtonBase().Key("agent-row:"+agent.Name).Style(style.Width(style.Fill), style.Padding(8), style.Radius(theme.RadiusControl), style.Cursor(style.CursorPointer), style.Hover(style.Background(t.Hover)))
	row.Children(func() {
		ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
			ui.Text(agent.Name).Style(style.FontSize(theme.TextSmall), style.FontWeight(600), style.TextColor(t.Ink), style.MaxLines(1))
			ui.Text(agent.Role).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
			statusColor := t.Ink3
			switch agent.Status {
			case "working":
				statusColor = t.Green
			case "failed":
				statusColor = t.Red
			}
			ui.Text(agentStatusLabel(agent.Status)).Style(style.FontSize(theme.TextMicro), style.FontWeight(500), style.TextColor(statusColor), style.MaxLines(1))
			ui.Spacer()
			if agent.ConversationID != 0 {
				ui.Text("#"+itoa(agent.ConversationID)).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
			}
		})
		summary := agent.Current
		if summary == "" {
			summary = agent.Last
		}
		if summary != "" {
			ui.Text(oneLine(summary)).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink2), style.MaxLines(1))
		}
	})
	row.OnClick(func() {
		a.openAgentConversation(agent.ConversationID, agent.Name)
	})
}

func agentStatusLabel(status string) string {
	switch status {
	case "working":
		return i18n.T("agentStatusWorking")
	case "failed":
		return i18n.T("agentStatusFailed")
	default:
		return i18n.T("agentStatusIdle")
	}
}

// openAgentConversation jumps to a collaborator's chat and remembers where to
// come back to.
func (a *App) openAgentConversation(convID int, name string) {
	if convID == 0 || convID == a.workspace.active {
		return
	}
	if a.workspace.agentReturn == 0 {
		a.workspace.agentReturn = a.workspace.active
	}
	a.workspace.agentLabel = name
	a.workspace.agentsOpen = false
	a.workspace.agentJump = true
	a.selectConversation(convID)
	a.workspace.agentJump = false
	a.invalidate()
}

// backToMain returns from a collaborator's transcript to the chat that opened
// the agents list.
func (a *App) backToMain() {
	target := a.workspace.agentReturn
	a.workspace.agentLabel = ""
	if target == 0 || target == a.workspace.active {
		a.workspace.agentReturn = 0
		return
	}
	a.selectConversation(target)
	a.invalidate()
}
