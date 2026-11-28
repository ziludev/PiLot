# UI rules for the mygo painters

The window is drawn by `mygo/ui` from Go — there is no web frontend, no CSS, no
Tailwind. Every rule below is therefore a rule about numbers passed to a painter
and about what a painter is allowed to draw at all. `docs/ui-beautifului.md`
records where the palette came from; this file records what may be done with it.

The list is short on purpose. Four of the failures it exists to prevent are the
ones an AI reliably produces: boxes inside boxes, a sentence explaining every
control, a saturated gradient, and a menu that jumps a level on every click.

## 1. Hierarchy comes from space, not from decoration

- Five layers already say how far in you are: `Page` → `Canvas` → `Surface` →
  `Inset` → `Field`. A `Surface` inside a `Surface` with a border and a shadow is
  the same depth said twice — do not.
- No dividers to separate what a gap separates. A hairline is for a boundary that
  must survive scrolling (`Line` between the rail and the transcript), not for
  every row.
- No taglines, subtitles, or secondary labels under a heading. A label is at most
  a few words and sits in the same row as the thing it labels.
- Explanatory text is for errors and empty states — the places where the user has
  no other way to know. "⌘K 打开命令面板" under a button is not one of them; the
  cheatsheet is.
- Weight and ink carry emphasis: `Ink` for what is read, `Ink2` for labels,
  `Ink3` for metadata that must recede. Emphasis is not a second colour.

## 2. One hue, and only where it means something

- 90% of the pixels are `Page` / `Canvas` / `Surface` / `Inset` and the three ink
  steps. The remaining 10% is `Brand`, and only for: the selected row, the focus
  ring, and the one primary action on a surface.
- `Green` / `Orange` / `Red` are status, always as a tinted pair with their text
  colour. Never as a background for something that is not a status.
- No gradients, no blur, no saturate. If a surface needs to separate itself, step
  one layer up the palette.
- Shadow is for what floats above the page and can be dismissed — a palette, a
  drawer, a tooltip. A card in the flow gets a hairline or nothing.

## 3. One type scale

Geist is embedded as `PiLot Sans` with system CJK merged in, because `mygo` will
not fall back across families. Every painter asks `theme.Text*` and nothing else.

| token | size | used for |
|---|---|---|
| `TextTitle` | 16 | panel or workspace title |
| `TextBody` | 14 | answers, composer input |
| `TextRow` | 13 | rail rows, chip headers |
| `TextSmall` | 12 | a step inside a chip |
| `TextMicro` | 11 | timestamps, counters, key hints |
| `TextFine` | 10 | dense mono detail inside a tool step |

- Integers only. A half-pixel step is a step nobody can see, which is how the
  client had five sizes inside three DIPs.
- Heading weight 600, body 400, a label 500. The title is also darker, so size
  and ink agree instead of fighting.
- Main text `#1f2124`, secondary `#62656b` (`Ink` and `Ink2`). `Ink3` is the
  floor: metadata, never prose.
- Ten is the floor for size; the CJK fallback stops being legible below it.

## 4. Spacing and shape

- Spacing is a multiple of four. `TestSpacingIsOnTheGrid` in
  `internal/app/style_test.go` fails a build that writes anything else, so the
  only decision left at a call site is which multiple: 4 inside a control, 8
  between a label and its value, 12 between groups, 16 and up between sections.
- Generous beats filled in: when a gap could be 8 or 12, take 12. Empty space is
  the cheapest way to say "these are two things".
- Component radii are `theme.RadiusChip` (6), `RadiusControl` (8), `Radius` (10),
  `RadiusWindow` (14). Nothing else picks a number.
- Two geometries are not component radii and stay computed: a pill is
  `height / 2` (a status pill, a switch track) and a circle is `size / 2` (a dot,
  a knob, an avatar). Those are shapes, not styling.

## 5. Interaction

- A secondary action appears on hover. The row states what it is; the buttons are
  a hint, and a hint that shouts is not a hint.
- No nested menus. Everything discoverable is in the palette (`⌘K`) with a
  filter, and everything frequently used has a key.
- Destructive actions confirm, and the confirmation names the thing being
  destroyed.

## 6. Accept what was rendered, not what was computed

A frame test proves the painter runs without panicking; it does not prove the
window looks right. Before calling a UI change done, run it:

```sh
go run .                      # or: go tool mygo build -skip-dmg
```

and look at the screen for the three things numbers cannot tell you: alignment
across a row, text that wraps where it should not, and space that collapsed.

## Checklist before a painter change

- [ ] No new `FontSize(<number>)`, no `Padding` / `Gap` off the four grid, no `Radius(<number>)` outside a pill or a circle.
- [ ] Nothing inside a `Surface` that is itself a bordered `Surface`.
- [ ] No sentence on screen that is not an error, an empty state, or a label.
- [ ] `go test ./internal/app/` and a look at the real window.
