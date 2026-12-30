// Backtest the 22 Dec risk-rule changes on stored 5-minute NIFTY option candles.
// Replays the engine entry path causally (spot direction -> nearest ATM option
// -> option technical check -> position plan) and compares exit/entry rules.
// Reads DB only; writes nothing.
import { many, one, closePool } from '../db.js';
import { computeIndicatorSet, atr as atrSeries } from '../lib/indicators.js';
import { estimateOptionCharges } from '../lib/charges.js';
import { analyzeUnderlying } from '../services/analysis/regime.service.js';
import { analyzeOptionContract } from '../services/analysis/optionAnalysis.service.js';
import { evaluateStrikeSuitability, scanSide, selectFinalSide } from '../services/analysis/selection.service.js';
import { generateSignal } from '../services/analysis/signal.service.js';
import { classifyMarketCondition, analyzeOptionPremium } from '../services/analysis/marketAnalysis.service.js';
import { computeTradeQualityScore, getQualityWeights } from '../services/analysis/qualityScore.service.js';
import { buildPositionPlan, computeRiskLimits, remainingDailyLossBudget } from '../services/risk.service.js';
import { config } from '../config.js';
import { canEnterNewTrade } from '../lib/time.js';
import { getPaperAccountSnapshot } from '../services/ledger.service.js';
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
  `SELECT i.instrument_token, i.symbol, i.expiry::text AS expiry_text, i.strike, i.option_type, i.lot_size,
          c.ts, c.open, c.high, c.low, c.close, c.volume, c.open_interest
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
      instrument_token: Number(r.instrument_token),
      name: 'NIFTY',
      instrument_type: 'OPTIDX',
      tick_size: 0.05,
      symbol: r.symbol,
      expiry: String(r.expiry_text).slice(0, 10),
      strike: Number(r.strike),
      option_type: r.option_type,
      lot_size: Number(r.lot_size) || LOT,
      candles: [],
      byTs: new Map(),
      days: new Set(),
    });
  }
  const c = {
    ts: new Date(r.ts).getTime(), open: +r.open, high: +r.high, low: +r.low, close: +r.close,
    volume: +r.volume || 0, open_interest: r.open_interest == null ? null : +r.open_interest,
  };
  const contract = contractsByToken.get(token);
  contract.candles.push(c);
  contract.byTs.set(c.ts, c);
  contract.days.add(istDateKey.format(new Date(c.ts)));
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
const postMarketMode = process.argv.includes('--post-market');
if (!postMarketMode) {
  const oldRes = runScenario(OLD_RULES, { verbose });
  const newRes = runScenario(NEW_RULES, { verbose });
  const finalRes = runScenario(FINAL_RULES, { verbose });
  summarize('OLD RULES (pre-22 Dec fix)', oldRes);
  summarize('NEW RULES (migration 008)', newRes);
  summarize('FINAL RULES (risk 6%, other new rules)', finalRes);
}

if (process.argv.includes('--sweep') && !postMarketMode) {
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

if (postMarketMode) {
  // Test the 28 Dec post-market loss-prevention recommendations on stored data
  // with the saved paper limits. Read-only: no strategy or config is changed.
  // The entry path reuses the live agent functions (scanSide -> selectFinalSide
  // -> generateSignal -> market condition -> quality score -> gate -> plan) on
  // causal slices of stored candles. Live quotes and bid/ask are not stored,
  // so each quote uses the next 5-minute candle open (or the last close) and
  // fresh liquidity fields from the last completed candle.
  const saved = await computeRiskLimits('paper');
  const weights = await getQualityWeights();
  const actualTrades = await many(
    `SELECT to_char(j.entry_time AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD') AS day,
            to_char(j.entry_time AT TIME ZONE 'Asia/Kolkata','HH24:MI') AS t,
            j.symbol, j.option_type, round(j.net_pnl::numeric, 2)::float AS net_pnl,
            d.market_condition->>'condition' AS cond
       FROM trade_journal j LEFT JOIN trade_decisions d ON d.id = j.decision_id
      WHERE j.mode = 'paper' ORDER BY j.entry_time`,
  );
  const isStopLike = (reason) => ['STOP_LOSS', 'TRAILING_STOP', 'BREAKEVEN_STOP'].includes(String(reason || '').toUpperCase());
  const hhmm = (value) => {
    const [h, m] = String(value || '15:05').split(':').map(Number);
    return (Number.isFinite(h) ? h : 15) * 60 + (Number.isFinite(m) ? m : 5);
  };
  const sliceUpTo = (arr, cutoff, limit) => {
    let lo = 0; let hi = arr.length - 1; let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].ts <= cutoff) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (idx < 0) return [];
    return arr.slice(Math.max(0, idx + 1 - limit), idx + 1);
  };
  const spotDayCount = new Map();
  for (const c of spotCandles) {
    const k = istDateKey.format(new Date(c.ts));
    spotDayCount.set(k, (spotDayCount.get(k) ?? 0) + 1);
  }
  const liveDays = [...new Set(contracts.flatMap((c) => [...c.days]))]
    .filter((d) => (spotDayCount.get(d) ?? 0) >= 40).sort();
  const contractsForDay = (day) => {
    const expiry = [...new Set(contracts.filter((c) => c.expiry >= day && c.days.has(day)).map((c) => c.expiry))].sort()[0];
    return expiry ? contracts.filter((c) => c.expiry === expiry && c.days.has(day)) : [];
  };
  const saveResults = process.argv.includes('--save');
  const targetDay = process.env.REPLAY_REPORT_DAY
    || [...new Set(actualTrades.map((trade) => trade.day))].sort().pop()
    || liveDays[liveDays.length - 1]
    || null;
  if (saveResults) {
    if (process.env.REPLAY_ONLY_BASE) throw new Error('--save needs the full scenario set; remove REPLAY_ONLY_BASE.');
    if (!targetDay) throw new Error('No target day is available for saving backtest results.');
    const reportRow = await one(`SELECT id FROM post_market_reports WHERE day = $1 AND mode = 'paper'`, [targetDay]);
    if (!reportRow) throw new Error(`No stored paper post-market report for ${targetDay}. Run the analysis first.`);
  }

  async function runLiveGateScenario(rules) {
    const trades = [];
    const blocked = { condition: 0, quality: 0, gate: 0, no_contract: 0, no_signal: 0, plan: 0, risk_budget: 0, momentum_guard: 0 };
    const guardBlocked = [];
    const dayFilter = process.env.REPLAY_DAYS ? process.env.REPLAY_DAYS.split(',') : null;
    const dayList = dayFilter ? liveDays.filter((d) => dayFilter.includes(d)) : liveDays;

    for (const day of dayList) {
      const dayContracts = contractsForDay(day);
      if (!dayContracts.length) continue;
      const expiry = dayContracts[0].expiry;
      const contractByToken = new Map(dayContracts.map((c) => [String(c.instrument_token), c]));
      // Opening paper capital for the day from the paper ledger (same source as
      // the live risk state): configured capital plus cash entries and prior P&L.
      const snapshot = await getPaperAccountSnapshot(day);
      const openingCapital = Number(snapshot.configured) > 0 ? Number(snapshot.configured) : Number(saved.capital);
      const dayLimits = await computeRiskLimits('paper', { openingCapital, capitalSource: 'paper_ledger' });
      const limits = {
        ...dayLimits,
        trail_activation_pct: rules.trailActivationPct ?? dayLimits.trail_activation_pct,
        trailing_stop_pct: rules.trailingStopPct ?? dayLimits.trailing_stop_pct,
        trailing_mode: rules.trailingMode ?? dayLimits.trailing_mode,
      };
      // Read-only scenario overrides for limit analysis. Production settings are not changed.
      if (rules.maxDailyLossPct != null) {
        limits.max_daily_loss = round2((openingCapital * Number(rules.maxDailyLossPct)) / 100);
        limits.max_daily_loss_pct = Number(rules.maxDailyLossPct);
      }
      if (rules.riskPerTradePct != null) {
        limits.risk_per_trade_pct = Number(rules.riskPerTradePct);
        limits.risk_budget = round2((openingCapital * Number(rules.riskPerTradePct)) / 100);
      }
      if (rules.breakevenActivationPct !== undefined) limits.breakeven_activation_pct = rules.breakevenActivationPct;
      if (rules.allowReentryAfterStop != null) limits.allow_reentry_after_stop = Boolean(rules.allowReentryAfterStop);
      if (rules.reentryCooldownMinutes != null) limits.reentry_cooldown_minutes = Number(rules.reentryCooldownMinutes);
      if (rules.qualityMinScore != null) limits.quality_min_score = Number(rules.qualityMinScore);
      const slipPct = Number(limits.slippage_pct ?? 0.25);
      const dayTradesStart = trades.length;
      let tradesToday = 0;
      let dayPnl = 0;
      let lastExit = null;
      let consecutiveLosses = 0;
      let open = null;

      const closeOpen = (exitPrice, exitReason, exitMs) => {
        const exitFill = round2(exitPrice * (1 - slipPct / 100));
        const exitCharges = estimateOptionCharges({ premium: exitFill, quantity: open.qty, side: 'SELL' });
        const charges = round2(open.entryCharges + exitCharges);
        const gross = round2((exitFill - open.entry) * open.qty);
        const net = round2(gross - charges);
        // Excursion metrics during the actual holding window (descriptive only).
        const holdCandles = open.contract.candles.filter((c) => c.ts >= open.entryTime && c.ts <= exitMs);
        let mfe = open.entry;
        let mae = open.entry;
        let profitBars = 0;
        for (const hc of holdCandles) {
          if (hc.high > mfe) mfe = hc.high;
          if (hc.low < mae) mae = hc.low;
          if (hc.close > open.entry) profitBars += 1;
        }
        const mfeUp = mfe - open.entry;
        const capturePct = exitFill > open.entry
          ? (mfeUp > 0 ? round2(((exitFill - open.entry) / mfeUp) * 100) : null)
          : 0;
        const trade = {
          day, symbol: open.symbol, side: open.side,
          entry_time: new Date(open.entryTime).toISOString(), exit_time: new Date(exitMs).toISOString(),
          entry: round2(open.entry), exit: exitFill, qty: open.qty,
          initial_stop: round2(open.initialStop), trail: open.trail == null ? null : round2(open.trail),
          highest: round2(open.highest), target: round2(open.target),
          exit_reason: exitReason, charges, net_pnl: net,
          holding_min: Math.round((exitMs - open.entryTime) / 60000),
          condition: open.condition, quality: open.quality, guard: open.guard ?? null,
          mfe: round2(mfe), mae: round2(mae),
          mfe_pct: round2((mfeUp / open.entry) * 100),
          mae_pct: round2(((open.entry - mae) / open.entry) * 100),
          capture_pct: capturePct,
          time_in_profit_pct: holdCandles.length ? round2((profitBars / holdCandles.length) * 100) : null,
        };
        trades.push(trade);
        if (verbose) console.log('TRADE', JSON.stringify(trade));
        dayPnl = round2(dayPnl + net);
        lastExit = { ms: exitMs, reason: exitReason };
        consecutiveLosses = net < 0 ? consecutiveLosses + 1 : 0;
        open = null;
      };

      for (let mins = 9 * 60 + 20; mins <= 15 * 60 + 30; mins += 5) {
        const t = utcForIst(day, mins);
        const priorTs = t - 5 * 60000;
        const nowDate = new Date(t);

        if (open) {
          const candle = open.contract.byTs.get(priorTs);
          if (candle) {
            const history = sliceUpTo(open.contract.candles, priorTs, 80);
            const optionIndicators = history.length ? computeIndicatorSet(history) : null;
            let atrPrev = null;
            if (history.length > 1) {
              const series = atrSeries(history.slice(0, -1), 14);
              atrPrev = series[series.length - 1] ?? null;
            }
            let niftyLive = null;
            const niftyCandles = sliceUpTo(spotCandles, priorTs, 200);
            if (niftyCandles.length >= config.niftyCandleLookback) {
              niftyLive = analyzeUnderlying(niftyCandles, { requiredLookback: config.niftyCandleLookback, now: nowDate });
            }
            const effStop = Math.max(open.initialStop, open.trail ?? 0);
            let exitPrice = null;
            let exitReason = null;
            const closeConfirm = Boolean(rules.closeConfirmStops);
            // Stop / trailing stop (highest priority). Optional close confirmation
            // only exits when the candle closes beyond the stop.
            if (candle.low <= effStop && (!closeConfirm || candle.close <= effStop)) {
              exitPrice = closeConfirm ? candle.close : Math.min(effStop, candle.open);
              const isBreakeven = open.trail != null && open.trail > open.initialStop && open.trail <= open.entry;
              const isTrailing = !isBreakeven && open.trail != null && open.trail >= open.initialStop;
              exitReason = isBreakeven ? 'BREAKEVEN_STOP' : (isTrailing ? 'TRAILING_STOP' : 'STOP_LOSS');
            }
            if (exitPrice == null && candle.high >= open.target) { exitPrice = open.target; exitReason = 'TARGET'; }
            if (exitPrice == null && limits.max_holding_minutes != null && (t - open.entryTime) / 60000 >= Number(limits.max_holding_minutes)) {
              exitPrice = candle.close; exitReason = 'MAX_HOLDING_DURATION';
            }
            if (exitPrice == null && istMinutes(t) >= hhmm(limits.eod_exit_time || '15:05')) {
              exitPrice = candle.close; exitReason = 'EOD_EXIT';
            }
            const trendMode = rules.trendExit ?? 'current';
            if (exitPrice == null && trendMode !== 'off' && niftyLive && niftyLive.status === 'READY' && niftyLive.indicators) {
              const ind = niftyLive.indicators;
              const against = (open.side === 'CE' && niftyLive.direction === 'bearish') || (open.side === 'PE' && niftyLive.direction === 'bullish');
              const supertrendAgainst = ind.supertrend_direction === (open.side === 'CE' ? -1 : 1);
              const emaAgainst = ind.ema7 != null && ind.ema21 != null
                && (open.side === 'CE' ? ind.ema7 < ind.ema21 : ind.ema7 > ind.ema21);
              if (trendMode === 'current' && against && supertrendAgainst) {
                exitPrice = candle.close; exitReason = 'UNDERLYING_TREND_REVERSAL';
              } else if (trendMode === 'ema' && emaAgainst) {
                exitPrice = candle.close; exitReason = 'EMA_TREND_REVERSAL';
              } else if (trendMode === 'direction' && against) {
                exitPrice = candle.close; exitReason = 'UNDERLYING_TREND_REVERSAL';
              }
            }
            const momThreshold = rules.momentumExitThreshold === undefined ? -3 : rules.momentumExitThreshold;
            const premiumMomentum = optionIndicators?.premium_momentum_5_pct ?? null;
            if (exitPrice == null && momThreshold != null && premiumMomentum != null && premiumMomentum <= momThreshold) {
              exitPrice = candle.close; exitReason = 'OPTION_MOMENTUM_DETERIORATION';
            }
            const atrNow = optionIndicators?.atr14 ?? null;
            if (exitPrice == null && rules.volExit !== false && atrNow != null && atrPrev != null && atrPrev > 0 && atrNow < atrPrev * 0.65 && candle.close <= open.entry) {
              exitPrice = candle.close; exitReason = 'VOLATILITY_CONTRACTION';
            }
            if (exitPrice != null) { closeOpen(exitPrice, exitReason, t); continue; }
            open.highest = Math.max(open.highest, candle.high);
            if (rules.trailEnabled !== false) {
              const nextStop = computeTrailingStop({
                mode: limits.trailing_mode || 'fixed_pct',
                entry: open.entry, initialStop: open.initialStop, highest: open.highest, currentStop: open.trail,
                activationPrice: open.activation,
                trailActivationPct: limits.trail_activation_pct,
                breakevenActivationPct: limits.breakeven_activation_pct ?? null,
                breakevenPrice: open.entry,
                trailingStopPct: limits.trailing_stop_pct,
                atr: atrNow,
                atrMultiplier: limits.trailing_vol_multiplier ?? 2,
              });
              if (nextStop.changed && nextStop.stop != null && (open.trail == null || nextStop.stop > open.trail)) open.trail = nextStop.stop;
            }
          }
          continue;
        }

        // Entry gate: the same checks as evaluateEntryGate for paper mode.
        const session = canEnterNewTrade(nowDate);
        if (!session.allowed) { blocked.gate += 1; continue; }
        if (rules.noEntryBeforeMin != null && istMinutes(t) < Number(rules.noEntryBeforeMin)) { blocked.gate += 1; continue; }
        if (consecutiveLosses >= Number(limits.max_consecutive_losses ?? 5)) { blocked.gate += 1; continue; }
        if (tradesToday >= Number(limits.max_trades_per_day)) { blocked.gate += 1; continue; }
        if (Number(limits.max_daily_loss) > 0 && dayPnl <= -Number(limits.max_daily_loss)) { blocked.gate += 1; continue; }
        if (lastExit && isStopLike(lastExit.reason)) {
          if (!limits.allow_reentry_after_stop) { blocked.gate += 1; continue; }
          const elapsed = (t - lastExit.ms) / 60000;
          if (elapsed >= 0 && elapsed < Number(limits.reentry_cooldown_minutes ?? 0)) { blocked.gate += 1; continue; }
        }

        const niftyCandles = sliceUpTo(spotCandles, priorTs, 200);
        if (niftyCandles.length < config.niftyCandleLookback) continue;
        const niftyAnalysis = analyzeUnderlying(niftyCandles, { requiredLookback: config.niftyCandleLookback, now: nowDate });
        const lastSpot = niftyCandles[niftyCandles.length - 1];
        const nextSpot = spotByTs.get(t);
        const spot = nextSpot ? nextSpot.open : lastSpot.close;

        const dataSource = {
          getCandles: async (token) => {
            const c = contractByToken.get(String(token));
            return c ? sliceUpTo(c.candles, priorTs, 200) : [];
          },
          getQuote: async (token) => {
            const c = contractByToken.get(String(token));
            if (!c) return { quote: null, freshness: { status: 'MISSING', ageSeconds: null } };
            const nextCandle = c.byTs.get(t);
            const prevCandle = sliceUpTo(c.candles, priorTs, 1)[0] ?? null;
            if (!nextCandle && !prevCandle) return { quote: null, freshness: { status: 'MISSING', ageSeconds: null } };
            const px = nextCandle ? nextCandle.open : prevCandle.close;
            return {
              quote: {
                ltp: px, bid: px, ask: px,
                volume: prevCandle?.volume ?? nextCandle?.volume ?? 0,
                openInterest: prevCandle?.open_interest ?? nextCandle?.open_interest ?? 0,
                changeInOpenInterest: 0,
                exchangeTimestamp: new Date(t).toISOString(),
                impliedVolatility: null, delta: null, gamma: null, theta: null, vega: null,
              },
              freshness: { status: 'FRESH', ageSeconds: 0 },
            };
          },
        };

        const availableCapital = round2(openingCapital + dayPnl);
        const remainingDailyLoss = remainingDailyLossBudget({ day_pnl: dayPnl }, limits);
        const scanArgs = {
          contracts: dayContracts, expiry, spot, capital: availableCapital,
          maxCapitalPerTrade: limits.max_capital_per_trade, niftyAnalysis, now: nowDate,
          riskBlockers: [], riskLimits: limits, remainingDailyLoss, dataSource,
        };
        const [ceScan, peScan] = await Promise.all([
          scanSide({ side: 'CE', ...scanArgs }),
          scanSide({ side: 'PE', ...scanArgs }),
        ]);
        const finalSide = selectFinalSide(ceScan, peScan);
        const chosenScan = finalSide === 'CE' ? ceScan : finalSide === 'PE' ? peScan : null;
        const chosenRow = chosenScan?.selection?.analysis_contract ?? null;
        if (!chosenRow) {
          blocked.no_contract += 1;
          const riskScans = [ceScan, peScan].filter((s) => s?.selection?.status === 'NO_ELIGIBLE_CONTRACT'
            && /exceeds the risk budget/.test(String(s?.selection?.reason || '')));
          if (riskScans.length) {
            blocked.risk_budget += 1;
            if (process.env.REPLAY_RISK_DEBUG) console.log('RISK_BLOCK', day, istTime.format(nowDate), riskScans.map((s) => `${s.side}: ${s.selection.reason}`).join(' | '));
          }
          continue;
        }
        const ceAnalysis = ceScan.selection?.status === 'SELECTED' ? ceScan.selection.analysis_contract?.analysis ?? null : null;
        const peAnalysis = peScan.selection?.status === 'SELECTED' ? peScan.selection.analysis_contract?.analysis ?? null : null;
        const signal = generateSignal({ niftyAnalysis, ceAnalysis, peAnalysis, expiry, now: nowDate });
        if (signal.final_decision === 'NO_TRADE') { blocked.no_signal += 1; continue; }

        const side = chosenRow.option_type;
        const chosenCandles = await dataSource.getCandles(chosenRow.instrument_token);
        const { quote: chosenQuote } = await dataSource.getQuote(chosenRow.instrument_token);
        const premiumEngine = analyzeOptionPremium({ candles: chosenCandles, quote: chosenQuote, optionType: side, now: nowDate });
        const marketCondition = classifyMarketCondition({
          niftyAnalysis, niftyCandles, optionPremium: premiumEngine, premiumCandles: chosenCandles, now: nowDate,
        });
        const quality = computeTradeQualityScore({
          side, niftyAnalysis,
          optionAnalysis: side === 'CE' ? ceAnalysis : peAnalysis,
          premiumEngine, marketCondition, weights,
        });
        if (quality.total != null && quality.total < Number(limits.quality_min_score ?? 55)) { blocked.quality += 1; continue; }
        if (rules.blockConditions?.includes(marketCondition.condition)) {
          blocked.condition += 1;
          if (verbose) console.log('BLOCKED_BY_CONDITION', day, istTime.format(nowDate), side, chosenRow.symbol, marketCondition.condition, 'q', quality.total);
          continue;
        }
        const entryPremium = Number(chosenScan.selection.premium);
        // Shadow momentum-divergence check. Compares the live entry premium with
        // the close of the last completed 5-minute candle. The replay quote is
        // the next candle open and is always fresh; missing data blocks.
        let guardData = null;
        if (rules.momentumGuard || rules.momentumShadow) {
          const gCandles = await dataSource.getCandles(chosenRow.instrument_token);
          const gLast = gCandles.length ? gCandles[gCandles.length - 1] : null;
          const gLastClose = gLast && Number(gLast.close) > 0 ? Number(gLast.close) : null;
          const gLive = Number(chosenScan.selection.premium);
          const gValid = Number.isFinite(gLive) && gLive > 0 && gLastClose != null;
          const gDiv = gValid ? round2(((gLive - gLastClose) / gLastClose) * 100) : null;
          const gReentry = Boolean(lastExit && isStopLike(lastExit.reason));
          const gMom = chosenRow.option_momentum_pct ?? chosenRow.analysis?.option_momentum_pct ?? null;
          const gMomAt = chosenRow.analysis?.last_candle_at ?? gLast?.ts ?? null;
          guardData = {
            live_premium: Number.isFinite(gLive) ? gLive : null,
            last_closed_at: gLast?.ts != null ? new Date(gLast.ts).toISOString() : null,
            last_closed_close: gLastClose,
            divergence_pct: gDiv,
            signal_momentum_pct: gMom == null ? null : round2(gMom),
            signal_momentum_candle_at: gMomAt == null ? null : new Date(gMomAt).toISOString(),
            is_reentry_after_stop: gReentry,
            would_block: {
              A5: !gValid || gDiv <= -5,
              B75: !gValid || gDiv <= -7.5,
              C10: !gValid || gDiv <= -10,
              D5_reentry: !gValid || (gReentry && gDiv <= -5),
            },
          };
          if (rules.momentumGuard) {
            const g = rules.momentumGuard;
            const applies = g.mode === 'all' || gReentry;
            const fails = !gValid || gDiv <= -Number(g.thresholdPct);
            if (applies && fails) {
              blocked.momentum_guard += 1;
              guardBlocked.push({ day, time: istTime.format(nowDate), symbol: chosenRow.symbol, side, quality: quality.total, condition: marketCondition.condition, ...guardData });
              if (process.env.REPLAY_GUARD_DEBUG) console.log('GUARD_BLOCK', day, istTime.format(nowDate), side, chosenRow.symbol, JSON.stringify(guardData));
              continue;
            }
          }
        }
        const atrVal = chosenRow.analysis?.indicators?.atr14 ?? null;
        const plan = buildPositionPlan({
          limits, entryPremium, lotSize: chosenRow.lot_size, mode: 'paper', atr: atrVal, remainingDailyLoss,
        });
        if (!plan.ok) { blocked.plan += 1; blocked.risk_budget += 1; continue; }
        tradesToday += 1;
        open = {
          contract: contractByToken.get(String(chosenRow.instrument_token)) ?? chosenRow,
          symbol: chosenRow.symbol, side, entryTime: t, entry: entryPremium,
          qty: plan.quantity, initialStop: plan.stop_loss, target: plan.target,
          activation: plan.trail_activation, trail: null, highest: entryPremium,
          condition: marketCondition.condition, quality: quality.total, guard: guardData,
          entryCharges: estimateOptionCharges({ premium: entryPremium, quantity: plan.quantity, side: 'BUY' }),
        };
        if (verbose) console.log('ENTRY', day, istTime.format(nowDate), side, chosenRow.symbol, 'at', entryPremium, 'q', quality.total, marketCondition.condition, 'stop', plan.stop_loss);
      }

      if (open) {
        const lastCandle = sliceUpTo(open.contract.candles, utcForIst(day, 15 * 60 + 30), 1)[0];
        closeOpen(lastCandle ? lastCandle.close : open.entry, 'WINDOW_END', lastCandle ? lastCandle.ts : utcForIst(day, 15 * 60 + 30));
      }
      if (process.env.REPLAY_DEBUG) {
        const dm = computeMetrics(trades.slice(dayTradesStart));
        console.log(`DAY ${day} opening=${openingCapital} expiry=${expiry} contracts=${dayContracts.length} trades=${dm.trades} net=${dm.net_pnl} exits=${JSON.stringify(dm.exit_reasons)}`);
      }
    }
    return { rules: rules.name, metrics: computeMetrics(trades), blocked, trades, guardBlocked };
  }

  const labMetrics = (res, baseCapital) => {
    const trades = res.trades;
    const byDay = new Map();
    for (const t of trades) byDay.set(t.day, round2((byDay.get(t.day) ?? 0) + t.net_pnl));
    const dayList = liveDays.map((d) => ({ day: d, pnl: byDay.get(d) ?? 0, traded: byDay.has(d) }));
    const tradedDays = dayList.filter((d) => d.traded);
    const losingDays = dayList.filter((d) => d.pnl < 0);
    let maxConsecTrades = 0; let runT = 0;
    for (const t of trades) { if (t.net_pnl < 0) { runT += 1; maxConsecTrades = Math.max(maxConsecTrades, runT); } else runT = 0; }
    let maxConsecDays = 0; let runD = 0;
    for (const d of dayList) { if (d.pnl < 0) { runD += 1; maxConsecDays = Math.max(maxConsecDays, runD); } else runD = 0; }
    const mean = (arr) => (arr.length ? round2(arr.reduce((s, v) => s + v, 0) / arr.length) : null);
    const m = res.metrics;
    const heldMinutes = trades.reduce((s, t) => s + (t.holding_min ?? 0), 0);
    const profitMinutes = trades.reduce((s, t) => s + (t.holding_min ?? 0) * ((t.time_in_profit_pct ?? 0) / 100), 0);
    return {
      ...m,
      trading_days: liveDays.length,
      days_with_trades: tradedDays.length,
      losing_days: losingDays.length,
      losing_days_of_traded: tradedDays.length ? round2((tradedDays.filter((d) => d.pnl < 0).length / tradedDays.length) * 100) : null,
      losing_days_list: losingDays.map((d) => `${d.day}:${d.pnl}`),
      worst_day: dayList.length ? Math.min(...dayList.map((d) => d.pnl)) : null,
      max_consecutive_losing_trades: maxConsecTrades,
      max_consecutive_losing_days: maxConsecDays,
      risk_budget_blocks: res.blocked.risk_budget,
      return_on_capital_pct: round2((m.net_pnl / baseCapital) * 100),
      net_over_max_dd: m.max_drawdown > 0 ? round2(m.net_pnl / m.max_drawdown) : null,
      avg_mfe_pct: mean(trades.map((t) => t.mfe_pct)),
      avg_mae_pct: mean(trades.map((t) => t.mae_pct)),
      avg_capture_of_mfe_pct: mean(trades.filter((t) => t.capture_pct != null).map((t) => t.capture_pct)),
      avg_loss_vs_mae_pct: mean(trades.filter((t) => t.net_pnl < 0 && t.mae_pct > 0).map((t) => (t.mae_pct > 0 ? round2((((t.entry - t.exit) / t.entry) * 100 / t.mae_pct) * 100) : null))),
      time_in_profit_pct: heldMinutes > 0 ? round2((profitMinutes / heldMinutes) * 100) : null,
      day_pnls: dayList,
    };
  };
  const labOnly = process.env.LAB_ONLY ? process.env.LAB_ONLY.split(',').map((s) => s.trim().toLowerCase()) : null;
  const labSelected = (label) => !labOnly || labOnly.some((part) => label.toLowerCase().includes(part));

  if (process.argv.includes('--risk-matrix')) {
    // Read-only limit analysis: 3 daily-loss limits x 3 per-trade risk limits.
    // No production setting is changed.
    const baseCapital = Number(saved.capital) > 0 ? Number(saved.capital) : CAPITAL;
    const only = process.env.REPLAY_MATRIX ? process.env.REPLAY_MATRIX.split(',').map((s) => s.trim()) : null;
    const combos = [];
    for (const dailyPct of [10, 12, 15]) {
      for (const riskPct of [6, 7, 8]) {
        if (only && !only.includes(`${dailyPct}:${riskPct}`)) continue;
        combos.push({ name: `daily ${dailyPct}% / risk ${riskPct}%`, maxDailyLossPct: dailyPct, riskPerTradePct: riskPct });
      }
    }
    const extend = (res) => {
      const trades = res.trades;
      const byDay = new Map();
      for (const t of trades) byDay.set(t.day, round2((byDay.get(t.day) ?? 0) + t.net_pnl));
      const dayList = liveDays.map((d) => ({ day: d, pnl: byDay.get(d) ?? 0, traded: byDay.has(d) }));
      const losingDays = dayList.filter((d) => d.pnl < 0);
      let maxConsecTrades = 0; let runT = 0;
      for (const t of trades) { if (t.net_pnl < 0) { runT += 1; maxConsecTrades = Math.max(maxConsecTrades, runT); } else runT = 0; }
      let maxConsecDays = 0; let runD = 0;
      for (const d of dayList) { if (d.pnl < 0) { runD += 1; maxConsecDays = Math.max(maxConsecDays, runD); } else runD = 0; }
      const m = res.metrics;
      return {
        ...m,
        trading_days: liveDays.length,
        days_with_trades: dayList.filter((d) => d.traded).length,
        losing_days: losingDays.length,
        losing_day_pct: dayList.length ? round2((losingDays.length / dayList.length) * 100) : null,
        losing_days_list: losingDays.map((d) => `${d.day}:${d.pnl}`),
        max_consecutive_losing_trades: maxConsecTrades,
        max_consecutive_losing_days: maxConsecDays,
        risk_budget_blocks: res.blocked.risk_budget,
        return_on_capital_pct: round2((m.net_pnl / baseCapital) * 100),
        net_over_max_dd: m.max_drawdown > 0 ? round2(m.net_pnl / m.max_drawdown) : null,
        day_pnls: dayList,
      };
    };
    console.log('\n=== RISK LIMIT MATRIX (paper replay, read-only) ===');
    console.log(`days=${liveDays.join(', ')} opening_capital=${baseCapital}`);
    const matrix = [];
    for (const combo of combos) {
      const started = Date.now();
      const res = await runLiveGateScenario(combo);
      const m = extend(res);
      matrix.push({ combo, metrics: m, trades: res.trades });
      console.log(`\n${combo.name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
      console.log(`MATRIX_JSON ${JSON.stringify({ scenario: combo.name, ...m, trades: res.trades.map((t) => ({ day: t.day, entry_time: istTime.format(new Date(t.entry_time)), symbol: t.symbol, side: t.side, entry: t.entry, exit: t.exit, exit_reason: t.exit_reason, net_pnl: t.net_pnl, qty: t.qty })) })}`);
    }
    await closePool();
    process.exit(0);
  }

  if (process.argv.includes('--exit-lab') || process.argv.includes('--entry-filters')) {
    // Read-only exit / entry-filter lab. Entry gate and risk limits stay on
    // the saved live values. Production settings are not changed.
    const baseCapital = Number(saved.capital) > 0 ? Number(saved.capital) : CAPITAL;
    const exitVariants = [
      ['A baseline (live rules)', {}],
      ['A1 no breakeven', { breakevenActivationPct: null }],
      ['B1 activation 15%', { trailActivationPct: 15 }],
      ['B2 activation 20%', { trailActivationPct: 20 }],
      ['C1 ratchet 30%', { trailingStopPct: 30 }],
      ['C2 ratchet 40%', { trailingStopPct: 40 }],
      ['C3 ratchet 50%', { trailingStopPct: 50 }],
      ['C4 fixed trail 25%', { trailingMode: 'fixed_pct', trailingStopPct: 25 }],
      ['E trend+EMA+momentum exit only (no trail/BE)', { trailEnabled: false, breakevenActivationPct: null }],
      ['E2 EMA7/21 cross exit only (no trail/BE/momentum)', { trailEnabled: false, breakevenActivationPct: null, trendExit: 'ema', momentumExitThreshold: null }],
      ['F wide trail (act15 ratchet40, no BE) + trend', { trailActivationPct: 15, trailingStopPct: 40, breakevenActivationPct: null }],
      ['F2 wide trail (act15 ratchet40, no BE) + trend, no momentum exit', { trailActivationPct: 15, trailingStopPct: 40, breakevenActivationPct: null, momentumExitThreshold: null }],
      ['A2 close-confirm stops (no intrabar exits)', { closeConfirmStops: true }],
    ];
    const entryFilters = [
      ['baseline', {}],
      ['block HIGH_VOLATILITY entries', { blockConditions: ['HIGH_VOLATILITY'] }],
      ['no re-entry after stop', { allowReentryAfterStop: false }],
      ['cooldown 15 min after stop', { reentryCooldownMinutes: 15 }],
      ['no entry before 10:15', { noEntryBeforeMin: 10 * 60 + 15 }],
      ['quality min 65', { qualityMinScore: 65 }],
      ['block HIGH_VOLATILITY + no re-entry after stop', { blockConditions: ['HIGH_VOLATILITY'], allowReentryAfterStop: false }],
    ];
    const runExitLab = process.argv.includes('--exit-lab');
    const list = runExitLab ? exitVariants : entryFilters;
    console.log(`\n=== ${runExitLab ? 'EXIT LAB' : 'ENTRY FILTER LAB'} (paper replay, read-only) ===`);
    console.log(`days=${liveDays.join(', ')} opening_capital=${baseCapital}`);
    for (const [label, overrides] of list) {
      if (!labSelected(label)) continue;
      const started = Date.now();
      const res = await runLiveGateScenario({ name: label, ...overrides });
      const m = labMetrics(res, baseCapital);
      console.log(`\n${label} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
      console.log(`${runExitLab ? 'EXIT_JSON' : 'FILTER_JSON'} ${JSON.stringify({ scenario: label, ...m, trades: res.trades.map((t) => ({ day: t.day, entry_time: istTime.format(new Date(t.entry_time)), exit_time: istTime.format(new Date(t.exit_time)), symbol: t.symbol, side: t.side, entry: t.entry, exit: t.exit, exit_reason: t.exit_reason, net_pnl: t.net_pnl, qty: t.qty, holding_min: t.holding_min, mfe_pct: t.mfe_pct, mae_pct: t.mae_pct, capture_pct: t.capture_pct, time_in_profit_pct: t.time_in_profit_pct, condition: t.condition })) })}`);
    }
    await closePool();
    process.exit(0);
  }

  if (process.argv.includes('--momentum-guard')) {
    // Read-only test of the stale-momentum guard. Entry/exit rules and limits
    // stay on the saved live values. No production setting is changed.
    const baseCapital = Number(saved.capital) > 0 ? Number(saved.capital) : CAPITAL;
    const guardScenarios = [
      ['baseline (shadow only)', { momentumShadow: true }],
      ['Guard A: live 5% below last closed candle (all)', { momentumGuard: { thresholdPct: 5, mode: 'all' } }],
      ['Guard B: live 7.5% below last closed candle (all)', { momentumGuard: { thresholdPct: 7.5, mode: 'all' } }],
      ['Guard C: live 10% below last closed candle (all)', { momentumGuard: { thresholdPct: 10, mode: 'all' } }],
      ['Guard D: 5% on re-entry after stop only', { momentumGuard: { thresholdPct: 5, mode: 'reentry' } }],
    ];
    console.log('\n=== MOMENTUM DIVERGENCE GUARD LAB (paper replay, read-only) ===');
    console.log(`days=${liveDays.join(', ')} opening_capital=${baseCapital}`);
    for (const [label, overrides] of guardScenarios) {
      if (!labSelected(label)) continue;
      const started = Date.now();
      const res = await runLiveGateScenario({ name: label, ...overrides });
      const m = labMetrics(res, baseCapital);
      console.log(`\n${label} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
      console.log(`GUARD_JSON ${JSON.stringify({ scenario: label, guard_blocks: res.blocked.momentum_guard, guard_blocked: res.guardBlocked ?? [], ...m, trades: res.trades.map((t) => ({ day: t.day, entry_time: istTime.format(new Date(t.entry_time)), symbol: t.symbol, side: t.side, entry: t.entry, exit: t.exit, exit_reason: t.exit_reason, net_pnl: t.net_pnl, guard: t.guard ?? null })) })}`);
    }
    await closePool();
    process.exit(0);
  }

  const scenarios = [
    ['baseline (same gate as live agent)', { name: 'baseline' }],
    ['block SUDDEN_REVERSAL', { name: 'block SUDDEN_REVERSAL', blockConditions: ['SUDDEN_REVERSAL'] }],
    ['block SUDDEN_REVERSAL + SIDEWAYS', { name: 'block SUDDEN_REVERSAL + SIDEWAYS', blockConditions: ['SUDDEN_REVERSAL', 'SIDEWAYS'] }],
    ['block SIDEWAYS', { name: 'block SIDEWAYS', blockConditions: ['SIDEWAYS'] }],
    ['trail 15%', { name: 'trail 15%', trailingStopPct: 15 }],
    ['trail 20%', { name: 'trail 20%', trailingStopPct: 20 }],
    ['trail activation 8%', { name: 'trail activation 8%', trailActivationPct: 8 }],
    ['trail 15% + activation 8%', { name: 'trail 15% + activation 8%', trailingStopPct: 15, trailActivationPct: 8 }],
  ];
  if (process.env.REPLAY_ONLY_BASE) scenarios.splice(1);

  console.log('\n=== POST-MARKET REPLAY: LIVE AGENT GATE + QUALITY SCORE ===');
  console.log(`capital=${saved.capital} risk=${saved.risk_per_trade_pct}% trades/day=${saved.max_trades_per_day} stop=${saved.stop_loss_pct}% target=${saved.target_pct}% trail=${saved.trailing_mode} ${saved.trailing_stop_pct}% act=${saved.trail_activation_pct}% breakeven=${saved.breakeven_activation_pct}%`);
  console.log(`days=${liveDays.join(', ')}`);
  let baseline = null;
  const scenarioResults = [];
  for (const [label, rules] of scenarios) {
    const started = Date.now();
    const res = await runLiveGateScenario(rules);
    const m = res.metrics;
    if (!baseline) baseline = res;
    scenarioResults.push({ key: rules.name, label, metrics: m, blocked: res.blocked });
    console.log(`${label.padEnd(38)} trades=${String(m.trades).padStart(2)} wins=${String(m.wins).padStart(2)} win%=${(m.win_rate_pct == null ? '-' : m.win_rate_pct.toFixed(2)).padStart(6)} net=${String(m.net_pnl).padStart(9)} pf=${String(m.profit_factor ?? '-').padStart(4)} dd=${String(m.max_drawdown).padStart(8)} cond_blocks=${res.blocked.condition} quality_blocks=${res.blocked.quality} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  }

  const sameTrade = (t, a) => t.day === a.day && t.symbol === a.symbol
    && Math.abs(new Date(t.entry_time).getTime() - new Date(`${a.day}T${a.t}:00+05:30`).getTime()) <= 15 * 60000;
  console.log('\n=== BASELINE VS ACTUAL PAPER TRADES ===');
  for (const a of actualTrades) {
    const match = baseline.trades.find((t) => sameTrade(t, a));
    console.log(`${a.day} ${a.t} actual ${a.option_type} ${a.symbol} net=${a.net_pnl} cond=${a.cond ?? '-'} | replay ${match ? `${istTime.format(new Date(match.entry_time))} ${match.side} ${match.symbol} net=${match.net_pnl} cond=${match.condition}` : 'NO MATCH'}`);
  }
  const matched = actualTrades.filter((a) => baseline.trades.some((t) => sameTrade(t, a))).length;
  const extras = baseline.trades.filter((t) => !actualTrades.some((a) => sameTrade(t, a)));
  console.log(`actual=${actualTrades.length} matched=${matched} replay_trades=${baseline.trades.length}`);
  for (const t of extras) console.log(`EXTRA ${t.day} ${istTime.format(new Date(t.entry_time))} ${t.side} ${t.symbol} net=${t.net_pnl} cond=${t.condition} q=${t.quality} reason=${t.exit_reason}`);

  if (saveResults) {
    const { savePostMarketBacktestResults } = await import('../services/analysis/postMarket.service.js');
    const savedReport = await savePostMarketBacktestResults({
      day: targetDay,
      mode: 'paper',
      scenarioResults,
      actor: 'rule-backtest',
      meta: {
        replay_days: liveDays,
        actual_paper_trades: actualTrades.length,
        matched_paper_trades: matched,
        quote_approximation: 'Live quotes and bid/ask are not stored. Replay quotes use the next 5-minute candle open (or the last close), with fresh liquidity fields from the last completed candle.',
        exit_approximation: 'Exits are simulated on 5-minute candle highs/lows with the exit rules used by exitIntelligence.',
      },
    });
    const passed = savedReport.recommendations.filter((item) => item.passed).length;
    console.log(`\nSaved read-only backtest results to the ${targetDay} paper post-market report: ${passed}/${savedReport.recommendations.length} recommendation(s) passed. No strategy, risk or config change was applied.`);
  }
}

await closePool();
