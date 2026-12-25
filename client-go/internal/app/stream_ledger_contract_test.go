package app

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"

	"pilot/internal/api"
	"pilot/internal/protocol"
)

type liveExpect struct {
	Busy       bool   `json:"busy"`
	Text       string `json:"text"`
	Thinking   string `json:"thinking"`
	ActiveTool string `json:"activeTool"`
	Hint       string `json:"hint"`
}

type streamLiveCase struct {
	Name string `json:"name"`
	View struct {
		Docs map[string]json.RawMessage `json:"docs"`
	} `json:"view"`
	Expect liveExpect `json:"expect"`
}

type streamSequenceStep struct {
	Kind               string           `json:"kind"`
	Raw                json.RawMessage  `json:"raw"`
	ResetTree          bool             `json:"resetTree"`
	ExpectError        bool             `json:"expectError"`
	ExpectLive         *liveExpect      `json:"expectLive"`
	ExpectEntryIds     []int            `json:"expectEntryIds"`
	ExpectVersionDelta *int             `json:"expectVersionDelta"`
	ExpectRunning      *bool            `json:"expectRunning"`
	Entries            []protocol.Entry `json:"entries"`
	HasMore            bool             `json:"hasMore"`
}

type streamSequenceCase struct {
	Name        string               `json:"name"`
	SeedEntries []protocol.Entry     `json:"seedEntries"`
	Steps       []streamSequenceStep `json:"steps"`
}

func ledgerEntryIDs(entries []protocol.Entry) []int {
	ids := make([]int, 0, len(entries))
	for _, entry := range entries {
		ids = append(ids, entry.ID)
	}
	return ids
}

func assertLiveContract(t *testing.T, a *App, expect liveExpect) {
	t.Helper()
	if got := a.running(); got != expect.Busy {
		t.Fatalf("running = %v, want %v", got, expect.Busy)
	}
	row, ok := a.liveRow()
	if !expect.Busy {
		if ok {
			t.Fatalf("liveRow ok while idle: %+v", row)
		}
		return
	}
	if !ok {
		t.Fatal("liveRow missing while running")
	}
	if row.text != expect.Text {
		t.Fatalf("text = %q, want %q", row.text, expect.Text)
	}
	if row.liveThinking != expect.Thinking {
		t.Fatalf("liveThinking = %q, want %q", row.liveThinking, expect.Thinking)
	}
	if row.liveStep != expect.ActiveTool {
		t.Fatalf("liveStep = %q, want %q", row.liveStep, expect.ActiveTool)
	}
	if row.liveHint != expect.Hint {
		t.Fatalf("liveHint = %q, want %q", row.liveHint, expect.Hint)
	}
}

func TestStreamLiveContractFixture(t *testing.T) {
	raw, err := os.ReadFile("../../../contract/fixtures/stream-live-cases.json")
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var cases []streamLiveCase
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatalf("decode fixture: %v", err)
	}
	if len(cases) < 6 {
		t.Fatalf("fixture has %d cases, want at least 6", len(cases))
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			a := newApp(Config{})
			defer a.Close()
			a.workspace.active = 1
			th := a.thread(1)
			if liveRaw, ok := c.View.Docs["pi.live"]; ok {
				if err := json.Unmarshal(liveRaw, &th.live); err != nil {
					t.Fatalf("decode pi.live: %v", err)
				}
			}
			assertLiveContract(t, a, c.Expect)
		})
	}
}

func TestStreamSequenceContractFixture(t *testing.T) {
	raw, err := os.ReadFile("../../../contract/fixtures/stream-sequence-cases.json")
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var cases []streamSequenceCase
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatalf("decode fixture: %v", err)
	}
	if len(cases) < 5 {
		t.Fatalf("fixture has %d cases, want at least 5", len(cases))
	}
	const convID = 1
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			a := newApp(Config{})
			defer a.Close()
			a.workspace.active = convID
			a.sync.wsLive = true
			th := a.thread(convID)
			th.loaded = true
			// Keep frame-triggered refreshes on their timer so the test never
			// dials the bridge.
			th.pageAt = time.Now()
			for _, entry := range c.SeedEntries {
				th.rev[entry.ID] = fingerprint(entry)
				th.upsert(entry)
			}
			var tree any
			for i, step := range c.Steps {
				t.Run(fmt.Sprintf("step%d", i), func(t *testing.T) {
					before := th.version
					switch step.Kind {
					case "frame":
						if step.ResetTree {
							tree = nil
						}
						frame, next, err := api.ApplyWireFrame(step.Raw, tree)
						if step.ExpectError {
							if err == nil {
								t.Fatal("ApplyWireFrame succeeded, want an error")
							}
							tree = next
							return
						}
						if err != nil {
							t.Fatalf("ApplyWireFrame: %v", err)
						}
						tree = next
						a.applyFrame(&frameResult{convID: convID, frame: frame})
					case "page":
						a.applyPage(&pageResult{convID: convID, entries: step.Entries, hasMore: step.HasMore})
					default:
						t.Fatalf("unknown step kind %q", step.Kind)
					}
					if step.ExpectVersionDelta != nil {
						got := int(th.version - before)
						if got != *step.ExpectVersionDelta {
							t.Fatalf("version delta = %d, want %d", got, *step.ExpectVersionDelta)
						}
					}
					if step.ExpectEntryIds != nil {
						ids := ledgerEntryIDs(th.entries)
						for i := 1; i < len(ids); i++ {
							if ids[i] <= ids[i-1] {
								t.Fatalf("entries not strictly ascending: %v", ids)
							}
						}
						if !slices.Equal(ids, step.ExpectEntryIds) {
							t.Fatalf("entry ids = %v, want %v", ids, step.ExpectEntryIds)
						}
					}
					if step.ExpectRunning != nil {
						if got := a.running(); got != *step.ExpectRunning {
							t.Fatalf("running = %v, want %v", got, *step.ExpectRunning)
						}
					}
					if step.ExpectLive != nil {
						assertLiveContract(t, a, *step.ExpectLive)
					}
				})
			}
		})
	}
}
