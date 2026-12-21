# API Reference

Base URL: `http://127.0.0.1:8000` (Vite proxies `/api` from port 5170).
All JSON responses are UTF-8. Errors use `{ "detail": "..." }` with an HTTP
status code (400, 401, 403, 404, 409, 422, 429, 500, 503).

## Authentication

1. `POST /api/auth/login` with `{ "code": "DDMMYYYY" }` (IST date, for example
   `16122026`). Sets cookies `karna_session` (HttpOnly) and `karna_csrf`.
   Response includes `authenticated`, `user`, `csrf_token`, `expires_at`,
   `auth_method`.
2. Send the session cookie on every request.
3. State-changing requests (`POST`, `PUT`, `DELETE`) also require the header
   `X-CSRF-Token: <csrf_token>`.
4. `GET /api/auth/session` returns the current session.
5. `POST /api/auth/logout` revokes the session and clears cookies.

Example:

```bash
curl -c cookies.txt -H "Content-Type: application/json" \
  -d '{"code":"16122026"}' http://127.0.0.1:8000/api/auth/login
curl -b cookies.txt http://127.0.0.1:8000/api/auth/session
```

The API applies login throttling and a 12-hour session by default.

## Public and local endpoints

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/ready` | DB readiness probe, 200/503 |
| GET | `/api/health` | Simple health and version |
| GET | `/api/public/config` | Non-secret UI config (mode, live flag, build stage) |
| POST | `/api/local/shutdown` | Tray only; requires loopback + `X-Karna-Local-Token` |
| WS | `/api/ws/live` | Session cookie required; pushes agent status every 2.5 s |

## Auth, broker, market

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/broker/credentials` | Save encrypted credentials (POST/PUT) |
| PUT | `/api/broker/credentials` | Update credentials |
| GET | `/api/broker/status` | Connection and session state |
| GET | `/api/broker/diagnostics` | Limiter stats, feed and broker detail |
| POST | `/api/broker/test` | Test login without keeping session active |
| POST | `/api/broker/connect` | Connect and verify session |
| POST | `/api/broker/session/refresh` | Refresh existing session |
| POST | `/api/broker/session/logout` | Log out broker session |
| GET | `/api/market/status` | Session, feed, expiry, spot freshness, counts |
| GET | `/api/market/instruments` | Instrument summary |
| POST | `/api/market/instruments/sync` | Download and store Angel master |
| GET | `/api/market/contracts` | Option contracts (optional `expiry`) |
| GET | `/api/market/contracts/report` | Contracts with quote and candle coverage |
| POST | `/api/market/contracts/report/refresh` | Force REST quote refresh |
| GET | `/api/market/option-chain` | Stored chain; `?live=true` refreshes quotes |
| POST | `/api/market/option-chain/capture` | Capture snapshot to DB |
| GET | `/api/market/option-chain/quote?instrument_token=` | Latest quote + freshness |
| GET | `/api/market/candles` | Stored completed candles (interval, token) |
| GET | `/api/market/candles/contracts` | Contracts with stored candle counts |
| POST | `/api/market/candles/fetch` | Historical fetch (token, interval, days) |
| POST | `/api/market/feed/start` | Start SmartStream feed |
| POST | `/api/market/feed/stop` | Stop feed |

## Agent and dashboard

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/agent/status` | Mode, capital, risk, market, scanner, positions, activity |
| GET | `/api/agent/scanner` | Latest scanner snapshot |
| GET | `/api/agent/config` | Agent config and risk limits |
| PUT | `/api/agent/config` | Update capital, max trades/day, enabled pause |
| POST | `/api/agent/mode` | Switch paper/live; live requires phrase `LIVE TRADE` |
| POST | `/api/agent/decide` | Run analysis cycle without execution |
| POST | `/api/agent/cycle` | Run full cycle (paper execution allowed) |
| GET | `/api/agent/decisions` | Recent trade decisions |
| GET | `/api/agent/activity` | Recent system events |
| POST | `/api/agent/positions/:id/exit` | Close an open position |
| GET | `/api/dashboard/summary` | Account, risk and session summary |
| GET | `/api/dashboard/readiness` | Operational checklist and diagnostics |

## Risk, paper, live, journal

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/risk/limits` | Effective capital-based limits |
| PUT | `/api/risk/limits` | Update risk profile/capital |
| GET | `/api/risk/exposure` | Exposure and open positions |
| POST | `/api/risk/halt` | Set or clear risk halt |
| GET | `/api/paper/summary` | Paper account, positions, state |
| GET | `/api/paper/ledger` | Paper ledger metadata |
| POST | `/api/paper/ledger/deposits` | Add paper capital |
| POST | `/api/paper/ledger/withdrawals` | Remove paper capital |
| GET | `/api/paper/positions` | Open paper positions |
| GET | `/api/paper/orders` | Paper orders |
| POST | `/api/paper/orders` | Manual paper order (validated by deterministic rules) |
| POST | `/api/paper/positions/:id/close` | Close paper position |
| GET | `/api/live/status` | Mode, arming, broker state, live positions |
| POST | `/api/live/arm` | Arm live mode with confirmation phrase |
| POST | `/api/live/disarm` | Disarm live mode |
| GET | `/api/live/orders` | Live orders |
| GET | `/api/live/positions` | Live positions |
| POST | `/api/live/order` | Disabled (403); only the deterministic agent may send live orders |
| POST | `/api/live/sync/orders` | Verification note hook |
| POST | `/api/live/sync/positions` | Live position list hook |
| GET | `/api/journal` | Trade journal (`mode`, `outcome`) |
| GET | `/api/journal/stats` | Journal statistics |

## Reports, backtest, strategies, learning, AI

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/reports/summary` | Period summary (`period`, `mode`) |
| GET | `/api/reports/export.csv` | CSV export |
| GET | `/api/backtest/runs` | Stored backtest runs |
| POST | `/api/backtest/run` | Run deterministic backtest |
| GET | `/api/strategies` | Built-in strategies |
| GET | `/api/strategies/:id` | Strategy detail |
| POST | `/api/strategies/:id/validate` | Validate built-in strategy |
| GET | `/api/learning/models` | Outcome model metadata |
| GET | `/api/learning/readiness` | Training data readiness |
| GET | `/api/learning/runs` | Training runs |
| POST | `/api/learning/runs` | Evaluate model version |
| POST | `/api/learning/train` | Train outcome model |
| GET | `/api/learning/versions` | Model versions |
| POST | `/api/learning/versions/:id/promote` | Manually promote a validated version |
| GET | `/api/learning/predictions` | Recent predictions |
| GET | `/api/intelligence/context` | Signal and latest AI analysis |
| GET | `/api/intelligence/decisions` | Recent decisions |
| POST | `/api/intelligence/decide` | Analysis plus grounded explanation |
| POST | `/api/chat/messages` | Grounded local Ollama chat |
| GET | `/api/transcripts` | Placeholder (empty) |

## System

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/system/health` | Component health with honest probe states |
| GET | `/api/system/guards` | Safety guards status |
| GET | `/api/system/scheduler` | Scheduler/session status |
| GET | `/api/system/ai` | Local Ollama models and resolved model |
| PUT | `/api/system/ai/preference` | Set preferred local AI model |
| GET | `/api/system/ai/analyses` | Recent stored AI analyses |
| POST | `/api/system/ai/explain` | Grounded explanation of decision/context |
| GET | `/api/system/ping` | DB ping and version |

## WebSocket

Connect to `ws://127.0.0.1:8000/api/ws/live` (or through the Vite proxy at
`ws://127.0.0.1:5170/api/ws/live`) with the `karna_session` cookie. The server
sends the same object as `GET /api/agent/status` immediately and every 2.5 s.
Unauthenticated upgrades receive 401 and are closed.

## CSRF example

```bash
CSRF=$(curl -s -c cookies.txt -H "Content-Type: application/json" \
  -d '{"code":"16122026"}' http://127.0.0.1:8000/api/auth/login \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).csrf_token))")
curl -b cookies.txt -H "X-CSRF-Token: $CSRF" -H "Content-Type: application/json" \
  -d '{"capital":6500}' http://127.0.0.1:8000/api/risk/limits
```
