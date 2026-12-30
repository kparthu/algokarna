// Post-market analysis for K.A.R.N.A.
// Reads stored records for one IST trading day and one trading mode. It never
// changes the strategy, risk limits, execution configuration or live behavior.
// The existing Trading AI (local Ollama through ai/ollama.service.js) writes
// the narrative report from this grounded data. Missing data is marked, never
// invented. Reports are stored in post_market_reports for later comparison.

import { config } from '../../config.js';
import { many, one, query } from '../../db.js';
import { todayIst, istParts } from '../../lib/time.js';
import { normalizeMode } from '../modeScope.service.js';
import { getOpeningCapitalContext } from '../risk.service.js';
import { getNiftySpotInstrument } from '../market/instrument.service.js';
import { generate as aiGenerate } from '../ai/ollama.service.js';
import { logEvent, audit } from '../audit.service.js';
import { buildPostMarketBacktestResults } from './postMarketBacktest.service.js';

const CLASSIFICATIONS = [
  'GOOD TRADE',
  'BAD ENTRY',
  'BAD EXIT',
  'STRATEGY FAILURE',
  'EXECUTION FAILURE',
  'RULE VIOLATION',
];

const round2 = (value) => (value == null || !Number.isFinite(Number(value)) ? null : Math.round(Number(value) * 100) / 100);
const num = (value) => (value == null ? null : Number(value));

function hhmmToMinutes(value) {
  const [h, m] = String(value || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

export function isIsoDay(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

export function istDayBounds(day) {
  if (!isIsoDay(day)) {
    const error = new Error('Day must use YYYY-MM-DD.');
    error.status = 422;
    throw error;
  }
  const start = new Date(`${day}T00:00:00+05:30`);
  if (Number.isNaN(start.getTime())) {
    const error = new Error('Day is not a valid date.');
    error.status = 422;
    throw error;
  }
  return { start, end: new Date(start.getTime() + 24 * 3600_000) };
}

function normalizeJournalRow(row) {
  const features = row.features ?? {};
  const chargesBreakdown = row.charge_breakdown;
  const component = (name) => {
    if (Array.isArray(chargesBreakdown)) {
      return chargesBreakdown.filter((c) => c.component === name).reduce((sum, c) => sum + Number(c.amount ?? 0), 0);
    }
    return null;
  };
  return {
    id: row.id,
    position_id: row.position_id,
    decision_id: row.decision_id ?? row.pos_decision_id ?? null,
    symbol: row.symbol,
    option_type: row.option_type,
    quantity: num(row.quantity),
    lot_size: num(row.lot_size),
    strike: num(row.strike),
    expiry: row.expiry ? String(row.expiry).slice(0, 10) : null,
    instrument_token: row.instrument_token == null ? null : Number(row.instrument_token),
    entry_price: num(row.entry_price),
    exit_price: num(row.exit_price),
    high: num(row.high ?? row.highest_price),
    low: null,
    gross_pnl: num(row.gross_pnl),
    charges: num(row.charges),
    brokerage: row.brokerage == null ? component('brokerage') : num(row.brokerage),
    statutory_charges: row.statutory_charges == null
      ? (Array.isArray(chargesBreakdown) ? component('exchange_transaction_charges') + component('stt') + component('stamp_duty') + component('sebi_charges') + component('ipft') : null)
      : num(row.statutory_charges),
    gst: row.gst == null ? component('gst') : num(row.gst),
    net_pnl: num(row.net_pnl),
    outcome: row.outcome,
    entry_reason: row.entry_reason ?? row.pos_entry_reason ?? null,
    exit_reason: row.exit_reason,
    entry_time: row.entry_time,
    exit_time: row.exit_time ?? row.ts,
    stop_loss: num(row.pos_stop_loss ?? features.stop_loss),
    initial_stop_loss: num(row.initial_stop_loss),
    trailing_stop: num(row.trailing_stop),
    target: num(row.target ?? features.target),
    highest_price: num(row.highest_price ?? row.high),
    features,
  };
}

// Collect every stored record for the day and mode. PAPER and LIVE records are
// read with an explicit mode filter. Shared market data is read-only.
export async function collectPostMarketData({ day, mode }) {
  const safeMode = normalizeMode(mode, 'post-market mode');
  const { start, end } = istDayBounds(day);
  const startIso = start.toISOString();
  const endIso = end.toISOString();
  const spot = await getNiftySpotInstrument();

  const [journalRaw, decisionsRaw, linkedDecisions, signals, orders, executions, regimes, indicators, riskState, dailyPerf, limits, spotCandles, events, capitalContext] = await Promise.all([
    many(
      `SELECT j.*, p.instrument_token, p.stop_loss AS pos_stop_loss, p.initial_stop_loss, p.trailing_stop,
              p.target, p.strike, p.expiry, p.lot_size, p.highest_price, p.opened_at,
              p.entry_reason AS pos_entry_reason, p.decision_id AS pos_decision_id
         FROM trade_journal j
         LEFT JOIN positions p ON p.id = j.position_id AND p.mode = j.mode
        WHERE j.mode = $1 AND coalesce(j.exit_time, j.ts) >= $2 AND coalesce(j.exit_time, j.ts) < $3
        ORDER BY coalesce(j.entry_time, j.ts) ASC, j.id ASC`,
      [safeMode, startIso, endIso],
    ),
    many(`SELECT * FROM trade_decisions WHERE mode = $1 AND ts >= $2 AND ts < $3 ORDER BY ts ASC`, [safeMode, startIso, endIso]),
    many(
      `SELECT td.* FROM trade_decisions td
        WHERE td.mode = $1 AND td.id IN (
          SELECT j.decision_id FROM trade_journal j
           WHERE j.mode = $1 AND j.decision_id IS NOT NULL
             AND coalesce(j.exit_time, j.ts) >= $2 AND coalesce(j.exit_time, j.ts) < $3
        ) ORDER BY td.ts ASC`,
      [safeMode, startIso, endIso],
    ),
    many(`SELECT * FROM signals WHERE ts >= $1 AND ts < $2 ORDER BY ts ASC LIMIT 1000`, [startIso, endIso]),
    many(`SELECT * FROM orders WHERE mode = $1 AND placed_at >= $2 AND placed_at < $3 ORDER BY placed_at ASC`, [safeMode, startIso, endIso]),
    many(`SELECT * FROM trade_executions WHERE mode = $1 AND executed_at >= $2 AND executed_at < $3 ORDER BY executed_at ASC`, [safeMode, startIso, endIso]),
    many(`SELECT * FROM market_regimes WHERE underlying = 'NIFTY' AND ts >= $1 AND ts < $2 ORDER BY ts ASC LIMIT 500`, [startIso, endIso]),
    many(`SELECT name, value, ts, interval FROM indicator_snapshots WHERE instrument_token = $1 AND ts >= $2 AND ts < $3 ORDER BY ts ASC LIMIT 1000`, [spot.instrument_token, startIso, endIso]),
    one(`SELECT * FROM risk_state WHERE day = $1 AND mode = $2`, [day, safeMode]),
    one(`SELECT * FROM daily_performance WHERE day = $1 AND mode = $2`, [day, safeMode]),
    one(`SELECT * FROM risk_limits WHERE profile = 'default' LIMIT 1`),
    many(`SELECT ts, open, high, low, close, volume FROM candles WHERE instrument_token = $1 AND interval = $2 AND ts >= $3 AND ts < $4 ORDER BY ts ASC`, [spot.instrument_token, config.candleInterval, startIso, endIso]),
    many(
      `SELECT ts, level, category, message, detail FROM system_events
        WHERE ts >= $1 AND ts < $2 AND (mode = $3 OR mode IS NULL)
          AND category IN ('execution','risk','agent','market')
        ORDER BY ts ASC LIMIT 500`,
      [startIso, endIso, safeMode],
    ),
    getOpeningCapitalContext(safeMode),
  ]);

  const decisionMap = new Map();
  for (const row of [...decisionsRaw, ...linkedDecisions]) decisionMap.set(Number(row.id), row);
  const decisions = [...decisionMap.values()].sort((a, b) => new Date(a.ts) - new Date(b.ts));
  const journal = journalRaw.map(normalizeJournalRow);

  const optionTokens = [...new Set(journal.map((row) => row.instrument_token).filter((token) => token != null))];
  let optionCandles = [];
  if (optionTokens.length) {
    optionCandles = await many(
      `SELECT instrument_token, ts, open, high, low, close FROM candles
        WHERE instrument_token = ANY($1::bigint[]) AND ts >= $2 AND ts < $3 ORDER BY ts ASC`,
      [optionTokens, startIso, endIso],
    );
  }

  let capital;
  if (dailyPerf?.balance_end != null) {
    const dayNet = Number(dailyPerf.net_pnl ?? 0);
    capital = {
      opening: round2(Number(dailyPerf.balance_end) - dayNet),
      ending: round2(Number(dailyPerf.balance_end)),
      source: `${safeMode}_daily_performance`,
      note: 'Opening and ending capital come from the stored daily performance row for this day and mode.',
    };
  } else if (safeMode === 'paper') {
    const capitalRow = await one(`SELECT value FROM app_settings WHERE key = 'trading_capital'`);
    const baseCapital = Number(capitalRow?.value);
    if (Number.isFinite(baseCapital) && baseCapital > 0) {
      const [cashRows, priorPaper] = await Promise.all([
        many(`SELECT type, amount, entry_date::text AS entry_date FROM paper_cash_ledger_entries`),
        one(`SELECT coalesce(sum(net_pnl), 0) AS pnl FROM trade_journal WHERE mode = 'paper' AND coalesce(exit_time, ts) < $1`, [startIso]),
      ]);
      const deposits = cashRows.filter((r) => r.type === 'DEPOSIT').reduce((sum, r) => sum + Number(r.amount), 0);
      const withdrawals = cashRows.filter((r) => r.type === 'WITHDRAWAL').reduce((sum, r) => sum + Number(r.amount), 0);
      const openingBalance = baseCapital - deposits + withdrawals;
      const cashThroughDay = cashRows
        .filter((r) => String(r.entry_date).slice(0, 10) <= day)
        .reduce((sum, r) => sum + (r.type === 'DEPOSIT' ? Number(r.amount) : -Number(r.amount)), 0);
      capital = {
        opening: round2(openingBalance + cashThroughDay + Number(priorPaper?.pnl ?? 0)),
        source: 'paper_ledger_historical',
        note: `Reconstructed from the paper ledger and closed paper trades before ${day} IST.`,
      };
    } else {
      capital = {
        opening: round2(capitalContext.capital),
        source: capitalContext.source,
        note: 'Opening capital from the current account context; historical ledger balance is unavailable.',
      };
    }
  } else {
    capital = {
      opening: round2(capitalContext.capital),
      source: capitalContext.source,
      note: day === todayIst()
        ? 'Opening capital from the active account context.'
        : 'Historical LIVE RMS balance for this day is unavailable; current configured live capital is shown. No other mode is used.',
    };
  }

  const priorStart = new Date(start.getTime() - 30 * 24 * 3600_000).toISOString();
  const [previousReportsRaw, priorTrades] = await Promise.all([
    many(
      `SELECT id, day, status, summary, root_cause, loss_prevention, sections, created_at
         FROM post_market_reports WHERE mode = $1 AND day < $2 ORDER BY day DESC LIMIT 12`,
      [safeMode, day],
    ),
    one(
      `SELECT count(*)::int AS trades,
              count(*) FILTER (WHERE net_pnl > 0)::int AS wins,
              count(*) FILTER (WHERE net_pnl < 0)::int AS losses,
              coalesce(sum(net_pnl), 0) AS net_pnl,
              coalesce(avg(net_pnl), 0) AS avg_net
         FROM trade_journal
        WHERE mode = $1 AND coalesce(exit_time, ts) < $2 AND coalesce(exit_time, ts) >= $3`,
      [safeMode, startIso, priorStart],
    ),
  ]);

  return {
    day,
    mode: safeMode,
    bounds: { start: startIso, end: endIso },
    spot,
    journal,
    decisions,
    signals,
    orders,
    executions,
    regimes,
    indicators,
    riskState,
    dailyPerformance: dailyPerf,
    riskLimits: limits,
    spotCandles,
    optionCandles,
    events,
    capital,
    history: {
      previousReports: previousReportsRaw.map((row) => ({
        day: row.day ? String(row.day).slice(0, 10) : null,
        status: row.status,
        summary: row.summary ?? {},
        root_cause: row.root_cause ?? {},
        loss_prevention: row.loss_prevention ?? [],
        verdict: row.sections?.i_final_verdict ?? null,
      })),
      prior30d: {
        trades: Number(priorTrades?.trades ?? 0),
        wins: Number(priorTrades?.wins ?? 0),
        losses: Number(priorTrades?.losses ?? 0),
        win_rate: priorTrades?.trades ? round2((Number(priorTrades.wins) / Number(priorTrades.trades)) * 100) : null,
        net_pnl: round2(priorTrades?.net_pnl ?? 0),
        avg_net: round2(priorTrades?.avg_net ?? 0),
      },
    },
  };
}

export function dataCompleteness(data) {
  const fields = {
    trades: { available: data.journal.length > 0, note: data.journal.length ? `${data.journal.length} closed trade(s).` : 'No closed trades stored for this day and mode.' },
    decision_records: { available: data.decisions.length > 0, note: data.decisions.length ? `${data.decisions.length} AI decision record(s).` : 'No AI decision records stored for this day and mode.' },
    signals: { available: data.signals.length > 0, note: data.signals.length ? `${data.signals.length} signal snapshot(s).` : 'No signal snapshots stored for this day.' },
    executions: { available: data.executions.length > 0 || data.orders.length > 0, note: (data.executions.length + data.orders.length) ? `${data.orders.length} order(s), ${data.executions.length} execution(s).` : 'No order or execution records stored for this day and mode.' },
    nifty_candles: { available: data.spotCandles.length > 0, note: data.spotCandles.length ? `${data.spotCandles.length} NIFTY 5-minute candle(s).` : 'No stored NIFTY candles for this day.' },
    option_candles: { available: data.optionCandles.length > 0, note: data.optionCandles.length ? `${data.optionCandles.length} option premium candle(s).` : 'No stored option premium candles around these trades.' },
    indicators: { available: data.indicators.length > 0, note: data.indicators.length ? `${data.indicators.length} indicator snapshot(s).` : 'No indicator snapshots stored for this day.' },
    market_regimes: { available: data.regimes.length > 0, note: data.regimes.length ? `${data.regimes.length} market regime snapshot(s).` : 'No market regime snapshots stored for this day.' },
    risk_state: { available: Boolean(data.riskState || data.dailyPerformance), note: (data.riskState || data.dailyPerformance) ? 'Risk state / daily performance record found.' : 'No risk state or daily performance row for this day and mode.' },
    open_ai_greeks: { available: false, note: 'Historical option Greeks are not stored; Greeks are only available at decision time when the broker sent them.' },
    futures_data: { available: false, note: 'NIFTY futures movement is not used by this engine; no futures data is present in the records.' },
  };
  const missing = Object.entries(fields).filter(([, v]) => !v.available).map(([key]) => key);
  return {
    fields,
    missing,
    available_count: Object.keys(fields).length - missing.length,
    total_count: Object.keys(fields).length,
    level: missing.length === 0 ? 'FULL' : (data.journal.length ? 'PARTIAL' : 'LIMITED'),
  };
}

function niftyTrendAt(spotCandles, entryTime) {
  if (!entryTime || !spotCandles.length) return { status: 'UNAVAILABLE', change_pct: null, bars: 0 };
  const entryMs = new Date(entryTime).getTime();
  const past = spotCandles.filter((c) => new Date(c.ts).getTime() <= entryMs);
  if (past.length < 4) return { status: 'UNAVAILABLE', change_pct: null, bars: past.length };
  const recent = past.slice(-4);
  const first = Number(recent[0].close);
  const last = Number(recent[recent.length - 1].close);
  const changePct = first > 0 ? round2(((last - first) / first) * 100) : null;
  return {
    status: 'CALCULATED',
    change_pct: changePct,
    direction: changePct == null ? null : changePct > 0.02 ? 'up' : changePct < -0.02 ? 'down' : 'flat',
    bars: recent.length,
  };
}

function optionPremiumAt(optionCandles, token, time) {
  if (!time || token == null) return null;
  const target = new Date(time).getTime();
  const rows = optionCandles
    .filter((c) => Number(c.instrument_token) === Number(token) && new Date(c.ts).getTime() <= target)
    .slice(-4);
  if (!rows.length) return null;
  return { close: Number(rows[rows.length - 1].close), bars: rows.length };
}

// Deterministic, evidence-based audit of each trade. This runs before the AI
// narrative so every classification has a stored-data reason.
export function auditTrades(data) {
  const decisionById = new Map(data.decisions.map((row) => [Number(row.id), row]));
  const limits = data.riskLimits ?? {};
  const noTradeBefore = hhmmToMinutes(config.noTradeBefore);
  const noTradeAfter = hhmmToMinutes(config.noTradeAfter);
  const marketOpen = hhmmToMinutes(config.marketOpen);
  const marketClose = hhmmToMinutes(config.marketClose);
  const minQuality = Number(limits.quality_min_score ?? 55);

  return data.journal.map((trade) => {
    const decision = trade.decision_id == null ? null : decisionById.get(Number(trade.decision_id)) ?? null;
    const entryDate = trade.entry_time ? new Date(trade.entry_time) : null;
    const entryParts = entryDate ? istParts(entryDate) : null;
    const entryMinutes = entryParts ? entryParts.hour * 60 + entryParts.minute : null;
    const side = String(trade.option_type || '').toUpperCase();
    const trend = niftyTrendAt(data.spotCandles, trade.entry_time);
    const premiumMove = (() => {
      if (trade.entry_price == null || trade.exit_price == null || !trade.entry_price) return null;
      return round2(((trade.exit_price - trade.entry_price) / trade.entry_price) * 100);
    })();
    const evidence = [];
    const violations = [];
    const executionFlags = [];

    if (entryMinutes == null) {
      evidence.push('Entry timestamp is missing, so entry timing could not be checked.');
    } else {
      if (entryMinutes < marketOpen || entryMinutes > marketClose) violations.push('Entry was outside market hours.');
      if (entryMinutes < noTradeBefore) violations.push(`Entry was before the configured no-trade time ${config.noTradeBefore} IST.`);
      if (entryMinutes >= noTradeAfter) violations.push(`Entry was at or after the configured no-trade time ${config.noTradeAfter} IST.`);
    }
    if (trade.stop_loss == null) violations.push('No stop-loss was stored on the position.');
    else evidence.push(`Stop-loss was stored at ₹${round2(trade.stop_loss)}.`);
    if (decision && decision.status === 'blocked' && trade.net_pnl != null) {
      violations.push('A trade exists for a decision recorded as blocked.');
    }

    const decisionEntry = decision?.entry_price == null ? null : Number(decision.entry_price);
    const entrySlippagePct = decisionEntry != null && decisionEntry > 0 && trade.entry_price != null
      ? round2(((trade.entry_price - decisionEntry) / decisionEntry) * 100)
      : null;
    const exitDecision = trade.features?.exit_decision_price == null ? null : Number(trade.features.exit_decision_price);
    const exitSlippage = trade.features?.exit_slippage == null ? null : Number(trade.features.exit_slippage);
    const exitSlippagePct = exitDecision != null && exitDecision > 0 && trade.exit_price != null
      ? round2(((trade.exit_price - exitDecision) / exitDecision) * 100)
      : null;
    if (entrySlippagePct != null && Math.abs(entrySlippagePct) >= 0.5) {
      executionFlags.push(`Entry fill price differs from the decision price by ${entrySlippagePct}%.`);
    }
    if (exitSlippage != null && exitDecision != null && Math.abs(exitSlippage) >= Math.max(0.05, exitDecision * 0.005)) {
      executionFlags.push(`Exit fill differs from the exit decision price by ₹${round2(exitSlippage)}.`);
    }

    let directionAligned = null;
    if (trend.status === 'CALCULATED' && (side === 'CE' || side === 'PE')) {
      if (trend.direction === 'flat') directionAligned = false;
      else directionAligned = (side === 'CE' && trend.direction === 'up') || (side === 'PE' && trend.direction === 'down');
      evidence.push(`NIFTY moved ${trend.change_pct}% over the 3 candles before entry; ${side} expects ${side === 'CE' ? 'up' : 'down'} movement.`);
    } else {
      evidence.push('NIFTY candles around entry are unavailable; entry direction alignment could not be checked.');
    }

    const gaveBackProfit = trade.net_pnl != null && trade.net_pnl < 0
      && trade.high != null && trade.entry_price != null && trade.high > trade.entry_price
      && ((trade.high - trade.entry_price) / trade.entry_price) * 100 >= 10;
    if (gaveBackProfit) evidence.push(`Premium reached ₹${round2(trade.high)} (above entry ₹${round2(trade.entry_price)}) before closing at ₹${round2(trade.exit_price)}.`);

    const qualityTotal = decision?.quality_score?.total == null ? null : Number(decision.quality_score.total);
    const qualityLow = qualityTotal != null && qualityTotal < minQuality;
    if (qualityTotal != null) evidence.push(`Trade quality score at decision was ${round2(qualityTotal)} (minimum ${minQuality}).`);
    const marketCondition = decision?.market_condition?.condition ?? decision?.risk_calculation?.market_condition ?? null;
    if (marketCondition) evidence.push(`Market condition at entry: ${marketCondition}.`);
    if (decision?.reasons) {
      const reasons = Array.isArray(decision.reasons) ? decision.reasons : [];
      if (reasons.length) evidence.push(`Decision record reasons: ${reasons.slice(0, 3).join(' | ')}`);
    }
    if (!decision) evidence.push('No linked AI decision record was found for this trade.');

    let classification;
    let preventable = false;
    if (violations.length) {
      classification = 'RULE VIOLATION';
      preventable = true;
      evidence.push(...violations);
    } else if (executionFlags.length) {
      classification = 'EXECUTION FAILURE';
      preventable = true;
      evidence.push(...executionFlags);
    } else if (trade.net_pnl != null && trade.net_pnl < 0) {
      if (directionAligned === false) {
        classification = 'BAD ENTRY';
        preventable = true;
        evidence.push('The option side was against the NIFTY move just before entry.');
      } else if (gaveBackProfit) {
        classification = 'BAD EXIT';
        preventable = true;
        evidence.push('Profit was available on the premium and was not captured before the loss.');
      } else if (qualityLow) {
        classification = 'BAD ENTRY';
        preventable = true;
        evidence.push(`Entry was taken below the configured quality minimum ${minQuality}.`);
      } else if (directionAligned === true) {
        classification = 'STRATEGY FAILURE';
        evidence.push('Entry followed the short-term direction, but the move did not hold to target.');
      } else {
        classification = 'GOOD TRADE';
        evidence.push('No rule violation or execution problem was found; the market moved against a valid setup.');
      }
    } else {
      classification = 'GOOD TRADE';
      evidence.push('Trade closed at a profit with no rule violation or execution problem found.');
    }

    return {
      journal_id: trade.id,
      position_id: trade.position_id,
      decision_id: trade.decision_id,
      symbol: trade.symbol,
      option_type: trade.option_type,
      strike: trade.strike,
      expiry: trade.expiry,
      quantity: trade.quantity,
      lot_size: trade.lot_size,
      entry_price: trade.entry_price,
      exit_price: trade.exit_price,
      high: trade.high,
      gross_pnl: trade.gross_pnl,
      charges: trade.charges,
      net_pnl: trade.net_pnl,
      entry_time: trade.entry_time,
      exit_time: trade.exit_time,
      exit_reason: trade.exit_reason,
      stop_loss: trade.stop_loss,
      trailing_stop: trade.trailing_stop,
      target: trade.target,
      entry_reason: trade.entry_reason,
      exit_reason_detail: trade.exit_reason,
      direction_at_entry: trend,
      direction_aligned: directionAligned,
      premium_move_pct: premiumMove,
      entry_slippage_pct: entrySlippagePct,
      exit_slippage: exitSlippage,
      exit_slippage_pct: exitSlippagePct,
      quality_score: qualityTotal,
      market_condition: marketCondition,
      classification,
      preventable,
      valid_loss: classification === 'GOOD TRADE' && (trade.net_pnl ?? 0) < 0,
      rule_violations: violations,
      execution_flags: executionFlags,
      evidence,
      questions: {
        entry_justified_by_strategy: decision ? Boolean(decision.decision && decision.decision !== 'NO_TRADE') : null,
        market_direction_correct: directionAligned,
        indicators_aligned: decision?.data_quality ? {
          nifty_status: decision.data_quality.nifty_status ?? null,
          market_direction: decision.data_quality.market_direction ?? null,
          ce_condition: decision.data_quality.ce_condition ?? null,
          pe_condition: decision.data_quality.pe_condition ?? null,
          feed_state: decision.data_quality.feed_state ?? null,
        } : null,
        premium_known_at_entry: optionPremiumAt(data.optionCandles, trade.instrument_token, trade.entry_time),
        exit_justified: trade.exit_reason ? `Exit reason recorded: ${trade.exit_reason}.` : 'No exit reason recorded.',
      },
    };
  });
}

export function buildSummary(data, audit) {
  const trades = data.journal;
  const netPnl = trades.reduce((sum, t) => sum + Number(t.net_pnl ?? 0), 0);
  const wins = trades.filter((t) => Number(t.net_pnl) > 0);
  const losses = trades.filter((t) => Number(t.net_pnl) < 0);
  const grossProfit = wins.reduce((sum, t) => sum + Number(t.net_pnl), 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + Number(t.net_pnl), 0));
  const charges = trades.reduce((sum, t) => sum + Number(t.charges ?? 0), 0);
  const brokerage = trades.reduce((sum, t) => sum + Number(t.brokerage ?? 0), 0);
  const statutory = trades.reduce((sum, t) => sum + Number(t.statutory_charges ?? 0), 0);
  const gst = trades.reduce((sum, t) => sum + Number(t.gst ?? 0), 0);

  let equity = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const t of trades) {
    equity += Number(t.net_pnl ?? 0);
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }

  const limits = data.riskLimits ?? {};
  const maxDailyLoss = Number(limits.max_daily_loss_pct ?? 10) * Number(data.capital.opening ?? 0) / 100;
  const maxTrades = Number(data.riskState?.trades_opened ?? trades.length);
  const allowedTrades = Number(limits.max_trades_per_day ?? 0);
  const ruleViolations = audit.filter((t) => t.classification === 'RULE VIOLATION').length
    + audit.reduce((sum, t) => sum + (t.rule_violations?.length ?? 0), 0);

  return {
    day: data.day,
    mode: data.mode,
    starting_capital: round2(data.capital.opening),
    capital_source: data.capital.source,
    capital_note: data.capital.note,
    ending_capital: data.capital.ending != null ? round2(data.capital.ending) : round2(Number(data.capital.opening ?? 0) + netPnl),
    total_trades: trades.length,
    winning_trades: wins.length,
    losing_trades: losses.length,
    breakeven_trades: trades.length - wins.length - losses.length,
    gross_profit: round2(grossProfit),
    gross_loss: round2(grossLoss),
    gross_pnl: round2(trades.reduce((sum, t) => sum + Number(t.gross_pnl ?? 0), 0)),
    brokerage: round2(brokerage),
    statutory_charges: round2(statutory),
    gst: round2(gst),
    charges: round2(charges),
    net_pnl: round2(netPnl),
    win_rate: trades.length ? round2((wins.length / trades.length) * 100) : null,
    average_profit_per_winning_trade: wins.length ? round2(grossProfit / wins.length) : null,
    average_loss_per_losing_trade: losses.length ? round2(grossLoss / losses.length) : null,
    max_drawdown: round2(maxDrawdown),
    risk_limit_utilization: {
      daily_loss_limit: round2(maxDailyLoss),
      daily_loss_used: round2(Math.abs(Math.min(0, netPnl))),
      daily_loss_utilization_pct: maxDailyLoss > 0 ? round2((Math.abs(Math.min(0, netPnl)) / maxDailyLoss) * 100) : null,
      trades_used: maxTrades,
      max_trades_per_day: allowedTrades || null,
      trades_utilization_pct: allowedTrades > 0 ? round2((maxTrades / allowedTrades) * 100) : null,
      halted: Boolean(data.riskState?.halted),
      halt_reason: data.riskState?.halt_reason ?? null,
      risk_per_trade_pct: limits.risk_per_trade_pct ?? null,
      stop_loss_pct: limits.stop_loss_pct ?? null,
      target_pct: limits.target_pct ?? null,
      trailing_stop_pct: limits.trailing_stop_pct ?? null,
    },
    rule_violations: ruleViolations,
    decisions_recorded: data.decisions.length,
    rejected_decisions: data.decisions.filter((d) => d.status === 'blocked' || d.decision === 'NO_TRADE').length,
    no_trade_decisions: data.decisions.filter((d) => d.decision === 'NO_TRADE').length,
    classifications: CLASSIFICATIONS.reduce((acc, key) => {
      acc[key] = audit.filter((t) => t.classification === key).length;
      return acc;
    }, {}),
  };
}

export function buildRootCause(data, audit, summary) {
  if (summary.total_trades === 0) {
    return {
      primary_cause: 'NO_TRADES',
      primary_cause_text: 'No closed trades were recorded for this day and mode.',
      contributing_causes: [],
      evidence: [
        `${data.decisions.length} decision record(s) stored.`,
        `${summary.no_trade_decisions} NO_TRADE decision(s), ${summary.rejected_decisions} blocked decision(s).`,
      ],
      hypotheses: [],
    };
  }
  if (summary.losing_trades === 0) {
    return {
      primary_cause: 'NO_LOSS',
      primary_cause_text: 'No losing trades were recorded for this day and mode.',
      contributing_causes: [],
      evidence: [`${summary.winning_trades} winning trade(s), net P&L ₹${summary.net_pnl}.`],
      hypotheses: [],
    };
  }

  const losses = audit.filter((t) => (t.net_pnl ?? 0) < 0);
  const countBy = (key) => losses.reduce((acc, t) => {
    acc[t[key]] = (acc[t[key]] ?? 0) + 1;
    return acc;
  }, {});
  const classificationCounts = countBy('classification');
  const exitCounts = losses.reduce((acc, t) => {
    const reason = String(t.exit_reason || 'UNKNOWN').toUpperCase();
    acc[reason] = (acc[reason] ?? 0) + 1;
    return acc;
  }, {});
  const conditionCounts = losses.reduce((acc, t) => {
    const key = t.market_condition || 'UNKNOWN';
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
  const top = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  const [topClass, topClassCount] = top(classificationCounts);
  const [topCondition, topConditionCount] = top(conditionCounts);
  const evidence = [];
  const contributing = [];
  const hypotheses = [];

  evidence.push(`${summary.losing_trades} losing trade(s) total net ₹${round2(losses.reduce((s, t) => s + Number(t.net_pnl), 0))}.`);
  evidence.push(`Loss classification counts: ${Object.entries(classificationCounts).map(([k, v]) => `${k} ${v}`).join(', ')}.`);
  if (topCondition && topCondition !== 'UNKNOWN') {
    evidence.push(`Most common market condition on losing trades: ${topCondition} (${topConditionCount} trade(s)).`);
  }
  const exitText = Object.entries(exitCounts).map(([k, v]) => `${k} ${v}`).join(', ');
  if (exitText) evidence.push(`Losing exit reasons: ${exitText}.`);

  let primary; let primaryText;
  if (classificationCounts['RULE VIOLATION']) {
    primary = 'RULE_VIOLATION';
    primaryText = 'Configured trading rules were violated on at least one trade.';
  } else if (classificationCounts['EXECUTION FAILURE']) {
    primary = 'EXECUTION_FAILURE';
    primaryText = 'Execution slippage or fill differences contributed to the loss.';
  } else if (classificationCounts['BAD ENTRY'] >= (classificationCounts['BAD EXIT'] ?? 0) && classificationCounts['BAD ENTRY'] >= (classificationCounts['STRATEGY FAILURE'] ?? 0)) {
    primary = 'BAD_ENTRY';
    primaryText = 'Entries were taken against the short-term direction or below the configured quality minimum.';
  } else if (classificationCounts['BAD EXIT'] >= (classificationCounts['STRATEGY FAILURE'] ?? 0)) {
    primary = 'BAD_EXIT';
    primaryText = 'Open profit was given back before the losing exit.';
  } else {
    primary = 'STRATEGY_FAILURE';
    primaryText = 'The strategy signal did not hold in the observed market condition.';
  }
  evidence.push(`Primary classification: ${topClass} on ${topClassCount} of ${losses.length} losing trade(s).`);

  if (topCondition && ['SIDEWAYS', 'PREMIUM_DECAY', 'SUDDEN_REVERSAL', 'HIGH_VOLATILITY', 'TREND_MIXED'].includes(topCondition)) {
    contributing.push(`Market condition ${topCondition} appeared on ${topConditionCount} losing trade(s).`);
  }
  if (summary.charges > 0 && summary.gross_pnl <= 0) {
    contributing.push(`Charges ₹${summary.charges} increased the net loss.`);
  }
  const slippageTrades = losses.filter((t) => Math.abs(Number(t.exit_slippage_pct ?? 0)) >= 0.5 || Math.abs(Number(t.entry_slippage_pct ?? 0)) >= 0.5);
  if (slippageTrades.length) contributing.push(`${slippageTrades.length} losing trade(s) showed fill-price slippage of 0.5% or more.`);
  const outsideWindow = losses.filter((t) => (t.rule_violations ?? []).length > 0);
  if (outsideWindow.length) contributing.push(`${outsideWindow.length} losing trade(s) had rule violations.`);
  if (losses.some((t) => t.classification === 'BAD EXIT')) contributing.push('At least one losing trade gave back a premium move of 10% or more.');

  if (summary.total_trades < 5) hypotheses.push('Sample size is under 5 trades; the pattern may be random noise.');
  if (topCondition && data.regimes?.some((r) => String(r.regime || '').toLowerCase().includes('side') || String(r.regime || '').toLowerCase().includes('range'))) {
    hypotheses.push('Stored regime snapshots show range-bound conditions; the trend-following signal may be weak in this regime.');
  }
  if (losses.some((t) => (t.high ?? 0) > (t.entry_price ?? 0) && (t.net_pnl ?? 0) < 0)) {
    hypotheses.push('Premiums moved in favour then reversed; exit timing or trailing-stop placement may be too wide.');
  }

  return {
    primary_cause: primary,
    primary_cause_text: primaryText,
    contributing_causes: contributing,
    evidence,
    hypotheses,
  };
}

export function buildStrategyReview(data, audit, summary, rootCause) {
  const group = (rows, keyFn) => {
    const map = new Map();
    for (const row of rows) {
      const key = keyFn(row) ?? 'UNKNOWN';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
    return [...map.entries()].map(([key, list]) => ({
      key,
      trades: list.length,
      wins: list.filter((t) => Number(t.net_pnl) > 0).length,
      losses: list.filter((t) => Number(t.net_pnl) < 0).length,
      net_pnl: round2(list.reduce((s, t) => s + Number(t.net_pnl ?? 0), 0)),
      reliable: list.length >= 5,
    })).sort((a, b) => b.net_pnl - a.net_pnl);
  };

  const bySide = group(audit, (t) => t.option_type);
  const byExitReason = group(audit, (t) => String(t.exit_reason || 'UNKNOWN').toUpperCase());
  const byHour = group(audit, (t) => {
    if (!t.entry_time) return 'UNKNOWN';
    const p = istParts(new Date(t.entry_time));
    return `${String(p.hour).padStart(2, '0')}:${String(Math.floor(p.minute / 30) * 30).padStart(2, '0')} IST`;
  });
  const byCondition = group(audit.map((t) => ({ ...t, net_pnl: t.net_pnl })), (t) => t.market_condition || 'UNKNOWN');

  const losses = audit.filter((t) => (t.net_pnl ?? 0) < 0);
  const findings = [];
  const losingCondition = rootCause?.primary_cause && rootCause.primary_cause !== 'NO_TRADES' && rootCause.primary_cause !== 'NO_LOSS'
    ? byCondition.find((c) => c.key === (losses[0]?.market_condition || 'UNKNOWN'))
    : null;
  if (bySide.length) {
    const worstSide = bySide[bySide.length - 1];
    const bestSide = bySide[0];
    if (worstSide.net_pnl < 0) findings.push(`${worstSide.key} side produced net ₹${worstSide.net_pnl} over ${worstSide.trades} trade(s).`);
    if (bestSide.net_pnl > 0 && bestSide !== worstSide) findings.push(`${bestSide.key} side produced net ₹${bestSide.net_pnl} over ${bestSide.trades} trade(s).`);
  }
  if (losingCondition) findings.push(`Losses clustered under market condition ${losingCondition.key} (${losingCondition.trades} trade(s), net ₹${losingCondition.net_pnl}).`);
  if (losses.length) {
    const avgLoss = round2(losses.reduce((s, t) => s + Number(t.net_pnl), 0) / losses.length);
    findings.push(`Average losing trade net ₹${avgLoss}; stop-loss was stored on ${losses.filter((t) => t.stop_loss != null).length}/${losses.length} losing trade(s).`);
  } else {
    findings.push('No losing trades in this session.');
  }
  const winningExits = audit.filter((t) => (t.net_pnl ?? 0) > 0);
  if (winningExits.length) {
    findings.push(`${winningExits.length} winning trade(s) were recorded; exit reasons: ${[...new Set(winningExits.map((t) => t.exit_reason || 'UNKNOWN'))].join(', ')}.`);
  }
  const stopLossCount = audit.filter((t) => String(t.exit_reason || '').toUpperCase() === 'STOP_LOSS').length;
  if (stopLossCount) findings.push(`${stopLossCount} trade(s) exited at stop-loss.`);
  if (summary.total_trades < 5) findings.push('Historical sample for this mode is small; do not change the strategy because of one session.');

  let historicalSignal = null;
  if (data.signals.length) {
    const decisionsBySignal = data.decisions;
    historicalSignal = {
      signal_count: data.signals.length,
      decision_count: data.decisions.length,
      avg_quality_score: (() => {
        const vals = decisionsBySignal.map((d) => Number(d.quality_score?.total)).filter(Number.isFinite);
        return vals.length ? round2(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
      })(),
      blocked_reasons: [...new Set(decisionsBySignal.filter((d) => d.status === 'blocked').flatMap((d) => Array.isArray(d.reasons) ? d.reasons : []))].slice(0, 8),
    };
  }

  return {
    by_side: bySide,
    by_exit_reason: byExitReason,
    by_entry_half_hour: byHour,
    by_market_condition: byCondition,
    worst_entry_window: byHour.filter((h) => h.net_pnl < 0).sort((a, b) => a.net_pnl - b.net_pnl)[0] ?? null,
    best_entry_window: byHour.filter((h) => h.net_pnl > 0).sort((a, b) => b.net_pnl - a.net_pnl)[0] ?? null,
    signal_quality: historicalSignal,
    findings,
    note: 'Strategy review is read-only. Any change must first pass backtesting and explicit user approval.',
  };
}

const SIGNAL_KEYWORDS = [
  [/stale|delay|timeout|outdated/i, 'STALE_DATA', 'Market data was stale or delayed.'],
  [/slippage|fill|reject|partial/i, 'EXECUTION_ISSUE', 'Execution fill quality was poor or an order was rejected.'],
  [/sideways|range|flat/i, 'SIDEWAYS', 'Market was sideways or range-bound.'],
  [/decay|theta/i, 'PREMIUM_DECAY', 'Option premium decayed against the position.'],
  [/revers/i, 'REVERSAL', 'Market reversed suddenly against the position.'],
  [/momentum|weak/i, 'WEAK_MOMENTUM', 'Momentum was weak.'],
];

export function buildLossPrevention(data, audit, summary, rootCause) {
  const losses = audit.filter((t) => (t.net_pnl ?? 0) < 0);
  const planOf = (key) => {
    const catalog = {
      RULE_VIOLATION: {
        problem: 'Configured trading rules were violated.',
        evidence: `${audit.filter((t) => t.classification === 'RULE VIOLATION').length} trade(s) had rule violations.`,
        proposed_change: 'Add a hard pre-trade validation step. It must block the order when any configured rule fails.',
        expected_benefit: 'Stops trades that the strategy does not allow.',
        possible_downside: 'A strict check can reject some valid trades if the rule data is incomplete.',
        test_plan: 'Replay the affected session through the deterministic gate in backtesting. Confirm the violating entries are blocked and valid entries still pass.',
      },
      EXECUTION_FAILURE: {
        problem: 'Entry or exit fills differed from the decision price.',
        evidence: `${audit.filter((t) => t.classification === 'EXECUTION FAILURE').length} trade(s) had slippage above the 0.5% check.`,
        proposed_change: 'Add a slippage limit check before entry and a limit-order or re-quote rule on exit when the spread is wide.',
        expected_benefit: 'Reduces avoidable cost from fills far from the decision price.',
        possible_downside: 'A tight limit can leave an exit unfilled in a fast move.',
        test_plan: 'Run the slippage rule in backtesting with stored spread and fill data. Compare net P&L and unfilled-exit count.',
      },
      BAD_ENTRY: {
        problem: 'Entries were taken against short-term direction or below the quality minimum.',
        evidence: `${audit.filter((t) => t.classification === 'BAD ENTRY').length} losing trade(s) classified as BAD ENTRY.`,
        proposed_change: 'Require candle confirmation and aligned direction before entry. Raise the minimum quality score only after backtesting shows a net gain.',
        expected_benefit: 'Fewer entries against the move.',
        possible_downside: 'Confirmation can delay entry and miss a fast move.',
        test_plan: 'Backtest the added confirmation rule over stored sessions. Compare win rate, net P&L and missed trades.',
      },
      BAD_EXIT: {
        problem: 'Open premium profit was given back before the loss.',
        evidence: `${audit.filter((t) => t.classification === 'BAD EXIT').length} losing trade(s) gave back at least 10% premium gain.`,
        proposed_change: 'Test a tighter trailing-stop activation or a partial profit exit. Do not change live stops directly.',
        expected_benefit: 'Captures more of the favourable premium move.',
        possible_downside: 'Tighter trailing stops can cut winners early and increase exit charges.',
        test_plan: 'Use the existing trailing-stop comparison backtest on the same sessions. Compare exit efficiency and net P&L.',
      },
      STRATEGY_FAILURE: {
        problem: 'The signal did not hold after a valid entry.',
        evidence: `${audit.filter((t) => t.classification === 'STRATEGY FAILURE').length} losing trade(s) classified as STRATEGY FAILURE.`,
        proposed_change: 'Test a market-condition filter (for example block entries in SIDEWAYS or SUDDEN_REVERSAL conditions) in backtesting.',
        expected_benefit: 'Reduces entries in conditions where the strategy has a negative record.',
        possible_downside: 'A filter can remove profitable trades in those conditions.',
        test_plan: 'Backtest both versions over at least several weeks of stored sessions and compare net P&L and drawdown.',
      },
    };
    return catalog[key];
  };

  const items = [];
  const add = (key, override = {}) => {
    const base = planOf(key);
    if (!base) return;
    if (items.some((item) => item.key === key)) return;
    items.push({
      key,
      problem: override.problem ?? base.problem,
      evidence: override.evidence ?? base.evidence,
      proposed_change: override.proposed_change ?? base.proposed_change,
      expected_benefit: override.expected_benefit ?? base.expected_benefit,
      possible_downside: override.possible_downside ?? base.possible_downside,
      test_plan: override.test_plan ?? base.test_plan,
      requires_backtest: true,
      requires_user_approval: true,
      auto_applied: false,
    });
  };

  if (rootCause?.primary_cause && planOf(rootCause.primary_cause)) add(rootCause.primary_cause);
  for (const trade of losses) add(trade.classification);

  const conditions = losses.map((t) => t.market_condition).filter(Boolean);
  if (conditions.includes('SIDEWAYS')) {
    add('STRATEGY_FAILURE', {
      problem: 'Losing trades were taken in a sideways market.',
      evidence: `${conditions.filter((c) => c === 'SIDEWAYS').length} losing trade(s) had market condition SIDEWAYS at entry.`,
      proposed_change: 'Evaluate a tested sideways-market filter that blocks new entries while ADX is low or the regime is range-bound.',
      expected_benefit: 'Avoids repeated losses in non-trending conditions.',
      possible_downside: 'Range breakouts may be missed if the filter reacts slowly.',
      test_plan: 'Backtest the filter on historical sessions and compare the net P&L of blocked trades.',
    });
  }
  if (conditions.includes('PREMIUM_DECAY')) {
    add('PREMIUM_DECAY', {
      problem: 'Option premium decayed while the position was open.',
      evidence: `${conditions.filter((c) => c === 'PREMIUM_DECAY').length} losing trade(s) had market condition PREMIUM_DECAY at entry.`,
      proposed_change: 'Test stricter entry timing that avoids fresh entries when premium momentum is negative and trend strength is weak.',
      expected_benefit: 'Reduces long-premium positions that decay without a move.',
      possible_downside: 'May skip entries that later recover with a sudden move.',
      test_plan: 'Backtest with and without the premium-momentum entry gate over stored sessions.',
    });
  }
  const staleEvents = (data.events ?? []).filter((e) => /stale|delay|timeout|outdated/i.test(String(e.message || '')));
  if (staleEvents.length) {
    add('STALE_DATA', {
      problem: 'Stale or delayed market data was logged.',
      evidence: `${staleEvents.length} event(s) mention stale, delayed or timed-out data.`,
      proposed_change: 'Block new entries when the latest quote or candle exceeds the configured freshness limit.',
      expected_benefit: 'Prevents entries on outdated prices.',
      possible_downside: 'Entries can be blocked during short feed gaps.',
      test_plan: 'Simulate stale quotes in tests and verify the entry gate blocks them; replay stored sessions for false blocks.',
    });
  }
  if (summary.charges > 0 && summary.gross_pnl <= 0) {
    add('CHARGES', {
      problem: 'Charges increased the net loss.',
      evidence: `Charges ₹${summary.charges} against gross P&L ₹${summary.gross_pnl}.`,
      proposed_change: 'Test a minimum expected move or margin-over-cost filter before entry.',
      expected_benefit: 'Avoids trades whose expected move cannot cover costs.',
      possible_downside: 'Small profitable moves can be skipped.',
      test_plan: 'Backtest with after-cost targets and compare net P&L.',
    });
  }
  if (summary.total_trades <= 1 && losses.some((t) => (t.high ?? 0) > (t.entry_price ?? 0))) {
    add('BAD_EXIT', {
      problem: 'A single trade moved into profit and then closed at a loss.',
      evidence: 'Only one losing trade exists in this session; do not change the strategy from one trade.',
      proposed_change: 'Only test exit changes in backtesting before any live change.',
      expected_benefit: 'Better profit capture if the pattern repeats in testing.',
      possible_downside: 'Overfitting to one trade is a real risk.',
      test_plan: 'Backtest across many stored sessions before proposing any change.',
    });
  }
  if (rootCause?.hypotheses?.some((h) => /too wide|trailing/i.test(h))) {
    add('BAD_EXIT', {
      problem: 'The trailing-stop or exit timing may be too wide.',
      evidence: 'Premium moved in favour and then reversed before exit.',
      proposed_change: 'Compare a tighter trailing activation with the current setting in backtesting.',
      expected_benefit: 'Reduces profit give-back.',
      possible_downside: 'More early exits on normal noise.',
      test_plan: 'Run the existing trailing-stop comparison and compare exit efficiency and net P&L.',
    });
  }

  return items;
}

export function buildHistory(data, summary, rootCause, lossPrevention) {
  const previous = data.history?.previousReports ?? [];
  const prior = data.history?.prior30d ?? { trades: 0, wins: 0, losses: 0, net_pnl: 0, avg_net: 0, win_rate: null };
  const currentProblems = new Set((lossPrevention ?? []).map((item) => item.problem));
  const recurring = [];
  for (const report of previous) {
    for (const item of report.loss_prevention ?? []) {
      const key = item.problem;
      if (!key || !currentProblems.has(key)) continue;
      const existing = recurring.find((r) => r.problem === key);
      if (existing) {
        existing.days.push(report.day);
        existing.count += 1;
      } else {
        recurring.push({ problem: key, days: [report.day], count: 1 });
      }
    }
  }
  const previousDays = new Set(previous.map((r) => r.day));
  const sessionsComparable = summary.total_trades > 0 && Number(prevTrades(prior)) > 0;
  return {
    previous_sessions: previous.map((r) => ({
      day: r.day,
      status: r.status,
      trades: r.summary?.total_trades ?? null,
      net_pnl: r.summary?.net_pnl ?? null,
      win_rate: r.summary?.win_rate ?? null,
      verdict: typeof r.verdict === 'string' ? r.verdict : r.verdict?.classification ?? null,
    })),
    prior_30_days: prior,
    comparison_vs_recent_avg: sessionsComparable && prior.avg_net != null && summary.total_trades > 0
      ? {
          today_avg_per_trade: round2(summary.net_pnl / summary.total_trades),
          prior_avg_per_trade: prior.avg_net,
          difference: round2((summary.net_pnl / summary.total_trades) - prior.avg_net),
        }
      : null,
    recurring_problems: recurring,
    recurring_note: recurring.length
      ? 'The same problem appears in earlier stored reports for this mode. Confirm it with backtesting or paper trading before changing the strategy.'
      : 'No repeated problem matches earlier stored reports for this mode.',
    prior_reports_checked: previous.length,
    prior_report_days: [...previousDays],
    recommendation_tracking_note: 'Past recommendations are never applied automatically. A recommendation is validated only by backtesting and later paper-trading results.',
  };
}

function prevTrades(prior) {
  return prior?.trades ?? 0;
}

function deterministicSections({ summary, rootCause, audit, lossPrevention, history, data }) {
  const tradeLines = audit.length
    ? audit.map((t, i) => `${i + 1}. ${t.symbol} (${t.option_type}): entry ₹${t.entry_price}, exit ₹${t.exit_price}, net ₹${t.net_pnl}, exit ${t.exit_reason || 'unknown'}. Class: ${t.classification}. ${t.evidence?.[0] ?? ''}`).join('\n')
    : 'No closed trades were recorded for this day and mode.';
  const mistakes = [...audit]
    .filter((t) => t.preventable && (t.net_pnl ?? 0) < 0)
    .sort((a, b) => Number(a.net_pnl) - Number(b.net_pnl))
    .map((t, i) => `${i + 1}. ${t.symbol}: ${t.classification} — net ₹${t.net_pnl}. ${t.evidence?.[0] ?? ''}`);
  return {
    a_trading_summary: `Starting capital ₹${summary.starting_capital ?? 'unavailable'} (${summary.capital_source || 'unknown source'}); ending capital ₹${summary.ending_capital ?? 'unavailable'}. Trades ${summary.total_trades} (${summary.winning_trades} win, ${summary.losing_trades} loss). Gross P&L ₹${summary.gross_pnl}, charges ₹${summary.charges}, net P&L ₹${summary.net_pnl}. Win rate ${summary.win_rate == null ? 'not available' : `${summary.win_rate}%`}. Max drawdown ₹${summary.max_drawdown}. Rule violations ${summary.rule_violations}.`,
    b_why_lost_money: `${rootCause.primary_cause_text} ${rootCause.evidence.join(' ')} ${rootCause.contributing_causes.join(' ')}`.trim(),
    c_trade_by_trade_analysis: tradeLines,
    d_ai_decision_quality: audit.length
      ? `Rules followed on ${audit.filter((t) => t.classification !== 'RULE VIOLATION' && t.classification !== 'EXECUTION FAILURE').length}/${audit.length} trade(s). ${summary.decisions_recorded} decision record(s) stored; ${summary.rejected_decisions} were blocked or NO_TRADE.`
      : `No trades to audit. ${summary.decisions_recorded} decision record(s) stored; ${summary.no_trade_decisions} NO_TRADE and ${summary.rejected_decisions} blocked. Missing data is listed in data completeness.`,
    e_biggest_mistakes: mistakes.length ? mistakes.join('\n') : 'No preventable mistake was identified from the stored records.',
    f_loss_prevention_plan: lossPrevention.length
      ? lossPrevention.map((r, i) => `${i + 1}. Problem: ${r.problem} Evidence: ${r.evidence} Change: ${r.proposed_change} Benefit: ${r.expected_benefit} Downside: ${r.possible_downside} Test: ${r.test_plan}`).join('\n')
      : 'No prevention action is recommended from this session alone.',
    g_strategy_improvements: lossPrevention.filter((r) => r.requires_backtest).length
      ? 'Test in backtesting first: ' + lossPrevention.map((r) => r.proposed_change).join(' ')
      : 'No strategy change is justified by the available sample. Keep the current strategy and continue collecting sessions.',
    h_tomorrows_precautions: {
      allow_trading: 'Allow trading only when the entry gate, fresh data and risk limits all pass.',
      wait_for_confirmation: 'Wait for candle confirmation when NIFTY momentum is weak or the market condition is SIDEWAYS or SUDDEN_REVERSAL.',
      avoid_trading: 'Avoid new entries when premium momentum is falling in a weak trend or when data freshness fails.',
      stop_trading_for_the_day: `Stop for the day when the daily loss limit (₹${summary.risk_limit_utilization.daily_loss_limit}) or max trades (${summary.risk_limit_utilization.max_trades_per_day ?? 'configured'}) is reached.`,
    },
    i_final_verdict: {
      classification: rootCause.primary_cause === 'NO_TRADES' ? 'No trading activity'
        : rootCause.primary_cause === 'NO_LOSS' ? 'No loss recorded'
        : rootCause.primary_cause === 'BAD_ENTRY' ? 'Strategy and entry issue'
        : rootCause.primary_cause === 'BAD_EXIT' ? 'Risk management and exit issue'
        : rootCause.primary_cause === 'EXECUTION_FAILURE' ? 'Execution issue'
        : rootCause.primary_cause === 'RULE_VIOLATION' ? 'Risk management issue'
        : rootCause.primary_cause === 'BAD_ENTRY' ? 'Strategy issue'
        : 'Market condition issue',
      explanation: `${rootCause.primary_cause_text} ${rootCause.hypotheses.join(' ')}`.trim(),
    },
    source: 'deterministic',
  };
}

function buildAiPrompt({ day, mode, data, summary, audit, rootCause, strategyReview, lossPrevention, history, completeness }) {
  const compact = {
    day,
    mode,
    summary,
    data_completeness: completeness,
    market: {
      nifty_candle_count: data.spotCandles.length,
      day_high: data.spotCandles.length ? Math.max(...data.spotCandles.map((c) => Number(c.high))) : null,
      day_low: data.spotCandles.length ? Math.min(...data.spotCandles.map((c) => Number(c.low))) : null,
      regimes: data.regimes.slice(0, 10).map((r) => ({ ts: r.ts, regime: r.regime, direction: r.direction, volatility: r.volatility })),
      events: data.events.slice(0, 10).map((e) => ({ ts: e.ts, level: e.level, category: e.category, message: e.message })),
    },
    decisions: data.decisions.slice(0, 12).map((d) => ({
      ts: d.ts, decision: d.decision, status: d.status, symbol: d.symbol, option_type: d.option_type, strike: d.strike,
      confidence: d.confidence, reasons: d.reasons, data_quality: d.data_quality, quality_total: d.quality_score?.total ?? null,
      market_condition: d.market_condition?.condition ?? null,
    })),
    signals: data.signals.slice(0, 8).map((s) => ({
      ts: s.ts, market_direction: s.market_direction, ce_condition: s.ce_condition, pe_condition: s.pe_condition,
      regime: s.regime, final_decision: s.final_decision, confidence: s.confidence, reasons: s.reasons,
    })),
    trade_audit: audit,
    root_cause: rootCause,
    strategy_review: strategyReview,
    loss_prevention_plan: lossPrevention,
    history,
  };
  const json = JSON.stringify(compact, null, 1).slice(0, 9000);
  return `You are the existing K.A.R.N.A. Trading AI. Write a post-market analysis for ${mode.toUpperCase()} trading on ${day}.

Rules:
- Use ONLY the supplied JSON data. Never invent prices, indicators, orders, fills or reasons.
- Be concise: each text field at most 2 short sentences; each array at most 3 short items; total response under 400 words.
- If data is missing, say "unavailable" and name the missing field.
- Do not suggest changing live settings automatically. Every strategy change needs backtesting and user approval.
- Distinguish valid losing trades from preventable mistakes.
- Return ONLY one valid JSON object with these exact keys:
  "a_trading_summary" (string),
  "b_why_lost_money" (string),
  "c_trade_by_trade_analysis" (string or array of {symbol, explanation}),
  "d_ai_decision_quality" (string),
  "e_biggest_mistakes" (array of strings ranked by impact),
  "f_loss_prevention_plan" (array of strings),
  "g_strategy_improvements" (array of strings),
  "h_tomorrows_precautions" (object with keys allow_trading, wait_for_confirmation, avoid_trading, stop_trading_for_the_day),
  "i_final_verdict" (object with keys classification, explanation).
- No markdown outside the JSON object.

GROUNDED DATA (JSON):
${json}`;
}

function parseAiSections(text) {
  const raw = String(text || '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) throw new Error('AI response was not a JSON object.');
  const parsed = JSON.parse(raw.slice(start, end + 1));
  const required = ['a_trading_summary', 'b_why_lost_money', 'c_trade_by_trade_analysis', 'd_ai_decision_quality', 'e_biggest_mistakes', 'f_loss_prevention_plan', 'g_strategy_improvements', 'h_tomorrows_precautions', 'i_final_verdict'];
  const missing = required.filter((key) => parsed[key] == null);
  if (missing.length) throw new Error(`AI response is missing report sections: ${missing.join(', ')}.`);
  return { ...parsed, source: 'ai' };
}

function sectionToText(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n');
  if (typeof value === 'object') {
    return Object.entries(value).map(([key, val]) => `${key.replaceAll('_', ' ')}: ${typeof val === 'string' ? val : JSON.stringify(val)}`).join('\n');
  }
  return String(value);
}

export function reportTextFromSections(sections) {
  return [
    ['A. Today\'s Trading Summary', sections.a_trading_summary],
    ['B. Why We Lost Money', sections.b_why_lost_money],
    ['C. Trade-by-Trade Analysis', sections.c_trade_by_trade_analysis],
    ['D. AI Decision Quality', sections.d_ai_decision_quality],
    ['E. Biggest Mistakes', sections.e_biggest_mistakes],
    ['F. Loss Prevention Plan', sections.f_loss_prevention_plan],
    ['G. Strategy Improvements', sections.g_strategy_improvements],
    ['H. Tomorrow\'s Trading Precautions', sections.h_tomorrows_precautions],
    ['I. Final AI Verdict', sections.i_final_verdict],
  ].map(([title, body]) => `${title}\n${sectionToText(body)}`).join('\n\n');
}

function mapReportRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    day: row.day ? String(row.day).slice(0, 10) : null,
    mode: row.mode,
    status: row.status,
    trigger: row.trigger,
    actor: row.actor,
    model: row.model,
    ai_status: row.ai_status,
    ai_error: row.ai_error,
    data_completeness: row.data_completeness,
    summary: row.summary,
    audit: row.audit,
    root_cause: row.root_cause,
    strategy_review: row.strategy_review,
    loss_prevention: row.loss_prevention,
    history: row.history,
    sections: row.sections,
    backtest_results: row.backtest_results && Object.keys(row.backtest_results).length ? row.backtest_results : null,
    report_text: row.report_text,
    created_at: row.created_at,
    updated_at: row.updated_at,
    policy: {
      modifies_live_strategy: false,
      requires_backtest_before_change: true,
      requires_user_approval: true,
    },
  };
}

export async function runPostMarketAnalysis({ day = todayIst(), mode = null, actor = 'operator', trigger = 'manual' } = {}) {
  const safeDay = String(day || todayIst()).slice(0, 10);
  const safeMode = normalizeMode(mode, 'post-market mode');
  const today = todayIst();
  if (safeDay > today) {
    const error = new Error('Post-market analysis cannot run for a future date.');
    error.status = 422;
    throw error;
  }

  const data = await collectPostMarketData({ day: safeDay, mode: safeMode });
  const completeness = dataCompleteness(data);
  const auditRows = auditTrades(data);
  const summary = buildSummary(data, auditRows);
  const rootCause = buildRootCause(data, auditRows, summary);
  const strategyReview = buildStrategyReview(data, auditRows, summary, rootCause);
  const lossPrevention = buildLossPrevention(data, auditRows, summary, rootCause);
  const history = buildHistory(data, summary, rootCause, lossPrevention);
  const deterministic = deterministicSections({ summary, rootCause, audit: auditRows, lossPrevention, history, data });

  let aiStatus = 'unavailable';
  let aiError = null;
  let model = null;
  let sections = deterministic;

  try {
    const prompt = buildAiPrompt({
      day: safeDay, mode: safeMode, data, summary, audit: auditRows, rootCause,
      strategyReview, lossPrevention, history, completeness,
    });
    const result = await aiGenerate({
      prompt,
      system: 'You are the existing K.A.R.N.A. Trading AI writing a post-market audit. Use only supplied data. Never invent data. Never recommend automatic live changes. Reply with one JSON object only.',
      timeoutMs: 240_000,
      options: { num_predict: 900 },
      format: 'json',
    });
    model = result.model;
    sections = parseAiSections(result.text);
    aiStatus = 'complete';
  } catch (error) {
    aiError = `Trading AI unavailable: ${error.message || 'request failed'}`;
    sections = deterministic;
  }

  const reportText = reportTextFromSections(sections);
  const status = summary.total_trades === 0 ? 'complete_no_trades' : (completeness.level === 'FULL' ? 'complete' : 'complete_partial_data');
  const inserted = await query(
    `INSERT INTO post_market_reports
       (day, mode, status, trigger, actor, model, ai_status, ai_error, data_completeness, summary, audit, root_cause,
        strategy_review, loss_prevention, history, sections, report_text, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17,now(),now())
     ON CONFLICT (day, mode) DO UPDATE SET
       status = EXCLUDED.status, trigger = EXCLUDED.trigger, actor = EXCLUDED.actor, model = EXCLUDED.model,
       ai_status = EXCLUDED.ai_status, ai_error = EXCLUDED.ai_error,
       data_completeness = EXCLUDED.data_completeness, summary = EXCLUDED.summary, audit = EXCLUDED.audit,
       root_cause = EXCLUDED.root_cause, strategy_review = EXCLUDED.strategy_review,
       loss_prevention = EXCLUDED.loss_prevention, history = EXCLUDED.history, sections = EXCLUDED.sections,
       backtest_results = CASE WHEN post_market_reports.loss_prevention IS DISTINCT FROM EXCLUDED.loss_prevention
         THEN '{}'::jsonb ELSE post_market_reports.backtest_results END,
       report_text = EXCLUDED.report_text, updated_at = now()
     RETURNING *`,
    [
      safeDay, safeMode, status, trigger, actor || 'operator', model, aiStatus, aiError,
      JSON.stringify(completeness), JSON.stringify(summary), JSON.stringify(auditRows), JSON.stringify(rootCause),
      JSON.stringify(strategyReview), JSON.stringify(lossPrevention), JSON.stringify(history),
      JSON.stringify(sections), reportText,
    ],
  );
  const row = inserted.rows[0];

  try {
    await query(
      `INSERT INTO ai_analyses (kind, model, prompt_summary, output, grounded_on, agreement, mode)
       VALUES ('post_market',$1,$2,$3,$4::jsonb,$5,$6)`,
      [
        model || 'deterministic-fallback',
        `post-market analysis ${safeMode} ${safeDay}`,
        reportText,
        JSON.stringify({ report_id: row.id, day: safeDay, mode: safeMode, trades: summary.total_trades, data_completeness: completeness.level }),
        aiStatus === 'complete' ? 'grounded_analysis' : 'grounded_deterministic_analysis',
        safeMode,
      ],
    );
  } catch (error) {
    await logEvent('warn', 'ai', 'Post-market AI analysis record could not be saved.', { error: error.message }, safeMode);
  }

  await audit(actor || 'operator', 'post_market_analysis', 'post_market_reports', row.id, {
    day: safeDay, mode: safeMode, trigger, trades: summary.total_trades, ai_status: aiStatus,
  }, safeMode);
  await logEvent('info', 'analysis', `${safeMode.toUpperCase()} post-market analysis stored for ${safeDay}.`, {
    trades: summary.total_trades, ai_status: aiStatus, trigger,
  }, safeMode);

  return mapReportRow(row);
}

// Save read-only replay results next to an existing report. This never changes
// strategy, risk limits or execution configuration, and it keeps the report's
// own updated_at timestamp. A recommendation remains un-applied until approval.
export async function savePostMarketBacktestResults({ day, mode, scenarioResults = [], meta = {}, actor = 'operator' } = {}) {
  const safeMode = normalizeMode(mode, 'post-market mode');
  if (!isIsoDay(day)) {
    const error = new Error('Day must use YYYY-MM-DD.');
    error.status = 422;
    throw error;
  }
  const row = await one(`SELECT * FROM post_market_reports WHERE day = $1 AND mode = $2`, [day, safeMode]);
  if (!row) {
    const error = new Error('Store the post-market analysis report before saving backtest results.');
    error.status = 404;
    throw error;
  }
  const payload = {
    ...buildPostMarketBacktestResults({ report: mapReportRow(row), scenarioResults, meta }),
    saved_at: new Date().toISOString(),
  };
  await query(
    `UPDATE post_market_reports SET backtest_results = $1::jsonb WHERE id = $2`,
    [JSON.stringify(payload), row.id],
  );
  const passed = payload.recommendations.filter((item) => item.passed).length;
  await audit(actor || 'operator', 'post_market_backtest_saved', 'post_market_reports', row.id, {
    day, mode: safeMode, recommendations: payload.recommendations.length, passed, applied: false,
  }, safeMode);
  await logEvent('info', 'analysis', `${safeMode.toUpperCase()} post-market backtest results stored for ${day}. Read-only.`, {
    recommendations: payload.recommendations.length, passed, applied: false,
  }, safeMode);
  return payload;
}

export async function getPostMarketReport({ day, mode }) {
  const safeMode = normalizeMode(mode, 'post-market mode');
  if (!isIsoDay(day)) {
    const error = new Error('Day must use YYYY-MM-DD.');
    error.status = 422;
    throw error;
  }
  const row = await one(`SELECT * FROM post_market_reports WHERE day = $1 AND mode = $2`, [day, safeMode]);
  return mapReportRow(row);
}

export async function listPostMarketReports(mode, limit = 30) {
  const safeMode = normalizeMode(mode, 'post-market mode');
  const rows = await many(
    `SELECT id, day, mode, status, trigger, actor, model, ai_status, data_completeness, summary, sections, created_at, updated_at
       FROM post_market_reports WHERE mode = $1 ORDER BY day DESC LIMIT $2`,
    [safeMode, limit],
  );
  return rows.map((row) => ({
    id: row.id,
    day: row.day ? String(row.day).slice(0, 10) : null,
    mode: row.mode,
    status: row.status,
    trigger: row.trigger,
    actor: row.actor,
    model: row.model,
    ai_status: row.ai_status,
    data_completeness_level: row.data_completeness?.level ?? null,
    trades: row.summary?.total_trades ?? 0,
    net_pnl: row.summary?.net_pnl ?? null,
    win_rate: row.summary?.win_rate ?? null,
    verdict: row.sections?.i_final_verdict?.classification ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

export async function getPostMarketStatus({ day = todayIst(), mode }) {
  const safeMode = normalizeMode(mode, 'post-market mode');
  const safeDay = String(day || todayIst()).slice(0, 10);
  if (!isIsoDay(safeDay)) {
    const error = new Error('Day must use YYYY-MM-DD.');
    error.status = 422;
    throw error;
  }
  const existing = await one(`SELECT * FROM post_market_reports WHERE day = $1 AND mode = $2`, [safeDay, safeMode]);
  if (existing) {
    return {
      day: safeDay,
      mode: safeMode,
      status: existing.status,
      has_report: true,
      ai_status: existing.ai_status,
      ai_error: existing.ai_error,
      data_completeness: existing.data_completeness,
      updated_at: existing.updated_at,
      can_auto_run: false,
      auto_run_after: config.postMarketAutoTime,
    };
  }
  const { start, end } = istDayBounds(safeDay);
  const counts = await one(
    `SELECT
       (SELECT count(*)::int FROM trade_journal WHERE mode = $3 AND coalesce(exit_time, ts) >= $1 AND coalesce(exit_time, ts) < $2) AS trades,
       (SELECT count(*)::int FROM trade_decisions WHERE mode = $3 AND ts >= $1 AND ts < $2) AS decisions`,
    [start.toISOString(), end.toISOString(), safeMode],
  );
  return {
    day: safeDay,
    mode: safeMode,
    status: 'not_run',
    has_report: false,
    ai_status: null,
    ai_error: null,
    data_completeness: null,
    trades_recorded: counts?.trades ?? 0,
    decisions_recorded: counts?.decisions ?? 0,
    updated_at: null,
    can_auto_run: true,
    auto_run_after: config.postMarketAutoTime,
  };
}

// Automatic run after market close: one report per IST trading day and active
// mode. Skips duplicates and weekends/holidays (isMarketOpen is false then,
// so the scheduler helper checks the clock and the report row first).
export async function runAutoPostMarketIfDue({ now = new Date(), mode = null } = {}) {
  if (!config.postMarketAuto) return { ran: false, reason: 'Post-market auto-run is disabled.' };
  const parts = istParts(now);
  const today = parts.date;
  const currentMinutes = parts.hour * 60 + parts.minute;
  const [h, m] = String(config.postMarketAutoTime).split(':').map(Number);
  if (currentMinutes < (h || 0) * 60 + (m || 0)) return { ran: false, reason: 'Auto-run time not reached.' };
  const weekday = istParts(now).weekday;
  if (weekday === 'Sat' || weekday === 'Sun') return { ran: false, reason: 'Weekend.' };
  if (config.marketHolidays.includes(today)) return { ran: false, reason: 'Market holiday.' };
  const safeMode = normalizeMode(mode, 'post-market mode');
  const existing = await one(`SELECT id FROM post_market_reports WHERE day = $1 AND mode = $2`, [today, safeMode]);
  if (existing) return { ran: false, reason: 'Report already exists.' };
  const report = await runPostMarketAnalysis({ day: today, mode: safeMode, actor: 'auto', trigger: 'auto_after_close' });
  return { ran: true, report };
}
