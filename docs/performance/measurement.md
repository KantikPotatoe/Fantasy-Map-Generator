# Performance Measurement

Baseline-first guide for the "make it less laggy" work. **Capture data before changing
anything** — every `drawX()` and generator already logs `console.time`, so most of the
signal is free. The goal of this pass is a recorded baseline we can diff against later.

## 0. Rules

- Profile a **production build**, not `npm run dev`. Vite dev is unminified with HMR and
  will mis-rank everything. Use `npm run build && npm run preview`.
- One variable at a time. Same map seed, same cell count, same window size across runs.
- Record the machine + browser. Lag is hardware-relative; a trace without context is noise.
- Use a **fresh Incognito window** (no extensions — ad blockers and React devtools distort
  SVG/paint timings badly).

## 1. Build and serve

```bash
npm run build
npm run preview   # serves the built app, note the printed localhost URL
```

Open the URL in an Incognito Chrome window, maximized, at a fixed zoom (browser zoom 100%).

## 2. Build the stress map

Bigger cell counts are the whole point — lag scales with DOM node count.

1. Options → **Map** tab → **Points number** slider. Values map to cells:

   | slider | cells | slider | cells  |
   |--------|-------|--------|--------|
   | 4      | 10K (default) | 9  | 60K |
   | 5      | 20K   | 10     | 70K   |
   | 6      | 30K   | 11     | 80K   |
   | 7      | 40K   | 12     | 90K   |
   | 8      | 50K   | 13     | **100K (max)** |

2. Profile **two** sizes so we know how cost scales: **10K** (typical user) and **100K**
   (worst case). The gap between them tells us which costs are O(cells).
3. Pin the seed so runs are comparable: append `?seed=1234567` to the URL (or read the
   seed from the `Generated Map <seed>` console group and reuse it).
4. Turn on the **expensive layers** for the zoom/toggle tests — these are the suspected
   hotspots (per `docs/performance/` analysis):
   - Population (per-cell `<line>` + transition)
   - Precipitation (per-cell `<circle>` + transition)
   - Relief icons, Markers, Emblems, State labels
   - Coastline with the blur/shadow filter enabled

## 3. Instrumentation already in the app

`TIME`, `INFO`, `WARN` are hard-coded `true` in `public/main.js`, so the console already
prints:

- `TOTAL: N.NNs` — full generation time (`main.js:718`).
- A `console.time` per generator and per renderer (≈67 markers). Open DevTools console
  **before** generating and watch the `drawX` / generator labels.
- `Generated Map <seed>` group wraps a single generation run.

To silence noisy logs while keeping timings, leave `TIME` on and you're done — no code
change needed for the baseline.

### Helper: auto-collect the timings

`console.time` prints but can't be read back programmatically. Paste
[`perf-helper.js`](perf-helper.js) into the DevTools console once — it hooks the markers
the app already emits and aggregates them. Then per scenario:

```js
fmgPerf.reset();   // before the action
// ... New Map / zoom / toggle a layer ...
fmgPerf.dump();    // prints a sorted table + copies a Markdown table to the clipboard
```

`dump()` returns rows sorted by total time with `calls / total ms / max ms / last ms`,
and captures the generation `TOTAL`. Paste the copied Markdown straight into your
`baseline-<date>.md`.

## 4. The three scenarios to trace

Use DevTools → **Performance** tab → record (Ctrl+E), do the action, stop.

### A. Generation cost
1. Console open, Performance recording.
2. Click **New Map** (or press the regenerate hotkey).
3. Stop after the map appears.
4. Record: the `TOTAL` value, plus the 3–5 longest `console.time` labels (these are the
   slowest generators/renderers).

### B. Zoom / pan responsiveness (the "laggy" feel)
1. Start recording.
2. Scroll-zoom in and out continuously for ~5 seconds, then drag-pan for ~5 seconds.
3. Stop.
4. Read the **Frames** track: look for long frames (>16ms = dropped 60fps; >33ms = visibly
   janky). In the flame chart under those frames, look for `zoomRaf` →
   `invokeActiveZooming` and any `drawX` firing on zoom.
5. Record: % of frames over 16ms, and the top function in the longest frame.

### C. Layer toggle cost
1. Start recording.
2. Toggle a heavy layer off then on (Population, then Precipitation, then Biomes).
3. Stop.
4. Record the self-time of each `drawX` and whether the cost is scripting (JS) vs
   rendering/painting (the colored bands in the Summary donut).

## 5. Baseline table to fill in

Copy this and fill it per machine. Keep completed tables in this folder as
`baseline-<date>.md` so optimizations can be diffed against them.

```
Machine: <cpu / ram / gpu>   Browser: <chrome version>   Window: <WxH>
Build: production (vite build + preview)   Seed: <seed>

Generation TOTAL:   10K = ___ s    100K = ___ s
Slowest gen/render steps (100K): 1)____  2)____  3)____

Zoom (100K, heavy layers on):
  frames > 16ms: ___%
  longest frame: ___ ms, top fn: ____________
  scripting vs paint split: ___% / ___%

Layer toggle self-time (100K), ms:
  drawPopulation ___  drawPrecipitation ___  drawBiomes ___
  drawStates ___  drawReliefIcons ___  drawEmblems ___
```

## 6. Reading the result

- **Scripting-dominated** long frames → algorithmic/DOM-churn problem (e.g.
  `invokeActiveZooming` read/write thrash, per-cell node creation). Fixable in JS.
- **Rendering/Painting-dominated** → too many DOM nodes or expensive SVG filters. Points
  toward node-count reduction or a canvas/WebGL renderer for that layer.
- A cost that grows ~linearly from 10K→100K is O(cells) — the highest-value target.
- A cost that fires **every zoom frame** matters far more than one that fires once per
  generation, even if the per-call time is smaller.

Once a baseline exists, pick the single worst offender from §5 and address it as one
contained change, then re-run the same three scenarios to confirm the delta.
