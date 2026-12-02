// Q2 – Cryptographic Replay Testing, Stateful Nonces & Hash-Chain API Chaining
// Run: npm run test:q2   (spins up a SECURE gateway on 4200 and a deliberately VULNERABLE one on 4201)
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createGateway } = require('../server/mockGateway');
const { SecureTxnClient, HighRiskDataMutationAlert, hmacSha512, localMicros } = require('../lib/secureClient');

const log = (...a) => console.log(...a);
let secure, vulnerable;
const SECURE_URL = 'http://localhost:4200';
const VULN_URL = 'http://localhost:4201';

before(async () => {
  secure = createGateway({ log });
  vulnerable = createGateway({ vulnerable: true, log });
  await Promise.all([new Promise((r) => secure.listen(4200, r)), new Promise((r) => vulnerable.listen(4201, r))]);
});
after(() => { secure.close(); vulnerable.close(); });

describe('Secure gateway (replay protection ON)', () => {
  test('POST -> header id -> signed PUT (HMAC-SHA512) -> replay within 150 ms is rejected with 409', async () => {
    const c = new SecureTxnClient(SECURE_URL, { log });
    const ctx = await c.create({ amount: 2500, currency: 'INR', payee: 'acct_frugal_01' });
    assert.match(ctx.id, /^txn_[0-9a-f-]{36}$/);
    assert.match(ctx.challenge, /^[0-9a-f]{48}$/);

    const r = await c.updateThenReplay({ amount: 2750, memo: 'adjusted' });
    assert.equal(r.putStatus, 200);
    assert.ok([409, 422].includes(r.replayStatus), `expected 409/422, got ${r.replayStatus}`);
    assert.equal(r.replayBody.error, 'REPLAY_DETECTED');
    assert.ok(r.gapMs <= 150, `replay gap ${r.gapMs}ms`);
    assert.equal(r.packet.init.headers['x-frugal-mac'].length, 128); // 512-bit hex

    const state = await (await fetch(`${SECURE_URL}/transactions/${ctx.id}`)).json();
    assert.equal(state.version, 2, 'replay must not mutate state a second time');
  });

  test('hash-chain continues: next PUT must use the rotated challenge; the old challenge is refused', async () => {
    const c = new SecureTxnClient(SECURE_URL, { log });
    await c.create({ amount: 100, currency: 'INR' });
    const oldChallenge = c.ctx.challenge;
    await c.updateThenReplay({ amount: 110 });
    assert.notEqual(c.ctx.challenge, oldChallenge, 'server must rotate the nonce');
    const next = await c.send(c.buildSignedPut({ amount: 120 }));
    assert.equal(next.status, 200);

    // forge a fresh packet re-using the consumed challenge material -> rejected
    const raw = JSON.stringify({ amount: 999 });
    const ts = localMicros();
    const mac = hmacSha512(raw, ts, `${oldChallenge}.0.1`);
    const forged = await fetch(`${SECURE_URL}/transactions/${c.ctx.id}`, {
      method: 'PUT', body: raw,
      headers: { 'content-type': 'application/json', 'x-frugal-challenge': oldChallenge, 'x-frugal-timestamp': ts, 'x-frugal-mac': mac },
    });
    assert.ok([401, 409].includes(forged.status));
  });

  test('tampered body with a valid-looking MAC -> 401 INVALID_MAC', async () => {
    const c = new SecureTxnClient(SECURE_URL, { log });
    await c.create({ amount: 10 });
    const p = c.buildSignedPut({ amount: 11 });
    p.init.body = JSON.stringify({ amount: 1_000_000 }); // body changed after signing
    const r = await c.send(p);
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'INVALID_MAC');
  });

  test('stale timestamp (> 30 s skew) -> 401 STALE_TIMESTAMP', async () => {
    const c = new SecureTxnClient(SECURE_URL, { log });
    await c.create({ amount: 10 });
    const p = c.buildSignedPut({ amount: 12 });
    p.init.headers['x-frugal-timestamp'] = String(BigInt(p.init.headers['x-frugal-timestamp']) - 60_000_000n);
    const r = await c.send(p);
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'STALE_TIMESTAMP');
  });
});

describe('Vulnerable gateway (replay protection OFF) – framework must raise the alert', () => {
  test('replayed packet accepted with 200 -> HighRiskDataMutationAlert thrown into the logs', async () => {
    const c = new SecureTxnClient(VULN_URL, { log });
    await c.create({ amount: 5000, currency: 'INR' });
    await assert.rejects(() => c.updateThenReplay({ amount: 5100 }), (err) => {
      assert.ok(err instanceof HighRiskDataMutationAlert);
      assert.equal(err.details.replayStatus, 200);
      return true;
    });
  });
});
