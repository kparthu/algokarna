import { getMode } from './execution/execution.service.js';

export const VALID_TRADING_MODES = Object.freeze(['paper', 'live']);

export function normalizeMode(value, label = 'mode') {
  const mode = String(value ?? '').trim().toLowerCase();
  if (!VALID_TRADING_MODES.includes(mode)) {
    const error = new Error(`${label} must be paper or live.`);
    error.status = 422;
    throw error;
  }
  return mode;
}

// Read one record by id only when it belongs to the requested mode.
export function assertSameMode(actualMode, expectedMode, message = 'Record does not belong to the active trading mode.') {
  const actual = normalizeMode(actualMode);
  const expected = normalizeMode(expectedMode);
  if (actual !== expected) {
    const error = new Error(message);
    error.status = 409;
    error.code = 'MODE_MISMATCH';
    throw error;
  }
  return expected;
}

// API boundary: no requested mode means the active mode. A requested mode is
// accepted only when it is valid and equals the active trading environment.
// This prevents one environment from reading the other environment's data.
export async function resolveActiveMode(requested = null) {
  const active = normalizeMode(await getMode(), 'active mode');
  if (requested === undefined || requested === null || String(requested).trim() === '') return active;
  const requestedMode = normalizeMode(requested, 'requested mode');
  if (requestedMode !== active) {
    const error = new Error(
      `Requested ${requestedMode.toUpperCase()} data, but the active trading mode is ${active.toUpperCase()}.`,
    );
    error.status = 409;
    error.code = 'MODE_MISMATCH';
    throw error;
  }
  return active;
}
