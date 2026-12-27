import { useState } from 'react'
import { memo } from 'react'
import { useSearchParams } from 'react-router-dom'
import { retainUnchanged, useAgentStream } from '../agentStream'
import { api } from '../api'
import { useCommandData } from '../data'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag, statusText } from '../ui'
import OptionScanner from './OptionScanner'

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
})
const num = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })

const VIEWS = ['overview', 'option-scanner', 'live-position', 'market-analysis', 'ai-activity', 'trade-history']

const READINESS_TAG = {
  READY: 'online',
  FRESH: 'online',
  STALE: 'stale',
  OUTDATED: 'stale',
  PENDING: 'pending',
  MISSING: 'offline',
  INVALID: 'offline',
  'RATE LIMITED': 'degraded',
  'DATA RECOVERING': 'degraded',
  CLOSED: 'closed',
  BLOCKED: 'offline',
  FAILED: 'offline',
  'NO SIGNAL': 'closed',
  'NOT READY': 'offline',
}

function money(value) {
  return value == null ? '—' : inr.format(value)
}

function price(value) {
  return value == null ? '—' : num.format(value)
}

function count(value) {
  return value == null ? '—' : new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(value)
}

function clockTime(value) {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? '—' : parsed.toLocaleTimeString('en-GB', { hour12: false })
}

function istDateTime(value) {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime())
    ? '—'
    : parsed.toLocaleString('en-GB', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
}

function metric(value) {
  return value == null || !Number.isFinite(Number(value)) ? '—' : num.format(Number(value))
}

function DataMetric({ label, value, quality, suffix = '' }) {
  const status = statusText(quality?.status ?? (value == null ? 'WAITING FOR DATA' : 'CALCULATED'))
  const display = value == null || !Number.isFinite(Number(value))
    ? '—'
    : `${num.format(Number(value))}${suffix}`
  const title = [status, quality?.reason, quality?.last_updated ? `Updated ${clockTime(quality.last_updated)}` : 'No successful update'].filter(Boolean).join(' · ')
  return (
          <span className={`scanner-data-metric scanner-data-metric--${status.toLowerCase().replaceAll(' ', '-')}`} title={title}>
      <small>{label}</small>
      <strong>{display}</strong>
      <em>{status}</em>
    </span>
  )
}

function scoreLabel(value) {
  return value == null ? '—' : `${value}/100`
}

function signalList(values, emptyText) {
  return values?.length ? (
    <ul className="scanner-signals">
      {values.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}
    </ul>
  ) : <span className="scanner-empty">{emptyText}</span>
}

const OptionOpportunity = memo(function OptionOpportunity({ side, data }) {
  const name = side === 'CE' ? 'CALL · CE' : 'PUT · PE'
  const selection = data?.selection
  const optionRead = selection?.option_analysis ?? data?.option_analysis
  const analysisContract = selection?.symbol ? selection : data?.analysis_contract
  const optionIndicators = optionRead?.indicators ?? {}
  const optionQuality = optionRead?.indicator_quality ?? {}
  const hasDirectionScore = data?.nifty_direction_score != null
  return (
    <section className={`option-opportunity option-opportunity--${side.toLowerCase()}`}>
      <div className="option-opportunity-head">
        <div>
          <span className="scanner-kicker">{name}</span>
          <strong>{hasDirectionScore ? scoreLabel(data.nifty_direction_score) : '—'}</strong>
        </div>
        <span className="scanner-category">{data?.category ?? 'NO RULE DATA'}</span>
      </div>
      <p className="scanner-score-note">{hasDirectionScore
        ? `NIFTY DIRECTION ALIGNMENT · ${data?.votes_for ?? 0}/${data?.rules_evaluated ?? 0} independent families · not a win probability`
        : `LEGACY RULE SCORE · ${data?.votes_for ?? 0}/${data?.rules_evaluated ?? 0} active rules · not a win probability`}</p>
      <div className="scanner-score-strip">
        <div><span>NIFTY DIRECTION</span><b>{scoreLabel(data?.nifty_direction_score)}</b></div>
        <div><span>OPTION TECHNICAL</span><b>{scoreLabel(selection?.option_technical_score ?? data?.option_technical_score)}</b></div>
        <div><span>CONTRACT QUALITY</span><b>{scoreLabel(selection?.contract_quality_score ?? data?.contract_quality_score)}</b></div>
        <div><span>EXECUTION ELIGIBILITY</span><b className={data?.execution_eligibility === 'PASS' ? 'scanner-pass' : 'scanner-fail'}>{data?.execution_eligibility ?? 'FAIL'}</b></div>
      </div>
      <div className="scanner-selection">
        <div className="scanner-selection-head">
          <b>{selection?.status ?? 'SCANNING'}</b>
          <span>{selection?.expiry ?? 'EXPIRY —'} · SCANNED {data?.contracts_scanned ?? data?.contract_count ?? 0} · AFFORDABLE {data?.affordable_contract_count ?? 0} · TOP 3 {data?.candidate_shortlist_count ?? 0} · TECH ELIGIBLE {data?.technical_eligible_count ?? 0}</span>
        </div>
        {selection?.symbol ? (
          <div className="scanner-selected-contract">
            <strong>{selection.symbol}</strong>
            <span>₹{price(selection.premium)} · {selection.lots ?? '—'} LOT · {count(selection.quantity)} QTY</span>
          </div>
        ) : null}
        <p>{selection?.symbol
          ? 'Affordable contract selected; execution still requires fresh technical and risk checks.'
          : (selection?.reason ?? 'Waiting for contract evaluation.').split(/[.;]/, 1)[0].slice(0, 150)}</p>
      </div>
      <details className="scanner-data-details" open>
        <summary>TECHNICALS, SIGNALS AND CONTRACT DETAILS</summary>
      <div className="scanner-indicator-block">
        <b>OPTION DERIVED · {analysisContract?.symbol ?? 'NO CONTRACT CHART'} · {analysisContract?.role === 'DIAGNOSTIC_ONLY_NO_ELIGIBLE_CONTRACT' ? 'DIAGNOSTIC ONLY' : null} · {statusText(optionRead?.status ?? 'WAITING FOR DATA')} · DATA {statusText(optionRead?.data_quality_status ?? 'WAITING FOR DATA')}</b>
        <div>
          <DataMetric label="EMA 7" value={optionIndicators.ema7} quality={optionQuality.ema7} />
          <DataMetric label="EMA 21" value={optionIndicators.ema21} quality={optionQuality.ema21} />
          <DataMetric label="SUPERTREND" value={optionIndicators.supertrend_10_3} quality={optionQuality.supertrend_10_3} />
          <DataMetric label="VWAP" value={optionIndicators.vwap} quality={optionQuality.vwap} />
          <DataMetric label="MACD HIST" value={optionIndicators.macd_histogram} quality={optionQuality.macd_histogram} />
          <DataMetric label="RSI 14" value={optionIndicators.rsi14} quality={optionQuality.rsi14} />
          <DataMetric label="ADX 14" value={optionIndicators.adx14} quality={optionQuality.adx14} />
          <DataMetric label="DI+ 14" value={optionIndicators.di_plus14} quality={optionQuality.di_plus14} />
          <DataMetric label="DI- 14" value={optionIndicators.di_minus14} quality={optionQuality.di_minus14} />
          <DataMetric label="VOLUME RATIO" value={optionIndicators.volume_ratio20} quality={optionQuality.volume_ratio20} suffix="×" />
          <DataMetric label="VOLUME ACCEL" value={optionIndicators.volume_acceleration_pct} quality={optionQuality.volume_acceleration_pct} suffix="%" />
          <DataMetric label="PREMIUM MOMENTUM" value={optionIndicators.premium_momentum_5_pct} quality={optionQuality.premium_momentum_5_pct} suffix="%" />
          <DataMetric label="IV" value={optionIndicators.implied_volatility} quality={optionQuality.implied_volatility} suffix="%" />
          <DataMetric label="DELTA" value={optionIndicators.delta} quality={optionQuality.delta} />
          <DataMetric label="GAMMA" value={optionIndicators.gamma} quality={optionQuality.gamma} />
          <DataMetric label="THETA" value={optionIndicators.theta} quality={optionQuality.theta} />
          <DataMetric label="VEGA" value={optionIndicators.vega} quality={optionQuality.vega} />
        </div>
        <small>{statusText(optionRead?.greeks_status ?? 'WAITING FOR DATA: Angel One optionGreek values are not estimated.')}</small>
        <small>LAST OPTION CANDLE {clockTime(optionRead?.last_candle_at)} · GREEKS {clockTime(optionRead?.greeks_ts)} · HOVER A STATUS FOR ITS REASON</small>
      </div>
      <div className="scanner-evidence-grid">
        <div><span>SUPPORTING SIGNALS</span>{signalList(data?.supporting_signals, 'No supporting rule votes.')}</div>
        <div><span>CONFLICTING SIGNALS</span>{signalList(data?.conflicting_signals, 'No opposing directional votes.')}</div>
      </div>
      {data?.missing_data?.length > 0 && (
        <div className="scanner-missing">
          <span>DATA GAPS</span>{signalList(data.missing_data, '—')}
        </div>
      )}
      </details>
      <details className="scanner-contract-details">
        <summary>{data?.contracts_scanned ?? data?.contract_count ?? 0} SCANNED · {data?.affordable_contract_count ?? 0} AFFORDABLE · TOP 3 {data?.candidate_shortlist_count ?? 0} · {data?.technical_eligible_count ?? 0} TECHNICALLY ELIGIBLE · VIEW AFFORDABLE CONTRACTS</summary>
        {!data?.contracts?.length ? (
          <p className="plate-note">No contract rows are available for this expiry.</p>
        ) : (
          <div className="scanner-table-scroll">
            <table className="scanner-contract-table">
              <thead><tr>
                <th>STATE</th><th>SYMBOL · TOKEN</th><th>STRIKE · EXPIRY</th>
                <th>LTP</th><th>BID / ASK</th><th>OI · ΔOI</th><th>VOLUME</th>
                <th>IV · GREEKS</th><th>OPTION CHART · OWN CANDLES</th><th>TECHNICAL</th><th>QUALITY</th><th>AFFORDABILITY</th><th>EXECUTION</th><th>UPDATED</th>
              </tr></thead>
              <tbody>{data.contracts.map((contract) => (
                <tr key={contract.instrument_token}>
                  <td><span className={`scanner-state scanner-state--${String(contract.status || '').toLowerCase().replaceAll('_', '-')}`}>
                    {contract.currently_holding ? 'HOLDING' : String(contract.status || 'REJECTED').replaceAll('_', ' ').toUpperCase()}
                  </span><small>{statusText(contract.subscription_status ?? (contract.currently_monitoring ? 'SUBSCRIBE REQUESTED' : 'NOT SUBSCRIBED'))} · {statusText(contract.freshness ?? 'NO QUOTE')}</small>
                    {contract.rejection_reason && <small title={contract.rejection_reason}>{contract.rejection_reason}</small>}
                  </td>
                  <td><b>{contract.symbol ?? '—'}</b><small>TOKEN {contract.instrument_token ?? '—'}</small></td>
                  <td>{price(contract.strike)}<small>{contract.expiry ?? '—'}</small></td>
                  <td>{price(contract.ltp)}<small title={contract.quote_collection?.reason}>{statusText(contract.quote_collection?.status ?? contract.freshness ?? 'WAITING FOR DATA')}</small></td>
                  <td>{price(contract.bid)} / {price(contract.ask)}</td>
                  <td>{count(contract.open_interest)}<small>{contract.change_in_open_interest == null ? 'ΔOI —' : `ΔOI ${count(contract.change_in_open_interest)}`}</small></td>
                  <td>{count(contract.traded_volume)}</td>
                  <td>
                    <small>IV {contract.implied_volatility == null ? '—' : `${metric(contract.implied_volatility)}%`}</small>
                    <small>
                      Δ {metric(contract.greeks?.delta)} · Γ {metric(contract.greeks?.gamma)} · Θ {metric(contract.greeks?.theta)} · Vega {metric(contract.greeks?.vega)}
                    </small>
                  </td>
                  <td>
                    <b>{statusText(contract.option_analysis?.status ?? 'WAITING FOR DATA')}</b>
                    <small title={(contract.option_analysis?.unavailable_fields ?? []).join(' · ')}>DATA {statusText(contract.option_analysis?.data_quality_status ?? 'WAITING FOR DATA')}</small>
                    <small>EMA {price(contract.option_analysis?.indicators?.ema7)} / {price(contract.option_analysis?.indicators?.ema21)} · ST {price(contract.option_analysis?.indicators?.supertrend_10_3)}</small>
                    <small>VWAP {price(contract.option_analysis?.indicators?.vwap)} · MACD {price(contract.option_analysis?.indicators?.macd_histogram)}</small>
                    {contract.signal_relationship && contract.signal_relationship !== 'NO DIRECTIONAL DIVERGENCE' && contract.signal_relationship !== 'OPTION MOMENTUM UNAVAILABLE' ? <small>{contract.signal_relationship} · {contract.option_momentum_pct == null ? '—' : `${Number(contract.option_momentum_pct).toFixed(2)}%`}</small> : null}
                    <small>RSI {price(contract.option_analysis?.indicators?.rsi14)} · ADX {price(contract.option_analysis?.indicators?.adx14)} · DI+/- {price(contract.option_analysis?.indicators?.di_plus14)}/{price(contract.option_analysis?.indicators?.di_minus14)}</small>
                    <small>VOL RATIO {price(contract.option_analysis?.indicators?.volume_ratio20)}× · MOM {price(contract.option_analysis?.indicators?.premium_momentum_5_pct)}%</small>
                    <small>{contract.option_analysis?.candle_count ?? 0} CANDLES · AGE {contract.option_analysis?.age_seconds == null ? '—' : `${Math.round(contract.option_analysis.age_seconds)}s`}</small>
                    <small title={contract.option_analysis?.pipeline_diagnostics?.candle_collection?.reason}>COLLECTION {statusText(contract.option_analysis?.pipeline_diagnostics?.candle_collection?.status ?? 'WAITING FOR DATA')} · DB {statusText(contract.option_analysis?.pipeline_diagnostics?.candle_persistence?.status ?? 'WAITING FOR DATA')}</small>
                    <small title={contract.option_analysis?.pipeline_diagnostics?.history_sufficiency?.reason}>HISTORY {statusText(contract.option_analysis?.pipeline_diagnostics?.history_sufficiency?.status ?? 'WAITING FOR DATA')} · INDICATORS {statusText(contract.option_analysis?.pipeline_diagnostics?.indicator_calculation?.status ?? 'WAITING FOR DATA')}</small>
                    <small title={contract.option_analysis?.pipeline_diagnostics?.data_freshness?.reason}>CANDLE FRESHNESS {statusText(contract.option_analysis?.pipeline_diagnostics?.data_freshness?.status ?? 'WAITING FOR DATA')} · LAST {clockTime(contract.option_analysis?.last_candle_at)}</small>
                    <small title={Object.values(contract.greeks_data_quality ?? {}).map((item) => `${item.status}: ${item.reason}`).join(' · ')}>{statusText(contract.greeks_status ?? 'WAITING FOR DATA: Angel One optionGreek values are not estimated.')}</small>
                  </td>
                  <td>{contract.option_technical_score ?? '—'}/100</td>
                  <td>{contract.contract_quality_score ?? '—'}/100</td>
                  <td><b className={contract.affordability?.status === 'PASS' ? 'scanner-pass' : 'scanner-fail'}>{statusText(contract.affordability?.status ?? 'WAITING FOR DATA')}</b><small title={contract.affordability?.reason}>{contract.affordability?.reason ?? 'Affordability has not been evaluated.'}</small></td>
                  <td><b className={contract.execution_eligibility === 'PASS' ? 'scanner-pass' : 'scanner-fail'}>{contract.execution_eligibility ?? 'FAIL'}</b><small>{contract.execution_reason ?? contract.rejection_reason ?? 'Checks not passed.'}</small></td>
                  <td>{clockTime(contract.last_updated)}<small>{contract.age_seconds == null ? '—' : `${contract.age_seconds}s`}</small></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </details>
      <p className="scanner-calculated-at">CALCULATED {clockTime(data?.calculated_at)} · FRESH QUOTES AND AFFORDABILITY ARE REQUIRED FOR ENTRY</p>
    </section>
  )
})

export default function AgentTrading() {
  const { status, connected, error, refresh } = useAgentStream()
  const { readiness: rawReadiness } = useCommandData()
  const [searchParams] = useSearchParams()
  const requested = searchParams.get('view')
  const view = VIEWS.includes(requested) ? requested : 'overview'
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState(null)
  const [historyCount, setHistoryCount] = useState(null)

  const mode = status?.mode === 'live' ? 'live' : status?.mode === 'paper' ? 'paper' : null
  const activeMode = mode ?? 'paper'
  const readiness = rawReadiness && mode && rawReadiness.mode === mode ? rawReadiness : null
  const positions = (status?.positions ?? []).filter((row) => !row.mode || row.mode === activeMode)
  const trades = status?.trades ?? { today: 0, max: 0, remaining: 0 }
  const readinessMismatch = Boolean(status && readiness && (
    (status.mode && readiness.mode && status.mode !== readiness.mode)
    || (trades.today != null && readiness.today_trades != null && Number(trades.today) !== Number(readiness.today_trades))
  ))
  const pnl = status?.pnl ?? {}
  const indicatorDiagnostics = readiness?.option_indicator_diagnostics ?? []
  const capital = status?.capital ?? {}
  const market = status?.market ?? {}
  const modeDecisions = (status?.decisions ?? []).filter((row) => row.mode === activeMode)
  const modeActivity = (status?.activity ?? []).filter((row) => !row.mode || row.mode === activeMode)
  const latestDecision = modeDecisions[0]
  const scanner = status?.option_scanner?.mode && status.option_scanner.mode !== activeMode ? null : status?.option_scanner
  const finalDecision = scanner?.final_decision

  const run = async (fn) => {
    setBusy(true)
    setActionError(null)
    try {
      await fn()
      await refresh()
    } catch (cause) {
      setActionError(cause.message || 'Action failed.')
    } finally {
      setBusy(false)
    }
  }

  const fetchBacktestHistory = () =>
    run(async () => {
      const result = await api.marketFetchCandles('FIVE_MINUTE', 5)
      setHistoryCount(result.count ?? 0)
    })

  if (view === 'option-scanner') {
    return (
      <OptionScanner
        mode={activeMode}
        streamConnected={connected}
        streamError={error}
        onRunCycle={() => run(() => api.agentCycle())}
        busy={busy}
      />
    )
  }

  return (
    <div className="page-block agent-trading">
      <PageHead
        eyebrow={view === 'option-scanner' ? 'AUTONOMOUS · NIFTY OPTIONS SCAN' : 'AUTONOMOUS · NIFTY OPTIONS BUYING'}
        title={view === 'option-scanner' ? 'OPTION SCANNER' : 'TRADING'}
        sub={view === 'option-scanner'
          ? 'Live CE and PE contract evaluation, entry eligibility, supporting signals, and market data quality.'
          : 'The agent analyses the market, selects CE or PE, sizes the position, sets stop-loss and trailing stop, and decides when to exit. Manual entry is not available; only an emergency exit is permitted.'}
        actions={
          <>
            <StatusTag status={activeMode === 'paper' ? 'pending' : 'offline'} text={activeMode === 'paper' ? 'PAPER' : 'LIVE'} />
            <StatusTag status={connected ? 'online' : 'stale'} text={connected ? 'STREAM LIVE' : 'RECONNECTING'} />
            <GhostButton onClick={() => run(() => api.agentCycle())} disabled={busy}>
              {busy ? 'WORKING' : 'RUN CYCLE'}
            </GhostButton>
          </>
        }
      />

      {(error || actionError) && (
        <p className="inline-alert">{actionError || 'Live stream interrupted — showing last known state.'}</p>
      )}

      {view === 'overview' && (
        <div className="tab-panel overview-panel">
          <div className="metric-row">
            <Readout label="NIFTY SPOT" value={price(market.spot)} tone="accent" className="hero-readout" />
            <Readout label="MARKET DIRECTION" value={(market.direction ?? 'unknown').toUpperCase()} />
            <Readout label="TREND" value={(market.trend ?? 'unknown').toUpperCase()} />
            <Readout label="VOLATILITY" value={(market.volatility ?? 'unknown').toUpperCase()} />
            <Readout label="MODE" value={activeMode.toUpperCase()} tone={activeMode === 'live' ? 'neg' : 'warn'} />
            <Readout label="AGENT" value={status?.agent_state ?? 'PAUSED'} tone={status?.enabled ? 'pos' : 'warn'} />
          </div>

          <div className="two-col overview-panels">
            <Plate title="TRADE STATE" code="AI CONTROLLED">
              <Matrix
                rows={[
                  ['Trades today', `${trades.today ?? 0} / ${trades.max ?? 0}`],
                  ['Wins / losses today', `${trades.wins ?? 0} / ${trades.losses ?? 0}`],
                  ['Remaining allowance', String(trades.remaining ?? 0)],
                  ['Open positions', String(positions.length)],
                  ['Unrealised P&L', money(pnl.unrealised), pnl.unrealised < 0 ? 'neg' : 'pos'],
                  ['Realised today', money(pnl.realised_today), pnl.realised_today < 0 ? 'neg' : 'pos'],
                ]}
              />
            </Plate>
            <Plate title="CAPITAL" code="CONFIGURED">
              <Matrix
                rows={[
                  ['Configured capital', money(capital.configured)],
                  ['Available', money(capital.available)],
                  ['Equity', money(capital.equity)],
                  ['Per-trade cap', money(status?.limits?.max_capital_per_trade)],
                  ['Daily loss cap', money(status?.limits?.max_daily_loss)],
                ]}
              />
            </Plate>
          </div>

          <Plate title="TRADING READINESS" code={statusText(readiness?.overall_status ?? 'COMPONENT STATUS')} className="dash-readiness">
            <div className="readiness-table">
              <div className="readiness-row readiness-head mono">
                <span>COMPONENT</span>
                <span>STATUS</span>
                <span>DETAILS</span>
              </div>
              {(readiness?.rows ?? []).map((row) => (
                <div className="readiness-row" key={row.component}>
                  <span className="readiness-name">{row.component}</span>
                  <span>
                    <StatusTag status={READINESS_TAG[row.status] ?? 'unknown'} text={statusText(row.status)} />
                  </span>
                  <span className="readiness-detail" title={row.details}>{row.details}</span>
                </div>
              ))}
              {!readiness && <p className="probe-empty mono">AWAITING READINESS READ…</p>}
            </div>
            {indicatorDiagnostics.length > 0 && (
              <details className="readiness-contract-diagnostics">
                <summary>OPTION INDICATORS · {indicatorDiagnostics.length} REQUIRED CONTRACTS</summary>
                <div>
                  {indicatorDiagnostics.map((item) => (
                    <details key={item.instrument_token} className="readiness-contract-item">
                      <summary>
                        {item.symbol} · {statusText(item.readiness_status)} · {item.candle_count}/{item.required_candle_count} candles · latest {istDateTime(item.latest_valid_candle_at)}
                      </summary>
                      <p>Reason: {item.reason ?? 'No readiness blocker.'}</p>
                      <p>Missing expected starts: {item.missing_candle_timestamps?.length
                        ? item.missing_candle_timestamps.map(istDateTime).join(', ')
                        : 'None detected in the recent continuity window.'}</p>
                      <p>Indicator calculation: {item.indicator_calculation_status}; unavailable: {Object.keys(item.unavailable_indicators ?? {}).join(', ') || 'none'}.</p>
                      <p>Required lookbacks: {Object.entries(item.indicator_minimum_lookback ?? {}).map(([name, bars]) => `${name} ${bars}`).join(' · ') || 'unavailable'}.</p>
                    </details>
                  ))}
                </div>
              </details>
            )}
            {readiness && (
              <p className="plate-note">
                {readiness.overall_status === 'PENDING' ? 'Pending scan · ' : ''}
                Today: {readiness.today_losses ?? 0}L/{readiness.today_wins ?? 0}W · {readiness.today_trades ?? '—'}/{readiness.max_trades_per_day ?? '—'} trades · C{readiness.consecutive_losses ?? 0}/{readiness.max_consecutive_losses ?? '—'}
                {' · '}P&L {money(readiness.today_pnl)} · chg {money(readiness.today_charges)}
                {' · '}upd {readiness.snapshot_age_seconds != null ? `${readiness.snapshot_age_seconds}s` : '—'}
                {' · '}feed {readiness.feed_state}
                {readinessMismatch ? <span style={{ color: 'var(--orange)' }}>{' · '}source mismatch</span> : null}
              </p>
            )}
          </Plate>

          <Plate
            title="AI DECISION & LATEST ANALYSIS"
            code="WHY"
            className="analysis-plate"
            right={latestDecision && (
              <span className="analysis-stamp">
                {latestDecision.decision}
                {latestDecision.symbol ? ` · ${latestDecision.symbol}` : ''}
                {` · ${new Date(latestDecision.ts).toLocaleTimeString('en-GB', { hour12: false })}`}
              </span>
            )}
          >
            {(market.reasons ?? []).length === 0 ? (
              <p className="plate-note">Waiting for the first market read.</p>
            ) : (
              <ul className="agent-reasons">
                {market.reasons.map((reason, index) => (
                  <li key={index}>{reason}</li>
                ))}
              </ul>
            )}
            <p className="plate-note">
              {market.actionable
                ? 'Live market data is ready. The agent trades only when an option contract passes its own chart, quote, affordability, response, and risk checks.'
                : 'The agent will not trade until live market data and a risk-approved option setup are available.'}
            </p>
            {latestDecision && (
              <div className="analysis-decision">
                <span className="ad-label">LATEST DECISION</span>
                <span className="ad-main">
                  <b>{latestDecision.decision}</b>
                  {latestDecision.symbol ? ` · ${latestDecision.symbol}` : ''}
                </span>
                <span className="ad-meta">
                  {new Date(latestDecision.ts).toLocaleTimeString('en-GB', { hour12: false })}
                  {latestDecision.quantity ? ` · ${latestDecision.quantity} QTY` : ''}
                  {latestDecision.status ? ` · ${latestDecision.status.toUpperCase()}` : ''}
                </span>
              </div>
            )}
          </Plate>
        </div>
      )}

      {view === 'option-scanner' && (
        <div className="tab-panel option-scanner-page">
          {(() => {
            return (
              <>
          <Plate title="FINAL AI DECISION" code={finalDecision?.decision ?? 'WAITING'} className="scanner-decision-plate">
            <div className="scanner-decision-layout">
              <div className={`scanner-decision-mark scanner-decision-mark--${String(finalDecision?.decision || 'no-trade').toLowerCase().replaceAll('_', '-')}`}>
                <span>{finalDecision?.decision?.replace('_', ' ') ?? 'NO TRADE'}</span>
                <b>{finalDecision?.confidence == null ? '—' : `${finalDecision.confidence}/100`}</b>
                <small>{finalDecision?.confidence_kind ?? 'NIFTY DIRECTION ALIGNMENT · NOT A WIN PROBABILITY'}</small>
              </div>
              <div className="scanner-decision-detail">
                {finalDecision?.selected_contract ? (
                  <>
                    <b>{finalDecision.selected_contract.symbol}</b>
                    <span>STRIKE {price(finalDecision.selected_contract.strike)} · EXP {finalDecision.selected_contract.expiry} · ENTRY ASK ₹{price(finalDecision.selected_contract.premium)}</span>
                  </>
                ) : <b>NO CONTRACT CLEARED THE CURRENT SIGNAL AND ENTRY CHECKS</b>}
                <span>{finalDecision?.entry_eligible ? 'ENTRY ELIGIBLE UNDER CURRENT PAPER/RISK GUARDS' : 'ENTRY NOT ELIGIBLE'}</span>
                {(finalDecision?.rejection_reasons ?? []).length > 0 && <details className="scanner-general-blockers"><summary>MARKET / ENTRY BLOCKERS</summary><ul>{finalDecision.rejection_reasons.slice(0, 4).map((reason, index) => <li key={`${index}-${reason}`}>{reason}</li>)}</ul></details>}
              </div>
              <details className="scanner-model-details">
                <summary>
                  <span className="model-summary-compact">
                    <b className="model-summary-value">{scanner?.model?.confidence == null ? scanner?.model?.status ?? 'MODEL UNAVAILABLE' : `${scanner.model.confidence}%`}</b>
                    <b className="model-summary-value">{scanner?.probability_of_success?.status ?? 'NOT CALIBRATED'}</b>
                  </span>
                  <span className="model-summary-expanded">MODEL DETAILS</span>
                </summary>
              <div className="scanner-model-block">
                <span>MODEL CONFIDENCE</span>
                <b>{scanner?.model?.confidence == null ? scanner?.model?.status ?? 'MODEL UNAVAILABLE' : `${scanner.model.confidence}%`}</b>
                <small>{scanner?.model?.version ? `VERSION ${scanner.model.version}` : 'NO PRODUCTION VERSION'}</small>
                {scanner?.model?.note && scanner.model.note !== 'Outcome model has no trained production version; it does not affect deterministic decisions.' && <p>{scanner.model.note}</p>}
                <span>SUCCESS PROBABILITY</span>
                <b>{scanner?.probability_of_success?.status ?? 'NOT CALIBRATED'}</b>
                <small>OUT-OF-SAMPLE CALIBRATION REQUIRED</small>
              </div>
              </details>
            </div>
          </Plate>

          <Plate title="OPTION CONTRACT WATCH · CE / PE" code={`${scanner?.underlying ?? 'NIFTY'} · ${scanner?.expiry ?? 'EXPIRY —'}`} className="option-scanner-plate">
            <div className="scanner-feed-strip">
              <span>{statusText(scanner?.feed?.state?.toUpperCase() ?? 'FEED UNAVAILABLE')}</span>
              <span>SPOT {price(scanner?.spot)}</span>
              <span>EXPIRY {scanner?.expiry ?? '—'}</span>
              <span>STREAM {scanner?.feed?.subscribed_option_tokens ?? 0} OPTION CONTRACTS</span>
              <span>UPDATED {clockTime(scanner?.captured_at)}</span>
            </div>
              <details className="scanner-data-details scanner-nifty-details">
                <summary>NIFTY INDICATORS · {scanner?.nifty_analysis?.direction?.toUpperCase() ?? 'WAITING'} · {scanner?.nifty_analysis?.candle_count ?? 0} CANDLES · {statusText(scanner?.nifty_analysis?.history_sync?.status ?? 'WAITING FOR DATA')}</summary>
              <div className="scanner-nifty-layer">
                <header><b>NIFTY UNDERLYING · {scanner?.nifty_analysis?.regime ?? 'Nil'}</b><span title={`${scanner?.nifty_analysis?.history_sync?.reason ?? 'History status unavailable'} · Last success ${clockTime(scanner?.nifty_analysis?.history_sync?.last_success_at)}`}>{statusText(scanner?.nifty_analysis?.status ?? 'WAITING FOR DATA')} · {scanner?.nifty_analysis?.candle_count ?? 0} CANDLES · AGE {scanner?.nifty_analysis?.candle_age_seconds == null ? '—' : `${Math.round(scanner.nifty_analysis.candle_age_seconds)}s`} · HISTORY {statusText(scanner?.nifty_analysis?.history_sync?.status ?? 'WAITING FOR DATA')}</span></header>
                <div>
                  <span>CE DIRECTION <b>{scoreLabel(scanner?.nifty_analysis?.direction_scores?.CE)}</b></span>
                  <span>PE DIRECTION <b>{scoreLabel(scanner?.nifty_analysis?.direction_scores?.PE)}</b></span>
                  <DataMetric label="SUPERTREND" value={scanner?.nifty_analysis?.indicators?.supertrend_10_3} quality={scanner?.nifty_analysis?.indicator_quality?.supertrend_10_3} />
                  <DataMetric label="EMA 7" value={scanner?.nifty_analysis?.indicators?.ema7} quality={scanner?.nifty_analysis?.indicator_quality?.ema7} />
                  <DataMetric label="EMA 21" value={scanner?.nifty_analysis?.indicators?.ema21} quality={scanner?.nifty_analysis?.indicator_quality?.ema21} />
                  <DataMetric label="VWAP" value={scanner?.nifty_analysis?.indicators?.vwap} quality={scanner?.nifty_analysis?.indicator_quality?.vwap} />
                  <DataMetric label="MACD HIST" value={scanner?.nifty_analysis?.indicators?.macd_histogram} quality={scanner?.nifty_analysis?.indicator_quality?.macd_histogram} />
                  <DataMetric label="RSI 14" value={scanner?.nifty_analysis?.indicators?.rsi14} quality={scanner?.nifty_analysis?.indicator_quality?.rsi14} />
                  <DataMetric label="ADX 14" value={scanner?.nifty_analysis?.indicators?.adx14} quality={scanner?.nifty_analysis?.indicator_quality?.adx14} />
                  <DataMetric label="VOLUME ACCEL" value={scanner?.nifty_analysis?.indicators?.volume_acceleration_pct} quality={scanner?.nifty_analysis?.indicator_quality?.volume_acceleration_pct} suffix="%" />
                  <DataMetric label="PREMIUM MOMENTUM" value={scanner?.nifty_analysis?.indicators?.premium_momentum_5_pct} quality={scanner?.nifty_analysis?.indicator_quality?.premium_momentum_5_pct} suffix="%" />
                  <span>SUPPORT / RESISTANCE <b>{metric(scanner?.nifty_analysis?.indicators?.support_20)} / {metric(scanner?.nifty_analysis?.indicators?.resistance_20)}</b></span>
                  <span>PREVIOUS DAY H / L <b>{metric(scanner?.nifty_analysis?.indicators?.previous_day_high)} / {metric(scanner?.nifty_analysis?.indicators?.previous_day_low)}</b></span>
                </div>
                <small title={scanner?.nifty_analysis?.history_sync?.reason ?? ''}>HISTORY DETAIL · {scanner?.nifty_analysis?.history_sync?.reason ?? 'Waiting for a current NIFTY candle.'} · LAST SUCCESS {clockTime(scanner?.nifty_analysis?.history_sync?.last_success_at)} · NIFTY uses index candles; CE/PE values use their own contract candles.</small>
              </div>
              </details>
            <div className="option-opportunities">
              <OptionOpportunity side="CE" data={scanner?.contracts?.CE} />
              <OptionOpportunity side="PE" data={scanner?.contracts?.PE} />
            </div>
            <details className="scanner-data-details scanner-pcr-details">
              <summary>OPTION CHAIN CONTEXT · PCR / OPEN INTEREST</summary>
            <div className="scanner-pcr-row">
              <div><span>OI-BASED PCR · {statusText(scanner?.pcr?.status?.toUpperCase() ?? 'STATUS UNKNOWN')}</span><b>{scanner?.pcr?.value == null ? 'UNAVAILABLE' : num.format(scanner.pcr.value)}</b><small>{scanner?.pcr?.reason ?? 'No live OI calculation.'} · UPDATED {clockTime(scanner?.pcr?.updated_at)}</small></div>
              <div><span>PUT OI / CALL OI</span><b>{count(scanner?.pcr?.total_put_oi)} / {count(scanner?.pcr?.total_call_oi)}</b><small>{scanner?.pcr?.scope ?? 'Expiry scope unavailable.'}</small></div>
              <div><span>VOLUME PCR · SEPARATE</span><b>{scanner?.volume_pcr?.value == null ? 'UNAVAILABLE' : num.format(scanner.volume_pcr.value)}</b><small>{scanner?.volume_pcr?.scope ?? 'Volume scope unavailable.'}</small></div>
            </div>
            </details>
          </Plate>
          <Plate title="SCANNER HEALTH" code={scanner?.performance?.option_candle_collector?.running ? 'COLLECTOR RUNNING' : 'COLLECTOR IDLE'} className="scanner-performance-plate">
            <details className="scanner-data-details">
              <summary>PIPELINE PERFORMANCE AND COUNTS</summary>
            {(() => {
              const sides = ['CE', 'PE'].map((side) => scanner?.contracts?.[side]).filter(Boolean)
              const rows = sides.flatMap((side) => side.contracts ?? [])
              const quoteAge = rows.map((row) => row.age_seconds ?? row.quote_collection?.age_seconds).filter(Number.isFinite)
              const candleAge = rows.map((row) => row.option_analysis?.age_seconds).filter(Number.isFinite)
              const collector = scanner?.performance?.option_candle_collector ?? {}
              const apiStatus = collector.smartapi ?? {}
              const apiEndpoints = apiStatus.endpoints ?? {}
              const lastApiSuccess = Object.values(apiEndpoints).map((item) => item.last_success_at).filter(Boolean).sort().at(-1)
              const nextApiRetry = Object.values(apiEndpoints).map((item) => item.next_retry_at).filter(Boolean).sort()[0]
              const ms = (value) => value == null ? '—' : `${Math.round(value)} ms`
              const age = (values) => values.length ? `${Math.round(Math.min(...values))}s` : '—'
              const totals = (key) => sides.reduce((sum, side) => sum + Number(side[key] ?? 0), 0)
              return <div className="scanner-performance-grid">
                <span>LAST QUOTE AGE <b>{age(quoteAge)}</b></span>
                <span>LAST CANDLE AGE <b>{age(candleAge)}</b></span>
                <span>COLLECTOR <b className={collector.collector_status === 'DEGRADED' ? 'scanner-fail' : collector.running ? 'scanner-pass' : 'scanner-fail'} title={collector.degraded_reason ?? collector.last_error ?? ''}>{collector.collector_status ?? (collector.running ? 'HEALTHY' : 'STOPPED')}</b></span>
                <span>ANGEL API <b className={apiStatus.status === 'HEALTHY' ? 'scanner-pass' : 'scanner-fail'}>{apiStatus.status ?? 'UNKNOWN'}</b></span>
                <span>REQUESTS / MIN <b>{collector.requests_per_minute ?? 0}</b></span>
                <span>HISTORY / MIN <b>{apiEndpoints.historical?.requests_per_minute ?? 0}</b></span>
                <span>QUOTE / MIN <b>{apiEndpoints.quote?.requests_per_minute ?? 0}</b></span>
                <span>RATE LIMIT ERRORS <b>{collector.rate_limit_errors ?? 0}</b></span>
                <span>LAST API SUCCESS <b>{lastApiSuccess ? clockTime(lastApiSuccess) : '—'}</b></span>
                <span>NEXT API RETRY <b>{nextApiRetry ? clockTime(nextApiRetry) : '—'}</b></span>
                <span>LAST HISTORY SUCCESS <b>{collector.history_api_last_success_at ? clockTime(collector.history_api_last_success_at) : '—'}</b></span>
                <span>LAST QUOTE SUCCESS <b>{collector.quote_api_last_success_at ? clockTime(collector.quote_api_last_success_at) : '—'}</b></span>
                <span>HISTORY COOLDOWN <b>{collector.history_cooldown_seconds > 0 ? `${Math.round(collector.history_cooldown_seconds)}s` : 'NONE'}</b></span>
                <span>CANDLE FRESHNESS LIMIT <b>600s</b></span>
                <span>API RESPONSE <b>{ms(collector.last_api_response_ms)}</b></span>
                <span>DASHBOARD FRAME <b>{ms(scanner?.performance?.client_frame_interval_ms)}</b></span>
                <span>STATUS API ROUND TRIP <b>{ms(scanner?.performance?.client_api_round_trip_ms)}</b></span>
                <span>STATUS BUILD <b>{ms(status?.performance?.status_build_ms)}</b></span>
                <span>ANALYSIS <b>{ms(status?.performance?.analysis_ms)}</b></span>
                <span>SCANNER BUILD <b>{ms(status?.performance?.scanner_ms)}</b></span>
                <span>INDICATOR / ENTRY <b>{ms(scanner?.performance?.indicator_and_entry_checks_ms)}</b></span>
                <span>DATABASE QUERIES <b>{ms(scanner?.performance?.database_query_ms)}</b></span>
                {['SCANNED', 'AFFORDABLE', 'TOP 3', 'TECH ELIGIBLE', 'FINAL ELIGIBLE'].map((label, index) => {
                  const keys = ['contracts_scanned', 'affordable_contract_count', 'candidate_shortlist_count', 'technical_eligible_count', null]
                  const value = index < 4 ? totals(keys[index]) : scanner?.final_decision?.entry_eligible ? 1 : 0
                  return <span key={label}>{label} CE / PE <b>{index === 4 ? `${scanner?.contracts?.CE?.execution_eligibility === 'PASS' ? 1 : 0} / ${scanner?.contracts?.PE?.execution_eligibility === 'PASS' ? 1 : 0}` : `${scanner?.contracts?.CE?.[keys[index]] ?? 0} / ${scanner?.contracts?.PE?.[keys[index]] ?? 0}`}</b><small>TOTAL {value}</small></span>
                })}
                {(collector.degraded_reason || collector.last_error) && <small className="scanner-performance-error" title={collector.degraded_reason ?? collector.last_error}>COLLECTOR DETAIL · {collector.degraded_reason ?? collector.last_error}</small>}
                {collector.api_status_reason && <small className="scanner-performance-error">API DETAIL · {collector.api_status_reason}</small>}
              </div>
            })()}
            </details>
          </Plate>
              </>
            )
          })()}
        </div>
      )}

      {view === 'live-position' && (
        <div className="tab-panel">
        <Plate title="OPEN POSITION" code={activeMode.toUpperCase()}>
          {positions.length === 0 ? (
            <p className="plate-note">No open position. The agent may be waiting for a valid setup.</p>
          ) : (
            positions.map((position) => (
              <div key={position.id} className="position-card">
                <div className="metric-row">
                  <Readout label="OPTION" value={position.symbol ?? '—'} />
                  <Readout label="STRIKE" value={position.strike == null ? '—' : Number(position.strike).toFixed(0)} />
                  <Readout label="EXPIRY" value={position.expiry ?? '—'} />
                  <Readout label="QTY" value={position.quantity ?? '—'} />
                  <Readout label="ENTRY" value={price(position.entry_price)} />
                  <Readout label="CURRENT" value={price(position.current_price)} />
                  <Readout label="STOP LOSS" value={price(position.stop_loss)} tone="neg" />
                  <Readout label="TRAILING" value={price(position.trailing_stop)} />
                  <Readout label="TRAIL ACTIVATION" value={price(position.target)} tone="pos" />
                  <Readout
                    label="UNREALISED"
                    value={money(position.unrealised_pnl)}
                    tone={position.unrealised_pnl < 0 ? 'neg' : 'pos'}
                  />
                </div>
                <div className="plate-actions">
                  <GhostButton
                    onClick={() => run(() => api.agentExit(position.id, activeMode))}
                    disabled={busy}
                    className="danger"
                  >
                    {busy ? 'EXITING' : 'MANUAL EXIT'}
                  </GhostButton>
                  <span className="muted-note">Emergency exit only. Stop-loss and target are managed by the agent.</span>
                </div>
              </div>
            ))
          )}
        </Plate>
        </div>
      )}

      {view === 'market-analysis' && (
        <div className="tab-panel">
        <div className="two-col">
          <Plate title="MARKET READ" code="RULE ENGINE">
            <Matrix
              rows={[
                ['Spot', price(market.spot)],
                ['Direction', (market.direction ?? 'unknown').toUpperCase()],
                ['Trend', (market.trend ?? 'unknown').toUpperCase()],
                ['Volatility', (market.volatility ?? 'unknown').toUpperCase()],
                ['PCR', market.pcr == null ? '—' : num.format(market.pcr)],
                ['PCR status', market.pcr_details?.status?.toUpperCase() ?? 'UNAVAILABLE'],
                ['Feed', (market.feed_state ?? 'unknown').toUpperCase()],
                ['Actionable', market.actionable ? 'YES' : 'NO'],
              ]}
            />
          </Plate>
          <Plate title="SIGNALS" code="EVIDENCE">
            {(market.reasons ?? []).length === 0 ? (
              <p className="plate-note">No analysis has run yet.</p>
            ) : (
              <ul className="agent-reasons">
                {market.reasons.map((reason, index) => (
                  <li key={index}>{reason}</li>
                ))}
              </ul>
            )}
          </Plate>
        </div>
        <Plate title="BACKTEST HISTORY" code="NIFTY SPOT · 5M">
          <p className="plate-note">
            Backtesting is separate from the trained model and can run while the market is closed. It needs at least
            50 stored 5-minute NIFTY candles. Fetching requires a verified Angel One session.
          </p>
          <div className="plate-actions">
            <GhostButton onClick={fetchBacktestHistory} disabled={busy}>
              {busy ? 'FETCHING' : 'FETCH 5D HISTORY'}
            </GhostButton>
            {historyCount != null && <span className="muted-note">{historyCount} candles stored for 5m backtests.</span>}
          </div>
        </Plate>
        </div>
      )}

      {view === 'ai-activity' && (
        <div className="tab-panel">
        <Plate title="AGENT ACTIVITY" code={`${modeActivity.length} EVENTS`}>
          {modeActivity.length === 0 ? (
            <p className="plate-note">No activity recorded yet.</p>
          ) : (
            <div className="data-table scroll-inner">
              <div className="data-row data-head" style={{ gridTemplateColumns: '1fr 1.2fr 2fr' }}>
                <span style={{ textAlign: 'left' }}>WHEN</span>
                <span style={{ textAlign: 'left' }}>ACTION</span>
                <span style={{ textAlign: 'left' }}>DETAIL</span>
              </div>
              {modeActivity.map((row) => (
                <div className="data-row" key={row.id} style={{ gridTemplateColumns: '1fr 1.2fr 2fr' }}>
                  <span style={{ textAlign: 'left' }}>{new Date(row.ts).toLocaleTimeString('en-GB', { hour12: false })}</span>
                  <span style={{ textAlign: 'left' }}>{row.action}</span>
                  <span style={{ textAlign: 'left' }}>{row.detail}</span>
                </div>
              ))}
            </div>
          )}
        </Plate>
        </div>
      )}

      {view === 'trade-history' && (
        <div className="tab-panel">
        <Plate title="DECISIONS" code={`${modeDecisions.length} RECENT`}>
          {modeDecisions.length === 0 ? (
            <p className="plate-note">No decisions yet.</p>
          ) : (
            <div className="data-table scroll-inner">
              <div className="data-row data-head" style={{ gridTemplateColumns: '.8fr 1fr 1.4fr .5fr .7fr .7fr' }}>
                <span style={{ textAlign: 'left' }}>WHEN</span>
                <span style={{ textAlign: 'left' }}>DECISION</span>
                <span style={{ textAlign: 'left' }}>SYMBOL</span>
                <span>QTY</span>
                <span>ENTRY</span>
                <span>STATUS</span>
              </div>
              {modeDecisions.map((row) => (
                <div className="data-row" key={row.id} style={{ gridTemplateColumns: '.8fr 1fr 1.4fr .5fr .7fr .7fr' }}>
                  <span style={{ textAlign: 'left' }}>{new Date(row.ts).toLocaleTimeString('en-GB', { hour12: false })}</span>
                  <span style={{ textAlign: 'left' }}>{row.decision}</span>
                  <span style={{ textAlign: 'left' }}>{row.symbol ?? '—'}</span>
                  <span>{row.quantity ?? '—'}</span>
                  <span>{price(row.entry_price)}</span>
                  <span>{row.status}</span>
                </div>
              ))}
            </div>
          )}
        </Plate>
        </div>
      )}
    </div>
  )
}
