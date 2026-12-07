package app

// The settings panel: the switches the rail's footer used to carry, behind one
// gear. There were only two, but the right panel is about to add more (which
// side widens, whether the diff folds), and a footer of unrelated icons is the
// wrong place to grow those.

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
)

// settingsPanel is only a latch: every switch it shows reads and writes prefs
// directly, so the panel never holds a copy that could drift.
type settingsPanel struct {
	open bool
}

// toggleSettings is the settings sheet, from the rail button or from ⌘K.
func (a *App) toggleSettings() {
	a.settings.open = !a.settings.open
	a.invalidate()
}

func (a *App) settingsDialog(t theme.Tokens) {
	if !a.settings.open {
		return
	}
	// TODO(mygo 1.0): ui.Modal takes a signal in 1.0, not a pointer: keep a.settings.open in a *ui.Signal and pass it
	// TODO(mygo 1.0): ui.Modal is gone: use ui.Dialog(open, func(panel ui.Element) { … })
	ui.Dialog(a.bindBool(&a.settings.open), func(panel ui.Element) {
		// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		// TODO(mygo 1.0): .Style(s.Border(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Column().Style(s.Width(340), s.Padding(16), s.Gap(12), s.Radius(theme.RadiusWindow), s.Background(t.Surface), s.BorderWidth(1), s.BorderColor(t.Line), s.Shadow(s.BoxShadow{X: 0, Y: 12, Blur: 40, Spread: 0, Color: s.RGBA(0, 0, 0, 0.22)})).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("settings")).Style(s.FontSize(theme.TextTitle), s.FontWeight(600), s.TextColor(t.Ink))
			a.settingsChoice(t, i18n.T("language"),
				[]string{"中文", "English"},
				func() int {
					if i18n.Current() == i18n.EN {
						return 1
					}
					return 0
				},
				func(picked int) {
					if picked == 1 {
						a.setLang(i18n.EN)
					} else {
						a.setLang(i18n.ZH)
					}
				})
			a.settingsChoice(t, i18n.T("theme"),
				[]string{i18n.T("themeSystem"), i18n.T("themeLightName"), i18n.T("themeDarkName")},
				func() int {
					switch a.prefs.Theme {
					case "light":
						return 1
					case "dark":
						return 2
					}
					return 0
				},
				func(picked int) {
					a.setTheme([3]string{"", "light", "dark"}[picked])
				})
			a.settingsChoice(t, i18n.T("remind"),
				[]string{i18n.T("remindOn"), i18n.T("remindOff")},
				func() int {
					if a.prefs.Silent {
						return 1
					}
					return 0
				},
				func(picked int) { a.setSilent(picked == 1) })
			a.settingsChoice(t, i18n.T("quietHours"),
				[]string{i18n.T("quietOn"), i18n.T("quietOff")},
				func() int {
					if a.prefs.Quiet == "off" {
						return 1
					}
					return 0
				},
				func(picked int) { a.setQuiet(picked == 0) })
			a.settingsChoice(t, i18n.T("dailyCap"),
				[]string{i18n.T("capFive"), i18n.T("capOff")},
				func() int {
					if a.prefs.DailyCap == "off" {
						return 1
					}
					return 0
				},
				func(picked int) { a.setCap(picked == 0) })
			a.settingsChoice(t, i18n.T("railGroup"),
				[]string{i18n.T("railGroupKind"), i18n.T("railGroupProject")},
				func() int {
					if a.prefs.groupByProject() {
						return 1
					}
					return 0
				},
				func(picked int) { a.setRailGroup([2]string{"", groupProject}[picked]) })
		})
	})
}

// settingsChoice is one labelled set of peers: a quiet group with the chosen one
// raised, the same shape as the rail's 会话 | 任务 switch.
func (a *App) settingsChoice(t theme.Tokens, label string, options []string,
	current func() int, pick func(int)) {
	ui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(label).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
		// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Row().Style(s.Width(s.Fill), s.Height(28), s.Radius(theme.RadiusControl), s.Padding(4), s.Gap(4), s.Background(t.Field)).Children(func() {
			on := current()
			for index, text := range options {
				at, atText := index, text
				active := at == on
				btn := ui.ButtonBase().Style(s.Grow(1), s.Height(24), s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
				if active {
					// Raised on the track, with a hairline: on a white panel the
					// plain page colour is the louder of the two.
					// TODO(mygo 1.0): .Border is an attribute now: put s.Border(…) in the element's Style, given a signal or a function of the state
					// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
					btn = btn.Style(s.Background(t.Surface)).Style(s.BorderWidth(1), s.BorderColor(t.LineSoft))
				}
				btn.Children(func() {
					color, weight := t.Ink3, 500
					if active {
						color, weight = t.Ink, 600
					}
					// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(atText).Style(s.FontSize(theme.TextSmall), s.FontWeight(s.Weight(weight)), s.TextColor(color), s.MaxLines(1))
				})
				btn.OnClick(func() { pick(at) })
			}
		})
	})
}

// settingsButton is the rail footer's way in: one icon where the two switches
// used to be.
func (a *App) settingsButton(t theme.Tokens) {
	btn := ui.ButtonBase().Style(s.Width(24), s.Height(24)).Style(s.Radius(theme.RadiusControl), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("settings"))
	btn.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.Sliders).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
	})
	btn.OnClick(func() {
		a.settings.open = true
		a.invalidate()
	})
}
