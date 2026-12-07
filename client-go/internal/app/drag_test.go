package app

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

// TestTheSeamDragsTheRail: the rail's edge is a pointer drag now — press on the
// seam, move, release — and the width it lands on is the one that is saved.
func TestTheSeamDragsTheRail(t *testing.T) {
	a := appWithBridge(t, &recorder{})
	start := a.railW

	// A move with nothing pressed is the pointer crossing the seam, not a drag.
	a.railSeamPointer(ui.PointerEvent{Kind: ui.PointerMove, Window: ui.Point{X: 400}})
	if a.railW != start {
		t.Fatalf("a move without a press moved the rail to %v", a.railW)
	}

	a.railSeamPointer(ui.PointerEvent{Kind: ui.PointerPress, Window: ui.Point{X: 232}})
	a.railSeamPointer(ui.PointerEvent{Kind: ui.PointerMove, Window: ui.Point{X: 292}})
	if want := start + 60; a.railW != want {
		t.Fatalf("dragging 60 right gave %v, want %v", a.railW, want)
	}
	if got := a.railSig.Get(); got != a.railW {
		t.Fatalf("the layout reads %v, the drag wrote %v", got, a.railW)
	}

	// The drag stops at the bounds rather than folding the window.
	a.railSeamPointer(ui.PointerEvent{Kind: ui.PointerMove, Window: ui.Point{X: 99999}})
	if a.railW != railMax {
		t.Fatalf("dragging past the right edge gave %v, want %v", a.railW, railMax)
	}
	a.railSeamPointer(ui.PointerEvent{Kind: ui.PointerMove, Window: ui.Point{X: -99999}})
	if a.railW != railMin {
		t.Fatalf("dragging past the left edge gave %v, want %v", a.railW, railMin)
	}

	a.railSeamPointer(ui.PointerEvent{Kind: ui.PointerRelease})
	if a.prefs.Rail != int(railMin) {
		t.Fatalf("the saved width is %d, want %d", a.prefs.Rail, int(railMin))
	}
	if a.dragging {
		t.Fatal("the drag outlived its release")
	}
}

// TestTheColumnSeamDragsTheCountColumn: the changes drawer's file column is
// dragged by its left edge, left widens it, and the width it lands on is kept.
func TestTheColumnSeamDragsTheCountColumn(t *testing.T) {
	a := appWithBridge(t, &recorder{})
	start := a.countColWidth()

	a.countSeamPointer(ui.PointerEvent{Kind: ui.PointerPress, Window: ui.Point{X: 600}})
	a.countSeamPointer(ui.PointerEvent{Kind: ui.PointerMove, Window: ui.Point{X: 560}})
	if want := start + 40; a.countSig.Get() != want {
		t.Fatalf("dragging 40 left gave %v, want %v", a.countSig.Get(), want)
	}

	// Neither bound is passed, and the column never vanishes.
	a.countSeamPointer(ui.PointerEvent{Kind: ui.PointerMove, Window: ui.Point{X: 0}})
	if got := a.countSig.Get(); got != changeCountMax {
		t.Fatalf("dragging past the right bound gave %v, want %v", got, changeCountMax)
	}
	a.countSeamPointer(ui.PointerEvent{Kind: ui.PointerMove, Window: ui.Point{X: 99999}})
	if got := a.countSig.Get(); got != changeCountMin {
		t.Fatalf("dragging past the left bound gave %v, want %v", got, changeCountMin)
	}

	a.countSeamPointer(ui.PointerEvent{Kind: ui.PointerRelease})
	if a.changes.countW != changeCountMin {
		t.Fatalf("the drawer kept %v, want %v", a.changes.countW, float32(changeCountMin))
	}
}

// TestTheWindowFollowsTheSystemAppearance: the styles a build makes hold the
// colors the window had then, so the system turning the appearance over to
// dark has to reach the next build rather than the next paint.
func TestTheWindowFollowsTheSystemAppearance(t *testing.T) {
	a := appWithBridge(t, &recorder{})
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)
	before := a.rev.Get()
	tt.SetDark(true)
	frame(a, tt)
	if a.rev.Get() == before {
		t.Fatal("the dark appearance did not ask for a build")
	}
	tt.SetDark(false)
	frame(a, tt)
	if a.rev.Get() == before+1 {
		t.Fatal("going back to light did not ask for a build")
	}
}
