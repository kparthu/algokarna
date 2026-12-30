import { config } from '../config.js';
import { isMarketOpen, todayIst } from '../lib/time.js';
import { logEvent } from './audit.service.js';
import { startMarketTimers, stopMarketTimers, startFeed, backfillMissingOptionCandles, repairRecentCandles, feedState } from './market/market.service.js';
import { monitorPositions, reconcilePositions, getOpenPositions } from './execution/execution.service.js';
import { runCycle, getAgentEnabled } from './agent/agent.service.js';
import { brokerStatus, ensureSession } from './broker/broker.service.js';
import { angelFeed } from './broker/angel.feed.js';
import { limiters } from './broker/angel.client.js';
import { syncInstruments } from './market/instrument.service.js';
import { one } from '../db.js';
import { runAutoPostMarketIfDue } from './analysis/postMarket.service.js';
import { isMaintenanceLocked } from './maintenance.service.js';

const timers = [];
let lastFeedAttempt = 0;
let lastBackfillAttempt = 0;
let backfillInFlight = false;
let lastMonitorAt = 0;
let lastPostMarketCheck = 0;
let postMarketInFlight = false;
let activeTasks = 0;

async function runSchedulerTask(task) {
  if (isMaintenanceLocked()) return;
  activeTasks += 1;
  try {
    await task();
  } finally {
    activeTasks -= 1;
  }
}

export async function waitForSchedulerIdle(timeoutMs = 15000) {
  const started = Date.now();
  while (activeTasks > 0 && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return activeTasks === 0;
}

async function agentTick() {
  if (isMaintenanceLocked()) return;
  if (!isMarketOpen()) return;
  try {
    if (await getAgentEnabled()) {
      await runCycle({ execute: true, source: 'scheduler' });
    }
  } catch (error) {
    console.error('[scheduler] agent cycle error:', error.message);
  }
}

async function monitorTick() {
  if (isMaintenanceLocked()) return;
  const now = Date.now();
  if (now - lastMonitorAt < 4000) return;
  lastMonitorAt = now;
  try {
    await monitorPositions();
  } catch (error) {
    console.error('[scheduler] monitor error:', error.message);
  }
}

async function feedSupervisor() {
  if (isMaintenanceLocked()) return;
  if (!config.feedAutostart) return;
  if (!isMarketOpen()) return;
  if (angelFeed.status().connected) return;
  if (Date.now() - lastFeedAttempt < 20_000) return;
  if (!limiters.auth.canRequest().allowed) return;
  lastFeedAttempt = Date.now();
  try {
    const broker = await brokerStatus();
    if (!broker.configured) return;
    const session = await ensureSession();
    if (!session) return;
    await startFeed({ source: 'scheduler' });
  } catch (error) {
    console.error('[scheduler] feed supervisor error:', error.message);
  }
}

async function backfillWorker() {
  if (isMaintenanceLocked()) return;
  if (backfillInFlight) return;
  if (Date.now() - lastBackfillAttempt < 25_000) return;
  lastBackfillAttempt = Date.now();
  if (!isMarketOpen()) return;
  if (!limiters.historical.canRequest().allowed) return;
  backfillInFlight = true;
  try {
    const broker = await brokerStatus();
    if (broker.configured && broker.state !== 'connected') return;
    if (broker.state !== 'connected') return;
    // First repair buckets broken by a restart or feed gap, then backfill
    // contracts with fewer than 40 history candles. The historical limiter
    // spaces requests about 2s apart, so each run stays under 25 requests/min.
    const repaired = await repairRecentCandles({ limit: 10 });
    if (repaired.attempted && repaired.error) {
      await logEvent('warn', 'market', 'Recent candle repair attempt failed.', { error: repaired.error });
    }
    if (!repaired.rateLimited) {
      const result = await backfillMissingOptionCandles(3);
      if (result.attempted && result.error) {
        await logEvent('warn', 'market', 'Option candle backfill attempt failed.', { error: result.error });
      }
    }
  } catch (error) {
    console.error('[scheduler] backfill error:', error.message);
  } finally {
    backfillInFlight = false;
  }
}

async function postMarketTick() {
  if (isMaintenanceLocked()) return;
  if (postMarketInFlight) return;
  if (Date.now() - lastPostMarketCheck < 55_000) return;
  lastPostMarketCheck = Date.now();
  postMarketInFlight = true;
  try {
    const { getMode } = await import('./execution/execution.service.js');
    const mode = await getMode();
    const result = await runAutoPostMarketIfDue({ mode });
    if (result.ran) {
      await logEvent('info', 'analysis', `${mode.toUpperCase()} automatic post-market analysis completed.`, {
        day: result.report?.day, trades: result.report?.summary?.total_trades ?? 0,
      }, mode);
    }
  } catch (error) {
    console.error('[scheduler] post-market analysis error:', error.message);
  } finally {
    postMarketInFlight = false;
  }
}

async function bootstrapInstruments() {
  if (isMaintenanceLocked()) return;
  try {
    const row = await one(`SELECT count(*)::int AS count FROM instruments`);
    const current = await one(`SELECT expiry FROM expiries WHERE underlying = 'NIFTY' AND is_current = true LIMIT 1`);
    const today = todayIst();
    const expired = !current?.expiry || String(current.expiry).slice(0, 10) < today;
    if ((row?.count ?? 0) === 0 || expired) {
      const result = await syncInstruments();
      await logEvent('info', 'market', 'Instrument master bootstrapped at startup.', result);
    }
  } catch (error) {
    await logEvent('warn', 'market', 'Instrument master bootstrap failed.', { error: error.message });
  }
}

async function refreshInstruments() {
  if (isMaintenanceLocked()) return;
  try {
    const result = await syncInstruments();
    await logEvent('info', 'market', 'Instrument master refreshed.', result);
  } catch (error) {
    await logEvent('warn', 'market', 'Instrument master refresh failed.', { error: error.message });
  }
}

export function startSchedulers() {
  if (timers.length) return;
  startMarketTimers();
  void bootstrapInstruments();
  const agentTimer = setInterval(() => { void runSchedulerTask(agentTick); }, config.agentCycleMs);
  const monitorTimer = setInterval(() => { void runSchedulerTask(monitorTick); }, 5000);
  const supervisorTimer = setInterval(() => { void runSchedulerTask(feedSupervisor); }, 10_000);
  const backfillTimer = setInterval(() => { void runSchedulerTask(backfillWorker); }, 30_000);
  const instrumentTimer = setInterval(() => { void runSchedulerTask(refreshInstruments); }, 6 * 3600_000);
  const postMarketTimer = setInterval(() => { void runSchedulerTask(postMarketTick); }, 60_000);
  for (const timer of [agentTimer, monitorTimer, supervisorTimer, backfillTimer, instrumentTimer, postMarketTimer]) timer.unref?.();
  timers.push(agentTimer, monitorTimer, supervisorTimer, backfillTimer, instrumentTimer, postMarketTimer);
  void runSchedulerTask(postMarketTick);
  void runSchedulerTask(async () => { await reconcilePositions().catch(() => {}); });
  void logEvent('info', 'system', `Schedulers started (feed=${feedState()}).`);
}

export function stopSchedulers() {
  for (const timer of timers) clearInterval(timer);
  timers.length = 0;
  angelFeed.stop();
  stopMarketTimers();
}
