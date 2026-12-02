// Q2 – Local secure mock payment gateway (zero dependencies, Node >= 20)
// Exposes: challenge nonces, server timestamps, HMAC-SHA512 request signing (X-Frugal-Mac) and replay protection.
//
//   POST /transactions          -> 201, X-Transaction-Id header + challenge material
//   PUT  /transactions/:id      -> requires X-Frugal-Challenge, X-Frugal-Timestamp (µs), X-Frugal-Mac
//   GET  /transactions/:id      -> current state (for assertions)
//
// MAC = HMAC-SHA512(secret, rawBody + "|" + clientTimestampUs + "|" + salt)
// salt = challenge + "." + serverTimestampUs + "." + saltSeq     (all issued by the server on the previous step)
//
// Run:  node server/mockGateway.js [--port 4200] [--vulnerable]
const http = require('http');
const crypto = require('crypto');

const SECRET = process.env.FRUGAL_HMAC_SECRET || 'frugal-dev-shared-secret';
const MAX_SKEW_US = 30_000_000n; // ±30 s
const REPLAY_TTL_MS = 5 * 60 * 1000;

const nowUs = () => BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1000));
const newChallenge = () => crypto.randomBytes(24).toString('hex');

function computeMac(rawBody, timestampUs, salt, secret = SECRET) {
  return crypto.createHmac('sha512', secret).update(`${rawBody}|${timestampUs}|${salt}`).digest('hex');
}

function createGateway({ vulnerable = false, log = console.log } = {}) {
  const txns = new Map();        // id -> { state, challenge, serverTsUs, saltSeq, version }
  const seenMacs = new Map();    // mac -> firstSeenAt (replay cache)

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const challengeHeaders = (t) => ({
    'x-frugal-challenge': t.challenge,
    'x-frugal-server-ts': String(t.serverTsUs),
    'x-frugal-salt-seq': String(t.saltSeq),
  });

  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://local');
      const m = url.pathname.match(/^\/transactions(?:\/([\w-]+))?$/);
      if (!m) return send(res, 404, { error: 'NOT_FOUND' });
      const id = m[1];

      // ---- POST: create transaction wrapper ----
      if (req.method === 'POST' && !id) {
        let body; try { body = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'BAD_JSON' }); }
        const txId = `txn_${crypto.randomUUID()}`;
        const t = { state: { ...body, status: 'PENDING' }, challenge: newChallenge(), serverTsUs: nowUs(), saltSeq: 1, version: 1 };
        txns.set(txId, t);
        return send(res, 201, { status: 'CREATED', challenge: t.challenge, serverTimestampUs: String(t.serverTsUs), saltSeq: t.saltSeq },
          { 'x-transaction-id': txId, location: `/transactions/${txId}`, ...challengeHeaders(t) });
      }

      const t = id && txns.get(id);
      if (!t) return send(res, 404, { error: 'UNKNOWN_TRANSACTION' });

      if (req.method === 'GET') return send(res, 200, { id, version: t.version, state: t.state });

      // ---- PUT: signed, nonce-bound mutation ----
      if (req.method === 'PUT') {
        const challenge = req.headers['x-frugal-challenge'];
        const tsHeader = req.headers['x-frugal-timestamp'];
        const mac = String(req.headers['x-frugal-mac'] || '');
        if (!challenge || !tsHeader || !mac) return send(res, 400, { error: 'MISSING_SECURITY_HEADERS' });

        let clientTs; try { clientTs = BigInt(tsHeader); } catch { return send(res, 400, { error: 'BAD_TIMESTAMP' }); }
        const skew = nowUs() - clientTs;
        if (skew > MAX_SKEW_US || skew < -MAX_SKEW_US) return send(res, 401, { error: 'STALE_TIMESTAMP', skewUs: String(skew) });

        // MAC is verified against the salt material that was issued together with the presented challenge.
        // (the previous challenge's material is kept so a byte-identical replay still verifies and reaches the replay check)
        const issued = t.lastIssued && t.lastIssued.challenge === challenge ? t.lastIssued : t;
        const salt = `${challenge}.${issued.serverTsUs}.${issued.saltSeq}`;
        const expected = computeMac(raw, tsHeader, salt);
        const ok = mac.length === expected.length && crypto.timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(expected, 'hex'));
        if (!ok) return send(res, 401, { error: 'INVALID_MAC' });

        if (!vulnerable) {
          // Replay boundary 1: identical signed packet already processed
          const firstSeen = seenMacs.get(mac);
          if (firstSeen && Date.now() - firstSeen < REPLAY_TTL_MS) {
            log(`[gateway] REPLAY blocked for ${id} (mac ${mac.slice(0, 16)}…, first seen ${Date.now() - firstSeen} ms ago)`);
            return send(res, 409, { error: 'REPLAY_DETECTED', detail: 'X-Frugal-Mac already consumed', id });
          }
          // Replay boundary 2: challenge nonce is single-use
          if (challenge !== t.challenge) return send(res, 409, { error: 'NONCE_ALREADY_CONSUMED', id });
        }

        let body; try { body = JSON.parse(raw); } catch { return send(res, 400, { error: 'BAD_JSON' }); }
        seenMacs.set(mac, Date.now());
        t.state = { ...t.state, ...body };
        t.version += 1;
        // rotate challenge (forward-only hash chain of nonces)
        t.lastIssued = { challenge: t.challenge, serverTsUs: t.serverTsUs, saltSeq: t.saltSeq };
        t.challenge = crypto.createHash('sha256').update(t.challenge + mac).digest('hex').slice(0, 48);
        t.serverTsUs = nowUs();
        t.saltSeq += 1;
        return send(res, 200, { status: 'UPDATED', id, version: t.version }, challengeHeaders(t));
      }
      return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    });
  });
  return server;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const port = Number(args[args.indexOf('--port') + 1]) || 4200;
  const vulnerable = args.includes('--vulnerable');
  createGateway({ vulnerable }).listen(port, () =>
    console.log(`[gateway] ${vulnerable ? 'VULNERABLE (no replay protection)' : 'SECURE'} mock on http://localhost:${port}`));
}

module.exports = { createGateway, computeMac, nowUs, SECRET };
