package app

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	s "github.com/egoist/mygo/style"

	"pilot/internal/theme"
)

// TestLoaderSweepsWithoutARebuild keeps the loader on the frame clock: it used
// to ask for a rebuild of the window every 60ms to move one step, which with
// the view built once was the only way it could move at all.
func TestLoaderSweepsWithoutARebuild(t *testing.T) {
	tk := theme.Light()
	built := 0
	tt := ui.NewTester(func() {
		built++
		ui.Row().Style(s.Width(s.Fill), s.Height(s.Fill), s.Background(tk.Page), s.Justify(s.Start), s.Align(s.Start)).Children(func() {
			(&App{}).loaderGrid(tk)
		})
	}, 40, 40)
	tt.Frame()
	first := tt.Image().RGBAAt(2, 2)
	buildsAfterFirst := built
	tt.Advance(325 * time.Millisecond)
	mid := tt.Image().RGBAAt(2, 2)
	tt.Advance(325 * time.Millisecond)
	last := tt.Image().RGBAAt(2, 2)
	if built != buildsAfterFirst {
		t.Errorf("the loader rebuilt the view %d times for its animation", built-buildsAfterFirst)
	}
	if first == mid && mid == last {
		t.Errorf("the cell never changed: %v %v %v", first, mid, last)
	}
}
