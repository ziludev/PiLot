package app

import (
	"context"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// TODO(mygo 1.0): ui.ListState is gone: List takes items, a key and a row function; selection is a *ui.Signal[K] or a *ui.Set[K]
// The projects drawer: the repositories a chat can live in. It is the one place
// where the bridge's own catalogue is visible, because a chat's worktree is
// under one of these and no chat can say which without asking.
type projectsPanel struct {
	open   bool
	loaded bool
	seq    int
	failed string
	items  []protocol.Project
	// path is what the footer's field holds; adding is the write in flight.
	path   string
	adding bool
	// busyID is the project whose removal is in flight.
	busyID string
	result string
	bad    bool

	// strays are the checkouts the project's sessions left behind: work no chat
	// is showing, one button away from being adopted by a new one.
	strays     []protocol.Worktree
	straysFor  string
	straysSeq  int
	straysBusy bool
	straysFail string
	strayList  ui.ListState
	// adopting is the directory whose adopt is in flight.
	adopting string
}

func (a *App) toggleProjects() {
	if a.projects.open {
		a.projects.open = false
		a.invalidate()
		return
	}
	a.projects.open = true
	// One drawer on the right at a time: 460 points does not hold two columns
	// of detail.
	a.changes.open = false
	a.mem.open = false
	a.tl.open = false
	a.loadProjects()
	a.loadStrays()
	a.invalidate()
}

func (a *App) loadProjects() {
	seq := a.projects.seq + 1
	a.projects.seq = seq
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 10*time.Second)
		defer cancel()
		items, err := a.api.Projects(ctx)
		a.post(event{kind: evProjects, seq: seq, projects: items, err: err})
	}()
}

func (a *App) applyProjects(seq int, items []protocol.Project, err error) {
	if seq != a.projects.seq {
		return
	}
	a.projects.loaded = true
	if err != nil {
		a.projects.failed = err.Error()
		a.invalidate()
		return
	}
	a.projects.failed = ""
	a.projects.items = items
	a.invalidate()
}

// addProject registers the path in the footer's field. A refusal says which
// kind it was — not a repo, no such folder, already there — because those need
// different things from the person reading them.
func (a *App) addProject() {
	path := strings.TrimSpace(a.projects.path)
	if path == "" || a.projects.adding {
		return
	}
	a.projects.adding = true
	a.projects.result, a.projects.bad = "", false
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
		defer cancel()
		out, err := a.api.AddProject(ctx, path)
		text, bad := projectAdded(out, path, err)
		a.post(event{kind: evProjectAdd, text: text, writeBad: bad, path: path})
	}()
}

func (a *App) applyProjectAdd(path, text string, bad bool) {
	a.projects.adding = false
	a.projects.result, a.projects.bad = text, bad
	if !bad {
		a.projects.path = ""
		a.loadProjects()
	}
	a.invalidate()
}

func projectAdded(out protocol.ProjectOpen, path string, err error) (string, bool) {
	if err != nil {
		return failed(err), true
	}
	switch out.Status {
	case "added":
		name := path
		if out.Project != nil && out.Project.Name != "" {
			name = out.Project.Name
		}
		return i18n.TF("projectAdded", map[string]any{"name": name}), false
	case "exists":
		name := path
		if out.Project != nil && out.Project.Name != "" {
			name = out.Project.Name
		}
		return i18n.TF("projectExists", map[string]any{"name": name}), false
	case "not-a-repo":
		return i18n.TF("projectNotRepo", map[string]any{"path": path}), true
	case "missing":
		return i18n.TF("projectMissing", map[string]any{"path": path}), true
	}
	return failedString(i18n.T("projectAddFailed")), true
}

// removeProject forgets a project. The chats in it move to the built-in
// sandbox, which is worth saying out loud: they do not disappear, they move.
func (a *App) removeProject(p protocol.Project) {
	if p.Builtin || a.projects.busyID != "" {
		return
	}
	a.projects.busyID = p.ID
	a.projects.result, a.projects.bad = "", false
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
		defer cancel()
		out, err := a.api.RemoveProject(ctx, p.ID)
		text, bad := projectRemoved(p, out, err)
		a.post(event{kind: evProjectRemove, text: text, writeBad: bad})
	}()
}

func projectRemoved(p protocol.Project, out protocol.ProjectRemoved, err error) (string, bool) {
	if err != nil {
		return failed(err), true
	}
	switch out.Status {
	case "removed":
		if out.MovedChats > 0 {
			return i18n.TF("projectRemovedMoved", map[string]any{"name": p.Name, "n": out.MovedChats}), false
		}
		return i18n.TF("projectRemoved", map[string]any{"name": p.Name}), false
	case "builtin":
		return i18n.T("projectRemoveBuiltin"), true
	}
	return i18n.T("projectRemoveMissing"), true
}

func (a *App) applyProjectRemove(text string, bad bool) {
	a.projects.busyID = ""
	a.projects.result, a.projects.bad = text, bad
	if !bad {
		a.loadProjects()
	}
	a.invalidate()
}

// openProjectChat starts a chat in a project's worktree: the whole reason the
// drawer lists them.
func (a *App) openProjectChat(p protocol.Project) {
	a.projects.open = false
	a.newChatIn(p.ID)
}

func (a *App) projectsView(t theme.Tokens) {
	// TODO(mygo 1.0): .Style(s.Border(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	// TODO(mygo 1.0): .Style(s.Background(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Column().Style(s.Width(memWidth), s.Shrink(1), s.MinWidth(260), s.Height(s.Fill), s.Radius(theme.RadiusWindow), s.BorderWidth(1), s.BorderColor(t.Line), s.Background(t.Surface), s.Overflow(s.Clip)).
		Children(func() {
			a.projectsHeader(t)
			// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Box().Style(s.Width(memWidth), s.Height(1), s.Background(t.Line))
			a.projectList(t)
			// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
			a.straysSection(t)
			a.projectsFooter(t)
		})
}

func (a *App) projectsHeader(t theme.Tokens) {
	// DragWindow: the drawer sits at the top too, so its header drags as well.
	ui.Row().Style(s.Width(s.Fill), s.Height(48), s.Padding(0, 12), s.Align(s.Center), s.Gap(8)).
		DragWindow().Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.T("projects")).Style(s.FontSize(theme.TextTitle), s.FontWeight(500), s.TextColor(t.Ink), s.MaxLines(1))
		ui.Spacer()
		reload := ui.ButtonBase().Style(s.Width(20), s.Height(20), s.Radius(theme.RadiusChip), s.Cursor(s.CursorPointer)).
			Tooltip(i18n.T("refresh"))
		reload.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.Clock).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.MutedFg))
		})
		reload.OnClick(func() { a.loadProjects() })
		close := ui.ButtonBase().Style(s.Width(20), s.Height(20), s.Radius(theme.RadiusChip), s.Cursor(s.CursorPointer))
		close.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text("×").Style(s.FontSize(theme.TextTitle), s.TextColor(t.MutedFg))
		})
		close.OnClick(func() { a.projects.open = false; a.invalidate() })
	})
}

func (a *App) projectList(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Padding(4, 8), s.Gap(4)).Children(func() {
		// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		switch {
		case a.projects.failed != "":
			// TODO(mygo 1.0): .Style(s.TextColor(t.Destructive)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.projects.failed).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Destructive), s.Padding(8, 8), s.MaxLines(4))
			return
		case !a.projects.loaded:
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.Padding(8, 8))
			return
		case len(a.projects.items) == 0:
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("projectEmpty")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.Padding(8, 8), s.MaxLines(4))
			return
		}
		for _, p := range a.projects.items {
			project := p
			a.projectRow(t, project)
		}
	})
}

// projectRow is one repository. Clicking it starts a chat there; the × on a
// project that was added by hand forgets it. The built-in sandbox has no ×,
// because a bridge with no project at all has nowhere to put a chat.
func (a *App) projectRow(t theme.Tokens, p protocol.Project) {
	row := ui.Row().Style(s.Width(s.Fill), s.Height(38), s.Padding(0, 8), s.Radius(theme.RadiusChip), s.Gap(8), s.Align(s.Center), s.Cursor(s.CursorPointer))
	// The × only exists under the pointer, so a list of projects does not read
	// as a list of delete buttons.
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	hovered := row.Hovered()
	if hovered {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		row = row.Style(s.Background(t.SidebarAccent))
	}
	row.OnClick(func() { a.openProjectChat(p) })
	row.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.Folder).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.MutedFg))
		ui.Column().Style(s.Grow(1), s.Shrink(1), s.Gap(4)).Children(func() {
			name := p.Name
			if p.Builtin {
				name += " · " + i18n.T("projectBuiltin")
			}
			// TODO(mygo 1.0): .Style(s.TextColor(t.Foreground)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(name).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Foreground), s.MaxLines(1))
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(p.Path).Style(s.FontSize(theme.TextFine), s.TextColor(t.MutedFg), s.MaxLines(1))
		})
		if p.Builtin {
			return
		}
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.projects.busyID == p.ID {
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.Clock).Style(s.Width(10), s.Height(10)).Style(s.TextColor(t.MutedFg))
			return
		}
		if !hovered {
			return
		}
		forget := ui.ButtonBase().Style(s.Width(18), s.Height(18), s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).
			Tooltip(i18n.T("projectForget"))
		forget.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text("×").Style(s.FontSize(theme.TextRow), s.TextColor(t.MutedFg))
		})
		forget.OnClick(func() { a.removeProject(p) })
	})
}

func (a *App) projectsFooter(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Padding(8, 12, 12, 12), s.Gap(8)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.T("projectAddHint")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(2))
		ui.Row().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
			// TODO(mygo 1.0): ui.TextInputBase takes a signal in 1.0, not a pointer: keep a.projects.path in a *ui.Signal and pass it
			// TODO(mygo 1.0): .Style(s.Background(t.SidebarAccent)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			field := ui.TextInputBase(&a.projects.path).
				Placeholder(i18n.T("projectAddPlaceholder")).Style(s.FontSize(theme.TextSmall), s.Height(26), s.Padding(0, 8), s.Radius(theme.RadiusChip), s.Background(t.SidebarAccent))

			field.OnSubmit(func() { a.addProject() })
			a.writeButtonIn(t, i18n.T("projectAdd"), a.projects.adding, a.addProject)
		})
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.projects.result != "" {
			color := t.MutedFg
			if a.projects.bad {
				color = t.Destructive
			}
			// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.projects.result).Style(s.FontSize(theme.TextMicro), s.TextColor(color), s.MaxLines(4))
		}
	})
}

// writeButtonIn is a small solid button for a drawer's footer: the same shape
// as the settings dialogs' buttons, sized for a column of text.
func (a *App) writeButtonIn(t theme.Tokens, label string, busy bool, fn func()) {
	if busy {
		label = i18n.T("projectAdding")
	}
	btn := ui.ButtonBase().Style(s.Height(26), s.Padding(0, 12), s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center))
	if busy {
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		btn = btn.Style(s.Background(t.Secondary))
	} else {
		// TODO(mygo 1.0): .Cursor is an attribute now: put s.Cursor(…) in the element's Style, given a signal or a function of the state
		// TODO(mygo 1.0): .Background is an attribute now: put s.Background(…) in the element's Style, given a signal or a function of the state
		btn = btn.Style(s.Background(t.Primary)).Style(s.Cursor(s.CursorPointer))
	}
	btn.Children(func() {
		color := t.PrimaryFg
		if busy {
			color = t.Foreground
		}
		// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(label).Style(s.FontSize(theme.TextSmall), s.TextColor(color), s.MaxLines(1))
	})
	if !busy {
		btn.OnClick(fn)
	}
}
