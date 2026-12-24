package app

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

const reviewPatch = "diff --git a/notes.md b/notes.md\n" +
	"new file mode 100644\n" +
	"--- /dev/null\n" +
	"+++ b/notes.md\n" +
	"@@ -0,0 +1,2 @@\n" +
	"+first\n" +
	"+second\n"

// TestFlowViewChatJumpsToTaskConversation: viewing chat from a cross-chat task
// flow moves the window to the task's own conversation.
func TestFlowViewChatJumpsToTaskConversation(t *testing.T) {
	i18n.Set(i18n.EN)
	flow := flowFixture(time.Now())
	flow.ConversationID = 6
	a := flowApp(t, flow, nil)
	a.openTaskFlow(40)
	waitFor(t, func() bool {
		a.drain()
		return a.panels.flow.flow != nil
	})
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if err := tt.Click("View chat"); err != nil {
		t.Fatalf("view chat not clickable: %v", err)
	}
	frame(a, tt)
	if a.panels.flow.open || a.workspace.active != 6 {
		t.Fatalf("view chat left flow=%v active=%d, want flow closed on 6", a.panels.flow.open, a.workspace.active)
	}
}

// TestFlowFileClickOpensPatch: clicking a touched file switches to the flow's
// conversation and opens that file's patch once changes arrive.
func TestFlowFileClickOpensPatch(t *testing.T) {
	i18n.Set(i18n.EN)
	flow := flowFixture(time.Now())
	flow.ConversationID = 6
	a := flowApp(t, flow, func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/api/changes" {
			_ = json.NewEncoder(w).Encode(protocol.Changes{
				Branch: "main",
				Diff:   reviewPatch,
				Files:  []protocol.FileChange{{Path: "notes.md", Status: "modified"}},
			})
			return true
		}
		return false
	})
	a.openTaskFlow(40)
	waitFor(t, func() bool {
		a.drain()
		return a.panels.flow.flow != nil
	})
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if err := tt.Click("notes.md"); err != nil {
		t.Fatalf("touched file not clickable: %v", err)
	}
	waitFor(t, func() bool {
		a.drain()
		return a.workspace.active == 6 && a.panels.inspectorOpen && a.panels.inspectorTab == inspectorChanges && a.panels.changes.openFile == "notes.md" && a.panels.changes.pendingFile == ""
	})
	if !strings.Contains(strings.Join(a.panels.changes.lines, "\n"), "+second") {
		t.Fatalf("opened patch lines = %v", a.panels.changes.lines)
	}
}

// TestFlowFileUsesReadyPatch: when the active conversation already holds the
// patch, the file opens immediately without another changes read.
func TestFlowFileUsesReadyPatch(t *testing.T) {
	i18n.Set(i18n.EN)
	a := flowApp(t, flowFixture(time.Now()), nil)
	a.panels.flow.flow = &protocol.TaskFlow{ConversationID: a.workspace.active}
	a.panels.changes.conv = a.workspace.active
	a.panels.changes.patch = reviewPatch
	a.openFlowFile("notes.md")
	if a.panels.changes.openFile != "notes.md" || !strings.Contains(strings.Join(a.panels.changes.lines, "\n"), "+second") {
		t.Fatalf("ready patch did not open notes.md: open=%q lines=%v", a.panels.changes.openFile, a.panels.changes.lines)
	}
	if a.panels.changes.pendingFile != "" || a.panels.changes.busy {
		t.Fatalf("ready patch left pending=%q busy=%v", a.panels.changes.pendingFile, a.panels.changes.busy)
	}
}

// TestFlowInterruptAndDecisionRefreshFlow: both tool interruption and gate
// decisions reload an open flow immediately.
func TestFlowInterruptAndDecisionRefreshFlow(t *testing.T) {
	i18n.Set(i18n.EN)
	flow := flowFixture(time.Now())
	var mu sync.Mutex
	count := 0
	a := flowApp(t, flow, func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/api/task/flow" {
			mu.Lock()
			count++
			mu.Unlock()
		}
		return false
	})
	a.panels.flow.open = true
	a.panels.flow.seq = 7
	a.panels.flow.conv = 5
	a.apply(interruptEvent{callID: "call-7"})
	waitFor(t, func() bool {
		a.drain()
		mu.Lock()
		defer mu.Unlock()
		return count == 1
	})
	waitFor(t, func() bool {
		a.drain()
		return !a.panels.flow.loading
	})
	a.apply(decidedEvent{callID: "call-gate"})
	waitFor(t, func() bool {
		a.drain()
		mu.Lock()
		defer mu.Unlock()
		return count == 2
	})
}

// TestFlowActiveTracksOpenFlowAndHeartbeat: opening any flow arms the elapsed
// heartbeat while the active chat itself is idle.
func TestFlowActiveTracksOpenFlowAndHeartbeat(t *testing.T) {
	i18n.Set(i18n.EN)
	flow := flowFixture(time.Now())
	a := flowApp(t, flow, nil)
	if a.sync.flowActive.Load() {
		t.Fatal("flowActive true before any flow opened")
	}
	a.openFlow()
	if !a.sync.flowActive.Load() {
		t.Fatal("openFlow did not arm flowActive")
	}
	waitFor(t, func() bool {
		a.drain()
		return a.panels.flow.flow != nil && !a.panels.flow.loading
	})
	a.closeFlow()
	if a.sync.flowActive.Load() {
		t.Fatal("closeFlow did not clear flowActive")
	}
	a.openTaskFlow(40)
	if !a.sync.flowActive.Load() {
		t.Fatal("openTaskFlow did not arm flowActive")
	}
	a.selectConversation(6)
	if a.sync.flowActive.Load() {
		t.Fatal("selectConversation did not clear flowActive")
	}

	b := newApp(Config{})
	t.Cleanup(b.sync.cancel)
	b.sync.flowActive.Store(true)
	b.ui.revDirty.Store(false)
	go b.elapsedLoop()
	deadline := time.Now().Add(1600 * time.Millisecond)
	for time.Now().Before(deadline) && !b.ui.revDirty.Load() {
		time.Sleep(20 * time.Millisecond)
	}
	if !b.ui.revDirty.Load() {
		t.Fatal("elapsed heartbeat did not tick with flowActive and idle chat")
	}
}
