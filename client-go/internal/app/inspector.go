package app

import (
	"fmt"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
)

type inspectorTabKind int

const (
	inspectorRun inspectorTabKind = iota
	inspectorChanges
	inspectorMemory
)

const inspectorWidth = 340

// openInspector shows the right-side session inspector on one tab. Only one
// right-hand panel exists in chat: opening the inspector closes the projects
// drawer and vice versa.
func (a *App) openInspector(tab inspectorTabKind) {
	a.panels.inspectorOpen = true
	a.panels.inspectorTab = tab
	a.panels.drawer = drawerNone
	a.refreshInspectorTab(tab)
	a.invalidate()
}

func (a *App) closeInspector() {
	if !a.panels.inspectorOpen {
		return
	}
	a.panels.inspectorOpen = false
	a.invalidate()
}

func (a *App) toggleInspector() {
	if a.panels.inspectorOpen {
		a.closeInspector()
		return
	}
	a.openInspector(inspectorRun)
}

func (a *App) setInspectorTab(tab inspectorTabKind) {
	if !a.panels.inspectorOpen {
		a.openInspector(tab)
		return
	}
	if a.panels.inspectorTab == tab {
		return
	}
	a.panels.inspectorTab = tab
	a.refreshInspectorTab(tab)
	a.invalidate()
}

func (a *App) refreshInspectorTab(tab inspectorTabKind) {
	switch tab {
	case inspectorRun:
		if a.workspace.active != 0 {
			a.refreshChanges()
		}
	case inspectorChanges:
		a.refreshChanges()
	case inspectorMemory:
		a.panels.mem.saved = ""
		a.loadMemory()
	}
}

func (a *App) inspectorView(t theme.Tokens) {
	if !a.panels.inspectorOpen {
		return
	}
	ui.Column().Key("inspector").Style(s.Width(inspectorWidth), s.Shrink(1), s.MinWidth(300), s.Height(s.Fill), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip)).Children(func() {
		a.inspectorTabBar(t)
		ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
		switch a.panels.inspectorTab {
		case inspectorChanges:
			a.changesView(t)
		case inspectorMemory:
			a.memoryView(t)
		default:
			a.inspectorRunView(t)
		}
	})
}

func (a *App) inspectorTabBar(t theme.Tokens) {
	ui.Row().Style(s.Width(s.Fill), s.Height(40), s.Padding(0, 8), s.Gap(8), s.Align(s.Center)).Children(func() {
		tabs := []struct {
			tab   inspectorTabKind
			label string
			key   string
		}{
			{inspectorRun, i18n.T("inspectorRun"), "inspector-tab-run"},
			{inspectorChanges, fmt.Sprintf("%s(%d)", i18n.T("changesTab"), a.changesCount()), "inspector-tab-changes"},
			{inspectorMemory, i18n.T("memory"), "inspector-tab-memory"},
		}
		// Connected segmented track matching Mission Control's header toggle.
		ui.Row().Style(s.Height(32), s.Padding(4), s.Gap(4), s.Radius(theme.RadiusControl), s.Background(t.Hover), s.Align(s.Center), s.Shrink(0)).Children(func() {
			for _, entry := range tabs {
				entry := entry
				on := a.panels.inspectorTab == entry.tab
				btn := ui.ButtonBase().Key(entry.key).Style(s.Height(24), s.Padding(0, 8), s.Radius(theme.RadiusChip), s.Shrink(0), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
				if on {
					btn = btn.Style(s.Background(t.Surface))
				}
				btn.Children(func() {
					color, weight := t.Ink2, 500
					if on {
						color, weight = t.Ink, 600
					}
					ui.Text(entry.label).Style(s.FontSize(theme.TextMicro), s.FontWeight(weight), s.TextColor(color), s.MaxLines(1))
				})
				btn.OnClick(func() { a.setInspectorTab(entry.tab) })
			}
		})
		ui.Spacer()
		close := ui.ButtonBase().Key("inspector-close").Style(s.Width(24), s.Height(24), s.Radius(theme.RadiusChip), s.Shrink(0), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("inspector"))
		close.Children(func() {
			ui.Text("×").Style(s.FontSize(theme.TextTitle), s.TextColor(t.MutedFg))
		})
		close.OnClick(a.closeInspector)
	})
}

func (a *App) changesCount() int {
	if a.workspace.active == 0 || a.panels.changes.conv != a.workspace.active {
		return 0
	}
	return len(a.panels.changes.files)
}

func (a *App) inspectorRunView(t theme.Tokens) {
	th := a.workspace.threads[a.workspace.active]
	ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Column().Style(s.Width(s.Fill), s.Padding(0, 0, 12, 0), s.Gap(8)).Children(func() {
			if th != nil {
				a.ledgerPanel(t, th)
			}
			if len(a.workspace.activeTools) > 0 {
				ui.Column().Key("inspector-tools").Style(s.Width(s.Fill), s.Padding(8, 16), s.Gap(4)).Children(func() {
					ui.Text(i18n.T("activeTool")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink2), s.MaxLines(1))
					a.activeToolRows(t)
				})
			}
			ui.Row().Style(s.Width(s.Fill), s.Padding(0, 16)).Children(func() {
				btn := ui.ButtonBase().Key("inspector-full-flow").Style(s.Width(s.Fill), s.Height(28), s.Radius(theme.RadiusControl), s.Background(t.Surface), s.BorderWidth(1), s.BorderColor(t.Line), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer), s.Hover(s.Background(t.Hover)))
				btn.Children(func() {
					ui.Text(i18n.T("inspectorFullFlow")).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.Ink2), s.MaxLines(1))
				})
				btn.OnClick(a.jumpToMissionForActiveChat)
			})
			if th != nil && len(th.agents) > 0 {
				ui.Column().Key("inspector-agents").Style(s.Width(s.Fill), s.Padding(8, 12, 0, 12), s.Gap(4)).Children(func() {
					ui.Row().Style(s.Width(s.Fill), s.Gap(4), s.Align(s.Center)).Children(func() {
						ui.Icon(icons.Checklist).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.Ink3))
						ui.Text(i18n.TF("agentsChip", map[string]any{"n": len(th.agents)})).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink2), s.MaxLines(1))
					})
					for _, agent := range th.agents {
						a.agentRow(t, agent)
					}
				})
			}
		})
	})
}

func (a *App) jumpToMissionForActiveChat() {
	taskID := 0
	for _, task := range a.workspace.tasks {
		if task.ConversationID == a.workspace.active {
			taskID = task.ID
			break
		}
	}
	if taskID != 0 {
		a.workspace.missionTaskID = taskID
	}
	a.workspace.missionTab = missionTabFlow
	a.setWorkspace(wsTasks)
	if taskID != 0 {
		a.selectMissionTask(taskID)
	}
	a.invalidate()
}
