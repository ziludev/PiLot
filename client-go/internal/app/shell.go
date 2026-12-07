package app

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
)

const (
	// railWidth is the rail in points before anyone drags its edge. Beautiful
	// UI's own sidebar is 224; a Chinese title needs a little more.
	railWidth = 232
	// railMin and railMax bound the drag: narrower than the first, titles are
	// initials; wider than the second, the transcript has no room.
	railMin = 200
	railMax = 420
	// gutter is the horizontal breathing room of the transcript and composer.
	gutter = 22
	// titleBar is the strip the window's traffic lights sit over.
	titleBar = 38
	// paneInset is how far the conversation card floats off the window edge.
	paneInset = 8
)

// shell is the window: the canvas, the rail on it, and one surface card for the
// conversation. Beautiful UI separates chrome from content by layer, not by a
// 1px divider, so there is no hairline between the two columns.
func (a *App) shell(t theme.Tokens) {
	// TODO(mygo 1.0): .Style(s.Background(t.Page)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Row().Style(s.Width(s.Fill), s.Height(s.Fill), s.Background(t.Page)).Children(func() {
		// The rail builds on its own count: a frame of a running turn does not
		// rebuild the list the reader is scrolling.
		a.region(a.railRev, func() {
			a.rememberRailScroll()
			a.railView(t)
			a.restoreRailScroll()
		})
		// The inset is padding on a wrapper, not margin on each sheet: a Row
		// drops a child's vertical margin, so a margin here would leave the card
		// touching the window's top and bottom edges.
		ui.Row().Style(s.Grow(1), s.Height(s.Fill), s.Padding(paneInset, paneInset)).Children(func() {
			// TODO(mygo 1.0): .Style(s.Border(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			pane := ui.Column().Style(s.Height(s.Fill), s.Grow(1), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip))
			pane.Children(func() { a.paneView(t) })
			// A drawer takes a column of its own only when the window could grow
			// for it. On a display with no room left it would have to come out of
			// the chat, so it floats above the chat's right edge instead — same
			// sheet, still on the canvas, and the reading measure never moves.
			if !a.drawerOverlay {
				a.drawersInRow(t)
			}
		})
	})
	// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	if a.drawerOverlay {
		a.region(a.overlayRev, func() { ui.Overlay(func() { a.drawerOverlayView(t) }) })
	}
}

// drawersInRow draws the open drawer as a sibling of the conversation card.
func (a *App) drawersInRow(t theme.Tokens) {
	if !a.mem.open && !a.changes.open && !a.projects.open && !a.tl.open {
		return
	}
	// TODO(mygo 1.0): transitions are the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…), in 1.0
	// TODO(mygo 1.0): an element's transition is the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…) in 1.0: as the old one, name Position, Size, Colors and Shadow where it named nothing, and give it Animation: ui.Animation{Duration: 200 * time.Millisecond, Ease: ui.EaseOut} where it had no Duration (see docs/ui/migration.md#animation)
	// TODO(mygo 1.0): ui.Motion is gone: an element enters and exits with the attributes s.Enter(…) and s.Exit(…), animated by ui.Animate(…) (see docs/ui/migration.md#animation)
	ui.Row().Key("drawer-in-row").Style(s.Height(s.Fill)).Style(s.Of(ui.Animate(&ui.Transition{Animation: animCurve(220)}))).Children(func() {
		if a.mem.open {
			a.drawerSlot(t)
			a.memoryView(t)
		}
		// One right edge, one drawer: two columns of detail do not fit, and a stale
		// flag must not be able to draw one over the other.
		if a.changes.open && !a.projects.open {
			a.drawerSlot(t)
			a.changesView(t)
		}
		if a.projects.open && !a.mem.open {
			a.drawerSlot(t)
			a.projectsView(t)
		}
		if a.tl.open {
			a.drawerSlot(t)
			a.timelineView(t)
		}
	})
}

// drawerOverlayView pins the open drawer to the window's right edge, above the
// conversation, so the chat keeps the width it had before the drawer opened.
func (a *App) drawerOverlayView(t theme.Tokens) {
	// The sheet carries the card look itself: pinned by three edges it has no
	// layout parent to inherit it from, and a bare column reads as a hole in the
	// window rather than a sheet lying on it.
	// TODO(mygo 1.0): .Style(s.Border(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	// TODO(mygo 1.0): transitions are the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…), in 1.0
	// TODO(mygo 1.0): an element's transition is the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…) in 1.0: as the old one, name Position, Size, Colors and Shadow where it named nothing, and give it Animation: ui.Animation{Duration: 200 * time.Millisecond, Ease: ui.EaseOut} where it had no Duration (see docs/ui/migration.md#animation)
	// TODO(mygo 1.0): ui.Motion is gone: an element enters and exits with the attributes s.Enter(…) and s.Exit(…), animated by ui.Animate(…) (see docs/ui/migration.md#animation)
	sheet := ui.Column().Key("drawer-overlay").Style(s.Position(s.Absolute), s.Top(paneInset), s.Right(paneInset), s.Bottom(paneInset), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip), s.Shadow(s.BoxShadow{X: 0, Y: 14, Blur: 34, Spread: 0, Color: s.RGBA(0, 0, 0, 0.20)})).Style(s.Of(ui.Animate(&ui.Transition{Animation: animCurve(220)})))
	sheet.Children(func() {
		switch {
		case a.changes.open:
			a.changesView(t)
		case a.tl.open:
			a.timelineView(t)
		case a.mem.open:
			a.memoryView(t)
		case a.projects.open:
			a.projectsView(t)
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
		a.stageBar(t)
		a.syncFind()
		a.findBar(t)
		a.region(a.threadRev, func() {
			a.rememberThreadScroll()
			a.transcriptView(t)
			a.restoreThreadScroll()
		})
		a.statusStrip(t)
		// The composer keeps the element it has across a rebuild of anything
		// else: it owns the keyboard, and a rebuild is where a caret goes.
		a.region(a.composerRev, func() { a.composerArea(t) })
	})
}

func (a *App) paneHeader(t theme.Tokens) {
	// The header is the window's other title bar: with the rail's strip it makes
	// the top of the window draggable, which is where a hand goes first.
	header := ui.Row().Style(s.Width(s.Fill), s.Height(48), s.Padding(0, gutter), s.Align(s.Center), s.Gap(8)).
		DragWindow()
	header.Children(func() {
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if surface, ok := a.activeConv(); ok {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(surface.Title).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
		}
		ui.Spacer()
		// What the chat has cost so far sits with its name: the prompt bar is
		// [+ | field | model | send] exactly, and a fourth control in that row
		// pushed the input out of shape.
		a.usageChip(t)
		a.memoryToggle(t)
		a.changesToggle(t)
		a.timelineToggle(t)
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if !a.online {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Destructive)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.AlertTriangle).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.Destructive))
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("loadFailed")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.MaxLines(1))
			retry := ui.ButtonBase().Style(s.Radius(theme.RadiusChip), s.Padding(4, 8), s.Cursor(s.CursorPointer))
			retry.Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Primary)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("retry")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Primary))
			})
			retry.OnClick(a.requestRefresh)
		}
	})
}

// memoryToggle is the header's way into the drawer. It sits before the offline
// warning because a warning pushes it aside when it matters.
func (a *App) memoryToggle(t theme.Tokens) {
	color := t.MutedFg
	if a.mem.open {
		color = t.Foreground
	}
	btn := ui.ButtonBase().Style(s.Width(22), s.Height(22)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("memory"))
	if a.mem.open {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		btn.Style(s.Background(t.Secondary))
	}
	btn.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.Database).Style(s.Width(12), s.Height(12)).Style(s.TextColor(color))
	})
	btn.OnClick(a.toggleMemory)
}

// changesToggle is the header's way into the changes drawer, next to memory
// because both read the chat rather than act on it.
func (a *App) changesToggle(t theme.Tokens) {
	color := t.MutedFg
	if a.changes.open {
		color = t.Foreground
	}
	btn := ui.ButtonBase().Style(s.Width(22), s.Height(22)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("changesTab"))
	if a.changes.open {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		btn.Style(s.Background(t.Secondary))
	}
	btn.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.GitBranch).Style(s.Width(12), s.Height(12)).Style(s.TextColor(color))
	})
	btn.OnClick(a.toggleChanges)
}

// timelineToggle is the header's way into the timeline, the third drawer that
// reads a chat rather than acting on it.
func (a *App) timelineToggle(t theme.Tokens) {
	color := t.Ink3
	if a.tl.open {
		color = t.Ink
	}
	btn := ui.ButtonBase().Style(s.Width(22), s.Height(22)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("timeline"))
	if a.tl.open {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		btn.Style(s.Background(t.Field))
	}
	btn.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.Clock).Style(s.Width(12), s.Height(12)).Style(s.TextColor(color))
	})
	btn.OnClick(a.toggleTimeline)
}

// queueRows is how many waiting messages the strip spells out; past that it
// counts them.
const queueRows = 3

// statusStrip draws what the composer cannot say while it is an approval card:
// the messages waiting behind the running turn, and the last failed action.
func (a *App) statusStrip(t theme.Tokens) {
	inbox := a.inboxItems()
	elapsed, running := a.runSoFar()
	if len(inbox) == 0 && a.notice == "" && !running {
		return
	}
	ui.Column().Style(s.Width(s.Fill), s.Padding(0, gutter, 0, gutter), s.Gap(4)).Children(func() {
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if running {
			ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Icon(icons.Clock).Style(s.Width(10), s.Height(10)).Style(s.TextColor(t.MutedFg))
				// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.TF("runElapsed", map[string]any{"t": shortDuration(elapsed)})).
					Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg))
			})
		}
		// TODO(mygo 1.0): this loop runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		for index, item := range inbox {
			if index == queueRows {
				ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Icon(icons.Clock).Style(s.Width(10), s.Height(10)).Style(s.TextColor(t.MutedFg))
					// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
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
				// A chip names what the line is; the words after it are the
				// message. Same shape as a tool chip, so a queued turn reads as
				// something that will happen rather than as a passing note.
				label := i18n.T("queued")
				if item.Mode == "steer" {
					label = i18n.T("queueSteer")
				}
				// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				chip := ui.Row().Style(s.Height(20), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Align(s.Center), s.Background(t.Field))
				chip.Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(label).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.Ink2))
				})
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(text).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.MaxLines(1), s.Grow(1))
			})
		}
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.notice != "" {
			// A notice is either news or a complaint, and the color says which:
			// an export that worked should not look like a file that failed.
			color, icon := t.Destructive, icons.AlertTriangle
			if a.noticeOK {
				color, icon = t.MutedFg, icons.Check
			}
			ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Icon(icon).Style(s.Width(10), s.Height(10)).Style(s.TextColor(color))
				// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(a.notice).Style(s.FontSize(theme.TextMicro), s.TextColor(color), s.MaxLines(2))
			})
		}
	})
}
