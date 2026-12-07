package app

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

// TestTheFieldKeepsTheKeyboardAcrossARebuild: a rebuild makes a new field, and
// a new field has no caret, so the prompt asks for the focus again on the
// build that replaces it.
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
