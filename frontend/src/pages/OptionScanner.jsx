import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { GhostButton, PageHead, Plate, StatusTag, statusText } from '../ui'
import './OptionScanner.css'

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 2,
})
const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })
const NORMAL_POLL_MS = 15_000
const MAX_RETRY_MS = 60_000

function price(value) {
  return value == null || !Number.isFinite(Number(value)) ? '—' : number.format(Number(value))
}

function quantity(value) {
  return value == null ? '—' : new Intl.NumberFormat('en-IN').format(value)
}

function time(value) {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime())
    ? '—'
    : parsed.toLocaleTimeString('en-GB', { hour12: false })
}

function ageLabel(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  const age = Number(value)
  if (age < -5) return 'CLOCK SKEW'
  if (age < 60) return `${Math.max(0, Math.round(age))}s`
  return `${Math.floor(age / 60)}m ${Math.round(age % 60)}s`
}

function tagKind(value) {
  const state = String(value ?? '').toUpperCase()
  if (['LIVE', 'FRESH', 'CALCULATED', 'READY', 'PASS', 'HEALTHY'].includes(state)) return 'online'
  if (['DELAYED', 'DEGRADED', 'RATE LIMITED', 'RATE_LIMITED', 'DATA RECOVERING', 'REFRESHING'].includes(state)) return 'degraded'
  if (['STALE', 'STALE DATA', 'OUTDATED', 'WAITING FOR CANDLE', 'WAITING_FOR_CANDLE', 'INSUFFICIENT_LOOKBACK'].includes(state)) return 'stale'
  if (['CLOSED', 'NO TRADE'].includes(state)) return 'closed'
  if (['CONNECTING', 'WAITING FOR DATA', 'PENDING', 'LOADING'].includes(state)) return 'pending'
  if (['DISCONNECTED', 'FAILED', 'API ERROR', 'BLOCKED', 'UNAVAILABLE', 'MISSING_HISTORICAL_DATA', 'INVALID_TIMESTAMP', 'INDICATOR_ERROR'].includes(state)) return 'offline'
  return 'unknown'
}

function SignalList({ items, empty }) {
  if (!items?.length) return <p className="osv2-empty">{empty}</p>
  return <ul className="osv2-signals">{items.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}</ul>
}

function Metric({ label, value, detail, state }) {
  return (
    <div className="osv2-metric">
      <span>{label}</span>
      <b>{value ?? '—'}</b>
      {detail && <small title={detail}>{statusText(state ?? detail)}</small>}
    </div>
  )
}

function SidePanel({ side, data }) {
  const contracts = data?.contracts ?? []
  const affordableFallback = contracts
    .filter((contract) => contract?.affordability?.status === 'PASS')
    .sort((a, b) => (Number(b?.premium ?? b?.executable_premium) || 0) - (Number(a?.premium ?? a?.executable_premium) || 0))[0] ?? null
  const selection = data?.selection?.symbol
    ? data.selection
    : affordableFallback
      ? {
          symbol: affordableFallback.symbol,
          expiry: affordableFallback.expiry,
          strike: affordableFallback.strike,
          premium: affordableFallback.premium ?? affordableFallback.executable_premium ?? affordableFallback.ltp,
          lots: affordableFallback.affordability?.lots ?? null,
          quantity: affordableFallback.affordability?.quantity ?? null,
          execution_affordability: affordableFallback.affordability ?? null,
          option_analysis: affordableFallback.option_analysis ?? null,
          status: 'HIGHEST AFFORDABLE',
          reason: affordableFallback.rejection_reason ?? 'No eligible contract passed every check; showing the highest affordable premium.',
        }
      : {
          symbol: 'NO AFFORDABLE CONTRACT',
          expiry: data?.expiry ?? null,
          status: 'NO AFFORDABLE CONTRACT',
          reason: 'No contract has a passing affordability status.',
          execution_affordability: null,
        }
  const optionAnalysis = selection.option_analysis ?? data?.option_analysis ?? {}
  const indicators = optionAnalysis.indicators ?? {}
  const quality = optionAnalysis.indicator_quality ?? {}
  const affordabilityCandidates = data?.candidate_diagnostics ?? selection.candidate_diagnostics ?? []
  const topCandidates = data?.top_candidates ?? []
  const directionScore = data?.nifty_direction_score
  const execution = data?.execution_eligibility ?? selection.execution_eligibility ?? 'FAIL'
  const label = side === 'CE' ? 'CALL' : 'PUT'

  return (
    <Plate title={`${label} · ${side}`} code={statusText(selection.status ?? 'WAITING FOR DATA')} className={`osv2-side osv2-side--${side.toLowerCase()}`}>
      <div className="osv2-candidate">
        <div>
          <span className="osv2-eyebrow">CANDIDATE</span>
          <b>{selection.symbol ?? 'NO CONTRACT SELECTED'}</b>
          <small>{selection.expiry ?? 'Expiry unavailable'}{selection.strike != null ? ` · ${price(selection.strike)} strike` : ''}</small>
        </div>
        <StatusTag status={execution === 'PASS' ? 'online' : 'offline'} text={execution === 'PASS' ? 'PASS' : 'PENDING'} />
      </div>

      <div className="osv2-side-metrics">
        <Metric label="NIFTY ALIGNMENT" value={directionScore == null ? '—' : `${directionScore}/100`} />
        <Metric label="OPTION TECHNICAL" value={data?.option_technical_score == null ? '—' : `${data.option_technical_score}/100`} />
        <Metric label="CONTRACT QUALITY" value={data?.contract_quality_score == null ? '—' : `${data.contract_quality_score}/100`} />
        <Metric label="PREMIUM" value={selection.premium == null ? '—' : inr.format(selection.premium)} />
        <Metric label="LOTS · QTY" value={selection.quantity == null ? '—' : `${selection.lots ?? '—'} · ${quantity(selection.quantity)}`} />
        <Metric label="MAX AFFORDABLE PREMIUM" value={selection.execution_affordability?.maximum_affordable_premium == null ? '—' : inr.format(selection.execution_affordability.maximum_affordable_premium)} />
        <Metric label="ONE-LOT TOTAL" value={selection.execution_affordability?.one_lot_total_cost == null ? '—' : inr.format(selection.execution_affordability.one_lot_total_cost)} detail={selection.execution_affordability?.reason} state={selection.execution_affordability?.status} />
        <Metric label="OPTION CANDLE" value={ageLabel(optionAnalysis.age_seconds)} state={optionAnalysis.readiness_status ?? optionAnalysis.data_quality_status} detail={optionAnalysis.readiness_reason ?? optionAnalysis.data_quality_reason} />
      </div>

      {/* Reason text hidden to keep the scanner view clean. Full blockers remain in the details below. */}

      <details className="osv2-details">
        <summary>TECHNICAL EVIDENCE · {optionAnalysis.candle_count ?? 0} CANDLES · LAST {time(optionAnalysis.last_candle_at)}</summary>
        <div className="osv2-indicators">
          <Metric label="EMA 7 / 21" value={`${price(indicators.ema7)} / ${price(indicators.ema21)}`} state={quality.ema7?.status} detail={quality.ema7?.reason} />
          <Metric label="SUPERTREND" value={price(indicators.supertrend_10_3)} state={quality.supertrend_10_3?.status} detail={quality.supertrend_10_3?.reason} />
          <Metric label="RSI 14" value={price(indicators.rsi14)} state={quality.rsi14?.status} detail={quality.rsi14?.reason} />
          <Metric label="MACD HIST" value={price(indicators.macd_histogram)} state={quality.macd_histogram?.status} detail={quality.macd_histogram?.reason} />
          <Metric label="VWAP" value={price(indicators.vwap)} state={quality.vwap?.status} detail={quality.vwap?.reason} />
          <Metric label="PREMIUM MOMENTUM" value={indicators.premium_momentum_5_pct == null ? '—' : `${price(indicators.premium_momentum_5_pct)}%`} state={quality.premium_momentum_5_pct?.status} detail={quality.premium_momentum_5_pct?.reason} />
        </div>
        <div className="osv2-evidence">
          <div><span>SUPPORTING SIGNALS</span><SignalList items={data?.supporting_signals} empty="No supporting rule votes." /></div>
          <div><span>CONFLICTING SIGNALS</span><SignalList items={data?.conflicting_signals} empty="No opposing directional votes." /></div>
        </div>
      </details>

      <details className="osv2-details" open>
        <summary>BEST ELIGIBLE {side} CANDIDATES · {topCandidates.length} OF TOP 3</summary>
        {topCandidates.length === 0 ? (
          <p className="osv2-empty">No eligible {side} contract passed every mandatory filter.</p>
        ) : (
          <div className="osv2-table-wrap">
            <table className="osv2-table">
              <thead><tr><th>RANK · CONTRACT</th><th>PREMIUM</th><th>MONEYNESS</th><th>1-LOT TOTAL</th><th>TECH / QUALITY</th><th>ENTRY</th></tr></thead>
              <tbody>
                {topCandidates.map((candidate, index) => (
                  <tr key={candidate.instrument_token}>
                    <td><b>{index + 1}. {candidate.symbol ?? '—'}</b><small>{price(candidate.strike)} · {candidate.expiry ?? '—'}{candidate.strike_suitability?.moneyness ? ` · ${candidate.strike_suitability.moneyness}` : ''}</small></td>
                    <td>{price(candidate.executable_premium ?? candidate.ask ?? candidate.ltp)}</td>
                    <td>{candidate.strike_suitability?.otm_pct == null ? '—' : `${price(candidate.strike_suitability.otm_pct)}% OTM`}<small>{candidate.strike_suitability?.breakeven_move_pct == null ? '' : `Move ${price(candidate.strike_suitability.breakeven_move_pct)}% to breakeven`}</small></td>
                    <td>{candidate.affordability?.one_lot_total_cost == null ? '—' : inr.format(candidate.affordability.one_lot_total_cost)}<small>Ask × {candidate.lot_size ?? '—'}</small></td>
                    <td>{candidate.option_technical_score ?? '—'} / {candidate.contract_quality_score ?? '—'}<small>Suitability {candidate.suitability_score ?? '—'}</small></td>
                    <td className="osv2-pass">PASS</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>

      <details className="osv2-details">
        <summary>ONE-LOT AFFORDABILITY · {affordabilityCandidates.length} CONTRACTS</summary>
        {affordabilityCandidates.length === 0 ? (
          <p className="osv2-empty">No current contract quote diagnostics are available.</p>
        ) : (
          <div className="osv2-table-wrap">
            <table className="osv2-table">
              <thead><tr><th>CONTRACT · TOKEN</th><th>QUOTE</th><th>ASK · CAP</th><th>LOT · TOTAL COST</th><th>DECISION</th></tr></thead>
              <tbody>
                {affordabilityCandidates.map((candidate) => (
                  <tr key={candidate.instrument_token ?? candidate.symbol}>
                    <td><b>{candidate.symbol ?? '—'}</b><small>{price(candidate.strike)} · {candidate.expiry ?? '—'} · {candidate.instrument_token ?? 'token unavailable'}</small></td>
                    <td>{ageLabel(candidate.age_seconds)}<small>{time(candidate.quote_ts)}</small></td>
                    <td>{price(candidate.ask)} / {price(candidate.maximum_affordable_premium)}</td>
                    <td>{candidate.one_lot_cost == null ? '—' : inr.format(candidate.one_lot_cost)}<small>Total {candidate.one_lot_total_cost == null ? '—' : inr.format(candidate.one_lot_total_cost)}</small></td>
                    <td className={candidate.affordability_status === 'PASS' && candidate.status === 'PASS' ? 'osv2-pass' : 'osv2-fail'}>
                      {candidate.affordability_status ?? candidate.status}
                      {candidate.reason && <small title={candidate.reason}>{candidate.reason}</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>

      <details className="osv2-details">
        <summary>CONTRACT UNIVERSE · {data?.contracts_scanned ?? contracts.length} SCANNED · {data?.affordable_contract_count ?? 0} AFFORDABLE · {data?.technical_eligible_count ?? 0} TECHNICALLY ELIGIBLE</summary>
        {contracts.length === 0 ? (
          <p className="osv2-empty">No contract rows are available for this side.</p>
        ) : (
          <div className="osv2-table-wrap">
            <table className="osv2-table">
              <thead><tr><th>CONTRACT</th><th>LTP</th><th>BID / ASK</th><th>QUOTE AGE</th><th>OPTION CANDLES</th><th>QUALITY</th><th>ENTRY</th></tr></thead>
              <tbody>
                {contracts.map((contract) => (
                  <tr key={contract.instrument_token}>
                    <td><b>{contract.symbol ?? '—'}</b><small>{price(contract.strike)} · {contract.expiry ?? '—'}</small></td>
                    <td>{price(contract.ltp)}</td>
                    <td>{price(contract.bid)} / {price(contract.ask)}</td>
                    <td>{ageLabel(contract.age_seconds)}</td>
                    <td>{contract.option_analysis?.candle_count ?? 0} · {ageLabel(contract.option_analysis?.age_seconds)}</td>
                    <td>{statusText(contract.option_analysis?.readiness_status ?? contract.option_analysis?.data_quality_status ?? contract.freshness ?? 'WAITING FOR DATA')}</td>
                    <td className={contract.execution_eligibility === 'PASS' ? 'osv2-pass' : 'osv2-fail'}>
                      {contract.execution_eligibility ?? 'FAIL'}
                      {contract.rejection_reason && <small title={contract.rejection_reason}>{contract.rejection_reason}</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </details>
    </Plate>
  )
}

export default function OptionScanner({ mode, streamConnected, streamError, onRunCycle, busy }) {
  const [snapshot, setSnapshot] = useState(null)
  const [apiState, setApiState] = useState('connecting')
  const [apiError, setApiError] = useState(null)
  const [lastSuccessAt, setLastSuccessAt] = useState(null)
  const [now, setNow] = useState(Date.now())
  const mounted = useRef(false)
  const inFlight = useRef(false)
  const hasSnapshot = useRef(false)
  const retryCount = useRef(0)
  const timer = useRef(null)

  const loadSnapshot = useCallback(async () => {
    if (inFlight.current) return false
    inFlight.current = true
    if (mounted.current) setApiState(hasSnapshot.current ? 'refreshing' : 'connecting')
    try {
      const next = await api.agentScanner()
      if (!next || typeof next !== 'object') throw new Error('Scanner API returned an invalid response.')
      retryCount.current = 0
      hasSnapshot.current = true
      if (mounted.current) {
        setSnapshot(next)
        setApiState('online')
        setApiError(null)
        setLastSuccessAt(Date.now())
      }
      return true
    } catch (cause) {
      retryCount.current += 1
      if (mounted.current) {
        setApiState('degraded')
        setApiError(cause?.message || 'Scanner service is unavailable.')
      }
      return false
    } finally {
      inFlight.current = false
    }
  }, [])

  useEffect(() => {
    if (mounted.current) loadSnapshot()
  }, [mode, loadSnapshot])

  const poll = useCallback(async () => {
    if (timer.current) window.clearTimeout(timer.current)
    const succeeded = await loadSnapshot()
    const delay = succeeded
      ? NORMAL_POLL_MS
      : Math.min(MAX_RETRY_MS, 5_000 * (2 ** Math.min(retryCount.current - 1, 4)))
    if (mounted.current) timer.current = window.setTimeout(poll, delay)
  }, [loadSnapshot])

  useEffect(() => {
    mounted.current = true
    poll()
    const clock = window.setInterval(() => setNow(Date.now()), 1000)
    return () => {
      mounted.current = false
      if (timer.current) window.clearTimeout(timer.current)
      window.clearInterval(clock)
    }
  }, [poll])

  const scan = snapshot
  const feed = scan?.feed ?? {}
  const nifty = scan?.nifty_analysis ?? {}
  const collector = scan?.performance?.option_candle_collector ?? {}
  const finalDecision = scan?.final_decision ?? {}
  const capturedAt = scan?.captured_at ?? scan?.calculated_at
  const capturedMs = capturedAt ? new Date(capturedAt).getTime() : NaN
  const scanAge = Number.isFinite(capturedMs) ? (now - capturedMs) / 1000 : null
  // The agent runs a new scan every 30s by default and this page polls every
  // 15s, so a normal scan can be up to ~45s old before the next one arrives.
  // Warn only when a full scan cycle has been missed.
  const scanIsStale = scanAge == null || scanAge < -5 || scanAge > 60
  const feedState = String(feed.state ?? 'UNAVAILABLE').toUpperCase()
  const feedIsLive = feedState === 'LIVE'
  const historyState = nifty.history_sync?.status ?? nifty.status ?? 'WAITING FOR DATA'
  const apiStatusText = apiState === 'online' ? 'SCANNER API ONLINE' : apiState === 'refreshing' ? 'REFRESHING SCAN' : apiState === 'degraded' ? 'SCANNER API DEGRADED' : 'CONNECTING TO SCANNER'
  const blockers = finalDecision.rejection_reasons ?? []
  const openPosition = finalDecision.open_position ?? null
  const decisionContract = openPosition ?? (finalDecision.entry_eligible ? finalDecision.selected_contract : null)

  return (
    <div className={`page-block option-scanner-v2${feedIsLive ? ' option-scanner-v2--live' : ''}`}>
      <div className={`osv2-radar${feedIsLive ? ' osv2-radar--active' : ''}`} aria-hidden="true">
        <span className="osv2-radar__sweep" />
      </div>
      <PageHead
        eyebrow="LIVE MARKET DATA · NIFTY OPTIONS"
        title="OPTION SCANNER"
        sub="Verified index and option data, independent CE/PE evaluation, and explicit entry blockers."
        actions={
          <>
            <StatusTag status={mode === 'paper' ? 'pending' : 'offline'} text={String(mode ?? 'paper').toUpperCase()} />
            <StatusTag status={tagKind(feedState)} text={`FEED ${statusText(feedState)}`} />
            <GhostButton onClick={poll} disabled={['connecting', 'refreshing'].includes(apiState)}>REFRESH SCAN</GhostButton>
            <GhostButton onClick={onRunCycle} disabled={busy} className="osv2-run-cycle">
              {busy ? 'RUNNING CYCLE' : 'RUN AGENT CYCLE'}
            </GhostButton>
          </>
        }
      />

      <div className={`osv2-api-banner osv2-api-banner--${apiState}`}>
        <StatusTag status={apiState === 'online' ? 'online' : apiState === 'degraded' ? 'degraded' : 'pending'} text={apiStatusText} />
        <span>
          {apiError
            ? `${apiError}${scan ? ` Last successful scan was ${ageLabel(scanAge)} ago; it is not current.` : ''}`
            : `Last successful scanner response ${time(lastSuccessAt ? new Date(lastSuccessAt).toISOString() : null)}.`}
        </span>
        {streamError && <small>Agent stream: {streamError.message ?? 'disconnected'}.</small>}
      </div>

      <div className="osv2-health-grid">
        <div className="osv2-health">
          <span>LIVE FEED</span>
          <b>{statusText(feedState)}</b>
          <small>{feed.last_tick_at ? `Last tick ${time(feed.last_tick_at)}` : feed.reason ?? 'Waiting for a verified tick.'}</small>
        </div>
        <div className="osv2-health">
          <span>NIFTY SPOT</span>
          <b>{scan?.spot == null ? '—' : inr.format(scan.spot)}</b>
          <small>{feed.subscribed_option_tokens ?? 0} option contracts subscribed</small>
        </div>
        <div className="osv2-health">
          <span>NIFTY CANDLES</span>
          <b>{statusText(historyState)}</b>
          <small>{nifty.candle_count ?? 0} bars · age {ageLabel(nifty.candle_age_seconds)} · limit 600s</small>
        </div>
        <div className="osv2-health">
          <span>EXPIRY · LAST SCAN</span>
          <b>{scan?.expiry ?? '—'}</b>
          <small>{scanAge == null ? 'No scan received' : `Calculated ${ageLabel(scanAge)} ago · ${time(capturedAt)}`}</small>
        </div>
        <div className="osv2-health">
          <span>COLLECTOR · HISTORY COOLDOWN</span>
          <b>{collector.collector_status ?? (collector.running ? 'RUNNING' : 'STOPPED')}</b>
          <small>{collector.history_cooldown_seconds > 0 ? `${Math.ceil(collector.history_cooldown_seconds)}s until retry` : collector.degraded_reason ?? collector.last_error ?? 'No active history cooldown'}</small>
        </div>
      </div>

      {scanIsStale && scan && (
        <div className="osv2-warning" role="status">
          This scan is {ageLabel(scanAge)} old. Candidate details are retained for diagnosis only; do not treat them as current entry signals.
        </div>
      )}

      <Plate title="CURRENT DECISION" code={statusText(finalDecision.status ?? (finalDecision.entry_eligible ? 'SIGNAL FOUND' : 'NO SIGNAL'))} className="osv2-decision-plate">
        <div className="osv2-decision">
          <div className={`osv2-decision-mark ${finalDecision.entry_eligible ? 'osv2-decision-mark--pass' : ''}`}>
            <span>{finalDecision.decision?.replaceAll('_', ' ') ?? 'WAITING FOR SCAN'}</span>
            <b>{finalDecision.confidence == null ? '—' : `${finalDecision.confidence}/100`}</b>
            <small>{finalDecision.confidence_kind ?? 'Directional alignment; not a win probability.'}</small>
          </div>
          <div className="osv2-decision-contract">
            <span>{openPosition ? 'OPEN POSITION' : 'SELECTED CONTRACT'}</span>
            <b>{decisionContract?.symbol ?? 'NONE'}</b>
            <small>{openPosition
              ? `${price(openPosition.strike)} strike · entry ${price(openPosition.entry_price)} · current ${price(openPosition.current_price)} · stop ${price(openPosition.stop_loss)} · target ${price(openPosition.target)}`
              : (finalDecision.entry_eligible && decisionContract
                ? `${price(decisionContract.strike)} strike · ${decisionContract.expiry} · ask ${inr.format(decisionContract.premium)}`
                : 'No order is eligible from this scan.')}</small>
          </div>
          <div className="osv2-blockers">
            <span>{openPosition ? 'OPEN POSITION' : (finalDecision.entry_eligible ? 'ENTRY STATUS' : 'WHY NO ENTRY')}</span>
            {openPosition
              ? <p>{blockers[0] ?? 'A position is open. The app is managing the stop, target and trailing stop.'}</p>
              : (finalDecision.entry_eligible
                ? <p>All current market, feed, quote, affordability, and risk checks passed. Execution still follows the selected {String(mode ?? 'paper').toUpperCase()} mode.</p>
                : <SignalList items={blockers.slice(0, 5)} empty="Waiting for current market and contract checks." />)}
          </div>
        </div>
      </Plate>

      <div className="osv2-sides">
        <SidePanel side="CE" data={scan?.contracts?.CE} />
        <SidePanel side="PE" data={scan?.contracts?.PE} />
      </div>

      <details className="osv2-diagnostics">
        <summary>DATA PIPELINE DIAGNOSTICS</summary>
        <div className="osv2-diagnostics-grid">
          <Metric label="NIFTY HISTORY" value={statusText(historyState)} detail={nifty.history_sync?.reason} />
          <Metric label="LAST HISTORY SUCCESS" value={time(nifty.history_sync?.last_success_at)} detail={nifty.history_sync?.last_api_error} />
          <Metric label="ANGEL ONE API" value={collector.smartapi?.status ?? 'UNKNOWN'} detail={collector.api_status_reason} />
          <Metric label="HISTORY RETRY" value={time(collector.smartapi?.endpoints?.historical?.next_retry_at)} detail={collector.smartapi?.endpoints?.historical?.status_reason} />
          <Metric label="LAST QUOTE SUCCESS" value={time(collector.quote_api_last_success_at)} detail={collector.quote_api_last_error} />
          <Metric label="AGENT STREAM" value={streamConnected ? 'CONNECTED' : 'DISCONNECTED'} detail={streamError?.message} />
          <Metric label="OPTION SUBSCRIPTIONS" value={`${feed.subscribed_option_tokens ?? 0} / 42`} detail={feed.subscription_error ?? `Generation ${feed.subscription_generation ?? 0}; updated ${time(feed.subscription_updated_at)}`} />
        </div>
        <div className="osv2-family-diagnostics">
          <div className="osv2-family-heading">
            <b>SIGNAL FAMILY AGREEMENT</b>
            <small>
              {nifty.signal_quorum?.agreeing ?? 0} / {nifty.signal_quorum?.required ?? 2} independent families
              {nifty.signal_quorum?.direction ? ` · ${statusText(nifty.signal_quorum.direction)}` : ''}
            </small>
          </div>
          {(nifty.signal_families ?? []).length === 0 ? (
            <p className="osv2-empty">No current family evaluation is available.</p>
          ) : (
            <div className="osv2-table-wrap">
              <table className="osv2-table">
                <thead><tr><th>SIGNAL FAMILY</th><th>DIRECTION</th><th>STATUS</th><th>ACTUAL REASONS</th></tr></thead>
                <tbody>
                  {nifty.signal_families.map((family) => (
                    <tr key={family.family}>
                      <td><b>{statusText(family.family)}</b><small>{(family.strategies ?? []).join(', ')}</small></td>
                      <td>{statusText(family.direction)}</td>
                      <td>{statusText(family.status)}</td>
                      <td>{(family.reasons ?? []).join(' · ') || 'No strategy reason was returned.'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        {nifty.history_sync?.reason && <p className="osv2-diagnostic-reason">{nifty.history_sync.reason}</p>}
      </details>
      <p className="osv2-footnote">
        Data source: Angel One historical candles and verified live ticks. Stale or missing data blocks entry; the scanner does not synthesize prices, Greeks, or success probabilities.
      </p>
    </div>
  )
}
