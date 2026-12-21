import { Router } from 'express';
import { asyncRoute } from '../lib/errors.js';
import { requireAuth, requireCsrf } from '../middleware/auth.js';
import {
  brokerStatus, saveCredentials, updateCredentials, testConnection, connectBroker,
  refreshBrokerSession, logoutBroker, brokerDiagnostics,
} from '../services/broker/broker.service.js';

const router = Router();

router.get('/status', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await brokerStatus());
}));

router.get('/diagnostics', requireAuth, asyncRoute(async (_req, res) => {
  res.json(await brokerDiagnostics());
}));

router.post('/credentials', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await saveCredentials(req.body, req.user?.username));
}));

router.put('/credentials', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await updateCredentials(req.body, req.user?.username));
}));

router.post('/test', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await testConnection());
}));

router.post('/connect', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const result = await connectBroker(req.user?.username, true);
  res.status(result.ok ? 200 : 409).json(result);
}));

router.post('/session/refresh', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  const result = await refreshBrokerSession(req.user?.username);
  res.status(result.ok ? 200 : 409).json(result);
}));

router.post('/session/logout', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  res.json(await logoutBroker(req.user?.username));
}));

export default router;
