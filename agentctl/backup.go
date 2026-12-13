package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

func (p project) keepSnapshots() int {
	if raw := os.Getenv("KEEP"); raw != "" {
		if value, err := strconv.Atoi(raw); err == nil && value > 0 {
			return value
		}
	}
	// Three days of dailies is enough to catch "the bug showed up over the weekend": each copy is a
	// full database, so the retention multiplies a growing file by two weeks of nothing to find.
	return 3
}

// backup takes a hot snapshot through SQLite's own `.backup`, safe while the agent runs: the WAL is
// folded in instead of copied file by file, and the result is checked before it is trusted.
func backup(p project) error {
	db := p.dbPath()
	if _, err := os.Stat(db); err != nil {
		fmt.Printf("no database at %s, nothing to back up\n", db)
		return nil
	}
	if !hasCommand("sqlite3") {
		return fmt.Errorf("sqlite3 not found in PATH")
	}
	destination := p.backupDir()
	if err := os.MkdirAll(destination, 0o755); err != nil {
		return err
	}
	out := filepath.Join(destination, "agent-"+nowFn().Format("20060102-150405")+".sqlite")
	if err := sqliteCommand(db, ".backup '"+strings.ReplaceAll(out, "'", "''")+"'"); err != nil {
		return err
	}
	// The snapshot inherits WAL mode; consolidate so one file is a complete backup.
	_ = sqliteCommand(out, "PRAGMA journal_mode=DELETE;")
	os.Remove(out + "-wal")
	os.Remove(out + "-shm")
	if check := sqliteOutput(out, "PRAGMA integrity_check;"); check != "ok" {
		os.Remove(out)
		return fmt.Errorf("backup FAILED integrity check: %s", out)
	}
	info, err := os.Stat(out)
	if err != nil {
		return err
	}
	counts, err := tableCounts(out)
	if err != nil {
		os.Remove(out)
		return fmt.Errorf("backup FAILED reading table counts: %w", err)
	}
	if err := writeManifest(out, counts, info.Size()); err != nil {
		os.Remove(out)
		return fmt.Errorf("backup FAILED writing manifest: %w", err)
	}
	fmt.Printf("%s backup ok: %s (%s, %d tables, %d rows)\n", timestamp(), filepath.Base(out), humanBytes(info.Size()), len(counts), totalRows(counts))

	found := snapshots(destination)
	if keep := p.keepSnapshots(); len(found) > keep {
		for _, old := range found[keep:] {
			os.Remove(old)
			os.Remove(manifestPath(old))
			fmt.Printf("%s pruned: %s\n", timestamp(), filepath.Base(old))
		}
	}
	return nil
}

func sqliteCommand(path, statement string) error {
	cmd := exec.Command("sqlite3", path, statement)
	cmd.Stdout = io.Discard
	var stderr strings.Builder
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("sqlite3 %s: %v: %s", filepath.Base(path), err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func sqliteOutput(path, statement string) string {
	out, err := exec.Command("sqlite3", path, statement).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// A backup is a file plus what it was supposed to contain. integrity_check says the pages are not
// corrupt; the counts say it is the database you think it is — a snapshot taken mid-migration can pass
// the first and still be missing a table. The manifest is the byte-price of that claim (nine integers).
type backupManifest struct {
	At        string         `json:"at"`
	Bytes     int64          `json:"bytes"`
	Integrity string         `json:"integrity"`
	Tables    map[string]int `json:"tables"`
}

func manifestPath(snapshot string) string { return strings.TrimSuffix(snapshot, ".sqlite") + ".json" }

func totalRows(counts map[string]int) int {
	total := 0
	for _, count := range counts {
		total += count
	}
	return total
}

// tableCounts is every user table with its row count, in a stable order.
func tableCounts(path string) (map[string]int, error) {
	names := sqliteOutput(path, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;")
	counts := map[string]int{}
	for _, name := range strings.Split(names, "\n") {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		raw := sqliteOutput(path, fmt.Sprintf("SELECT COUNT(*) FROM %q;", name))
		value, err := strconv.Atoi(strings.TrimSpace(raw))
		if err != nil {
			return nil, fmt.Errorf("count %s: %q", name, raw)
		}
		counts[name] = value
	}
	if len(counts) == 0 {
		return nil, fmt.Errorf("no tables in %s", filepath.Base(path))
	}
	return counts, nil
}

func writeManifest(snapshot string, counts map[string]int, bytes int64) error {
	info, err := os.Stat(snapshot)
	if err != nil {
		return err
	}
	manifest := backupManifest{
		At:        info.ModTime().Format(time.RFC3339),
		Bytes:     bytes,
		Integrity: "ok",
		Tables:    counts,
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(manifestPath(snapshot), append(data, '\n'), 0o644)
}

// verifyBackup answers "can this file be restored" before anything is stopped: integrity first, then
// the counts the manifest recorded when it was written. A snapshot without a manifest (older than this
// feature) is accepted on integrity alone — refusing it would strand the only backups that exist.
func verifyBackup(snapshot string) error {
	if check := sqliteOutput(snapshot, "PRAGMA integrity_check;"); check != "ok" {
		return fmt.Errorf("%s failed integrity check: %s", filepath.Base(snapshot), check)
	}
	data, err := os.ReadFile(manifestPath(snapshot))
	if err != nil {
		return nil
	}
	var manifest backupManifest
	if err := json.Unmarshal(data, &manifest); err != nil || len(manifest.Tables) == 0 {
		return nil
	}
	counts, err := tableCounts(snapshot)
	if err != nil {
		return err
	}
	var diffs []string
	for name, want := range manifest.Tables {
		got, present := counts[name]
		if !present {
			diffs = append(diffs, name+" missing")
			continue
		}
		if got != want {
			diffs = append(diffs, fmt.Sprintf("%s %d→%d", name, want, got))
		}
	}
	sort.Strings(diffs)
	if len(diffs) > 0 {
		return fmt.Errorf("%s does not match its manifest (%s); the file changed after the backup", filepath.Base(snapshot), strings.Join(diffs, ", "))
	}
	return nil
}

// snapshots lists agent-*.sqlite newest first: the order both the listing and the pruning rely on.
func snapshots(dir string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	type snapshot struct {
		path    string
		modTime int64
	}
	var found []snapshot
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasPrefix(name, "agent-") || !strings.HasSuffix(name, ".sqlite") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		found = append(found, snapshot{path: filepath.Join(dir, name), modTime: info.ModTime().UnixNano()})
	}
	sort.Slice(found, func(a, b int) bool { return found[a].modTime > found[b].modTime })
	paths := make([]string, 0, len(found))
	for _, item := range found {
		paths = append(paths, item.path)
	}
	return paths
}

func listBackups(p project, limit int) error {
	found := snapshots(p.backupDir())
	if len(found) == 0 {
		fmt.Println("no backups yet")
		return nil
	}
	if limit > len(found) {
		limit = len(found)
	}
	for _, path := range found[:limit] {
		info, err := os.Stat(path)
		if err != nil {
			continue
		}
		detail := ""
		if data, err := os.ReadFile(manifestPath(path)); err == nil {
			var manifest backupManifest
			if json.Unmarshal(data, &manifest) == nil && len(manifest.Tables) > 0 {
				detail = fmt.Sprintf("  %d tables, %d rows", len(manifest.Tables), totalRows(manifest.Tables))
			}
		}
		fmt.Printf("%8s  %s  %s%s\n", humanBytes(info.Size()), info.ModTime().Format("Jan _2 15:04"), filepath.Base(path), detail)
	}
	return nil
}

// restore replaces the database, and only after the process that owns it is really gone: swapping the
// file under a live connection leaves a stale WAL behind and loses the restore.
func restore(p project, source string) error {
	if source == "" {
		return exitWith(2, "usage: agentctl restore <backup file>")
	}
	if info, err := os.Stat(source); err != nil || info.IsDir() {
		return exitWith(2, "no such backup: %s", source)
	}
	// Before the agent is stopped: a restore that fails verification here costs nothing.
	if err := verifyBackup(source); err != nil {
		return fmt.Errorf("refusing to restore: %w", err)
	}
	fmt.Println("stopping agent before replacing the database")
	_ = launchctl("kill", "SIGTERM", domain()+"/"+labelAgent)
	pattern := filepath.Join(p.root, "src", "main.ts")
	for attempt := 0; attempt < 20; attempt++ {
		if len(processesMatching(pattern)) == 0 {
			break
		}
		sleepSeconds(1)
	}
	if len(processesMatching(pattern)) > 0 {
		return fmt.Errorf("agent still running after 20s; aborting restore")
	}
	db := p.dbPath()
	if _, err := os.Stat(db); err == nil {
		_ = copyFile(db, db+".before-restore-"+nowFn().Format("20060102-150405"))
	}
	if err := copyFile(source, db); err != nil {
		return err
	}
	os.Remove(db + "-wal")
	os.Remove(db + "-shm")
	fmt.Printf("restored %s → %s; starting agent\n", source, db)
	if err := launchctl("kickstart", domain()+"/"+labelAgent); err != nil {
		return fmt.Errorf("launchctl kickstart %s: %w", labelAgent, err)
	}
	return nil
}

func copyFile(from, to string) error {
	source, err := os.Open(from)
	if err != nil {
		return err
	}
	defer source.Close()
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		return err
	}
	destination, err := os.Create(to)
	if err != nil {
		return err
	}
	if _, err := io.Copy(destination, source); err != nil {
		destination.Close()
		return err
	}
	return destination.Close()
}
