package app

// The branches tab: every ref in the checkout, how far each stands from the base
// this chat is measured against, and the two moves that belong in a drawer.
//
// It sits beside the patch rather than in its own drawer because both answer
// questions about one worktree, and two 460-point columns would leave the
// transcript a stripe. The footer's base readout used to be read-only on the
// argument that moving a base is a git question; the list is what changed that —
// with the branches in front of you, "measure my work from that one" is a
// sentence the window can carry without guessing which branch you meant.

import (
	"context"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/api"
	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

const (
	tabChanges  = "changes"
	tabBranches = "branches"
	tabMerge    = "merge"
	tabPipeline = "pipeline"
	// branchRowHeight leaves room for a name and one line of badges at 12.5 and
	// 11; the set-base button rides the same row.
	branchRowHeight = 44
)

// nameBranch names or renames the chat's own branch: an unpushed one is renamed
// in place, an existing one is attached, and either answer is said in the footer.
func (a *App) nameBranch() {
	conv := a.changes.conv
	name := strings.TrimSpace(a.changes.branchNameDraft)
	if a.api == nil || conv == 0 || name == "" {
		return
	}
	ctx := a.ctx
	client := a.api
	a.changes.branchBusy = true
	a.invalidate()
	go func() {
		got, err := client.SetBranchName(ctx, conv, name)
		a.post(event{kind: evBranchName, convID: conv, branchName: got, err: err})
	}()
}

// applyBranchName says what the name change did and re-reads both halves.
func (a *App) applyBranchName(conv int, got *protocol.BranchName, err error) {
	if conv != a.changes.branchConv {
		return
	}
	a.changes.branchBusy = false
	a.changes.branchRenaming = false
	a.changes.branchNameDraft = ""
	if err != nil {
		a.changes.toast = err.Error()
		a.invalidate()
		return
	}
	key := "branchNameFailed"
	switch got.Status {
	case "renamed":
		key = "branchNameRenamed"
	case "attached":
		key = "branchNameAttached"
	case "unchanged":
		key = "branchNameSame"
	case "pushed":
		key = "branchNamePushed"
	case "exists":
		key = "branchNameTaken"
	case "dirty":
		key = "branchNameDirty"
	case "invalid":
		key = "branchNameInvalid"
	case "base":
		key = "branchNameBase"
	}
	a.changes.toast = i18n.T(key)
	if got.Message != "" && got.Status == "error" {
		a.changes.toast = got.Message
	}
	a.refreshBranches()
	a.refreshChanges()
	a.invalidate()
}

// setChangesTab switches the drawer's half, reading the branches the first time
// they are asked for.
func (a *App) setChangesTab(tab string) {
	a.changes.tab = tab
	a.changes.openFile, a.changes.lines = "", nil
	if tab == tabBranches && len(a.changes.branches) == 0 {
		a.refreshBranches()
	}
	if tab == tabMerge && a.changes.mr.Status == "" {
		a.refreshMerge()
	}
	if tab == tabPipeline && a.changes.pipeline == nil && !a.changes.ciBusy {
		a.refreshPipeline()
	}
	a.invalidate()
}

// refreshBranches reads the checkout's refs. The base it measures from rides the
// reply, so the drawer never has to hold two truths about it.
func (a *App) refreshBranches() {
	if a.active == 0 {
		return
	}
	conv := a.active
	a.changes.branchConv = conv
	a.changes.branchBusy = true
	a.changes.branchFailed = ""
	a.loadWorkflow(conv)
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
		defer cancel()
		list, err := a.api.Branches(ctx, conv)
		a.post(event{kind: evBranches, convID: conv, branches: list, err: err})
	}()
}

// loadWorkflow reads the two branches this project's work walks between. The
// branches tab owns it because it is the tab about branches.
func (a *App) loadWorkflow(conv int) {
	if a.api == nil || conv == 0 {
		return
	}
	a.changes.flowConv = conv
	a.changes.flowBusy = true
	a.invalidate()
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 15*time.Second)
		defer cancel()
		got, err := a.api.Workflow(ctx, conv)
		a.post(event{kind: evWorkflow, convID: conv, workflow: &got, err: err})
	}()
}

func (a *App) applyWorkflow(conv int, got *protocol.Workflow, err error) {
	if conv != a.changes.flowConv {
		return
	}
	a.changes.flowBusy = false
	if err != nil || got == nil {
		a.invalidate()
		return
	}
	a.changes.flow = *got
	a.invalidate()
}

// saveWorkflow writes one edited branch back. The field stays open until the
// bridge answers, so a refusal can say so under it.
func (a *App) saveWorkflow(key string) {
	project := a.changes.flowProject
	value := strings.TrimSpace(a.changes.flowDraft)
	if a.api == nil || project == "" || value == "" {
		a.changes.flowEdit = ""
		a.invalidate()
		return
	}
	client := a.api
	ctx := a.ctx
	a.changes.flowBusy = true
	a.invalidate()
	go func() {
		got, err := client.SetWorkflow(ctx, project, map[string]any{key: value})
		a.post(event{kind: evWorkflowSet, text: project, workflow: &got, err: err})
	}()
}

func (a *App) applyWorkflowSet(project string, got *protocol.Workflow, err error) {
	if project != a.changes.flowProject {
		return
	}
	a.changes.flowBusy = false
	a.changes.flowEdit = ""
	a.changes.flowDraft = ""
	if err != nil {
		a.changes.branchFailed = err.Error()
		a.invalidate()
		return
	}
	a.changes.branchFailed = ""
	if got != nil {
		a.changes.flow = *got
	}
	// The strip is derived from these branches, so it is asked again.
	if conv := a.changes.flowConv; conv != 0 {
		a.loadStages(conv)
	}
	a.invalidate()
}

func (a *App) applyBranches(convID int, list *protocol.Branches, err error) {
	if convID != a.active {
		return
	}
	a.changes.branchBusy = false
	if list != nil {
		a.changes.flowProject = list.ProjectID
	}
	if err != nil {
		a.changes.branchFailed = err.Error()
		return
	}
	a.changes.branchFailed = list.Error
	a.changes.branches = list.Branches
	a.changes.branchBase = list.Base
	a.changes.branchCur = list.Current
	// The branch header names what the worktree is on; the reply is fresher than
	// the one the patch was read with.
	if list.Current != "" {
		a.changes.branch = list.Current
	}
	if list.Base != "" {
		a.changes.base = list.Base
	}
}

// setBaseTo moves what this chat's work is measured from. A base is a property
// of the chat, not of the branch, so the bridge writes it and the drawer re-reads
// both halves: every count in the other tab moves with it.
func (a *App) setBaseTo(name string) {
	if a.active == 0 || name == "" || name == a.changes.branchBase {
		return
	}
	conv := a.active
	a.changes.branchBusy = true
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
		defer cancel()
		err := a.api.SetBase(ctx, conv, name)
		a.post(event{kind: evBranchWrite, convID: conv, text: i18n.TF("baseMoved", map[string]any{"branch": name}), err: err})
	}()
}

// createBranch makes a ref without moving this worktree: switching beneath a
// running agent is exactly the surprise a drawer should not spring.
func (a *App) createBranch() {
	name := strings.TrimSpace(a.changes.branchDraft)
	if a.active == 0 || name == "" {
		return
	}
	conv := a.active
	from := a.changes.branchCur
	a.changes.branchBusy = true
	a.changes.branchDraft = ""
	a.changes.branchNaming = false
	go func() {
		ctx, cancel := context.WithTimeout(a.ctx, 20*time.Second)
		defer cancel()
		out, err := a.api.CreateBranch(ctx, conv, name, from)
		a.post(event{kind: evBranchWrite, convID: conv, branchOut: &out, err: err})
	}()
}

// applyBranchWrite reads the bridge's answer as a sentence, then re-reads the
// list: a refused move leaves everything where it was, which is what the redraw
// shows.
func (a *App) applyBranchWrite(convID int, text string, out *api.BranchResult, err error) {
	if convID != a.active {
		return
	}
	a.changes.branchBusy = false
	switch {
	case err != nil:
		a.changes.branchFailed = err.Error()
		return
	case out != nil && out.Status == "created":
		a.changes.branchFailed = ""
		a.changes.toast = i18n.TF("branchCreated", map[string]any{"name": out.Name})
	case out != nil && out.Status == "exists":
		a.changes.branchFailed = i18n.TF("branchExists", map[string]any{"name": out.Name})
		return
	case out != nil && out.Status == "invalid":
		a.changes.branchFailed = i18n.T("branchInvalid")
		return
	default:
		a.changes.branchFailed = ""
		a.changes.toast = text
	}
	a.refreshBranches()
	a.refreshChanges()
}

// changesTabs is the drawer's two halves: the patch, and the branches. An
// underline rather than a segmented track, because the two are pages of one
// document and not two values of one setting.
func (a *App) changesTabs(t theme.Tokens) {
	tabs := [4]struct{ id, label string }{
		{tabChanges, i18n.T("changesTab")},
		{tabBranches, i18n.T("branchesTab")},
		{tabMerge, i18n.T("mrTab")},
		{tabPipeline, i18n.T("ciTab")},
	}
	ui.Row().Style(s.Width(s.Fill), s.Height(30), s.Padding(0, 12), s.Gap(4), s.Align(s.End)).Children(func() {
		active := a.changes.tab
		if active == "" {
			active = tabChanges
		}
		for _, tab := range tabs {
			id, label := tab.id, tab.label
			on := active == id
			btn := ui.ButtonBase().Style(s.Height(28), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Cursor(s.CursorPointer))
			btn.Children(func() {
				color, weight := t.Ink2, 500
				if on {
					color, weight = t.Ink, 600
				}
				ui.Column().Style(s.Gap(4), s.Align(s.Center)).Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(label).Style(s.FontSize(theme.TextRow), s.FontWeight(s.Weight(weight)), s.TextColor(color), s.MaxLines(1))
					// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
					if on {
						// TODO(mygo 1.0): .Style(s.Background(t.Brand)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
						// TODO(mygo 1.0): transitions are the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…), in 1.0
						ui.Box().Key("changes-tab-bar").Style(s.Width(16), s.Height(2), s.Radius(1), s.Background(t.Brand)).Style(flyTransition("changes-tab-bar", 220, false))
					} else {
						ui.Box().Style(s.Width(16), s.Height(2))
					}
				})
			})
			btn.OnClick(func() { a.setChangesTab(id) })
		}
	})
}

// branchesBody is the list: one row per ref, base first, the checked-out branch
// next, then the rest by name — the order the bridge already sorts into.
func (a *App) branchesBody(t theme.Tokens) {
	// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	if a.changes.branchFailed != "" {
		ui.Column().Style(s.Width(s.Fill), s.Padding(0, 12)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Red)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.changes.branchFailed).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Red), s.MaxLines(3))
		})
	}
	// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	switch {
	case a.changes.branchBusy && len(a.changes.branches) == 0:
		ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
		})
		return
	case len(a.changes.branches) == 0:
		ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("branchesNone")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.MaxLines(2))
		})
		return
	}
	rows := a.changes.branches
	ui.Column().Style(s.Width(s.Fill), s.Grow(1), s.Padding(0, 8, 8, 8), s.Gap(8)).Children(func() {
		a.workflowTargets(t)
		ui.Row().Style(s.Height(22), s.Padding(0, 4), s.Gap(8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("branchesTab")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3), s.Grow(1))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.TF("baseChip", map[string]any{"branch": a.changes.branchBase})).
				Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
		})
		// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
		// TODO(mygo 1.0): ui.List takes the items and a key in 1.0, not a *ListState: ui.List(items, func(it T) K { … }, func(it T, r ui.ListRow) { … }); what ListState held are the list's methods (.Select, .SelectMany, .FollowEnd, .RowHeight…)
		ui.List(withIndex(rows), func(r indexed[protocol.BranchRef]) int { return r.I }, func(r indexed[protocol.BranchRef], _ ui.ListRow) {
			index := r.I
			a.branchRow(t, rows[index])
		}).Style(s.Grow(1), s.Width(changesWidth-16))
		a.branchesFooter(t)
	})
}

// workflowTargets is where the work goes: 提测 hands to one branch, the release
// request goes to another. Both are a project's, not a chat's, and both are
// editable here because this is the tab about branches.
func (a *App) workflowTargets(t theme.Tokens) {
	ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
		a.workflowTargetRow(t, i18n.T("flowTest"), "testBase", a.changes.flow.TestBase)
		a.workflowTargetRow(t, i18n.T("flowRelease"), "releaseTarget", a.changes.flow.ReleaseTarget)
	})
	// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
}

func (a *App) workflowTargetRow(t theme.Tokens, label, key, value string) {
	editing := a.changes.flowEdit == key
	row := ui.Row().Style(s.Width(s.Fill), s.Height(30), s.Padding(0, 4), s.Gap(8), s.Align(s.Center))
	row.Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(label).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Width(60), s.MaxLines(1))
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if editing {
			// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			// TODO(mygo 1.0): .Style(s.Border(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Row().Style(s.Grow(1), s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft), s.Align(s.Center)).Children(func() {
				// TODO(mygo 1.0): ui.TextInputBase takes a signal in 1.0, not a pointer: keep a.changes.flowDraft in a *ui.Signal and pass it
				field := ui.TextInput(a.bindStr(&a.changes.flowDraft))
				field
				field.Style(s.FontSize(theme.TextSmall), s.Height(20), s.Grow(1))
				field.OnSubmit(func() { a.saveWorkflow(key) })
			})
			return
		}
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(value).Style(s.FontSize(theme.TextSmall), s.FontWeight(500), s.TextColor(t.Ink), s.Grow(1), s.MaxLines(1))
		edit := ui.ButtonBase().Style(s.Width(22), s.Height(22)).Style(s.Radius(theme.RadiusChip), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("flowEditTip"))
		// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
		edit = edit.Style(s.Hover(s.Background(t.Field)))
		edit.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.Pencil).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.Ink3))
		})
		edit.OnClick(func() {
			a.changes.flowEdit = key
			a.changes.flowDraft = value
			a.invalidate()
		})
	})
}

func (a *App) branchRow(t theme.Tokens, row protocol.BranchRef) {
	bg := t.Surface
	if row.Current {
		bg = t.Field
	}
	// TODO(mygo 1.0): .Style(s.Background(bg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	line := ui.Row().Style(s.Width(s.Fill), s.Height(branchRowHeight), s.Padding(4, 8), s.Gap(8), s.Align(s.Center), s.Radius(theme.RadiusControl), s.Background(bg))
	line.Children(func() {
		tint := t.Ink3
		if row.Current {
			tint = t.Brand
		}
		// TODO(mygo 1.0): .Style(s.TextColor(tint)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Icon(icons.GitBranch).Style(s.Width(12), s.Height(12)).Style(s.TextColor(tint))
		ui.Column().Style(s.Grow(1), s.Gap(4)).Children(func() {
			color, weight := t.Ink2, 500
			if row.Current || row.Base {
				color, weight = t.Ink, 600
			}
			// TODO(mygo 1.0): .Style(s.TextColor(color)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(row.Name).Style(s.FontSize(theme.TextRow), s.FontWeight(s.Weight(weight)), s.TextColor(color), s.MaxLines(1))
			ui.Row().Style(s.Gap(8), s.Align(s.Center)).Children(func() {
				if row.Current {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Brand)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("branchCurrent")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Brand))
				}
				if row.Base {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("branchBase")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
				}
				if row.Owner != nil {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.TF("branchOwner", map[string]any{"conv": row.Owner.ConversationID})).
						Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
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
		// A base is the one branch the button cannot offer: it is already the
		// answer to the question it asks.
		if !row.Base && !row.Current {
			name := row.Name
			btn := ui.ButtonBase().Style(s.Height(22), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Cursor(s.CursorPointer)).Tooltip(i18n.T("branchSetBaseTip"))
			btn.Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("branchSetBase")).Style(s.FontSize(theme.TextMicro), s.FontWeight(500), s.TextColor(t.Ink3))
			})
			btn.OnClick(func() { a.setBaseTo(name) })
		}
	})
}

// branchesFooter is where a branch is made: a name, and a key.
func (a *App) branchesFooter(t theme.Tokens) {
	// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	if a.changes.toast != "" {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(a.changes.toast).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(2), s.Padding(4, 8))
	}
	// TODO(mygo 1.0): .Style(s.Background(t.Line)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.Line))
	ui.Column().Style(s.Width(s.Fill), s.Padding(8, 8, 0, 8), s.Gap(8)).Children(func() {
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.changes.branchNaming {
			// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			// TODO(mygo 1.0): .Style(s.Border(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Row().Style(s.Width(s.Fill), s.Height(34), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(8), s.Align(s.Center), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft)).Children(func() {
				// TODO(mygo 1.0): ui.TextInputBase takes a signal in 1.0, not a pointer: keep a.changes.branchDraft in a *ui.Signal and pass it
				field := ui.TextInput(a.bindStr(&a.changes.branchDraft)).
					Placeholder(i18n.T("branchPlaceholder"))
				field.Style(s.FontSize(theme.TextRow), s.Height(24), s.Grow(1), s.Font(monoFont))
				field.OnSubmit(func() { a.createBranch() })
				field.AutoFocus()
			})
			ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.TF("branchFrom", map[string]any{"branch": a.changes.branchCur})).
					Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Grow(1), s.MaxLines(1))
				cancel := ui.ButtonBase().Style(s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Cursor(s.CursorPointer))
				cancel.Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("cancel")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
				})
				cancel.OnClick(func() {
					a.changes.branchNaming = false
					a.changes.branchDraft = ""
				})
				// TODO(mygo 1.0): .Style(s.Background(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				create := ui.ButtonBase().Style(s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 12), s.Cursor(s.CursorPointer), s.Background(t.Ink))
				create.Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("branchCreate")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Surface))
				})
				create.OnClick(func() { a.createBranch() })
			})
			return
		}
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.changes.branchRenaming {
			// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			// TODO(mygo 1.0): .Style(s.Border(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Row().Style(s.Width(s.Fill), s.Height(34), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(8), s.Align(s.Center), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft)).Children(func() {
				// TODO(mygo 1.0): ui.TextInputBase takes a signal in 1.0, not a pointer: keep a.changes.branchNameDraft in a *ui.Signal and pass it
				field := ui.TextInput(a.bindStr(&a.changes.branchNameDraft)).
					Placeholder(i18n.T("branchNamePlaceholder"))
				field.Style(s.FontSize(theme.TextRow), s.Height(24), s.Grow(1), s.Font(monoFont))
				field.OnSubmit(func() { a.nameBranch() })
				field.AutoFocus()
			})
			ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("branchNameHint")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Grow(1), s.MaxLines(2))
				cancel := ui.ButtonBase().Style(s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Cursor(s.CursorPointer))
				cancel.Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("cancel")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
				})
				cancel.OnClick(func() {
					a.changes.branchRenaming = false
					a.changes.branchNameDraft = ""
				})
				// TODO(mygo 1.0): .Style(s.Background(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				apply := ui.ButtonBase().Style(s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 12), s.Cursor(s.CursorPointer), s.Background(t.Ink))
				apply.Children(func() {
					// TODO(mygo 1.0): .Style(s.TextColor(t.Surface)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(i18n.T("branchNameApply")).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Surface))
				})
				apply.OnClick(func() { a.nameBranch() })
			})
			return
		}
		// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		// TODO(mygo 1.0): .Style(s.Border(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		nameRow := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(28), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(8), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft))
		nameRow.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.GitBranch).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink2))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("branchNameOpen")).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink2))
		})
		nameRow.OnClick(func() {
			a.changes.branchRenaming = true
			a.changes.branchNameDraft = a.changes.branchCur
			a.invalidate()
		})
		// TODO(mygo 1.0): .Style(s.Background(t.Field)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		// TODO(mygo 1.0): .Style(s.Border(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		newBranch := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(28), s.Radius(theme.RadiusControl), s.Padding(0, 8), s.Gap(8), s.Justify(s.Center), s.Align(s.Center), s.Cursor(s.CursorPointer), s.Background(t.Field), s.BorderWidth(1), s.BorderColor(t.LineSoft))
		newBranch.Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Icon(icons.Plus).Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink2))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("branchNew")).Style(s.FontSize(theme.TextRow), s.FontWeight(500), s.TextColor(t.Ink2))
		})
		newBranch.OnClick(func() {
			a.changes.branchNaming = true
			a.changes.branchDraft = ""
			a.invalidate()
		})
	})
}
