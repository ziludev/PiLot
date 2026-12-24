package app

import (
	"context"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// loadOutbox re-reads the bridge's Feishu delivery queue after a retry or drop.
func (a *App) loadOutbox() {
	if a.api == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		outbox, err := a.api.Outbox(ctx)
		a.post(outboxEvent{outbox: outbox, err: err})
	}()
}

// retryOutbox moves every dead letter back to the head of the queue.
func (a *App) retryOutbox() {
	if a.api == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		_, err := a.api.RetryOutbox(ctx, "all")
		a.post(outboxActionEvent{retry: true, err: err})
	}()
}

// dropOutbox discards every dead letter.
func (a *App) dropOutbox() {
	if a.api == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		_, err := a.api.DropOutbox(ctx, "all")
		a.post(outboxActionEvent{retry: false, err: err})
	}()
}

func (a *App) outboxDead() []protocol.OutboxEntry {
	if a.sync.outbox == nil {
		return nil
	}
	return a.sync.outbox.Dead
}

// outboxBar surfaces failed Feishu deliveries at the bottom of the pane; the
// queue itself stays out of the way while everything is still being retried.
func (a *App) outboxBar(t theme.Tokens) {
	dead := a.outboxDead()
	if len(dead) == 0 {
		return
	}
	ui.Column().Style(s.Width(s.Fill), s.Padding(0, gutter)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Justify(s.Center)).Children(func() {
			ui.Column().Style(s.Grow(1), s.MaxWidth(maxContent)).Children(func() {
				bar := ui.ButtonBase().Key("outbox-bar").Style(s.Width(s.Fill), s.Gap(8), s.Padding(4, 8), s.Align(s.Center), s.Background(t.OrangeTint), s.BorderWidth(1), s.BorderColor(t.Orange), s.Cursor(s.CursorPointer))
				bar.Children(func() {
					ui.Icon(icons.AlertTriangle).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.Warning))
					ui.Text(i18n.TF("outboxFailedCount", map[string]any{"n": len(dead)})).Style(s.FontSize(theme.TextSmall), s.FontWeight(600), s.TextColor(t.Warning), s.MaxLines(1))
					ui.Spacer()
					label := i18n.T("outboxShow")
					if a.sync.outboxOpen {
						label = i18n.T("outboxHide")
					}
					ui.Text(label).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink2), s.MaxLines(1))
				})
				bar.OnClick(func() {
					a.sync.outboxOpen = !a.sync.outboxOpen
					a.invalidate()
				})
				if !a.sync.outboxOpen {
					return
				}
				ui.Column().Style(s.Width(s.Fill), s.Gap(4), s.Padding(0, 8, 8, 8), s.Background(t.OrangeTint)).Children(func() {
					for i, item := range dead {
						ui.Column().Style(s.Width(s.Fill), s.Gap(4), s.Padding(4, 8), s.Radius(theme.RadiusControl), s.Background(t.Surface), s.BorderWidth(1), s.BorderColor(t.LineSoft)).Children(func() {
							ui.Text(i18n.TF("outboxItem", map[string]any{"n": i + 1, "text": oneLine(item.Text)})).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Foreground), s.MaxLines(1))
							if item.LastError != "" {
								ui.Text(oneLine(item.LastError)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
							}
						})
					}
					ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Padding(4, 0, 0, 0)).Children(func() {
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
						ui.Spacer()
					})
				})
			})
		})
	})
}
