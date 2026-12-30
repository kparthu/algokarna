import { Router } from 'express';
import { asyncRoute } from '../lib/errors.js';
import { requireAuth, requireCsrf } from '../middleware/auth.js';
import { reportSummary, exportCsv, strategyPerformance } from '../services/reports.service.js';
import { runBacktest, runTrailingComparison, getTrailingReadiness, listBacktestRuns, getStrategies, getStrategy } from '../services/backtest.service.js';
import {
  readiness as learningReadiness, listModels as learningModels, listRuns as learningRuns,
  listVersions as learningVersions, listPredictions as learningPredictions,
  trainOutcomeModel, promoteVersion, evaluateModelVersion,
} from '../services/training.service.js';
import { chat, explainDecision, recentAnalyses } from '../services/ai/ollama.service.js';
import { analyseMarket } from '../services/agent/agent.service.js';
import { resolveActiveMode } from '../services/modeScope.service.js';
import { getRecentDecisions } from '../services/execution/execution.service.js';
import { one } from '../db.js';
import {
  runPostMarketAnalysis, getPostMarketReport, listPostMarketReports, getPostMarketStatus,
} from '../services/analysis/postMarket.service.js';

export const reportsRouter = Router();
reportsRouter.get('/summary', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  const summary = await reportSummary(req.query.period || 'daily', mode);
  res.json({ ...summary, strategies: await strategyPerformance() });
}));
reportsRouter.get('/export.csv', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  const csv = await exportCsv(req.query.period || 'daily', mode);
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename="karna-report.csv"');
  res.send(csv);
}));

export const backtestRouter = Router();
backtestRouter.get('/runs', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ runs: await listBacktestRuns() });
}));
backtestRouter.post('/run', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await runBacktest(req.body, req.user?.username));
}));
backtestRouter.post('/trailing-comparison', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await runTrailingComparison(req.body, req.user?.username));
}));
backtestRouter.get('/trailing-readiness', requireAuth, asyncRoute(async (req, res) => {
  res.json(await getTrailingReadiness({
    timeframe: req.query.timeframe || '5m',
    execution_instrument_token: req.query.execution_instrument_token,
    dataset_mode: req.query.dataset_mode || 'single',
  }));
}));

export const strategiesRouter = Router();
strategiesRouter.get('/', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ strategies: getStrategies() });
}));
strategiesRouter.get('/:id', requireAuth, asyncRoute(async (req, res) => {
  const strategy = getStrategy(req.params.id);
  if (!strategy) { res.status(404).json({ detail: 'Strategy not found.' }); return; }
  const { evaluate, exitOn, ...rest } = strategy;
  res.json(rest);
}));
strategiesRouter.post('/:id/validate', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const strategy = getStrategy(req.params.id);
  if (!strategy) { res.status(404).json({ detail: 'Strategy not found.' }); return; }
  res.json({ ok: true, strategy_id: strategy.id, valid: true, conditions: strategy.conditions });
}));
strategiesRouter.post('/', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.status(403).json({ detail: 'Strategies are built-in and deterministic in the clean-room build.' });
}));
strategiesRouter.put('/:id', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.status(403).json({ detail: 'Strategies are built-in and deterministic in the clean-room build.' });
}));
strategiesRouter.delete('/:id', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.status(403).json({ detail: 'Built-in strategies cannot be deleted.' });
}));

export const learningRouter = Router();
learningRouter.get('/models', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ models: await learningModels() });
}));
learningRouter.get('/readiness', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await learningReadiness());
}));
learningRouter.get('/runs', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ runs: await learningRuns() });
}));
learningRouter.post('/runs', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await evaluateModelVersion(req.body?.model_id, req.user?.username));
}));
learningRouter.post('/train', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await trainOutcomeModel(req.user?.username));
}));
learningRouter.get('/versions', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ versions: await learningVersions() });
}));
learningRouter.post('/versions/:id/promote', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await promoteVersion(Number(req.params.id), req.user?.username));
}));
learningRouter.get('/predictions', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ predictions: await learningPredictions() });
}));
learningRouter.post('/models', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  res.json({ ok: true, models: await learningModels(), note: 'A single deterministic outcome model is provisioned.' });
}));

export const intelligenceRouter = Router();
intelligenceRouter.get('/context', requireAuth, asyncRoute(async (_req, res) => {
  const mode = await resolveActiveMode();
  const analysis = await analyseMarket();
  res.json({
    mode,
    signal: analysis.signal,
    nifty_analysis: {
      direction: analysis.niftyAnalysis.direction,
      regime: analysis.niftyAnalysis.regime,
      volatility: analysis.niftyAnalysis.volatility,
      indicators: analysis.niftyAnalysis.indicators,
    },
    latest_analysis: await recentAnalyses(5, mode),
  });
}));
intelligenceRouter.get('/decisions', requireAuth, asyncRoute(async (_req, res) => {
  const mode = await resolveActiveMode();
  res.json({ mode, decisions: await getRecentDecisions(50, mode) });
}));
intelligenceRouter.post('/decide', requireAuth, requireCsrf, asyncRoute(async (_req, res) => {
  const mode = await resolveActiveMode();
  const analysis = await analyseMarket();
  res.json({ mode, signal: analysis.signal, explanation: await explainDecision('intelligence') });
}));

export const postMarketRouter = Router();
postMarketRouter.get('/reports', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  res.json({ mode, reports: await listPostMarketReports(mode, 60) });
}));
postMarketRouter.get('/reports/:day', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  res.json({ mode, report: await getPostMarketReport({ day: req.params.day, mode }) });
}));
postMarketRouter.get('/status', requireAuth, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.query.mode);
  res.json(await getPostMarketStatus({ day: req.query.day, mode }));
}));
postMarketRouter.post('/run', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const mode = await resolveActiveMode(req.body?.mode ?? req.query.mode ?? null);
  const report = await runPostMarketAnalysis({
    day: req.body?.day,
    mode,
    actor: req.user?.username,
    trigger: 'manual',
  });
  res.json({ ok: true, mode, report });
}));

export const chatRouter = Router();
chatRouter.get('/conversations', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ conversations: [] });
}));
chatRouter.get('/conversations/:id', requireAuth, asyncRoute(async (req, res) => {
  res.json({ id: Number(req.params.id), messages: [] });
}));
chatRouter.post('/messages', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const reply = await chat(req.body?.message, req.body?.conversation_id);
  res.json(reply);
}));

export const transcriptsRouter = Router();
transcriptsRouter.get('/', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ transcripts: [], note: 'Transcript knowledge is not part of the clean-room trading rebuild.' });
}));
transcriptsRouter.get('/knowledge', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ knowledge: [] });
}));
transcriptsRouter.get('/search', requireAuth, asyncRoute(async (_req, res) => {
  res.json({ results: [] });
}));
