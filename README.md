# K.A.R.N.A. - Clean-Room v2

K.A.R.N.A. is a local-first autonomous NIFTY options **buyer** application.
This version is a complete clean-room rebuild: the old Python/FastAPI trading
backend was removed and replaced by a new Node.js + Express backend, a new
PostgreSQL schema and new deterministic trading services. The existing React
UI and its S.H.I.E.L.D. Helicarrier visual identity are preserved.

> Trading software is experimental. Nothing here promises future profit.
> Paper mode is the default. Live execution is disabled by default and needs
> explicit configuration, arming and confirmation.

## Requirements

- Windows 10/11
- Node.js 20+ (verified on v22.23.2)
- PostgreSQL 16+ (verified on 18 at 127.0.0.1:5433)
- Local Ollama for AI explanations (optional; the engine works without it)
- Angel One SmartAPI credentials for live market data

## Quick start

From the project root (PowerShell):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1
```

For the hidden background launcher with tray icon:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\start-tray.ps1
```

`start-all.ps1` starts the Node API (`backend`, port 8000) and the Vite frontend
(port 5170). `start-backend.ps1` checks PostgreSQL, runs the new SQL migration
and idempotent seed, then starts `backend/src/server.js`.

Manual start (Git Bash):

```bash
cd backend
npm install
node src/scripts/check-db.js
node src/scripts/migrate.js
node src/scripts/seed.js
node src/server.js

# second terminal
cd frontend
npm install
npm run build
npm run preview -- --host 127.0.0.1 --port 5170 --strictPort
```

For development, `npm run dev` in `frontend` starts Vite on the same port.
Open http://127.0.0.1:5170. Login uses the daily IST access code `DDMMYYYY`
(for example, 2026-12-16 -> `16122026`).

## Configuration

Copy `backend/.env.example` to `backend/.env` and fill in real values. See
[`docs/env-template.txt`](docs/env-template.txt) for the full template. Keep
`KARNA_DATABASE_URL` and `KARNA_CREDENTIAL_ENCRYPTION_KEY` private. Never
commit `backend/.env`.

Database setup helpers:

```bash
cd backend
node src/scripts/bootstrap-db.js        # creates karna_rebuild and rewrites .env URL
node src/scripts/bootstrap-test-db.js   # creates karna_rebuild_test
```

## Application pages

| Page | Route | Purpose |
| --- | --- | --- |
| AI Agent Trading | `/` | Live scanner, readiness checklist, direction, top CE/PE candidates, risk, position |
| Training | `/training` | Outcome model readiness, training runs, versions and promotion |
| Backtesting | `/backtest` | Deterministic strategy backtests with charges and slippage |
| Reports | `/reports` | Paper/backtest performance and CSV export |
| Settings | `/settings` | Capital and risk, Angel One connection, AI model, system health |

Extra preserved pages: Contracts (`/contracts`) and Paper Ledger (`/ledger`).

## Core rules enforced by the new engine

- NIFTY option buying only; no selling, straddles or multi-leg orders.
- 40 completed 5-minute candles are required before direction or option
  analysis is READY. Partial live candles are stored as INCOMPLETE and never used.
- Separate pipelines for NIFTY index, CE and PE data with per-quote freshness.
- Deterministic signals and risk rules; the local Ollama model only explains
  stored engine data and never creates prices, signals or orders.
- Capital-based strike selection uses the live lot size, charges, spread and
  affordability; up to two trades per day, re-entry allowed within the daily
  cap, and no entry before 10:00 IST.
- PAPER is the default mode. Live needs `KARNA_LIVE_TRADING_ENABLED=true`, an
  operator arming phrase and broker fill verification.

## Tests

```bash
cd backend
npm test
```

Result at the end of this rebuild: **45 tests, 45 pass, 0 fail**. The suite
covers all 20 required scenarios, indicator math, freshness, risk, execution,
backtest reproducibility, training split rules and API error handling. See
[`docs/test-results.md`](docs/test-results.md).

## Documentation

- [Architecture](docs/architecture.md) - modules, data flow, schema and recovery
- [API](docs/api.md) - REST endpoints, auth, CSRF and WebSocket
- [Trading engine](docs/trading-engine.md) - data, indicators, signals, risk, execution
- [Rebuild report](docs/rebuild-report.md) - deliverables, removed legacy code, limits
- [Test results](docs/test-results.md) - actual commands and outcomes
- [Environment template](docs/env-template.txt)

## Known limitations

- Angel One's historical candle REST endpoint was blocked by its gateway from
  this network ("Request Rejected"). Backfill is therefore unavailable here;
  candles are built from the live SmartAPI WebSocket stream. A full 40-candle
  option history needs 40 complete live 5-minute buckets.
- Option Greeks and implied volatility are shown only when the broker supplies
  them; the engine never estimates them.
- The outcome model needs at least 80 verified closed paper trades (10 per
  class) before training. Promotion requires out-of-sample evidence and manual
  approval.
- Transcript knowledge and AI chat history are placeholders in v2.
- The tray controller remains Python infrastructure; all application logic is
  Node.js. The old `karna` database and `AlgoKarna.zip` archive are kept as
  untouched backups and are never used by the new application.
