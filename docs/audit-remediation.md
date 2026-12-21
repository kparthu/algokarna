# K.A.R.N.A. audit remediation

Updated 9 December 2026. This records implementation work from the earlier
technical and quantitative audits; it is not a claim of a profitable strategy
or production readiness.

## Verified findings fixed

| Finding | Change | Verification / limit |
| --- | --- | --- |
| Strategy EMA seeded from the most recent window and replayed overlapping values | `strategy_engine._ema` now seeds from the first complete SMA window and processes each later candle once. It matches the agent EMA implementation. | Pure regression tests pass. |
| `max_consecutive_losses` was configurable but not enforced | Paper and Live entry gates now count the latest realized journal loss streak; win or breakeven ends it. The exposure endpoint reports the streak and breach. | Pure streak tests pass; database-backed gate tests require the isolated test DB. |
| The configured profit target closed winning positions immediately, preventing a larger premium run from being captured | In Paper and Live, the configured level now activates a ratcheting trailing stop instead of closing the position. The trail is floored at estimated net breakeven; the original stop remains in force until activation. Risk/position labels now say “trail activation.” | Pure trail-calculation tests pass. Live stop execution remains local and is subject to feed gaps, order latency and limit fills. |
| Risk exposure always read Paper positions and orders | `/risk/exposure` now passes the runtime mode and reads that mode's positions and orders. Live exposure includes realized P&L, marked unrealized P&L, and conservative stop-based loss reserve. The Live entry gate includes the proposed trade's risk reserve. | Database-backed route and risk checks were skipped because no isolated PostgreSQL test database was available. |
| Live exit fills did not reach the journal or daily performance | Broker-confirmed exit fills now write Live journal events and update Live daily performance. Charge amounts are explicitly marked as estimates because the broker contract note is not reconciled. | PostgreSQL SQL expressions were compiled locally; no broker fill or DB transaction was exercised. |
| Broker timeout could be recorded as a definite rejection | Live orders are reserved before submission under a PostgreSQL transaction advisory lock. A lost response is recorded as `UNKNOWN`; duplicate requests remain blocked. | Mock execution regression tests are present but need the isolated PostgreSQL test DB. No real broker request was sent. |
| Accepted cancel response was treated as proof of cancellation | The execution manager rereads broker status after an accepted cancel request and preserves open/unknown states when no terminal status is confirmed. A racing fill is captured. | Mocked cancellation and fill-race regression tests are present but skipped without the test DB. |
| Exit requests could race and submit duplicate sells | Live position status is conditionally changed from `OPEN` to `CLOSING` before broker I/O. Uncertain exits remain `CLOSING`; terminal unfilled exits can return to `OPEN`. | Requires PostgreSQL integration tests for transaction behavior. |
| Broker net position was copied onto every local row sharing a symbol | Position sync now leaves duplicate local rows unchanged and reports a reconciliation warning. Ambiguous broker rows are not used to overwrite local quantities. Same-symbol Live entries are blocked while a position is open or closing. | Broker sync was not called. |
| Short broker positions could be treated like long options and sold again | New entries are blocked when an unsupported short position exists; the Live exit path refuses to send a sell-to-close for a short position. | Static review only; no broker connection used. |
| Runtime defaults allowed Live mode | Code defaults now use Paper mode and disable Live execution. Existing environment overrides remain explicit operator configuration; the separate Live arming and broker checks still apply. | Added offline default-safety test; it passes. |
| Database startup failure still started background trading and feed workers | Startup now keeps the API process available but does not start scheduler, agent or feed workers unless DB checks, mode reset and seeding succeed. Logs avoid printing raw DB exceptions. | Compile and full test suite passed in the no-test-DB mode. |
| Runtime status pages reported `settings.trading_mode` even after the mode switch | Dashboard, public runtime config and execution guard status now report the stored/armed runtime mode. | Compile and frontend build pass; API integration tests require the isolated DB. |
| Pytest could use the application database and a script attempted to arm Live on import | Test fixtures require an explicit PostgreSQL URL ending in `_test`, otherwise DB tests skip and incidental sessions point to an inert local endpoint. `test_arm.py` is now an offline settings assertion and never creates an API client. Broker credential tests no longer suspend or modify operator credentials. | Full safe suite completed; see test results below. |
| Backtests used NIFTY spot prices for option-buying signals, so premium decay and contract behavior were invisible | Market Surveillance can now archive genuine NIFTY option-contract OHLC candles. Option-priced backtests keep entry signals on NIFTY spot but use the selected contract OHLC for fills and exits, require exact timestamp alignment, size in whole lots, enforce configured per-trade capital/daily loss/trade-count/loss-streak limits, and use trail activation plus session cutoffs. | Pure tests cover lot sizing, alignment rejection, trailing activation, daily entry limit, 15:10 square-off and end-of-range closure. Database and broker-history integration remain untested here. |
| Malformed broker candles could reach storage or simulation | Historical candle capture rejects invalid timestamps, negative volume and non-positive/inconsistent OHLC; simulation independently rejects invalid stored bars. | Pure OHLC and simulator validation tests pass. |

## Changes to trading evidence

The backtester retains the clearly labelled NIFTY spot directional proxy and
now has an option-priced mode when genuine contract OHLC candles have been
captured. Option mode uses NIFTY spot candles for signals and exact-contract
premium OHLC for fills, lot sizing and exits. It rejects missing or mismatched
timestamps and disallows daily option bars because they cannot model intraday
entries and exits. The configured premium target activates a trailing stop;
intraday entries stop at 15:00 and open positions square off at 15:10 at the
available candle resolution. It still lacks historical bid/ask, IV, Greeks,
partial fills and tick-level stop sequencing. Brokerage and slippage remain
estimates, so this is not yet an execution-faithful or statistically validated
options backtest. Historical option bars must first be captured through Market
Surveillance using a verified Angel One market-data session.

The Live journal uses broker-confirmed exit fill price and quantity, but fees
are estimated. Broker-initiated, external or manually closed positions are not
yet reconciled to trade-book executions and contract notes. A pending or
ambiguous broker order intentionally remains blocked until order/position sync
can identify it unambiguously; if the broker omits the needed timestamp or
fields, operator reconciliation is still required.

## Test results

- `python -m compileall -q app tests test_arm.py`: passed.
- `python -m pytest -q`: **124 passed, 82 skipped**, one Starlette/httpx deprecation warning.
- `npm run build` in `frontend`: passed.
- The skipped tests use the database fixture. The application PostgreSQL
  endpoint was unavailable, and no isolated `KARNA_TEST_DATABASE_URL` was
  supplied. No schema migration, database write, broker login, or real order
  was attempted.
- Option candle capture is a user-triggered, read-only Angel One market-data
  request. It has not been exercised against broker credentials in this run.
- PostgreSQL SQL for Live journal idempotency and daily-performance upsert was
  compiled locally; it was not executed against a database.

## No database changes

No migration or schema change was made. No trading capital was changed. The
Paper ledger remains separate from Live execution. The system's profitability,
broker reconciliation behavior and Live financial safety still require
isolated DB integration tests and controlled broker-sandbox verification.
