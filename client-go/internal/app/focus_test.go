package app

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

// TestTheFieldKeepsTheKeyboardAcrossARebuild is why the composer can share a
// build with the rest of the pane: 1.0 keeps the focused field across a
// rebuild, so what a rebuild costs is the work, not the caret.
func TestTheFieldKeepsTheKeyboardAcrossARebuild(t *testing.T) {
	for _, keyed := range []bool{false, true} {
		draft := ""
		sig := ui.NewSignal("")
		rev := ui.NewSignal(0)
		tt := ui.NewTester(func() {
			ui.DynamicOn(func() int { return rev.Get() }, func(int) {
				k := ""
				if keyed {
					k = "composer-input"
				}
				ui.TextArea(sig).Lines(1, 8).Placeholder("say").Key(k).AutoFocus()
			})
		}, 300, 200)
		tt.Frame()
		tt.Type("ab")
		tt.Frame()
		rev.Set(1)
		tt.Frame()
		if !tt.Focused("say") {
			t.Errorf("keyed=%v: the field lost the keyboard to the rebuild", keyed)
		}
		tt.Type("cd")
		tt.Frame()
		draft = sig.Get()
		if draft != "abcd" {
			t.Errorf("keyed=%v: typing after a rebuild gave %q, want %q", keyed, draft, "abcd")
		}
	}
}
