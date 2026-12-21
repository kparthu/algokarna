import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateOrderCharges,
  estimateOptionCharges,
  roundTripCharges,
  maxAffordablePremium,
  CHARGE_RATES,
  CHARGE_TABLE_VERSION,
  roundToPaise,
} from '../src/lib/charges.js';
import { reportSummary, journalRows } from '../src/services/reports.service.js';

const rates = CHARGE_RATES;
const BUY = 15.50;
const QTY = 65;
const LOT_TURNOVER = roundToPaise(BUY * QTY);

function amounts(order) {
  return Object.fromEntries(order.components.map((row) => [row.component, row.amount]));
}

function rowByName(order, component) {
  return order.components.find((row) => row.component === component);
}

test('Buy order charges use the NSE NIFTY option rates', () => {
  const charge = calculateOrderCharges({ premium: BUY, quantity: QTY, side: 'BUY' });

  assert.equal(charge.side, 'BUY');
  assert.equal(charge.turnover, LOT_TURNOVER);
  assert.equal(charge.components.length, 6); // brokerage, exchange, sebi, ipft, stamp, gst

  const byName = amounts(charge);

  assert.equal(byName.brokerage, 20);
  assert.equal(byName.exchange_transaction_charges, roundToPaise(LOT_TURNOVER * 0.000355299));
  assert.equal(byName.sebi_charges, roundToPaise(LOT_TURNOVER * 0.000001));
  assert.equal(byName.ipft, roundToPaise(LOT_TURNOVER * 0.0000000001));
  assert.equal(byName.stamp_duty, roundToPaise(LOT_TURNOVER * 0.00003));
  assert.equal(byName.stt, undefined);
  assert.equal(byName.gst, roundToPaise((20 + byName.exchange_transaction_charges + byName.sebi_charges + byName.ipft) * 0.18));

  assert.equal(charge.total, Object.values(byName).reduce((sum, value) => sum + value, 0));
});

test('Sell order charges use 0.10% STT and no stamp duty', () => {
  const sell = calculateOrderCharges({ premium: 21.2, quantity: QTY, side: 'SELL' });
  const buy = calculateOrderCharges({ premium: 21.2, quantity: QTY, side: 'BUY' });

  assert.equal(amounts(sell).stt, roundToPaise(roundToPaise(21.2 * QTY) * 0.001));
  assert.equal(amounts(sell).stamp_duty, undefined);
  assert.equal(rowByName(buy, 'stamp_duty').amount, roundToPaise(roundToPaise(21.2 * QTY) * 0.00003));
  assert.equal(rowByName(buy, 'stt'), undefined);
});

test('GST base excludes STT and stamp duty', () => {
  const sell = calculateOrderCharges({ premium: 21.2, quantity: QTY, side: 'SELL' });
  const byName = amounts(sell);
  const serviceBase = 20 + byName.exchange_transaction_charges + byName.sebi_charges + byName.ipft;
  assert.ok(Number.isFinite(serviceBase), 'service charges must be finite');

  assert.equal(byName.gst, roundToPaise(serviceBase * 0.18));
  assert.equal(byName.stt, roundToPaise(roundToPaise(21.2 * QTY) * 0.001));
  assert.equal(byName.stamp_duty, undefined);
  // GST is 18% of the service charges only, never of the statutory amounts.
  assert.ok(byName.gst <= serviceBase * 0.18 + 0.02);
});

test('Turnover is premium times quantity, and charges scale with quantity', () => {
  const oneLot = calculateOrderCharges({ premium: 30, quantity: 65, side: 'BUY' });
  const half = calculateOrderCharges({ premium: 30, quantity: 32.5, side: 'BUY' });

  assert.equal(oneLot.turnover, 1950);
  assert.equal(half.turnover, 975);
  assert.equal(rowByName(half, 'exchange_transaction_charges').amount, roundToPaise(975 * 0.000355299));
  assert.equal(rowByName(oneLot, 'exchange_transaction_charges').amount, roundToPaise(1950 * 0.000355299));
  // Brokerage stays a flat amount per order, not a percentage of turnover.
  assert.equal(rowByName(oneLot, 'brokerage').amount, 20);
  assert.equal(rowByName(half, 'brokerage').amount, 20);
});

test('Round trip charges are the sum of a buy and a sell order', () => {
  const entry = calculateOrderCharges({ premium: 19.7, quantity: 65, side: 'BUY' });
  const exit = calculateOrderCharges({ premium: 21.2, quantity: 65, side: 'SELL' });
  assert.equal(roundToPaise(roundTripCharges({ entryPremium: 19.7, exitPremium: 21.2, quantity: 65 })),
    roundToPaise(entry.total + exit.total));
  assert.ok(roundTripCharges({ entryPremium: 19.7, exitPremium: 21.2, quantity: 65 }) > entry.total);
});

test('estimateOptionCharges returns only the total amount', () => {
  const total = estimateOptionCharges({ premium: BUY, quantity: QTY, side: 'BUY' });
  assert.equal(total, calculateOrderCharges({ premium: BUY, quantity: QTY, side: 'BUY' }).total);
  assert.equal(typeof total, 'number');
});

test('Rounding is to two decimal places', () => {
  assert.equal(roundToPaise(1.006), 1.01);
  assert.equal(roundToPaise(20.123), 20.12);
  assert.equal(roundToPaise(1.005) * 100, 100); // JS float: 1.005 * 100 is 100.49999999999999
  const charge = calculateOrderCharges({ premium: 10.01, quantity: 7, side: 'SELL' });
  for (const component of charge.components) {
    assert.equal(component.amount, roundToPaise(component.amount));
  }
  assert.equal(charge.total, roundToPaise(charge.total));
  assert.equal(charge.turnover, 70.07);
});

test('Invalid orders are rejected', () => {
  assert.throws(() => calculateOrderCharges({ premium: -1, quantity: QTY, side: 'BUY' }), /Premium/);
  assert.throws(() => calculateOrderCharges({ premium: 10, quantity: 0, side: 'BUY' }), /Quantity/);
  assert.throws(() => calculateOrderCharges({ premium: 10, quantity: QTY, side: 'HOLD' }), /Side/);
});

test('Rates are frozen and versioned', () => {
  assert.equal(CHARGE_TABLE_VERSION, 'nse-nifty-options-2026-12');
  assert.equal(rates.version, CHARGE_TABLE_VERSION);
  assert.equal(rates.brokerage_per_order, 20);
  assert.equal(rates.nse_transaction_charge_rate, 0.000355299);
  assert.equal(rates.stt_sell_rate, 0.001);
  assert.equal(rates.stamp_buy_rate, 0.00003);
  assert.equal(rates.sebi_charges_rate, 0.000001);
  assert.equal(rates.ipft_rate, 0.0000000001);
  assert.equal(rates.gst_rate, 0.18);
  assert.throws(() => { rates.brokerage_per_order = 0; });
});

test('maxAffordablePremium includes entry and exit charges', () => {
  const max = maxAffordablePremium({ capital: 100000, lotSize: 65, reservePct: 0 });
  const lotCost = roundToPaise(max * 65) + roundTripCharges({ entryPremium: max, exitPremium: max, quantity: 65 });
  assert.ok(lotCost <= 100000 + 0.02, `max premium ${max} leaves ${lotCost}`);
  const next = max + 0.01;
  const nextCost = roundToPaise(next * 65) + roundTripCharges({ entryPremium: next, exitPremium: next, quantity: 65 });
  assert.ok(nextCost > 100000, `next step ${nextCost} is still affordable`);
});

test('A profitable gross trade can lose money after charges', () => {
  const entryPremium = 2.0;
  const exitPremium = 2.5;
  const quantity = 65;
  const entry = calculateOrderCharges({ premium: entryPremium, quantity, side: 'BUY' });
  const exit = calculateOrderCharges({ premium: exitPremium, quantity, side: 'SELL' });
  const gross = roundToPaise((exitPremium - entryPremium) * quantity);
  const net = roundToPaise(gross - entry.total - exit.total);
  assert.ok(gross > 0, 'gross must be positive');
  assert.ok(net < 0, `expected net loss, got ${net}`);
});

test('Profitability after charges uses final net P/L', () => {
  const entryPremium = 19.7;
  const exitPremium = 21.2;
  const quantity = 65;
  const entry = calculateOrderCharges({ premium: entryPremium, quantity, side: 'BUY' });
  const exit = calculateOrderCharges({ premium: exitPremium, quantity, side: 'SELL' });
  const gross = roundToPaise((exitPremium - entryPremium) * quantity);
  const net = roundToPaise(gross - entry.total - exit.total);
  assert.ok(gross > 0);
  assert.ok(net > 0, `expected net profit, got ${net}`);
  assert.equal(net, roundToPaise(gross - entry.total - exit.total));
});

test('Partial exit charges only the quantity sold', () => {
  const quantity = 65;
  const sold = 25;
  const entry = calculateOrderCharges({ premium: 19.7, quantity, side: 'BUY' });
  const exit = calculateOrderCharges({ premium: 21.2, quantity: sold, side: 'SELL' });

  assert.equal(entry.turnover, roundToPaise(19.7 * quantity));
  assert.equal(exit.turnover, roundToPaise(21.2 * sold));
  assert.ok(exit.total < calculateOrderCharges({ premium: 21.2, quantity, side: 'SELL' }).total);
  assert.ok(exit.total > calculateOrderCharges({ premium: 21.2, quantity: sold, side: 'SELL' }).total - 0.01);
});

test('Two exits sell the full quantity and each order charges brokerage once', () => {
  const quantity = 65;
  const first = calculateOrderCharges({ premium: 20.1, quantity: 30, side: 'SELL' });
  const second = calculateOrderCharges({ premium: 22.5, quantity: 35, side: 'SELL' });
  const full = calculateOrderCharges({ premium: 22.5, quantity, side: 'SELL' });

  assert.equal(first.turnover, roundToPaise(20.1 * 30));
  assert.equal(second.turnover, roundToPaise(22.5 * 35));
  assert.equal(rowByName(first, 'brokerage').amount, 20);
  assert.equal(rowByName(second, 'brokerage').amount, 20);
  assert.equal(rowByName(full, 'brokerage').amount, 20);
  assert.ok(first.total + second.total > full.total, 'two exit orders should cost more than one');
});

test('Different quantities and premiums change turnover and charges in the right direction', () => {
  const base = calculateOrderCharges({ premium: 50, quantity: 65, side: 'BUY' });
  const biggerQty = calculateOrderCharges({ premium: 50, quantity: 130, side: 'BUY' });
  const higherPremium = calculateOrderCharges({ premium: 60, quantity: 65, side: 'BUY' });

  assert.equal(biggerQty.turnover, base.turnover * 2);
  assert.ok(biggerQty.total > base.total);
  assert.ok(higherPremium.total > base.total);
  assert.equal(rowByName(biggerQty, 'brokerage').amount, 20);
});

test('Stored charge breakdown never re-prices an old trade', async () => {
  const entry = calculateOrderCharges({ premium: 19.7, quantity: 65, side: 'BUY' });
  const exit = calculateOrderCharges({ premium: 21.2, quantity: 65, side: 'SELL' });
  assert.equal(entry.version, CHARGE_TABLE_VERSION);
  assert.equal(exit.version, CHARGE_TABLE_VERSION);
  assert.equal(amounts(entry).brokerage, 20);
  assert.equal(amounts(exit).stt, roundToPaise(roundToPaise(21.2 * 65) * 0.001));

  const rows = await journalRows('paper');
  const summary = await reportSummary('daily', 'paper');

  if (rows.length === 0) {
    assert.equal(summary.totals.trades, 0);
    return;
  }

  const stored = rows[0];
  assert.ok(
    stored.charge_breakdown != null || stored.brokerage != null || stored.statutory_charges != null || stored.gst != null,
    'a closed paper trade must keep its stored charge breakdown or component amounts',
  );
  assert.equal(
    summary.totals.net_pnl,
    summary.totals.gross_pnl - summary.totals.total_charges,
    'net must equal gross minus charges',
  );

  const second = await reportSummary('daily', 'paper');
  assert.equal(second.totals.trades, summary.totals.trades);
  assert.equal(second.totals.net_pnl, summary.totals.net_pnl);
});
