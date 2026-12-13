package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRecentRestartsDropsOldEntries(t *testing.T) {
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.Local)
	restarts := []time.Time{
		now.Add(-2 * time.Hour),
		now.Add(-30 * time.Minute),
		now.Add(-5 * time.Minute),
	}
	kept := recentRestarts(restarts, now)
	if len(kept) != 2 {
		t.Fatalf("expected 2 restarts inside the hour, got %d", len(kept))
	}
}

func TestReadBeat(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AGENT_DB", filepath.Join(dir, "agent.sqlite"))
	p := project{root: dir, home: dir}
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.Local)

	if beat := readBeat(p, now); beat.Present {
		t.Fatal("a missing heartbeat file must read as absent, not as a stale one")
	}

	file := filepath.Join(dir, "heartbeat.json")
	body := `{"pid":4242,"at":"2026-12-13T11:59:30+08:00"}`
	if err := os.WriteFile(file, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	processAlive = func(pid int) bool { return pid == 4242 }
	defer func() { processAlive = func(pid int) bool { return false } }()

	beat := readBeat(p, now)
	if !beat.Present || beat.Pid != 4242 {
		t.Fatalf("expected pid 4242, got %+v", beat)
	}
	if beat.Age != 30*time.Second {
		t.Fatalf("expected 30s of age, got %s", beat.Age)
	}
	if !beat.Alive {
		t.Fatal("expected the injected process probe to report alive")
	}
}
