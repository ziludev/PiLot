package app

// The task dialog: one task, read in full.
//
// The rail's task rows are a list of what the agent has scheduled, and a list
// answers "is anything broken" but not "why". A row that cannot be opened is a
// row the user can only guess about, so every row opens this: what the task is,
// what it was asked, whether it is alive, and — for a task that is running — the
// one action worth having, stop.

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/egoist/mygo/ui"
	"pilot/internal/api"
	"pilot/internal/i18n"
	"time"
)

// taskDetailPanel is the dialog's state. seq retires a reply from a task the
// user already closed and opened something else on.
type taskDetailPanel struct {
	id  int
	seq int

	busy   bool
	failed string
	task   *api.TaskDetail
	// stopping is set between the click and the bridge's answer, so the button
	// cannot be pressed twice for the same task.
	stopping bool
	// log is what the task did, stage by stage: the task's own turn when it
	// spawned nothing, one stage per child when it did.
	log []api.TaskLogStage
	// expanded is the stage whose steps are open, by conversation id; 0 is none.
	// One at a time — two open stages on a phone-sized dialog is a transcript.
	expanded int
	// stepOpen is the steps opened under their row, by entry id. A call can be
	// read as one line or as what it was told and what it answered; the row
	// above is the index, this is the evidence.
	stepOpen map[int]bool
	// A routine's schedule, being read or being edited: editing swaps the
	// dialog's buttons for the picker and keeps the list behind it untouched.
	// freq is 0 daily, 1 weekdays, 2 weekly, 3 every; at is the time of day
	// the two clock shapes fire at, every the hours between rounds. saving is
	// the replace in flight, saveErr what the bridge said about the last
	// attempt.
	editing bool
	freq    int
	at      time.Time
	every   float64
	saving  bool
	saveErr string
	// scroll is the body's offset, kept across frames so the dialog stays where
	// the reader left it while the task's log streams in.
	scroll *ui.ScrollState
	// rawInput opens the JSON the bridge kept. The words a person wrote are read
	// as words; the record is one press away for the fields the dialog does not
	// know how to say.
	rawInput bool
}

// openTaskDetail shows the dialog for id and asks the bridge about it.
func (a *App) openTaskDetail(id int) {
	a.panels.detail = taskDetailPanel{id: id, busy: true, scroll: ui.NewScrollState()}
	a.openModal(modalTaskDetail)
	a.loadTaskDetail(id)
	a.invalidate()
}

// loadTaskDetail reads one task; the reply lands on the frame that can draw it.
func (a *App) loadTaskDetail(id int) {
	if a.api == nil {
		return
	}
	seq := a.panels.detail.seq
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		task, err := a.api.Task(ctx, id)
		a.post(taskDetailEvent{taskID: id, seq: seq, task: &task, err: err})
	}()
	// The steps come from the store, not from the task record, and they are a
	// transcript's worth of rows: a slow one must not hold up the header.
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		stages, err := a.api.TaskLog(ctx, id)
		a.post(taskLogEvent{taskID: id, seq: seq, stages: stages, err: err})
	}()
}

// taskDetailTarget reports whether id is still the task shown either in the
// modal dialog or on Mission Control's detail tab.
func (a *App) taskDetailTarget(id int) bool {
	if a.panels.detail.id != id {
		return false
	}
	if a.panels.modal == modalTaskDetail {
		return true
	}
	return a.workspace.workspace == wsTasks && a.workspace.missionTaskID == id
}

// applyTaskDetail fills the dialog, unless the dialog moved on: a slow reply for
// a task nobody is looking at any more must not overwrite the one that is up.
func (a *App) applyTaskDetail(id, seq int, task *api.TaskDetail, err error) {
	if !a.taskDetailTarget(id) || a.panels.detail.seq != seq {
		return
	}
	a.panels.detail.busy = false
	if err != nil {
		a.panels.detail.failed = err.Error()
		a.invalidate()
		return
	}
	a.panels.detail.failed = ""
	a.panels.detail.task = task
	// The bridge's list rows carry the same fields the dialog does; a task that
	// finished while the dialog was open says so without a second click.
	a.invalidate()
}

// applyTaskLog fills in the step list. A log that fails to arrive is not the
// dialog's failure: the task's own fields already answered everything it was
// asked except "what did it do", and a red line for a missing bonus row would
// read as the task itself being broken.
func (a *App) applyTaskLog(id, seq int, stages []api.TaskLogStage, err error) {
	if !a.taskDetailTarget(id) || a.panels.detail.seq != seq || err != nil {
		return
	}
	a.panels.detail.log = stages
	a.invalidate()
}

// stopTask asks the bridge to abort a task — a running one stops, an asleep one
// closes — then re-reads it: the bridge aborts asynchronously, and a dialog that
// claimed "stopped" without asking again would be guessing.
func (a *App) stopTask(id int, closing bool) {
	if a.panels.detail.stopping {
		return
	}
	a.panels.detail.stopping = true
	seq := a.panels.detail.seq
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		err := a.api.CancelTask(ctx, id)
		a.post(taskStopEvent{taskID: id, seq: seq, closing: closing, err: err})
	}()
	a.invalidate()
}

// applyTaskStop is the bridge's answer to a stop: either the dialog says it was
// requested, or it says why not.
func (a *App) applyTaskStop(id, seq int, closing bool, err error) {
	if a.panels.detail.id != id || a.panels.detail.seq != seq {
		return
	}
	a.panels.detail.stopping = false
	if err != nil {
		a.panels.detail.failed = err.Error()
		a.invalidate()
		return
	}
	if a.panels.detail.task != nil {
		a.panels.detail.task.AbortRequested = true
	}
	// A stop is worth saying out loud: nothing on screen changes for a moment
	// after the click, because the bridge aborts asynchronously.
	notice := i18n.T("taskStopRequested")
	if closing {
		notice = i18n.T("taskCloseRequested")
	}
	a.post(noticeEvent{notice: notice})
	a.loadTaskDetail(id)
	a.invalidate()
}

// taskDialogMaxHeight is how tall the dialog grows before its body scrolls
// instead. A fixed height and not a percentage: inside a modal the parent's
// height is not the window's, and a percentage there is read against the
// content the dialog is trying to shrink.
const taskDialogMaxHeight = 700

// canReschedule is whether this task has a clock to move: only a routine keeps
// one, and only while it is asleep. A round in flight is already deciding what
// it says, so its schedule waits for the next sleep.
func (a *App) canReschedule() bool {
	task := a.panels.detail.task
	if task == nil || task.Kind != "app.routine" || a.panels.detail.saving {
		return false
	}
	switch task.Status {
	case "sleeping", "waiting", "pending":
		return true
	}
	return false
}

// scheduleText reads a routine's schedule back as the line a person wrote, so
// the field opens on what is running instead of empty. An unknown shape shows
// nothing rather than a guess that would be saved over the real one.
func scheduleText(input json.RawMessage) string {
	var raw struct {
		Schedule struct {
			Kind    string `json:"kind"`
			At      int    `json:"at"`
			Weekday int    `json:"weekday"`
			EveryMs int64  `json:"everyMs"`
		} `json:"schedule"`
	}
	if len(input) == 0 || json.Unmarshal(input, &raw) != nil {
		return ""
	}
	schedule := raw.Schedule
	clock := fmt.Sprintf("%02d:%02d", schedule.At/60, schedule.At%60)
	switch schedule.Kind {
	case "daily", "weekdays":
		return schedule.Kind + " " + clock
	case "weekly":
		days := []string{"sun", "mon", "tue", "wed", "thu", "fri", "sat"}
		if schedule.Weekday >= 0 && schedule.Weekday < len(days) {
			return "weekly " + days[schedule.Weekday] + " " + clock
		}
	case "every":
		switch {
		case schedule.EveryMs >= 86_400_000 && schedule.EveryMs%86_400_000 == 0:
			return "every " + itoa(int(schedule.EveryMs/86_400_000)) + "d"
		case schedule.EveryMs >= 3_600_000 && schedule.EveryMs%3_600_000 == 0:
			return "every " + itoa(int(schedule.EveryMs/3_600_000)) + "h"
		case schedule.EveryMs >= 60_000:
			return "every " + itoa(int(schedule.EveryMs/60_000)) + "m"
		}
	}
	return ""
}

// scheduleFields is a routine's clock as the picker holds it.
type scheduleFields struct {
	freq  int
	at    time.Time
	every float64
}

// readSchedule loads a routine's clock out of its input, so the picker opens on
// what is running. A weekly routine is offered as Monday's: it is the only
// weekday the picker can state, and the two routines in use are both Monday's.
func readSchedule(input json.RawMessage, now time.Time) scheduleFields {
	// Six hours is the shape most routines in use take; a routine that fires by
	// the clock overwrites this the moment its input is read.
	fields := scheduleFields{at: now, every: 6}
	var raw struct {
		Schedule struct {
			Kind    string `json:"kind"`
			At      int    `json:"at"`
			EveryMs int64  `json:"everyMs"`
		} `json:"schedule"`
	}
	if len(input) == 0 || json.Unmarshal(input, &raw) != nil {
		return fields
	}
	schedule := raw.Schedule
	switch schedule.Kind {
	case "daily":
		fields.freq = 0
	case "weekdays":
		fields.freq = 1
	case "weekly":
		fields.freq = 2
	case "every":
		fields.freq = 3
		fields.every = float64(schedule.EveryMs) / 3_600_000
		if fields.every < 1 {
			fields.every = 1
		}
		return fields
	default:
		// No clock to load: the picker stays on the hour the dialog opened.
		return fields
	}
	fields.at = time.Date(now.Year(), now.Month(), now.Day(), schedule.At/60, schedule.At%60, 0, 0, now.Location())
	return fields
}

// scheduleLine writes the picker's choice in the words the routine tool takes.
func (a *App) scheduleLine() string {
	clock := a.panels.detail.at.Format("15:04")
	switch a.panels.detail.freq {
	case 1:
		return "weekdays " + clock
	case 2:
		return "weekly mon " + clock
	case 3:
		hours := int(a.panels.detail.every)
		if hours < 1 {
			hours = 1
		}
		return "every " + itoa(hours) + "h"
	}
	return "daily " + clock
}

// startReschedule opens the picker on the schedule that is running now.
func (a *App) startReschedule() {
	task := a.panels.detail.task
	if task == nil {
		return
	}
	fields := readSchedule(task.Input, a.workspace.now)
	a.panels.detail.editing = true
	a.panels.detail.freq, a.panels.detail.at, a.panels.detail.every = fields.freq, fields.at, fields.every
	a.panels.detail.saveErr = ""
	a.invalidate()
}

// submitReschedule hands the picked line to the bridge, which replaces the
// sleeping task: a deadline belongs to the sleep it is in, so moving it means
// a new task with the same text and the same chat.
func (a *App) submitReschedule() {
	a.syncBinds()
	task := a.panels.detail.task
	if task == nil || a.panels.detail.saving {
		return
	}
	line := a.scheduleLine()
	a.panels.detail.saving = true
	seq := a.panels.detail.seq
	go func() {
		ctx, cancel := context.WithTimeout(a.sync.ctx, 10*time.Second)
		defer cancel()
		id, err := a.api.RescheduleTask(ctx, task.ID, line)
		a.post(taskRescheduleEvent{taskID: task.ID, seq: seq, newID: id, err: err})
	}()
	a.invalidate()
}

// applyTaskReschedule turns the dialog onto the task that now owns the clock.
// The old id is dead the moment the bridge aborted it, so staying on it would
// show a schedule nobody is keeping.
func (a *App) applyTaskReschedule(id, seq, newID int, err error) {
	if a.panels.detail.id != id || a.panels.detail.seq != seq {
		return
	}
	a.panels.detail.saving = false
	if err != nil {
		a.panels.detail.saveErr = err.Error()
		a.invalidate()
		return
	}
	a.post(noticeEvent{notice: i18n.T("taskRescheduled")})
	a.panels.detail = taskDetailPanel{id: newID, seq: seq + 1, busy: true, scroll: ui.NewScrollState()}
	a.openModal(modalTaskDetail)
	a.loadTaskDetail(newID)
	a.invalidate()
}
