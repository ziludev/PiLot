package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/theme"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

const modelCatalog = `{"models":[
 {"provider":"anthropic","providerName":"Anthropic","id":"claude-sonnet-4.5","name":"Claude Sonnet 4.5","contextWindow":200000,"cost":{"input":3,"output":15},"thinkingLevels":["off","low","high"]},
 {"provider":"anthropic","providerName":"Anthropic","id":"claude-haiku-4.5","name":"Claude Haiku 4.5","contextWindow":200000,"cost":{"input":0.8,"output":4}},
 {"provider":"google","providerName":"Google","id":"gemini-2.5-pro","name":"Gemini 2.5 Pro","contextWindow":1000000,"cost":{"input":1.25,"output":10}},
 {"provider":"deepseek","providerName":"DeepSeek","id":"deepseek-chat","name":"DeepSeek Chat","contextWindow":64000,"cost":{"input":0.27,"output":1.1}}
 ],"default":{"provider":"anthropic","providerName":"Anthropic","id":"claude-sonnet-4.5"}}`

// modelBridge serves the catalog and records the writes that point a chat at
// a model. status decides whether the write lands.
type modelBridge struct {
	srv    *httptest.Server
	writes chan map[string]any
	status int

	mu       sync.Mutex
	provider string
	modelID  string
	thinking string
}

func newModelBridge(t *testing.T) *modelBridge {
	t.Helper()
	b := &modelBridge{writes: make(chan map[string]any, 8), status: http.StatusOK, provider: "anthropic", modelID: "claude-sonnet-4.5"}
	b.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/models":
			_, _ = w.Write([]byte(modelCatalog))
		case "/api/model":
			body, _ := io.ReadAll(r.Body)
			var write map[string]any
			_ = json.Unmarshal(body, &write)
			if b.status == http.StatusOK {
				b.mu.Lock()
				if provider, ok := write["provider"].(string); ok {
					b.provider = provider
				}
				if modelID, ok := write["modelId"].(string); ok {
					b.modelID = modelID
				}
				b.thinking, _ = write["thinkingLevel"].(string)
				b.mu.Unlock()
			}
			b.writes <- write
			w.WriteHeader(b.status)
			_, _ = w.Write([]byte(`{}`))
		case "/api/conversation":
			b.mu.Lock()
			body := map[string]any{
				"conversationId": 12,
				"entries":        []any{},
				"model": map[string]any{
					"provider": b.provider,
					"modelId":  b.modelID,
				},
			}
			if b.thinking != "" {
				body["thinkingLevel"] = b.thinking
			}
			b.mu.Unlock()
			_ = json.NewEncoder(w).Encode(body)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(b.srv.Close)
	return b
}

func (b *modelBridge) take(t *testing.T) map[string]any {
	t.Helper()
	select {
	case write := <-b.writes:
		return write
	case <-time.After(2 * time.Second):
		t.Fatal("the client never told the bridge about the model")
		return nil
	}
}

// tuckedPrefs keeps a test's model choices out of the real window's file.
func tuckedPrefs(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	saved := prefsPath
	prefsPath = func() string { return filepath.Join(dir, "window.json") }
	t.Cleanup(func() { prefsPath = saved })
}

// pickerApp is one chat on a model, with the catalog already in hand.
func pickerApp(t *testing.T, b *modelBridge) *App {
	t.Helper()
	tuckedPrefs(t)
	a := railApp(t, b.srv.URL)
	a.setModelRef(&protocol.ModelRef{Provider: "anthropic", ModelID: "claude-sonnet-4.5"})
	a.panels.pick.catalog = catalogOf(t)
	a.panels.pick.fetched = true
	return a
}

func catalogOf(t *testing.T) []protocol.ModelEntry {
	t.Helper()
	var list protocol.Models
	if err := json.Unmarshal([]byte(modelCatalog), &list); err != nil {
		t.Fatal(err)
	}
	return list.Models
}

func TestModelMatches(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	a := pickerApp(t, b)

	// Nothing typed: the chat's own model leads, the rest keep the catalog order.
	got := a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent)
	if len(got) != 4 || got[0].ID != "claude-sonnet-4.5" || got[1].ID != "claude-haiku-4.5" {
		t.Fatalf("unfiltered = %v", ids(got))
	}
	// The current model is first even when it is last in the catalog.
	a.setModelRef(&protocol.ModelRef{Provider: "deepseek", ModelID: "deepseek-chat"})
	if got := a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent); got[0].ID != "deepseek-chat" {
		t.Fatalf("current model not first: %v", ids(got))
	}
	// The filter reads the name, the id and the provider.
	a.panels.pick.filter = "gem"
	if got := a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent); len(got) != 1 || got[0].ID != "gemini-2.5-pro" {
		t.Fatalf("filter gem = %v", ids(got))
	}
	a.panels.pick.filter = "ANTHROPIC"
	if got := a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent); len(got) != 2 {
		t.Fatalf("filter is case-insensitive: %v", ids(got))
	}
	a.panels.pick.filter = "nothing here"
	if got := a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent); len(got) != 0 {
		t.Fatalf("filter that matches nothing = %v", ids(got))
	}
}

func ids(entries []protocol.ModelEntry) []string {
	out := make([]string, len(entries))
	for i, e := range entries {
		out[i] = e.ID
	}
	return out
}

// TestModelChipOpensAndPicks proves the path a mouse takes: the chip opens the
// panel, a click on a row points the chat at that model and closes it.
func TestModelChipOpensAndPicks(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	a := pickerApp(t, b)
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)

	if err := tt.Click("Claude Sonnet 4.5"); err != nil {
		t.Fatalf("chip: %v", err)
	}
	frame(a, tt)
	if !(a.panels.modal == modalModelPick) {
		t.Fatal("chip did not open the panel")
	}
	// Providers start folded except the one the chat is on, so a model from
	// another provider is two clicks: the provider, then the model.
	if err := tt.Click("Google"); err != nil {
		t.Fatalf("provider heading: %v", err)
	}
	frame(a, tt)
	if err := tt.Click("Gemini 2.5 Pro"); err != nil {
		t.Fatalf("row: %v", err)
	}
	frame(a, tt)
	if a.panels.modal == modalModelPick {
		t.Error("panel stayed open after a pick")
	}
	if a.modelRef().ModelID != "gemini-2.5-pro" {
		t.Errorf("model = %v", a.modelRef())
	}
	write := b.take(t)
	if write["conversationId"] != float64(12) || write["modelId"] != "gemini-2.5-pro" ||
		write["provider"] != "google" {
		t.Errorf("write = %v", write)
	}
	if _, ok := write["thinkingLevel"]; ok {
		t.Errorf("a model with no levels was sent one: %v", write)
	}
}

// TestModelKeyboardPicks is the other path: the filter takes the keyboard, the
// arrows walk it, Enter chooses the highlighted row.
func TestModelKeyboardPicks(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	a := pickerApp(t, b)
	tt := ui.NewTester(a.View, 1180, 820)
	a.openModelPicker()
	frame(a, tt)

	a.panels.pick.filter = "claude"
	frame(a, tt)
	if a.panels.pick.sel != 0 {
		t.Fatalf("a new filter starts at the top, sel = %d", a.panels.pick.sel)
	}
	a.modelKey(ui.TextKey{Key: ui.KeyDown})
	if a.panels.pick.sel != 1 {
		t.Fatalf("down did not move the selection: %d", a.panels.pick.sel)
	}
	// The list ends where it began.
	a.modelKey(ui.TextKey{Key: ui.KeyDown})
	if a.panels.pick.sel != 0 {
		t.Fatalf("down past the end did not wrap: %d", a.panels.pick.sel)
	}
	a.modelKey(ui.TextKey{Key: ui.KeyDown})
	if !a.modelKey(ui.TextKey{Key: ui.KeyEnter}) {
		t.Fatal("Enter was not taken by the panel")
	}
	if write := b.take(t); write["modelId"] != "claude-haiku-4.5" {
		t.Errorf("Enter chose %v", write)
	}
	a.openModelPicker()
	a.modelKey(ui.TextKey{Key: ui.KeyEscape})
	if a.panels.modal == modalModelPick {
		t.Error("Escape left the panel open")
	}
}

// TestModelLevelChips changes the level of the chat's own model, which is the
// only other thing the panel does. A level is one of a handful of named steps,
// so each is a chip: clicking the middle one lands on the middle level.
func TestModelLevelChips(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	a := pickerApp(t, b)
	a.openModal(modalModelPick)
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)

	// Nothing has been chosen in this chat, so the chips start at the bottom
	// stop, which is also what the bridge does with no level set.
	if _, ok := tt.Find("off"); !ok {
		t.Fatalf("no level chip; drew %v", tt.Texts())
	}
	low, ok := tt.Find("low")
	if !ok {
		t.Fatalf("no middle chip; drew %v", tt.Texts())
	}
	tt.ClickAt(ui.Point{X: low.X + low.W/2, Y: low.Y + low.H/2})
	frame(a, tt)
	if a.thinkingLevel() != "low" {
		t.Fatalf("thinking = %q, want the middle stop", a.thinkingLevel())
	}
	write := b.take(t)
	if write["modelId"] != "claude-sonnet-4.5" || write["thinkingLevel"] != "low" {
		t.Errorf("write = %v", write)
	}
}

// TestModelSwapDropsTheLevel: a level belongs to the model that takes it, so
// moving to one without levels must not carry "high" along.
func TestModelSwapDropsTheLevel(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	a := pickerApp(t, b)
	a.setThinking("high")
	a.chooseModel(protocol.ModelEntry{Provider: "deepseek", ID: "deepseek-chat"})
	if a.thinkingLevel() != "" {
		t.Errorf("level survived the swap: %q", a.thinkingLevel())
	}
	if write := b.take(t); write["thinkingLevel"] != nil {
		t.Errorf("write carried a level: %v", write)
	}
}

// TestModelFailureReloads: a bridge that refuses the write leaves the chip
// showing a model the chat is not on, so the chat is asked again.
func TestModelFailureReloads(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	b.status = http.StatusInternalServerError
	a := pickerApp(t, b)
	a.chooseModel(protocol.ModelEntry{Provider: "google", ID: "gemini-2.5-pro"})
	b.take(t)
	waitFor(t, func() bool {
		a.drain()
		return a.modelRef() != nil && a.modelRef().ModelID == "claude-sonnet-4.5"
	})
}

// TestModelRecentsLeadThePanel: the catalog's own order starts with whichever
// provider sorts first, which is nobody's question. What the person picked last
// is the better first guess, and it survives in prefs.
func TestModelRecentsLeadThePanel(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	a := pickerApp(t, b)
	a.openModelPicker()
	a.panels.pick.filter = "gemini"
	a.chooseModel(a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent)[0])
	waitFor(t, func() bool { return a.modelRef() != nil && a.modelRef().ModelID == "gemini-2.5-pro" })

	a.openModelPicker()
	got := ids(a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent))
	if got[0] != "gemini-2.5-pro" {
		t.Fatalf("current model first: %v", got)
	}
	// The model just picked is remembered even when another chat opens the panel.
	a.setModelRef(&protocol.ModelRef{Provider: "deepseek", ModelID: "deepseek-chat"})
	got = ids(a.panels.pick.matches(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent))
	if got[0] != "deepseek-chat" || got[1] != "gemini-2.5-pro" {
		t.Fatalf("recent model second, behind the current one: %v", got)
	}
	if _, err := os.Stat(prefsPath()); err != nil {
		t.Fatalf("prefs: %v", err)
	}
	data, err := os.ReadFile(prefsPath())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), "google/gemini-2.5-pro") {
		t.Fatalf("prefs = %s", data)
	}
}

// TestModelGroupsFoldByProvider: the panel is a folded list of providers, so a
// model from one that is not the chat's own is behind its heading — and the
// heading folds again when asked.
func TestModelGroupsFoldByProvider(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	a := pickerApp(t, b)
	a.openModelPicker()
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)

	if tt.HasText("Gemini 2.5 Pro") {
		t.Fatalf("a folded provider drew its models; texts = %v", tt.Texts())
	}
	if !tt.HasText("Google") {
		t.Fatalf("no heading for the folded provider; texts = %v", tt.Texts())
	}
	if err := tt.Click("Google"); err != nil {
		t.Fatalf("heading: %v", err)
	}
	frame(a, tt)
	if !tt.HasText("Gemini 2.5 Pro") {
		t.Fatalf("unfolding did not show the model; texts = %v", tt.Texts())
	}
	if err := tt.Click("Google"); err != nil {
		t.Fatalf("heading again: %v", err)
	}
	frame(a, tt)
	if tt.HasText("Gemini 2.5 Pro") {
		t.Fatalf("folding back did not hide the model; texts = %v", tt.Texts())
	}
}

// TestModelPickerClickAwayCloses is why the picker is a dialog: it used to hang
// above the composer, where the only ways out were Escape and picking a row —
// open it by accident and you had to guess.
func TestModelPickerClickAwayCloses(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	a := pickerApp(t, b)
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)

	if err := tt.Click("Claude Sonnet 4.5"); err != nil {
		t.Fatalf("chip: %v", err)
	}
	frame(a, tt)
	if !(a.panels.modal == modalModelPick) {
		t.Fatal("chip did not open the picker")
	}
	// Anywhere else will do: the backdrop covers the window.
	tt.ClickAt(ui.Point{X: 940, Y: 300})
	frame(a, tt)
	if a.panels.modal == modalModelPick {
		t.Error("a click outside the picker left it open")
	}
	if a.modelRef().ModelID != "claude-sonnet-4.5" {
		t.Errorf("a dismissed picker changed the model: %v", a.modelRef())
	}
}

// TestModelPickerKeepsThePriceInsideThePanel: the catalog's prices carry six
// decimals and one provider's name is long, so a row is as full as it ever
// gets. The name gives way with an ellipsis; the price keeps every character,
// since the price is half of what the row is chosen by.
func TestModelPickerKeepsThePriceInsideThePanel(t *testing.T) {
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	a.setModelRef(&protocol.ModelRef{Provider: "magpie", ModelID: "glm-5.3"})
	a.openModal(modalModelPick)
	a.panels.pick.fetched = true
	a.panels.pick.catalog = []protocol.ModelEntry{
		{Provider: "magpie", ProviderName: "Magpie (local proxy)", ID: "deepseek-v4.1-flash", Name: "DeepSeek-V4.1-Flash",
			ContextWindow: 1048000, Cost: protocol.ModelCost{Input: 0.15, Output: 0.42}},
		{Provider: "magpie", ProviderName: "Magpie (local proxy)", ID: "glm-5.3", Name: "难题给强模型，简单的给便宜模型",
			ContextWindow: 1000000, Cost: protocol.ModelCost{Input: 1.19516, Output: 0.418306}},
		{Provider: "magpie", ProviderName: "Magpie (local proxy)", ID: "glm-5.3-flashx", Name: "GLM-5.3-FlashX",
			ContextWindow: 1000000, Cost: protocol.ModelCost{Input: 0.29879, Output: 0.1}},
	}
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	// The dialog is 380 wide and centered; 12 of padding on each side.
	const innerRight float32 = 1180/2 + 380/2 - 12
	for i := range a.panels.pick.catalog {
		entry := a.panels.pick.catalog[i]
		meta := modelMeta(entry, false)
		rect, ok := tt.Find(meta)
		if !ok {
			t.Fatalf("%q is not on screen whole; texts = %v", meta, tt.Texts())
		}
		if want := naturalWidth(t, meta); rect.W < want-0.5 {
			t.Fatalf("%q was squeezed to %.1f of %.1f: the row ran out of room", meta, rect.W, want)
		}
		if right := rect.X + rect.W; right > innerRight+0.5 {
			t.Fatalf("%q ends at %.1f, past the panel's %.1f", meta, right, innerRight)
		}
	}
	// A filtered list has no headings, so each row names its provider, and the
	// row is now too full for every name: the longest gives way, whole prices
	// still fit.
	a.panels.pick.filter = "magpie"
	frame(a, tt)
	for i := range a.panels.pick.catalog {
		entry := a.panels.pick.catalog[i]
		meta := modelMeta(entry, true)
		rect, ok := tt.Find(meta)
		if !ok {
			t.Fatalf("%q is not on screen whole when filtered; texts = %v", meta, tt.Texts())
		}
		if want := naturalWidth(t, meta); rect.W < want-0.5 {
			t.Fatalf("%q was squeezed to %.1f of %.1f", meta, rect.W, want)
		}
	}
	longest := a.panels.pick.catalog[1].Name
	if rect, ok := tt.Find(longest); ok && rect.W >= naturalWidth(t, longest)-0.5 {
		t.Fatalf("the name %q kept %.1f and pushed the price out instead", longest, rect.W)
	}
}

// naturalWidth measures what a string takes when nothing squeezes it: a row
// sizes a text child to its content.
func naturalWidth(t *testing.T, text string) float32 {
	t.Helper()
	tt := ui.NewTester(func() {
		ui.Row().Style(style.Width(style.Fill), style.Height(30)).Children(func() {
			ui.Text(text).Style(style.FontSize(theme.TextMicro), style.SingleLine(true))
		})
	}, 1200, 60)
	tt.Frame()
	rect, ok := tt.Find(text)
	if !ok {
		t.Fatalf("%q did not draw on its own", text)
	}
	return rect.W
}

// TestModelPickerOrdersMagpieRoutingGroupsFirst: Magpie's explicit group/* routing
// groups are first-class choices, so they lead the magpie group with their
// relative order kept stable while concrete models follow.
func TestModelPickerOrdersMagpieRoutingGroupsFirst(t *testing.T) {
	i18n.Set(i18n.EN)
	b := newModelBridge(t)
	a := pickerApp(t, b)
	a.prefs.Recent = nil
	a.setModelRef(&protocol.ModelRef{Provider: "magpie", ModelID: "group/smart-split"})
	a.panels.pick.catalog = []protocol.ModelEntry{
		{Provider: "magpie", ProviderName: "Magpie (local proxy)", ID: "vendor/deepseek-v3", Name: "DeepSeek V3"},
		{Provider: "magpie", ProviderName: "Magpie (local proxy)", ID: "group/smart-split", Name: "Smart Split"},
		{Provider: "magpie", ProviderName: "Magpie (local proxy)", ID: "vendor/glm-5.3", Name: "GLM 5.3"},
		{Provider: "magpie", ProviderName: "Magpie (local proxy)", ID: "group/long-context", Name: "Long Context"},
	}

	var got []string
	for _, row := range a.panels.pick.rows(a.modelRef(), a.workspace.defaultModel, a.prefs.Recent) {
		if row.header {
			continue
		}
		got = append(got, row.entry.ID)
	}
	want := []string{"group/smart-split", "group/long-context", "vendor/deepseek-v3", "vendor/glm-5.3"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("magpie rows = %v, want %v", got, want)
	}
}
