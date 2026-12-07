package app

// 扩展: what this bridge has installed, and which of it this chat gets.
//
// An extension is code the model can call, so the list is not a settings page
// of preferences — each row is a switch that changes the tools the next turn
// sees. The bridge refuses to touch the few that everything else stands on, and
// says so; the window repeats its answer rather than guessing at one.

import (
	"context"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// TODO(mygo 1.0): ui.ListState is gone: List takes items, a key and a row function; selection is a *ui.Signal[K] or a *ui.Set[K]
// extPanel is the list and the one write in flight. conv is the chat the rows
// were read for: a switch flips for a chat, so an answer for another chat is
// stale and dropped.
type extPanel struct {
	items    []protocol.Extension
	conv     int
	seq      int
	busy     bool
	failed   string
	toggling string
}

func (a *App) extensionsLabel() string {
	return i18n.T("extensions")
}

// loadExtensions reads them. Nothing polls: the set changes when the bridge is
// restarted or the list is asked again.
func (a *App) loadExtensions() {
	conv := a.active
	if conv == 0 {
		a.ext = extPanel{}
		a.invalidate()
		return
	}
	seq := a.ext.seq + 1
	a.ext.seq = seq
	a.ext.conv = conv
	a.ext.busy = true
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
		defer cancel()
		rows, err := a.api.Extensions(ctx, conv)
		a.post(event{kind: evExtensions, seq: seq, convID: conv, extensions: rows, err: err})
	}()
}

func (a *App) applyExtensions(seq, conv int, rows []protocol.Extension, err error) {
	if seq != a.ext.seq || conv != a.ext.conv {
		return
	}
	a.ext.busy = false
	if err != nil {
		a.ext.failed = err.Error()
		a.invalidate()
		return
	}
	a.ext.failed = ""
	a.ext.items = rows
	a.invalidate()
}

// toggleExtension flips one for the open chat. The switch says what it did as
// soon as the bridge answers; a refusal keeps the row as it was.
func (a *App) toggleExtension(row protocol.Extension) {
	if a.ext.conv == 0 || a.ext.toggling != "" || row.Fixed != "" {
		return
	}
	conv := a.ext.conv
	a.ext.toggling = row.Name
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
		defer cancel()
		rows, err := a.api.SetExtension(ctx, conv, row.Name, !row.Enabled)
		a.post(event{kind: evExtToggle, convID: conv, text: row.Name, extensions: rows, err: err})
	}()
}

func (a *App) applyExtToggle(conv int, name string, rows []protocol.Extension, err error) {
	if conv != a.ext.conv {
		return
	}
	a.ext.toggling = ""
	if err != nil {
		a.ext.failed = err.Error()
		a.invalidate()
		return
	}
	a.ext.failed = ""
	if len(rows) > 0 {
		a.ext.items = rows
	}
	a.invalidate()
}

// extLine is one row of the list: either a group's heading or an extension.
type extLine struct {
	group string
	row   protocol.Extension
}

// extLines sorts the list into the two groups that matter: what a page may turn
// off, and what it may not. Installed is the bridge's order, so the split is
// stable and the count on each heading is the truth about that group.
func extLines(rows []protocol.Extension) []extLine {
	var optional, system []protocol.Extension
	for _, row := range rows {
		if row.Fixed != "" {
			system = append(system, row)
			continue
		}
		optional = append(optional, row)
	}
	lines := make([]extLine, 0, len(rows)+2)
	add := func(label string, group []protocol.Extension) {
		if len(group) == 0 {
			return
		}
		lines = append(lines, extLine{group: label})
		for _, row := range group {
			lines = append(lines, extLine{row: row})
		}
	}
	add(i18n.T("extGroupOptional"), optional)
	add(i18n.T("extGroupSystem"), system)
	return lines
}

func (a *App) extensionsBody(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Padding(0, 8, 12, 8), s.Gap(8)).Children(func() {
		lines := extLines(a.ext.items)
		on := 0
		for _, row := range a.ext.items {
			if row.Enabled {
				on++
			}
		}
		ui.Row().Style(s.Height(22), s.Padding(0, 4), s.Gap(8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(itoa(len(a.ext.items))).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("extEnabledCount")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
			ui.Spacer()
			// on/total: the number that matters is how much of it this chat gets.
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(itoa(on)+"/"+itoa(len(a.ext.items))).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
			reload := ui.ButtonBase().Style(s.Width(20), s.Height(20)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("refresh"))
			reload.Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Icon(icons.RefreshCw).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.Ink3))
			})
			reload.OnClick(func() { a.loadExtensions() })
		})
		// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		switch {
		case a.ext.failed != "":
			// TODO(mygo 1.0): .Style(s.TextColor(t.Red)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.ext.failed).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Red), s.Padding(4, 4), s.MaxLines(3))
			return
		case a.ext.conv == 0:
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("extNoChat")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Padding(4, 4), s.MaxLines(3))
			return
		case a.ext.busy && len(a.ext.items) == 0:
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Padding(4, 4))
			return
		case len(a.ext.items) == 0:
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("extNone")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Padding(4, 4), s.MaxLines(3))
			return
		}
		// TODO(mygo 1.0): ui.List takes the items and a key in 1.0, not a *ListState: ui.List(items, func(it T) K { … }, func(it T, r ui.ListRow) { … }); what ListState held are the list's methods (.Select, .SelectMany, .FollowEnd, .RowHeight…)
		// TODO(mygo 1.0): .Style(s.Width(a.railW - 16)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Width(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.List(withIndex(lines), func(r indexed[extLine]) int { return r.I }, func(r indexed[extLine], _ ui.ListRow) {
			index := r.I
			line := lines[index]
			if line.group != "" {
				a.extensionGroup(t, line.group)
				return
			}
			a.extensionRow(t, line.row)
		}).Style(s.Grow(1), s.Width(a.railW-16))
	})
}

// extensionGroup is a heading over its rows: the same shape the rail's own
// sections have, so the list reads as two lists rather than one long one.
func (a *App) extensionGroup(t theme.Tokens, label string) {
	count := 0
	for _, row := range a.ext.items {
		if (label == i18n.T("extGroupSystem")) == (row.Fixed != "") {
			count++
		}
	}
	ui.Row().Style(s.Width(s.Fill), s.Height(28), s.Padding(4, 8, 4, 8), s.Gap(8), s.Align(s.Center)).
		Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(label).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(itoa(count)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Opacity(0.8))
		})
}

// extensionRow is one extension: its name, what it brings, and the switch.
func (a *App) extensionRow(t theme.Tokens, row protocol.Extension) {
	line := ui.Row().Style(s.Width(s.Fill), s.Height(40), s.Padding(4, 8), s.Gap(8), s.Align(s.Center), s.Radius(theme.RadiusControl))
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	if row.Fixed == "" {
		line = line.Style(s.Hover(s.Background(t.Hover)))
	}
	line.Children(func() {
		nameColor := t.Ink
		if !row.Enabled {
			nameColor = t.Ink3
		}
		ui.Column().Style(s.Grow(1), s.Gap(4)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(nameColor)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(row.Name).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(nameColor), s.MaxLines(1))
			detail := itoa(len(row.Tools)) + i18n.T("extTools")
			if len(row.Tools) == 0 {
				detail = i18n.T("extNoTools")
			}
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(detail).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
		})
		if row.Fixed != "" {
			return
		}
		a.extensionSwitch(t, row.Enabled, a.ext.toggling == row.Name,
			func() { a.toggleExtension(row) })
	})
}

// extensionSwitch is the one control on the row: a track with a knob, dark when
// on. A switch mid-flight says so by dimming rather than by moving early.
func (a *App) extensionSwitch(t theme.Tokens, on, busy bool, onClick func()) {
	track := ui.ButtonBase().Style(s.Width(30), s.Height(18), s.Radius(9), s.Padding(4), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("extToggleTip"))
	justify := s.Start
	if on {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		track = track.Style(s.Background(t.Brand))
		justify = s.End
	} else {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		track = track.Style(s.Background(t.LineStrong))
	}
	if busy {
		// TODO(mygo 1.0): .Opacity is an attribute now: put s.Opacity(…) in the element's Style, given a signal or a function of the state
		track = track.Style(ui.LiveOpacity(0.5))
	}
	// TODO(mygo 1.0): .Justify is an attribute now: put s.Justify(…) in the element's Style, given a signal or a function of the state
	track.Style(s.Justify(justify)).Children(func() {
		// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Box().Style(s.Width(14), s.Height(14)).Style(s.Radius(7), s.Background(t.Surface))
	})
	if !busy {
		track.OnClick(onClick)
	}
}
