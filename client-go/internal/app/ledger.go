package app

import (
	"context"
	"strings"
	"time"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// ledgerBar is the top strip for long work: the kernel's ordered checklist and
// the note carried from the previous page. Folded it is one line with the
// current step; unfolding shows every item, the handoff note and the page-turn
// control.
func (a *App) ledgerBar(t theme.Tokens) {
	th := a.workspace.threads[a.workspace.active]
	if th == nil || (th.ledger == nil && th.handoff == nil) {
		return
	}
	ui.Column().Style(style.Width(style.Fill), style.Background(t.Surface)).Children(func() {
		header := ui.ButtonBase().Style(style.Width(style.Fill), style.Height(30), style.Padding(0, 16), style.Cursor(style.CursorPointer)).
			Key("ledger-bar")
		header.Children(func() {
			ui.Row().Style(style.Width(style.Fill), style.Height(30), style.Align(style.Center), style.Gap(8)).Children(func() {
				if a.workspace.ledgerOpen {
					ui.Icon(icons.ChevronDown).Style(style.Width(12), style.Height(12)).Style(style.TextColor(t.Ink3))
				} else {
					ui.Icon(icons.ChevronRight).Style(style.Width(12), style.Height(12)).Style(style.TextColor(t.Ink3))
				}
				ui.Icon(icons.Checklist).Style(style.Width(12), style.Height(12)).Style(style.TextColor(t.Ink2))
				if th.ledger != nil {
					a.ledgerSummary(t, th.ledger)
				} else {
					ui.Text(i18n.T("handoffNote")).Style(style.Grow(1), style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
				}
			})
		})
		header.OnClick(func() {
			a.workspace.ledgerOpen = !a.workspace.ledgerOpen
			a.invalidate()
		})
		if a.workspace.ledgerOpen {
			a.ledgerPanel(t, th)
		} else {
			ui.Box().Style(style.Width(style.Fill), style.Height(1), style.Background(t.Line))
		}
	})
}

func (a *App) ledgerSummary(t theme.Tokens, ledger *protocol.Ledger) {
	done := 0
	current := -1
	for index, item := range ledger.Items {
		if item.Done {
			done++
		} else if current == -1 {
			current = index
		}
	}
	title := i18n.TF("ledgerTitle", map[string]any{"title": ledger.Title, "done": done, "total": len(ledger.Items)})
	ui.Text(title).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink), style.MaxLines(1))
	if current == -1 {
		ui.Text(i18n.T("ledgerAllDone")).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Green), style.MaxLines(1))
		return
	}
	item := ledger.Items[current]
	ui.Text(i18n.TF("ledgerCurrent", map[string]any{"text": item.Text})).
		Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink2), style.MaxLines(1), style.Grow(1))
	if item.Blocked != "" {
		ui.Text(i18n.TF("ledgerBlocked", map[string]any{"reason": item.Blocked})).
			Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Red), style.MaxLines(1))
	}
}

func (a *App) ledgerPanel(t theme.Tokens, th *threadStore) {
	ui.Column().Key("ledger-panel").Style(style.Width(style.Fill), style.Padding(8, 16, 12, 16), style.Gap(8)).Children(func() {
		if th.ledger != nil {
			current := -1
			for index, item := range th.ledger.Items {
				if !item.Done {
					current = index
					break
				}
			}
			for index, item := range th.ledger.Items {
				a.ledgerItemRow(t, item, index == current)
			}
		}
		if th.handoff != nil {
			a.handoffBlock(t, th.handoff)
		}
		a.resetRow(t)
	})
}

func (a *App) ledgerItemRow(t theme.Tokens, item protocol.LedgerItem, current bool) {
	ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
		color := t.Ink3
		if current {
			color = t.Brand
		}
		if item.Done {
			color = t.Green
			ui.Icon(icons.Check).Style(style.Width(12), style.Height(12)).Style(style.TextColor(color))
		} else {
			ui.Box().Style(style.Width(8), style.Height(8), style.Radius(4), style.Background(color))
		}
		textColor := t.Ink3
		weight := 500
		if current {
			textColor = t.Ink
			weight = 600
		}
		if item.Blocked != "" {
			textColor = t.Ink2
		}
		ui.Text(item.Text).Style(style.FontSize(theme.TextSmall), style.FontWeight(weight), style.TextColor(textColor), style.MaxLines(2), style.Grow(1))
		if item.Blocked != "" {
			ui.Text(i18n.TF("ledgerBlocked", map[string]any{"reason": item.Blocked})).
				Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Red), style.MaxLines(1))
		}
	})
}

func (a *App) handoffBlock(t theme.Tokens, handoff *protocol.Handoff) {
	header := ui.ButtonBase().Style(style.Width(style.Fill), style.Height(24), style.Padding(0), style.Cursor(style.CursorPointer), style.Justify(style.Start)).
		Key("handoff-toggle")
	header.Children(func() {
		ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
			if a.workspace.handoffOpen {
				ui.Icon(icons.ChevronDown).Style(style.Width(12), style.Height(12)).Style(style.TextColor(t.Ink3))
			} else {
				ui.Icon(icons.ChevronRight).Style(style.Width(12), style.Height(12)).Style(style.TextColor(t.Ink3))
			}
			ui.Text(i18n.T("handoffNote")).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2))
		})
	})
	header.OnClick(func() {
		a.workspace.handoffOpen = !a.workspace.handoffOpen
		a.invalidate()
	})
	if a.workspace.handoffOpen {
		ui.Column().Style(style.Width(style.Fill), style.Padding(8), style.Radius(theme.RadiusControl), style.Background(t.Inset), style.BorderWidth(1), style.BorderColor(t.LineSoft)).Children(func() {
			ui.Text(handoff.Text).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink2), style.MaxLines(10))
		})
	}
}

func (a *App) resetRow(t theme.Tokens) {
	if !a.workspace.resetOpen {
		ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
			a.cardButton(t, i18n.T("ledgerReset"), false, "", func() {
				a.workspace.resetOpen = true
				a.workspace.resetNote = ""
				a.invalidate()
			})
		})
		return
	}
	ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
		input := ui.TextInput(a.bindStr(&a.workspace.resetNote)).Placeholder(i18n.T("handoffPlaceholder"))
		input.Style(style.Grow(1), style.Height(30), style.FontSize(theme.TextBody), style.Padding(0, 8), style.Radius(theme.RadiusControl), style.Background(t.Field), style.BorderWidth(1), style.BorderColor(t.LineSoft))
		input.OnSubmit(a.performReset)
		key := "reset:" + itoa(a.workspace.active)
		a.cardButton(t, i18n.T("ledgerResetConfirm"), true, key, a.performReset)
		a.cardButton(t, i18n.T("ledgerCancel"), false, "", func() {
			a.workspace.resetOpen = false
			a.workspace.resetNote = ""
			a.invalidate()
		})
	})
}

func (a *App) performReset() {
	if a.workspace.active == 0 || a.api == nil {
		return
	}
	key := "reset:" + itoa(a.workspace.active)
	if a.composer.busy[key] {
		return
	}
	convID := a.workspace.active
	note := strings.TrimSpace(a.workspace.resetNote)
	a.composer.busy[key] = true
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 15*time.Second)
		defer cancel()
		err := a.api.Reset(ctx, convID, note)
		a.post(resetEvent{key: key, convID: convID, err: err})
	}()
}

type resetEvent struct {
	key    string
	convID int
	err    error
}

func (e resetEvent) apply(a *App) {
	delete(a.composer.busy, e.key)
	if e.err != nil {
		a.composer.notice = i18n.T("ledgerResetFailed") + " · " + e.err.Error()
		a.composer.noticeOK = false
		a.invalidate()
		return
	}
	a.workspace.resetOpen = false
	a.workspace.resetNote = ""
	a.composer.notice = i18n.T("ledgerResetDone")
	a.composer.noticeOK = true
	if e.convID == a.workspace.active {
		a.loadThread(e.convID)
	}
	a.invalidate()
}
