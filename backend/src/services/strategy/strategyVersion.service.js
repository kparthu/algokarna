// Shared trading strategy versions: PAPER test candidate, validation,
// explicit promotion, rollback and the single runtime resolver used by both
// modes. Strategy parameters live in the version definition. Risk percentages
// stay in the shared risk_limits profile; monetary risk is always derived per
// mode from that mode's own capital.
import crypto from 'node:crypto';
import { config } from '../../config.js';
import { one, many, query, transaction } from '../../db.js';
import { todayIst } from '../../lib/time.js';
import { audit, logEvent } from '../audit.service.js';
import { getShadowMomentumGuardReport } from '../analysis/shadowMomentumGuardReport.service.js';
import {
  BASELINE_STRATEGY_ID, STRATEGY_TYPES, assertKnownStrategyId, normalizeStrategyId, strategyInfo,
} from './strategyRegistry.service.js';

export const STRATEGY_SCHEMA_VERSION = 1;
export const STRATEGY_STATUSES = ['draft', 'paper', 'active', 'inactive', 'rejected'];
export const GUARD_SCOPES = ['all', 'reentry_after_stop'];
export const TRAILING_MODES = ['fixed_pct', 'ratchet', 'volatility'];

export const PROMOTION_CRITERIA = Object.freeze({
  min_paper_sessions: 60,
  min_completed_trades: 20,
  min_net_pnl_after_charges: 0.01,
  min_profit_factor: 1.1,
  min_win_rate_pct: 40,
  max_drawdown_pct_of_capital: 20,
  max_consecutive_losses: 5,
  max_losing_days_ratio_pct: 60,
  min_market_conditions: 2,
  guard: Object.freeze({
    min_flagged_completed: 10,
    max_false_block_share_pct: 25,
  }),
});

const STATE_LOCK = 918273645;
const MUTATION_LOCK = 918273646;

function httpError(status, message, extra = {}) {
  const error = new Error(message);
  error.status = status;
  if (Object.keys(extra).length) error.extra = extra;
  return error;
}

function numOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function round2(value) {
  return Number(Number(value || 0).toFixed(2));
}

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeSections(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override ?? {})) {
    if (isPlainObject(value) && isPlainObject(base?.[key])) out[key] = mergeSections(base[key], value);
    else out[key] = value;
  }
  return out;
}

// Deterministic JSON string (sorted object keys) for hashing.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function hashStrategyDefinition(definition) {
  return crypto.createHash('sha256').update(canonicalJson(definition)).digest('hex');
}

// Baseline definition copied from the current effective settings. This seeds
// the first active version so the promotion mechanism starts with the present
// production behaviour unchanged.
export function buildDefaultStrategyDefinition({ profile = {}, configObj = config } = {}) {
  const p = profile ?? {};
  return {
    schema_version: STRATEGY_SCHEMA_VERSION,
    entry: {
      quality_min_score: numOr(p.quality_min_score, 55),
      min_technical_score: 55,
      neutral_min_technical_score: 60,
      require_positive_momentum: true,
      entry_spike_atr_multiple: numOr(p.entry_spike_atr_multiple, configObj.entrySpikeAtrMultiple),
      entry_spike_pullback_pct: numOr(p.entry_spike_pullback_pct, configObj.entrySpikePullbackPct),
      confirmation_candle: false,
      macd_all_positive: false,
      momentum_guard: { enabled: false, threshold_pct: 5, scope: 'all' },
    },
    selection: {
      min_premium: numOr(configObj.optionMinPremium, 0),
      max_premium: numOr(configObj.optionMaxPremium, 0),
      max_otm_pct: numOr(configObj.optionMaxOtmPct, 1),
      max_breakeven_move_pct: numOr(configObj.optionMaxBreakevenMovePct, 2),
      min_days_to_expiry: numOr(configObj.optionMinDaysToExpiry, 0),
      min_abs_delta: numOr(configObj.optionMinAbsDelta, 0.25),
      max_abs_delta: numOr(configObj.optionMaxAbsDelta, 0.85),
      max_spread_pct: numOr(configObj.optionMaxSpreadPct, 2),
      min_volume: numOr(configObj.optionMinVolume, 500),
      min_open_interest: numOr(configObj.optionMinOpenInterest, 500),
    },
    exit: {
      stop_loss_pct: numOr(p.stop_loss_pct, 10),
      target_pct: numOr(p.target_pct, 40),
      trailing_mode: TRAILING_MODES.includes(String(p.trailing_mode)) ? String(p.trailing_mode) : 'ratchet',
      trailing_stop_pct: numOr(p.trailing_stop_pct, 25),
      trail_activation_pct: numOr(p.trail_activation_pct, 10),
      breakeven_activation_pct: numOr(p.breakeven_activation_pct, configObj.breakevenActivationPct ?? 8),
      trailing_vol_multiplier: numOr(p.trailing_vol_multiplier, 2),
      stop_atr_multiplier: numOr(p.stop_atr_multiplier, configObj.stopAtrMultiplier ?? 1.5),
      stop_atr_max_pct: numOr(p.stop_atr_max_pct, configObj.stopAtrMaxPct ?? 20),
      max_holding_minutes: numOr(p.max_holding_minutes, 240),
      eod_exit_time: p.eod_exit_time || '15:05',
      allow_reentry_after_stop: p.allow_reentry_after_stop == null ? true : Boolean(p.allow_reentry_after_stop),
      reentry_cooldown_minutes: numOr(p.reentry_cooldown_minutes, 3),
      slippage_pct: numOr(p.slippage_pct, 0.25),
    },
  };
}

function validateNumberSection(section, schema, label) {
  if (!isPlainObject(section)) throw httpError(422, `${label} must be an object.`);
  const expectedKeys = Object.keys(schema);
  const extra = Object.keys(section).filter((key) => !expectedKeys.includes(key));
  if (extra.length) throw httpError(422, `${label} has unknown field(s): ${extra.join(', ')}.`);
  const out = {};
  for (const [key, rule] of Object.entries(schema)) {
    const value = section[key];
    if (rule.type === 'skip') continue;
    if (value === undefined) throw httpError(422, `${label}.${key} is required.`);
    if (rule.type === 'boolean') {
      if (typeof value !== 'boolean') throw httpError(422, `${label}.${key} must be true or false.`);
      out[key] = value;
    } else if (rule.type === 'enum') {
      if (!rule.values.includes(String(value))) {
        throw httpError(422, `${label}.${key} must be one of: ${rule.values.join(', ')}.`);
      }
      out[key] = String(value);
    } else if (rule.type === 'time') {
      if (!/^\d{2}:\d{2}$/.test(String(value))) throw httpError(422, `${label}.${key} must use HH:MM (IST).`);
      const [h, m] = String(value).split(':').map(Number);
      if (h > 23 || m > 59) throw httpError(422, `${label}.${key} must be a valid time (HH:MM).`);
      out[key] = String(value);
    } else {
      const n = Number(value);
      if (value === null || value === '' || !Number.isFinite(n)) {
        throw httpError(422, `${label}.${key} must be a number.`);
      }
      if (n < rule.min || n > rule.max) {
        throw httpError(422, `${label}.${key} must be between ${rule.min} and ${rule.max}.`);
      }
      out[key] = rule.integer ? Math.floor(n) : n;
    }
  }
  return out;
}

const ENTRY_SCHEMA = {
  quality_min_score: { min: 0, max: 100 },
  min_technical_score: { min: 0, max: 100 },
  neutral_min_technical_score: { min: 0, max: 100 },
  require_positive_momentum: { type: 'boolean' },
  entry_spike_atr_multiple: { min: 0.5, max: 5 },
  entry_spike_pullback_pct: { min: 0, max: 15 },
  confirmation_candle: { type: 'skip' },
  macd_all_positive: { type: 'skip' },
  momentum_guard: { type: 'skip' },
};

const SELECTION_SCHEMA = {
  min_premium: { min: 0, max: 100000 },
  max_premium: { min: 0, max: 100000 },
  max_otm_pct: { min: 0, max: 10 },
  max_breakeven_move_pct: { min: 0, max: 10 },
  min_days_to_expiry: { min: 0, max: 30 },
  min_abs_delta: { min: 0, max: 1 },
  max_abs_delta: { min: 0, max: 1 },
  max_spread_pct: { min: 0.05, max: 10 },
  min_volume: { min: 0, max: 100000000 },
  min_open_interest: { min: 0, max: 100000000 },
};

const EXIT_SCHEMA = {
  stop_loss_pct: { min: 0.5, max: 50 },
  target_pct: { min: 1, max: 200 },
  trailing_mode: { type: 'enum', values: TRAILING_MODES },
  trailing_stop_pct: { min: 0.5, max: 30 },
  trail_activation_pct: { min: 0.5, max: 100 },
  breakeven_activation_pct: { min: 0, max: 50 },
  trailing_vol_multiplier: { min: 0.5, max: 10 },
  stop_atr_multiplier: { min: 0, max: 5 },
  stop_atr_max_pct: { min: 1, max: 45 },
  max_holding_minutes: { min: 1, max: 1000, integer: true },
  eod_exit_time: { type: 'time' },
  allow_reentry_after_stop: { type: 'boolean' },
  reentry_cooldown_minutes: { min: 0, max: 60, integer: true },
  slippage_pct: { min: 0, max: 10 },
};

// Strict validation of a complete strategy definition. Unknown fields are
// rejected so a partially understood version can never be deployed.
export function validateStrategyDefinition(input) {
  if (!isPlainObject(input)) throw httpError(422, 'Strategy definition must be an object.');
  const allowedTop = ['schema_version', 'entry', 'selection', 'exit'];
  const extraTop = Object.keys(input).filter((key) => !allowedTop.includes(key));
  if (extraTop.length) throw httpError(422, `Strategy definition has unknown field(s): ${extraTop.join(', ')}.`);
  if (Number(input.schema_version) !== STRATEGY_SCHEMA_VERSION) {
    throw httpError(422, `Strategy definition schema_version must be ${STRATEGY_SCHEMA_VERSION}.`);
  }
  const entry = validateNumberSection(input.entry, ENTRY_SCHEMA, 'entry');
  if (!isPlainObject(input.entry.momentum_guard)) throw httpError(422, 'entry.momentum_guard is required.');
  const guardExtra = Object.keys(input.entry.momentum_guard).filter((key) => !['enabled', 'threshold_pct', 'scope'].includes(key));
  if (guardExtra.length) throw httpError(422, `entry.momentum_guard has unknown field(s): ${guardExtra.join(', ')}.`);
  if (typeof input.entry.momentum_guard.enabled !== 'boolean') {
    throw httpError(422, 'entry.momentum_guard.enabled must be true or false.');
  }
  const threshold = Number(input.entry.momentum_guard.threshold_pct);
  if (!Number.isFinite(threshold) || threshold < 0.5 || threshold > 50) {
    throw httpError(422, 'entry.momentum_guard.threshold_pct must be between 0.5 and 50.');
  }
  if (!GUARD_SCOPES.includes(String(input.entry.momentum_guard.scope))) {
    throw httpError(422, `entry.momentum_guard.scope must be one of: ${GUARD_SCOPES.join(', ')}.`);
  }
  entry.momentum_guard = {
    enabled: input.entry.momentum_guard.enabled,
    threshold_pct: threshold,
    scope: String(input.entry.momentum_guard.scope),
  };
  const confirmationCandle = input.entry.confirmation_candle === undefined ? false : input.entry.confirmation_candle;
  if (typeof confirmationCandle !== 'boolean') {
    throw httpError(422, 'entry.confirmation_candle must be true or false.');
  }
  entry.confirmation_candle = confirmationCandle;
  const macdAllPositive = input.entry.macd_all_positive === undefined ? false : input.entry.macd_all_positive;
  if (typeof macdAllPositive !== 'boolean') {
    throw httpError(422, 'entry.macd_all_positive must be true or false.');
  }
  entry.macd_all_positive = macdAllPositive;

  const selection = validateNumberSection(input.selection, SELECTION_SCHEMA, 'selection');
  if (selection.max_premium > 0 && selection.min_premium > selection.max_premium) {
    throw httpError(422, 'selection.min_premium cannot exceed selection.max_premium.');
  }
  if (selection.min_abs_delta > selection.max_abs_delta) {
    throw httpError(422, 'selection.min_abs_delta cannot exceed selection.max_abs_delta.');
  }
  if (entry.min_technical_score > 100 || entry.neutral_min_technical_score > 100) {
    throw httpError(422, 'Technical score thresholds must be between 0 and 100.');
  }

  const exit = validateNumberSection(input.exit, EXIT_SCHEMA, 'exit');
  return {
    schema_version: STRATEGY_SCHEMA_VERSION,
    entry,
    selection,
    exit,
  };
}

// Overlay strategy parameters on limits computed from the shared risk profile
// and the mode's own capital. Risk percentages and rupee budgets are untouched.
export function applyStrategyToLimits(limits = {}, definition = {}) {
  const entry = definition?.entry ?? {};
  const exit = definition?.exit ?? {};
  const pick = (value, fallback) => (value == null ? fallback : value);
  return {
    ...limits,
    quality_min_score: pick(entry.quality_min_score, limits.quality_min_score),
    entry_spike_atr_multiple: pick(entry.entry_spike_atr_multiple, limits.entry_spike_atr_multiple),
    entry_spike_pullback_pct: pick(entry.entry_spike_pullback_pct, limits.entry_spike_pullback_pct),
    stop_loss_pct: pick(exit.stop_loss_pct, limits.stop_loss_pct),
    target_pct: pick(exit.target_pct, limits.target_pct),
    trailing_mode: pick(exit.trailing_mode, limits.trailing_mode),
    trailing_stop_pct: pick(exit.trailing_stop_pct, limits.trailing_stop_pct),
    trail_activation_pct: pick(exit.trail_activation_pct, limits.trail_activation_pct),
    breakeven_activation_pct: pick(exit.breakeven_activation_pct, limits.breakeven_activation_pct),
    trailing_vol_multiplier: pick(exit.trailing_vol_multiplier, limits.trailing_vol_multiplier),
    stop_atr_multiplier: pick(exit.stop_atr_multiplier, limits.stop_atr_multiplier),
    stop_atr_max_pct: pick(exit.stop_atr_max_pct, limits.stop_atr_max_pct),
    max_holding_minutes: pick(exit.max_holding_minutes, limits.max_holding_minutes),
    eod_exit_time: pick(exit.eod_exit_time, limits.eod_exit_time),
    allow_reentry_after_stop: pick(exit.allow_reentry_after_stop, limits.allow_reentry_after_stop),
    reentry_cooldown_minutes: pick(exit.reentry_cooldown_minutes, limits.reentry_cooldown_minutes),
    slippage_pct: pick(exit.slippage_pct, limits.slippage_pct),
  };
}

// Option-filter limits for scanSide, mapped from the strategy selection section.
export function selectionOverridesFromDefinition(definition = {}) {
  const s = definition?.selection ?? {};
  return {
    minPremium: s.min_premium,
    maxPremium: s.max_premium,
    maxOtmPct: s.max_otm_pct,
    maxBreakevenMovePct: s.max_breakeven_move_pct,
    minDaysToExpiry: s.min_days_to_expiry,
    minAbsDelta: s.min_abs_delta,
    maxAbsDelta: s.max_abs_delta,
    maxSpreadPct: s.max_spread_pct,
    minVolume: s.min_volume,
    minOpenInterest: s.min_open_interest,
  };
}

// Open positions keep the exit configuration recorded at entry. Promotion or
// rollback of a strategy version never changes that snapshot.
export function resolvePositionExitLimits(position, baseLimits = {}) {
  const cfg = position?.exit_config && typeof position.exit_config === 'object'
    ? (isPlainObject(position.exit_config.exit) ? position.exit_config.exit : position.exit_config)
    : null;
  if (!cfg) return { ...baseLimits };
  return { ...baseLimits, ...cfg };
}

export function exitConfigForStrategy(strategy) {
  if (!strategy?.definition || !strategy.definition.exit) return null;
  return {
    strategy_version_id: strategy.version_id,
    version: strategy.version,
    definition_hash: strategy.definition_hash,
    exit: strategy.definition.exit,
  };
}

function publicVersion(row) {
  if (!row) return null;
  const strategyId = normalizeStrategyId(row.strategy_id);
  return {
    ...row,
    strategy_id: strategyId,
    strategy_name: strategyInfo(strategyId).name,
    id: Number(row.id),
    schema_version: Number(row.schema_version),
    parent_version_id: row.parent_version_id == null ? null : Number(row.parent_version_id),
    rolled_back_from_version_id: row.rolled_back_from_version_id == null ? null : Number(row.rolled_back_from_version_id),
  };
}

function verifyVersionIntegrity(version) {
  if (!version) throw httpError(500, 'Strategy version is missing.');
  const actual = hashStrategyDefinition(version.definition);
  if (actual !== version.definition_hash) {
    throw httpError(500, `Strategy version ${version.version} does not match its stored definition hash. Deploy stopped.`);
  }
  return version;
}

async function insertStrategyEvent(event, client = null) {
  const sql = `INSERT INTO trading_strategy_events
      (event_type, version_id, from_version_id, to_version_id, actor, reason, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`;
  const params = [
    event.event_type,
    event.version_id ?? null,
    event.from_version_id ?? null,
    event.to_version_id ?? null,
    event.actor ?? null,
    event.reason ?? null,
    JSON.stringify(event.details ?? {}),
  ];
  if (client) await client.query(sql, params);
  else await query(sql, params);
}

async function buildDefaultDefinitionFromClient(client) {
  const profileRow = await client.query(`SELECT * FROM risk_limits WHERE profile = 'default' LIMIT 1`);
  return buildDefaultStrategyDefinition({ profile: profileRow.rows[0] ?? {} });
}

// Ensure the single-row strategy state exists. The first time, it seeds one
// active baseline version from the current risk_limits profile and config
// defaults, so deploying the version mechanism does not change behaviour.
export async function ensureStrategyState() {
  const existing = await one(`SELECT * FROM trading_strategy_state WHERE id = 1`);
  if (existing?.active_version_id) return existing;
  return transaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock($1)`, [STATE_LOCK]);
    const locked = (await client.query(`SELECT * FROM trading_strategy_state WHERE id = 1 FOR UPDATE`)).rows[0];
    if (locked?.active_version_id) return locked;
    let active = (await client.query(`SELECT * FROM trading_strategy_versions WHERE status = 'active' ORDER BY id LIMIT 1`)).rows[0];
    if (!active) {
      const definition = await buildDefaultDefinitionFromClient(client);
      const hash = hashStrategyDefinition(definition);
      const nextId = Number((await client.query(`SELECT COALESCE(MAX(id), 0) + 1 AS next FROM trading_strategy_versions`)).rows[0].next);
      const inserted = await client.query(
        `INSERT INTO trading_strategy_versions
           (version, name, description, status, definition, definition_hash, schema_version, created_by,
            approved_by, approved_at, promoted_by, promoted_at, deployed_at, strategy_id)
         VALUES ($1,'Baseline strategy','Seeded from the current effective strategy and shared risk profile.',
                 'active',$2::jsonb,$3,$4,'system_bootstrap','system_bootstrap',now(),'system_bootstrap',now(),now(),$5)
         RETURNING *`,
        [`v${nextId}`, JSON.stringify(definition), hash, STRATEGY_SCHEMA_VERSION, BASELINE_STRATEGY_ID],
      );
      active = inserted.rows[0];
      await client.query(
        `INSERT INTO trading_strategy_events (event_type, version_id, to_version_id, actor, reason, details)
         VALUES ('bootstrapped', $1, $1, 'system_bootstrap', 'Initial shared strategy seeded from current settings.', $2::jsonb)`,
        [active.id, JSON.stringify({ version: active.version, definition_hash: hash })],
      );
    }
    verifyVersionIntegrity(active);
    const state = await client.query(
      `INSERT INTO trading_strategy_state (id, active_version_id, paper_version_id, updated_by, updated_at)
       VALUES (1, $1, NULL, 'system_bootstrap', now())
       ON CONFLICT (id) DO UPDATE SET active_version_id = EXCLUDED.active_version_id,
         updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING *`,
      [active.id],
    );
    // Legacy open positions (if any) get the baseline exit snapshot recorded.
    // Closed positions and orders are never touched.
    const exitConfig = {
      strategy_version_id: Number(active.id),
      version: active.version,
      definition_hash: active.definition_hash,
      exit: active.definition.exit,
    };
    await client.query(
      `UPDATE positions SET strategy_version_id = $1, exit_config = $2::jsonb
        WHERE status = 'OPEN' AND exit_config IS NULL`,
      [active.id, JSON.stringify(exitConfig)],
    );
    return state.rows[0];
  });
}

// Resolve the strategy version the common engine must use for a mode.
// LIVE always uses the shared active version. PAPER uses the active version,
// or the PAPER test candidate when one is assigned.
export async function resolveStrategyRuntime(mode = 'paper') {
  const safeMode = mode === 'live' ? 'live' : 'paper';
  const state = await ensureStrategyState();
  const ids = [Number(state.active_version_id)];
  if (state.paper_version_id != null) ids.push(Number(state.paper_version_id));
  const rows = await many(`SELECT * FROM trading_strategy_versions WHERE id = ANY($1::bigint[])`, [ids]);
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  const active = byId.get(Number(state.active_version_id));
  if (!active || active.status !== 'active') {
    throw httpError(500, 'Active strategy version is missing or not active.');
  }
  verifyVersionIntegrity(active);
  let selected = active;
  let scope = 'active';
  if (safeMode === 'paper' && state.paper_version_id != null) {
    const candidate = byId.get(Number(state.paper_version_id));
    if (!candidate || candidate.status !== 'paper') {
      throw httpError(500, 'PAPER test strategy version is missing or not marked for PAPER testing.');
    }
    verifyVersionIntegrity(candidate);
    selected = candidate;
    scope = 'paper_candidate';
  }
  return {
    mode: safeMode,
    scope,
    strategy_id: normalizeStrategyId(selected.strategy_id),
    strategy_name: strategyInfo(selected.strategy_id).name,
    strategy_info: strategyInfo(selected.strategy_id),
    version_id: Number(selected.id),
    version: selected.version,
    name: selected.name,
    status: selected.status,
    definition: selected.definition,
    definition_hash: selected.definition_hash,
    active_version_id: Number(active.id),
    active_version: active.version,
    paper_candidate_version_id: state.paper_version_id == null ? null : Number(state.paper_version_id),
    paper_candidate_version: state.paper_version_id == null ? null : (byId.get(Number(state.paper_version_id))?.version ?? null),
  };
}

export async function getStrategyStateView() {
  const state = await ensureStrategyState();
  const rows = await many(`SELECT * FROM trading_strategy_versions ORDER BY id DESC`);
  const versions = rows.map(publicVersion);
  const byId = new Map(versions.map((v) => [v.id, v]));
  const activeId = Number(state.active_version_id);
  const paperId = state.paper_version_id == null ? null : Number(state.paper_version_id);
  return {
    state: {
      active_version_id: activeId,
      paper_version_id: paperId,
      updated_at: state.updated_at,
      updated_by: state.updated_by,
    },
    active: byId.get(activeId) ?? null,
    paper_candidate: paperId == null ? null : byId.get(paperId) ?? null,
    resolved: { paper: paperId ?? activeId, live: activeId },
    strategy_types: STRATEGY_TYPES,
    versions,
  };
}

export async function getStrategyVersion(versionId) {
  const id = Number(versionId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(422, 'Strategy version id is invalid.');
  const row = await one(`SELECT * FROM trading_strategy_versions WHERE id = $1`, [id]);
  if (!row) throw httpError(404, 'Strategy version not found.');
  const events = await many(
    `SELECT * FROM trading_strategy_events
      WHERE version_id = $1 OR from_version_id = $1 OR to_version_id = $1
      ORDER BY id DESC LIMIT 100`,
    [id],
  );
  return { ...publicVersion(row), events };
}

export async function createStrategyVersion({ name, description = null, definition = null, base_version_id = null, strategy_id = BASELINE_STRATEGY_ID, actor = 'operator' } = {}) {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) throw httpError(422, 'Strategy version name is required.');
  if (cleanName.length > 120) throw httpError(422, 'Strategy version name is too long (maximum 120 characters).');
  const strategyId = assertKnownStrategyId(strategy_id);
  const state = await ensureStrategyState();
  const baseId = base_version_id != null ? Number(base_version_id) : Number(state.active_version_id);
  const base = await one(`SELECT * FROM trading_strategy_versions WHERE id = $1`, [baseId]);
  if (!base) throw httpError(404, 'Base strategy version not found.');
  const baseDefinition = validateStrategyDefinition(base.definition);
  const merged = definition == null ? baseDefinition : mergeSections(baseDefinition, definition);
  const validated = validateStrategyDefinition(merged);
  const hash = hashStrategyDefinition(validated);
  const created = await transaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock($1)`, [MUTATION_LOCK]);
    const nextId = Number((await client.query(`SELECT COALESCE(MAX(id), 0) + 1 AS next FROM trading_strategy_versions`)).rows[0].next);
    const label = `v${nextId}`;
    const inserted = await client.query(
      `INSERT INTO trading_strategy_versions
         (version, name, description, status, definition, definition_hash, schema_version, parent_version_id, created_by, strategy_id)
       VALUES ($1,$2,$3,'draft',$4::jsonb,$5,$6,$7,$8,$9) RETURNING *`,
      [label, cleanName, description == null ? null : String(description), JSON.stringify(validated), hash, STRATEGY_SCHEMA_VERSION, base.id, actor, strategyId],
    );
    const row = inserted.rows[0];
    await insertStrategyEvent({
      event_type: 'version_created', version_id: row.id, actor,
      reason: description == null ? null : String(description),
      details: { version: label, base_version_id: Number(base.id), base_version: base.version, definition_hash: hash, strategy_id: strategyId },
    }, client);
    return row;
  });
  await audit(actor, 'create_strategy_version', 'trading_strategy_versions', created.id, { version: created.version, base_version_id: Number(base.id), definition_hash: hash, strategy_id: strategyId });
  return publicVersion(created);
}

export async function assignPaperCandidate(versionId, actor = 'operator', reason = null) {
  const id = Number(versionId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(422, 'Strategy version id is invalid.');
  const state = await ensureStrategyState();
  const result = await transaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock($1)`, [MUTATION_LOCK]);
    const st = (await client.query(`SELECT * FROM trading_strategy_state WHERE id = 1 FOR UPDATE`)).rows[0];
    const version = (await client.query(`SELECT * FROM trading_strategy_versions WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!version) throw httpError(404, 'Strategy version not found.');
    if (version.status === 'active') throw httpError(409, `${version.version} is the active version shared by PAPER and LIVE. Create a draft version to test changes in PAPER.`);
    if (version.status === 'inactive') throw httpError(409, `${version.version} is an inactive rollback version. Use rollback to restore it.`);
    if (version.status === 'rejected') throw httpError(409, `${version.version} is rejected and cannot be tested.`);
    const currentPaperId = st.paper_version_id == null ? null : Number(st.paper_version_id);
    if (currentPaperId === id) return { version, previousPaperVersionId: null, already: true };
    verifyVersionIntegrity(version);
    let previousPaperVersionId = null;
    if (currentPaperId && currentPaperId !== id) {
      previousPaperVersionId = currentPaperId;
      await client.query(
        `UPDATE trading_strategy_versions SET status = 'draft', paper_test_started_at = NULL
          WHERE id = $1 AND status = 'paper'`,
        [currentPaperId],
      );
    }
    const updated = await client.query(
      `UPDATE trading_strategy_versions
          SET status = 'paper', paper_test_started_at = now(),
              validation_status = 'not_run', validation = NULL, validated_at = NULL, validated_by = NULL
        WHERE id = $1 RETURNING *`,
      [id],
    );
    await client.query(
      `UPDATE trading_strategy_state SET paper_version_id = $1, updated_by = $2, updated_at = now() WHERE id = 1`,
      [id, actor],
    );
    await insertStrategyEvent({
      event_type: 'paper_test_started', version_id: id, from_version_id: currentPaperId ?? st.active_version_id,
      to_version_id: id, actor, reason,
      details: { version: version.version, previous_paper_version_id: currentPaperId, active_version_id: Number(st.active_version_id) },
    }, client);
    return { version: updated.rows[0], previousPaperVersionId, already: false };
  });
  await audit(actor, 'assign_paper_strategy_version', 'trading_strategy_versions', id, {
    version: result.version.version, previous_paper_version_id: result.previousPaperVersionId, active_version_unchanged: Number(state.active_version_id),
  });
  const view = await getStrategyStateView();
  return { ok: true, already_active_candidate: result.already, version: publicVersion(result.version), ...view };
}

export async function clearPaperCandidate({ versionId = null, actor = 'operator', reason = null } = {}) {
  await ensureStrategyState();
  const result = await transaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock($1)`, [MUTATION_LOCK]);
    const st = (await client.query(`SELECT * FROM trading_strategy_state WHERE id = 1 FOR UPDATE`)).rows[0];
    const paperId = st.paper_version_id == null ? null : Number(st.paper_version_id);
    if (!paperId) return { cleared: null };
    if (versionId != null && Number(versionId) !== paperId) {
      throw httpError(409, `Strategy version ${versionId} is not the current PAPER candidate.`);
    }
    const updated = await client.query(
      `UPDATE trading_strategy_versions SET status = 'draft', paper_test_started_at = NULL
        WHERE id = $1 AND status = 'paper' RETURNING *`,
      [paperId],
    );
    await client.query(
      `UPDATE trading_strategy_state SET paper_version_id = NULL, updated_by = $1, updated_at = now() WHERE id = 1`,
      [actor],
    );
    await insertStrategyEvent({
      event_type: 'paper_test_cleared', version_id: paperId, from_version_id: paperId,
      to_version_id: st.active_version_id, actor, reason,
      details: { active_version_id: Number(st.active_version_id) },
    }, client);
    return { cleared: updated.rows[0] ?? null };
  });
  if (result.cleared) {
    await audit(actor, 'clear_paper_strategy_version', 'trading_strategy_versions', result.cleared.id, { version: result.cleared.version, reason });
  }
  const view = await getStrategyStateView();
  return { ok: true, cleared: publicVersion(result.cleared), ...view };
}

function summarizeShadowGuard(guard) {
  if (!guard) {
    return {
      blocked_candidates: 0, executed_trades: 0, profitable_entries_flagged: 0, losing_entries_flagged: 0,
      breakeven_entries_flagged: 0, flagged_completed: 0, false_entry_blocks: 0,
      missed_profitable_opportunities: 0, missed_net_pnl: 0, unavailable_outcomes: 0,
    };
  }
  const profitable = guard.profitable_entries_flagged ?? 0;
  const losing = guard.losing_entries_flagged ?? 0;
  const breakeven = guard.breakeven_entries_flagged ?? 0;
  const missedNet = (guard.blocked_candidates_detail ?? [])
    .filter((b) => b.outcome_bucket === 'PROFIT' && b.net_pnl != null)
    .reduce((sum, b) => sum + Number(b.net_pnl), 0);
  return {
    blocked_candidates: guard.blocked_candidates ?? 0,
    executed_trades: guard.executed_trades ?? 0,
    profitable_entries_flagged: profitable,
    losing_entries_flagged: losing,
    breakeven_entries_flagged: breakeven,
    flagged_completed: profitable + losing + breakeven,
    false_entry_blocks: profitable,
    missed_profitable_opportunities: profitable,
    missed_net_pnl: round2(missedNet),
    unavailable_outcomes: guard.unavailable_outcomes ?? 0,
  };
}

// Compute validation metrics from actual PAPER decisions and completed PAPER
// trades tagged with this version. LIVE rows are never included. Read-only.
export async function evaluateStrategyValidation(version) {
  const versionId = Number(version.id);
  const [sessionRow, trades, paperCapitalRow, shadowReport] = await Promise.all([
    one(
      `SELECT count(DISTINCT (ts AT TIME ZONE 'Asia/Kolkata')::date)::int AS sessions,
              min(ts) AS first_decision_at, max(ts) AS last_decision_at, count(*)::int AS decisions
         FROM trade_decisions WHERE mode = 'paper' AND strategy_version_id = $1`,
      [versionId],
    ),
    many(
      `SELECT j.id, j.entry_time, j.exit_time, j.net_pnl, j.gross_pnl, j.charges, j.exit_reason, j.symbol,
              d.market_condition, d.quality_score
         FROM trade_journal j
         JOIN trade_decisions d ON d.id = j.decision_id AND d.mode = 'paper'
        WHERE j.mode = 'paper' AND d.strategy_version_id = $1 AND j.exit_time IS NOT NULL
        ORDER BY j.exit_time ASC, j.id ASC`,
      [versionId],
    ),
    one(`SELECT value FROM app_settings WHERE key = 'trading_capital'`),
    getShadowMomentumGuardReport().catch(() => null),
  ]);

  const sessions = Number(sessionRow?.sessions) || 0;
  const nets = trades.map((t) => Number(t.net_pnl) || 0);
  const wins = nets.filter((n) => n > 0);
  const losses = nets.filter((n) => n < 0);
  const breakeven = nets.filter((n) => n === 0);
  const grossProfit = round2(wins.reduce((sum, n) => sum + n, 0));
  const grossLoss = round2(Math.abs(losses.reduce((sum, n) => sum + n, 0)));
  const netPnl = round2(nets.reduce((sum, n) => sum + n, 0));
  const charges = round2(trades.reduce((sum, t) => sum + (Number(t.charges) || 0), 0));
  const grossPnl = round2(trades.reduce((sum, t) => sum + (Number(t.gross_pnl) || 0), 0));
  const profitFactor = grossLoss > 0 ? round2(grossProfit / grossLoss) : null;
  const winRatePct = trades.length ? round2((wins.length / trades.length) * 100) : 0;
  const avgWin = wins.length ? round2(grossProfit / wins.length) : null;
  const avgLoss = losses.length ? round2(-grossLoss / losses.length) : null;

  let cumulative = 0;
  let peak = 0;
  let maxDrawdown = 0;
  let run = 0;
  let maxConsecutiveLosses = 0;
  const dayMap = new Map();
  for (const trade of trades) {
    const net = Number(trade.net_pnl) || 0;
    cumulative += net;
    peak = Math.max(peak, cumulative);
    maxDrawdown = Math.max(maxDrawdown, peak - cumulative);
    if (net < 0) {
      run += 1;
      maxConsecutiveLosses = Math.max(maxConsecutiveLosses, run);
    } else {
      run = 0;
    }
    const dayKey = todayIst(new Date(trade.entry_time ?? trade.exit_time));
    dayMap.set(dayKey, round2((dayMap.get(dayKey) ?? 0) + net));
  }
  maxDrawdown = round2(maxDrawdown);
  const tradedDays = dayMap.size;
  const losingDays = [...dayMap.values()].filter((v) => v < 0).length;
  const losingDaysRatioPct = tradedDays ? round2((losingDays / tradedDays) * 100) : null;

  const paperCapital = Number(paperCapitalRow?.value) > 0 ? Number(paperCapitalRow.value) : config.defaultStartingCapital;
  const maxAllowedDrawdown = round2((paperCapital * PROMOTION_CRITERIA.max_drawdown_pct_of_capital) / 100);
  const drawdownPctOfCapital = paperCapital > 0 ? round2((maxDrawdown / paperCapital) * 100) : null;

  const conditions = {};
  for (const trade of trades) {
    const condition = String(trade.market_condition?.condition ?? 'UNKNOWN');
    const bucket = conditions[condition] ?? { condition, trades: 0, wins: 0, losses: 0, net_pnl: 0 };
    const net = Number(trade.net_pnl) || 0;
    bucket.trades += 1;
    if (net > 0) bucket.wins += 1;
    else if (net < 0) bucket.losses += 1;
    bucket.net_pnl = round2(bucket.net_pnl + net);
    conditions[condition] = bucket;
  }
  for (const bucket of Object.values(conditions)) {
    bucket.win_rate_pct = bucket.trades ? round2((bucket.wins / bucket.trades) * 100) : 0;
  }

  const guardA = summarizeShadowGuard(shadowReport?.guards?.A);
  const guardD = summarizeShadowGuard(shadowReport?.guards?.D);

  const checks = [];
  const addCheck = (key, label, pass, actual, required) => {
    checks.push({ key, label, pass: Boolean(pass), actual, required });
  };
  addCheck('min_paper_sessions', 'PAPER sessions tested', sessions >= PROMOTION_CRITERIA.min_paper_sessions, sessions, `>= ${PROMOTION_CRITERIA.min_paper_sessions}`);
  addCheck('min_completed_trades', 'Completed PAPER trades', trades.length >= PROMOTION_CRITERIA.min_completed_trades, trades.length, `>= ${PROMOTION_CRITERIA.min_completed_trades}`);
  addCheck('net_pnl_after_charges', 'Net P&L after charges is positive', netPnl >= PROMOTION_CRITERIA.min_net_pnl_after_charges, netPnl, `>= ${PROMOTION_CRITERIA.min_net_pnl_after_charges}`);
  addCheck('profit_factor', 'Profit factor', profitFactor != null && profitFactor >= PROMOTION_CRITERIA.min_profit_factor, profitFactor, `>= ${PROMOTION_CRITERIA.min_profit_factor}`);
  addCheck('win_rate_pct', 'Win rate %', winRatePct >= PROMOTION_CRITERIA.min_win_rate_pct, winRatePct, `>= ${PROMOTION_CRITERIA.min_win_rate_pct}`);
  addCheck('max_drawdown', 'Maximum drawdown vs paper capital', maxDrawdown <= maxAllowedDrawdown, { max_drawdown: maxDrawdown, pct_of_paper_capital: drawdownPctOfCapital, paper_capital: paperCapital }, `<= ${maxAllowedDrawdown} (${PROMOTION_CRITERIA.max_drawdown_pct_of_capital}% of paper capital)`);
  addCheck('max_consecutive_losses', 'Maximum consecutive losses', maxConsecutiveLosses <= PROMOTION_CRITERIA.max_consecutive_losses, maxConsecutiveLosses, `<= ${PROMOTION_CRITERIA.max_consecutive_losses}`);
  addCheck('losing_days_ratio', 'Losing days share of traded days %', losingDaysRatioPct != null && losingDaysRatioPct <= PROMOTION_CRITERIA.max_losing_days_ratio_pct, { losing_days: losingDays, traded_days: tradedDays, ratio_pct: losingDaysRatioPct }, `<= ${PROMOTION_CRITERIA.max_losing_days_ratio_pct}%`);
  addCheck('market_conditions', 'Market conditions with completed trades', Object.keys(conditions).length >= PROMOTION_CRITERIA.min_market_conditions, Object.keys(conditions), `>= ${PROMOTION_CRITERIA.min_market_conditions} conditions`);

  const guardConfig = version.definition?.entry?.momentum_guard ?? { enabled: false };
  const guardScope = guardConfig.scope === 'reentry_after_stop' ? 'reentry_after_stop' : 'all';
  const activeGuardShadow = guardScope === 'reentry_after_stop' ? guardD : guardA;
  if (guardConfig.enabled) {
    addCheck('guard_sample', 'Completed PAPER shadow cases flagged by the momentum guard', activeGuardShadow.flagged_completed >= PROMOTION_CRITERIA.guard.min_flagged_completed, activeGuardShadow.flagged_completed, `>= ${PROMOTION_CRITERIA.guard.min_flagged_completed}`);
    const falseShare = activeGuardShadow.flagged_completed > 0
      ? round2((activeGuardShadow.profitable_entries_flagged / activeGuardShadow.flagged_completed) * 100)
      : null;
    addCheck('guard_false_blocks', 'Profitable entries among flagged shadow cases %', falseShare != null && falseShare <= PROMOTION_CRITERIA.guard.max_false_block_share_pct, falseShare, `<= ${PROMOTION_CRITERIA.guard.max_false_block_share_pct}%`);
    addCheck('guard_loss_capture', 'Flagged losing shadow cases exceed flagged profitable cases', activeGuardShadow.flagged_completed > 0 && activeGuardShadow.losing_entries_flagged > activeGuardShadow.profitable_entries_flagged, { losing: activeGuardShadow.losing_entries_flagged, profitable: activeGuardShadow.profitable_entries_flagged }, 'losing > profitable');
  }

  const failedChecks = checks.filter((c) => !c.pass);
  const status = failedChecks.length === 0 ? 'passed' : 'failed';
  return {
    status,
    evaluated_at: new Date().toISOString(),
    version_id: versionId,
    version: version.version,
    definition_hash: version.definition_hash,
    window: {
      paper_sessions: sessions,
      decisions: Number(sessionRow?.decisions) || 0,
      first_decision_at: sessionRow?.first_decision_at ?? null,
      last_decision_at: sessionRow?.last_decision_at ?? null,
      first_trade_entry_at: trades.length ? trades[0].entry_time : null,
      last_trade_exit_at: trades.length ? trades[trades.length - 1].exit_time : null,
    },
    metrics: {
      total_trades: trades.length,
      wins: wins.length,
      losses: losses.length,
      breakeven: breakeven.length,
      net_pnl_after_charges: netPnl,
      gross_pnl: grossPnl,
      charges,
      gross_profit: grossProfit,
      gross_loss: grossLoss,
      profit_factor: profitFactor,
      win_rate_pct: winRatePct,
      avg_win: avgWin,
      avg_loss: avgLoss,
      max_drawdown: maxDrawdown,
      drawdown_pct_of_paper_capital: drawdownPctOfCapital,
      paper_capital: paperCapital,
      max_consecutive_losses: maxConsecutiveLosses,
      traded_days: tradedDays,
      losing_days: losingDays,
      losing_days_ratio_pct: losingDaysRatioPct,
    },
    market_conditions: conditions,
    shadow: {
      source: 'PAPER-only observational shadow momentum log (Guard A: 5% all entries, Guard D: 5% re-entry only)',
      guard_a: guardA,
      guard_d: guardD,
      guard_enabled_in_version: Boolean(guardConfig.enabled),
      guard_scope_in_version: guardScope,
      note: 'Shadow rows are PAPER only. Flagged cases without a completed PAPER trade are counted as unavailable, never as wins or losses.',
    },
    criteria: PROMOTION_CRITERIA,
    checks,
    failed_checks: failedChecks,
    limitations: [
      'Validation uses only PAPER decisions and completed PAPER trades tagged with this strategy version. LIVE data is excluded.',
      'Shadow false-block and missed-profit figures cover only PAPER shadow rows with a completed trade outcome. Observational data cannot measure counterfactual outcomes of entries the guard blocked.',
      'Past PAPER results do not guarantee future results. No statistical significance is claimed.',
    ],
  };
}

export async function validateStrategyVersion(versionId, actor = 'operator') {
  const id = Number(versionId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(422, 'Strategy version id is invalid.');
  await ensureStrategyState();
  const version = await one(`SELECT * FROM trading_strategy_versions WHERE id = $1`, [id]);
  if (!version) throw httpError(404, 'Strategy version not found.');
  verifyVersionIntegrity(version);
  const validation = await evaluateStrategyValidation(version);
  await query(
    `UPDATE trading_strategy_versions
        SET validation_status = $1, validation = $2::jsonb, validated_at = now(), validated_by = $3
      WHERE id = $4`,
    [validation.status, JSON.stringify(validation), actor, id],
  );
  await insertStrategyEvent({
    event_type: 'validation_run', version_id: id, actor,
    reason: validation.status === 'passed' ? 'Validation passed.' : 'Validation failed.',
    details: {
      version: version.version, status: validation.status,
      failed_checks: validation.failed_checks.map((c) => c.key),
      metrics: validation.metrics, paper_sessions: validation.window.paper_sessions,
    },
  });
  await audit(actor, 'validate_strategy_version', 'trading_strategy_versions', id, {
    version: version.version, status: validation.status, failed_checks: validation.failed_checks.map((c) => c.key),
  });
  return validation;
}

// Explicit, approved promotion. Validation is recomputed first; the version
// update and state switch run in one transaction. Any failure keeps the
// previous active version. LIVE orders and positions are never touched.
export async function promoteStrategyVersion(versionId, { actor = 'operator', approvalPhrase = '', reason = null } = {}) {
  const id = Number(versionId);
  if (!Number.isInteger(id) || id <= 0) throw httpError(422, 'Strategy version id is invalid.');
  await ensureStrategyState();
  const version = await one(`SELECT * FROM trading_strategy_versions WHERE id = $1`, [id]);
  if (!version) throw httpError(404, 'Strategy version not found.');
  verifyVersionIntegrity(version);
  if (version.status === 'active') throw httpError(409, `${version.version} is already the active strategy version.`);
  if (version.status === 'inactive') throw httpError(409, `${version.version} is an inactive rollback version. Use rollback to restore it.`);
  if (version.status === 'rejected') throw httpError(409, `${version.version} is rejected and cannot be promoted.`);
  const expectedPhrase = `PROMOTE ${version.version}`;
  if (String(approvalPhrase || '').trim().toUpperCase() !== expectedPhrase.toUpperCase()) {
    throw httpError(422, `Explicit approval is required. Type "${expectedPhrase}" in approval_phrase.`);
  }

  // Fresh validation from PAPER data, right before promotion.
  const validation = await evaluateStrategyValidation(version);
  await query(
    `UPDATE trading_strategy_versions
        SET validation_status = $1, validation = $2::jsonb, validated_at = now(), validated_by = $3
      WHERE id = $4`,
    [validation.status, JSON.stringify(validation), actor, id],
  );
  await insertStrategyEvent({
    event_type: 'validation_run', version_id: id, actor,
    reason: validation.status === 'passed' ? 'Validation passed before promotion.' : 'Validation failed before promotion.',
    details: { version: version.version, status: validation.status, failed_checks: validation.failed_checks.map((c) => c.key), metrics: validation.metrics },
  });
  if (validation.status !== 'passed') {
    const failed = validation.failed_checks.map((c) => `${c.key}: actual ${JSON.stringify(c.actual)}, required ${c.required}`);
    await insertStrategyEvent({
      event_type: 'promotion_refused', version_id: id, actor,
      reason: 'Validation failed.', details: { version: version.version, failed_checks: validation.failed_checks.map((c) => c.key), approval_phrase_verified: true },
    });
    await audit(actor, 'promote_strategy_refused', 'trading_strategy_versions', id, {
      version: version.version, failed_checks: validation.failed_checks.map((c) => c.key),
    });
    throw httpError(409, `Strategy ${version.version} cannot be promoted: validation failed. ${failed.join(' | ')}`, { validation });
  }

  let outcome;
  try {
    outcome = await transaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock($1)`, [MUTATION_LOCK]);
      const st = (await client.query(`SELECT * FROM trading_strategy_state WHERE id = 1 FOR UPDATE`)).rows[0];
      const current = (await client.query(`SELECT * FROM trading_strategy_versions WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!current) throw httpError(404, 'Strategy version not found.');
      verifyVersionIntegrity(current);
      if (current.status !== version.status || current.definition_hash !== version.definition_hash) {
        throw httpError(409, 'Strategy version changed during promotion. Nothing was deployed; retry.');
      }
      const previousActiveId = st.active_version_id == null ? null : Number(st.active_version_id);
      if (previousActiveId && previousActiveId !== id) {
        await client.query(
          `UPDATE trading_strategy_versions SET status = 'inactive' WHERE id = $1 AND status = 'active'`,
          [previousActiveId],
        );
      }
      const promoted = await client.query(
        `UPDATE trading_strategy_versions
            SET status = 'active', approved_by = $1, approved_at = now(), promoted_by = $1, promoted_at = now(),
                deployed_at = now(), rolled_back_from_version_id = NULL
          WHERE id = $2 RETURNING *`,
        [actor, id],
      );
      await client.query(
        `UPDATE trading_strategy_state
            SET active_version_id = $1,
                paper_version_id = CASE WHEN paper_version_id = $1 THEN NULL ELSE paper_version_id END,
                updated_by = $2, updated_at = now()
          WHERE id = 1`,
        [id, actor],
      );
      await insertStrategyEvent({
        event_type: 'promoted', version_id: id, from_version_id: previousActiveId, to_version_id: id, actor, reason,
        details: {
          version: current.version, name: current.name, definition_hash: current.definition_hash,
          definition: current.definition, approved_by: actor, approval_phrase: expectedPhrase,
          validation_checked_at: validation.evaluated_at,
          validation_metrics: validation.metrics,
          previous_active_version_id: previousActiveId,
          paper_version_id_cleared: Number(st.paper_version_id) === id,
          shared_by_modes: ['paper', 'live'],
        },
      }, client);
      return { promoted: promoted.rows[0], previousActiveId };
    });
  } catch (error) {
    await logEvent('error', 'strategy', `Strategy promotion failed for ${version.version}; previous active version retained.`, { error: error.message, version_id: id });
    throw error;
  }
  await audit(actor, 'promote_strategy_version', 'trading_strategy_versions', id, {
    version: version.version, from_version_id: outcome.previousActiveId, definition_hash: version.definition_hash, approval_phrase: expectedPhrase,
  });
  await logEvent('warn', 'strategy', `Strategy ${version.version} promoted to shared active version by ${actor}.`, {
    version_id: id, previous_active_version_id: outcome.previousActiveId, modes: ['paper', 'live'],
  });
  const view = await getStrategyStateView();
  return { ok: true, promoted: publicVersion(outcome.promoted), previous_active_version_id: outcome.previousActiveId, validation, ...view };
}

// Roll back to a preserved inactive version. Explicit approval phrase required.
// The current active version becomes the new inactive rollback version.
export async function rollbackStrategy({ targetVersionId = null, actor = 'operator', approvalPhrase = '', reason = null } = {}) {
  await ensureStrategyState();
  let target = null;
  if (targetVersionId != null) {
    const id = Number(targetVersionId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(422, 'Rollback target version id is invalid.');
    target = await one(`SELECT * FROM trading_strategy_versions WHERE id = $1`, [id]);
    if (!target) throw httpError(404, 'Rollback target version not found.');
  } else {
    target = await one(`SELECT * FROM trading_strategy_versions WHERE status = 'inactive' ORDER BY id DESC LIMIT 1`);
    if (!target) throw httpError(409, 'No inactive rollback version is available.');
  }
  verifyVersionIntegrity(target);
  if (target.status !== 'inactive') {
    throw httpError(409, `Only an inactive rollback version can be restored (${target.version} is ${target.status}).`);
  }
  const expectedPhrase = `ROLLBACK ${target.version}`;
  if (String(approvalPhrase || '').trim().toUpperCase() !== expectedPhrase.toUpperCase()) {
    throw httpError(422, `Explicit approval is required. Type "${expectedPhrase}" in approval_phrase.`);
  }
  let outcome;
  try {
    outcome = await transaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock($1)`, [MUTATION_LOCK]);
      const st = (await client.query(`SELECT * FROM trading_strategy_state WHERE id = 1 FOR UPDATE`)).rows[0];
      const activeId = Number(st.active_version_id);
      if (activeId === Number(target.id)) throw httpError(409, `${target.version} is already the active version.`);
      const currentActive = (await client.query(`SELECT * FROM trading_strategy_versions WHERE id = $1 FOR UPDATE`, [activeId])).rows[0];
      const targetRow = (await client.query(`SELECT * FROM trading_strategy_versions WHERE id = $1 FOR UPDATE`, [target.id])).rows[0];
      if (!targetRow || targetRow.status !== 'inactive') {
        throw httpError(409, `Rollback target ${target.version} is no longer available as an inactive version.`);
      }
      verifyVersionIntegrity(targetRow);
      await client.query(`UPDATE trading_strategy_versions SET status = 'inactive' WHERE id = $1 AND status = 'active'`, [activeId]);
      const restored = await client.query(
        `UPDATE trading_strategy_versions
            SET status = 'active', deployed_at = now(), promoted_by = $1, promoted_at = now(), rolled_back_from_version_id = $2
          WHERE id = $3 RETURNING *`,
        [actor, activeId, targetRow.id],
      );
      await client.query(
        `UPDATE trading_strategy_state SET active_version_id = $1, updated_by = $2, updated_at = now() WHERE id = 1`,
        [targetRow.id, actor],
      );
      await insertStrategyEvent({
        event_type: 'rolled_back', version_id: targetRow.id, from_version_id: activeId, to_version_id: targetRow.id, actor, reason,
        details: {
          restored_version: targetRow.version, restored_definition_hash: targetRow.definition_hash,
          previous_active_version_id: activeId, previous_active_version: currentActive?.version ?? null,
          paper_version_id_unchanged: st.paper_version_id == null ? null : Number(st.paper_version_id),
          positions_or_orders_changed: false,
        },
      }, client);
      return { restored: restored.rows[0], previousActiveId: activeId };
    });
  } catch (error) {
    await logEvent('error', 'strategy', `Strategy rollback to ${target.version} failed; current active version retained.`, { error: error.message });
    throw error;
  }
  await audit(actor, 'rollback_strategy_version', 'trading_strategy_versions', target.id, {
    restored_version: target.version, from_version_id: outcome.previousActiveId, approval_phrase: expectedPhrase,
  });
  await logEvent('warn', 'strategy', `Strategy rolled back to ${target.version} by ${actor}.`, {
    restored_version_id: Number(target.id), previous_active_version_id: outcome.previousActiveId,
  });
  const view = await getStrategyStateView();
  return { ok: true, rolled_back_to: publicVersion(outcome.restored), previous_active_version_id: outcome.previousActiveId, ...view };
}
