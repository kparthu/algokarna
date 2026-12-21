# Test Results

Run date: 2026-12-16 (Asia/Kolkata).

## Automated backend tests

Command:

```bash
cd backend
npm test
```

Result after the final changes:

```
# tests 45
# pass 45
# fail 0
# cancelled 0
# skipped 0
```

Duration: about 30 seconds. Runner: Node.js built-in test runner (`node --test`).

Test files and focus:

- `direction.test.js`: 20 required scenario cases 1-4, directional divergence
  table, insufficient history, 40-candle option gate, freshness pairings,
  spread, capital, premium score, directional relationship.
- `riskBacktest.test.js`: risk gate, position plan, charges, affordability,
  backtest metrics, chronological split without leakage, trade persistence.
- `indicators.test.js`: SMA/EMA, RSI, Supertrend, MACD/ATR/ADX/VWAP, lookback.
- `marketData.test.js`: SnapQuote binary parsing, freshness classes, invalid
  candles/ticks, duplicate ticks, rate-limit cooldown, scenario 7 disconnect
  stale-quote gate.
- `optionAnalysis.test.js`: option technical score and rejection logic.
- `execution.test.js`: broker order status mapping, live disabled guards,
  Ollama offline, PostgreSQL failure, API error shape, expiry date handling.
- `integration.test.js`: API routes with deterministic fixtures, auth daily
  code rotation, expiry selection, backtest reproducibility, training
  readiness, live mode config guard, paper entry/duplicate/close, daily loss
  and consecutive-loss blocks.

## Frontend build

Command:

```bash
cd frontend
npm run build
```

Result: success. Vite built the production bundle to `frontend/dist/`.

## Live local verification (2026-12-16, about 11:11-11:19 IST)

| Check | Result |
| --- | --- |
| Backend `/api/ready` | 200 |
| Frontend preview `GET /` on 5170 | 200 |
| Vite proxy `GET /api/public/config` | 200 |
| Login with daily code `16122026` | 200, session cookie + CSRF returned |
| `/api/system/health` | API and PostgreSQL online; Ollama online (1 model) |
| `/api/broker/status` | Configured, session connected |
| `/api/market/status` | Session OPEN, feed LIVE, 236 option tokens, expiry 2026-12-22, spot FRESH |
| Instruments | 1887 NIFTY rows, 18 expiries, current 2026-12-22 |
| `/api/dashboard/readiness` | Overall BLOCKED. Broker, WebSocket, live quote, affordability and risk PASS. NIFTY candles 1/40 and option candles 0/118 CE + 0/118 PE FAIL. Final eligibility BLOCKED with exact reason. |
| `/api/agent/status` | Agent RUNNING, mode paper, capital 6500, exact NO_TRADE reasons for NIFTY, CE and PE |
| Paper execution risk limits | Max 1 trade/day, max 2 consecutive losses, stop 20%, target 40%, trailing 15% after 20% activation |
| `/api/learning/readiness` | COLLECTING, needs 80 labeled trades with 10 per class |
| `/api/backtest/runs`, `/api/journal`, `/api/reports/summary` | 200, honest empty results (no closed trades yet) |
| Live candle completeness | 237 complete 5-minute candles for a fully observed bucket; partial bucket stored with `is_complete=false` |

## Failures found and corrected during rebuild

- NIFTY/option expiry displayed one day early in IST because PostgreSQL DATE
  values were converted through JS Date. Fixed with a DATE type parser that
  keeps `YYYY-MM-DD` strings.
- Initial instrument master URL was wrong (404 and an HTML page). Corrected to
  `OpenAPIScripMaster.json` and added parsing for `DDMMMYYYY` expiry and paise
  strike/tick values.
- Live candles created mid-bucket were marked complete. Added a completeness
  rule (ticks near bucket start and end); partial candles are stored as
  INCOMPLETE and deleted the earlier bad partial rows.
- Quote REST fallback caused rate limiter cooldown noise. Fallback now runs
  only when WebSocket is down and is throttled.
- Angel historical API returned HTTP 200 HTML "Request Rejected". Added WAF
  detection, an explicit error message and a 5-minute cooldown. This remains
  an external limitation (see `rebuild-report.md`).
- Unhandled promise rejection when broker credentials were absent was fixed
  by checking credentials before broker connect in `ensureSession`.
- Tray trade-state check still pointed to a deleted Python script. Replaced
  with `backend/src/scripts/tray-state.js`.

## Known test limitation

The test suite uses deterministic fixtures and does not place real broker
orders. Live broker order placement and live fill reconciliation were not
executed in this environment; live mode is disabled by default.
