import { config } from '../../config.js';
import { query, one } from '../../db.js';
import { ensureSession, getCredentialsDecrypted } from '../broker/broker.service.js';
import * as angel from '../broker/angel.client.js';
import { injectQuote, getLatestQuoteWithFreshness } from './tick.service.js';
import { getOptionContracts, getNiftySpotInstrument, getCurrentExpiry, loadCache } from './instrument.service.js';
import { logEvent } from '../audit.service.js';

function pickNumber(...values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function parseQuoteItem(item, meta, receivedAt = new Date()) {
  const token = Number(item.symbolToken ?? meta?.instrument_token);
  const ltp = pickNumber(item.ltp, item.lastTradedPrice);
  if (token == null || ltp == null) return null;
  const bid = pickNumber(item.bid, item.bestBuyPrice);
  const ask = pickNumber(item.ask, item.bestSellPrice);
  return {
    instrumentToken: token,
    symbol: item.tradingSymbol ?? meta?.symbol ?? null,
    exchange: item.exchange ?? meta?.exchange ?? 'NSE',
    expiry: meta?.expiry ?? null,
    strike: meta?.strike ?? null,
    optionType: meta?.option_type ?? null,
    ltp,
    bid,
    ask,
    volume: pickNumber(item.tradeVolume, item.volume, item.totalTradedVolume),
    openInterest: pickNumber(item.opnInterest, item.openInterest, item.oi, item.open_interest),
    exchangeTimestamp: receivedAt.toISOString(),
    receivedTimestamp: receivedAt.toISOString(),
    source: 'angel_one_quote',
    raw: { open: item.open, high: item.high, low: item.low, close: item.close },
  };
}

export async function fetchLiveQuotes(instrumentSpecs) {
  const session = await ensureSession();
  if (!session) return { ok: false, error: 'No verified Angel One session.', quotes: [] };
  const cred = await getCredentialsDecrypted();
  if (!cred) return { ok: false, error: 'Broker credentials unavailable.', quotes: [] };
  const exchangeTokens = { NSE: [], NFO: [] };
  const metaByToken = new Map();
  for (const spec of instrumentSpecs) {
    const token = Number(spec.instrument_token ?? spec.token);
    if (!Number.isFinite(token)) continue;
    const key = spec.exchange === 'NSE' && spec.instrument_type === 'INDEX' ? 'NSE' : (spec.segment === 'NSE-CM' || spec.exchange === 'NSE' ? 'NSE' : 'NFO');
    const bucket = spec.instrument_type === 'INDEX' || spec.segment === 'NSE-CM' ? 'NSE' : 'NFO';
    if (!exchangeTokens[bucket].includes(String(token))) exchangeTokens[bucket].push(String(token));
    metaByToken.set(token, spec);
  }
  const quotes = [];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    for (let i = 0; i < exchangeTokens.NSE.length; i += 50) {
      if (i > 0) await sleep(650);
      const batch = exchangeTokens.NSE.slice(i, i + 50);
      const fetched = await angel.getQuotes({
        apiKey: cred.api_key, jwt: session.jwt, clientId: cred.client_id,
        exchangeTokens: { NSE: batch }, mode: 'FULL',
      });
      for (const item of fetched) {
        const parsed = parseQuoteItem(item, metaByToken.get(Number(item.symbolToken)));
        if (parsed) {
          injectQuote(parsed);
          quotes.push(parsed);
        }
      }
    }
    for (let i = 0; i < exchangeTokens.NFO.length; i += 50) {
      if (i > 0 || exchangeTokens.NSE.length) await sleep(650);
      const batch = exchangeTokens.NFO.slice(i, i + 50);
      const fetched = await angel.getQuotes({
        apiKey: cred.api_key, jwt: session.jwt, clientId: cred.client_id,
        exchangeTokens: { NFO: batch }, mode: 'FULL',
      });
      for (const item of fetched) {
        const parsed = parseQuoteItem(item, metaByToken.get(Number(item.symbolToken)));
        if (parsed) {
          injectQuote(parsed);
          quotes.push(parsed);
        }
      }
    }
    return { ok: true, error: null, quotes };
  } catch (error) {
    await logEvent('warn', 'market', 'Live quote fetch failed.', { error: error.message, rateLimited: Boolean(error.rateLimited) });
    return { ok: false, error: error.message, rateLimited: Boolean(error.rateLimited), quotes };
  }
}

export async function refreshOptionQuotes(expiry = null) {
  const targetExpiry = expiry || (await getCurrentExpiry());
  const spot = await getNiftySpotInstrument();
  const contracts = targetExpiry ? await getOptionContracts(targetExpiry) : await getOptionContracts();
  const specs = [spot, ...contracts];
  const result = await fetchLiveQuotes(specs);
  return { ...result, expiry: targetExpiry, contracts, spot };
}

export function buildLiveOptionChain(contracts, spotToken, now = new Date()) {
  const rows = [];
  let totalCeOi = 0;
  let totalPeOi = 0;
  let totalCeVolume = 0;
  let totalPeVolume = 0;
  let spotLtp = null;
  const spotQuote = getLatestQuoteWithFreshness(spotToken, now);
  if (spotQuote.quote) spotLtp = spotQuote.quote.ltp;

  for (const contract of contracts) {
    const { quote, freshness } = getLatestQuoteWithFreshness(contract.instrument_token, now);
    const row = {
      instrument_token: contract.instrument_token,
      symbol: contract.symbol,
      strike: contract.strike,
      expiry: contract.expiry,
      option_type: contract.option_type,
      lot_size: contract.lot_size,
      ltp: quote?.ltp ?? null,
      bid: quote?.bid ?? null,
      ask: quote?.ask ?? null,
      volume: quote?.volume ?? null,
      open_interest: quote?.openInterest ?? null,
      change_in_open_interest: quote?.changeInOpenInterest ?? null,
      freshness: freshness.status,
      age_seconds: freshness.ageSeconds,
      exchange_timestamp: quote?.exchangeTimestamp ?? null,
      source: quote?.source ?? null,
    };
    if (contract.option_type === 'CE') {
      totalCeOi += row.open_interest ?? 0;
      totalCeVolume += row.volume ?? 0;
    } else {
      totalPeOi += row.open_interest ?? 0;
      totalPeVolume += row.volume ?? 0;
    }
    rows.push(row);
  }
  const atmStrike = spotLtp != null && rows.length
    ? rows.reduce((best, row) => (Math.abs(row.strike - spotLtp) < Math.abs(best - spotLtp) ? row.strike : best), rows[0].strike)
    : null;
  return {
    expiry: rows[0]?.expiry ?? null,
    spot: spotLtp,
    spot_freshness: spotQuote.freshness,
    atm_strike: atmStrike,
    rows,
    pcr: {
      status: totalCeOi > 0 ? 'CALCULATED' : 'UNAVAILABLE',
      value: totalCeOi > 0 ? totalPeOi / totalCeOi : null,
      reason: totalCeOi > 0 ? 'Put open interest divided by call open interest.' : 'Call open interest is unavailable.',
      total_put_oi: totalPeOi,
      total_call_oi: totalCeOi,
      updated_at: now.toISOString(),
      scope: 'Current expiry, all stored NIFTY option contracts.',
    },
    volume_pcr: {
      status: totalCeVolume > 0 ? 'CALCULATED' : 'UNAVAILABLE',
      value: totalCeVolume > 0 ? totalPeVolume / totalCeVolume : null,
      total_put_volume: totalPeVolume,
      total_call_volume: totalCeVolume,
      scope: 'Current expiry, traded volume.',
    },
  };
}

export async function captureOptionChain(expiry = null) {
  const targetExpiry = expiry || (await getCurrentExpiry());
  const live = await refreshOptionQuotes(targetExpiry);
  const contracts = live.contracts || [];
  const spot = await getNiftySpotInstrument();
  const chain = buildLiveOptionChain(contracts, spot.instrument_token);
  if (!chain.rows.some((row) => row.ltp != null)) {
    return { ok: false, error: live.error || 'No live quotes available to capture.', chain };
  }
  const result = await query(
    `INSERT INTO option_chain_snapshots (underlying, expiry, spot, atm_strike, pcr, volume_pcr, total_ce_oi, total_pe_oi, total_ce_volume, total_pe_volume, payload, source)
     VALUES ('NIFTY',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'angel_one_quote') RETURNING id`,
    [
      chain.expiry, chain.spot, chain.atm_strike, chain.pcr.value, chain.volume_pcr.value,
      chain.pcr.total_call_oi, chain.pcr.total_put_oi, chain.volume_pcr.total_call_volume, chain.volume_pcr.total_put_volume,
      JSON.stringify({ rows: chain.rows }),
    ],
  );
  return { ok: true, id: result.rows[0]?.id ?? null, chain, captured_at: new Date().toISOString() };
}

export async function getStoredOptionChain(expiry = null, live = false) {
  const targetExpiry = expiry || (await getCurrentExpiry());
  let chainResult = null;
  let fetchError = null;
  if (live) {
    const refreshed = await refreshOptionQuotes(targetExpiry);
    fetchError = refreshed.error;
    chainResult = refreshed;
  }
  const contracts = chainResult?.contracts?.length ? chainResult.contracts : await getOptionContracts(targetExpiry);
  const spot = await getNiftySpotInstrument();
  const chain = buildLiveOptionChain(contracts, spot.instrument_token);
  const contractsMeta = await loadCache();
  return {
    underlying: 'NIFTY',
    expiry: targetExpiry || chain.expiry,
    spot: chain.spot,
    atm_strike: chain.atm_strike,
    pcr: chain.pcr,
    volume_pcr: chain.volume_pcr,
    rows: chain.rows,
    contracts: contracts.length,
    ce_contracts: contracts.filter((c) => c.option_type === 'CE').length,
    pe_contracts: contracts.filter((c) => c.option_type === 'PE').length,
    fetch_error: fetchError,
    current_expiry: contractsMeta.expiry,
    captured_at: new Date().toISOString(),
    subscription_status: 'Live quotes require a connected Angel One session.',
  };
}
