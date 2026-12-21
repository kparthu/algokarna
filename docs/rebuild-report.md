# Clean-Room Rebuild Report

Date: 2026-12-16 (Asia/Kolkata). Project: D:\PERN\AlgoKarna.

## 1. Deliverables

| # | Deliverable | Location |
| --- | --- | --- |
| 1 | Complete new source code | `backend/src/` (Node.js + Express), `frontend/src/` (React UI) |
| 2 | Preserved UI and assets | `frontend/src/`, `frontend/public/branding/`, `frontend/public/sprites/` |
| 3 | New backend architecture | `backend/src/app.js`, `server.js`, `services/`, `routes/`, `middleware/` |
| 4 | New database migrations | `backend/src/migrations/001_init.sql` (30 tables, new DB `karna_rebuild`) |
| 5 | Automated test suite | `backend/tests/*.test.js` (45 tests, `node --test`) |
| 6 | Environment template | `docs/env-template.txt`, copied to `backend/.env.example` |
| 7 | Installation and startup scripts | `scripts/start-all.ps1`, `start-backend.ps1`, `start-frontend.ps1`, `start-tray.ps1`, `start-*.cmd`, `scripts/tray_controller.pyw`, npm scripts |
| 8 | Architecture documentation | `docs/architecture.md` |
| 9 | API documentation | `docs/api.md` |
| 10 | Trading-engine documentation | `docs/trading-engine.md` |
| 11 | Test results | `docs/test-results.md` |
| 12 | Removed legacy components | Section 3 below |
| 13 | Remaining limitations | Section 5 below and `README.md` |

Helpful extra docs: `README.md` (overview and quick start).

## 2. Preserved UI inventory

The visual layer is kept: S.H.I.E.L.D. Helicarrier theme, layout, navigation,
login screen, colors, fonts, spacing, animation and sprites.

- Main pages: `AgentTrading.jsx` (Trading), `AgentTraining.jsx` (Training),
  `Backtest.jsx`, `Reports.jsx`, `Settings.jsx`, `Contracts.jsx`, `Ledger.jsx`,
  `Login.jsx`, `SystemHealth.jsx`. Extra preserved pages in `pages/`:
  `Dashboard`, `OptionScanner`, `Market`, `Live`, `Paper`, `Risk`, `Strategies`,
  `Journal`, `Learning`, `Intelligence`, `Chat`, `Transcripts`.
- Shell and components: `CommandShell.jsx`, `ContextNav.jsx`,
  `TradeReadinessChecklist.jsx`, `LivePositionModeWait.jsx`, `BrokerSettings.jsx`,
  `nav.js`, `ui.jsx`, `agentStream.jsx`, `api.js`, `auth.jsx`, `time.js`.
- Stylesheets: `styles.css`, `console.css`, `menu.css`, `market.css`,
  `broker.css`, `readability.css`, `typography.css`, `AgentTraining.css`,
  `OptionScanner.css`, `Contracts.css`.
- Branding: `frontend/public/branding/` (emblem, lockup, mark, shield panels,
  page frame, top border, brand sheet, concept art, `karna-mark.ico`).
- Sprites: `frontend/public/sprites/` (`sprite.png`, `top-menu.png`,
  `SmallButton.png`, `frame0-2.png`).
- Only presentation copy in `SystemHealth.jsx` was changed to describe the new
  Node/PostgreSQL build scope. The UI design was not redesigned.

## 3. Removed legacy components

Deleted or replaced and no longer used by the application:

- Python FastAPI backend (`backend/app/`): old routers, services, trading
  engine, signal/decision logic, indicators, market collectors, Angel One
  client, WebSocket feed, AI prompts, training, backtesting, risk, execution,
  repositories, cache, schedulers and database session code.
- Alembic migration tree (`backend/alembic/`) and old migration history.
- Python helper scripts (`backend/scripts/`) and old Python tests
  (`backend/tests/*.py`, pytest config, `requirements.txt`).
- Old Python backend startup path in `scripts/start-backend.ps1` and
  `scripts/tray_controller.pyw` (now Node for DB checks, migrations, seed,
  server process and tray trade-state safety check).
- Old database tables are not used. The old `karna` database is left untouched
  as a backup. New tables live only in `karna_rebuild` and `karna_rebuild_test`.

Kept only as non-runtime archives: old `karna` database, `AlgoKarna.zip`, old
historical docs (`docs/audit-remediation.md`, `docs/*-premarket-*.md`,
`docs/paper-recovery-*.md`), and `backend/.venv` (needed only to run the Python
tray launcher; no trading code uses it).

The only copied legacy data is the Angel One credential configuration, through
`backend/src/scripts/import-broker-config.js`: it decrypts the old vault value
and re-encrypts it with the new key. It copies no trades, orders, positions,
candles, signals, settings or accounts.

## 4. Verification summary

- Backend tests: `cd backend && npm test` -> 45 tests, 45 pass, 0 fail.
- Frontend production build: `cd frontend && npm run build` -> success.
- Frontend preview and API proxy: `GET /` -> 200, `GET /api/public/config` -> 200.
- API login with daily code -> 200; session and cookie flow work.
- Angel One broker session -> connected with stored credentials and TOTP.
- Instrument master sync -> 1887 instruments, 18 expiries, current expiry
  2026-12-22. WebSocket feed -> live, 236 option tokens subscribed.
- Live quote -> NIFTY spot about 25774, freshness FRESH under 1 s.
- Live candle integrity -> 237 complete 5-minute candles from a fully observed
  bucket; partial bucket rows stored as `is_complete = false`.
- Readiness output: broker, feed, live quote, affordability (55 CE / 56 PE
  affordable with INR 6500) and risk gate PASS. NIFTY/option candles BLOCKED
  with exact counts (1/40 and 0/40). Final trade eligibility BLOCKED with the
  reason "Only 1 of 40 required NIFTY candles are stored."
- Scanner output includes exact NO_TRADE reasons for NIFTY, CE and PE.

## 5. Remaining limitations

1. Historical Angel One candle REST calls return an HTML "Request Rejected"
   gateway page from this network (HTTP 200). The client now detects it, logs
   the reason and cools down for 5 minutes. No historical option candles can be
   backfilled from here. Live candles come from the WebSocket stream. Option
   contracts need 40 completed live 5-minute buckets before option analysis can
   be READY.
2. Because of limitation 1, a full 40-candle option history is not available
   at startup. The engine correctly stays BLOCKED and does not trade on
   incomplete data.
3. REST quote polling is only a throttled fallback while WebSocket is down.
   The primary quote source is the live WebSocket stream.
4. Option Greeks and implied volatility are displayed only when the broker
   supplies them. They are not estimated from prices.
5. Live trading is disabled by default. It requires configuration plus the
   confirmation phrase and broker fill verification. Live order paths were
   tested with unit-level rejection/status tests, not with a real live order.
6. The outcome model stays in COLLECTING state until 80 verified closed paper
   trades exist with at least 10 per class. Model promotion is manual and
   requires validation evidence; no success probability is claimed.
7. Transcript knowledge and AI chat conversation storage are placeholders in
   this rebuild. Local Ollama explanations use stored engine data.
8. Backtest spot-proxy mode reports index points, not option premium P&L. Full
   option-premium backtests need stored option candles and at least 50 candles.
9. The tray launcher is still a small Python/Windows infrastructure script.
   All application and trading logic is Node.js.
10. The five main UI pages were checked through build, preview and API
    responses. They were not visually inspected click-by-click in a browser
    during this rebuild.

## 6. Required test scenario map

| # | Scenario | Test coverage |
| --- | --- | --- |
| 1 | NIFTY bearish, CE falling, PE rising | `direction.test.js`: Scenario 1 |
| 2 | NIFTY bullish, CE rising, PE falling | Scenario 2 |
| 3 | NIFTY bearish, PE falling | Scenario 3 NO_TRADE + reason |
| 4 | NIFTY bullish, CE falling | Scenario 4 NO_TRADE |
| 5 | CE fresh, PE stale | Scenario 5 |
| 6 | PE fresh, CE missing | Scenario 6 |
| 7 | WebSocket disconnect during trade | `marketData.test.js`: Scenario 7 stale quote + feed disconnected |
| 8 | Angel One API rate limiting | `marketData.test.js`: rate limiter exponential cooldown |
| 9 | Duplicate market ticks | Duplicate tick test |
| 10 | Missing candles | Scenario 10 fewer than 40 candles |
| 11 | Expiry changes | Expiry calendar/date tests with stored contracts |
| 12 | Insufficient capital | Scenario 12 affordability and position plan |
| 13 | Invalid bid-ask spread | Scenario 13 spread blocks contract |
| 14 | Maximum daily loss reached | Scenario 14 & 15 risk gate |
| 15 | Consecutive-loss limit reached | Scenario 14 & 15 risk gate |
| 16 | Restart with open position | Scenario 16 & 17 paper persistence, reconcile and journal |
| 17 | Duplicate order submission | Scenario 16 & 17 duplicate entry blocked |
| 18 | Broker order rejection | Scenario 18 status mapping + live disabled |
| 19 | Ollama unavailable | Scenario 19 offline result |
| 20 | PostgreSQL unavailable | Scenario 20 connection failure error |

## 7. Safety and integrity notes

- No old trading implementation is imported or called.
- No mock market data is injected into live workflows.
- Missing or partial candles never become complete. Insufficient data returns
  INSUFFICIENT_DATA or NO_TRADE with exact reasons.
- Live orders cannot be sent from the LLM. The manual live order endpoint is
  disabled with HTTP 403.
- All output values in the UI come from the new backend APIs or WebSocket.
