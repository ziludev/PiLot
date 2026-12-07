package app

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/theme"
)

// The comparison base: what a chat's work is measured against. It decides which
// files count as changed, which commits count as unmerged, and where 合并 lands.
//
// It is shown, not offered. Every repository this window writes to merges back
// into the branch the chat was cut from, so a picker would have no use beyond
// making the drawer describe the branch wrongly: a base set to something the
// worktree was not cut from turns every commit into an unmerged one and every
// file into a change. A readout next to the verbs keeps a person honest about
// what the numbers mean without inviting that mistake. Moving a base is a git
// question, answered in git.

// baseChip is the footer's first line: what the numbers below are measured from.
func (a *App) baseChip(t theme.Tokens) {
	ui.Row().Style(s.Height(20), s.Padding(0, 4), s.Gap(4), s.Align(s.Center)).
		Tooltip(i18n.T("baseTooltip")).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.TF("baseChip", map[string]any{"branch": a.changes.base})).
			Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1))
	})
}
