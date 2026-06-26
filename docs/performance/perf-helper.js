// FMG perf helper — paste this whole file into the DevTools console (production build,
// see measurement.md). It hooks the console.time markers the app already emits and
// aggregates them, so you don't have to scrape the console by hand.
//
// Usage:
//   1. Paste this once (installs window.fmgPerf and starts capturing).
//   2. fmgPerf.reset()  before each scenario (generation / zoom / toggle).
//   3. Do the action (New Map, zoom, toggle a layer).
//   4. fmgPerf.dump()   -> prints a sorted table, copies a Markdown table to the
//                          clipboard, and returns the same text as a string.
//
// Re-pasting is safe: it detects an existing install and only resets the records.

(function () {
  if (window.fmgPerf) {
    window.fmgPerf.reset();
    console.info("[fmgPerf] already installed — records reset");
    return;
  }

  const orig = {
    time: console.time.bind(console),
    timeEnd: console.timeEnd.bind(console),
    warn: console.warn.bind(console)
  };

  const starts = new Map(); // label -> start ms
  let records = []; // {label, ms}
  let total = null; // captured from the "TOTAL: N.NNs" warn

  console.time = label => {
    starts.set(label, performance.now());
    orig.time(label);
  };

  console.timeEnd = label => {
    const t0 = starts.get(label);
    if (t0 !== undefined) {
      records.push({ label, ms: performance.now() - t0 });
      starts.delete(label);
    }
    orig.timeEnd(label);
  };

  // capture generation TOTAL (logged via console.warn in main.js)
  console.warn = (...args) => {
    const text = String(args[0] ?? "");
    const m = text.match(/TOTAL:\s*([\d.]+)\s*s/i);
    if (m) total = parseFloat(m[1]) * 1000;
    orig.warn(...args);
  };

  function aggregate() {
    const byLabel = new Map(); // label -> {count, total, max, last}
    for (const { label, ms } of records) {
      const a = byLabel.get(label) || { count: 0, total: 0, max: 0, last: 0 };
      a.count++;
      a.total += ms;
      a.max = Math.max(a.max, ms);
      a.last = ms;
      byLabel.set(label, a);
    }
    return [...byLabel.entries()]
      .map(([label, a]) => ({ label, count: a.count, totalMs: a.total, maxMs: a.max, lastMs: a.last }))
      .sort((x, y) => y.totalMs - x.totalMs);
  }

  const r2 = n => Math.round(n * 100) / 100;

  window.fmgPerf = {
    reset() {
      records = [];
      total = null;
      starts.clear();
      console.info("[fmgPerf] reset");
    },

    dump() {
      const rows = aggregate();
      if (total != null) console.info(`[fmgPerf] generation TOTAL: ${r2(total / 1000)}s`);
      console.table(
        rows.map(r => ({ label: r.label, calls: r.count, "total ms": r2(r.totalMs), "max ms": r2(r.maxMs), "last ms": r2(r.lastMs) }))
      );

      const lines = [
        total != null ? `Generation TOTAL: ${r2(total / 1000)}s\n` : "",
        "| label | calls | total ms | max ms | last ms |",
        "|---|---|---|---|---|",
        ...rows.map(r => `| ${r.label} | ${r.count} | ${r2(r.totalMs)} | ${r2(r.maxMs)} | ${r2(r.lastMs)} |`)
      ];
      const md = lines.filter(Boolean).join("\n");

      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(md).then(
          () => console.info("[fmgPerf] Markdown table copied to clipboard"),
          () => console.info("[fmgPerf] clipboard blocked — copy the returned string manually")
        );
      }
      return md;
    },

    // restore original console methods if you want to stop capturing
    uninstall() {
      console.time = orig.time;
      console.timeEnd = orig.timeEnd;
      console.warn = orig.warn;
      delete window.fmgPerf;
      console.info("[fmgPerf] uninstalled");
    }
  };

  console.info("[fmgPerf] installed — capturing. Use fmgPerf.reset() / fmgPerf.dump().");
})();
