package app

// The action bar under a message: what every chat client grew once the reader
// started wanting to do something with an answer. It follows assistant-ui's
// shape — copy and regenerate on the answer, copy and edit on the question —
// with one difference: 编辑重发 puts the words back in the composer instead of
// rewriting history, because these transcripts are the agent's record, and a
// message edited in place would leave the answer talking to something that was
// never said.

import (
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
)

// messageActions draws the bar under one message. It is always built and hidden
// with opacity rather than skipped, so the row keeps its height and the thread
// does not jump as the pointer moves.
func (a *App) messageActions(t theme.Tokens, row threadRow, fromUser bool) {
	// Streaming Text's action row: 24px squares with 6px corners, a hair apart.
	// Hidden with opacity rather than skipped, so the row keeps its height: the
	// pointer crossing a message must not move the thread under it.
	ui.Dynamic(func() {
		hovered := a.ui.hoverMsg.Get() == row.id
		bar := ui.Row().Style(s.Width(s.Fill), s.Height(24), s.Gap(4), s.Align(s.Center))
		if fromUser {
			bar = bar.Style(s.Justify(s.End))
		}
		if !hovered {
			bar = bar.Style(s.Opacity(0)).IgnoreInput(true)
		}
		bar.Children(func() {
			if fromUser {
				a.messageAction(t, icons.Pencil, i18n.T("editResend"), func() { a.editMessage(row) })
				a.messageAction(t, icons.Copy, i18n.T("copy"), func() { a.copyMessage(row) })
				return
			}
			a.messageAction(t, icons.Copy, i18n.T("copy"), func() { a.copyMessage(row) })
			if row.turn != 0 && strings.TrimSpace(row.text) != "" {
				a.messageAction(t, icons.RefreshCw, i18n.T("regenerate"), func() { a.retryTurn(row.turn) })
			}
		})
	})
}

// messageAction is one icon in that bar. The word is in the tooltip rather than
// on the button: three verbs spelled out under every message is more text than
// the message has, and the marks (copy, pencil, arrow round a circle) are the
// ones every editor and mail client already uses for them.
func (a *App) messageAction(t theme.Tokens, icon *ui.SVG, label string, onClick func()) {
	btn := ui.ButtonBase().Style(s.Height(24), s.Width(24), s.Radius(theme.RadiusChip), s.Cursor(s.CursorPointer)).Tooltip(label).Label(label)
	ink := t.Ink3
	btn = btn.Style(s.Hover(s.Background(t.Hover2)))
	btn.Children(func() {
		ui.Icon(icon).Style(s.Width(12), s.Height(12), s.TextColor(ink), s.Hover(s.TextColor(t.Ink2)))
	})
	btn.OnClick(onClick)
}

// copyMessage puts the words on the clipboard and says so: without the toast a
// copy is indistinguishable from a click that did nothing.
func (a *App) copyMessage(row threadRow) {
	a.copyText(row.text)
}

// copyText puts words on the clipboard and says so. Tool output copies through
// the same door, so one toast means one thing.
func (a *App) copyText(text string) {
	c := ui.Current()
	if strings.TrimSpace(text) == "" {
		return
	}
	c.WriteClipboard(text)
	// The bar says so where the eye already is: a toast is a window layer the
	// transcript covers, and the reader is looking at the message they copied.
	a.composer.notice, a.composer.noticeOK = i18n.T("copied"), true
	a.invalidate()
}

// editMessage puts a question back in the composer for another try.
func (a *App) editMessage(row threadRow) {
	if row.text == "" && len(row.images) == 0 {
		return
	}
	a.composer.draft = row.text
	a.composer.draftImage = append([]imageRef(nil), row.images...)
	a.composer.focusComposer = true
	a.invalidate()
}
