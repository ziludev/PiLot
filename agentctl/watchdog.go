package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// The other half of "a wedged agent must not look like an idle one".
//
// launchd restarts a process that exited. It cannot see an event loop stuck inside one synchronous
// call: the pid is alive, launchd prints "state = running", and the chat gets nothing. The agent
// writes a heartbeat; this command — run by a 60s launchd job — restarts it when the file goes stale.
//
// The budget matters as much as the restart: a genuinely broken build would otherwise be killed and
// relaunched every two minutes forever, each restart losing whatever was in flight. Three restarts an
// hour, then it stops and says so.

const (
	heartbeatGrace = 120 * time.Second
	watchdogLimit  = 3
	watchdogWindow = time.Hour
)

type heartbeatFile struct {
	Pid int       `json:"pid"`
	At  time.Time `json:"at"`
}

type watchdogState struct {
	Restarts []time.Time `json:"restarts"`
}

type beatState struct {
	Present bool
	Pid     int
	Age     time.Duration
	Alive   bool
}

var processAlive = func(pid int) bool {
	if pid <= 0 {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}

func (p project) heartbeatPath() string { return filepath.Join(p.dataDir(), "heartbeat.json") }
func (p project) watchdogPath() string  { return filepath.Join(p.dataDir(), "watchdog.json") }

func readBeat(p project, now time.Time) beatState {
	data, err := os.ReadFile(p.heartbeatPath())
	if err != nil {
		return beatState{}
	}
	var beat heartbeatFile
	if err := json.Unmarshal(data, &beat); err != nil {
		return beatState{}
	}
	return beatState{Present: true, Pid: beat.Pid, Age: now.Sub(beat.At), Alive: processAlive(beat.Pid)}
}

// recentRestarts drops entries outside the window, so an old runaway does not spend this hour's budget.
func recentRestarts(restarts []time.Time, now time.Time) []time.Time {
	kept := restarts[:0]
	for _, at := range restarts {
		if now.Sub(at) < watchdogWindow {
			kept = append(kept, at)
		}
	}
	return kept
}

func watchdog(p project) error {
	now := time.Now()
	beat := readBeat(p, now)
	switch {
	case !beat.Present:
		fmt.Println("watchdog: no heartbeat yet (agent older than this build, or never started)")
		return nil
	case !beat.Alive:
		fmt.Printf("watchdog: heartbeat pid %d is gone; launchd owns that restart\n", beat.Pid)
		return nil
	case beat.Age <= heartbeatGrace:
		fmt.Printf("watchdog: ok (last beat %s ago)\n", beat.Age.Round(time.Second))
		return nil
	}

	state := watchdogState{}
	if data, err := os.ReadFile(p.watchdogPath()); err == nil {
		_ = json.Unmarshal(data, &state)
	}
	state.Restarts = recentRestarts(state.Restarts, now)
	if len(state.Restarts) >= watchdogLimit {
		fmt.Printf(
			"watchdog: pid %d is stale by %s but already restarted %d times this hour; not restarting again (fix the cause, then ./scripts/agentctl restart)\n",
			beat.Pid, beat.Age.Round(time.Second), len(state.Restarts),
		)
		return nil
	}

	fmt.Printf("watchdog: pid %d has not beaten for %s; restarting\n", beat.Pid, beat.Age.Round(time.Second))
	if err := launchctl("kickstart", "-k", domain()+"/"+labelAgent); err != nil {
		return fmt.Errorf("launchctl kickstart -k %s: %w", labelAgent, err)
	}
	state.Restarts = append(state.Restarts, now)
	if data, err := json.Marshal(state); err == nil {
		_ = os.MkdirAll(filepath.Dir(p.watchdogPath()), 0o755)
		_ = os.WriteFile(p.watchdogPath(), data, 0o644)
	}
	return nil
}
