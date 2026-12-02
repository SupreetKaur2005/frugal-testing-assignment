// Q1 – Dynamic HTML5 Canvas State Drifts & Asynchronous Race Interceptions
// Run: npm run test:q1   (starts the local testbed automatically)
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

process.env.PORT = process.env.TEST_PORT || '4110'; // separate port so a running demo server (npm start, :4100) never clashes
const server = require('../server/server');
const { installWsJitterProxy, createJitterModel } = require('../lib/wsJitterProxy');
const { PixelEngine } = require('../lib/pixelEngine');
const { CanvasCircuitBreaker } = require('../lib/circuitBreaker');
const { runRaceChain, WINDOW_MIN_MS, WINDOW_MAX_MS, DRAG_PX } = require('../lib/raceChain');

const BASE = `http://localhost:${process.env.PORT}`;
const log = (...a) => console.log(...a);
let browser;

/** Promise that resolves when the proxy has delivered message #n (event-driven, no polling). */
function deliveryWaiter() {
  const waiters = new Map();
  return {
    onDeliver: (entry) => { const w = waiters.get(entry.index); if (w) w(entry); },
    waitFor: (n) => new Promise((res) => waiters.set(n, res)),
  };
}

before(async () => { browser = await chromium.launch({ headless: process.env.HEADED !== '1' }); });
after(async () => { await browser?.close(); server.close(); });

describe('Q1.1 WebSocket stream corruption & Fibonacci jitter', () => {
  test('jitter model = 1000ms x Fibonacci(step), capped at 8000ms', () => {
    const m = createJitterModel();
    const delays = Array.from({ length: 9 }, () => m.next().delayMs);
    log('   delays:', delays.join(', '));
    assert.deepEqual(delays, [1000, 1000, 2000, 3000, 5000, 8000, 8000, 8000, 8000]);
  });

  test('live ws:// frames are intercepted via page.routeWebSocket and delayed per the model', async () => {
    const page = await browser.newPage();
    const d = deliveryWaiter();
    const proxy = await installWsJitterProxy(page, { onDeliver: d.onDeliver, log });
    await page.goto(BASE);
    await d.waitFor(7);
    for (const e of proxy.schedule.filter((x) => x.deliveredAt)) {
      const measured = e.deliveredAt - e.receivedAt;
      assert.ok(Math.abs(measured - e.delayMs) < 80, `msg#${e.index} expected ~${e.delayMs}ms got ${measured}ms`);
      assert.ok(e.delayMs <= 8000);
    }
    log('   measured:', proxy.schedule.filter((x) => x.deliveredAt).map((e) => `#${e.index}:${e.deliveredAt - e.receivedAt}ms`).join(' '));
    proxy.stop(); await page.close();
  });
});

describe('Q1.2 + Q1.3 pixel state engine, race-injection chain & circuit breaker', () => {
  test('detects gray->active via rAF pixel polling, then fires Hover->Drag15px->Click inside 30–100ms', async () => {
    const page = await browser.newPage();
    const proxy = await installWsJitterProxy(page, { log: () => {} });
    await page.goto(`${BASE}/?lag=1`); // lag=1 => app randomly skips repaints (stale frames)
    const engine = new PixelEngine(page);
    const breaker = new CanvasCircuitBreaker({ failureThreshold: 4, cooldownMs: 300, log });

    const result = await runRaceChain(page, engine, breaker, { log });
    log(`   chain FIRED ${result.chainStartLag.toFixed(1)}ms after the pixel change (required window 30-100ms) | full chain completed at +${result.chainEndLag.toFixed(0)}ms | drift=${result.drift.toFixed(1)}px`);
    log('   breaker history:', JSON.stringify(breaker.history.map((h) => ({ attempt: h.attempt, ok: h.ok, reason: h.reason, lag: h.chainStartLag }))));

    assert.equal(result.ok, true);
    assert.ok(result.chainStartLag >= WINDOW_MIN_MS && result.chainStartLag <= WINDOW_MAX_MS, `chain started ${result.chainStartLag}ms after change`);
    assert.equal(breaker.state, 'CLOSED');

    // Secondary (non-locator) evidence from the app's event log: drag of ~15px happened before the click.
    // Note: the browser also emits a native 'click' at drag mouseup; we check ordering, not exact count.
    const events = await page.evaluate(() => window.__appState.events.filter((e) => e.type !== 'boundary'));
    log('   app events:', JSON.stringify(events));
    const dragIdx = events.findIndex((e) => e.type === 'drag');
    assert.ok(dragIdx >= 0, 'a drag must be recorded');
    assert.ok(Math.abs(events[dragIdx].dx - DRAG_PX) <= 1, `drag dx=${events[dragIdx].dx}`);
    const lastClick = events[events.length - 1];
    assert.equal(lastClick.type, 'click');
    assert.equal(lastClick.hit, true, 'final click must land on the live element');
    proxy.stop(); await page.close();
  });
});

describe('Q1.3 circuit-breaker state machine (deterministic)', () => {
  test('CLOSED -> OPEN after threshold, HALF_OPEN probe, then CLOSED on success; offsets updated from deviation', async () => {
    const b = new CanvasCircuitBreaker({ failureThreshold: 2, cooldownMs: 50, log });
    const outcomes = ['stale-frame', 'repaint-lag', 'ok'];
    let i = 0;
    b.recordDeviation({ x: 100, y: 100 }, { x: 108, y: 103 });
    const r = await b.execute(async () => {
      const o = outcomes[i++];
      return o === 'ok' ? { ok: true } : { ok: false, reason: o };
    });
    assert.equal(r.ok, true);
    assert.deepEqual(b.history.map((h) => h.state), ['CLOSED', 'CLOSED', 'HALF_OPEN']);
    assert.equal(b.state, 'CLOSED');
    assert.deepEqual(b.gridOffset, { dx: 8, dy: 3 });
  });
});

describe('Q1.3 stress – repeated race chains under repaint lag (4x CPU throttle + skipped repaints)', () => {
  test('6 consecutive chains re-armed on live element shifts; all guarded by the circuit breaker under 4x CPU throttle', async () => {
    const page = await browser.newPage();
    const proxy = await installWsJitterProxy(page, { log: () => {} });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 }); // shared-core CI runner simulation => repaint lag
    await page.goto(`${BASE}/?lag=1`);
    const engine = new PixelEngine(page);
    await engine.waitForLoadingToActive();
    const breaker = new CanvasCircuitBreaker({ failureThreshold: 4, cooldownMs: 300, log });
    const rounds = [];
    for (let i = 0; i < 6; i++) rounds.push(await runRaceChain(page, engine, breaker, { log, armOnShift: true }));
    const failures = breaker.history.filter((h) => !h.ok);
    log(`   rounds ok=${rounds.length}/6, attempts=${breaker.history.length}, recovered failures=${failures.length}`,
      JSON.stringify(failures.map((f) => f.reason)));
    log('   chain fired after pixel change (ms, window 30-100):', rounds.map((r) => Math.round(r.chainStartLag)).join(', '),
      '| chain completed at (ms, under 4x CPU throttle):', rounds.map((r) => Math.round(r.chainEndLag)).join(', '));
    for (const r of rounds) assert.ok(r.chainStartLag >= WINDOW_MIN_MS && r.chainStartLag <= WINDOW_MAX_MS);
    proxy.stop(); await page.close();
  });
});

describe('Q1.4 mismatched server boundary checking (corrupted numeric state injected into the stream)', () => {
  const CORRUPTIONS = { 3: '1e+7', 4: '12345.678' }; // scientific notation, fractional balance
  const corrupt = (msg, i) => {
    if (!CORRUPTIONS[i]) return msg;
    const o = JSON.parse(msg); o.balance = CORRUPTIONS[i]; return JSON.stringify(o);
  };
  const BANNER = { x: 0, y: 440, w: 720, h: 40 };

  async function runScenario(query) {
    const page = await browser.newPage();
    const d = deliveryWaiter();
    const proxy = await installWsJitterProxy(page, { mutate: corrupt, onDeliver: d.onDeliver, log });
    await page.goto(`${BASE}/${query}`);
    const engine = new PixelEngine(page);
    await engine.waitForLoadingToActive();
    await d.waitFor(3);                                        // corrupted "1e+7" delivered
    const banner = await engine.awaitColor('magenta', { region: BANNER, timeoutMs: 600, minPixels: 30 });
    const app = await page.evaluate(() => ({ boundary: window.__appState.boundary, displayedBalance: window.__appState.displayedBalance }));
    proxy.stop(); await page.close();
    const verdict = banner.found ? 'STRUCTURED_EXCEPTION_BOUNDARY' : (app.displayedBalance === 1e7 ? 'SILENT_CLIENT_CORRUPTION' : 'UNKNOWN');
    log(`   [boundary-check] ${query || '/'} -> ${verdict}  banner=${banner.found} app=${JSON.stringify(app)}`);
    return { verdict, banner, app };
  }

  test('frontend WITH boundary: invokes structured exception boundary and quarantines the value', async () => {
    const r = await runScenario('');
    assert.equal(r.verdict, 'STRUCTURED_EXCEPTION_BOUNDARY');
    assert.equal(r.app.boundary.code, 'E_BALANCE_CONTRACT');
    assert.notEqual(r.app.displayedBalance, 1e7, 'corrupted value must never reach the render layer');
  });

  test('frontend WITHOUT boundary (?boundary=off): framework flags silent client-side corruption', async () => {
    const r = await runScenario('?boundary=off');
    assert.equal(r.verdict, 'SILENT_CLIENT_CORRUPTION');
    console.warn('   !!! DEFECT: UI silently accepted balance "1e+7" and rendered 10000000 with no exception boundary');
  });
});
