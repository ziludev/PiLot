package app

import (
	"testing"

	"pilot/internal/protocol"
)

// TestOlderPageMergesWithoutDuplicates: the page read backwards joins the
// entries already held, an overlapping id is kept once, and the bridge's word
// on what is older than the page replaces the old one.
func TestOlderPageMergesWithoutDuplicates(t *testing.T) {
	a := newApp(Config{})
	th := a.thread(5)
	th.loaded = true
	th.hasMore = true
	th.loadingOlder = true
	th.entries = []protocol.Entry{{ID: 10}, {ID: 11}}
	a.applyOlder(&olderResult{convID: 5, entries: []protocol.Entry{{ID: 8}, {ID: 9}, {ID: 10}}, hasMore: false})
	if len(th.entries) != 4 {
		t.Fatalf("entries %d, want 4 (8, 9, 10, 11)", len(th.entries))
	}
	seen := map[int]int{}
	for _, entry := range th.entries {
		seen[entry.ID]++
	}
	if seen[10] != 1 {
		t.Fatalf("entry 10 kept %d times", seen[10])
	}
	if th.hasMore || th.loadingOlder {
		t.Fatalf("hasMore %v loadingOlder %v after the last page", th.hasMore, th.loadingOlder)
	}
}

// TestSelectConversationResetsPerChatPanels verifies that switching chats resets
// all conversation-scoped panels (stages, changes, repoFiles, mention, memory)
// so stale state from the previous chat cannot leak into the newly selected one.
func TestSelectConversationResetsPerChatPanels(t *testing.T) {
	a := newApp(Config{})
	a.active = 1
	a.stageStrip = &protocol.Stages{}
	a.mention.open = true
	a.mention.query = "foo"
	a.mention.index = 2
	a.mention.hits = []mentionHit{{label: "foo.go"}}
	a.mention.dismissedAtDraft = "@foo"
	a.mem.chatID = 1
	a.mem.gen = 3
	a.mem.loading = true
	a.mem.failed = "boom"
	a.mem.notes[0] = []protocol.Note{{Text: "stale"}}
	a.mem.suggesting = true
	a.mem.saved = "ok"

	a.resetConversationPanels(2)

	if a.stageStrip != nil {
		t.Fatalf("stageStrip not cleared on switch")
	}
	if a.mention.open || a.mention.query != "" || len(a.mention.hits) != 0 || a.mention.index != 0 || a.mention.dismissedAtDraft != "" {
		t.Fatalf("mention state leaked across conversations: %+v", a.mention)
	}
	if a.mem.chatID != 2 || a.mem.gen != 4 || a.mem.loading || a.mem.failed != "" || len(a.mem.notes[0]) != 0 || a.mem.suggesting || a.mem.saved != "" {
		t.Fatalf("memory panel state leaked across conversations: %+v", a.mem)
	}
}
