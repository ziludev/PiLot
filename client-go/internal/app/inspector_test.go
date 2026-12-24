package app

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

// TestSessionInspectorTabs: the right-hand panel keeps run, changes and memory
// behind one toggle, and opening the projects drawer closes it.
func TestSessionInspectorTabs(t *testing.T) {
	i18n.Set(i18n.EN)
	a := fixtureApp(t, false)
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)

	if err := tt.Click("Inspector"); err == nil {
		t.Fatal("tooltip-only toggle should not be found as text")
	}
	a.toggleInspector()
	frame(a, tt)
	if !a.panels.inspectorOpen || a.panels.inspectorTab != inspectorRun {
		t.Fatalf("inspector did not open on run: open=%v tab=%v", a.panels.inspectorOpen, a.panels.inspectorTab)
	}
	if !tt.HasText("Run") || !tt.HasText("Changes(0)") || !tt.HasText("Memory") {
		t.Fatalf("inspector tabs missing: %v", tt.Texts())
	}
	if !tt.HasText("View full run flow") {
		t.Fatalf("run tab action missing: %v", tt.Texts())
	}

	if err := tt.Click("Memory"); err != nil {
		t.Fatalf("memory tab not clickable: %v", err)
	}
	frame(a, tt)
	if a.panels.inspectorTab != inspectorMemory || !tt.HasText("Global") || !tt.HasText("This chat") {
		t.Fatalf("memory tab did not render its scopes: tab=%v texts=%v", a.panels.inspectorTab, tt.Texts())
	}

	a.toggleProjects()
	if a.panels.modal != modalProjects || a.panels.drawer != drawerNone {
		t.Fatalf("projects did not open as a modal: modal=%v drawer=%v", a.panels.modal, a.panels.drawer)
	}
	a.closeModal(modalProjects)
	a.invalidate()
}

// TestInspectorRunAgentsAndFullFlow: collaborators live in the run tab, and
// the full-flow button selects the active chat's task in Mission Control.
func TestInspectorRunAgentsAndFullFlow(t *testing.T) {
	i18n.Set(i18n.EN)
	a := fixtureApp(t, false)
	th := a.thread(a.workspace.active)
	th.live.Run = []byte(`{"taskId":40}`)
	th.agents = []protocol.Agent{{Name: "worker", Role: "coder", ConversationID: 9, Status: "working", Current: "fix tests", UpdatedAt: time.Now().UnixMilli()}}
	a.workspace.tasks = []protocol.Task{{ID: 40, ConversationID: a.workspace.active, State: "working", StartedAt: time.Now().Add(-time.Minute).UnixMilli()}}

	a.openInspector(inspectorRun)
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	for _, want := range []string{"Collaborators (1)", "worker", "coder", "fix tests"} {
		if !tt.HasText(want) {
			t.Fatalf("run tab missing %q: %v", want, tt.Texts())
		}
	}
	if err := tt.Click("View full run flow"); err != nil {
		t.Fatalf("full flow button not clickable: %v", err)
	}
	frame(a, tt)
	if a.workspace.workspace != wsTasks || a.workspace.missionTaskID != 40 || a.workspace.missionTab != missionTabFlow {
		t.Fatalf("full flow left workspace=%v task=%d tab=%v", a.workspace.workspace, a.workspace.missionTaskID, a.workspace.missionTab)
	}
}

// TestFlowFileOpensInspectorChanges: touching a file from Mission Control
// returns to the chat with the inspector already on the file's patch.
func TestFlowFileOpensInspectorChanges(t *testing.T) {
	a := fixtureApp(t, false)
	a.workspace.workspace = wsTasks
	a.workspace.active = 11
	a.panels.changes.conv = 11
	a.panels.changes.patch = "diff --git a/notes.md b/notes.md\n--- a/notes.md\n+++ b/notes.md\n@@ -1 +1,2 @@\n first\n+second\n"
	a.openFlowFile("notes.md")
	if a.workspace.workspace != wsChat || !a.panels.inspectorOpen || a.panels.inspectorTab != inspectorChanges {
		t.Fatalf("file click left workspace=%v inspector=%v tab=%v", a.workspace.workspace, a.panels.inspectorOpen, a.panels.inspectorTab)
	}
	if a.panels.changes.openFile != "notes.md" || len(a.panels.changes.lines) == 0 {
		t.Fatalf("file patch not selected: open=%q lines=%v", a.panels.changes.openFile, a.panels.changes.lines)
	}
}
