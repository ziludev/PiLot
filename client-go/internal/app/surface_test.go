package app

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

// surfaceBridge is a bridge that answers surface writes and records them, so a
// test can see both what the rail did on its own and what it told the bridge.
type surfaceBridge struct {
	srv    *httptest.Server
	writes chan map[string]any
	status int
}

func newSurfaceBridge(t *testing.T) *surfaceBridge {
	t.Helper()
	b := &surfaceBridge{writes: make(chan map[string]any, 8), status: http.StatusOK}
	b.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/surface-meta" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		body, _ := io.ReadAll(r.Body)
		var patch map[string]any
		_ = json.Unmarshal(body, &patch)
		b.writes <- patch
		w.WriteHeader(b.status)
		_, _ = w.Write([]byte(`{}`))
	}))
	t.Cleanup(b.srv.Close)
	return b
}

// take waits for the one write the test expects.
func (b *surfaceBridge) take(t *testing.T) map[string]any {
	t.Helper()
	select {
	case patch := <-b.writes:
		return patch
	case <-time.After(2 * time.Second):
		t.Fatal("the rail never told the bridge")
		return nil
	}
}

// railApp is a two-chat rail over the test bridge.
func railApp(t *testing.T, baseURL string) *App {
	t.Helper()
	a := newApp(Config{BaseURL: baseURL})
	// The clock is the wall's, not a pinned date: View() reads time.Now() every
	// frame, so a fixture dated in the past goes a week stale the moment it is
	// drawn — and the rail files a week-old chat away by itself.
	a.workspace.now = time.Now()
	a.setSurfaces([]protocol.Surface{
		{ConversationID: 12, Kind: "feishu", Title: "sky"},
		{ConversationID: 11, Kind: "client", Title: "why is the sky blue"},
	})
	a.workspace.vm.tails[12] = a.workspace.now.Add(-2 * time.Minute)
	a.workspace.vm.tails[11] = a.workspace.now.Add(-3 * time.Minute)
	a.workspace.active = 12
	return a
}

// openRailSections unfolds the two shelves railApp's chats land in. A folded
// section draws its heading and no rows (sectionClosed keeps only the active and
// pinned ones open by default), so a test that clicks a row — or its ⋯ — has to
// open what it put on screen first.
func openRailSections(a *App) *App {
	a.prefs.Sections = map[string]bool{"direct": true, "other": true}
	a.invalidate()
	return a
}

// TestRailMenuArchive proves the whole path of the row menu: the ⋯ opens a menu
// with its three verbs, and Archive patches the mirror before the bridge answers,
// so the row has already left the sections by the time the frame is drawn.
func TestRailMenuArchive(t *testing.T) {
	i18n.Set(i18n.EN)
	bridge := newSurfaceBridge(t)
	a := openRailSections(railApp(t, bridge.srv.URL))

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	// The ⋯ is the row's, shown under the pointer: hover it first, as a
	// hand does, so the frame that follows draws the entry point.
	if err := tt.Hover("⋯"); err != nil {
		t.Fatalf("no ⋯ to hover: %v", err)
	}
	frame(a, tt)
	if err := tt.Click("⋯"); err != nil {
		t.Fatalf("the row menu has no entry point: %v", err)
	}
	frame(a, tt)
	// The window draws its menus, so the items are elements: the three verbs
	// are what the row's ⋯ offers.
	for _, item := range []string{"Pin to top", "Rename", "Archive"} {
		if !tt.HasText(item) {
			t.Fatalf("the row menu has no %q; drew %v", item, tt.Texts())
		}
	}
	writePNG(t, "/tmp/clientv2-menu.png", tt.Image())
	if err := tt.Click("Archive"); err != nil {
		t.Fatalf("choose archive: %v", err)
	}

	// A menu choice only queues an event; the frame after it applies the patch.
	frame(a, tt)
	frame(a, tt)
	for _, s := range a.surfaceSnapshot() {
		if s.ConversationID == 12 && !s.Archived {
			t.Fatalf("surface = %+v, want 12 archived", s)
		}
	}

	patch := bridge.take(t)
	if patch["conversationId"] != float64(12) || patch["archived"] != true {
		t.Fatalf("wrote %v, want conversation 12 archived", patch)
	}
	if _, ok := patch["title"]; ok {
		t.Fatalf("wrote %v, want no title in an archive", patch)
	}

	// And the rail moved it: it left the sections for the shelf, which is open
	// because the chat on screen is the one that was just filed away.
	rows := a.railRows()
	shelf := -1
	for i, row := range rows {
		if row.kind == railGroup && row.section == sectionArchived {
			shelf = i
			if row.count != 1 || !row.open {
				t.Fatalf("shelf = %+v, want the one chat it holds, open", row)
			}
		}
		if row.kind == railChat && row.conv.ConversationID == 12 && i < shelf {
			t.Fatalf("archived chat still in the sections: %+v", rows)
		}
	}
	if shelf < 0 {
		t.Fatalf("rail = %+v, want an archived shelf", rows)
	}

	// The shelf's menu is the way back: the same item, the other way round. The
	// pointer is parked off the list first: the click that archived 12 left it
	// over the row that moved up into 12's place, and two rows showing a ⋯ make
	// "the ⋯" ambiguous.
	tt.MoveTo(ui.Point{X: 900, Y: 700})
	frame(a, tt)
	// The ⋯ is the row's, shown under the pointer: hover it first, as a
	// hand does, so the frame that follows draws the entry point.
	if err := tt.Hover("⋯"); err != nil {
		t.Fatalf("no ⋯ to hover: %v", err)
	}
	frame(a, tt)
	if err := tt.Click("⋯"); err != nil {
		t.Fatalf("open the archived chat's menu: %v", err)
	}
	frame(a, tt)
	if !tt.HasText("Unarchive") {
		t.Fatalf("an archived chat offers no Unarchive; drew %v", tt.Texts())
	}
	if err := tt.Click("Unarchive"); err != nil {
		t.Fatalf("choose unarchive: %v", err)
	}
	frame(a, tt)
	frame(a, tt)
	if patch := bridge.take(t); patch["archived"] != false {
		t.Fatalf("wrote %v, want the chat brought back", patch)
	}
	for _, s := range a.surfaceSnapshot() {
		if s.ConversationID == 12 && s.Archived {
			t.Fatalf("surface = %+v, want 12 back in the rail", s)
		}
	}
}

// TestRenameWritesTitle proves a rename lands on the mirror in the same frame
// it is confirmed, rather than waiting for the next snapshot.
func TestRenameWritesTitle(t *testing.T) {
	i18n.Set(i18n.EN)
	bridge := newSurfaceBridge(t)
	a := railApp(t, bridge.srv.URL)

	a.openRename(12)
	if !(a.panels.modal == modalRename) || a.panels.rename.conv != 12 || a.panels.rename.text != "sky" {
		t.Fatalf("dialog = %+v, want it seeded with the title", a.panels.rename)
	}
	a.panels.rename.text = "  the sky, renamed  "
	a.commitRename()

	if a.panels.modal == modalRename {
		t.Fatal("the dialog stayed open after saving")
	}
	if title := a.chatTitle(12); title != "the sky, renamed" {
		t.Fatalf("title = %q, want it renamed in the mirror", title)
	}

	patch := bridge.take(t)
	if patch["conversationId"] != float64(12) || patch["title"] != "the sky, renamed" {
		t.Fatalf("wrote %v, want the trimmed title", patch)
	}
	if _, ok := patch["archived"]; ok {
		t.Fatalf("wrote %v, want no archive in a rename", patch)
	}
}

// TestSurfaceWriteFailureUndoes: a bridge that refuses the write leaves the row
// as it was, so the rail never shows a change the bridge does not have.
func TestSurfaceWriteFailureUndoes(t *testing.T) {
	i18n.Set(i18n.EN)
	bridge := newSurfaceBridge(t)
	bridge.status = http.StatusBadRequest
	a := railApp(t, bridge.srv.URL)

	a.openRename(12)
	a.panels.rename.text = "gone in a moment"
	a.commitRename()
	if title := a.chatTitle(12); title != "gone in a moment" {
		t.Fatalf("title = %q, want the patch applied at once", title)
	}
	bridge.take(t)

	// The refusal comes back as an event; draining is what a frame would do.
	deadline := time.Now().Add(2 * time.Second)
	for {
		a.drain()
		if title := a.chatTitle(12); title == "sky" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("title = %q, want the refusal undone", a.chatTitle(12))
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestSearchReplyForTheOldQueryIsDropped: typing on retires the reply in flight,
// so the hit list never shows one query's answers under another's text.
func TestSearchReplyForTheOldQueryIsDropped(t *testing.T) {
	i18n.Set(i18n.EN)
	a := railApp(t, "")
	hits := []protocol.SearchHit{{ConversationID: 12, EntryID: 4, Snippet: "deploy at six"}}

	a.workspace.filter = "deploy"
	a.watchSearch()
	a.applySearch(a.panels.search.seq, "deploy", hits)
	if rows := a.searchRows(); len(rows) != 2 || rows[0].kind != railGroup {
		t.Fatalf("rows = %+v, want the header and the hit", rows)
	}

	// The user types on: the hits go, and the late reply for "deploy" is not
	// taken for an answer to "deploy n".
	a.workspace.filter = "deploy n"
	a.watchSearch()
	if rows := a.searchRows(); rows != nil {
		t.Fatalf("rows = %+v, want the retired hits gone", rows)
	}
	a.applySearch(a.panels.search.seq-1, "deploy", hits)
	if rows := a.searchRows(); rows != nil {
		t.Fatalf("rows = %+v, want the late reply dropped", rows)
	}

	// Back under two characters the block goes away with the hits.
	a.workspace.filter = "d"
	a.watchSearch()
	if a.panels.search.hits != nil || a.panels.search.query != "" {
		t.Fatalf("search = %+v, want it cleared under two characters", a.panels.search)
	}
}

// TestRenameThroughTheMenu walks the dialog the way a person does: the ⋯, the
// item, the box (which takes the keyboard as it opens), Save.
func TestRenameThroughTheMenu(t *testing.T) {
	i18n.Set(i18n.EN)
	bridge := newSurfaceBridge(t)
	a := openRailSections(railApp(t, bridge.srv.URL))

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	// The ⋯ is the row's, shown under the pointer: hover it first, as a
	// hand does, so the frame that follows draws the entry point.
	if err := tt.Hover("⋯"); err != nil {
		t.Fatalf("no ⋯ to hover: %v", err)
	}
	frame(a, tt)
	if err := tt.Click("⋯"); err != nil {
		t.Fatalf("open the row menu: %v", err)
	}
	frame(a, tt)
	if err := tt.Click("Rename"); err != nil {
		t.Fatalf("choose rename: %v", err)
	}
	frame(a, tt)
	frame(a, tt)
	if !(a.panels.modal == modalRename) || a.panels.rename.conv != 12 || a.panels.rename.text != "sky" {
		t.Fatalf("dialog = %+v, want it open on chat 12 with its title", a.panels.rename)
	}

	tt.Type("!")
	frame(a, tt)
	if a.panels.rename.text != "sky!" {
		t.Fatalf("text = %q, want the typed name", a.panels.rename.text)
	}
	if err := tt.Click("Save"); err != nil {
		t.Fatalf("press save: %v", err)
	}
	frame(a, tt)
	frame(a, tt)

	if a.panels.modal == modalRename {
		t.Fatal("the dialog stayed open after saving")
	}
	if title := a.chatTitle(12); title != "sky!" {
		t.Fatalf("title = %q, want it renamed in the same frame", title)
	}
	if patch := bridge.take(t); patch["title"] != "sky!" || patch["conversationId"] != float64(12) {
		t.Fatalf("wrote %v, want the new title", patch)
	}
}

// countText is how many text nodes say exactly this.
func countText(texts []string, s string) int {
	n := 0
	for _, text := range texts {
		if text == s {
			n++
		}
	}
	return n
}

// TestRailMenuFollowsThePointer: the ⋯ belongs to the chat on screen and to the
// row under the pointer, not to the whole list — a rail of dots is noise.
func TestRailMenuFollowsThePointer(t *testing.T) {
	i18n.Set(i18n.EN)
	a := openRailSections(railApp(t, ""))
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if got := countText(tt.Texts(), "⋯"); got != 1 {
		t.Fatalf("⋯ count = %d, want only the chat on screen's", got)
	}

	where, ok := tt.Find("why is the sky blue")
	if !ok {
		t.Fatal("the other chat is not on the rail")
	}
	tt.MoveTo(ui.Point{X: where.X + where.W/2, Y: where.Y + where.H/2})
	frame(a, tt)
	if got := countText(tt.Texts(), "⋯"); got != 2 {
		t.Fatalf("⋯ count = %d, want one more for the row under the pointer", got)
	}

	tt.MoveTo(ui.Point{X: 600, Y: 600}) // off the rail, over the conversation
	frame(a, tt)
	if got := countText(tt.Texts(), "⋯"); got != 1 {
		t.Fatalf("⋯ count = %d, want the pointer's one gone", got)
	}
}

// TestSearchHitOpensItsChat: a hit is a way back into a chat, not just a line of
// text — pressing it is the same as pressing the chat in the rail.
func TestSearchHitOpensItsChat(t *testing.T) {
	i18n.Set(i18n.EN)
	a := railApp(t, "")
	a.workspace.active = 11
	a.workspace.filter = "deploy"
	a.panels.search.query = "deploy"
	a.panels.search.hits = []protocol.SearchHit{{ConversationID: 12, EntryID: 4, Snippet: "deploy at six"}}

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	if err := tt.Click("deploy at six"); err != nil {
		t.Fatalf("press the hit: %v", err)
	}
	frame(a, tt)
	if a.workspace.active != 12 {
		t.Fatalf("active = %d, want the hit's chat", a.workspace.active)
	}
}
