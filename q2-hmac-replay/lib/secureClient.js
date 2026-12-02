// Stateful client for the hash-chained, nonce-protected gateway.
// Keeps transaction state across steps: id, challenge, server timestamp, salt sequence. Nothing is hardcoded.
const crypto = require('crypto');

const SECRET = process.env.FRUGAL_HMAC_SECRET || 'frugal-dev-shared-secret';

/** Local microsecond timestamp (wall clock in µs, sub-ms precision from the monotonic clock). */
const localMicros = () => BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1000)).toString();

function hmacSha512(rawBody, timestampUs, salt, secret = SECRET) {
  return crypto.createHmac('sha512', secret).update(`${rawBody}|${timestampUs}|${salt}`).digest('hex');
}

class HighRiskDataMutationAlert extends Error {
  constructor(details) {
    super(`HIGH-RISK DATA-MUTATION VULNERABILITY: replayed packet accepted with HTTP ${details.replayStatus}`);
    this.name = 'HighRiskDataMutationAlert';
    this.details = details;
  }
}

class SecureTxnClient {
  constructor(baseUrl, { log = console.log } = {}) {
    this.baseUrl = baseUrl;
    this.log = log;
    this.ctx = null; // { id, challenge, serverTsUs, saltSeq }
  }

  _absorbChallenge(res) {
    this.ctx.challenge = res.headers.get('x-frugal-challenge');
    this.ctx.serverTsUs = res.headers.get('x-frugal-server-ts');
    this.ctx.saltSeq = res.headers.get('x-frugal-salt-seq');
  }

  /** Step 1: POST, extract the transaction id from the RESPONSE HEADER plus the challenge material. */
  async create(payload) {
    const res = await fetch(`${this.baseUrl}/transactions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    if (res.status !== 201) throw new Error(`create failed: ${res.status}`);
    const id = res.headers.get('x-transaction-id');
    if (!id) throw new Error('X-Transaction-Id header missing');
    this.ctx = { id };
    this._absorbChallenge(res);
    await res.json();
    this.log(`[client] POST 201 id=${id} challenge=${this.ctx.challenge.slice(0, 12)}… serverTs=${this.ctx.serverTsUs} seq=${this.ctx.saltSeq}`);
    return this.ctx;
  }

  /** Step 2: build a signed PUT packet (raw body + µs timestamp + salt -> HMAC-SHA512). */
  buildSignedPut(update) {
    const rawBody = JSON.stringify(update);
    const timestampUs = localMicros();
    const salt = `${this.ctx.challenge}.${this.ctx.serverTsUs}.${this.ctx.saltSeq}`;
    const mac = hmacSha512(rawBody, timestampUs, salt);
    return {
      url: `${this.baseUrl}/transactions/${this.ctx.id}`,
      init: {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'x-frugal-challenge': this.ctx.challenge,
          'x-frugal-timestamp': timestampUs,
          'x-frugal-mac': mac,
        },
        body: rawBody,
      },
    };
  }

  async send(packet) {
    const res = await fetch(packet.url, packet.init);
    const body = await res.json();
    return { status: res.status, body, res };
  }

  /**
   * Steps 2–4: signed PUT, then resend the byte-identical packet within 150 ms of the PUT completing.
   * Throws HighRiskDataMutationAlert if the replay is accepted (2xx).
   */
  async updateThenReplay(update, { replayWindowMs = 150 } = {}) {
    const packet = this.buildSignedPut(update);
    const first = await this.send(packet);
    const putDoneAt = performance.now();
    if (first.status === 200) this._absorbChallenge(first.res);
    this.log(`[client] PUT ${first.status} ${JSON.stringify(first.body)}  X-Frugal-Mac=${packet.init.headers['x-frugal-mac'].slice(0, 24)}…`);

    // replay: exact same object (same raw body, timestamp and MAC). Fired immediately => well inside 150 ms.
    const replayStartedAt = performance.now();
    const replay = await this.send(packet);
    const gapMs = replayStartedAt - putDoneAt;
    this.log(`[client] REPLAY sent ${gapMs.toFixed(2)} ms after PUT completion -> ${replay.status} ${JSON.stringify(replay.body)}`);

    const result = { putStatus: first.status, replayStatus: replay.status, replayBody: replay.body, gapMs, packet };
    if (gapMs > replayWindowMs) throw new Error(`replay fired outside window: ${gapMs} ms`);
    if (replay.status >= 200 && replay.status < 300) {
      const alert = new HighRiskDataMutationAlert(result);
      this.log(`\x1b[41m\x1b[97m [ALERT][SEVERITY=CRITICAL] ${alert.message} | txn=${this.ctx.id} | gap=${gapMs.toFixed(2)}ms \x1b[0m`);
      throw alert;
    }
    return result;
  }
}

module.exports = { SecureTxnClient, HighRiskDataMutationAlert, hmacSha512, localMicros };
