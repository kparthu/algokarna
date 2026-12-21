import { config } from '../config.js';
import { resolveSession } from '../services/auth.service.js';
import { sha256, safeEqual } from '../lib/crypto.js';

export async function attachSession(req, _res, next) {
  try {
    req.session = await resolveSession(req);
    if (req.session) {
      req.user = {
        id: req.session.user_id,
        username: req.session.username,
        display_name: req.session.display_name,
        role: req.session.role,
      };
    }
    next();
  } catch (error) {
    next(error);
  }
}

export function requireAuth(req, res, next) {
  if (!req.session) {
    res.status(401).json({ detail: 'Authentication required.' });
    return;
  }
  next();
}

export function requireCsrf(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!req.session) {
    res.status(401).json({ detail: 'Authentication required.' });
    return;
  }
  const header = req.headers['x-csrf-token'];
  if (!header || !safeEqual(sha256(header), req.session.csrf_hash)) {
    res.status(403).json({ detail: 'CSRF token missing or invalid.' });
    return;
  }
  next();
}

export function sessionUser(session) {
  if (!session) return null;
  return {
    id: session.user_id,
    username: session.username,
    display_name: session.display_name,
    role: session.role,
  };
}

export const authConfig = config;
