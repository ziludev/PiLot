package app

import (
	"fmt"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// opsTabKind is the active tab inside the full-width Memory & Ops workspace.
type opsTabKind int

const (
	opsMemory opsTabKind = iota
	opsUsage
	opsOutbox
)

type opsTabSpec struct {
	tab  opsTabKind
	key  string
	text string
}

// opsWorkspaceView replaces the Phase 1 placeholder with three full-width
// operational surfaces: memory management, usage billing, and the outbox.
func (a *App) opsWorkspaceView(t theme.Tokens) {
	ui.Column().Key("ops-workspace").Style(s.Grow(1), s.Height(s.Fill), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip)).Children(func() {
		a.opsHeader(t)
		ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
		switch a.panels.opsTab {
		case opsUsage:
			a.opsUsageView(t)
		case opsOutbox:
			a.opsOutboxView(t)
		default:
			a.opsMemoryView(t)
		}
	})
}

func (a *App) opsHeader(t theme.Tokens) {
	ui.Row().Key("ops-header").Style(s.Width(s.Fill), s.Height(48), s.Padding(0, gutter), s.Align(s.Center), s.Gap(4)).DragWindow().Children(func() {
		tabs := []opsTabSpec{
			{opsMemory, "memory", i18n.T("opsMemory")},
			{opsUsage, "usage", i18n.T("opsUsage")},
			{opsOutbox, "outbox", i18n.T("opsOutbox")},
		}
		dead := len(a.outboxDead())
		for _, spec := range tabs {
			item := spec
			label := item.text
			if item.tab == opsOutbox && dead > 0 {
				label = fmt.Sprintf("%s (%d)", label, dead)
			}
			btn := ui.ButtonBase().Key("ops-tab-"+item.key).Style(s.Height(26), s.Padding(0, 12), s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
			if a.panels.opsTab == item.tab {
				btn = btn.Style(s.Background(t.Secondary))
			}
			btn.Children(func() {
				color := t.Ink2
				if a.panels.opsTab == item.tab {
					color = t.Ink
				}
				ui.Text(label).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(color), s.MaxLines(1))
			})
			btn.OnClick(func() { a.setOpsTab(item.tab) })
		}
		ui.Spacer()
	})
}

func (a *App) setOpsTab(tab opsTabKind) {
	a.panels.opsTab = tab
	a.loadOpsTab()
	a.invalidate()
}

func (a *App) loadOpsTab() {
	switch a.panels.opsTab {
	case opsUsage:
		a.loadUsage()
	case opsOutbox:
		a.loadOutbox()
	default:
		a.loadMemory()
	}
}

func (a *App) opsMemoryView(t theme.Tokens) {
	ui.Column().Key("ops-memory").Style(s.Grow(1), s.Width(s.Fill), s.Padding(12, 16, 0, 16), s.Gap(0), s.Overflow(s.Clip)).Children(func() {
		if a.panels.mem.suggesting {
			a.memoryHeader(t)
			ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
			a.memoryProposal(t)
		} else {
			a.memoryTabs(t)
			a.memoryAddRow(t)
			a.memoryNotes(t)
		}
		a.memoryFooter(t)
	})
}

func (a *App) opsUsageView(t theme.Tokens) {
	ui.Column().Key("ops-usage").Style(s.Grow(1), s.Width(s.Fill), s.Padding(16, 16), s.Gap(16), s.Overflow(s.Clip)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
			ui.Text(i18n.T("usage")).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
			ui.Spacer()
			start, _ := usageWindow(a.workspace.now)
			ui.Text(start.Format("01-02")+" – "+a.workspace.now.Format("01-02")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
		})
		if a.panels.usage.failed != "" {
			ui.Text(a.panels.usage.failed).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Destructive), s.MaxLines(3))
		}
		if a.panels.usage.days == nil {
			if a.panels.usage.busy {
				ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
			}
			return
		}
		ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
			ui.Column().Style(s.Width(s.Fill), s.Gap(16)).Children(func() {
				a.usageGrid(t)
				a.usageTotals(t)
			})
		})
	})
}

func (a *App) opsOutboxView(t theme.Tokens) {
	ui.Column().Key("ops-outbox").Style(s.Grow(1), s.Width(s.Fill), s.Padding(16, 16), s.Gap(12), s.Overflow(s.Clip)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(8)).Children(func() {
			ui.Text(i18n.T("opsOutbox")).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
			ui.Spacer()
			retry := ui.ButtonBase().Key("outbox-retry").Style(s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Background(t.Warning), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
			retry.Children(func() {
				ui.Text(i18n.T("outboxRetryAll")).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.PrimaryFg), s.MaxLines(1))
			})
			retry.OnClick(a.retryOutbox)
			drop := ui.ButtonBase().Key("outbox-drop").Style(s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Background(t.Surface), s.BorderWidth(1), s.BorderColor(t.Line), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer))
			drop.Children(func() {
				ui.Text(i18n.T("outboxDropAll")).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.Ink2), s.MaxLines(1))
			})
			drop.OnClick(a.dropOutbox)
		})
		if a.sync.outbox == nil {
			ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
			return
		}
		if len(a.sync.outbox.Pending) == 0 && len(a.sync.outbox.Dead) == 0 {
			ui.Text(i18n.T("outboxEmpty")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
			return
		}
		ui.ScrollView().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
			ui.Column().Key("ops-outbox-list").Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
				if len(a.sync.outbox.Pending) > 0 {
					ui.Text(i18n.T("queued")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3), s.MaxLines(1))
					for _, item := range a.sync.outbox.Pending {
						entry := item
						a.outboxCard(t, entry, false)
					}
				}
				if len(a.sync.outbox.Dead) > 0 {
					ui.Text(i18n.TF("outboxFailedCount", map[string]any{"n": len(a.sync.outbox.Dead)})).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Warning), s.MaxLines(1))
					for _, item := range a.sync.outbox.Dead {
						entry := item
						a.outboxCard(t, entry, true)
					}
				}
			})
		})
	})
}

func (a *App) outboxCard(t theme.Tokens, item protocol.OutboxEntry, dead bool) {
	border := t.LineSoft
	if dead {
		border = t.Orange
	}
	ui.Column().Style(s.Width(s.Fill), s.Gap(4), s.Padding(8, 12), s.Radius(theme.RadiusControl), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(border)).Children(func() {
		ui.Text(oneLine(item.Text)).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Foreground), s.MaxLines(2))
		if dead && item.Reason != "" {
			ui.Text(oneLine(item.Reason)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Warning), s.MaxLines(2))
		}
		if item.LastError != "" {
			ui.Text(oneLine(item.LastError)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Destructive), s.MaxLines(2))
		}
		if item.Attempts > 0 {
			ui.Text(fmt.Sprintf("attempts %d", item.Attempts)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
		}
	})
}
