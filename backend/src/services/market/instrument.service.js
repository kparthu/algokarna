import { config } from '../../config.js';
import { query, one, many } from '../../db.js';
import { logEvent } from '../audit.service.js';
import { todayIst } from '../../lib/time.js';

const NIFTY_SPOT_TOKEN = 99926000;
export const NIFTY_SPOT_TOKEN_DEFAULT = NIFTY_SPOT_TOKEN;

const cache = {
  loadedAt: 0,
  byToken: new Map(),
  expiry: null,
  contracts: [],
};

const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };

// Angel master expiry format: DDMMMYYYY (for example 22DEC2026).
export function parseAngelExpiry(value) {
  if (!value) return null;
  const text = String(value).trim().toUpperCase();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const match = text.match(/^(\d{1,2})([A-Z]{3})(\d{4})$/);
  if (!match) return null;
  const [, day, month, year] = match;
  if (!MONTHS[month]) return null;
  return `${year}-${MONTHS[month]}-${day.padStart(2, '0')}`;
}

export async function syncInstruments() {
  const response = await fetch(config.angelInstrumentUrl, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Instrument master download failed (${response.status}).`);
  const all = await response.json();
  if (!Array.isArray(all)) throw new Error('Instrument master response is not a list.');

  const today = todayIst();
  const rows = [];
  for (const item of all) {
    const segment = item.exch_seg ?? item.exch_segment;
    if (segment === 'NSE' || segment === 'NSE-CM') {
      if (item.instrumenttype === 'AMXIDX' && item.name === 'NIFTY') {
        rows.push({
          token: Number(item.token),
          exchange: 'NSE',
          segment: 'NSE-CM',
          symbol: 'NIFTY',
          name: 'NIFTY 50',
          type: 'INDEX',
          expiry: null,
          strike: null,
          optionType: null,
          lotSize: null,
          tickSize: item.tick_size ? Number(item.tick_size) / 100 : 0.05,
        });
      }
      continue;
    }
    if ((segment === 'NFO' || segment === 'NSE-FO') && item.name === 'NIFTY' && item.instrumenttype === 'OPTIDX') {
      const expiry = parseAngelExpiry(item.expiry);
      if (!expiry || expiry < today) continue;
      const optionType = item.optiontype || (String(item.symbol).endsWith('CE') ? 'CE' : String(item.symbol).endsWith('PE') ? 'PE' : null);
      if (!optionType) continue;
      rows.push({
        token: Number(item.token),
        exchange: 'NSE',
        segment: 'NSE-FO',
        symbol: item.symbol,
        name: item.name,
        type: 'OPTIDX',
        expiry,
        strike: Number(item.strike) / 100,
        optionType,
        lotSize: Number(item.lotsize) || null,
        tickSize: item.tick_size ? Number(item.tick_size) / 100 : 0.05,
      });
    }
  }
  if (!rows.some((row) => row.type === 'INDEX')) {
    rows.push({
      token: NIFTY_SPOT_TOKEN,
      exchange: 'NSE',
      segment: 'NSE-CM',
      symbol: 'NIFTY',
      name: 'NIFTY 50',
      type: 'INDEX',
      expiry: null,
      strike: null,
      optionType: null,
      lotSize: null,
      tickSize: 0.05,
    });
  }

  const batchSize = 200;
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const placeholders = [];
    const params = [];
    batch.forEach((row, index) => {
      const base = index * 12;
      placeholders.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12})`,
      );
      params.push(
        row.token,
        row.exchange,
        row.segment,
        row.symbol,
        row.name,
        row.type,
        row.expiry,
        row.strike,
        row.optionType,
        row.lotSize,
        row.tickSize,
        JSON.stringify({ source: 'angel_instrument_master' }),
      );
    });
    await query(
      `INSERT INTO instruments (instrument_token, exchange, segment, symbol, name, instrument_type, expiry, strike, option_type, lot_size, tick_size, raw)
       VALUES ${placeholders.join(',')}
       ON CONFLICT (instrument_token) DO UPDATE SET
         exchange = EXCLUDED.exchange, segment = EXCLUDED.segment, symbol = EXCLUDED.symbol,
         name = EXCLUDED.name, instrument_type = EXCLUDED.instrument_type, expiry = EXCLUDED.expiry,
         strike = EXCLUDED.strike, option_type = EXCLUDED.option_type, lot_size = EXCLUDED.lot_size,
         tick_size = EXCLUDED.tick_size, is_active = true, updated_at = now()`,
      params,
    );
  }

  // Expiries table.
  const expiries = [...new Set(rows.filter((r) => r.expiry).map((r) => r.expiry))].sort();
  if (expiries.length) {
    const current = expiries.find((expiry) => expiry >= today) || expiries[0];
    for (const expiry of expiries) {
      await query(
        `INSERT INTO expiries (underlying, expiry, is_current, updated_at) VALUES ('NIFTY',$1,$2,now())
         ON CONFLICT (underlying, expiry) DO UPDATE SET is_current = EXCLUDED.is_current, updated_at = now()`,
        [expiry, expiry === current],
      );
    }
  }
  cache.loadedAt = 0;
  await logEvent('info', 'market', `Instrument master synced: ${rows.length} NIFTY instruments.`);
  return { instruments: rows.length, expiries: expiries.length, current_expiry: expiries[0] ?? null };
}

export async function loadCache(force = false) {
  if (!force && cache.loadedAt && Date.now() - cache.loadedAt < 60_000) return cache;
  const rows = await many(
    `SELECT * FROM instruments WHERE is_active = true AND (instrument_type = 'INDEX' OR (instrument_type = 'OPTIDX' AND name = 'NIFTY')) ORDER BY expiry, strike`,
  );
  const byToken = new Map();
  for (const row of rows) byToken.set(Number(row.instrument_token), row);
  const today = todayIst();
  const expiryRow = await one(`SELECT expiry FROM expiries WHERE underlying = 'NIFTY' AND is_current = true LIMIT 1`);
  let expiry = expiryRow?.expiry ? toDateString(expiryRow.expiry) : null;
  if (!expiry || expiry < today) {
    const next = await one(
      `SELECT expiry FROM expiries WHERE underlying = 'NIFTY' AND expiry >= $1 ORDER BY expiry LIMIT 1`,
      [today],
    );
    expiry = next?.expiry ? toDateString(next.expiry) : null;
    if (expiry) {
      await query(
        `UPDATE expiries SET is_current = (expiry = $1), updated_at = now() WHERE underlying = 'NIFTY'`,
        [expiry],
      );
    }
  }
  const contracts = rows
    .filter((row) => row.instrument_type === 'OPTIDX' && (!expiry || toDateString(row.expiry) === expiry))
    .map(normalizeInstrument);
  cache.loadedAt = Date.now();
  cache.byToken = byToken;
  cache.expiry = expiry;
  cache.contracts = contracts;
  return cache;
}

export function toDateString(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  return new Date(value).toISOString().slice(0, 10);
}

export function normalizeInstrument(row) {
  return {
    instrument_token: Number(row.instrument_token),
    exchange: row.exchange,
    segment: row.segment,
    symbol: row.symbol,
    name: row.name,
    instrument_type: row.instrument_type,
    expiry: toDateString(row.expiry),
    strike: row.strike == null ? null : Number(row.strike),
    option_type: row.option_type,
    lot_size: row.lot_size == null ? null : Number(row.lot_size),
    tick_size: row.tick_size == null ? null : Number(row.tick_size),
  };
}

export async function getNiftySpotInstrument() {
  const row = await one(
    `SELECT * FROM instruments WHERE instrument_token = $1 OR (instrument_type = 'INDEX' AND symbol = 'NIFTY') ORDER BY instrument_type = 'INDEX' DESC LIMIT 1`,
    [NIFTY_SPOT_TOKEN],
  );
  if (row) return normalizeInstrument(row);
  return {
    instrument_token: NIFTY_SPOT_TOKEN,
    exchange: 'NSE',
    segment: 'NSE-CM',
    symbol: 'NIFTY',
    name: 'NIFTY 50',
    instrument_type: 'INDEX',
    expiry: null,
    strike: null,
    option_type: null,
    lot_size: null,
    tick_size: 0.05,
  };
}

export async function getInstrument(token) {
  const loaded = await loadCache();
  const row = loaded.byToken.get(Number(token));
  if (row) return normalizeInstrument(row);
  const dbRow = await one(`SELECT * FROM instruments WHERE instrument_token = $1`, [token]);
  return dbRow ? normalizeInstrument(dbRow) : null;
}

export async function getCurrentExpiry() {
  const loaded = await loadCache();
  if (loaded.expiry) return loaded.expiry;
  const row = await one(
    `SELECT expiry FROM expiries WHERE underlying = 'NIFTY' AND expiry >= $1 ORDER BY expiry LIMIT 1`,
    [todayIst()],
  );
  return row ? toDateString(row.expiry) : null;
}

export async function getOptionContracts(expiry = null) {
  const loaded = await loadCache();
  if (loaded.contracts.length && (!expiry || expiry === loaded.expiry)) return loaded.contracts;
  const rows = await many(
    `SELECT * FROM instruments WHERE instrument_type = 'OPTIDX' AND name = 'NIFTY' ${
      expiry ? 'AND expiry = $1' : ''
    } ORDER BY strike, option_type`,
    expiry ? [expiry] : [],
  );
  return rows.map(normalizeInstrument);
}

export async function getContractsForExpiry(expiry) {
  return many(
    `SELECT * FROM instruments WHERE instrument_type = 'OPTIDX' AND name = 'NIFTY' AND expiry = $1 ORDER BY strike, option_type`,
    [expiry],
  ).then((rows) => rows.map(normalizeInstrument));
}

export function resetCache() {
  cache.loadedAt = 0;
  cache.contracts = [];
  cache.byToken = new Map();
  cache.expiry = null;
}

export async function instrumentSummary() {
  const loaded = await loadCache();
  return {
    nifty_spot_token: NIFTY_SPOT_TOKEN,
    current_expiry: loaded.expiry,
    option_contracts: loaded.contracts.length,
    ce_contracts: loaded.contracts.filter((c) => c.option_type === 'CE').length,
    pe_contracts: loaded.contracts.filter((c) => c.option_type === 'PE').length,
  };
}
