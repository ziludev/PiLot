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

// Light is the Architectural Cockpit cool-stone palette from DESIGN.md.
func Light() Tokens {
	return Tokens{
		Page:    s.Hex("#F4F5F7"),
		Canvas:  s.Hex("#ECEEF2"),
		Surface: s.Hex("#FFFFFF"),
		Inset:   s.Hex("#F3F5F8"),
		Field:   s.Hex("#EAECEF"),

		Hover:  s.Hex("#EFF1F5"),
		Hover2: s.Hex("#E2E6EC"),

		Ink:  s.Hex("#111318"),
		Ink2: s.Hex("#4B5160"),
		Ink3: s.Hex("#636A7B"),

		Line:       s.Hex("#DFE3EA"),
		LineStrong: s.Hex("#CFD5DF"),
		LineSoft:   s.Hex("#EAEEF3"),

		Brand:     s.Hex("#1F6FEB"),
		BrandInk:  s.Hex("#1558C0"),
		BrandTint: s.Hex("#EBF3FF"),

		Green:      s.Hex("#15803D"),
		GreenTint:  s.Hex("#E7F6EC"),
		Orange:     s.Hex("#C2410C"),
		OrangeTint: s.Hex("#FEF1E6"),
		Red:        s.Hex("#B91C1C"),
		RedTint:    s.Hex("#FDECEC"),

		TipBg:     s.Hex("#191D24"),
		TipFg:     s.Hex("#F0F3F8"),
		TipMuted:  s.Hex("#A4AEBE"),
		TipBorder: s.Hex("#353D4B"),

		Background: s.Hex("#F4F5F7"),
		Foreground: s.Hex("#111318"),
		Card:       s.Hex("#FFFFFF"),
		Popover:    s.Hex("#FFFFFF"),
		PopoverFg:  s.Hex("#111318"),

		Primary:   s.Hex("#111318"),
		PrimaryFg: s.Hex("#F4F5F7"),
		Secondary: s.Hex("#EFF1F5"),
		SecondFg:  s.Hex("#111318"),

		Muted:    s.Hex("#F3F5F8"),
		MutedFg:  s.Hex("#636A7B"),
		Accent:   s.Hex("#EFF1F5"),
		AccentFg: s.Hex("#111318"),

		Warning:     s.Hex("#C2410C"),
		Success:     s.Hex("#15803D"),
		Selection:   s.RGBA(31, 111, 235, 0.18),
		Destructive: s.Hex("#B91C1C"),
		Border:      s.Hex("#DFE3EA"),
		Input:       s.Hex("#CFD5DF"),
		Ring:        s.Hex("#1F6FEB"),

		Sidebar:       s.Hex("#ECEEF2"),
		SidebarFg:     s.Hex("#111318"),
		SidebarAccent: s.Hex("#E2E6EC"),
		SidebarBorder: s.Hex("#DFE3EA"),
	}
}

// Dark is the Architectural Cockpit deep-graphite palette from DESIGN.md. Its
// lines are opaque greys so chrome stays crisp over dark layers.
func Dark() Tokens {
	return Tokens{
		Page:    s.Hex("#0E1014"),
		Canvas:  s.Hex("#14171D"),
		Surface: s.Hex("#191D24"),
		Inset:   s.Hex("#13161C"),
		Field:   s.Hex("#222732"),

		Hover:  s.Hex("#212630"),
		Hover2: s.Hex("#282E3A"),

		Ink:  s.Hex("#F0F3F8"),
		Ink2: s.Hex("#A4AEBE"),
		Ink3: s.Hex("#7F8A9E"),

		Line:       s.Hex("#272D38"),
		LineStrong: s.Hex("#353D4B"),
		LineSoft:   s.Hex("#1F242D"),

		Brand:     s.Hex("#58A6FF"),
		BrandInk:  s.Hex("#8BC2FF"),
		BrandTint: s.RGBA(88, 166, 255, 0.16),

		Green:      s.Hex("#3FB950"),
		GreenTint:  s.RGBA(63, 185, 80, 0.14),
		Orange:     s.Hex("#F0883E"),
		OrangeTint: s.RGBA(240, 136, 62, 0.14),
		Red:        s.Hex("#F85149"),
		RedTint:    s.RGBA(248, 81, 73, 0.14),

		TipBg:     s.Hex("#0E1014"),
		TipFg:     s.Hex("#F0F3F8"),
		TipMuted:  s.Hex("#A4AEBE"),
		TipBorder: s.Hex("#272D38"),

		Background: s.Hex("#0E1014"),
		Foreground: s.Hex("#F0F3F8"),
		Card:       s.Hex("#191D24"),
		Popover:    s.Hex("#191D24"),
		PopoverFg:  s.Hex("#F0F3F8"),

		Primary:   s.Hex("#F0F3F8"),
		PrimaryFg: s.Hex("#0E1014"),
		Secondary: s.Hex("#212630"),
		SecondFg:  s.Hex("#F0F3F8"),

		Muted:    s.Hex("#13161C"),
		MutedFg:  s.Hex("#7F8A9E"),
		Accent:   s.Hex("#212630"),
		AccentFg: s.Hex("#F0F3F8"),

		Warning:     s.Hex("#F0883E"),
		Success:     s.Hex("#3FB950"),
		Selection:   s.RGBA(88, 166, 255, 0.30),
		Destructive: s.Hex("#F85149"),
		Border:      s.Hex("#272D38"),
		Input:       s.Hex("#353D4B"),
		Ring:        s.Hex("#58A6FF"),

		Sidebar:       s.Hex("#14171D"),
		SidebarFg:     s.Hex("#F0F3F8"),
		SidebarAccent: s.Hex("#282E3A"),
		SidebarBorder: s.Hex("#272D38"),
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

// Type sizes, in DIPs. Disciplined 4-step Architectural Cockpit ladder from
// DESIGN.md: 16 title, 14 body, 13 UI chrome, 12 meta/mono floor.
const (
	// TextTitle is a panel or workspace title.
	TextTitle float32 = 16
	// TextBody is an answer in the transcript, and the composer's input.
	TextBody float32 = 14
	// TextRow is a rail row, task title, or primary UI label.
	TextRow float32 = 13
	// TextSmall shares the 13px UI floor with TextRow so chrome stays legible.
	TextSmall float32 = 13
	// TextMicro is metadata: timestamps, counters, key hints, and node subtitles.
	TextMicro float32 = 12
	// TextFine shares the 12px floor for dense monospace detail inside tool steps.
	TextFine float32 = 12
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
