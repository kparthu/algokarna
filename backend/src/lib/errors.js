export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

export function errorHandler(error, req, res, _next) {
  if (res.headersSent) return;
  const status = error.status && Number.isInteger(error.status) ? error.status : 500;
  const body = { detail: error.message || 'Internal server error' };
  if (error.extra && typeof error.extra === 'object') Object.assign(body, error.extra);
  if (status >= 500) console.error('[api]', req.method, req.path, error);
  res.status(status).json(body);
}
