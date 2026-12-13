package main

import (
	"os/exec"
	"testing"
	"time"
)

// A process whose argument list contains a marker we chose: the same shape as the agent's
// `node …/src/main.ts`, which pgrep -f failed to find.
func TestProcessesMatchingSeesAProcessInItsArgumentList(t *testing.T) {
	marker := "agentctl-process-test-marker"
	// argv[0] is the marker: a shell would exec the last command and drop the comment that carried it.
	cmd := exec.Command("/bin/sleep", "30")
	cmd.Args = []string{marker, "30"}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill() }()

	deadline := time.Now().Add(5 * time.Second)
	for {
		if len(processesMatching(marker)) == 1 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s was started (pid %d) but processesMatching did not find it", marker, cmd.Process.Pid)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestProcessesMatchingIgnoresAnEmptyPattern(t *testing.T) {
	if pids := processesMatching(""); len(pids) != 0 {
		t.Fatalf("an empty pattern must match nothing, got %v", pids)
	}
}
