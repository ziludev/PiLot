package app

import (
	"context"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

// modalKind names the single modal surface above the chat at a time.
type modalKind int

const (
	modalNone modalKind = iota
	modalPalette
	modalModelPick
	modalCheatsheet
	modalRename
	modalNewChat
	modalSettings
	modalTaskDetail
	modalZoom
	modalUsage
	modalProjects
)

// drawerKind names the single right-hand drawer at a time.
type drawerKind int

const (
	drawerNone drawerKind = iota
	drawerChanges
	drawerMemory
)

func (a *App) modalIs(k modalKind) bool   { return a.panels.modal == k }
func (a *App) drawerIs(k drawerKind) bool { return a.panels.drawer == k }
func (a *App) openModal(k modalKind) {
	a.panels.modal = k
	if a.panels.modalSig != nil {
		a.panels.modalSig.Set(true)
	}
	a.invalidateModal()
}
func (a *App) closeModal(k modalKind) {
	if a.panels.modal == k {
		a.panels.modal = modalNone
		if a.panels.modalSig != nil {
			a.panels.modalSig.Set(false)
		}
		a.invalidateModal()
	}
}

// modalSignal is what Dialog widgets bind to; only one modal is live at a time.
func (a *App) modalSignal() *ui.Signal[bool] {
	if a.panels.modalSig == nil {
		a.panels.modalSig = ui.NewSignal(a.panels.modal != modalNone)
	}
	return a.panels.modalSig
}
func (a *App) openDrawer(k drawerKind) {
	switch k {
	case drawerChanges:
		a.panels.drawer = drawerNone
		a.panels.inspectorOpen = true
		a.panels.inspectorTab = inspectorChanges
		a.invalidate()
	case drawerMemory:
		a.panels.drawer = drawerNone
		a.panels.inspectorOpen = true
		a.panels.inspectorTab = inspectorMemory
		a.invalidate()
	default:
		a.panels.inspectorOpen = false
		a.panels.drawer = k
	}
}
func (a *App) closeDrawer(k drawerKind) {
	if a.panels.drawer == k {
		a.panels.drawer = drawerNone
	}
	switch k {
	case drawerChanges:
		if a.panels.inspectorTab == inspectorChanges {
			a.closeInspector()
		}
	case drawerMemory:
		if a.panels.inspectorTab == inspectorMemory {
			a.closeInspector()
		}
	}
}
func (a *App) toggleModal(k modalKind) {
	if a.panels.modal == k {
		a.closeModal(k)
	} else {
		a.openModal(k)
	}
}
func (a *App) toggleDrawerKind(k drawerKind) {
	if a.panels.drawer == k {
		a.panels.drawer = drawerNone
	} else {
		a.panels.inspectorOpen = false
		a.panels.drawer = k
	}
}

// minWindowWidth matches the window's own minimum: the chat card must keep a
// reading measure even when the drawer is open on a small display.
const minWindowWidth = 720

// windowSizer is the part of a window this file needs, so the growth can be
// tested without an app running.
type windowSizer interface {
	Size() (int, int)
	SetSize(width, height int)
	Bounds() mygo.Rectangle
	IsMaximized() bool
}

// callerWindow and workArea are variables so the tester, which has no window,
// can stand in for one.
var callerWindow = func(ctx context.Context) windowSizer {
	w := mygo.CallerWindow(ctx)
	if w == nil {
		return nil
	}
	return w
}

// workArea is the screen's right edge in screen coordinates, or 0 when it cannot
// be read: the window grows to the right and has to stop there.
var workArea = func(bounds mygo.Rectangle) float32 {
	if mygo.Screen == nil {
		return 0
	}
	area := mygo.Screen.DisplayMatching(bounds).WorkArea
	return float32(area.X + area.Width)
}

// drawerSpan is how much width the open drawer claims, gap included.
func (a *App) drawerSpan() float32 {
	if a.panels.inspectorOpen && a.workspace.workspace == wsChat {
		return inspectorWidth + paneInset
	}
	return 0
}

// fitWindowToDrawer widens the window by the drawer it just opened, and gives the
// width back when it closes. A drawer that eats the chat's column makes the chat
// narrower the moment you ask for a diff, which is the opposite of helpful: the
// window grows outward instead, and the reading column keeps its measure.
func (a *App) fitWindowToDrawer() {
	want := a.drawerSpan()
	if want == a.ui.windowGrew {
		return
	}
	w := callerWindow(a.sync.ctx)
	if w == nil {
		a.ui.windowGrew = want
		return
	}
	// A zoomed window is at the display's edge by definition, and resizing it
	// would undo the zoom: the drawer floats instead.
	if w.IsMaximized() {
		a.ui.windowGrew = 0
		a.ui.drawerOverlay = want > 0
		return
	}
	width, height := w.Size()
	next := width + int(want-a.ui.windowGrew)
	if next < minWindowWidth {
		next = minWindowWidth
	}
	// The window grows to the right, so it must stop at the display's edge rather
	// than sliding under it.
	if bounds := w.Bounds(); workArea != nil {
		if edge := workArea(bounds); edge > 0 {
			if limit := int(edge-float32(bounds.X)) - 24; next > limit {
				next = limit
			}
		}
	}
	if next != width {
		w.SetSize(next, height)
	}
	grew := float32(next - width)
	a.ui.windowGrew = grew
	// Short of the room the drawer wants, the chat would pay for it: float the
	// sheet above instead.
	a.ui.drawerOverlay = want > grew+0.5
}

// menuSignal is the open state of the menu of the row named key, made once so a
// rebuild of the row finds the menu the reader opened still open: a menu whose
// state lives inside the element it was opened from closes with the next frame.
func (a *App) menuSignal(key string) *ui.Signal[bool] {
	if a.ui.menus == nil {
		a.ui.menus = map[string]*ui.Signal[bool]{}
	}
	sig, ok := a.ui.menus[key]
	if !ok {
		sig = ui.NewSignal(false)
		a.ui.menus[key] = sig
	}
	return sig
}

// tipSignal is the open state of the tip labelled label, made once for the same
// reason: the pointer is still on the control across a rebuild.
func (a *App) tipSignal(label string) *ui.Signal[bool] {
	if a.ui.tips == nil {
		a.ui.tips = map[string]*ui.Signal[bool]{}
	}
	sig, ok := a.ui.tips[label]
	if !ok {
		sig = ui.NewSignal(false)
		a.ui.tips[label] = sig
	}
	return sig
}

// menuOpenNow says whether a menu the window draws is open: a rebuild under an
// open menu would close it, and a window does not.
func (a *App) menuOpenNow() bool {
	for _, sig := range a.ui.menus {
		if sig.Get() {
			return true
		}
	}
	return false
}
