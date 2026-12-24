package app

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

func flowInt(v int) *int       { return &v }
func flowInt64(v int64) *int64 { return &v }

func flowFixture(now time.Time) *protocol.TaskFlow {
	ms := now.UnixMilli()
	return &protocol.TaskFlow{
		TaskID:         40,
		Kind:           "pi.generation",
		Title:          "Ship the live flow",
		Status:         "running",
		ConversationID: 5,
		UpdatedAt:      ms,
		Nodes: []protocol.FlowNode{
			{ID: "trigger:40", Kind: "trigger", Title: "User asked", Subtitle: "Ship the live flow", State: "done", ConversationID: flowInt(5), StartedAt: flowInt64(ms - 6000), EndedAt: flowInt64(ms - 5900), ElapsedMs: 100},
			{ID: "turn:40", Kind: "turn", Title: "Turn", Subtitle: "3 steps", State: "done", ConversationID: flowInt(5), StartedAt: flowInt64(ms - 5900), EndedAt: flowInt64(ms - 2000), ElapsedMs: 3900, Steps: 3},
			{ID: "stage:5", Kind: "stage", Title: "Scan logs", Subtitle: "read deploy.log", State: "running", ConversationID: flowInt(5), StartedAt: flowInt64(ms - 2000), ElapsedMs: 2000, Steps: 2, LastLine: "reading deploy.log", Reads: []string{"deploy.log"}},
			{ID: "stage:6", Kind: "stage", Title: "Run tests", Subtitle: "parallel stage", State: "running", ConversationID: flowInt(6), StartedAt: flowInt64(ms - 1800), ElapsedMs: 1800, Steps: 1, LastLine: "go test ./..."},
			{ID: "tool:call-7", Kind: "tool", Title: "shell-cmd", Subtitle: "/tmp/work", State: "running", ConversationID: flowInt(5), CallID: "call-7", StartedAt: flowInt64(ms - 1200), ElapsedMs: 1200, Steps: 1, LastLine: "sleep 30", Reads: []string{"deploy.log"}, Writes: []string{"notes.md"}},
			{ID: "gate:approval:call-gate", Kind: "gate", Title: "Approve rm", Subtitle: "rm -rf build", State: "blocked", ConversationID: flowInt(5), CallID: "call-gate", StartedAt: flowInt64(ms - 1100), ElapsedMs: 1100, Reads: []string{"deploy.log"}},
			{ID: "output:40", Kind: "output", Title: "Output", Subtitle: "changed 2 files", State: "running", ConversationID: flowInt(5), StartedAt: flowInt64(ms - 6000), ElapsedMs: 6000, Writes: []string{"out.txt"}},
		},
		Edges: []protocol.FlowEdge{
			{From: "trigger:40", To: "turn:40", Label: "starts turn"},
			{From: "turn:40", To: "stage:5", Label: "hands off", Active: true},
			{From: "turn:40", To: "stage:6", Label: "hands off", Active: true},
			{From: "stage:5", To: "tool:call-7", Label: "calls tool", Active: true},
			{From: "stage:5", To: "gate:approval:call-gate", Label: "waits for gate", Active: true},
			{From: "tool:call-7", To: "output:40", Label: "2 files", Active: true},
		},
		TouchedFiles: []protocol.TouchedFile{
			{Path: "deploy.log", Op: "read", By: "shell-cmd"},
			{Path: "notes.md", Op: "write", By: "shell-cmd"},
			{Path: "out.txt", Op: "write", By: "Output"},
		},
	}
}

func flowApp(t *testing.T, flow *protocol.TaskFlow, extra func(w http.ResponseWriter, r *http.Request) bool) *App {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if extra != nil && extra(w, r) {
			return
		}
		switch r.URL.Path {
		case "/api/task/flow":
			_ = json.NewEncoder(w).Encode(flow)
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(server.Close)
	a := newApp(Config{BaseURL: server.URL})
	a.api = api.New(server.URL, "")
	a.workspace.active = 5
	a.workspace.now = time.Now()
	a.setSurfaces([]protocol.Surface{
		{ConversationID: 5, Kind: "client", Title: "sky"},
		{ConversationID: 6, Kind: "client", Title: "tests"},
	})
	if flow != nil && !flowTerminalStatus(flow.Status) {
		a.thread(5).live.Run = json.RawMessage(fmt.Sprintf(`{"taskId":%d}`, flow.TaskID))
		a.workspace.tasks = []protocol.Task{{ID: flow.TaskID, State: "working", StartedAt: time.Now().Add(-6 * time.Second).UnixMilli()}}
	}
	t.Cleanup(a.sync.cancel)
	return a
}

func openFlowAndWait(t *testing.T, a *App) *ui.Tester {
	t.Helper()
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if err := tt.Click("Live flow"); err != nil {
		t.Fatalf("live flow chip was not clickable: %v", err)
	}
	waitFor(t, func() bool {
		a.drain()
		return a.panels.flow.open && a.panels.flow.flow != nil
	})
	frame(a, tt)
	return tt
}

// TestFlowHeaderOpenAndLayeredRender: the header chip opens the live pane, and
// the pane draws the title, status, layered nodes, active edge labels and files.
func TestFlowHeaderOpenAndLayeredRender(t *testing.T) {
	i18n.Set(i18n.EN)
	now := time.Now()
	flow := flowFixture(now)
	a := flowApp(t, flow, nil)
	a.workspace.now = now
	th := a.thread(5)
	th.live.Run = json.RawMessage(`{"taskId":40}`)
	a.workspace.tasks = []protocol.Task{{ID: 40, State: "working", StartedAt: now.Add(-6 * time.Second).UnixMilli()}}

	tt := openFlowAndWait(t, a)
	for _, want := range []string{
		"Ship the live flow", "Running", "View chat", "Stop task", "Close flow",
		"User asked", "Turn", "Scan logs", "Run tests", "shell-cmd", "Approve rm", "Output",
		"hands off", "calls tool", "waits for gate", "2 files",
		"Touched files", "deploy.log", "notes.md", "out.txt", "W", "R",
	} {
		if !tt.HasText(want) {
			t.Fatalf("flow view missing %q; drew %v", want, tt.Texts())
		}
	}
	if !tt.HasText("read deploy.log") || !tt.HasText("reading deploy.log") {
		t.Fatalf("selected node detail missing: %v", tt.Texts())
	}
}

// TestFlowTelemetryAndVectorCanvas: the telemetry strip totals the graph and
// names the live step while the canvas keeps its vector edge labels visible.
func TestFlowTelemetryAndVectorCanvas(t *testing.T) {
	i18n.Set(i18n.EN)
	now := time.Now()
	a := flowApp(t, flowFixture(now), nil)
	a.workspace.now = now
	tt := openFlowAndWait(t, a)
	for _, want := range []string{
		"7 nodes", "1 tool calls", "R 1 / W 2", "Now · shell-cmd · /tmp/work",
		"hands off", "calls tool", "waits for gate", "2 files",
	} {
		if !tt.HasText(want) {
			t.Fatalf("flow telemetry/canvas missing %q; drew %v", want, tt.Texts())
		}
	}
}

// TestTaskDetailOpensFlow: the task dialog's flow button closes the dialog and
// opens the main-area flow view for that task.
func TestTaskDetailOpensFlow(t *testing.T) {
	i18n.Set(i18n.EN)
	a := flowApp(t, flowFixture(time.Now()), nil)
	a.panels.detail = taskDetailPanel{id: 40, task: &api.TaskDetail{ID: 40, Title: "Ship the live flow", Status: "running"}, scroll: ui.NewScrollState()}
	a.openModal(modalTaskDetail)

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if err := tt.Click("Live flow"); err != nil {
		t.Fatalf("task detail flow button was not clickable: %v", err)
	}
	if a.panels.modal != modalNone {
		t.Fatalf("task dialog stayed open: %v", a.panels.modal)
	}
	waitFor(t, func() bool {
		a.drain()
		return a.panels.flow.open && a.panels.flow.flow != nil
	})
	frame(a, tt)
	if a.panels.flow.taskID != 40 || !tt.HasText("Ship the live flow") {
		t.Fatalf("flow did not open for task 40: id=%d texts=%v", a.panels.flow.taskID, tt.Texts())
	}
}

// TestFlowToolInterrupt: selecting a running tool node and clicking its quick
// action posts the tool call id without stopping the whole task.
func TestFlowToolInterrupt(t *testing.T) {
	i18n.Set(i18n.EN)
	var mu sync.Mutex
	interrupted := ""
	a := flowApp(t, flowFixture(time.Now()), func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/api/task/interrupt-tool" && r.Method == http.MethodPost {
			var body struct {
				CallID string `json:"callId"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			interrupted = body.CallID
			mu.Unlock()
			_, _ = w.Write([]byte(`{}`))
			return true
		}
		return false
	})
	tt := openFlowAndWait(t, a)
	if err := tt.Click("shell-cmd"); err != nil {
		t.Fatalf("tool node not clickable: %v", err)
	}
	frame(a, tt)
	if !tt.HasText("R deploy.log") || !tt.HasText("W notes.md") {
		t.Fatalf("node detail missing reads/writes summary: %v", tt.Texts())
	}
	if err := tt.Click("Interrupt this command"); err != nil {
		t.Fatalf("interrupt action missing after selecting tool: %v", err)
	}
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return interrupted == "call-7"
	})
	waitFor(t, func() bool {
		a.drain()
		return a.composer.notice == i18n.T("interruptDone")
	})
}

// TestFlowGateApproval: a blocked approval gate offers allow/deny and posts the
// decision to /api/approvals.
func TestFlowGateApproval(t *testing.T) {
	i18n.Set(i18n.EN)
	var mu sync.Mutex
	var decision struct {
		CallID   string `json:"callId"`
		Approved bool   `json:"approved"`
	}
	a := flowApp(t, flowFixture(time.Now()), func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path == "/api/approvals" && r.Method == http.MethodPost {
			raw, _ := io.ReadAll(r.Body)
			mu.Lock()
			_ = json.Unmarshal(raw, &decision)
			mu.Unlock()
			_, _ = w.Write([]byte(`{}`))
			return true
		}
		return false
	})
	a.workspace.pending = []protocol.PendingApproval{{CallID: "call-gate", Tool: "bash", Summary: "rm -rf build"}}
	tt := openFlowAndWait(t, a)
	if err := tt.Click("Approve rm"); err != nil {
		t.Fatalf("gate node not clickable: %v", err)
	}
	frame(a, tt)
	if !tt.HasText("Allow") || !tt.HasText("Deny") {
		t.Fatalf("gate actions missing: %v", tt.Texts())
	}
	if err := tt.Click("Allow"); err != nil {
		t.Fatalf("allow action not clickable: %v", err)
	}
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return decision.CallID != ""
	})
	mu.Lock()
	defer mu.Unlock()
	if decision.CallID != "call-gate" || !decision.Approved {
		t.Fatalf("approval decision = %+v", decision)
	}
}

// TestFlowExitOnSwitchAndBack: viewing the chat, switching chats, jumping from a
// node and returning from an agent chat all leave the flow view.
func TestFlowExitOnSwitchAndBack(t *testing.T) {
	i18n.Set(i18n.EN)
	flow := flowFixture(time.Now())
	a := flowApp(t, flow, nil)
	tt := openFlowAndWait(t, a)
	if err := tt.Click("View chat"); err != nil {
		t.Fatalf("view chat not clickable: %v", err)
	}
	frame(a, tt)
	if a.panels.flow.open {
		t.Fatal("View chat left the flow open")
	}

	// Reopen and jump via a node carrying conversationId 6.
	if err := tt.Click("Live flow"); err != nil {
		t.Fatalf("flow chip not clickable on reopen: %v", err)
	}
	waitFor(t, func() bool {
		a.drain()
		return a.panels.flow.open && a.panels.flow.flow != nil
	})
	frame(a, tt)
	if err := tt.Click("Run tests"); err != nil {
		t.Fatalf("stage node not clickable: %v", err)
	}
	frame(a, tt)
	if err := tt.Click("Open chat"); err != nil {
		t.Fatalf("open chat action not clickable: %v", err)
	}
	frame(a, tt)
	if a.panels.flow.open || a.workspace.active != 6 {
		t.Fatalf("node conversation jump left flow=%v active=%d", a.panels.flow.open, a.workspace.active)
	}

	// Opening a flow from an agent chat and going back to the main chat exits it.
	a.workspace.agentReturn = 5
	a.workspace.agentLabel = "worker"
	a.workspace.active = 6
	a.openFlow()
	waitFor(t, func() bool {
		a.drain()
		return a.panels.flow.flow != nil
	})
	a.backToMain()
	if a.panels.flow.open || a.workspace.active != 5 {
		t.Fatalf("backToMain left flow=%v active=%d", a.panels.flow.open, a.workspace.active)
	}
}

// TestFlowKeysExist guards every new string the flow view draws.
func TestFlowKeysExist(t *testing.T) {
	for _, key := range []string{
		"flowChip", "flowViewChat", "flowClose", "flowGoto", "flowBlocked",
		"flowFiles", "flowNoFiles", "flowNoNodes", "flowLoadFailed",
	} {
		if !i18n.IsKey(key) {
			t.Fatalf("flow key %q missing from the dictionary", key)
		}
	}
}
