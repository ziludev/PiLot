package app

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/protocol"
)

func TestOpsWorkspaceTabsAndBadge(t *testing.T) {
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	a.workspace.workspace = wsMemory
	a.panels.opsTab = opsMemory
	a.panels.mem.chatID = a.workspace.active
	a.panels.mem.notes[0] = []protocol.Note{{At: time.Now().Format(time.RFC3339), Text: "全局记忆"}}
	a.sync.outbox = &protocol.Outbox{
		Pending: []protocol.OutboxEntry{{ID: "p1", Text: "待投递消息"}},
		Dead:    []protocol.OutboxEntry{{ID: "d1", Text: "失败消息", Reason: "bridge offline", LastError: "timeout"}},
	}

	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	for _, want := range []string{"记忆管理", "用量与账单", "投递队列 (1)", "全局记忆"} {
		if !tt.HasText(want) {
			t.Fatalf("ops memory view missing %q; drew %v", want, tt.Texts())
		}
	}
	if len(a.outboxDead()) != 1 {
		t.Fatalf("dead outbox count = %d, want 1", len(a.outboxDead()))
	}

	a.workspace.now = time.Now()
	a.setOpsTab(opsUsage)
	a.panels.usage.days = []api.UsageDay{{Date: a.workspace.now.Format("2006-01-02"), Cost: 1.25, Tokens: 1200}}
	frame(a, tt)
	for _, want := range []string{"用量日历", "用量与账单", "花费"} {
		if !tt.HasText(want) {
			t.Fatalf("ops usage view missing %q; drew %v", want, tt.Texts())
		}
	}

	a.setOpsTab(opsOutbox)
	frame(a, tt)
	for _, want := range []string{"待投递消息", "失败消息", "bridge offline", "timeout", "全部重试", "丢弃"} {
		if !tt.HasText(want) {
			t.Fatalf("ops outbox view missing %q; drew %v", want, tt.Texts())
		}
	}
}

func TestProjectsModalReplacesDrawer(t *testing.T) {
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	a.api = nil
	a.panels.projects.loaded = true
	a.panels.projects.items = []protocol.Project{{ID: "p1", Name: "demo", Path: "/tmp/demo"}}

	a.toggleProjects()
	if a.panels.modal != modalProjects {
		t.Fatalf("projects button opened modal %v, drawer %v", a.panels.modal, a.panels.drawer)
	}
	if a.panels.drawer != drawerNone {
		t.Fatal("projects modal also opened a legacy drawer")
	}
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	for _, want := range []string{"项目", "demo", "/tmp/demo"} {
		if !tt.HasText(want) {
			t.Fatalf("projects modal missing %q; drew %v", want, tt.Texts())
		}
	}
	if !tt.HasText("项目") {
		t.Fatal("projects modal title missing")
	}

	a.toggleProjects()
	if a.panels.modal != modalNone {
		t.Fatalf("second toggle left modal %v open", a.panels.modal)
	}
}
