// Custom circuit-breaker macro around the canvas interaction layer.
// CLOSED  -> actions flow; each failure is classified (stale-frame / coordinate-drift / repaint-lag / window-miss)
//            and the grid offsets are re-derived from fresh pixels before the next attempt.
// OPEN    -> after `failureThreshold` consecutive failures, calls are rejected fast (CircuitOpenError).
// HALF_OPEN -> after `cooldownMs`, one probe is allowed; success closes the circuit, failure re-opens it.

class CircuitOpenError extends Error {
  constructor(msg, history) { super(msg); this.name = 'CircuitOpenError'; this.history = history; }
}

class CanvasCircuitBreaker {
  constructor({ failureThreshold = 4, cooldownMs = 500, log = () => {} } = {}) {
    this.failureThreshold = failureThreshold;
    this.cooldownMs = cooldownMs;
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.openedAt = 0;
    this.gridOffset = { dx: 0, dy: 0 }; // dynamically corrected target-grid offset
    this.history = [];
    this.log = log;
  }

  _canPass() {
    if (this.state === 'OPEN') {
      if (Date.now() - this.openedAt >= this.cooldownMs) { this.state = 'HALF_OPEN'; this.log('[circuit] HALF_OPEN probe'); return true; }
      return false;
    }
    return true;
  }

  /** Update offsets from the deviation between where we expected the element and where pixels say it is now. */
  recordDeviation(expected, actual) {
    if (!expected || !actual) return;
    this.gridOffset = { dx: actual.x - expected.x, dy: actual.y - expected.y };
  }

  /**
   * Execute `attemptFn(ctx)` under breaker control. attemptFn must return { ok, reason, ... }.
   * `maxAttempts` bounds the total retries while CLOSED / HALF_OPEN.
   */
  async execute(attemptFn, { maxAttempts = 8 } = {}) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!this._canPass()) {
        // wait out the cooldown via a computed deadline (not a fixed sleep)
        const remaining = this.cooldownMs - (Date.now() - this.openedAt);
        await new Promise((r) => setTimeout(r, Math.max(0, remaining)));
        if (!this._canPass()) continue;
      }
      const result = await attemptFn({ attempt, gridOffset: { ...this.gridOffset }, breakerState: this.state });
      this.history.push({ attempt, state: this.state, ...result });
      if (result.ok) {
        this.log(`[circuit] attempt ${attempt} OK (${this.state}) -> CLOSED`);
        this.state = 'CLOSED'; this.consecutiveFailures = 0;
        return result;
      }
      this.consecutiveFailures++;
      this.log(`[circuit] attempt ${attempt} FAILED reason=${result.reason} offset=(${this.gridOffset.dx.toFixed(1)},${this.gridOffset.dy.toFixed(1)})`);
      if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
        this.state = 'OPEN'; this.openedAt = Date.now();
        this.log(`[circuit] OPEN after ${this.consecutiveFailures} consecutive failures`);
      }
    }
    throw new CircuitOpenError(`interaction failed after ${maxAttempts} attempts`, this.history);
  }
}

module.exports = { CanvasCircuitBreaker, CircuitOpenError };
