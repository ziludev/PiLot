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

// bindRec keeps one signal and the field it stands for in step: the widget
// writes the signal, the watch writes the field, and a field set elsewhere is
// pushed back when the view asks for the signal again.
type bindRec[T comparable] struct {
	sig  *ui.Signal[T]
	last T
	p    *T
}

// syncDown writes what the widget put in the signal back to the field. It runs
// at the start of a build and before a handler reads the field, because a
// watch made inside a build dies with the build it was made in: the widget's
// last click would never reach the model.
func (r *bindRec[T]) syncDown() {
	if v := r.sig.Peek(); v != r.last {
		r.last = v
		*r.p = v
	}
}

// syncBinds pulls every bound widget's value into the field behind it.
func (a *App) syncBinds() {
	for _, v := range a.ui.binds {
		v.(interface{ syncDown() }).syncDown()
	}
	if a.panels.modalSig != nil && !a.panels.modalSig.Peek() && a.panels.modal != modalNone {
		a.panels.modal = modalNone
	}
}

func bindGen[T comparable](a *App, p *T) *ui.Signal[T] {
	if a.ui.binds == nil {
		a.ui.binds = map[any]any{}
	}
	if v, ok := a.ui.binds[p]; ok {
		r := v.(*bindRec[T])
		if *p != r.last {
			r.last = *p
			r.sig.Set(*p)
		}
		return r.sig
	}
	r := &bindRec[T]{sig: ui.NewSignal(*p), last: *p, p: p}
	a.ui.binds[p] = r
	return r.sig
}

// bindStr is the signal a text field edits; the plain field stays the model.
func (a *App) bindStr(p *string) *ui.Signal[string] { return bindGen(a, p) }

// bindBool is the signal a dialog opens on.
func (a *App) bindBool(p *bool) *ui.Signal[bool] { return bindGen(a, p) }

func (a *App) bindInt(p *int) *ui.Signal[int] { return bindGen(a, p) }

func (a *App) bindFloat(p *float64) *ui.Signal[float64] { return bindGen(a, p) }

func (a *App) bindTime(p *time.Time) *ui.Signal[time.Time] { return bindGen(a, p) }
