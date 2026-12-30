import { HttpError } from '../lib/errors.js';

let lock = null;
let activeGuardedTasks = 0;

// Track short background writes (market timers, candle finalization, tick flushes)
// so a restore can wait for already-running work before it replaces data.
export function beginGuardedTask() {
  activeGuardedTasks += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeGuardedTasks = Math.max(0, activeGuardedTasks - 1);
  };
}

export async function waitForGuardedTasks(timeoutMs = 15000) {
  const started = Date.now();
  while (activeGuardedTasks > 0 && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return activeGuardedTasks === 0;
}

export function isMaintenanceLocked() {
  return lock !== null;
}

export function getMaintenanceStatus() {
  return lock ? { ...lock, progress: lock.progress ? { ...lock.progress } : null } : { active: false, progress: null };
}

export function setMaintenanceProgress(stage, message) {
  if (!lock) return;
  lock = {
    ...lock,
    progress: {
      stage,
      message,
      updated_at: new Date().toISOString(),
    },
  };
}

export function acquireMaintenanceLock({ reason = 'maintenance', detail = null } = {}) {
  if (lock) {
    throw new HttpError(409, `Maintenance is already active (${lock.reason}). Wait for it to finish.`);
  }
  lock = {
    active: true,
    reason,
    detail,
    started_at: new Date().toISOString(),
    progress: null,
  };
  return getMaintenanceStatus();
}

export function releaseMaintenanceLock() {
  lock = null;
}
