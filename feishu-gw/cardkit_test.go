package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	lark "github.com/larksuite/oapi-sdk-go/v3"
)

func newCardKitTestServer(t *testing.T, handler http.HandlerFunc, token string) (*server, *httptest.Server) {
	t.Helper()
	upstream := httptest.NewServer(handler)
	t.Cleanup(upstream.Close)
	build := func() *lark.Client {
		return lark.NewClient("app_id", "app_secret", lark.WithOpenBaseUrl(upstream.URL))
	}
	return newServer(config{token: token}, build, &stats{started: time.Now()}, quiet(t)), upstream
}

func TestCardKitValidationAndAuth(t *testing.T) {
	srv, _ := newCardKitTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"code":0,"msg":"ok","data":{"card_id":"cid_1"}}`))
	}, "secret")

	// Unauthorized without token.
	req := httptest.NewRequest(http.MethodPost, "/v1/cardkit/cards", strings.NewReader(`{"cardJson":"{}"}`))
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}

	// Missing cardJson.
	req = httptest.NewRequest(http.MethodPost, "/v1/cardkit/cards", strings.NewReader(`{}`))
	req.Header.Set("x-pilot-token", "secret")
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}

	// Non-positive sequence rejected on stream endpoint.
	req = httptest.NewRequest(http.MethodPut, "/v1/cardkit/cards/cid_1/elements/live_body/content", strings.NewReader(`{"content":"hi","sequence":0}`))
	req.Header.Set("x-pilot-token", "secret")
	rec = httptest.NewRecorder()
	srv.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}

func TestCardKitEndpointsForwardAndMapErrors(t *testing.T) {
	var seen []string
	srv, _ := newCardKitTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/open-apis/auth/v3/tenant_access_token/internal":
			_, _ = w.Write([]byte(`{"code":0,"tenant_access_token":"tok_1","expire":7200}`))
		case r.Method == http.MethodPost && r.URL.Path == "/open-apis/cardkit/v1/cards":
			seen = append(seen, "create")
			_, _ = w.Write([]byte(`{"code":0,"msg":"ok","data":{"card_id":"cid_42"}}`))
		case r.Method == http.MethodPut && r.URL.Path == "/open-apis/cardkit/v1/cards/cid_42/elements/live_body/content":
			seen = append(seen, "stream")
			raw, _ := io.ReadAll(r.Body)
			if !strings.Contains(string(raw), `"sequence":2`) {
				t.Errorf("stream body missing sequence: %s", string(raw))
			}
			_, _ = w.Write([]byte(`{"code":0,"msg":"ok"}`))
		case r.Method == http.MethodPut && r.URL.Path == "/open-apis/cardkit/v1/cards/cid_42":
			seen = append(seen, "update")
			_, _ = w.Write([]byte(`{"code":0,"msg":"ok"}`))
		case r.Method == http.MethodPatch && r.URL.Path == "/open-apis/cardkit/v1/cards/cid_42/settings":
			seen = append(seen, "settings")
			_, _ = w.Write([]byte(`{"code":99991672,"msg":"no permission"}`))
		default:
			t.Errorf("unexpected upstream request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}, "tok")

	do := func(method, path string, body map[string]any) *httptest.ResponseRecorder {
		raw, _ := json.Marshal(body)
		req := httptest.NewRequest(method, path, bytes.NewReader(raw))
		req.Header.Set("x-pilot-token", "tok")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec
	}

	rec := do(http.MethodPost, "/v1/cardkit/cards", map[string]any{"cardJson": `{"schema":"2.0"}`})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"cardId":"cid_42"`) {
		t.Fatalf("create failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec = do(http.MethodPut, "/v1/cardkit/cards/cid_42/elements/live_body/content", map[string]any{"content": "hello", "sequence": 2}); rec.Code != http.StatusOK {
		t.Fatalf("stream failed: %d %s", rec.Code, rec.Body.String())
	}
	if rec = do(http.MethodPut, "/v1/cardkit/cards/cid_42", map[string]any{"cardJson": `{"schema":"2.0"}`, "sequence": 3}); rec.Code != http.StatusOK {
		t.Fatalf("update failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = do(http.MethodPatch, "/v1/cardkit/cards/cid_42/settings", map[string]any{"settingsJson": `{"streaming_mode":false}`, "sequence": 4})
	if rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), "99991672") {
		t.Fatalf("expected mapped 99991672 error, got %d %s", rec.Code, rec.Body.String())
	}
	if got := strings.Join(seen, ","); got != "create,stream,update,settings" {
		t.Fatalf("seen = %q, want create,stream,update,settings", got)
	}
}
