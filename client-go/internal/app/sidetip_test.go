package app

import (
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"pilot/internal/i18n"
)

// TestTipBesideTheLogoStaysOffTheTrafficLights: the folded rail's top control sits
// under the window's traffic lights, and a tip drawn above it covers them. The tip
// goes to the right of the control instead — past the rail's own column.
func TestTipBesideTheLogoStaysOffTheTrafficLights(t *testing.T) {
	i18n.Set(i18n.ZH)
	a := fixtureApp(t, false)
	a.toggleRailCollapsed()
	tt := ui.NewTester(a.View, 900, 620)
	frame(a, tt)
	tt.MoveTo(ui.Point{X: activityWidth / 2, Y: titleBar + 44 + 20}) // the activity rail chat icon
	tt.Advance(800 * time.Millisecond)
	frame(a, tt)
	rect, ok := tt.Find(i18n.T("chats"))
	if !ok {
		t.Fatalf("hovering the activity rail icon showed no tip; drew %v", tt.Texts())
	}
	if rect.X < activityWidth {
		t.Fatalf("the tip sits at x=%.0f, inside the activity rail and over the traffic lights", rect.X)
	}
	writePNG(t, "/tmp/clientv2-rail-tip.png", tt.Image())
}
