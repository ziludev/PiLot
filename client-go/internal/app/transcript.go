package app

import (
	"github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
	"github.com/egoist/mygo/ui/markdown"
	"github.com/egoist/mygo/ui/syntax"
	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/theme"
	"strings"
)

// maxContent is how wide the transcript reads: full window width is a line no
// eye can follow, so the column is capped and centred.
// maxContent is the measure the answer reads at. At 13px with a 1.62 line this
// is about 70 characters, which is where prose stops being a scan and starts
// being a read — Beautiful UI keeps its own prose well inside 460px of type.
const maxContent = 680

// transcriptMarkdown is how a message's Markdown is drawn. Code wraps rather
// than scrolling sideways: a log line or a long URL is read to its end or not
// at all, and a sideways scroller inside a message shows no bar at rest, so
// the tail of the line simply vanished.
//
// The palette is the app's own rather than mygo's default: a fenced block that
// comes back in a generic grey sits on the card like a patch from another
// program. One Options per theme, cached, because markdown.View rebuilds its
// state whenever the pointer changes and the pointer must only change when the
// colours do.
func (a *App) transcriptMarkdown(t theme.Tokens) *markdown.Options {
	if a.ui.md.opts != nil && a.ui.md.tokens == t {
		return a.ui.md.opts
	}
	a.ui.md.tokens = t
	a.ui.md.opts = &markdown.Options{
		WrapCode: true,
		// 13 on a 1.62 line: Streaming Text's own measure, which is the only
		// place the library sets an answer's prose.
		Theme: &markdown.Theme{
			FontSize:   theme.TextBody,
			LineHeight: 1.62,
			CodeFont:   monoFont,
			// An em multiple, not DIPs: 0.875 is mygo's own default and what a
			// code span should be against prose.
			CodeSize:            0.84,
			CodeLineHeight:      1.5,
			Text:                t.Ink,
			Muted:               t.Ink3,
			Link:                t.Brand,
			Strong:              t.Ink,
			Code:                t.Ink,
			CodeBackground:      t.Field,
			CodeBlockBackground: t.Inset,
			CodeBlockBorder:     t.LineSoft,
			CodeBlockRadius:     theme.RadiusControl,
			QuoteBar:            t.Line,
			QuoteText:           t.Ink2,
			Rule:                t.Line,
			CodeColors:          codeTheme(t),
		},
	}
	return a.ui.md.opts
}

// codeTheme is the syntax palette of a fenced block: the app's own colours
// rather than GitHub's, so a block does not arrive in red and purple on a page
// of blue and grey. Kinds the palette has nothing to say about keep their
// default weight, which is why the base is a fresh Theme and not DefaultTheme.
func codeTheme(t theme.Tokens) *markdown.CodeColors {
	cc := &markdown.CodeColors{Text: t.Ink}
	set := func(kind syntax.TokenKind, color style.Color) {
		cc.Tokens[kind] = markdown.TokenStyle{Color: color}
	}
	set(syntax.TokenKeyword, t.Brand)
	set(syntax.TokenOperator, t.Ink2)
	set(syntax.TokenType, t.Orange)
	set(syntax.TokenFunction, t.Ink)
	set(syntax.TokenMeta, t.Orange)
	set(syntax.TokenProperty, t.Ink)
	set(syntax.TokenConstant, t.Orange)
	set(syntax.TokenNumber, t.Orange)
	set(syntax.TokenAttribute, t.Orange)
	set(syntax.TokenString, t.Green)
	set(syntax.TokenEscape, t.Orange)
	set(syntax.TokenRegexp, t.Green)
	set(syntax.TokenTag, t.Brand)
	set(syntax.TokenComment, t.Ink3)
	set(syntax.TokenHeading, t.Ink)
	set(syntax.TokenLink, t.Brand)
	set(syntax.TokenCode, t.Ink)
	set(syntax.TokenInserted, t.Green)
	set(syntax.TokenDeleted, t.Red)
	set(syntax.TokenInvalid, t.Red)
	cc.Tokens[syntax.TokenComment].Italic = true
	cc.Tokens[syntax.TokenHeading].Bold = true
	return cc
}

// mdCache is the last Markdown options built for a theme, with the tokens they
// were built from.
type mdCache struct {
	tokens theme.Tokens
	opts   *markdown.Options
}

// transcriptView draws the open chat. It is read-only: the only things a click
// does here are unfold a run's steps and scroll.
func (a *App) transcriptView(t theme.Tokens) {
	th := a.workspace.threads[a.workspace.active]
	if th == nil || (!th.loaded && !th.failed) {
		// Still reading: the page arrives in a frame or two, and a spinner for
		// that long would only flicker.
		ui.Box().Style(style.Grow(1))
		return
	}
	if th.failed {
		convID := a.workspace.active
		ui.Row().Style(style.Grow(1), style.Width(style.Fill), style.Justify(style.Center), style.Align(style.Center), style.Gap(8)).Children(func() {
			ui.Text(i18n.T("loadFailed")).Style(style.FontSize(theme.TextRow), style.TextColor(t.Red))
			retry := ui.ButtonBase().Style(style.Radius(theme.RadiusChip), style.Padding(4, 8), style.Cursor(style.CursorPointer))
			retry.Children(func() {
				ui.Text(i18n.T("retry")).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Brand))
			})
			retry.OnClick(func() { a.loadThread(convID) })
		})
		return
	}
	rows := a.threadRows(a.workspace.active)
	if live, ok := a.liveRow(); ok {
		// Copied, because the projection is cached and this row changes every
		// frame: appending in place would grow the cache with streaming text.
		rows = append(rows[:len(rows):len(rows)], live)
	}
	// A chat longer than one page opens on its newest page; walking up to the
	// top reads the page behind it, so the whole chat is reachable by
	// scrolling and nobody presses a button to read their own messages.
	a.olderLoader(th)
	if len(rows) == 0 {
		ui.Row().Style(style.Grow(1), style.Width(style.Fill), style.Justify(style.Center), style.Align(style.Center)).Children(func() {
			ui.Text(i18n.T("emptyThread")).Style(style.FontSize(theme.TextRow), style.TextColor(t.Ink3))
		})
		return
	}
	// FollowEnd keeps the newest turn in view until the reader scrolls away,
	// without the view having to remember where the end was.
	// Following the end and holding a hit are two answers to the same question,
	// and a search wins: otherwise the newest turn pulls the view back down.
	a.workspace.vm.followEnd = !a.panels.find.browsing()
	divider := a.dividerRow(a.workspace.active, rows)
	// The scroll bar belongs to the pane's edge, not to the reading column: a
	// capped scroll container leaves the bar floating in the middle of a wide
	// window. So the list spans the pane and every row centres its own capped
	// column inside it — same measure, bar where the wheel is expected.
	ui.Row().Style(style.Grow(1), style.Width(style.Fill)).Children(func() {
		ui.Column().Style(style.Grow(1), style.Height(style.Fill)).Children(func() {
			if th.loadingOlder && !th.prefetching {
				centeredRow(func() { a.olderLine(t) })
			}
			list := ui.List(rows, func(r threadRow) string { return r.id }, func(_ threadRow, lr ui.ListRow) {
				row := lr.Index()
				centeredRow(func() {
					if row != divider {
						a.threadRowMarked(t, rows[row], a.panels.find.mark(row))
						return
					}
					a.newLine(t)
					a.threadRowMarked(t, rows[row], a.panels.find.mark(row))
				})
			}).Style(style.Grow(1), style.Padding(8, 0, 12, 0))
			// FollowEnd keeps the newest turn in view until the reader scrolls
			// away: the list does it, without the view remembering where the end
			// was.
			if a.workspace.vm.followEnd {
				list.FollowEnd()
			}
			a.workspace.vm.threadList = list
			a.jumpToLatest(t, len(rows))
		})
	})
}

// centeredRow is one transcript row inside the reading column: the list spans
// the whole pane so its scroll bar sits against the pane's edge, and each row
// puts the capped column back in the middle. The gutter rides inside the cap,
// so a pane narrower than the column keeps its breathing room instead of
// running text up against the rail's divider and the window's edge.
func centeredRow(draw func()) {
	ui.Row().Style(style.Width(style.Fill), style.Justify(style.Center)).Children(func() {
		ui.Column().Style(style.Grow(1), style.MaxWidth(maxContent+2*gutter), style.Padding(0, gutter)).Children(draw)
	})
}

// dividerRow is where the line marking new entries goes: above the first row
// written after the user last had this chat open. -1 means no line — nothing
// arrived since, or this is the first time they have opened it, in which case
// everything is new and a line would say nothing.
func (a *App) dividerRow(convID int, rows []threadRow) int {
	from := a.workspace.vm.newFrom[convID]
	if from == 0 {
		return -1
	}
	for i, row := range rows {
		if row.entry > from {
			// A line above everything separates nothing: the whole page is new,
			// and the rail's dot already said so.
			if i == 0 {
				return -1
			}
			return i
		}
	}
	return -1
}

// newLine is the rule between what the reader has seen and what arrived while
// they were in another chat.
func (a *App) newLine(t theme.Tokens) {
	ui.Row().Style(style.Width(style.Fill), style.Padding(12, 0), style.Gap(8), style.Align(style.Center)).Children(func() {
		ui.Box().Style(style.Grow(1), style.Height(1), style.Background(t.Destructive.Alpha(0.45)))
		ui.Text(i18n.T("newHere")).Style(style.FontSize(theme.TextFine), style.TextColor(t.Destructive))
		ui.Box().Style(style.Grow(1), style.Height(1), style.Background(t.Destructive.Alpha(0.45)))
	})
}

// jumpToLatest is the pill that appears once the reader has scrolled up: the
// transcript follows a running turn, so the only way to read an older answer is
// to leave the end, and then the only way back is a button.
func (a *App) jumpToLatest(t theme.Tokens, rows int) {
	if rows == 0 || a.panels.find.browsing() || a.workspace.vm.threadList == nil {
		return
	}
	list := a.workspace.vm.threadList
	// AtEnd is the list's own last-frame answer, a signal: the pill shows while
	// the list is away from its end, without the view asking every frame.
	ui.Dynamic(func() {
		if list.AtEnd() {
			return
		}
		pill := ui.ButtonBase().Style(style.Position(style.Absolute), style.Right(24), style.Bottom(12), style.Height(26), style.Radius(13), style.Padding(0, 12), style.Gap(4), style.Align(style.Center), style.Background(t.Card), style.BorderWidth(1), style.BorderColor(t.Border), style.Cursor(style.CursorPointer)).Tooltip(i18n.T("jumpLatest"))
		pill.Children(func() {
			ui.Icon(icons.ChevronDown).Style(style.Width(11), style.Height(11)).Style(style.TextColor(t.Foreground))
			ui.Text(i18n.T("jumpLatest")).Style(style.FontSize(theme.TextMicro), style.TextColor(t.Foreground), style.MaxLines(1))
		})
		pill.OnClick(a.scrollToLatest)
	})
}

// scrollToLatest puts the reader back at the newest words and keeps them there
// as the answer arrives. It is what the pill does and what ⌘J does, so the two
// cannot disagree.
func (a *App) scrollToLatest() {
	a.workspace.vm.followEnd = true
	if a.workspace.vm.threadList != nil {
		a.workspace.vm.threadList.ScrollToEnd()
	}
	a.invalidate()
}

// threadRowMarked tints the row the find bar is standing on, and leaves the
// rest alone: the bar counts the other hits, and a row tinted "somewhere else"
// only competes with the one the reader is about to read — which is how every
// browser's find bar does it too.
func (a *App) threadRowMarked(t theme.Tokens, row threadRow, mark int) {
	if mark != 1 {
		a.threadRow(t, row)
		return
	}
	ui.Column().Style(style.Width(style.Fill), style.Radius(theme.RadiusControl), style.Background(t.Selection)).Children(func() {
		a.threadRow(t, row)
	})
}

func (a *App) threadRow(t theme.Tokens, row threadRow) {
	switch row.kind {
	case rowUser:
		a.userRow(t, row)
	case rowAssistant:
		a.assistantRow(t, row)
	case rowThinking:
		a.thinkingRow(t, row)
	case rowSteps:
		a.stepsRow(t, row)
	case rowError:
		a.errorRow(t, row)
	case rowLive:
		a.liveRowView(t, row)
	case rowDay:
		a.dayRow(t, row)
	case rowDone:
		a.doneRow(t, row)
	}
}

// doneRow is the report_done verdict: a light badge closing a settled turn.
func (a *App) doneRow(t theme.Tokens, row threadRow) {
	label := i18n.T("goalNotMet")
	color, tint := t.Orange, t.OrangeTint
	if row.doneMet {
		label = i18n.T("goalMet")
		color, tint = t.Green, t.GreenTint
	}
	if row.text != "" {
		label += " · " + row.text
	}
	ui.Row().Style(style.Width(style.Fill), style.Padding(8, 0), style.Justify(style.Start)).Children(func() {
		badge := ui.Row().Style(style.Padding(4, 8), style.Radius(theme.RadiusChip), style.Background(tint), style.Align(style.Center), style.Gap(4))
		badge.Children(func() {
			if row.doneMet {
				ui.Icon(icons.Check).Style(style.Width(11), style.Height(11)).Style(style.TextColor(color))
			} else {
				ui.Icon(icons.AlertTriangle).Style(style.Width(11), style.Height(11)).Style(style.TextColor(color))
			}
			ui.Text(label).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(color), style.MaxLines(2))
		})
	})
}

// dayRow is the rule between two days of a conversation: a hairline either
// side of the date, so the eye reads a break rather than a heading.
func (a *App) dayRow(t theme.Tokens, row threadRow) {
	ui.Row().Style(style.Width(style.Fill), style.Padding(12, 0), style.Gap(12), style.Align(style.Center)).Children(func() {
		ui.Box().Style(style.Height(1), style.Grow(1), style.Background(t.Line))
		ui.Text(row.text).Style(style.FontSize(theme.TextMicro), style.FontWeight(500), style.TextColor(t.Ink3))
		ui.Box().Style(style.Height(1), style.Grow(1), style.Background(t.Line))
	})
}

// userRow is the right-aligned bubble: the user's own words, tinted so they are
// not mistaken for the agent's.
func (a *App) userRow(t theme.Tokens, row threadRow) {
	outer := ui.Row().Style(style.Width(style.Fill), style.Justify(style.End), style.Padding(8, 0), style.Gap(12), style.Align(style.Start))
	outer.OnHover(a.threadHover(row.id))
	outer.Children(func() {
		ui.Column().Style(style.MaxWidth(560), style.Gap(4)).Children(func() {
			// The user's turn is a filled bubble in the same recessed tone as an
			// input: a message about to be sent, not a card of its own.
			bubble := ui.Column().Style(style.Padding(12, 16), style.Radius(theme.Radius), style.Background(t.Field), style.Gap(8))
			bubble.Children(func() {
				a.images(row.images, 180, 120)
				if row.text != "" {
					// The person's own words get the same markdown as an answer:
					// a quoted bot reply pasted into the box carried its ** and
					// backticks as punctuation otherwise, and a long one pushed
					// the reply it was answering off the screen.
					a.answerBody(t, row, t.Field)
				}
			})
			a.messageActions(t, row, true)
		})
		a.userAvatarView(t, avatarSize)
	})
}

// assistantRow is full width and has no bubble: the answer belongs to the page,
// not to a card.
func (a *App) assistantRow(t theme.Tokens, row threadRow) {
	outer := ui.Row().Style(style.Width(style.Fill), style.Padding(8, 0), style.Gap(12), style.Align(style.Start))
	outer.OnHover(a.threadHover(row.id))
	outer.Children(func() {
		if row.lead {
			a.avatarView(avatarSize)
		} else {
			ui.Box().Style(style.Width(avatarSize))
		}
		ui.Column().Style(style.Grow(1), style.MinWidth(0), style.Gap(4)).Children(func() {
			a.images(row.images, 240, 160)
			if row.text != "" {
				a.answerBody(t, row, t.Surface)
			}
			a.messageActions(t, row, false)
		})
	})
}

// longAnswerChars is where an answer stops being read and starts being scrolled:
// about a screenful at 13 points in a 680-point measure.
const longAnswerChars = 900

// longAnswerHeight is the preview's height: fourteen lines and a little air, so
// the cut lands inside a paragraph rather than after a heading.
const longAnswerHeight = 300

// answerBody is the model's answer, with the length of it behind a fold. A 2000
// character status report pushes everything after it off the screen, and the
// person reading a chat wants the newest exchange first, not one wall of prose.
func (a *App) answerBody(t theme.Tokens, row threadRow, behind style.Color) {
	if len([]rune(row.text)) <= longAnswerChars {
		markdown.View(row.text, a.transcriptMarkdown(t))
		return
	}
	open := a.workspace.vm.longOpen[row.id]
	ui.Column().Style(style.Width(style.Fill), style.Gap(4)).Children(func() {
		if open {
			markdown.View(row.text, a.transcriptMarkdown(t))
		} else {
			preview := ui.Column().Style(style.Width(style.Fill), style.MaxHeight(longAnswerHeight), style.Overflow(style.ClipY))
			preview.Children(func() {
				markdown.View(row.text, a.transcriptMarkdown(t))
			})
			// The clip lands inside a line whatever height is chosen, and half a
			// glyph reads as a strikethrough. A scrim over the last few points
			// fades it out instead, the way a fold is meant to look.
			ui.Box().Style(style.Width(style.Fill), style.Height(14), style.Margin(-14, 0, 0, 0), ui.GradientFill(ui.LinearGradient{From: behind.Alpha(0), To: behind, Angle: 180}))
		}
		fold := ui.ButtonBase().Style(style.Width(96), style.Height(20), style.Padding(0, 4), style.Radius(theme.RadiusChip), style.Justify(style.Start), style.Align(style.Center), style.Cursor(style.CursorPointer))
		fold = fold.Style(style.Hover(style.Background(t.Field)))
		fold.Children(func() {
			label := i18n.T("answerMore")
			if open {
				label = i18n.T("answerLess")
			}
			ui.Text(label).Style(style.FontSize(theme.TextSmall), style.FontWeight(500), style.TextColor(t.Ink2), style.MaxLines(1))
		})
		fold.OnClick(func() {
			a.workspace.vm.longOpen[row.id] = !open
			a.invalidate()
		})
	})
}

// lastLineText is where a thought currently is: the start has already been
// read, and one line is all the live row has room for.
func lastLineText(text string) string {
	lines := strings.Split(strings.TrimSpace(text), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if line := strings.TrimSpace(lines[i]); line != "" {
			return clip(oneLine(line), 140)
		}
	}
	return ""
}

// thinkingRow is the model's reasoning as a block of its own. Folded it is a
// line with the first thing it thought; open it is the whole trace, markdown
// and all. The tool calls stay a separate fold, the way assistant-ui keeps
// Reasoning and ToolGroup apart: "4 步" should mean four calls.
func (a *App) thinkingRow(t theme.Tokens, row threadRow) {
	key := row.id
	open, seen := a.workspace.vm.folds[key]
	if !seen {
		open = row.newest
	}
	// In the answer's own column: a thought belongs to the message it led to,
	// not to the middle of the page.
	ui.Row().Style(style.Width(style.Fill), style.Padding(8, 0), style.Gap(12), style.Align(style.Start)).Children(func() {
		ui.Box().Style(style.Width(avatarSize))
		ui.Column().Style(style.Grow(1), style.MinWidth(0)).Children(func() {
			// ThinkingState's header: a 16px sparkle, the label at 13 medium in
			// ink-2, and a chevron that turns over when the trace opens.
			header := ui.ButtonBase().Style(style.Width(style.Fill), style.Height(26), style.Radius(theme.RadiusChip), style.Padding(0), style.Justify(style.Start), style.Cursor(style.CursorPointer), style.Gap(8), style.Align(style.Center)).
				Label(i18n.T("thinking"))
			header.Children(func() {
				if open {
					ui.Icon(icons.ChevronDown).Style(style.Width(14), style.Height(14)).Style(style.TextColor(t.Ink3))
				} else {
					ui.Icon(icons.ChevronRight).Style(style.Width(14), style.Height(14)).Style(style.TextColor(t.Ink3))
				}
				sparkle := t.Ink3
				if row.newest && a.running() {
					// ThinkingState fills the glyph while the thought is being had
					// and leaves it hollow once the answer is out.
					sparkle = t.Ink2
				}
				ui.Icon(icons.Sparkle).Style(style.Width(16), style.Height(16)).Style(style.TextColor(sparkle))
				ui.Text(i18n.T("thinking")).Style(style.FontSize(theme.TextBody), style.FontWeight(500), style.TextColor(t.Ink2))
				if !open {
					ui.Text(oneLine(row.text)).Style(style.FontSize(theme.TextRow), style.TextColor(t.Ink3), style.MaxLines(1), style.Grow(1))
				}
			})
			header.OnClick(func() {
				a.workspace.vm.folds[key] = !open
				a.invalidate()
			})
			if open {
				// A rule down the side, the way a quoted passage is marked: the
				// trace is read as background, not as the answer.
				ui.Row().Style(style.Width(style.Fill), style.Padding(4, 0, 4, 8), style.Gap(12), style.Align(style.Stretch)).Children(func() {
					ui.Box().Style(style.Width(2), style.Radius(1), style.Background(t.Line))
					ui.Column().Style(style.Grow(1), style.MinWidth(0)).Children(func() {
						markdown.View(row.text, a.transcriptMarkdown(t))
					})
				})
			}
		})
	})
}
