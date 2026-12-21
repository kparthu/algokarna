// Angel One / NSE NIFTY index-options charge engine for paper trading.
// One deterministic, versioned rate table. Every executed order stores the
// rates and amounts used, so old reports never recompute with new rates.

export const CHARGE_TABLE_VERSION = 'nse-nifty-options-2026-12';

export const CHARGE_RATES = Object.freeze({
  version: CHARGE_TABLE_VERSION,
  currency: 'INR',
  quantity_unit: 'shares',
  brokerage_per_order: 20, // INR, charged once per executed order
  brokerage_flat_cap_per_order: null, // null means the flat rate applies at any size
  nse_transaction_charge_rate: 0.000355299, // 0.0355299% of turnover
  stt_sell_rate: 0.001, // 0.10% of sell premium turnover
  stamp_buy_rate: 0.00003, // 0.003% of buy premium turnover
  sebi_charges_rate: 0.000001, // 0.0001% of turnover
  ipft_rate: 0.0000000001, // 0.0000001% of turnover
  gst_rate: 0.18, // 18% on brokerage + exchange charges + SEBI + IPFT
});

export function roundToPaise(value) {
  return Math.round(Number(value) * 100) / 100;
}

function rateLine(name, turnover, rate) {
  return { component: name, turnover, rate: Number(rate), amount: roundToPaise(turnover * rate) };
}

// Build the full breakdown for one executed order.
// turnover = premium * quantity. Charges are computed from that order only.
export function calculateOrderCharges({ premium, quantity, side, rates = CHARGE_RATES }) {
  const price = Number(premium);
  const qty = Number(quantity);
  if (!Number.isFinite(price) || price < 0) throw new Error('Premium must be zero or positive.');
  if (!Number.isFinite(qty) || qty <= 0) throw new Error('Quantity must be positive.');
  if (side !== 'BUY' && side !== 'SELL') throw new Error('Side must be BUY or SELL.');

  const turnover = roundToPaise(price * qty);
  const components = [];
  const push = (component, amount, extra = {}) => components.push({ component, amount: roundToPaise(amount), ...extra });

  // Brokerage: one flat amount per executed order, never a percentage.
  push('brokerage', roundToPaise(Number(rates.brokerage_per_order)));
  push('exchange_transaction_charges', rateLine('exchange_transaction_charges', turnover, rates.nse_transaction_charge_rate).amount);
  push('sebi_charges', rateLine('sebi_charges', turnover, rates.sebi_charges_rate).amount);
  push('ipft', rateLine('ipft', turnover, rates.ipft_rate).amount);
  if (side === 'SELL') push('stt', rateLine('stt', turnover, rates.stt_sell_rate).amount);
  if (side === 'BUY') push('stamp_duty', rateLine('stamp_duty', turnover, rates.stamp_buy_rate).amount);

  // GST is charged on the service charges only, never on STT or stamp duty.
  const gstBase = components
    .filter((row) => ['brokerage', 'exchange_transaction_charges', 'sebi_charges', 'ipft'].includes(row.component))
    .reduce((sum, row) => sum + row.amount, 0);
  push('gst', roundToPaise(gstBase * rates.gst_rate), { base: roundToPaise(gstBase) });

  const total = roundToPaise(components.reduce((sum, row) => sum + row.amount, 0));
  return {
    version: rates.version,
    side,
    premium: roundToPaise(price),
    quantity: qty,
    turnover,
    components,
    total,
  };
}

// Convenience lookup kept for existing callers.
export function estimateOptionCharges({ premium, quantity, side = 'BUY' }) {
  return calculateOrderCharges({ premium, quantity, side }).total;
}

export function roundTripCharges({ entryPremium, exitPremium, quantity }) {
  return (
    calculateOrderCharges({ premium: entryPremium, quantity, side: 'BUY' }).total +
    calculateOrderCharges({ premium: exitPremium, quantity, side: 'SELL' }).total
  );
}

export function maxAffordablePremium({ capital, lotSize, reservePct = 0.05 }) {
  const lot = Number(lotSize) || 1;
  const reserve = Number(capital) * reservePct;
  const usable = Math.max(0, Number(capital) - reserve);
  let low = 0;
  let high = Math.max(0, usable / lot);
  for (let i = 0; i < 40; i += 1) {
    const mid = (low + high) / 2;
    const cost = mid * lot + roundTripCharges({ entryPremium: mid, exitPremium: mid, quantity: lot });
    if (cost <= usable) low = mid;
    else high = mid;
  }
  return Math.floor(low * 100) / 100;
}
