# Q2 – Cryptographic Replay Testing, Stateful Nonces & Hash-Chain API Chaining

Restful-Booker has no nonces, HMAC headers or replay protection, so (as the brief allows) this folder ships its own **local mock gateway** written in plain Node.js (no dependencies).

## Run
```bash
npm run test:q2       # starts a SECURE gateway (:4200) and a VULNERABLE one (:4201) in-process
# optional, to poke manually:
npm run server            # secure
npm run server:vulnerable # replay protection disabled
```

## Protocol
| Step | Request | What the client does |
|---|---|---|
| 1 | `POST /transactions` → `201` | Reads the id from the **`X-Transaction-Id` response header**, then stores `X-Frugal-Challenge`, `X-Frugal-Server-Ts` (µs) and `X-Frugal-Salt-Seq` |
| 2 | `PUT /transactions/:id` | Sends `X-Frugal-Timestamp` = local µs clock and `X-Frugal-Mac` = `HMAC-SHA512(secret, rawBody + "|" + timestampUs + "|" + salt)`, where `salt = challenge.serverTs.saltSeq` |
| 3 | Same packet again | Sent immediately after the PUT completes (measured gap ≈ 0.1–0.3 ms, asserted ≤ 150 ms): same body, timestamp and MAC |
| 4 | Assertion | Expects `409 REPLAY_DETECTED` (or 422). A `2xx` throws `HighRiskDataMutationAlert`, which logs a red `[ALERT][SEVERITY=CRITICAL]` line |

Server defences: constant-time MAC comparison, ±30 s timestamp window, a replay cache of consumed MACs, single-use challenges that rotate as a forward hash chain (`sha256(prevChallenge + mac)`), and a version counter so the test can prove the replay did not mutate state.

## Tests (5)
1. Full chain on the secure gateway: replay → 409, state version stays at 2
2. Hash chain: the next PUT works only with the rotated challenge; a forged packet using the old one is refused
3. Body tampered after signing → 401 `INVALID_MAC`
4. Timestamp skewed by 60 s → 401 `STALE_TIMESTAMP`
5. Vulnerable gateway accepts the replay (200) → the framework raises the high-risk alert
