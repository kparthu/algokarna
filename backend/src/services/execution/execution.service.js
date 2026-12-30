import crypto from 'node:crypto';
import { config } from '../../config.js';
import { one, many, query, transaction } from '../../db.js';
import { todayIst } from '../../lib/time.js';
import { calculateOrderCharges } from '../../lib/charges.js';
import { computeIndicatorSet, atr } from '../../lib/indicators.js';
import {
  buildPositionPlan, computeRiskLimits, evaluateEntryGate, recordTradeClosed, recordTradeOpened, getRiskState,
  setEmergencyLock,
} from '../risk.service.js';
import { getLatestQuoteWithFreshness } from '../market/tick.service.js';
import { getStoredCandles } from '../market/candle.service.js';
import { getNiftySpotInstrument } from '../market/instrument.service.js';
import { analyzeUnderlying } from '../analysis/regime.service.js';
import { computeTrailingStop } from '../trailingStop.service.js';
import { evaluateExitIntelligence } from '../exitIntelligence.service.js';
import { ensureSession, getCredentialsDecrypted, brokerStatus } from '../broker/broker.service.js';
import * as angel from '../broker/angel.client.js';
import { logEvent, audit } from '../audit.service.js';
import { enqueueLocalNotification } from '../notification.service.js';

const TRADING_MODES = new Set(['paper', 'live']);

function explicitMode(value, label = 'mode') {
  const mode = String(value ?? '').trim().toLowerCase();
  if (!TRADING_MODES.has(mode)) {
    const error = new Error(`${label} must be paper or live.`);
    error.status = 422;
    throw error;
  }
  return mode;
}

export async function getMode() {
  const row = await one(`SELECT value FROM app_settings WHERE key = 'mode'`);
  const value = typeof row?.value === 'string' ? row.value.replace(/"/g, '') : config.tradingMode;
  return value === 'live' ? 'live' : 'paper';
}

export async function getLiveArmed() {
  const row = await one(`SELECT value FROM app_settings WHERE key = 'live_armed'`);
  return row?.value === true || row?.value === 'true';
}

export async function setLiveArmed(armed) {
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('live_armed', to_jsonb($1::boolean), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [Boolean(armed)],
  );
}

export async function setMode(mode, phrase, actor = 'operator') {
  const target = String(mode || '').toLowerCase();
  if (!['paper', 'live'].includes(target)) {
    const error = new Error('Mode must be paper or live.');
    error.status = 422;
    throw error;
  }
  if (target === 'paper') {
    const openLive = await many(`SELECT id FROM positions WHERE mode = 'live' AND status = 'OPEN' LIMIT 1`);
    if (openLive.length) {
      const error = new Error('Paper mode is waiting for live position to close.');
      error.status = 409;
      throw error;
    }
    await query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('mode', to_jsonb('paper'::text), now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    );
    await setLiveArmed(false);
    await audit(actor, 'set_mode', 'app_settings', 'mode', { mode: 'paper' });
    await logEvent('info', 'execution', 'Execution mode set to PAPER.');
    const { clearScannerSnapshot } = await import('../agent/agent.service.js');
    clearScannerSnapshot();
    return { ok: true, mode: 'paper', live_armed: false };
  }
  if (!config.liveTradingEnabled) {
    const error = new Error('Live trading is disabled by configuration (KARNA_LIVE_TRADING_ENABLED=false).');
    error.status = 403;
    throw error;
  }
  if (String(phrase || '').trim().toUpperCase() !== String(config.liveConfirmationPhrase || '').trim().toUpperCase()) {
    const error = new Error(`Confirmation phrase did not match. Type ${config.liveConfirmationPhrase}.`);
    error.status = 422;
    throw error;
  }
  const broker = await brokerStatus();
  if (broker.state !== 'connected') {
    const error = new Error('Live mode requires a connected Angel One session.');
    error.status = 409;
    throw error;
  }
  // Refresh the live configured capital from Angel One before arming.
  const { getLiveAccountSnapshot } = await import('../broker/broker.service.js');
  const liveAccount = await getLiveAccountSnapshot({ force: true });
  const liveCapital = Number(liveAccount?.configured ?? liveAccount?.available);
  if (!Number.isFinite(liveCapital) || liveCapital <= 0) {
    const error = new Error('Angel One did not return a usable live balance.');
    error.status = 409;
    throw error;
  }
  const { setLiveCapital } = await import('../risk.service.js');
  await setLiveCapital(liveCapital, actor);
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('mode', to_jsonb('live'::text), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
  );
  await setLiveArmed(true);
  await audit(actor, 'arm_live', 'app_settings', 'mode', { mode: 'live' });
  await logEvent('warn', 'execution', 'LIVE mode armed by operator.');
  const { clearScannerSnapshot } = await import('../agent/agent.service.js');
  clearScannerSnapshot();
  return { ok: true, mode: 'live', live_armed: true };
}

export async function applyStartupMode(actor = 'startup') {
  if (!config.startInLive) {
    try {
      const result = await setMode('paper', null, actor);
      await logEvent('info', 'execution', 'Startup mode set to PAPER by KARNA_START_IN_LIVE=false.').catch(() => {});
      return result;
    } catch (error) {
      const fallbackMode = await getMode().catch(() => 'unknown');
      await setLiveArmed(false).catch(() => {});
      await logEvent('error', 'execution', 'PAPER startup mode failed; live execution is not armed.', {
        error: error.message,
        mode: fallbackMode,
      }).catch(() => {});
      return { ok: false, mode: fallbackMode, live_armed: false, error: error.message };
    }
  }
  if (!config.liveTradingEnabled) {
    throw new Error('KARNA_START_IN_LIVE=true requires KARNA_LIVE_TRADING_ENABLED=true.');
  }
  try {
    const result = await setMode('live', config.liveConfirmationPhrase, actor);
    await logEvent('info', 'execution', 'Startup mode set to LIVE by KARNA_START_IN_LIVE=true.');
    return result;
  } catch (error) {
    let fallbackMode = 'paper';
    try {
      await setMode('paper', null, `${actor}_fallback`);
    } catch {
      fallbackMode = await getMode().catch(() => 'unknown');
      await setLiveArmed(false).catch(() => {});
    }
    await logEvent('error', 'execution', 'LIVE startup mode failed; live execution is not armed.', {
      error: error.message,
      mode: fallbackMode,
    }).catch(() => {});
    return { ok: false, mode: fallbackMode, live_armed: false, error: error.message };
  }
}

export async function getOpenPositions(mode) {
  const safeMode = explicitMode(mode, 'position mode');
  const rows = await many(
    `SELECT * FROM positions WHERE mode = $1 AND status = 'OPEN' ORDER BY opened_at DESC`,
    [safeMode],
  );
  return rows.map((row) => {
    const entry = Number(row.entry_price);
    const current = row.current_price == null ? entry : Number(row.current_price);
    const initialStop = row.initial_stop_loss == null ? Number(row.stop_loss ?? 0) : Number(row.initial_stop_loss);
    const trail = row.trailing_stop == null ? null : Number(row.trailing_stop);
    return {
      ...row,
      entry_price: entry,
      current_price: current,
      stop_loss: row.stop_loss == null ? null : Number(row.stop_loss),
      initial_stop_loss: initialStop || null,
      target: row.target == null ? null : Number(row.target),
      trailing_stop: trail,
      trailing_mode: row.trailing_mode ?? null,
      trail_activation: row.trail_activation == null ? null : Number(row.trail_activation),
      effective_stop: Math.max(initialStop || 0, trail ?? 0) || null,
      unrealised_pnl: Math.round((current - entry) * Number(row.quantity) * 100) / 100,
    };
  });
}

export async function getRecentDecisions(limit = 25, mode) {
  const safeMode = explicitMode(mode, 'decision mode');
  return many(
    `SELECT id, ts, decision, option_type, instrument_token, symbol, expiry, strike, entry_price, stop_loss, target,
            quantity, lots, max_risk, estimated_charges, confidence, status, mode, reasons, invalidations
       FROM trade_decisions WHERE mode = $2 ORDER BY ts DESC LIMIT $1`,
    [limit, safeMode],
  );
}

import { resolvePositionExitLimits } from '../strategy/strategyVersion.service.js';

export async function placePaperEntry({ decision, contract, entryPrice, plan, reason, mode = 'paper', now = new Date(), strategyVersionId = null, strategyExitConfig = null }) {
  if (mode !== 'paper') throw Object.assign(new Error('Paper entry requires paper mode.'), { status: 422 });
  if (decision?.mode !== 'paper') {
    throw Object.assign(new Error('Decision does not belong to the paper environment.'), { status: 409, code: 'MODE_MISMATCH' });
  }
  const day = todayIst(now);
  // Duplicate-open check runs before the daily-cap gate so a second attempt on an
  // already-open position is always reported as a duplicate.
  const openExisting = await many(`SELECT id FROM positions WHERE mode = $1 AND status = 'OPEN' LIMIT 1`, [mode]);
  if (openExisting.length) {
    throw Object.assign(new Error('A paper position is already open; duplicate entry blocked.'), { status: 409 });
  }
  // Last line of defence: the authoritative risk engine runs again at execution time.
  const gate = await evaluateEntryGate({ mode, now });
  if (!gate.allowed) {
    throw Object.assign(new Error(`Entry blocked by risk engine: ${gate.reasons.join(' ')}`), { status: 409 });
  }
  const clientOrderId = `paper-${decision.id}-${crypto.randomUUID().slice(0, 8)}`;
  const quantity = plan.quantity;
  const entryCharges = calculateOrderCharges({ premium: entryPrice, quantity, side: 'BUY' });

  const result = await transaction(async (client) => {
    const existingOpen = await client.query(`SELECT id FROM positions WHERE mode = 'paper' AND status = 'OPEN' FOR UPDATE`);
    if (existingOpen.rowCount > 0) {
      throw Object.assign(new Error('A paper position is already open; duplicate entry blocked.'), { status: 409 });
    }
    const duplicate = await client.query(`SELECT id FROM orders WHERE client_order_id = $1`, [clientOrderId]);
    if (duplicate.rowCount > 0) {
      throw Object.assign(new Error('Duplicate order submission blocked.'), { status: 409 });
    }
    const orderRes = await client.query(
      `INSERT INTO orders (decision_id, mode, client_order_id, instrument_token, symbol, option_type, side, order_type,
                           quantity, lot_size, filled_price, status, charges, request, response, placed_at, filled_at)
       VALUES ($1,'paper',$2,$3,$4,$5,'BUY','MARKET',$6,$7,$8,'COMPLETE',$9,$10,$11,$12,$12) RETURNING *`,
      [
        decision.id, clientOrderId, contract.instrument_token, contract.symbol, contract.option_type,
        quantity, plan.lot_size, entryPrice, entryCharges.total,
        JSON.stringify({ mode: 'paper', requested_price: entryPrice, reason, charge_breakdown: entryCharges }),
        JSON.stringify({ simulated: true, verified: true }),
        now.toISOString(),
      ],
    );
    const order = orderRes.rows[0];
    const posRes = await client.query(
      `INSERT INTO positions (decision_id, mode, instrument_token, symbol, option_type, expiry, strike, lot_size,
                              quantity, entry_price, current_price, stop_loss, target, trailing_stop, trail_activation,
                              highest_price, status, charges, entry_reason, opened_at, trailing_mode, initial_stop_loss, entry_charges,
                              strategy_version_id, exit_config)
       VALUES ($1,'paper',$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,NULL,$12,$9,'OPEN',$13,$14,$15,$16,$10,$13,$17,$18::jsonb) RETURNING *`,
      [
        decision.id, contract.instrument_token, contract.symbol, contract.option_type, contract.expiry,
        contract.strike, plan.lot_size, quantity, entryPrice, plan.stop_loss, plan.target,
        plan.trail_activation, entryCharges.total, reason, now.toISOString(),
        plan.trailing_mode ?? 'fixed_pct',
        strategyVersionId, strategyExitConfig ? JSON.stringify(strategyExitConfig) : null,
      ],
    );
    const position = posRes.rows[0];
    await client.query(
      `INSERT INTO trade_executions (order_id, position_id, mode, execution_type, price, quantity, charges, executed_at)
       VALUES ($1,$2,'paper','ENTRY',$3,$4,$5,$6)`,
      [order.id, position.id, entryPrice, quantity, entryCharges.total, now.toISOString()],
    );
    await client.query(
      `UPDATE trade_decisions SET status = 'executed', entry_price = $1, quantity = $2, lots = $3, stop_loss = $4,
         target = $5, max_risk = $6, estimated_charges = $7, strategy_version_id = COALESCE(strategy_version_id, $9) WHERE id = $8`,
      [entryPrice, quantity, plan.lots, plan.stop_loss, plan.target, plan.max_risk, plan.estimated_charges, decision.id, strategyVersionId],
    );
    return { order, position };
  });
  await recordTradeOpened({ day, mode });
  await logEvent('info', 'execution', `PAPER BUY ${contract.symbol} x${quantity} at ₹${entryPrice}.`, null, 'paper');
  await audit('agent', 'paper_entry', 'positions', result.position.id, { symbol: contract.symbol, quantity, entryPrice }, 'paper');
  await enqueueLocalNotification({
    level: 'info',
    category: 'entry',
    mode: 'paper',
    title: `PAPER ENTRY · ${contract.symbol}`,
    body: `BUY ${quantity} at ₹${entryPrice} · stop ₹${plan.stop_loss ?? '—'} · target ₹${plan.target ?? '—'}`,
    entityId: result.position.id,
  });
  return result;
}

export async function closePosition(positionId, { exitPrice = null, decisionPrice = null, reason = 'MANUAL_EXIT', mode = null, existingOrderId = null } = {}) {
  const position = await one(`SELECT * FROM positions WHERE id = $1 AND status = 'OPEN'`, [positionId]);
  if (!position) {
    const error = new Error('Open position not found.');
    error.status = 404;
    throw error;
  }
  const positionMode = explicitMode(position.mode, 'position mode');
  const targetMode = mode == null ? positionMode : explicitMode(mode, 'mode');
  if (targetMode !== positionMode) {
    const error = new Error(`Position #${positionId} belongs to ${positionMode.toUpperCase()} mode and cannot be closed as ${targetMode.toUpperCase()}.`);
    error.status = 409;
    error.code = 'MODE_MISMATCH';
    throw error;
  }
  let price = exitPrice;
  if (price == null) {
    const { quote, freshness } = getLatestQuoteWithFreshness(position.instrument_token);
    if (!quote || freshness.status === 'MISSING') {
      const error = new Error('No live quote available to close the position.');
      error.status = 409;
      throw error;
    }
    price = quote.bid ?? quote.ltp;
  }
  const entryPrice = Number(position.entry_price);
  const quantity = Number(position.quantity);
  const storedEntryCharge = position.entry_charges != null ? Number(position.entry_charges) : null;
  const entryCharges = storedEntryCharge != null && storedEntryCharge > 0
    ? { total: storedEntryCharge, components: [], version: 'stored' }
    : (position.charges != null && Number(position.charges) > 0
      ? { total: Number(position.charges), components: [], version: 'stored' }
      : calculateOrderCharges({ premium: entryPrice, quantity, side: 'BUY' }));
  const exitCharges = calculateOrderCharges({ premium: price, quantity, side: 'SELL' });
  const gross = Math.round((price - entryPrice) * quantity * 100) / 100;
  const net = Math.round((gross - entryCharges.total - exitCharges.total) * 100) / 100;
  const exitDecision = decisionPrice == null ? null : Number(decisionPrice);
  const exitDecisionValid = exitDecision != null && Number.isFinite(exitDecision) ? exitDecision : null;
  const exitSlippage = exitDecisionValid == null ? null : Math.round((Number(price) - exitDecisionValid) * 100) / 100;
  const outcome = net > 0 ? 'win' : net < 0 ? 'loss' : 'breakeven';
  const now = new Date();

  const closed = await transaction(async (client) => {
    const update = await client.query(
      `UPDATE positions SET status = 'CLOSED', exit_price = $1, current_price = $1, gross_pnl = $2,
         charges = $3, net_pnl = $4, exit_reason = $5, closed_at = $6
       WHERE id = $7 AND status = 'OPEN' AND mode = $8 RETURNING *`,
      [price, gross, entryCharges.total + exitCharges.total, net, reason, now.toISOString(), positionId, targetMode],
    );
    if (!update.rowCount) throw Object.assign(new Error('Position was already closed.'), { status: 409 });
    const updated = update.rows[0];
    let orderId = existingOrderId;
    if (existingOrderId != null) {
      const updatedOrder = await client.query(
        `UPDATE orders SET filled_price = $1, status = 'COMPLETE', charges = $2, updated_at = now(), filled_at = $3
          WHERE id = $4 AND mode = $5 RETURNING id`,
        [price, exitCharges.total, now.toISOString(), existingOrderId, targetMode],
      );
      if (!updatedOrder.rowCount) orderId = null;
    }
    if (orderId == null) {
      const orderRes = await client.query(
        `INSERT INTO orders (decision_id, mode, client_order_id, instrument_token, symbol, option_type, side, order_type,
                             quantity, lot_size, filled_price, status, charges, request, response, placed_at, filled_at)
         VALUES ($1,$2,$3,$4,$5,$6,'SELL','MARKET',$7,$8,$9,'COMPLETE',$10,$11,$12,$13,$13) RETURNING *`,
        [
          position.decision_id, targetMode, `${targetMode}-exit-${position.id}-${crypto.randomUUID().slice(0, 8)}`,
          position.instrument_token, position.symbol, position.option_type, quantity, position.lot_size,
          price, exitCharges.total, JSON.stringify({ reason, charge_breakdown: exitCharges }), JSON.stringify({ verified: true, simulated: targetMode === 'paper' }),
          now.toISOString(),
        ],
      );
      orderId = orderRes.rows[0].id;
    }
    await client.query(
      `INSERT INTO trade_executions (order_id, position_id, mode, execution_type, price, quantity, charges, executed_at)
       VALUES ($1,$2,$3,'EXIT',$4,$5,$6,$7)`,
      [orderId, position.id, positionMode, price, quantity, exitCharges.total, now.toISOString()],
    );
    await client.query(
      `INSERT INTO trade_journal (ts, mode, position_id, decision_id, symbol, option_type, quantity, entry_price, exit_price,
                                  high, gross_pnl, charges, net_pnl, outcome, entry_reason, exit_reason, entry_time, exit_time, features)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [
        now.toISOString(), positionMode, position.id, position.decision_id, position.symbol, position.option_type,
        quantity, entryPrice, price, position.highest_price == null ? null : Number(position.highest_price),
        gross, entryCharges.total + exitCharges.total, net, outcome, position.entry_reason, reason,
        position.opened_at, now.toISOString(),
        JSON.stringify({
          stop_loss: position.stop_loss, target: position.target, trail_activation: position.trail_activation,
          expiry: position.expiry, strike: position.strike, lot_size: position.lot_size,
          exit_decision_price: exitDecisionValid, exit_slippage: exitSlippage,
        }),
      ],
    );
    await client.query(`UPDATE trade_decisions SET status = 'closed' WHERE id = $1 AND mode = $2`, [position.decision_id, positionMode]);
    return updated;
  });

  await recordTradeClosed({
    day: todayIst(now), mode: positionMode, netPnl: net, grossPnl: gross,
    charges: entryCharges.total + exitCharges.total, tradeId: position.id, exitReason: reason,
  });
  await logEvent('info', 'execution', `${positionMode.toUpperCase()} SELL ${position.symbol} x${quantity} at ₹${price} (${reason}); net ${net}.`, null, positionMode);
  await audit('agent', 'exit_position', 'positions', positionId, { price, reason, net }, positionMode);
  await enqueueLocalNotification({
    level: net >= 0 ? 'info' : 'warning',
    category: 'exit',
    mode: positionMode,
    title: `${targetMode === 'live' ? 'LIVE' : 'PAPER'} EXIT · ${position.symbol}`,
    body: `SELL ${quantity} at ₹${price} · ${reason} · net ${net >= 0 ? '+' : ''}₹${net}`,
    entityId: positionId,
  });
  return {
    ...closed,
    exit_price: price,
    exit_decision_price: exitDecisionValid,
    exit_slippage: exitSlippage,
    gross_pnl: gross,
    net_pnl: net,
    outcome,
    charges_total: entryCharges.total + exitCharges.total,
    entry_charges: entryCharges,
    exit_charges: exitCharges,
  };
}

// Apply the dynamic trailing-stop engine and persist every stop change.
// Returns the current trailing stop. Never moves the stop backwards, never
// lowers it below the initial stop and never writes the same stop twice.
export async function applyTrailingStop({ position, price, limits, atrValue = null }) {
  const positionMode = explicitMode(position.mode, 'position mode');
  const highest = Math.max(Number(position.highest_price ?? position.entry_price), Number(price));
  const currentStop = position.trailing_stop == null ? null : Number(position.trailing_stop);
  const initialStop = Number(position.initial_stop_loss ?? position.stop_loss);
  const engineMode = position.trailing_mode || limits.trailing_mode || 'fixed_pct';
  const result = computeTrailingStop({
    mode: engineMode,
    entry: Number(position.entry_price),
    initialStop,
    highest,
    currentStop,
    activationPrice: position.trail_activation == null ? null : Number(position.trail_activation),
    trailActivationPct: limits.trail_activation_pct,
    breakevenActivationPct: limits.breakeven_activation_pct ?? null,
    breakevenPrice: Number(position.entry_price),
    trailingStopPct: limits.trailing_stop_pct,
    atr: atrValue,
    atrMultiplier: limits.trailing_vol_multiplier,
  });
  let stop = currentStop;
  if (result.changed && result.stop != null && (currentStop == null || result.stop > currentStop)) {
    stop = result.stop;
    await query(`UPDATE positions SET trailing_stop = $1 WHERE id = $2 AND mode = $3`, [stop, position.id, positionMode]);
    const inserted = await query(
      `INSERT INTO stop_modifications (position_id, mode, old_stop, new_stop, highest_price, engine, reason, metrics)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
       ON CONFLICT (position_id, new_stop) DO NOTHING RETURNING id`,
      [
        position.id, positionMode, currentStop, stop, highest, engineMode, result.reason,
        JSON.stringify({ atr: atrValue, trailing_stop_pct: limits.trailing_stop_pct, atr_multiplier: limits.trailing_vol_multiplier }),
      ],
    );
    if (inserted.rowCount) {
      await audit('agent', 'stop_modification', 'positions', position.id, { old_stop: currentStop, new_stop: stop, engine: engineMode, reason: result.reason }, positionMode);
      await logEvent('info', 'execution', `Stop moved for ${position.symbol}: ${currentStop ?? 'none'} -> ${stop} (${engineMode}).`, null, positionMode);
    }
  }
  return { stop, highest, result };
}

// Check open positions against live quotes. Hard risk exits (stop-loss/trailing)
// always run first; analytical exit intelligence runs after them.
export async function monitorPositions(now = new Date()) {
  for (const mode of ['paper', 'live']) {
    const limits = await computeRiskLimits(mode);
    const open = await many(`SELECT * FROM positions WHERE mode = $1 AND status = 'OPEN'`, [mode]);
    if (!open.length) continue;
    let niftyAnalysis = null;
    try {
      const spotInstrument = await getNiftySpotInstrument();
      const niftyCandles = await getStoredCandles(spotInstrument.instrument_token, config.candleInterval, 200);
      if (niftyCandles.length) {
        niftyAnalysis = analyzeUnderlying(niftyCandles, { requiredLookback: config.niftyCandleLookback, now });
      }
    } catch (error) {
      await logEvent('warn', 'execution', 'Exit intelligence could not load NIFTY candles.', { error: error.message });
    }
    for (const position of open) {
      // Existing positions keep the exit configuration recorded at entry. A
      // later promotion or rollback never rewrites an open position's exits.
      const positionLimits = resolvePositionExitLimits(position, limits);
      const { quote, freshness } = getLatestQuoteWithFreshness(position.instrument_token, now);
      if (!quote || freshness.status === 'MISSING') continue;
      // Stale quotes never trigger an exit or a stop change.
      if (!['FRESH', 'DELAYED'].includes(freshness.status)) {
        await logEvent('warn', 'execution', `Skipped ${position.symbol}: quote is ${freshness.status.toLowerCase()}.`, { position_id: position.id });
        continue;
      }
      // Shared exit-decision price for both modes: last traded price. Execution
      // price is handled separately (bid for paper, broker fill for live).
      const decisionPrice = quote.ltp ?? quote.bid ?? null;
      const executionPrice = mode === 'live' ? (quote.ltp ?? null) : (quote.bid ?? quote.ltp ?? null);
      if (decisionPrice == null) continue;
      let optionIndicators = null;
      let atrPrev = null;
      let lastCandleClose = null;
      try {
        const candles = await getStoredCandles(position.instrument_token, config.candleInterval, 80);
        if (candles.length) {
          optionIndicators = computeIndicatorSet(candles);
          lastCandleClose = candles[candles.length - 1].close == null ? null : Number(candles[candles.length - 1].close);
          const prevAtrSeries = atr(candles.slice(0, -1), 14);
          atrPrev = prevAtrSeries[prevAtrSeries.length - 1] ?? null;
        }
      } catch {
        optionIndicators = null;
      }
      const { stop: trailingStop } = await applyTrailingStop({
        position, price: decisionPrice, limits: positionLimits, atrValue: optionIndicators?.atr14 ?? null,
      });
      const highest = Math.max(Number(position.highest_price ?? position.entry_price), Number(decisionPrice));
      await query(
        `UPDATE positions SET current_price = $1, highest_price = $2 WHERE id = $3 AND mode = $4`,
        [decisionPrice, highest, position.id, mode],
      );
      const decision = evaluateExitIntelligence({
        position,
        price: decisionPrice,
        highest,
        trailingStop,
        now,
        limits: positionLimits,
        context: {
          niftyAnalysis,
          optionIndicators,
          atrPrev,
          lastCandleClose,
          premiumMomentum: optionIndicators?.premium_momentum_5_pct ?? null,
        },
      });
      if (decision.action !== 'EXIT') continue;
      await logEvent('info', 'execution', `Exit signal for ${position.symbol}: ${decision.reason}.`, { priority: decision.priority, reasons: decision.reasons }, mode);
      if (mode === 'paper') {
        await closePosition(position.id, { exitPrice: executionPrice, decisionPrice, reason: decision.reason, mode: 'paper' });
      } else if (await getLiveArmed()) {
        await placeLiveExit(position, decision.reason, { decisionPrice }).catch((error) => logEvent('error', 'execution', 'Live exit failed.', { error: error.message }, 'live'));
      }
    }
  }
}

export function mapBrokerOrderStatus(status) {
  const normalized = String(status || '').toLowerCase();
  if (normalized === 'complete') return 'COMPLETE';
  if (normalized === 'rejected') return 'REJECTED';
  return 'OPEN';
}

export async function placeLiveEntry({ decision, contract, quantity, entryPrice, plan, strategyVersionId = null, strategyExitConfig = null }) {
  if (decision?.mode !== 'live') {
    throw Object.assign(new Error('Decision does not belong to the live environment.'), { status: 409, code: 'MODE_MISMATCH' });
  }
  if (!config.liveTradingEnabled) throw Object.assign(new Error('Live trading is disabled by configuration.'), { status: 403 });
  if (!(await getLiveArmed())) throw Object.assign(new Error('Live execution is not armed.'), { status: 403 });
  const session = await ensureSession();
  const cred = await getCredentialsDecrypted();
  if (!session || !cred) throw Object.assign(new Error('No verified Angel One session.'), { status: 409 });
  const clientOrderId = `karna-${decision.id}-${crypto.randomUUID().slice(0, 8)}`;
  const orderPayload = {
    variety: 'NORMAL',
    tradingsymbol: contract.symbol,
    symboltoken: String(contract.instrument_token),
    transactiontype: 'BUY',
    exchange: 'NSE',
    ordertype: 'MARKET',
    producttype: 'INTRADAY',
    duration: 'DAY',
    price: 0,
    squareoff: 0,
    stoploss: 0,
    trailingStopLoss: 0,
    quantity,
    orderid: clientOrderId,
  };
  // Duplicate-order guard: never submit a second live order for one decision.
  // An existing order must be verified against the broker order book first.
  const existing = await many(
    `SELECT id, broker_order_id, status FROM orders
      WHERE decision_id = $1 AND mode = 'live' AND side = 'BUY' AND status NOT IN ('REJECTED')
      ORDER BY id DESC LIMIT 1`,
    [decision.id],
  );
  if (existing.length) {
    const row = existing[0];
    let verifiedStatus = row.status;
    if (row.broker_order_id) {
      try {
        const book = await angel.getOrderBook({ apiKey: cred.api_key, jwt: session.jwt, clientId: cred.client_id });
        const match = book.find((item) => String(item.orderid) === String(row.broker_order_id));
        if (match) verifiedStatus = mapBrokerOrderStatus(match.status);
      } catch (error) {
        await logEvent('warn', 'execution', 'Duplicate check could not verify existing order status.', { error: error.message });
      }
    }
    await logEvent('warn', 'execution', 'Duplicate live order blocked; existing order retained.', { order_id: row.id, status: verifiedStatus });
    return { ok: false, order_id: row.broker_order_id, status: 'DUPLICATE_BLOCKED', existing_status: verifiedStatus, error: 'An order for this decision already exists; verify it with the broker instead of retrying.' };
  }
  const result = await angel.placeOrder({ apiKey: cred.api_key, jwt: session.jwt, clientId: cred.client_id, order: orderPayload });
  const brokerOrderId = result?.data?.orderid ?? null;
  await query(
    `INSERT INTO orders (decision_id, mode, client_order_id, broker_order_id, instrument_token, symbol, option_type, side,
                         order_type, quantity, lot_size, status, request, response)
     VALUES ($1,'live',$2,$3,$4,$5,$6,'BUY','MARKET',$7,$8,$9,$10,$11)`,
    [
      decision.id, clientOrderId, brokerOrderId, contract.instrument_token, contract.symbol, contract.option_type,
      quantity, plan.lot_size, brokerOrderId ? 'SUBMITTED' : 'SUBMISSION_UNVERIFIED',
      JSON.stringify(orderPayload), JSON.stringify(result ?? null),
    ],
  );
  // Verify with the broker order book. Never assume an order succeeded.
  if (brokerOrderId) {
    try {
      const book = await angel.getOrderBook({ apiKey: cred.api_key, jwt: session.jwt, clientId: cred.client_id });
      const match = book.find((row) => String(row.orderid) === String(brokerOrderId));
      if (match) {
        const status = String(match.status || '').toUpperCase();
        const avgPrice = Number(match.averageprice || match.price || 0) || null;
        const mapped = mapBrokerOrderStatus(status);
        const filledQty = Number(match.filledshares ?? 0) || (mapped === 'COMPLETE' ? quantity : 0);
        const isPartial = mapped !== 'COMPLETE' && filledQty > 0 && filledQty < quantity;
        await query(
          `UPDATE orders SET status = $1, filled_price = $2, rejection_reason = $3, updated_at = now(), filled_at = CASE WHEN $1 = 'COMPLETE' THEN now() ELSE filled_at END
           WHERE broker_order_id = $4 AND mode = 'live'`,
          [isPartial ? 'PARTIAL' : mapped, avgPrice, match.text ?? null, brokerOrderId],
        );
        if (isPartial) {
          // Partial fill: report it explicitly. Never retry automatically and never
          // create a full-size position from an unverified remainder.
          await logEvent('warn', 'execution', `Partial fill on ${contract.symbol}: ${filledQty}/${quantity} at ₹${avgPrice}.`, { brokerOrderId });
          return { ok: false, order_id: brokerOrderId, status: 'PARTIAL_FILL', filled_quantity: filledQty, requested_quantity: quantity, average_price: avgPrice };
        }
        if (mapped === 'COMPLETE' && avgPrice) {
          const pos = await query(
            `INSERT INTO positions (decision_id, mode, instrument_token, symbol, option_type, expiry, strike, lot_size, quantity,
                                    entry_price, current_price, stop_loss, target, trail_activation, trailing_mode, initial_stop_loss,
                                    highest_price, status, entry_reason, strategy_version_id, exit_config)
             VALUES ($1,'live',$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13,$10,$9,'OPEN','Live broker fill verified',$14,$15::jsonb) RETURNING *`,
            [decision.id, contract.instrument_token, contract.symbol, contract.option_type, contract.expiry, contract.strike,
              plan.lot_size, filledQty || quantity, avgPrice, plan.stop_loss, plan.target, plan.trail_activation, plan.trailing_mode ?? 'fixed_pct',
              strategyVersionId, strategyExitConfig ? JSON.stringify(strategyExitConfig) : null],
          );
          await query(`UPDATE trade_decisions SET status = 'executed', entry_price = $1, quantity = $2, strategy_version_id = COALESCE(strategy_version_id, $4) WHERE id = $3`, [avgPrice, filledQty || quantity, decision.id, strategyVersionId]);
          await enqueueLocalNotification({
            level: 'info',
            category: 'entry',
            mode: 'live',
            title: `LIVE ENTRY · ${contract.symbol}`,
            body: `BUY ${filledQty || quantity} at ₹${avgPrice} · account balance will be updated after broker reconciliation`,
            entityId: pos.rows[0]?.id ?? null,
          });
          return { ok: true, order_id: brokerOrderId, position: pos.rows[0], status: mapped };
        }
      }
    } catch (error) {
      await logEvent('error', 'execution', 'Live order verification failed.', { error: error.message, brokerOrderId });
      return { ok: false, order_id: brokerOrderId, status: 'VERIFICATION_FAILED', error: error.message };
    }
  }
  return { ok: false, order_id: brokerOrderId, status: 'SUBMITTED_UNVERIFIED' };
}

export async function placeLiveExit(position, reason, options = {}) {
  if (position?.mode !== 'live') {
    throw Object.assign(new Error('Live exit requires a live position.'), { status: 409, code: 'MODE_MISMATCH' });
  }
  const { decisionPrice = null, broker = null, session: providedSession = null, cred: providedCred = null } = options || {};
  const client = broker ?? angel;
  const session = providedSession ?? await ensureSession();
  const cred = providedCred ?? await getCredentialsDecrypted();
  if (!session || !cred) throw new Error('No verified Angel One session.');

  // Duplicate guard: if this position already has a SELL order, reconcile it
  // instead of submitting a second exit order.
  const existing = await many(
    `SELECT id, broker_order_id, status FROM orders
      WHERE decision_id = $1 AND mode = 'live' AND side = 'SELL' AND status NOT IN ('REJECTED')
      ORDER BY id DESC LIMIT 1`,
    [position.decision_id],
  );
  let orderRowId = existing[0]?.id ?? null;
  let brokerOrderId = existing[0]?.broker_order_id ?? null;

  if (orderRowId == null) {
    const payload = {
      variety: 'NORMAL',
      tradingsymbol: position.symbol,
      symboltoken: String(position.instrument_token),
      transactiontype: 'SELL',
      exchange: 'NSE',
      ordertype: 'MARKET',
      producttype: 'INTRADAY',
      duration: 'DAY',
      price: 0,
      squareoff: 0,
      stoploss: 0,
      trailingStopLoss: 0,
      quantity: Number(position.quantity),
    };
    const result = await client.placeOrder({ apiKey: cred.api_key, jwt: session.jwt, clientId: cred.client_id, order: payload });
    brokerOrderId = result?.data?.orderid ?? null;
    const inserted = await query(
      `INSERT INTO orders (decision_id, mode, client_order_id, broker_order_id, instrument_token, symbol, option_type, side, order_type, quantity, status, request, response)
       VALUES ($1,'live',$2,$3,$4,$5,$6,'SELL','MARKET',$7,$8,$9,$10) RETURNING id`,
      [position.decision_id, `karna-exit-${position.id}-${crypto.randomUUID().slice(0, 8)}`, brokerOrderId,
        position.instrument_token, position.symbol, position.option_type, position.quantity,
        brokerOrderId ? 'SUBMITTED' : 'SUBMISSION_UNVERIFIED', JSON.stringify(payload), JSON.stringify(result ?? null)],
    );
    orderRowId = inserted.rows[0]?.id ?? null;
    await logEvent('warn', 'execution', `Live SELL submitted for ${position.symbol}: ${reason}.`, { brokerOrderId }, 'live');
  }

  if (!brokerOrderId) return { ok: false, order_id: null, status: 'SUBMISSION_UNVERIFIED', reason };

  // Verify the broker fill. Only a verified COMPLETE fill closes the position,
  // and the recorded exit price is the actual broker average fill price.
  try {
    const book = await client.getOrderBook({ apiKey: cred.api_key, jwt: session.jwt, clientId: cred.client_id });
    const match = book.find((row) => String(row.orderid) === String(brokerOrderId));
    if (!match) return { ok: false, order_id: brokerOrderId, status: 'SUBMITTED_UNVERIFIED', reason };
    const status = mapBrokerOrderStatus(match.status);
    const avgPrice = Number(match.averageprice || match.price || 0) || null;
    if (orderRowId != null) {
      await query(
        `UPDATE orders SET status = $1, filled_price = $2, rejection_reason = $3, updated_at = now(),
           filled_at = CASE WHEN $1 = 'COMPLETE' THEN now() ELSE filled_at END
         WHERE id = $4 AND mode = 'live'`,
        [status, avgPrice, match.text ?? null, orderRowId],
      );
    }
    if (status === 'COMPLETE' && avgPrice) {
      await closePosition(position.id, { exitPrice: avgPrice, decisionPrice, reason, mode: 'live', existingOrderId: orderRowId });
      await enqueueLocalNotification({
        level: 'warning',
        category: 'exit',
        mode: 'live',
        title: `LIVE EXIT · ${position.symbol}`,
        body: `SELL ${position.quantity} filled at ₹${avgPrice} · ${reason}`,
        entityId: position.id,
      });
      return { ok: true, order_id: brokerOrderId, status, price: avgPrice, reason };
    }
    if (status === 'REJECTED') {
      await logEvent('error', 'execution', `Live SELL rejected for ${position.symbol}: ${reason}.`, { brokerOrderId, text: match.text ?? null }, 'live');
      return { ok: false, order_id: brokerOrderId, status, reason };
    }
    return { ok: false, order_id: brokerOrderId, status, pending: true, reason };
  } catch (error) {
    await logEvent('error', 'execution', 'Live exit verification failed.', { error: error.message, brokerOrderId }, 'live');
    return { ok: false, order_id: brokerOrderId, status: 'VERIFICATION_FAILED', error: error.message, reason };
  }
}

export async function reconcilePositions() {
  // On restart: paper positions are managed from the persistent ledger; live
  // positions are compared with the broker position book when connected.
  const broker = await brokerStatus();
  const openPaper = await getOpenPositions('paper');
  const openLiveRows = await many(`SELECT * FROM positions WHERE mode = 'live' AND status = 'OPEN'`);
  let brokerCheck = { checked: false, mismatches: [] };
  if (broker.state === 'connected') {
    try {
      const session = await ensureSession();
      const cred = await getCredentialsDecrypted();
      if (session && cred) {
        const brokerPositions = await angel.getPositions({ apiKey: cred.api_key, jwt: session.jwt, clientId: cred.client_id });
        const liveBroker = brokerPositions.filter((p) => Number(p.netqty ?? 0) !== 0);
        const pgQty = new Map(openLiveRows.map((p) => [p.symbol, Number(p.quantity)]));
        const brokerQty = new Map(liveBroker.map((p) => [p.tradingsymbol, Math.abs(Number(p.netqty || 0))]));
        const mismatches = [];
        for (const [symbol, qty] of pgQty) {
          if ((brokerQty.get(symbol) ?? 0) !== qty) mismatches.push({ symbol, pg_qty: qty, broker_qty: brokerQty.get(symbol) ?? 0 });
        }
        for (const [symbol, qty] of brokerQty) {
          if (!pgQty.has(symbol)) mismatches.push({ symbol, pg_qty: 0, broker_qty: qty });
        }
        brokerCheck = { checked: true, mismatches };
        if (mismatches.length) {
          const reason = `Broker/PostgreSQL position mismatch: ${mismatches.map((m) => `${m.symbol} (PG ${m.pg_qty} vs broker ${m.broker_qty})`).join(', ')}.`;
          await setEmergencyLock(true, reason, 'reconciler');
          await logEvent('error', 'execution', 'Position reconciliation mismatch; emergency risk lock engaged.', { mismatches });
        }
      }
    } catch (error) {
      brokerCheck = { checked: false, mismatches: [], error: error.message };
      await logEvent('warn', 'execution', 'Broker position reconciliation failed.', { error: error.message });
    }
  }
  return {
    open_paper: openPaper.length,
    open_live: openLiveRows.length,
    broker_connected: broker.state === 'connected',
    broker_check: brokerCheck,
    note: 'Paper positions reconcile from the persistent ledger. Live positions are compared with the broker position book when connected; a mismatch engages the persistent emergency risk lock.',
  };
}

export async function placePaperOrderManual(body) {
  // Manual entry is deliberately not available; only the deterministic agent may open positions.
  const error = new Error('Manual entry is disabled. The deterministic agent manages entries; only emergency exits are allowed.');
  error.status = 403;
  throw error;
}

export { buildPositionPlan, computeRiskLimits, evaluateEntryGate, getRiskState };
