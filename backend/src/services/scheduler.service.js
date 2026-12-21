import { config } from '../config.js';
import { isMarketOpen } from '../lib/time.js';
import { logEvent } from './audit.service.js';
import { startMarketTimers, startFeed, backfillMissingOptionCandles, feedState } from './market/market.service.js';
import { monitorPositions, reconcilePositions, getOpenPositions } from './execution/execution.service.js';
import { runCycle, getAgentEnabled } from './agent/agent.service.js';
import { brokerStatus, ensureSession } from './broker/broker.service.js';
import { angelFeed } from './broker/angel.feed.js';
import { limiters } from './broker/angel.client.js';
import { syncInstruments } from './market/instrument.service.js';
import { one } from '../db.js';

const timers = [];
let lastFeedAttempt = 0;
let lastBackfillAttempt = 0;
let backfillInFlight = false;
let lastMonitorAt = 0;

async function agentTick() {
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
    // Fetch up to 10 missing contracts per run. The historical limiter spaces
    // requests 2.2s apart, so each run takes about 20s.
    const result = await backfillMissingOptionCandles(10);
    if (result.attempted && result.error) {
      await logEvent('warn', 'market', 'Option candle backfill attempt failed.', { error: result.error });
    }
  } catch (error) {
    console.error('[scheduler] backfill error:', error.message);
  } finally {
    backfillInFlight = false;
  }
}

async function bootstrapInstruments() {
  try {
    const row = await one(`SELECT count(*)::int AS count FROM instruments`);
    if ((row?.count ?? 0) === 0) {
      const result = await syncInstruments();
      await logEvent('info', 'market', 'Instrument master bootstrapped at startup.', result);
    }
  } catch (error) {
    await logEvent('warn', 'market', 'Instrument master bootstrap failed.', { error: error.message });
  }
}

export function startSchedulers() {
  if (timers.length) return;
  startMarketTimers();
  void bootstrapInstruments();
  const agentTimer = setInterval(() => { void agentTick(); }, config.agentCycleMs);
  const monitorTimer = setInterval(() => { void monitorTick(); }, 5000);
  const supervisorTimer = setInterval(() => { void feedSupervisor(); }, 10_000);
  const backfillTimer = setInterval(() => { void backfillWorker(); }, 30_000);
  for (const timer of [agentTimer, monitorTimer, supervisorTimer, backfillTimer]) timer.unref?.();
  timers.push(agentTimer, monitorTimer, supervisorTimer, backfillTimer);
  void reconcilePositions().catch(() => {});
  void logEvent('info', 'system', `Schedulers started (feed=${feedState()}).`);
}

export function stopSchedulers() {
  for (const timer of timers) clearInterval(timer);
  timers.length = 0;
  angelFeed.stop();
}
