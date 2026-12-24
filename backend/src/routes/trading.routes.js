import { Router } from 'express';
import { asyncRoute } from '../lib/errors.js';
import { requireAuth, requireCsrf } from '../middleware/auth.js';
import {
  riskLimitsPayload, updateRiskLimits, riskExposure, setHalt, getRiskState, computeRiskLimits,
  getEmergencyLock, setEmergencyLock,
} from '../services/risk.service.js';
import { getPerformanceIntelligence, listPerformanceSnapshots } from '../services/performance.service.js';
import { getQualityWeights, setQualityWeights } from '../services/analysis/qualityScore.service.js';
import {
  getMode, getLiveArmed, setMode, setLiveArmed, getOpenPositions, closePosition,
  placePaperOrderManual,
} from '../services/execution/execution.service.js';
import { journalRows, journalStats } from '../services/reports.service.js';
import { getPaperLedger, addPaperLedgerEntry } from '../services/ledger.service.js';
import { many } from '../db.js';
import { todayIst } from '../lib/time.js';
import { brokerStatus } from '../services/broker/broker.service.js';
import { config } from '../config.js';

export const riskRouter = Router();

riskRouter.get('/limits', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await riskLimitsPayload());
}));

riskRouter.put('/limits', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await updateRiskLimits(req.body, req.user?.username));
}));

riskRouter.get('/exposure', requireAuth, asyncRoute(async (req, res) => {
  res.json(await riskExposure(req.query.mode || 'paper'));
}));

riskRouter.post('/halt', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await setHalt(req.body?.active, req.body?.reason, req.body?.mode || 'paper', req.user?.username));
}));

riskRouter.get('/emergency-lock', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getEmergencyLock());
}));

riskRouter.post('/emergency-lock', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await setEmergencyLock(Boolean(req.body?.active), req.body?.reason, req.user?.username));
}));

riskRouter.get('/performance', requireAuth, asyncRoute(async (req, res) => {
  res.json(await getPerformanceIntelligence({ mode: req.query.mode || 'paper', persist: false }));
}));

riskRouter.get('/performance/snapshots', requireAuth, asyncRoute(async (req, res) => {
  res.json({ snapshots: await listPerformanceSnapshots(req.query.mode || 'paper') });
}));

riskRouter.post('/performance/snapshot', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await getPerformanceIntelligence({ mode: req.body?.mode || 'paper', persist: true, actor: req.user?.username }));
}));

riskRouter.get('/quality-weights', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ weights: await getQualityWeights() });
}));

riskRouter.put('/quality-weights', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json({ weights: await setQualityWeights(req.body, req.user?.username) });
}));

export const paperRouter = Router();

paperRouter.get('/summary', requireAuth, asyncRoute(async (_req, res) => {
  const mode = 'paper';
  const state = await getRiskState(todayIst(), mode);
  const limits = state.limits;
  const positions = await getOpenPositions(mode);
  const deployed = positions.reduce((sum, p) => sum + Number(p.entry_price) * Number(p.quantity), 0);
  const unrealised = positions.reduce((sum, p) => sum + (p.unrealised_pnl ?? 0), 0);
  const accountEquity = Number(state.equity ?? (limits.capital + Number(state.realised_pnl)));
  res.json({
    account: {
      starting_capital: limits.capital,
      equity: Math.round((accountEquity + unrealised) * 100) / 100,
      available_cash: Math.round(Number(state.available_capital ?? (accountEquity - deployed)) * 100) / 100,
    },
    positions,
    state,
    limits,
  });
}));

paperRouter.get('/ledger', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getPaperLedger());
}));

paperRouter.post('/ledger/deposits', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const { setCapital, getCapital } = await import('../services/risk.service.js');
  const amount = Number(req.body?.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    res.status(422).json({ detail: 'Deposit amount must be positive.' });
    return;
  }
  await addPaperLedgerEntry({
    type: 'DEPOSIT', amount, entry_date: req.body?.entry_date, description: req.body?.description,
  }, req.user?.username);
  const next = (await getCapital()) + amount;
  await setCapital(next, req.user?.username);
  res.json(await getPaperLedger());
}));

paperRouter.post('/ledger/withdrawals', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const { setCapital, getCapital } = await import('../services/risk.service.js');
  const amount = Number(req.body?.amount);
  const current = await getCapital();
  if (!Number.isFinite(amount) || amount <= 0 || amount > current) {
    res.status(422).json({ detail: 'Withdrawal amount is invalid or exceeds capital.' });
    return;
  }
  await addPaperLedgerEntry({
    type: 'WITHDRAWAL', amount, entry_date: req.body?.entry_date, description: req.body?.description,
  }, req.user?.username);
  const next = current - amount;
  await setCapital(next, req.user?.username);
  res.json(await getPaperLedger());
}));

paperRouter.get('/positions', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ positions: await getOpenPositions('paper') });
}));

paperRouter.get('/orders', requireAuth, asyncRoute(async (_req, res) => {
  const orders = await many(`SELECT * FROM orders WHERE mode = 'paper' ORDER BY id DESC LIMIT 100`);
  res.json({ orders });
}));

paperRouter.post('/orders', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await placePaperOrderManual(req.body));
}));

paperRouter.post('/positions/:id/close', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await closePosition(Number(req.params.id), { reason: req.body?.reason || 'MANUAL_EXIT', mode: 'paper' }));
}));

export const liveRouter = Router();

liveRouter.get('/status', requireAuth, asyncRoute(async (_req, res) => {
  const broker = await brokerStatus();
  res.json({
    mode: await getMode(),
    live_trading_enabled: config.liveTradingEnabled,
    live_armed: await getLiveArmed(),
    broker_state: broker.state,
    positions: await getOpenPositions('live'),
    confirmation_phrase_required: config.liveConfirmationPhrase,
  });
}));

liveRouter.post('/arm', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await setMode('live', req.body?.phrase, req.user?.username));
}));

liveRouter.post('/disarm', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  await setLiveArmed(false);
  res.json({ ok: true, live_armed: false, reason: req.body?.reason || 'Operator disarmed live execution.' });
}));

liveRouter.get('/orders', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ orders: await many(`SELECT * FROM orders WHERE mode = 'live' ORDER BY id DESC LIMIT 100`) });
}));

liveRouter.get('/positions', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ positions: await getOpenPositions('live') });
}));

liveRouter.post('/order', requireAuth, requireCsrf, asyncRoute(async (_req, _res) => {
  const error = new Error('Manual live orders are disabled. Only the deterministic agent may submit orders.');
  error.status = 403;
  throw error;
}));

liveRouter.post('/sync/orders', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.json({ ok: true, note: 'Live order verification runs with each submitted order through the broker order book.' });
}));

liveRouter.post('/sync/positions', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.json({ ok: true, positions: await getOpenPositions('live'), note: 'Live positions are created only from verified broker fills.' });
}));

export const journalRouter = Router();

journalRouter.get('/', requireAuth, asyncRoute(async (req, res) => {
  res.json({ journal: await journalRows(req.query.mode || 'paper', req.query.outcome || null) });
}));

journalRouter.get('/stats', requireAuth, asyncRoute(async (req, res) => {
  res.json(await journalStats(req.query.mode || 'paper'));
}));
