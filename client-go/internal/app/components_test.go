package app

import (
	"errors"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/protocol"
)

func TestFindStateStandalone(t *testing.T) {
	var f findState
	if !f.toggle() || !f.open || !f.focus {
		t.Fatalf("expected toggle to open findState with focus, got %+v", f)
	}
	f.query = "alpha"
	rows := []threadRow{
		{text: "first alpha row"},
		{text: "unrelated"},
		{text: "folded", steps: []step{{label: "run", out: "alpha ok"}}},
	}

	row, scrolled := f.syncRows(1, rows)
	if !scrolled || row != 0 {
		t.Fatalf("expected first sync to scroll to row 0, got row=%d scrolled=%v", row, scrolled)
	}
	if _, scrolledAgain := f.syncRows(1, rows); scrolledAgain {
		t.Fatal("expected repeated sync on same match not to re-scroll")
	}
	if f.mark(0) != 1 || f.mark(2) != 0 || f.mark(1) != -1 {
		t.Fatalf("unexpected marks: row0=%d row1=%d row2=%d", f.mark(0), f.mark(1), f.mark(2))
	}

	if !f.step(1) || f.current != 1 {
		t.Fatalf("expected step(1) to move to index 1, got current=%d", f.current)
	}
	if !f.step(1) || f.current != 0 {
		t.Fatalf("expected step(1) to wrap to index 0, got current=%d", f.current)
	}
	if !f.step(-1) || f.current != 1 {
		t.Fatalf("expected step(-1) to wrap to index 1, got current=%d", f.current)
	}

	if f.toggle() || f.open || f.browsing() || len(f.matches) != 0 {
		t.Fatalf("expected second toggle to close and clear, got %+v", f)
	}
}

func TestMentionStateStandalone(t *testing.T) {
	var m mentionState
	files := []string{"src/checkprefs_test.go", "src/prefs.go", "README.md"}
	surfaces := []protocol.Surface{{Title: "prefs chat"}}

	if !m.sync("edit @pre", nil, surfaces) {
		t.Fatal("expected nil files slice to request repo file loading")
	}
	if m.sync("edit @pre", files, surfaces) {
		t.Fatal("expected non-nil files slice not to re-request repo files")
	}
	if !m.open || len(m.hits) != 3 {
		t.Fatalf("expected 3 hits, open=%v hits=%+v", m.open, m.hits)
	}
	// Prefix file hit ranks before prefix chat hit, which ranks before contains hit.
	if m.hits[0].label != "prefs.go" || m.hits[1].label != "prefs chat" || m.hits[2].label != "checkprefs_test.go" {
		t.Fatalf("unexpected candidate order: %+v", m.hits)
	}

	if _, picked, consumed := m.handleKey(ui.TextKey{Key: ui.KeyDown}, "edit @pre"); !consumed || picked || m.index != 1 {
		t.Fatalf("expected KeyDown to move selection to 1, got index=%d picked=%v consumed=%v", m.index, picked, consumed)
	}
	if _, picked, consumed := m.handleKey(ui.TextKey{Key: ui.KeyUp}, "edit @pre"); !consumed || picked || m.index != 0 {
		t.Fatalf("expected KeyUp to move selection to 0, got index=%d picked=%v consumed=%v", m.index, picked, consumed)
	}
	if _, picked, consumed := m.handleKey(ui.TextKey{Key: ui.KeyEscape}, "edit @pre"); !consumed || picked || m.open {
		t.Fatalf("expected Escape to dismiss popover, got open=%v picked=%v consumed=%v", m.open, picked, consumed)
	}
	m.sync("edit @pre", files, surfaces)
	if m.open {
		t.Fatal("expected dismissedAtDraft to keep popover closed for unchanged draft")
	}
	m.sync("edit @pref", files, surfaces)
	if !m.open {
		t.Fatal("expected changing draft to reopen popover")
	}

	next, picked, consumed := m.handleKey(ui.TextKey{Key: ui.KeyEnter}, "edit @pref")
	if !consumed || !picked || next != "edit @src/prefs.go " {
		t.Fatalf("unexpected Enter result: next=%q picked=%v consumed=%v", next, picked, consumed)
	}
}

func TestUsagePanelStandalone(t *testing.T) {
	var p usagePanel
	seq := p.beginLoad()
	if !p.busy || seq != 0 {
		t.Fatalf("unexpected beginLoad state: busy=%v seq=%d", p.busy, seq)
	}

	// Simulate panel reset/reopen advancing seq; stale response must be ignored.
	p.seq++
	if p.apply(seq, []api.UsageDay{{Date: "2026-12-01", Cost: 9, Tokens: 90}}, nil) {
		t.Fatal("expected stale seq response to be ignored")
	}

	cur := p.beginLoad()
	if !p.apply(cur, nil, errors.New("boom")) || p.busy || p.failed != "boom" {
		t.Fatalf("expected error state to apply, got %+v", p)
	}

	days := []api.UsageDay{
		{Date: "2026-12-01", Cost: 1.5, Tokens: 1000},
		{Date: "2026-12-02", Cost: 4.2, Tokens: 2500},
	}
	if !p.apply(cur, days, nil) || p.failed != "" || len(p.days) != 2 {
		t.Fatalf("expected success state to replace error, got %+v", p)
	}

	byDate, peak := p.byDateAndPeak()
	if peak != 4.2 || byDate["2026-12-01"].Tokens != 1000 {
		t.Fatalf("unexpected byDateAndPeak: peak=%v byDate=%+v", peak, byDate)
	}

	total, tokens, best := p.totals()
	if total != 5.7 || tokens != 3500 || best.Date != "2026-12-02" {
		t.Fatalf("unexpected totals: total=%v tokens=%d best=%+v", total, tokens, best)
	}
}

func TestChangesPanelStandalone(t *testing.T) {
	var c changesPanel
	c.resetForConversation(10)
	gen := c.gen
	c.busy = true
	c.pendingFile = "a.go"
	if opened := c.apply(10, 10, gen-1, &protocol.Changes{Error: "stale"}, nil); opened || !c.busy {
		t.Fatalf("expected stale changes response to be ignored, got opened=%v panel=%+v", opened, c)
	}
	if opened := c.apply(10, 9, gen, &protocol.Changes{Error: "wrong-chat"}, nil); opened || !c.busy {
		t.Fatalf("expected mismatched conversation reply to be ignored, got opened=%v panel=%+v", opened, c)
	}
	patch := "diff --git a/a.go b/a.go\n--- a/a.go\n+++ b/a.go\n@@ -1 +1 @@\n-old\n+new\n"
	if opened := c.apply(10, 10, gen, &protocol.Changes{Branch: "feat/x", Diff: patch}, nil); !opened || c.openFile != "a.go" || c.busy {
		t.Fatalf("expected pending file to open, got opened=%v panel=%+v", opened, c)
	}
	c.clear("gone")
	if c.failed != "gone" || c.openFile != "" || c.patch != "" {
		t.Fatalf("unexpected state after clear: %+v", c)
	}
	c.textPath = "b.go"
	c.textBusy = true
	if c.applyFile(10, "a.go", "wrong\n", false, nil) || !c.textBusy {
		t.Fatal("expected mismatched file path reply to be ignored")
	}
	if !c.applyFile(10, "b.go", "line1\nline2\n", true, nil) || len(c.text) != 2 || !c.textCut {
		t.Fatalf("unexpected state after applyFile: %+v", c)
	}
}

func TestMemoryPanelStandalone(t *testing.T) {
	var m memoryPanel
	m.resetForConversation(5)
	gen := m.gen
	m.loading = true
	m.apply(5, 5, gen-1, &protocol.Memory{Global: []protocol.Note{{Text: "stale"}}}, nil)
	if !m.loading || len(m.notes[0]) != 0 {
		t.Fatalf("expected stale memory reply to be ignored, got %+v", m)
	}
	m.apply(5, 4, gen, &protocol.Memory{
		Global: []protocol.Note{{Text: "global"}},
		Chat:   []protocol.Note{{Text: "wrong-chat"}},
	}, nil)
	if len(m.notes[0]) != 1 || len(m.notes[2]) != 0 {
		t.Fatalf("expected global note accepted and other-chat note dropped, got %+v", m.notes)
	}
	m.applyCuration(&protocol.Curation{
		Suggestions: []protocol.MemorySuggestion{{Text: "one"}, {Text: "two"}},
	}, nil)
	m.picked[0] = false
	kept := m.keptLines()
	if len(kept) != 1 || kept[0].Text != "two" {
		t.Fatalf("unexpected keptLines: %+v", kept)
	}
	if !m.applySaved(&protocol.MemoryApplied{Added: 1}, nil) || m.suggesting {
		t.Fatalf("expected applySaved to close suggestions and request reload, got %+v", m)
	}
}

func TestProjectsPanelStandalone(t *testing.T) {
	var p projectsPanel
	p.seq = 2
	if p.apply(1, []protocol.Project{{ID: "old"}}, nil) || p.loaded {
		t.Fatalf("expected stale projects response to be ignored, got %+v", p)
	}
	if !p.apply(2, []protocol.Project{{ID: "p1", Name: "demo"}}, nil) || !p.loaded || len(p.items) != 1 {
		t.Fatalf("expected current projects response to apply, got %+v", p)
	}
	p.adding = true
	p.path = "/tmp/demo"
	if !p.applyAdd("added", false) || p.adding || p.path != "" || p.bad {
		t.Fatalf("expected successful applyAdd to clear path and request reload, got %+v", p)
	}
	p.busyID = "p1"
	if p.applyRemove("failed", true) || p.busyID != "" || !p.bad {
		t.Fatalf("expected failed applyRemove to clear busyID and not request reload, got %+v", p)
	}
}

func TestModelPickStandalone(t *testing.T) {
	p := modelPick{
		catalog: []protocol.ModelEntry{
			{Provider: "openai", ProviderName: "OpenAI", ID: "gpt-5", Name: "GPT-5", ThinkingLevels: []string{"low", "high"}},
			{Provider: "anthropic", ProviderName: "Anthropic", ID: "claude", Name: "Claude"},
			{Provider: "magpie", ProviderName: "Magpie", ID: "m1", Name: "M1"},
			{Provider: "magpie", ProviderName: "Magpie", ID: "group/fast", Name: "Fast Group"},
		},
	}
	active := &protocol.ModelRef{Provider: "anthropic", ModelID: "claude"}
	rows := p.rows(active, nil, []string{"openai/gpt-5"})
	if len(rows) == 0 || !rows[0].header || rows[0].key != pickGroupKey || !rows[0].open {
		t.Fatalf("expected recent group open first, got %+v", rows)
	}
	if !p.groupOpen("anthropic", active, nil) {
		t.Fatal("expected active provider group open by default")
	}
	p.toggleGroup("anthropic", active, nil)
	if p.groupOpen("anthropic", active, nil) {
		t.Fatal("expected toggled provider group to close")
	}
	p.filter = "fast"
	filtered := p.matches(active, nil, nil)
	if len(filtered) != 1 || filtered[0].ID != "group/fast" {
		t.Fatalf("unexpected filtered matches: %+v", filtered)
	}
	if got := supportedLevel(p.catalog[0], "high"); got != "high" {
		t.Fatalf("expected supported level high, got %q", got)
	}
	if got := supportedLevel(p.catalog[0], "xhigh"); got != "" {
		t.Fatalf("expected unsupported level empty, got %q", got)
	}
}

func TestFlowStateStandalone(t *testing.T) {
	var f flowState
	flow := &protocol.TaskFlow{
		Nodes: []protocol.FlowNode{
			{ID: "n1", State: "done"},
			{ID: "n2", State: "running"},
			{ID: "n3", State: "blocked"},
		},
	}
	f.ensureSelection(flow)
	if node := f.selectedNode(flow); node == nil || node.ID != "n2" {
		t.Fatalf("expected running node n2 selected, got %+v", node)
	}
	f.picked = true
	f.selected = "n3"
	f.ensureSelection(flow)
	if f.selected != "n3" {
		t.Fatalf("expected explicit pick n3 preserved, got %q", f.selected)
	}
}

func TestTaskDetailPanelStandalone(t *testing.T) {
	d := taskDetailPanel{task: &api.TaskDetail{Kind: "app.routine", Status: "sleeping"}}
	if !d.canReschedule() {
		t.Fatal("expected sleeping routine to allow reschedule")
	}
	d.saving = true
	if d.canReschedule() {
		t.Fatal("expected saving routine to disallow reschedule")
	}
	d.saving = false
	if !d.startReschedule(time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)) || !d.editing {
		t.Fatalf("expected startReschedule to enter editing mode, got %+v", d)
	}
}
