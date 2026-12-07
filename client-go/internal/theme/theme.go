// Package theme holds the client's palette: the Beautiful UI token set
// (beautifului.dev), not the shadcn zinc set the first web client used.
//
// The shape is five layers from outermost to innermost (Page → Canvas →
// Surface → Inset/Field), three ink steps, two hover washes, and one saturated
// hue (Brand) plus three tinted pairs for ok / warn / bad. The oklch values
// from the site's stylesheet are converted to sRGB here, because mygo colors
// are 8-bit RGBA; docs/ui-beautifului.md records the conversion and the
// mapping onto the old slot names, which the painters still ask for.
package theme

import (
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
	// Tokens holds the client's palette. Widget colors go into ui.Theme;
	// the chrome colors (sidebar, toolbar, status bar) have no theme slot and
	// stay here, in the shell's own palette.
	//
	// The first block is Beautiful UI's own vocabulary; the second block keeps the
	// old slot names alive so the painters did not all have to change at once.
)

type Tokens struct {
	// Layers, outermost first. A chat window is Page, the rail and the drawer
	// are Canvas, a bubble or a card is Surface, a well inside one is Inset.
	Page    s.Color
	Canvas  s.Color
	Surface s.Color
	Inset   s.Color
	Field   s.Color

	// Hover washes: Hover on a Surface, Hover2 on a Canvas (the rail's rows).
	Hover  s.Color
	Hover2 s.Color

	// Three ink steps: Ink for what you read, Ink2 for labels and secondary
	// rows, Ink3 for metadata that must recede without disappearing.
	Ink  s.Color
	Ink2 s.Color
	Ink3 s.Color

	// Hairlines. Line is the default border, LineStrong the edge of a control
	// that has to read as an edge, LineSoft a divider inside a card.
	Line       s.Color
	LineStrong s.Color
	LineSoft   s.Color

	// Brand is --accent: the only saturated hue in the chrome. It marks the
	// selected row, the focus ring, and the one primary action per surface.
	Brand     s.Color
	BrandInk  s.Color
	BrandTint s.Color

	// Tinted pairs: the color for text or a dot, the tint for its background.
	Green      s.Color
	GreenTint  s.Color
	Orange     s.Color
	OrangeTint s.Color
	Red        s.Color
	RedTint    s.Color

	// Tooltip is its own inverse surface, so a hint never has to borrow a
	// layer and land unreadable on it.
	TipBg     s.Color
	TipFg     s.Color
	TipMuted  s.Color
	TipBorder s.Color

	// Legacy slots, kept so every painter compiles unchanged. Each is filled
	// with the Beautiful UI layer that means the same thing.
	Background s.Color // Page
	Foreground s.Color // Ink
	Card       s.Color // Surface
	Popover    s.Color // Surface
	PopoverFg  s.Color // Ink

	Primary   s.Color // Ink: a primary button is ink, not a hue
	PrimaryFg s.Color // Page
	Secondary s.Color // Hover
	SecondFg  s.Color // Ink

	Muted    s.Color // Inset
	MutedFg  s.Color // Ink3
	Accent   s.Color // Hover
	AccentFg s.Color // Ink

	Warning     s.Color // Orange
	Success     s.Color // Green
	Selection   s.Color // BrandTint behind selected text
	Destructive s.Color // Red
	Border      s.Color // Line
	Input       s.Color // LineStrong
	Ring        s.Color // Brand

	Sidebar       s.Color // Canvas
	SidebarFg     s.Color // Ink
	SidebarAccent s.Color // Hover2
	SidebarBorder s.Color // Line
}

// Light is the site's :root block, oklch converted to sRGB.
func Light() Tokens {
	return Tokens{
		Page:    s.Hex("#fafafb"),
		Canvas:  s.Hex("#f1f2f3"),
		Surface: s.Hex("#ffffff"),
		Inset:   s.Hex("#f7f8f9"),
		Field:   s.Hex("#f2f2f3"),

		Hover:  s.Hex("#f4f5f6"),
		Hover2: s.Hex("#e7e9eb"),

		Ink:  s.Hex("#1f2124"),
		Ink2: s.Hex("#62656b"),
		Ink3: s.Hex("#9a9da3"),

		Line:       s.Hex("#ecedef"),
		LineStrong: s.Hex("#e0e2e5"),
		LineSoft:   s.Hex("#f3f4f5"),

		Brand:     s.Hex("#0285ff"),
		BrandInk:  s.Hex("#0070dd"),
		BrandTint: s.Hex("#e9f3ff"),

		Green:      s.Hex("#199a4d"),
		GreenTint:  s.Hex("#e8f5ed"),
		Orange:     s.Hex("#ef720d"),
		OrangeTint: s.Hex("#fdf1e5"),
		Red:        s.Hex("#e3474c"),
		RedTint:    s.Hex("#fcecec"),

		TipBg:     s.Hex("#25272b"),
		TipFg:     s.Hex("#f6f7f8"),
		TipMuted:  s.Hex("#a5a8ad"),
		TipBorder: s.Hex("#3a3c40"),

		Background: s.Hex("#fafafb"),
		Foreground: s.Hex("#1f2124"),
		Card:       s.Hex("#ffffff"),
		Popover:    s.Hex("#ffffff"),
		PopoverFg:  s.Hex("#1f2124"),

		Primary:   s.Hex("#1f2124"),
		PrimaryFg: s.Hex("#fafafb"),
		Secondary: s.Hex("#f4f5f6"),
		SecondFg:  s.Hex("#1f2124"),

		Muted:    s.Hex("#f7f8f9"),
		MutedFg:  s.Hex("#9a9da3"),
		Accent:   s.Hex("#f4f5f6"),
		AccentFg: s.Hex("#1f2124"),

		Warning:     s.Hex("#ef720d"),
		Success:     s.Hex("#199a4d"),
		Selection:   s.RGBA(2, 133, 255, 0.18),
		Destructive: s.Hex("#e3474c"),
		Border:      s.Hex("#ecedef"),
		Input:       s.Hex("#e0e2e5"),
		Ring:        s.Hex("#0285ff"),

		Sidebar:       s.Hex("#f1f2f3"),
		SidebarFg:     s.Hex("#1f2124"),
		SidebarAccent: s.Hex("#e7e9eb"),
		SidebarBorder: s.Hex("#ecedef"),
	}
}

// Dark is the site's .dark block. Its lines are opaque greys, not white at ten
// percent, so the chrome stays crisp over the darker layers.
func Dark() Tokens {
	return Tokens{
		Page:    s.Hex("#17181a"),
		Canvas:  s.Hex("#1c1d1f"),
		Surface: s.Hex("#232427"),
		Inset:   s.Hex("#1f2022"),
		Field:   s.Hex("#2b2c2f"),

		Hover:  s.Hex("#2a2b2e"),
		Hover2: s.Hex("#313236"),

		Ink:  s.Hex("#f2f3f4"),
		Ink2: s.Hex("#a5a8ad"),
		Ink3: s.Hex("#6c6f75"),

		Line:       s.Hex("#2e3033"),
		LineStrong: s.Hex("#3a3c40"),
		LineSoft:   s.Hex("#27282b"),

		Brand:     s.Hex("#3d9aff"),
		BrandInk:  s.Hex("#7ec0ff"),
		BrandTint: s.RGBA(61, 154, 255, 0.16),

		Green:      s.Hex("#3cbb72"),
		GreenTint:  s.RGBA(60, 187, 114, 0.14),
		Orange:     s.Hex("#f68f3c"),
		OrangeTint: s.RGBA(246, 143, 60, 0.14),
		Red:        s.Hex("#ee5c61"),
		RedTint:    s.RGBA(238, 92, 97, 0.14),

		TipBg:     s.Hex("#111214"),
		TipFg:     s.Hex("#f2f3f4"),
		TipMuted:  s.Hex("#a5a8ad"),
		TipBorder: s.Hex("#2e3033"),

		Background: s.Hex("#17181a"),
		Foreground: s.Hex("#f2f3f4"),
		Card:       s.Hex("#232427"),
		Popover:    s.Hex("#232427"),
		PopoverFg:  s.Hex("#f2f3f4"),

		Primary:   s.Hex("#f2f3f4"),
		PrimaryFg: s.Hex("#17181a"),
		Secondary: s.Hex("#2a2b2e"),
		SecondFg:  s.Hex("#f2f3f4"),

		Muted:    s.Hex("#1f2022"),
		MutedFg:  s.Hex("#6c6f75"),
		Accent:   s.Hex("#2a2b2e"),
		AccentFg: s.Hex("#f2f3f4"),

		Warning:     s.Hex("#f68f3c"),
		Success:     s.Hex("#3cbb72"),
		Selection:   s.RGBA(61, 154, 255, 0.35),
		Destructive: s.Hex("#ee5c61"),
		Border:      s.Hex("#2e3033"),
		Input:       s.Hex("#3a3c40"),
		Ring:        s.Hex("#3d9aff"),

		Sidebar:       s.Hex("#1c1d1f"),
		SidebarFg:     s.Hex("#f2f3f4"),
		SidebarAccent: s.Hex("#2a2b2e"),
		SidebarBorder: s.Hex("#2e3033"),
	}
}

// Current reads the appearance from the frame's base theme, which follows the
// system. It must be called every frame: caching it freezes the app in the
// mode it launched in.
func Current() Tokens {
	c := ui.Current()
	if c.Theme().Dark {
		return Dark()
	}
	return Light()
}

// Radii, in DIPs, from the site's --radius-* variables.
const (
	// RadiusChip is --radius-chip: a tag or a small badge.
	RadiusChip float32 = 6
	// RadiusControl is --radius-control: a row, a search field, an icon button.
	RadiusControl float32 = 8
	// Radius is --radius-card: a bubble, a card, the composer.
	Radius float32 = 10
	// RadiusWindow is --radius-window: an outer frame.
	RadiusWindow float32 = 14
)

// Type sizes, in DIPs. One ladder, every step an integer: the size a painter
// asks for is the only thing that carries hierarchy, so the steps have to be
// far enough apart to be read as steps. Two half-pixel neighbours (12.5 next to
// 11.5) read as one size, and a 14 against a 13 reads as nothing at all.
const (
	// TextTitle is a panel or workspace title.
	TextTitle float32 = 16
	// TextBody is an answer in the transcript, and the composer's input.
	TextBody float32 = 14
	// TextRow is a rail row or a tool chip header.
	TextRow float32 = 13
	// TextSmall is a step inside a chip.
	TextSmall float32 = 12
	// TextMicro is metadata: timestamps, counters, key hints.
	TextMicro float32 = 11
	// TextFine is dense mono detail inside a tool step. Ten is the floor; below
	// it the CJK fallback stops being legible at 100% zoom.
	TextFine float32 = 10
)

// Use installs the palette for this frame: the window's two themes, light and
// dark, from the tokens of each side, so the system's switch between them finds
// a theme of ours to draw widgets with. A pinned side (dark chosen in settings)
// is set after, as the app's own theme.
func Use(dark bool) Tokens {
	c := ui.Current()
	lt, dt := Light(), Dark()
	lightT, darkT := themeFrom(*ui.LightTheme(), lt), themeFrom(*ui.DarkTheme(), dt)
	// Install our two themes once: setting them again every frame wakes the
	// window's appearance follow, which wakes this build, and on it goes.
	if bg := c.Theme().Background; bg != lt.Page && bg != dt.Page {
		c.SetThemes(&lightT, &darkT)
	}
	if c.Theme().Dark != dark {
		pin := &lightT
		if dark {
			pin = &darkT
		}
		c.SetTheme(pin)
	}
	if dark {
		return Dark()
	}
	return Light()
}

// Apply sets the widget theme for this frame from t, over the window's.
func Apply(t Tokens) {
	c := ui.Current()
	th := themeFrom(*c.Theme(), t)
	c.SetTheme(&th)
}

// themeFrom is the widget theme of t over base.
func themeFrom(base ui.Theme, t Tokens) ui.Theme {
	base.Background = t.Page
	base.Surface = t.Surface
	base.SurfaceHover = t.Hover
	base.SurfacePressed = t.Hover2
	base.Border = t.Line
	base.Text = t.Ink
	base.TextMuted = t.Ink3
	// A primary button is ink, not a hue: the site spends its one saturated
	// hue on selection and focus, and black-on-white reads as the action.
	base.Accent = t.Ink
	// A scroll bar that reads as a hint of movement, not as a black rule down
	// the side of a panel: thin, rounded, and quiet until hovered.
	base.ScrollbarWidth = 8
	base.Scrollbar = t.Ink3.Alpha(0.45)
	base.ScrollbarStyle = ui.ScrollbarStyle{
		ThumbWidth: 6,
		Thumb:      t.Ink3.Alpha(0.35),
		Hover:      t.Ink2.Alpha(0.55),
		Active:     t.Ink2.Alpha(0.75),
	}
	base.AccentHover = t.Ink2
	base.AccentPressed = t.Ink2
	base.AccentText = t.Page
	base.Danger = t.Red
	base.Selection = t.Selection
	base.Focus = t.Brand
	base.Radius = Radius
	if family := FontForWindow(); family != "" {
		base.Font = family
	}
	return base
}

// Hover is a color nudged ten percent toward its own text color, which is the
// the --primary/90 hover mix.
func Hover(base, text s.Color) s.Color {
	return Composite(s.RGBA(text.R, text.G, text.B, 26), base)
}

// Composite blends a over an opaque bg, which is what a translucent highlight
// looks like on screen and what a pixel test can compare against.
func Composite(a, bg s.Color) s.Color {
	mix := func(f, b uint8) uint8 {
		alpha := uint32(a.A)
		return uint8((uint32(f)*alpha + uint32(b)*(255-alpha)) / 255)
	}
	return s.RGBA(mix(a.R, bg.R), mix(a.G, bg.G), mix(a.B, bg.B), 255)
}
