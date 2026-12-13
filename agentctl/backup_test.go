package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// A snapshot is only trustworthy if it is the database it claims to be: the manifest records the row
// count per table at backup time, and a file that changed afterwards must be refused, not restored.
func TestVerifyBackupComparesAgainstItsManifest(t *testing.T) {
	if _, err := exec.LookPath("sqlite3"); err != nil {
		t.Skip("sqlite3 not installed")
	}
	dir := t.TempDir()
	snapshot := filepath.Join(dir, "agent-20261213-120000.sqlite")
	if out, err := exec.Command("sqlite3", snapshot, "CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t DEFAULT VALUES; INSERT INTO t DEFAULT VALUES;").CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v %s", err, out)
	}
	counts, err := tableCounts(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if counts["t"] != 2 {
		t.Fatalf("expected 2 rows in t, got %v", counts)
	}
	if err := writeManifest(snapshot, counts, 4096); err != nil {
		t.Fatal(err)
	}
	if err := verifyBackup(snapshot); err != nil {
		t.Fatalf("a fresh snapshot must verify: %v", err)
	}

	// Same file, one more row: the pages are fine, the claim in the manifest is not.
	if out, err := exec.Command("sqlite3", snapshot, "INSERT INTO t DEFAULT VALUES;").CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v %s", err, out)
	}
	if err := verifyBackup(snapshot); err == nil {
		t.Fatal("expected a mismatch after the file changed, got nil")
	}
}

func TestVerifyBackupAcceptsASnapshotWithoutManifest(t *testing.T) {
	if _, err := exec.LookPath("sqlite3"); err != nil {
		t.Skip("sqlite3 not installed")
	}
	dir := t.TempDir()
	snapshot := filepath.Join(dir, "agent-old.sqlite")
	if out, err := exec.Command("sqlite3", snapshot, "CREATE TABLE t (id INTEGER);").CombinedOutput(); err != nil {
		t.Fatalf("fixture: %v %s", err, out)
	}
	if err := verifyBackup(snapshot); err != nil {
		t.Fatalf("older snapshots must still restore: %v", err)
	}
	if _, err := os.Stat(manifestPath(snapshot)); !os.IsNotExist(err) {
		t.Fatal("the fixture was supposed to have no manifest")
	}
}
