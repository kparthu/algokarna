import http from 'node:http';
import { config, assertSafeConfig } from './config.js';
import { createApp } from './app.js';
import { attachWebSocketServer } from './services/ws.server.js';
import { startSchedulers, stopSchedulers } from './services/scheduler.service.js';
import { closePool, ping } from './db.js';
import { logEvent } from './services/audit.service.js';
import { flushTickQueue } from './services/market/tick.service.js';
import { applyStartupMode } from './services/execution/execution.service.js';
import { ensureStrategyState } from './services/strategy/strategyVersion.service.js';

assertSafeConfig();

const app = createApp();
const server = http.createServer(app);
attachWebSocketServer(server);

server.listen(config.apiPort, config.apiHost, async () => {
  console.log(`[karna] API listening on http://${config.apiHost}:${config.apiPort}`);
  let dbReady = false;
  try {
    const db = await ping();
    dbReady = true;
    console.log(`[karna] PostgreSQL connected (${db.latencyMs}ms)`);
  } catch (error) {
    console.error('[karna] PostgreSQL is not reachable:', error.message);
  }

  let startupMode = null;
  let strategyReady = false;
  if (dbReady) {
    try {
      startupMode = await applyStartupMode();
      if (startupMode?.ok && startupMode.mode === 'live') {
        console.log('[karna] startup mode LIVE is armed from KARNA_START_IN_LIVE=true');
      } else if (startupMode?.ok && startupMode.mode === 'paper') {
        console.log('[karna] startup mode PAPER from KARNA_START_IN_LIVE=false');
      } else if (startupMode) {
        console.error(`[karna] startup mode failed; current mode is ${String(startupMode.mode).toUpperCase()}: ${startupMode.error}`);
      }
    } catch (error) {
      startupMode = { ok: false, mode: null, error: error.message };
      console.error('[karna] startup mode check failed:', error.message);
    }
    try {
      const strategyState = await ensureStrategyState();
      strategyReady = true;
      console.log(`[karna] strategy state ready (active_version_id=${strategyState.active_version_id}, paper_version_id=${strategyState.paper_version_id ?? 'none'})`);
    } catch (error) {
      console.error('[karna] strategy state bootstrap failed:', error.message);
    }
  }

  // Never run schedulers on a failed or half-initialised database. The API
  // stays up so /api/ready and the UI can report the problem.
  if (dbReady && startupMode?.ok && strategyReady) {
    startSchedulers();
    void logEvent('info', 'system', `K.A.R.N.A. clean-room backend started (${config.environment}).`).catch(() => {});
  } else {
    console.error('[karna] schedulers not started: database, startup mode or strategy state is not ready.');
  }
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
