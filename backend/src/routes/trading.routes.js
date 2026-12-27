import { Router } from 'express';
import { asyncRoute } from '../lib/errors.js';
import { requireAuth, requireCsrf } from '../middleware/auth.js';
import {
  riskLimitsPayload, updateRiskLimits, riskExposure, setHalt, getRiskState,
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
import { resolveActiveMode } from '../services/modeScope.service.js';

export const riskRouter = Router();

riskRouter.get('/limits', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  res.json(await riskLimitsPayload(mode));
}));

riskRouter.put('/limits', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode ?? req.body?.mode ?? null);
  res.json(await updateRiskLimits(req.body, req.user?.username, mode));
}));

riskRouter.get('/exposure', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  res.json(await riskExposure(mode));
}));

riskRouter.post('/halt', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.body?.mode ?? null);
  res.json(await setHalt(req.body?.active, req.body?.reason, mode, req.user?.username));
}));

riskRouter.get('/emergency-lock', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getEmergencyLock());
}));

riskRouter.post('/emergency-lock', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await setEmergencyLock(Boolean(req.body?.active), req.body?.reason, req.user?.username));
}));

riskRouter.get('/performance', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  res.json(await getPerformanceIntelligence({ mode, persist: false }));
}));

riskRouter.get('/performance/snapshots', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  res.json({ mode, snapshots: await listPerformanceSnapshots(mode) });
}));

riskRouter.post('/performance/snapshot', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.body?.mode ?? null);
  res.json(await getPerformanceIntelligence({ mode, persist: true, actor: req.user?.username }));
}));

riskRouter.get('/quality-weights', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ weights: await getQualityWeights() });
}));

riskRouter.put('/quality-weights', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json({ weights: await setQualityWeights(req.body, req.user?.username) });
}));

export const paperRouter = Router();

paperRouter.get('/summary', requireAuth, asyncRoute(async (_req, res) => {
  const mode = await resolveActiveMode('paper');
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
  await resolveActiveMode('paper');
  res.json(await getPaperLedger());
}));

paperRouter.post('/ledger/deposits', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  await resolveActiveMode('paper');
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
  await resolveActiveMode('paper');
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
  await resolveActiveMode('paper');
  res.json({ mode: 'paper', positions: await getOpenPositions('paper') });
}));

paperRouter.get('/orders', requireAuth, asyncRoute(async (_req, res) => {
  await resolveActiveMode('paper');
  const orders = await many(`SELECT * FROM orders WHERE mode = 'paper' ORDER BY id DESC LIMIT 100`);
  res.json({ mode: 'paper', orders });
}));

paperRouter.post('/orders', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  await resolveActiveMode('paper');
  res.json(await placePaperOrderManual(req.body));
}));

paperRouter.post('/positions/:id/close', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode('paper');
  res.json({ mode, position: await closePosition(Number(req.params.id), { reason: req.body?.reason || 'MANUAL_EXIT', mode }) });
}));

export const liveRouter = Router();

liveRouter.get('/status', requireAuth, asyncRoute(async (_req, res) => {
  const mode = await resolveActiveMode('live');
  const broker = await brokerStatus();
  res.json({
    mode,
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
  await resolveActiveMode('live');
  res.json({ mode: 'live', orders: await many(`SELECT * FROM orders WHERE mode = 'live' ORDER BY id DESC LIMIT 100`) });
}));

liveRouter.get('/positions', requireAuth, asyncRoute(async (_req, res) => {
  await resolveActiveMode('live');
  res.json({ mode: 'live', positions: await getOpenPositions('live') });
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
  await resolveActiveMode('live');
  res.json({ ok: true, mode: 'live', positions: await getOpenPositions('live'), note: 'Live positions are created only from verified broker fills.' });
}));

export const journalRouter = Router();

journalRouter.get('/', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  res.json({ mode, journal: await journalRows(mode, req.query.outcome || null) });
}));

journalRouter.get('/stats', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  res.json(await journalStats(mode));
}));
