# Platform Icon — chat/notes + AI

A single-mark icon for a productivity platform: a regular hexagon holding three text
lines, with a four-point star closing the last line (the AI layer).

Drawn on Lucide's 24 × 24 grid, so it sits correctly next to any `lucide-react` /
`lucide` icon: 2 px centred stroke, `stroke-linecap="round"`, `stroke-linejoin="round"`,
`fill="none"`, ≥ 1 px padding inside the canvas, ≥ 2 px between distinct elements.

---

## Files

| File                | Use                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| `icon.svg`          | Default / idle state. Stroke is `currentColor` — colour it from CSS.                                   |
| `icon-selected.svg` | **Selected / active state.** Amber gradient stroke + brighter gradient star.                           |
| `icon-badge.svg`    | Solid gradient hexagon, knocked-out contents. App icon, favicon, avatar.                               |
| `icon-macos.svg`    | The outline on a dark tile, on Apple's 1024 grid. `packages/desktop/build/icon-mac.png` is its render. |
| `Icon.tsx`          | React component. Handles both states and gradient-ID collisions.                                       |
| `paths.json`        | Raw `d` strings, if you need to rebuild the SVG yourself.                                              |
| `preview.html`      | Open in a browser: every size, both themes, in-context nav.                                            |
| `png/`              | Rasterised badge at favicon / app-icon sizes.                                                          |
| `generator/`        | Python that produced the geometry. Only needed to change the shape.                                    |

---

## Quick start

### Plain HTML

```html
<!-- idle: inherits text colour -->
<span style="color:#4A5060">
  <!-- paste contents of icon.svg -->
</span>

<!-- selected -->
<!-- paste contents of icon-selected.svg -->
```

Size it by overriding `width`/`height` on the `<svg>`, or drop the attributes and use CSS:

```css
.pf-icon {
  width: 24px;
  height: 24px;
}
```

### React

```tsx
import { PlatformIcon } from "./Icon";

<PlatformIcon size={20} />                 // idle, inherits currentColor
<PlatformIcon size={20} selected />        // amber gradient
<PlatformIcon size={32} variant="badge" /> // solid hexagon
```

---

## ⚠️ The one thing that will bite you

`icon-selected.svg` and `icon-badge.svg` contain `<linearGradient>` elements with **fixed
IDs** (`pfs-a`, `pfs-b`, `pfb-a`). If you inline the same SVG more than once on a page,
the duplicate IDs collide and browsers resolve `url(#pfs-a)` to whichever definition
appears first — usually still correct, but fragile and invalid HTML.

Pick one of these:

1. **Use `Icon.tsx`** — it suffixes every ID with React's `useId()`. Solved.
2. **Reference the file** instead of inlining: `<img src="icon-selected.svg">` or
   `background-image`. Each file gets its own document scope, so IDs never collide.
3. **Inline once, reuse via `<use>`** — put one copy in a hidden `<svg>` at the top of
   the document and reference it with `<use href="#pf-selected">`.
4. **Rewrite IDs at render time** if you inline dynamically:

   ```js
   let n = 0;
   const unique = (svg) => {
     const id = `pf${n++}`;
     return svg.replace(/(id="|url\(#)([a-z-]+)/g, (_, p, g) => `${p}${g}-${id}`);
   };
   ```

The gradients use `gradientUnits="userSpaceOnUse"` on the 24 × 24 box, so the gradient
angle stays constant at any rendered size. Don't switch them to `objectBoundingBox` —
the stroke's bounding box differs per path and the ramp will break apart.

---

## Design constants

```
canvas          24 × 24, viewBox "0 0 24 24"
stroke          2, round cap, round join, centred, fill="none"
hexagon         regular, pointy-top, circumradius = side = 10.2, centre (12, 12)
                corner radius 3.4
text lines      y = 8.46 / 11.97 / 15.47   left edge x = 6.80
                right ends 16.40 / 13.20 / 10.50
star            centre (15.23, 15.47), outer radius 2.45, filled (not stroked)
```

The star is **filled on purpose**. At a 2 px stroke a star this small collapses into a
blob; the solid mass also gives the gradient something to hold. Everything else is
stroked. Don't "normalise" the star to a stroke — it will stop reading below 32 px.

### Colours

| Token            | Hex       | Where                    |
| ---------------- | --------- | ------------------------ |
| `--pf-amber-100` | `#FFE694` | star gradient, start     |
| `--pf-amber-300` | `#FFD24D` | main gradient, start     |
| `--pf-amber-400` | `#FBBF24` | star gradient, end       |
| `--pf-amber-500` | `#F7B01E` | main gradient, mid (55%) |
| `--pf-amber-600` | `#E07C0A` | main gradient, end       |

Main gradient runs `(3, 2) → (21, 22)` in user space — top-left to bottom-right.
Star gradient runs `(12.8, 13) → (17.7, 18)` over the star's own box.

Suggested idle colours: `#4A5060` on light, `#9AA1AF` on dark. Both pass 3:1 against
their backgrounds for non-text UI.

---

## Sizing guidance

| Size    | Verdict                                                                                            |
| ------- | -------------------------------------------------------------------------------------------------- |
| 32 px + | Everything reads. Preferred.                                                                       |
| 24 px   | Good. This is the design size.                                                                     |
| 20 px   | Fine. Star softens slightly.                                                                       |
| 16 px   | Only use `icon-badge.svg` (solid). The stroked variants blur — five elements is too many at 16 px. |

---

## Modifying the geometry

The shape was solved numerically, not drawn. `generator/` holds the Python:

- `gen_icon.py` — rounded-polygon → SVG arc/line primitives, 4-point star builder.
- `design2.py` — parameters plus the constraint set (min separations, padding,
  taper, optical centring), solved by simulated annealing.
- `render2.py` — emits the SVG files and a contact sheet.

```bash
pip install numpy cairosvg pillow
python design2.py    # re-solves placement, writes params2.json
python render2.py    # writes the SVGs
```

Nudge the targets in `BASE`, adjust the constraints in `evaluate()`, re-run. If a
constraint reports negative slack the layout violates a Lucide rule — fix it there
rather than by hand-editing path data.
