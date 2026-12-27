import { Router } from 'express';
import { asyncRoute } from '../lib/errors.js';
import { requireAuth, requireCsrf, sessionUser } from '../middleware/auth.js';
import {
  login, revokeSession, setAuthCookies, clearAuthCookies,
} from '../services/auth.service.js';
import { requireFields } from '../lib/validate.js';
import { config } from '../config.js';

const router = Router();

router.post('/login', asyncRoute(async (req, res) => {
  requireFields(req.body, ['code']);
  const result = await login(req.body.code, req);
  setAuthCookies(res, result.token, result.csrf, result.expiresAt);
  res.json({
    authenticated: true,
    user: sessionUser({ user_id: result.user.id, username: result.user.username, display_name: result.user.display_name, role: result.user.role }),
    csrf_token: result.csrf,
    expires_at: result.expiresAt.toISOString(),
    auth_method: result.user.username ? 'daily_code' : 'daily_code',
  });
}));

router.get('/session', asyncRoute(async (req, res) => {
  if (!req.session) {
    res.json({ authenticated: false, boot_id: config.bootId });
    return;
  }
  res.json({
    authenticated: true,
    user: sessionUser(req.session),
    auth_method: req.session.auth_method,
    expires_at: new Date(req.session.expires_at).toISOString(),
    csrf_token: req.cookies?.['karna_csrf'] ? decodeURIComponent(req.cookies['karna_csrf']) : null,
    boot_id: config.bootId,
  });
}));

router.post('/logout', requireAuth, requireCsrf, asyncRoute(async (req, res) => {
  await revokeSession(req);
  clearAuthCookies(res);
  res.json({ ok: true });
}));

export default router;
