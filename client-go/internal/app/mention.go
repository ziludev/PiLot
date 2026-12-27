package app

// Naming a file while typing.
//
// The palette finds a file and puts its path in the composer, which means
// leaving the sentence to open a dialog. A path is usually part of the
// sentence — "the bug in prefs.go" — so typing @ offers the same list in
// place: the words carry on, and the chosen path lands where the @ was.

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/icons"
	"pilot/internal/protocol"
	"pilot/internal/theme"
)

// mentionRows is how many candidates the popover shows before the list stops
// being a suggestion and becomes a scroll.
const mentionRows = 6

type mentionHit struct {
	// label is the line as drawn: the chat's title or the file's path.
	label string
	// insert is what replaces the @query. A path keeps its @, so the agent
	// reads it as a reference rather than as part of a sentence.
	insert string
	// dir is the file's directory, drawn faint after the name.
	dir string
	// chat marks a conversation rather than a file.
	chat bool
}

type mentionState struct {
	open  bool
	query string
	index int
	hits  []mentionHit
	// dismissedAtDraft remembers the exact draft the reader escaped; syncMentions
	// stays closed until they change the text again.
	dismissedAtDraft string
}

// reset closes the @ popover and clears candidates when leaving a chat.
func (m *mentionState) reset() {
	m.open = false
	m.query = ""
	m.hits = nil
	m.index = 0
	m.dismissedAtDraft = ""
}

// sync updates the @ popover state against draft and returns whether repo files need loading.
func (m *mentionState) sync(draft string, files []string, surfaces []protocol.Surface) bool {
	if m.dismissedAtDraft != "" {
		if draft == m.dismissedAtDraft {
			m.open = false
			return false
		}
		m.dismissedAtDraft = ""
	}
	at := strings.LastIndexByte(draft, '@')
	if at < 0 || strings.ContainsAny(draft[at:], " \n\t") {
		m.open = false
		return false
	}
	query := draft[at+1:]
	if len(query) > 64 {
		m.open = false
		return false
	}
	needRepoFiles := files == nil
	hits := m.candidates(query, files, surfaces)
	m.query = query
	if len(hits) == 0 {
		m.open = false
		m.hits = nil
		return needRepoFiles
	}
	m.open = true
	m.hits = hits
	if m.index >= len(hits) {
		m.index = 0
	}
	return needRepoFiles
}

// candidates returns files and chats matching query, preferring prefix hits.
func (m *mentionState) candidates(query string, files []string, surfaces []protocol.Surface) []mentionHit {
	q := strings.ToLower(strings.TrimSpace(query))
	var prefix, contains []mentionHit
	for _, path := range files {
		name := strings.ToLower(path)
		if q != "" && !strings.Contains(name, q) {
			continue
		}
		hit := mentionHit{label: baseName(path), insert: "@" + path, dir: dirOf(path)}
		if q != "" && strings.HasPrefix(strings.ToLower(baseName(path)), q) {
			prefix = append(prefix, hit)
			continue
		}
		contains = append(contains, hit)
		if len(prefix)+len(contains) >= mentionRows*4 {
			break
		}
	}
	for _, surface := range surfaces {
		title := strings.TrimSpace(surface.Title)
		if title == "" || (q != "" && !strings.Contains(strings.ToLower(title), q)) {
			continue
		}
		hit := mentionHit{label: title, insert: "@" + title, chat: true}
		if q != "" && strings.HasPrefix(strings.ToLower(title), q) {
			prefix = append(prefix, hit)
		} else {
			contains = append(contains, hit)
		}
	}
	// A path is what an instruction usually names, so files lead their group;
	// a chat is the rarer reference and waits behind them.
	sort.SliceStable(prefix, func(i, j int) bool {
		if prefix[i].chat != prefix[j].chat {
			return !prefix[i].chat
		}
		return prefix[i].label < prefix[j].label
	})
	out := append(prefix, contains...)
	if len(out) > mentionRows {
		out = out[:mentionRows]
	}
	return out
}

// applyPick replaces the trailing @word in draft with hit and resets the popover.
func (m *mentionState) applyPick(draft string, index int) (string, bool) {
	if index < 0 || index >= len(m.hits) {
		return draft, false
	}
	at := strings.LastIndexByte(draft, '@')
	if at < 0 {
		m.open = false
		return draft, false
	}
	hit := m.hits[index]
	next := draft[:at] + hit.insert + " "
	m.open = false
	m.hits = nil
	m.index = 0
	return next, true
}

// handleKey processes navigation/selection/escape keys owned by the open popover.
func (m *mentionState) handleKey(k ui.TextKey, draft string) (newDraft string, picked bool, consumed bool) {
	if !m.open {
		return draft, false, false
	}
	switch k.Key {
	case ui.KeyUp:
		m.index--
		if m.index < 0 {
			m.index = len(m.hits) - 1
		}
		return draft, false, true
	case ui.KeyDown:
		m.index = (m.index + 1) % len(m.hits)
		return draft, false, true
	case ui.KeyEnter:
		if k.Mods&ui.Shift != 0 {
			return draft, false, false // a newline is still a newline
		}
		next, ok := m.applyPick(draft, m.index)
		return next, ok, true
	case ui.KeyEscape:
		m.open = false
		m.dismissedAtDraft = draft
		return draft, false, true
	}
	return draft, false, false
}

// syncMentions reads the composer for an unfinished @word and rebuilds the
// candidate list under it. It runs on every frame: the text area owns the
// text, so a frame is the only place its changes are visible.
func (a *App) syncMentions() {
	needRepoFiles := a.composer.mention.sync(a.composer.draft, a.composer.repoFiles.all, a.surfaceSnapshot())
	if needRepoFiles && !a.composer.repoFiles.busy {
		a.loadRepoFiles()
	}
}

// mentionKey takes the keys the popover owns while it is open: the arrows walk
// it, Enter takes the row, Escape puts the list away and leaves the text. It
// reports whether the key was consumed.
func (a *App) mentionKey(k ui.TextKey) bool {
	if !a.composer.mention.open {
		return false
	}
	if k.Key == ui.KeyEscape {
		a.syncBinds()
	}
	next, picked, consumed := a.composer.mention.handleKey(k, a.composer.draft)
	if !consumed {
		return false
	}
	if picked {
		a.composer.draft = next
		a.prefs.setDraft(a.workspace.active, a.composer.draft)
		a.composer.focusComposer = true
	}
	a.invalidate()
	return true
}

// mentionList draws the candidates just above the input, inside the composer's
// own card so it reads as part of writing rather than as a modal over it.
func (a *App) mentionList(t theme.Tokens) {
	if !a.composer.mention.open || len(a.composer.mention.hits) == 0 {
		return
	}
	ui.Column().Style(s.Width(s.Fill), s.Radius(theme.RadiusControl), s.BorderWidth(1), s.BorderColor(t.Border), s.Background(t.Background), s.Padding(4, 4), s.Gap(4)).Children(func() {
		for i, hit := range a.composer.mention.hits {
			hot := i == a.composer.mention.index
			row := ui.ButtonBase().Style(s.Width(s.Fill), s.Height(24), s.Radius(theme.RadiusChip), s.Padding(0, 8), s.Justify(s.Start), s.Align(s.Center), s.Gap(8), s.Cursor(s.CursorPointer))
			if hot {
				row = row.Style(s.Background(t.Selection))
			}
			row.Children(func() {
				if hit.chat {
					ui.Icon(icons.MessagePlus).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.MutedFg))
				} else {
					ui.Icon(icons.Code).Style(s.Width(11), s.Height(11)).Style(s.TextColor(t.MutedFg))
				}
				ui.Text(hit.label).Style(s.FontSize(theme.TextSmall), s.TextColor(t.Foreground), s.MaxLines(1))
				if hit.dir != "" {
					ui.Text(hit.dir).Style(s.FontSize(theme.TextMicro), s.TextColor(t.MutedFg), s.MaxLines(1), s.Grow(1))
				}
			})
			row.OnClick(func() {
				if next, ok := a.composer.mention.applyPick(a.composer.draft, i); ok {
					a.composer.draft = next
					a.prefs.setDraft(a.workspace.active, a.composer.draft)
					a.composer.focusComposer = true
					a.invalidate()
				}
			})
		}
	})
}

// baseName is the last segment of a path, which is what the popover shows: the
// directory is beside it in a lighter tone.
func baseName(path string) string {
	if i := strings.LastIndexByte(path, '/'); i >= 0 {
		return path[i+1:]
	}
	return path
}

// dirOf is the directory part, trailing slash dropped.
func dirOf(path string) string {
	if i := strings.LastIndexByte(path, '/'); i > 0 {
		return path[:i]
	}
	return ""
}

// repoFileMax is how many paths a walk is allowed to collect when git cannot
// answer. A checkout that is not a repository still has the files the reader
// means, but an accidental crawl of a home directory must stop somewhere.
const repoFileMax = 4000

// repoFiles is the checkout's file list, and where it came from. It is factored
// for both the @ popover and the changes drawer.
type repoFiles struct {
	seq    int
	gen    uint64
	convID int
	root   string
	all    []string
	busy   bool
	err    string
}

// loadRepoFiles asks for the checkout's files on a goroutine: worktreePath may
// have to read the bridge first, and that read must not hold up the frame.
func (a *App) loadRepoFiles() {
	a.composer.repoFiles.busy = true
	a.composer.repoFiles.seq++
	seq := a.composer.repoFiles.seq
	convID := a.workspace.active
	a.composer.repoFiles.convID = convID
	a.composer.repoFiles.gen++
	cached := ""
	if a.panels.changes.conv == convID {
		cached = strings.TrimSpace(a.panels.changes.workspace)
	}
	go func() {
		root, files, err := a.readRepoFilesFor(convID, cached)
		a.post(repoFilesEvent{convID: convID, seq: seq, files: files, root: root, err: err})
	}()
}

// applyRepoFiles takes the list that came back, unless a newer opening has
// already asked for another one.
func (a *App) applyRepoFiles(convID, seq int, root string, files []string, err error) {
	if convID != a.workspace.active || convID != a.composer.repoFiles.convID || seq != a.composer.repoFiles.seq {
		return
	}
	a.composer.repoFiles.busy = false
	if err != nil {
		a.composer.repoFiles.err = err.Error()
		a.composer.repoFiles.all = nil
		a.invalidate()
		return
	}
	a.composer.repoFiles.root = root
	a.composer.repoFiles.all = files
	a.composer.repoFiles.err = ""
	a.invalidate()
}

// resetRepoFilesForConversation invalidates in-flight reads and clears the old chat's list.
func (a *App) resetRepoFilesForConversation(convID int) {
	a.composer.repoFiles.gen++
	a.composer.repoFiles.seq++
	a.composer.repoFiles.convID = convID
	a.composer.repoFiles.root = ""
	a.composer.repoFiles.all = nil
	a.composer.repoFiles.busy = false
	a.composer.repoFiles.err = ""
}

// readRepoFilesFor resolves one conversation's checkout without touching App state from a worker goroutine.
func (a *App) readRepoFilesFor(convID int, cached string) (string, []string, error) {
	if convID == 0 {
		return "", nil, errNoChat
	}
	if cached != "" {
		files, err := repoFilesAt(cached)
		return cached, files, err
	}
	ctx, cancel := context.WithTimeout(a.sync.ctx, 15*time.Second)
	defer cancel()
	changes, err := a.api.Changes(ctx, convID)
	if err != nil {
		return "", nil, err
	}
	root := strings.TrimSpace(changes.Workspace)
	if root == "" {
		if changes.Error != "" {
			return "", nil, errors.New(changes.Error)
		}
		return "", nil, errors.New("this chat has no checkout yet")
	}
	files, err := repoFilesAt(root)
	return root, files, err
}

// repoFilesAt lists one checkout, without going through the bridge: the answer
// depends only on what is on disk, which is also what makes it testable.
func repoFilesAt(root string) ([]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "git", "-C", root, "ls-files", "-z",
		"--cached", "--others", "--exclude-standard").Output()
	if err != nil {
		return walkFiles(root), nil
	}
	parts := strings.Split(string(out), "\x00")
	files := make([]string, 0, len(parts))
	for _, part := range parts {
		if part = strings.TrimSpace(part); part != "" {
			files = append(files, part)
		}
	}
	if len(files) == 0 {
		return nil, errors.New(i18n.T("filesEmpty"))
	}
	sort.Strings(files)
	return files, nil
}

// walkFiles is the fallback list: every file under root, minus the trees that
// are never what an instruction is about.
func walkFiles(root string) []string {
	files := make([]string, 0, 256)
	var walk func(dir, rel string, depth int)
	walk = func(dir, rel string, depth int) {
		if len(files) >= repoFileMax || depth > 8 {
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasPrefix(name, ".") || skipTree(name) {
				continue
			}
			child := filepath.Join(dir, name)
			relChild := name
			if rel != "" {
				relChild = rel + "/" + name
			}
			if entry.IsDir() {
				walk(child, relChild, depth+1)
				continue
			}
			files = append(files, relChild)
			if len(files) >= repoFileMax {
				return
			}
		}
	}
	walk(root, "", 0)
	return files
}

// skipTree names the directories a walk never enters: dependencies, build
// output, the window's own worktrees.
func skipTree(name string) bool {
	switch name {
	case "node_modules", "dist", "build", "target", "vendor", "__pycache__",
		".next", ".venv", "Pods", "DerivedData":
		return true
	}
	return false
}
