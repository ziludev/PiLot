package app

// The usage calendar: what the last four months cost.
//
// Spend is the one number this app has that nobody can check by looking at the
// screen — a chat is a transcript, a task is a row, but a month of work is a
// shape. The bridge samples it per day; this draws those samples as the weeks
// they fell in, so a heavy Tuesday is visible as a darker square rather than as
// a line in a table.
//
// It lives behind a calendar button rather than in a tab: it answers "how much
// has this cost me" once a week, not every minute.

import (
	"context"
	"sort"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/theme"
)

const (
	// usageWeeks is how far back the grid goes: 17 weeks fits a 460-point
	// dialog at a 14-point cell and covers a quarter.
	usageWeeks = 17
	// usageDays is what the bridge is asked for: a week more than the grid, so
	// the first column is full whatever day of the week today is.
	usageDays = usageWeeks*7 + 7
)

type usagePanel struct {
	open bool
	seq  int

	busy   bool
	failed string
	days   []api.UsageDay
}

// toggleUsage opens the calendar, or closes it; opening reads the numbers.
func (a *App) toggleUsage() {
	a.usage.open = !a.usage.open
	if a.usage.open {
		a.loadUsage()
	}
	a.invalidate()
}

// loadUsage asks the bridge for the daily samples. seq retires a reply for a
// grid that was closed and reopened while it was in flight.
func (a *App) loadUsage() {
	a.usage.busy = true
	seq := a.usage.seq
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 15*time.Second)
		defer cancel()
		days, err := a.api.UsageCalendar(ctx, usageDays)
		a.post(event{kind: evUsage, seq: seq, usage: days, err: err})
	}()
}

// applyUsage fills the calendar, unless the panel moved on.
func (a *App) applyUsage(seq int, days []api.UsageDay, err error) {
	if seq != a.usage.seq || !a.usage.open {
		return
	}
	a.usage.busy = false
	if err != nil {
		a.usage.failed = err.Error()
		a.invalidate()
		return
	}
	a.usage.failed = ""
	a.usage.days = days
	a.invalidate()
}

// usageDialog draws the calendar while it is up.
func (a *App) usageDialog(t theme.Tokens) {
	if !a.usage.open {
		return
	}
	// TODO(mygo 1.0): ui.Modal takes a signal in 1.0, not a pointer: keep a.usage.open in a *ui.Signal and pass it
	// TODO(mygo 1.0): ui.Modal is gone: use ui.Dialog(open, func(panel ui.Element) { … })
	ui.Dialog(a.bindBool(&a.usage.open), func(panel ui.Element) {
		// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		// TODO(mygo 1.0): .Style(s.Border(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Column().Style(s.Width(460), s.Padding(16), s.Gap(12), s.Radius(theme.RadiusWindow), s.Background(t.Surface), s.BorderWidth(1), s.BorderColor(t.Line), s.Shadow(s.BoxShadow{X: 0, Y: 12, Blur: 40, Spread: 0, Color: s.RGBA(0, 0, 0, 0.22)})).Children(func() {
			ui.Row().Style(s.Width(s.Fill), s.Align(s.Center)).Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("usage")).Style(s.FontSize(theme.TextTitle), s.FontWeight(600), s.TextColor(t.Ink), s.Grow(1))
				start, _ := usageWindow(a.now)
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(start.Format("01-02")+" – "+a.now.Format("01-02")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
			})
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if a.usage.failed != "" {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Destructive)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(a.usage.failed).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Destructive), s.MaxLines(3))
			}
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if a.usage.days == nil {
				if a.usage.busy {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
				}
				return
			}
			a.usageGrid(t)
			a.usageTotals(t)
			ui.Row().Style(s.Width(s.Fill), s.Justify(s.End)).Children(func() {
				a.dialogButton(t, i18n.T("close"), true, func() {
					a.usage.open = false
				})
			})
		})
	})
}

// usageGrid is the heat map: 7 rows of weeks, oldest week on the left, so a
// column reads as one week Monday to Sunday.
func (a *App) usageGrid(t theme.Tokens) {
	byDate := make(map[string]api.UsageDay, len(a.usage.days))
	peak := 0.0
	for _, day := range a.usage.days {
		byDate[day.Date] = day
		if day.Cost > peak {
			peak = day.Cost
		}
	}
	start, _ := usageWindow(a.now)

	ui.Row().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
		// Weekday labels: every other row, because seven labels next to 17-point
		// squares is more ink than grid. They sit on the same 20-point pitch as
		// the squares, or the column drifts against the rows it names.
		ui.Column().Style(s.Gap(4), s.Padding(0, 0, 0, 4)).Children(func() {
			for row := 0; row < 7; row++ {
				label := ""
				switch row {
				case 0:
					label = i18n.T("weekdayMon")
				case 2:
					label = i18n.T("weekdayWed")
				case 4:
					label = i18n.T("weekdayFri")
				}
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(label).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Height(cellSize))
			}
		})
		for week := 0; week < usageWeeks; week++ {
			first := start.AddDate(0, 0, week*7)
			ui.Column().Style(s.Gap(4)).Children(func() {
				for row := 0; row < 7; row++ {
					date := first.AddDate(0, 0, row)
					day, ok := byDate[date.Format("2006-01-02")]
					a.usageCell(t, date, day.Cost, ok, peak)
				}
			})
		}
	})
}

// usageCell is one day: empty when nothing was spent, and four steps of the
// accent color up to the heaviest day in the window.
func (a *App) usageCell(t theme.Tokens, date time.Time, cost float64, ok bool, peak float64) {
	// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	cell := ui.Box().Style(s.Width(cellSize), s.Height(cellSize), s.Radius(3), s.Background(t.Field))
	switch {
	case !ok || cost <= 0:
		// Nothing spent, or nothing sampled: the quiet square says both.
	case peak <= 0:
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		cell = cell.Style(s.Background(blend(t.Surface, t.Brand, 0.2)))
	default:
		share := cost / peak
		level := 0.2
		switch {
		case share > 0.66:
			level = 0.86
		case share > 0.33:
			level = 0.6
		case share > 0.12:
			level = 0.4
		}
		// The shade is mixed rather than layered with alpha: a translucent
		// square over a popover loses its definition on a photo wallpaper, and
		// the whole point of the grid is telling one square from another.
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		cell = cell.Style(s.Background(blend(t.Surface, t.Brand, level)))
	}
	// The day's number is in the tooltip rather than on the square: at 11 points
	// a cell holds a color, not a figure.
	label := date.Format("01-02")
	if ok && cost > 0 {
		label += " · " + dollars(cost)
	}
	cell.Tooltip(label)
}

// usageTotals is the summary under the grid: what the window cost, what it
// bought, and the day that stands out.
func (a *App) usageTotals(t theme.Tokens) {
	total, tokens, best := 0.0, int64(0), api.UsageDay{}
	for _, day := range a.usage.days {
		total += day.Cost
		tokens += day.Tokens
		if day.Cost > best.Cost {
			best = day
		}
	}
	ui.Row().Style(s.Width(s.Fill), s.Gap(20), s.Padding(0, 0, 0, 4)).Children(func() {
		a.usageStat(t, i18n.T("usageCost"), dollars(total))
		a.usageStat(t, i18n.T("usageTokens"), compactTokens(tokens))
		if best.Date != "" {
			a.usageStat(t, i18n.T("usagePeak"), best.Date[5:]+" · "+dollars(best.Cost))
		}
	})
}

func (a *App) usageStat(t theme.Tokens, label, value string) {
	ui.Column().Style(s.Gap(4)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(label).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(value).Style(s.FontSize(theme.TextSmall), s.FontWeight(600), s.TextColor(t.Ink))
	})
}

// cellSize is how wide one day is; the grid is 17 of these plus gaps.
const cellSize = 17

// blend mixes two colors by share (0 = from, 1 = to). The calendar needs shades
// between the text color and the surface, and does not want alpha to get them.
func blend(from, to s.Color, share float64) s.Color {
	mix := func(a, b uint8) uint8 {
		return uint8(float64(a) + (float64(b)-float64(a))*share + 0.5)
	}
	return s.RGB(mix(from.R, to.R), mix(from.G, to.G), mix(from.B, to.B))
}

// usageWindow is the grid's first and last day: it ends on this week's Sunday so
// today sits where it belongs, and starts 17 weeks earlier.
func usageWindow(now time.Time) (time.Time, time.Time) {
	end := startOfDay(now)
	for end.Weekday() != time.Sunday {
		end = end.AddDate(0, 0, 1)
	}
	return end.AddDate(0, 0, -(usageWeeks*7 - 1)), end
}

// startOfDay drops the clock, so the grid is built from dates rather than from
// whatever second the window happened to open.
func startOfDay(at time.Time) time.Time {
	return time.Date(at.Year(), at.Month(), at.Day(), 0, 0, 0, 0, at.Location())
}

// compactTokens is a token count at a width a summary can hold: 4.1M rather
// than 4101630, which nobody reads past the first digit.
func compactTokens(n int64) string {
	switch {
	case n >= 1000000:
		return trimZero(float64(n)/1000000) + "M"
	case n >= 1000:
		return trimZero(float64(n)/1000) + "K"
	}
	return itoa(int(n))
}

// trimZero prints one decimal, and none when it is .0.
func trimZero(v float64) string {
	rounded := int(v*10 + 0.5)
	whole, tenth := rounded/10, rounded%10
	if tenth == 0 {
		return itoa(whole)
	}
	return itoa(whole) + "." + itoa(tenth)
}

// usageSorted is the days oldest first, which is what the totals and any future
// chart want regardless of how the bridge ordered them.
func usageSorted(days []api.UsageDay) []api.UsageDay {
	out := append([]api.UsageDay(nil), days...)
	sort.Slice(out, func(i, j int) bool { return out[i].Date < out[j].Date })
	return out
}
