package app

import (
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// easePanel is the fast-start, slow-settle curve used for desktop continuity
// transitions (matches cubic-bezier(.32, .72, 0, 1)).
var easePanel = ui.CubicBezier(0.32, 0.72, 0, 1)

func animCurve(ms int) ui.Animation {
	return ui.Animation{
		Duration: time.Duration(ms) * time.Millisecond,
		Ease:     easePanel,
	}
}

// collapseTransition animates an expanding/collapsing section vertically (or
// horizontally inside a row) while fading its contents in/out.
func collapseTransition() s.Attr {
	return s.Of(
		ui.Animate(&ui.Transition{Animation: animCurve(200), Height: true, Opacity: true}),
		s.Enter(s.Opacity(0)),
		s.Exit(s.Opacity(0)),
	)
}

// dialogTransition fades and lifts a panel into place as it opens.
func dialogTransition(ms int) s.Attr {
	return s.Of(
		ui.Animate(&ui.Transition{Animation: animCurve(ms), Position: true, Opacity: true, Colors: true}),
		s.Enter(s.Opacity(0), s.Y(6)),
		s.Exit(s.Opacity(0)),
	)
}

// flyTransition morphs one element into another that shares match, as a file
// row into its detail header.
func flyTransition(match any, ms int, scaleContent bool) s.Attr {
	return s.Of(ui.Animate(&ui.Transition{
		Animation:    animCurve(ms),
		Match:        match,
		Fly:          true,
		ScaleContent: scaleContent,
		Position:     true,
		Size:         true,
		Opacity:      true,
		Colors:       true,
		Radius:       true,
		Shadow:       true,
	}))
}

// bindStr is the signal a text field edits. The plain field stays the model:
// typing writes the field, and a rebuild pushes the field back into the signal.
type strBinding struct {
	sig  *ui.Signal[string]
	last string
}

func (a *App) bindStr(p *string) *ui.Signal[string] {
	b := a.strBinds[p]
	if b == nil {
		b = &strBinding{sig: ui.NewSignal(*p), last: *p}
		a.strBinds[p] = b
		ui.Watch(func() string { return b.sig.Get() }, func(v, _ string) {
			b.last = v
			*p = v
		})
	}
	if *p != b.last {
		b.last = *p
		b.sig.Set(*p)
	}
	return b.sig
}

// bindBool is bindStr for a bool flag a dialog opens on.
type boolBinding struct {
	sig  *ui.Signal[bool]
	last bool
}

func (a *App) bindBool(p *bool) *ui.Signal[bool] {
	if a.boolBinds == nil {
		a.boolBinds = map[*bool]*boolBinding{}
	}
	b := a.boolBinds[p]
	if b == nil {
		b = &boolBinding{sig: ui.NewSignal(*p), last: *p}
		a.boolBinds[p] = b
		ui.Watch(func() bool { return b.sig.Get() }, func(v, _ bool) {
			b.last = v
			*p = v
		})
	}
	if *p != b.last {
		b.last = *p
		b.sig.Set(*p)
	}
	return b.sig
}
