package app

import (
	"pilot/internal/i18n"
	"pilot/internal/protocol"
	"sort"
	"time"
)

// The projections: railRows() and threadRows(convID) turn the mirrored bridge
// state into the rows a frame draws. They are pure functions of the state they
// are handed, so a cache keyed by its version is all the invalidation there is.

type railSection int

const (
	railChats railSection = iota
)

type railRowKind int

const (
	railChat railRowKind = iota
	railTask
	railGroup
	railHint
	railSearchHit
)

type railRow struct {
	kind railRowKind
	conv protocol.Surface
	task protocol.Task

	// label is a group's title or a hint line; when is a task's next fire.
	label string
	when  string
	// cost is what the task's last run cost, drawn under its next fire.
	cost string
	// meta is the chat's source, empty for chats that have none worth naming.
	meta string
	// at is the chat's newest activity, drawn as a relative time when known.
	at     time.Time
	unread bool

	// hit is a search result: which chat and entry it came from, and the line
	// matched. A hit may point at a chat the rail's snapshot does not list.
	convID  int
	entryID int
	snippet string

	// section, count and open belong to a chat section's header: section names
	// the group it folds, count is how many chats are in it, open is whether
	// they are drawn.
	section string
	count   int
	open    bool
}

// sourceLabel names where a chat came from, in the rail's own words.
func sourceLabel(kind string) string {
	switch kind {
	case "feishu":
		return i18n.T("sourceFeishu")
	case "client":
		return i18n.T("sourceClient")
	case "other":
		return i18n.T("sourceOther")
	}
	return ""
}

// railRows projects the rail's list: the filtered chats, or the tasks by group.
// The chats come with the bridge's search hits above them, since that is where
// the user is looking when they type.
func (a *App) railRows() []railRow {
	return append(a.searchRows(), a.chatRows(lowerTrim(a.workspace.filter))...)
}

// searchRows is the 「搜索结果」 block: one line per hit, the chat it sits in and
// the matched text. It exists only for the query the hits belong to, so a reply
// that arrives after the user typed on is never drawn under the new query.
func (a *App) searchRows() []railRow {
	if !a.searchBlock(lowerTrim(a.workspace.filter)) {
		return nil
	}
	rows := make([]railRow, 0, len(a.panels.search.hits)+1)
	rows = append(rows, railRow{kind: railGroup, label: i18n.T("searchResults")})
	for _, hit := range a.panels.search.hits {
		rows = append(rows, railRow{
			kind:    railSearchHit,
			convID:  hit.ConversationID,
			entryID: hit.EntryID,
			label:   a.chatTitle(hit.ConversationID),
			snippet: oneLine(hit.Snippet),
		})
	}
	return rows
}

// chatSection is the section the rail files this chat under, 已归档 included.
func (a *App) chatSection(convID int) string {
	if a.prefs.pinnedChat(convID) {
		return sectionPinned
	}
	for _, s := range a.surfaceSnapshot() {
		if s.ConversationID != convID {
			continue
		}
		at := a.workspace.vm.tails[convID]
		if a.autoArchived(s, at) {
			return sectionArchived
		}
		return a.railSectionOf(s, at)
	}
	return ""
}

// railShelf is one heading in the rail, and the chats filed under it.
type railShelf struct{ key, label string }

// railShelves is the rail's order under the grouping the user asked for.
func (a *App) railShelves() []railShelf {
	out := make([]railShelf, 0, len(chatSections)+2)
	out = append(out, railShelf{sectionPinned, i18n.T("sectionPinned")})
	if !a.prefs.groupByProject() {
		for _, s := range chatSections {
			out = append(out, railShelf{s.key, i18n.T(s.label)})
		}
		return out
	}
	// Grouped by project: each project that holds a chat, in the order its newest
	// chat sits, and then the chats that belong to no project.
	seen := map[string]bool{}
	for _, s := range a.sortedSurfaces() {
		if s.ProjectID == "" || seen[s.ProjectID] {
			continue
		}
		seen[s.ProjectID] = true
		out = append(out, railShelf{projectSectionKey(s.ProjectID), a.projectLabel(s.ProjectID)})
	}
	return append(out, railShelf{sectionOther, i18n.T("sectionOther")})
}

// railSectionOf files one chat that is neither pinned nor archived.
func (a *App) railSectionOf(s protocol.Surface, at time.Time) string {
	if a.prefs.pinnedChat(s.ConversationID) {
		return sectionPinned
	}
	if a.prefs.groupByProject() {
		return projectSectionKey(s.ProjectID)
	}
	return chatSectionOf(s, at, a.workspace.now, a.sync.queued[s.ConversationID])
}

// projectSectionKey names one project's section. A chat with no project lands in
// 其他, which is also where the rest of the rail goes.
func projectSectionKey(projectID string) string {
	if projectID == "" {
		return sectionOther
	}
	return projectSectionPrefix + projectID
}

// projectLabel is a project's name, or its id when the catalogue has not come
// back yet — a heading is better than a blank.
func (a *App) projectLabel(projectID string) string {
	for _, p := range a.panels.projects.items {
		if p.ID == projectID {
			if p.Name != "" {
				return p.Name
			}
			return projectID
		}
	}
	return projectID
}

// revealChatSection unfolds the section holding the chat just opened. Folding
// away the conversation being read hides where the user is, so opening a chat
// unfolds its section once; a fold made afterwards is theirs and sticks.
func (a *App) revealChatSection(convID int) {
	section := a.chatSection(convID)
	if section == "" || !a.prefs.sectionClosed(section) {
		return
	}
	if a.prefs.Sections == nil {
		a.prefs.Sections = map[string]bool{}
	}
	a.prefs.Sections[section] = true
	savePrefs(a.prefs)
}

// chatTitle names the chat a hit belongs to. The hits carry no title, so the
// rail's own snapshot supplies it; a chat the snapshot has not caught up with
// yet keeps its number rather than borrowing another chat's name.
func (a *App) chatTitle(convID int) string {
	for _, s := range a.surfaceSnapshot() {
		if s.ConversationID == convID && s.Title != "" {
			return s.Title
		}
	}
	return "#" + itoa(convID)
}

// autoArchiveAfter is how long a chat may sit untouched before the rail files it
// away by itself. A week is long enough that anything still in play stays in
// reach, and short enough that a rail of a hundred chats stops being an archive
// of everything ever said. Nothing is written to the bridge: 已归档 is where this
// window puts it, and taking it back out is a note in this window's own file.
const autoArchiveAfter = 7 * 24 * time.Hour

// autoArchived is whether a chat belongs on the 已归档 shelf: archived by hand,
// or left alone for a week. The chat on screen and one with an unread reply are
// never filed away — those are the ones still asking for something.
func (a *App) autoArchived(s protocol.Surface, at time.Time) bool {
	if s.Archived {
		return true
	}
	if s.ConversationID == a.workspace.active || a.workspace.vm.unread[s.ConversationID] || a.prefs.keptChat(s.ConversationID) {
		return false
	}
	if at.IsZero() || a.workspace.now.IsZero() {
		return false
	}
	return a.workspace.now.Sub(at) > autoArchiveAfter
}

// chatRows files every chat under one section. A chat that spoke since
// yesterday is what its owner is working on, so it goes to 进行中 and is drawn
// open; the rest wait folded under what the chat is — a group, a topic, a
// single chat — until the user opens that section.
func (a *App) chatRows(filter string) []railRow {
	sections := a.railShelves()
	buckets := make(map[string][]railRow, len(sections))
	// Archived chats are out of the sections but not out of reach: they hang at
	// the end of the rail, folded, and their menu is the way back.
	var archived []railRow
	for _, s := range a.sortedSurfaces() {
		if filter != "" && !containsFold(s.Title, filter) {
			continue
		}
		at := a.workspace.vm.tails[s.ConversationID]
		if a.prefs.pinnedChat(s.ConversationID) {
			buckets[sectionPinned] = append(buckets[sectionPinned], railRow{
				kind:   railChat,
				conv:   s,
				meta:   sourceLabel(s.Kind),
				at:     at,
				unread: a.workspace.vm.unread[s.ConversationID] && s.ConversationID != a.workspace.active,
			})
			continue
		}
		if a.autoArchived(s, at) {
			archived = append(archived, railRow{
				kind: railChat,
				conv: s,
				meta: sourceLabel(s.Kind),
				at:   at,
			})
			continue
		}
		section := a.railSectionOf(s, at)
		buckets[section] = append(buckets[section], railRow{
			kind:   railChat,
			conv:   s,
			meta:   sourceLabel(s.Kind),
			at:     at,
			unread: a.workspace.vm.unread[s.ConversationID] && s.ConversationID != a.workspace.active,
		})
	}

	// One section needs no heading: the list is the list. Two do, or the rail
	// would draw two runs of chats with nothing saying what the second is. A
	// lone folded section keeps its heading, since that is the only way back in.
	heading := 0
	for _, s := range sections {
		if len(buckets[s.key]) > 0 {
			heading++
		}
	}
	drawHeadings := heading > 1 || (heading == 1 && len(buckets[sectionActive]) == 0)

	rows := make([]railRow, 0, len(a.sync.surfaces)+len(sections))
	for _, s := range sections {
		chats := buckets[s.key]
		if len(chats) == 0 {
			continue
		}
		// A filter opens everything it matched: a folded section would hide the
		// very rows the user is looking for. Otherwise the fold is the user's:
		// opening a chat unfolds its section (revealChatSection), but a fold
		// made by hand afterwards sticks, even around the chat on screen.
		open := filter != "" || !a.prefs.sectionClosed(s.key)
		if drawHeadings {
			rows = append(rows, railRow{kind: railGroup, label: s.label, section: s.key, count: len(chats), open: open})
		}
		if open {
			rows = append(rows, chats...)
		}
	}
	if len(archived) > 0 {
		open := filter != "" || !a.prefs.sectionClosed(sectionArchived)
		rows = append(rows, railRow{kind: railGroup, label: i18n.T("sectionArchived"), section: sectionArchived, count: len(archived), open: open})
		if open {
			rows = append(rows, archived...)
		}
	}
	// A search that found nothing in the titles may still have found it in a
	// transcript, so the hit list speaks for itself instead of leaving 「暂无会话」
	// under it.
	if heading == 0 && len(archived) == 0 && !a.searchBlock(filter) {
		rows = append(rows, railRow{kind: railHint, label: emptyChatsLabel(filter)})
	}
	return rows
}

// sortedSurfaces puts the chat that last spoke first, and falls back to the
// newest conversation when no tail has come back yet.
func (a *App) sortedSurfaces() []protocol.Surface {
	surfaces := a.surfaceSnapshot()
	sort.SliceStable(surfaces, func(i, j int) bool {
		left, right := a.workspace.vm.tails[surfaces[i].ConversationID], a.workspace.vm.tails[surfaces[j].ConversationID]
		if !left.Equal(right) {
			return left.After(right)
		}
		return surfaces[i].ConversationID > surfaces[j].ConversationID
	})
	return surfaces
}

func emptyChatsLabel(filter string) string {
	if filter != "" {
		return i18n.T("noMatches")
	}
	return i18n.T("noChats")
}

// The rail's chat sections, in the order they are drawn. active is not a kind of
// chat but a way of using one; the rest file a chat by what it is.
const (
	sectionActive = "active"
	sectionGroup  = "group"
	sectionTopic  = "topic"
	sectionDirect = "direct"
	sectionOther  = "other"
	// sectionPinned is the shelf at the top: the chats the user put there by
	// hand. A pinned chat is never filed away for being old, and keeps its place
	// whichever grouping the rest of the rail is using.
	sectionPinned = "pinned"
	// projectSectionPrefix marks a section that holds one project's chats, so the
	// fold default and the key never have to be guessed from a name.
	projectSectionPrefix = "proj:"
	// groupProject is the rail filed by the project a chat belongs to, instead of
	// by what kind of chat it is.
	groupProject = "project"
	// sectionArchived is not a kind of chat either: it is the shelf the chats
	// filed away sit on. It is drawn after the sections above and folds itself,
	// so an archived chat never blocks the rail but is never lost.
	sectionArchived = "archived"
)

var chatSections = []struct{ key, label string }{
	{sectionActive, "sectionActive"},
	{sectionGroup, "sectionGroup"},
	{sectionTopic, "sectionTopic"},
	{sectionDirect, "sectionDirect"},
	{sectionOther, "sectionOther"},
}

// recentWindow is how long a chat stays in 进行中. A day is the width of a
// working session: anything older is something the user has stopped doing, and
// belongs folded under its own kind.
const recentWindow = 24 * time.Hour

// chatSectionOf files one chat, given when it last spoke and how much is queued
// on it. Unknown chats go to 其他 rather than being guessed at.
func chatSectionOf(s protocol.Surface, at, now time.Time, queued int) string {
	if queued > 0 || (!at.IsZero() && now.Sub(at) < recentWindow) {
		return sectionActive
	}
	// A fork of a topic group is one topic of it, whatever the parent chat is.
	if s.ThreadParent != 0 || s.Topic {
		return sectionTopic
	}
	switch s.ChatType {
	case "p2p":
		return sectionDirect
	case "group":
		return sectionGroup
	}
	// A chat started in this window is a conversation with the agent itself,
	// which is as close to a single chat as the bridge has.
	if s.Kind == "client" {
		return sectionDirect
	}
	return sectionOther
}
