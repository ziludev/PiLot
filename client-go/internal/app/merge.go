package app

// 合并请求: the third tab of the changes drawer. It reads one thing — the open
// merge request whose source is this chat's branch — and offers the two writes
// that follow from it: open one, and merge it. Both go through the bridge, which
// hands glab the arguments; the window never holds a token.

import (
	"context"
	"strings"
	"time"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// refreshMerge reads the request for the conversation now on screen.
func (a *App) refreshMerge() {
	if a.changes.conv == 0 {
		return
	}
	conv := a.changes.conv
	a.changes.mrBusy = true
	a.changes.mrConv = conv
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 45*time.Second)
		defer cancel()
		out, err := a.api.MergeRequestOf(ctx, conv)
		a.post(event{kind: evMerge, convID: conv, merge: &out, err: err})
	}()
}

// applyMerge takes the read's answer only for the chat it was read for: the
// drawer may have been reopened on another one while glab was thinking.
func (a *App) applyMerge(conv int, out *protocol.MRStatus, err error) {
	if conv != a.changes.mrConv {
		return
	}
	a.changes.mrBusy = false
	if err != nil {
		a.changes.mrFailed = err.Error()
		a.invalidate()
		return
	}
	a.changes.mrFailed = ""
	if out != nil {
		a.changes.mr = *out
		// The branch and the base are the same facts the other tabs show, and the
		// merge tab is the one that reads them from GitLab's answer.
		if out.Branch != "" {
			a.changes.branch = out.Branch
		}
		if out.Base != "" {
			a.changes.base = out.Base
		}
	}
	a.invalidate()
}

// createMR opens a request for the branch. The title starts as the branch name,
// which is at least honest, and the drawer lets it be edited first.
func (a *App) createMR() {
	if a.changes.conv == 0 || a.changes.mrBusy {
		return
	}
	conv := a.changes.conv
	title := strings.TrimSpace(a.changes.mrTitle)
	if title == "" {
		title = a.changes.branch
	}
	draft := a.changes.mrDraftTitle
	a.changes.mrBusy = true
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 120*time.Second)
		defer cancel()
		out, err := a.api.CreateMergeRequest(ctx, conv, title, "", draft)
		a.post(event{kind: evMergeWrite, convID: conv, mergeWrite: &out, err: err})
	}()
}

// mergeMR merges the open request. The query is not a confirmation dialog: the
// button that reaches it says 合并 and sits on the card being merged.
func (a *App) mergeMR(iid int) {
	if a.changes.conv == 0 || a.changes.mrBusy {
		return
	}
	conv := a.changes.conv
	squash := a.changes.mrSquash
	a.changes.mrBusy = true
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 180*time.Second)
		defer cancel()
		out, err := a.api.MergeMergeRequest(ctx, conv, iid, squash, true)
		a.post(event{kind: evMergeWrite, convID: conv, mergeWrite: &out, err: err})
	}()
}

func (a *App) applyMergeWrite(conv int, out *protocol.MRWrite, err error) {
	if conv != a.changes.mrConv {
		return
	}
	a.changes.mrBusy = false
	if err != nil {
		a.changes.mrFailed = err.Error()
		a.invalidate()
		return
	}
	a.changes.mrFailed = ""
	if out == nil {
		a.invalidate()
		return
	}
	switch out.Status {
	case "created":
		a.changes.toast = i18n.T("mrCreated")
	case "merged":
		a.changes.toast = i18n.T("mrMerged")
	case "":
	default:
		a.changes.mrFailed = a.mergeReasonText(out.Status, out.Message)
	}
	// A created or merged request moves three things: the request, the branch it
	// came from, and whether GitLab is running CI on it. All three are re-read
	// here rather than waiting for a person to press refresh.
	a.refreshMerge()
	a.refreshPipeline()
	if conv := a.changes.conv; conv != 0 {
		a.loadStages(conv)
	}
	a.invalidate()
}

// mergeReasonText turns a status into a sentence, and keeps what the CLI said
// when it said something: the sentence alone cannot tell a missing token from a
// rejected one.
func (a *App) mergeReasonText(status, message string) string {
	keys := map[string]string{
		"not-authenticated": "mrNeedLogin",
		"no-glab":           "mrNoGlab",
		"no-remote":         "mrNoRemote",
		"not-gitlab":        "mrNotGitlab",
		"detached":          "mrDetached",
		"failed":            "mrFailed",
	}
	key, ok := keys[status]
	if !ok {
		return message
	}
	text := i18n.T(key)
	if message != "" {
		text = text + " · " + message
	}
	return text
}

// mergeBody is the tab.
func (a *App) mergeBody(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Padding(4, 12), s.Gap(12)).Children(func() {
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.changes.mrFailed != "" {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Red)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.changes.mrFailed).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Red), s.Padding(4, 0), s.MaxLines(4))
		}
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.changes.mrBusy {
			ui.Row().Style(s.Gap(8), s.Align(s.Center)).Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Spinner().Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
			})
		}
		status := a.changes.mr
		// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		switch {
		case a.changes.conv == 0:
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("mrNeedBranch")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
			return
		case status.Status == "":
			// Nothing has come back yet; the spinner above is the whole answer.
			return
		case status.Status != "ok":
			a.mergeUnavailable(t, status)
			return
		case status.MR == nil:
			a.mergeCreateForm(t)
		default:
			a.mergeCard(t, status.MR)
		}
	})
}

// mergeUnavailable says which part is missing, because the fix differs: a remote,
// a login, a binary.
func (a *App) mergeUnavailable(t theme.Tokens, status protocol.MRStatus) {
	text := a.mergeReasonText(status.Status, status.Message)
	// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Text(text).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.MaxLines(4))
	switch status.Status {
	case "not-authenticated":
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text("glab auth login").Style(s.Font(monoFont), s.FontSize(theme.TextSmall), s.TextColor(t.Ink2))
	case "no-remote":
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.T("mrNoRemoteTip")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(3))
	}
}

// mergeCreateForm is what the tab shows before a request exists: a title to fix,
// and the two flags that change what gets opened.
func (a *App) mergeCreateForm(t theme.Tokens) {
	// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Text(i18n.T("mrNone")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
	// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	// TODO(mygo 1.0): .Style(s.Border(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Row().Style(s.Width(s.Fill), s.Height(32), s.Padding(0, 8), s.Radius(theme.RadiusControl), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft), s.Align(s.Center)).Children(func() {
		// TODO(mygo 1.0): ui.TextInputBase takes a signal in 1.0, not a pointer: keep a.changes.mrTitle in a *ui.Signal and pass it
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		field := ui.TextInput(a.bindStr(&a.changes.mrTitle)).
			Placeholder(i18n.T("mrTitle"))
		field.Style(s.Width(s.Fill), s.Height(24), s.FontSize(theme.TextSmall), s.TextColor(t.Ink))
		field.OnSubmit(func() { a.createMR() })
	})
	ui.Row().Style(s.Gap(8), s.Align(s.Center)).Children(func() {
		a.mergeFlag(t, "mrDraft", &a.changes.mrDraftTitle)
		ui.Spacer()
		a.mergeAction(t, i18n.T("mrCreate"), func() { a.createMR() })
	})
	// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Text(i18n.TF("mrFrom", map[string]any{"branch": a.changes.branch, "base": a.changes.base})).
		Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(2))
}

// mergeCard is an open request: what it is, whether it would merge, and the two
// ways out of here.
// openExternal is the browser opener, a variable so a test can watch the URL
// instead of launching a tab.
var openExternal = mygo.Shell.OpenExternal

func (a *App) mergeCard(t theme.Tokens, mr *protocol.MergeRequest) {
	ui.Row().Style(s.Gap(8), s.Align(s.Center)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text("!"+itoa(mr.IID)).Style(s.Font(monoFont), s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(mr.State).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if mr.Draft {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Orange)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("mrDraft")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Orange))
		}
	})
	// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Text(mr.Title).Style(s.FontSize(theme.TextBody), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(3))

	ui.Row().Style(s.Gap(8), s.Align(s.Center)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(mr.Source).Style(s.Font(monoFont), s.FontSize(theme.TextMicro), s.TextColor(t.Ink2), s.MaxLines(1))
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text("→").Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(mr.Target).Style(s.Font(monoFont), s.FontSize(theme.TextMicro), s.TextColor(t.Ink2), s.MaxLines(1))
	})
	ui.Row().Style(s.Gap(8), s.Align(s.Center)).Children(func() {
		label, color := i18n.T("mrUnchecked"), t.Ink3
		switch mr.Merge {
		case "mergeable":
			label, color = i18n.T("mrMergeable"), t.Green
		case "conflicted":
			label, color = i18n.T("mrConflicted"), t.Red
		}
		// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(label).Style(s.FontSize(theme.TextMicro), s.FontWeight(500), s.TextColor(color))
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if mr.Notes > 0 {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.TF("mrNotes", map[string]any{"n": mr.Notes})).
				Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
		}
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if mr.Author != "" {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(mr.Author).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
		}
	})

	ui.Row().Style(s.Gap(8), s.Align(s.Center)).Children(func() {
		if mr.WebURL != "" {
			url := mr.WebURL
			a.mergeAction(t, i18n.T("mrOpenPage"), func() { openExternal(url) })
		}
		ui.Spacer()
		a.mergeFlag(t, "mrSquash", &a.changes.mrSquash)
		iid := mr.IID
		a.mergeAction(t, i18n.T("mrMerge"), func() { a.mergeMR(iid) })
	})
}

// mergeFlag is a checkbox the width of its label: a small box, then the word.
func (a *App) mergeFlag(t theme.Tokens, key string, on *bool) {
	ui.ButtonBase().Style(s.Height(22), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Gap(8), s.Align(s.Center), s.Cursor(s.CursorPointer)).OnClick(func() {
		*on = !*on
		a.invalidate()
	}).Children(func() {
		box := ui.Row().Style(s.Width(12), s.Height(12)).Style(s.Radius(3), s.Align(s.Center), s.Justify(s.Center))
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if *on {
			// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
			box = box.Style(s.Background(t.Ink))
			box.Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Icon(icons.Check).Style(s.Width(9), s.Height(9)).Style(s.TextColor(t.Surface))
			})
		} else {
			// TODO(mygo 1.0): .Border is an attribute now: put s.Border(…) in the element's Style, given a signal or a function of the state
			box = box.Style(s.BorderWidth(1), s.BorderColor(t.LineStrong))
		}
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.T(key)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink2))
	})
}

// mergeAction is the button pair the tab uses: filled for the one that writes,
// outlined for the one that only opens a page.
func (a *App) mergeAction(t theme.Tokens, label string, click func()) {
	primary := label == i18n.T("mrMerge") || label == i18n.T("mrCreate")
	a.mergeButton(t, label, primary, click)
}

// mergeSecondaryAction is the outlined one: it opens a page or moves nothing.
func (a *App) mergeSecondaryAction(t theme.Tokens, label string, click func()) {
	a.mergeButton(t, label, false, click)
}

func (a *App) mergeButton(t theme.Tokens, label string, primary bool, click func()) {
	btn := ui.ButtonBase().Style(s.Height(24), s.Radius(theme.RadiusControl), s.Padding(0, 12), s.Align(s.Center), s.Justify(s.Center), s.Cursor(s.CursorPointer)).OnClick(click)
	if primary {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		btn = btn.Style(s.Background(t.Brand))
		btn.Children(func() {
			ui.Text(label).Style(s.FontSize(theme.TextMicro), s.FontWeight(500), s.TextColor(s.RGBA(255, 255, 255, 1)))
		})
	} else {
		// TODO(mygo 1.0): .Border is an attribute now: put s.Border(…) in the element's Style, given a signal or a function of the state
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		btn = btn.Style(s.Background(t.Field)).Style(s.BorderWidth(1), s.BorderColor(t.LineSoft))
		btn.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(label).Style(s.FontSize(theme.TextMicro), s.FontWeight(500), s.TextColor(t.Ink2))
		})
	}
}
