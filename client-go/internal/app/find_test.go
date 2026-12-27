package app

import (
	"testing"

	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
)

// findFixture opens the transcript fixture with the bar closed, one frame drawn
// so the rows exist.
func findFixture(t *testing.T) (*App, *ui.Tester) {
	t.Helper()
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	return a, tt
}

// TestFindCountsRowsAndWalksThem: a hit is a row, and the walk starts at the
// first one; the bar's own buttons move it.
func TestFindCountsRowsAndWalksThem(t *testing.T) {
	a, tt := findFixture(t)

	a.panels.find.open = true
	a.panels.find.query = "build"
	frame(a, tt)

	// The question, the folded go build step, and the reply that says "The build
	// is green".
	if len(a.panels.find.matches) != 3 {
		t.Fatalf("matched %v, want the three rows that say build", a.panels.find.matches)
	}
	if a.panels.find.mark(a.panels.find.matches[0]) != 1 || a.panels.find.mark(a.panels.find.matches[1]) != 0 {
		t.Fatalf("walk stands in the wrong place: marks %d and %d",
			a.panels.find.mark(a.panels.find.matches[0]), a.panels.find.mark(a.panels.find.matches[1]))
	}
	if a.workspace.vm.followEnd {
		t.Fatal("the transcript still follows the end while a hit holds the view")
	}

	a.panels.find.current = 1
	frame(a, tt)
	if a.panels.find.mark(a.panels.find.matches[0]) != 0 || a.panels.find.mark(a.panels.find.matches[1]) != 1 {
		t.Fatal("stepping to the second hit did not move the mark")
	}
}

// TestFindReachesIntoFoldedSteps: a hit inside a tool call is still a hit, even
// though the row shows a summary until the fold opens.
func TestFindReachesIntoFoldedSteps(t *testing.T) {
	a, tt := findFixture(t)

	a.panels.find.open = true
	a.panels.find.query = "build ok"
	frame(a, tt)

	if len(a.panels.find.matches) != 1 {
		t.Fatalf("a folded tool call was not searched: %v", a.panels.find.matches)
	}
	if !tt.HasText("1/1") {
		t.Fatalf("the bar did not count the hit; drew %v", tt.Texts())
	}
}

// TestFindClosesBackToTheEnd: closing the bar gives the transcript its
// follow-the-end behaviour back and forgets the walk.
func TestFindClosesBackToTheEnd(t *testing.T) {
	a, tt := findFixture(t)
	a.panels.find.open = true
	a.panels.find.query = "build"
	frame(a, tt)

	a.ToggleFind()
	frame(a, tt)
	if a.panels.find.open || a.panels.find.browsing() || len(a.panels.find.matches) != 0 {
		t.Fatalf("closing left state behind: open=%v matches=%v", a.panels.find.open, a.panels.find.matches)
	}
	if !a.workspace.vm.followEnd {
		t.Fatal("the transcript did not go back to following the end")
	}
}

// TestFindSaysNothingWhenNothingMatches keeps the bar honest: a query with no
// rows says so rather than standing on a hit that is not there.
func TestFindSaysNothingWhenNothingMatches(t *testing.T) {
	a, tt := findFixture(t)
	a.panels.find.open = true
	a.panels.find.query = "около"
	frame(a, tt)

	if len(a.panels.find.matches) != 0 {
		t.Fatalf("matched %v", a.panels.find.matches)
	}
	if !tt.HasText("没有命中") {
		t.Fatalf("the bar did not say it found nothing; drew %v", tt.Texts())
	}
}

// TestFindDoesNothingWithoutAChat: the bar belongs to a conversation, so with
// none open Cmd-F is not a command.
func TestFindDoesNothingWithoutAChat(t *testing.T) {
	a := fixtureApp(t, false)
	a.workspace.active = 0
	a.ToggleFind()
	if a.panels.find.open {
		t.Fatal("opened the bar with no chat to search")
	}
}
