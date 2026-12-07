package app

import (
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// railCollapsedWidth is the rail folded to its icons, the way Beautiful UI's
// sidebar collapses: 52 there, plus the seam's room here.
const railCollapsedWidth = 56

// railView is the left column, drawn as Beautiful UI's SidebarNav: a workspace
// control over the list, the primary destinations as icon rows, the search
// folded behind its icon, and one full-width button at the foot.
func (a *App) railView(t theme.Tokens) {
	// The edge sits over the seam between the two columns, so the pointer finds
	// it before the list underneath does.
	// TODO(mygo 1.0): .Style(s.Width(a.railCurrentWidth())) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Width(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	// TODO(mygo 1.0): .Style(s.Background(t.Canvas)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	col := ui.Column().Key("rail-col").Style(s.Width(a.railCurrentWidth()), s.Height(s.Fill), s.Background(t.Canvas))
	if !a.dragging {
		// TODO(mygo 1.0): transitions are the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…), in 1.0
		// TODO(mygo 1.0): an element's transition is the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…) in 1.0: as the old one, name Position, Size, Colors and Shadow where it named nothing, and give it Animation: ui.Animation{Duration: 200 * time.Millisecond, Ease: ui.EaseOut} where it had no Duration (see docs/ui/migration.md#animation)
		col = col.Transition(ui.ElementTransition{
			Animation: animCurve(220),
			Width:     true,
		})
	}
	col.Children(func() {
		edge := ui.Box().Style(s.Position(s.Absolute), s.Right(-3), s.Top(0), s.Width(6), s.Height(s.Fill), s.Cursor(s.CursorResizeEW))
		// TODO(mygo 1.0): Dragged is gone: .OnPointer gets the moves of a press on the element (Kind ui.PointerMove, X and Y in its box) wherever the pointer goes; .Draggable(offset, ui.DraggableOptions{…}) moves it with a *ui.Signal[ui.Point]
		if dx, _, held := edge.Dragged(); dx != 0 || a.dragging {
			a.resizeRail(dx, held)
		}
		// The window hides its title bar, so this strip is the title bar: it is
		// what the traffic lights sit over and what a press drags the window by.
		ui.Box().Style(s.Height(titleBar)).DragWindow()
		a.sideHeader(t)
		a.sideNav(t)
		if a.railCollapsed {
			return
		}
		a.sideSearch(t)
		a.railList(t)
		a.sideFooter(t)
	})
}

// railCurrentWidth is what the column is laid out at: the dragged width, or the
// folded one while the rail is collapsed.
func (a *App) railCurrentWidth() float32 {
	if a.railCollapsed {
		return railCollapsedWidth
	}
	return a.railW
}

// toggleRailCollapsed folds the rail to icons and puts it back to the width it
// had, so a collapsed rail is a place the reader returns from.
func (a *App) toggleRailCollapsed() {
	if a.railCollapsed {
		if a.railWide >= railMin {
			a.railW = a.railWide
		}
		a.railCollapsed = false
	} else {
		a.railWide = a.railW
		a.railCollapsed = true
		a.railSearch = false
	}
	a.invalidate()
}

// sideHeader is the workspace control: logo, name, chevron — the row that says
// which workspace this window belongs to. Collapsed, it is the logo alone, and
// pressing it unfolds the rail.
func (a *App) sideHeader(t theme.Tokens) {
	ui.Row().Style(s.Width(s.Fill), s.Height(40), s.Padding(0, 8, 12, 8), s.Align(s.Start), s.Gap(4)).Children(func() {
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.railCollapsed {
			// Full width, centred like a nav row: a 28-point button sat six points
			// left of the icons, so the logo was off the rail's axis.
			open := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(32), s.Radius(theme.RadiusControl), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
			sideTip(t, open, i18n.T("expandRail"))
			// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
			open = open.Style(s.Hover(s.Background(t.Hover2)))
			open.Children(func() { a.avatarView(20) })
			open.OnClick(a.toggleRailCollapsed)
			return
		}
		ws := ui.ButtonBase().Style(s.Grow(1), s.Height(32), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(8), s.Align(s.Center), s.Cursor(s.CursorPointer))
		sideTip(t, ws, i18n.T("projects"))
		// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
		ws = ws.Style(s.Hover(s.Background(t.Hover2)))
		ws.Children(func() {
			a.avatarView(20)
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text("PiLot").Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink2), s.MaxLines(1))
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if n := len(a.pending); n > 0 {
				// TODO(mygo 1.0): .Style(s.Background(t.Red)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				badge := ui.Box().Style(s.Radius(theme.RadiusChip), s.Padding(4, 8), s.Background(t.Red))
				badge.Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(itoa(n)).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Surface))
				})
			}
			ui.Spacer()
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.ChevronDown).Style(s.Width(14), s.Height(14)).Style(s.TextColor(t.Ink3))
		})
		ws.OnClick(a.toggleProjects)

		fold := ui.ButtonBase().Style(s.Width(32), s.Height(32)).Style(s.Radius(theme.RadiusControl), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
		sideTip(t, fold, i18n.T("collapseRail"))
		// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
		fold = fold.Style(s.Hover(s.Background(t.Hover2)))
		fold.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.Panel).Style(s.Width(15), s.Height(15)).Style(s.TextColor(t.Ink3))
		})
		fold.OnClick(a.toggleRailCollapsed)
	})
}

// sideNav is the primary navigation: the destinations, not the content. 新会话
// is first because it is what the rail is for on a quiet afternoon; 会话 and
// 任务 are the two lists, and the drawer of projects is a place too.
func (a *App) sideNav(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Gap(4), s.Padding(0, 8, 0, 8)).Children(func() {
		a.sideRow(t, icons.Pencil, i18n.T("newChat"), 0, false, a.newChat)
		a.sideRow(t, icons.MessagePlus, i18n.T("chats"), len(a.surfaceSnapshot()),
			a.rail == railChats, func() { a.setRail(railChats) })
		a.sideRow(t, icons.Checklist, i18n.T("tasks"), len(a.tasks),
			a.rail == railTasks, func() { a.setRail(railTasks) })
		// 项目 opens a drawer rather than switching the list, so it does not take
		// the row highlight: with it lit, the drawer and the section the rail is
		// showing were both marked, and two lit rows say nothing about where you
		// are. The drawer is its own cue; folded, the logo carries it.
		a.sideRow(t, icons.Folder, i18n.T("projects"), 0, false, a.toggleProjects)
		enabled := 0
		for _, row := range a.ext.items {
			if row.Enabled {
				enabled++
			}
		}
		a.sideRow(t, icons.PlugZap, i18n.T("extensions"), enabled,
			a.rail == railExtensions, func() { a.setRail(railExtensions) })
	})
}

// sideTip shows a tip beside a control in the top strip. The default placement is
// above the control, which is where the window's traffic lights are: a tip there
// covers them and reads as a stray label over the window's own controls.
func sideTip(t theme.Tokens, anchor ui.Element, label string) {
	// TODO(mygo 1.0): ui.TooltipBase takes the tip's text in 1.0, which also names the anchor for assistive technology: ui.TooltipBase(anchor, text, fn)
	ui.TooltipBase(anchor, func(tip ui.Element) {
		tip.AttachTo(anchor, s.AnchorRight, s.AnchorLeft).MarginStart(8).
			Padding(4, 8).Style(s.Radius(theme.RadiusChip)).Style(s.Background(t.TipBg)).Style(s.TextColor(t.TipFg))
		tip.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.TipFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(label).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.TipFg), s.MaxLines(1))
		})
	})
}

// sideRow is one destination, the shape Beautiful UI's RailButton has: a 20px
// icon box, the label at 14 medium, and a count at the right edge.
func (a *App) sideRow(t theme.Tokens, icon *ui.SVG, label string, count int, active bool, onClick func()) {
	btn := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(32), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(8), s.Align(s.Center), s.Cursor(s.CursorPointer), ui.Animate(&ui.Transition{Animation: *animCurve(180), Colors: true})).Tooltip(label)

	if a.railCollapsed {
		// TODO(mygo 1.0): .Padding is an attribute now: put s.Padding(…) in the element's Style, given a signal or a function of the state
		// TODO(mygo 1.0): .Justify is an attribute now: put s.Justify(…) in the element's Style, given a signal or a function of the state
		btn = btn.Style(s.Justify(s.Center)).Style(s.Padding(0, 4))
	}
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	btn = btn.Style(s.Hover(s.Background(t.Hover2)))
	if active {
		btn = btn.Style(s.Background(t.Hover2))
	}
	btn.Children(func() {
		color := t.Ink2
		if active {
			color = t.Ink
		}
		ui.Box().Style(s.Width(20), s.Height(20)).Style(s.Justify(s.Center), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icon).Style(s.Width(16), s.Height(16)).Style(s.TextColor(color))
		})
		if a.railCollapsed {
			return
		}
		// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(label).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(color), s.MaxLines(1), s.Grow(1))
		if count > 0 {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(itoa(count)).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink3))
		}
	})
	btn.OnClick(onClick)
}

// setRail switches which list the rail shows. The list's scroll and selection
// belong to the tab that had them, so they are dropped when it changes.
func (a *App) setRail(section railSection) {
	if a.rail == section {
		return
	}
	a.rail = section
	if section == railExtensions {
		a.loadExtensions()
	}
	a.stamp++
	a.vm.railList.Selected = nil
	a.invalidate()
}

// sideSearch is the list header: the list's own name with the search folded
// behind its icon, exactly as Beautiful UI keeps "Chats" until you ask for the
// field. Expanded, the field takes the whole row.
func (a *App) sideSearch(t theme.Tokens) {
	name := i18n.T("chats")
	switch a.rail {
	case railTasks:
		name = i18n.T("tasks")
	case railExtensions:
		name = i18n.T("extensions")
	}
	ui.Row().Style(s.Width(s.Fill), s.Height(32), s.Padding(0, 8, 8, 8), s.Align(s.Center), s.Gap(4)).Children(func() {
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.railSearch {
			// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			// TODO(mygo 1.0): .Style(s.Border(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			// TODO(mygo 1.0): transitions are the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…), in 1.0
			// TODO(mygo 1.0): an element's transition is the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…) in 1.0: as the old one, name Position, Size, Colors and Shadow where it named nothing, and give it Animation: ui.Animation{Duration: 200 * time.Millisecond, Ease: ui.EaseOut} where it had no Duration (see docs/ui/migration.md#animation)
			// TODO(mygo 1.0): ui.Motion is gone: an element enters and exits with the attributes s.Enter(…) and s.Exit(…), animated by ui.Animate(…) (see docs/ui/migration.md#animation)
			ui.Row().Key("rail-search-box").Style(s.Grow(1), s.Height(32), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(8), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft), s.Align(s.Center)).
				Transition(ui.ElementTransition{
					Animation: animCurve(180),
					Enter:     &ui.Motion{X: 10, Opacity: 0},
					Exit:      &ui.Motion{X: 10, Opacity: 0},
				}).Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Icon(icons.Search).Key("rail-search-icon-active").Style(s.Width(14), s.Height(14)).Style(s.TextColor(t.Ink3)).
					Transition(flyTransition("rail-search-icon", 180, false))
				// TODO(mygo 1.0): ui.TextInputBase takes a signal in 1.0, not a pointer: keep a.filter in a *ui.Signal and pass it
				ui.TextInputBase(&a.filter).
					Placeholder(i18n.T("filter")).Style(s.FontSize(theme.TextBody), s.Height(22), s.Grow(1))
				if a.filter != "" {
					clear := ui.ButtonBase().Style(s.Width(20), s.Height(20)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
					clear.Children(func() {
						// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
						ui.Icon(icons.X).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
					})
					clear.OnClick(func() {
						// The cross closes the search, as it does in the design:
						// it is the same control that folded the field out.
						a.filter = ""
						a.railSearch = false
						a.invalidate()
					})
				}
			})
			return
		}
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(name).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink3), s.MaxLines(1), s.Grow(1), s.Padding(8, 0))
		// The calendar belongs to the task tab: that is the tab whose rows are
		// the work, and the work is what the calendar counts.
		if a.rail == railTasks {
			a.usageButton(t)
		}
		find := ui.ButtonBase().Style(s.Width(28), s.Height(28)).Style(s.Radius(theme.RadiusControl), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("filter"))
		// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
		find = find.Style(s.Hover(s.Background(t.Hover2)))
		find.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.Search).Key("rail-search-icon-idle").Style(s.Width(14), s.Height(14)).Style(s.TextColor(t.Ink3)).
				Transition(flyTransition("rail-search-icon", 180, false))
		})
		find.OnClick(func() {
			a.railSearch = true
			a.invalidate()
		})
	})
	// What was typed is local filtering first; the bridge is asked a beat
	// later, so a word typed at speed is one search rather than eight.
	a.watchSearch()
}

// sideFooter is the foot of the sidebar: a hairline and one full-width button,
// the way Beautiful UI ends its nav. The button is 设置 because that panel is
// where this window's own choices live.
func (a *App) sideFooter(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Padding(8, 8, 12, 8), s.Gap(8)).Children(func() {
		// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
		// TODO(mygo 1.0): .Style(s.Background(t.Hover2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		btn := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(32), s.Radius(theme.RadiusControl), s.Gap(8), s.Justify(s.Center), s.Align(s.Center), s.Background(t.Hover2), s.Cursor(s.CursorPointer))
		// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
		btn = btn.Style(s.Hover(s.Background(t.Hover2)).Style(s.Border(1, t.LineStrong)))
		btn.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.Gear).Style(s.Width(14), s.Height(14)).Style(s.TextColor(t.Ink))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("settings")).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink))
		})
		btn.OnClick(a.toggleSettings)
	})
}

// projectsButton opens the drawer of repositories a chat can live in. It sits
// in the rail because a project is not a property of the chat that happens to be
// open: it is where the next chat could go.
func (a *App) projectsButton(t theme.Tokens) {
	color := t.MutedFg
	btn := ui.ButtonBase().Style(s.Width(22), s.Height(22)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("projects"))
	if a.projects.open {
		color = t.Foreground
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		btn = btn.Style(s.Background(t.Secondary))
	}
	btn.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.Folder).Style(s.Width(12), s.Height(12)).Style(s.TextColor(color))
	})
	btn.OnClick(a.toggleProjects)
}

// usageButton opens the calendar. It exists only on the task tab, because the
// calendar counts the work that tab lists.
func (a *App) usageButton(t theme.Tokens) {
	color := t.MutedFg
	btn := ui.ButtonBase().Style(s.Width(22), s.Height(22)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("usage"))
	if a.usage.open {
		color = t.Foreground
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		btn = btn.Style(s.Background(t.Secondary))
	}
	btn.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.Calendar).Style(s.Width(12), s.Height(12)).Style(s.TextColor(color))
	})
	btn.OnClick(a.toggleUsage)
}

func (a *App) railList(t theme.Tokens) {
	rows := a.railRowsCached()
	a.vm.railList.Key = func(row int) any {
		if row < 0 || row >= len(rows) {
			return row
		}
		return railKey(rows[row])
	}
	// The list's width is spelled out: its items are laid out at the viewport's
	// width, and a row that measured itself against the window would push its
	// time column under the transcript.
	// Grow, not FillHeight: 100% of the rail's height would put the list's bottom
	// below the window (the footer's already spent 30 of it), so the list would
	// think all its rows were on screen and refuse to scroll.
	ui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Padding(0, 8, 12, 8), s.Gap(8)).Children(func() {
		if a.rail == railExtensions {
			a.extensionsBody(t)
			return
		}
		if a.rail == railTasks {
			a.taskFilterRow(t)
			a.taskTableHead(t)
		}
		// TODO(mygo 1.0): ui.List takes the items and a key in 1.0, not a *ListState: ui.List(items, func(it T) K { … }, func(it T, r ui.ListRow) { … }); what ListState held are the list's methods (.Select, .SelectMany, .FollowEnd, .RowHeight…)
		// TODO(mygo 1.0): .Style(s.Width(a.railW - 16)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Width(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.List(&a.vm.railList, len(rows), func(row int) {
			a.railRow(t, rows[row])
		}).Style(s.Grow(1), s.Width(a.railW-16))
		if a.rail == railTasks {
			a.taskTableFoot(t)
		}
	})
}

// railRowsCached recomputes the rail only when its inputs changed. The filter
// is one of them: it moves without a snapshot arriving, and a cached list would
// keep the search box's results forever out of date.
func (a *App) railRowsCached() []railRow {
	if a.vm.railCache == nil || a.vm.railStamp != a.stamp || a.vm.railFilter != a.filter ||
		a.vm.railState != a.taskFilter {
		a.vm.railCache = a.railRows()
		a.vm.railStamp = a.stamp
		a.vm.railFilter = a.filter
		a.vm.railState = a.taskFilter
	}
	return a.vm.railCache
}

func railKey(row railRow) any {
	switch row.kind {
	case railChat:
		return "c" + itoa(row.conv.ConversationID)
	case railTask:
		return "t" + itoa(row.task.ID)
	case railGroup:
		if row.section != "" {
			return "s" + row.section
		}
		return "h" + row.label
	case railSearchHit:
		// Two hits can sit in the same chat, so the entry is part of the key.
		return "r" + itoa(row.convID) + "." + itoa(row.entryID)
	}
	return "h" + row.label
}

func (a *App) railRow(t theme.Tokens, row railRow) {
	// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	switch row.kind {
	case railGroup:
		if row.section != "" {
			a.railSectionRow(t, row)
			return
		}
		ui.Row().Style(s.Width(s.Fill), s.Height(28), s.Padding(4, 8, 4, 8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(row.label).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
			if row.count > 0 {
				// The count is what makes the group a table's heading rather
				// than a label: it says how many rows are under it.
				ui.Spacer()
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(itoa(row.count)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Opacity(0.8))
			}
		})
	case railHint:
		ui.Row().Style(s.Width(s.Fill), s.Height(32), s.Padding(0, 8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(row.label).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.MaxLines(1))
		})
	case railTask:
		a.railTaskRow(t, row)
	case railSearchHit:
		a.railSearchRow(t, row)
	default:
		a.railChatRow(t, row)
	}
}

func (a *App) railSectionRow(t theme.Tokens, row railRow) {
	item := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(28), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Gap(4), s.Align(s.Center), s.Cursor(s.CursorPointer)).
		OnClick(func() { a.toggleSection(row.section) })
	item.Children(func() {
		icon := icons.ChevronRight
		if row.open {
			icon = icons.ChevronDown
		}
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icon).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(row.label).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
		ui.Spacer()
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(itoa(row.count)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Opacity(0.8))
	})
}

// toggleSection opens or folds a chat section and remembers it across launches.
func (a *App) toggleSection(section string) {
	if a.prefs.Sections == nil {
		a.prefs.Sections = map[string]bool{}
	}
	a.prefs.Sections[section] = a.prefs.sectionClosed(section)
	savePrefs(a.prefs)
	// The rows are cached against the stamp; folding a section changes them
	// without touching what the bridge said, so the cache has to be retired by
	// hand or the chevron turns and the list stays as it was.
	a.stamp++
	// The rows under a heading land below it, and a heading near the bottom of
	// the rail would put them under the window edge: opening it scrolls the
	// heading to the top so what was asked for is what shows up.
	if !a.prefs.Sections[section] {
		for i, row := range a.railRowsCached() {
			if row.kind == railGroup && row.section == section {
				a.vm.railList.ScrollTo(i, s.Start)
				break
			}
		}
	}
	a.invalidate()
}

func (a *App) railChatRow(t theme.Tokens, row railRow) {
	active := row.conv.ConversationID == a.active
	// The open chat is a floating row, not a tinted band: a surface plus a
	// hairline, the same way Beautiful UI lifts its selected record.
	item := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(32), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Cursor(s.CursorPointer), s.Gap(8), s.Align(s.Center))
	if active {
		// TODO(mygo 1.0): .Border is an attribute now: put s.Border(…) in the element's Style, given a signal or a function of the state
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		item = item.Style(s.Background(t.Surface)).Style(s.Border(1, t.Line))
	}
	// A row that is not open reads dimmer, so the open one carries the eye.
	titleColor := t.Ink2
	if active {
		titleColor = t.Ink
	}
	// The ⋯ belongs to the chat on screen and to the row under the pointer; its
	// space is kept either way, so a title never jumps as the pointer crosses.
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	menuShown := active || item.Hovered()
	item.Children(func() {
		title := row.conv.Title
		if title == "" {
			title = "#" + itoa(row.conv.ConversationID)
		}
		// The title gives up width first: the time and the source badge are
		// short and fixed, and a long title must not push them off the rail.
		// TODO(mygo 1.0): .Style(s.TextColor(titleColor)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(title).Style(s.Grow(1), s.Shrink(1), s.MinWidth(0), s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(titleColor), s.MaxLines(1))
		// The queued count is not repeated here: the chat's own status strip
		// spells out what is waiting, and a rail row has one line to give.
		if row.meta != "" {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(row.meta).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
		}
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if when := relTime(a.now, row.at); when != "" {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(when).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
		}
		// One status per row, where the unread dot lives: a spinner while a turn
		// is in flight, the dot once it has finished and nobody has read it.
		// The bridge's health names every chat at work; the open chat is also
		// known here from its own live document, which covers a bridge that
		// predates the field.
		// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		switch {
		case a.runningConvs[row.conv.ConversationID] ||
			(row.conv.ConversationID == a.active && a.running()):
			// The library's inline spinner is a 12px ring in ink, not a warning
			// glyph: work in flight is a state, and an amber ring in a list reads
			// as a problem.
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Spinner().Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink2)).Label(i18n.T("runningNow"))
		case row.unread:
			// TODO(mygo 1.0): .Style(s.Background(t.Brand)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Box().Style(s.Width(5), s.Height(5)).Style(s.Radius(3), s.Background(t.Brand))
		}
		ui.Box().Style(s.Width(14), s.Height(14)).Children(func() {
			if menuShown {
				a.railChatMenu(t, row.conv, row.at)
			}
		})
	})
	item.OnClick(func() { a.selectConversation(row.conv.ConversationID) })
}

// railChatMenu is the row's ⋯: the two things the rail can write on a chat.
// The menu is built by the window, so the items take the theme's type and
// colors; both choices only queue an event, since a menu build must not write.
func (a *App) railChatMenu(t theme.Tokens, conv protocol.Surface, at time.Time) {
	button := ui.ButtonBase().Style(s.Width(14), s.Height(14)).Style(s.Radius(3), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("chatMenu"))
	button.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text("⋯").Style(s.FontSize(theme.TextSmall), s.FontWeight(600), s.TextColor(t.MutedFg))
	})
	archived := a.autoArchived(conv, at)
	pinned := a.prefs.pinnedChat(conv.ConversationID)
	button.Menu(func(m *ui.Menu) {
		pinLabel := i18n.T("pin")
		if pinned {
			pinLabel = i18n.T("unpin")
		}
		if m.Item(pinLabel).Chosen() {
			a.post(event{kind: evPinChat, convID: conv.ConversationID, archived: !pinned})
		}
		if m.Item(i18n.T("rename")).Chosen() {
			a.post(event{kind: evRenameChat, convID: conv.ConversationID})
		}
		label := i18n.T("archive")
		if archived {
			label = i18n.T("unarchive")
		}
		if m.Item(label).Chosen() {
			a.post(event{kind: evArchiveChat, convID: conv.ConversationID, archived: !archived})
		}
	})
}

// railSearchRow is one hit from the bridge: the chat it sits in on the first
// line, the matched text on the second. A press opens that chat; finding the
// entry inside it is the chat's own job.
func (a *App) railSearchRow(t theme.Tokens, row railRow) {
	item := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(42), s.Radius(theme.RadiusControl), s.Padding(4, 8), s.Cursor(s.CursorPointer), s.Align(s.Center))
	item.Children(func() {
		ui.Column().Style(s.Grow(1), s.Shrink(1), s.MinWidth(0), s.Gap(4)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(row.label).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(row.snippet).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.MaxLines(1))
		})
	})
	item.OnClick(func() { a.selectConversation(row.convID) })
}

// resizeRail moves the seam by dx, and writes the width down when the pointer
// lets go: a frame-by-frame file write would be a write per 16ms.
func (a *App) resizeRail(dx float32, held bool) {
	if dx != 0 {
		a.railW = min(max(a.railW+dx, railMin), railMax)
		a.dragging = held
		a.invalidate()
		return
	}
	if a.dragging {
		a.dragging = false
		a.prefs.Rail = int(a.railW)
		savePrefs(a.prefs)
	}
}
