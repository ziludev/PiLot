package app

import (
	"bytes"
	"encoding/json"
	"github.com/egoist/mygo/ui"
	"pilot/internal/i18n"
	"pilot/internal/protocol"
	"sort"
	"time"
)

type threadRowKind int

const (
	rowUser threadRowKind = iota
	rowAssistant
	// rowThinking is the model's reasoning, kept out of rowSteps so the step
	// count stays a count of calls.
	rowThinking
	rowSteps
	rowError
	rowLive
	// rowDay is the date rule that opens a day's messages. It is a row, not a
	// property of the message under it, because it has to survive scrolling
	// past the first message of the day.
	rowDay
	// rowDone is the report_done verdict shown at the end of a settled turn.
	rowDone
)

type step struct {
	label string
	body  string
	// args is the call's arguments as they arrived: the summary on the header
	// is the index, this is the page under it.
	args string
	// out is the tool's result, unclipped: the fold shows a summary of the
	// call, and the output block under it is drawn from this.
	out string
	// failed is what the result said about itself, not what its text looks
	// like: an error is a state, not a string match.
	failed bool
	// thinking marks the run's own reasoning among its tool calls, so the row
	// does not hand a thought a tool's checkmark.
	thinking bool
	// awaiting is true until a result has been attached. A round queues its
	// calls up front and its results arrive as separate messages, so the next
	// result belongs to the first call still waiting, not to the last call.
	awaiting bool
	at       time.Time
	// done is when the result arrived, which is how long the call took.
	done time.Time
}

type imageRef struct {
	mime string
	data []byte

	// decoded and cache keep a thumbnail's bitmap for the frames after the
	// first: decoding a screenshot is not frame work.
	decoded bool
	cache   *ui.Bitmap
}

type threadRow struct {
	kind threadRowKind

	// id is stable across frames, so a folded step row keeps its state.
	id     string
	text   string
	images []imageRef

	// steps is the fold of one turn's thinking and tool calls; turn and the
	// chat it belongs to address the disclosure state.
	steps []step
	turn  int

	// entry is the id of the entry that produced the row, so the transcript can
	// place the line that marks what arrived since the last visit.
	entry int

	// liveThinking is what the turn in flight has thought so far, for rowLive.
	liveThinking string
	// liveStep is the tool the turn in flight is running now, for rowLive.
	liveStep string
	// liveHint is what that call is doing: the tail of its output, or the
	// command or path it was given. A turn runs `bash` twenty times; the name
	// alone makes every one of them look the same.
	liveHint string
	span     time.Duration
	noSpan   bool
	// newest marks the run of the latest turn. It opens by default: after a
	// turn ends, the tools it used are the thing worth reading without a
	// click, while the runs above it stay folded away.
	newest bool
	// lead marks the first text row of a turn, the one that carries the
	// avatar. A turn that says something, runs tools, then says more is one
	// message to read, and an avatar before every block turns that message
	// into a column of identical faces.
	lead bool
	// doneMet is the report_done verdict on a rowDone row.
	doneMet bool
}

// foldKey addresses one turn's disclosure state.
func foldKey(conversationID, turnID int) string {
	return itoa(conversationID) + ":" + itoa(turnID)
}

// threadRows projects one chat's entries into the transcript's rows: the user's
// bubble, the assistant's text, one folded step row per run, and errors.
func (a *App) threadRows(conversationID int) []threadRow {
	th := a.workspace.threads[conversationID]
	if th == nil || !th.loaded {
		return nil
	}
	cache, ok := a.workspace.vm.projection[conversationID]
	showDone := th.doneClaim != nil && !(conversationID == a.workspace.active && a.running())
	if ok && cache.version == th.version && cache.showDone == showDone {
		return cache.rows
	}
	rows, turns := projectEntries(conversationID, th.entries)
	if showDone {
		rows = append(rows[:len(rows):len(rows)], threadRow{
			kind:    rowDone,
			id:      "done-claim",
			text:    th.doneClaim.Why,
			doneMet: th.doneClaim.Met,
		})
	}
	a.workspace.vm.projection[conversationID] = projectionCache{version: th.version, showDone: showDone, rows: rows, turns: turns}
	return rows
}

type projectionCache struct {
	version  uint64
	showDone bool
	rows     []threadRow
	turns    []int
}

// projectEntries is the pure half of threadRows: entries in, rows out.
func projectEntries(conversationID int, entries []protocol.Entry) ([]threadRow, []int) {
	ordered := make([]protocol.Entry, len(entries))
	copy(ordered, entries)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].ID < ordered[j].ID })

	rows := make([]threadRow, 0, len(ordered))
	var turns []int
	turn := 0
	// A page and the socket's window can name the same entry twice, and two
	// rows with one id share one list state: the second copy of a message would
	// take the first one's scroll and hit. One entry, one row.
	seenEntry := map[int]bool{}
	stepRows := map[int]int{}  // turn id → index in rows
	thinkRows := map[int]int{} // turn id → index of its thinking row
	lastDay := ""

	for _, entry := range ordered {
		if seenEntry[entry.ID] {
			continue
		}
		seenEntry[entry.ID] = true
		view := parseEntry(entry)
		// The rule belongs to the day, not to the entry that happens to open
		// it: the same day printed once, however many entries share it. The
		// first day needs no rule — whatever is above it is the chat's start.
		day := dayKey(view.at)
		if day != "" && lastDay != "" && day != lastDay {
			rows = append(rows, threadRow{kind: rowDay, id: "day-" + day, text: dayLabel(view.at)})
		}
		if day != "" {
			lastDay = day
		}
		if view.userText != "" || len(view.images) > 0 {
			turn = entry.ID
			rows = append(rows, threadRow{
				kind:   rowUser,
				id:     "u" + itoa(entry.ID),
				text:   view.userText,
				images: view.images,
				turn:   entry.ID,
				entry:  entry.ID,
			})
		}
		for _, block := range view.blocks {
			switch block.kind {
			case "text":
				rows = append(rows, threadRow{
					kind:   rowAssistant,
					id:     "a" + itoa(entry.ID) + "." + itoa(block.index),
					text:   block.text,
					images: block.images,
					turn:   turn,
					entry:  entry.ID,
				})
			case "thinking":
				if turn == 0 {
					turn = entry.ID
				}
				if idx, ok := thinkRows[turn]; ok {
					// A turn can think, call, and think again; it is one trace.
					rows[idx].text += "\n\n" + block.text
					continue
				}
				rows = append(rows, threadRow{
					kind:  rowThinking,
					id:    foldKey(conversationID, turn) + ":thinking",
					text:  block.text,
					turn:  turn,
					entry: entry.ID,
				})
				thinkRows[turn] = len(rows) - 1
			case "tool-result":
				// A result belongs to the call above it: one line per step.
				if turn == 0 {
					turn = entry.ID
				}
				if idx, ok := stepRows[turn]; ok {
					if last := awaitingStep(&rows[idx].steps); last != nil {
						if last.out == "" {
							last.out = block.text
						} else {
							last.out += "\n" + block.text
						}
						last.failed = last.failed || block.failed
						last.awaiting = false
						if !block.at.IsZero() {
							last.done = block.at
						}
						continue
					}
				}
				fallthrough
			default: // step
				if turn == 0 {
					turn = entry.ID
				}
				step := step{label: block.name, body: block.text, args: block.args,
					thinking: block.thinking, awaiting: !block.thinking, at: block.at}
				if step.label == "" {
					step.label = i18n.T("thinking")
				}
				idx, ok := stepRows[turn]
				if !ok {
					rows = append(rows, threadRow{
						kind:  rowSteps,
						id:    foldKey(conversationID, turn),
						turn:  turn,
						entry: entry.ID,
					})
					idx = len(rows) - 1
					stepRows[turn] = idx
					turns = append(turns, turn)
				}
				rows[idx].steps = append(rows[idx].steps, step)
			}
		}
		if view.errText != "" {
			rows = append(rows, threadRow{
				kind: rowError,
				id:   "e" + itoa(entry.ID),
				text: view.errText,
				// Which words to send again when the reader asks to retry.
				turn:  turn,
				entry: entry.ID,
			})
		}
	}
	for _, idx := range stepRows {
		span, ok := stepsSpan(rows[idx].steps)
		rows[idx].span = span
		rows[idx].noSpan = !ok
	}
	for i := len(rows) - 1; i >= 0; i-- {
		if rows[i].kind == rowSteps {
			rows[i].newest = true
			break
		}
	}
	leadTurn := 0
	for i := range rows {
		switch rows[i].kind {
		case rowUser:
			leadTurn = 0
		case rowAssistant:
			rows[i].lead = rows[i].turn != leadTurn
			leadTurn = rows[i].turn
		}
	}
	return rows, turns
}

// awaitingStep is the call a result belongs to: the first one still waiting.
// Results arrive in the order their calls were made, and thinking never waits.
func awaitingStep(steps *[]step) *step {
	for i := 0; i < len(*steps); i++ {
		if s := &(*steps)[i]; s.awaiting {
			return s
		}
	}
	return nil
}

// stepsSpan is the time the folded steps took: first step to last.
func stepsSpan(steps []step) (time.Duration, bool) {
	var first, last time.Time
	for _, s := range steps {
		if !s.at.IsZero() && (first.IsZero() || s.at.Before(first)) {
			first = s.at
		}
		end := s.done
		if end.IsZero() {
			end = s.at
		}
		if !end.IsZero() && (last.IsZero() || end.After(last)) {
			last = end
		}
	}
	if first.IsZero() || last.IsZero() || last.Before(first) {
		return 0, false
	}
	return last.Sub(first), true
}

// entryBlock is one drawable piece of an entry, in source order.
type entryBlock struct {
	kind     string // text, step, tool-result
	index    int
	text     string
	name     string
	args     string
	failed   bool
	thinking bool
	at       time.Time
	images   []imageRef
}

type entryView struct {
	// at is the entry's first message time, which is what places it in a day.
	at       time.Time
	userText string
	images   []imageRef
	blocks   []entryBlock
	errText  string
}

// parseEntry reads one bridge entry into the pieces the transcript draws. The
// entry's model is the pi message that produced it, sometimes several.
func parseEntry(entry protocol.Entry) entryView {
	var view entryView
	if len(entry.Model) == 0 {
		return view
	}
	var messages []modelMessage
	if err := json.Unmarshal(entry.Model, &messages); err != nil {
		return view
	}
	blockIndex := 0
	for _, msg := range messages {
		at := unixTime(msg.Timestamp)
		if view.at.IsZero() && !at.IsZero() {
			view.at = at
		}
		if msg.Role == "user" {
			text, images := userContent(msg.Content)
			view.userText = text
			view.images = images
		}
		if msg.Role == "toolResult" {
			view.blocks = append(view.blocks, entryBlock{
				kind:   "tool-result",
				text:   contentText(msg.Content),
				failed: msg.IsError,
				images: contentImages(msg.Content),
				at:     at,
			})
		}
		for _, part := range modelParts(msg.Content) {
			switch part.Type {
			case "text":
				if msg.Role == "assistant" && part.Text != "" {
					view.blocks = append(view.blocks, entryBlock{kind: "text", index: blockIndex, text: part.Text, at: at})
					blockIndex++
				}
			case "thinking":
				// Whole, not one line: the point of opening a thought is to read
				// it, and a summary is what the folded row already has.
				view.blocks = append(view.blocks, entryBlock{kind: "thinking", text: part.Thinking, at: at})
			case "toolCall":
				view.blocks = append(view.blocks, entryBlock{
					kind: "step", name: part.Name, text: argsSummary(part.Arguments),
					args: prettyArgs(part.Arguments), at: at,
				})
			case "image":
				// A user's pictures belong to their bubble; one that comes back
				// inside an assistant message is drawn with the answer.
				if msg.Role != "user" {
					view.blocks = append(view.blocks, entryBlock{kind: "text", index: blockIndex, images: imageRefs(part), at: at})
					blockIndex++
				}
			}
		}
		if msg.ErrorMessage != "" || msg.StopReason == "error" {
			text := msg.ErrorMessage
			if text == "" {
				text = i18n.T("loadFailed")
			}
			view.errText = text
		}
	}
	return view
}

type modelMessage struct {
	Role         string          `json:"role"`
	Content      json.RawMessage `json:"content"`
	Timestamp    int64           `json:"timestamp"`
	StopReason   string          `json:"stopReason"`
	ErrorMessage string          `json:"errorMessage"`
	// IsError is the tool result's own verdict; the bridge writes it on the
	// message, not on a content part.
	IsError bool `json:"isError"`
}

type modelPart struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	Thinking  string          `json:"thinking"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
	Data      string          `json:"data"`
	MimeType  string          `json:"mimeType"`
}

// modelParts reads a message's content, which is a string for plain text and a
// list of parts for everything else.
func modelParts(content json.RawMessage) []modelPart {
	trimmed := trimSpaceBytes(content)
	if len(trimmed) == 0 || trimmed[0] != '[' {
		return nil
	}
	var parts []modelPart
	if err := json.Unmarshal(trimmed, &parts); err != nil {
		return nil
	}
	return parts
}

func userContent(content json.RawMessage) (string, []imageRef) {
	parts := modelParts(content)
	if parts == nil {
		return contentText(content), nil
	}
	var texts []string
	var images []imageRef
	for _, part := range parts {
		switch part.Type {
		case "text":
			if part.Text != "" {
				texts = append(texts, part.Text)
			}
		case "image":
			images = append(images, imageRefs(part)...)
		}
	}
	return joinLines(texts), images
}

func contentText(content json.RawMessage) string {
	var text string
	if err := json.Unmarshal(content, &text); err == nil {
		return text
	}
	parts := modelParts(content)
	var texts []string
	for _, part := range parts {
		if part.Type == "text" && part.Text != "" {
			texts = append(texts, part.Text)
		}
	}
	return joinLines(texts)
}

func contentImages(content json.RawMessage) []imageRef {
	parts := modelParts(content)
	var images []imageRef
	for _, part := range parts {
		if part.Type == "image" {
			images = append(images, imageRefs(part)...)
		}
	}
	return images
}

func imageRefs(part modelPart) []imageRef {
	data := decodeBase64(part.Data)
	if len(data) == 0 {
		return nil
	}
	mime := part.MimeType
	if mime == "" {
		mime = "image/png"
	}
	return []imageRef{{mime: mime, data: data}}
}

// prettyArgs is a call's arguments as JSON a reader can scan: indented, one key
// per line. The one-line summary on the call's header stays the index; this is
// what the fold opens onto.
func prettyArgs(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var out bytes.Buffer
	if err := json.Indent(&out, raw, "", "  "); err != nil {
		return string(raw)
	}
	return out.String()
}

// argsDetail is the arguments worth drawing under the summary: a single key is
// already on the header in full, so repeating it as a block is only height.
func argsDetail(args string) string {
	if args == "" {
		return ""
	}
	var object map[string]any
	if err := json.Unmarshal([]byte(args), &object); err == nil && len(object) <= 1 {
		return ""
	}
	return args
}

// argsSummary is a tool call's arguments on one line, for the folded step.
func argsSummary(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var object map[string]any
	if err := json.Unmarshal(raw, &object); err == nil {
		for _, key := range []string{"path", "command", "query", "url", "file"} {
			if value, ok := object[key]; ok {
				if text, ok := value.(string); ok && text != "" {
					return clip(oneLine(text), 80)
				}
			}
		}
	}
	return clip(oneLine(string(raw)), 80)
}
