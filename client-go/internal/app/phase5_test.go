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

// TestMemoryAddAndDelete: quick-add posts the active scope and text, clears the
// field on success and reloads; delete posts the note's exact text.
func TestMemoryAddAndDelete(t *testing.T) {
	i18n.Set(i18n.EN)
	var mu sync.Mutex
	var writes []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/memory/add", "/api/memory/delete":
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			mu.Lock()
			writes = append(writes, body)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/api/memory":
			_, _ = w.Write([]byte(`{"global":[{"text":"old note","at":"2026-01-01T00:00:00Z","source":"client"}],"work":[],"chat":[]}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(server.Close)

	a := newApp(Config{BaseURL: server.URL})
	a.api = api.New(server.URL, "")
	a.openDrawer(drawerMemory)
	a.panels.memoryInputs[0] = "added from drawer"
	a.addMemory()
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(writes) == 1
	})
	mu.Lock()
	add := writes[0]
	mu.Unlock()
	if add["scope"] != "global" || add["text"] != "added from drawer" {
		t.Fatalf("add posted %+v", add)
	}
	waitFor(t, func() bool {
		a.drain()
		return a.panels.memoryInputs[0] == "" && a.panels.mem.saved == i18n.T("memAdded") && len(a.panels.mem.notes[0]) == 1
	})

	a.deleteMemory(0, 0)
	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(writes) == 2
	})
	mu.Lock()
	del := writes[1]
	mu.Unlock()
	if del["scope"] != "global" || del["text"] != "old note" {
		t.Fatalf("delete posted %+v", del)
	}
}

// TestModelDefaultAndForce: the selected model can be set as the default, and
// a 422 probe failure shows the bridge's reason with a forced retry.
func TestModelDefaultAndForce(t *testing.T) {
	i18n.Set(i18n.EN)
	tuckedPrefs(t)
	var mu sync.Mutex
	var paths []string
	var forces []bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/models":
			_, _ = w.Write([]byte(modelCatalog))
		case "/api/default-model", "/api/model":
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			force, _ := body["force"].(bool)
			mu.Lock()
			paths = append(paths, r.URL.Path)
			forces = append(forces, force)
			failed := r.URL.Path == "/api/model" && !force
			mu.Unlock()
			if failed {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"error":"model anthropic/claude-haiku-4.5 did not answer"}`))
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "/api/conversation":
			_, _ = w.Write([]byte(`{"conversationId":5,"entries":[]}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(server.Close)

	a := railApp(t, server.URL)
	a.panels.pick.catalog = catalogOf(t)
	a.panels.pick.fetched = true
	haiku := a.panels.pick.catalog[1]

	a.setDefaultModel(haiku)
	waitFor(t, func() bool {
		a.drain()
		return a.workspace.defaultModel != nil && a.workspace.defaultModel.ModelID == "claude-haiku-4.5"
	})
	mu.Lock()
	if len(paths) != 1 || paths[0] != "/api/default-model" {
		t.Fatalf("default wrote %v", paths)
	}
	mu.Unlock()

	a.openModelPicker()
	a.chooseModel(haiku)
	waitFor(t, func() bool {
		a.drain()
		return a.panels.modelRefusal != nil
	})
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	for _, want := range []string{
		i18n.T("modelRefused"),
		"model anthropic/claude-haiku-4.5 did not answer",
		i18n.T("modelForce"),
	} {
		if !tt.HasText(want) {
			t.Fatalf("refusal panel missing %q; drew %v", want, tt.Texts())
		}
	}
	a.forceModelSwitch()
	waitFor(t, func() bool {
		a.drain()
		mu.Lock()
		defer mu.Unlock()
		return len(paths) == 3
	})
	waitFor(t, func() bool {
		a.drain()
		return a.panels.modelRefusal == nil
	})
	mu.Lock()
	if len(paths) != 3 || paths[2] != "/api/model" || !forces[2] {
		t.Fatalf("force retry logged paths=%v forces=%v", paths, forces)
	}
	mu.Unlock()
}

// TestOutboxBadgeListAndActions: dead Feishu deliveries surface in the bottom
// bar, open a failed list, and offer retry-all/drop-all.
func TestOutboxBadgeListAndActions(t *testing.T) {
	i18n.Set(i18n.EN)
	var mu sync.Mutex
	var actions []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/outbox/retry", "/api/outbox/drop":
			_, _ = io.ReadAll(r.Body)
			mu.Lock()
			actions = append(actions, r.URL.Path)
			mu.Unlock()
			_, _ = w.Write([]byte(`{"moved":2}`))
		case "/api/outbox":
			_, _ = w.Write([]byte(`{"pending":[],"dead":[]}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(server.Close)

	a := newApp(Config{BaseURL: server.URL})
	a.api = api.New(server.URL, "")
	a.workspace.active = 5
	a.workspace.now = time.Now()
	a.setSurfaces([]protocol.Surface{{ConversationID: 5, Kind: "client", Title: "sky"}})
	a.sync.outbox = &protocol.Outbox{Dead: []protocol.OutboxEntry{
		{ID: "a", ChatID: "c", Text: "first delivery", LastError: "rate limited"},
		{ID: "b", ChatID: "c", Text: "second delivery", LastError: "timeout"},
	}}
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if !tt.HasText("Feishu delivery failed (2)") {
		t.Fatalf("outbox badge missing: %v", tt.Texts())
	}
	if err := tt.Click("Feishu delivery failed (2)"); err != nil {
		t.Fatalf("outbox badge not clickable: %v", err)
	}
	frame(a, tt)
	for _, want := range []string{"1. first delivery", "rate limited", "2. second delivery", i18n.T("outboxRetryAll"), i18n.T("outboxDropAll")} {
		if !tt.HasText(want) {
			t.Fatalf("outbox list missing %q; drew %v", want, tt.Texts())
		}
	}
	if err := tt.Click(i18n.T("outboxRetryAll")); err != nil {
		t.Fatalf("retry all not clickable: %v", err)
	}
	waitFor(t, func() bool {
		a.drain()
		return len(a.outboxDead()) == 0
	})
	mu.Lock()
	if len(actions) != 1 || actions[0] != "/api/outbox/retry" {
		t.Fatalf("outbox actions = %v", actions)
	}
	mu.Unlock()
}
