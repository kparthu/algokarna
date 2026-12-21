# Trading Engine

This document describes the deterministic clean-room engine: data handling,
indicators, directional interpretation, signal states, capital-based selection,
risk, execution, AI boundaries, training and backtesting.

## 1. Market data

### Instruments and expiry

- Source: Angel One master file `OpenAPIScripMaster.json` (configurable).
- Index: `instrumenttype = AMXIDX`, `name = NIFTY`, exchange `NSE`, token 99926000.
- Options: `instrumenttype = OPTIDX`, `name = NIFTY`, exchange/segment NFO.
- Expiry strings `DDMMMYYYY` are converted to ISO dates; strike and tick size
  from the master are converted from paise (divided by 100).
- The current expiry is the first stored expiry not before today (IST). Old
  expiry contracts are never mixed with the current expiry.

### Live feed

- Angel One SmartStream v2 WebSocket, subscription mode 3 (SnapQuote).
- Binary packet parser extracts mode, exchange type, token, sequence, exchange
  timestamp, LTP (paise/100), volume, open interest and best-5 depth bid/ask.
- Reconnects use exponential backoff up to 30 s. Feed status is exposed honestly
  (LIVE, CONNECTING, STOPPED, CLOSED, DISCONNECTED).
- REST quote polling is only a throttled fallback when the WebSocket is down.

### Ticks and normalization

Every tick record contains: instrument token, symbol, exchange, expiry, strike,
option type, LTP, bid, ask, volume, open interest, exchange timestamp,
received timestamp, source and quality status.

- Invalid values (missing token, non-positive LTP, negative bid/ask/spread) are rejected.
- Duplicate ticks (same token, exchange time, received time and price) are dropped.
- Quotes are classified FRESH, DELAYED, STALE or MISSING by age in seconds
  (defaults: FRESH <= 10 s, DELAYED <= 60 s, then STALE).
- NIFTY spot, CE and PE quotes each carry their own exchange and received
  timestamps. Fresh spot is never combined with stale option data silently.

### Candles and completeness

- Time buckets use Asia/Kolkata exchange timestamps and 5-minute boundaries.
- A live candle is marked complete only when ticks were observed within 10 s of
  the bucket start **and** within 15 s of the bucket end. Otherwise it is stored
  as `is_complete = false`, `quality_status = 'INCOMPLETE'`.
- All indicator, scanner and backtest queries read completed candles only.
- NIFTY requires 40 completed 5-minute candles. Every option contract needs 40
  genuine completed 5-minute candles. Insufficient history yields
  INSUFFICIENT_DATA and an exact count reason.
- Historical candle REST requests are rate-limited with a token bucket. If the
  endpoint is blocked (Angel gateway HTTP 200 HTML "Request Rejected"), the
  limiter applies a 5-minute cooldown and logs the exact reason.

### Option chain

Snapshots contain per-contract LTP, bid, ask, volume, OI, freshness, age,
exchange timestamp and source. PCR is calculated from live OI; volume PCR from
live volume. When OI is absent, PCR is UNAVAILABLE with a reason, never zero.
Greeks and IV are included only if the broker provides them.

## 2. Indicators

Deterministic functions in `backend/src/lib/indicators.js`:

- EMA 7 and EMA 21
- Supertrend (ATR period 10, multiplier 3)
- VWAP (typical price weighted by volume)
- MACD (12, 26, 9) and histogram
- RSI 14
- ADX 14 with +DI / -DI
- ATR 14
- Volume ratio and volume acceleration
- Premium momentum (percent change over recent candles)

Indicators return `null` until minimum lookback is available. There are no
random values, no smoothing from partial candles and no future data.

## 3. Directional interpretation

The engine keeps these concepts separate: underlying direction, option premium
direction, indicator direction, momentum confirmation, entry confirmation and
trade eligibility.

| NIFTY direction | CE premium | PE premium | Interpretation |
| --- | --- | --- | --- |
| Bearish | Falling | Rising | Bearish confirmation (PE side aligned) |
| Bullish | Rising | Falling | Bullish confirmation (CE side aligned) |
| Sideways | Mixed | Mixed | Neutral / range-bound |
| Bullish | Falling | Rising | CE premium divergence / conflict |
| Bearish | Rising | Falling | PE premium divergence / conflict |

Example: NIFTY -120, CE -60, PE +95 is a bearish directional environment. The
signal engine labels it as bearish confirmation, not as unclear movement.
A bearish market alone never produces BUY PE; entry needs option-side technical
confirmation, affordability, liquidity, spread, freshness and 40-candle lookback.

Signal outputs: STRONG BULLISH, BULLISH, NEUTRAL, BEARISH, STRONG BEARISH,
CONFLICTING DATA, INSUFFICIENT DATA. The scanner separately exposes market
direction, CE condition, PE condition, regime, entry eligibility, final decision
and a list of measurable rejection reasons.

## 4. Capital-based selection

For each side (CE, PE):

1. Read NIFTY spot, contract lot size and live quote for each strike.
2. Reject stale/missing quotes, no premium, missing spread and spread > 8%.
3. Evaluate affordability using available capital, quantity in lots, premium and
   round-trip charges (brokerage + statutory charges).
4. Reject strikes more than 8% out of the money; score liquidity, OI, spread,
   freshness and distance from spot.
5. Require non-positive momentum and opposite-direction conflicts to be absent.
6. Require 40 completed candles and an option technical score at or above the
   direction threshold (55, or 60 in a neutral market).
7. Rank candidates by combined score (technical 55% + quality 45%).

The UI receives the top 3 eligible candidates; while data is building it falls
back to top 3 affordable contracts with exact blockers. If none exists, the
selection reason names the concrete blocker (for example: one lot needs INR X
including charges; capital is INR Y).

Example: capital INR 6,500 with lot size 65 allows about INR 100 premium before
charges. The engine never hardcodes a lot size; it uses the current instrument
master.

## 5. Risk management

Defaults in `risk_limits`: max capital per trade 100% of capital, max daily loss
10% of capital, max consecutive losses 2, stop loss 20%, target 40%, trailing
stop 15%, trailing activation 20%. `max_open_positions` is fixed at 1 and the
default max trades per day is 1. Limits are persisted and editable through the
API, but trade gates always apply them.

Entry gate checks, with exact reasons:

- Market open and trading day (IST); no entry before 10:00 IST and no new entry from 15:00 IST onward (`KARNA_NO_TRADE_BEFORE`, `KARNA_NO_TRADE_AFTER`).
- Risk not halted.
- Trades opened today < max trades per day (default 1).
- Consecutive losses < limit.
- Realised P&L above negative daily loss limit.
- Open positions < 1.

Position plan uses one lot, calculates stop-loss, target, trailing activation,
estimated entry/exit charges and max risk. One lot must fit both per-trade cap
and available capital. Risk state is stored per day and mode, and resets on a
new trading day.

## 6. Execution

- Default mode is PAPER. `KARNA_LIVE_TRADING_ENABLED` defaults to false.
- Live also requires `POST /api/agent/mode` with the exact phrase `LIVE TRADE`
  (arming). Manual live order endpoint returns 403.
- Duplicate prevention: open position check and a unique paper entry guard in a
  database transaction. The daily trade counter prevents a second trade.
- Paper fills use the live quote at entry, record entry charges, monitor stop,
  target and trailing stop, and journal closes with charges and net P&L.
- Live entries submit through SmartAPI, then poll the broker order book to map
  status (complete, rejected, open, pending). An API submission alone is never
  treated as a fill; only verified fills become positions. Broker errors and
  rejections are explicit.
- On restart, `reconcilePositions` loads open positions and resumes monitoring.
- Trailing stop is raised after price reaches trail activation; exits use the
  current trailing stop.

## 7. Local AI (Ollama)

- URL and preferred model are configurable (`KARNA_OLLAMA_URL`,
  `KARNA_AI_MODEL_PREFERENCE`). No cloud AI APIs are used.
- Explanations use stored engine facts: direction, regime, indicators, signal
  reasons, scanner top candidates, risk state, positions and journal.
- Model choice favours small local models (for example `llama3.2:3b`) suitable
  for 16 GB RAM without a dedicated GPU.
- If Ollama is unreachable, the API reports offline/unavailable. It never
  fabricates a response.
- The LLM cannot calculate prices, change limits, change signals or submit
  orders. Its output is explanatory text stored in `ai_analyses`.

## 8. Training

- Dataset rows are verified closed trades with market snapshot, indicators,
  signal decision, entry/exit conditions, outcome, after-cost P&L and regime.
- Chronological split (train -> validation -> test); no random shuffle and no
  future information in features.
- Model readiness requires at least 80 labeled trades and at least 10 per class
  (profitable / losing). Until then status is COLLECTING.
- Training includes transaction costs, evaluates out-of-sample, and stores runs
  and model versions. Promotion is a manual action and requires measured
  validation evidence. No claim of profitability is made by having a model.

## 9. Backtesting

- Strategies: Supertrend + EMA Trend, EMA Crossover + RSI, VWAP Momentum.
- Reads stored completed candles only; requires at least 50 candles.
- Precomputes indicators on prefix slices to prevent look-ahead.
- Simulates entry at next candle open with slippage, stop-loss, target, trailing
  stop and signal exit (stop checked first, conservative).
- Includes estimated option charges for option-premium mode and slippage for all
  modes. Spot-proxy results are labelled index points, not option P&L.
- Metrics: total trades, wins, losses, win rate, gross profit, gross loss, net
  P&L, charges, max drawdown, profit factor, average win, average loss,
  expectancy, consecutive losses and return percent.
- Each run stores config, metrics and trades for reproducibility. Results are
  hypothetical and never presented as guaranteed future performance.
