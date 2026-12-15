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
	a.changes.files = []protocol.FileChange{{Path: "old.go"}}
	a.changes.mr = protocol.MRStatus{Status: "open"}
	a.changes.branch = "old"
	oldGen := a.changes.gen
	a.repoFiles.all = []string{"old.go"}
	oldSeq := a.repoFiles.seq
	a.mem.notes = [3][]protocol.Note{{{}}}
	a.mem.chatID = 11
	a.mention.open = true
	a.mention.dismissedAtDraft = "old @"
	a.selectConversation(12)

	if a.changes.files != nil || a.changes.branch != "" || a.changes.mr.Status != "" {
		t.Fatalf("changes panel not reset: %+v", a.changes)
	}
	if a.repoFiles.all != nil || a.repoFiles.busy {
		t.Fatalf("repo files not reset: %+v", a.repoFiles)
	}
	if a.mem.notes[0] != nil || a.mem.chatID != 12 || a.mem.loading {
		t.Fatalf("memory panel not reset: %+v", a.mem)
	}
	if a.mention.open || a.mention.dismissedAtDraft != "" {
		t.Fatalf("mention not reset: %+v", a.mention)
	}

	a.changes.busy = true
	a.applyChangesAt(12, oldGen, &protocol.Changes{Error: "old"}, nil)
	if !a.changes.busy || a.changes.failed == "old" {
		t.Fatalf("stale changes reply was applied: %+v", a.changes)
	}
	a.applyChangesAt(12, a.changes.gen, &protocol.Changes{}, nil)
	if a.changes.busy {
		t.Fatal("current changes reply did not clear busy")
	}

	a.repoFiles.busy = true
	a.applyRepoFiles(12, oldSeq, "/old", []string{"old.go"}, nil)
	if !a.repoFiles.busy || a.repoFiles.all != nil {
		t.Fatalf("stale repo-files reply was applied: %+v", a.repoFiles)
	}
	a.applyRepoFiles(12, a.repoFiles.seq, "/new", []string{"new.go"}, nil)
	if a.repoFiles.busy || len(a.repoFiles.all) != 1 {
		t.Fatalf("current repo-files reply did not apply: %+v", a.repoFiles)
	}
}

func TestMentionEscapeStaysClosedUntilDraftChangesAndSwitchClearsFiles(t *testing.T) {
	a := fixtureApp(t, false)
	defer a.Close()
	a.repoFiles.all = []string{"internal/app/app.go"}
	a.draft = "hi @ap"
	a.syncMentions()
	if !a.mention.open {
		t.Fatal("mention popover did not open")
	}
	if !a.mentionKey(ui.TextKey{Key: ui.KeyEscape}) {
		t.Fatal("Escape was not consumed")
	}
	a.syncMentions()
	if a.mention.open {
		t.Fatal("mention reopened for the same dismissed draft")
	}
	a.draft = "hi @app"
	a.syncMentions()
	if !a.mention.open {
		t.Fatal("mention did not reopen after draft changed")
	}
	a.repoFiles.all = []string{"internal/app/app.go"}
	a.selectConversation(12)
	if a.repoFiles.all != nil {
		t.Fatalf("switching chat kept old repo files: %v", a.repoFiles.all)
	}
}

func TestTextInputFocusedCoversDrawersAndMerge(t *testing.T) {
	a := fixtureApp(t, false)
	defer a.Close()
	check := func(name string, want bool) {
		if got := a.textInputFocused(); got != want {
			t.Fatalf("%s: got %v want %v", name, got, want)
		}
	}
	check("default", false)
	a.find.open = true
	check("find", true)
	a.find.open = false
	a.railSearch = true
	check("railSearch", true)
	a.railSearch = false
	a.drawer = drawerProjects
	check("projects", true)
	a.drawer = drawerChanges
	a.changes.tab = tabMerge
	check("merge", true)
	a.changes.tab = ""
	a.changes.mrDraftTitle = true
	check("mrDraftTitle alone", false)
	a.changes.mrDraftTitle = false
	a.changes.branchNaming = true
	check("branchNaming", true)
	a.changes.branchNaming = false
	a.changes.branchRenaming = true
	check("branchRenaming", true)
	a.changes.branchRenaming = false
	a.changes.flowEdit = "main"
	check("flowEdit", true)
}

func TestThreadRevDrainsIdleToRunningOnFirstFrame(t *testing.T) {
	a := fixtureApp(t, false)
	defer a.Close()
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	live := protocol.LiveDoc{Run: json.RawMessage(`{"id":"run-1","state":"running"}`)}
	a.inbox <- event{kind: evFrame, frame: &frameResult{convID: 11, frame: protocol.Frame{Value: &protocol.FrameValue{Docs: map[string]protocol.LiveDoc{"pi.live": live}}}}}
	a.threadRev.Set(a.threadRev.Get() + 1)
	tt.Frame()
	if len(a.thread(11).live.Run) == 0 {
		t.Fatal("first running frame was not drained")
	}
	if !a.isRunning.Load() {
		t.Fatal("isRunning flag was not updated after drain")
	}
}
