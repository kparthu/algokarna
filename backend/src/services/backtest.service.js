import { one, many, query, transaction } from '../db.js';
import { computeIndicatorSet } from '../lib/indicators.js';
import { estimateOptionCharges } from '../lib/charges.js';
import { audit } from './audit.service.js';
import { computeTrailingStop, trailingTestConfigs } from './trailingStop.service.js';
import { computeRiskLimits } from './risk.service.js';
import {
  premiumMomentumConditionsFromIndicators,
  STRATEGY_ID as OPTION_PREMIUM_MOMENTUM_ID,
  STRATEGY_NAME as OPTION_PREMIUM_MOMENTUM_NAME,
  STRATEGY_NUMERIC_ID as OPTION_PREMIUM_MOMENTUM_NUMERIC_ID,
} from './strategy/optionPremiumMomentum.service.js';

const INTERVAL_MAP = {
  '1m': 'ONE_MINUTE', '5m': 'FIVE_MINUTE', '15m': 'FIFTEEN_MINUTE',
  '30m': 'THIRTY_MINUTE', '1h': 'ONE_HOUR', '1D': 'ONE_DAY',
};

export const STRATEGY_VERSION = 'v1';
export const MIN_VALIDATION_TRADES = 15;
export const MIN_OOS_TRADES = 5;

export const STRATEGIES = [
  {
    id: 1,
    name: 'Supertrend + EMA Trend',
    description: 'Long when Supertrend is up and EMA7 is above EMA21; exit on Supertrend flip, stop or target.',
    timeframe: '5m',
    direction: 'long',
    conditions: 2,
    evaluate(indicators) {
      return Boolean(indicators.supertrend_direction === 1 && indicators.ema7 != null && indicators.ema21 != null && indicators.ema7 > indicators.ema21);
    },
    exitOn(indicators) {
      return indicators.supertrend_direction === -1;
    },
  },
  {
    id: 2,
    name: 'EMA Crossover + RSI',
    description: 'Long when EMA7 crosses above EMA21 with RSI at or above 50; exit on EMA cross down.',
    timeframe: '5m',
    direction: 'long',
    conditions: 2,
    evaluate(indicators, prev) {
      return Boolean(
        prev && prev.ema7 != null && prev.ema21 != null && indicators.ema7 > indicators.ema21 &&
        prev.ema7 <= prev.ema21 && indicators.rsi14 != null && indicators.rsi14 >= 50,
      );
    },
    exitOn(indicators) {
      return Boolean(indicators.ema7 != null && indicators.ema21 != null && indicators.ema7 < indicators.ema21);
    },
  },
  {
    id: 3,
    name: 'VWAP Momentum',
    description: 'Long when price is above VWAP with positive MACD histogram and RSI between 50 and 70; exit below VWAP.',
    timeframe: '5m',
    direction: 'long',
    conditions: 3,
    evaluate(indicators) {
      return Boolean(
        indicators.vwap != null && indicators.last_close > indicators.vwap &&
        indicators.macd_histogram != null && indicators.macd_histogram > 0 &&
        indicators.rsi14 != null && indicators.rsi14 >= 50 && indicators.rsi14 <= 70,
      );
    },
    exitOn(indicators) {
      return Boolean(indicators.vwap != null && indicators.last_close < indicators.vwap);
    },
  },
  {
    // Additional strategy. Identical premium rules for CE and PE (both buy an
    // option whose premium is expected to rise). Must be backtested on option
    // premium candles; runBacktest rejects it without an option instrument.
    id: OPTION_PREMIUM_MOMENTUM_NUMERIC_ID,
    key: OPTION_PREMIUM_MOMENTUM_ID,
    name: OPTION_PREMIUM_MOMENTUM_NAME,
    description: 'Long CE or PE when the option premium close is above Supertrend (10,3), VWAP and Bollinger middle (20,2), and MACD (12,26,9) is positive (line above +1 and above its signal line, histogram above 0). Exit on stop, target or trailing stop.',
    timeframe: '5m',
    direction: 'long',
    conditions: 6,
    evaluate(indicators) {
      return premiumMomentumConditionsFromIndicators(indicators).signal;
    },
    exitOn() {
      return false;
    },
  },
];

export function getStrategies() {
  return STRATEGIES.map(({ evaluate, exitOn, ...rest }) => ({ ...rest, version: STRATEGY_VERSION }));
}

export function getStrategy(id) {
  return STRATEGIES.find((strategy) => strategy.id === Number(id)) ?? null;
}

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

export function computeBacktestMetrics(trades, capital) {
  const total = trades.length;
  const wins = trades.filter((t) => t.net_pnl > 0);
  const losses = trades.filter((t) => t.net_pnl < 0);
  const grossProfit = trades.reduce((sum, t) => sum + Math.max(0, t.net_pnl), 0);
  const grossLoss = Math.abs(trades.reduce((sum, t) => sum + Math.min(0, t.net_pnl), 0));
  const netProfit = trades.reduce((sum, t) => sum + t.net_pnl, 0);
  const charges = trades.reduce((sum, t) => sum + (t.charges ?? 0), 0);
  let peak = 0;
  let equity = 0;
  let maxDrawdown = 0;
  let consecutiveLosses = 0;
  let currentLossStreak = 0;
  const curve = [];
  for (const trade of trades) {
    equity += trade.net_pnl;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
    if (trade.net_pnl < 0) {
      currentLossStreak += 1;
      consecutiveLosses = Math.max(consecutiveLosses, currentLossStreak);
    } else {
      currentLossStreak = 0;
    }
    curve.push({ cumulative_net_pnl: round(equity), ts: trade.exit_ts });
  }
  const avgWin = wins.length ? wins.reduce((s, t) => s + t.net_pnl, 0) / wins.length : 0;
  const avgLoss = losses.length ? losses.reduce((s, t) => s + t.net_pnl, 0) / losses.length : 0;
  const mfeTrades = trades.filter((t) => t.mfe_amount != null);
  const effTrades = trades.filter((t) => t.exit_efficiency_pct != null);
  const holdTrades = trades.filter((t) => t.holding_minutes != null);
  return {
    trades: total,
    winning_trades: wins.length,
    losing_trades: losses.length,
    win_rate: total ? wins.length / total : null,
    gross_profit: round(grossProfit),
    gross_loss: round(grossLoss),
    net_pnl: round(netProfit),
    charges: round(charges),
    charges_per_trade: total ? round(charges / total) : null,
    profit_factor: grossLoss > 0 ? round(grossProfit / grossLoss) : (grossProfit > 0 ? null : 0),
    max_drawdown: round(maxDrawdown),
    avg_win: round(avgWin),
    avg_loss: round(avgLoss),
    expectancy: total ? round(netProfit / total) : null,
    consecutive_losses: consecutiveLosses,
    return_pct: capital > 0 ? round((netProfit / capital) * 100) : null,
    avg_mfe: mfeTrades.length ? round(mfeTrades.reduce((s, t) => s + t.mfe_amount, 0) / mfeTrades.length) : null,
    avg_mae: mfeTrades.length ? round(mfeTrades.reduce((s, t) => s + t.mae_amount, 0) / mfeTrades.length) : null,
    avg_exit_efficiency_pct: effTrades.length ? round(effTrades.reduce((s, t) => s + t.exit_efficiency_pct, 0) / effTrades.length) : null,
    avg_holding_minutes: holdTrades.length ? round(holdTrades.reduce((s, t) => s + t.holding_minutes, 0) / holdTrades.length) : null,
  };
}

async function persistStrategyVersions() {
  for (const strategy of STRATEGIES) {
    const { evaluate, exitOn, ...definition } = strategy;
    await query(
      `INSERT INTO strategy_versions (strategy_key, version, definition)
       VALUES ($1,$2,$3::jsonb) ON CONFLICT (strategy_key, version) DO NOTHING`,
      [strategy.name, STRATEGY_VERSION, JSON.stringify({ ...definition, evaluator: 'deterministic-built-in', exit: 'deterministic-built-in' })],
    );
  }
}

async function loadCandles(instrumentToken, interval, endIso) {
  return (await many(
    `SELECT ts, open, high, low, close, volume FROM candles
      WHERE instrument_token = $1 AND interval = $2 AND is_complete = true AND ts <= $3
      ORDER BY ts ASC LIMIT 5000`,
    [instrumentToken, interval, endIso],
  )).map((row) => ({
    ts: new Date(row.ts).toISOString(), open: Number(row.open), high: Number(row.high),
    low: Number(row.low), close: Number(row.close), volume: Number(row.volume) || 0,
    instrument_token: Number(instrumentToken),
  }));
}

const istDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
});

function candleDateKey(ts) {
  return istDateFormatter.format(new Date(ts));
}

// Stitch several weekly expiries of similar option contracts into one series.
// For each trading day, use the front (nearest) expiry that has candles for that
// day. Each calendar day is used once, so overlapping weekly expiries never
// duplicate trades. A fixed strike offset is not assumed: each expiry uses the
// stored strike nearest to the target strike.
export function stitchExpirySeries(contracts) {
  const ordered = [...contracts]
    .filter((contract) => Array.isArray(contract.candles) && contract.candles.length > 0)
    .sort((a, b) => String(a.expiry).localeCompare(String(b.expiry)));
  if (ordered.length === 0) return { candles: [], contracts: [], expiries: [], trading_days: 0 };
  const dates = [...new Set(ordered.flatMap((contract) => contract.candles.map((candle) => candleDateKey(candle.ts))))].sort();
  const dateSets = new Map(ordered.map((contract) => [
    contract.instrument_token,
    new Set(contract.candles.map((candle) => candleDateKey(candle.ts))),
  ]));
  const assigned = new Map();
  for (const contract of ordered) {
    const expiryDay = String(contract.expiry).slice(0, 10);
    const datesForContract = dateSets.get(contract.instrument_token);
    for (const date of dates) {
      if (assigned.has(date)) continue;
      if (expiryDay && date > expiryDay) continue;
      if (datesForContract?.has(date)) assigned.set(date, contract);
    }
  }
  const usedDates = new Map();
  const stitched = [];
  for (const date of dates) {
    const contract = assigned.get(date);
    if (!contract) continue;
    const rows = contract.candles.filter((candle) => candleDateKey(candle.ts) === date);
    if (!rows.length) continue;
    usedDates.set(contract.instrument_token, [...(usedDates.get(contract.instrument_token) ?? []), date]);
    for (const candle of rows) {
      stitched.push({
        ...candle,
        instrument_token: Number(contract.instrument_token),
        contract_symbol: contract.symbol ?? null,
        contract_expiry: String(contract.expiry).slice(0, 10),
      });
    }
  }
  stitched.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  const used = ordered
    .filter((contract) => usedDates.has(contract.instrument_token))
    .map((contract) => ({
      instrument_token: Number(contract.instrument_token),
      symbol: contract.symbol,
      expiry: String(contract.expiry).slice(0, 10),
      strike: Number(contract.strike),
      option_type: contract.option_type,
      lot_size: Number(contract.lot_size) || null,
      candles: contract.candles.length,
      trading_days: usedDates.get(contract.instrument_token).length,
    }));
  return {
    candles: stitched,
    contracts: used,
    expiries: [...new Set(used.map((contract) => contract.expiry))].sort(),
    trading_days: assigned.size,
  };
}

// Load stored option candles for every available weekly expiry with the same
// option type and the strike nearest to the target strike, then stitch them.
export async function loadMultiExpiryCandles({ referenceToken = null, optionType = null, strike = null, interval, endIso }) {
  const reference = referenceToken != null
    ? await one(`SELECT * FROM instruments WHERE instrument_token = $1`, [Number(referenceToken)])
    : null;
  const type = String(optionType || reference?.option_type || '').toUpperCase();
  if (!['CE', 'PE'].includes(type)) {
    const error = new Error('Multi-expiry comparison needs an option type: CE or PE.');
    error.status = 422;
    throw error;
  }
  const targetStrike = Number(strike ?? reference?.strike);
  if (!Number.isFinite(targetStrike) || targetStrike <= 0) {
    const error = new Error('Multi-expiry comparison needs a strike price.');
    error.status = 422;
    throw error;
  }
  const rows = await many(
    `SELECT i.instrument_token, i.symbol, i.expiry, i.strike, i.option_type, i.lot_size,
            (SELECT count(*)::int FROM candles c
              WHERE c.instrument_token = i.instrument_token AND c.interval = $2
                AND c.is_complete = true AND c.ts <= $3) AS stored_candles
       FROM instruments i
      WHERE i.option_type = $1 AND i.expiry IS NOT NULL
        AND EXISTS (SELECT 1 FROM candles c
                     WHERE c.instrument_token = i.instrument_token AND c.interval = $2
                       AND c.is_complete = true AND c.ts <= $3)
      ORDER BY i.expiry ASC`,
    [type, interval, endIso],
  );
  // One contract per expiry: the stored strike nearest to the target strike.
  // Ties prefer the higher stored candle count for a liquid series.
  const bestByExpiry = new Map();
  for (const row of rows) {
    const expiry = new Date(row.expiry).toISOString().slice(0, 10);
    const diff = Math.abs(Number(row.strike) - targetStrike);
    const previous = bestByExpiry.get(expiry);
    if (!previous
      || diff < previous.diff
      || (diff === previous.diff && Number(row.stored_candles) > Number(previous.row.stored_candles))) {
      bestByExpiry.set(expiry, { row, diff });
    }
  }
  const selected = [];
  for (const expiry of [...bestByExpiry.keys()].sort()) {
    const row = bestByExpiry.get(expiry).row;
    const candles = await loadCandles(Number(row.instrument_token), interval, endIso);
    if (!candles.length) continue;
    selected.push({
      instrument_token: Number(row.instrument_token),
      symbol: row.symbol,
      expiry,
      strike: Number(row.strike),
      option_type: row.option_type,
      lot_size: row.lot_size ? Number(row.lot_size) : null,
      candles,
    });
  }
  const stitched = stitchExpirySeries(selected);
  const lotSize = Number(reference?.lot_size) || stitched.contracts[0]?.lot_size || 65;
  return {
    ...stitched,
    option_type: type,
    target_strike: targetStrike,
    lot_size: lotSize,
    reference,
  };
}

function precomputeIndicators(candles) {
  // Each indicator set uses only candles[0..i]: no future data influences a decision.
  const series = [];
  for (let i = 0; i < candles.length; i += 1) {
    series.push(i >= 1 ? computeIndicatorSet(candles.slice(0, i + 1)) : {});
  }
  return series;
}

// Deterministic event simulation. Indicators are precomputed causally. Entry is at
// the next candle open (never the signal candle close). Exits are checked with the
// stop known before each candle: stop first (conservative), then target, then
// strategy exit, then max holding. Trailing stop uses only the highest premium so far.
export function simulateStrategy({
  candles,
  indicatorSeries,
  strategy,
  start = null,
  end = null,
  quantity = 1,
  stopPct = 20,
  targetPct = 40,
  trailConfig = { mode: 'fixed_pct', trailing_stop_pct: 15 },
  trailActivationPct = 20,
  slippagePct = 0.25,
  maxDailyLoss = null,
  maxTradesPerDay = null,
  holdMinutes = null,
}) {
  const trades = [];
  let open = null;
  const dayPnl = new Map();
  const dayTrades = new Map();
  const dayKeyOf = (ts) => String(ts).slice(0, 10);
  const startMs = start ? new Date(start).getTime() : -Infinity;
  const endMs = end ? new Date(end).getTime() : Infinity;

  const closeTrade = (candle, exitPrice, exitReason, ts) => {
    const exitWithSlip = exitPrice * (1 - slippagePct / 100);
    const gross = (exitWithSlip - open.entry) * quantity;
    const charges = (estimateOptionCharges({ premium: open.entry, quantity, side: 'BUY' }) +
      estimateOptionCharges({ premium: exitWithSlip, quantity, side: 'SELL' }));
    const net = Math.round((gross - charges) * 100) / 100;
    const mfe = (open.mfeHigh - open.entry) * quantity;
    const mae = (open.maeLow - open.entry) * quantity;
    const exitEff = open.mfeHigh > open.entry
      ? Math.max(-100, Math.min(100, ((exitWithSlip - open.entry) / (open.mfeHigh - open.entry)) * 100))
      : null;
    const dayKey = dayKeyOf(ts);
    dayPnl.set(dayKey, (dayPnl.get(dayKey) ?? 0) + net);
    trades.push({
      entry_ts: open.entryTs,
      exit_ts: ts,
      quantity,
      entry_price: round(open.entry),
      exit_price: round(exitWithSlip),
      gross_pnl: round(gross),
      charges: round(charges),
      net_pnl: round(net),
      exit_reason: exitReason,
      trailing_mode: trailConfig.mode,
      instrument_token: open.instrumentToken ?? null,
      contract_symbol: open.contractSymbol ?? null,
      contract_expiry: open.contractExpiry ?? null,
      trailing_stop_used: open.trailing_stop == null ? null : round(open.trailing_stop),
      trail_activation_price: round(open.activation),
      trail_activated: Boolean(open.trailActivated),
      highest_premium: round(open.mfeHigh),
      mfe_amount: round(mfe),
      mae_amount: round(mae),
      exit_efficiency_pct: exitEff == null ? null : round(exitEff),
      holding_minutes: Math.round((new Date(ts).getTime() - new Date(open.entryTs).getTime()) / 60_000),
      entry_volatility_pct: open.entryVolatilityPct == null ? null : round(open.entryVolatilityPct),
      entry_volatility_bucket: testVolatilityBucket(open.entryVolatilityPct),
    });
    open = null;
  };

  for (let i = 30; i < candles.length; i += 1) {
    const candle = candles[i];
    const ts = new Date(candle.ts);
    const tsMs = ts.getTime();
    const indicators = indicatorSeries[i];
    const prev = indicatorSeries[i - 1];

    if (open && tsMs > endMs) {
      closeTrade(candle, candle.open, 'WINDOW_END', candle.ts);
    }
    if (tsMs < startMs || tsMs > endMs) continue;

    if (open) {
      if (candle.high > open.mfeHigh) open.mfeHigh = candle.high;
      if (candle.low < open.maeLow) open.maeLow = candle.low;
      if (open.mfeHigh >= open.activation) open.trailActivated = true;
      const stopPrice = open.trailing_stop != null ? Math.max(open.stop, open.trailing_stop) : open.stop;
      let exitPrice = null;
      let exitReason = null;
      if (candle.low <= stopPrice) {
        exitPrice = stopPrice;
        exitReason = open.trailing_stop != null && open.trailing_stop >= open.stop ? 'TRAILING_STOP' : 'STOP_LOSS';
      } else if (candle.high >= open.target) {
        exitPrice = open.target; exitReason = 'TARGET';
      } else if (strategy.exitOn(indicators, prev)) {
        exitPrice = candle.close; exitReason = 'SIGNAL_EXIT';
      } else if (holdMinutes != null && (tsMs - new Date(open.entryTs).getTime()) / 60_000 >= holdMinutes) {
        exitPrice = candle.close; exitReason = 'MAX_HOLDING_DURATION';
      } else if (candle.high > open.highest) {
        open.highest = candle.high;
        const nextStop = computeTrailingStop({
          mode: trailConfig.mode || 'fixed_pct',
          entry: open.entry,
          initialStop: open.stop,
          highest: open.highest,
          currentStop: open.trailing_stop,
          activationPrice: open.activation,
          trailingStopPct: trailConfig.trailing_stop_pct ?? 15,
          atr: indicatorSeries[i]?.atr14 ?? null,
          atrMultiplier: trailConfig.atr_multiplier ?? 2,
        });
        if (nextStop.changed) open.trailing_stop = nextStop.stop;
      }
      if (exitPrice != null) closeTrade(candle, exitPrice, exitReason, candle.ts);
      continue;
    }

    const dayKey = dayKeyOf(candle.ts);
    const tradesToday = dayTrades.get(dayKey) ?? 0;
    const pnlToday = dayPnl.get(dayKey) ?? 0;
    if (maxTradesPerDay != null && tradesToday >= maxTradesPerDay) continue;
    if (maxDailyLoss != null && pnlToday <= -Math.abs(maxDailyLoss)) continue;

    if (i + 1 < candles.length && strategy.evaluate(indicators, prev)) {
      const next = candles[i + 1];
      if (new Date(next.ts).getTime() > endMs) continue;
      const entry = next.open * (1 + slippagePct / 100);
      const priorAtr = indicators?.atr14 ?? null;
      open = {
        entryTs: next.ts,
        entry,
        instrumentToken: next.instrument_token ?? null,
        contractSymbol: next.contract_symbol ?? null,
        contractExpiry: next.contract_expiry ?? null,
        stop: entry * (1 - stopPct / 100),
        target: entry * (1 + targetPct / 100),
        trailing_stop: null,
        trailActivated: false,
        highest: entry,
        activation: entry * (1 + trailActivationPct / 100),
        mfeHigh: entry,
        maeLow: entry,
        entryVolatilityPct: priorAtr != null && next.open > 0 ? (priorAtr / next.open) * 100 : null,
      };
      dayTrades.set(dayKey, tradesToday + 1);
    }
  }
  if (open && candles.length) {
    closeTrade(candles[candles.length - 1], candles[candles.length - 1].close, 'WINDOW_END', candles[candles.length - 1].ts);
  }
  return trades;
}

function testVolatilityBucket(atrPct) {
  if (atrPct == null || !Number.isFinite(Number(atrPct))) return 'UNKNOWN';
  if (atrPct < 1.5) return 'LOW';
  if (atrPct > 3) return 'HIGH';
  return 'NORMAL';
}

function bucketMetrics(trades, capital) {
  const out = {};
  for (const bucket of ['LOW', 'NORMAL', 'HIGH', 'UNKNOWN']) {
    const list = trades.filter((t) => t.entry_volatility_bucket === bucket || t.entry_volatility_pct === bucket);
    if (list.length) out[bucket] = computeBacktestMetrics(list, capital);
  }
  return out;
}

export async function runBacktest(body, actor = 'operator') {
  const strategy = getStrategy(body.strategy_id ?? 1);
  if (!strategy) {
    const error = new Error('Strategy not found.');
    error.status = 404;
    throw error;
  }
  const timeframe = String(body.timeframe || '5m');
  const interval = INTERVAL_MAP[timeframe];
  if (!interval) {
    const error = new Error(`Unsupported timeframe: ${timeframe}`);
    error.status = 422;
    throw error;
  }
  // Empty or missing inputs fall back to the saved paper risk limits. They are
  // never replaced by hard-coded numbers.
  const saved = await computeRiskLimits('paper');
  const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
  const capital = positive(body.capital, saved.capital);
  const stopPct = positive(body.stop_loss_pct, saved.stop_loss_pct);
  const targetPct = positive(body.target_pct, saved.target_pct);
  const trailingPct = positive(body.trailing_stop_pct, saved.trailing_stop_pct);
  const trailActivationPct = positive(body.trail_activation_pct, saved.trail_activation_pct);
  const trailingMode = ['fixed_pct', 'ratchet', 'volatility'].includes(String(body.trailing_mode))
    ? String(body.trailing_mode)
    : (saved.trailing_mode || 'fixed_pct');
  const trailingVolMultiplier = positive(body.trailing_vol_multiplier, saved.trailing_vol_multiplier ?? 2);
  const slippagePct = body.slippage_pct != null ? Math.max(0, Number(body.slippage_pct)) : (saved.slippage_pct ?? 0.25);
  const start = body.start ? new Date(`${body.start}T00:00:00.000Z`) : new Date(Date.now() - 30 * 24 * 3600_000);
  const end = body.end ? new Date(`${body.end}T23:59:59.999Z`) : new Date();

  const isOptionMode = body.execution_instrument_token != null;
  if (strategy.key === OPTION_PREMIUM_MOMENTUM_ID && !isOptionMode) {
    const error = new Error('Option Premium Momentum must be backtested on the selected option contract\'s premium candles. Provide execution_instrument_token.');
    error.status = 422;
    throw error;
  }
  const instrumentToken = isOptionMode ? Number(body.execution_instrument_token) : 99926000;
  const instrument = isOptionMode ? await one(`SELECT * FROM instruments WHERE instrument_token = $1`, [instrumentToken]) : null;
  const lotSize = instrument?.lot_size ? Number(instrument.lot_size) : 1;
  const instrumentLabel = isOptionMode
    ? `${instrument?.symbol ?? `Token ${instrumentToken}`} (option premium)`
    : 'NIFTY SPOT PROXY (index points, not option premium P&L)';

  const candles = await loadCandles(instrumentToken, interval, end.toISOString());
  if (candles.length < 50) {
    const error = new Error(`Need at least 50 stored ${timeframe} candles; only ${candles.length} are available.`);
    error.status = 409;
    throw error;
  }
  const indicatorSeries = precomputeIndicators(candles);
  const quantity = isOptionMode ? lotSize : 1;
  const dailyLossPct = body.daily_loss_pct > 0
    ? Number(body.daily_loss_pct)
    : (saved.capital > 0 ? Math.round((saved.max_daily_loss / saved.capital) * 10000) / 100 : 10);
  const maxDailyLoss = (capital * dailyLossPct) / 100;
  const trades = simulateStrategy({
    candles,
    indicatorSeries,
    strategy,
    start,
    end,
    quantity,
    stopPct,
    targetPct,
    trailConfig: { mode: trailingMode, trailing_stop_pct: trailingPct, atr_multiplier: trailingVolMultiplier },
    trailActivationPct,
    slippagePct,
    maxDailyLoss,
    maxTradesPerDay: body.max_trades_per_day > 0 ? Math.floor(Number(body.max_trades_per_day)) : saved.max_trades_per_day,
    holdMinutes: body.max_holding_minutes > 0 ? Number(body.max_holding_minutes) : saved.max_holding_minutes,
  });

  const metrics = computeBacktestMetrics(trades, capital);
  const configPayload = {
    strategy_id: strategy.id, strategy_name: strategy.name, strategy_version: STRATEGY_VERSION, timeframe, interval,
    capital, stop_loss_pct: stopPct, target_pct: targetPct, trailing_stop_pct: trailingPct,
    trailing_mode: trailingMode, trailing_vol_multiplier: trailingVolMultiplier, trail_activation_pct: trailActivationPct,
    slippage_pct: slippagePct, price_source: isOptionMode ? 'option_premium' : 'spot_proxy',
    instrument_token: instrumentToken, lot_size: lotSize,
  };

  await persistStrategyVersions();
  const runRes = await query(
    `INSERT INTO backtest_runs (strategy_key, timeframe, instrument_token, start_date, end_date, capital, stop_loss_pct, target_pct, status, metrics, config)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'completed',$9,$10) RETURNING *`,
    [
      strategy.name, timeframe, instrumentToken, start.toISOString().slice(0, 10), end.toISOString().slice(0, 10),
      capital, stopPct, targetPct, JSON.stringify(metrics), JSON.stringify(configPayload),
    ],
  );
  const run = runRes.rows[0];
  if (trades.length) {
    await transaction(async (client) => {
      for (const trade of trades) {
        await client.query(
          `INSERT INTO backtest_trades (run_id, entry_ts, exit_ts, quantity, entry_price, exit_price, gross_pnl, charges, net_pnl, exit_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [run.id, trade.entry_ts, trade.exit_ts, trade.quantity, trade.entry_price, trade.exit_price,
            trade.gross_pnl, trade.charges, trade.net_pnl, trade.exit_reason],
        );
      }
    });
  }
  await audit(actor, 'run_backtest', 'backtest_runs', run.id, { strategy: strategy.name, timeframe, trades: trades.length });

  const equityCurve = [];
  let cumulative = 0;
  for (const trade of trades) {
    cumulative += trade.net_pnl;
    equityCurve.push({ ts: trade.exit_ts, cumulative_net_pnl: round(cumulative) });
  }
  return {
    id: run.id,
    strategy: { id: strategy.id, name: strategy.name, version: STRATEGY_VERSION },
    timeframe,
    candles: candles.length,
    start: start.toISOString().slice(0, 10),
    end: end.toISOString().slice(0, 10),
    instrument: instrumentLabel,
    metrics,
    by_volatility: bucketMetrics(trades, capital),
    trades,
    equity_curve: equityCurve,
    note: isOptionMode
      ? 'Signals use stored option premium candles; fills use next-candle open with slippage and estimated charges (brokerage, taxes). Historical bid/ask, IV and Greeks are not available.'
      : 'Directional proxy only: P&L is in NIFTY index points, not option premium P&L. No future performance is implied.',
  };
}

function trailActivationSummary(trades, trailActivationPct, stopPct) {
  const total = trades.length;
  const reached = trades.filter((t) => t.trail_activated === true).length;
  const stopExits = trades.filter((t) => String(t.exit_reason || '').toUpperCase() === 'STOP_LOSS');
  const stopExitsWithoutActivation = stopExits.filter((t) => t.trail_activated !== true);
  const neverReached = stopExitsWithoutActivation.length > 0 && stopExitsWithoutActivation.length === stopExits.length;
  return {
    trades: total,
    trades_reached_activation: reached,
    trades_without_activation: total - reached,
    stop_exits: stopExits.length,
    stop_exits_without_activation: stopExitsWithoutActivation.length,
    never_reached_before_stop_exit: neverReached,
    warning: neverReached
      ? `No trade reached the +${trailActivationPct}% trail activation before its ${stopPct}% stop-loss exit. The trailing rule never set a stop, so this configuration acted as the plain stop loss.`
      : null,
  };
}

function addTradingDays(from, count) {
  const date = new Date(from);
  let left = Math.max(0, Math.floor(Number(count) || 0));
  while (left > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    const day = date.getUTCDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  return date;
}

// Sample readiness for the trailing comparison: how many stored days, candles
// and trades exist now, and how many more are needed before a comparison can
// pass the minimum sample rule. Purely advisory; it never changes thresholds.
export async function getTrailingReadiness({ timeframe = '5m', execution_instrument_token, dataset_mode = 'single' } = {}) {
  const isMulti = String(dataset_mode || 'single').toLowerCase() === 'multi_expiry';
  const token = Number(execution_instrument_token);
  if (!Number.isFinite(token) || token <= 0) {
    const error = new Error('execution_instrument_token is required for trailing comparison readiness.');
    error.status = 422;
    throw error;
  }
  const tf = String(timeframe || '5m');
  const interval = INTERVAL_MAP[tf];
  if (!interval) {
    const error = new Error(`Unsupported timeframe: ${tf}`);
    error.status = 422;
    throw error;
  }
  const saved = await computeRiskLimits('paper');
  const instrument = await one(`SELECT symbol, expiry FROM instruments WHERE instrument_token = $1`, [token]);
  const coverageRow = await one(
    `SELECT count(*)::int AS candles,
            count(DISTINCT (ts AT TIME ZONE 'Asia/Kolkata')::date)::int AS trading_days,
            min(ts) AS first_ts, max(ts) AS last_ts
       FROM candles
      WHERE instrument_token = $1 AND interval = $2 AND is_complete = true`,
    [token, interval],
  );
  let multi = null;
  let storedCandles = Number(coverageRow?.candles) || 0;
  let storedDays = Number(coverageRow?.trading_days) || 0;
  let firstTs = coverageRow?.first_ts ?? null;
  let lastTs = coverageRow?.last_ts ?? null;
  let symbolLabel = instrument?.symbol ?? `Token ${token}`;
  let expiries = instrument?.expiry ? [new Date(instrument.expiry).toISOString().slice(0, 10)] : [];
  if (isMulti) {
    multi = await loadMultiExpiryCandles({ referenceToken: token, interval, endIso: new Date().toISOString() });
    storedCandles = multi.candles.length;
    storedDays = multi.trading_days;
    firstTs = multi.candles[0]?.ts ?? null;
    lastTs = multi.candles.length ? multi.candles[multi.candles.length - 1].ts : null;
    expiries = multi.expiries;
    symbolLabel = `${multi.option_type} ${multi.target_strike} · ${multi.expiries.length} ${multi.expiries.length === 1 ? 'expiry' : 'expiries'} joined`;
  }
  const lastRun = isMulti
    ? await one(
      `SELECT id, created_at, status, metrics FROM backtest_runs
        WHERE instrument_token = $1 AND timeframe = $2 AND strategy_key LIKE 'TRAILING_COMPARISON:%'
          AND config->>'dataset_mode' = 'multi_expiry'
        ORDER BY id DESC LIMIT 1`,
      [token, tf],
    )
    : await one(
      `SELECT id, created_at, status, metrics FROM backtest_runs
        WHERE instrument_token = $1 AND timeframe = $2 AND strategy_key LIKE 'TRAILING_COMPARISON:%'
          AND COALESCE(config->>'dataset_mode', 'single') <> 'multi_expiry'
        ORDER BY id DESC LIMIT 1`,
      [token, tf],
    );
  let sample = null;
  if (lastRun?.metrics) {
    const metrics = typeof lastRun.metrics === 'string' ? JSON.parse(lastRun.metrics) : lastRun.metrics;
    const inSample = Number(metrics.in_sample?.trades ?? metrics.sample?.in_sample_trades ?? 0);
    const outOfSample = Number(metrics.out_of_sample?.trades ?? metrics.sample?.out_of_sample_trades ?? 0);
    sample = {
      run_id: lastRun.id,
      created_at: lastRun.created_at,
      status: lastRun.status,
      in_sample_trades: inSample,
      out_of_sample_trades: outOfSample,
      combined_trades: Number(metrics.combined?.trades ?? (inSample + outOfSample)),
    };
  }
  const candles = storedCandles;
  const tradingDays = storedDays;
  const avgCandlesPerDay = tradingDays > 0 ? Math.round((candles / tradingDays) * 100) / 100 : 0;
  const minTotal = MIN_VALIDATION_TRADES;
  const minOos = MIN_OOS_TRADES;
  const currentTotal = sample?.combined_trades ?? 0;
  const currentOos = sample?.out_of_sample_trades ?? 0;
  const sampleValid = currentTotal >= minTotal && currentOos >= minOos;
  const observedRate = tradingDays > 0 && currentTotal > 0 ? currentTotal / tradingDays : null;
  const maxTradesPerDay = Math.max(1, Number(saved.max_trades_per_day) || 1);
  const estimatedRate = observedRate != null && observedRate > 0 ? observedRate : maxTradesPerDay;
  const daysForTotal = Math.ceil(minTotal / estimatedRate);
  const oosDaysRequired = Math.ceil(minOos / estimatedRate);
  const daysForOosSplit = Math.ceil(oosDaysRequired / 0.3);
  const targetTradingDays = Math.max(20, daysForTotal, daysForOosSplit);
  const neededDays = Math.max(0, targetTradingDays - tradingDays);
  const dailyCandles = avgCandlesPerDay > 0 ? avgCandlesPerDay : 75;
  const neededCandles = Math.ceil(neededDays * dailyCandles);
  const neededTrades = sample ? Math.max(0, minTotal - currentTotal) : minTotal;
  const neededOosTrades = sample ? Math.max(0, minOos - currentOos) : minOos;
  const expiryDate = !isMulti && instrument?.expiry ? new Date(instrument.expiry) : null;
  const expiryValid = expiryDate && !Number.isNaN(expiryDate.getTime());
  const contractExpiry = expiryValid ? expiryDate.toISOString().slice(0, 10) : null;
  const targetDate = addTradingDays(new Date(), neededDays);
  const expiresBeforeTarget = Boolean(!isMulti && expiryValid && neededDays > 0 && expiryDate < targetDate);
  const messageParts = [];
  if (isMulti) {
    messageParts.push(`Multi-expiry mode joined ${multi.expiries.length} ${multi.expiries.length === 1 ? 'expiry' : 'expiries'}: ${multi.expiries.join(', ') || 'none'}. Each trading day uses the front expiry with stored candles for the nearest strike ${multi.target_strike} ${multi.option_type}.`);
  }
  if (sampleValid) {
    messageParts.push(`The latest comparison sample meets the minimum: ${currentTotal} total trade(s) and ${currentOos} out-of-sample trade(s).`);
  } else if (sample) {
    messageParts.push(`Latest sample: ${currentTotal}/${minTotal} total trades and ${currentOos}/${minOos} out-of-sample trades. Need ${neededTrades} more total trade(s) and ${neededOosTrades} more out-of-sample trade(s).`);
  } else {
    messageParts.push(`No comparison has been run yet. Need at least ${minTotal} total trades and ${minOos} out-of-sample trades.`);
  }
  if (neededDays > 0) {
    messageParts.push(`Archive target is ${targetTradingDays} trading days. About ${neededDays} more trading day(s) and ${neededCandles} more candle(s) are needed at ${Math.round(dailyCandles * 10) / 10} candles/day and about ${Math.round(estimatedRate * 100) / 100} trades/day.`);
  }
  if (expiresBeforeTarget) {
    messageParts.push(`This contract expires on ${contractExpiry}, before the estimated target date ${targetDate.toISOString().slice(0, 10)}. Use a longer-dated expiry or combine several weekly expiries.`);
  }
  return {
    timeframe: tf,
    dataset_mode: isMulti ? 'multi_expiry' : 'single',
    instrument_token: token,
    symbol: symbolLabel,
    expiries,
    contract_expiry: contractExpiry,
    expires_before_target: expiresBeforeTarget,
    estimated_target_date: targetDate.toISOString().slice(0, 10),
    stored: {
      candles,
      trading_days: tradingDays,
      avg_candles_per_day: avgCandlesPerDay,
      first_ts: firstTs,
      last_ts: lastTs,
    },
    latest_sample: sample,
    requirements: {
      minimum_total_trades: minTotal,
      minimum_out_of_sample_trades: minOos,
      archive_target_trading_days: targetTradingDays,
      max_trades_per_day: maxTradesPerDay,
    },
    needed: {
      trading_days: neededDays,
      candles: neededCandles,
      total_trades: neededTrades,
      out_of_sample_trades: neededOosTrades,
    },
    estimated_trades_per_day: Math.round(estimatedRate * 100) / 100,
    sample_valid: sampleValid,
    message: messageParts.join(' '),
  };
}

// Backtest every trailing-stop configuration on the same option-premium history
// with an in-sample / out-of-sample split. No configuration is auto-selected.
export async function runTrailingComparison(body = {}, actor = 'operator') {
  const datasetMode = String(body.dataset_mode || 'single').toLowerCase() === 'multi_expiry' ? 'multi_expiry' : 'single';
  if (datasetMode === 'multi_expiry') {
    if (body.execution_instrument_token == null && (body.option_type == null || body.strike == null)) {
      const error = new Error('Multi-expiry comparison needs execution_instrument_token, or option_type (CE/PE) and strike.');
      error.status = 422;
      throw error;
    }
  } else if (body.execution_instrument_token == null) {
    const error = new Error('Trailing-stop comparison requires stored option premium candles. Pass execution_instrument_token.');
    error.status = 422;
    throw error;
  }
  const strategy = getStrategy(body.strategy_id ?? 1);
  if (!strategy) {
    const error = new Error('Strategy not found.');
    error.status = 404;
    throw error;
  }
  const timeframe = String(body.timeframe || '5m');
  const interval = INTERVAL_MAP[timeframe];
  if (!interval) {
    const error = new Error(`Unsupported timeframe: ${timeframe}`);
    error.status = 422;
    throw error;
  }
  let instrumentToken = body.execution_instrument_token != null ? Number(body.execution_instrument_token) : null;
  let instrument = instrumentToken != null
    ? await one(`SELECT * FROM instruments WHERE instrument_token = $1`, [instrumentToken])
    : null;
  let lotSize = instrument?.lot_size ? Number(instrument.lot_size) : 1;
  // Empty or missing inputs fall back to the saved paper risk limits. They are
  // never replaced by hard-coded numbers.
  const saved = await computeRiskLimits('paper');
  const positive = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
  const capital = positive(body.capital, saved.capital);
  const stopPct = positive(body.stop_loss_pct, saved.stop_loss_pct);
  const targetPct = positive(body.target_pct, saved.target_pct);
  const trailActivationPct = positive(body.trail_activation_pct, saved.trail_activation_pct);
  const slippagePct = body.slippage_pct != null ? Math.max(0, Number(body.slippage_pct)) : (saved.slippage_pct ?? 0.25);
  const dailyLossPct = body.daily_loss_pct > 0
    ? Number(body.daily_loss_pct)
    : (saved.capital > 0 ? Math.round((saved.max_daily_loss / saved.capital) * 10000) / 100 : 10);
  const maxDailyLoss = (capital * dailyLossPct) / 100;
  const maxTradesPerDay = body.max_trades_per_day > 0 ? Math.floor(Number(body.max_trades_per_day)) : saved.max_trades_per_day;
  const end = body.end ? new Date(`${body.end}T23:59:59.999Z`) : new Date();
  let candles;
  let dataset;
  if (datasetMode === 'multi_expiry') {
    const multi = await loadMultiExpiryCandles({
      referenceToken: instrumentToken,
      optionType: body.option_type,
      strike: body.strike,
      interval,
      endIso: end.toISOString(),
    });
    candles = multi.candles;
    if (candles.length < 120) {
      const error = new Error(`Need at least 120 stored ${timeframe} option premium candles across joined expiries; only ${candles.length} are available.`);
      error.status = 409;
      throw error;
    }
    if (instrumentToken == null) {
      instrumentToken = multi.contracts[0]?.instrument_token ?? null;
      instrument = instrumentToken != null
        ? await one(`SELECT * FROM instruments WHERE instrument_token = $1`, [instrumentToken])
        : null;
    }
    lotSize = Number(multi.lot_size) || lotSize;
    dataset = {
      mode: 'multi_expiry',
      option_type: multi.option_type,
      target_strike: multi.target_strike,
      roll_rule: 'For each trading day, use the front (nearest) stored weekly expiry of the same option type with the strike nearest to the target strike. Each date appears once.',
      expiries: multi.expiries,
      trading_days: multi.trading_days,
      contracts: multi.contracts,
      lot_size: lotSize,
    };
  } else {
    candles = await loadCandles(instrumentToken, interval, end.toISOString());
    if (candles.length < 120) {
      const error = new Error(`Need at least 120 stored ${timeframe} option premium candles; only ${candles.length} are available.`);
      error.status = 409;
      throw error;
    }
    const expiry = instrument?.expiry ? new Date(instrument.expiry).toISOString().slice(0, 10) : null;
    dataset = {
      mode: 'single',
      option_type: instrument?.option_type ?? null,
      target_strike: instrument?.strike == null ? null : Number(instrument.strike),
      roll_rule: 'Single contract only; no expiry join.',
      expiries: expiry ? [expiry] : [],
      trading_days: new Set(candles.map((candle) => candleDateKey(candle.ts))).size,
      contracts: [{
        instrument_token: instrumentToken,
        symbol: instrument?.symbol ?? null,
        expiry,
        strike: instrument?.strike == null ? null : Number(instrument.strike),
        option_type: instrument?.option_type ?? null,
        lot_size: lotSize,
        candles: candles.length,
        trading_days: new Set(candles.map((candle) => candleDateKey(candle.ts))).size,
      }],
      lot_size: lotSize,
    };
  }
  const indicatorSeries = precomputeIndicators(candles);
  const splitIndex = Math.floor(candles.length * 0.7);
  const oosStart = new Date(candles[splitIndex].ts);
  const isEnd = new Date(oosStart.getTime() - 1);
  const startBound = body.start ? new Date(`${body.start}T00:00:00.000Z`) : null;
  const configs = trailingTestConfigs();
  const results = [];

  for (const config of configs) {
    const trailConfig = {
      mode: config.mode,
      trailing_stop_pct: config.trailing_stop_pct,
      atr_multiplier: config.atr_multiplier ?? 2,
    };
    const runWindow = (start, windowEnd) => {
      return simulateStrategy({
        candles, indicatorSeries, strategy, start, end: windowEnd, quantity: lotSize,
        stopPct, targetPct, trailConfig, trailActivationPct, slippagePct, maxDailyLoss, maxTradesPerDay,
      });
    };
    const isTrades = runWindow(startBound, isEnd);
    const oosTrades = runWindow(oosStart, end);
    const combined = [...isTrades, ...oosTrades];
    const inSample = computeBacktestMetrics(isTrades, capital);
    const outOfSample = computeBacktestMetrics(oosTrades, capital);
    const overall = computeBacktestMetrics(combined, capital);
    const sufficientSample = combined.length >= MIN_VALIDATION_TRADES && oosTrades.length >= MIN_OOS_TRADES;
    const status = sufficientSample ? 'EVALUATED' : 'REJECTED_SMALL_SAMPLE';
    const activation = trailActivationSummary(combined, trailActivationPct, stopPct);
    const configPayload = {
      kind: 'trailing_comparison', config_key: config.key, strategy_id: strategy.id, strategy_version: STRATEGY_VERSION,
      dataset_mode: datasetMode,
      dataset_summary: datasetMode === 'multi_expiry'
        ? { option_type: dataset.option_type, target_strike: dataset.target_strike, expiries: dataset.expiries, contracts: dataset.contracts.map((c) => c.symbol), trading_days: dataset.trading_days }
        : null,
      timeframe, instrument_token: instrumentToken, lot_size: lotSize, capital,
      stop_loss_pct: stopPct, target_pct: targetPct, trail_activation_pct: trailActivationPct,
      trailing_mode: config.mode, trailing_stop_pct: config.trailing_stop_pct, atr_multiplier: config.atr_multiplier ?? null,
      slippage_pct: slippagePct, daily_loss_pct: dailyLossPct, max_trades_per_day: maxTradesPerDay,
      split_index: splitIndex, in_sample_end: isEnd.toISOString(), out_of_sample_start: oosStart.toISOString(),
      sufficient_sample: sufficientSample, selection: 'not_auto_selected',
    };
    const metricsPayload = {
      in_sample: inSample, out_of_sample: outOfSample, combined: overall,
      by_volatility: { in_sample: bucketMetrics(isTrades, capital), out_of_sample: bucketMetrics(oosTrades, capital) },
      sample: { in_sample_trades: isTrades.length, out_of_sample_trades: oosTrades.length, minimum_total: MIN_VALIDATION_TRADES, minimum_out_of_sample: MIN_OOS_TRADES },
      trail_activation: activation,
      sufficient_sample: sufficientSample,
      status,
      rejection_reason: sufficientSample ? null : `Only ${isTrades.length} in-sample and ${oosTrades.length} out-of-sample trade(s); need ${MIN_VALIDATION_TRADES} total and ${MIN_OOS_TRADES} out-of-sample.`,
    };
    await persistStrategyVersions();
    const runRes = await query(
      `INSERT INTO backtest_runs (strategy_key, timeframe, instrument_token, start_date, end_date, capital, stop_loss_pct, target_pct, status, metrics, config)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [
        `TRAILING_COMPARISON:${config.key}`, timeframe, instrumentToken,
        (startBound ?? new Date(candles[0].ts)).toISOString().slice(0, 10), end.toISOString().slice(0, 10),
        capital, stopPct, targetPct, status, JSON.stringify(metricsPayload), JSON.stringify(configPayload),
      ],
    );
    results.push({ run_id: runRes.rows[0].id, config: config.key, ...config, ...metricsPayload });
  }
  // Explain identical rows so a user does not mistake them for a tested result.
  const signatures = results.map((row) => JSON.stringify([
    row.in_sample?.trades, row.in_sample?.net_pnl,
    row.out_of_sample?.trades, row.out_of_sample?.net_pnl,
    row.combined?.trades, row.combined?.net_pnl,
  ]));
  const identicalResults = results.length > 1 && new Set(signatures).size === 1;
  const anyActivation = results.some((row) => (row.trail_activation?.trades_reached_activation ?? 0) > 0);
  const neverReachedConfigs = results
    .filter((row) => row.trail_activation?.never_reached_before_stop_exit)
    .map((row) => row.config);
  const identicalExplanation = identicalResults
    ? (anyActivation
      ? 'All configurations produced identical trades and net results in this sample. Trades reached trail activation, but the trailing rules still gave the same exit.'
      : `All configurations produced identical trades and net results because no trade reached the +${trailActivationPct}% trail activation before exit. The trailing stop never moved, so every configuration used only the ${stopPct}% stop loss.`)
    : null;

  await audit(actor, 'run_trailing_comparison', 'backtest_runs', null, {
    instrument_token: instrumentToken, timeframe, dataset_mode: datasetMode, expiries: dataset.expiries, configs: configs.map((c) => c.key),
  });
  return {
    strategy: { id: strategy.id, name: strategy.name, version: STRATEGY_VERSION },
    dataset_mode: datasetMode,
    dataset,
    instrument: datasetMode === 'multi_expiry'
      ? `${dataset.option_type} ${dataset.target_strike} · ${dataset.expiries.length} ${dataset.expiries.length === 1 ? 'expiry' : 'expiries'} joined`
      : (instrument?.symbol ?? `Token ${instrumentToken}`),
    timeframe,
    candles: candles.length,
    in_sample_end: isEnd.toISOString(),
    out_of_sample_start: oosStart.toISOString(),
    execution: {
      brokerage_and_taxes: 'NSE NIFTY option charge table (stored per trade)',
      slippage_pct: slippagePct,
      daily_loss_pct: dailyLossPct,
      max_trades_per_day: maxTradesPerDay,
      entry_fill: 'next candle open',
      note: 'Indicators use only candles up to each decision candle. ATR for the volatility trail uses only completed candles.',
    },
    results,
    analysis: {
      identical_results: identicalResults,
      explanation: identicalExplanation,
      stop_loss_pct: stopPct,
      trail_activation_pct: trailActivationPct,
      never_reached_before_stop_exit: neverReachedConfigs,
    },
    selection: null,
    note: 'No trailing configuration is selected automatically. Treat results with insufficient sample size as unvalidated. Past data does not guarantee future results.',
  };
}

export async function listBacktestRuns() {
  const rows = await many(`SELECT * FROM backtest_runs ORDER BY id DESC LIMIT 50`);
  return rows.map((row) => ({
    id: row.id,
    strategy: row.strategy_key,
    timeframe: row.timeframe,
    start_date: row.start_date ? new Date(row.start_date).toISOString().slice(0, 10) : null,
    end_date: row.end_date ? new Date(row.end_date).toISOString().slice(0, 10) : null,
    capital: row.capital == null ? null : Number(row.capital),
    status: row.status,
    metrics: row.metrics,
    config: row.config,
    created_at: row.created_at,
  }));
}

export function strategyConfigPayload() {
  return { strategies: getStrategies(), intervals: INTERVAL_MAP };
}
