package app

// 遗留工作区: the checkouts a project's sessions left in .worktrees/.
//
// Nothing deletes a worktree while it holds unmerged work, so a reset, a lost
// chat or a botched migration leaves the work sitting on disk with no window
// showing it. The section answers the only two questions worth asking about such
// a directory — whose branch is it, and is the work already merged — and offers
// the one move that costs nothing: a new chat working in that same directory.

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

// straysProject is the project whose leftovers are shown: the one the open chat
// lives in. A chat with no project lands in the bridge's built-in workspace, and
// an empty id is how the endpoint asks for that.
func (a *App) straysProject() string {
	if surface := a.surfaceOf(a.active); surface != nil {
		return surface.ProjectID
	}
	return ""
}

// loadStrays reads them. The drawer asks on open and on the refresh button;
// nothing polls, because a leftover checkout does not appear on its own.
func (a *App) loadStrays() {
	project := a.straysProject()
	seq := a.projects.straysSeq + 1
	a.projects.straysSeq = seq
	a.projects.straysFor = project
	a.projects.straysBusy = true
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
		defer cancel()
		rows, err := a.api.Worktrees(ctx, project)
		a.post(event{kind: evStrays, seq: seq, text: project, worktrees: rows, err: err})
	}()
}

func (a *App) applyStrays(seq int, project string, rows []protocol.Worktree, err error) {
	if seq != a.projects.straysSeq || project != a.projects.straysFor {
		return
	}
	a.projects.straysBusy = false
	if err != nil {
		a.projects.straysFail = err.Error()
		a.invalidate()
		return
	}
	a.projects.straysFail = ""
	a.projects.strays = rows
	a.invalidate()
}

// adoptStray opens a checkout as a chat. The directory and the branch stay where
// they are — the point is the work, not a new copy of it.
func (a *App) adoptStray(row protocol.Worktree) {
	if a.projects.adopting != "" {
		return
	}
	project := a.projects.straysFor
	a.projects.adopting = row.Dir
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 40*time.Second)
		defer cancel()
		out, err := a.api.AdoptWorktree(ctx, project, row.Dir)
		a.post(event{kind: evAdopt, path: row.Dir, convID: out.ConversationID, err: err})
	}()
}

func (a *App) applyAdopt(dir string, convID int, err error) {
	a.projects.adopting = ""
	if err != nil {
		a.projects.failed = err.Error()
		a.invalidate()
		return
	}
	a.projects.failed = ""
	// The new chat has no surface until the bridge's state is read again, so the
	// window learns about it the same way it learns about any other: a refresh,
	// then the selection it was asked to make.
	a.requestRefresh()
	a.post(event{kind: evSelect, convID: convID})
	a.loadStrays()
	a.invalidate()
}

func (a *App) straysSection(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Padding(0, 8), s.Gap(4)).Children(func() {
		ui.Row().Style(s.Height(26), s.Padding(0, 4), s.Gap(8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("straysTitle")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if n := len(a.projects.strays); n > 0 {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(itoa(n)).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
			}
			ui.Spacer()
			reload := ui.ButtonBase().Style(s.Width(20), s.Height(20)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("refresh"))
			reload.Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Icon(icons.RefreshCw).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.Ink3))
			})
			reload.OnClick(func() { a.loadStrays() })
		})
		// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		switch {
		case a.projects.straysFail != "":
			// TODO(mygo 1.0): .Style(s.TextColor(t.Red)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.projects.straysFail).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Red), s.Padding(4, 4), s.MaxLines(3))
			return
		case a.projects.straysBusy && len(a.projects.strays) == 0:
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Padding(4, 4))
			return
		case len(a.projects.strays) == 0:
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("straysNone")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Padding(4, 4), s.MaxLines(3))
			return
		}
		rows := a.projects.strays
		// TODO(mygo 1.0): ui.List takes the items and a key in 1.0, not a *ListState: ui.List(items, func(it T) K { … }, func(it T, r ui.ListRow) { … }); what ListState held are the list's methods (.Select, .SelectMany, .FollowEnd, .RowHeight…)
		ui.List(withIndex(rows), func(r indexed[protocol.Worktree]) int { return r.I }, func(r indexed[protocol.Worktree], _ ui.ListRow) {
			index := r.I
			a.strayRow(t, rows[index])
		}).Style(s.Grow(1), s.Width(memWidth-12))
	})
}

// strayRow is one checkout. The branch is the name; the line under it says what
// adopting it would walk into.
func (a *App) strayRow(t theme.Tokens, row protocol.Worktree) {
	line := ui.Row().Style(s.Width(s.Fill), s.Height(44), s.Padding(4, 8), s.Gap(8), s.Align(s.Center), s.Radius(theme.RadiusControl))
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	line = line.Style(s.Hover(s.Background(t.Hover)))
	line.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.Folder).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
		ui.Column().Style(s.Grow(1), s.Gap(4)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(row.Branch).Style(s.Font(monoFont), s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
			ui.Row().Style(s.Gap(8), s.Align(s.Center)).Children(func() {
				if row.ConversationID != nil {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.TF("strayOwner", map[string]any{"conv": *row.ConversationID})).
						Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
				} else {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("strayOrphan")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
				}
				if row.Merged {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("strayMerged")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
				}
				if row.Dirty {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Orange)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("strayDirty")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Orange))
				}
				if row.Ahead > 0 {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Green)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text("+"+itoa(row.Ahead)).Style(s.Font(monoFont), s.FontSize(theme.TextMicro), s.TextColor(t.Green))
				}
				if row.Behind > 0 {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text("−"+itoa(row.Behind)).Style(s.Font(monoFont), s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
				}
			})
		})
		dir := row.Dir
		busy := a.projects.adopting == dir
		label := i18n.T("strayAdopt")
		if busy {
			label = i18n.T("loading")
		}
		btn := ui.ButtonBase().Style(s.Height(22), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("strayAdoptTip"))
		btn.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(label).Style(s.FontSize(theme.TextMicro), s.FontWeight(500), s.TextColor(t.Ink3))
		})
		if !busy {
			btn.OnClick(func() { a.adoptStray(row) })
		}
	})
}
