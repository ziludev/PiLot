package app

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// A region is a part of the view that keeps its own build count. mygo 1.0
// builds a view once, so everything a change has to show is rebuilt by a
// counter: one counter for the whole window would rebuild the rail while a
// turn streams and the field the reader is typing in along with it, which is
// more work per frame than the change is worth. Each region is keyed on its
// own signal, and invalidate() still bumps them all, so a handler that does
// not know which part it touched stays correct.
func (a *App) region(rev *ui.Signal[int], body func()) {
	ui.DynamicOn(func() int {
		if rev == nil {
			return 0
		}
		return rev.Get()
	}, func(int) { body() })
}

// regionSignals is every counter a full invalidation bumps: the whole-view
// one, which rebuilds the skeleton, and one per region inside it.
func (a *App) regionSignals() []*ui.Signal[int] {
	out := []*ui.Signal[int]{a.rev, a.overlayRev}
	for _, sig := range []*ui.Signal[int]{a.railRev, a.threadRev, a.composerRev, a.modalRev} {
		if sig != nil {
			out = append(out, sig)
		}
	}
	return out
}

// invalidateThread is the streaming path: a frame of a running turn changes
// the transcript and nothing else, so the rail, the composer and the menus
// keep the elements they have.
func (a *App) invalidateThread() {
	if a.threadRev == nil {
		return
	}
	if a.win != nil {
		a.win.Update(func() { a.bumpOne(a.threadRev) })
		return
	}
	// A test has no window: the frame it draws next is a full build anyway.
	a.revDirty.Store(true)
}

// invalidateRail updates only the rail's own count.
func (a *App) invalidateRail() {
	if a.railRev == nil {
		return
	}
	if a.win != nil {
		a.win.Update(func() { a.bumpOne(a.railRev) })
		return
	}
	if !a.building {
		a.railRev.Set(a.railRev.Get() + 1)
	}
	a.revDirty.Store(true)
}

// invalidateModal updates only the modal layer's own count.
func (a *App) invalidateModal() {
	if a.modalRev == nil {
		return
	}
	if a.win != nil {
		a.win.Update(func() { a.bumpOne(a.modalRev) })
		return
	}
	if !a.building {
		a.modalRev.Set(a.modalRev.Get() + 1)
	}
	a.revDirty.Store(true)
}

// invalidateBackground bumps everything but the open modal, so periodic calls
// do not rebuild a picker or dialog while the reader uses it.
func (a *App) invalidateBackground() {
	if a.win != nil {
		a.win.Update(a.bumpBackground)
		return
	}
	a.revDirty.Store(true)
}

func (a *App) bumpBackground() {
	if a.building {
		a.revDirty.Store(true)
		return
	}
	for _, sig := range a.regionSignals() {
		if sig == a.modalRev && a.modal != modalNone {
			continue
		}
		sig.Set(sig.Get() + 1)
	}
	if a.win != nil {
		a.win.Invalidate()
	}
}

// bumpOne is bump for a single counter, with the same rule about building.
func (a *App) bumpOne(sig *ui.Signal[int]) {
	if sig == nil {
		return
	}
	if a.building {
		a.revDirty.Store(true)
		return
	}
	sig.Set(sig.Get() + 1)
	if a.win != nil {
		a.win.Invalidate()
	}
}

// rememberRailScroll and restoreRailScroll keep the chat list where the reader
// left it: a build makes a new list element, and a new list starts at its top.
// They sit inside the rail's region, so a rebuild of the transcript does not
// move the rail.
func (a *App) rememberRailScroll() {
	a.anchorRail, a.railAtEnd = -1, false
	if l := a.vm.railList; l != nil {
		// The list's scroll state is read as it stands, not followed: this is
		// the position the build that replaces the list has to carry over.
		first := ui.Untrack(func() int {
			first, _ := l.Visible()
			return first
		})
		atEnd := ui.Untrack(func() bool { return l.AtEnd() })
		if first > 0 {
			a.anchorRail = first
		}
		a.railAtEnd = atEnd
	}
}

func (a *App) restoreRailScroll() {
	if l := a.vm.railList; l != nil {
		switch {
		case a.railAtEnd:
			l.ScrollToEnd()
		case a.anchorRail > 0:
			l.ScrollTo(a.anchorRail, s.Start)
		}
	}
}

// rememberThreadScroll and restoreThreadScroll do the same for the transcript.
func (a *App) rememberThreadScroll() {
	a.anchorThread, a.threadAtEnd = -1, false
	if l := a.vm.threadList; l != nil {
		first := ui.Untrack(func() int {
			first, _ := l.Visible()
			return first
		})
		atEnd := ui.Untrack(func() bool { return l.AtEnd() })
		if first > 0 {
			a.anchorThread = first
		}
		a.threadAtEnd = atEnd
	}
}

func (a *App) restoreThreadScroll() {
	if l := a.vm.threadList; l != nil && !a.vm.followEnd {
		switch {
		case a.threadAtEnd:
			l.ScrollToEnd()
		case a.anchorThread > 0:
			l.ScrollTo(a.anchorThread, s.Start)
		}
	}
}
