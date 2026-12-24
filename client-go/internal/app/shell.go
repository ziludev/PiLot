package app

import (
	"strconv"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
)

const (
	// railWidth is the chat sidebar in points before anyone drags its edge.
	railWidth = 240
	// railMin and railMax bound the drag: narrower than the first, titles are
	// cut; wider than the second, the transcript has no room.
	railMin = 200
	railMax = 360
	// gutter is the horizontal breathing room of the transcript and composer.
	gutter = 22
	// titleBar is the strip the window's traffic lights sit over.
	titleBar = 38
	// paneInset is how far the conversation card floats off the window edge.
	paneInset = 8
)

// chromeBackground lets native macOS sidebar vibrancy show behind window chrome
// while keeping opaque palette pixels in headless tests and non-vibrant surfaces.
func chromeBackground(fallback s.Color) s.Color {
	if ui.Current().Vibrancy().Get() {
		return s.Transparent
	}
	return fallback
}

// shell is the window: the canvas, the rail on it, and one surface card for the
// conversation. Beautiful UI separates chrome from content by layer, not by a
// 1px divider, so there is no hairline between the two columns.
func (a *App) shell(t theme.Tokens) {
	ui.Row().Style(s.Width(s.Fill), s.Height(s.Fill), s.Background(chromeBackground(t.Page))).Children(func() {
		a.activityRail(t)
		switch a.workspace.workspace {
		case wsTasks:
			a.workspaceSurface(t, a.missionView)
		case wsMemory:
			a.workspaceSurface(t, a.opsWorkspaceView)
		default:
			// The chat sidebar builds on its own count: a frame of a running turn
			// does not rebuild the list the reader is scrolling.
			a.region(a.ui.railRev, func() {
				a.drain()
				a.rememberRailScroll()
				a.railView(t)
				a.restoreRailScroll()
			})
			a.chatSurface(t)
		}
	})
	if a.ui.drawerOverlay {
		a.region(a.ui.overlayRev, func() { ui.Overlay(func() { a.drawerOverlayView(t) }) })
	}
}

// chatSurface is the conversation card and any sibling drawers in chat mode.
func (a *App) chatSurface(t theme.Tokens) {
	ui.Row().Style(s.Grow(1), s.Height(s.Fill), s.Padding(paneInset, paneInset)).Children(func() {
		pane := ui.Column().Style(s.Height(s.Fill), s.Grow(1), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip))
		pane.Children(func() { a.paneView(t) })
		if !a.ui.drawerOverlay {
			a.drawersInRow(t)
		}
	})
}

// workspaceSurface pads a full-width workspace card the same way the chat card
// is inset, keeping drawers as sibling columns when there is room.
func (a *App) workspaceSurface(t theme.Tokens, body func(theme.Tokens)) {
	ui.Row().Style(s.Grow(1), s.Height(s.Fill), s.Padding(paneInset, paneInset)).Children(func() {
		body(t)
		if !a.ui.drawerOverlay {
			a.drawersInRow(t)
		}
	})
}

// drawersInRow draws the open drawer as a sibling of the conversation card.
func (a *App) drawersInRow(t theme.Tokens) {
	if !(a.panels.inspectorOpen && a.workspace.workspace == wsChat) {
		return
	}
	ui.Row().Key("drawer-in-row").Style(s.Height(s.Fill)).Style(s.Of(ui.Animate(&ui.Transition{Animation: animCurve(220)}))).Children(func() {
		a.drawerSlot(t)
		a.inspectorView(t)
	})
}

// drawerOverlayView pins the open drawer to the window's right edge, above the
// conversation, so the chat keeps the width it had before the drawer opened.
func (a *App) drawerOverlayView(t theme.Tokens) {
	// The sheet carries the card look itself: pinned by three edges it has no
	// layout parent to inherit it from, and a bare column reads as a hole in the
	// window rather than a sheet lying on it.
	sheet := ui.Column().Key("drawer-overlay").Style(s.Position(s.Absolute), s.Top(paneInset), s.Right(paneInset), s.Bottom(paneInset), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip), s.Shadow(s.BoxShadow{X: 0, Y: 14, Blur: 34, Spread: 0, Color: s.RGBA(0, 0, 0, 0.20)})).Style(s.Of(ui.Animate(&ui.Transition{Animation: animCurve(220)})))
	sheet.Children(func() {
		if a.panels.inspectorOpen && a.workspace.workspace == wsChat {
			a.inspectorView(t)
		}
	})
}

// drawerSlot is the gap between the conversation card and a drawer: the drawer
// floats on the same canvas, so the two read as separate sheets.
func (a *App) drawerSlot(t theme.Tokens) {
	ui.Box().Style(s.Width(paneInset), s.Height(s.Fill))
}

// paneView is the right side: a header naming the chat, the transcript, and the
// composer or approval card at the bottom.
func (a *App) paneView(t theme.Tokens) {
	ui.Column().Style(s.Grow(1), s.Height(s.Fill)).Children(func() {
		a.paneHeader(t)
		if a.panels.flow.open {
			a.flowView(t)
			return
		}
		if !(a.panels.inspectorOpen && a.panels.inspectorTab == inspectorRun) {
			a.ledgerBar(t)
		}
		a.syncFind()
		a.findBar(t)
		a.region(a.ui.threadRev, func() {
			// Streaming frames land here: drain them before drawing so a patch does not
			// wait for the next full rebuild or heartbeat tick. Always drain: the first
			// frame of an idle -> running transition is what makes running() true.
			a.drain()
			a.rememberThreadScroll()
			a.transcriptView(t)
			a.restoreThreadScroll()
		})
		a.statusStrip(t)
		a.outboxBar(t)
		// The composer keeps the element it has across a rebuild of anything
		// else: it owns the keyboard, and a rebuild is where a caret goes.
		a.region(a.ui.composerRev, func() { a.composerArea(t) })
	})
}

func (a *App) paneHeader(t theme.Tokens) {
	// The header is the window's other title bar: with the rail's strip it makes
	// the top of the window draggable, which is where a hand goes first.
	header := ui.Row().Style(s.Width(s.Fill), s.Height(48), s.Padding(0, gutter), s.Align(s.Center), s.Gap(8)).
		DragWindow()
	header.Children(func() {
		if a.ui.railCollapsed {
			expand := ui.ButtonBase().Key("chat-expand").Style(s.Width(24), s.Height(24), s.Radius(theme.RadiusChip), s.Shrink(0), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer), s.Hover(s.Background(t.Hover))).Tooltip(i18n.T("expandRail"))
			expand.Children(func() {
				ui.Icon(icons.Panel).Style(s.Width(14), s.Height(14)).Style(s.TextColor(t.Ink2))
			})
			expand.OnClick(a.toggleRailCollapsed)
		}
		if a.workspace.agentReturn != 0 && a.workspace.active != a.workspace.agentReturn {
			back := ui.ButtonBase().Key("agent-back").Style(s.Height(24), s.Padding(0, 8), s.Radius(theme.RadiusChip), s.Shrink(0), s.Background(t.Surface), s.BorderWidth(1), s.BorderColor(t.Line), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
			back.Children(func() {
				ui.Text(i18n.T("agentBack")).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.Ink2), s.MaxLines(1))
			})
			back.OnClick(a.backToMain)
		}
		if surface, ok := a.activeConv(); ok {
			ui.Text(surface.Title).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1), s.Shrink(1), s.MinWidth(0))
		} else if a.workspace.agentReturn != 0 {
			label := "#" + strconv.Itoa(a.workspace.active)
			if a.workspace.agentLabel != "" {
				label = a.workspace.agentLabel + " · " + label
			}
			ui.Text(label).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1), s.Shrink(1), s.MinWidth(0))
		}
		ui.Spacer()
		a.flowChip(t)
		// What the chat has cost so far sits with its name: the prompt bar is
		// [+ | field | model | send] exactly, and a fourth control in that row
		// pushed the input out of shape.
		a.usageChip(t)
		a.inspectorToggle(t)
		if !a.sync.online {
			ui.Icon(icons.AlertTriangle).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.Destructive))
			ui.Text(i18n.T("loadFailed")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.MaxLines(1))
			retry := ui.ButtonBase().Style(s.Radius(theme.RadiusChip), s.Padding(4, 8), s.Cursor(s.CursorPointer))
			retry.Children(func() {
				ui.Text(i18n.T("retry")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Primary))
			})
			retry.OnClick(a.requestRefresh)
		}
	})
}

// inspectorToggle is the single way into the right-hand session inspector.
func (a *App) inspectorToggle(t theme.Tokens) {
	btn := ui.ButtonBase().Key("inspector-toggle").Style(s.MinWidth(24), s.Height(22), s.Padding(0, 4), s.Radius(theme.RadiusChip), s.Gap(4), s.Shrink(0), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("inspector"))
	if a.panels.inspectorOpen {
		btn.Style(s.Background(t.Secondary))
	}
	btn.Children(func() {
		color := t.MutedFg
		if a.panels.inspectorOpen {
			color = t.Foreground
		}
		ui.Icon(icons.Panel).Style(s.Width(12), s.Height(12)).Style(s.TextColor(color))
		if n := a.changesCount(); n > 0 {
			ui.Text(strconv.Itoa(n)).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Primary), s.MaxLines(1))
		}
	})
	btn.OnClick(a.toggleInspector)
}

// queueRows is how many waiting messages the strip spells out; past that it
// counts them.
const queueRows = 3

// statusStrip draws what the composer cannot say while it is an approval card:
// the messages waiting behind the running turn, and the last failed action.
func (a *App) statusStrip(t theme.Tokens) {
	inbox := a.inboxItems()
	elapsed, running := a.runSoFar()
	if len(inbox) == 0 && a.composer.notice == "" && !running {
		return
	}
	// Same centered reading measure as the composer, so the strip and the card
	// share their left and right edges.
	ui.Column().Style(s.Width(s.Fill), s.Padding(0, gutter, 0, gutter)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Justify(s.Center)).Children(func() {
			ui.Column().Style(s.Grow(1), s.MaxWidth(maxContent), s.Gap(4)).Children(func() {
				if running {
					ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
						ui.Icon(icons.Clock).Style(s.Width(10), s.Height(10)).Style(s.TextColor(t.MutedFg))
						ui.Text(i18n.TF("runElapsed", map[string]any{"t": shortDuration(elapsed)})).
							Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg))
					})
					a.activeToolRows(t)
				}
				for index, item := range inbox {
					if index == queueRows {
						ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
							ui.Icon(icons.Clock).Style(s.Width(10), s.Height(10)).Style(s.TextColor(t.MutedFg))
							ui.Text(i18n.TF("queueMore", map[string]any{"n": len(inbox) - index})).
								Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg))
						})
						break
					}
					text := inboxText(item.Content)
					if text == "" {
						text = i18n.T("queueUntitled")
					}
					ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
						label := i18n.T("queued")
						if item.Mode == "steer" {
							label = i18n.T("queueSteer")
						}
						chip := ui.Row().Style(s.Height(20), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Align(s.Center), s.Background(t.Field))
						chip.Children(func() {
							ui.Text(label).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.Ink2))
						})
						ui.Text(text).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.MaxLines(1), s.Grow(1))
					})
				}
				if a.composer.notice != "" {
					color, icon := t.Destructive, icons.AlertTriangle
					if a.composer.noticeOK {
						color, icon = t.MutedFg, icons.Check
					}
					ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
						ui.Icon(icon).Style(s.Width(10), s.Height(10)).Style(s.TextColor(color))
						ui.Text(a.composer.notice).Style(s.FontSize(theme.TextMicro), s.TextColor(color), s.MaxLines(2))
					})
				}
			})
		})
	})
}
