package app

import (
	"context"
	"time"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
)

// interruptTool cancels one running toolbox call, leaving the rest of the turn
// alone. It is the difference between "stop this command" and "abort the task".
func (a *App) interruptTool(callID string) {
	if callID == "" || a.composer.busy[callID] {
		return
	}
	a.composer.busy[callID] = true
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		err := a.api.InterruptTool(ctx, callID)
		a.post(interruptEvent{callID: callID, err: err})
	}()
}

type interruptEvent struct {
	callID string
	err    error
}

func (e interruptEvent) apply(a *App) {
	delete(a.composer.busy, e.callID)
	if e.err != nil {
		a.composer.notice = i18n.T("interruptFailed") + " · " + e.err.Error()
		a.composer.noticeOK = false
	} else {
		a.composer.notice = i18n.T("interruptDone")
		a.composer.noticeOK = true
	}
	if a.panels.flow.open {
		a.loadFlow(a.panels.flow.seq)
	}
	a.invalidate()
}

// activeToolRows draws the running commands that have been going long enough
// to be worth interrupting, each with its own interrupt button.
func (a *App) activeToolRows(t theme.Tokens) {
	for _, tool := range a.workspace.activeTools {
		elapsed := time.Duration(tool.ElapsedMs) * time.Millisecond
		if elapsed < 5*time.Second {
			continue
		}
		ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
			ui.Icon(icons.Clock).Style(style.Width(10), style.Height(10)).Style(style.TextColor(t.MutedFg))
			ui.Text(tool.Tool).Style(style.FontSize(theme.TextMicro), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
			ui.Text(shortDuration(elapsed)).Style(style.FontSize(theme.TextMicro), style.TextColor(t.MutedFg), style.MaxLines(1))
			if tool.LastLine != "" {
				ui.Text(oneLine(tool.LastLine)).Style(style.Grow(1), style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1))
			} else {
				ui.Row().Style(style.Grow(1))
			}
			a.cardButton(t, i18n.T("interruptTool"), false, tool.CallID, func() { a.interruptTool(tool.CallID) })
		})
	}
}
