// Package protocol holds the wire shapes of the agent bridge, as the earlier client
// client declared them in the old client/lib/api.ts and the old client/the old client's store.
//
// Entries are the one shape the backend keeps extending: their Data (and
// Model) stay raw JSON here so that a field this client does not know yet
// cannot break the decode. The views parse what they understand.
package protocol

import "encoding/json"

// Entry is one transcript row. Kind names the payload in Data.
type Entry struct {
	ID    int             `json:"id"`
	Kind  string          `json:"kind"`
	Model json.RawMessage `json:"model"`
	Data  json.RawMessage `json:"data"`
}

// Surface is one conversation as the rail lists it.
type Surface struct {
	SurfaceID      string  `json:"surfaceId"`
	ConversationID int     `json:"conversationId"`
	Kind           string  `json:"kind"`
	Cost           float64 `json:"cost"`
	Tokens         int     `json:"tokens"`
	ThreadKey      string  `json:"threadKey"`
	ThreadParent   int     `json:"threadParent"`
	Title          string  `json:"title"`
	Archived       bool    `json:"archived"`
	// ChatType is what Feishu calls the chat: "p2p" for a single chat, "group"
	// for a group or a topic group. Empty when the bridge has never asked, which
	// the rail files under 其他 rather than guessing.
	ChatType string `json:"chatType"`
	// Topic marks a 话题群, where every message is its own topic.
	Topic     bool   `json:"topic"`
	ProjectID string `json:"projectId"`
	// LastStop is how the chat's newest assistant reply ended when that was an
	// error or an abort. A finished answer leaves it empty, which is what tells a
	// row that needs its owner apart from one that merely answered.
	LastStop string `json:"lastStop"`
}

// Health is GET /api/health: what the bridge says about itself. The footer
// shows it next to the workspace path, so that a bridge which died and came
// back is something the user can see instead of guess at.
type Health struct {
	PID        int    `json:"pid"`
	StartedAt  string `json:"startedAt"` // ISO
	UptimeMS   int64  `json:"uptimeMs"`
	Version    string `json:"version"`
	QueueDepth int    `json:"queueDepth"`
	Running    int    `json:"runningTurns"`
	Chats      int    `json:"conversations"`
	// Queued is the same queue split by conversation, so the rail can badge the
	// chat a waiting message actually sits behind.
	Queued map[string]int `json:"queued"`
	// RunningNow is the conversations with a turn in flight, by id: the rail
	// spins on those rows rather than making the user open each chat to see
	// whether the agent is still working.
	RunningNow map[string]bool `json:"running"`
	// Feishu is the transport's own health: the footer draws it next to the bridge's,
	// because a bridge that is up while the bot is deaf reads as "answered nothing".
	Feishu Feishu `json:"feishu"`
}

// Task is a background or sleeping task the agent runs.
type Task struct {
	ID             int    `json:"id"`
	Kind           string `json:"kind"`
	ConversationID int    `json:"conversationId"`
	// Owner is the chat the work was filed from, when it was filed by one: a task
	// without it belongs to nobody and cannot report back.
	Owner      *int   `json:"owner"`
	Background bool   `json:"background"`
	State      string `json:"state"`
	Until      int64  `json:"until"`
	Title      string `json:"title"`
	// StartedAt is when the harness took the work (ms), so the window can time
	// the turn it is watching.
	StartedAt int64 `json:"startedAt"`
	// Spend is what the task's last run cost, for tasks that run unattended.
	Spend *TaskSpend `json:"spend"`
}

// TaskSpend is one run's price, as the bridge measured it around the turn.
type TaskSpend struct {
	Cost   float64 `json:"cost"`
	Tokens int     `json:"tokens"`
}

// ProjectOpen is what POST /api/projects answered: whether the path was added,
// was already known, is not a repo, or does not exist.
type ProjectOpen struct {
	Status  string   `json:"status"`
	Project *Project `json:"project"`
}

// ProjectRemoved is what POST /api/projects/remove answered, with the chats it
// moved back to the built-in workspace.
type ProjectRemoved struct {
	Status     string `json:"status"`
	MovedChats int    `json:"movedChats"`
}

// Project groups conversations that share a working directory.
type Project struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Path      string `json:"path"`
	Builtin   bool   `json:"builtin"`
	CreatedAt int64  `json:"createdAt"`
}

// Worktree is one checkout left in a project's .worktrees: work a session did,
// whether or not that session still exists.
type Worktree struct {
	Dir            string `json:"dir"`
	ConversationID *int   `json:"conversationId"`
	Branch         string `json:"branch"`
	Ahead          int    `json:"ahead"`
	Behind         int    `json:"behind"`
	Dirty          bool   `json:"dirty"`
	Merged         bool   `json:"merged"`
	// Occupied is whether a conversation with that number is still in the store:
	// adopting an occupied checkout gives two chats one directory.
	Occupied bool `json:"occupied"`
}

// Feishu is the bridge's health view of the Feishu transport.
type Feishu struct {
	Ready bool `json:"ready"`
	// Since is when the link last came up, so a footer can say how long it has held.
	Since int64 `json:"since"`
	// Started is whether the bridge ever tried to connect at all: an unconfigured
	// bot is not a broken one.
	Started   bool   `json:"started"`
	DownMs    int64  `json:"downMs"`
	Flaps     int    `json:"flaps"`
	LastError string `json:"lastError"`
	// LastErrorAt is when LastError last happened (ms), so a footer can say
	// "2m ago" instead of leaving a stale error looking current.
	LastErrorAt *int64 `json:"lastErrorAt"`
}

// SearchHit is one match of GET /api/search, which looks inside transcript text
// across conversations rather than at titles.
type SearchHit struct {
	ConversationID int    `json:"conversationId"`
	EntryID        int    `json:"entryId"`
	Kind           string `json:"kind"`
	Snippet        string `json:"snippet"`
}

// State is GET /api/state.
type State struct {
	Surfaces []Surface `json:"surfaces"`
	Tasks    []Task    `json:"tasks"`
	Projects []Project `json:"projects"`
	Feishu   *Feishu   `json:"feishu"`
}

// LiveDoc is the "pi.live" document the socket pushes: the run in flight, its
// generation and the tool calls it has started.
type LiveDoc struct {
	Run        json.RawMessage   `json:"run"`
	Generation json.RawMessage   `json:"generation"`
	Tools      []json.RawMessage `json:"tools"`
	// Items is pi.inbox: messages the harness has taken but not yet turned into
	// entries, which is the queue the composer shows above the box.
	Items []InboxItem `json:"items"`
}

// InboxItem is one message waiting for the running turn to finish.
type InboxItem struct {
	ID      int             `json:"id"`
	Mode    string          `json:"mode"` // steer: join this turn; followUp: wait for the next
	Content json.RawMessage `json:"content"`
}

// Frame is one socket message: a patch of the conversation the client asked
// about.
type Frame struct {
	Value *FrameValue `json:"value"`
}

// FrameValue carries the entries so far and the live documents by name.
type FrameValue struct {
	Entries []Entry            `json:"entries"`
	Docs    map[string]LiveDoc `json:"docs"`
}

// ModelRef identifies a model without its display data.
type ModelRef struct {
	Provider string `json:"provider"`
	ModelID  string `json:"modelId"`
}

// ModelEntry is one model the bridge can run.
type ModelEntry struct {
	Provider       string    `json:"provider"`
	ProviderName   string    `json:"providerName"`
	ID             string    `json:"id"`
	Name           string    `json:"name"`
	Reasoning      bool      `json:"reasoning"`
	ContextWindow  int       `json:"contextWindow"`
	MaxTokens      int       `json:"maxTokens"`
	Cost           ModelCost `json:"cost"`
	ThinkingLevels []string  `json:"thinkingLevels"`
}

// Models is GET /api/models: the catalog and the model a new chat starts on.
type Models struct {
	Models  []ModelEntry `json:"models"`
	Default *ModelRef    `json:"default"`
}

// ModelCost is the price per million tokens.
type ModelCost struct {
	Input  float64 `json:"input"`
	Output float64 `json:"output"`
}

// Usage is the running cost of the open conversation.
type Usage struct {
	Cost   float64 `json:"cost"`
	Tokens int     `json:"tokens"`
	Turns  int     `json:"turns"`
}

// Conversation is GET /api/conversation.
type Conversation struct {
	Entries []Entry `json:"entries"`
	// HasMore says the chat holds entries older than the ones returned, so the
	// transcript can offer to read further back.
	HasMore        bool            `json:"hasMore"`
	Model          *ModelRef       `json:"model"`
	ThinkingLevel  string          `json:"thinkingLevel"`
	Usage          *Usage          `json:"usage"`
	PendingClarify *PendingClarify `json:"pendingClarify"`
	PendingPages   []PendingPage   `json:"pendingPages"`
	Ledger         *Ledger         `json:"ledger"`
	Handoff        *Handoff        `json:"handoff"`
	Agents         []Agent         `json:"agents"`
	DoneClaim      *DoneClaim      `json:"doneClaim"`
}

// Ledger is the ordered task checklist the kernel keeps per conversation.
type Ledger struct {
	Title string       `json:"title"`
	Items []LedgerItem `json:"items"`
	At    int64        `json:"at"`
}

// LedgerItem is one step; blocked carries why the step cannot move.
type LedgerItem struct {
	Text    string `json:"text"`
	Done    bool   `json:"done"`
	Blocked string `json:"blocked,omitempty"`
}

// Handoff is the note carried across a page turn (POST /api/reset).
type Handoff struct {
	Text      string `json:"text"`
	At        int64  `json:"at"`
	Requested bool   `json:"requested,omitempty"`
	From      int    `json:"from,omitempty"`
}

// Agent is one named collaborator in the conversation's agent registry.
type Agent struct {
	Name           string `json:"name"`
	Role           string `json:"role"`
	ConversationID int    `json:"conversationId"`
	Status         string `json:"status"`
	Current        string `json:"current"`
	Last           string `json:"last"`
	UpdatedAt      int64  `json:"updatedAt"`
}

// DoneClaim is the kernel's report_done verdict for the latest turn.
type DoneClaim struct {
	Met bool   `json:"met"`
	Why string `json:"why"`
	At  int64  `json:"at"`
}

// PendingClarify is a question the turn is blocked on: the composer shows it
// with its options instead of the normal input.
type PendingClarify struct {
	Question string   `json:"question"`
	Options  []string `json:"options"`
	At       int64    `json:"at"`
}

// PendingPage is a one-time secure input page the turn is waiting for. The
// token is the credential; the value typed there never reaches the transcript.
type PendingPage struct {
	Token string `json:"token"`
	Title string `json:"title"`
	Hint  string `json:"hint"`
	Kind  string `json:"kind"`
	URL   string `json:"url"`
	At    int64  `json:"at"`
}

// ActiveTool is one toolbox call still running, as GET /api/tools/active lists
// it. ElapsedMs is computed by the bridge when it answers.
type ActiveTool struct {
	CallID    string `json:"callId"`
	Tool      string `json:"tool"`
	Cwd       string `json:"cwd"`
	StartedAt int64  `json:"startedAt"`
	ElapsedMs int64  `json:"elapsedMs"`
	LastLine  string `json:"lastLine"`
}

// PendingApproval is one tool call waiting for the user's decision.
type PendingApproval struct {
	CallID    string `json:"callId"`
	GrantKey  string `json:"grantKey"`
	Tool      string `json:"tool"`
	Summary   string `json:"summary"`
	Reason    string `json:"reason"`
	SurfaceID string `json:"surfaceId"`
	// CreatedAt is epoch milliseconds: src/approvals.ts stamps it with
	// Date.now(), not seconds.
	CreatedAt int64 `json:"createdAt"`
}

// TaskFlow is the live execution graph returned by GET /api/task/flow.
type TaskFlow struct {
	TaskID         int           `json:"taskId"`
	Kind           string        `json:"kind"`
	Title          string        `json:"title"`
	Status         string        `json:"status"`
	ConversationID int           `json:"conversationId"`
	UpdatedAt      int64         `json:"updatedAt"`
	Nodes          []FlowNode    `json:"nodes"`
	Edges          []FlowEdge    `json:"edges"`
	TouchedFiles   []TouchedFile `json:"touchedFiles"`
}

// FlowNode is one step in the live execution graph. Nullable coordinates are
// pointers so an absent value stays distinct from zero.
type FlowNode struct {
	ID             string   `json:"id"`
	Kind           string   `json:"kind"`
	Title          string   `json:"title"`
	Subtitle       string   `json:"subtitle"`
	State          string   `json:"state"`
	ConversationID *int     `json:"conversationId"`
	CallID         string   `json:"callId"`
	StartedAt      *int64   `json:"startedAt"`
	EndedAt        *int64   `json:"endedAt"`
	ElapsedMs      int64    `json:"elapsedMs"`
	Steps          int      `json:"steps"`
	LastLine       string   `json:"lastLine"`
	Reads          []string `json:"reads"`
	Writes         []string `json:"writes"`
}

// FlowEdge links two flow nodes and carries the data-flow label.
type FlowEdge struct {
	From   string `json:"from"`
	To     string `json:"to"`
	Label  string `json:"label"`
	Active bool   `json:"active"`
}

// TouchedFile is one file read or written by a flow node.
type TouchedFile struct {
	Path string `json:"path"`
	Op   string `json:"op"`
	By   string `json:"by"`
}

// Note is one memory line.
type Note struct {
	At   string `json:"at"`
	Text string `json:"text"`
	// Source is where the line came from: "chat:12" when the agent remembered
	// it while talking in that conversation, "curator" for the nightly pass,
	// "feishu" for a memo typed into chat. Empty for lines written before
	// receipts existed, and the drawer then says nothing rather than guessing.
	Source string `json:"source,omitempty"`
}

// Memory is GET /api/memory: the three scopes the client shows.
type Memory struct {
	Global []Note `json:"global"`
	Work   []Note `json:"work"`
	Chat   []Note `json:"chat"`
}

// FileChange is one entry of the worktree's change list.
type FileChange struct {
	Path    string `json:"path"`
	Status  string `json:"status"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
}

// FilePayload is GET /api/file: a workspace file as the viewer shows it,
// truncated when it is too big to draw.
type FilePayload struct {
	Path      string `json:"path"`
	Content   string `json:"content"`
	Lines     int    `json:"lines"`
	Size      int    `json:"size"`
	Truncated bool   `json:"truncated"`
}

// Changes is GET /api/changes.
type Changes struct {
	Repo      bool         `json:"repo"`
	Branch    string       `json:"branch"`
	Diff      string       `json:"diff"`
	Files     []FileChange `json:"files"`
	Truncated bool         `json:"truncated"`
	Workspace string       `json:"workspace"`
	Error     string       `json:"error"`
}

// TaskDetail is GET /api/task.
type TaskDetail struct {
	ID             int             `json:"id"`
	Kind           string          `json:"kind"`
	ConversationID int             `json:"conversationId"`
	Owner          *int            `json:"owner"`
	Background     bool            `json:"background"`
	AbortRequested bool            `json:"abortRequested"`
	Status         string          `json:"status"`
	Phase          *string         `json:"phase"`
	Until          *int64          `json:"until"`
	Title          string          `json:"title"`
	Input          json.RawMessage `json:"input"`
	Outcome        json.RawMessage `json:"outcome"`
	SubAgents      []TaskSubAgent  `json:"subAgents"`
	ActiveTools    []ActiveTool    `json:"activeTools"`
}

// TaskSubAgent is one child conversation of a task: a build_feature pipeline's
// designer, implementer or tester, with how far it has got. A task with no
// children (an ordinary chat task) has none.
type TaskSubAgent struct {
	ConversationID int    `json:"conversationId"`
	Role           string `json:"role"`
	Steps          int    `json:"steps"`
	Tool           string `json:"tool"`
	Live           bool   `json:"live"`
	// StartedAt and EndedAt are wall clock milliseconds for the stage, so the
	// dialog can show how long this one has been running — the only progress a
	// pipeline that takes tens of minutes can honestly report. EndedAt is null
	// while the stage is still going.
	StartedAt *int64 `json:"startedAt"`
	EndedAt   *int64 `json:"endedAt"`
	// State is pending, live, done or failed. Rows draw from it rather than
	// from Live, because a stage that failed is not the same quiet as one that
	// finished.
	State string `json:"state"`
}

// MemorySuggestion is one candidate line from /api/memory/curate.
type MemorySuggestion struct {
	Text   string `json:"text"`
	Scope  string `json:"scope"`
	Reason string `json:"reason"`
}

// Curation is the reply of /api/memory/curate: what the model read and what it
// proposes. Error carries a failed pass in a 200, because a curation that finds
// nothing is not an error.
type Curation struct {
	Suggestions []MemorySuggestion `json:"suggestions"`
	Scanned     int                `json:"scanned"`
	Tokens      int                `json:"tokens"`
	Error       string             `json:"error"`
}

// MemoryApplied is the reply of /api/memory/apply: how many lines landed and
// how many the bridge already had.
type MemoryApplied struct {
	Added   int `json:"added"`
	Skipped int `json:"skipped"`
}

// UsageDay is one cell of the usage calendar.
type UsageDay struct {
	Date   string  `json:"date"`
	Cost   float64 `json:"cost"`
	Tokens int     `json:"tokens"`
}

// OutboxEntry is one Feishu message the bridge kept after a failed delivery.
// Dead entries carry DiedAt and Reason explaining why they stopped retrying.
type OutboxEntry struct {
	ID        string `json:"id"`
	ChatID    string `json:"chatId"`
	Text      string `json:"text"`
	Plain     bool   `json:"plain"`
	Meta      string `json:"meta"`
	LastError string `json:"lastError"`
	CreatedAt int64  `json:"createdAt"`
	Attempts  int    `json:"attempts"`
	NextAt    int64  `json:"nextAt"`
	DiedAt    int64  `json:"diedAt"`
	Reason    string `json:"reason"`
}

// Outbox is GET /api/outbox: messages still waiting and the dead letters.
type Outbox struct {
	Pending []OutboxEntry `json:"pending"`
	Dead    []OutboxEntry `json:"dead"`
}
