import { Router } from 'express';
import { asyncRoute } from '../lib/errors.js';
import { requireAuth, requireCsrf } from '../middleware/auth.js';
import {
  getMarketStatus, startFeed, stopFeed, getContractsReport, getCandleContracts,
  fetchAndStoreCandles, getCandlePayload, getStoredOptionChain, captureOptionChain,
} from '../services/market/market.service.js';
import { syncInstruments, getCurrentExpiry, getOptionContracts, instrumentSummary, loadCache } from '../services/market/instrument.service.js';
import { getLatestQuoteWithFreshness } from '../services/market/tick.service.js';
import { logEvent } from '../services/audit.service.js';

const router = Router();

router.get('/status', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getMarketStatus());
}));

router.get('/instruments', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await instrumentSummary());
}));

router.post('/instruments/sync', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  const result = await syncInstruments();
  res.json({ ok: true, ...result });
}));

router.get('/contracts', requireAuth, asyncRoute(async (req, res) => {
  const expiry = req.query.expiry || (await getCurrentExpiry());
  const contracts = expiry ? await getOptionContracts(expiry) : await getOptionContracts();
  res.json({ underlying: 'NIFTY', expiry, count: contracts.length, contracts });
}));

router.get('/contracts/report', requireAuth, asyncRoute(async (req, res) => {
  res.json(await getContractsReport(req.query.expiry || null));
}));

router.post('/contracts/report/refresh', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const { refreshOptionQuotes } = await import('../services/market/optionchain.service.js');
  const result = await refreshOptionQuotes(req.query.expiry || null);
  res.json({ ok: result.ok, error: result.error, quotes: result.quotes?.length ?? 0 });
}));

router.get('/option-chain', requireAuth, asyncRoute(async (req, res) => {
  const live = ['true', '1'].includes(String(req.query.live || '').toLowerCase());
  res.json(await getStoredOptionChain(req.query.expiry || null, live));
}));

router.post('/option-chain/capture', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const result = await captureOptionChain(req.query.expiry || null);
  res.json(result);
}));

router.get('/option-chain/quote', requireAuth, asyncRoute(async (req, res) => {
  const token = Number(req.query.instrument_token);
  res.json(getLatestQuoteWithFreshness(token));
}));

router.get('/candles', requireAuth, asyncRoute(async (req, res) => {
  res.json(await getCandlePayload(req.query.interval || 'FIVE_MINUTE', req.query.instrument_token || 99926000));
}));

router.get('/candles/contracts', requireAuth, asyncRoute(async (req, res) => {
  res.json(await getCandleContracts(req.query.interval || 'FIVE_MINUTE'));
}));

router.post('/candles/fetch', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const interval = req.query.interval || req.body?.interval || 'FIVE_MINUTE';
  const days = Number(req.query.days || req.body?.days || 5);
  const instrumentToken = req.query.instrument_token || req.body?.instrument_token || 99926000;
  const result = await fetchAndStoreCandles({ instrumentToken, interval, days });
  await logEvent(result.ok ? 'info' : 'warn', 'market', 'Candle fetch completed.', result);
  res.status(result.ok ? 200 : 409).json(result);
}));

router.post('/feed/start', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await startFeed({ source: req.user?.username || 'operator' }));
}));

router.post('/feed/stop', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.json(stopFeed());
}));

export default router;
