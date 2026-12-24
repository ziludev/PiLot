package app

import (
	"fmt"
	"strings"

	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/transfer"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// composerArea is the bottom of the pane. A pending approval takes the whole
// slot: the decision is what the window is for while one waits, and a modal on
// top of a composer would hide the message it is about.
func (a *App) composerArea(t theme.Tokens) {
	ui.Column().Style(style.Width(style.Fill), style.Padding(0, gutter, 16, gutter)).Children(func() {
		// The box is as wide as the transcript reads: at a wide window a composer
		// stretched to the pane's edge leaves the text it sends hanging over an
		// empty right margin, and the two measures no longer line up.
		ui.Row().Style(style.Width(style.Fill), style.Justify(style.Center)).Children(func() {
			ui.Column().Style(style.Grow(1), style.MaxWidth(maxContent)).Children(func() {
				if len(a.workspace.pending) > 0 {
					a.approvalCard(t, a.workspace.pending[0], len(a.workspace.pending)-1)
					return
				}
				if th := a.workspace.threads[a.workspace.active]; th != nil {
					if len(th.pendingPages) > 0 {
						a.pendingPageCard(t, th.pendingPages[0])
						return
					}
					if th.pendingClarify != nil && strings.TrimSpace(th.pendingClarify.Question) != "" {
						a.clarifyCard(t, th.pendingClarify)
						return
					}
				}
				a.composerCard(t)
			})
		})
	})
}

// composerCard is Beautiful UI's Prompt Bar at its default size: one row of
// [ + | field | model | send ] inside a 14px card, the card's own hairline
// turning stronger while the field has the keyboard. Larger than a field and
// smaller than a panel — the same measure the transcript reads at.
func (a *App) composerCard(t theme.Tokens) {
	// Keep the preference mirror current while typing, so leaving the window
	// without switching chats still files what was written.
	if a.workspace.active != 0 {
		a.prefs.setDraft(a.workspace.active, a.composer.draft)
	}
	a.syncMentions()
	card := ui.Column().Key("composer-card").Style(style.Width(style.Fill), style.Padding(8), style.Radius(theme.RadiusWindow), style.BorderWidth(1), style.BorderColor(t.Line), style.Background(t.Surface), style.Gap(8)).Style(flyTransition("bottom-bar", 220, false))
	card.Children(func() {
		a.attachmentChips(t)
		a.mentionList(t)
		ui.Row().Style(style.Width(style.Fill), style.Align(style.End), style.Gap(4)).Children(func() {
			a.attachButton(t)
			input := ui.TextArea(a.bindStr(&a.composer.draft)).Lines(1, 8).
				Placeholder(i18n.T("composerPlaceholder"))
			input.Style(style.Grow(1), style.MinHeight(22), style.FontSize(theme.TextBody), style.BorderWidth(0), style.Background(t.Surface))
			// A build makes a new field, and a new field has no caret: if the
			// keyboard was in the prompt when this build started, the caret
			// goes back where the reader left it. A dialog over the prompt has
			// the keyboard instead, so it is not taken from it.
			if a.composer.focusComposer || (ui.Current().FocusTakesText() && !a.modalOpen() && !a.textInputFocused()) {
				input.AutoFocus()
				a.composer.focusComposer = false
			}
			input.OnTextKey(a.composerKey)
			input.OnPaste(func(text string) bool {
				if text != "" {
					return false // text pastes as usual
				}
				return a.pasteImage()
			})
			a.modelChip(t)
			a.sendButton(t)
		})
	})
}

// canSend is the send button's own question: there is something to send, and a
// chat to send it to. The prompt bar greys the button out until there is.
func (a *App) canSend() bool {
	return a.workspace.active != 0 && (strings.TrimSpace(a.composer.draft) != "" || len(a.composer.draftImage) > 0)
}

// composerKey takes Enter (send), Shift+Enter (newline, left to the input), and
// the arrows that walk back through what was already said.
func (a *App) composerKey(k ui.TextKey) bool {
	if a.mentionKey(k) {
		return true
	}
	switch {
	case k.Key == ui.KeyEnter && k.Mods&ui.Shift == 0:
		a.submit()
		return true
	case k.Key == ui.KeyUp && k.Mods == 0 && !containsNewline(a.composer.draft):
		return a.historyBack()
	case k.Key == ui.KeyDown && k.Mods == 0 && !containsNewline(a.composer.draft):
		return a.historyForward()
	}
	return false
}

// composerCue is the line under the box. With text in it the placeholder is
// gone, so this is where the Enter rule lives; an empty box already carries it
// in the placeholder, and saying it twice would just be noise.
func (a *App) composerCue() string {
	if strings.TrimSpace(a.composer.draft) == "" {
		return ""
	}
	return i18n.T("composerHint")
}

func containsNewline(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' {
			return true
		}
	}
	return false
}

// historyBack walks towards older messages; the composer's own text is lost
// once the walk starts, which is what every shell does.
func (a *App) historyBack() bool {
	if len(a.composer.history) == 0 {
		return false
	}
	if a.composer.histIndex < 0 {
		a.composer.histIndex = len(a.composer.history)
	}
	if a.composer.histIndex == 0 {
		return true
	}
	a.composer.histIndex--
	a.composer.draft = a.composer.history[a.composer.histIndex]
	return true
}

func (a *App) historyForward() bool {
	if a.composer.histIndex < 0 || a.composer.histIndex >= len(a.composer.history)-1 {
		a.composer.histIndex = len(a.composer.history)
		if a.composer.histIndex > 0 {
			a.composer.draft = ""
		}
		return a.composer.histIndex > 0
	}
	a.composer.histIndex++
	a.composer.draft = a.composer.history[a.composer.histIndex]
	return true
}

// pasteImage attaches a screenshot from the clipboard; text pastes through.
func (a *App) pasteImage() bool {
	c := ui.Current()
	data := c.Clipboard().Data(transfer.PNG)
	if len(data.Items()) == 0 {
		return false
	}
	png, err := data.Read(transfer.PNG)
	if err != nil || len(png) == 0 {
		return false
	}
	a.addImages([]imageRef{{mime: "image/png", data: png}})
	return true
}

func (a *App) attachmentChips(t theme.Tokens) {
	if len(a.composer.draftImage) == 0 {
		return
	}
	ui.Row().Style(style.Width(style.Fill), style.Gap(8)).Children(func() {
		for i := range a.composer.draftImage {
			index := i
			chip := ui.Row().Style(style.Gap(4), style.Align(style.Center), style.Height(26), style.Padding(4), style.Radius(theme.RadiusChip), style.Background(t.Field))
			chip.Children(func() {
				if bitmap := a.composer.draftImage[index].bitmap(); bitmap != nil {
					ui.Image(bitmap).Style(style.Width(22), style.Height(22)).Style(style.Radius(5), style.Overflow(style.Clip))
				}
				remove := ui.ButtonBase().Style(style.Width(20), style.Height(20)).Style(style.Radius(5), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer)).Tooltip(i18n.T("removeImage"))
				remove.Children(func() {
					ui.Icon(icons.X).Style(style.Width(9), style.Height(9)).Style(style.TextColor(t.MutedFg))
				})
				remove.OnClick(func() {
					a.composer.draftImage = append(a.composer.draftImage[:index], a.composer.draftImage[index+1:]...)
					a.invalidate()
				})
			})
		}
	})
}

// attachButton is the prompt bar's leading "+": a 28px square with a hair of
// hover, and the file picker behind it.
func (a *App) attachButton(t theme.Tokens) {
	button := ui.ButtonBase().Style(style.Width(28), style.Height(28)).Style(style.Radius(theme.RadiusControl), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer)).Tooltip(i18n.T("attachImage"))
	button = button.Style(style.Hover(style.Background(t.Hover)))
	button.Children(func() {
		ui.Icon(icons.Plus).Style(style.Width(16), style.Height(16)).Style(style.TextColor(t.Ink3))
	})
	button.OnClick(a.attachImages)
}

// sendButton is send while idle and stop while a turn runs: one button, one
// place the eye already is.
func (a *App) sendButton(t theme.Tokens) {
	running := a.running()
	ready := running || a.canSend()
	back, ink := t.LineStrong, t.Ink2
	if ready {
		back, ink = t.Ink, t.Surface
	}
	button := ui.ButtonBase().Style(style.Width(28), style.Height(28)).Style(style.Radius(theme.RadiusControl), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer), style.Background(back))
	label := i18n.T("send")
	if running {
		label = i18n.T("stop")
	}
	button = button.Tooltip(label)
	button.Children(func() {
		if running {
			ui.Icon(icons.Square).Style(style.Width(11), style.Height(11)).Style(style.TextColor(ink))
		} else {
			ui.Icon(icons.ArrowUp).Style(style.Width(16), style.Height(16)).Style(style.TextColor(ink))
		}
	})
	if running {
		button.OnClick(a.abort)
	} else {
		button.OnClick(a.submit)
	}
}

// approvalCard replaces the composer while a tool call waits. It is Beautiful
// UI's ApprovalCard shell: a shadowed surface card with no border and no spine,
// the question as its heading, the answers as a quiet pair at the foot. The
// click that decides is the only loud thing on it.
func (a *App) approvalCard(t theme.Tokens, approval protocol.PendingApproval, more int) {
	card := ui.Column().Key("approval-card").Style(style.Width(style.Fill), style.Radius(theme.Radius), style.Background(t.Surface), style.BorderWidth(1), style.BorderColor(t.Line), style.Shadow(style.BoxShadow{X: 0, Y: 8, Blur: 24, Spread: 0, Color: style.RGBA(0, 0, 0, 0.10)}), style.Padding(16), style.Gap(12)).Style(flyTransition("bottom-bar", 220, false))
	card.Children(func() {
		ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
			ui.Text(i18n.TF("approvalTitle", map[string]any{"tool": approval.Tool})).
				Style(style.Grow(1), style.FontSize(theme.TextTitle), style.FontWeight(500), style.TextColor(t.Ink), style.MaxLines(1))
			if more > 0 {
				ui.Text(i18n.TF("morePending", map[string]any{"n": more})).
					Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3))
			}
		})
		if summary := approvalSummary(approval); summary != "" {
			ui.Text(summary).Style(style.FontSize(theme.TextBody), style.TextColor(t.Ink2), style.MaxLines(3))
		}
		ui.Row().Style(style.Width(style.Fill), style.Justify(style.End), style.Gap(8)).Children(func() {
			a.approvalButton(t, i18n.T("deny"), false, approval.CallID, false)
			if approval.GrantKey != "" {
				a.approvalSessionButton(t, approval.CallID, i18n.T("allowSession"), a.decideSession)
				a.approvalSessionButton(t, approval.CallID, i18n.T("allowSessionAll"), a.decideSessionAll)
			}
			a.approvalButton(t, i18n.T("allow"), true, approval.CallID, true)
		})
	})
}

// approvalSessionButton answers "yes, and stop asking for a while": the bridge
// keeps the grant per conversation, either for this risk class or, with `all`,
// for every class that does not destroy data.
func (a *App) approvalSessionButton(t theme.Tokens, callID, label string, decide func(string)) {
	button := ui.ButtonBase().Style(style.Height(28), style.Padding(0, 12), style.Radius(theme.RadiusControl), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer), style.Background(t.Surface))
	button = button.Style(style.Hover(style.Background(t.Hover)))
	button.Children(func() {
		ui.Text(label).Style(style.FontSize(theme.TextRow), style.TextColor(t.Ink2))
	})
	button.OnClick(func() { decide(callID) })
}

func (a *App) approvalButton(t theme.Tokens, label string, primary bool, callID string, approved bool) {
	button := ui.ButtonBase().Style(style.Height(28), style.Radius(theme.RadiusControl), style.Padding(0, 12), style.Justify(style.Center), style.Align(style.Center), style.Cursor(style.CursorPointer))
	if primary {
		// Allow is the answer the card exists to ask for, so it is the one accent
		// thing on it; deny is a ghost button that only tints on hover.
		button = button.Style(style.Background(t.Brand))
	} else {
		button = button.Style(style.Background(t.Surface))
		button = button.Style(style.Hover(style.Background(t.Hover)))
	}
	if a.composer.busy[callID] {
		button = button.Disabled(true)
	}
	button.Children(func() {
		color := t.Ink2
		if primary {
			color = style.RGBA(255, 255, 255, 1)
		}
		ui.Text(label).Style(style.FontSize(theme.TextRow), style.FontWeight(500), style.TextColor(color))
	})
	button.OnClick(func() { a.decide(callID, approved) })
}

// approvalSummary is what the bridge says the call wants to do, plus why it
// asked, when it said that separately.
func approvalSummary(approval protocol.PendingApproval) string {
	summary := clip(oneLine(approval.Summary), 160)
	if approval.Reason != "" && approval.Reason != approval.Summary {
		summary = strings.TrimSpace(summary + " · " + clip(oneLine(approval.Reason), 120))
	}
	return summary
}

// usageChip is the chat's running cost and spend, drawn in the header beside the
// chat's name: the number a person checks before sending one more long prompt.
// It used to sit in the prompt bar next to the model, where a fourth control
// left the input too little room to look like an input.
func (a *App) usageChip(t theme.Tokens) {
	th := a.workspace.threads[a.workspace.active]
	if th == nil || th.usage == nil || th.usage.Turns == 0 {
		return
	}
	ui.Text(compactCost(th.usage.Cost)+" · "+compactTokens(int64(th.usage.Tokens))+" tok").
		Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3), style.MaxLines(1), style.Padding(0, 4)).
		Tooltip(i18n.TF("usageTurns", map[string]any{"n": th.usage.Turns}))
}

// compactCost keeps the cents of a normal bill and a third digit while a chat
// is still cheap enough that two decimals would read as zero.
func compactCost(cost float64) string {
	if cost < 0.1 {
		return fmt.Sprintf("$%.3f", cost)
	}
	return fmt.Sprintf("$%.2f", cost)
}

// modalOpen says a sheet is over the prompt: it owns the keyboard while it is
// up, so the prompt must not take the focus back for it.
// textInputFocused reports a non-modal field that already owns the keyboard, so
// a composer rebuild must not take the caret away from it.
func (a *App) textInputFocused() bool {
	if a.panels.find.open || a.ui.railSearch {
		return true
	}
	if a.panels.modal == modalProjects {
		return true
	}
	return false
}

func (a *App) modalOpen() bool {
	switch {
	case (a.panels.modal == modalPalette), (a.panels.modal == modalModelPick), (a.panels.modal == modalCheatsheet), (a.panels.modal == modalRename), (a.panels.modal == modalNewChat),
		(a.panels.modal == modalSettings), (a.panels.modal == modalTaskDetail), (a.panels.modal == modalZoom), (a.panels.modal == modalUsage), (a.panels.modal == modalProjects):
		return true
	}
	return false
}
