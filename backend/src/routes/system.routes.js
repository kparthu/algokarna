import { Router } from 'express';
import { asyncRoute, HttpError } from '../lib/errors.js';
import { requireAuth, requireCsrf } from '../middleware/auth.js';
import { publicConfig, setAuthCookies } from '../services/auth.service.js';
import { getHealth, getGuards, getSchedulerStatus, getDashboardSummary, getReadiness } from '../services/health.service.js';
import { listModels, setModelPreference, recentAnalyses, explainDecision } from '../services/ai/ollama.service.js';
import { ping } from '../db.js';
import { config } from '../config.js';
import { resolveActiveMode } from '../services/modeScope.service.js';
import { createDatabaseBackup, listDatabaseBackups, restoreDatabaseBackup, RESTORE_CONFIRMATION } from '../services/dbBackup.service.js';
import { audit } from '../services/audit.service.js';
import { acquireMaintenanceLock, releaseMaintenanceLock, getMaintenanceStatus, setMaintenanceProgress, waitForGuardedTasks } from '../services/maintenance.service.js';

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
systemRouter.post('/db-backup', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.json(await createDatabaseBackup());
}));
systemRouter.get('/db-backups', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ backups: await listDatabaseBackups() });
}));
systemRouter.get('/db-restore/status', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ maintenance: getMaintenanceStatus() });
}));
systemRouter.post('/db-restore', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  if (typeof req.body?.confirm !== 'string' || req.body.confirm.trim().toUpperCase() !== RESTORE_CONFIRMATION) {
    throw new HttpError(400, `Restore refused. Type "${RESTORE_CONFIRMATION}" to confirm.`);
  }
  acquireMaintenanceLock({ reason: 'database_restore', detail: { file: req.body?.file ?? null } });
  let startSchedulers = null;
  try {
    setMaintenanceProgress('preparing', 'Stopping schedulers and background tasks.');
    const { stopSchedulers, startSchedulers: start, waitForSchedulerIdle } = await import('../services/scheduler.service.js');
    startSchedulers = start;
    stopSchedulers();
    const idle = await waitForSchedulerIdle(15000);
    if (!idle) {
      throw new HttpError(409, 'Scheduler tasks did not stop in time. Restore was not started.');
    }
    const marketIdle = await waitForGuardedTasks(15000);
    if (!marketIdle) {
      throw new HttpError(409, 'Background market tasks did not finish in time. Restore was not started.');
    }
    const result = await restoreDatabaseBackup({
      file: req.body?.file,
      confirm: req.body?.confirm,
      onProgress: setMaintenanceProgress,
    });
    await audit(req.user?.username, 'db_restore', 'database', result.restored_file, {
      safety_backup: result.safety_backup,
      verified_tables: result.verified_tables,
    });
    res.json(result);
  } finally {
    releaseMaintenanceLock();
    try {
      if (startSchedulers) startSchedulers();
    } catch (error) {
      console.error('[system] could not restart schedulers after restore:', error.message);
    }
  }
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
