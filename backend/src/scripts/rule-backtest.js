// Backtest the 22 Dec risk-rule changes on stored 5-minute NIFTY option candles.
// Replays the engine entry path causally (spot direction -> nearest ATM option
// -> option technical check -> position plan) and compares exit/entry rules.
// Reads DB only; writes nothing.
import { many, closePool } from '../db.js';
import { computeIndicatorSet } from '../lib/indicators.js';
import { estimateOptionCharges } from '../lib/charges.js';
import { analyzeUnderlying } from '../services/analysis/regime.service.js';
import { analyzeOptionContract } from '../services/analysis/optionAnalysis.service.js';
import { evaluateStrikeSuitability } from '../services/analysis/selection.service.js';
import { buildPositionPlan } from '../services/risk.service.js';
import { computeTrailingStop } from '../services/trailingStop.service.js';

const CAPITAL = 10000;
const LOT = 65;
const SLIP = 0.25;
const SPOT_TOKEN = '99926000';
const IST_OFFSET_MS = 330 * 60000;

const round2 = (v) => (v == null ? null : Math.round(Number(v) * 100) / 100);
const istDateKey = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
});
const istTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false,
});
function istMinutes(ms) {
  const [h, m] = istTime.format(new Date(ms)).split(':').map(Number);
  return h * 60 + m;
}
function utcForIst(dateKey, mins) {
  const [y, m, d] = dateKey.split('-').map(Number);
  return Date.UTC(y, m - 1, d, 0, mins) - IST_OFFSET_MS;
}

const OLD_RULES = {
  name: 'old',
  riskPct: 7,
  stopLossPct: 10,
  targetPct: 40,
  trailActivationPct: 20,
  trailingStopPct: 25,
  trailingMode: 'ratchet',
  maxHolding: 90,
  maxTradesPerDay: 2,
  useAtr: false,
  stopAtrMultiplier: 1.5,
  stopAtrMaxPct: 20,
  closeConfirm: false,
  confirmBufferPct: 2,
  breakevenActivationPct: null,
  antiSpike: false,
  spikeAtrMultiple: 2,
  spikePullbackPct: 3,
  targetHold: false,
  remainingDailyLoss: false,
};

const NEW_RULES = {
  name: 'new',
  riskPct: 10,
  stopLossPct: 10,
  targetPct: 40,
  trailActivationPct: 10,
  trailingStopPct: 25,
  trailingMode: 'ratchet',
  maxHolding: 240,
  maxTradesPerDay: 2,
  useAtr: true,
  stopAtrMultiplier: 1.5,
  stopAtrMaxPct: 20,
  closeConfirm: true,
  confirmBufferPct: 2,
  breakevenActivationPct: 8,
  antiSpike: true,
  spikeAtrMultiple: 2,
  spikePullbackPct: 3,
  targetHold: true,
  remainingDailyLoss: true,
};

// Adjusted profile proposed by the stored-data backtest: lower per-trade risk.
const FINAL_RULES = { ...NEW_RULES, name: 'final (risk 6%)', riskPct: 6 };

function makeLimits(r) {
  const riskBudget = round2((CAPITAL * r.riskPct) / 100);
  return {
    capital: CAPITAL,
    max_capital_per_trade: CAPITAL,
    max_daily_loss: round2((CAPITAL * 10) / 100),
    risk_budget: riskBudget,
    risk_per_trade_pct: r.riskPct,
    stop_loss_pct: r.stopLossPct,
    target_pct: r.targetPct,
    trail_activation_pct: r.trailActivationPct,
    trailing_stop_pct: r.trailingStopPct,
    trailing_mode: r.trailingMode,
    trailing_vol_multiplier: 2,
    slippage_pct: SLIP,
    stop_atr_multiplier: r.stopAtrMultiplier,
    stop_atr_max_pct: r.stopAtrMaxPct,
    stop_confirm_buffer_pct: r.confirmBufferPct,
    breakeven_activation_pct: r.breakevenActivationPct,
    entry_spike_atr_multiple: r.spikeAtrMultiple,
    entry_spike_pullback_pct: r.spikePullbackPct,
    max_holding_minutes: r.maxHolding,
    max_trades_per_day: r.maxTradesPerDay,
    quality_min_score: 55,
  };
}

const spotRows = await many(
  `SELECT ts, open, high, low, close, volume FROM candles
    WHERE instrument_token = $1 AND interval = 'FIVE_MINUTE' AND is_complete = true
    ORDER BY ts ASC`,
  [SPOT_TOKEN],
);
const spotCandles = spotRows.map((r) => ({
  ts: new Date(r.ts).getTime(), open: +r.open, high: +r.high, low: +r.low, close: +r.close, volume: +r.volume || 0,
}));
const spotByTs = new Map(spotCandles.map((c) => [c.ts, c]));

const optRows = await many(
  `SELECT i.instrument_token, i.symbol, i.expiry, i.strike, i.option_type, i.lot_size,
          c.ts, c.open, c.high, c.low, c.close, c.volume
     FROM instruments i
     JOIN candles c ON c.instrument_token = i.instrument_token
    WHERE i.option_type IN ('CE','PE') AND i.expiry IS NOT NULL
      AND c.interval = 'FIVE_MINUTE' AND c.is_complete = true
    ORDER BY i.instrument_token, c.ts ASC`,
);
const contractsByToken = new Map();
for (const r of optRows) {
  const token = String(r.instrument_token);
  if (!contractsByToken.has(token)) {
    contractsByToken.set(token, {
      token,
      symbol: r.symbol,
      expiry: new Date(r.expiry).toISOString().slice(0, 10),
      strike: Number(r.strike),
      option_type: r.option_type,
      lot_size: Number(r.lot_size) || LOT,
      candles: [],
      byTs: new Map(),
    });
  }
  const c = {
    ts: new Date(r.ts).getTime(), open: +r.open, high: +r.high, low: +r.low, close: +r.close, volume: +r.volume || 0,
  };
  const contract = contractsByToken.get(token);
  contract.candles.push(c);
  contract.byTs.set(c.ts, c);
}
const contracts = [...contractsByToken.values()];
const tradingDays = [...new Set(
  optRows.map((r) => istDateKey.format(new Date(r.ts))),
)].sort();

function candlesUpTo(contract, tsMs) {
  // Binary search last index with candle.ts <= tsMs.
  const arr = contract.candles;
  let lo = 0; let hi = arr.length - 1; let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].ts <= tsMs) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return idx < 0 ? [] : arr.slice(0, idx + 1);
}

let cachedSpot = [];
let cachedSpotIdx = -1;
function spotUpTo(tsMs) {
  while (cachedSpotIdx + 1 < spotCandles.length && spotCandles[cachedSpotIdx + 1].ts <= tsMs) {
    cachedSpotIdx += 1;
  }
  cachedSpot = spotCandles.slice(0, cachedSpotIdx + 1);
  return cachedSpot;
}

function computeMetrics(trades) {
  const wins = trades.filter((t) => t.net_pnl > 0);
  const losses = trades.filter((t) => t.net_pnl < 0);
  const grossProfit = trades.reduce((s, t) => s + Math.max(0, t.net_pnl), 0);
  const grossLoss = Math.abs(trades.reduce((s, t) => s + Math.min(0, t.net_pnl), 0));
  const net = trades.reduce((s, t) => s + t.net_pnl, 0);
  let peak = 0; let eq = 0; let dd = 0;
  for (const t of trades) { eq += t.net_pnl; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  const reasons = {};
  for (const t of trades) reasons[t.exit_reason] = (reasons[t.exit_reason] ?? 0) + 1;
  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    win_rate_pct: trades.length ? round2((wins.length / trades.length) * 100) : null,
    gross_profit: round2(grossProfit),
    gross_loss: round2(grossLoss),
    net_pnl: round2(net),
    charges: round2(trades.reduce((s, t) => s + t.charges, 0)),
    profit_factor: grossLoss > 0 ? round2(grossProfit / grossLoss) : null,
    avg_win: wins.length ? round2(grossProfit / wins.length) : null,
    avg_loss: losses.length ? round2(-grossLoss / losses.length) : null,
    max_drawdown: round2(dd),
    avg_holding_min: trades.length ? round2(trades.reduce((s, t) => s + t.holding_min, 0) / trades.length) : null,
    exit_reasons: reasons,
  };
}

function runScenario(rules, { verbose = false } = {}) {
  const limits = makeLimits(rules);
  const trades = [];
  const blocked = { anti_spike: 0, risk_or_affordability: 0, no_contract: 0, no_signal: 0, plan_blocked_contract: 0, reasons: { no_history: 0, no_next: 0, strike: 0, status: 0, score: 0, momentum: 0, relation: 0 } };

  for (const day of tradingDays) {
    let tradesToday = 0;
    let dayPnl = 0;
    let open = null;
    const dayTrades = [];

    for (let mins = 9 * 60 + 20; mins <= 15 * 60 + 30; mins += 5) {
      const t = utcForIst(day, mins);
      const priorTs = t - 5 * 60000;
      const priorAt = (ms) => istMinutes(ms);

      // ---- Manage an open position with the candle that just closed ----
      if (open) {
        const candle = open.contract.byTs.get(priorTs);
        if (candle) {
          const effStop = Math.max(open.initialStop, open.trail ?? 0);
          let exitPrice = null;
          let exitReason = null;
          const isTrail = open.trail != null && open.trail >= open.initialStop;

          // 1. Stop / trailing stop (highest priority). An immediate stop exits
          // at the stop level, or at the candle open if price gapped past it.
          if (candle.low <= effStop) {
            const immediateFill = Math.min(effStop, candle.open);
            if (!rules.closeConfirm) {
              exitPrice = immediateFill;
              exitReason = isTrail ? 'TRAILING_STOP' : 'STOP_LOSS';
            } else {
              const disaster = effStop * (1 - rules.confirmBufferPct / 100);
              if (candle.low <= disaster) {
                // Breach beyond the buffer exits intrabar, before the close.
                exitPrice = Math.min(disaster, candle.open);
                exitReason = isTrail ? 'TRAILING_STOP' : 'STOP_LOSS';
              } else if (candle.close <= effStop) {
                // Confirmed close below stop: exit at the close.
                exitPrice = candle.close;
                exitReason = isTrail ? 'TRAILING_STOP' : 'STOP_LOSS';
              }
              // else: wick below stop, close above stop -> hold
            }
          }
          // 2. Target.
          if (exitPrice == null && candle.high >= open.target) {
            const trailProtects = rules.targetHold && open.trail != null && open.trail >= open.entry;
            if (!trailProtects) {
              exitPrice = open.target;
              exitReason = 'TARGET';
            }
          }
          // 3. Max holding.
          if (exitPrice == null && (t - open.entryTime) / 60000 >= rules.maxHolding) {
            exitPrice = candle.close;
            exitReason = 'MAX_HOLDING_DURATION';
          }
          // 4. End of day.
          if (exitPrice == null && priorAt(t) >= 15 * 60 + 5) {
            exitPrice = candle.close;
            exitReason = 'EOD_EXIT';
          }

          if (exitPrice != null) {
            const exitFill = exitPrice * (1 - SLIP / 100);
            const gross = (exitFill - open.entryFill) * open.qty;
            const charges = estimateOptionCharges({ premium: open.entryFill, quantity: open.qty, side: 'BUY' })
              + estimateOptionCharges({ premium: exitFill, quantity: open.qty, side: 'SELL' });
            const net = gross - charges;
            dayPnl += net;
            tradesToday += 0;
            const trade = {
              day,
              symbol: open.contract.symbol,
              side: open.contract.option_type,
              entry_time: new Date(open.entryTime).toISOString(),
              exit_time: new Date(t).toISOString(),
              entry: round2(open.entryFill),
              exit: round2(exitFill),
              qty: open.qty,
              lots: open.lots,
              initial_stop: round2(open.initialStop),
              stop_basis: open.stopBasis,
              atr: open.atr == null ? null : round2(open.atr),
              target: round2(open.target),
              trail: open.trail == null ? null : round2(open.trail),
              highest: round2(open.highest),
              exit_reason: exitReason,
              charges: round2(charges),
              net_pnl: round2(net),
              holding_min: Math.round((t - open.entryTime) / 60000),
            };
            trades.push(trade);
            dayTrades.push(trade);
            if (verbose) console.log('TRADE', JSON.stringify(trade));
            open = null;
            continue;
          }

          // Still open: update highest and trailing/breakeven stop for next candle.
          open.highest = Math.max(open.highest, candle.high);
          const atrNow = open.atr;
          const nextStop = computeTrailingStop({
            mode: rules.trailingMode,
            entry: open.entry,
            initialStop: open.initialStop,
            highest: open.highest,
            currentStop: open.trail,
            activationPrice: open.activation,
            trailActivationPct: rules.trailActivationPct,
            breakevenActivationPct: rules.breakevenActivationPct,
            breakevenPrice: open.entry,
            trailingStopPct: rules.trailingStopPct,
            atr: atrNow,
            atrMultiplier: 2,
          });
          if (nextStop.changed && nextStop.stop != null && (open.trail == null || nextStop.stop > open.trail)) {
            open.trail = nextStop.stop;
          }
        }
        continue;
      }

      // ---- Flat: look for an entry ----
      if (tradesToday >= rules.maxTradesPerDay) continue;
      if (priorAt(t) < 10 * 60) continue; // no trade before 10:00 IST
      if (priorAt(t) >= 15 * 60) continue; // no new entry from 15:00 IST
      if (dayPnl <= -limits.max_daily_loss) continue;

      const nifty = spotUpTo(priorTs);
      if (nifty.length < 40) continue;
      const niftyAnalysis = analyzeUnderlying(nifty, { now: new Date(t), requiredLookback: 40 });
      if (niftyAnalysis.status !== 'READY' || !['bullish', 'bearish'].includes(niftyAnalysis.direction)) {
        blocked.no_signal += 1;
        continue;
      }
      const side = niftyAnalysis.direction === 'bullish' ? 'CE' : 'PE';
      const spotCandle = spotByTs.get(priorTs) ?? nifty[nifty.length - 1];
      const spot = spotCandle.close;

      // Nearest strike to spot that has a full 40-candle history and an entry candle.
      const candidates = contracts
        .filter((c) => c.option_type === side && c.expiry >= day)
        .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
      let chosen = null;
      let optionAnalysis = null;
      let nextCandle = null;
      for (const contract of candidates.slice(0, 6)) {
        const history = candlesUpTo(contract, priorTs);
        if (history.length < 40) { blocked.reasons.no_history += 1; continue; }
        const next = contract.byTs.get(t);
        if (!next) { blocked.reasons.no_next += 1; continue; }
        const last = history[history.length - 1];
        const quote = {
          ltp: last.close, ask: last.close, bid: last.close, volume: last.volume,
          exchangeTimestamp: new Date(priorTs + 300000).toISOString(),
          receivedTimestamp: new Date(priorTs + 300000).toISOString(),
        };
        const strikeCheck = evaluateStrikeSuitability({
          side, strike: contract.strike, spot, expiry: contract.expiry, now: new Date(t), quote,
          limits: {
            minPremium: 0, maxPremium: 0, maxOtmPct: 2, maxBreakevenMovePct: 2.5,
            minDaysToExpiry: 0, minAbsDelta: 0.25, maxAbsDelta: 0.85,
          },
        });
        if (!strikeCheck.ok) { blocked.reasons.strike += 1; continue; }
        const analysis = analyzeOptionContract({
          contract, candles: history, quote, freshness: { status: 'FRESH', ageSeconds: 0 },
          niftyDirection: niftyAnalysis.direction, niftyDirectionScore: niftyAnalysis.direction_scores?.[side] ?? null,
          now: new Date(t), requiredCandles: 40,
        });
        if (analysis.status !== 'READY') { blocked.reasons.status += 1; continue; }
        if ((analysis.option_technical_score ?? 0) < 55) { blocked.reasons.score += 1; continue; }
        if (analysis.option_momentum_pct == null || analysis.option_momentum_pct <= 0) { blocked.reasons.momentum += 1; continue; }
        if (analysis.signal_relationship && /PREMIUM DIVERGENCE|NOT ALIGNED/.test(analysis.signal_relationship)) { blocked.reasons.relation += 1; continue; }
        chosen = contract;
        optionAnalysis = analysis;
        nextCandle = next;
        break;
      }
      if (!chosen) { blocked.no_contract += 1; continue; }

      const atr = rules.useAtr ? (optionAnalysis.indicators?.atr14 ?? null) : null;
      const entryOpen = nextCandle.open;
      const entryFill = entryOpen * (1 + SLIP / 100);

      // Anti-spike entry rule (new): block chasing the top of an impulse candle.
      if (rules.antiSpike && atr != null) {
        const history = candlesUpTo(chosen, priorTs);
        const last = history[history.length - 1];
        const range = last.high - last.low;
        const rangeMultiple = range / atr;
        const pullbackPct = last.high > 0 ? ((last.high - entryOpen) / last.high) * 100 : 0;
        if (range >= rules.spikeAtrMultiple * atr && pullbackPct < rules.spikePullbackPct) {
          blocked.anti_spike += 1;
          continue;
        }
      }

      const remainingDailyLoss = rules.remainingDailyLoss
        ? Math.max(0, round2(limits.max_daily_loss + Math.min(0, dayPnl)))
        : null;
      const plan = buildPositionPlan({
        limits,
        entryPremium: entryOpen,
        lotSize: chosen.lot_size,
        mode: 'paper',
        atr,
        remainingDailyLoss,
      });
      if (!plan.ok) {
        blocked.risk_or_affordability += 1;
        continue;
      }

      tradesToday += 1;
      open = {
        contract: chosen,
        entry: entryFill,
        entryFill,
        entryTime: t,
        qty: plan.quantity,
        lots: plan.lots,
        initialStop: plan.stop_loss,
        stopBasis: plan.stop_basis,
        atr,
        target: plan.target,
        activation: round2(entryFill * (1 + rules.trailActivationPct / 100)),
        trail: null,
        highest: entryFill,
      };
    }

    // Close any position still open at the end of the day's grid.
    if (open) {
      const last = open.contract.candles.filter((c) => istDateKey.format(new Date(c.ts)) === day).pop();
      const exitPrice = last ? last.close : open.entryFill;
      const exitFill = exitPrice * (1 - SLIP / 100);
      const gross = (exitFill - open.entryFill) * open.qty;
      const charges = estimateOptionCharges({ premium: open.entryFill, quantity: open.qty, side: 'BUY' })
        + estimateOptionCharges({ premium: exitFill, quantity: open.qty, side: 'SELL' });
      const net = gross - charges;
      const trade = {
        day, symbol: open.contract.symbol, side: open.contract.option_type,
        entry_time: new Date(open.entryTime).toISOString(), exit_time: new Date().toISOString(),
        entry: round2(open.entryFill), exit: round2(exitFill), qty: open.qty, lots: open.lots,
        initial_stop: round2(open.initialStop), stop_basis: open.stopBasis,
        atr: open.atr == null ? null : round2(open.atr), target: round2(open.target),
        trail: open.trail == null ? null : round2(open.trail), highest: round2(open.highest),
        exit_reason: 'WINDOW_END', charges: round2(charges), net_pnl: round2(net),
        holding_min: Math.round((Date.now() - open.entryTime) / 60000),
      };
      trades.push(trade);
      if (verbose) console.log('TRADE', JSON.stringify(trade));
    }
  }

  const metrics = computeMetrics(trades);
  return { rules: rules.name, metrics, blocked, trades };
}

function summarize(label, result) {
  const m = result.metrics;
  console.log(`\n=== ${label} ===`);
  console.log(JSON.stringify({
    trades: m.trades, wins: m.wins, losses: m.losses, win_rate_pct: m.win_rate_pct,
    net_pnl: m.net_pnl, gross_profit: m.gross_profit, gross_loss: m.gross_loss,
    profit_factor: m.profit_factor, avg_win: m.avg_win, avg_loss: m.avg_loss,
    max_drawdown: m.max_drawdown, charges: m.charges, avg_holding_min: m.avg_holding_min,
    exit_reasons: m.exit_reasons, blocked: result.blocked,
  }, null, 2));
}

const verbose = process.argv.includes('--verbose');
const oldRes = runScenario(OLD_RULES, { verbose });
const newRes = runScenario(NEW_RULES, { verbose });
const finalRes = runScenario(FINAL_RULES, { verbose });
summarize('OLD RULES (pre-22 Dec fix)', oldRes);
summarize('NEW RULES (migration 008)', newRes);
summarize('FINAL RULES (risk 6%, other new rules)', finalRes);

if (process.argv.includes('--sweep')) {
  // One-factor-at-a-time variants around the new profile.
  const variants = [
    ['risk 4%', { ...NEW_RULES, name: 'risk 4%', riskPct: 4 }],
    ['risk 5%', { ...NEW_RULES, name: 'risk 5%', riskPct: 5 }],
    ['risk 6%, buf 0', { ...NEW_RULES, name: 'risk 6%, buf 0', riskPct: 6, closeConfirm: false }],
    ['risk 6%, buf 1%', { ...NEW_RULES, name: 'risk 6%, buf 1%', riskPct: 6, confirmBufferPct: 1 }],
    ['risk 6%, no ATR', { ...NEW_RULES, name: 'risk 6%, no ATR', riskPct: 6, useAtr: false }],
    ['risk 7%, buf 0', { ...NEW_RULES, name: 'risk 7%, buf 0', riskPct: 7, closeConfirm: false }],
    ['risk 7%, buf 1%', { ...NEW_RULES, name: 'risk 7%, buf 1%', riskPct: 7, confirmBufferPct: 1 }],
    ['risk 6%', { ...NEW_RULES, name: 'risk 6%', riskPct: 6 }],
    ['risk 7%', { ...NEW_RULES, name: 'risk 7%', riskPct: 7 }],
    ['risk 8%', { ...NEW_RULES, name: 'risk 8%', riskPct: 8 }],
    ['risk 10%', { ...NEW_RULES, name: 'risk 10%', riskPct: 10 }],
    ['no ATR stop', { ...NEW_RULES, name: 'no ATR stop', useAtr: false }],
    ['ATR x1.0', { ...NEW_RULES, name: 'ATR x1.0', stopAtrMultiplier: 1.0 }],
    ['ATR x2.0', { ...NEW_RULES, name: 'ATR x2.0', stopAtrMultiplier: 2.0 }],
    ['ATR x2.5', { ...NEW_RULES, name: 'ATR x2.5', stopAtrMultiplier: 2.5 }],
    ['ATR max 15%', { ...NEW_RULES, name: 'ATR max 15%', stopAtrMaxPct: 15 }],
    ['ATR max 25%', { ...NEW_RULES, name: 'ATR max 25%', stopAtrMaxPct: 25 }],
    ['no close-confirm', { ...NEW_RULES, name: 'no close-confirm', closeConfirm: false }],
    ['confirm buffer 1%', { ...NEW_RULES, name: 'confirm buffer 1%', confirmBufferPct: 1 }],
    ['confirm buffer 3%', { ...NEW_RULES, name: 'confirm buffer 3%', confirmBufferPct: 3 }],
    ['no breakeven', { ...NEW_RULES, name: 'no breakeven', breakevenActivationPct: null }],
    ['breakeven 5%', { ...NEW_RULES, name: 'breakeven 5%', breakevenActivationPct: 5 }],
    ['breakeven 10%', { ...NEW_RULES, name: 'breakeven 10%', breakevenActivationPct: 10 }],
    ['no anti-spike', { ...NEW_RULES, name: 'no anti-spike', antiSpike: false }],
    ['spike 1.5x, 2%', { ...NEW_RULES, name: 'spike 1.5x, 2%', spikeAtrMultiple: 1.5, spikePullbackPct: 2 }],
    ['spike 2.5x, 4%', { ...NEW_RULES, name: 'spike 2.5x, 4%', spikeAtrMultiple: 2.5, spikePullbackPct: 4 }],
    ['trail act 8%', { ...NEW_RULES, name: 'trail act 8%', trailActivationPct: 8 }],
    ['trail act 15%', { ...NEW_RULES, name: 'trail act 15%', trailActivationPct: 15 }],
    ['trail act 20%', { ...NEW_RULES, name: 'trail act 20%', trailActivationPct: 20 }],
    ['trail 15%', { ...NEW_RULES, name: 'trail 15%', trailingStopPct: 15 }],
    ['trail 20%', { ...NEW_RULES, name: 'trail 20%', trailingStopPct: 20 }],
    ['trail 30%', { ...NEW_RULES, name: 'trail 30%', trailingStopPct: 30 }],
    ['fixed trail 25%', { ...NEW_RULES, name: 'fixed trail 25%', trailingMode: 'fixed_pct', trailingStopPct: 25 }],
    ['no target hold', { ...NEW_RULES, name: 'no target hold', targetHold: false }],
    ['max hold 90', { ...NEW_RULES, name: 'max hold 90', maxHolding: 90 }],
    ['no remaining-loss cap', { ...NEW_RULES, name: 'no remaining-loss cap', remainingDailyLoss: false }],
    ['diag: no trade cap', { ...NEW_RULES, name: 'diag: no trade cap', maxTradesPerDay: 99, remainingDailyLoss: false, riskPct: 6, confirmBufferPct: 1 }],
  ];
  console.log('\n=== ONE-FACTOR SWEEP ===');
  for (const [label, rules] of variants) {
    const res = runScenario(rules);
    const m = res.metrics;
    console.log(`${label.padEnd(24)} trades=${String(m.trades).padStart(2)} win%=${String(m.win_rate_pct ?? '-').padStart(5)} net=${String(m.net_pnl).padStart(9)} pf=${String(m.profit_factor ?? '-').padStart(4)} dd=${String(m.max_drawdown).padStart(8)} exits=${JSON.stringify(m.exit_reasons)}`);
  }
}

await closePool();
