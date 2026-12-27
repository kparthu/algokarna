import { Router } from 'express';
import { asyncRoute } from '../lib/errors.js';
import { requireAuth, requireCsrf } from '../middleware/auth.js';
import { publicConfig, setAuthCookies } from '../services/auth.service.js';
import { getHealth, getGuards, getSchedulerStatus, getDashboardSummary, getReadiness } from '../services/health.service.js';
import { listModels, setModelPreference, recentAnalyses, explainDecision } from '../services/ai/ollama.service.js';
import { ping } from '../db.js';
import { config } from '../config.js';
import { resolveActiveMode } from '../services/modeScope.service.js';

export const publicRouter = Router();
publicRouter.get('/config', asyncRoute(async (_req, res) => {
  res.json(publicConfig());
}));

export const dashboardRouter = Router();
dashboardRouter.get('/summary', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getDashboardSummary());
}));
dashboardRouter.get('/readiness', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getReadiness());
}));

export const systemRouter = Router();
systemRouter.get('/health', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getHealth());
}));
systemRouter.get('/guards', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getGuards());
}));
systemRouter.get('/scheduler', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getSchedulerStatus());
}));
systemRouter.get('/ai', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await listModels());
}));
systemRouter.put('/ai/preference', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await setModelPreference(req.body?.model));
}));
systemRouter.get('/ai/analyses', requireAuth, asyncRoute(async (_req, res) => {
  const mode = await resolveActiveMode();
  res.json({ mode, analyses: await recentAnalyses(30, mode) });
}));
systemRouter.post('/ai/explain', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await explainDecision(req.body?.kind || 'decision'));
}));
systemRouter.get('/ping', asyncRoute(async (_req, res) => {
  const db = await ping();
  res.json({ ok: db.ok, version: config.appVersion, latency_ms: db.latencyMs });
}));

export const healthRouter = Router();
healthRouter.get('/', asyncRoute(async (_req, res) => {
  try {
    const db = await ping();
    res.json({ status: db.ok ? 'ok' : 'degraded', version: config.appVersion });
  } catch (error) {
    res.status(503).json({ status: 'unavailable', detail: error.message });
  }
}));
