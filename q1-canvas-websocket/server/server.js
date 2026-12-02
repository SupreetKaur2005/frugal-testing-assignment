// Q1 – Local HTML5 Canvas streaming testbed
// Serves a canvas "live ticker grid" page and broadcasts state ticks over a real ws:// WebSocket.
// Usage: node server/server.js [port]
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = Number(process.argv[2] || process.env.PORT || 4100);
const TICK_MS = 250;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(__dirname, '..', 'public', 'index.html')).pipe(res);
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  res.writeHead(404);
  res.end('not found');
});

const wss = new WebSocketServer({ server, path: '/stream' });

wss.on('connection', (ws) => {
  let seq = 0;
  let price = 1500.0;
  let balanceCents = 1000000; // integer cents – the "contract" the UI expects
  const timer = setInterval(() => {
    seq += 1;
    const delta = Math.round((Math.random() - 0.5) * 400) / 100;
    price = Math.max(1, Math.round((price + delta) * 100) / 100);
    balanceCents += Math.round(delta * 100);
    const tick = {
      type: 'tick',
      seq,
      ts: Date.now(),
      symbol: 'FRGL',
      price,
      direction: delta >= 0 ? 'up' : 'down',
      // balance is serialised as an integer string of cents (server contract)
      balance: String(balanceCents),
      activeCell: { col: seq % 6, row: Math.floor(seq / 6) % 4 },
    };
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(tick));
  }, TICK_MS);
  ws.on('close', () => clearInterval(timer));
});

server.listen(PORT, () => console.log(`[q1-server] canvas testbed on http://localhost:${PORT}  ws://localhost:${PORT}/stream`));
module.exports = server;
