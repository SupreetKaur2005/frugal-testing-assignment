// Network-layer WebSocket interception using Playwright's page.routeWebSocket (MITM between page and real server).
// - Every server->page message is delayed by 1000ms * Fibonacci(step), capped at 8000ms.
// - An optional `mutate(msg, index)` hook can rewrite payloads in flight (used for corrupted-state injection).

const BASE_MS = 1000;
const CAP_MS = 8000;

function* fibonacci() {
  let a = 1, b = 1;
  while (true) { yield a; [a, b] = [b, a + b]; }
}

function createJitterModel({ baseMs = BASE_MS, capMs = CAP_MS } = {}) {
  const fib = fibonacci();
  let step = 0;
  return {
    next() {
      step += 1;
      const f = fib.next().value;
      return { step, fib: f, delayMs: Math.min(baseMs * f, capMs) };
    },
  };
}

/**
 * @param {import('playwright').Page} page
 * @param {{ urlPattern?: string|RegExp, mutate?: (msg: string, index: number) => string, onDeliver?: (entry: object) => void, log?: (...a:any[]) => void }} opts
 */
async function installWsJitterProxy(page, { urlPattern = /\/stream$/, mutate, onDeliver = () => {}, log = () => {} } = {}) {
  const model = createJitterModel();
  let stopped = false;
  const schedule = []; // { index, step, fib, delayMs, receivedAt, deliveredAt, mutated }

  await page.routeWebSocket(urlPattern, (wsRoute) => {
    const server = wsRoute.connectToServer();
    let index = 0, closed = false;

    // page -> server: pass straight through
    wsRoute.onMessage((m) => server.send(m));

    // server -> page: jitter + optional corruption
    server.onMessage((message) => {
      if (stopped) return;
      index += 1;
      const i = index;
      const { step, fib, delayMs } = model.next();
      const entry = { index: i, step, fib, delayMs, receivedAt: Date.now(), deliveredAt: null, mutated: false };
      schedule.push(entry);

      let out = typeof message === 'string' ? message : message.toString();
      if (mutate) {
        const mutatedMsg = mutate(out, i);
        if (mutatedMsg !== out) { entry.mutated = true; out = mutatedMsg; }
      }
      setTimeout(() => {
        if (closed || stopped) return;
        entry.deliveredAt = Date.now();
        try { wsRoute.send(out); } catch { return; /* page closed */ }
        if (i <= 7 || entry.mutated) log(`[ws-jitter] msg#${i} fib=${fib} delay=${delayMs}ms${entry.mutated ? ' (CORRUPTED)' : ''}`);
        onDeliver(entry);
      }, delayMs);
    });

    wsRoute.onClose(() => { closed = true; server.close(); });
    server.onClose(() => { closed = true; wsRoute.close(); });
  });

  return { schedule, BASE_MS, CAP_MS, stop: () => { stopped = true; } };
}

module.exports = { installWsJitterProxy, createJitterModel, BASE_MS, CAP_MS };
