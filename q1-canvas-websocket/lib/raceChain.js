// Race-injection trap: fire Hover -> Drag 15px (X axis) -> Click inside a 30–100 ms window after a pixel state change.
// The whole interaction is wrapped in the CanvasCircuitBreaker so stale frames, coordinate drift and repaint lag
// are detected from pixels and corrected by re-deriving the target grid offset.

const WINDOW_MIN_MS = 30;
const WINDOW_MAX_MS = 100;
const DRAG_PX = 15;

/**
 * @param {import('./pixelEngine').PixelEngine} engine
 * @param {import('./circuitBreaker').CanvasCircuitBreaker} breaker
 */
async function runRaceChain(page, engine, breaker, { log = () => {}, armOnShift = false } = {}) {
  await engine.calibrate();
  let trigger;
  if (armOnShift) { // arm on the next movement of the live element (used for repeated / stress rounds)
    const now = await engine.snapshot();
    trigger = await engine.waitForActiveShift(now.centroid);
  } else {
    trigger = await engine.waitForLoadingToActive(); // first change: gray loading -> live element
  }
  log(`[race] pixel transition ${trigger.transition} at frame ${trigger.frames}, centroid=(${trigger.centroid.x.toFixed(1)},${trigger.centroid.y.toFixed(1)})`);

  return breaker.execute(async ({ attempt, gridOffset }) => {
    if (attempt > 1) {
      // Retry: re-arm on the NEXT state change (the live element moves) so the 30–100 ms rule still holds.
      trigger = await engine.waitForActiveShift(trigger.centroid);
      log(`[race] re-armed on ${trigger.transition} (attempt ${attempt})`);
    }

    // Target = pixel centroid of the live element (pixels are the only source of truth).
    const target = { x: trigger.centroid.x, y: trigger.centroid.y };

    // Schedule the chain relative to the in-page detection timestamp (computed deadline, not a static sleep).
    const windowOpen = trigger.epochMs + WINDOW_MIN_MS + 4; // +4ms guard for timeOrigin/Date clock skew
    const wait = windowOpen - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const chainStartLag = Date.now() - trigger.epochMs;
    if (chainStartLag > WINDOW_MAX_MS) return { ok: false, reason: 'window-miss', chainStartLag };

    // Pre-fire drift guard: one fresh frame. If the element already moved / repaint is stale, correct offsets.
    const pre = await engine.snapshot();
    if (!pre.centroid) return { ok: false, reason: 'stale-frame(no-active-pixels)', chainStartLag };
    const drift = Math.hypot(pre.centroid.x - target.x, pre.centroid.y - target.y);
    if (drift > 8) {
      breaker.recordDeviation(target, pre.centroid);
      target.x = pre.centroid.x; target.y = pre.centroid.y; // dynamically update target grid offset
      log(`[race] coordinate drift ${drift.toFixed(1)}px detected, offset updated`);
    }

    const start = engine.toPage({ x: target.x - DRAG_PX, y: target.y });
    const end = engine.toPage({ x: target.x, y: target.y });
    const t0 = Date.now();
    await page.mouse.move(start.x, start.y);              // Hover
    await page.mouse.down();
    await page.mouse.move(end.x, end.y, { steps: 2 });     // Drag +15px on X
    await page.mouse.up();
    await page.mouse.click(end.x, end.y);                  // Click
    const chainEndLag = Date.now() - trigger.epochMs;
    const chainDuration = Date.now() - t0;

    // Post-action verification purely from pixels: yellow selection ring around the targeted tile.
    const bbox = trigger.bbox;
    const region = { x: Math.max(0, Math.round(bbox.x - 14)), y: Math.max(0, Math.round(bbox.y - 14)), w: Math.round(bbox.w + 28), h: Math.round(bbox.h + 28) };
    const verify = await engine.awaitColor('yellow', { region, timeoutMs: 400, minPixels: 15 });
    if (!verify.found) {
      const repaintLag = verify.msSinceRepaint > 200;
      return { ok: false, reason: repaintLag ? 'repaint-lag' : 'missed-target(stale frame)', chainStartLag, chainEndLag };
    }
    return { ok: true, chainStartLag, chainEndLag, chainDuration, target, drift, learnedOffset: gridOffset };
  }, { maxAttempts: 8 });
}

module.exports = { runRaceChain, WINDOW_MIN_MS, WINDOW_MAX_MS, DRAG_PX };
