# Zoom/Pan Performance — Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make zoom/pan smoother at all map sizes by deferring per-frame cosmetic recalculation to the end of a gesture, plus an optional GPU-composited transform during the gesture.

**Architecture:** All changes live in `public/main.js`'s zoom handling. We wire d3-zoom's currently-unused `start`/`end` events to a `interacting` flag. During a gesture `zoomRaf` updates only the transform; `zoomEnd` runs the cosmetic work (`invokeActiveZooming`, scalebar, minimap, coordinates) once. A second, independently-flagged lever applies the live transform as a composited CSS transform on `#viewbox` and bakes it back to the SVG attribute on release.

**Tech Stack:** Legacy global-scoped JavaScript, d3 v5 (`d3.event`, `d3.zoom`), SVG. No build-time types involved.

## Global Constraints

- **Single file:** all edits are in `public/main.js`. No new files, no architectural change. (Copied from spec scope.)
- **Feature-flagged:** `window.SMOOTH_PAN` (default `true`) gates the whole behavior; `window.SMOOTH_PAN === false` MUST reproduce today's behavior byte-for-byte. `window.SMOOTH_PAN_GPU` (default `true`) gates the GPU lever independently.
- **Target:** typical maps (10K–30K) feel smooth; 100K need only be usable. No 60fps requirement at 100K.
- **No unit tests for this code.** `public/main.js` is the legacy global/DOM/d3 monolith with no Vitest harness; the zoom handler cannot be unit-tested without mocking d3.event, the entire DOM, and dozens of globals. Per the spec, verification is **empirical**: the DevTools frame-time meter plus in-browser correctness checks. Each task's "test" steps are these browser measurements. Do not fabricate brittle unit tests.
- **Commit hygiene:** the pre-commit hook runs `biome check --write` and rewrites line endings repo-wide. Always `git add public/main.js` (explicit path) — never `git add -A` — so only intended changes are committed. The unrelated line-ending churn stays out of commits; clear it later with `git restore .` if desired.
- **Style:** match `public/main.js` conventions — double quotes, semicolons, `function` declarations, 2-space indent.

## How to run during implementation

- **Correctness iteration:** `npm run dev`, open the printed localhost URL.
- **Performance measurement:** `npm run build && npm run preview`, open the printed URL (production build — required for trustworthy numbers).
- **Set map size:** Options → Map tab → Points slider. Values: `4`=10K, `5`=20K, `6`=30K, `13`=100K. Click **New Map** after changing.

**The frame meter** (paste into DevTools console, then zoom+pan for 8s):

```js
(function () {
  const d = []; let last = performance.now(); const stop = last + 8000;
  function tick(now) { d.push(now - last); last = now; if (now < stop) requestAnimationFrame(tick); else report(); }
  function report() {
    d.shift(); const s = [...d].sort((a, b) => a - b), sum = d.reduce((a, b) => a + b, 0);
    const avg = sum / d.length, max = Math.max(...d), p95 = s[Math.floor(s.length * 0.95)];
    const janky = Math.round(d.filter(x => x > 16.7).length / d.length * 100);
    console.log(`avg ${avg.toFixed(1)}ms | p95 ${p95.toFixed(1)}ms | worst ${max.toFixed(1)}ms | janky ${janky}% | fps ~${(1000 / avg).toFixed(0)}`);
  }
  console.info("⏺ ZOOM + PAN NOW for 8 seconds!");
  requestAnimationFrame(tick);
})();
```

**Baseline to beat** (measured before this work): 10K avg 16.9ms / worst 225ms / janky 18%; 30K avg 28.4ms / ~35fps.

---

### Task 1: Add the SMOOTH_PAN feature flags

**Files:**
- Modify: `public/main.js` (after the debug flags, around line 7–11)

**Interfaces:**
- Produces: globals `window.SMOOTH_PAN` (boolean, default `true`) and `window.SMOOTH_PAN_GPU` (boolean, default `true`), readable anywhere and overridable via `localStorage` keys `smoothPan` / `smoothPanGpu`.

- [ ] **Step 1: Add the flag initialization**

In `public/main.js`, immediately after the `ERROR` line (currently line 11), add:

```js
// Phase 1 perf: smooth pan/zoom. Override via localStorage, e.g.
// localStorage.setItem("smoothPan", "false"); then reload.
window.SMOOTH_PAN = JSON.safeParse(localStorage.getItem("smoothPan")) ?? true;
window.SMOOTH_PAN_GPU = JSON.safeParse(localStorage.getItem("smoothPanGpu")) ?? true;
```

- [ ] **Step 2: Verify in the browser**

Run `npm run dev`, open the app, open DevTools console. Type each and press Enter:

```js
SMOOTH_PAN       // expected: true
SMOOTH_PAN_GPU   // expected: true
```

Then verify override works:

```js
localStorage.setItem("smoothPan", "false"); location.reload();
// after reload:
SMOOTH_PAN       // expected: false
localStorage.removeItem("smoothPan"); location.reload();
SMOOTH_PAN       // expected: true again
```

Expected: values print exactly as noted above.

- [ ] **Step 3: Commit**

```bash
git add public/main.js
git commit -m "feat(perf): add SMOOTH_PAN feature flags for zoom/pan phase 1"
```

---

### Task 2: Defer cosmetic work to gesture end (lever 1a)

**Files:**
- Modify: `public/main.js` — the `zoomRaf` function and the `zoom` behavior definition (currently lines ~186–248)

**Interfaces:**
- Consumes: `window.SMOOTH_PAN` (Task 1); existing globals `scale`, `viewX`, `viewY`, `viewbox`, `customization`, `scaleBar`, `svgWidth`, `svgHeight`, and functions `invokeActiveZooming()`, `drawScaleBar()`, `fitScaleBar()`, `drawCoordinates()`, `updateMinimap()`, `layerIsOn()`, `ensureEl()`.
- Produces: module-level `let interacting` flag (boolean), `function zoomStart()`, `function zoomEnd()`. `zoomEnd` is the single place cosmetic work runs while `SMOOTH_PAN` is on.

- [ ] **Step 1: Add the `interacting` flag and the start/end handlers**

In `public/main.js`, find the flag declarations just above `function zoomRaf()`:

```js
let rafId = null;
let pendingScaleChange = false;
let pendingPositionChange = false;
```

Add one line below them:

```js
let interacting = false; // true during an active pan/zoom gesture
```

Then, immediately **after** the closing brace of `function zoomRaf()` and **before** `const zoom = d3.zoom()...`, add these two functions:

```js
function zoomStart() {
  if (!window.SMOOTH_PAN) return;
  interacting = true;
  if (window.SMOOTH_PAN_GPU) {
    const node = viewbox.node();
    node.style.transformBox = "view-box";
    node.style.transformOrigin = "0 0";
    node.style.willChange = "transform";
  }
}

function zoomEnd() {
  if (!interacting) return;
  interacting = false;

  const node = viewbox.node();
  node.style.transform = "";
  node.style.willChange = "";
  viewbox.attr("transform", `translate(${viewX} ${viewY}) scale(${scale})`);

  // run the deferred cosmetic work once, at the final transform
  invokeActiveZooming();
  drawScaleBar(scaleBar, scale);
  fitScaleBar(scaleBar, svgWidth, svgHeight);
  if (layerIsOn("toggleCoordinates")) drawCoordinates();
  window.updateMinimap && updateMinimap();
}
```

- [ ] **Step 2: Make `zoomRaf` skip cosmetic work during a gesture**

Replace the body of the `requestAnimationFrame` callback inside `zoomRaf`. The current callback is:

```js
  rafId = requestAnimationFrame(() => {
    rafId = null;

    const didScaleChange = pendingScaleChange;
    const didPositionChange = pendingPositionChange;
    pendingScaleChange = false;
    pendingPositionChange = false;

    viewbox.attr("transform", `translate(${viewX} ${viewY}) scale(${scale})`);

    if (didPositionChange) {
      if (layerIsOn("toggleCoordinates")) drawCoordinates();
    }

    if (customization === 1) {
      const canvas = ensureEl("canvas");
      if (canvas && canvas.style.opacity !== "0") {
        const img = ensureEl("imageToConvert");
        if (img) {
          const ctx = canvas.getContext("2d");
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.setTransform(scale, 0, 0, scale, viewX, viewY);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
      }
    }

    if (didScaleChange) {
      invokeActiveZooming();
      drawScaleBar(scaleBar, scale);
      fitScaleBar(scaleBar, svgWidth, svgHeight);
    }

    if (didPositionChange || didScaleChange) {
      window.updateMinimap && updateMinimap();
    }
  });
```

Replace it with (note: the transform write moves into the `if/else`; cosmetic work is skipped during a gesture; the canvas preview stays every frame):

```js
  rafId = requestAnimationFrame(() => {
    rafId = null;

    const didScaleChange = pendingScaleChange;
    const didPositionChange = pendingPositionChange;
    pendingScaleChange = false;
    pendingPositionChange = false;

    if (window.SMOOTH_PAN && window.SMOOTH_PAN_GPU && interacting) {
      viewbox.node().style.transform = `translate(${viewX}px, ${viewY}px) scale(${scale})`;
    } else {
      viewbox.attr("transform", `translate(${viewX} ${viewY}) scale(${scale})`);
    }

    // keep the live heightmap-editor canvas preview updating every frame
    if (customization === 1) {
      const canvas = ensureEl("canvas");
      if (canvas && canvas.style.opacity !== "0") {
        const img = ensureEl("imageToConvert");
        if (img) {
          const ctx = canvas.getContext("2d");
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.setTransform(scale, 0, 0, scale, viewX, viewY);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
      }
    }

    // during a smooth-pan gesture defer all cosmetic work to zoomEnd
    if (window.SMOOTH_PAN && interacting) return;

    // legacy per-frame path (flag off, or a transform not driven by a gesture)
    if (didPositionChange) {
      if (layerIsOn("toggleCoordinates")) drawCoordinates();
    }

    if (didScaleChange) {
      invokeActiveZooming();
      drawScaleBar(scaleBar, scale);
      fitScaleBar(scaleBar, svgWidth, svgHeight);
    }

    if (didPositionChange || didScaleChange) {
      window.updateMinimap && updateMinimap();
    }
  });
```

- [ ] **Step 3: Wire `start` and `end` onto the zoom behavior**

Find:

```js
const zoom = d3.zoom().scaleExtent([1, 20]).on("zoom", zoomRaf);
```

Replace with:

```js
const zoom = d3.zoom().scaleExtent([1, 20]).on("start", zoomStart).on("zoom", zoomRaf).on("end", zoomEnd);
```

- [ ] **Step 4: Verify the JS hitches are gone (correctness + perf)**

`npm run build && npm run preview`, open the URL. Set Points slider to `4` (10K), New Map. Paste the frame meter, zoom+pan 8s.

Expected: **worst frame < ~50ms and janky < ~5%** (baseline was 225ms / 18%). avg should stay ~16ms or better.

- [ ] **Step 5: Verify correctness after release**

Still at 10K, with several state labels and the scale bar visible:
- Zoom in and release. Expected: labels snap to correct readable sizes; scale bar shows the correct distance; minimap viewport rectangle matches the new view.
- Toggle Emblems layer on (Layers panel), zoom, release. Expected: emblems re-render at correct size, none stuck hidden/oversized.
- Confirm the map does **not** visibly jump or shift at the moment you press or release (this would indicate a GPU-transform origin mismatch — if it does, note it for Task 3's verification).

Expected: all correct; no jump.

- [ ] **Step 6: Verify the flag-off path is unchanged**

In console: `localStorage.setItem("smoothPan","false"); location.reload();` Then zoom/pan. Expected: behaves exactly like before this work (labels rescale live during zoom; no deferral). Re-enable: `localStorage.removeItem("smoothPan"); location.reload();`

- [ ] **Step 7: Commit**

```bash
git add public/main.js
git commit -m "feat(perf): defer zoom cosmetic work to gesture end (lever 1a)"
```

---

### Task 3: Validate the GPU transform lever (lever 1b)

The code for 1b already shipped in Task 2 (the `style.transform` branch in `zoomRaf`, and the `style` setup/teardown in `zoomStart`/`zoomEnd`), gated by `SMOOTH_PAN_GPU`. This task **validates** it and decides whether it stays on by default.

**Files:**
- Modify (only if validation fails): `public/main.js` (the `SMOOTH_PAN_GPU` default from Task 1)

**Interfaces:**
- Consumes: `window.SMOOTH_PAN_GPU`, the `zoomStart`/`zoomRaf`/`zoomEnd` behavior from Task 2.

- [ ] **Step 1: Measure GPU on vs off at 100K**

`npm run build && npm run preview`. Set Points slider to `13` (100K), New Map (wait for it).

With GPU **on** (default), paste the frame meter, zoom+pan 8s. Record the line.

Then in console: `localStorage.setItem("smoothPanGpu","false"); location.reload();` — set 100K again is not needed (same map persists only if not reloaded; if reload clears it, regenerate at 13). Re-run the meter, zoom+pan 8s. Record.

Expected: GPU-on avg is lower (faster) than GPU-off — the earlier spike test showed ~15→22fps. Restore: `localStorage.removeItem("smoothPanGpu"); location.reload();`

- [ ] **Step 2: Check for visual regressions with GPU on**

At 100K (and again at 10K), during an **active** zoom (hold and scroll), watch the map and text:
- Acceptable: text/lines look slightly soft *while actively zooming*, then snap crisp on release.
- NOT acceptable: the map visibly **jumps or misaligns** at gesture start or end (origin mismatch), or text stays blurry after release.

Expected: only the acceptable transient softness; crisp and correctly positioned at rest.

- [ ] **Step 3: Decide the default**

- If Step 1 shows improvement AND Step 2 shows no jump/persistent blur → **keep `SMOOTH_PAN_GPU` default `true`**. No code change. Note the measured numbers.
- If Step 2 shows a jump/misalignment or objectionable blur, or Step 1 shows no improvement → set the default to `false` so lever 1a ships alone. Change in `public/main.js`:

```js
window.SMOOTH_PAN_GPU = JSON.safeParse(localStorage.getItem("smoothPanGpu")) ?? false;
```

- [ ] **Step 4: Commit (only if you changed the default)**

```bash
git add public/main.js
git commit -m "fix(perf): default SMOOTH_PAN_GPU off pending further work"
```

If no change was needed, skip this commit and record the validation result in the Task 4 acceptance notes.

---

### Task 4: Acceptance measurement and Phase 2 decision

**Files:** none (measurement + documentation only)

**Interfaces:**
- Consumes: the finished implementation from Tasks 1–3.

- [ ] **Step 1: Record the full before/after table**

`npm run build && npm run preview`. For each size — `4` (10K), `6` (30K), `13` (100K): New Map, run the frame meter, zoom+pan 8s. Record avg / p95 / worst / janky / fps for each, with `SMOOTH_PAN` on.

- [ ] **Step 2: Check against the spec's success criteria**

| Check | Pass condition |
| ----- | -------------- |
| 10K hitches | worst < ~50ms, janky < ~5% |
| 30K average | avg fps up from ~35 toward ~48+ |
| After release | labels, emblems, scalebar, minimap correct & crisp |
| Heightmap brush | open Heightmap editor → Brushes; while painting, the live canvas preview updates per frame during pan/zoom |
| Fly-to + reset zoom | use "zoom to" on a burg and Reset Zoom; both settle correctly, `viewbox` has no leftover inline `style="transform…"` or `will-change` (inspect the element) |
| `SMOOTH_PAN=false` | identical to pre-work behavior |

- [ ] **Step 3: Write the results into the spec's testing section**

Append a short "Phase 1 results (YYYY-MM-DD)" note to `docs/superpowers/specs/2026-06-26-zoom-pan-perf-phase1-design.md` with the before/after table and whether each criterion passed.

- [ ] **Step 4: State the Phase 2 decision**

In the same note, record: did typical maps (10K–30K) hit "smooth"? If yes, Phase 2 (canvas renderer) stays deferred. If 30K is still short of target, Phase 2 is justified — say so explicitly.

- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/specs/2026-06-26-zoom-pan-perf-phase1-design.md
git commit -m "docs(perf): record Phase 1 zoom/pan results and Phase 2 decision"
```

---

## Self-Review notes

- **Spec coverage:** lever 1a → Task 2; lever 1b → Task 2 (code) + Task 3 (validation/default); feature flags → Task 1; all edge cases (canvas preview, fly-to/reset, will-change cleanup, flag-off parity) → Task 2 steps 4–6 and Task 4 step 2; success criteria → Task 4. Out-of-scope items (canvas, culling, snapshot) correctly excluded.
- **Type/name consistency:** `interacting`, `zoomStart`, `zoomEnd`, `window.SMOOTH_PAN`, `window.SMOOTH_PAN_GPU` used identically across tasks. CSS uses `translate(${viewX}px, ${viewY}px)` (px units) vs the SVG attribute's unitless form — intentional and noted.
- **Placeholders:** none; every code step shows full code.
