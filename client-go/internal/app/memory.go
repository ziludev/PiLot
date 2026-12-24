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

// memoryPanel is the drawer's state. notes hold the last read of each scope;
// suggesting is set once a pass has answered, and the drawer then shows the
// proposal instead of the notes until the user saves or cancels it.
type memoryPanel struct {
	tab      int
	chatID   int
	gen      int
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

// resetForConversation invalidates any in-flight memory read for the previous
// chat and clears its notes so switching conversations never leaks chat memory.
func (m *memoryPanel) resetForConversation(convID int) {
	m.gen++
	m.chatID = convID
	m.loading = false
	m.failed = ""
	m.notes = [3][]protocol.Note{}
	m.saved = ""
	m.suggesting = false
	m.sugg = nil
	m.picked = nil
	m.err = ""
}

// memTabKeys are the drawer's tabs in the order the bridge scopes them.
var memTabKeys = [3]string{"memGlobal", "memWork", "memChat"}

// toggleMemory opens and closes the drawer. Opening reads the notes: the files
// change while the window is up (the agent writes them mid-turn), so a stale
// copy from last time would be a small lie.
func (a *App) toggleMemory() {
	a.openChatWorkspace()
	if a.panels.inspectorOpen && a.panels.inspectorTab == inspectorMemory {
		a.closeInspector()
		return
	}
	a.openInspector(inspectorMemory)
}

// loadMemory reads the three lists for the open chat. The chat list belongs to
// one conversation, so the request carries the id and the reply is dropped if
// the user moved on before it landed.
func (a *App) loadMemory() {
	if a.panels.mem.loading && a.panels.mem.chatID == a.workspace.active {
		return
	}
	if a.api == nil {
		a.panels.mem.loading = false
		return
	}
	conv := a.workspace.active
	a.panels.mem.chatID = conv
	a.panels.mem.loading = true
	a.panels.mem.gen++
	gen := a.panels.mem.gen
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		memory, err := a.api.Memory(ctx, conv)
		a.post(memoryEvent{convID: conv, seq: gen, memory: memory, err: err})
	}()
}

func (a *App) applyMemory(convID, gen int, memory *protocol.Memory, err error) {
	if gen != a.panels.mem.gen {
		return
	}
	a.panels.mem.loading = false
	if err != nil {
		a.panels.mem.failed = err.Error()
		return
	}
	a.panels.mem.failed = ""
	a.panels.mem.notes[0], a.panels.mem.notes[1] = memory.Global, memory.Work
	if convID == a.workspace.active && convID == a.panels.mem.chatID {
		a.panels.mem.notes[2] = memory.Chat
	}
}

// curateMemory asks the bridge to read the last day and propose lines. It is a
// model call, so the drawer says it is working and the reply is allowed to
// arrive with its own failure in it.
func (a *App) curateMemory() {
	if a.panels.mem.curating {
		return
	}
	a.panels.mem.curating = true
	a.panels.mem.saved = ""
	a.panels.mem.err = ""
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 3*time.Minute)
		defer cancel()
		curation, err := a.api.CurateMemory(ctx, memHours)
		a.post(curateEvent{curation: curation, err: err})
	}()
}

// applyCuration shows the proposal. Every line starts kept: the pass is the
// filter, and unchecking the few that are wrong beats ticking the many that are
// right.
func (a *App) applyCuration(curation *protocol.Curation, err error) {
	a.panels.mem.curating = false
	a.panels.mem.suggesting = true
	a.panels.mem.sugg, a.panels.mem.picked = nil, nil
	a.panels.mem.err = ""
	if err != nil {
		a.panels.mem.err = err.Error()
		return
	}
	a.panels.mem.sugg = curation.Suggestions
	a.panels.mem.picked = make([]bool, len(curation.Suggestions))
	for i := range a.panels.mem.picked {
		a.panels.mem.picked[i] = true
	}
	a.panels.mem.scanned, a.panels.mem.tokens = curation.Scanned, curation.Tokens
	if curation.Error != "" {
		a.panels.mem.err = curation.Error
	}
}

// saveMemory writes the lines still ticked, then rereads the notes so the drawer
// shows them where they landed.
func (a *App) saveMemory() {
	if a.panels.mem.saving {
		return
	}
	kept := a.keptLines()
	if len(kept) == 0 {
		a.panels.mem.suggesting = false
		a.panels.mem.sugg, a.panels.mem.picked = nil, nil
		return
	}
	a.panels.mem.saving = true
	a.panels.mem.err = ""
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 15*time.Second)
		defer cancel()
		applied, err := a.api.ApplyMemory(ctx, kept)
		a.post(memorySavedEvent{applied: applied, err: err})
	}()
}

// keptLines is the proposal minus what the user unchecked, in the order the pass
// proposed them.
func (a *App) keptLines() []protocol.MemorySuggestion {
	var kept []protocol.MemorySuggestion
	for i, line := range a.panels.mem.sugg {
		if i < len(a.panels.mem.picked) && a.panels.mem.picked[i] {
			kept = append(kept, line)
		}
	}
	return kept
}

func (a *App) applyMemorySaved(applied *protocol.MemoryApplied, err error) {
	a.panels.mem.saving = false
	if err != nil {
		a.panels.mem.err = err.Error()
		return
	}
	a.panels.mem.suggesting = false
	a.panels.mem.sugg, a.panels.mem.picked = nil, nil
	a.panels.mem.saved = i18n.TF("memSaved", map[string]any{"n": applied.Added})
	a.loadMemory()
}

// closeSuggestions goes back to the notes without writing anything.
func (a *App) closeSuggestions() {
	if a.panels.mem.saving {
		return
	}
	a.panels.mem.suggesting = false
	a.panels.mem.sugg, a.panels.mem.picked = nil, nil
	a.panels.mem.err = ""
}

// memoryScopes maps the drawer's tab index to the bridge's scope name.
var memoryScopes = [3]string{"global", "work", "chat"}

// addMemory posts the active tab's quick-add field.
func (a *App) addMemory() {
	tab := a.panels.mem.tab
	text := strings.TrimSpace(a.panels.memoryInputs[tab])
	if text == "" || a.panels.memoryBusy {
		return
	}
	a.panels.memoryBusy = true
	a.panels.mem.err = ""
	conv := a.workspace.active
	scope := memoryScopes[tab]
	if scope != "chat" {
		conv = 0
	}
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		err := a.api.AddMemory(ctx, scope, conv, text)
		a.post(memoryWriteEvent{convID: conv, tab: tab, text: text, err: err})
	}()
}

// deleteMemory removes one note from the active tab's scope.
func (a *App) deleteMemory(tab, row int) {
	if a.panels.memoryBusy || tab < 0 || tab > 2 || row < 0 || row >= len(a.panels.mem.notes[tab]) {
		return
	}
	text := a.panels.mem.notes[tab][row].Text
	a.panels.memoryBusy = true
	a.panels.mem.err = ""
	conv := a.workspace.active
	scope := memoryScopes[tab]
	if scope != "chat" {
		conv = 0
	}
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		err := a.api.DeleteMemory(ctx, scope, conv, text)
		a.post(memoryWriteEvent{convID: conv, tab: tab, text: text, deleting: true, err: err})
	}()
}

func (a *App) applyMemoryWrite(e memoryWriteEvent) {
	a.panels.memoryBusy = false
	if e.err != nil {
		a.panels.mem.err = e.err.Error()
		return
	}
	a.panels.mem.err = ""
	if e.deleting {
		a.panels.mem.saved = i18n.T("memDeleted")
	} else {
		if e.tab >= 0 && e.tab < len(a.panels.memoryInputs) {
			a.panels.memoryInputs[e.tab] = ""
		}
		a.panels.mem.saved = i18n.T("memAdded")
	}
	a.loadMemory()
}

// memoryAddRow is the quick-add field above the notes of the active scope.
func (a *App) memoryAddRow(t theme.Tokens) {
	tab := a.panels.mem.tab
	ui.Row().Style(s.Width(s.Fill), s.Padding(0, 12, 8, 12), s.Gap(4), s.Align(s.Center)).Children(func() {
		field := ui.Row().Style(s.Grow(1), s.Height(26), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft), s.Align(s.Center))
		field.Children(func() {
			input := ui.TextInput(a.bindStr(&a.panels.memoryInputs[tab])).Placeholder(i18n.T("memAddPlaceholder"))
			input.Style(s.Width(s.Fill), s.Height(20), s.FontSize(theme.TextSmall))
			input.OnTextKey(func(k ui.TextKey) bool {
				if k.Key == ui.KeyEnter && k.Mods == 0 {
					a.addMemory()
					return true
				}
				return false
			})
		})
		add := ui.ButtonBase().Key("mem-add").Style(s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Background(t.Primary), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
		add.Children(func() {
			ui.Text(i18n.T("memAdd")).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.PrimaryFg), s.MaxLines(1))
		})
		add.OnClick(a.addMemory)
	})
}

// memoryView is the inspector's Memory tab.
func (a *App) memoryView(t theme.Tokens) {
	ui.Column().Key("memory-view").Style(s.Width(s.Fill), s.Height(s.Fill), s.Overflow(s.Clip)).Children(func() {
		if a.panels.mem.suggesting {
			a.memoryHeader(t)
			ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
			a.memoryProposal(t)
		} else {
			a.memoryTabs(t)
			a.memoryAddRow(t)
			a.memoryNotes(t)
		}
		a.memoryFooter(t)
	})
}

func (a *App) memoryHeader(t theme.Tokens) {
	ui.Row().Style(s.Width(s.Fill), s.Height(32), s.Padding(0, 12), s.Align(s.Center), s.Gap(8)).Children(func() {
		ui.Text(i18n.T("memSuggest")).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
		ui.Spacer()
		if a.panels.mem.loading {
			ui.Icon(icons.Clock).Style(s.Width(10), s.Height(10)).Style(s.TextColor(t.MutedFg))
		}
	})
}

// memoryTabs switches scope. Three equal segments, like the rail's switch
// between chats and tasks, because these are peers too.
func (a *App) memoryTabs(t theme.Tokens) {
	ui.Row().Style(s.Width(s.Fill), s.Padding(0, 12, 8, 12), s.Gap(4)).Children(func() {
		for index, key := range memTabKeys {
			at := index
			on := a.panels.mem.tab == index
			tab := ui.ButtonBase().Style(s.Grow(1), s.Height(24), s.Radius(theme.RadiusChip), s.Cursor(s.CursorPointer))
			if on {
				tab.Style(s.Background(t.Background))
			}
			tab.Children(func() {
				color := t.MutedFg
				if on {
					color = t.Foreground
				}
				ui.Text(i18n.T(key)).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(color), s.MaxLines(1), s.Width(s.Fill), s.TextAlign(s.Center))
			})
			tab.OnClick(func() {
				a.panels.mem.tab = at
			})
		}
	})
}

func (a *App) memoryNotes(t theme.Tokens) {
	if a.panels.mem.failed != "" {
		ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12)).Children(func() {
			ui.Text(a.panels.mem.failed).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Destructive), s.MaxLines(4))
		})
		return
	}
	notes := a.panels.mem.notes[a.panels.mem.tab]
	if len(notes) == 0 {
		ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12)).Children(func() {
			ui.Text(i18n.T("memEmpty")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.MaxLines(3))
		})
		return
	}
	ui.Column().Style(s.Width(s.Fill), s.Padding(0, 12), s.Grow(1)).Children(func() {
		ui.List(withIndex(notes), func(r indexed[protocol.Note]) int { return r.I }, func(r indexed[protocol.Note], _ ui.ListRow) {
			row := r.I
			a.memoryNote(t, notes[row], row)
		}).Style(s.Grow(1), s.Width(s.Fill))
	})
}

func (a *App) memoryNote(t theme.Tokens, note protocol.Note, row int) {
	ui.Row().Style(s.Width(s.Fill), s.Gap(4), s.Padding(8, 0), s.Align(s.Start)).Children(func() {
		ui.Column().Style(s.Grow(1), s.Gap(4)).Children(func() {
			ui.Text(note.Text).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Foreground), s.MaxLines(memNoteLines))
			ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
				ui.Text(memWhen(note.At)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
				a.memoryReceipt(t, note.Source)
			})
		})
		tab := a.panels.mem.tab
		del := ui.ButtonBase().Key("mem-delete:"+itoa(tab)+":"+itoa(row)).Style(s.Width(18), s.Height(18), s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("memDelete"))
		del.Children(func() {
			ui.Icon(icons.X).Style(s.Width(10), s.Height(10)).Style(s.TextColor(t.MutedFg))
		})
		del.OnClick(func() { a.deleteMemory(tab, row) })
	})
}

// memoryReceipt says where a line came from. The first thing a wrong note makes
// you ask is "where did you get that", and the answer should be a place you can
// open, not another guess — so a line the agent wrote while talking in a chat
// links back to that chat. The chat you are in needs no receipt, and a note older
// than receipts says nothing rather than inventing one.
func (a *App) memoryReceipt(t theme.Tokens, source string) {
	label, conv := memSource(source)
	if label == "" || (conv != 0 && conv == a.workspace.active) {
		return
	}
	openable := conv != 0 && a.surfaceOf(conv) != nil
	if !openable {
		ui.Text("· "+label).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
		return
	}
	btn := ui.ButtonBase().Style(s.Height(16), s.Radius(theme.RadiusChip), s.Padding(0, 4), s.Cursor(s.CursorPointer))
	btn.Children(func() {
		ui.Text("· "+label).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
	})
	btn.OnClick(func() {
		a.closeDrawer(drawerMemory)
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
	if len(a.panels.mem.sugg) == 0 {
		ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12), s.Gap(8)).Children(func() {
			text := i18n.T("memNothing")
			if a.panels.mem.err != "" {
				text = i18n.TF("memFailed", map[string]any{"err": oneLine(a.panels.mem.err)})
			}
			ui.Text(text).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.MaxLines(4))
		})
		return
	}
	ui.Column().Style(s.Width(s.Fill), s.Padding(0, 12), s.Grow(1)).Children(func() {
		ui.List(withIndex(a.panels.mem.sugg), func(r indexed[protocol.MemorySuggestion]) int { return r.I }, func(r indexed[protocol.MemorySuggestion], _ ui.ListRow) {
			row := r.I
			a.memoryPick(t, row)
		}).Style(s.Grow(1), s.Width(s.Fill))
	})
}

func (a *App) memoryPick(t theme.Tokens, row int) {
	line := a.panels.mem.sugg[row]
	ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Padding(8, 0), s.Align(s.Start)).Children(func() {
		box := ui.ButtonBase().Style(s.Width(15), s.Height(15), s.Radius(theme.RadiusChip), s.BorderWidth(1), s.BorderColor(t.Border), s.Cursor(s.CursorPointer))
		if row < len(a.panels.mem.picked) && a.panels.mem.picked[row] {
			box.Style(s.Background(t.Primary))
		}
		box.Children(func() {
			if row < len(a.panels.mem.picked) && a.panels.mem.picked[row] {
				ui.Text("✓").Style(s.FontSize(theme.TextMicro), s.TextColor(t.PrimaryFg))
			}
		})
		box.OnClick(func() {
			if row < len(a.panels.mem.picked) {
				a.panels.mem.picked[row] = !a.panels.mem.picked[row]
			}
		})
		ui.Column().Style(s.Grow(1), s.Gap(4)).Children(func() {
			ui.Text(line.Text).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Foreground), s.MaxLines(memNoteLines))
			ui.Text(memScope(line.Scope)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
		})
	})
}

// memoryFooter is the drawer's one action: curate, then save or cancel once a
// proposal is on screen.
func (a *App) memoryFooter(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Padding(8, 12, 12, 12), s.Gap(8)).Children(func() {
		if note := a.memoryStatus(); note != "" {
			ui.Text(note).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(2))
		}
		ui.Row().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
			if a.panels.mem.suggesting {
				a.memoryButton(t, i18n.T("cancel"), t.Secondary, t.Foreground, func() {
					a.closeSuggestions()
				})
				kept := 0
				for _, on := range a.panels.mem.picked {
					if on {
						kept++
					}
				}
				label := i18n.TF("memKeep", map[string]any{"n": kept})
				if a.panels.mem.saving {
					label = i18n.T("memSaving")
				}
				a.memoryButton(t, label, t.Primary, t.PrimaryFg, func() { a.saveMemory() })
				return
			}
			label := i18n.TF("memCurate", map[string]any{"h": memHours})
			if a.panels.mem.curating {
				label = i18n.T("memCurating")
			}
			a.memoryButton(t, label, t.Secondary, t.Foreground, func() { a.curateMemory() })
		})
	})
}

func (a *App) memoryButton(t theme.Tokens, label string, bg, fg s.Color, onClick func()) {
	btn := ui.ButtonBase().Style(s.Grow(1), s.Height(26), s.Radius(theme.RadiusChip), s.Background(bg), s.Cursor(s.CursorPointer))
	btn.Children(func() {
		ui.Text(label).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(fg), s.MaxLines(1), s.Width(s.Fill), s.TextAlign(s.Center))
	})
	btn.OnClick(onClick)
}

// memoryStatus is the one line above the footer: what the last pass read, or
// what just landed in the notes.
func (a *App) memoryStatus() string {
	switch {
	case a.panels.mem.curating:
		return i18n.T("memCurating")
	case a.panels.mem.saved != "":
		return a.panels.mem.saved
	case !a.panels.mem.suggesting && a.panels.mem.err != "":
		return i18n.TF("memSaveFailed", map[string]any{"err": oneLine(a.panels.mem.err)})
	case a.panels.mem.suggesting && a.panels.mem.err != "":
		return i18n.TF("memSaveFailed", map[string]any{"err": oneLine(a.panels.mem.err)})
	case a.panels.mem.suggesting && a.panels.mem.scanned > 0:
		return i18n.TF("memScanned", map[string]any{"n": a.panels.mem.scanned, "t": a.panels.mem.tokens})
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
