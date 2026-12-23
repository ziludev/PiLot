---
version: alpha
name: PiLot Architectural Cockpit
description: Unified design system for PiLot's native macOS desktop client (client-go) and Feishu Card 2.0 surfaces. Cool-stone and deep-graphite high-contrast neutrals, one deliberate cobalt-ink accent, disciplined 4-step typography, and zero decorative clutter.
colors:
  light:
    page: "#F4F5F7"
    canvas: "#ECEEF2"
    surface: "#FFFFFF"
    inset: "#F3F5F8"
    field: "#EAECEF"
    hover: "#EFF1F5"
    hover2: "#E2E6EC"
    ink: "#111318"
    ink2: "#4B5160"
    ink3: "#636A7B"
    line: "#DFE3EA"
    lineStrong: "#CFD5DF"
    lineSoft: "#EAEEF3"
    brand: "#1F6FEB"
    brandInk: "#1558C0"
    brandTint: "#EBF3FF"
    green: "#15803D"
    greenTint: "#E7F6EC"
    orange: "#C2410C"
    orangeTint: "#FEF1E6"
    red: "#B91C1C"
    redTint: "#FDECEC"
    selection: "rgba(31, 111, 235, 0.18)"
  dark:
    page: "#0E1014"
    canvas: "#14171D"
    surface: "#191D24"
    inset: "#13161C"
    field: "#222732"
    hover: "#212630"
    hover2: "#282E3A"
    ink: "#F0F3F8"
    ink2: "#A4AEBE"
    ink3: "#7F8A9E"
    line: "#272D38"
    lineStrong: "#353D4B"
    lineSoft: "#1F242D"
    brand: "#58A6FF"
    brandInk: "#8BC2FF"
    brandTint: "rgba(88, 166, 255, 0.16)"
    green: "#3FB950"
    greenTint: "rgba(63, 185, 80, 0.14)"
    orange: "#F0883E"
    orangeTint: "rgba(240, 136, 62, 0.14)"
    red: "#F85149"
    redTint: "rgba(248, 81, 73, 0.14)"
    selection: "rgba(88, 166, 255, 0.30)"
typography:
  title:
    fontFamily: "Geist, PingFang SC, system-ui, sans-serif"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: -0.015em
  body:
    fontFamily: "Geist, PingFang SC, system-ui, sans-serif"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.55
  ui:
    fontFamily: "Geist, PingFang SC, system-ui, sans-serif"
    fontSize: 13px
    fontWeight: 500
    lineHeight: 1.4
  meta:
    fontFamily: "Geist, PingFang SC, system-ui, sans-serif"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.4
    fontFeature: "tnum"
rounded:
  chip: 6px
  control: 8px
  card: 10px
  window: 14px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  2xl: 24px
motion:
  interactive:
    duration: 180ms
    delay: 0ms
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
  panel:
    duration: 220ms
    delay: 0ms
    timingFunction: "cubic-bezier(0.22, 1, 0.36, 1)"
components:
  workspace-card:
    backgroundColor: "{colors.light.surface}"
    borderColor: "{colors.light.line}"
    rounded: "{rounded.window}"
  composer-card:
    backgroundColor: "{colors.light.surface}"
    borderColor: "{colors.light.line}"
    rounded: "{rounded.card}"
    padding: "{spacing.sm}"
  feishu-card-body:
    padding: "12px 16px 12px 16px"
    verticalSpacing: "10px"
  feishu-callout-box:
    padding: "12px 14px 12px 14px"
    verticalSpacing: "8px"
---

# PiLot — Architectural Cockpit

## Overview

PiLot is a personal durable-agent workbench spanning a native macOS desktop client (`client-go/`) and interactive Feishu Card 2.0 messages (`src/feishu/`). The aesthetic is **Architectural Cockpit**: calm, high-contrast cool-stone neutrals in light mode and deep-graphite neutrals in dark mode, paired with a single deliberate cobalt-ink accent and lightweight native macOS sidebar vibrancy.

Every screen opens directly into live conversations, tasks, or operational state with zero marketing chrome, zero decorative badges, and zero nested card cages. Hierarchy is carried by crisp typography, subtle tonal layering, and clean `1px` hairlines.

## Colors

The palette separates **chrome** (`page`, `canvas`), **content** (`surface`), and **recessed detail wells** (`inset`, `field`) while keeping text contrast crisp across both modes.

- **Light mode**: Cool architectural stone (`#F4F5F7` page, `#ECEEF2` sidebar canvas, `#FFFFFF` primary surface) with high-contrast charcoal ink (`#111318`) and muted slate secondary ink (`#4B5160` / `#636A7B`).
- **Dark mode**: Deep graphite (`#0E1014` page, `#14171D` sidebar canvas, `#191D24` primary surface) with opaque hairlines (`#272D38` / `#353D4B`) so panels remain legible without muddy alpha stacking.
- **Single deliberate accent**: Cobalt (`#1F6FEB` light, `#58A6FF` dark) marks active selection, focus rings, running edges in Live Task Flow, and active left accent bars.
- **Semantic status colors** (reserved strictly for genuine state):
  - **Working / Running**: Cobalt (`brand` on desktop, `blue` template on Feishu Card 2.0)
  - **Completed / Success / File Write**: Emerald (`green` on desktop, `green` template on Feishu Card 2.0)
  - **Gate / Approval / Warning**: Burnt Amber (`orange` on desktop, `orange` template on Feishu Card 2.0)
  - **Failed / Error / Destructive**: Crimson (`red` on desktop, `red` template on Feishu Card 2.0)
  - **Settled / Inactive / Sleeping**: Neutral slate (`ink3` on desktop, `grey` template on Feishu Card 2.0)

## Typography

PiLot enforces a disciplined **4-step body & chrome scale** with a hard **`12px` floor** for metadata and monospace detail, and **`13px` floor** for primary UI labels, rows, and controls:

- **Title (`16px`, semibold `600`, tight tracking `-0.015em`)**: Workspace, pane, modal, and dialog headings.
- **Body (`14px`, regular `400`, line-height `1.55`, max reading measure `680px`)**: Transcript prose and composer input.
- **UI (`13px`, medium `500`)**: Sidebar rows, task titles, inspector tabs, chips, and buttons (`theme.TextRow` and `theme.TextSmall`).
- **Meta (`12px`, regular/medium `400–500`)**: Timestamps, step counters, spend readouts, telemetry stats, and inline code previews (`theme.TextMicro` and `theme.TextFine`).

Use **sentence case** for UI labels and flow node kinds (avoid tracked-out `ALL CAPS` category pills). Prefer `tabular-nums` for elapsed clocks, step counts, and currency values.

## Layout

All desktop spacing sits on a strict **`4px` base grid** (`0, 4, 8, 12, 16, 20, 24`, enforced by `client-go/internal/app/style_test.go`).

- **Desktop window skeleton**:
  - `52pt` fixed Activity Rail on the left (`titleBar = 38pt` top drag strip clearing macOS traffic lights; divider starts below `titleBar`).
  - Optional `240pt` collapsible chat sidebar (`200–360pt` draggable, width `0` when collapsed so no second icon rail appears).
  - Floating inset workspace card (`8pt` outer margin on `page`, `14pt` outer corner radius) with a single `48pt` header.
  - Optional `340pt` right-hand Session Inspector (`运行` / `改动(N)` / `记忆`), falling back to a floating sheet when the window cannot grow.
- **Transcript & composer alignment**: Reading column, `statusStrip`, `outboxBar`, and `composerArea` all share the centered `maxContent = 680pt` measure so left and right edges align flush.
- **Feishu Card 2.0 mobile-first rhythm**: Every card uses `body.padding: "12px 16px 12px 16px"` and `body.vertical_spacing: "10px"` to stay legible on both desktop and `390px` mobile screens.

## Elevation & Depth

- **Desktop layering**: Separate chrome from content by tonal layer and lightweight native macOS **`VibrancySidebar`** on the root window frame and left rails (opaque `t.Page`/`t.Canvas` fallback when vibrancy is unavailable or in pixel snapshot tests). Keep the primary workspace card (`t.Surface`) solid and opaque for crisp text legibility.
- **Hairlines over nested boxes**: Avoid wrapping bordered cards inside bordered cards. Use a single `1px` vertical or horizontal hairline (`line` / `lineSoft`) to partition lists, headers, and footers.
- **Ambient elevation**: Reserve soft shadows for elevated overlays (`modal`, floating drawer sheet), `approvalCard` (paired with a crisp `1px` `line` border), and active `running`/`blocked` nodes on the Live Task Flow canvas.

## Shapes

- **Chip / code well / small badge**: `6px` (`RadiusChip`).
- **Control / list row / button / input**: `8px` (`RadiusControl`).
- **Card / composer / bubble / callout**: `10px` (`Radius`).
- **Outer window card / floating sheet / dialog**: `14px` (`RadiusWindow`).

## Motion & Micro-interaction

- Keep interactive hover, focus, and selection transitions brisk (`140ms–220ms`) with smooth ease-out (`cubic-bezier(0.22, 1, 0.36, 1)`).
- Name explicit animated properties; avoid generic catch-all transitions or idle decorative bobbing loops.
- Motion conveys live state only: streaming transcript appends, animated dashed pulses on active Live Task Flow Bezier edges, and region-isolated updates (`railRev`, `threadRev`, `composerRev`, `modalRev`) so background polling never flickers open dialogs.

## Voice & Content Strategy

- Write concise, direct operational Chinese/English copy without filler adjectives or redundant prefixes.
- Show real execution status instead of decorative placeholders: in Feishu live cards, prefer crisp `"处理中…"` / `"已收到，处理中…"` over noisy emoji stacks (`🤔`).
- Keep headers focused on what the turn/task is doing and its semantic verdict; place raw step logs, decisions, elapsed duration, cost, and model metadata inside collapsible footnotes or the Session Inspector.

## Components

- **Mission Control Task List (`client-go/internal/app/mission.go`)**: Flat typographic rows separated by subtle spacing and hover tint — no bordered card-in-card cages and no repetitive per-row `Close task` / `Stop task` button walls. Selected rows highlight with `brandTint` and a `3px` left `brand` bar. The single authoritative stop/close action lives in the right `48pt` header.
- **Live Task Flow Nodes (`client-go/internal/app/flow.go`)**: `236pt` cards with a `3px` left accent bar keyed by semantic kind, status dot + title + quiet sentence-case kind label on the right (no `ALL CAPS` pill), borderless recessed `inset` code preview well, and plain-text `elapsed · steps` + `R N` / `W N` footer counters. Connected by cubic Bezier S-curves over a `20pt` dot-matrix canvas.
- **Session Inspector Tabs (`client-go/internal/app/inspector.go`)**: Connected segmented track (`hover` background, `4px` padding, active tab on `surface`), matching Mission Control's segmented control.
- **Approval Card (`client-go/internal/app/composer.go`)**: Elevated `surface` card with `1px` `line` border and subtle shadow; single primary cobalt `Allow` button paired with quiet secondary actions.
- **Feishu Card 2.0 (`src/feishu/card-builder.ts`)**:
  - Header template maps strictly to the 5 semantic states (`blue` / `green` / `orange` / `red` / `grey`) with `standard_icon` and up to 3 concise `text_tag` items.
  - Shared `body` container: `padding: "12px 16px 12px 16px"`, `vertical_spacing: "10px"`.
  - `{ tag: "hr" }` cleanly separates the answer/request body from footer sections (`collapsible_panel`, metadata notation, and action buttons). Omitted when no footer is rendered.
  - `calloutBox`: `padding: "12px 14px 12px 14px"`, `vertical_spacing: "8px"`, `horizontal_spacing: "8px"`. Tables bypass callout wrapping so columns remain wide.
  - `detailPanel`: `header.background_color: "grey"` (not `background_style`, which Feishu Card 2.0 rejects with `200621`), `border.color: "grey"`, `8px` rounded border, `padding: "10px 12px 10px 12px"`, `{ tag: "hr" }` separating execution steps from the `耗时 · 花费 · 模型` notation footer.
  - `approvalCard`: `{ tag: "hr" }` between the tinted request `calloutBox` and the countdown/verdict + action row; buttons freeze on settlement with only the picked answer preserving its semantic emphasis.
  - `tableElement`: `header_style.background_style: "grey"` (only `"grey"` or `"none"` is valid in Card 2.0) for architectural readability.

## Do's and Don'ts

**Do**
- Use `theme.Text*` constants and `4px` spacing multiples in every `client-go` painter.
- Gate transparent vibrancy backgrounds on `ui.Current().Vibrancy().Get()` so headless snapshot tests keep exact opaque palette pixels.
- Separate distinct sections with whitespace, tonal shift, or a single `1px` hairline (`hr` in Feishu Card 2.0).
- Keep the single primary action clear in every approval, dialog, and header bar.

**Don't**
- Don't introduce literal `FontSize(...)` numbers or text smaller than `12px`.
- Don't render decorative `ALL CAPS` category pills, redundant emoji prefixes, or nested bordered boxes inside cards.
- Don't repeat `Close task` / `Stop task` bordered buttons on every row of a list.
- Don't mutate state or start polling inside a `mygo/ui` view builder function.
