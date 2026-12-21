import http from 'node:http';
import { config, assertSafeConfig } from './config.js';
import { createApp } from './app.js';
import { attachWebSocketServer } from './services/ws.server.js';
import { startSchedulers, stopSchedulers } from './services/scheduler.service.js';
import { closePool, ping } from './db.js';
import { logEvent } from './services/audit.service.js';
import { flushTickQueue } from './services/market/tick.service.js';

assertSafeConfig();

const app = createApp();
const server = http.createServer(app);
attachWebSocketServer(server);

server.listen(config.apiPort, config.apiHost, async () => {
  console.log(`[karna] API listening on http://${config.apiHost}:${config.apiPort}`);
  try {
    const db = await ping();
    console.log(`[karna] PostgreSQL connected (${db.latencyMs}ms)`);
  } catch (error) {
    console.error('[karna] PostgreSQL is not reachable:', error.message);
  }
  startSchedulers();
  void logEvent('info', 'system', `K.A.R.N.A. clean-room backend started (${config.environment}).`);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[karna] shutting down (${signal})`);
  stopSchedulers();
  await flushTickQueue().catch(() => {});
  server.close(async () => {
    await closePool().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 4000).unref();
}

process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('unhandledRejection', (error) => {
  console.error('[karna] unhandled rejection:', error?.message ?? error);
});
