package app

// The shortcuts, written down where they can be read.
//
// A handful of keys is enough to be useful and few enough to forget; a sheet the
// reader can call up is cheaper than putting them all in the interface.

import (
	"pilot/internal/i18n"
	"pilot/internal/theme"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// shortcut is one line of the sheet: the key as it is printed on a Mac keyboard,
// and what it does.
type shortcut struct{ keys, label string }

// shortcuts is the sheet, in the order the keys are worth learning.
func (a *App) shortcuts() []shortcut {
	return []shortcut{
		{"⌘K", i18n.T("palette")},
		{"⌘P", i18n.T("gotoFile")},
		{"⌘F", i18n.T("find")},
		{"⌘J", i18n.T("jumpToLatest")},
		{"⌘\\", i18n.T("collapseRail")},
		{"⌘⇧M", i18n.T("memory")},
		{"⌘⇧C", i18n.T("changesTab")},
		{"⌘⇧T", i18n.T("timeline")},
		{"⇧⌘E", i18n.T("exportMarkdown")},
		{"⌘⇧/", i18n.T("shortcuts")},
	}
}

// toggleCheatsheet shows or hides the sheet. It is a dialog like any other, so
// opening it closes the palette behind it.
func (a *App) toggleCheatsheet() {
	a.cheatsheet = !a.cheatsheet
	if a.cheatsheet {
		a.palette.open = false
	}
	a.invalidate()
}

// cheatsheetDialog draws the sheet: keys in one column, what they do in the other.
func (a *App) cheatsheetDialog(t theme.Tokens) {
	if !a.cheatsheet {
		return
	}
	// TODO(mygo 1.0): ui.Modal takes a signal in 1.0, not a pointer: keep a.cheatsheet in a *ui.Signal and pass it
	// TODO(mygo 1.0): ui.Modal is gone: use ui.Dialog(open, func(panel ui.Element) { … })
	ui.Dialog(a.bindBool(&a.cheatsheet), func(panel ui.Element) {
		// The card covers the modal's own frame, the way the palette's does; a
		// narrower card inside it would read as two nested panels.
		// TODO(mygo 1.0): .Style(style.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		// TODO(mygo 1.0): .Style(style.Border(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Column().Style(style.Width(480), style.Gap(4), style.Padding(16), style.Radius(theme.RadiusWindow), style.Background(t.Surface), style.BorderWidth(1), style.BorderColor(t.Line), style.Shadow(style.BoxShadow{X: 0, Y: 12, Blur: 40, Spread: 0, Color: style.RGBA(0, 0, 0, 0.22)})).
			Children(func() {
				// TODO(mygo 1.0): .Style(style.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("shortcuts")).Style(style.FontSize(theme.TextTitle), style.FontWeight(600), style.TextColor(t.Ink), style.Padding(0, 0, 8, 0))
				// TODO(mygo 1.0): this loop runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
				for _, s := range a.shortcuts() {
					ui.Row().Style(style.Width(452), style.Padding(4, 0)).Children(func() {
						// TODO(mygo 1.0): .Style(style.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
						ui.Text(s.keys).Style(style.Width(70), style.FontSize(theme.TextRow), style.TextColor(t.Ink))
						// TODO(mygo 1.0): .Style(style.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
						ui.Text(s.label).Style(style.FontSize(theme.TextRow), style.TextColor(t.Ink3))
					})
				}
				// TODO(mygo 1.0): .Style(style.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("shortcutHint")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.MutedFg), style.Padding(12, 0, 0, 0))
			})
	})
}
