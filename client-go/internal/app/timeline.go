package app

import (
	"encoding/json"
	"sort"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// timelineWidth is how wide the drawer is. Narrower than the changes drawer: a
// line of "ran bash · go build ./..." needs no diff's worth of room.
const timelineWidth = 320

// timelineCap is how many of the newest events are kept. A chat that ran all
// afternoon has thousands of blocks, and nobody scrolls to the top of a day to
// find what happened at breakfast; the cache also stays small this way.
const timelineCap = 400

// timelineState is the drawer's flag and the events derived for the chat it was
// opened on, remembered so the projection runs once per change, not per frame.
type timelineState struct {
	open bool

	conv    int
	version uint64
	events  []timelineEvent
	// fresh is false when the cache does not describe this chat any more.
	fresh bool
}

// timelineKind is what an event was, which is what colour its dot is.
type timelineKind int

const (
	tlUser timelineKind = iota
	tlAssistant
	tlThinking
	tlTool
	tlError
)

// timelineEvent is one thing that happened at one time: who, what, and the line
// that says which of twenty bash calls it was.
type timelineEvent struct {
	at     time.Time
	kind   timelineKind
	label  string
	detail string
	// entry is the message the event came from, so a click can go there.
	entry int
}

// toggleTimeline opens the drawer on the active chat, or closes it.
func (a *App) toggleTimeline() {
	a.tl.open = !a.tl.open
	if a.tl.open {
		// One right edge, one drawer.
		a.mem.open = false
		a.changes.open = false
		a.projects.open = false
	}
	a.invalidate()
}

// timelineEvents is the active chat's history as a list of what happened when.
// It is derived from the entries the transcript already has: the bridge has no
// endpoint for this, and it does not need one — every event is a message the
// reader has already been shown, in the order it arrived.
func (a *App) timelineEvents() []timelineEvent {
	th := a.threads[a.active]
	if th == nil || !th.loaded {
		return nil
	}
	if a.tl.fresh && a.tl.conv == a.active && a.tl.version == th.version {
		return a.tl.events
	}
	events := projectTimeline(th.entries)
	a.tl = timelineState{open: a.tl.open, conv: a.active, version: th.version, events: events, fresh: true}
	return events
}

// projectTimeline is the pure half: entries in, events out, oldest first.
func projectTimeline(entries []protocol.Entry) []timelineEvent {
	ordered := make([]protocol.Entry, len(entries))
	copy(ordered, entries)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].ID < ordered[j].ID })

	events := make([]timelineEvent, 0, len(ordered))
	seen := map[int]bool{}
	for _, entry := range ordered {
		// A page and the socket's window can name the same entry twice.
		if seen[entry.ID] {
			continue
		}
		seen[entry.ID] = true
		view := parseEntry(entry)
		if view.userText != "" {
			events = append(events, timelineEvent{
				at: view.at, kind: tlUser, entry: entry.ID,
				label:  i18n.T("tlUser"),
				detail: clip(oneLine(view.userText), 120),
			})
		}
		for _, block := range view.blocks {
			switch block.kind {
			case "text":
				events = append(events, timelineEvent{
					at: block.at, kind: tlAssistant, entry: entry.ID,
					label:  i18n.T("tlAssistant"),
					detail: clip(oneLine(block.text), 120),
				})
			case "thinking":
				// A thought is the one event with nothing to say in a list: the
				// words are the transcript's, and "thought for a while" is not
				// worth a row. It stays in the count, not in the timeline.
				continue
			case "tool-result":
				continue
			default:
				detail := argsSummary(json.RawMessage(block.args))
				if detail == "" {
					detail = clip(oneLine(block.text), 120)
				}
				events = append(events, timelineEvent{
					at: block.at, kind: tlTool, entry: entry.ID,
					label:  i18n.T("tlTool"),
					detail: block.name + timelineSep + detail,
				})
			}
		}
		if view.errText != "" {
			events = append(events, timelineEvent{
				at: view.at, kind: tlError, entry: entry.ID,
				label:  i18n.T("tlError"),
				detail: clip(oneLine(view.errText), 120),
			})
		}
	}
	if len(events) > timelineCap {
		events = events[len(events)-timelineCap:]
	}
	return events
}

// timelineSep is what stands between a tool's name and its argument: a middle
// dot, not a dash, so "bash · go build" reads as one label rather than a range.
const timelineSep = " · "

// timelineView draws the drawer: one heading per day, one line per event, the
// clock at the left edge so the column of times can be read as a column.
func (a *App) timelineView(t theme.Tokens) {
	// TODO(mygo 1.0): .Style(s.Border(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Column().Style(s.Width(timelineWidth), s.Shrink(1), s.MinWidth(280), s.Height(s.Fill), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip)).
		Children(func() {
			a.timelineHeader(t)
			// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Box().Style(s.Width(timelineWidth), s.Height(1), s.Background(t.Line))
			events := a.timelineEvents()
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if len(events) == 0 {
				ui.Box().Style(s.Padding(16, 16)).Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("timelineEmpty")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.MaxLines(3))
				})
				return
			}
			a.timelineList(t, events)
		})
}

func (a *App) timelineHeader(t theme.Tokens) {
	// DragWindow: the drawer sits at the top too, so its header drags as well.
	ui.Row().Style(s.Width(s.Fill), s.Height(48), s.Padding(0, 12), s.Align(s.Center), s.Gap(8)).
		DragWindow().Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.Clock).Style(s.Width(13), s.Height(13)).Style(s.TextColor(t.Ink3))
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.T("timeline")).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
		ui.Spacer()
		closeBtn := ui.ButtonBase().Style(s.Width(20), s.Height(20)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("close"))
		closeBtn.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.X).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
		})
		closeBtn.OnClick(func() { a.tl.open = false })
	})
}

// timelineList draws the events newest last, so the bottom of the drawer is the
// newest thing that happened — the same direction the transcript reads.
func (a *App) timelineList(t theme.Tokens, events []timelineEvent) {
	list := ui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Padding(4, 8, 12, 8), s.Gap(4))
	list.Children(func() {
		lastDay := ""
		for _, event := range events {
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if day := dayKey(event.at); day != "" && day != lastDay {
				lastDay = day
				ui.Row().Style(s.Width(s.Fill), s.Height(26), s.Padding(4, 4, 0, 4), s.Align(s.End)).Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(dayLabel(event.at)).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3), s.MaxLines(1))
				})
			}
			a.timelineRow(t, event)
		}
	})
}

// timelineRow is one event: the clock, the dot that says what it was, and two
// lines — what happened and the words that identify it. A row is a button: the
// transcript and the timeline are two views of the same messages, and clicking
// one is how a reader gets from "when" to "which".
func (a *App) timelineRow(t theme.Tokens, event timelineEvent) {
	row := ui.ButtonBase().Style(s.Width(s.Fill), s.Padding(4, 4), s.Gap(8), s.Align(s.Start), s.Radius(theme.RadiusChip), s.Cursor(s.CursorPointer))
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	row = row.Style(s.Hover(s.Background(t.Field)))
	row.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(clockTime(event.at)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
		// TODO(mygo 1.0): .Style(s.Background(timelineTone(t, event.kind))) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(timelineTone(t, event.kind)), s.Margin(5, 0, 0, 0))
		ui.Column().Style(s.Grow(1), s.MinWidth(0), s.Gap(4)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(event.label).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
			if event.detail != "" {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(event.detail).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.MaxLines(2))
			}
		})
	})
	row.OnClick(func() { a.jumpToEntry(event.entry) })
}

// jumpToEntry scrolls the transcript to the row the entry produced. A tool call
// has no row of its own — it is folded behind its turn — so an entry the
// projection did not put on a row lands on the nearest row before it, which is
// that turn's fold.
func (a *App) jumpToEntry(entry int) {
	if entry <= 0 {
		return
	}
	target := entryRowIndex(a.threadRows(a.active), entry)
	if target < 0 {
		return
	}
	a.vm.threadList.ScrollTo(target, s.Center)
}

// entryRowIndex is the pure half of jumpToEntry: the last row at or before the
// entry, which is where a reader expects the answer to be.
func entryRowIndex(rows []threadRow, entry int) int {
	target := -1
	for i := range rows {
		if rows[i].entry > entry {
			break
		}
		if rows[i].entry > 0 {
			target = i
		}
	}
	return target
}

// timelineTone is the dot's colour: who spoke, and whether something broke.
func timelineTone(t theme.Tokens, kind timelineKind) s.Color {
	switch kind {
	case tlUser:
		return t.Brand
	case tlAssistant:
		return t.Green
	case tlTool:
		return t.Orange
	case tlError:
		return t.Red
	}
	return t.Ink3
}
