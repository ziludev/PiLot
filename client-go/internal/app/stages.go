package app

import (
	"context"
	"fmt"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/icons"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// The stage strip is the one place the window says where the work stands: develop
// this branch, hand it to test, ask for release, ship. The bridge derives every
// step from git and GitLab, so a step can never claim a state the repository does
// not have — the client only draws what came back, and says what stops the next one.

const stageTimeout = 15 * time.Second

// loadStages reads the pipeline for a conversation, off the frame thread.
func (a *App) loadStages(convID int) {
	if a.api == nil || convID == 0 {
		a.stageStrip = nil
		return
	}
	client := a.api
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, stageTimeout)
		defer cancel()
		got, err := client.Stages(ctx, convID)
		a.post(event{kind: evStages, convID: convID, stageReport: got, err: err})
	}()
}

// applyStages keeps the answer only if it is about the chat on screen.
func (a *App) applyStages(convID int, got *protocol.Stages, err error) {
	if convID != a.active {
		return
	}
	if err != nil || got == nil {
		// No strip is better than a stale one: a wrong "blocked" would stop work.
		a.stageStrip = nil
		a.invalidate()
		return
	}
	a.stageStrip = got
	a.invalidate()
}

// stageStateTone is the colour a step's dot takes, and how loud its label is.
func stageStateTone(t theme.Tokens, state string) (s.Color, s.Color, int) {
	switch state {
	case "done":
		return t.Green, t.Ink2, 500
	case "active":
		return t.Brand, t.Ink, 600
	case "blocked":
		return t.Red, t.Ink, 600
	default:
		return t.Ink3, t.Ink3, 500
	}
}

// stageBar draws where the work stands, folded to the one step that is moving or
// stuck. The chain of four is a map, and a map is not what a reader needs four
// times an hour; unfolding it (the chevron) shows the whole path again.
//
// Two rows, not one: the steps are the strip, and the sentence that says what to
// do about them is a second thought. On one row a narrow pane squeezed the labels
// into one character per line — 提测到 release/test became a column of hanzi —
// because a row shrinks whatever does not fit. The strip's height is spelled out:
// a Column that only knows its children laid out at zero height and let the
// transcript draw over it.
func (a *App) stageBar(t theme.Tokens) {
	if a.stageStrip == nil || len(a.stageStrip.Stages) == 0 {
		return
	}
	note := stageNote(a.stageStrip)
	stage, attention := stageAttention(a.stageStrip)
	askable := attention && stage.State == "active"
	second := note != "" || a.stageStrip.Rounds > 0 || askable
	height := float32(30)
	if second {
		height += 22
	}
	// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Column().Style(s.Width(s.Fill), s.Height(height+1), s.Background(t.Surface)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Height(30), s.Padding(0, 16), s.Gap(12), s.Align(s.Center)).
			Children(func() {
				// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
				if a.stageOpen || !attention {
					for index, step := range a.stageStrip.Stages {
						if index > 0 {
							// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
							ui.Text("›").Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
						}
						a.stageStep(t, step)
					}
				} else {
					a.stageStep(t, stage)
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(stagePlace(a.stageStrip, stage)).
						Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
				}
				ui.Spacer()
				a.stageFold(t)
			})
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if !second {
			// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
			return
		}
		ui.Row().Style(s.Width(s.Fill), s.Height(22), s.Padding(0, 16, 4, 16), s.Gap(8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if note != "" {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(note).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1), s.Grow(1))
			} else {
				ui.Spacer()
			}
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if a.stageStrip.Rounds > 0 {
				label := i18n.TF("stageRounds", map[string]any{"n": a.stageStrip.Rounds, "max": a.stageStrip.RoundLimit})
				colour := t.Ink3
				if a.stageStrip.Rounds >= a.stageStrip.RoundLimit {
					colour = t.Red
				}
				// TODO(mygo 1.0): .Style(s.TextColor(colour)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(label).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(colour), s.MaxLines(1))
			}
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if askable {
				ask := ui.ButtonBase().Style(s.Height(20), s.Padding(0, 8), s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("stageAskTip"))
				// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
				ask = ask.Style(s.Hover(s.Background(t.Field)))
				ask.Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Brand)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("stageAsk")).Style(s.FontSize(theme.TextMicro), s.FontWeight(500), s.TextColor(t.Brand), s.MaxLines(1))
				})
				ask.OnClick(a.stageAsk)
			}
		})
		// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
	})
}

// stageStep is one dot, its label, and the number that belongs to it.
func (a *App) stageStep(t theme.Tokens, stage protocol.Stage) {
	dot, label, weight := stageStateTone(t, stage.State)
	if stage.State == "active" {
		// TODO(mygo 1.0): .Style(s.TextColor(dot)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Spinner().Style(s.Width(9), s.Height(9)).Style(s.TextColor(dot))
	} else {
		// TODO(mygo 1.0): .Style(s.Background(dot)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(dot))
	}
	// TODO(mygo 1.0): .FontWeight(weight) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.FontWeight(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	// TODO(mygo 1.0): .Style(s.TextColor(label)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Text(stage.Label).Style(s.FontSize(theme.TextRow), s.FontWeight(s.Weight(weight)), s.TextColor(label), s.MaxLines(1))
	if stage.Detail != "" {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(stage.Detail).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
	}
}

// stageFold folds the chain away, or brings it back.
func (a *App) stageFold(t theme.Tokens) {
	// The caret shows the state it is in, the way the folded JSON does: closed
	// points at what is folded away, open points down at what is showing.
	caret := icons.ChevronRight
	tip := i18n.T("stageUnfold")
	if a.stageOpen {
		caret = icons.ChevronDown
		tip = i18n.T("stageFold")
	}
	button := ui.ButtonBase().Style(s.Width(18), s.Height(18), s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).
		Tooltip(tip).Label(tip)
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	button = button.Style(s.Hover(s.Background(t.Field)))
	button.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(caret).Style(s.Width(10), s.Height(10)).Style(s.TextColor(t.Ink3))
	})
	button.OnClick(func() {
		a.stageOpen = !a.stageOpen
		a.invalidate()
	})
}

// stagePlace says which step of how many the folded strip is showing, so one step
// on screen does not read as the only one.
func stagePlace(got *protocol.Stages, stage protocol.Stage) string {
	for index, step := range got.Stages {
		if step.Key == stage.Key {
			return fmt.Sprintf("%d/%d", index+1, len(got.Stages))
		}
	}
	return ""
}

// stageAttention is the step the strip is about: the one blocked, or else the
// one running. A done strip has nothing to ask for.
func stageAttention(got *protocol.Stages) (protocol.Stage, bool) {
	for _, stage := range got.Stages {
		if stage.State == "blocked" || stage.State == "active" {
			return stage, true
		}
	}
	return protocol.Stage{}, false
}

// stageAsk writes the step into the composer. It stops there on purpose: the
// sentence is a proposal a person reads before it is sent, not a command queued
// behind their back — and a merge is exactly the kind of thing to read twice.
func (a *App) stageAsk() {
	got := a.stageStrip
	if got == nil {
		return
	}
	stage, ok := stageAttention(got)
	if !ok {
		return
	}
	vars := map[string]any{"branch": got.Branch, "base": got.Base, "target": got.Target}
	switch stage.Key {
	case "dev":
		a.draft = i18n.TF("stageAskDev", vars)
	case "test":
		a.draft = i18n.TF("stageAskTest", vars)
	case "release":
		a.draft = i18n.TF("stageAskRelease", vars)
	case "ship":
		a.draft = i18n.TF("stageAskShip", vars)
	default:
		a.draft = stage.NextAction
	}
	a.focusComposer = true
	a.invalidate()
}

// stageNote is the sentence for the step that needs attention: the blocked one
// first, because that is why nothing moves.
func stageNote(got *protocol.Stages) string {
	// For a blocked step the sentence is what a person can do about it; the cap
	// itself is already the red count on the right, and saying it twice reads as
	// an alarm rather than an instruction.
	for _, stage := range got.Stages {
		if stage.State == "blocked" && stage.NextAction != "" {
			return stage.NextAction
		}
		if stage.State == "blocked" && stage.BlockedBy != "" {
			return stage.BlockedBy
		}
	}
	for _, stage := range got.Stages {
		if stage.State == "active" && stage.NextAction != "" {
			return stage.NextAction
		}
	}
	return ""
}
