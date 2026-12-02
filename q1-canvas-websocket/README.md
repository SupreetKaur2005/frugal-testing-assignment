# Q1 – Dynamic HTML5 Canvas State Drifts & Asynchronous Race Interceptions

Local, open testbed (as allowed by the brief): a canvas-only "live ticker grid" that receives state ticks over a real `ws://` WebSocket. There are no DOM widgets. Everything the test touches is a pixel.

## Run
```bash
npm install
npx playwright install chromium
npm run test:q1          # headless
npm run test:q1:headed   # watch it in a real browser (Windows PowerShell: $env:HEADED=1; npm run test:q1)
```

## Structure
| Path | Purpose |
|---|---|
| `server/server.js` | HTTP + `ws` server, broadcasts a tick every 250 ms (price, direction, integer-cents balance, active grid cell) |
| `public/index.html` | Canvas app: gray loading screen → live grid; grid origin drifts every tick; hover/drag/click on raw coordinates; data-contract exception boundary (`?boundary=off` disables it, `?lag=1` randomly skips repaints) |
| `lib/wsJitterProxy.js` | `page.routeWebSocket` MITM: delays every server frame by `min(1000ms × Fibonacci(step), 8000ms)` and can mutate payloads in flight |
| `lib/pixelEngine.js` | In-page `requestAnimationFrame` loop reading `getImageData`: classifies gray/active/yellow/magenta pixels, computes centroid + bbox of the live element, detects `gray→active` and `active-shift` transitions, tracks repaint staleness via a frame hash |
| `lib/circuitBreaker.js` | CLOSED / OPEN / HALF_OPEN breaker around the interaction layer, keeps a learned grid offset |
| `lib/raceChain.js` | Fires Hover → Drag +15 px (X) → Click starting 30–100 ms after the pixel change; pre-fire drift guard; pixel-only post-verification (yellow selection ring) |
| `tests/q1.canvas.test.js` | `node:test` suite (7 tests) |

## Spec mapping
1. **Stream corruption & jitter:** `wsJitterProxy` + test `Q1.1` (measured delays: 1000, 1000, 2000, 3000, 5000, 8000, 8000 ms).
2. **Anti-AI constraint:** no `waitForTimeout`, no `toBeVisible` polls, no locator bounding boxes. State is detected only by the rAF pixel engine. The only timers are computed deadlines (the race window and the breaker cooldown).
3. **Race injection trap:** `raceChain` + breaker. Failures are classified as `window-miss`, `stale-frame`, `repaint-lag` or `missed-target`. On a retry the chain re-arms on the next pixel state change and re-derives the target offset.
4. **Server boundary checking:** `1e+7` and `12345.678` are injected into `balance`. With the boundary on, the test asserts the magenta error banner is painted and the value is quarantined. With `?boundary=off`, the framework classifies the result as `SILENT_CLIENT_CORRUPTION`.
