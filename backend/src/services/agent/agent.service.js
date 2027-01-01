import { config } from '../../config.js';
import { query, one, many } from '../../db.js';
import { istParts, isMarketOpen, marketSessionState, todayIst } from '../../lib/time.js';
import { logEvent, audit } from '../audit.service.js';
import { getNiftySpotInstrument, getCurrentExpiry, getOptionContracts } from '../market/instrument.service.js';
import { getStoredCandles, getCandleCoverage } from '../market/candle.service.js';
import { getLatestQuoteWithFreshness } from '../market/tick.service.js';
import { angelFeed } from '../broker/angel.feed.js';
import { brokerStatus } from '../broker/broker.service.js';
import { analyzeUnderlying } from '../analysis/regime.service.js';
import { buildMomentumGuardSnapshotSafe, recordMomentumGuardShadow } from '../analysis/shadowMomentumGuard.service.js';
import {
  resolveStrategyRuntime, applyStrategyToLimits, selectionOverridesFromDefinition, exitConfigForStrategy,
} from '../strategy/strategyVersion.service.js';
import { evaluateStrategyEntryGuard, evaluateEntryGateOutcome } from '../strategy/strategyEntry.service.js';
import { generateSignal } from '../analysis/signal.service.js';
import { normalizeStrategyId, BASELINE_STRATEGY_ID } from '../strategy/strategyRegistry.service.js';
import { scanSide, selectFinalSide, buildRejectionReasonList } from '../analysis/selection.service.js';
import { analyzeOptionPremium, classifyMarketCondition } from '../analysis/marketAnalysis.service.js';
import { computeTradeQualityScore, getQualityWeights } from '../analysis/qualityScore.service.js';
import { computeRiskLimits, evaluateEntryGate, buildPositionPlan, getRiskState, computeDailyPnl, getEmergencyLock, logRiskCalculation, remainingDailyLossBudget } from '../risk.service.js';
import {
  getMode, getLiveArmed, getOpenPositions, getRecentDecisions, placePaperEntry, buildPositionPlan as _plan,
} from '../execution/execution.service.js';
import { recentEvents } from '../audit.service.js';

const state = {
  lastSnapshotMode: null,
  lastCycleAt: null,
  lastCycleMs: null,
  lastSnapshot: null,
  lastAnalysis: null,
  lastSignal: null,
  lastDecision: null,
  cycleInFlight: false,
  lastError: null,
};

const INDICATOR_KEYS = [
  'ema7', 'ema21', 'supertrend_10_3', 'vwap', 'macd_histogram', 'rsi14', 'adx14', 'di_plus14', 'di_minus14',
  'volume_ratio20', 'volume_acceleration_pct', 'premium_momentum_5_pct',
];

function indicatorQuality(indicators, updatedAt, extraUnavailable = []) {
  const out = {};
  for (const key of INDICATOR_KEYS) {
    const value = indicators?.[key];
    out[key] = {
      status: value == null ? 'WAITING FOR DATA' : 'CALCULATED',
      reason: value == null ? `${key} needs more completed candles.` : null,
      last_updated: updatedAt,
    };
  }
  for (const key of ['implied_volatility', 'delta', 'gamma', 'theta', 'vega']) {
    const value = indicators?.[key];
    out[key] = {
      status: value == null ? 'WAITING FOR DATA' : 'CALCULATED',
      reason: value == null ? extraUnavailable.join(', ') || 'Broker value unavailable.' : null,
      last_updated: value == null ? null : updatedAt,
    };
  }
  return out;
}

export async function getAgentEnabled() {
  const row = await one(`SELECT value FROM app_settings WHERE key = 'agent_enabled'`);
  return row?.value !== false && row?.value !== 'false';
}

export async function setAgentEnabled(enabled, actor = 'operator') {
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('agent_enabled', to_jsonb($1::boolean), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [Boolean(enabled)],
  );
  await audit(actor, enabled ? 'agent_resume' : 'agent_pause', 'app_settings', 'agent_enabled');
  return Boolean(enabled);
}

export async function getAgentConfig() {
  const mode = await getMode();
  const limits = await computeRiskLimits(mode);
  return {
    capital: limits.capital,
    max_trades_per_day: limits.max_trades_per_day,
    ...limits,
    mode,
    enabled: await getAgentEnabled(),
    live_trading_enabled: config.liveTradingEnabled,
  };
}

export async function analyseMarket({ now = new Date(), capital = null } = {}) {
  const started = Date.now();
  const spotInstrument = await getNiftySpotInstrument();
  const niftyCandles = await getStoredCandles(spotInstrument.instrument_token, config.candleInterval, 200);
  const niftyAnalysis = analyzeUnderlying(niftyCandles, { requiredLookback: config.niftyCandleLookback, now });
  const niftyCoverage = await getCandleCoverage(spotInstrument.instrument_token, config.candleInterval);
  const spotLive = getLatestQuoteWithFreshness(spotInstrument.instrument_token, now);
  const spot = spotLive.quote?.ltp ?? null;

  const expiry = await getCurrentExpiry();
  const contracts = expiry ? await getOptionContracts(expiry) : await getOptionContracts();
  const mode = await getMode();
  const openPositions = await getOpenPositions(mode);
  const gate = await evaluateEntryGate({ mode, now, openPositions: openPositions.length });
  // One shared strategy engine: resolve the version for this mode (PAPER may run
  // a test candidate) and overlay its parameters on the mode's risk limits.
  const strategy = await resolveStrategyRuntime(mode);
  const strategyId = normalizeStrategyId(strategy.strategy_id);
  const strategyLimits = applyStrategyToLimits(gate.limits, strategy.definition);
  const deployed = openPositions.reduce((sum, position) => sum + Number(position.entry_price) * Number(position.quantity), 0);
  const availableCapital = capital == null
    ? Math.max(0, Number(gate.state.available_capital ?? (Number(gate.state.equity ?? gate.limits.capital) - deployed)))
    : Number(capital);
  const maxCapitalPerTrade = gate.limits.max_capital_per_trade ?? null;
  const riskBlockers = gate.allowed ? [] : [...gate.reasons];
  const remainingDailyLoss = remainingDailyLossBudget(gate.daily_pnl, gate.limits);

  const marketOpen = isMarketOpen(now);
  if (!marketOpen) {
    const { refreshOptionQuotes } = await import('../market/optionchain.service.js');
    await refreshOptionQuotes(contracts[0]?.expiry ?? null).catch(() => {});
    await refreshQuotesForContracts(contracts).catch(() => {});
  }

  const scanArgs = {
    expiry,
    spot,
    capital: availableCapital,
    maxCapitalPerTrade,
    niftyAnalysis,
    now,
    riskBlockers,
    riskLimits: strategyLimits,
    remainingDailyLoss,
    optionLimits: selectionOverridesFromDefinition(strategy.definition),
    minTechnicalScore: strategy.definition.entry.min_technical_score,
    neutralMinTechnicalScore: strategy.definition.entry.neutral_min_technical_score,
    strategyId,
    premiumMomentumConfirmation: Boolean(strategy.definition.entry.confirmation_candle),
    premiumMomentumMacdAllPositive: Boolean(strategy.definition.entry.macd_all_positive),
  };
  const [ceScan, peScan] = await Promise.all([
    scanSide({ side: 'CE', contracts, ...scanArgs }),
    scanSide({ side: 'PE', contracts, ...scanArgs }),
  ]);
  const ceReady = ceScan.selection?.status === 'SELECTED' ? ceScan.selection.analysis_contract ?? null : null;
  const peReady = peScan.selection?.status === 'SELECTED' ? peScan.selection.analysis_contract ?? null : null;
  const ceFinalScan = { ...ceScan, analysis_contract: ceReady };
  const peFinalScan = { ...peScan, analysis_contract: peReady };
  const ceAnalysis = ceReady?.analysis ?? null;
  const peAnalysis = peReady?.analysis ?? null;
  const signal = generateSignal({
    niftyAnalysis, ceAnalysis, peAnalysis, expiry, now,
    minTechnicalScore: strategy.definition.entry.min_technical_score,
    neutralMinTechnicalScore: strategy.definition.entry.neutral_min_technical_score,
    strategyId,
    ceStrategySignal: ceFinalScan.selection?.premium_momentum_strategy ?? null,
    peStrategySignal: peFinalScan.selection?.premium_momentum_strategy ?? null,
  });
  // Baseline keeps the existing selection framework. The additional strategy
  // uses the side chosen by the shared signal engine from its own conditions.
  const finalSide = strategyId === BASELINE_STRATEGY_ID
    ? selectFinalSide(ceFinalScan, peFinalScan)
    : (signal.selected_side ?? null);
  const chosen = finalSide === 'CE' ? ceFinalScan : finalSide === 'PE' ? peFinalScan : null;

  // Separated intelligence engines: option premium engine (selected contract
  // only), market condition engine and weighted trade-quality score. Market
  // condition and quality are computed on every cycle, even when no contract
  // is selected or the cycle is blocked, so the Risk page and readiness
  // checklist always have current data.
  let premiumEngine = null;
  let marketCondition = null;
  let tradeQuality = null;
  const selectedToken = chosen?.selection?.instrument_token ?? null;
  let chosenCandles = [];
  if (selectedToken != null) {
    try {
      chosenCandles = await getStoredCandles(selectedToken, config.candleInterval, 200);
      const chosenQuote = getLatestQuoteWithFreshness(selectedToken, now).quote;
      premiumEngine = analyzeOptionPremium({
        candles: chosenCandles,
        quote: chosenQuote,
        optionType: chosen.selection.option_type,
        now,
      });
    } catch (error) {
      premiumEngine = { error: error.message, status: 'UNAVAILABLE' };
    }
  }
  try {
    marketCondition = classifyMarketCondition({
      niftyAnalysis,
      niftyCandles,
      optionPremium: premiumEngine,
      premiumCandles: chosenCandles,
      now,
    });
  } catch (error) {
    marketCondition = {
      condition: 'UNCLEAR',
      confidence: 0,
      reasons: [`Market condition calculation failed: ${error.message}`],
      calculated_at: new Date(now).toISOString(),
    };
  }
  try {
    const chosenOptionAnalysis = selectedToken == null ? null : (finalSide === 'CE' ? ceAnalysis : peAnalysis);
    const fallbackSide = niftyAnalysis.direction === 'bearish' ? 'PE' : 'CE';
    const quality = computeTradeQualityScore({
      side: chosen?.selection?.option_type ?? finalSide ?? fallbackSide,
      niftyAnalysis,
      optionAnalysis: chosenOptionAnalysis,
      premiumEngine,
      marketCondition,
      weights: await getQualityWeights(),
    });
    tradeQuality = selectedToken == null
      ? {
          ...quality,
          contract_selected: false,
          note: 'No contract selected. The score uses available NIFTY and market condition data only. It is advisory and does not grant entry permission.',
        }
      : { ...quality, contract_selected: true };
  } catch (error) {
    tradeQuality = {
      total: null,
      contract_selected: selectedToken != null,
      error: error.message,
      note: 'Quality score calculation failed; it does not grant entry permission.',
    };
  }
  const sideReasons = [
    ceScan.selection?.status !== 'SELECTED' ? `CE: ${ceScan.selection?.reason ?? 'No eligible CE contract.'}` : null,
    peScan.selection?.status !== 'SELECTED' ? `PE: ${peScan.selection?.reason ?? 'No eligible PE contract.'}` : null,
  ].filter(Boolean);

  const indicatorQualityMap = indicatorQuality(niftyAnalysis.indicators, niftyAnalysis.last_candle_at,
    ceAnalysis?.option_analysis?.unavailable_fields ?? []);
  const feedStatus = angelFeed.status();

  const niftyForUi = {
    status: niftyAnalysis.status,
    direction: niftyAnalysis.direction,
    output: niftyAnalysis.output,
    regime: niftyAnalysis.regime,
    volatility: niftyAnalysis.volatility,
    indicators: niftyAnalysis.indicators,
    indicator_quality: indicatorQualityMap,
    direction_scores: niftyAnalysis.direction_scores,
    families: niftyAnalysis.families,
    candle_count: niftyAnalysis.candle_count,
    required_candle_count: niftyAnalysis.required_candle_count,
    last_candle_at: niftyAnalysis.last_candle_at,
    candle_age_seconds: niftyAnalysis.candle_age_seconds,
    history_sync: {
      status: niftyCoverage.count >= config.niftyCandleLookback ? 'SYNCED' : 'INSUFFICIENT',
      reason: `${niftyCoverage.count} completed NIFTY 5-minute candles are stored.`,
      last_success_at: niftyAnalysis.last_candle_at,
    },
    reasons: niftyAnalysis.reasons,
  };

  const scanner = {
    underlying: 'NIFTY',
    expiry,
    spot,
    captured_at: new Date(now).toISOString(),
    feed: {
      state: angelFeed.status().connected ? 'LIVE' : (spotLive.freshness.status === 'FRESH' ? 'LIVE' : angelFeed.status().state),
      subscribed_option_tokens: feedStatus.subscribed_option_tokens || contracts.length,
      subscribed_nifty: feedStatus.subscribed_nifty || 1,
      last_message_at: feedStatus.last_message_at,
    },
    nifty_analysis: niftyForUi,
    contracts: { CE: ceFinalScan, PE: peFinalScan },
    pcr: {
      ...(await livePcr(contracts, now)),
    },
    volume_pcr: await liveVolumePcr(contracts, now),
    final_decision: {
      decision: signal.final_decision,
      status: null,
      entry_eligible: false,
      confidence: signal.confidence,
      confidence_kind: signal.confidence_kind,
      selected_side: finalSide,
      selected_contract: chosen
        ? {
            symbol: chosen.selection.symbol,
            instrument_token: chosen.selection.instrument_token,
            strike: chosen.selection.strike,
            expiry: chosen.selection.expiry,
            option_type: chosen.selection.option_type,
            premium: chosen.selection.premium,
          }
        : null,
      rejection_reasons: signal.final_decision === 'NO_TRADE'
        ? buildRejectionReasonList({
            direction: niftyAnalysis?.direction,
            sideReasons,
            otherReasons: [
              ...riskBlockers,
              ...signal.reasons.filter((reason) => !/contract data is unavailable/i.test(reason)),
            ],
          })
        : [],
    },
    signal,
    market_engines: {
      nifty_direction: {
        status: niftyAnalysis.status,
        direction: niftyAnalysis.direction,
        output: niftyAnalysis.output,
        families: niftyAnalysis.families,
        indicators: niftyAnalysis.indicators,
      },
      option_premium: premiumEngine,
      market_condition: marketCondition,
    },
    trade_quality: tradeQuality,
    model: {
      status: 'MODEL UNAVAILABLE',
      confidence: null,
      version: null,
      note: 'Outcome model has no trained production version; it does not affect deterministic decisions.',
    },
    probability_of_success: {
      status: 'NOT CALIBRATED',
      note: 'Out-of-sample calibration is required; no probability is claimed.',
    },
    performance: {
      analysis_ms: Date.now() - started,
      indicator_and_entry_checks_ms: Date.now() - started,
      option_candle_collector: {
        running: isMarketOpen(now),
        collector_status: isMarketOpen(now) ? 'HEALTHY' : 'STOPPED',
        requests_per_minute: 0,
        rate_limit_errors: 0,
        degraded_reason: spotLive.freshness.status === 'MISSING' ? 'Live quotes unavailable.' : null,
        last_error: state.lastError,
      },
      database_query_ms: 0,
      client_frame_interval_ms: null,
      client_api_round_trip_ms: null,
    },
    calculated_at: new Date(now).toISOString(),
  };

  scanner.strategy = {
    version_id: strategy.version_id,
    version: strategy.version,
    name: strategy.name,
    scope: strategy.scope,
    definition_hash: strategy.definition_hash,
    active_version: strategy.active_version,
    paper_candidate_version: strategy.paper_candidate_version,
    momentum_guard: strategy.definition.entry.momentum_guard,
    strategy_id: strategyId,
    strategy_name: strategy.strategy_name,
    ...(strategyId === BASELINE_STRATEGY_ID ? {} : {
      strategy_settings: strategy.strategy_info?.settings ?? null,
      strategy_conditions: signal.strategy_conditions ?? null,
    }),
  };
  scanner.mode = mode;
  const modeAtEnd = await getMode();
  if (modeAtEnd === mode) {
    state.lastSnapshot = scanner;
    state.lastSnapshotMode = mode;
  } else {
    state.lastSnapshot = null;
    state.lastSnapshotMode = null;
  }
  state.lastAnalysis = niftyAnalysis;
  state.lastSignal = signal;
  const withQuotes = { CE: ceFinalScan, PE: peFinalScan };
  return { niftyAnalysis, ceScan: withQuotes.CE, peScan: withQuotes.PE, signal, scanner, chosen, spotInstrument, expiry, contracts: withQuotes, spot, spotLive, now, premiumEngine, marketCondition, tradeQuality, strategy };
}

async function livePcr(contracts, now) {
  let ceOi = 0;
  let peOi = 0;
  let any = false;
  for (const contract of contracts) {
    const { quote } = getLatestQuoteWithFreshness(contract.instrument_token, now);
    if (quote?.openInterest != null) {
      any = true;
      if (contract.option_type === 'CE') ceOi += quote.openInterest;
      else peOi += quote.openInterest;
    }
  }
  return {
    status: ceOi > 0 ? 'CALCULATED' : 'UNAVAILABLE',
    value: ceOi > 0 ? peOi / ceOi : null,
    reason: any ? 'Put open interest divided by call open interest.' : 'Open interest is unavailable from live quotes.',
    total_put_oi: any ? peOi : null,
    total_call_oi: any ? ceOi : null,
    updated_at: new Date(now).toISOString(),
    scope: 'Current expiry, all NIFTY option contracts.',
  };
}

async function liveVolumePcr(contracts, now) {
  let ceVol = 0;
  let peVol = 0;
  let any = false;
  for (const contract of contracts) {
    const { quote } = getLatestQuoteWithFreshness(contract.instrument_token, now);
    if (quote?.volume != null) {
      any = true;
      if (contract.option_type === 'CE') ceVol += quote.volume;
      else peVol += quote.volume;
    }
  }
  return {
    status: ceVol > 0 ? 'CALCULATED' : 'UNAVAILABLE',
    value: ceVol > 0 ? peVol / ceVol : null,
    total_put_volume: any ? peVol : null,
    total_call_volume: any ? ceVol : null,
    scope: 'Current expiry, traded volume.',
  };
}

export async function runCycle({ execute = true, source = 'scheduler', now = new Date() } = {}) {
  if (state.cycleInFlight) return { skipped: true, reason: 'Cycle already running.' };
  state.cycleInFlight = true;
  const started = Date.now();
  try {
    const mode = await getMode();
    const enabled = await getAgentEnabled();
    const analysis = await analyseMarket({ now });
    const { signal, scanner, chosen, strategy } = analysis;
    const strategyId = normalizeStrategyId(strategy.strategy_id);
    const openPositions = await getOpenPositions(mode);
    const gate = await evaluateEntryGate({ mode, now, openPositions: openPositions.length });
    const effectiveLimits = applyStrategyToLimits(gate.limits, strategy.definition);
    const liveArmed = await getLiveArmed();
    const liveAllowed = config.liveTradingEnabled && liveArmed;
    const reasons = [];
    let plan = null;
    let guardResult = null;
    let decisionStatus = 'blocked';
    let decision = signal.final_decision;
    let qualityOk = true;
    const quality = analysis.tradeQuality ?? null;

    if (!enabled) reasons.push('Agent is paused.');
    if (signal.final_decision === 'NO_TRADE') {
      const snapshotReasons = scanner.final_decision?.rejection_reasons ?? [];
      for (const reason of [...snapshotReasons, ...signal.reasons]) {
        if (reason && !reasons.includes(reason)) reasons.push(reason);
      }
    } else {
      const contractRow = chosen?.selection?.analysis_contract ?? null;
      let planOk = false;
      let planReason = null;
      if (!contractRow) {
        planReason = 'Selected contract details are unavailable.';
      } else {
        const atrValue = contractRow.analysis?.indicators?.atr14 ?? contractRow.indicators?.atr14 ?? null;
        plan = buildPositionPlan({
          limits: effectiveLimits,
          entryPremium: chosen.selection.premium,
          lotSize: contractRow.lot_size,
          mode,
          atr: atrValue,
          remainingDailyLoss: remainingDailyLossBudget(gate.daily_pnl, gate.limits),
        });
        planOk = Boolean(plan.ok);
        planReason = plan.ok ? null : plan.reason;
      }
      // The momentum guard runs for both modes only when the resolved strategy
      // version enables it. It blocks inside the shared entry pipeline.
      guardResult = await evaluateStrategyEntryGuard({ strategy, mode, now, selection: chosen?.selection ?? null });
      const entryOutcome = evaluateEntryGateOutcome({
        enabled,
        mode,
        liveAllowed,
        openPositions: openPositions.length,
        gateAllowed: gate.allowed,
        gateReasons: gate.reasons,
        planOk,
        planReason,
        qualityTotal: quality?.total ?? null,
        minQuality: Number(effectiveLimits.quality_min_score ?? gate.limits.quality_min_score ?? 55),
        guard: guardResult,
      });
      reasons.push(...entryOutcome.reasons);
      qualityOk = entryOutcome.quality_ok;
      decisionStatus = entryOutcome.allowed ? (execute ? 'executing' : 'proposed') : 'blocked';
    }

    // Persist the decision record with quality, market condition and the full
    // risk calculation.
    const reasonList = decisionStatus === 'blocked' ? reasons : signal.reasons;
    const riskCalc = {
      version: 'risk-v2',
      allowed: decisionStatus !== 'blocked' && Boolean(plan?.ok),
      gate_allowed: gate.allowed,
      gate_reasons: gate.reasons,
      quality_total: quality?.total ?? null,
      quality_minimum: effectiveLimits.quality_min_score ?? gate.limits.quality_min_score ?? null,
      strategy_version_id: strategy.version_id,
      strategy_version: strategy.version,
      strategy_scope: strategy.scope,
      strategy_definition_hash: strategy.definition_hash,
      strategy_id: strategyId,
      strategy_name: strategy.strategy_name,
      ...(strategyId === BASELINE_STRATEGY_ID ? {} : { strategy_conditions: signal.strategy_conditions ?? null }),
      momentum_guard: guardResult
        ? {
            enabled: true,
            threshold_pct: guardResult.guard_threshold_pct,
            scope: guardResult.scope,
            applicable: guardResult.applicable,
            would_block: guardResult.would_block,
            data_status: guardResult.data_status,
            divergence_pct: guardResult.divergence_pct,
            reason: guardResult.reason,
          }
        : { enabled: Boolean(strategy.definition?.entry?.momentum_guard?.enabled), would_block: false },
      market_condition: analysis.marketCondition?.condition ?? null,
      limits: {
        capital: gate.limits.capital,
        risk_budget: gate.limits.risk_budget,
        risk_per_trade_pct: gate.limits.risk_per_trade_pct,
        max_daily_loss: gate.limits.max_daily_loss,
        max_trades_per_day: gate.limits.max_trades_per_day,
      },
      daily_pnl: gate.daily_pnl ?? null,
      plan: plan ? {
        ok: Boolean(plan.ok), reason: plan.reason ?? null, max_risk: plan.max_risk ?? null,
        risk_budget: plan.risk_budget ?? null, effective_risk_budget: plan.effective_risk_budget ?? null,
        remaining_daily_loss_budget: plan.remaining_daily_loss_budget ?? null,
        risk_pct_of_capital: plan.risk_pct_of_capital ?? null,
        quantity: plan.quantity ?? null, stop_loss: plan.stop_loss ?? null, stop_basis: plan.stop_basis ?? null,
        atr: plan.atr ?? null, trailing_mode: plan.trailing_mode ?? null,
      } : null,
      reasons: decisionStatus === 'blocked' ? reasons : [],
    };
    // Never write a decision after the active environment changed during analysis.
    if ((await getMode()) !== mode) {
      await logEvent('warn', 'agent', 'Agent cycle skipped because the trading mode changed.', { started_mode: mode }, mode);
      return { skipped: true, reason: 'Trading mode changed during cycle.', mode };
    }
    const inserted = await query(
      `INSERT INTO trade_decisions (ts, decision, option_type, instrument_token, symbol, expiry, strike, entry_price, stop_loss,
                                    target, quantity, lots, max_risk, estimated_charges, confidence, status, mode, reasons, invalidations, data_quality,
                                    quality_score, market_condition, risk_calculation, trailing_mode, strategy_version_id, strategy_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22::jsonb,$23::jsonb,$24,$25,$26) RETURNING *`,
      [
        new Date(now).toISOString(), decision,
        chosen?.selection?.option_type ?? null, chosen?.selection?.instrument_token ?? null,
        chosen?.selection?.symbol ?? null, chosen?.selection?.expiry ?? null, chosen?.selection?.strike ?? null,
        chosen?.selection?.premium ?? null, plan?.ok ? plan.stop_loss : null, plan?.ok ? plan.target : null,
        plan?.ok ? plan.quantity : null, plan?.ok ? plan.lots : null, plan?.ok ? plan.max_risk : null,
        plan?.ok ? plan.estimated_charges : null, signal.confidence, decisionStatus, mode,
        JSON.stringify(reasonList), JSON.stringify(signal.reasons), JSON.stringify({
          nifty_status: analysis.niftyAnalysis.status,
          market_direction: signal.market_direction,
          ce_condition: signal.ce_condition,
          pe_condition: signal.pe_condition,
          feed_state: scanner.feed.state,
        }),
        JSON.stringify(quality ?? null), JSON.stringify(analysis.marketCondition ?? null), JSON.stringify(riskCalc),
        plan?.ok ? plan.trailing_mode : (effectiveLimits.trailing_mode ?? gate.limits.trailing_mode ?? null),
        strategy.version_id,
        strategyId,
      ],
    );
    const decisionRow = inserted.rows[0];
    state.lastDecision = decisionRow;
    try {
      await logRiskCalculation({
        mode,
        decisionId: decisionRow.id,
        allowed: riskCalc.allowed,
        reasons: riskCalc.reasons,
        inputs: {
          entry_premium: chosen?.selection?.premium ?? null,
          lot_size: chosen?.selection?.analysis_contract?.lot_size ?? null,
          quality_total: quality?.total ?? null,
          market_condition: analysis.marketCondition?.condition ?? null,
        },
        result: riskCalc,
      });
    } catch (error) {
      await logEvent('warn', 'risk', 'Risk calculation audit row could not be saved.', { error: error.message }, mode);
    }

    // PAPER-only shadow snapshot: freeze the decision-time market data from the
    // same selection object the entry decision used. Pure and synchronous, so it
    // cannot delay execution, and it never fetches a new quote or candle.
    const momentumGuardSnapshot = mode === 'paper' && signal.final_decision !== 'NO_TRADE' && chosen
      ? buildMomentumGuardSnapshotSafe({
          now, mode, selection: chosen.selection,
          decisionId: decisionRow.id, decision: decisionRow.decision, decisionStatus,
        })
      : null;

    let execution = null;
    if (decisionStatus === 'executing' && execute && chosen) {
      const activeModeNow = await getMode();
      const strategyNow = await resolveStrategyRuntime(mode).catch(() => null);
      const strategyChanged = !strategyNow
        || strategyNow.version_id !== strategy.version_id
        || strategyNow.definition_hash !== strategy.definition_hash;
      if (activeModeNow !== mode) {
        decisionStatus = 'blocked';
        reasons.push(`Trading mode changed from ${mode.toUpperCase()} to ${activeModeNow.toUpperCase()} before execution.`);
        await query(`UPDATE trade_decisions SET status = 'blocked', reasons = $1 WHERE id = $2 AND mode = $3`,
          [JSON.stringify(reasons), decisionRow.id, mode]);
        decisionRow.status = 'blocked';
        await logEvent('warn', 'agent', 'Decision execution blocked: trading mode changed.', {
          decision_id: decisionRow.id, mode, active_mode: activeModeNow,
        }, mode);
      } else if (strategyChanged) {
        // Never execute an entry with a strategy version different from the one
        // that produced the decision. The next cycle re-evaluates cleanly.
        decisionStatus = 'blocked';
        reasons.push('Strategy version changed during the cycle; entry blocked. It will be evaluated again on the next cycle.');
        await query(`UPDATE trade_decisions SET status = 'blocked', reasons = $1 WHERE id = $2 AND mode = $3`,
          [JSON.stringify(reasons), decisionRow.id, mode]);
        decisionRow.status = 'blocked';
        await logEvent('warn', 'strategy', 'Decision execution blocked: strategy version changed during cycle.', {
          decision_id: decisionRow.id, mode, resolved_version_id: strategy.version_id,
          current_version_id: strategyNow?.version_id ?? null,
        }, mode);
      } else if (mode === 'paper') {
        try {
          execution = await placePaperEntry({
            decision: decisionRow,
            contract: chosen.selection.analysis_contract,
            entryPrice: chosen.selection.premium,
            plan,
            reason: signal.reasons.join(' '),
            mode: 'paper',
            now,
            strategyVersionId: strategy.version_id,
            strategyExitConfig: exitConfigForStrategy(strategy),
          });
          decisionStatus = 'executed';
          await query(`UPDATE trade_decisions SET status = 'executed' WHERE id = $1 AND mode = $2`, [decisionRow.id, mode]);
          decisionRow.status = 'executed';
        } catch (error) {
          decisionStatus = 'blocked';
          reasons.push(error.message);
          await query(`UPDATE trade_decisions SET status = 'blocked', reasons = $1 WHERE id = $2 AND mode = $3`, [JSON.stringify(reasons), decisionRow.id, mode]);
          decisionRow.status = 'blocked';
          await logEvent('error', 'agent', 'Paper entry failed.', { error: error.message }, mode);
        }
      } else if (mode === 'live') {
        // Live entries require explicit arming; the execution module verifies fills.
        const { placeLiveEntry } = await import('../execution/execution.service.js');
        execution = await placeLiveEntry({
          decision: decisionRow,
          contract: chosen.selection.analysis_contract,
          quantity: plan.quantity,
          entryPrice: chosen.selection.premium,
          plan,
          strategyVersionId: strategy.version_id,
          strategyExitConfig: exitConfigForStrategy(strategy),
        }).catch((error) => ({ ok: false, error: error.message }));
        decisionStatus = execution?.ok ? 'executed' : 'blocked';
        if (!execution?.ok) reasons.push(execution?.error || 'Live order was not verified.');
      }
    }

    // PAPER-only shadow log. The snapshot was frozen before execution; this
    // write happens after the order. Errors are caught and cannot block, cancel
    // or change the entry, risk calculation or LIVE execution.
    if (momentumGuardSnapshot && decisionRow.mode === 'paper') {
      await recordMomentumGuardShadow({
        snapshot: { ...momentumGuardSnapshot, decision_status: decisionStatus },
      }).catch(() => {});
    }

    // Update scanner final decision view with gate/risk results. When a
    // position is open, the view reports that open position and its exit
    // levels instead of a misleading "no eligible contract" entry scan.
    const activePositions = await getOpenPositions(mode);
    const openPos = activePositions[0] ?? null;
    const openView = openPos
      ? {
          id: openPos.id,
          symbol: openPos.symbol,
          instrument_token: openPos.instrument_token,
          option_type: openPos.option_type,
          strike: openPos.strike == null ? null : Number(openPos.strike),
          expiry: openPos.expiry ? String(openPos.expiry).slice(0, 10) : null,
          premium: openPos.current_price ?? openPos.entry_price,
          entry_price: openPos.entry_price,
          current_price: openPos.current_price ?? null,
          stop_loss: openPos.effective_stop ?? openPos.stop_loss ?? null,
          target: openPos.target ?? null,
          trailing_stop: openPos.trailing_stop ?? null,
          quantity: openPos.quantity,
          unrealised_pnl: openPos.unrealised_pnl ?? null,
          opened_at: openPos.opened_at,
          mode: openPos.mode,
        }
      : null;
    const openMessage = openView
      ? `Position open: ${openView.symbol} · ${openView.quantity} qty · entry ₹${openView.entry_price} · current ₹${openView.current_price ?? '—'} · stop ₹${openView.stop_loss ?? '—'} · target ₹${openView.target ?? '—'}. No new entry while a position is open.`
      : null;
    const entryEligible = Boolean(
      decisionStatus === 'proposed' || decisionStatus === 'executed' || (decisionStatus === 'executing' && chosen && gate.allowed && plan?.ok),
    ) && mode === 'paper' && !openView;
    scanner.final_decision = {
      ...scanner.final_decision,
      decision: openView
        ? 'POSITION_OPEN'
        : (decisionStatus === 'blocked' && decision !== 'NO_TRADE' ? 'NO_TRADE' : decision),
      status: openView
        ? 'POSITION OPEN'
        : (decisionStatus === 'blocked'
          ? (isMarketOpen(now) ? 'NO ELIGIBLE CONTRACT' : 'MARKET CLOSED')
          : 'ELIGIBLE'),
      entry_eligible: entryEligible,
      selected_contract: openView ?? (chosen ? scanner.final_decision.selected_contract : null),
      open_position: openView,
      rejection_reasons: openView ? [openMessage] : (decisionStatus === 'blocked' ? reasons : []),
      execution_status: openView ? 'position_open' : decisionStatus,
    };
    scanner.signal = signal;
    const activeAtEnd = await getMode();
    if (activeAtEnd === mode) {
      state.lastSnapshot = scanner;
      state.lastSnapshotMode = mode;
    } else {
      // Do not publish an analysis built for the previous environment.
      state.lastSnapshot = null;
      state.lastSnapshotMode = null;
    }
    state.lastCycleAt = new Date(now).toISOString();
    state.lastCycleMs = Date.now() - started;
    state.lastError = null;
    if (decisionStatus !== 'blocked') {
      await audit('agent', 'decision', 'trade_decisions', decisionRow.id, { decision, status: decisionStatus }, mode);
    }
    return {
      ok: true,
      source,
      mode,
      enabled,
      decision: decisionRow,
      decision_status: decisionStatus,
      signal,
      scanner,
      execution,
      reasons: decisionStatus === 'blocked' ? reasons : signal.reasons,
      cycle_ms: state.lastCycleMs,
    };
  } catch (error) {
    state.lastError = error.message;
    await logEvent('error', 'agent', 'Agent cycle failed.', { error: error.message });
    throw error;
  } finally {
    state.cycleInFlight = false;
  }
}

// Build clear operator alerts from the current risk and feed state. Pure so it
// can be tested without touching the database or the broker.
export function computeAgentAlerts({
  halted = false,
  haltReason = null,
  haltSince = null,
  emergencyLock = null,
  dailyLoss = null,
  marketOpen = false,
  feed = null,
  now = new Date(),
} = {}) {
  const alerts = [];
  if (emergencyLock?.active) {
    alerts.push({
      key: 'emergency_lock',
      type: 'emergency_lock',
      severity: 'critical',
      title: 'EMERGENCY LOCK ACTIVE',
      message: `All new trades are blocked. Reason: ${String(emergencyLock.reason || 'not recorded').replace(/\.$/, '')}.`,
      since: emergencyLock.since ?? null,
      active: true,
    });
  }
  if (halted) {
    alerts.push({
      key: 'trading_halt',
      type: 'trading_halt',
      severity: 'critical',
      title: 'TRADING HALTED',
      message: `The agent will not open new trades. Reason: ${String(haltReason || 'not recorded').replace(/\.$/, '')}.`,
      since: haltSince ? new Date(haltSince).toISOString() : null,
      active: true,
    });
  }
  if (dailyLoss?.loss_breached) {
    alerts.push({
      key: 'risk_breach',
      type: 'risk_breach',
      severity: 'critical',
      title: 'RISK BREACH · DAILY LOSS LIMIT',
      message: `Day P&L ₹${dailyLoss.day_pnl} reached the daily loss limit of ₹${dailyLoss.max_daily_loss}. New entries are blocked.`,
      since: null,
      active: true,
    });
  }
  if (marketOpen && feed) {
    const lastMessageMs = feed.last_message_at ? new Date(feed.last_message_at).getTime() : null;
    const ageSeconds = lastMessageMs ? Math.round((now.getTime() - lastMessageMs) / 1000) : null;
    if (!feed.connected) {
      alerts.push({
        key: 'feed_loss',
        type: 'feed_loss',
        severity: 'critical',
        title: 'MARKET FEED LOST',
        message: `The live NIFTY feed is disconnected during market hours${feed.last_error ? `: ${String(feed.last_error).replace(/\.$/, '')}` : ''}. The agent cannot evaluate entries.`,
        since: feed.last_message_at ? new Date(feed.last_message_at).toISOString() : null,
        active: true,
      });
    } else if (ageSeconds != null && ageSeconds > 120) {
      alerts.push({
        key: 'feed_loss',
        type: 'feed_loss',
        severity: 'critical',
        title: 'MARKET FEED STALE',
        message: `No live feed message for ${ageSeconds} seconds during market hours. The agent cannot evaluate entries.`,
        since: feed.last_message_at ? new Date(feed.last_message_at).toISOString() : null,
        active: true,
      });
    }
  }
  return alerts;
}

export async function getAgentStatus() {
  const started = Date.now();
  const mode = await getMode();
  const stateMode = mode === 'live' ? 'live' : 'paper';
  const [enabled, liveArmed, broker, positions, decisions, riskState, events] = await Promise.all([
    getAgentEnabled(), getLiveArmed(), brokerStatus(), getOpenPositions(stateMode), getRecentDecisions(25, stateMode),
    getRiskState(todayIst(), stateMode), recentEvents(30, stateMode),
  ]);
  let scanner = lastScannerSnapshotMode() === stateMode ? state.lastSnapshot : null;
  if (!scanner) {
    try {
      const analysis = await analyseMarket();
      scanner = analysis.scanner;
    } catch (error) {
      state.lastError = error.message;
    }
  }
  const riskRealised = Number(riskState.realised_pnl) || 0;
  const dailyLoss = await computeDailyPnl({ mode: stateMode, state: riskState, limits: riskState.limits });
  const emergencyLock = await getEmergencyLock();
  const unrealised = positions.reduce((sum, p) => sum + (p.unrealised_pnl ?? 0), 0);
  const deployed = positions.reduce((sum, p) => sum + Number(p.entry_price) * Number(p.quantity), 0);
  const limits = riskState.limits;
  const accountEquity = Number(riskState.equity ?? (limits.capital + riskRealised));
  const accountAvailable = Number(riskState.available_capital ?? Math.max(0, accountEquity - deployed));
  const capitalView = {
    configured: limits.capital,
    available: Math.round(accountAvailable * 100) / 100,
    equity: Math.round((stateMode === 'live' ? accountEquity : accountEquity + unrealised) * 100) / 100,
  };
  const spot = scanner?.spot ?? null;
  const marketOpen = isMarketOpen();
  const feed = angelFeed.status();
  const feedState = feed.connected ? 'LIVE' : (marketOpen ? (scanner?.feed?.state ?? 'STOPPED') : 'CLOSED');
  const actionable = Boolean(spot != null && marketOpen && (feed.connected || scanner?.spot_freshness?.status === 'FRESH'));
  const pnlRealisedToday = riskRealised;
  const positionList = positions.map((p) => ({
    ...p,
    unrealised_pnl: p.unrealised_pnl,
  }));
  const alerts = computeAgentAlerts({
    halted: Boolean(riskState.halted),
    haltReason: riskState.halt_reason ?? null,
    haltSince: riskState.updated_at ?? null,
    emergencyLock,
    dailyLoss,
    marketOpen,
    feed,
    now: new Date(),
  });

  const base = {
    mode,
    enabled,
    agent_state: !enabled ? 'PAUSED' : (state.lastCycleAt ? (marketOpen ? 'RUNNING' : 'IDLE') : 'STARTING'),
    live_armed: liveArmed,
    paper_switch_pending: false,
    ai_live_filter_enabled: false,
    capital: capitalView,
    trades: {
      today: Number(riskState.trades_opened),
      max: limits.max_trades_per_day,
      remaining: Math.max(0, limits.max_trades_per_day - Number(riskState.trades_opened)),
      wins: Number((await one(`SELECT wins, losses FROM daily_performance WHERE day = $1 AND mode = $2`, [todayIst(), mode]))?.wins ?? 0),
      losses: Number((await one(`SELECT wins, losses FROM daily_performance WHERE day = $1 AND mode = $2`, [todayIst(), mode]))?.losses ?? 0),
    },
    pnl: {
      realised_today: pnlRealisedToday,
      unrealised: Math.round(unrealised * 100) / 100,
    },
    daily_loss: {
      day_pnl: dailyLoss.day_pnl,
      realised_pnl: dailyLoss.realised_pnl,
      unrealised_net: dailyLoss.unrealised_net,
      max_daily_loss: dailyLoss.max_daily_loss,
      utilization_pct: dailyLoss.loss_utilization_pct,
      breached: dailyLoss.loss_breached,
    },
    risk_utilization: {
      risk_budget: limits.risk_budget,
      risk_per_trade_pct: limits.risk_per_trade_pct,
      emergency_lock: emergencyLock,
      reentry_blocked: Boolean(riskState.reentry_blocked && !limits.allow_reentry_after_stop),
    },
    positions: positionList,
    decisions,
    activity: events.map((row) => ({
      id: row.id, ts: row.ts, mode: row.mode ?? null, action: `${row.category}: ${row.message}`, detail: row.detail ? JSON.stringify(row.detail) : row.message,
    })),
    market: {
      spot,
      direction: scanner?.nifty_analysis?.direction ?? 'unknown',
      trend: scanner?.nifty_analysis?.output ?? 'UNKNOWN',
      volatility: scanner?.nifty_analysis?.volatility ?? 'UNKNOWN',
      pcr: scanner?.pcr?.value ?? null,
      pcr_details: scanner?.pcr ?? { status: 'UNAVAILABLE' },
      market_condition: scanner?.market_engines?.market_condition ?? null,
      trade_quality: scanner?.trade_quality ?? null,
      rejection_reasons: scanner?.final_decision?.rejection_reasons ?? [],
      feed_state: feedState,
      actionable,
      reasons: scanner?.signal?.reasons ?? [],
    },
    limits: {
      max_capital_per_trade: limits.max_capital_per_trade,
      max_daily_loss: limits.max_daily_loss,
      max_trades_per_day: limits.max_trades_per_day,
      max_consecutive_losses: limits.max_consecutive_losses,
      stop_loss_pct: limits.stop_loss_pct,
      target_pct: limits.target_pct,
      trailing_stop_pct: limits.trailing_stop_pct,
      trailing_mode: limits.trailing_mode,
      trail_activation_pct: limits.trail_activation_pct,
      risk_per_trade_pct: limits.risk_per_trade_pct,
      risk_budget: limits.risk_budget,
      max_holding_minutes: limits.max_holding_minutes,
      eod_exit_time: limits.eod_exit_time,
      quality_min_score: limits.quality_min_score,
    },
    risk_state: {
      trades_opened: riskState.trades_opened,
      consecutive_losses: riskState.consecutive_losses,
      realised_pnl: riskRealised,
      halted: riskState.halted,
      halt_reason: riskState.halt_reason,
      reentry_blocked: Boolean(riskState.reentry_blocked && !limits.allow_reentry_after_stop),
      last_exit_reason: riskState.last_exit_reason ?? null,
      lock_source: riskState.lock_source ?? null,
    },
    alerts,
    broker: { state: broker.state, configured: broker.configured },
    option_scanner: scanner,
    performance: {
      status_build_ms: Date.now() - started,
      analysis_ms: scanner?.performance?.analysis_ms ?? null,
      scanner_ms: scanner?.performance?.analysis_ms ?? null,
      last_cycle_ms: state.lastCycleMs,
    },
    last_cycle_at: state.lastCycleAt,
    last_error: state.lastError,
    session: marketSessionState(),
  };
  return base;
}

export async function runCycleManual({ execute = false } = {}) {
  return runCycle({ execute, source: 'manual' });
}

export async function agentConfigUpdate(body, actor = 'operator') {
  if (body.capital !== undefined) {
    const { setCapital, setMaxTradesPerDay } = await import('../risk.service.js');
    const mode = await getMode();
    if (mode === 'live') {
      const error = new Error('Live capital comes from Angel One RMS and cannot be changed manually.');
      error.status = 422;
      throw error;
    }
    await setCapital(body.capital, actor);
    if (body.max_trades_per_day !== undefined) await setMaxTradesPerDay(body.max_trades_per_day, actor);
  }
  if (body.max_trades_per_day !== undefined && body.capital === undefined) {
    const { setMaxTradesPerDay } = await import('../risk.service.js');
    await setMaxTradesPerDay(body.max_trades_per_day, actor);
  }
  if (body.enabled !== undefined) await setAgentEnabled(Boolean(body.enabled), actor);
  return getAgentConfig();
}

async function refreshQuotesForContracts(contracts) {
  const { refreshOptionQuotes } = await import('../market/optionchain.service.js');
  const expiry = contracts[0]?.expiry ?? null;
  await refreshOptionQuotes(expiry);
}

export function lastScannerSnapshot() {
  return state.lastSnapshot;
}

export function lastScannerSnapshotMode() {
  return state.lastSnapshotMode;
}

export function clearScannerSnapshot() {
  state.lastSnapshot = null;
  state.lastSnapshotMode = null;
}

