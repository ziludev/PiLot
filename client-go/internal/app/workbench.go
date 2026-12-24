package app

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
)

// workspaceKind is the top-level place the window is showing.
type workspaceKind int

const (
	wsChat workspaceKind = iota
	wsTasks
	wsMemory
)

// activityWidth is the fixed activity rail on the left edge.
const activityWidth = 52

// setWorkspace switches the main workspace and keeps drawer state coherent.
func (a *App) setWorkspace(ws workspaceKind) {
	if a.workspace.workspace == ws {
		return
	}
	a.workspace.workspace = ws
	if ws != wsChat {
		switch a.panels.drawer {
		case drawerMemory, drawerChanges:
			a.closeDrawer(a.panels.drawer)
		}
	}
	if ws == wsTasks {
		a.ensureMissionSelection()
	} else if ws == wsMemory {
		a.loadOpsTab()
	} else if ws != wsTasks && !a.panels.flow.open {
		if a.workspace.missionTaskID > 0 && a.panels.flow.taskID == a.workspace.missionTaskID {
			a.stopFlowPolling()
			a.panels.flow.seq++
			a.sync.flowActive.Store(false)
		}
	}
	a.invalidate()
}

// openChatWorkspace ensures a chat selection is visible from another workspace.
func (a *App) openChatWorkspace() {
	if a.workspace.workspace != wsChat {
		a.workspace.workspace = wsChat
	}
}

// activityRail is the 52pt workspace switcher: primary destinations up top,
// projects and settings pinned to the bottom.
func (a *App) activityRail(t theme.Tokens) {
	col := ui.Column().Key("activity-rail").Style(s.Width(activityWidth), s.Height(s.Fill), s.Background(chromeBackground(t.Canvas)), s.Align(s.Center), s.Overflow(s.Clip))
	col.Children(func() {
		ui.Box().Style(s.Width(s.Fill), s.Height(titleBar)).DragWindow()
		ui.Box().Key("activity-avatar").Style(s.Width(s.Fill), s.Height(44), s.Justify(s.Center), s.Align(s.Center)).Children(func() {
			a.avatarView(24)
		})
		a.activityButton(t, icons.MessagePlus, i18n.T("chats"), "activity-chat", a.workspace.workspace == wsChat, "", func() {
			if a.workspace.workspace == wsChat {
				a.toggleRailCollapsed()
				return
			}
			a.setWorkspace(wsChat)
		})

		taskBadge := ""
		if len(a.workspace.pending) > 0 {
			taskBadge = "red"
		} else {
			for _, task := range a.workspace.tasks {
				if taskState(task) == "working" {
					taskBadge = "brand"
					break
				}
			}
		}
		a.activityButton(t, icons.Checklist, i18n.T("tasks"), "activity-tasks", a.workspace.workspace == wsTasks, taskBadge, func() {
			a.setWorkspace(wsTasks)
		})

		memBadge := ""
		if len(a.outboxDead()) > 0 {
			memBadge = "orange"
		}
		a.activityButton(t, icons.Database, i18n.T("memory"), "activity-memory", a.workspace.workspace == wsMemory, memBadge, func() {
			a.setWorkspace(wsMemory)
		})

		ui.Spacer()

		a.activityButton(t, icons.Folder, i18n.T("projects"), "activity-projects", a.panels.modal == modalProjects, "", a.toggleProjects)
		a.activityButton(t, icons.Gear, i18n.T("settings"), "activity-settings", a.panels.modal == modalSettings, "", a.toggleSettings)

		// Start the divider below titleBar so it never slices through the macOS traffic lights.
		ui.Box().Style(s.Position(s.Absolute), s.Right(0), s.Top(titleBar), s.Bottom(0), s.Width(1), s.Background(t.Line))
	})
}

// activityButton is one activity-rail destination with a left active bar and an
// optional status badge.
func (a *App) activityButton(t theme.Tokens, icon *ui.SVG, label, key string, active bool, badge string, onClick func()) {
	btn := ui.ButtonBase().Key(key).Style(s.Width(40), s.Height(40), s.Radius(theme.RadiusControl), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
	a.sideTip(t, btn, label)
	btn = btn.Style(s.Hover(s.Background(t.Hover2)))
	if active {
		btn = btn.Style(s.Background(t.Hover2))
	}
	btn.Children(func() {
		if active {
			ui.Box().Style(s.Position(s.Absolute), s.Left(-6), s.Top(10), s.Width(3), s.Height(20), s.Radius(2), s.Background(t.Brand))
		}
		color := t.Ink2
		if active {
			color = t.Ink
		}
		ui.Box().Style(s.Width(20), s.Height(20), s.Justify(s.Center), s.Align(s.Center)).Children(func() {
			ui.Icon(icon).Style(s.Width(17), s.Height(17)).Style(s.TextColor(color))
			if badge != "" {
				fill := t.Brand
				switch badge {
				case "red":
					fill = t.Red
				case "orange":
					fill = t.Orange
				}
				ui.Box().Key(key+"-badge").Style(s.Position(s.Absolute), s.Top(-1), s.Right(-1), s.Width(7), s.Height(7), s.Radius(4), s.Background(fill))
			}
		})
	})
	btn.OnClick(onClick)
}
