package app

import (
	"encoding/json"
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

// TestComposerAreaPriority checks the four blocking states in order: approval
// first, then a pending secure page, then a clarify question, then the normal
// prompt bar.
func TestComposerAreaPriority(t *testing.T) {
	i18n.Set(i18n.EN)
	a := newApp(Config{})
	a.workspace.active = 5
	a.workspace.now = time.Now()
	a.setSurfaces([]protocol.Surface{{ConversationID: 5, Kind: "client", Title: "sky"}})
	th := a.thread(5)
	page := protocol.PendingPage{Token: "tok-1", Title: "Login", Hint: "Enter the code", Kind: "code", URL: "http://127.0.0.1/p/tok-1", At: a.workspace.now.UnixMilli()}
	th.pendingPages = []protocol.PendingPage{page}
	th.pendingClarify = &protocol.PendingClarify{Question: "Which env?", Options: []string{"prod", "staging"}, At: a.workspace.now.UnixMilli()}
	a.workspace.pending = []protocol.PendingApproval{{CallID: "call-1", Tool: "bash", Summary: "rm -rf build"}}

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if !tt.HasText("Approval needed: bash") || !tt.HasText("Allow") {
		t.Fatalf("approval card did not win: %v", tt.Texts())
	}
	if tt.HasText("Secure input needed: Login") || tt.HasText("Which env?") || tt.HasText("Model") {
		t.Fatalf("another composer state drew under the approval: %v", tt.Texts())
	}

	a.workspace.pending = nil
	a.invalidate()
	frame(a, tt)
	if !tt.HasText("Secure input needed: Login") || !tt.HasText("Enter securely in browser") {
		t.Fatalf("pending page card missing: %v", tt.Texts())
	}
	if tt.HasText("Which env?") || tt.HasText("Model") {
		t.Fatalf("clarify or composer drew under the pending page: %v", tt.Texts())
	}

	th.pendingPages = nil
	a.invalidate()
	frame(a, tt)
	if !tt.HasText("Which env?") || !tt.HasText("prod") || !tt.HasText("staging") {
		t.Fatalf("clarify card missing: %v", tt.Texts())
	}
	if tt.HasText("Model") {
		t.Fatal("normal composer drew under the clarify card")
	}

	th.pendingClarify = nil
	a.invalidate()
	frame(a, tt)
	if !tt.HasText("Model") {
		t.Fatalf("normal composer did not return: %v", tt.Texts())
	}
}

// TestClarifyOptionSubmitsAsMessage: clicking an option submits its text as the
// next message, leaving the draft untouched.
func TestClarifyOptionSubmitsAsMessage(t *testing.T) {
	i18n.Set(i18n.EN)
	var log recorder
	a := appWithBridge(t, &log)
	a.composer.draft = "draft stays"
	th := a.thread(5)
	th.pendingClarify = &protocol.PendingClarify{Question: "Which env?", Options: []string{"Option A", "Option B"}, At: time.Now().UnixMilli()}

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if err := tt.Click("Option A"); err != nil {
		t.Fatalf("option was not clickable: %v", err)
	}
	waitFor(t, func() bool { return len(log.snapshot()) == 1 })
	sent := log.snapshot()[0]
	if sent.Text != "Option A" || sent.ConversationID != 5 {
		t.Fatalf("option submitted %+v", sent)
	}
	if a.composer.draft != "draft stays" {
		t.Fatalf("draft changed by option click: %q", a.composer.draft)
	}
}

// TestPendingPageRendersAndSubmitsSecret: the page card renders, the secret is
// masked and posted only to /p/:token, and no window state keeps it.
func TestPendingPageRendersAndSubmitsSecret(t *testing.T) {
	i18n.Set(i18n.EN)
	var mu sync.Mutex
	var gotValue string
	var gotPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/p/tok-secret" && r.Method == http.MethodPost {
			_ = r.ParseForm()
			mu.Lock()
			gotValue = r.PostForm.Get("value")
			gotPath = r.URL.Path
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
	page := protocol.PendingPage{
		Token: "tok-secret", Title: "Login", Hint: "Enter the code", Kind: "code",
		URL: server.URL + "/p/tok-secret", At: a.workspace.now.UnixMilli(),
	}
	th := a.thread(5)
	th.pendingPages = []protocol.PendingPage{page}
	a.composer.secretInput = "s3cr3t-code"
	a.composer.draft = "keep me"

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	for _, want := range []string{"Secure input needed: Login", "Enter the code", "Enter securely in browser", "Submit"} {
		if !tt.HasText(want) {
			t.Fatalf("pending page missing %q; drew %v", want, tt.Texts())
		}
	}
	if tt.HasText("s3cr3t-code") {
		t.Fatalf("secret rendered in clear text: %v", tt.Texts())
	}

	a.submitSecret(page)
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return gotValue != ""
	})
	mu.Lock()
	if gotPath != "/p/tok-secret" || gotValue != "s3cr3t-code" {
		t.Fatalf("secret posted to %q with %q", gotPath, gotValue)
	}
	mu.Unlock()
	if a.composer.secretInput != "" {
		t.Fatalf("secret stayed in window state: %q", a.composer.secretInput)
	}
	if a.composer.draft != "keep me" {
		t.Fatalf("secret submit touched the draft: %q", a.composer.draft)
	}
}

// TestInterruptToolRequestAndStatus: a long-running tool shows its interrupt
// button, clicking it posts the call id, and the busy state clears with a
// notice.
func TestInterruptToolRequestAndStatus(t *testing.T) {
	i18n.Set(i18n.EN)
	var mu sync.Mutex
	var interrupted string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/task/interrupt-tool" && r.Method == http.MethodPost {
			raw, _ := io.ReadAll(r.Body)
			var body struct {
				CallID string `json:"callId"`
			}
			_ = json.Unmarshal(raw, &body)
			mu.Lock()
			interrupted = body.CallID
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
	th.live.Run = json.RawMessage(`{"taskId":1}`)
	a.workspace.tasks = []protocol.Task{{ID: 1, StartedAt: a.workspace.now.UnixMilli()}}
	a.workspace.activeTools = []protocol.ActiveTool{{CallID: "call-9", Tool: "bash", ElapsedMs: 6000, LastLine: "sleep 9"}}

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	for _, want := range []string{"bash", "6s", "sleep 9", "Interrupt this command"} {
		if !tt.HasText(want) {
			t.Fatalf("status strip missing %q; drew %v", want, tt.Texts())
		}
	}
	if err := tt.Click("Interrupt this command"); err != nil {
		t.Fatalf("interrupt button not clickable: %v", err)
	}
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return interrupted == "call-9"
	})
	waitFor(t, func() bool {
		a.drain()
		return !a.composer.busy["call-9"]
	})
	if a.composer.notice != "Interrupt requested" || !a.composer.noticeOK {
		t.Fatalf("notice after interrupt = %q ok=%v", a.composer.notice, a.composer.noticeOK)
	}
}
