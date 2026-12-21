# Pre-market readiness (11 December 2026)

This note records the offline fixes made before the next NSE session. Nothing
here was checked against a live market; the session was closed.

## Mandatory contract set

An entry needs **43 tokens**:

| Part | Count |
|---|---|
| NIFTY 50 index (`99926000`) | 1 |
| Nearest CE contracts to the spot | 21 |
| Nearest PE contracts to the spot | 21 |
| **Total** | **43** |

The option part is 42 contracts (21 CE + 21 PE). The index is counted in its
own readiness row, so the option row shows `x/42`.

The **monitored set** is different. It is every option contract that has a
candle today. It grows when the spot moves and the scanner subscribes new
strikes. A monitored count of 53 does not mean 53 contracts are required.

Readiness uses the required set as the denominator. It reports STALE and names
the token when any required contract has no bar at the NIFTY reference bar, or
when that bar is older than 600 seconds.

## Tick timestamps

`live_ticks` now stores three extra columns:

- `exchange_timestamp` — time from the exchange message;
- `received_at` — time the socket delivered the message;
- `inserted_at` — time the row was added before commit.

`ts` keeps its old meaning and equals `exchange_timestamp` on new rows. All
columns are timezone aware. Rows written before the migration keep NULL values;
they are not rewritten.

Migration: `b3e7c1a92d54`.

## Market-data cutoff

Market data is accepted from 09:15 until just before 15:31 IST on a trading
day. After that the feed drops messages, and the scheduler stops the socket.
The application, API, scheduler and open-position monitoring keep running.
Weekends and NSE holidays are rejected. `KARNA_MARKET_DATA_POST_CLOSE_GRACE_MINUTES`
changes the one-minute grace.

## Monday checklist

1. 09:16 IST: Overview shows `Live quotes` READY and `Option candles` at the
   current bar.
2. `GET /api/dashboard/readiness`: option row reads `42/42 required options`.
3. Stop the feed for 3 minutes, start it again: evaluated contracts recover
   their candles and the `Missing` list shrinks.
4. Any rejected snapshot in `raw` shows `reject`, `parsed.bid`, `parsed.ask`
   and the depth levels that produced them.
5. 15:31 IST: log shows `Post-market data cutoff reached`, feed state `closed`,
   and `live_ticks` stops growing.
6. Latest rows have all three timestamps set, with `received_at >=
   exchange_timestamp`.
7. Paper mode active, Live execution disabled, no real order sent.
