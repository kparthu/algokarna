import { Router } from 'express';
import { asyncRoute } from '../lib/errors.js';
import { requireAuth, requireCsrf } from '../middleware/auth.js';
import {
  getAgentStatus, getAgentConfig, agentConfigUpdate, runCycleManual, runCycle,
  lastScannerSnapshot, lastScannerSnapshotMode, clearScannerSnapshot, analyseMarket,
} from '../services/agent/agent.service.js';
import { setMode } from '../services/execution/execution.service.js';
import { closePosition, getRecentDecisions } from '../services/execution/execution.service.js';
import { recentEvents } from '../services/audit.service.js';
import { resolveActiveMode } from '../services/modeScope.service.js';

const router = Router();

router.get('/status', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getAgentStatus());
}));

router.get('/scanner', requireAuth, asyncRoute(async (_req, res) => {
  const mode = await resolveActiveMode();
  if (lastScannerSnapshotMode() !== mode) clearScannerSnapshot();
  let scanner = lastScannerSnapshot();
  if (!scanner) {
    const analysis = await analyseMarket();
    scanner = analysis.scanner;
  }
  res.json(scanner);
}));

router.get('/config', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getAgentConfig());
}));

router.put('/config', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await agentConfigUpdate(req.body, req.user?.username));
}));

router.post('/mode', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await setMode(req.body?.mode, req.body?.phrase, req.user?.username));
}));

router.post('/mode/pending/cancel', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.json({ ok: true, pending: false });
}));

router.post('/decide', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.json(await runCycleManual({ execute: false }));
}));

router.post('/cycle', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.json(await runCycle({ execute: true, source: 'manual' }));
}));

router.get('/decisions', requireAuth, asyncRoute(async (_req, res) => {
  const mode = await resolveActiveMode();
  res.json({ mode, decisions: await getRecentDecisions(100, mode) });
}));

router.get('/activity', requireAuth, asyncRoute(async (_req, res) => {
  const mode = await resolveActiveMode();
  res.json({ mode, activity: await recentEvents(100, mode) });
}));

router.post('/positions/:id/exit', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.body?.mode);
  const position = await closePosition(Number(req.params.id), {
    reason: req.body?.reason || 'MANUAL_EXIT',
    mode,
  });
  res.json({ ok: true, mode, position });
}));

export default router;
