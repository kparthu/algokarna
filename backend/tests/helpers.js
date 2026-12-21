// Deterministic fixture builders for tests. No network or database is used here.
export function makeCandles({ count = 80, start = 20000, step = 5, direction = 'up', intervalMs = 5 * 60_000, startTime = Date.UTC(2026, 11, 16, 3, 45) } = {}) {
  const candles = [];
  let price = start;
  for (let i = 0; i < count; i += 1) {
    const drift = direction === 'up' ? step : direction === 'down' ? -step : (i % 2 === 0 ? step : -step);
    const open = price;
    const close = Math.max(1, price + drift);
    const high = Math.max(open, close) + step * 0.4;
    const low = Math.min(open, close) - step * 0.4;
    candles.push({
      ts: new Date(startTime + i * intervalMs).toISOString(),
      open, high, low, close,
      volume: 1000 + i * 25,
    });
    price = close;
  }
  return candles;
}

export function makeQuote(overrides = {}) {
  const now = new Date();
  return {
    instrumentToken: 1,
    symbol: 'NIFTY2612220000CE',
    exchange: 'NSE',
    expiry: '2026-12-22',
    strike: 24000,
    optionType: 'CE',
    ltp: 120,
    bid: 119.5,
    ask: 120.5,
    volume: 50000,
    openInterest: 120000,
    exchangeTimestamp: now.toISOString(),
    receivedTimestamp: now.toISOString(),
    source: 'test',
    ...overrides,
  };
}

export function makeContract(overrides = {}) {
  return {
    instrument_token: 5001,
    symbol: 'NIFTY2612224000CE',
    exchange: 'NSE',
    segment: 'NSE-FO',
    name: 'NIFTY',
    instrument_type: 'OPTIDX',
    expiry: '2026-12-22',
    strike: 24000,
    option_type: 'CE',
    lot_size: 65,
    tick_size: 0.05,
    ...overrides,
  };
}
