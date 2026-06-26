# Zoom/Pan Performance — Phase 1 Design

**Date:** 2026-06-26
**Status:** Approved (design), pending implementation plan
**Scope:** `public/main.js` zoom handling only. No new files, no architectural change.

## Problem

Pan and zoom feel laggy, worse on larger maps. Measurements (production build,
seeded maps, frame-time meter in the DevTools console):

| Map size | avg | p95 | worst | janky (>16.7ms) | ~fps |
| -------- | ---- | ---- | ----- | --------------- | ---- |
| 10K (default) | 16.9ms | 66.5ms | 225.1ms | 18% | 59 |
| 30K | 28.4ms | 91.5ms | 133.4ms | 47% | 35 |
| 100K | 24.3ms | 58.4ms | 158.5ms | 50% | 41 |

Two distinct problems were isolated by experiment:

1. **Steady paint cost** dominates large maps (30K→100K): ~9,500 of ~12,300 leaf
   elements are on-screen at typical zoom, and the browser re-rasterizes them every
   frame. Confirmed paint-bound because **pan ≈ zoom** in cost, and **viewport culling
   gave 13→13 fps** (removing 2,810 off-screen elements changed nothing). This is the
   SVG-volume ceiling — a full fix needs a canvas renderer (deferred to Phase 2).
2. **Per-frame JS bursts** show up even at 10K, where the average frame is a fine
   16.9ms but the *worst* is 225ms. The spike is the zoom handler recalculating every
   label/emblem/marker on each scale-change frame.

Phase 1 targets problem (2) — cheap, low-risk, helps every map size — and adds a
modest GPU paint win for (1). The canvas renderer (Phase 2) is explicitly out of scope
and will be re-evaluated against fresh measurements after Phase 1 ships.

### Target

Typical maps (10K–30K) should feel smooth; 100K need only be usable. No requirement to
make 100K reach 60fps in Phase 1.

## Current behavior (baseline)

`public/main.js`:

- `const zoom = d3.zoom().scaleExtent([1, 20]).on("zoom", zoomRaf)` — only `"zoom"` is
  wired; `"start"`/`"end"` are unused. Attached via `svg.call(zoom)` in
  `editors.js:restoreDefaultEvents()`.
- `zoomRaf` (main.js ~189) already coalesces zoom events into one `requestAnimationFrame`
  paint and tracks `pendingScaleChange` / `pendingPositionChange`. Inside the RAF it:
  - sets `viewbox.attr("transform", translate(viewX viewY) scale(scale))`
  - on position change: `drawCoordinates()` (only if the coordinates layer is on)
  - when `customization === 1`: redraws the heightmap-editor `<canvas>`
  - on scale change: `invokeActiveZooming()`, `drawScaleBar()`, `fitScaleBar()`
  - on any change: `updateMinimap()`
- `invokeActiveZooming` (main.js ~538) iterates `labels.selectAll("g").each(...)`,
  `emblems.selectAll("g").each(...)`, `pack.markers.forEach(...)`, and rescales the
  states halo and rulers — interleaving DOM reads (`getAttribute`, `getBoundingClientRect`-
  like access) and writes (`setAttribute`, `classList`). This is the per-frame burst.
- `zoomTo` / `resetZoom` drive the same behavior via
  `svg.transition().call(zoom.transform, …)`, emitting `start`→`zoom`…→`end`.

## Design

### Principle

During an active gesture, do the **minimum** per frame (move the map); defer all
"make it correct again" cosmetic work to gesture **end**.

### Gesture lifecycle

Wire d3-zoom's `start` and `end` (currently unused):

```
START  → interacting = true; viewbox gets will-change:transform (1b)
FRAME  → update ONLY the transform. Skip invokeActiveZooming, scalebar, minimap,
(zoomRaf) coordinates. Keep the heightmap-editor canvas redraw (customization===1).
         Labels/emblems scale visually with #viewbox like all other content.
END    → run invokeActiveZooming + drawScaleBar + fitScaleBar + updateMinimap +
         drawCoordinates ONCE at the final transform; clear will-change; bake the
         CSS transform into the SVG attribute (1b).
```

When the flag is off, `zoomRaf` behaves exactly as today (no `interacting` short-circuit).

### Lever 1a — Defer-to-end (high confidence, low risk)

- Add `zoomStart` / `zoomEnd` handlers; set/clear a module-level `interacting` flag.
- When `SMOOTH_PAN` is on, `zoomRaf` performs **only** the transform update (plus the
  `customization===1` canvas redraw) and never runs cosmetic work — `zoomEnd` is the
  single source of truth for refreshing it. When the flag is off, `zoomRaf` runs the
  full path exactly as today. (Programmatic `zoom.transform` calls emit `start`→`zoom`→
  `end`, so `zoomEnd` always fires for them too — no jump is missed.)
- In `zoomEnd`, run the deferred cosmetic work once: `invokeActiveZooming()`,
  `drawScaleBar()`, `fitScaleBar()`, `updateMinimap()`, and `drawCoordinates()` if the
  coordinates layer is on.
- Targets problem (2): removes the per-frame burst so it cannot stack into 100ms+ hitches.

### Lever 1b — GPU transform during gesture (separable, higher risk)

- On `start`: set `viewbox.style.willChange = "transform"`.
- During the gesture: apply the live transform as a **CSS** transform on `#viewbox`
  (`style.transform = translate(...) scale(...)`) so the browser can composite it,
  rather than only mutating the SVG `transform` **attribute**.
- On `end`: write the final value to the SVG `transform` **attribute** and clear
  `style.transform` in the same frame (no visible jump), then remove `will-change`.
- Targets problem (1): the ~30% paint reduction measured (15→22 fps at 100K via CSS
  transform). Gated by its own sub-flag; if it causes objectionable text softness during
  zoom or fails to composite, ship 1a alone.

Note: the CSS transform is applied to `#viewbox` (not the `#map` `<svg>`), because the
legend lives directly under `<svg>` outside `#viewbox` and must not move with the map.

### Feature flag

- `window.SMOOTH_PAN` (default `true`), persisted like the existing `DEBUG`
  localStorage flag, gates the whole lifecycle. `SMOOTH_PAN === false` ⇒ byte-for-byte
  today's behavior.
- A sub-flag gates 1b independently (e.g. `SMOOTH_PAN_GPU`), so 1a can ship without 1b.

## Edge cases

- **Heightmap-editor canvas** (`customization === 1`): keep its per-frame redraw in
  `zoomRaf` — it is the live brush preview, not cosmetic.
- **`zoomTo` / `resetZoom` fly-to**: emit `start`/`end`, so cosmetic work runs once when
  the camera arrives instead of every frame — an improvement. `end` fires once at
  transition completion.
- **Editor modes hijacking the viewbox** (coastline, lakes, heightmap brushes): they do
  not use the zoom cosmetic path; deferral never affects map data, only when label/emblem
  sizes refresh.
- **`will-change` cleanup**: added on `start`, removed on `end`; never left set (avoids a
  permanent compositing-layer memory cost).
- **1b swap**: set attribute transform and clear CSS transform in the same frame to avoid
  a one-frame jump.
- **Minimap & coordinates**: indicators do not track mid-gesture; they snap correct on
  release. Accepted.

## Testing & success criteria

Re-run the console frame meter (8s zoom+pan) at 10K / 30K / 100K, before vs after, plus
correctness checks.

| Check | Pass condition |
| ----- | -------------- |
| 10K hitches | worst frame < ~50ms, janky < ~5% (was 225ms / 18%) |
| 30K average | avg fps up from ~35 toward ~48+ |
| After release | labels, emblems, scalebar, minimap correct & crisp |
| Heightmap brush | live canvas preview still updates per frame |
| Fly-to (zoom to burg) + reset zoom | end correctly; no stuck `will-change` |
| `SMOOTH_PAN=false` | identical to today's behavior |

## Phase 1 results (2026-06-26)

Measured on the production build, seeded maps, 8s zoom+pan with the console frame meter,
`SMOOTH_PAN` on (default).

| Size | Before | After | Notes |
| ---- | ------ | ----- | ----- |
| 10K  | avg 16.9ms / worst 225ms / janky 18% / 59fps | avg 12.1ms / worst 117ms / janky 11% / **83fps** | avg +40%, worst-frame halved |
| 30K  | avg 28.4ms / ~35fps | avg 21.5ms / janky 22% / **47fps** | target met |
| 100K | avg 24.3ms / janky 50% / 41fps | avg 24.2ms / janky 24% / 41fps | same avg, **jank halved** |

**GPU lever (1b):** at 100K, GPU off = 9fps (avg 111ms) vs GPU on = 41fps — a ~4.5×
difference. Decision: **keep `SMOOTH_PAN_GPU` default on.** No backoff.

**Correctness:** passed — no jump at press/release; text briefly soft while actively
zooming, crisp on release; labels/scalebar/minimap correct after release.

**Criteria check:**
- 10K hitches: partial — worst 117ms / janky 11% (improved ~2× from 225ms / 18%, but
  short of the aggressive <50ms / <5% goal). The residual worst-frame is the
  once-per-gesture "snap to crisp" re-rasterization plus the deferred cosmetic pass.
- 30K average: **met** (~47fps).
- 100K usable: **met** (41fps, jank halved).
- Heightmap brush / fly-to / reset / `SMOOTH_PAN=false`: per design, verified by review +
  correctness checks.

**Phase 2 (canvas) decision: DEFER.** Typical maps (10K–30K) are now smooth/acceptable and
100K is usable — the target is substantially met. Revisit canvas only if users need 30K
perfectly buttery or 100K smooth. Candidate cheap follow-up for the 10K worst-frame spike:
cancel the pending RAF in `zoomEnd` to remove the one redundant post-gesture cosmetic pass
(reviewer Minor T2-M1).

## Risks

- **1b text softness**: a composited layer rasterizes then scales, so text can look soft
  during an active zoom. Mitigation: 1b is independently flagged; ship 1a only if needed.
- **A tool relying on per-frame cosmetic updates**: low likelihood (data is unaffected);
  mitigated by the flag.
- **1b may not composite** the SVG group on all browsers: then 1a still stands; 1b is a
  bonus, not a dependency.

## Out of scope (Phase 2, re-evaluate after Phase 1 measurements)

- Canvas/WebGL renderer for dense layers — the only caveat-free fix for steady paint at
  30K–100K. Justified only if Phase 1 leaves typical maps short of the target.
- Viewport culling — ruled out by measurement (13→13 fps).
- Snapshot-and-slide raster proxy — ruled out for per-gesture use (231ms snapshot).
