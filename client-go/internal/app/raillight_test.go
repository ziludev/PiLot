package app

import (
	"testing"

	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
)

// litBands counts the rows of the folded rail that carry a background of their own
// — the chip that marks a destination — because two of them say nothing.
func litBands(shot *image_RGBAProxy, railWidth int) int {
	bgR, bgG, bgB, _ := shot.at(2, shot.h/2)
	bg := float64(bgR + bgG + bgB)
	count, open := 0, false
	for y := 0; y < shot.h; y++ {
		lit := 0
		for x := 4; x < railWidth-4; x++ {
			r, g, b, a := shot.at(x, y)
			if a < 128 {
				continue
			}
			// A lit row is a chip a shade off the canvas, lighter or darker; glyphs
			// are far off it and never cover most of a row.
			if d := float64(r+g+b) - bg; d < -2000 && d > -12000 || d > 2000 && d < 12000 {
				lit++
			}
		}
		if lit > (railWidth-8)*3/5 && !open {
			count++
			open = true
		}
		if lit <= (railWidth-8)/4 {
			open = false
		}
	}
	return count
}

type image_RGBAProxy struct {
	w, h int
	pix  func(x, y int) (uint32, uint32, uint32, uint32)
}

func (i *image_RGBAProxy) at(x, y int) (uint32, uint32, uint32, uint32) { return i.pix(x, y) }

// TestFoldedRailLightsOneRow: with the projects drawer open, only the rail
// section is lit, not the drawer that sits beside it.
func TestFoldedRailLightsOneRow(t *testing.T) {
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	a.setRail(railChats)
	a.openDrawer(drawerProjects)
	a.toggleRailCollapsed()
	tt := ui.NewTester(a.View, 900, 620)
	frame(a, tt)
	shot := tt.Image()
	b := shot.Bounds()
	img := &image_RGBAProxy{w: b.Dx(), h: b.Dy(), pix: func(x, y int) (uint32, uint32, uint32, uint32) {
		return shot.At(x, y).RGBA()
	}}
	if got := litBands(img, railCollapsedWidth); got != 1 {
		t.Fatalf("folded rail lit %d rows, wanted 1 (the section it shows)", got)
	}
	writePNG(t, "/tmp/clientv2-rail-lit.png", shot)
}
