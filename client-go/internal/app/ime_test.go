package app

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
)

// TestEnterWhileComposingSendsNothing is the 0.6.4 incident: an input method
// was composing 你好 as "nihao", the reader pressed Enter to take the word, and
// the pinyin went out as the message. mygo gives the keys of a composition to
// the input method, so the app's Enter handler must never see one.
func TestEnterWhileComposingSendsNothing(t *testing.T) {
	i18n.Set(i18n.EN)
	var log recorder
	a := appWithBridge(t, &log)
	tt := ui.NewTester(a.View, 1180, 820)
	frame(a, tt)

	// The prompt's field is the only text in the window that takes input: it
	// sits in the same row as the model chip, to its left.
	chip, ok := tt.Find("Model")
	if !ok {
		t.Fatalf("no prompt row: drew %v", tt.Texts())
	}
	// The caret goes into the field by the model chip's left, as a hand does,
	// and a keystroke that is not a composition reaches the draft: if it did
	// not, the rest of the test would pass for the wrong reason.
	tt.ClickAt(ui.Point{X: chip.X - 60, Y: chip.Y + chip.H/2})
	tt.Type("hi")
	frame(a, tt)
	if a.composer.draft != "hi" {
		t.Fatalf("typing reached the draft as %q", a.composer.draft)
	}
	a.composer.draft = ""
	frame(a, tt)

	// The input method shows what it is composing, then the reader takes it
	// with Enter.
	tt.Compose("nihao", 5)
	tt.KeyPress(0, ui.KeyEnter)
	time.Sleep(50 * time.Millisecond)
	frame(a, tt)
	if sent := log.snapshot(); len(sent) != 0 {
		t.Fatalf("Enter during a composition sent %+v", sent)
	}
	if a.composer.draft == "nihao" {
		t.Fatalf("the pinyin is in the draft: %q", a.composer.draft)
	}
}
