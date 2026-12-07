package app

import (
	_ "embed"
	"os"
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"pilot/internal/theme"
)

// avatarPNG is the fennec the window answers as.
//
//go:embed avatar.png
var avatarPNG []byte

// avatar is decoded once and kept: every frame draws it, and decoding a png per
// frame would show up in the scroll.
var avatar *ui.Bitmap

// avatarSize is the box both faces are drawn in: big enough to read as a face,
// small enough not to compete with the first line of the answer.
const avatarSize = 26

// avatarView draws the bot's face at the given size, square with soft corners so
// it reads as an icon rather than a photo.
func (a *App) avatarView(size float32) {
	// TODO(mygo 1.0): this if runs once, as the view is made: if it depends on state, use ui.Show, ui.For or ui.Dynamic
	if avatar == nil {
		bitmap, err := ui.DecodeBitmapScaled(avatarPNG, int(size)*2)
		if err != nil {
			return
		}
		avatar = bitmap
	}
	ui.Image(avatar).Style(s.Width(size), s.Height(size)).Style(s.Radius(size/4), s.Overflow(s.Clip))
}

// userAvatarView draws the reader's initial. macOS keeps no account picture
// this process may read, and an initial is honest where a logo would be
// decoration.
func (a *App) userAvatarView(t theme.Tokens, size float32) {
	// TODO(mygo 1.0): .Style(s.Background(t.Secondary)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.Background(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
	ui.Box().Style(s.Width(size), s.Height(size)).Style(s.Radius(size/4), s.Background(t.Secondary), s.Justify(s.Center), s.Align(s.Center)).Children(func() {
		// TODO(mygo 1.0): .Style(s.TextColor(t.SecondFg)) became an attribute of a style made once, as the view runs once: if it changes, give the attribute a signal or a function reading signals, s.TextColor(func() … {…}), or the style s.Dynamic(func() s.Attr {…})
		ui.Text(userInitial()).Style(s.FontSize(size*0.5), s.FontWeight(600), s.TextColor(t.SecondFg))
	})
}

// userInitial is the first letter of the account this window runs as.
func userInitial() string {
	name := os.Getenv("USER")
	if name == "" {
		return "?"
	}
	return strings.ToUpper(name[:1])
}
