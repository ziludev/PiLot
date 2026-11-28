package api

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"testing"

	"pilot/internal/protocol"
)

// The fixtures in contract/fixtures/ are what the bridge promises to send, written
// down once by whoever last changed a payload. Decoding them strictly is the half of
// the contract Go can check alone: a field renamed in src/server.ts arrives here as an
// unknown field, and a field this package stops declaring shows up as a key the round
// trip below cannot produce.
//
// The other half lives in the bridge: tests/contract-shapes.test.ts builds the same
// fixture from the bridge's own builders. Two independent readers of one file.

const fixtureDir = "../../../contract/fixtures"

// opFrame is one socket delta. Its payload belongs to the store's patch protocol, so
// only the envelope is typed here: what matters is that `value` and `ops` still arrive
// under the names this client reads.
type opFrame struct {
	Type string            `json:"type"`
	Ops  []json.RawMessage `json:"ops"`
}

func TestFixturesAreWhatThisClientDecodes(t *testing.T) {
	cases := []struct {
		file string
		zero func() any
	}{
		{"health.json", func() any { return &protocol.Health{} }},
		{"surface.json", func() any { return &protocol.Surface{} }},
		{"project.json", func() any { return &protocol.Project{} }},
		{"worktree.json", func() any { return &protocol.Worktree{} }},
		{"task.json", func() any { return &protocol.Task{} }},
		{"entry.json", func() any { return &protocol.Entry{} }},
		{"ws-value.json", func() any { return &protocol.FrameValue{} }},
		{"ws-ops.json", func() any { return &opFrame{} }},
	}
	for _, testCase := range cases {
		t.Run(testCase.file, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(fixtureDir, testCase.file))
			if err != nil {
				t.Fatalf("read the fixture: %v", err)
			}
			dst := testCase.zero()
			decoder := json.NewDecoder(bytes.NewReader(raw))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(dst); err != nil {
				t.Fatalf("the bridge's %s no longer decodes into this package: %v", testCase.file, err)
			}
			back, err := json.Marshal(dst)
			if err != nil {
				t.Fatalf("marshal %T: %v", dst, err)
			}
			want := keyPaths(t, raw)
			got := keyPaths(t, back)
			missing, extra := difference(want, got), difference(got, want)
			if len(missing) > 0 || len(extra) > 0 {
				t.Fatalf("%s: the fixture and this package disagree\n  fixture only (this package does not declare it): %v\n  struct only (the bridge no longer sends it): %v", testCase.file, missing, extra)
			}
		})
	}
}

// keyPaths lists the object keys a value carries, with array indices folded away: a
// payload may hold three entries or none, and that is not a contract change.
func keyPaths(t *testing.T, raw []byte) []string {
	t.Helper()
	var value any
	if err := json.Unmarshal(raw, &value); err != nil {
		t.Fatalf("unmarshal for key paths: %v", err)
	}
	seen := map[string]struct{}{}
	walkKeys("", value, seen)
	paths := make([]string, 0, len(seen))
	for path := range seen {
		paths = append(paths, path)
	}
	sort.Strings(paths)
	return paths
}

func walkKeys(prefix string, value any, out map[string]struct{}) {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			path := key
			if prefix != "" {
				path = prefix + "." + key
			}
			out[path] = struct{}{}
			walkKeys(path, child, out)
		}
	case []any:
		path := prefix + "[]"
		out[path] = struct{}{}
		for _, child := range typed {
			walkKeys(path, child, out)
		}
	}
}

func difference(left, right []string) []string {
	known := make(map[string]struct{}, len(right))
	for _, item := range right {
		known[item] = struct{}{}
	}
	var only []string
	for _, item := range left {
		if _, ok := known[item]; !ok {
			only = append(only, item)
		}
	}
	return only
}
