import { Router } from 'express';
import { asyncRoute } from '../lib/errors.js';
import { requireAuth, requireCsrf } from '../middleware/auth.js';
import {
  getStrategyStateView, getStrategyVersion, createStrategyVersion, assignPaperCandidate,
  clearPaperCandidate, validateStrategyVersion, promoteStrategyVersion, rollbackStrategy,
  resolveStrategyRuntime,
} from '../services/strategy/strategyVersion.service.js';

// Shared trading strategy registry. This is separate from /api/strategies,
// which lists the built-in backtest strategies.
export const strategyRouter = Router();

const actorOf = (req) => req.user?.username || 'operator';

strategyRouter.get('/state', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await getStrategyStateView());
}));

strategyRouter.get('/active', requireAuth, asyncRoute(async (req, res) => {
  const mode = req.query.mode === 'live' ? 'live' : 'paper';
  const runtime = await resolveStrategyRuntime(mode);
  res.json({
    mode: runtime.mode,
    scope: runtime.scope,
    version_id: runtime.version_id,
    version: runtime.version,
    name: runtime.name,
    status: runtime.status,
    definition_hash: runtime.definition_hash,
    definition: runtime.definition,
    active_version_id: runtime.active_version_id,
    active_version: runtime.active_version,
    paper_candidate_version_id: runtime.paper_candidate_version_id,
    paper_candidate_version: runtime.paper_candidate_version,
  });
}));

strategyRouter.get('/versions/:id', requireAuth, asyncRoute(async (req, res) => {
  res.json(await getStrategyVersion(req.params.id));
}));

strategyRouter.post('/versions', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const created = await createStrategyVersion({
    name: req.body?.name,
    description: req.body?.description,
    definition: req.body?.definition,
    base_version_id: req.body?.base_version_id,
    strategy_id: req.body?.strategy_id,
    actor: actorOf(req),
  });
  const view = await getStrategyStateView();
  res.status(201).json({ version: created, ...view });
}));

strategyRouter.post('/versions/:id/paper-test', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await assignPaperCandidate(req.params.id, actorOf(req), req.body?.reason ?? null));
}));

strategyRouter.post('/paper-test/clear', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await clearPaperCandidate({
    versionId: req.body?.version_id ?? null,
    actor: actorOf(req),
    reason: req.body?.reason ?? null,
  }));
}));

strategyRouter.post('/versions/:id/validate', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await validateStrategyVersion(req.params.id, actorOf(req)));
}));

strategyRouter.post('/versions/:id/promote', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await promoteStrategyVersion(req.params.id, {
    actor: actorOf(req),
    approvalPhrase: req.body?.approval_phrase,
    reason: req.body?.reason ?? null,
  }));
}));

strategyRouter.post('/rollback', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await rollbackStrategy({
    targetVersionId: req.body?.target_version_id ?? req.body?.version_id ?? null,
    actor: actorOf(req),
    approvalPhrase: req.body?.approval_phrase,
    reason: req.body?.reason ?? null,
  }));
}));
