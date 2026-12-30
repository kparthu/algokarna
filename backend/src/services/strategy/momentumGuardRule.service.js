// Shared momentum guard rule. Pure, deterministic and mode independent.
// It compares the live entry premium with the close of the last closed candle
// using only the decision-time selection snapshot. PAPER and LIVE call this
// same function when the active strategy version enables the guard.
import { config } from '../../config.js';

export const STOP_LIKE_EXIT_REASONS = ['STOP_LOSS', 'TRAILING_STOP', 'BREAKEVEN_STOP'];
export const GUARD_SCOPES = ['all', 'reentry_after_stop'];
const CANDLE_MS = 5 * 60 * 1000;

function num(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number(Number(value).toFixed(digits));
}

function isoOrNull(ms) {
  return ms != null && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function isStopLikeExit(reason) {
  return STOP_LIKE_EXIT_REASONS.includes(String(reason || '').toUpperCase());
}

// Decision-time guard evaluation. Returns null only when the input is unusable
// (no selection or invalid decision time). Missing or stale market data is a
// block, never a pass.
export function evaluateMomentumGuardRule({
  mode = 'paper',
  now,
  selection,
  lastExitReason = null,
  thresholdPct = 5,
  scope = 'all',
  quoteLiveSeconds = config.quoteLiveSeconds,
  candleFreshSeconds = config.optionCandleFreshSeconds,
} = {}) {
  if (mode !== 'paper' && mode !== 'live') return null;
  if (!selection) return null;
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(nowMs)) return null;
  if (selection.instrument_token == null || !selection.symbol) return null;

  const contract = selection.analysis_contract ?? null;
  const analysis = contract?.analysis ?? null;
  const optionAnalysis = contract?.option_analysis ?? analysis?.option_analysis ?? selection.option_analysis ?? null;
  const threshold = num(thresholdPct) ?? 5;
  const quoteLimit = num(quoteLiveSeconds) ?? config.quoteLiveSeconds;
  const candleLimit = num(candleFreshSeconds) ?? config.optionCandleFreshSeconds;
  const guardScope = GUARD_SCOPES.includes(String(scope)) ? String(scope) : 'all';

  // Exact values used by the entry decision.
  const live = num(selection.premium); // selection.premium = ask ?? ltp used by the plan and order
  const close = num(
    analysis?.indicators?.last_close
      ?? contract?.indicators?.last_close
      ?? optionAnalysis?.indicators?.last_close
      ?? null,
  );
  const momentumPct = num(
    analysis?.option_momentum_pct
      ?? contract?.option_momentum_pct
      ?? optionAnalysis?.option_momentum_pct
      ?? null,
  );
  const quoteAtRaw = contract?.last_updated ?? null;
  const quoteAtMs = quoteAtRaw == null ? null : new Date(quoteAtRaw).getTime();
  const quoteAtValid = quoteAtMs != null && Number.isFinite(quoteAtMs);
  const candleAtRaw = analysis?.last_candle_at ?? optionAnalysis?.last_candle_at ?? null;
  const candleAtMs = candleAtRaw == null ? null : new Date(candleAtRaw).getTime();
  const candleAtValid = candleAtMs != null && Number.isFinite(candleAtMs);
  const recordedQuoteStatus = String(
    analysis?.quote_freshness?.status ?? contract?.freshness ?? contract?.quote_collection?.status ?? 'MISSING',
  ).toUpperCase();

  let dataStatus = 'OK';
  let blockReason = null;
  const setProblem = (status, reason) => {
    if (dataStatus === 'OK') {
      dataStatus = status;
      blockReason = reason;
    }
  };

  // 1. Live quote: presence, recorded freshness and exchange timestamp.
  if (recordedQuoteStatus === 'MISSING' || !contract) {
    setProblem('MISSING_QUOTE', 'The decision snapshot has no live option quote.');
  } else if (recordedQuoteStatus !== 'FRESH') {
    setProblem('STALE_QUOTE', `Quote freshness at decision time was ${recordedQuoteStatus}.`);
  }
  if (contract && !quoteAtValid) {
    setProblem('MISSING_QUOTE_TIMESTAMP', 'Quote exchange timestamp is missing or invalid.');
  }
  let quoteAge = null;
  if (quoteAtValid) {
    quoteAge = (nowMs - quoteAtMs) / 1000;
    if (quoteAtMs > nowMs) {
      setProblem('QUOTE_TIMESTAMP_IN_FUTURE', 'Quote exchange timestamp is after the decision time.');
      quoteAge = null;
    } else if (quoteAge > quoteLimit) {
      setProblem('STALE_QUOTE', `Quote age ${round(quoteAge, 3)}s is above the ${quoteLimit}s limit.`);
    }
  }

  // 2. Entry premium: must be a positive number.
  if (live == null || live <= 0) {
    setProblem('INVALID_PREMIUM', 'Live entry premium is missing, zero or invalid.');
  }

  // 3. Last closed candle: must exist, be closed, be fresh and have a valid close.
  let candleAge = null;
  if (!candleAtValid) {
    setProblem('MISSING_CANDLE', 'The decision snapshot has no last closed candle timestamp.');
  } else if (candleAtMs > nowMs) {
    setProblem('CANDLE_TIMESTAMP_IN_FUTURE', 'Candle timestamp is after the decision time.');
  } else {
    candleAge = (nowMs - candleAtMs) / 1000;
    if (candleAtMs + CANDLE_MS > nowMs) {
      setProblem('CANDLE_NOT_CLOSED', 'The last candle had not closed at the decision time.');
    } else if (candleAge > candleLimit) {
      setProblem('STALE_CANDLE', `Last closed candle started ${round(candleAge, 3)}s before the decision (limit ${candleLimit}s).`);
    }
  }
  if (close == null || close <= 0) {
    setProblem('INVALID_CANDLE_CLOSE', 'Last closed candle close is missing or invalid.');
  }

  // 4. Divergence: live entry premium against the last closed candle close.
  let divergencePct = null;
  if (live != null && live > 0 && close != null && close > 0) {
    divergencePct = Math.round(((live - close) / close) * 10000) / 100;
  }
  const priceWouldBlock = divergencePct != null && divergencePct <= -threshold;
  const isReentry = isStopLikeExit(lastExitReason);
  const applicable = guardScope !== 'reentry_after_stop' || isReentry;
  const dataProblem = dataStatus !== 'OK';
  const wouldBlock = applicable && (dataProblem || priceWouldBlock);
  if (dataStatus === 'OK' && priceWouldBlock) {
    blockReason = `Live premium ₹${round(live)} is ${round(Math.abs(divergencePct))}% below the last closed candle close ₹${round(close)} (threshold ${threshold}%).`;
  }

  return {
    mode,
    scope: guardScope,
    applicable,
    would_block: wouldBlock,
    data_status: dataStatus,
    block_reason: blockReason,
    reason: wouldBlock
      ? `Momentum guard (${guardScope === 'reentry_after_stop' ? 're-entry only' : 'all entries'}, ${threshold}%): ${blockReason}`
      : null,
    ts: new Date(nowMs).toISOString(),
    live_premium: live,
    live_quote_at: isoOrNull(quoteAtValid ? quoteAtMs : null),
    quote_freshness: recordedQuoteStatus,
    quote_age_seconds: round(quoteAge, 3),
    last_closed_candle_at: isoOrNull(candleAtValid ? candleAtMs : null),
    last_closed_close: close,
    candle_age_seconds: round(candleAge, 3),
    divergence_pct: divergencePct,
    signal_momentum_pct: momentumPct,
    momentum_source_candle_at: isoOrNull(candleAtValid ? candleAtMs : null),
    guard_threshold_pct: threshold,
    is_reentry_after_stop: isReentry,
    price_would_block: priceWouldBlock,
  };
}
