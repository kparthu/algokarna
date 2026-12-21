# Architecture

K.A.R.N.A. clean-room v2 is a local three-tier application:

```
React + Vite UI (frontend/, port 5170)
        | REST /api + WebSocket /api/ws/live
        v
Node.js + Express API (backend/src, port 8000)
        | pg pool / SQL migrations
        v
PostgreSQL database karna_rebuild (127.0.0.1:5433)

External local/remote dependencies:
  - Angel One SmartAPI REST + SmartStream WebSocket
  - Local Ollama at http://127.0.0.1:11434
```

The old Python trading backend, Alembic migrations, Python services, tests and
scripts were deleted. The UI is the only preserved layer.

## Backend layout

| Path | Responsibility |
| --- | --- |
| `src/server.js` | HTTP server, WebSocket attachment, schedulers, graceful shutdown |
| `src/app.js` | Express routes, CORS, session middleware, `/api/ready`, local shutdown |
| `src/config.js` | Environment configuration and safety checks |
| `src/db.js` | PostgreSQL pool, query helpers, transactions, DATE parser fix |
| `src/middleware/auth.js` | Session cookie and CSRF validation |
| `src/routes/*.js` | Thin REST routers with no business logic |
| `src/services/auth.service.js` | Daily IST code login, sessions, cookies |
| `src/services/broker/broker.service.js` | AES-256-GCM credentials, TOTP login, session restore, status |
| `src/services/broker/angel.client.js` | SmartAPI REST client, rate limiters, error mapping |
| `src/services/broker/angel.feed.js` | SmartStream v2 WebSocket, binary SnapQuote parser, reconnect |
| `src/services/market/instrument.service.js` | Instrument master sync, expiry list, contract cache |
| `src/services/market/tick.service.js` | Tick validation, dedupe, live quotes, live candle builder |
| `src/services/market/candle.service.js` | Completed candle storage, backfill, coverage stats |
| `src/services/market/freshness.service.js` | FRESH/DELAYED/STALE/MISSING rules and tick checks |
| `src/services/market/optionchain.service.js` | Option-chain build, PCR, quote refresh, snapshot capture |
| `src/services/market/market.service.js` | Market status, feed start/stop, quote fallback, backfill worker |
| `src/services/analysis/regime.service.js` | NIFTY indicators, regime, direction score, families |
| `src/services/analysis/optionAnalysis.service.js` | Independent CE/PE analysis, affordability, score |
| `src/services/analysis/selection.service.js` | Top candidates, final side, rejection reasons |
| `src/services/analysis/signal.service.js` | Deterministic final decision and explanations |
| `src/services/risk.service.js` | Capital, limits, entry gate, position plan, risk state |
| `src/services/execution/execution.service.js` | Paper/live modes, orders, positions, exits, reconciliation |
| `src/services/agent/agent.service.js` | Scanner snapshot, agent cycle, status for UI |
| `src/services/ai/ollama.service.js` | Grounded explanations and chat using local Ollama |
| `src/services/training.service.js` | Outcome datasets, chronological split, runs, promotion |
| `src/services/backtest.service.js` | Strategy backtests with charges and slippage |
| `src/services/reports.service.js` | Daily/period summaries, CSV, strategy performance |
| `src/services/health.service.js` | Health components, guards, and readiness checklist |
| `src/services/scheduler.service.js` | Feed supervisor, agent cycle, monitor, backfill, startup init |
| `src/services/ws.server.js` | Authenticated `/api/ws/live` status stream |
| `src/lib/*` | Time (IST), crypto, charges, indicators, validation, rate limiter, errors |
| `src/migrations/001_init.sql` | Fresh clean-room schema |
| `src/scripts/*` | DB bootstrap/check, migrate, seed, broker config copy, tray state |

## Module rules

- Routes only parse input and call services.
- Analysis modules are pure functions over stored candles, quotes and config.
- The risk service is the single authority for trade eligibility and sizing.
- Execution is the only module that writes orders/positions; paper and live
  code paths are separate.
- AI modules read engine/database facts; they never write orders or limits.
- No module imports the deleted Python application or the old `karna` database.

## Data flows

### 1. Market data

1. `instrument.service` downloads the Angel One master file
   (`OpenAPIScripMaster.json`), parses `DDMMMYYYY` expiries, converts strike and
   tick size from paise, and stores NIFTY index + option contracts.
2. `scheduler` obtains a broker session and starts the WebSocket feed for the
   current expiry contracts.
3. `angel.feed` parses SmartStream SnapQuote packets and calls `processTick`.
4. `tick.service` validates, removes duplicate ticks, stores ticks in a queued
   batch, updates latest quotes and feeds the 5-minute candle builders.
5. A live bucket becomes a completed candle only if ticks were observed near
   the bucket start and near the bucket end. Otherwise it is stored with
   `is_complete = false` and `quality_status = 'INCOMPLETE'`.
6. HTTP option-chain snapshots and stored candles are persisted in PostgreSQL.

### 2. Decision cycle

`agent.runCycle` refreshes the scanner:

NIFTY completed candles -> `regime.service` -> direction/regime/volatility
CE completed candles + CE quote -> `optionAnalysis.service`
PE completed candles + PE quote -> `optionAnalysis.service`
all -> `signal.service` -> deterministic decision and reasons
-> `risk.service` gate and position plan
-> `execution.service` paper entry or blocked live entry
-> `trade_decisions`, `signals`, `audit_logs`, `system_events`.

### 3. Training and backtesting

- Training uses verified closed paper trades with after-cost outcomes, builds
  chronological train/validation/test splits, applies class-balance checks,
  and requires manual promotion. No future rows are used in features.
- Backtesting loads stored completed candles only, precomputes indicators on
  prefix slices (no look-ahead), simulates entries, stop-loss, target, trailing
  stop, charges and slippage, then stores runs and trades.

### 4. AI explanations

`ollama.service` checks local Ollama availability, selects a configured model,
and builds prompts only from stored engine data (direction, reasons, scanner
candidates, positions). If Ollama is offline, callers get an explicit
unavailable result. AI output never changes the deterministic decision.

## Database

Database: `karna_rebuild` (fresh). Test database: `karna_rebuild_test`.
Migration: `backend/src/migrations/001_init.sql` with 30 tables:

`ai_analyses`, `app_settings`, `audit_logs`, `backtest_runs`, `backtest_trades`,
`broker_credentials`, `broker_sessions`, `candles`, `daily_performance`,
`expiries`, `indicator_snapshots`, `instruments`, `market_regimes`,
`model_versions`, `option_chain_snapshots`, `orders`, `positions`, `risk_limits`,
`risk_state`, `schema_migrations`, `sessions`, `signals`, `system_events`,
`ticks`, `trade_decisions`, `trade_executions`, `trade_journal`,
`training_datasets`, `training_runs`, `users`.

No old tables or records are imported. The only copied legacy configuration is
the Angel One broker credential, via `src/scripts/import-broker-config.js`,
which decrypts the old vault format and re-encrypts with the new key. It copies
no trades, orders, positions, candles, signals or accounts.

## Startup, shutdown and recovery

- `scripts/start-backend.ps1` checks the DB, runs migrate and seed, then starts
  the Node server. `scripts/start-all.ps1` launches backend, frontend and browser.
- `scripts/tray_controller.pyw` is a windowless Python tray launcher. It now
  uses Node for DB config reading, DB probe, migrate, seed, backend process and
  paper/live position safety checks.
- On backend shutdown, pending ticks are flushed and the pool closes.
- On restart, `reconcilePositions` restores open positions from PostgreSQL and
  resumes monitoring. Broker sessions are restored from `broker_sessions`.
- The feed supervisor reconnects the WebSocket with exponential backoff.
- The tray refuses to stop/restart while Live positions are open and asks for
  confirmation when Paper positions are open.

## Frontend preservation

The following presentation layer is unchanged in design: all stylesheets
(`styles.css`, `console.css`, `menu.css`, `market.css`, `broker.css`,
`readability.css`, `typography.css`, `AgentTraining.css`, `OptionScanner.css`,
`Contracts.css`), branding/images (`frontend/public/branding/*`) and sprites
(`frontend/public/sprites/*`), navigation (`nav.js`, `CommandShell`,
`ContextNav`), login and all page components. API integration uses the new
backends through `frontend/src/api.js` and `/api/ws/live`. Only copy in the
System Health build-scope panel was updated to describe the clean-room v2
backend.
