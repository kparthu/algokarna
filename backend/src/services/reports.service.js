import { config } from '../config.js';
import { many, one } from '../db.js';
import { todayIst } from '../lib/time.js';
import { normalizeMode } from './modeScope.service.js';

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

export function rangeForPeriod(period, now = new Date()) {
  const end = todayIst(now);
  const days = period === 'monthly' ? 30 : period === 'weekly' ? 7 : 1;
  const startDate = new Date(now.getTime() - (days - 1) * 24 * 3600_000);
  return { start: todayIst(startDate), end, days };
}

export async function journalRows(mode, outcome = null, limit = 500) {
  const safeMode = normalizeMode(mode, 'journal mode');
  const params = [safeMode];
  let where = `mode = $1`;
  if (outcome) {
    params.push(outcome);
    where += ` AND outcome = $2`;
  }
  params.push(limit);
  const rows = await many(
    `SELECT * FROM trade_journal WHERE ${where} ORDER BY ts DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map((row) => ({
    id: row.id,
    mode: row.mode,
    ts: row.ts,
    entry_time: row.entry_time,
    exit_time: row.exit_time,
    symbol: row.symbol,
    option_type: row.option_type,
    quantity: row.quantity,
    entry_price: row.entry_price == null ? null : Number(row.entry_price),
    exit_price: row.exit_price == null ? null : Number(row.exit_price),
    high: row.high == null ? null : Number(row.high),
    gross_pnl: row.gross_pnl == null ? null : Number(row.gross_pnl),
    charges: row.charges == null ? null : Number(row.charges),
    brokerage: row.brokerage == null ? 0 : Number(row.brokerage),
    statutory_charges: row.statutory_charges == null ? 0 : Number(row.statutory_charges),
    gst: row.gst == null ? 0 : Number(row.gst),
    charge_breakdown: row.charge_breakdown ?? null,
    charge_breakdown_json: row.charge_breakdown ?? null,
    net_pnl: row.net_pnl == null ? null : Number(row.net_pnl),
    outcome: row.outcome,
    entry_reason: row.entry_reason,
    exit_reason: row.exit_reason,
    features: row.features,
  }));
}

function performanceMetrics(rows) {
  const gross = rows.reduce((sum, r) => sum + (r.gross_pnl ?? 0), 0);
  const charges = rows.reduce((sum, r) => sum + (r.charges ?? 0), 0);
  const net = rows.reduce((sum, r) => sum + (r.net_pnl ?? 0), 0);
  const brokerage = rows.reduce((sum, r) => sum + componentTotal(r, 'brokerage'), 0);
  const statutory = rows.reduce((sum, r) => sum + componentTotal(r, 'statutory'), 0);
  const gst = rows.reduce((sum, r) => sum + componentTotal(r, 'gst'), 0);
  const winning = rows.filter((r) => (r.net_pnl ?? 0) > 0);
  const losing = rows.filter((r) => (r.net_pnl ?? 0) < 0);
  const grossProfit = winning.reduce((sum, r) => sum + Math.max(0, r.net_pnl ?? 0), 0);
  const grossLoss = Math.abs(losing.reduce((sum, r) => sum + Math.min(0, r.net_pnl ?? 0), 0));
  const avgWin = winning.length ? round(grossProfit / winning.length) : 0;
  const avgLoss = losing.length ? round(grossLoss / losing.length) : 0;
  return {
    trades: rows.length,
    winning_trades: winning.length,
    losing_trades: losing.length,
    breakeven_trades: rows.length - winning.length - losing.length,
    gross_profit: round(grossProfit),
    gross_loss: round(grossLoss),
    gross_pnl: round(gross),
    brokerage: round(brokerage),
    statutory_charges: round(statutory),
    gst: round(gst),
    total_charges: round(charges),
    net_pnl: round(net),
    avg_net_profit_per_trade: winning.length ? round(grossProfit / winning.length) : 0,
    avg_net_loss_per_trade: losing.length ? round(grossLoss / losing.length) : 0,
    avg_net_profit_per_trade_all: rows.length ? round(net / rows.length) : 0,
    win_rate: rows.length ? round((winning.length / rows.length) * 100) : null,
    profit_factor: grossLoss > 0 ? round(grossProfit / grossLoss) : (grossProfit > 0 ? null : 0),
  };
}

function componentTotal(row, kind) {
  const breakdown = row.charge_breakdown;
  if (Array.isArray(breakdown)) {
    if (kind === 'brokerage') return breakdown.find((c) => c.component === 'brokerage')?.amount ?? 0;
    if (kind === 'gst') return breakdown.find((c) => c.component === 'gst')?.amount ?? 0;
    if (kind === 'statutory') {
      return breakdown
        .filter((c) => ['exchange_transaction_charges', 'stt', 'stamp_duty', 'sebi_charges', 'ipft'].includes(c.component))
        .reduce((sum, c) => sum + (c.amount ?? 0), 0);
    }
  }
  const fallbacks = {
    brokerage: row.brokerage ?? 0,
    statutory: row.statutory_charges ?? 0,
    gst: row.gst ?? 0,
  };
  return Number(fallbacks[kind] ?? 0);
}

export async function journalStats(mode) {
  const safeMode = normalizeMode(mode, 'journal mode');
  const rows = await journalRows(safeMode, null, 5000);
  return {
    mode: safeMode,
    ...performanceMetrics(rows),
    charges_paid: rows.reduce((sum, r) => sum + (r.charges ?? 0), 0),
    trades: rows.length,
  };
}

export async function reportSummary(period = 'daily', mode) {
  const safeMode = normalizeMode(mode, 'report mode');
  const range = rangeForPeriod(period);
  const all = await journalRows(safeMode, null, 5000);
  const inRange = all.filter((row) => {
    const day = new Date(row.exit_time ?? row.ts).toISOString().slice(0, 10);
    return day >= range.start && day <= range.end;
  });
  const metrics = performanceMetrics(inRange);

  const byDay = new Map();
  for (const row of [...inRange].reverse()) {
    const day = new Date(row.exit_time ?? row.ts).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? 0) + (row.net_pnl ?? 0));
  }
  let cumulative = 0;
  const equityCurve = [];
  for (const [day, pnl] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    cumulative += pnl;
    equityCurve.push({ day, cumulative_net_pnl: round(cumulative) });
  }

  return {
    period,
    mode: safeMode,
    start: range.start,
    end: range.end,
    data_available: inRange.length > 0,
    note: inRange.length ? null : 'No closed trades are stored for this range and mode yet.',
    totals: {
      ...metrics,
      trades: inRange.length,
      wins: metrics.winning_trades,
      losses: metrics.losing_trades,
      win_rate: metrics.win_rate,
      gross_pnl: metrics.gross_pnl,
      charges: metrics.total_charges,
      net_pnl: metrics.net_pnl,
      profit_factor: metrics.profit_factor,
      avg_net_per_trade: metrics.avg_net_profit_per_trade_all,
      avg_net_profit_per_trade: metrics.avg_net_profit_per_trade,
      avg_net_loss_per_trade: metrics.avg_net_loss_per_trade,
      brokerage: metrics.brokerage,
      statutory_charges: metrics.statutory_charges,
      gst: metrics.gst,
      total_charges: metrics.total_charges,
    },
    journal: inRange,
    equity_curve: equityCurve,
    strategies: [],
    live_strategies: [],
  };
}

export async function exportCsv(period = 'daily', mode) {
  const summary = await reportSummary(period, mode);
  const header = ['id', 'ts', 'symbol', 'option_type', 'quantity', 'entry_price', 'high', 'exit_price', 'gross_pnl', 'charges', 'brokerage', 'statutory_charges', 'gst', 'net_pnl', 'outcome', 'entry_reason', 'exit_reason'];
  const escape = (value) => {
    if (value == null) return '';
    const text = String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [header.join(',')];
  for (const row of summary.journal) {
    lines.push(header.map((key) => escape(row[key])).join(','));
  }
  return lines.join('\n');
}

export async function strategyPerformance() {
  return many(
    `SELECT strategy_key AS name, timeframe, metrics, created_at FROM backtest_runs ORDER BY id DESC LIMIT 20`,
  ).then((rows) => rows.map((row) => ({
    strategy_id: row.name,
    name: row.name,
    window: row.timeframe,
    trades: row.metrics?.trades ?? 0,
    win_rate: row.metrics?.win_rate ?? null,
    net_pnl: row.metrics?.net_pnl ?? null,
    max_drawdown: row.metrics?.max_drawdown ?? null,
  })));
}
