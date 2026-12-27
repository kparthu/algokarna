// Performance intelligence over completed trades. Read-only analysis: it never
// changes the live strategy, stop engine or risk limits.

import { many, query, one } from '../db.js';
import { audit } from './audit.service.js';
import { getOpeningCapital } from './risk.service.js';
import { normalizeMode } from './modeScope.service.js';

const round2 = (value) => (value == null || !Number.isFinite(Number(value)) ? null : Math.round(Number(value) * 100) / 100);

function metricSummary(trades, capital) {
  const total = trades.length;
  const wins = trades.filter((t) => Number(t.net_pnl) > 0);
  const losses = trades.filter((t) => Number(t.net_pnl) < 0);
  const grossProfit = wins.reduce((sum, t) => sum + Number(t.net_pnl), 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + Number(t.net_pnl), 0));
  const netPnl = trades.reduce((sum, t) => sum + Number(t.net_pnl), 0);
  const charges = trades.reduce((sum, t) => sum + Number(t.charges ?? 0), 0);
  const avgWin = wins.length ? grossProfit / wins.length : 0;
  const avgLoss = losses.length ? -grossLoss / losses.length : 0;

  let peak = 0;
  let equity = 0;
  let maxDrawdown = 0;
  let currentStreak = 0;
  let maxConsecutiveLosses = 0;
  for (const t of trades) {
    equity += Number(t.net_pnl);
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
    if (Number(t.net_pnl) < 0) {
      currentStreak += 1;
      maxConsecutiveLosses = Math.max(maxConsecutiveLosses, currentStreak);
    } else {
      currentStreak = 0;
    }
  }

  const withExcursion = trades.filter((t) => t.mfe_amount != null);
  const withMae = trades.filter((t) => t.mae_amount != null);
  const avgMfe = withExcursion.length ? withExcursion.reduce((s, t) => s + t.mfe_amount, 0) / withExcursion.length : null;
  const avgMae = withMae.length ? withMae.reduce((s, t) => s + t.mae_amount, 0) / withMae.length : null;
  const entryEff = trades.filter((t) => t.entry_efficiency_pct != null);
  const exitEff = trades.filter((t) => t.exit_efficiency_pct != null);
  const holding = trades.filter((t) => t.holding_minutes != null);
  const slip = trades.filter((t) => t.entry_slippage_pct != null);
  const stopSlip = trades.filter((t) => t.stop_slippage_pct != null);

  return {
    trades: total,
    wins: wins.length,
    losses: losses.length,
    win_rate: total ? round2((wins.length / total) * 100) : null,
    gross_pnl: round2(trades.reduce((s, t) => s + Number(t.gross_pnl ?? 0), 0)),
    charges_total: round2(charges),
    charges_per_trade: total ? round2(charges / total) : null,
    net_pnl: round2(netPnl),
    profit_factor: grossLoss > 0 ? round2(grossProfit / grossLoss) : (grossProfit > 0 ? null : 0),
    expectancy: total ? round2(netPnl / total) : null,
    max_drawdown: round2(maxDrawdown),
    max_drawdown_pct: capital > 0 ? round2((maxDrawdown / capital) * 100) : null,
    avg_win: round2(avgWin),
    avg_loss: round2(avgLoss),
    payoff_ratio: avgLoss < 0 ? round2(avgWin / Math.abs(avgLoss)) : null,
    max_consecutive_losses: maxConsecutiveLosses,
    avg_mfe: round2(avgMfe),
    avg_mae: round2(avgMae),
    mfe_samples: withExcursion.length,
    mae_samples: withMae.length,
    entry_efficiency_pct: entryEff.length ? round2(entryEff.reduce((s, t) => s + t.entry_efficiency_pct, 0) / entryEff.length) : null,
    exit_efficiency_pct: exitEff.length ? round2(exitEff.reduce((s, t) => s + t.exit_efficiency_pct, 0) / exitEff.length) : null,
    avg_holding_minutes: holding.length ? round2(holding.reduce((s, t) => s + t.holding_minutes, 0) / holding.length) : null,
    avg_entry_slippage_pct: slip.length ? round2(slip.reduce((s, t) => s + t.entry_slippage_pct, 0) / slip.length) : null,
    avg_stop_slippage_pct: stopSlip.length ? round2(stopSlip.reduce((s, t) => s + t.stop_slippage_pct, 0) / stopSlip.length) : null,
    slippage_cost_total: round2(trades.reduce((s, t) => s + Number(t.estimated_slippage_cost ?? 0), 0)),
  };
}

function groupBy(trades, keyFn) {
  const groups = new Map();
  for (const t of trades) {
    const key = keyFn(t) ?? 'UNKNOWN';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  return groups;
}

function findWeaknesses(trades, metrics) {
  const findings = [];
  const add = (finding, evidence, sampleSize) => findings.push({
    finding,
    evidence,
    sample_size: sampleSize,
    reliable: sampleSize >= 5,
  });

  const trailing = trades.filter((t) => String(t.exit_reason || '').toUpperCase() === 'TRAILING_STOP' && t.exit_efficiency_pct != null);
  if (trailing.length) {
    const avg = trailing.reduce((s, t) => s + t.exit_efficiency_pct, 0) / trailing.length;
    if (avg < 55) {
      add(
        `Trailing-stop exits give back most of the peak profit (average capture ${round2(avg)}%).`,
        `${trailing.length} trailing-stop exit(s); average exit efficiency below 55% of the favourable move.`,
        trailing.length,
      );
    }
  }
  const stopLosses = trades.filter((t) => String(t.exit_reason || '').toUpperCase() === 'STOP_LOSS');
  if (stopLosses.length) {
    const avg = stopLosses.reduce((s, t) => s + Number(t.net_pnl), 0) / stopLosses.length;
    add(
      'Stop-loss exits carry the largest single losses.',
      `${stopLosses.length} stop-loss exit(s), average net ₹${round2(avg)}.`,
      stopLosses.length,
    );
  }
  if (metrics.charges_total > 0 && (metrics.net_pnl ?? 0) <= 0) {
    add(
      'Costs exceed net profit.',
      `Charges ₹${metrics.charges_total} vs net P&L ₹${metrics.net_pnl}.`,
      trades.length,
    );
  } else if (metrics.gross_pnl > 0 && metrics.charges_total / metrics.gross_pnl > 0.15) {
    add(
      'Charges take a large share of gross profit.',
      `Charges are ${round2((metrics.charges_total / metrics.gross_pnl) * 100)}% of gross profit.`,
      trades.length,
    );
  }
  if (metrics.expectancy != null && metrics.expectancy < 0) {
    add(
      'Negative expectancy per trade after charges.',
      `Average net per trade ₹${metrics.expectancy} over ${trades.length} trade(s).`,
      trades.length,
    );
  }
  const byHour = groupBy(trades, (t) => (t.entry_time ? new Date(t.entry_time).toISOString().slice(11, 13) + ':00 UTC' : null));
  const hourRows = [...byHour.entries()].map(([hour, rows]) => ({
    hour,
    count: rows.length,
    avg_net: round2(rows.reduce((s, t) => s + Number(t.net_pnl), 0) / rows.length),
    total_net: round2(rows.reduce((s, t) => s + Number(t.net_pnl), 0)),
  })).sort((a, b) => a.total_net - b.total_net);
  if (hourRows.length && hourRows[0].total_net < 0) {
    add(
      `Weakest entry hour: ${hourRows[0].hour}.`,
      `${hourRows[0].count} trade(s), average net ₹${hourRows[0].avg_net}.`,
      hourRows[0].count,
    );
  }
  if (trades.length < 5) {
    add(
      'Small sample: findings are not statistically reliable yet.',
      `${trades.length} completed trade(s); at least 5 are needed before drawing conclusions.`,
      trades.length,
    );
  }
  return findings;
}

export async function getPerformanceIntelligence({ mode, persist = false, actor = 'operator' } = {}) {
  const safeMode = normalizeMode(mode, 'performance mode');
  const capital = await getOpeningCapital(safeMode);
  const rows = await many(
    `SELECT tj.id, tj.position_id, tj.decision_id, tj.symbol, tj.option_type, tj.quantity, tj.entry_price, tj.exit_price,
            tj.high, tj.gross_pnl, tj.charges, tj.net_pnl, tj.outcome, tj.exit_reason, tj.entry_time, tj.exit_time,
            tj.features, p.instrument_token, p.opened_at, p.closed_at, td.entry_price AS decision_entry_price
       FROM trade_journal tj
       LEFT JOIN positions p ON p.id = tj.position_id AND p.mode = tj.mode
       LEFT JOIN trade_decisions td ON td.id = tj.decision_id AND td.mode = tj.mode
      WHERE tj.mode = $1
      ORDER BY tj.entry_time ASC NULLS LAST, tj.id ASC`,
    [safeMode],
  );

  const positionIds = rows.map((r) => r.position_id).filter(Boolean);
  const excursionMap = new Map();
  if (positionIds.length) {
    const excursions = await many(
      `SELECT p.id AS position_id, min(c.low) AS low, max(c.high) AS high
         FROM positions p
         JOIN candles c ON c.instrument_token = p.instrument_token
                       AND c.interval = 'FIVE_MINUTE'
                       AND c.ts >= p.opened_at AND c.ts <= COALESCE(p.closed_at, now())
        WHERE p.mode = $2 AND p.id = ANY($1::bigint[])
        GROUP BY p.id`,
      [positionIds, safeMode],
    );
    for (const row of excursions) excursionMap.set(String(row.position_id), { low: Number(row.low), high: Number(row.high) });
  }

  const trades = rows.map((row) => {
    const entry = Number(row.entry_price);
    const exit = Number(row.exit_price);
    const qty = Number(row.quantity);
    const high = row.high == null ? null : Number(row.high);
    const excursion = excursionMap.get(String(row.position_id));
    const rangeHigh = Math.max(high ?? entry, excursion?.high ?? entry);
    const rangeLow = excursion?.low ?? null;
    const mfeAmount = high == null ? null : round2((high - entry) * qty);
    const maeAmount = rangeLow == null ? null : round2((rangeLow - entry) * qty);
    // Share of the favourable move captured at exit, bounded to [-100, 100].
    const exitEfficiency = high != null && high > entry
      ? round2(Math.max(-100, Math.min(100, ((exit - entry) / (high - entry)) * 100)))
      : null;
    const entryEfficiency = rangeLow != null && rangeHigh > rangeLow
      ? round2(((rangeHigh - entry) / (rangeHigh - rangeLow)) * 100)
      : null;
    const holdingMinutes = row.entry_time && row.exit_time
      ? round2((new Date(row.exit_time).getTime() - new Date(row.entry_time).getTime()) / 60_000)
      : null;
    const decisionEntry = row.decision_entry_price == null ? null : Number(row.decision_entry_price);
    const entrySlippagePct = decisionEntry != null && decisionEntry > 0
      ? round2(((entry - decisionEntry) / decisionEntry) * 100)
      : null;
    const plannedStop = row.features?.stop_loss == null ? null : Number(row.features.stop_loss);
    const stopSlippagePct = plannedStop != null && plannedStop > 0 && String(row.exit_reason || '').toUpperCase() === 'STOP_LOSS'
      ? round2(((plannedStop - exit) / plannedStop) * 100)
      : null;
    const estimatedSlippageCost = round2(
      (entrySlippagePct != null ? (entrySlippagePct / 100) * entry : 0) * qty
      + (stopSlippagePct != null ? (stopSlippagePct / 100) * plannedStop : 0) * qty,
    );
    return {
      id: row.id,
      symbol: row.symbol,
      option_type: row.option_type,
      quantity: qty,
      entry_price: entry,
      exit_price: exit,
      high: rangeHigh,
      low: rangeLow,
      gross_pnl: row.gross_pnl == null ? null : Number(row.gross_pnl),
      charges: row.charges == null ? null : Number(row.charges),
      net_pnl: Number(row.net_pnl),
      outcome: row.outcome,
      exit_reason: row.exit_reason,
      entry_time: row.entry_time,
      exit_time: row.exit_time,
      mfe_amount: mfeAmount,
      mae_amount: maeAmount,
      entry_efficiency_pct: entryEfficiency,
      exit_efficiency_pct: exitEfficiency,
      holding_minutes: holdingMinutes,
      entry_slippage_pct: entrySlippagePct,
      stop_slippage_pct: stopSlippagePct,
      estimated_slippage_cost: estimatedSlippageCost,
    };
  });

  const metrics = metricSummary(trades, capital);
  const weaknesses = findWeaknesses(trades, metrics);
  const byExitReason = Object.fromEntries(
    [...groupBy(trades, (t) => String(t.exit_reason || 'UNKNOWN').toUpperCase()).entries()]
      .map(([reason, list]) => [reason, metricSummary(list, capital)]),
  );
  const bySide = Object.fromEntries(
    [...groupBy(trades, (t) => t.option_type || 'UNKNOWN').entries()].map(([side, list]) => [side, metricSummary(list, capital)]),
  );

  const result = {
    mode: safeMode,
    evaluated_at: new Date().toISOString(),
    capital,
    metrics,
    by_exit_reason: byExitReason,
    by_side: bySide,
    weaknesses,
    trades: trades.length,
    trade_details: trades,
    note: 'Computed from completed trades only. Metrics with small samples are marked unreliable. Read-only: nothing here changes the live strategy.',
  };
  if (persist) {
    const inserted = await query(
      `INSERT INTO performance_snapshots (mode, scope, metrics, weaknesses, actor) VALUES ($1,'all',$2::jsonb,$3::jsonb,$4) RETURNING id, ts`,
      [safeMode, JSON.stringify({ metrics, by_exit_reason: byExitReason, by_side: bySide }), JSON.stringify(weaknesses), actor ?? 'operator'],
    );
    result.snapshot_id = inserted.rows[0].id;
    result.snapshot_at = inserted.rows[0].ts;
    await audit(actor, 'performance_snapshot', 'performance_snapshots', inserted.rows[0].id, { mode: safeMode, trades: trades.length }, safeMode);
  }
  return result;
}

export async function listPerformanceSnapshots(mode, limit = 20) {
  const safeMode = normalizeMode(mode, 'performance mode');
  const rows = await many(
    `SELECT id, ts, mode, scope, metrics, weaknesses, actor FROM performance_snapshots WHERE mode = $1 ORDER BY id DESC LIMIT $2`,
    [safeMode, limit],
  );
  return rows;
}
