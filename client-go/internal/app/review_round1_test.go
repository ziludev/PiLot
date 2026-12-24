package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

// TestFrameRefreshLoadsKernelState: a new frame entry on a healthy socket
// reloads the conversation page, so pending cards and the ledger appear without
// switching chats.
func TestFrameRefreshLoadsKernelState(t *testing.T) {
	i18n.Set(i18n.EN)
	var mu sync.Mutex
	loads := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/conversation" {
			mu.Lock()
			loads++
			mu.Unlock()
			_, _ = io.WriteString(w, `{"conversationId":5,"entries":[],"pendingClarify":{"question":"pick one","options":["a","b"],"at":1},"ledger":{"title":"T","items":[{"text":"x"}],"at":1}}`)
			return
		}
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(server.Close)

	a := newApp(Config{BaseURL: server.URL})
	a.api = api.New(server.URL, "")
	a.workspace.active = 5
	a.sync.wsLive = true
	a.workspace.now = time.Now()
	a.setSurfaces([]protocol.Surface{{ConversationID: 5, Kind: "client", Title: "sky"}})

	a.postThread(frameEvent{frame: &frameResult{convID: 5, frame: protocol.Frame{Value: &protocol.FrameValue{
		Entries: []protocol.Entry{{ID: 10, Kind: "assistant", Model: json.RawMessage(`[]`), Data: json.RawMessage(`{}`)}},
	}}}})
	waitFor(t, func() bool {
		a.drain()
		th := a.workspace.threads[5]
		return th != nil && th.pendingClarify != nil && th.ledger != nil
	})
	mu.Lock()
	got := loads
	mu.Unlock()
	if got != 1 {
		t.Fatalf("conversation loaded %d times, want 1", got)
	}
	th := a.thread(5)
	if th.pendingClarify.Question != "pick one" || th.ledger.Title != "T" {
		t.Fatalf("kernel state not applied: %+v %+v", th.pendingClarify, th.ledger)
	}
}

// TestFrameRefreshOnRunningFlip: a running-to-idle change with no new entry
// still refreshes the page so the done verdict can appear.
func TestFrameRefreshOnRunningFlip(t *testing.T) {
	i18n.Set(i18n.EN)
	var mu sync.Mutex
	loads := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/conversation" {
			mu.Lock()
			loads++
			mu.Unlock()
			_, _ = io.WriteString(w, `{"conversationId":5,"entries":[],"doneClaim":{"met":true,"why":"tests pass","at":1}}`)
			return
		}
		_, _ = io.WriteString(w, `{}`)
	}))
	t.Cleanup(server.Close)

	a := newApp(Config{BaseURL: server.URL})
	a.api = api.New(server.URL, "")
	a.workspace.active = 5
	a.sync.wsLive = true
	a.workspace.now = time.Now()
	a.setSurfaces([]protocol.Surface{{ConversationID: 5, Kind: "client", Title: "sky"}})
	th := a.thread(5)
	entry := protocol.Entry{ID: 10, Kind: "assistant", Model: json.RawMessage(`[]`), Data: json.RawMessage(`{}`)}
	th.rev[entry.ID] = fingerprint(entry)
	th.live.Run = json.RawMessage(`{"taskId":1}`)
	th.live.Generation = json.RawMessage(`1`)
	th.version++

	a.postThread(frameEvent{frame: &frameResult{convID: 5, frame: protocol.Frame{Value: &protocol.FrameValue{
		Entries: []protocol.Entry{entry},
		Docs:    map[string]protocol.LiveDoc{"pi.live": {Generation: json.RawMessage(`1`), Run: json.RawMessage(`null`)}},
	}}}})
	waitFor(t, func() bool {
		a.drain()
		return th.doneClaim != nil
	})
	mu.Lock()
	got := loads
	mu.Unlock()
	if got != 1 {
		t.Fatalf("conversation loaded %d times, want 1", got)
	}
	if th.doneClaim == nil || !th.doneClaim.Met {
		t.Fatalf("done claim not applied: %+v", th.doneClaim)
	}
}

// TestDoneClaimProjectionTracksRunning: the projection cache invalidates when
// running flips idle even if the thread version is unchanged.
func TestDoneClaimProjectionTracksRunning(t *testing.T) {
	i18n.Set(i18n.EN)
	a := newApp(Config{})
	a.workspace.active = 5
	th := a.thread(5)
	th.loaded = true
	th.live.Run = json.RawMessage(`{"taskId":1}`)
	th.doneClaim = &protocol.DoneClaim{Met: true, Why: "tests pass", At: 1}

	for _, row := range a.threadRows(5) {
		if row.kind == rowDone {
			t.Fatal("done claim row drew while running")
		}
	}

	th.live.Run = nil
	found := false
	for _, row := range a.threadRows(5) {
		if row.kind == rowDone {
			found = true
			if !row.doneMet || row.text != "tests pass" {
				t.Fatalf("done row = %+v", row)
			}
		}
	}
	if !found {
		t.Fatal("done claim row missing after the turn went idle")
	}
}
