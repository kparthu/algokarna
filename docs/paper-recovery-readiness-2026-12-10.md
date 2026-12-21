# K.A.R.N.A. Paper Recovery Readiness

**Checked:** 10 December 2026, about 09:42 IST  
**Result:** Infrastructure is restored, the NSE feed is live with fresh NIFTY data, and the app is safely configured for Paper. The full collection pipeline is **not yet acceptance-ready** because a genuine Paper entry-to-exit lifecycle has not yet been observed.

## Database ownership and preservation

- PostgreSQL **5433** is the canonical application database. The running API's configured URL points to `127.0.0.1:5433/karna`; Alembic is at `a8b7c6d5e4f3`.
- PostgreSQL **5432** remains intact at the legacy cluster. Its revision remains `f482d6a190bc`; its Paper counts still match the frozen source report: 1,998 decisions, 7 orders, 7 positions (6 closed and 1 open), 6 journal rows, and 2 cash-ledger entries. It also contains 2 old models, 86 versions, 86 runs and 11,385 predictions. These model artifacts were not imported because the migration classified them as rejected/failed and never active.
- No database was reset or overwritten, and the databases were not merged. The old API writer was stopped before the final source dump; the source cluster remains available for historical inspection.
- During the morning check, the 5433 cluster was found stopped. Its interrupted-startup log showed the prior start had been canceled. The API liveness endpoint still returned 200 while database-backed routes timed out/returned 500. PostgreSQL was started from the existing `.pgdata`; the configured connection and Alembic revision were rechecked. No data was reset or migrated during this recovery. The API was then restarted against the recovered DB so its FastAPI startup hooks could run.
- The final source dump, pre-import dumps and pre-migration backup were preserved. Their custom archives passed `pg_restore --list`. The target's physical pre-import copy has a shutdown-state manifest with 2,026 PostgreSQL files and a per-file SHA256 match verification.

| Preserved backup | Size | SHA256 |
| --- | ---: | --- |
| `.database-backups/legacy-5432-final-20261210.dump` | 53,007,904 bytes | `e3c89e47497efaf7a2b01852b3c8a79d5b886870e2582fa6b1984efe3d1a7413` |
| `.database-backups/legacy-5432-pre-import-20261210.dump` | 52,997,393 bytes | `52c4b81d1105b3935466e51e58fc303e51d4275db2e05167341c2e954b6aa799` |
| `.database-backups/karna-5433-pre-recovery-migration-20261210.dump` | 125,733 bytes | `9effea58f4e9dd958b8f9a0548b7daaba213c9e820c0b4d317dbc8d886c95e37` |
| `backend/logs/karna-before-migrations-20261209.dump` | 121,067 bytes | `7a60d859f84cc93e058eb491aeb6876b6e61fdb38cad980a5e5a998092978f00` |

## Legacy Paper import and accounting

The controlled import created one auditable batch and 3,327 source-to-target mappings. Re-running the import against the same source archive was idempotent. The target contains 7 Paper orders, 6 closed Paper positions, 6 journal rows and 4 ledger rows. It contains no imported Live orders or positions.

The old open position could not be reconciled to a genuine closing fill. It remains in `legacy_unresolved_paper_positions` as unresolved, with its stale last-known quote marked historical (as of 9 December at 15:45 IST). It was not inserted as an open active Paper position and no closing transaction was fabricated. The conservative reserve is ₹3,687.98.

The recovered active Paper account has ₹6,500 opening capital and ₹3,024.48 available cash/equity. Reconciliation uses ₹9,000 ledger credits less ₹2,287.54 closed-trade net loss and the ₹3,687.98 unresolved reserve, yielding ₹3,024.48 with ₹0.00 difference. The source's stored ₹6,687.23 equity was not reused because it relied on the unresolved position's old valuation.

Detailed source/target counts and exclusions are in [the migration reconciliation report](../.database-backups/legacy-migration-reconciliation-20261210.json).

## Services, credentials and safety

- PostgreSQL 5432 and 5433 are listening; the API responds on **8000** and Vite responds on **5170**. The 5433 outage caused the login failure; after the database and API restart, the app's current access-code endpoint returned HTTP 200. The user's browser remains unauthenticated and must sign in separately.
- The current app health endpoint reports PostgreSQL, backend, local Ollama and Angel One SmartAPI online. A fresh Angel One session was verified through the app's credential workflow; it expires 11 December 2026 at 00:00 IST. Old session tokens were not copied, and no secrets are included here.
- The corrected health report now shows the **Session scheduler** and **Trading decision worker** separately. Both are online. The session scheduler checks every 30 seconds; the decision worker runs every 5 seconds. After restarting the API with PostgreSQL available, both workers came online. On restart the app returns to Paper mode and disarms Live.
- Public app configuration and persisted settings show Paper mode. `KARNA_LIVE_TRADING_ENABLED` is false, `live.armed` is false, and target Live orders/positions are both zero. No broker order was submitted.
- The latest agent evaluations return `NO_TRADE` with “No live NIFTY spot value is available.” No Paper order or position was created from these evaluations.
- Automatic background review resolves shadow outcomes and reviews history only; model training and promotion remain manual.

## Instruments and market feed

The refreshed active instrument master has 1,974 NIFTY records: one index, three futures, and 1,970 options (977 CE and 993 PE) across 18 expiries. Active records have non-null tokens and positive lot sizes. The nearest expiry is 15 December 2026 with 118 CE and 118 PE contracts. The underlying token is 99926000.

At 09:41:40 IST, after the database/API restart, the app reported feed state `live`, a verified NIFTY spot tick at 25,919.35, 43 subscribed tokens and 3,588 feed ticks. Health reported the most recent tick as zero seconds old. This confirms feed auto-start and fresh underlying data during market hours. Bid/ask availability for the selected option at a real entry decision still needs confirmation as part of the trade lifecycle.

## Model collection state

There are zero target outcome-model versions, training runs, predictions or eligible decision-linked closed Paper trades. Legacy records have no frozen entry-time feature snapshots and remain ineligible. The model readiness endpoint reports **0/80** labeled samples, not ready, and no active version. The 80-trade experiment threshold and promotion gates were not changed; no training or promotion occurred.

## Verification results

- Backend suite against the isolated `karna_recovery_20261210_test` PostgreSQL database: **224 passed, 0 failed, 0 skipped**; one Starlette/httpx deprecation warning.
- Focused post-fix API health test: **1 passed**.
- Frontend production build: passed (Vite 6.4.6, 67 modules).
- Backend restart: passed; migrations and idempotent seeding completed, API health returned `ok`, and the session scheduler started. The feed correctly stayed closed after hours.
- Authenticated live API checks: Paper mode, Live disabled/disarmed, training not ready, and no active Live positions confirmed. The access session used for verification was logged out.

## Remaining acceptance blocker

The live NIFTY feed is now verified, but no genuine Paper entry-to-exit lifecycle has completed in this check. Therefore the selected option's decision-time quote/freshness, frozen feature snapshot, shadow prediction, exit, charges, net P&L and linked outcome remain unverified. No artificial trade was created to fill this gap. Keep the service running and verify those steps as real strategy decisions occur; until then, describe the system as **operational in Paper mode with lifecycle validation pending**, not fully collection-ready.

The notification companion is not installed; it is not required for Paper order safety or feed collection.
