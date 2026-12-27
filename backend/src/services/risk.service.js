import { config } from '../config.js';
import { one, query, many } from '../db.js';
import { todayIst, canEnterNewTrade } from '../lib/time.js';
import { calculateOrderCharges, roundTripCharges } from '../lib/charges.js';
import { audit, logEvent } from './audit.service.js';

// Hard safety ceilings. UI configuration may lower these values but can never
// exceed them. The database also enforces matching CHECK constraints.
export const HARD_RISK_CEILINGS = Object.freeze({
  max_trades_per_day: 5,
  max_daily_loss_pct: 20,
  risk_per_trade_pct: 10,
  max_capital_per_trade_pct: 100,
  max_consecutive_losses: 5,
  stop_loss_pct: 50,
  target_pct: 200,
  trailing_stop_pct: 30,
  trail_activation_pct: 100,
  max_holding_minutes: 240,
  slippage_pct: 2,
  quality_min_score: 100,
});

export const RISK_ENGINE_VERSION = 'risk-v2';

const round2 = (value) => Math.round(Number(value) * 100) / 100;
const MODES = new Set(['paper', 'live']);

function validateMode(value, label = 'mode') {
  const mode = String(value ?? '').trim().toLowerCase();
  if (!MODES.has(mode)) {
    const error = new Error(`${label} must be paper or live.`);
    error.status = 422;
    throw error;
  }
  return mode;
}

export async function getCapital(mode = 'paper') {
  const safeMode = validateMode(mode);
  const key = safeMode === 'live' ? 'trading_capital_live' : 'trading_capital';
  const row = await one(`SELECT value FROM app_settings WHERE key = $1`, [key]);
  const value = row?.value;
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  // Live capital never falls back to paper capital. A missing live balance
  // returns 0 and is reported as unavailable by the risk state.
  if (safeMode === 'live') return 0;
  return config.defaultStartingCapital;
}

export async function setCapital(capital, actor = 'operator') {
  const value = Number(capital);
  if (!Number.isFinite(value) || value <= 0) {
    const error = new Error('Capital must be a positive number.');
    error.status = 422;
    throw error;
  }
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('trading_capital', to_jsonb($1::numeric), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [value],
  );
  await audit(actor, 'set_trading_capital', 'app_settings', 'trading_capital', { capital: value }, 'paper');
  const { clearScannerSnapshot } = await import('./agent/agent.service.js');
  clearScannerSnapshot();
  return value;
}

export async function setLiveCapital(capital, actor = 'operator') {
  const value = Number(capital);
  if (!Number.isFinite(value) || value <= 0) {
    const error = new Error('Live capital must be a positive number.');
    error.status = 422;
    throw error;
  }
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('trading_capital_live', to_jsonb($1::numeric), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [value],
  );
  await audit(actor, 'set_live_trading_capital', 'app_settings', 'trading_capital_live', { capital: value }, 'live');
  const { clearScannerSnapshot } = await import('./agent/agent.service.js');
  clearScannerSnapshot();
  return value;
}

export async function getMaxTradesPerDay() {
  const row = await one(`SELECT value FROM app_settings WHERE key = 'max_trades_per_day'`);
  const parsed = Number(row?.value);
  const fallback = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : config.maxTradesPerDay;
  return Math.max(1, Math.min(HARD_RISK_CEILINGS.max_trades_per_day, fallback));
}

// The risk_limits row is authoritative; app_settings can only lower it.
export async function setMaxTradesPerDay(value, actor = 'operator') {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > HARD_RISK_CEILINGS.max_trades_per_day) {
    const error = new Error(`Max trades per day must be between 1 and ${HARD_RISK_CEILINGS.max_trades_per_day} (hard limit).`);
    error.status = 422;
    throw error;
  }
  const v = Math.floor(parsed);
  await getRiskLimitProfile();
  await query(`UPDATE risk_limits SET max_trades_per_day = $1, updated_at = now() WHERE profile = 'default'`, [v]);
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('max_trades_per_day', to_jsonb($1::int), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [v],
  );
  await audit(actor, 'set_max_trades_per_day', 'risk_limits', 'default', { value: v });
  return v;
}

export async function getRiskLimitProfile() {
  let row = await one(`SELECT * FROM risk_limits WHERE profile = 'default' LIMIT 1`);
  if (!row) {
    const inserted = await query(`INSERT INTO risk_limits (profile) VALUES ('default') RETURNING *`);
    row = inserted.rows[0];
  }
  return row;
}

// Resolve opening capital from the mode's own source only. Paper can use the
// configured starting capital as its default. Live never substitutes paper
// capital: RMS first, then the last live RMS value, else 0 (unavailable).
export function resolveOpeningCapital(mode = 'paper', snapshot = null, storedCapital = null, paperDefault = config.defaultStartingCapital) {
  const configured = Number(snapshot?.configured);
  if (snapshot?.configured != null && Number.isFinite(configured) && configured > 0) {
    return { capital: round2(configured), source: mode === 'live' ? 'angel_one_rms' : 'paper_ledger' };
  }
  const stored = Number(storedCapital);
  if (Number.isFinite(stored) && stored > 0) {
    return { capital: round2(stored), source: mode === 'live' ? 'stored_live_rms' : 'stored_paper' };
  }
  if (mode === 'live') return { capital: 0, source: 'unavailable' };
  const fallback = Number(paperDefault);
  return { capital: Number.isFinite(fallback) && fallback > 0 ? round2(fallback) : 0, source: 'default_paper' };
}

// Opening capital shown as configured capital: paper uses the ledger opening
// balance including today's cash entries; live uses Angel One RMS.
export async function getOpeningCapitalContext(mode = 'paper', options = {}) {
  const safeMode = validateMode(mode);
  let snapshot = options.accountSnapshot ?? null;
  if (!snapshot) {
    try {
      if (safeMode === 'live') {
        const { getLiveAccountSnapshot } = await import('./broker/broker.service.js');
        snapshot = await getLiveAccountSnapshot();
      } else {
        const { getPaperAccountSnapshot } = await import('./ledger.service.js');
        snapshot = await getPaperAccountSnapshot();
      }
    } catch {
      snapshot = null;
    }
  }
  const storedCapital = await getCapital(safeMode);
  return resolveOpeningCapital(safeMode, snapshot, storedCapital);
}

export async function getOpeningCapital(mode = 'paper', options = {}) {
  return (await getOpeningCapitalContext(mode, options)).capital;
}

// Pure capital-based limit calculation. The trading mode supplies the capital;
// this function never reads a database or another mode's value.
export function computeRiskLimitsForCapital(capital, profile = {}, appTrades = null, options = {}) {
  const numericCapital = Number(capital);
  const safeCapital = Number.isFinite(numericCapital) && numericCapital > 0 ? round2(numericCapital) : 0;
  const pct = (value) => (safeCapital * Number(value)) / 100;
  const hardTrades = Math.max(1, Math.min(
    HARD_RISK_CEILINGS.max_trades_per_day,
    Math.floor(Number(profile.max_trades_per_day) || 1),
  ));
  const configuredAppTrades = Math.floor(Number(appTrades));
  const effectiveAppTrades = Number.isFinite(configuredAppTrades) && configuredAppTrades >= 1
    ? configuredAppTrades
    : hardTrades;
  const riskPerTradePct = Math.min(HARD_RISK_CEILINGS.risk_per_trade_pct, Math.max(0.1, Number(profile.risk_per_trade_pct ?? 6)));
  const dailyLossPct = Math.min(HARD_RISK_CEILINGS.max_daily_loss_pct, Math.max(0, Number(profile.max_daily_loss_pct ?? 10)));
  const perTradePct = Math.min(HARD_RISK_CEILINGS.max_capital_per_trade_pct, Math.max(0, Number(profile.max_capital_per_trade_pct ?? 100)));
  return {
    capital: safeCapital,
    capital_source: options.capitalSource ?? null,
    capital_available: safeCapital > 0,
    max_capital_per_trade: round2(pct(perTradePct)),
    max_daily_loss: round2(pct(dailyLossPct)),
    max_trades_per_day: Math.min(hardTrades, effectiveAppTrades),
    max_consecutive_losses: Number(profile.max_consecutive_losses),
    stop_loss_pct: Number(profile.stop_loss_pct),
    target_pct: Number(profile.target_pct),
    trailing_stop_pct: Number(profile.trailing_stop_pct),
    trail_activation_pct: Number(profile.trail_activation_pct),
    trailing_mode: profile.trailing_mode || 'fixed_pct',
    trailing_vol_multiplier: Number(profile.trailing_vol_multiplier ?? 2),
    risk_per_trade_pct: riskPerTradePct,
    risk_budget: round2(pct(riskPerTradePct)),
    stop_atr_multiplier: Number(profile.stop_atr_multiplier ?? config.stopAtrMultiplier),
    stop_atr_max_pct: Number(profile.stop_atr_max_pct ?? config.stopAtrMaxPct),
    breakeven_activation_pct: Number(profile.breakeven_activation_pct ?? config.breakevenActivationPct),
    entry_spike_atr_multiple: Number(profile.entry_spike_atr_multiple ?? config.entrySpikeAtrMultiple),
    entry_spike_pullback_pct: Number(profile.entry_spike_pullback_pct ?? config.entrySpikePullbackPct),
    max_holding_minutes: Number(profile.max_holding_minutes ?? 240),
    slippage_pct: Number(profile.slippage_pct ?? 0.25),
    allow_reentry_after_stop: Boolean(profile.allow_reentry_after_stop),
    reentry_cooldown_minutes: Number(profile.reentry_cooldown_minutes ?? 3),
    eod_exit_time: profile.eod_exit_time || '15:05',
    quality_min_score: Number(profile.quality_min_score ?? 55),
    max_open_positions: 1,
  };
}

export async function computeRiskLimits(mode = 'paper', options = {}) {
  const safeMode = validateMode(mode);
  let capital = options.openingCapital;
  let capitalSource = options.capitalSource ?? null;
  if (capital == null) {
    const context = await getOpeningCapitalContext(safeMode, options);
    capital = context.capital;
    capitalSource = context.source;
  }
  const [profile, appTrades] = await Promise.all([
    getRiskLimitProfile(),
    getMaxTradesPerDay(),
  ]);
  return computeRiskLimitsForCapital(capital, profile, appTrades, { capitalSource });
}

async function recordConfigVersion(kind, snapshot, actor, reason) {
  try {
    const countRow = await one(`SELECT count(*)::int AS count FROM config_versions WHERE kind = $1`, [kind]);
    const version = `v${(countRow?.count ?? 0) + 1}`;
    await query(
      `INSERT INTO config_versions (actor, kind, version, config, reason) VALUES ($1,$2,$3,$4::jsonb,$5)`,
      [actor ?? 'operator', kind, version, JSON.stringify(snapshot), reason ?? null],
    );
  } catch (error) {
    await logEvent('warn', 'risk', 'Config version could not be persisted.', { error: error.message });
  }
}

export async function updateRiskLimits(body, actor = 'operator', mode = 'paper') {
  const targetMode = validateMode(mode);
  const profile = await getRiskLimitProfile();
  const columns = {
    max_capital_per_trade_pct: ['max_capital_per_trade_pct', 1, 100],
    max_daily_loss_pct: ['max_daily_loss_pct', 0.1, 100],
    max_consecutive_losses: ['max_consecutive_losses', 1, 20],
    stop_loss_pct: ['stop_loss_pct', 0.5, 90],
    target_pct: ['target_pct', 1, 500],
    trailing_stop_pct: ['trailing_stop_pct', 0.5, 90],
    trail_activation_pct: ['trail_activation_pct', 0.5, 500],
    risk_per_trade_pct: ['risk_per_trade_pct', 0.1, 100],
    stop_atr_multiplier: ['stop_atr_multiplier', 0, 5],
    stop_atr_max_pct: ['stop_atr_max_pct', 1, 45],
    breakeven_activation_pct: ['breakeven_activation_pct', 0, 50],
    entry_spike_atr_multiple: ['entry_spike_atr_multiple', 0.5, 5],
    entry_spike_pullback_pct: ['entry_spike_pullback_pct', 0, 15],
    trailing_vol_multiplier: ['trailing_vol_multiplier', 0.5, 10],
    max_holding_minutes: ['max_holding_minutes', 1, 1000],
    reentry_cooldown_minutes: ['reentry_cooldown_minutes', 0, 60],
    slippage_pct: ['slippage_pct', 0, 10],
    quality_min_score: ['quality_min_score', 0, 100],
  };
  const updates = [];
  const params = [];
  for (const [key, [column, min, max]] of Object.entries(columns)) {
    if (body[key] === undefined) continue;
    const value = Number(body[key]);
    if (!Number.isFinite(value) || value < min || value > max) {
      const error = new Error(`${key} must be between ${min} and ${max}.`);
      error.status = 422;
      throw error;
    }
    const ceiling = HARD_RISK_CEILINGS[key];
    if (ceiling != null && value > ceiling) {
      const error = new Error(`${key} cannot exceed the hard risk limit ${ceiling}.`);
      error.status = 422;
      throw error;
    }
    params.push(['max_holding_minutes', 'reentry_cooldown_minutes'].includes(column) ? Math.floor(value) : value);
    updates.push(`${column} = $${params.length}`);
  }
  if (body.trailing_mode !== undefined) {
    if (!['fixed_pct', 'ratchet', 'volatility'].includes(String(body.trailing_mode))) {
      const error = new Error('trailing_mode must be fixed_pct, ratchet or volatility.');
      error.status = 422;
      throw error;
    }
    params.push(String(body.trailing_mode));
    updates.push(`trailing_mode = $${params.length}`);
  }
  if (body.allow_reentry_after_stop !== undefined) {
    const value = body.allow_reentry_after_stop === true || body.allow_reentry_after_stop === 'true';
    params.push(value);
    updates.push(`allow_reentry_after_stop = $${params.length}`);
  }
  if (body.eod_exit_time !== undefined) {
    if (!/^\d{2}:\d{2}$/.test(String(body.eod_exit_time))) {
      const error = new Error('eod_exit_time must use HH:MM (IST).');
      error.status = 422;
      throw error;
    }
    params.push(String(body.eod_exit_time));
    updates.push(`eod_exit_time = $${params.length}`);
  }
  if (updates.length) {
    params.push(profile.id);
    await query(`UPDATE risk_limits SET ${updates.join(', ')}, updated_at = now() WHERE id = $${params.length}`, params);
  }
  if (body.max_trades_per_day !== undefined) await setMaxTradesPerDay(body.max_trades_per_day, actor);
  if (body.capital !== undefined) {
    if (targetMode === 'live') {
      const error = new Error('Live capital comes from Angel One RMS and cannot be changed manually.');
      error.status = 422;
      throw error;
    }
    await setCapital(body.capital, actor);
  }
  await audit(actor, 'update_risk_limits', 'risk_limits', profile.id, { ...body, mode: targetMode }, targetMode);
  const limits = await computeRiskLimits(targetMode);
  await recordConfigVersion('risk_limits', limits, actor, `risk limits update (${targetMode})`);
  return limits;
}

export async function ensureRiskState(day = todayIst(), mode = 'paper') {
  const safeMode = validateMode(mode);
  const inserted = await query(
    `INSERT INTO risk_state (day, mode) VALUES ($1,$2)
     ON CONFLICT (day, mode) DO NOTHING
     RETURNING *`,
    [day, safeMode],
  );
  if (inserted.rows[0]) return inserted.rows[0];
  return one(`SELECT * FROM risk_state WHERE day = $1 AND mode = $2`, [day, safeMode]);
}

export async function getRiskState(day = todayIst(), mode = 'paper', options = {}) {
  const safeMode = validateMode(mode);
  const state = await ensureRiskState(day, safeMode);
  let snapshot = options.accountSnapshot ?? null;
  if (!snapshot) {
    try {
      if (safeMode === 'live') {
        const { getLiveAccountSnapshot } = await import('./broker/broker.service.js');
        snapshot = await getLiveAccountSnapshot();
      } else {
        const { getPaperAccountSnapshot } = await import('./ledger.service.js');
        snapshot = await getPaperAccountSnapshot();
      }
    } catch {
      snapshot = null;
    }
  }
  const openingContext = options.openingCapital != null
    ? { capital: Number(options.openingCapital), source: options.capitalSource ?? `${safeMode}_configured` }
    : resolveOpeningCapital(safeMode, snapshot, await getCapital(safeMode));
  const opening = openingContext.capital;
  const limits = await computeRiskLimits(safeMode, { openingCapital: opening, capitalSource: openingContext.source });
  const positions = await many(
    `SELECT entry_price, quantity FROM positions WHERE mode = $1 AND status = 'OPEN'`,
    [safeMode],
  );
  const deployed = positions.reduce((sum, p) => sum + Number(p.entry_price) * Number(p.quantity), 0);
  let equity = Number(opening) + Number(state.realised_pnl);
  let available = Math.max(0, round2(equity - deployed));
  if (safeMode === 'live') {
    if (snapshot?.equity != null) equity = snapshot.equity;
    // RMS available cash already reflects open positions; do not subtract deployed again.
    if (snapshot?.available != null) available = Math.max(0, round2(snapshot.available));
  } else if (snapshot) {
    if (snapshot.equity != null) equity = snapshot.equity;
    if (snapshot.available != null) available = Math.max(0, round2(snapshot.available - deployed));
  }
  return {
    ...state,
    realised_pnl: Number(state.realised_pnl),
    unrealised_pnl: Number(state.unrealised_pnl ?? 0),
    reentry_blocked: Boolean(state.reentry_blocked),
    equity,
    available_capital: available,
    capital_source: openingContext.source,
    capital_available: Number(opening) > 0,
    limits,
  };
}

export async function setHalt(active, reason, mode = 'paper', actor = 'operator', lockSource = null) {
  const safeMode = validateMode(mode);
  const state = await ensureRiskState(todayIst(), safeMode);
  await query(
    `UPDATE risk_state SET halted = $1, halt_reason = $2, lock_source = $3, updated_at = now() WHERE id = $4`,
    [Boolean(active), active ? (reason || 'Operator halt') : null, active ? (lockSource || 'operator') : null, state.id],
  );
  await audit(actor, active ? 'risk_halt' : 'risk_resume', 'risk_state', state.id, { reason }, safeMode);
  await logEvent(active ? 'warn' : 'info', 'risk', active ? `${safeMode.toUpperCase()} trading halted: ${reason || 'operator'}` : `${safeMode.toUpperCase()} trading halt cleared.`, null, safeMode);
  return getRiskState(todayIst(), safeMode);
}

// Persistent emergency risk lock. Stored in app_settings so it survives restarts
// and applies across days until an operator clears it.
export async function getEmergencyLock() {
  const row = await one(`SELECT value FROM app_settings WHERE key = 'emergency_lock'`);
  const value = row?.value && typeof row.value === 'object' ? row.value : {};
  return { active: value.active === true, reason: value.reason ?? null, actor: value.actor ?? null, since: value.since ?? null };
}

export async function setEmergencyLock(active, reason, actor = 'operator') {
  const payload = active
    ? { active: true, reason: reason || 'Emergency risk lock engaged.', actor, since: new Date().toISOString() }
    : { active: false, reason: null, actor, since: null };
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('emergency_lock', $1::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(payload)],
  );
  await audit(actor, active ? 'emergency_risk_lock' : 'emergency_risk_unlock', 'app_settings', 'emergency_lock', payload);
  for (const mode of ['paper', 'live']) {
    await logEvent(active ? 'error' : 'info', 'risk', active ? `Emergency risk lock ENGAGED: ${payload.reason}` : 'Emergency risk lock cleared.', null, mode);
  }
  if (active) {
    await Promise.all(['paper', 'live'].map((mode) => setHalt(true, payload.reason, mode, actor, 'emergency')));
  }
  return payload;
}

// Risk of one trade at its initial stop, including brokerage, statutory charges
// and estimated slippage on entry and exit fills.
export function calculateTradeRisk({
  premium,
  stopLoss,
  quantity,
  slippagePct = 0,
  entryCharges = null,
  exitCharges = null,
}) {
  const entry = Number(premium);
  const stop = Number(stopLoss);
  const qty = Number(quantity);
  const slip = Math.max(0, Number(slippagePct) || 0);
  const entryFill = round2(entry * (1 + slip / 100));
  const stopFill = round2(stop * (1 - slip / 100));
  const entryOrder = entryCharges ?? calculateOrderCharges({ premium: entryFill, quantity: qty, side: 'BUY' });
  const exitOrder = exitCharges ?? calculateOrderCharges({ premium: Math.max(0.05, stopFill), quantity: qty, side: 'SELL' });
  const grossRisk = round2((entryFill - stopFill) * qty);
  const charges = round2(entryOrder.total + exitOrder.total);
  const totalRisk = round2(grossRisk + charges);
  return {
    entry_fill: entryFill,
    stop_fill: stopFill,
    gross_risk: grossRisk,
    charges,
    total_risk: totalRisk,
    slippage_pct: slip,
    breakdown: { entry_charges: entryOrder.total, exit_charges: exitOrder.total },
  };
}

// Daily loss enforcement uses realised P&L + unrealised P&L + charges.
export async function computeDailyPnl({ day = todayIst(), mode = 'paper', state = null, limits = null } = {}) {
  const safeMode = validateMode(mode);
  const riskState = state ?? await ensureRiskState(day, safeMode);
  const effectiveLimits = limits ?? await computeRiskLimits(safeMode);
  const open = await many(`SELECT * FROM positions WHERE mode = $1 AND status = 'OPEN'`, [safeMode]);
  let unrealisedGross = 0;
  let openCharges = 0;
  const details = [];
  for (const p of open) {
    const entry = Number(p.entry_price);
    const current = p.current_price == null ? entry : Number(p.current_price);
    const qty = Number(p.quantity);
    const unrealised = round2((current - entry) * qty);
    const entryCharge = p.entry_charges != null ? Number(p.entry_charges)
      : (p.charges != null && Number(p.charges) > 0 ? Number(p.charges) : calculateOrderCharges({ premium: entry, quantity: qty, side: 'BUY' }).total);
    const exitCharge = calculateOrderCharges({ premium: Math.max(0.05, current), quantity: qty, side: 'SELL' }).total;
    unrealisedGross += unrealised;
    openCharges += entryCharge + exitCharge;
    details.push({ position_id: p.id, unrealised_gross: unrealised, entry_charge: round2(entryCharge), exit_charge: round2(exitCharge) });
  }
  const realised = Number(riskState.realised_pnl) || 0;
  const unrealisedNet = round2(unrealisedGross - openCharges);
  const dayPnl = round2(realised + unrealisedNet);
  const maxDailyLoss = Number(effectiveLimits.max_daily_loss) || 0;
  const lossUtilizationPct = maxDailyLoss > 0 ? Math.max(0, Math.min(100, round2((-dayPnl / maxDailyLoss) * 100))) : 0;
  return {
    day,
    mode: safeMode,
    realised_pnl: round2(realised),
    unrealised_gross: round2(unrealisedGross),
    open_charges: round2(openCharges),
    unrealised_net: unrealisedNet,
    day_pnl: dayPnl,
    max_daily_loss: maxDailyLoss,
    loss_utilization_pct: lossUtilizationPct,
    loss_breached: maxDailyLoss > 0 && dayPnl <= -maxDailyLoss,
    open_positions: open.length,
    details,
  };
}

// Persist every risk calculation for audit.
export async function logRiskCalculation({ mode, decisionId = null, allowed, reasons = [], inputs = null, result = null, version = RISK_ENGINE_VERSION }) {
  const safeMode = validateMode(mode, 'risk calculation mode');
  await query(
    `INSERT INTO risk_calculations (mode, decision_id, allowed, version, reasons, inputs, result)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb)`,
    [safeMode, decisionId, Boolean(allowed), version, JSON.stringify(reasons ?? []), JSON.stringify(inputs ?? {}), JSON.stringify(result ?? {})],
  );
}

// Full entry gate. Returns precise reasons for any block.
export async function evaluateEntryGate({ mode = 'paper', now = new Date(), openPositions = 0, riskState = null, dailyPnl = null } = {}) {
  const safeMode = validateMode(mode);
  const day = todayIst(now);
  const state = riskState ?? await getRiskState(day, safeMode);
  const limits = state.limits;
  const reasons = [];
  const checks = [];
  const addCheck = (key, label, pass, detail) => {
    checks.push({ key, label, status: pass ? 'PASS' : 'FAIL', detail });
    if (!pass) reasons.push(detail);
  };

  const sessionCheck = canEnterNewTrade(now);
  addCheck('market_session', 'Market session', sessionCheck.allowed, sessionCheck.allowed ? 'Market is open and after the no-trade time.' : sessionCheck.reason);

  const emergency = await getEmergencyLock();
  addCheck('emergency_lock', 'Emergency risk lock', !emergency.active, emergency.active ? `Emergency risk lock active: ${emergency.reason || 'engaged'}.` : 'No emergency lock.');

  addCheck('risk_halt', 'Daily risk halt', !state.halted, state.halted ? `Trading is halted: ${state.halt_reason || 'risk halt'}.` : 'Trading is not halted.');

  if (safeMode === 'live') {
    const capitalOk = Number(limits.capital) > 0 && limits.capital_available !== false;
    addCheck('live_capital', 'Live capital available', capitalOk,
      capitalOk
        ? `Live capital ₹${limits.capital} (${limits.capital_source || 'angel_one_rms'}).`
        : 'Live capital is unavailable from Angel One RMS. Live entries are blocked until a live balance is available.');
  }

  const tradesOpened = Number(state.trades_opened);
  addCheck('daily_trade_cap', 'Daily trade cap', tradesOpened < limits.max_trades_per_day,
    tradesOpened >= limits.max_trades_per_day
      ? `Maximum trades per day reached (${tradesOpened}/${limits.max_trades_per_day}).`
      : `${tradesOpened}/${limits.max_trades_per_day} trades opened today.`);

  addCheck('consecutive_losses', 'Consecutive losses', Number(state.consecutive_losses) < limits.max_consecutive_losses,
    Number(state.consecutive_losses) >= limits.max_consecutive_losses
      ? `Consecutive-loss limit reached (${state.consecutive_losses}/${limits.max_consecutive_losses}).`
      : `${state.consecutive_losses}/${limits.max_consecutive_losses} consecutive losses.`);

  const daily = dailyPnl ?? await computeDailyPnl({ day, mode: safeMode, state, limits });
  addCheck('daily_loss_limit', 'Daily loss limit', !daily.loss_breached,
    daily.loss_breached
      ? `Daily loss limit reached (₹${Math.abs(daily.day_pnl).toFixed(2)} of ₹${daily.max_daily_loss}).`
      : `Day P&L ₹${daily.day_pnl.toFixed(2)} (realised + unrealised - charges) of ₹${daily.max_daily_loss} limit.`);

  addCheck('reentry_after_stop', 'Re-entry after stop', !state.reentry_blocked || limits.allow_reentry_after_stop,
    state.reentry_blocked && !limits.allow_reentry_after_stop
      ? `Re-entry after ${state.last_exit_reason || 'STOP_LOSS / TRAILING_STOP'} exit is blocked for the day.`
      : 'No stop-exit re-entry block.');

  // Short cooldown after a stop-like exit. Re-entry is allowed by the daily
  // rule, but not on the same tick as the exit.
  const cooldownMinutes = Number(limits.reentry_cooldown_minutes ?? 0);
  let cooldownOk = true;
  let cooldownDetail = 'No stop-exit cooldown active.';
  if (cooldownMinutes > 0) {
    const lastClosed = await one(
      `SELECT exit_reason, closed_at FROM positions
        WHERE mode = $1 AND status = 'CLOSED' AND closed_at IS NOT NULL
        ORDER BY closed_at DESC LIMIT 1`,
      [safeMode],
    );
    if (lastClosed?.closed_at) {
      const stopLike = ['STOP_LOSS', 'TRAILING_STOP', 'BREAKEVEN_STOP'].includes(String(lastClosed.exit_reason || '').toUpperCase());
      const elapsedMin = (new Date(now).getTime() - new Date(lastClosed.closed_at).getTime()) / 60_000;
      if (stopLike && elapsedMin >= 0 && elapsedMin < cooldownMinutes) {
        cooldownOk = false;
        const wait = Math.max(1, Math.ceil(cooldownMinutes - elapsedMin));
        cooldownDetail = `Re-entry cooldown after ${lastClosed.exit_reason}: wait ${wait} more minute(s).`;
      }
    }
  }
  addCheck('reentry_cooldown', 'Re-entry cooldown', cooldownOk, cooldownDetail);

  addCheck('open_position_slot', 'Open position slot', openPositions < limits.max_open_positions,
    openPositions >= limits.max_open_positions
      ? `Maximum open positions reached (${openPositions}/${limits.max_open_positions}).`
      : `${openPositions}/${limits.max_open_positions} open positions.`);

  const remaining = Math.max(0, limits.max_trades_per_day - tradesOpened);
  return {
    allowed: reasons.length === 0,
    reasons,
    checks,
    state,
    limits,
    trades_today: tradesOpened,
    remaining,
    capital: limits.capital,
    daily_pnl: daily,
  };
}

// Initial stop: the fixed percentage is the minimum distance. ATR can widen it
// up to stop_atr_max_pct so normal 5-minute noise does not hit the stop.
export function computeInitialStopLoss({ premium, limits, atr = null }) {
  const entry = Number(premium);
  const stopPct = Math.max(0.5, Number(limits.stop_loss_pct ?? 10));
  const fixedStop = round2(entry * (1 - stopPct / 100));
  const atrValue = atr == null ? null : Number(atr);
  const atrMultiple = Number(limits.stop_atr_multiplier ?? config.stopAtrMultiplier);
  const atrMaxPct = Math.max(0, Number(limits.stop_atr_max_pct ?? config.stopAtrMaxPct));
  let atrStop = null;
  if (atrValue != null && Number.isFinite(atrValue) && atrValue > 0
      && Number.isFinite(atrMultiple) && atrMultiple > 0) {
    const floorStop = entry * (1 - atrMaxPct / 100);
    const raw = Math.max(entry - atrValue * atrMultiple, floorStop);
    const candidate = round2(Math.min(fixedStop, raw));
    if (candidate < fixedStop) atrStop = candidate;
  }
  return { fixed_stop: fixedStop, atr_stop: atrStop, atr: atrValue, fixed_stop_pct: stopPct };
}

// Risk left for new trades today: the daily loss limit minus the loss already
// taken (positive P&L does not increase the per-trade risk budget).
export function remainingDailyLossBudget(daily, limits = null) {
  const maxLoss = Number(daily?.max_daily_loss ?? limits?.max_daily_loss ?? 0);
  const dayPnl = Number(daily?.day_pnl ?? 0);
  if (!Number.isFinite(maxLoss) || maxLoss <= 0) return 0;
  return round2(Math.max(0, maxLoss + Math.min(0, Number.isFinite(dayPnl) ? dayPnl : 0)));
}

export function buildPositionPlan({ limits, entryPremium, lotSize, mode = 'paper', atr = null, remainingDailyLoss = null }) {
  validateMode(mode);
  const premium = Number(entryPremium);
  const lot = Number(lotSize) || 1;
  if (!Number.isFinite(premium) || premium <= 0) throw new Error('Entry premium is invalid.');
  const maxPerTrade = Number(limits.max_capital_per_trade);
  const capital = Number(limits.capital);
  const tradeCap = Number.isFinite(maxPerTrade) && maxPerTrade > 0 ? Math.min(capital, maxPerTrade) : capital;
  const slippagePct = Number(limits.slippage_pct ?? 0);
  const maxAffordableLots = Math.floor(tradeCap / (premium * lot));
  if (maxAffordableLots < 1) {
    const oneLotCost = premium * lot + roundTripCharges({ entryPremium: premium, exitPremium: premium, quantity: lot });
    return {
      ok: false,
      reason: `One lot needs about ₹${Math.ceil(oneLotCost)} including charges; available per-trade capital is ₹${Math.round(tradeCap)}.`,
    };
  }
  const target = round2(premium * (1 + limits.target_pct / 100));
  const trailActivation = round2(premium * (1 + limits.trail_activation_pct / 100));
  // Per-trade risk budget. Enforced whenever the limits carry a budget (all
  // production paths). A trade can never risk more than the loss left in the
  // daily limit, so a second trade cannot push the day past max_daily_loss.
  const hasBudget = limits.risk_budget != null || limits.risk_per_trade_pct != null;
  const riskBudget = limits.risk_budget != null
    ? Number(limits.risk_budget)
    : round2((capital * Number(limits.risk_per_trade_pct)) / 100);
  const remaining = remainingDailyLoss == null ? null : Number(remainingDailyLoss);
  const hasRemaining = remaining != null && Number.isFinite(remaining);
  const effectiveRiskBudget = hasBudget
    ? round2(hasRemaining ? Math.max(0, Math.min(riskBudget, remaining)) : riskBudget)
    : null;
  const stopInfo = computeInitialStopLoss({ premium, limits, atr });
  // Prefer the wider ATR stop. If one lot cannot fit the budget with it, fall
  // back to the fixed stop. If that does not fit either, the trade is blocked.
  const stopCandidates = [];
  if (stopInfo.atr_stop != null) stopCandidates.push({ stop: stopInfo.atr_stop, basis: 'atr' });
  stopCandidates.push({ stop: stopInfo.fixed_stop, basis: 'fixed_pct' });
  let chosen = null;
  for (const candidate of stopCandidates) {
    for (let lots = maxAffordableLots; lots >= 1; lots -= 1) {
      const risk = calculateTradeRisk({ premium, stopLoss: candidate.stop, quantity: lots * lot, slippagePct });
      const requiredCapital = round2(risk.entry_fill * lots * lot + risk.breakdown.entry_charges);
      if (requiredCapital > tradeCap) continue;
      if (hasBudget && effectiveRiskBudget != null && risk.total_risk > effectiveRiskBudget) continue;
      chosen = { ...candidate, lots, risk, required_capital: requiredCapital };
      break;
    }
    if (chosen) break;
  }
  const trailingMode = limits.trailing_mode || 'fixed_pct';
  const planBase = {
    lot_size: lot,
    entry_price: premium,
    target,
    trailing_mode: trailingMode,
    trailing_stop_pct: limits.trailing_stop_pct,
    trailing_vol_multiplier: limits.trailing_vol_multiplier ?? null,
    trail_activation: trailActivation,
    risk_budget: hasBudget ? riskBudget : null,
    effective_risk_budget: effectiveRiskBudget,
    remaining_daily_loss_budget: hasRemaining ? remaining : null,
    slippage_pct: slippagePct,
    mode,
    atr: stopInfo.atr,
    fixed_stop: stopInfo.fixed_stop,
    atr_stop: stopInfo.atr_stop,
  };
  if (!chosen) {
    const fallback = stopCandidates[stopCandidates.length - 1];
    const fallbackRisk = calculateTradeRisk({ premium, stopLoss: fallback.stop, quantity: lot, slippagePct });
    const requiredCapital = round2(fallbackRisk.entry_fill * lot + fallbackRisk.breakdown.entry_charges);
    const byDaily = hasBudget && hasRemaining && effectiveRiskBudget != null && effectiveRiskBudget < riskBudget;
    const reason = requiredCapital > tradeCap
      ? `Required capital ₹${requiredCapital} exceeds available ₹${tradeCap}.`
      : (byDaily
        ? `One indivisible lot risks ₹${fallbackRisk.total_risk} including charges and slippage; remaining daily loss budget is ₹${effectiveRiskBudget} and per-trade risk budget is ₹${riskBudget} (${limits.risk_per_trade_pct ?? round2((riskBudget / capital) * 100)}% of ₹${capital}).`
        : `One indivisible lot risks ₹${fallbackRisk.total_risk} including charges and slippage; per-trade risk budget is ₹${riskBudget} (${limits.risk_per_trade_pct ?? round2((riskBudget / capital) * 100)}% of ₹${capital}).`);
    return {
      ...planBase,
      ok: false,
      lots: 1,
      quantity: lot,
      stop_loss: fallback.stop,
      stop_basis: 'fixed_pct',
      max_risk: fallbackRisk.total_risk,
      risk_pct_of_capital: capital > 0 ? round2((fallbackRisk.total_risk / capital) * 100) : null,
      risk_breakdown: fallbackRisk,
      estimated_entry_charges: fallbackRisk.breakdown.entry_charges,
      estimated_exit_charges: fallbackRisk.breakdown.exit_charges,
      estimated_charges: round2(fallbackRisk.breakdown.entry_charges + fallbackRisk.breakdown.exit_charges),
      required_capital: requiredCapital,
      reason,
    };
  }
  const { stop: stopLoss, basis: stopBasis, lots, risk, required_capital: requiredCapital } = chosen;
  const quantity = lots * lot;
  const maxRisk = risk.total_risk;
  return {
    ok: true,
    ...planBase,
    lots,
    quantity,
    stop_loss: stopLoss,
    stop_basis: stopBasis,
    max_risk: maxRisk,
    risk_pct_of_capital: capital > 0 ? round2((maxRisk / capital) * 100) : null,
    risk_breakdown: risk,
    estimated_entry_charges: risk.breakdown.entry_charges,
    estimated_exit_charges: risk.breakdown.exit_charges,
    estimated_charges: round2(risk.breakdown.entry_charges + risk.breakdown.exit_charges),
    required_capital: requiredCapital,
  };
}

export async function recordTradeOpened({ day = todayIst(), mode = 'paper' } = {}) {
  const safeMode = validateMode(mode);
  await ensureRiskState(day, safeMode);
  await query(
    `UPDATE risk_state SET trades_opened = trades_opened + 1, updated_at = now()
      WHERE day = $1 AND mode = $2`,
    [day, safeMode],
  );
}

export async function recordTradeClosed({ day, mode = 'paper', netPnl, grossPnl = null, charges = null, tradeId = null, exitReason = null }) {
  const safeMode = validateMode(mode);
  const targetDay = day || todayIst();
  const state = await ensureRiskState(targetDay, safeMode);
  const limits = await computeRiskLimits(safeMode);
  const isLoss = Number(netPnl) < 0;
  const storedGross = grossPnl == null ? Number(netPnl) : Number(grossPnl);
  const storedCharges = charges == null ? 0 : Number(charges);
  const consecutive = isLoss ? Number(state.consecutive_losses) + 1 : 0;
  const newRealised = Number(state.realised_pnl) + Number(netPnl);
  const halted = consecutive >= limits.max_consecutive_losses || newRealised <= -limits.max_daily_loss;
  const haltReason = halted
    ? (consecutive >= limits.max_consecutive_losses ? 'Consecutive-loss limit reached.' : 'Daily loss limit reached.')
    : null;
  const stopExit = ['STOP_LOSS', 'TRAILING_STOP', 'BREAKEVEN_STOP'].includes(String(exitReason || '').toUpperCase());
  const reentryBlocked = stopExit && !limits.allow_reentry_after_stop;
  await query(
    `UPDATE risk_state
        SET realised_pnl = $1, consecutive_losses = $2, halted = $3, halt_reason = $4,
            charges_today = charges_today + $7,
            reentry_blocked = reentry_blocked OR $8,
            last_exit_reason = COALESCE($9, last_exit_reason),
            updated_at = now()
      WHERE day = $5 AND mode = $6`,
    [newRealised, consecutive, halted, haltReason, targetDay, safeMode, storedCharges, reentryBlocked, exitReason ?? null],
  );
  await query(
    `INSERT INTO daily_performance (day, mode, gross_pnl, charges, net_pnl, trades, wins, losses)
     VALUES ($1,$2,$3,$4,$5,1,$6,$7)
     ON CONFLICT (day, mode) DO UPDATE SET
       gross_pnl = daily_performance.gross_pnl + EXCLUDED.gross_pnl,
       charges = daily_performance.charges + EXCLUDED.charges,
       net_pnl = daily_performance.net_pnl + EXCLUDED.net_pnl,
       trades = daily_performance.trades + 1,
       wins = daily_performance.wins + EXCLUDED.wins,
       losses = daily_performance.losses + EXCLUDED.losses,
       updated_at = now()`,
    [targetDay, safeMode, storedGross, storedCharges, Number(netPnl), isLoss ? 0 : 1, isLoss ? 1 : 0],
  );
  if (halted) await logEvent('warn', 'risk', `${safeMode.toUpperCase()} risk halt activated: ${haltReason}`, null, safeMode);
  if (reentryBlocked) await logEvent('info', 'risk', `${safeMode.toUpperCase()} automatic re-entry blocked after ${exitReason} exit.`, null, safeMode);
}

export async function riskExposure(mode = 'paper') {
  const safeMode = validateMode(mode);
  const day = todayIst();
  const state = await getRiskState(day, safeMode);
  const limits = state.limits;
  const positions = await many(`SELECT * FROM positions WHERE mode = $1 AND status = 'OPEN'`, [safeMode]);
  const daily = await computeDailyPnl({ day, mode: safeMode, state, limits });
  const gate = await evaluateEntryGate({ mode: safeMode, openPositions: positions.length, riskState: state, dailyPnl: daily });
  const deployed = positions.reduce((sum, p) => sum + Number(p.entry_price) * Number(p.quantity), 0);
  const unrealised = positions.reduce((sum, p) => sum + (Number(p.current_price ?? p.entry_price) - Number(p.entry_price)) * Number(p.quantity), 0);
  const equity = safeMode === 'live' ? round2(Number(state.equity)) : round2(Number(state.equity) + unrealised);
  const openRisk = positions.reduce((sum, p) => {
    const entry = Number(p.entry_price);
    const stop = Number(p.trailing_stop ?? p.stop_loss ?? entry);
    const qty = Number(p.quantity);
    return sum + Math.max(0, (entry - stop) * qty) + Number(p.entry_charges ?? p.charges ?? 0);
  }, 0);
  const riskUtilizationPct = limits.risk_budget > 0 ? round2((openRisk / limits.risk_budget) * 100) : 0;
  const positionViews = positions.map((p) => {
    const entry = Number(p.entry_price);
    const current = p.current_price == null ? entry : Number(p.current_price);
    const initialStop = Number(p.initial_stop_loss ?? p.stop_loss ?? 0);
    const trail = p.trailing_stop == null ? null : Number(p.trailing_stop);
    return {
      ...p,
      entry_price: entry,
      current_price: current,
      initial_stop_loss: initialStop || null,
      stop_loss: p.stop_loss == null ? null : Number(p.stop_loss),
      trailing_stop: trail,
      trailing_mode: p.trailing_mode ?? limits.trailing_mode,
      effective_stop: Math.max(initialStop || 0, trail == null ? 0 : trail) || null,
      unrealised_pnl: round2((current - entry) * Number(p.quantity)),
      holding_minutes: p.opened_at ? round2((Date.now() - new Date(p.opened_at).getTime()) / 60_000) : null,
    };
  });
  const usage = {
    open_positions: positions.length,
    max_open_positions: limits.max_open_positions,
    trades_today: Number(state.trades_opened),
    max_trades_per_day: limits.max_trades_per_day,
    trades_remaining: Math.max(0, limits.max_trades_per_day - Number(state.trades_opened)),
    consecutive_losses: Number(state.consecutive_losses),
    max_consecutive_losses: limits.max_consecutive_losses,
    capital_deployed: round2(deployed),
    capital_deployed_pct: limits.capital > 0 ? round2((deployed / limits.capital) * 100) : 0,
    day_net_pnl: daily.day_pnl,
    realised_pnl: daily.realised_pnl,
    unrealised_net: daily.unrealised_net,
    day_loss_budget_pct: daily.loss_utilization_pct,
    daily_loss_utilization_pct: daily.loss_utilization_pct,
    max_daily_loss: limits.max_daily_loss,
    risk_budget: limits.risk_budget,
    open_risk: round2(openRisk),
    risk_utilization_pct: riskUtilizationPct,
    risk_per_trade_pct: limits.risk_per_trade_pct,
    trailing_mode: limits.trailing_mode,
    reentry_blocked: Boolean(state.reentry_blocked && !limits.allow_reentry_after_stop),
    halted: state.halted,
  };
  const checklist = gate.checks;
  const latestDecision = await one(
    `SELECT id, ts, decision, status, reasons, quality_score, market_condition
       FROM trade_decisions WHERE mode = $1 ORDER BY ts DESC LIMIT 1`,
    [safeMode],
  );
  // Live analysis context from the latest scanner snapshot. It supplies the
  // quality score and market condition when the latest decision row predates
  // those fields or has none.
  let liveQuality = null;
  let liveCondition = null;
  let liveCapturedAt = null;
  try {
    const { lastScannerSnapshot, lastScannerSnapshotMode } = await import('./agent/agent.service.js');
    const snapshot = lastScannerSnapshotMode() === safeMode ? lastScannerSnapshot() : null;
    liveQuality = snapshot?.trade_quality ?? null;
    liveCondition = snapshot?.market_engines?.market_condition ?? null;
    liveCapturedAt = snapshot?.captured_at ?? null;
  } catch {
    liveQuality = null;
    liveCondition = null;
  }
  const latest = latestDecision
    ? {
        id: latestDecision.id,
        ts: latestDecision.ts,
        decision: latestDecision.decision,
        status: latestDecision.status,
        reasons: Array.isArray(latestDecision.reasons) ? latestDecision.reasons : [],
        rejection_reason: (Array.isArray(latestDecision.reasons) && latestDecision.reasons[0]) || null,
        quality_score: latestDecision.quality_score ?? liveQuality,
        market_condition: latestDecision.market_condition ?? liveCondition,
        quality_source: latestDecision.quality_score ? 'decision' : (liveQuality ? 'live_analysis' : null),
        condition_source: latestDecision.market_condition ? 'decision' : (liveCondition ? 'live_analysis' : null),
      }
    : null;
  const accountCapital = limits.capital;
  const accountEquityView = equity;
  const accountAvailable = Math.max(0, round2(Number(state.available_capital ?? (equity - deployed))));
  return {
    mode: safeMode,
    day,
    latest_decision: latest,
    live_context: {
      trade_quality: liveQuality,
      market_condition: liveCondition,
      captured_at: liveCapturedAt,
    },
    state,
    halted: Boolean(state.halted),
    halt_reason: state.halt_reason,
    emergency_lock: await getEmergencyLock(),
    open_positions: positions.length,
    positions: positionViews,
    capital_deployed: round2(deployed),
    capital_source: state.capital_source,
    capital_available: state.capital_available,
    available_capital: accountAvailable,
    account: {
      capital: accountCapital,
      equity: accountEquityView,
      available_cash: accountAvailable,
    },
    daily_pnl: daily,
    usage,
    limits,
    entry_gate: { allowed: gate.allowed, reasons: gate.reasons, remaining: gate.remaining },
    checklist,
    breaches: gate.reasons,
  };
}

export async function riskLimitsPayload(mode = 'paper') {
  const limits = await computeRiskLimits(validateMode(mode));
  const profile = await getRiskLimitProfile();
  return {
    ...limits,
    hard_ceilings: HARD_RISK_CEILINGS,
    profile: {
      max_capital_per_trade_pct: Number(profile.max_capital_per_trade_pct),
      max_daily_loss_pct: Number(profile.max_daily_loss_pct),
      trailing_stop_pct: Number(profile.trailing_stop_pct),
      trail_activation_pct: Number(profile.trail_activation_pct),
      stop_atr_multiplier: Number(profile.stop_atr_multiplier ?? config.stopAtrMultiplier),
      stop_atr_max_pct: Number(profile.stop_atr_max_pct ?? config.stopAtrMaxPct),
      breakeven_activation_pct: Number(profile.breakeven_activation_pct ?? config.breakevenActivationPct),
      entry_spike_atr_multiple: Number(profile.entry_spike_atr_multiple ?? config.entrySpikeAtrMultiple),
      entry_spike_pullback_pct: Number(profile.entry_spike_pullback_pct ?? config.entrySpikePullbackPct),
      trailing_mode: profile.trailing_mode,
      risk_per_trade_pct: Number(profile.risk_per_trade_pct ?? 6),
      max_trades_per_day: Number(profile.max_trades_per_day),
      allow_reentry_after_stop: Boolean(profile.allow_reentry_after_stop),
    },
  };
}
