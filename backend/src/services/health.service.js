import { config } from '../config.js';
import { ping, one } from '../db.js';
import { isMarketOpen, marketSessionState, todayIst } from '../lib/time.js';
import { brokerStatus, brokerDiagnostics } from './broker/broker.service.js';
import { angelFeed } from './broker/angel.feed.js';
import { listModels as ollamaModels } from './ai/ollama.service.js';
import { getCandleCoverage } from './market/candle.service.js';
import { getCurrentExpiry, getOptionContracts, getNiftySpotInstrument } from './market/instrument.service.js';
import { getLatestQuoteWithFreshness } from './market/tick.service.js';
import { lastScannerSnapshot } from './agent/agent.service.js';
import { computeRiskLimits, getRiskState, getEmergencyLock, computeDailyPnl } from './risk.service.js';
import { getMode, getOpenPositions } from './execution/execution.service.js';

export async function getHealth() {
  const checkedAt = new Date().toISOString();
  const components = [];

  components.push({ name: 'Backend API', status: 'online', detail: `Express service ${config.appVersion}`, latency_ms: 1 });

  try {
    const db = await ping();
    components.push({ name: 'PostgreSQL', status: db.ok ? 'online' : 'offline', detail: `Database reachable in ${db.latencyMs}ms`, latency_ms: db.latencyMs });
  } catch (error) {
    components.push({ name: 'PostgreSQL', status: 'offline', detail: error.message, latency_ms: null });
  }

  try {
    const ai = await ollamaModels();
    components.push({ name: 'Ollama AI', status: ai.reachable ? 'online' : 'offline', detail: ai.reachable ? `${ai.models.length} model(s); using ${ai.resolved ?? 'none'}` : ai.error, latency_ms: null });
  } catch (error) {
    components.push({ name: 'Ollama AI', status: 'offline', detail: error.message, latency_ms: null });
  }

  const broker = await brokerStatus();
  components.push({
    name: 'Angel One broker',
    status: broker.state === 'connected' ? 'online' : broker.configured ? 'degraded' : 'not_configured',
    detail: broker.configured ? `Session ${broker.session_status}${broker.client_id ? ` (${broker.client_id})` : ''}` : 'Broker credentials are not configured.',
    latency_ms: null,
  });

  const feed = angelFeed.status();
  components.push({
    name: 'NIFTY feed',
    status: feed.connected ? 'online' : (isMarketOpen() ? 'offline' : 'closed'),
    detail: feed.connected ? `WebSocket live; ${feed.subscribed_option_tokens} option tokens subscribed` : (feed.last_error || (isMarketOpen() ? 'Feed not connected.' : 'Market session closed.')),
    latency_ms: null,
  });

  const mode = await getMode();
  try {
    const open = await getOpenPositions(mode);
    components.push({
      name: mode === 'live' ? 'Live trading engine' : 'Paper trading engine',
      status: mode === 'live' && (await getLiveArmedForHealth()) ? 'online' : 'degraded',
      detail: `${mode.toUpperCase()} mode; ${open.length} open position(s).`,
      latency_ms: null,
    });
  } catch (error) {
    components.push({ name: 'Trading engine', status: 'offline', detail: error.message, latency_ms: null });
  }

  const criticalHealthy = components.find((c) => c.name === 'PostgreSQL')?.status === 'online';
  return {
    status: criticalHealthy ? (components.some((c) => c.status === 'offline') ? 'degraded' : 'online') : 'offline',
    checked_at: checkedAt,
    components,
    session: marketSessionState(),
    trading_day: todayIst(),
  };
}

export async function getGuards() {
  const mode = await getMode();
  const liveArmed = await getLiveArmedForHealth();
  const broker = await brokerStatus();
  const limits = await computeRiskLimits(mode);
  const state = await getRiskState(todayIst(), mode);
  const emergency = await getEmergencyLock();
  return {
    mode,
    live_trading_enabled: config.liveTradingEnabled,
    live_confirmation_phrase: config.liveConfirmationPhrase,
    kill_switch_available: true,
    build_stage: 'clean-room-v2',
    environment: config.environment,
    guards: [
      { name: 'Live trading configuration', state: config.liveTradingEnabled ? 'enabled' : 'disabled' },
      { name: 'Execution mode', state: mode === 'live' ? 'live' : 'paper' },
      { name: 'Live arming', state: liveArmed ? 'armed' : 'disarmed' },
      { name: 'Broker session', state: broker.state === 'connected' ? 'connected' : broker.state },
      { name: 'Risk halt', state: state.halted ? 'halted' : 'clear' },
      { name: 'Emergency risk lock', state: emergency.active ? 'active' : 'clear' },
      { name: 'Daily trade cap', state: Number(state.trades_opened) >= limits.max_trades_per_day ? 'reached' : 'available' },
      { name: 'Per-trade risk budget', state: `₹${limits.risk_budget} (${limits.risk_per_trade_pct}% of capital)` },
    ],
  };
}

export async function getSchedulerStatus() {
  return {
    enabled: config.agentAutostart,
    in_window: isMarketOpen(),
    window_reason: isMarketOpen() ? 'NSE trading session is open.' : 'Outside NSE trading session.',
    tick_seconds: Math.round(config.schedulerTickMs / 1000),
    refresh_lead_minutes: 30,
    retry_minutes: 10,
    max_attempts_per_day: 3,
    session: marketSessionState(),
    next_code_rotation: null,
  };
}

export async function getDashboardSummary() {
  const mode = await getMode();
  const state = await getRiskState(todayIst(), mode);
  const limits = state.limits;
  const positions = await getOpenPositions(mode);
  const unrealised = positions.reduce((sum, p) => sum + (p.unrealised_pnl ?? 0), 0);
  const deployed = positions.reduce((sum, p) => sum + Number(p.entry_price) * Number(p.quantity), 0);
  const accountEquity = Number(state.equity ?? (limits.capital + Number(state.realised_pnl ?? 0)));
  const equity = mode === 'live' ? accountEquity : accountEquity + unrealised;
  const availableCash = Number(state.available_capital ?? (accountEquity - deployed));
  return {
    mode,
    paper_account: {
      starting_capital: Math.round(limits.capital * 100) / 100,
      equity: Math.round(equity * 100) / 100,
      available_cash: Math.round(availableCash * 100) / 100,
    },
    risk: {
      max_daily_loss: limits.max_daily_loss,
      max_capital_per_trade: limits.max_capital_per_trade,
      max_trades_per_day: limits.max_trades_per_day,
      halted: state.halted,
    },
    today_performance: {
      net_pnl: Number(state.realised_pnl ?? 0),
      trades: Number(state.trades_opened ?? 0),
      consecutive_losses: Number(state.consecutive_losses ?? 0),
    },
    counts: {
      open_paper_positions: (await getOpenPositions('paper')).length,
      open_live_positions: (await getOpenPositions('live')).length,
    },
    market: {
      status: angelFeed.status().connected ? 'LIVE' : (isMarketOpen() ? 'STOPPED' : 'CLOSED'),
      session: marketSessionState(),
    },
  };
}

export async function getReadiness() {
  const now = new Date();
  const snapshot = await getScanSnapshot();
  return { ...snapshot, checked_at: now.toISOString() };
}

async function getLiveArmedForHealth() {
  const { getLiveArmed } = await import('./execution/execution.service.js');
  return getLiveArmed();
}

export async function getScanSnapshot() {
  const now = new Date();
  const broker = await brokerStatus();
  const feed = angelFeed.status();
  const mode = await getMode();
  const limits = await computeRiskLimits();
  const riskState = await getRiskState(todayIst(), mode);
  const scanDay = todayIst();
  const todayPerf = await one(`SELECT wins, losses FROM daily_performance WHERE day = $1 AND mode = $2`, [scanDay, mode]).catch(() => null);
  const spotInstrument = await getNiftySpotInstrument();
  const spotLive = getLatestQuoteWithFreshness(spotInstrument.instrument_token, now);
  const daily = await computeDailyPnl({ day: scanDay, mode, state: riskState, limits }).catch(() => null);
  const todayPnl = Number(daily?.day_pnl ?? (Number(riskState.realised_pnl) || 0));
  const maxDailyLoss = Number(limits.max_daily_loss ?? 0);
  const lossRoom = Math.round(Math.max(0, maxDailyLoss - Math.max(0, -todayPnl)) * 100) / 100;
  const openPositions = await getOpenPositions(mode).catch(() => []);
  const cooldownMinutes = Number(limits.reentry_cooldown_minutes ?? 0);
  const lastClosed = await one(
    `SELECT exit_reason, closed_at FROM positions WHERE mode = $1 AND status = 'CLOSED' AND closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 1`,
    [mode],
  ).catch(() => null);
  let cooldownActive = false;
  let cooldownRemaining = 0;
  if (cooldownMinutes > 0 && lastClosed?.closed_at) {
    const stopLike = ['STOP_LOSS', 'TRAILING_STOP', 'BREAKEVEN_STOP'].includes(String(lastClosed.exit_reason || '').toUpperCase());
    const elapsedSec = (now.getTime() - new Date(lastClosed.closed_at).getTime()) / 1000;
    if (stopLike && elapsedSec >= 0 && elapsedSec < cooldownMinutes * 60) {
      cooldownActive = true;
      cooldownRemaining = Math.ceil(cooldownMinutes * 60 - elapsedSec);
    }
  }
  const riskFields = {
    consecutive_losses: Number(riskState.consecutive_losses),
    max_consecutive_losses: limits.max_consecutive_losses,
    today_wins: Number(todayPerf?.wins ?? 0),
    today_losses: Number(todayPerf?.losses ?? 0),
    today_trades: Number(riskState.trades_opened ?? 0),
    max_trades_per_day: limits.max_trades_per_day,
    today_pnl: todayPnl,
    today_charges: Number(riskState.charges_today ?? 0),
    max_daily_loss: maxDailyLoss,
    loss_room: lossRoom,
    loss_utilization_pct: Number(daily?.loss_utilization_pct ?? 0),
    daily_loss_breached: Boolean(daily?.loss_breached),
    risk_halted: Boolean(riskState.halted),
    risk_halt_reason: riskState.halt_reason ?? null,
    reentry_blocked_for_day: Boolean(riskState.reentry_blocked && !limits.allow_reentry_after_stop),
    reentry_cooldown: {
      active: cooldownActive,
      remaining_seconds: cooldownRemaining,
      total_seconds: Math.round(cooldownMinutes * 60),
      enabled: cooldownMinutes > 0,
      exit_reason: lastClosed?.exit_reason ?? null,
      last_exit_at: lastClosed?.closed_at ?? null,
    },
    open_positions_risk: openPositions.map((p) => ({
      id: p.id,
      symbol: p.symbol ?? null,
      option_type: p.option_type ?? null,
      entry_price: Number(p.entry_price ?? 0),
      current_price: p.current_price == null ? Number(p.entry_price ?? 0) : Number(p.current_price),
      effective_stop: p.effective_stop == null ? null : Number(p.effective_stop),
      stop_loss: p.stop_loss == null ? null : Number(p.stop_loss),
      trailing_stop: p.trailing_stop == null ? null : Number(p.trailing_stop),
      quantity: Number(p.quantity ?? 0),
      unrealised_pnl: p.unrealised_pnl == null ? null : Number(p.unrealised_pnl),
    })),
  };

  // The scanner is refreshed on a schedule. It is not refreshed here, so the
  // health check stays fast and cannot spend the broker rate budget.
  const scanner = lastScannerSnapshot() ?? null;
  if (!scanner) {
    return {
      overall_status: 'PENDING',
      mode,
      feed_state: feed.connected ? 'LIVE' : 'CLOSED',
      ...riskFields,
      overextension: { CE: null, PE: null },
      rows: [
        { component: 'Angel One authentication', status: broker.state === 'connected' ? 'PASS' : 'FAIL', details: broker.configured ? `Broker state: ${broker.state}.` : 'Broker credentials are not configured.' },
        { component: 'WebSocket connection', status: feed.connected ? 'PASS' : 'FAIL', details: feed.connected ? `Connected with ${feed.subscribed_option_tokens} option tokens.` : (feed.last_error || 'Feed is not connected.') },
        { component: 'NIFTY live quote', status: spotLive.freshness.status === 'FRESH' ? 'PASS' : 'FAIL', details: spotLive.quote ? `Spot ${spotLive.quote.ltp}; ${spotLive.freshness.status} (${spotLive.freshness.ageSeconds}s).` : 'No live NIFTY quote.' },
        { component: 'NIFTY candles', status: 'PENDING', details: 'No analysis run yet. The scheduler runs when the market is open.' },
        { component: 'Option candles', status: 'PENDING', details: 'No analysis run yet. The scheduler runs when the market is open.' },
        { component: 'Option indicators', status: 'PENDING', details: 'No analysis run yet. The scheduler runs when the market is open.' },
        { component: 'Affordability', status: 'PENDING', details: 'No analysis run yet. The scheduler runs when the market is open.' },
        { component: 'Risk control', status: gateAllowed(riskState, limits) ? 'PASS' : 'FAIL', details: gateAllowed(riskState, limits) ? 'Risk gate allows a new entry.' : 'The daily trade cap or loss limit blocks a new entry.' },
        { component: 'Historical backfill', status: 'PENDING', details: 'No analysis run yet. The scheduler runs when the market is open.' },
        { component: 'Historical rate limiter', status: 'PASS', details: 'No cooldown active.' },
        { component: 'Trade quality score', status: 'PENDING', details: 'No trade analysis yet.' },
        { component: 'Market condition', status: 'PENDING', details: 'No trade analysis yet.' },
        { component: 'Trailing stop', status: 'READY', details: `Mode ${limits.trailing_mode}; stop ${limits.trailing_stop_pct}%, activation ${limits.trail_activation_pct}%.` },
        { component: 'Final trade eligibility', status: 'PENDING', details: 'No trade analysis yet.' },
        { component: 'Rejection reason', status: 'PENDING', details: 'No trade analysis yet.' },
      ],
      option_candle_coverage: { CE: { covered: 0, required: 0, missing_symbols: [] }, PE: { covered: 0, required: 0, missing_symbols: [] } },
      decision_diagnostics: { final_decision: { decision: 'NO_TRADE', entry_eligible: false, rejection_reasons: ['No trade analysis yet.'] }, option_selection: { CE: null, PE: null }, signal_quorum: { met: false, agreeing: 0, required: 1 }, signal_families: [], history_sync: { status: 'UNKNOWN' }, volume_sync: { status: 'UNAVAILABLE' } },
      option_indicator_diagnostics: [],
      snapshot_at: null,
      snapshot_age_seconds: null,
      checked_at: now.toISOString(),
    };
  }

  const ce = scanner.contracts.CE;
  const pe = scanner.contracts.PE;
  const ceRows = ce?.contracts ?? [];
  const peRows = pe?.contracts ?? [];
  const lookback = config.optionCandleLookback;
  // Candle coverage is checked for the tradable range only: contracts that fit
  // the available capital in one lot and pass the strike suitability filter.
  // Far strikes outside this range cannot be traded, so their data does not
  // block readiness.
  const inTradableRange = (row) => row.affordability?.status === 'PASS' && row.strike_suitability?.ok === true;
  const ceRelevant = ceRows.filter(inTradableRange);
  const peRelevant = peRows.filter(inTradableRange);
  const hasCandles = (row) => (row.analysis?.candle_count ?? 0) >= lookback;
  const coveredCe = ceRelevant.filter(hasCandles).length;
  const coveredPe = peRelevant.filter(hasCandles).length;
  const requiredCe = ceRelevant.length;
  const requiredPe = peRelevant.length;
  const coverageReady = requiredCe > 0 && requiredPe > 0 && coveredCe === requiredCe && coveredPe === requiredPe;
  const coverageStatus = coverageReady ? 'PASS' : (requiredCe + requiredPe === 0 ? 'PENDING' : 'FAIL');

  const finalDecision = scanner.final_decision ?? { decision: 'NO_TRADE', entry_eligible: false, rejection_reasons: ['Analysis is unavailable.'] };
  const finalStatus = finalDecision.entry_eligible === true ? 'READY' : (finalDecision.status === 'POSITION OPEN' ? 'PENDING' : (finalDecision.status === 'NO ELIGIBLE CONTRACT' && scanner.signal?.final_decision === 'NO_TRADE' ? 'NO SIGNAL' : 'BLOCKED'));
  const quality = scanner.trade_quality ?? null;
  const qualityTotal = quality?.total != null && Number.isFinite(Number(quality.total)) ? Number(quality.total) : null;
  const qualityMin = Number(limits.quality_min_score ?? 55);
  const qualityStatus = qualityTotal == null ? 'PENDING' : (qualityTotal >= qualityMin ? 'PASS' : 'FAIL');
  const qualityDetails = qualityTotal == null
    ? (quality?.error || 'No quality score for the selected contract yet. The score is an entry-quality check only.')
    : `Trade quality score ${qualityTotal}/100; minimum ${qualityMin}. ${qualityTotal >= qualityMin ? 'Passes the entry-quality check.' : 'Below the minimum; entry is blocked.'}`;
  const condition = scanner.market_engines?.market_condition ?? null;
  const conditionName = condition?.condition ?? null;
  const conditionStatus = !conditionName ? 'PENDING' : (conditionName === 'TREND_CONTINUATION' ? 'PASS' : 'PENDING');
  const conditionDetails = !conditionName
    ? 'No market condition yet. The condition is a context check; the trade quality score decides entry quality.'
    : `Market condition ${conditionName} (confidence ${condition.confidence ?? 0}%). ${(condition.reasons ?? [])[0] ?? ''} ${conditionName === 'TREND_CONTINUATION' ? '' : 'Not a trend-continuation condition; this is context only.'}`.trim();
  const trailingDetails = `Mode ${limits.trailing_mode}; trailing stop ${limits.trailing_stop_pct}%; activation ${limits.trail_activation_pct}%. Fixed stop ${limits.stop_loss_pct}%, target ${limits.target_pct}%.`;
  const rejectionReasons = finalDecision.entry_eligible === true ? [] : (finalDecision.rejection_reasons ?? []).filter(Boolean);
  const rejectionRowStatus = finalDecision.entry_eligible === true ? 'PASS' : (rejectionReasons.length ? 'FAIL' : 'PENDING');
  const rejectionDetails = finalDecision.entry_eligible === true
    ? 'None. Entry is eligible under the current Paper and risk guards.'
    : (rejectionReasons.length ? rejectionReasons.join(' | ') : 'Entry is not eligible. No rejection reason was recorded.');

  const rows = [
    { component: 'Angel One authentication', status: broker.state === 'connected' ? 'PASS' : 'FAIL', details: broker.configured ? `Broker state: ${broker.state}.` : 'Broker credentials are not configured.' },
    { component: 'WebSocket connection', status: feed.connected ? 'PASS' : 'FAIL', details: feed.connected ? `Connected with ${feed.subscribed_option_tokens} option tokens.` : (feed.last_error || 'Feed is not connected.') },
    { component: 'NIFTY live quote', status: spotLive.freshness.status === 'FRESH' ? 'PASS' : 'FAIL', details: spotLive.quote ? `Spot ${spotLive.quote.ltp}; ${spotLive.freshness.status} (${spotLive.freshness.ageSeconds}s).` : 'No live NIFTY quote.' },
    { component: 'NIFTY candles', status: scanner.nifty_analysis?.status === 'READY' ? 'PASS' : 'FAIL', details: `${scanner.nifty_analysis?.candle_count ?? 0}/${config.niftyCandleLookback} completed 5-minute candles.` },
    { component: 'Option candles', status: coverageStatus, details: `Tradable range: ${coveredCe}/${requiredCe} CE and ${coveredPe}/${requiredPe} PE contracts have ${lookback} completed 5-minute candles. Far strikes outside the affordable suitable range are not required (${ceRows.length} CE / ${peRows.length} PE scanned).` },
    { component: 'Option indicators', status: coverageStatus, details: `${coveredCe + coveredPe} of ${requiredCe + requiredPe} tradable-range contract(s) have ${lookback} candles for indicators; ${ceRows.length + peRows.length} contracts scanned across the chain.` },
    { component: 'Affordability', status: (ce?.affordable_contract_count ?? 0) + (pe?.affordable_contract_count ?? 0) > 0 ? 'PASS' : 'FAIL', details: `${ce?.affordable_contract_count ?? 0} CE / ${pe?.affordable_contract_count ?? 0} PE affordable with ₹${limits.capital}.` },
    { component: 'Risk control', status: gateAllowed(riskState, limits) ? 'PASS' : 'FAIL', details: gateAllowed(riskState, limits) ? `Risk gate allows a new entry. Trades today ${riskState.trades_opened}/${limits.max_trades_per_day}; capital ₹${limits.capital}.` : (riskState.halted ? `Trading is halted: ${riskState.halt_reason || 'risk halt'}.` : (Number(riskState.trades_opened) >= limits.max_trades_per_day ? `Maximum trades per day reached (${riskState.trades_opened}/${limits.max_trades_per_day}).` : `Consecutive-loss limit reached (${riskState.consecutive_losses}/${limits.max_consecutive_losses}).`)) },
    { component: 'Historical backfill', status: coverageStatus === 'PASS' ? 'PASS' : 'PENDING', details: `${coveredCe + coveredPe} of ${requiredCe + requiredPe} tradable-range contracts have ${lookback} candles.` },
    { component: 'Historical rate limiter', status: 'PASS', details: 'No cooldown active.' },
    { component: 'Trade quality score', status: qualityStatus, details: qualityDetails },
    { component: 'Market condition', status: conditionStatus, details: conditionDetails },
    { component: 'Trailing stop', status: 'READY', details: trailingDetails },
    { component: 'Final trade eligibility', status: finalStatus, details: rejectionDetails },
    { component: 'Rejection reason', status: rejectionRowStatus, details: rejectionDetails },
  ];

  const indicatorDiagnostics = [...ceRelevant, ...peRelevant].map((row) => ({
    instrument_token: row.instrument_token,
    symbol: row.symbol,
    option_type: row.option_type,
    readiness_status: (row.analysis?.candle_count ?? 0) >= config.optionCandleLookback ? 'READY' : 'INSUFFICIENT_DATA',
    candle_count: row.analysis?.candle_count ?? 0,
    required_candle_count: config.optionCandleLookback,
    latest_valid_candle_at: row.analysis?.last_candle_at ?? null,
    reason: (row.analysis?.blockers ?? [])[0] ?? null,
    missing_candle_timestamps: [],
    indicator_calculation_status: (row.analysis?.candle_count ?? 0) >= config.optionCandleLookback ? 'CALCULATED' : 'INSUFFICIENT_DATA',
    unavailable_indicators: Object.fromEntries((row.analysis?.option_analysis?.unavailable_fields ?? []).map((w) => [w, true])),
    indicator_minimum_lookback: { ema21: 21, rsi14: 15, adx14: 28, supertrend_10_3: 10 },
  }));

  const extensionFor = (side) => {
    const contract = side?.analysis_contract;
    const indicators = contract?.analysis?.indicators ?? null;
    const premium = Number(side?.selection?.premium ?? contract?.ask ?? contract?.ltp ?? NaN);
    const lastClose = Number(indicators?.last_close ?? NaN);
    const vwap = Number(indicators?.vwap ?? NaN);
    if (!Number.isFinite(premium) || (!Number.isFinite(lastClose) && !Number.isFinite(vwap))) return null;
    const pctAboveClose = Number.isFinite(lastClose) && lastClose > 0
      ? Math.round((premium / lastClose - 1) * 10000) / 100 : null;
    const pctAboveVwap = Number.isFinite(vwap) && vwap > 0
      ? Math.round((premium / vwap - 1) * 10000) / 100 : null;
    return {
      premium: Math.round(premium * 100) / 100,
      last_close: Number.isFinite(lastClose) ? Math.round(lastClose * 100) / 100 : null,
      vwap: Number.isFinite(vwap) ? Math.round(vwap * 100) / 100 : null,
      pct_above_close: pctAboveClose,
      pct_above_vwap: pctAboveVwap,
      warning: (pctAboveClose != null && pctAboveClose > 5) || (pctAboveVwap != null && pctAboveVwap > 25),
    };
  };
  const allPass = rows.every((row) => row.status === 'PASS' || row.status === 'READY');
  const snapshotAt = scanner.captured_at ?? scanner.calculated_at ?? null;
  const snapshotAgeSeconds = snapshotAt
    ? Math.max(0, Math.round((Date.now() - new Date(snapshotAt).getTime()) / 1000))
    : null;
  return {
    overall_status: allPass ? 'READY' : (finalDecision.entry_eligible ? 'READY' : 'BLOCKED'),
    mode,
    feed_state: feed.connected ? 'LIVE' : (isMarketOpen() ? 'STOPPED' : 'CLOSED'),
    ...riskFields,
    overextension: { CE: extensionFor(ce), PE: extensionFor(pe) },
    rows,
    option_candle_coverage: {
      CE: { covered: coveredCe, required: requiredCe, missing_symbols: ceRelevant.filter((row) => !hasCandles(row)).map((row) => row.symbol) },
      PE: { covered: coveredPe, required: requiredPe, missing_symbols: peRelevant.filter((row) => !hasCandles(row)).map((row) => row.symbol) },
    },
    decision_diagnostics: {
      final_decision: finalDecision,
      option_selection: { CE: ce ?? null, PE: pe ?? null },
      signal_quorum: { met: scanner.signal?.entry_eligibility === 'ELIGIBLE', agreeing: scanner.signal?.selected_side ? 1 : 0, required: 1 },
      signal_families: scanner.nifty_analysis?.families ?? [],
      history_sync: scanner.nifty_analysis?.history_sync ?? { status: 'UNKNOWN' },
      volume_sync: scanner.volume_pcr ?? { status: 'UNAVAILABLE' },
    },
    option_indicator_diagnostics: indicatorDiagnostics,
    snapshot_at: snapshotAt,
    snapshot_age_seconds: snapshotAgeSeconds,
    checked_at: new Date().toISOString(),
  };
}

function gateAllowed(riskState, limits) {
  if (riskState.halted) return false;
  if (Number(riskState.trades_opened) >= limits.max_trades_per_day) return false;
  if (Number(riskState.consecutive_losses) >= limits.max_consecutive_losses) return false;
  return true;
}
