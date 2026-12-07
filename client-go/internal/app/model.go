package app

import (
	"context"
	"fmt"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// The model picker. A chat keeps its own model, so this is a property of the
// chat being read, not a global setting — hence the chip in the composer rather
// than a row in the rail.
//
// The panel is inline, above the composer, and not a popover: mygo's popover
// treats Enter as its own close key, and Enter is how you choose here. The
// filter takes the keyboard while it is open, so typing narrows the list and
// never reaches the message.

// TODO(mygo 1.0): ui.ListState is gone: List takes items, a key and a row function; selection is a *ui.Signal[K] or a *ui.Set[K]
// modelPick is the panel's state between frames.
type modelPick struct {
	open   bool
	focus  bool
	filter string
	seen   string
	// sel indexes modelMatches: the flat list of candidates. The rows on screen
	// group them by provider, so this is a model, not a row.
	sel int
	// closed is the providers folded by hand. Everything not in it that is not
	// the chat's own provider or the default one starts folded, so the panel
	// opens on a dozen lines instead of 756.
	closed map[string]bool
	// catalog is the whole list from the bridge, fetched when the panel first
	// opens: 756 rows are not worth a round trip before anyone asks.
	catalog []protocol.ModelEntry
	fetched bool
	failed  bool
	// list is the panel's scroll: the catalog is 756 rows across a dozen
	// providers, and a window of eight with no wheel is a worse answer than
	// the list itself.
}

// modelPanelHeight is how tall the list is: about seven rows, then the wheel.
const modelPanelHeight = 244

// modelRowSpan is how much room a row takes (a model row is 30 high, a provider
// header 26 with its gap), which is what the panel's
// height is made of when the list is shorter than the panel.
const modelRowSpan = 30

// modelRecents is how many models the panel remembers having been chosen from.
const modelRecents = 5

// modelMatches is what the panel lists: the catalog narrowed by the filter. With
// nothing typed it is ordered by what the person has actually used — the chat's
// model, the models chosen before, the default's provider — because the
// catalog's own order starts at whichever aggregator sorts first.
func (a *App) modelMatches() []protocol.ModelEntry {
	filter := strings.ToLower(strings.TrimSpace(a.pick.filter))
	if filter == "" {
		return a.modelOrdered()
	}
	var out []protocol.ModelEntry
	for _, entry := range a.pick.catalog {
		hay := strings.ToLower(entry.Name + " " + entry.ID + " " + entry.Provider + " " + entry.ProviderName)
		if strings.Contains(hay, filter) {
			out = append(out, entry)
		}
	}
	return out
}

// modelOrdered is the panel with nothing typed: current, recent, the default
// provider, then the rest of the catalog as the bridge lists it.
func (a *App) modelOrdered() []protocol.ModelEntry {
	seen := make(map[string]bool, len(a.pick.catalog))
	out := make([]protocol.ModelEntry, 0, len(a.pick.catalog))
	add := func(entry protocol.ModelEntry) {
		key := modelKey(entry)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, entry)
	}
	if entry := a.modelEntry(a.model); entry != nil {
		add(*entry)
	}
	for _, key := range a.prefs.Recent {
		if entry := a.modelEntryByKey(key); entry != nil {
			add(*entry)
		}
	}
	provider := ""
	if a.defaultModel != nil {
		provider = a.defaultModel.Provider
	}
	if provider == "" && a.model != nil {
		provider = a.model.Provider
	}
	for _, entry := range a.pick.catalog {
		if entry.Provider == provider {
			add(entry)
		}
	}
	for _, entry := range a.pick.catalog {
		add(entry)
	}
	return out
}

// pickRow is a line of the panel: either a provider's heading or a model.
type pickRow struct {
	header bool
	// key is the provider for a heading and provider/id for a model.
	key   string
	label string
	count int
	open  bool
	entry protocol.ModelEntry
}

// pickGroupKey is the pseudo-provider that holds the models chosen before.
const pickGroupKey = "recent"

// pickRows is the panel with nothing typed: a heading per provider with its
// models under it, most of them folded, the models chosen before first. With
// something typed it is the flat list of matches, because a filter is a
// question about models and not about who makes them.
func (a *App) pickRows() []pickRow {
	matches := a.modelMatches()
	if strings.TrimSpace(a.pick.filter) != "" {
		rows := make([]pickRow, 0, len(matches))
		for _, entry := range matches {
			rows = append(rows, pickRow{key: modelKey(entry), entry: entry})
		}
		return rows
	}

	recent := make(map[string]bool, len(a.prefs.Recent))
	for _, key := range a.prefs.Recent {
		recent[key] = true
	}
	var recents []protocol.ModelEntry
	byProvider := make(map[string][]protocol.ModelEntry)
	var order []string
	for _, entry := range matches {
		if recent[modelKey(entry)] {
			recents = append(recents, entry)
			continue
		}
		if _, ok := byProvider[entry.Provider]; !ok {
			order = append(order, entry.Provider)
		}
		byProvider[entry.Provider] = append(byProvider[entry.Provider], entry)
	}

	rows := make([]pickRow, 0, len(matches)+len(order)+1)
	add := func(key, label string, entries []protocol.ModelEntry) {
		open := a.pickOpen(key)
		rows = append(rows, pickRow{header: true, key: key, label: label, count: len(entries), open: open})
		if !open {
			return
		}
		for _, entry := range entries {
			rows = append(rows, pickRow{key: modelKey(entry), entry: entry})
		}
	}
	if len(recents) > 0 {
		add(pickGroupKey, i18n.T("recentModels"), recents)
	}
	for _, provider := range order {
		add(provider, providerLabel(byProvider[provider][0]), byProvider[provider])
	}
	return rows
}

// pickOpen is whether a group's models are showing. A provider starts open when
// it holds the chat's model or the default one — the two answers people open
// the panel to check — and folded otherwise; folding one by hand is remembered
// for as long as the panel is open.
func (a *App) pickOpen(key string) bool {
	if closed, ok := a.pick.closed[key]; ok {
		return !closed
	}
	if key == pickGroupKey {
		return true
	}
	if a.model != nil && a.model.Provider == key {
		return true
	}
	return a.defaultModel != nil && a.defaultModel.Provider == key
}

// togglePick folds a provider's models away, or brings them back.
func (a *App) togglePick(key string) {
	if a.pick.closed == nil {
		a.pick.closed = map[string]bool{}
	}
	a.pick.closed[key] = a.pickOpen(key)
}

// providerLabel is the name a provider goes by in the panel.
func providerLabel(entry protocol.ModelEntry) string {
	if entry.ProviderName != "" {
		return entry.ProviderName
	}
	return entry.Provider
}

// pickRowOf is the row a model is drawn on, -1 when it is folded away.
func (a *App) pickRowOf(key string) int {
	for i, row := range a.pickRows() {
		if !row.header && row.key == key {
			return i
		}
	}
	return -1
}

// modelKey names a model the way prefs remembers it: provider and id.
func modelKey(entry protocol.ModelEntry) string {
	return entry.Provider + "/" + entry.ID
}

// modelEntryByKey is the catalog's row for a remembered key.
func (a *App) modelEntryByKey(key string) *protocol.ModelEntry {
	provider, id, ok := strings.Cut(key, "/")
	if !ok {
		return nil
	}
	return a.modelEntry(&protocol.ModelRef{Provider: provider, ModelID: id})
}

// rememberModel puts a chosen model at the head of the panel's recent list.
func (a *App) rememberModel(entry protocol.ModelEntry) {
	key := modelKey(entry)
	recent := []string{key}
	for _, k := range a.prefs.Recent {
		if k != key && len(recent) < modelRecents {
			recent = append(recent, k)
		}
	}
	a.prefs.Recent = recent
	savePrefs(a.prefs)
}

// modelEntry is the catalog's row for a reference, nil when it is not there.
func (a *App) modelEntry(ref *protocol.ModelRef) *protocol.ModelEntry {
	if ref == nil {
		return nil
	}
	for i, entry := range a.pick.catalog {
		if entry.Provider == ref.Provider && entry.ID == ref.ModelID {
			return &a.pick.catalog[i]
		}
	}
	return nil
}

// modelName is what the chip says: the catalog's name when it has one, the id's
// last segment when the catalog has not caught up.
func (a *App) modelName() string {
	ref := a.model
	if ref == nil {
		ref = a.defaultModel
	}
	if entry := a.modelEntry(ref); entry != nil && entry.Name != "" {
		return entry.Name
	}
	if ref == nil {
		return i18n.T("model")
	}
	if i := strings.LastIndex(ref.ModelID, "/"); i >= 0 {
		return ref.ModelID[i+1:]
	}
	return ref.ModelID
}

// openModelPicker shows the panel and asks for the catalog the first time.
func (a *App) openModelPicker() {
	if a.pick.open {
		a.pick.open = false
		return
	}
	a.pick.open = true
	a.pick.focus = true
	a.pick.filter = ""
	a.pick.seen = ""
	a.pick.sel = 0
	a.pick.closed = map[string]bool{}
	for i, entry := range a.modelMatches() {
		if a.model != nil && entry.Provider == a.model.Provider && entry.ID == a.model.ModelID {
			a.pick.sel = i
		}
	}
	if a.pick.fetched {
		return
	}
	a.pick.fetched = true
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
		defer cancel()
		list, err := a.api.Models(ctx)
		a.post(event{kind: evModels, models: list, err: err})
	}()
}

// chooseModel points the chat at a model and closes the panel. The level the
// chat already had is kept only when the new model takes that level.
func (a *App) chooseModel(entry protocol.ModelEntry) {
	level := ""
	for _, l := range entry.ThinkingLevels {
		if l == a.thinking {
			level = l
		}
	}
	a.rememberModel(entry)
	a.model = &protocol.ModelRef{Provider: entry.Provider, ModelID: entry.ID}
	a.thinking = level
	a.pick.open = false
	a.pick.filter = ""
	a.setModel(entry.Provider, entry.ID, level)
}

// setLevel changes the thinking level of the chat's current model.
func (a *App) setLevel(level string) {
	if a.model == nil {
		return
	}
	if level == a.thinking {
		return
	}
	a.thinking = level
	a.setModel(a.model.Provider, a.model.ModelID, level)
}

// setModel writes the choice. What is on screen moves first; a bridge that
// refuses gets the chat reloaded under the panel, so the next frame is true
// again rather than politely wrong.
func (a *App) setModel(provider, id, level string) {
	conv := a.active
	ref := protocol.ModelRef{Provider: provider, ModelID: id}
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
		defer cancel()
		err := a.api.SetModel(ctx, conv, ref, level)
		a.post(event{kind: evModelSet, convID: conv, err: err})
	}()
}

// movePick walks the list, wrapping at both ends so holding down does not park
// on the edge.
func (a *App) movePick(delta int) {
	n := len(a.modelMatches())
	if n == 0 {
		return
	}
	a.pick.sel = (a.pick.sel + delta + n) % n
	a.revealPick()
}

// revealPick makes sure the highlighted model is on screen: its provider is
// unfolded if it was folded, and the list scrolls to the line it landed on.
func (a *App) revealPick() {
	matches := a.modelMatches()
	if len(matches) == 0 {
		return
	}
	if a.pick.sel >= len(matches) {
		a.pick.sel = len(matches) - 1
	}
	key := modelKey(matches[a.pick.sel])
	if row := a.pickRowOf(key); row >= 0 {
		return
	}
	delete(a.pick.closed, matches[a.pick.sel].Provider)
	if row := a.pickRowOf(key); row >= 0 {
	}
}

// choosePick takes the highlighted row; Enter and a click both land here.
func (a *App) choosePick() {
	matches := a.modelMatches()
	if len(matches) == 0 {
		return
	}
	if a.pick.sel >= len(matches) {
		a.pick.sel = len(matches) - 1
	}
	a.chooseModel(matches[a.pick.sel])
}

// modelChip is the line in the composer that says what will answer, and the
// only way into the panel.
func (a *App) modelChip(t theme.Tokens) {
	label := a.modelName()
	if a.thinking != "" {
		label += " · " + a.thinking
	}
	// The prompt bar's model control: the name at 12 medium, a small chevron,
	// no chip around it — hover is what says it is pressable.
	button := ui.ButtonBase().Style(s.Height(28), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(4), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("model"))
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	button = button.Style(s.Hover(s.Background(t.Hover)))
	if a.pick.open {
		button = button.Style(s.Background(t.Hover))
	}
	button.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(clip(label, 26)).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink2), s.MaxLines(1))
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.ChevronDown).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.Ink3))
	})
	button.OnClick(a.openModelPicker)
}

// modelDialog is the list of models, asked as a modal. It used to hang above the
// composer, where the only ways out were Escape and picking a row: someone who
// opened it by accident had no obvious exit. ui.Modal brings the scrim, the
// click-anywhere-else dismissal and Escape, the filter keeps the keys, and ⌘K
// already proves the shape works with a text field inside it.
func (a *App) modelDialog(t theme.Tokens) {
	if !a.pick.open {
		return
	}
	// A new filter starts at the top of its own results.
	if a.pick.seen != a.pick.filter {
		a.pick.seen = a.pick.filter
		a.pick.sel = 0
		// A filter is a question; the providers it leaves are the answer, so
		// every one of them is open.
		a.pick.closed = map[string]bool{}
	}
	// TODO(mygo 1.0): ui.DialogBase takes a signal in 1.0, not a pointer: keep a.pick.open in a *ui.Signal and pass it
	ui.DialogBase(a.bindBool(&a.pick.open), func(backdrop, panel ui.Element) {
		// A quarter-dark window rather than the modal's 40%: the list is small and the
		// message behind it is often what the choice is about.
		backdrop.Style(s.Background(s.RGBA(0, 0, 0, 0.28)))
		panel.Style(s.Width(380)).Style(s.Padding(12)).Style(s.Radius(theme.RadiusWindow)).Style(s.Gap(8)).
			Style(s.BorderWidth(1), s.BorderColor(t.Line)).Style(s.Background(t.Surface), s.Shadow(s.BoxShadow{Blur: 40, Y: 12, Color: s.RGBA(0, 0, 0, 0.22)})).Children(func() {
			// The filter is a field of its own: a modal whose only input is
			// invisible looks like a list that answers nothing.
			// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			// TODO(mygo 1.0): .Style(s.Border(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			field := ui.Row().Style(s.Width(s.Fill), s.Height(32), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(8), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft), s.Align(s.Center))
			field.Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Icon(icons.Search).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
				// TODO(mygo 1.0): ui.TextInputBase takes a signal in 1.0, not a pointer: keep a.pick.filter in a *ui.Signal and pass it
				input := ui.TextInput(a.bindStr(&a.pick.filter)).
					Placeholder(i18n.T("modelSearch"))
				input.Style(s.Width(s.Fill), s.Height(22), s.FontSize(theme.TextBody))
				if a.pick.focus {
					input.AutoFocus()
					a.pick.focus = false
				}
				input.OnTextKey(a.modelKey)
			})
			// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			switch {
			case a.pick.failed:
				// TODO(mygo 1.0): .Style(s.TextColor(t.Destructive)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("modelFailed")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Destructive), s.Padding(4, 0))
				return
			case !a.pick.fetched || len(a.pick.catalog) == 0:
				// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.Padding(4, 0))
				return
			}
			matches := a.modelMatches()
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if len(matches) == 0 {
				// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("noResults")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.Padding(4, 0))
				return
			}
			if a.pick.sel >= len(matches) {
				a.pick.sel = len(matches) - 1
			}
			// As tall as its rows, up to where the wheel takes over: a panel for
			// four models should not be a 244pt hole under them.
			rows := a.pickRows()
			height := float32(modelPanelHeight)
			if want := float32(len(rows) * modelRowSpan); want < height {
				height = want
			}
			// TODO(mygo 1.0): ui.List takes the items and a key in 1.0, not a *ListState: ui.List(items, func(it T) K { … }, func(it T, r ui.ListRow) { … }); what ListState held are the list's methods (.Select, .SelectMany, .FollowEnd, .RowHeight…)
			ui.List(withIndex(rows), func(r indexed[pickRow]) int { return r.I }, func(r indexed[pickRow], _ ui.ListRow) {
				i := r.I
				row := rows[i]
				if row.header {
					a.pickHeaderRow(t, row)
					return
				}
				sel := matches[a.pick.sel]
				a.modelRow(t, row.entry, row.entry.Provider == sel.Provider && row.entry.ID == sel.ID)
			}).Style(s.Height(height))
			a.levelSlider(t)
		})
	})
}

// modelRow is one candidate: what it is called, where it comes from, and what
// it costs, since the last two are what decide between two similar names.
func (a *App) modelRow(t theme.Tokens, entry protocol.ModelEntry, selected bool) {
	row := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(30), s.Padding(0, 8), s.Radius(theme.RadiusControl), s.Gap(8), s.Align(s.Center), s.Cursor(s.CursorPointer))
	if selected {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		row = row.Style(s.Background(t.Field))
	}
	row.Children(func() {
		nameColor := t.Ink2
		if selected {
			nameColor = t.Ink
		}
		// TODO(mygo 1.0): .Style(s.TextColor(nameColor)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(clip(entry.Name, 34)).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(nameColor), s.MaxLines(1))
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(modelMeta(entry)).Style(s.Grow(1), s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1), s.TextAlign(s.End))
	})
	chosen := entry
	row.OnClick(func() { a.chooseModel(chosen) })
}

// pickHeaderRow is a provider's heading: a chevron, the name, and how many
// models are folded under it.
func (a *App) pickHeaderRow(t theme.Tokens, row pickRow) {
	key := row.key
	ui.ButtonBase().Style(s.Width(s.Fill), s.Height(26), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Gap(8), s.Align(s.Center), s.Cursor(s.CursorPointer)).
		OnClick(func() { a.togglePick(key) }).Children(func() {
		icon := icons.ChevronRight
		if row.open {
			icon = icons.ChevronDown
		}
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icon).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
		// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(clip(row.label, 28)).Style(s.FontSize(theme.TextFine), s.FontWeight(600), s.TextColor(t.MutedFg))
		ui.Spacer()
		// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(itoa(row.count)).Style(s.FontSize(theme.TextFine), s.TextColor(t.MutedFg), s.Opacity(0.8))
	})
}

// modelMeta is the right-hand column: provider, context, price per million.
func modelMeta(entry protocol.ModelEntry) string {
	provider := entry.ProviderName
	if provider == "" {
		provider = entry.Provider
	}
	meta := provider
	if entry.ContextWindow > 0 {
		meta += fmt.Sprintf(" · %dk", entry.ContextWindow/1000)
	}
	if entry.Cost.Input > 0 || entry.Cost.Output > 0 {
		meta += fmt.Sprintf(" · $%g/$%g", entry.Cost.Input, entry.Cost.Output)
	}
	return meta
}

// levelSlider is the thinking level of the chat's model: a slider with one stop
// per level the model takes, because the levels are ordered (off is less than
// low is less than high) and a slider says so where a row of chips does not.
func (a *App) levelSlider(t theme.Tokens) {
	entry := a.modelEntry(a.model)
	if entry == nil || len(entry.ThinkingLevels) < 2 {
		return
	}
	levels := entry.ThinkingLevels
	at := 0
	for i, level := range levels {
		if level == a.thinking {
			at = i
		}
	}
	// Chips, not a slider: the levels are a handful of named steps, and a
	// track that starts near black reads as a rule across the panel rather than
	// as a control. One chip per level, the current one filled with ink.
	ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center), s.Padding(4, 4)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.T("thinking")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
		ui.Spacer()
		levels := entry.ThinkingLevels
		// TODO(mygo 1.0): this loop runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		for i, level := range levels {
			index := i
			chip := ui.ButtonBase().Style(s.Height(22), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
			if index == at {
				// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
				chip = chip.Style(s.Background(t.Ink))
			} else {
				// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
				chip = chip.Style(s.Background(t.Field))
			}
			chip.Children(func() {
				color, weight := t.Ink2, 500
				if index == at {
					color, weight = t.Surface, 600
				}
				// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(level).Style(s.FontSize(theme.TextSmall), s.FontWeight(s.Weight(weight)), s.TextColor(color), s.MaxLines(1))
			})
			chip.OnClick(func() { a.setLevel(levels[index]) })
		}
	})
}

// modelKey is the panel's keyboard: Enter takes the highlighted row, Esc closes,
// and the arrows walk the list. Everything else goes to the filter.
func (a *App) modelKey(k ui.TextKey) bool {
	switch {
	case k.Key == ui.KeyEscape && k.Mods == 0:
		a.pick.open = false
		return true
	case k.Key == ui.KeyEnter && k.Mods == 0:
		a.choosePick()
		return true
	case k.Key == ui.KeyUp && k.Mods == 0:
		a.movePick(-1)
		return true
	case k.Key == ui.KeyDown && k.Mods == 0:
		a.movePick(1)
		return true
	}
	return false
}

// applyModels keeps the catalog. A failed fetch leaves the panel saying so,
// since an empty list and an unreachable bridge look the same otherwise.
func (a *App) applyModels(list *protocol.Models, err error) {
	if err != nil || list == nil {
		a.pick.failed = true
		a.pick.fetched = false
		return
	}
	a.pick.failed = false
	a.pick.catalog = list.Models
	a.defaultModel = list.Default
}

// applyModelSet is the write's answer. On failure the chat is reloaded so the
// chip goes back to the model the bridge actually has.
func (a *App) applyModelSet(convID int, err error) {
	if err == nil {
		return
	}
	a.post(event{kind: evNotice, notice: i18n.T("modelFailed")})
	if convID == a.active {
		a.loadThread(convID)
	}
}
