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

// Worktrees is GET /api/worktrees: the project's leftovers, base first.
type Worktrees struct {
	Worktrees []Worktree `json:"worktrees"`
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
	HasMore       bool      `json:"hasMore"`
	Model         *ModelRef `json:"model"`
	ThinkingLevel string    `json:"thinkingLevel"`
	Usage         *Usage    `json:"usage"`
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

// Commit is one commit in the branch view.
type Commit struct {
	Hash    string `json:"hash"`
	Short   string `json:"short"`
	Date    string `json:"date"`
	Subject string `json:"subject"`
	Files   int    `json:"files"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
}

// Branch is one local branch with its tracking state.
type Branch struct {
	Name     string `json:"name"`
	Current  bool   `json:"current"`
	Upstream string `json:"upstream"`
	Track    string `json:"track"`
}

// BranchOwner is the chat whose worktree holds a branch. A branch checked out in
// one worktree cannot be checked out in a second, so the list has to say who
// owns what rather than only which names exist.
type BranchOwner struct {
	ConversationID int    `json:"conversationId"`
	Dir            string `json:"dir"`
}

// BranchRef is one row of GET /api/branches: how far the branch stands from the
// base on both sides, and whether it is the base or the one checked out.
type BranchRef struct {
	Name     string       `json:"name"`
	Current  bool         `json:"current"`
	Base     bool         `json:"base"`
	Upstream string       `json:"upstream"`
	Track    string       `json:"track"`
	Ahead    int          `json:"ahead"`
	Behind   int          `json:"behind"`
	Owner    *BranchOwner `json:"owner"`
}

// Branches is GET /api/branches: the checkout's branches, measured from base.
type Branches struct {
	// Named is what a person typed for this chat, empty when it keeps the derived
	// agent/conv-N default. Every project's checkout of the chat uses this name.
	Project string `json:"project"`
	// ProjectID is the project's id, which is what a workflow edit is addressed
	// to; the path is not an id and the two are not interchangeable.
	ProjectID string      `json:"projectId"`
	Worktree  string      `json:"worktree"`
	Named     string      `json:"named"`
	Base      string      `json:"base"`
	Current   string      `json:"current"`
	Branches  []BranchRef `json:"branches"`
	Error     string      `json:"error"`
}

// Workflow is where this project's work walks: the branch 提测 hands to, the
// branch the release request goes to, and how many review rounds a request gets.
type Workflow struct {
	Origin        string `json:"origin"`
	TestBase      string `json:"testBase"`
	ReleaseTarget string `json:"releaseTarget"`
	RoundLimit    int    `json:"roundLimit"`
}

// Remote is where the worktree pushes to.
type Remote struct {
	URL    string `json:"url"`
	Kind   string `json:"kind"`
	WebURL string `json:"webUrl"`
}

// Git is GET /api/git.
type Git struct {
	Worktree   string   `json:"worktree"`
	Branch     string   `json:"branch"`
	Base       string   `json:"base"`
	Origin     string   `json:"origin"`
	Commits    []Commit `json:"commits"`
	Branches   []Branch `json:"branches"`
	Remote     Remote   `json:"remote"`
	CompareURL string   `json:"compareUrl"`
}

// PushResult is POST /api/push; Status names the variant, the rest are the
// fields that variant carries.
type PushResult struct {
	Status     string `json:"status"`
	Branch     string `json:"branch"`
	Remote     string `json:"remote"`
	CompareURL string `json:"compareUrl"`
	Output     string `json:"output"`
	Message    string `json:"message"`
}

// WorktreeRemoved is POST /api/worktree/remove: Status is "removed", or
// "unmerged" when the branch still holds commits that would be lost.
type WorktreeRemoved struct {
	Status  string `json:"status"`
	Branch  string `json:"branch"`
	Commits int    `json:"commits"`
	Message string `json:"message"`
}

// MergeRequest is the open request for a chat's branch, as glab reports it.
// Merge is reduced from GitLab's two status fields to the three answers the
// client draws: "mergeable", "conflicted" or "unchecked".
type MergeRequest struct {
	IID     int    `json:"iid"`
	Title   string `json:"title"`
	State   string `json:"state"`
	Draft   bool   `json:"draft"`
	WebURL  string `json:"webUrl"`
	Source  string `json:"source"`
	Target  string `json:"target"`
	Merge   string `json:"merge"`
	Notes   int    `json:"notes"`
	Author  string `json:"author"`
	Updated string `json:"updated"`
}

// MRStatus is GET /api/mr. Status names the variant: "ok" carries MR when there
// is one, and the rest say why there is no answer to give — "no-remote",
// "not-gitlab", "detached", "not-authenticated", "no-glab" or "failed".
type MRStatus struct {
	Project  string        `json:"project"`
	Worktree string        `json:"worktree"`
	Branch   string        `json:"branch"`
	Base     string        `json:"base"`
	Remote   Remote        `json:"remote"`
	Status   string        `json:"status"`
	MR       *MergeRequest `json:"mr"`
	Message  string        `json:"message"`
	URL      string        `json:"url"`
}

// Extension is one installed plugin, and whether this chat is using it. Installed
// is the registry's business; enabled is the conversation's.
type Extension struct {
	Name      string   `json:"name"`
	Namespace string   `json:"namespace"`
	Tools     []string `json:"tools"`
	Sections  int      `json:"sections"`
	Hooks     int      `json:"hooks"`
	Wraps     int      `json:"wraps"`
	Tasks     int      `json:"tasks"`
	Enabled   bool     `json:"enabled"`
	Fixed     string   `json:"fixed"`
}

// Stage is one step of the pipeline a chat's work walks through. The bridge names
// no stage of its own: it reports what git and GitLab know, and the client draws it.
// State is todo, active, done or blocked.
type Stage struct {
	Key        string `json:"key"`
	Label      string `json:"label"`
	State      string `json:"state"`
	NextAction string `json:"nextAction"`
	BlockedBy  string `json:"blockedBy"`
	Detail     string `json:"detail"`
}

// Stages is GET /api/stages: the four steps, plus the review rounds that cap a
// merge request. Rounds count distinct commits a person commented on.
type Stages struct {
	Project    string   `json:"project"`
	Worktree   string   `json:"worktree"`
	Branch     string   `json:"branch"`
	Base       string   `json:"base"`
	Target     string   `json:"target"`
	Rounds     int      `json:"rounds"`
	RoundLimit int      `json:"roundLimit"`
	Reviewers  []string `json:"reviewers"`
	Stages     []Stage  `json:"stages"`
}

// BranchName is POST /api/branch-name: what naming a chat's branch did, or what
// stopped it (a pushed branch, a dirty checkout, a name already taken).
type BranchName struct {
	Status  string `json:"status"`
	Branch  string `json:"branch"`
	Message string `json:"message"`
}

// PipelineJob is one job of a CI run.
type PipelineJob struct {
	ID           int      `json:"id"`
	Name         string   `json:"name"`
	Stage        string   `json:"stage"`
	Status       string   `json:"status"`
	WebURL       string   `json:"webUrl"`
	Duration     *float32 `json:"duration"`
	AllowFailure bool     `json:"allowFailure"`
}

// PipelineRun is one run of the branch's pipeline.
type PipelineRun struct {
	ID      int    `json:"id"`
	Status  string `json:"status"`
	Ref     string `json:"ref"`
	SHA     string `json:"sha"`
	WebURL  string `json:"webUrl"`
	Source  string `json:"source"`
	Created string `json:"created"`
	Updated string `json:"updated"`
}

// Pipeline is GET /api/pipeline: the branch's latest run and the jobs under it.
type Pipeline struct {
	Project  string        `json:"project"`
	Worktree string        `json:"worktree"`
	Branch   string        `json:"branch"`
	Status   string        `json:"status"`
	Message  string        `json:"message"`
	Remote   *Remote       `json:"remote"`
	Pipeline *PipelineRun  `json:"pipeline"`
	Jobs     []PipelineJob `json:"jobs"`
	Stages   []string      `json:"stages"`
}

// JobTrace is GET /api/job: the tail of one job's log.
type JobTrace struct {
	JobID   int    `json:"jobId"`
	Status  string `json:"status"`
	Message string `json:"message"`
	Text    string `json:"text"`
	Cut     bool   `json:"cut"`
}

// PipelineWrite is POST /api/pipeline: "ok" or the reason it was not.
type PipelineWrite struct {
	Status  string `json:"status"`
	Message string `json:"message"`
}

// MRWrite is POST /api/mr: Status is "created" or "merged", or one of the
// reasons above.
type MRWrite struct {
	Status  string        `json:"status"`
	MR      *MergeRequest `json:"mr"`
	URL     string        `json:"url"`
	IID     int           `json:"iid"`
	Message string        `json:"message"`
}

// AccessLevel is how much a chat may do.
type AccessLevel string

const (
	AccessClosed AccessLevel = "closed"
	AccessOwner  AccessLevel = "owner"
	AccessGroup  AccessLevel = "group"
)

// AccessRow is one chat's access in the access panel.
type AccessRow struct {
	ChatID         string      `json:"chatId"`
	Level          AccessLevel `json:"level"`
	ConversationID int         `json:"conversationId"`
	Title          string      `json:"title"`
	ChatName       string      `json:"chatName"`
	ChatOwner      string      `json:"chatOwner"`
	Members        int         `json:"members"`
}

// AccessView is GET /api/access.
type AccessView struct {
	Chats     []AccessRow `json:"chats"`
	EnvChats  []string    `json:"envChats"`
	OwnerChat string      `json:"ownerChat"`
}

// AuditEvent is one row of the access audit log.
type AuditEvent struct {
	At     int64       `json:"at"`
	Kind   string      `json:"kind"`
	Who    string      `json:"who"`
	Chat   string      `json:"chat"`
	Level  AccessLevel `json:"level"`
	Tool   string      `json:"tool"`
	Detail string      `json:"detail"`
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
