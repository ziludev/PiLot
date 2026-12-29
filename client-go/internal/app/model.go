package app

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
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

// modelPick is the panel's state between frames.
type modelPick struct {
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

// matches returns the catalog narrowed by the filter. With nothing typed it is
// ordered by what the person has actually used — current model, recents, default
// provider — because the catalog's own order starts at whichever aggregator sorts first.
func (p *modelPick) matches(activeRef, defaultRef *protocol.ModelRef, recent []string) []protocol.ModelEntry {
	filter := strings.ToLower(strings.TrimSpace(p.filter))
	if filter == "" {
		return p.ordered(activeRef, defaultRef, recent)
	}
	var out []protocol.ModelEntry
	for _, entry := range p.catalog {
		hay := strings.ToLower(entry.Name + " " + entry.ID + " " + entry.Provider + " " + entry.ProviderName)
		if strings.Contains(hay, filter) {
			out = append(out, entry)
		}
	}
	return out
}

// ordered returns the catalog with nothing typed: current, recent, default
// provider, then the rest of the catalog as the bridge lists it.
func (p *modelPick) ordered(activeRef, defaultRef *protocol.ModelRef, recent []string) []protocol.ModelEntry {
	seen := make(map[string]bool, len(p.catalog))
	out := make([]protocol.ModelEntry, 0, len(p.catalog))
	add := func(entry protocol.ModelEntry) {
		key := modelKey(entry)
		if seen[key] {
			return
		}
		seen[key] = true
		out = append(out, entry)
	}
	if entry := p.entry(activeRef); entry != nil {
		add(*entry)
	}
	for _, key := range recent {
		if entry := p.entryByKey(key); entry != nil {
			add(*entry)
		}
	}
	provider := ""
	if defaultRef != nil {
		provider = defaultRef.Provider
	}
	if provider == "" && activeRef != nil {
		provider = activeRef.Provider
	}
	for _, entry := range p.catalog {
		if entry.Provider == provider {
			add(entry)
		}
	}
	for _, entry := range p.catalog {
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

// rows builds the picker's displayed rows: grouped by provider when unfiltered,
// or flat when filtered.
func (p *modelPick) rows(activeRef, defaultRef *protocol.ModelRef, recent []string) []pickRow {
	matches := p.matches(activeRef, defaultRef, recent)
	if strings.TrimSpace(p.filter) != "" {
		rows := make([]pickRow, 0, len(matches))
		for _, entry := range matches {
			rows = append(rows, pickRow{key: modelKey(entry), entry: entry})
		}
		return rows
	}

	recentSet := make(map[string]bool, len(recent))
	for _, key := range recent {
		recentSet[key] = true
	}
	var recents []protocol.ModelEntry
	byProvider := make(map[string][]protocol.ModelEntry)
	var order []string
	for _, entry := range matches {
		if recentSet[modelKey(entry)] {
			recents = append(recents, entry)
			continue
		}
		if _, ok := byProvider[entry.Provider]; !ok {
			order = append(order, entry.Provider)
		}
		byProvider[entry.Provider] = append(byProvider[entry.Provider], entry)
	}
	if entries, ok := byProvider["magpie"]; ok {
		byProvider["magpie"] = orderMagpieRoutingGroups(entries)
	}

	rows := make([]pickRow, 0, len(matches)+len(order)+1)
	add := func(key, label string, entries []protocol.ModelEntry) {
		open := p.groupOpen(key, activeRef, defaultRef)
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

// orderMagpieRoutingGroups puts magpie's explicit group/* routing groups ahead of
// concrete models inside the magpie provider group, keeping relative order stable.
func orderMagpieRoutingGroups(entries []protocol.ModelEntry) []protocol.ModelEntry {
	if len(entries) < 2 {
		return entries
	}
	groups := make([]protocol.ModelEntry, 0, len(entries))
	others := make([]protocol.ModelEntry, 0, len(entries))
	for _, entry := range entries {
		if strings.HasPrefix(entry.ID, "group/") {
			groups = append(groups, entry)
			continue
		}
		others = append(others, entry)
	}
	return append(groups, others...)
}

// groupOpen reports whether a provider group's models are expanded.
func (p *modelPick) groupOpen(key string, activeRef, defaultRef *protocol.ModelRef) bool {
	if closed, ok := p.closed[key]; ok {
		return !closed
	}
	if key == pickGroupKey {
		return true
	}
	if activeRef != nil && activeRef.Provider == key {
		return true
	}
	return defaultRef != nil && defaultRef.Provider == key
}

// toggleGroup folds a provider's models away, or brings them back.
func (p *modelPick) toggleGroup(key string, activeRef, defaultRef *protocol.ModelRef) {
	if p.closed == nil {
		p.closed = map[string]bool{}
	}
	p.closed[key] = p.groupOpen(key, activeRef, defaultRef)
}

// providerLabel is the name a provider goes by in the panel.
func providerLabel(entry protocol.ModelEntry) string {
	if entry.ProviderName != "" {
		return entry.ProviderName
	}
	return entry.Provider
}

// rowOf returns the row index a model is drawn on, or -1 when folded away.
func (p *modelPick) rowOf(key string, activeRef, defaultRef *protocol.ModelRef, recent []string) int {
	for i, row := range p.rows(activeRef, defaultRef, recent) {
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

// entryByKey returns the catalog's row for a remembered provider/id key.
func (p *modelPick) entryByKey(key string) *protocol.ModelEntry {
	provider, id, ok := strings.Cut(key, "/")
	if !ok {
		return nil
	}
	return p.entry(&protocol.ModelRef{Provider: provider, ModelID: id})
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

// entry returns the catalog's row for a reference, nil when absent.
func (p *modelPick) entry(ref *protocol.ModelRef) *protocol.ModelEntry {
	if ref == nil {
		return nil
	}
	for i, entry := range p.catalog {
		if entry.Provider == ref.Provider && entry.ID == ref.ModelID {
			return &p.catalog[i]
		}
	}
	return nil
}

// modelName is what the chip says: the catalog's name when it has one, the id's
// last segment when the catalog has not caught up.
func (a *App) modelName() string {
	ref := a.modelRef()
	if ref == nil {
		ref = a.workspace.defaultModel
	}
	if entry := a.panels.pick.entry(ref); entry != nil && entry.Name != "" {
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

// modelRefusal is a 422 probe failure: the bridge refused the switch because
// the model did not answer, and the picker offers a forced retry.
type modelRefusal struct {
	kind   string // "chat" or "default"
	convID int
	entry  protocol.ModelEntry
	level  string
	reason string
}

// openModelPicker shows the panel and asks for the catalog the first time.
func (a *App) openModelPicker() {
	if a.panels.modal == modalModelPick {
		a.closeModal(modalModelPick)
		return
	}
	a.openModal(modalModelPick)
	a.panels.modelRefusal = nil
	a.panels.pick.focus = true
	a.panels.pick.filter = ""
	a.panels.pick.seen = ""
	a.panels.pick.sel = 0
	a.panels.pick.closed = map[string]bool{}
	for i, entry := range a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent) {
		if a.modelRef() != nil && entry.Provider == a.modelRef().Provider && entry.ID == a.modelRef().ModelID {
			a.panels.pick.sel = i
		}
	}
	if a.panels.pick.fetched {
		return
	}
	a.panels.pick.fetched = true
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		list, err := a.api.Models(ctx)
		a.post(modelsEvent{models: list, err: err})
	}()
}

// supportedLevel returns currentLevel when entry supports it, else empty.
func supportedLevel(entry protocol.ModelEntry, currentLevel string) string {
	level := ""
	for _, l := range entry.ThinkingLevels {
		if l == currentLevel {
			level = l
		}
	}
	return level
}

// chooseModel points the chat at a model and closes the panel. The level the
// chat already had is kept only when the new model takes that level.
func (a *App) chooseModel(entry protocol.ModelEntry) {
	level := supportedLevel(entry, a.thinkingLevel())
	a.rememberModel(entry)
	a.setModelRef(&protocol.ModelRef{Provider: entry.Provider, ModelID: entry.ID})
	a.setThinking(level)
	a.closeModal(modalModelPick)
	a.panels.pick.filter = ""
	a.writeModel(entry, level, false, "chat")
}

// setDefaultModel makes the selected model the one new chats start on.
func (a *App) setDefaultModel(entry protocol.ModelEntry) {
	a.writeModel(entry, supportedLevel(entry, a.thinkingLevel()), false, "default")
}

// forceModelSwitch retries the refused write with force set, bypassing probe.
func (a *App) forceModelSwitch() {
	r := a.panels.modelRefusal
	if r == nil {
		return
	}
	a.writeModel(r.entry, r.level, true, r.kind)
}

func (a *App) writeModel(entry protocol.ModelEntry, level string, force bool, kind string) {
	conv := a.workspace.active
	ref := protocol.ModelRef{Provider: entry.Provider, ModelID: entry.ID}
	a.panels.modelRefusal = nil
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		var err error
		if kind == "default" {
			err = a.api.SetDefaultModel(ctx, ref, level, force)
		} else {
			err = a.api.SetModelForce(ctx, conv, ref, level, force)
		}
		a.post(modelSetEvent{convID: conv, kind: kind, entry: entry, level: level, force: force, err: err})
	}()
}

func (a *App) applyModelEvent(e modelSetEvent) {
	if e.err != nil {
		var refused *api.StatusError
		if errors.As(e.err, &refused) && refused.Code == 422 {
			a.panels.modelRefusal = &modelRefusal{kind: e.kind, convID: e.convID, entry: e.entry, level: e.level, reason: refused.Reason}
			if a.panels.modal != modalModelPick {
				a.openModal(modalModelPick)
			}
			a.invalidateModal()
			return
		}
		a.panels.modelRefusal = nil
		a.applyModelSet(e.convID, e.err)
		return
	}
	a.panels.modelRefusal = nil
	if e.kind == "default" {
		a.workspace.defaultModel = &protocol.ModelRef{Provider: e.entry.Provider, ModelID: e.entry.ID}
		a.post(noticeEvent{notice: i18n.T("modelDefaultSet"), ok: true})
		a.invalidate()
		return
	}
	if e.force {
		a.closeModal(modalModelPick)
	}
	if e.convID == a.workspace.active {
		a.loadThread(e.convID)
	}
}

// setLevel changes the thinking level of the chat's current model.
func (a *App) setLevel(level string) {
	if a.modelRef() == nil {
		return
	}
	if level == a.thinkingLevel() {
		return
	}
	a.setThinking(level)
	a.setModel(a.modelRef().Provider, a.modelRef().ModelID, level)
}

// setModel writes the choice from the level control. What is on screen moves
// first; a bridge that refuses gets the chat reloaded under the panel, so the
// next frame is true again rather than politely wrong.
func (a *App) setModel(provider, id, level string) {
	a.writeModel(protocol.ModelEntry{Provider: provider, ID: id}, level, false, "chat")
}

// movePick walks the list, wrapping at both ends so holding down does not park
// on the edge.
func (a *App) movePick(delta int) {
	n := len(a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent))
	if n == 0 {
		return
	}
	a.panels.pick.sel = (a.panels.pick.sel + delta + n) % n
	a.revealPick()
	a.invalidateModal()
}

// revealPick makes sure the highlighted model is on screen: its provider is
// unfolded if it was folded, and the list scrolls to the line it landed on.
func (a *App) revealPick() {
	matches := a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent)
	if len(matches) == 0 {
		return
	}
	if a.panels.pick.sel >= len(matches) {
		a.panels.pick.sel = len(matches) - 1
	}
	key := modelKey(matches[a.panels.pick.sel])
	if row := a.panels.pick.rowOf(key, a.modelRef(), a.workspace.defaultModel, a.prefs.Recent); row >= 0 {
		return
	}
	delete(a.panels.pick.closed, matches[a.panels.pick.sel].Provider)
	if row := a.panels.pick.rowOf(key, a.modelRef(), a.workspace.defaultModel, a.prefs.Recent); row >= 0 {
	}
}

// choosePick takes the highlighted row; Enter and a click both land here.
func (a *App) choosePick() {
	matches := a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent)
	if len(matches) == 0 {
		return
	}
	if a.panels.pick.sel >= len(matches) {
		a.panels.pick.sel = len(matches) - 1
	}
	a.chooseModel(matches[a.panels.pick.sel])
}

// modelChip is the line in the composer that says what will answer, and the
// only way into the panel.
func (a *App) modelChip(t theme.Tokens) {
	label := a.modelName()
	if a.thinkingLevel() != "" {
		label += " · " + a.thinkingLevel()
	}
	// The prompt bar's model control: the name at 12 medium, a small chevron,
	// no chip around it — hover is what says it is pressable.
	button := ui.ButtonBase().Style(s.Height(28), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(4), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("model"))
	button = button.Style(s.Hover(s.Background(t.Hover)))
	if a.panels.modal == modalModelPick {
		button = button.Style(s.Background(t.Hover))
	}
	button.Children(func() {
		ui.Text(clip(label, 26)).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink2), s.MaxLines(1))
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
	if !(a.panels.modal == modalModelPick) {
		return
	}
	// A new filter starts at the top of its own results.
	if a.panels.pick.seen != a.panels.pick.filter {
		a.panels.pick.seen = a.panels.pick.filter
		a.panels.pick.sel = 0
		// A filter is a question; the providers it leaves are the answer, so
		// every one of them is open.
		a.panels.pick.closed = map[string]bool{}
	}
	ui.DialogBase(a.modalSignal(), func(backdrop, panel ui.Element) {
		// A quarter-dark window rather than the modal's 40%: the list is small and the
		// message behind it is often what the choice is about.
		backdrop.Style(s.Background(s.RGBA(0, 0, 0, 0.28)))
		panel.Style(s.Width(380)).Style(s.Padding(12)).Style(s.Radius(theme.RadiusWindow)).Style(s.Gap(8)).
			Style(s.BorderWidth(1), s.BorderColor(t.Line)).Style(s.Background(t.Surface), s.Shadow(s.BoxShadow{Blur: 40, Y: 12, Color: s.RGBA(0, 0, 0, 0.22)})).Children(func() {
			// The filter is a field of its own: a modal whose only input is
			// invisible looks like a list that answers nothing.
			field := ui.Row().Style(s.Width(s.Fill), s.Height(32), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(8), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft), s.Align(s.Center))
			field.Children(func() {
				ui.Icon(icons.Search).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
				input := ui.TextInput(a.bindStr(&a.panels.pick.filter)).
					Placeholder(i18n.T("modelSearch"))
				input.Style(s.Width(s.Fill), s.Height(22), s.FontSize(theme.TextBody))
				if a.panels.pick.focus {
					input.AutoFocus()
					a.panels.pick.focus = false
				}
				input.OnTextKey(a.modelKey)
			})
			if r := a.panels.modelRefusal; r != nil {
				ui.Column().Style(s.Width(s.Fill), s.Gap(4), s.Padding(8, 8), s.Radius(theme.RadiusControl), s.Background(t.OrangeTint), s.BorderWidth(1), s.BorderColor(t.Orange)).Children(func() {
					ui.Row().Style(s.Width(s.Fill), s.Gap(4), s.Align(s.Center)).Children(func() {
						ui.Icon(icons.AlertTriangle).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.Warning))
						ui.Text(i18n.T("modelRefused")).Style(s.FontSize(theme.TextSmall), s.FontWeight(600), s.TextColor(t.Warning), s.MaxLines(1))
					})
					if r.reason != "" {
						ui.Text(r.reason).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink2), s.MaxLines(3))
					}
					force := ui.ButtonBase().Key("model-force").Style(s.Width(s.Fill), s.Height(24), s.Radius(theme.RadiusChip), s.Background(t.Warning), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
					force.Children(func() {
						ui.Text(i18n.T("modelForce")).Style(s.FontSize(theme.TextSmall), s.FontWeight(600), s.TextColor(t.PrimaryFg), s.MaxLines(1))
					})
					force.OnClick(a.forceModelSwitch)
				})
			}
			switch {
			case a.panels.pick.failed:
				ui.Text(i18n.T("modelFailed")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Destructive), s.Padding(4, 0))
				return
			case !a.panels.pick.fetched || len(a.panels.pick.catalog) == 0:
				ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.Padding(4, 0))
				return
			}
			matches := a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent)
			if len(matches) == 0 {
				ui.Text(i18n.T("noResults")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg), s.Padding(4, 0))
				return
			}
			if a.panels.pick.sel >= len(matches) {
				a.panels.pick.sel = len(matches) - 1
			}
			// As tall as its rows, up to where the wheel takes over: a panel for
			// four models should not be a 244pt hole under them.
			rows := a.panels.pick.rows(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent)
			height := float32(modelPanelHeight)
			if want := float32(len(rows) * modelRowSpan); want < height {
				height = want
			}
			// Under a heading the provider is already said once, in the line above;
			// a flat list of matches has no headings to say it, so each row does.
			flat := strings.TrimSpace(a.panels.pick.filter) != ""
			ui.List(withIndex(rows), func(r indexed[pickRow]) int { return r.I }, func(r indexed[pickRow], _ ui.ListRow) {
				i := r.I
				row := rows[i]
				if row.header {
					a.pickHeaderRow(t, row)
					return
				}
				sel := matches[a.panels.pick.sel]
				a.modelRow(t, row.entry, row.entry.Provider == sel.Provider && row.entry.ID == sel.ID, flat)
			}).Style(s.Height(height))
			entry := matches[a.panels.pick.sel]
			ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center), s.Padding(0, 4)).Children(func() {
				ui.Spacer()
				setDefault := ui.ButtonBase().Key("model-default").Style(s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Background(t.Secondary), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
				setDefault.Children(func() {
					ui.Text(i18n.T("modelSetDefault")).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.Foreground), s.MaxLines(1))
				})
				setDefault.OnClick(func() { a.setDefaultModel(entry) })
			})
			a.levelSlider(t)
		})
	})
}

// modelRow is one candidate: what it is called, where it comes from, and what
// it costs, since the last two are what decide between two similar names.
//
// The name is the part that gives way: SingleLine lets a row shrink it to an
// ellipsis, where MaxLines(1) holds on to its widest word and pushes the price
// out of the panel. The price keeps the width it needs either way.
func (a *App) modelRow(t theme.Tokens, entry protocol.ModelEntry, selected, showProvider bool) {
	row := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(30), s.Padding(0, 8), s.Radius(theme.RadiusControl), s.Gap(8), s.Cursor(s.CursorPointer))
	if selected {
		row = row.Style(s.Background(t.Field))
	}
	row.Children(func() {
		nameColor := t.Ink2
		if selected {
			nameColor = t.Ink
		}
		ui.Text(entry.Name).Style(s.Grow(1), s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(nameColor), s.SingleLine(true))
		ui.Text(modelMeta(entry, showProvider)).Style(s.NoShrink(true), s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.SingleLine(true), s.TextAlign(s.End))
	})
	chosen := entry
	row.OnClick(func() { a.chooseModel(chosen) })
}

// pickHeaderRow is a provider's heading: a chevron, the name, and how many
// models are folded under it.
func (a *App) pickHeaderRow(t theme.Tokens, row pickRow) {
	key := row.key
	ui.ButtonBase().Style(s.Width(s.Fill), s.Height(26), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Gap(8), s.Align(s.Center), s.Cursor(s.CursorPointer)).
		OnClick(func() {
			a.panels.pick.toggleGroup(key, a.modelRef(), a.workspace.defaultModel)
			a.invalidateModal()
		}).Children(func() {
		icon := icons.ChevronRight
		if row.open {
			icon = icons.ChevronDown
		}
		ui.Icon(icon).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
		ui.Text(clip(row.label, 28)).Style(s.FontSize(theme.TextFine), s.FontWeight(600), s.TextColor(t.MutedFg))
		ui.Spacer()
		ui.Text(itoa(row.count)).Style(s.FontSize(theme.TextFine), s.TextColor(t.MutedFg), s.Opacity(0.8))
	})
}

// modelMeta is the right-hand column: provider (when the list has no headings
// to say it), context, price per million.
func modelMeta(entry protocol.ModelEntry, showProvider bool) string {
	var parts []string
	if showProvider {
		provider := entry.ProviderName
		if provider == "" {
			provider = entry.Provider
		}
		parts = append(parts, provider)
	}
	if entry.ContextWindow > 0 {
		parts = append(parts, fmt.Sprintf("%dk", entry.ContextWindow/1000))
	}
	if entry.Cost.Input > 0 || entry.Cost.Output > 0 {
		parts = append(parts, "$"+unitPrice(entry.Cost.Input)+"/$"+unitPrice(entry.Cost.Output))
	}
	return strings.Join(parts, " · ")
}

// unitPrice is a price per million as the panel says it: two decimals at most,
// without the zeros nobody reads. The catalog carries six ($0.418306), and six
// decimals of a displayed price are the width that pushes the row past the
// panel.
func unitPrice(v float64) string {
	s := strconv.FormatFloat(v, 'f', 2, 64)
	s = strings.TrimSuffix(strings.TrimRight(s, "0"), ".")
	return s
}

// levelSlider is the thinking level of the chat's model: a slider with one stop
// per level the model takes, because the levels are ordered (off is less than
// low is less than high) and a slider says so where a row of chips does not.
func (a *App) levelSlider(t theme.Tokens) {
	entry := a.panels.pick.entry(a.modelRef())
	if entry == nil || len(entry.ThinkingLevels) < 2 {
		return
	}
	levels := entry.ThinkingLevels
	at := 0
	for i, level := range levels {
		if level == a.thinkingLevel() {
			at = i
		}
	}
	// Chips, not a slider: the levels are a handful of named steps, and a
	// track that starts near black reads as a rule across the panel rather than
	// as a control. One chip per level, the current one filled with ink.
	ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center), s.Padding(4, 4)).Children(func() {
		ui.Text(i18n.T("thinking")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
		ui.Spacer()
		levels := entry.ThinkingLevels
		for i, level := range levels {
			index := i
			chip := ui.ButtonBase().Style(s.Height(22), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
			if index == at {
				chip = chip.Style(s.Background(t.Ink))
			} else {
				chip = chip.Style(s.Background(t.Field))
			}
			chip.Children(func() {
				color, weight := t.Ink2, 500
				if index == at {
					color, weight = t.Surface, 600
				}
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
		a.closeModal(modalModelPick)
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
		a.panels.pick.failed = true
		a.panels.pick.fetched = false
		a.invalidateModal()
		return
	}
	a.panels.pick.failed = false
	a.panels.pick.catalog = list.Models
	a.workspace.defaultModel = list.Default
	a.invalidateModal()
}

// applyModelSet is the write's answer. On failure the chat is reloaded so the
// chip goes back to the model the bridge actually has.
func (a *App) applyModelSet(convID int, err error) {
	if err == nil {
		return
	}
	notice := i18n.T("modelFailed")
	// The bridge refuses with a reason — "did not answer: 404 DeepSeek is switched
	// off". That reason is the whole point of asking, so it goes on the notice.
	var refused *api.StatusError
	if errors.As(err, &refused) && refused.Reason != "" {
		notice += " · " + refused.Reason
	}
	a.post(noticeEvent{notice: notice})
	if convID == a.workspace.active {
		a.loadThread(convID)
	}
}
