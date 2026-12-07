package app

import (
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// The pipeline tab: the branch's latest run, its jobs grouped by stage, and one
// job's log when a row is clicked. Reading is a GET on the drawer's own
// conversation, so the answer lands back on the chat it was asked for.

// jobStatusTone is the dot beside a job: the same colours the transcript uses
// for a step that worked, failed or is still going.
func jobStatusTone(t theme.Tokens, status string) s.Color {
	switch status {
	case "success":
		return t.Green
	case "failed":
		return t.Red
	case "running", "pending":
		return t.Brand
	case "canceled", "cancelled":
		return t.Ink3
	case "manual":
		return t.Orange
	case "skipped":
		return t.Ink3
	}
	return t.Ink3
}

// refreshPipeline reads the branch's latest run for the drawer's conversation.
func (a *App) refreshPipeline() {
	conv := a.changes.conv
	if a.api == nil || conv == 0 {
		return
	}
	ctx := a.ctx
	client := a.api
	a.changes.ciConv = conv
	a.changes.ciBusy = true
	a.invalidate()
	go func() {
		got, err := client.Pipeline(ctx, conv)
		a.post(event{kind: evPipeline, convID: conv, pipeline: got, err: err})
	}()
}

// applyPipeline takes the read's answer only for the chat it was read for.
func (a *App) applyPipeline(conv int, got *protocol.Pipeline, err error) {
	if conv != a.changes.ciConv {
		return
	}
	a.changes.ciBusy = false
	if err != nil {
		a.changes.ciFailed = err.Error()
		a.invalidate()
		return
	}
	a.changes.ciFailed = ""
	a.changes.pipeline = got
	a.invalidate()
}

// openJob swaps the stage list for one job's log and reads it.
func (a *App) openJob(jobID int) {
	conv := a.changes.conv
	if a.api == nil || conv == 0 || jobID == 0 {
		return
	}
	ctx := a.ctx
	client := a.api
	a.changes.openJob = jobID
	a.changes.ciLog = ""
	a.changes.ciLogCut = false
	a.changes.ciLogBusy = true
	a.changes.ciLogFailed = ""
	a.invalidate()
	go func() {
		log, err := client.JobLog(ctx, conv, jobID, 120)
		a.post(event{kind: evJobLog, convID: conv, jobID: jobID, text: logText(log), logCut: logCut(log), logTail: logBodyOrErr(log, err), err: err})
	}()
}

// logText and friends keep applyJobLog readable: the read returns the log and
// the error beside it, and the drawer shows whichever arrived.
func logText(got *protocol.JobTrace) string {
	if got == nil {
		return ""
	}
	return stripANSI(got.Text)
}

func logCut(got *protocol.JobTrace) bool {
	return got != nil && got.Cut
}

func logBodyOrErr(got *protocol.JobTrace, err error) string {
	if err == nil {
		return ""
	}
	if got != nil && got.Message != "" {
		return got.Message
	}
	return err.Error()
}

// applyJobLog lands a log on the job it was read for.
func (a *App) applyJobLog(jobID int, text string, cut bool, failed string) {
	// A log for a job the drawer has already left is stale.
	if jobID != a.changes.openJob {
		return
	}
	a.changes.ciLogBusy = false
	a.changes.ciLog = text
	a.changes.ciLogCut = cut
	a.changes.ciLogFailed = failed
	a.invalidate()
}

// pipelineWrite retries or cancels, then re-reads so the tab shows the new state.
func (a *App) pipelineWrite(action string, jobID, pipelineID int) {
	conv := a.changes.conv
	if a.api == nil || conv == 0 {
		return
	}
	ctx := a.ctx
	client := a.api
	a.changes.ciWriteBusy = true
	a.invalidate()
	go func() {
		got, err := client.PipelineWrite(ctx, conv, action, jobID, pipelineID)
		a.post(event{kind: evPipelineWrite, convID: conv, text: writeStatus(got, err), err: err})
	}()
}

// writeStatus is what the tab says after a write: the status it got, or the error.
func writeStatus(got *protocol.PipelineWrite, err error) string {
	if got == nil {
		if err != nil {
			return err.Error()
		}
		return ""
	}
	return got.Status
}

// applyPipelineWrite clears the write spinner, says what happened, and re-reads.
func (a *App) applyPipelineWrite(status string) {
	a.changes.ciWriteBusy = false
	a.changes.toast = status
	if status == "ok" || status == "retried" || status == "canceled" {
		// A retry is a new run: the stage strip's release step depends on it, so
		// all of it is read again instead of showing the run that was retried.
		a.refreshPipeline()
		a.refreshMerge()
		if conv := a.changes.conv; conv != 0 {
			a.loadStages(conv)
		}
		if a.changes.openJob != 0 {
			a.openJob(a.changes.openJob)
		}
	}
	a.invalidate()
}

// ciRow is one line of the stage list: a stage heading or a job under it.
type ciRow struct {
	stage string
	job   *protocol.PipelineJob
}

// ciRows flattens the run into the rows the list draws, stages first seen first.
func (a *App) ciRows() []ciRow {
	got := a.changes.pipeline
	if got == nil || got.Pipeline == nil {
		return nil
	}
	rows := make([]ciRow, 0, len(got.Jobs)+len(got.Stages))
	for _, stage := range got.Stages {
		rows = append(rows, ciRow{stage: stage})
		for i := range got.Jobs {
			if got.Jobs[i].Stage == stage {
				rows = append(rows, ciRow{job: &got.Jobs[i]})
			}
		}
	}
	return rows
}

// pipelineBody is the tab: the run, its stages, or one job's log.
func (a *App) pipelineBody(t theme.Tokens) {
	if a.changes.openJob != 0 {
		a.jobLogView(t)
		return
	}
	// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	switch {
	case a.changes.ciBusy && a.changes.pipeline == nil:
		ui.Row().Style(s.Width(s.Fill), s.Padding(12, 12), s.Gap(8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Spinner().Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
		})
		return
	case a.changes.ciFailed != "":
		// TODO(mygo 1.0): .Style(s.TextColor(t.Red)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(a.changes.ciFailed).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Red), s.Padding(12, 12), s.MaxLines(4))
		return
	case a.changes.pipeline == nil:
		return
	}
	got := a.changes.pipeline
	if got.Status != "ok" {
		a.pipelineUnavailable(t, got)
		return
	}
	// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	if got.Pipeline == nil {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.T("ciNone")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.Padding(12, 12), s.MaxLines(3))
		return
	}
	a.pipelineHead(t, got)
	rows := a.ciRows()
	ui.Column().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		// TODO(mygo 1.0): ui.List takes the items and a key in 1.0, not a *ListState: ui.List(items, func(it T) K { … }, func(it T, r ui.ListRow) { … }); what ListState held are the list's methods (.Select, .SelectMany, .FollowEnd, .RowHeight…)
		ui.List(withIndex(rows), func(r indexed[ciRow]) int { return r.I }, func(r indexed[ciRow], _ ui.ListRow) {
			row := r.I
			if rows[row].job == nil {
				a.stageRow(t, rows[row].stage)
				return
			}
			a.jobRow(t, *rows[row].job)
		}).Style(s.Grow(1), s.Width(changesWidth-16))
	})
	a.pipelineFooter(t, got)
}

// pipelineUnavailable says which condition stopped the read.
func (a *App) pipelineUnavailable(t theme.Tokens, got *protocol.Pipeline) {
	key := "ciFailed"
	switch got.Status {
	case "not-authenticated":
		key = "mrNeedLogin"
	case "no-glab":
		key = "mrNoGlab"
	case "no-remote":
		key = "mrNoRemote"
	case "not-gitlab":
		key = "mrNotGitlab"
	case "detached":
		key = "mrDetached"
	}
	ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12), s.Gap(4)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(i18n.T(key)).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink2), s.MaxLines(3))
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if got.Message != "" {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(got.Message).Style(s.Font(monoFont), s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(3))
		}
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if got.Status == "not-authenticated" {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink2)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text("glab auth login").Style(s.Font(monoFont), s.FontSize(theme.TextSmall), s.TextColor(t.Ink2))
		}
	})
}

// pipelineHead is the run itself: id, status, what it ran on.
func (a *App) pipelineHead(t theme.Tokens, got *protocol.Pipeline) {
	run := got.Pipeline
	ui.Column().Style(s.Width(s.Fill), s.Padding(12, 12, 8, 12), s.Gap(4)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Gap(8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): .Style(s.Background(jobStatusTone(t, run.Status))) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(jobStatusTone(t, run.Status)))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text("#"+itoa(run.ID)).Style(s.Font(monoFont), s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.ciStatusText(run.Status)).Style(s.FontSize(theme.TextRow), s.FontWeight(600), s.TextColor(t.Ink))
			ui.Spacer()
			if run.WebURL != "" {
				a.mergeAction(t, i18n.T("ciOpenPage"), func() { openExternal(run.WebURL) })
			}
		})
		ui.Row().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(shortSHA(run.SHA)).Style(s.Font(monoFont), s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if run.Source != "" {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text("· "+run.Source).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3))
			}
		})
	})
	// TODO(mygo 1.0): .Style(s.Background(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.LineSoft))
}

// ciStatusText is the status in words, reused for the run and for a job.
func (a *App) ciStatusText(status string) string {
	switch status {
	case "success", "passed":
		return i18n.T("ciPassed")
	case "failed":
		return i18n.T("ciFailedShort")
	case "running":
		return i18n.T("ciRunning")
	case "pending":
		return i18n.T("ciPending")
	case "canceled", "cancelled":
		return i18n.T("ciCanceled")
	case "manual":
		return i18n.T("ciManual")
	case "skipped":
		return i18n.T("ciSkipped")
	}
	return status
}

// stageRow is one stage's heading in the list.
func (a *App) stageRow(t theme.Tokens, stage string) {
	ui.Row().Style(s.Width(s.Fill), s.Height(26), s.Padding(8, 4), s.Align(s.Center)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(stage).Style(s.FontSize(theme.TextMicro), s.FontWeight(600), s.TextColor(t.Ink3))
	})
}

// jobRow is one job: its dot, name and either how long it took or what it is doing.
func (a *App) jobRow(t theme.Tokens, job protocol.PipelineJob) {
	row := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(28), s.Radius(theme.RadiusChip), s.Padding(0, 16), s.Gap(8), s.Align(s.Center), s.Justify(s.Start))
	// TODO(mygo 1.0): Hovered() is gone: style the hover with s.Hover(…), or follow it with .OnHover(func(in bool) { … })
	row = row.Style(s.Hover(s.Background(t.Hover)))
	row.OnClick(func() { a.openJob(job.ID) })
	row.Children(func() {
		// TODO(mygo 1.0): .Style(s.Background(jobStatusTone(t, job.Status))) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(jobStatusTone(t, job.Status)))
		// One string holds the name and its note: a text beside a growing
		// sibling inside a list row is not painted.
		note := a.ciStatusText(job.Status)
		if job.Duration != nil {
			note = durationText(*job.Duration)
		} else if job.AllowFailure && job.Status == "failed" {
			note = i18n.T("ciAllowed")
		}
		// TODO(mygo 1.0): .Style(s.TextColor(branchTextColor(t, job.Status))) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(job.Name+"  "+note).Style(s.FontSize(theme.TextRow), s.TextColor(branchTextColor(t, job.Status)), s.MaxLines(1))
	})
}

// branchTextColor keeps a failed job's name readable: the dot already carries red.
func branchTextColor(t theme.Tokens, status string) s.Color {
	if status == "success" || status == "failed" {
		return t.Ink
	}
	return t.Ink2
}

// durationText writes seconds the way a person reads them.
func durationText(seconds float32) string {
	if seconds < 60 {
		return itoa(int(seconds)) + "s"
	}
	minutes := int(seconds) / 60
	return itoa(minutes) + "m" + itoa(int(seconds)%60) + "s"
}

// shortSHA is the first seven characters, which is what fits and what people say.
func shortSHA(sha string) string {
	if len(sha) <= 7 {
		return sha
	}
	return sha[:7]
}

// pipelineFooter offers the whole-run actions, and says what the last write did.
func (a *App) pipelineFooter(t theme.Tokens, got *protocol.Pipeline) {
	run := got.Pipeline
	if run == nil {
		return
	}
	ui.Row().Style(s.Width(s.Fill), s.Padding(8, 12, 12, 12), s.Gap(8), s.Align(s.Center)).Children(func() {
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.changes.ciWriteBusy {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Spinner().Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
		}
		switch run.Status {
		case "failed", "canceled", "cancelled":
			a.mergeSecondaryAction(t, i18n.T("ciRetry"), func() { a.pipelineWrite("retry", 0, run.ID) })
		case "running", "pending":
			a.mergeSecondaryAction(t, i18n.T("ciCancel"), func() { a.pipelineWrite("cancel", 0, run.ID) })
		}
		ui.Spacer()
		// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		if a.changes.toast != "" {
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.changes.toast).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.MaxLines(1))
		}
	})
}

// jobLogView is one job's log, the way the tail command would show it.
func (a *App) jobLogView(t theme.Tokens) {
	job := a.ciJob(a.changes.openJob)
	ui.Column().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Height(34), s.Padding(0, 12), s.Gap(8), s.Align(s.Center)).Children(func() {
			// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			if job != nil {
				// TODO(mygo 1.0): .Style(s.Background(jobStatusTone(t, job.Status))) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Box().Style(s.Width(6), s.Height(6), s.Radius(3), s.Background(jobStatusTone(t, job.Status)))
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(job.Name).Style(s.FontSize(theme.TextRow), s.FontWeight(600), s.TextColor(t.Ink), s.MaxLines(1))
			}
			ui.Spacer()
			if job != nil && (job.Status == "failed" || job.Status == "canceled" || job.Status == "cancelled") {
				a.mergeSecondaryAction(t, i18n.T("ciRetry"), func() { a.pipelineWrite("retry", job.ID, 0) })
			}
			a.mergeSecondaryAction(t, i18n.T("ciJobs"), func() {
				a.changes.openJob = 0
				a.changes.ciLog = ""
				a.invalidate()
			})
		})
		// TODO(mygo 1.0): .Style(s.Background(t.LineSoft)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Box().Style(s.Width(s.Fill), s.Height(1), s.Background(t.LineSoft))
		// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
		switch {
		case a.changes.ciLogBusy && a.changes.ciLog == "":
			ui.Row().Style(s.Width(s.Fill), s.Padding(12, 12), s.Gap(8), s.Align(s.Center)).Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Spinner().Style(s.Width(12), s.Height(12)).Style(s.TextColor(t.Ink3))
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("ciLogLoading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3))
			})
		case a.changes.ciLogFailed != "":
			// TODO(mygo 1.0): .Style(s.TextColor(t.Red)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(a.changes.ciLogFailed).Style(s.Font(monoFont), s.FontSize(theme.TextMicro), s.TextColor(t.Red), s.Padding(12, 12), s.MaxLines(4))
		case a.changes.ciLog == "":
			// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
			ui.Text(i18n.T("ciLogEmpty")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Ink3), s.Padding(12, 12))
		default:
			lines := strings.Split(a.changes.ciLog, "\n")
			ui.Column().Style(s.Width(s.Fill), s.Grow(1)).Children(func() {
				// TODO(mygo 1.0): ui.List takes the items and a key in 1.0, not a *ListState: ui.List(items, func(it T) K { … }, func(it T, r ui.ListRow) { … }); what ListState held are the list's methods (.Select, .SelectMany, .FollowEnd, .RowHeight…)
				ui.List(withIndex(lines), func(r indexed[string]) int { return r.I }, func(r indexed[string], _ ui.ListRow) {
					row := r.I
					// The whole line is one string: a text beside a sibling in a
					// list row is not painted.
					// TODO(mygo 1.0): .Style(s.TextColor(logLineColor(t, lines[row]))) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
					ui.Text(lines[row]).Style(s.Font(monoFont), s.FontSize(theme.TextMicro), s.TextColor(logLineColor(t, lines[row])), s.MaxLines(1), s.Padding(0, 12))
				}).Style(s.Grow(1), s.Width(changesWidth-16))
			})
			if a.changes.ciLogCut {
				// TODO(mygo 1.0): .Style(s.TextColor(t.Ink3)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("ciLogTail")).Style(s.FontSize(theme.TextMicro), s.TextColor(t.Ink3), s.Padding(4, 12))
			}
		}
	})
}

// logLineColor picks out the line that says a job failed, which is the one
// anybody opens a log to find.
func logLineColor(t theme.Tokens, line string) s.Color {
	lower := strings.ToLower(line)
	switch {
	case strings.Contains(lower, "error") || strings.Contains(lower, "failed"):
		return t.Red
	case strings.Contains(lower, "warning"):
		return t.Orange
	}
	return t.Ink2
}

// ciJob finds one job of the run that is on screen.
func (a *App) ciJob(jobID int) *protocol.PipelineJob {
	got := a.changes.pipeline
	if got == nil {
		return nil
	}
	for i := range got.Jobs {
		if got.Jobs[i].ID == jobID {
			return &got.Jobs[i]
		}
	}
	return nil
}
