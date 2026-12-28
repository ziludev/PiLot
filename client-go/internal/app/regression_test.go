package app

import (
	"encoding/json"
	"testing"

	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

func TestApplyOlderKeepsOrderAndUpdatesRev(t *testing.T) {
	a := fixtureApp(t, false)
	defer a.Close()
	th := a.thread(11)
	th.entries = []protocol.Entry{{ID: 46}, {ID: 48}}
	th.rev = map[int]uint64{46: fingerprint(protocol.Entry{ID: 46}), 48: fingerprint(protocol.Entry{ID: 48})}
	th.loadingOlder = true
	a.applyOlder(&olderResult{convID: 11, entries: []protocol.Entry{{ID: 47}, {ID: 45}, {ID: 46}}, hasMore: false})
	var got []int
	for _, e := range th.entries {
		got = append(got, e.ID)
	}
	want := []int{45, 46, 47, 48}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("entries not sorted: got %v want %v", got, want)
		}
	}
	for _, id := range want {
		if _, ok := th.rev[id]; !ok {
			t.Fatalf("rev missing entry %d: %v", id, th.rev)
		}
	}
	if th.loadingOlder {
		t.Fatal("loadingOlder was not cleared")
	}
}

func TestApplyPageReconnectPreservesOlderPagesAndHasMore(t *testing.T) {
	a := fixtureApp(t, false)
	defer a.Close()
	th := a.thread(11)
	th.entries = []protocol.Entry{{ID: 41}, {ID: 44}}
	th.loaded = true
	th.hasMore = false
	th.prefetched = 2
	th.rev = map[int]uint64{}
	a.applyPage(&pageResult{convID: 11, entries: []protocol.Entry{{ID: 44}, {ID: 49}}, hasMore: true})
	if th.hasMore {
		t.Fatal("reconnect flipped hasMore back to true")
	}
	if th.prefetched != 2 {
		t.Fatalf("reconnect reset prefetched: %d", th.prefetched)
	}
	if len(th.entries) != 3 || th.entries[0].ID != 41 || th.entries[2].ID != 49 {
		t.Fatalf("older entries were dropped: %+v", th.entries)
	}
}

func TestSelectConversationResetsPanelsAndIgnoresOldGen(t *testing.T) {
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	defer a.Close()
	a.panels.changes.files = []protocol.FileChange{{Path: "old.go"}}
	a.panels.changes.branch = "old"
	oldGen := a.panels.changes.gen
	a.composer.repoFiles.all = []string{"old.go"}
	oldSeq := a.composer.repoFiles.seq
	a.panels.mem.notes = [3][]protocol.Note{{{}}}
	a.panels.mem.chatID = 11
	a.composer.mention.open = true
	a.composer.mention.dismissedAtDraft = "old @"
	a.selectConversation(12)

	if a.panels.changes.files != nil || a.panels.changes.branch != "" {
		t.Fatalf("changes panel not reset: %+v", a.panels.changes)
	}
	if a.composer.repoFiles.all != nil || a.composer.repoFiles.busy {
		t.Fatalf("repo files not reset: %+v", a.composer.repoFiles)
	}
	if a.panels.mem.notes[0] != nil || a.panels.mem.chatID != 12 || a.panels.mem.loading {
		t.Fatalf("memory panel not reset: %+v", a.panels.mem)
	}
	if a.composer.mention.open || a.composer.mention.dismissedAtDraft != "" {
		t.Fatalf("mention not reset: %+v", a.composer.mention)
	}

	a.panels.changes.busy = true
	a.panels.changes.apply(12, 12, oldGen, &protocol.Changes{Error: "old"}, nil)
	if !a.panels.changes.busy || a.panels.changes.failed == "old" {
		t.Fatalf("stale changes reply was applied: %+v", a.panels.changes)
	}
	a.panels.changes.apply(12, 12, a.panels.changes.gen, &protocol.Changes{}, nil)
	if a.panels.changes.busy {
		t.Fatal("current changes reply did not clear busy")
	}

	a.composer.repoFiles.busy = true
	a.applyRepoFiles(12, oldSeq, "/old", []string{"old.go"}, nil)
	if !a.composer.repoFiles.busy || a.composer.repoFiles.all != nil {
		t.Fatalf("stale repo-files reply was applied: %+v", a.composer.repoFiles)
	}
	a.applyRepoFiles(12, a.composer.repoFiles.seq, "/new", []string{"new.go"}, nil)
	if a.composer.repoFiles.busy || len(a.composer.repoFiles.all) != 1 {
		t.Fatalf("current repo-files reply did not apply: %+v", a.composer.repoFiles)
	}
}

func TestMentionEscapeStaysClosedUntilDraftChangesAndSwitchClearsFiles(t *testing.T) {
	a := fixtureApp(t, false)
	defer a.Close()
	a.composer.repoFiles.all = []string{"internal/app/app.go"}
	a.composer.draft = "hi @ap"
	a.syncMentions()
	if !a.composer.mention.open {
		t.Fatal("mention popover did not open")
	}
	if !a.mentionKey(ui.TextKey{Key: ui.KeyEscape}) {
		t.Fatal("Escape was not consumed")
	}
	a.syncMentions()
	if a.composer.mention.open {
		t.Fatal("mention reopened for the same dismissed draft")
	}
	a.composer.draft = "hi @app"
	a.syncMentions()
	if !a.composer.mention.open {
		t.Fatal("mention did not reopen after draft changed")
	}
	a.composer.repoFiles.all = []string{"internal/app/app.go"}
	a.selectConversation(12)
	if a.composer.repoFiles.all != nil {
		t.Fatalf("switching chat kept old repo files: %v", a.composer.repoFiles.all)
	}
}

func TestTextInputFocusedCoversDrawers(t *testing.T) {
	a := fixtureApp(t, false)
	defer a.Close()
	check := func(name string, want bool) {
		if got := a.textInputFocused(); got != want {
			t.Fatalf("%s: got %v want %v", name, got, want)
		}
	}
	check("default", false)
	a.panels.find.open = true
	check("find", true)
	a.panels.find.open = false
	a.ui.railSearch = true
	check("railSearch", true)
	a.ui.railSearch = false
	a.panels.modal = modalProjects
	check("projects", true)
	a.panels.modal = modalNone
	a.panels.drawer = drawerChanges
	check("changes", false)
}

func TestThreadRevDrainsIdleToRunningOnFirstFrame(t *testing.T) {
	a := fixtureApp(t, false)
	defer a.Close()
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	live := protocol.LiveDoc{Run: json.RawMessage(`{"id":"run-1","state":"running"}`)}
	a.sync.inbox <- frameEvent{frame: &frameResult{convID: 11, frame: protocol.Frame{Value: &protocol.FrameValue{Docs: map[string]protocol.LiveDoc{"pi.live": live}}}}}
	a.ui.threadRev.Set(a.ui.threadRev.Get() + 1)
	tt.Frame()
	if len(a.thread(11).live.Run) == 0 {
		t.Fatal("first running frame was not drained")
	}
	if !a.sync.isRunning.Load() {
		t.Fatal("isRunning flag was not updated after drain")
	}
}
