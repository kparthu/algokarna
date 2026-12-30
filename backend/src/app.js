import express from 'express';
import cookieParser from 'cookie-parser';
import { config } from './config.js';
import { errorHandler, asyncRoute } from './lib/errors.js';
import { attachSession } from './middleware/auth.js';
import authRoutes from './routes/auth.routes.js';
import brokerRoutes from './routes/broker.routes.js';
import marketRoutes from './routes/market.routes.js';
import agentRoutes from './routes/agent.routes.js';
import { riskRouter, paperRouter, liveRouter, journalRouter } from './routes/trading.routes.js';
import { reportsRouter, backtestRouter, strategiesRouter, learningRouter, intelligenceRouter, chatRouter, transcriptsRouter, postMarketRouter } from './routes/analytics.routes.js';
import { publicRouter, dashboardRouter, systemRouter, healthRouter } from './routes/system.routes.js';
import { strategyRouter } from './routes/strategy.routes.js';
import { getPendingLocalNotifications, ackLocalNotifications } from './services/notification.service.js';
import { resolveActiveMode } from './services/modeScope.service.js';
import { isMaintenanceLocked, getMaintenanceStatus } from './services/maintenance.service.js';

function isLocalControlRequest(req) {
  const token = process.env.KARNA_LOCAL_CONTROL_TOKEN || '';
  const remote = req.socket.remoteAddress || '';
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote);
  return Boolean(token) && loopback && req.headers['x-karna-local-token'] === token;
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (req.path.startsWith('/api')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && config.corsOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Local-only graceful shutdown for the tray controller. Requires the
  // per-launch control token and a loopback connection.
  app.post('/api/local/shutdown', (req, res) => {
    if (!isLocalControlRequest(req)) {
      res.status(404).json({ detail: 'Not found.' });
      return;
    }
    res.json({ status: 'shutting_down' });
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 100);
  });

  // Local-only desktop notification queue for the tray controller.
  app.get('/api/local/notifications', asyncRoute(async (req, res) => {
    if (!isLocalControlRequest(req)) {
      res.status(404).json({ detail: 'Not found.' });
      return;
    }
    const mode = await resolveActiveMode();
    const notifications = await getPendingLocalNotifications(req.query.limit, mode);
    res.json({ mode, notifications });
  }));

  app.post('/api/local/notifications/ack', asyncRoute(async (req, res) => {
    if (!isLocalControlRequest(req)) {
      res.status(404).json({ detail: 'Not found.' });
      return;
    }
    const acknowledged = await ackLocalNotifications(req.body?.ids);
    res.json({ acknowledged });
  }));

  // During a database restore, block every API write before session lookup.
  // Reads stay available, except the restore endpoint itself, which owns the lock.
  app.use('/api', (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    if (req.originalUrl.split('?')[0] === '/api/system/db-restore') return next();
    if (!isMaintenanceLocked()) return next();
    res.setHeader('Retry-After', '5');
    res.status(503).json({
      detail: 'Database maintenance is in progress. Writes are blocked until the restore finishes.',
      maintenance: getMaintenanceStatus(),
    });
  });

  // Restore progress stays readable while the database is being replaced.
  // Session lookup would block on the tables that pg_restore holds locked.
  app.get('/api/system/db-restore/status', (_req, res, next) => {
    if (!isMaintenanceLocked()) return next();
    res.json({ maintenance: getMaintenanceStatus() });
  });

  app.use(attachSession);

  app.get('/api/ready', async (_req, res) => {
    try {
      const { ping } = await import('./db.js');
      const db = await ping();
      res.status(db.ok ? 200 : 503).json({ ready: db.ok, latency_ms: db.latencyMs });
    } catch (error) {
      res.status(503).json({ ready: false, detail: error.message });
    }
  });
  app.use('/api/health', healthRouter);
  app.use('/api/public', publicRouter);
  app.use('/api/auth', authRoutes);
  app.use('/api/broker', brokerRoutes);
  app.use('/api/market', marketRoutes);
  app.use('/api/agent', agentRoutes);
  app.use('/api/dashboard', dashboardRouter);
  app.use('/api/system', systemRouter);
  app.use('/api/risk', riskRouter);
  app.use('/api/paper', paperRouter);
  app.use('/api/live', liveRouter);
  app.use('/api/journal', journalRouter);
  app.use('/api/reports', reportsRouter);
  app.use('/api/backtest', backtestRouter);
  app.use('/api/strategies', strategiesRouter);
  app.use('/api/strategy', strategyRouter);
  app.use('/api/learning', learningRouter);
  app.use('/api/intelligence', intelligenceRouter);
  app.use('/api/chat', chatRouter);
  app.use('/api/transcripts', transcriptsRouter);
  app.use('/api/post-market', postMarketRouter);

  app.use('/api', (_req, res) => {
    res.status(404).json({ detail: 'API route not found.' });
  });

  app.use(errorHandler);
  return app;
}
