package app

import (
	"context"
	"strings"
	"time"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// pageTTL mirrors src/pages.ts PAGE_TTL_MS: the page link is valid ten minutes.
const pageTTL = 10 * time.Minute

// pendingPageCard is the bar shown while a turn waits for a one-time secure
// page. The value typed here is posted straight to /p/:token and never enters
// the draft, preferences or logs.
func (a *App) pendingPageCard(t theme.Tokens, page protocol.PendingPage) {
	card := ui.Column().Key("pending-page-card").Style(style.Width(style.Fill), style.Padding(12), style.Radius(theme.RadiusWindow), style.BorderWidth(1), style.BorderColor(t.Line), style.Background(t.Surface), style.Gap(8)).Style(flyTransition("bottom-bar", 220, false))
	card.Children(func() {
		ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
			ui.Text(i18n.TF("pendingPageTitle", map[string]any{"title": page.Title})).
				Style(style.Grow(1), style.FontSize(theme.TextTitle), style.FontWeight(500), style.TextColor(t.Ink), style.MaxLines(1))
			ui.Text(i18n.TF("pendingPageExpires", map[string]any{"t": shortDuration(pageRemaining(page, a.workspace.now))})).
				Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
		})
		if page.Hint != "" {
			ui.Text(page.Hint).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink2), style.MaxLines(2))
		}
		ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
			input := ui.TextInput(a.bindStr(&a.composer.secretInput)).
				Placeholder(i18n.T("secretPlaceholder")).
				Password(func() bool { return true })
			input.Style(style.Grow(1), style.Height(30), style.FontSize(theme.TextBody), style.Padding(0, 8), style.Radius(theme.RadiusControl), style.Background(t.Field), style.BorderWidth(1), style.BorderColor(t.LineSoft))
			input.OnSubmit(func() { a.submitSecret(page) })
			a.cardButton(t, i18n.T("secretSubmit"), true, "secret:"+page.Token, func() { a.submitSecret(page) })
			a.cardButton(t, i18n.T("openSecurePage"), false, "", func() {
				if page.URL != "" {
					ui.Current().OpenURL(page.URL)
				}
			})
		})
	})
}

func pageRemaining(page protocol.PendingPage, now time.Time) time.Duration {
	if page.At <= 0 {
		return pageTTL
	}
	remaining := unixTime(page.At).Add(pageTTL).Sub(now)
	if remaining < 0 {
		return 0
	}
	return remaining
}

// clarifyCard shows a question the turn is blocked on. Option buttons submit
// their text as the next message; free text falls through to the normal submit.
func (a *App) clarifyCard(t theme.Tokens, clarify *protocol.PendingClarify) {
	card := ui.Column().Key("pending-clarify-card").Style(style.Width(style.Fill), style.Padding(12), style.Radius(theme.RadiusWindow), style.BorderWidth(1), style.BorderColor(t.Line), style.Background(t.Surface), style.Gap(8)).Style(flyTransition("bottom-bar", 220, false))
	card.Children(func() {
		ui.Text(clarify.Question).Style(style.FontSize(theme.TextTitle), style.FontWeight(500), style.TextColor(t.Ink), style.MaxLines(3))
		if len(clarify.Options) > 0 {
			ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8), style.Wrap(true)).Children(func() {
				for _, option := range clarify.Options {
					value := option
					a.cardButton(t, value, false, "", func() { a.chooseClarify(value) })
				}
			})
		}
		ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
			input := ui.TextInput(a.bindStr(&a.composer.draft)).Placeholder(i18n.T("clarifyFreePlaceholder"))
			input.Style(style.Grow(1), style.Height(30), style.FontSize(theme.TextBody), style.Padding(0, 8), style.Radius(theme.RadiusControl), style.Background(t.Field), style.BorderWidth(1), style.BorderColor(t.LineSoft))
			input.OnSubmit(a.submit)
			a.sendButton(t)
		})
	})
}

func (a *App) cardButton(t theme.Tokens, label string, primary bool, busyKey string, onClick func()) {
	button := ui.ButtonBase().Style(style.Height(28), style.Padding(0, 12), style.Radius(theme.RadiusControl), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer))
	if primary {
		button = button.Style(style.Background(t.Brand))
	} else {
		button = button.Style(style.Background(t.Surface), style.BorderWidth(1), style.BorderColor(t.Line))
		button = button.Style(style.Hover(style.Background(t.Hover)))
	}
	if busyKey != "" && a.composer.busy[busyKey] {
		button = button.Disabled(true)
	}
	button.Children(func() {
		color := t.Ink2
		if primary {
			color = style.RGBA(255, 255, 255, 1)
		}
		ui.Text(label).Style(style.FontSize(theme.TextRow), style.FontWeight(500), style.TextColor(color))
	})
	button.OnClick(onClick)
}

func (a *App) chooseClarify(option string) {
	if a.workspace.active == 0 || strings.TrimSpace(option) == "" {
		return
	}
	a.sendText(a.workspace.active, option, nil)
}

func (a *App) submitSecret(page protocol.PendingPage) {
	value := strings.TrimSpace(a.composer.secretInput)
	if value == "" || page.Token == "" {
		return
	}
	key := "secret:" + page.Token
	if a.composer.busy[key] {
		return
	}
	a.composer.busy[key] = true
	convID := a.workspace.active
	// Clear the value from the window state before the request leaves: it is
	// held only for the duration of this function.
	a.composer.secretInput = ""
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 15*time.Second)
		defer cancel()
		err := a.api.SubmitSecret(ctx, page.Token, value)
		a.post(secretEvent{key: key, token: page.Token, convID: convID, err: err})
	}()
}

type secretEvent struct {
	key    string
	token  string
	convID int
	err    error
}

func (e secretEvent) apply(a *App) {
	delete(a.composer.busy, e.key)
	if e.err != nil {
		a.composer.notice = i18n.T("secretFailed") + " · " + e.err.Error()
		a.composer.noticeOK = false
		a.invalidate()
		return
	}
	a.composer.notice = i18n.T("secretSent")
	a.composer.noticeOK = true
	if a.composer.secretToken == e.token {
		a.composer.secretInput = ""
		a.composer.secretToken = ""
	}
	if th := a.workspace.threads[e.convID]; th != nil {
		filtered := th.pendingPages[:0]
		for _, p := range th.pendingPages {
			if p.Token != e.token {
				filtered = append(filtered, p)
			}
		}
		th.pendingPages = filtered
	}
	if e.convID != 0 && e.convID == a.workspace.active {
		a.loadThread(e.convID)
	}
	a.invalidate()
}
