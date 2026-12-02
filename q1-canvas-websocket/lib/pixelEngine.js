// Custom coordinate-calculation engine that runs INSIDE the page on requestAnimationFrame.
// It reads raw pixels from the canvas 2D context (getImageData) – no DOM locators, no static sleeps,
// no visibility polls, no bounding-box visibility checks.
//
// Pixel classes:
//   gray    -> implicit "loading" threshold (r≈g≈b in 110..150)
//   active  -> saturated green or red tile (live element)
//   select  -> yellow selection ring
//   boundary-> magenta error-boundary banner

/* The function below is serialised and executed in the browser via page.evaluate. */
function pageSidePixelEngine(opts) {
  const { mode, timeoutMs = 20000, stride = 4, canvasSelector = 'canvas', prevCentroid = null, minShiftPx = 20, region = null } = opts;
  const cv = document.querySelector(canvasSelector);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  const t0 = performance.now();

  const isGray = (r, g, b) => Math.abs(r - g) < 10 && Math.abs(g - b) < 10 && r > 110 && r < 150;
  const isGreen = (r, g, b) => g > 150 && r < 100 && b < 140;
  const isRed = (r, g, b) => r > 200 && g < 100 && b < 100;
  const isYellow = (r, g, b) => r > 220 && g > 180 && b < 80;
  const isMagenta = (r, g, b) => r > 190 && b > 200 && g < 110;

  function sample() {
    const x0 = region ? region.x : 0, y0 = region ? region.y : 0;
    const w = region ? region.w : cv.width, h = region ? region.h : cv.height;
    const img = ctx.getImageData(x0, y0, w, h).data;
    let total = 0, gray = 0, yellow = 0, magenta = 0, hash = 2166136261;
    let ax = 0, ay = 0, an = 0, minX = 1e9, minY = 1e9, maxX = -1, maxY = -1, color = null;
    for (let y = 0; y < h; y += stride) {
      for (let x = 0; x < w; x += stride) {
        const i = (y * w + x) * 4, r = img[i], g = img[i + 1], b = img[i + 2];
        total++;
        hash = Math.imul(hash ^ (r + (g << 8) + (b << 16)), 16777619) >>> 0;
        if (isGray(r, g, b)) gray++;
        else if (isGreen(r, g, b) || isRed(r, g, b)) {
          an++; ax += x; ay += y;
          if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
          color = isGreen(r, g, b) ? 'green' : 'red';
        } else if (isYellow(r, g, b)) yellow++;
        else if (isMagenta(r, g, b)) magenta++;
      }
    }
    const active = an > 20;
    return {
      t: performance.now(), epochMs: performance.timeOrigin + performance.now(), hash,
      grayRatio: gray / total, activeCount: an, yellow, magenta, color,
      state: gray / total > 0.9 ? 'loading' : active ? 'active' : 'unknown',
      centroid: active ? { x: x0 + ax / an, y: y0 + ay / an } : null,
      bbox: active ? { x: x0 + minX, y: y0 + minY, w: maxX - minX, h: maxY - minY } : null,
    };
  }

  return new Promise((resolve, reject) => {
    let sawLoading = false, frames = 0, lastHash = null, lastChangeAt = performance.now();
    function tick() {
      frames++;
      const s = sample();
      if (s.hash !== lastHash) { lastHash = s.hash; lastChangeAt = s.t; }
      s.frames = frames; s.msSinceRepaint = s.t - lastChangeAt;

      if (mode === 'snapshot') return resolve(s);
      if (mode === 'loading->active') {
        if (s.state === 'loading') sawLoading = true;
        if (sawLoading && s.state === 'active') return resolve({ ...s, transition: 'gray->active' });
      }
      if (mode === 'active-shift') { // the live element moved to a new grid position (next state change)
        if (s.state === 'active' && prevCentroid &&
            Math.hypot(s.centroid.x - prevCentroid.x, s.centroid.y - prevCentroid.y) >= minShiftPx) {
          return resolve({ ...s, transition: 'active-shift' });
        }
      }
      if (mode === 'await-color') { // resolves {found:true|false}; used for post-action verification & boundary checks
        const n = opts.color === 'yellow' ? s.yellow : s.magenta;
        if (n >= (opts.minPixels || 10)) return resolve({ ...s, found: true });
        if (performance.now() - t0 > timeoutMs) return resolve({ ...s, found: false });
      }
      if (performance.now() - t0 > timeoutMs) return reject(new Error(`pixel engine timeout in mode=${mode} after ${frames} frames`));
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  });
}

class PixelEngine {
  /** @param {import('playwright').Page} page */
  constructor(page, canvasSelector = 'canvas') {
    this.page = page;
    this.canvasSelector = canvasSelector;
    this.viewport = null; // canvas->page transform (origin + scale), recalculated on demand
  }
  async calibrate() {
    // Canvas -> viewport transform (accounts for CSS scaling / layout offsets).
    this.viewport = await this.page.evaluate((sel) => {
      const c = document.querySelector(sel); const r = c.getBoundingClientRect();
      return { ox: r.left, oy: r.top, sx: r.width / c.width, sy: r.height / c.height };
    }, this.canvasSelector);
    return this.viewport;
  }
  toPage(pt) { const v = this.viewport; return { x: v.ox + pt.x * v.sx, y: v.oy + pt.y * v.sy }; }
  run(opts) { return this.page.evaluate(pageSidePixelEngine, { canvasSelector: this.canvasSelector, ...opts }); }
  waitForLoadingToActive(timeoutMs = 20000) { return this.run({ mode: 'loading->active', timeoutMs }); }
  waitForActiveShift(prevCentroid, timeoutMs = 20000) { return this.run({ mode: 'active-shift', prevCentroid, timeoutMs }); }
  snapshot(region) { return this.run({ mode: 'snapshot', region }); }
  awaitColor(color, { region = null, timeoutMs = 400, minPixels = 10 } = {}) {
    return this.run({ mode: 'await-color', color, region, timeoutMs, minPixels });
  }
}

module.exports = { PixelEngine, pageSidePixelEngine };
