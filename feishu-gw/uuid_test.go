package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	lark "github.com/larksuite/oapi-sdk-go/v3"
)

func TestCreateAndReplyForwardUUID(t *testing.T) {
	var mu sync.Mutex
	var bodies = map[string]string{}
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "tenant_access_token") {
			_, _ = w.Write([]byte(`{"code":0,"tenant_access_token":"t","expire":7200}`))
			return
		}
		raw, _ := io.ReadAll(r.Body)
		mu.Lock()
		bodies[r.Method+" "+r.URL.Path] = string(raw)
		mu.Unlock()
		_, _ = w.Write([]byte(`{"code":0,"data":{"message_id":"om_1"}}`))
	}))
	defer fake.Close()

	build := func() *lark.Client {
		return lark.NewClient("cli_x", "secret", lark.WithOpenBaseUrl(fake.URL), lark.WithEnableTokenCache(false))
	}
	state := &stats{started: time.Now()}
	srv := newServer(config{token: "secret"}, build, state, quiet(t))

	for _, tc := range []struct {
		path, body, uuid string
	}{
		{"/v1/message", `{"chatId":"oc_1","msgType":"text","content":"{}","uuid":"u-create"}`, "u-create"},
		{"/v1/reply", `{"messageId":"om_1","msgType":"text","content":"{}","uuid":"u-reply"}`, "u-reply"},
	} {
		req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
		req.Header.Set("x-pilot-token", "secret")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s status = %d body=%s", tc.path, rec.Code, rec.Body.String())
		}
		mu.Lock()
		found := ""
		for k, v := range bodies {
			if strings.Contains(v, tc.uuid) {
				found = k
			}
		}
		mu.Unlock()
		if found == "" {
			t.Fatalf("%s did not forward uuid %q; captured=%v", tc.path, tc.uuid, bodies)
		}
	}
	var reqBody string
	mu.Lock()
	for k, v := range bodies {
		if strings.Contains(k, "/open-apis/im/v1/messages") {
			var m map[string]any
			if err := json.Unmarshal([]byte(v), &m); err == nil && m["uuid"] != nil {
				reqBody = v
			}
		}
	}
	mu.Unlock()
	if reqBody == "" {
		t.Fatalf("captured Lark payloads had no uuid: %v", bodies)
	}
}
