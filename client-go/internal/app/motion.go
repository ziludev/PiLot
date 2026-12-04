package app

import (
	"time"

	"github.com/egoist/mygo/ui"
)

// easePanel is the fast-start, slow-settle curve used for desktop continuity
// transitions (matches cubic-bezier(.32, .72, 0, 1)).
var easePanel = ui.CubicBezier(0.32, 0.72, 0, 1)

func animCurve(ms int) *ui.Animation {
	a := ui.Animation{
		Duration: time.Duration(ms) * time.Millisecond,
		Ease:     easePanel,
	}
	return &a
}

// collapseTransition animates an expanding/collapsing section vertically (or
// horizontally inside a row) while fading its contents in/out.
func collapseTransition() ui.ElementTransition {
	return ui.ElementTransition{
		Animation: animCurve(200),
		Enter:     &ui.Motion{Collapse: true, Opacity: 0},
		Exit:      &ui.Motion{Collapse: true, Opacity: 0},
	}
}

// dialogTransition animates a keyboard-triggered or modal dialog in and out
// without shifting layout.
func dialogTransition(ms int) ui.ElementTransition {
	return ui.ElementTransition{
		Animation: animCurve(ms),
		Enter:     &ui.Motion{Y: -8, Scale: 0.96, Opacity: 0},
		Exit:      &ui.Motion{Y: -6, Scale: 0.97, Opacity: 0},
	}
}

// flyTransition matches an element across frames/containers (Match + Fly) so it
// morphs from its origin rect to its destination rect.
func flyTransition(match any, ms int, scaleContent bool) ui.ElementTransition {
	return ui.ElementTransition{
		Animation:    animCurve(ms),
		Match:        match,
		Fly:          true,
		ScaleContent: scaleContent,
	}
}
