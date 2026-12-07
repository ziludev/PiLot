package app

// Looking at a picture.
//
// A message can carry screenshots, and a 180-point thumbnail is not why they
// were sent: the numbers are too small to read and the diagram is too small to
// follow. The click opens the same bytes at the size the window allows, so the
// answer stays here instead of going through Finder.

import (
	"fmt"
	"hash/fnv"
	"math"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
	"pilot/internal/theme"
)

func imageMatchKey(img imageRef) string {
	h := fnv.New64a()
	_, _ = h.Write(img.data)
	return fmt.Sprintf("img-%x-%d", h.Sum64(), len(img.data))
}

// zoomEdge is the longest side a picture is decoded to for the overlay: enough
// for a retina screenshot on a laptop screen, not so much that a 6K capture
// costs a gigabyte of pixels to look at.
const zoomEdge = 1600

type zoomState struct {
	open     bool
	bitmap   *ui.Bitmap
	caption  string
	matchKey string
	failed   bool
}

// zoomImage opens one attachment. The decode happens off the frame thread:
// a tall screenshot is a few megabytes, and a click should not cost a paint.
func (a *App) zoomImage(img imageRef) {
	data := img.data
	size := len(data)
	a.zoom = zoomState{open: true, caption: img.caption(size), matchKey: imageMatchKey(img)}
	a.invalidate()
	go func() {
		bitmap, err := ui.DecodeBitmapScaled(data, zoomEdge)
		if err != nil {
			a.post(event{kind: evZoom, err: err})
			return
		}
		a.post(event{kind: evZoom, zoom: bitmap})
	}()
}

// applyZoom fills the overlay, unless it was closed while the picture decoded.
func (a *App) applyZoom(bitmap *ui.Bitmap, err error) {
	if !a.zoom.open {
		return
	}
	if err != nil {
		a.zoom.failed = true
		a.invalidate()
		return
	}
	a.zoom.bitmap = bitmap
	a.invalidate()
}

// zoomSize is the picture at its own ratio, shrunk to fit the overlay's box and
// never blown up past the pixels it has.
func (a *App) zoomSize() (float32, float32) {
	if a.zoom.bitmap == nil {
		return 280, 120
	}
	w, h := a.zoom.bitmap.Size()
	bw, bh := float32(w), float32(h)
	scale := math.Min(920/float64(bw), 640/float64(bh))
	if scale > 1 {
		scale = 1
	}
	return float32(math.Round(float64(bw) * scale)), float32(math.Round(float64(bh) * scale))
}

// zoomDialog draws the picture over everything else while it is up.
func (a *App) zoomDialog(t theme.Tokens) {
	if !a.zoom.open {
		return
	}
	// TODO(mygo 1.0): ui.Modal takes a signal in 1.0, not a pointer: keep a.zoom.open in a *ui.Signal and pass it
	// TODO(mygo 1.0): ui.Modal is gone: use ui.Dialog(open, func(panel ui.Element) { … })
	ui.Dialog(a.bindBool(&a.zoom.open), func(panel ui.Element) {
		w, h := a.zoomSize()
		// TODO(mygo 1.0): .Style(s.Width(w + 20)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Width(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		// TODO(mygo 1.0): .Style(s.Background(t.Popover)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		// TODO(mygo 1.0): .Style(s.Border(t.Border)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Border(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		// TODO(mygo 1.0): transitions are the attribute ui.Animate(&ui.Transition{…}), with s.Enter(…) and s.Exit(…), in 1.0
		ui.Column().Key("zoom-panel").Style(s.Width(w+20), s.Padding(12), s.Gap(8), s.Radius(theme.Radius), s.Background(t.Popover), s.BorderWidth(1), s.BorderColor(t.Border)).Style(dialogTransition(220)).Children(func() {
			// TODO(mygo 1.0): this switch runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
			switch {
			case a.zoom.failed:
				// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(i18n.T("imageBroken")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg))
			case a.zoom.bitmap == nil:
				// TODO(mygo 1.0): .Style(s.Width(w)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Width(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				// TODO(mygo 1.0): .Style(s.Height(h)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Height(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Row().Style(s.Width(w), s.Height(h), s.Justify(s.Center), s.Align(s.Center)).
					Children(func() {
						// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
						ui.Text(i18n.T("loading")).Style(s.FontSize(theme.TextSmall), s.TextColor(t.MutedFg))
					})
			default:
				ui.Image(a.zoom.bitmap).Key("zoom:"+a.zoom.matchKey).Style(s.Width(w), s.Height(h)).
					Style(s.Radius(theme.RadiusChip), s.Overflow(s.Clip)).Style(flyTransition(a.zoom.matchKey, 250, true))
			}
			ui.Row().Style(s.Width(s.Fill), s.Align(s.Center)).Children(func() {
				// TODO(mygo 1.0): .Style(s.TextColor(t.MutedFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
				ui.Text(a.zoom.caption).Style(s.FontSize(theme.TextFine), s.TextColor(t.MutedFg), s.Grow(1))
				a.dialogButton(t, i18n.T("close"), true, func() { a.zoom.open = false })
			})
		})
	})
}

// humanBytes is the size a caption shows: one decimal below ten, because "1.2
// MB" and "12 MB" are the same length to read.
func humanBytes(n int) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.0f KB", float64(n)/(1<<10))
	}
	return fmt.Sprintf("%d B", n)
}

// caption is what the thumbnail said about the file, for the line under it.
func (img imageRef) caption(size int) string {
	name := img.mime
	if name == "" {
		name = "image"
	}
	return name + " · " + humanBytes(size)
}
