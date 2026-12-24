package app

import (
	"testing"

	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

func TestMissionControlAutoSelectsAndSwitchesTabs(t *testing.T) {
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	a.setWorkspace(wsTasks)
	defer a.stopFlowPolling()
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)

	if a.workspace.missionTaskID != 1084 {
		t.Fatalf("mission auto-selected task %d, want the working task 1084", a.workspace.missionTaskID)
	}
	for _, want := range []string{"Follow up on the review thread", "运行流", "详情与日志"} {
		if !tt.HasText(want) {
			t.Fatalf("mission workspace missing %q; drew %v", want, tt.Texts())
		}
	}
	if _, ok := tt.Find("mission-plan"); ok {
		t.Fatal("mission workspace still draws the Phase 1 placeholder")
	}
	if err := tt.Click("详情与日志"); err != nil {
		t.Fatalf("detail tab not clickable: %v", err)
	}
	if a.workspace.missionTab != missionTabDetail {
		t.Fatalf("clicking detail tab set missionTab=%d", a.workspace.missionTab)
	}
	task := &api.TaskDetail{ID: 1084, Title: "Follow up on the review thread", Status: "running", Kind: "pi.generation", ConversationID: 11}
	a.applyTaskDetail(1084, a.panels.detail.seq, task, nil)
	frame(a, tt)
	if !tt.HasText(i18n.T("taskID")) || !tt.HasText("1084") {
		t.Fatalf("detail tab did not render the shared task facts; drew %v", tt.Texts())
	}
	if a.panels.modal == modalTaskDetail {
		t.Fatal("mission detail tab opened the modal wrapper")
	}
}

func TestMissionFlowTerminalClearsActive(t *testing.T) {
	a := fixtureApp(t, false)
	a.panels.flow.open = true
	a.panels.flow.seq = 1
	a.panels.flow.conv = 11
	a.sync.flowActive.Store(true)
	a.applyFlow(flowEvent{seq: 1, flow: &protocol.TaskFlow{Status: "done", Nodes: []protocol.FlowNode{{ID: "n1", Title: "done"}}}})
	if a.sync.flowActive.Load() {
		t.Fatal("terminal flow left flowActive armed")
	}
}

func TestMissionFilterAndJumpToChat(t *testing.T) {
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	a.setWorkspace(wsTasks)
	defer a.stopFlowPolling()
	a.workspace.tasks[1].ConversationID = 11
	a.workspace.taskFilter = "waiting"
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	this := a.missionTasks()
	if len(this) != 1 {
		t.Fatalf("waiting filter returned %d tasks, want 1", len(this))
	}
	for _, task := range this {
		if taskState(task) != "waiting" {
			t.Fatalf("filter waiting kept task %d in state %q", task.ID, taskState(task))
		}
	}
	if err := tt.Click("Wait for the nightly build"); err != nil {
		t.Fatalf("waiting task row not clickable: %v", err)
	}
	frame(a, tt)
	if a.workspace.missionTaskID != 1091 {
		t.Fatalf("clicking a task selected %d, want 1091", a.workspace.missionTaskID)
	}
	if err := tt.Click("查看对话"); err != nil {
		t.Fatalf("jump-to-chat button not clickable: %v", err)
	}
	frame(a, tt)
	if a.workspace.workspace != wsChat {
		t.Fatalf("jump to chat left workspace %v", a.workspace.workspace)
	}
}

func TestMissionViewHasNoSelectionSideEffects(t *testing.T) {
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	a.workspace.workspace = wsTasks
	a.workspace.missionTaskID = 0
	a.panels.flow.taskID = 0
	a.sync.flowActive.Store(false)
	defer a.stopFlowPolling()

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if a.workspace.missionTaskID != 0 || a.sync.flowActive.Load() {
		t.Fatalf("rendering Mission Control selected %d and armed polling=%v", a.workspace.missionTaskID, a.sync.flowActive.Load())
	}
	if !tt.HasText(i18n.T("missionEmpty")) {
		t.Fatalf("empty Mission Control did not draw its empty state; drew %v", tt.Texts())
	}

	// A tasks snapshot is a state transition: it may pick the task to show.
	a.applySnapshot(&snapshotResult{tasksOK: true, tasks: []protocol.Task{{ID: 77, State: "working"}}})
	if a.workspace.missionTaskID != 77 {
		t.Fatalf("tasks update in Mission Control selected %d, want 77", a.workspace.missionTaskID)
	}
}

func TestMissionHeaderLongTitleDoesNotOverlapControls(t *testing.T) {
	i18n.Set(i18n.EN)
	a := fixtureApp(t, false)
	a.workspace.workspace = wsTasks
	a.workspace.missionTab = missionTabDetail
	a.workspace.missionTaskID = 1099
	a.workspace.tasks = []protocol.Task{{
		ID:             1099,
		Title:          "Investigate long-running production latency regression across every region",
		State:          "sleeping",
		Kind:           "app.routine",
		ConversationID: 11,
	}}
	defer a.stopFlowPolling()

	tt := ui.NewTester(a.View, 1040, 680)
	frame(a, tt)
	writePNG(t, "/tmp/clientv2-mission-longtitle.png", tt.Image())

	detailsRect, ok := tt.Find("Details & logs")
	if !ok {
		t.Fatalf("missing Details & logs tab; drew %v", tt.Texts())
	}
	viewChatRect, ok := tt.Find("View chat")
	if !ok {
		t.Fatalf("missing View chat button; drew %v", tt.Texts())
	}
	closeRect, ok := tt.Find("Close task")
	if !ok {
		t.Fatalf("missing Close task button; drew %v", tt.Texts())
	}
	if detailsRect.X+detailsRect.W > viewChatRect.X {
		t.Fatalf("Details & logs %+v overlaps View chat %+v", detailsRect, viewChatRect)
	}
	if viewChatRect.X+viewChatRect.W > closeRect.X {
		t.Fatalf("View chat %+v overlaps Close task %+v", viewChatRect, closeRect)
	}
}
