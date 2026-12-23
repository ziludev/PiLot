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
	if a.workspace == ws {
		return
	}
	a.workspace = ws
	if ws != wsChat && (a.drawer == drawerMemory || a.drawer == drawerChanges) {
		a.closeDrawer(a.drawer)
	}
	a.invalidate()
}

// openChatWorkspace ensures a chat selection is visible from another workspace.
func (a *App) openChatWorkspace() {
	if a.workspace != wsChat {
		a.workspace = wsChat
	}
}

// activityRail is the 52pt workspace switcher: primary destinations up top,
// projects and settings pinned to the bottom.
func (a *App) activityRail(t theme.Tokens) {
	col := ui.Column().Key("activity-rail").Style(s.Width(activityWidth), s.Height(s.Fill), s.Background(t.Canvas), s.Align(s.Center), s.Overflow(s.Clip))
	col.Children(func() {
		ui.Box().Style(s.Width(s.Fill), s.Height(titleBar)).DragWindow()
		ui.Box().Key("activity-avatar").Style(s.Width(s.Fill), s.Height(44), s.Justify(s.Center), s.Align(s.Center)).Children(func() {
			a.avatarView(24)
		})
		a.activityButton(t, icons.MessagePlus, i18n.T("chats"), "activity-chat", a.workspace == wsChat, "", func() {
			a.setWorkspace(wsChat)
		})

		taskBadge := ""
		if len(a.pending) > 0 {
			taskBadge = "red"
		} else {
			for _, task := range a.tasks {
				if taskState(task) == "working" {
					taskBadge = "brand"
					break
				}
			}
		}
		a.activityButton(t, icons.Checklist, i18n.T("tasks"), "activity-tasks", a.workspace == wsTasks, taskBadge, func() {
			a.setWorkspace(wsTasks)
		})

		memBadge := ""
		if len(a.outboxDead()) > 0 {
			memBadge = "orange"
		}
		a.activityButton(t, icons.Database, i18n.T("memory"), "activity-memory", a.workspace == wsMemory, memBadge, func() {
			a.setWorkspace(wsMemory)
		})

		ui.Spacer()

		a.activityButton(t, icons.Folder, i18n.T("projects"), "activity-projects", false, "", a.toggleProjects)
		a.activityButton(t, icons.Gear, i18n.T("settings"), "activity-settings", a.modal == modalSettings, "", a.toggleSettings)

		ui.Box().Style(s.Position(s.Absolute), s.Right(0), s.Top(0), s.Width(1), s.Height(s.Fill), s.Background(t.Line))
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

// tasksWorkspacePlaceholder is the interim task workspace: a full-width list
// over the activity rail until Phase 2 adds Mission Control's detail surface.
func (a *App) tasksWorkspacePlaceholder(t theme.Tokens) {
	ui.Column().Key("mission-placeholder").Style(s.Grow(1), s.Height(s.Fill), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Height(48), s.Padding(0, gutter), s.Align(s.Center), s.Gap(8)).DragWindow().Children(func() {
			ui.Text(i18n.T("tasks")).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
			ui.Spacer()
			ui.Text(itoa(len(a.tasks))).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
		})
		ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
		ui.Column().Style(s.Grow(1), s.Width(s.Fill), s.Padding(0, 12), s.Gap(8)).Children(func() {
			a.taskFilterRow(t)
			a.taskTableHead(t)
			rows := a.taskRows(lowerTrim(a.filter), a.taskFilter)
			list := ui.List(withIndex(rows), func(r indexed[railRow]) int { return r.I }, func(r indexed[railRow], _ ui.ListRow) {
				a.railRow(t, rows[r.I])
			}).Style(s.Grow(1), s.Width(s.Fill))
			list.Key("mission-list")
			a.vm.railList = list
			a.taskTableFoot(t)
		})
	})
}

// memoryWorkspacePlaceholder is the Phase 1 shell for Memory & Ops; Phase 4
// replaces it with the tabbed full-width workspace.
func (a *App) memoryWorkspacePlaceholder(t theme.Tokens) {
	ui.Column().Key("ops-placeholder").Style(s.Grow(1), s.Height(s.Fill), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Height(48), s.Padding(0, gutter), s.Align(s.Center), s.Gap(8)).DragWindow().Children(func() {
			ui.Text(i18n.T("memory")).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
			ui.Spacer()
		})
		ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
		ui.Column().Style(s.Grow(1), s.Width(s.Fill), s.Justify(s.Center), s.Align(s.Center)).Children(func() {
			ui.Icon(icons.Database).Style(s.Width(24), s.Height(24)).Style(s.TextColor(t.Ink3))
			ui.Text(i18n.T("memory")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
		})
	})
}
