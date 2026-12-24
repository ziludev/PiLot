package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

func ledgerFixture() *protocol.Ledger {
	return &protocol.Ledger{
		Title: "修 batching 计数",
		Items: []protocol.LedgerItem{
			{Text: "读代码", Done: true},
			{Text: "改计数", Done: true},
			{Text: "加回归", Done: true},
			{Text: "补单测", Blocked: "等待审批"},
			{Text: "跑全量"},
			{Text: "写文档"},
			{Text: "提交"},
		},
		At: time.Now().UnixMilli(),
	}
}

// TestLedgerBarProgressAndBlocked: the folded line shows title, progress and
// the current item; a blocked item is called out in red text. Unfolding shows
// the full checklist, the handoff block and the page-turn control.
func TestLedgerBarProgressAndBlocked(t *testing.T) {
	i18n.Set(i18n.EN)
	a := newApp(Config{})
	a.workspace.active = 5
	a.workspace.now = time.Now()
	a.setSurfaces([]protocol.Surface{{ConversationID: 5, Kind: "client", Title: "sky"}})
	th := a.thread(5)
	th.ledger = ledgerFixture()
	th.handoff = &protocol.Handoff{Text: "carry over the counter fix", At: a.workspace.now.UnixMilli()}

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	for _, want := range []string{
		`Task ledger "修 batching 计数" · 3/7`,
		"Now: 补单测",
		"Blocked: 等待审批",
	} {
		if !tt.HasText(want) {
			t.Fatalf("folded ledger missing %q; drew %v", want, tt.Texts())
		}
	}
	if tt.HasText("Turn page (Reset)") {
		t.Fatal("folded ledger drew the reset control")
	}

	if err := tt.Click(`Task ledger "修 batching 计数" · 3/7`); err != nil {
		t.Fatalf("ledger bar was not clickable: %v", err)
	}
	frame(a, tt)
	for _, want := range []string{"读代码", "改计数", "补单测", "跑全量", "写文档", "Previous page handoff", "Turn page (Reset)"} {
		if !tt.HasText(want) {
			t.Fatalf("expanded ledger missing %q; drew %v", want, tt.Texts())
		}
	}
	if tt.HasText("carry over the counter fix") {
		t.Fatal("handoff note drew before it was unfolded")
	}
	if err := tt.Click("Previous page handoff"); err != nil {
		t.Fatalf("handoff toggle was not clickable: %v", err)
	}
	frame(a, tt)
	if !tt.HasText("carry over the counter fix") {
		t.Fatalf("handoff note did not unfold: %v", tt.Texts())
	}
}

// TestResetCallsBridge: confirming the page turn posts conversationId and the
// optional note to /api/reset, clears the input and refreshes the thread.
func TestResetCallsBridge(t *testing.T) {
	i18n.Set(i18n.EN)
	var mu sync.Mutex
	var body struct {
		ConversationID int    `json:"conversationId"`
		Handoff        string `json:"handoff"`
	}
	got := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/reset" && r.Method == http.MethodPost {
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &body)
			mu.Lock()
			got = true
			mu.Unlock()
		}
		io.WriteString(w, `{}`)
	}))
	t.Cleanup(server.Close)

	a := newApp(Config{BaseURL: server.URL})
	a.api = api.New(server.URL, "")
	a.workspace.active = 5
	a.workspace.now = time.Now()
	a.setSurfaces([]protocol.Surface{{ConversationID: 5, Kind: "client", Title: "sky"}})
	th := a.thread(5)
	th.ledger = ledgerFixture()
	a.workspace.ledgerOpen = true
	a.workspace.resetOpen = true
	a.workspace.resetNote = "next page takes over tests"

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if !tt.HasText("Turn page") || !tt.HasText("Cancel") {
		t.Fatalf("reset confirm controls missing: %v", tt.Texts())
	}
	a.performReset()
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return got
	})
	mu.Lock()
	if body.ConversationID != 5 || body.Handoff != "next page takes over tests" {
		t.Fatalf("reset posted %+v", body)
	}
	mu.Unlock()
	waitFor(t, func() bool {
		a.drain()
		return a.composer.notice == i18n.T("ledgerResetDone")
	})
	if a.workspace.resetOpen || a.workspace.resetNote != "" {
		t.Fatalf("reset input survived: open=%v note=%q", a.workspace.resetOpen, a.workspace.resetNote)
	}
}

// TestAgentsChipListAndJump: the header chip opens the collaborator list, a
// row switches to that agent's conversation, and the header offers a way back
// to the main chat.
func TestAgentsChipListAndJump(t *testing.T) {
	i18n.Set(i18n.EN)
	var log recorder
	a := appWithBridge(t, &log)
	th := a.thread(5)
	th.agents = []protocol.Agent{
		{Name: "worker", Role: "coder", ConversationID: 9, Status: "working", Current: "fix tests", UpdatedAt: a.workspace.now.UnixMilli()},
		{Name: "reviewer", Role: "critic", ConversationID: 10, Status: "failed", Current: "review diff", UpdatedAt: a.workspace.now.UnixMilli()},
	}

	a.openInspector(inspectorRun)
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if !tt.HasText("Collaborators (2)") {
		t.Fatalf("agents list missing: %v", tt.Texts())
	}
	for _, want := range []string{"worker", "coder", "working", "fix tests", "reviewer", "failed"} {
		if !tt.HasText(want) {
			t.Fatalf("agents panel missing %q; drew %v", want, tt.Texts())
		}
	}
	if err := tt.Click("worker"); err != nil {
		t.Fatalf("agent row not clickable: %v", err)
	}
	frame(a, tt)
	if a.workspace.active != 9 || a.workspace.agentReturn != 5 {
		t.Fatalf("agent jump left active=%d return=%d", a.workspace.active, a.workspace.agentReturn)
	}
	if !tt.HasText("Back to main chat") {
		t.Fatalf("back to main chip missing: %v", tt.Texts())
	}
	if !tt.HasText("worker · #9") {
		t.Fatalf("agent title missing: %v", tt.Texts())
	}
	if err := tt.Click("Back to main chat"); err != nil {
		t.Fatalf("back chip not clickable: %v", err)
	}
	frame(a, tt)
	if a.workspace.active != 5 || a.workspace.agentReturn != 0 {
		t.Fatalf("back left active=%d return=%d", a.workspace.active, a.workspace.agentReturn)
	}
	if tt.HasText("Back to main chat") {
		t.Fatalf("back chip survived the return: %v", tt.Texts())
	}
	if tt.HasText("worker · #9") {
		t.Fatalf("agent title survived the return: %v", tt.Texts())
	}
}

// TestDoneClaimBadge: a settled turn ends with the green met badge or the
// amber unmet badge carrying the kernel's reason.
func TestDoneClaimBadge(t *testing.T) {
	i18n.Set(i18n.EN)
	a := newApp(Config{})
	a.workspace.active = 5
	a.workspace.now = time.Now()
	a.setSurfaces([]protocol.Surface{{ConversationID: 5, Kind: "client", Title: "sky"}})
	th := a.thread(5)
	th.loaded = true
	th.doneClaim = &protocol.DoneClaim{Met: true, Why: "tests pass", At: a.workspace.now.UnixMilli()}
	th.version++

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if !tt.HasText("Goal met · tests pass") {
		t.Fatalf("met badge missing: %v", tt.Texts())
	}

	th.doneClaim = &protocol.DoneClaim{Met: false, Why: "still failing", At: a.workspace.now.UnixMilli()}
	th.version++
	a.invalidate()
	frame(a, tt)
	if !tt.HasText("Goal not met · still failing") {
		t.Fatalf("unmet badge missing: %v", tt.Texts())
	}
	if tt.HasText("Goal met · tests pass") {
		t.Fatalf("stale badge stayed: %v", strings.Join(tt.Texts(), " | "))
	}
}
