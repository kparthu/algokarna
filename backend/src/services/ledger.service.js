import { many, query } from '../db.js';
import { todayIst } from '../lib/time.js';
import { getCapital } from './risk.service.js';
import { getOpenPositions } from './execution/execution.service.js';

function round(value) {
  return Math.round(Number(value ?? 0) * 100) / 100;
}

function istDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function istTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '00:00:00';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date);
}

async function computePaperLedgerTotals() {
  const [capital, cashEntries, trades] = await Promise.all([
    getCapital(),
    many(`SELECT id, entry_date::text AS entry_date, type, amount, description, created_at
          FROM paper_cash_ledger_entries ORDER BY entry_date ASC, id ASC`),
    many(`SELECT id, symbol, option_type, quantity, net_pnl, outcome, exit_time, ts
          FROM trade_journal WHERE mode = 'paper' ORDER BY coalesce(exit_time, ts) ASC, id ASC`),
  ]);

  const deposits = round(cashEntries.filter((row) => row.type === 'DEPOSIT').reduce((sum, row) => sum + Number(row.amount), 0));
  const withdrawals = round(cashEntries.filter((row) => row.type === 'WITHDRAWAL').reduce((sum, row) => sum + Number(row.amount), 0));
  const openingBalance = round(Number(capital) - deposits + withdrawals);
  const tradingPnl = round(trades.reduce((sum, row) => sum + Number(row.net_pnl ?? 0), 0));
  const ledgerBalance = round(openingBalance + tradingPnl + deposits - withdrawals);
  return { capital, cashEntries, trades, deposits, withdrawals, openingBalance, tradingPnl, ledgerBalance };
}

export async function getPaperLedgerBalance() {
  const { ledgerBalance } = await computePaperLedgerTotals();
  return ledgerBalance;
}

// Paper account view: configured capital is today's opening balance plus
// today's cash deposits and withdrawals (but before today's trading P&L).
// Available is the current ledger balance before positions.
export async function getPaperAccountSnapshot(day = todayIst()) {
  const { cashEntries, trades, openingBalance, ledgerBalance } = await computePaperLedgerTotals();
  const cashThroughToday = cashEntries
    .filter((row) => String(row.entry_date).slice(0, 10) <= day)
    .reduce((sum, row) => sum + (row.type === 'DEPOSIT' ? Number(row.amount) : -Number(row.amount)), 0);
  const priorTrades = trades
    .filter((row) => (istDate(row.exit_time ?? row.ts) ?? '') < day)
    .reduce((sum, row) => sum + Number(row.net_pnl ?? 0), 0);
  const configuredToday = round(openingBalance + cashThroughToday + priorTrades);
  return {
    configured: configuredToday,
    available: ledgerBalance,
    equity: ledgerBalance,
    ledger_balance: ledgerBalance,
  };
}

export async function getPaperLedger() {
  const [{ capital, cashEntries, trades, deposits, withdrawals, openingBalance, tradingPnl, ledgerBalance }, positions] = await Promise.all([
    computePaperLedgerTotals(),
    getOpenPositions('paper'),
  ]);
  const unrealizedPnl = round(positions.reduce((sum, position) => sum + Number(position.unrealised_pnl ?? 0), 0));
  const deployed = round(positions.reduce((sum, position) => sum + Number(position.entry_price ?? 0) * Number(position.quantity ?? 0), 0));

  const firstDate = cashEntries[0]?.entry_date ?? istDate(trades[0]?.exit_time ?? trades[0]?.ts) ?? istDate(new Date());
  const events = [
    { sort: '0000-00-00|0', date: firstDate, type: 'OPENING_CAPITAL', description: 'Opening Paper capital', amount: openingBalance },
    ...cashEntries.map((row) => ({
      sort: `${row.entry_date}|1|${String(row.id).padStart(10, '0')}`,
      date: row.entry_date,
      type: row.type,
      description: row.description || (row.type === 'DEPOSIT' ? 'Paper deposit' : 'Paper withdrawal'),
      amount: row.type === 'DEPOSIT' ? Number(row.amount) : -Number(row.amount),
    })),
    ...trades.map((row) => ({
      sort: `${istDate(row.exit_time ?? row.ts)}|2|${String(row.id).padStart(10, '0')}`,
      date: istDate(row.exit_time ?? row.ts),
      type: 'TRADING_PNL',
      description: [row.symbol, row.outcome].filter(Boolean).join(' · '),
      amount: Number(row.net_pnl ?? 0),
    })),
  ].sort((a, b) => a.sort.localeCompare(b.sort));

  let balance = 0;
  const rows = events.map((event) => {
    balance = round(balance + event.amount);
    return {
      date: event.date,
      type: event.type,
      description: event.description,
      amount: round(event.amount),
      balance,
    };
  });

  return {
    account: {
      configured_capital: round(capital),
      available_cash: round(ledgerBalance - deployed),
    },
    totals: {
      opening_balance: openingBalance,
      trading_pnl: tradingPnl,
      deposits,
      withdrawals,
      ledger_balance: ledgerBalance,
      unrealized_pnl: unrealizedPnl,
    },
    rows,
  };
}

function normalizeDate(value) {
  const text = String(value ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

export async function addPaperLedgerEntry({ type, amount, entry_date: entryDate, description }, actor = 'operator') {
  const parsed = Number(amount);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    const error = new Error(`${type === 'DEPOSIT' ? 'Deposit' : 'Withdrawal'} amount must be positive.`);
    error.status = 422;
    throw error;
  }
  const date = normalizeDate(entryDate) ?? istDate(new Date());
  const note = description ? String(description).slice(0, 240) : null;
  await query(
    `INSERT INTO paper_cash_ledger_entries (entry_date, type, amount, description, created_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [date, type, round(parsed), note, actor],
  );
  return getPaperLedger();
}
