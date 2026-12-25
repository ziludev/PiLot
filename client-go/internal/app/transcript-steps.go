package app

import (
	"encoding/json"
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"
	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
	"strings"
	"time"
)

// stepsRow folds one run's tool calls into a line the reader can open when they
// want the detail. It shares the answer's column, so the run reads as part of
// the message rather than as a caption under it.
func (a *App) stepsRow(t theme.Tokens, row threadRow) {
	key := row.id
	open, seen := a.workspace.vm.folds[key]
	if !seen {
		open = row.newest
	}
	ui.Row().Style(style.Width(style.Fill), style.Padding(8, 0), style.Gap(12), style.Align(style.Start)).Children(func() {
		ui.Box().Style(style.Width(avatarSize))
		ui.Column().Style(style.Grow(1), style.MinWidth(0)).Children(func() {
			header := ui.ButtonBase().Style(style.Width(style.Fill), style.Height(26), style.Radius(theme.RadiusChip), style.Padding(0), style.Justify(style.Start), style.Cursor(style.CursorPointer), style.Gap(8), style.Align(style.Center))
			header.Children(func() {
				if open {
					ui.Icon(icons.ChevronDown).Style(style.Width(12), style.Height(12)).Style(style.TextColor(t.Ink3))
				} else {
					ui.Icon(icons.ChevronRight).Style(style.Width(12), style.Height(12)).Style(style.TextColor(t.Ink3))
				}
				a.stepsStatusIcon(t, row.steps)
				ui.Text(a.stepsSummary(row)).Style(style.FontSize(theme.TextBody), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
			})
			header.OnClick(func() {
				a.workspace.vm.folds[key] = !open
				a.invalidate()
			})
			if !open {
				return
			}
			groups := groupSteps(row.steps)
			ui.Column().Key("steps-body:"+key).Style(style.Width(style.Fill), style.Padding(4, 0, 4, 8), style.Gap(4)).Style(collapseTransition()).Children(func() {
				// Four calls read at a glance and a table of contents for them is
				// noise. Past that the run opens on what it used, because `bash
				// ×16` says more than the sixteen calls under it do — and the last
				// tool keeps its calls unfolded, since it is the one that just
				// answered the question.
				if len(row.steps) <= stepGroupThreshold {
					a.stepLines(t, row.steps)
					return
				}
				for i, group := range groups {
					gkey := key + "/" + group.label
					unfolded, seen := a.workspace.vm.groups[gkey]
					if !seen {
						unfolded = i == len(groups)-1
					}
					label := stepGroupLabel(group)
					head := ui.ButtonBase().Style(style.Width(style.Fill), style.Height(26), style.Radius(theme.RadiusChip), style.Padding(0), style.Justify(style.Start), style.Cursor(style.CursorPointer), style.Gap(8), style.Align(style.Center)).Label(label)
					head.Children(func() {
						if unfolded {
							ui.Icon(icons.ChevronDown).Style(style.Width(12), style.Height(12)).Style(style.TextColor(t.Ink3))
						} else {
							ui.Icon(icons.ChevronRight).Style(style.Width(12), style.Height(12)).Style(style.TextColor(t.Ink3))
						}
						a.stepsStatusIcon(t, group.steps)
						ui.Text(label).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
					})
					head.OnClick(func() {
						a.workspace.vm.groups[gkey] = !unfolded
						a.invalidate()
					})
					if unfolded {
						ui.Column().Key("steps-group:" + gkey).Style(style.Width(style.Fill)).Style(collapseTransition()).Children(func() {
							a.stepLines(t, group.steps)
						})
					}
				}
			})
		})
	})
}

// stepGroupThreshold is how many calls a run can have before they are listed by
// tool instead of one per line.
const stepGroupThreshold = 4

// stepGroup is one tool's calls within a run. A turn runs bash a dozen times to
// answer a question that bash itself is not the answer to, so the count is kept
// and the calls are put behind it.
type stepGroup struct {
	label string
	steps []step
}

// groupSteps folds a run's steps by consecutive tool: a stretch of bash is one
// line, and read after it is the next. Consecutive, not by name everywhere —
// the order of the calls is the story of the turn, and sorting them by tool
// into a table of contents loses which came first.
func groupSteps(steps []step) []stepGroup {
	groups := make([]stepGroup, 0, len(steps))
	for _, s := range steps {
		if n := len(groups); n > 0 && groups[n-1].label == s.label {
			groups[n-1].steps = append(groups[n-1].steps, s)
			continue
		}
		groups = append(groups, stepGroup{label: s.label, steps: []step{s}})
	}
	return groups
}

// stepGroupLabel is the tool and how many times it ran: the count is what the
// group is for.
func stepGroupLabel(g stepGroup) string {
	return g.label + " ×" + itoa(len(g.steps))
}

// stepLines draws each call, and under it what came back. The call reads as a
// line with its verdict in front, the way a tool call does in assistant-ui's
// ToolFallback; everything a reader opens the fold for is in the blocks below.
func (a *App) stepLines(t theme.Tokens, steps []step) {
	ui.Column().Style(style.Width(style.Fill), style.Gap(8)).Children(func() {
		for _, s := range steps {
			ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
				ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center)).Children(func() {
					if !s.thinking {
						a.stepsStatusIcon(t, []step{s})
					}
					// Steps' own row: the tool at 12.5 medium in ink, what it was
					// handed at 11.5 in ink-3 — primary and secondary, no chip.
					ui.Text(s.label).Style(style.FontSize(theme.TextRow), style.FontWeight(500), style.TextColor(t.Ink), style.MaxLines(1))
					lines := 1
					if s.thinking {
						lines = 2
					}
					ui.Text(s.body).Style(style.Grow(1), style.FontSize(theme.TextSmall), style.TextColor(t.Ink3), style.MaxLines(lines))
				})
				a.stepArgs(t, s)
				a.stepOutput(t, s)
			})
		}
	})
}

// maxArgLines bounds the arguments block. A call's JSON is short by nature; a
// wall of it means a heredoc or a base64 payload, and the result is what was
// asked for anyway.
const maxArgLines = 8

// stepArgs is what the tool was handed, in full. It sits above the result the
// way the request sits above the response, and it is skipped when the header's
// one-line summary already said all of it.
func (a *App) stepArgs(t theme.Tokens, s step) {
	args := argsDetail(s.args)
	if args == "" {
		return
	}
	ui.Column().Style(style.Width(style.Fill), style.Gap(4), style.Padding(8, 8), style.Radius(theme.RadiusChip), style.Background(t.Inset), style.BorderWidth(1), style.BorderColor(t.LineSoft)).Children(func() {
		ui.Text(i18n.T("toolArgs")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Ink3))
		for _, line := range outputLines(args, maxArgLines) {
			ui.Text(line.text).Style(style.Font("SF Mono, Menlo, monospace"), style.FontSize(theme.TextSmall), style.TextColor(t.Ink2), style.MaxLines(2))
		}
	})
}

// stepsStatusIcon marks a call (or a folded run of them) without opening it: a
// check when every call answered, an x when one did not, a clock while nothing
// has come back yet. It is what makes a failure visible with the fold shut.
func (a *App) stepsStatusIcon(t theme.Tokens, steps []step) {
	failed, answered := 0, 0
	for _, s := range steps {
		if s.thinking {
			continue
		}
		if s.failed {
			failed++
		}
		if s.out != "" {
			answered++
		}
	}
	// ThinkingState's Steps trace: a 14px tick for what came back, a red cross
	// for what failed, nothing at all while it is still running.
	switch {
	case failed > 0:
		ui.Icon(icons.X).Style(style.Width(14), style.Height(14)).Style(style.TextColor(t.Red))
	case answered > 0:
		ui.Icon(icons.Check).Style(style.Width(14), style.Height(14)).Style(style.TextColor(t.Ink3))
	}
}

// stepOutput is what the tool gave back, as the thing it is: a diff, a log, a
// stack trace, a document. This is what was being asked for when the fold was
// opened, so it is not summarized again here.
//
// It carries its own copy button: the stack or the JSON a reader wants is one
// paragraph of a whole message, and the message's copy takes all of it with the
// answer attached.
func (a *App) stepOutput(t theme.Tokens, step step) {
	if step.out == "" {
		return
	}
	box := ui.Column().Style(style.Width(style.Fill), style.Gap(4), style.Padding(8, 8), style.Radius(theme.RadiusChip), style.Background(t.Inset), style.BorderWidth(1), style.BorderColor(t.LineSoft))
	box = box.Group()
	box.Children(func() {
		// Held at the corner rather than in the flow: a copy button that takes a
		// line of its own would be bigger than most outputs here.
		copyBtn := ui.ButtonBase().Style(style.Position(style.Absolute), style.Top(3), style.Right(4), style.Width(18), style.Height(18), style.Radius(4), style.Cursor(style.CursorPointer)).Tooltip(i18n.T("copy")).
			Label(i18n.T("copy") + " " + step.label)
		copyBtn = copyBtn.Style(style.Opacity(0.4), style.GroupHover(style.Opacity(1)))
		copyBtn.OnClick(func() { a.copyText(step.out) })
		copyBtn.Children(func() {
			ui.Icon(icons.Copy).Style(style.Width(10.5), style.Height(10.5)).Style(style.TextColor(t.MutedFg))
		})
		lines := outputLines(step.out, maxOutputLines)
		if file, add, del, ok := diffSummary(step.out); ok {
			// A patch gets Diff Table's bar: the file on the left, the counts on
			// the right, a hairline under it. Without it a patch is just lines
			// that happen to start with + and -, and the reader has to count.
			ui.Row().Style(style.Width(style.Fill), style.Gap(8), style.Align(style.Center), style.Padding(0, 24, 0, 0)).Children(func() {
				name := file
				if name == "" {
					name = step.label
				}
				ui.Text(clip(name, 64)).Style(style.Grow(1), style.Shrink(1), style.MinWidth(0), style.FontSize(theme.TextRow), style.FontWeight(500), style.TextColor(t.Ink), style.MaxLines(1))
				ui.Text("+"+itoa(add)).Style(style.Font("SF Mono, Menlo, monospace"), style.FontSize(theme.TextMicro), style.TextColor(t.Green))
				ui.Text("−"+itoa(del)).Style(style.Font("SF Mono, Menlo, monospace"), style.FontSize(theme.TextMicro), style.TextColor(t.Red))
			})
			ui.Box().Style(style.Width(style.Fill), style.Height(1), style.Background(t.Line))
		}
		// The right padding is the button's column, so a long line ends before
		// the icon rather than under it.
		for _, line := range lines {
			ui.Text(line.text).Style(style.Font("SF Mono, Menlo, monospace"), style.FontSize(theme.TextSmall), style.TextColor(outputColor(t, line.kind)), style.MaxLines(2), style.Padding(0, 24, 0, 0))
		}
	})
}

// stepsSummary is the folded line: how many steps, how many failed, and how
// long they took when the entries carry timestamps that say.
func (a *App) stepsSummary(row threadRow) string {
	failed := stepFailures(row.steps)
	var summary string
	if failed > 0 {
		summary = i18n.TF("stepsFailed", map[string]any{"n": len(row.steps), "f": failed})
	} else {
		key := "steps"
		if len(row.steps) == 1 {
			key = "stepsOne"
		}
		summary = i18n.TF(key, map[string]any{"n": len(row.steps)})
	}
	if !row.noSpan {
		summary += " · " + shortDuration(row.span)
	}
	return summary
}

// stepFailures counts the calls that came back as errors.
func stepFailures(steps []step) int {
	n := 0
	for _, s := range steps {
		if s.failed {
			n++
		}
	}
	return n
}

// outputColor says what a line of tool output is by its color: a removal is
// red, an addition green, a warning amber, a failure red and bold-ish by being
// the only red at full strength.
func outputColor(t theme.Tokens, kind outKind) style.Color {
	switch kind {
	case outAdd:
		return t.Success
	case outDel, outError:
		return t.Destructive
	case outWarn:
		return t.Warning
	case outSkip:
		return t.MutedFg
	}
	return t.Foreground
}

func (a *App) errorRow(t theme.Tokens, row threadRow) {
	ui.Row().Style(style.Width(style.Fill), style.Padding(4, 0), style.Gap(8), style.Align(style.Stretch)).Children(func() {
		ui.Box().Style(style.Width(2), style.AlignSelf(style.Stretch), style.Radius(1), style.Background(t.Destructive))
		ui.Row().Style(style.Grow(1), style.Padding(4, 0), style.Gap(8), style.Align(style.Start)).Children(func() {
			ui.Icon(icons.AlertTriangle).Style(style.Width(11), style.Height(11)).Style(style.TextColor(t.Destructive))
			ui.Text(row.text).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Destructive))
			// The failure usually ends a turn the reader still wants: one click
			// sends the same words again instead of making them retype.
			retry := ui.ButtonBase().Style(style.Radius(theme.RadiusChip), style.Padding(4, 8), style.Cursor(style.CursorPointer)).
				Tooltip(i18n.T("retry"))
			retry.Children(func() {
				ui.Text(i18n.T("retry")).Style(style.FontSize(theme.TextSmall), style.TextColor(t.Primary))
			})
			retry.OnClick(func() {
				a.retryTurn(row.turn)
			})
		})
	})
}

// liveRowView is the turn in flight: the tool it is running, and the answer as
// it is written. Without it a turn that thinks for a minute looks stalled.
// loaderGrid is LoadingState's loader: nine 4px cells in a 3x3 grid, lit in a
// chevron sweep — the corner distance of each cell sets when it fires, so the
// light runs down the middle and out to the edges. Delays are the library's own
// ((column + |row - 1|) * 90ms) over a 650ms round; the view asks for another
// frame while it is on screen, which is only while a turn is running.
func (a *App) loaderGrid(t theme.Tokens) {
	const cell, gap = float32(4), float32(1.5)
	const round = float32(650)
	// The sweep is one looping value: it asks the window for frames while it
	// plays, so the loader no longer asks for a rebuild of the window every
	// 60ms to move by one step.
	phase := ui.Loop(time.Duration(round)*time.Millisecond, ui.Linear)
	ui.Column().Style(style.Gap(gap)).Children(func() {
		for row := 0; row < 3; row++ {
			ui.Row().Style(style.Gap(gap)).Children(func() {
				for col := 0; col < 3; col++ {
					// Each cell runs the same loop, offset by its delay.
					shift := float32(col+absInt(row-1)) * 90 / round
					// A tent: dark at both ends of the round, lit in the middle.
					lit := func() float32 {
						local := phase.Get() - shift
						for local < 0 {
							local++
						}
						return 1 - absFloat(2*local-1)
					}
					ui.Box().Style(style.Width(cell), style.Height(cell), style.Radius(1), style.Background(t.Ink)).
						Style(ui.LiveOpacity(func() float32 { return 0.15 + 0.85*lit() }))
				}
			})
		}
	})
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func absFloat(v float32) float32 {
	if v < 0 {
		return -v
	}
	return v
}

// streamCaret is where the next word will land while an answer arrives. A
// block glyph rather than an animated box: at 13px a terminal-style bar reads as
// a caret, and markdown.View already owns the line it has to sit at the end of.
const streamCaret = "\u258c"

func (a *App) liveRowView(t theme.Tokens, row threadRow) {
	ui.Row().Style(style.Width(style.Fill), style.Padding(8, 0), style.Gap(12), style.Align(style.Start)).Children(func() {
		a.avatarView(avatarSize)
		ui.Column().Style(style.Grow(1), style.MinWidth(0), style.Gap(4)).Children(func() {
			// Loading State is the shape of "nothing has come back yet": the 3x3
			// pixel grid sweeping in a chevron, the label beside it, and the
			// elapsed clock in tabular figures. The thought it is chasing goes on
			// the next line rather than into the label.
			if row.text == "" && row.liveStep == "" {
				ui.Row().Style(style.Width(style.Fill), style.Align(style.Center), style.Gap(8)).Children(func() {
					a.loaderGrid(t)
					ui.Text(i18n.T("thinkingRunning")).Style(style.FontSize(theme.TextBody), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
					// The clock is the status strip's job: one running turn, one
					// place that says how long it has been going.

				})
			}
			if row.liveThinking != "" && row.text == "" {
				ui.Text(lastLineText(row.liveThinking)).
					Style(style.FontSize(theme.TextSmall), style.TextColor(t.Ink3), style.MaxLines(2))
			}
			if row.liveStep != "" {
				ui.Text(i18n.TF("runningStep", map[string]any{"name": liveStepName(row.liveStep, row.liveHint)})).
					Style(style.FontSize(theme.TextSmall), style.TextColor(t.MutedFg))
			}
			if row.text != "" {
				// View, not Stream: the bytes already arrive in chunks, and a
				// typewriter on top of that is animation for its own sake. The
				// caret is the one thing Streaming Text adds — a bar where the
				// next word will land, so the answer reads as still arriving.
				markdown.View(row.text+streamCaret, a.transcriptMarkdown(t))
			}
		})
	})
}

// liveRow is the turn in flight, read from pi.live: what it is running and what
// it has said so far. Entries land when a turn commits, so nothing else would
// reach the page while one is thinking.
func (a *App) liveRow() (threadRow, bool) {
	th, ok := a.workspace.threads[a.workspace.active]
	if !ok || !a.running() {
		return threadRow{}, false
	}
	row := threadRow{kind: rowLive, id: "live"}
	var generation struct {
		Message struct {
			Content []struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(th.live.Generation, &generation) == nil {
		var said, thought []string
		for _, part := range generation.Message.Content {
			// Keep whitespace-only chunks: streamed text arrives a piece at a time and
			// dropping a "\n\n" would glue the surrounding words together.
			if part.Type == "text" && part.Text != "" {
				said = append(said, part.Text)
			}
			if part.Type == "thinking" && strings.TrimSpace(part.Thinking) != "" {
				thought = append(thought, part.Thinking)
			}
		}
		row.text = strings.Join(said, "")
		row.liveThinking = strings.Join(thought, "\n\n")
	}
	// The last slot that is still running is the one to name; a round queues
	// its calls up front, so the earlier ones read pending or done.
	for _, raw := range th.live.Tools {
		var slot struct {
			Name    string          `json:"name"`
			Status  string          `json:"status"`
			Output  string          `json:"output"`
			Details json.RawMessage `json:"details"`
		}
		if json.Unmarshal(raw, &slot) == nil && slot.Status == "running" && slot.Name != "" {
			row.liveStep = slot.Name
			row.liveHint = liveStepHint(slot.Output, slot.Details)
		}
	}
	// A turn that has said nothing yet is still a row: it is where Loading
	// State's loader goes. Only the absence of a run hides it, and that was
	// checked above.
	return row, true
}

// liveStepName is the tool's own name plus what it is doing, kept to one line.
// The tool keeps its name untranslated; the hint is what tells two `bash` calls
// apart.
func liveStepName(name, hint string) string {
	if hint == "" {
		return name
	}
	return name + " · " + hint
}

// liveStepHint reads what the running call is up to: the command or path it
// reports, else the tail of the output it has streamed so far. Nothing is
// guessed when both are empty, so a bare tool name stays a bare tool name.
func liveStepHint(output string, details json.RawMessage) string {
	if len(details) > 0 {
		var object map[string]any
		if json.Unmarshal(details, &object) == nil {
			for _, key := range []string{"command", "path", "file", "query", "url"} {
				if text, ok := object[key].(string); ok {
					if hint := oneLine(text); hint != "" {
						return clip(hint, liveHintRunes)
					}
				}
			}
		}
	}
	// Output streams a chunk at a time; the last line drawn is the newest.
	lines := strings.Split(output, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if hint := oneLine(lines[i]); hint != "" {
			return clip(hint, liveHintRunes)
		}
	}
	return ""
}

// liveHintRunes is the room a hint gets on the row before it would crowd out
// the answer being written below it.
const liveHintRunes = 60

// images draws thumbnails; a pick that will not decode is skipped rather than
// leaving a hole.
func (a *App) images(images []imageRef, w, h float32) {
	if len(images) == 0 {
		return
	}
	ui.Row().Style(style.Width(style.Fill), style.Gap(8)).Children(func() {
		// By index, so the decoded bitmap is stored on the row's own attachment
		// and not on a copy of it.
		for i := range images {
			bitmap := images[i].bitmap()
			if bitmap == nil {
				continue
			}
			// The thumbnail is also the way in: a screenshot at 180 points is a
			// placeholder for the picture, not the picture.
			picture := images[i]
			imgKey := imageMatchKey(picture)
			shot := ui.ButtonBase().Style(style.Width(w), style.Height(h)).Style(style.Radius(theme.RadiusControl), style.Cursor(style.CursorPointer)).
				Tooltip(i18n.T("openImage"))
			shot.Children(func() {
				ui.Image(bitmap).Key("thumb:"+imgKey).Style(style.Width(w), style.Height(h)).Style(style.Radius(theme.RadiusControl), style.Overflow(style.Clip)).Style(flyTransition(imgKey, 250, true))
			})
			shot.OnClick(func() { a.zoomImage(picture) })
		}
	})
}

// bitmap decodes an attachment once and keeps it for the frames after.
func (img *imageRef) bitmap() *ui.Bitmap {
	if img.decoded {
		return img.cache
	}
	img.decoded = true
	bitmap, err := ui.DecodeBitmapScaled(img.data, 480)
	if err != nil {
		return nil
	}
	img.cache = bitmap
	return bitmap
}

// olderLoader starts reading the page behind the first one when the reader has
// walked up to it. Following the end means they are at the bottom, so the check
// waits until they are not: opening a chat must not fetch two pages for one.
func (a *App) olderLoader(th *threadStore) {
	if th == nil || !th.hasMore || th.loadingOlder {
		return
	}
	if a.workspace.vm.threadList == nil {
		return
	}
	first, last := a.workspace.vm.threadList.Visible()
	// A screen early: the page is read while the reader is still moving
	// towards it, so it lands like the next message rather than like a load.
	if last < 0 || first > 10 {
		// Not laid out yet, or the top of this page is not on screen.
		return
	}
	if a.workspace.vm.threadList == nil || a.workspace.vm.threadList.AtEnd() {
		// Still reading the end of the chat: the page behind this one can
		// wait until the reader walks up to it.
		return
	}
	if !th.olderTried.IsZero() && time.Since(th.olderTried) < 2*time.Second {
		return
	}
	th.olderTried = time.Now()
	a.loadOlder(th.convID)
}

// olderLine says a page is being read, at the top of where it will land, so a
// slow bridge looks like reading rather than like a chat that ends there.
func (a *App) olderLine(t theme.Tokens) {
	ui.Row().Style(style.Width(style.Fill), style.Padding(8, 0), style.Justify(style.Center)).Children(func() {
		ui.Text(i18n.T("loadingOlder")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.MutedFg))
	})
}

// threadHover reports the row under the pointer: a message's action bar is
// built from what hoverMsg says, without a build of the whole view.
func (a *App) threadHover(id string) func(bool) {
	return func(in bool) {
		if in {
			a.ui.hoverMsg.Set(id)
			return
		}
		if a.ui.hoverMsg.Get() == id {
			a.ui.hoverMsg.Set("")
		}
	}
}
