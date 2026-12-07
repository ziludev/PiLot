package app

// The memory drawer: what the agent remembers about Alex, in the three scopes
// the bridge keeps, plus the curation pass that proposes new lines from the
// last day of transcripts.
//
// It is a drawer and not a rail tab because notes are sentences. A 260-point
// rail wraps them into noise, and the pass that turns a day of work into a
// handful of memory lines needs room to lay out the lines it wants to keep.

import (
	"context"
	"strconv"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

const (
	// memWidth is the drawer's width: enough for a wrapped sentence at 11.5pt.
	memWidth = 340
	// memHours is the window curation reads. One day is cheap enough to run on a
	// whim and is about what just happened.
	memHours = 24
	// memNoteLines caps a note: the memory files cap lines too, but a note that
	// was written before a cap changed should not push the rest off screen.
	memNoteLines = 6
)

// TODO(mygo 1.0): ui.ListState is gone: List takes items, a key and a row function; selection is a *ui.Signal[K] or a *ui.Set[K]
// memoryPanel is the drawer's state. notes hold the last read of each scope;
// suggesting is set once a pass has answered, and the drawer then shows the
// proposal instead of the notes until the user saves or cancels it.
type memoryPanel struct {
	open     bool
	tab      int
	chatID   int
	notes    [3][]protocol.Note
	loading  bool
	failed   string
	curating bool
	saving   bool

	suggesting bool
	sugg       []protocol.MemorySuggestion
	picked     []bool
	scanned    int
	tokens     int
	err        string
	saved      string
}

// memTabKeys are the drawer's tabs in the order the bridge scopes them.
var memTabKeys = [3]string{"memGlobal", "memWork", "memChat"}

// toggleMemory opens and closes the drawer. Opening reads the notes: the files
// change while the window is up (the agent writes them mid-turn), so a stale
// copy from last time would be a small lie.
func (a *App) toggleMemory() {
	a.mem.open = !a.mem.open
	if a.mem.open {
		// One right edge, one drawer.
		a.changes.open = false
		a.projects.open = false
		a.tl.open = false
		a.mem.saved = ""
		a.loadMemory()
	}
}

// loadMemory reads the three lists for the open chat. The chat list belongs to
// one conversation, so the request carries the id and the reply is dropped if
// the user moved on before it landed.
func (a *App) loadMemory() {
	if a.mem.loading {
		return
	}
	conv := a.active
	a.mem.chatID = conv
	a.mem.loading = true
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
		defer cancel()
		memory, err := a.api.Memory(ctx, conv)
		a.post(event{kind: evMemory, convID: conv, memory: memory, err: err})
	}()
}

func (a *App) applyMemory(convID int, memory *protocol.Memory, err error) {
	a.mem.loading = false
	if err != nil {
		a.mem.failed = err.Error()
		return
	}
	a.mem.failed = ""
	a.mem.notes[0], a.mem.notes[1] = memory.Global, memory.Work
	if convID == a.active && convID == a.mem.chatID {
		a.mem.notes[2] = memory.Chat
	}
}

// curateMemory asks the bridge to read the last day and propose lines. It is a
// model call, so the drawer says it is working and the reply is allowed to
// arrive with its own failure in it.
func (a *App) curateMemory() {
	if a.mem.curating {
		return
	}
	a.mem.curating = true
	a.mem.saved = ""
	a.mem.err = ""
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 3*time.Minute)
		defer cancel()
		curation, err := a.api.CurateMemory(ctx, memHours)
		a.post(event{kind: evCurate, curation: curation, err: err})
	}()
}

// applyCuration shows the proposal. Every line starts kept: the pass is the
// filter, and unchecking the few that are wrong beats ticking the many that are
// right.
func (a *App) applyCuration(curation *protocol.Curation, err error) {
	a.mem.curating = false
	a.mem.suggesting = true
	a.mem.sugg, a.mem.picked = nil, nil
	a.mem.err = ""
	if err != nil {
		a.mem.err = err.Error()
		return
	}
	a.mem.sugg = curation.Suggestions
	a.mem.picked = make([]bool, len(curation.Suggestions))
	for i := range a.mem.picked {
		a.mem.picked[i] = true
	}
	a.mem.scanned, a.mem.tokens = curation.Scanned, curation.Tokens
	if curation.Error != "" {
		a.mem.err = curation.Error
	}
}

// saveMemory writes the lines still ticked, then rereads the notes so the drawer
// shows them where they landed.
func (a *App) saveMemory() {
	if a.mem.saving {
		return
	}
	kept := a.keptLines()
	if len(kept) == 0 {
		a.mem.suggesting = false
		a.mem.sugg, a.mem.picked = nil, nil
		return
	}
	a.mem.saving = true
	a.mem.err = ""
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 15*time.Second)
		defer cancel()
		applied, err := a.api.ApplyMemory(ctx, kept)
		a.post(event{kind: evMemorySaved, applied: applied, err: err})
	}()
}

// keptLines is the proposal minus what the user unchecked, in the order the pass
// proposed them.
func (a *App) keptLines() []protocol.MemorySuggestion {
	var kept []protocol.MemorySuggestion
	for i, line := range a.mem.sugg {
		if i < len(a.mem.picked) && a.mem.picked[i] {
			kept = append(kept, line)
		}
	}
	return kept
}

func (a *App) applyMemorySaved(applied *protocol.MemoryApplied, err error) {
	a.mem.saving = false
	if err != nil {
		a.mem.err = err.Error()
		return
	}
	a.mem.suggesting = false
	a.mem.sugg, a.mem.picked = nil, nil
	a.mem.saved = i18n.TF("memSaved", map[string]any{"n": applied.Added})
	a.loadMemory()
}

// closeSuggestions goes back to the notes without writing anything.
func (a *App) closeSuggestions() {
	if a.mem.saving {
		return
	}
	a.mem.suggesting = false
	a.mem.sugg, a.mem.picked = nil, nil
	a.mem.err = ""
}

// memoryView is the drawer itself.
func (a *App) memoryView(t theme.Tokens) {
	// TODO(mygo 1.0): .Style(s.Border(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Column().Style(s.Width(memWidth), s.Shrink(1), s.MinWidth(260), s.Height(s.Fill), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip)).
		Children(func() {
			a.memoryHeader(t)
			// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Box().Style(s.Width(memWidth), s.Height(1), s.Background(t.Line))
			if a.mem.suggesting {
				a.memoryProposal(t)
			} else {
				a.memoryTabs(t)
				a.memoryNotes(t)
			}
			a.memoryFooter(t)
		})
}

func (a *App) memoryHeader(t theme.Tokens) {
	// DragWindow: the drawer sits at the top too, so its header drags as well.
	ui.Row().Style(s.Width(s.Fill), s.Height(48), s.Padding(0, 12), s.Align(s.Center), s.Gap(8)).
		DragWindow().Children(func() {
		title := i18n.T("memory")
		if a.mem.suggesting {
			title = i18n.T("memSuggest")
		}
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(title).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
		ui.Spacer()
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.mem.loading && !a.mem.suggesting {
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.Clock).Style(s.Width(10), s.Height(10)).Style(s.TextColor(t.MutedFg))
		}
		close := ui.ButtonBase().Style(s.Width(20), s.Height(20), s.Radius(theme.RadiusChip), s.Cursor(s.CursorPointer))
		close.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text("×").Style(s.FontSize(theme.TextTitle), s.TextColor(t.MutedFg))
		})
		close.OnClick(func() { a.mem.open = false })
	})
}

// memoryTabs switches scope. Three equal segments, like the rail's switch
// between chats and tasks, because these are peers too.
func (a *App) memoryTabs(t theme.Tokens) {
	ui.Row().Style(s.Width(s.Fill), s.Padding(0, 12, 8, 12), s.Gap(4)).Children(func() {
		// TODO(mygo 1.0): this loop runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		for index, key := range memTabKeys {
			at := index
			on := a.mem.tab == index
			tab := ui.ButtonBase().Style(s.Grow(1), s.Height(24), s.Radius(theme.RadiusChip), s.Cursor(s.CursorPointer))
			if on {
				// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
				tab.Style(s.Background(t.Background))
			}
			tab.Children(func() {
				color := t.MutedFg
				if on {
					color = t.Foreground
				}
				// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T(key)).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(color), s.MaxLines(1), s.Width(memWidth/3-16-2), s.TextAlign(s.Center))
			})
			tab.OnClick(func() {
				a.mem.tab = at
				// TODO(mygo 1.0): ui.ListState is gone: List takes items, a key and a row function; selection is a *ui.Signal[K] or a *ui.Set[K]
			})
		}
	})
}

func (a *App) memoryNotes(t theme.Tokens) {
	// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	if a.mem.failed != "" {
		ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Destructive)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.mem.failed).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Destructive), s.MaxLines(4))
		})
		return
	}
	notes := a.mem.notes[a.mem.tab]
	// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	if len(notes) == 0 {
		ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("memEmpty")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.MaxLines(3))
		})
		return
	}
	ui.Column().Style(s.Width(s.Fill), s.Padding(0, 12), s.Grow(1)).Children(func() {
		// TODO(mygo 1.0): ui.List takes the items and a key in 1.0, not a *ListState: ui.List(items, func(it T) K { … }, func(it T, r ui.ListRow) { … }); what ListState held are the list's methods (.Select, .SelectMany, .FollowEnd, .RowHeight…)
		ui.List(withIndex(notes), func(r indexed[protocol.Note]) int { return r.I }, func(r indexed[protocol.Note], _ ui.ListRow) {
			row := r.I
			a.memoryNote(t, notes[row])
		}).Style(s.Grow(1), s.Width(memWidth-24))
	})
}

func (a *App) memoryNote(t theme.Tokens, note protocol.Note) {
	ui.Column().Style(s.Width(s.Fill), s.Gap(4), s.Padding(8, 0)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Foreground)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(note.Text).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Foreground), s.MaxLines(memNoteLines))
		ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(memWhen(note.At)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
			a.memoryReceipt(t, note.Source)
		})
	})
}

// memoryReceipt says where a line came from. The first thing a wrong note makes
// you ask is "where did you get that", and the answer should be a place you can
// open, not another guess — so a line the agent wrote while talking in a chat
// links back to that chat. The chat you are in needs no receipt, and a note older
// than receipts says nothing rather than inventing one.
func (a *App) memoryReceipt(t theme.Tokens, source string) {
	label, conv := memSource(source)
	if label == "" || (conv != 0 && conv == a.active) {
		return
	}
	openable := conv != 0 && a.surfaceOf(conv) != nil
	// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	if !openable {
		// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text("· "+label).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
		return
	}
	btn := ui.ButtonBase().Style(s.Height(16), s.Radius(theme.RadiusChip), s.Padding(0, 4), s.Cursor(s.CursorPointer))
	btn.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text("· "+label).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
	})
	btn.OnClick(func() {
		a.mem.open = false
		a.selectConversation(conv)
	})
}

// memSource turns a receipt into words: the chat it was said in, the pass that
// wrote it down, or the memo typed in Feishu. The conversation comes back too so
// the view can offer to open it; "" means this note predates receipts.
func memSource(source string) (string, int) {
	switch {
	case strings.HasPrefix(source, "chat:"):
		id, err := strconv.Atoi(strings.TrimPrefix(source, "chat:"))
		if err != nil || id <= 0 {
			return "", 0
		}
		return i18n.TF("memFromChat", map[string]any{"n": id}), id
	case source == "curator":
		return i18n.T("memFromPass"), 0
	case source == "feishu":
		return i18n.T("memFromFeishu"), 0
	}
	return "", 0
}

// memoryProposal is the pass's answer: each line with a box to keep it, and the
// scope it would land in, because where a line goes decides whether it comes
// back into every conversation.
func (a *App) memoryProposal(t theme.Tokens) {
	// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	if len(a.mem.sugg) == 0 {
		ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12), s.Gap(8)).Children(func() {
			text := i18n.T("memNothing")
			if a.mem.err != "" {
				text = i18n.TF("memFailed", map[string]any{"err": oneLine(a.mem.err)})
			}
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(text).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.MaxLines(4))
		})
		return
	}
	ui.Column().Style(s.Width(s.Fill), s.Padding(0, 12), s.Grow(1)).Children(func() {
		// TODO(mygo 1.0): ui.List takes the items and a key in 1.0, not a *ListState: ui.List(items, func(it T) K { … }, func(it T, r ui.ListRow) { … }); what ListState held are the list's methods (.Select, .SelectMany, .FollowEnd, .RowHeight…)
		ui.List(withIndex(a.mem.sugg), func(r indexed[protocol.MemorySuggestion]) int { return r.I }, func(r indexed[protocol.MemorySuggestion], _ ui.ListRow) {
			row := r.I
			a.memoryPick(t, row)
		}).Style(s.Grow(1), s.Width(memWidth-24))
	})
}

func (a *App) memoryPick(t theme.Tokens, row int) {
	line := a.mem.sugg[row]
	ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Padding(8, 0), s.Align(s.Start)).Children(func() {
		// TODO(mygo 1.0): .Style(s.Border(t.Border)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		box := ui.ButtonBase().Style(s.Width(15), s.Height(15), s.Radius(theme.RadiusChip), s.BorderWidth(1), s.BorderColor(t.Border), s.Cursor(s.CursorPointer))
		if row < len(a.mem.picked) && a.mem.picked[row] {
			// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
			box.Style(s.Background(t.Primary))
		}
		box.Children(func() {
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if row < len(a.mem.picked) && a.mem.picked[row] {
				// TODO(mygo 1.0): .Style(s.TextColor(t.PrimaryFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text("✓").Style(s.FontSize(theme.TextMicro), s.TextColor(t.PrimaryFg))
			}
		})
		box.OnClick(func() {
			if row < len(a.mem.picked) {
				a.mem.picked[row] = !a.mem.picked[row]
			}
		})
		ui.Column().Style(s.Grow(1), s.Gap(4)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Foreground)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(line.Text).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Foreground), s.MaxLines(memNoteLines))
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(memScope(line.Scope)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
		})
	})
}

// memoryFooter is the drawer's one action: curate, then save or cancel once a
// proposal is on screen.
func (a *App) memoryFooter(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Padding(8, 12, 12, 12), s.Gap(8)).Children(func() {
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if note := a.memoryStatus(); note != "" {
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(note).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(2))
		}
		ui.Row().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
			if a.mem.suggesting {
				a.memoryButton(t, i18n.T("cancel"), t.Secondary, t.Foreground, func() {
					a.closeSuggestions()
				})
				kept := 0
				for _, on := range a.mem.picked {
					if on {
						kept++
					}
				}
				label := i18n.TF("memKeep", map[string]any{"n": kept})
				if a.mem.saving {
					label = i18n.T("memSaving")
				}
				a.memoryButton(t, label, t.Primary, t.PrimaryFg, func() { a.saveMemory() })
				return
			}
			label := i18n.TF("memCurate", map[string]any{"h": memHours})
			if a.mem.curating {
				label = i18n.T("memCurating")
			}
			a.memoryButton(t, label, t.Secondary, t.Foreground, func() { a.curateMemory() })
		})
	})
}

func (a *App) memoryButton(t theme.Tokens, label string, bg, fg s.Color, onClick func()) {
	btn := ui.ButtonBase().Style(s.Grow(1), s.Height(26), s.Radius(theme.RadiusChip), s.Background(bg), s.Cursor(s.CursorPointer))
	btn.Children(func() {
		ui.Text(label).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(fg), s.MaxLines(1), s.Width((memWidth-24-6)/2), s.TextAlign(s.Center))
	})
	btn.OnClick(onClick)
}

// memoryStatus is the one line above the footer: what the last pass read, or
// what just landed in the notes.
func (a *App) memoryStatus() string {
	switch {
	case a.mem.curating:
		return i18n.T("memCurating")
	case a.mem.saved != "":
		return a.mem.saved
	case a.mem.suggesting && a.mem.err != "":
		return i18n.TF("memFailed", map[string]any{"err": oneLine(a.mem.err)})
	case a.mem.suggesting && a.mem.scanned > 0:
		return i18n.TF("memScanned", map[string]any{"n": a.mem.scanned, "t": a.mem.tokens})
	}
	return ""
}

// memWhen is a note's age in the rail's language. The bridge stores ISO strings;
// one that does not parse is shown as it came rather than as 1970.
func memWhen(at string) string {
	ts, err := time.Parse(time.RFC3339, at)
	if err != nil {
		return at
	}
	return relTime(time.Now(), ts)
}

// memScope names the file a line lands in.
func memScope(scope string) string {
	switch scope {
	case "work":
		return i18n.T("memWork")
	case "chat":
		return i18n.T("memChat")
	}
	return i18n.T("memGlobal")
}
