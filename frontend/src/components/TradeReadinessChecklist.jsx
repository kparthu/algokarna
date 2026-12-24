const STATUS_ICON = { PASS: '✓', WARNING: '!', FAIL: '×' }

function rawState(value) {
  const status = String(value ?? '').trim().toUpperCase().replaceAll('_', ' ')
  if (!status) return 'WARNING'
  if (['READY', 'FRESH', 'PASS', 'CALCULATED', 'HEALTHY', 'CONNECTED', 'LIVE', 'ONLINE'].includes(status)) return 'PASS'
  if (['RATE LIMITED', 'DATA RECOVERING', 'DEGRADED', 'PENDING', 'WAITING FOR DATA', 'RUNNING', 'QUEUED', 'PROCESSING'].includes(status)) return 'WARNING'
  if (['NO SIGNAL', 'NEUTRAL', 'NO DIRECTIONAL SIGNAL'].includes(status)) return 'WARNING'
  if (['NOT APPLICABLE', 'N/A'].includes(status)) return 'WARNING'
  return 'FAIL'
}

function StatusMark({ status }) {
  return (
    <span className={`trc-mark trc-mark--${status.toLowerCase()}`} aria-label={status}>
      {STATUS_ICON[status]}
    </span>
  )
}

function CheckRow({ label, status, value, title = value }) {
  return (
    <div className={`trc-check trc-check--${status.toLowerCase()}${label === 'Decision' ? ' trc-check--decision' : ''}`}>
      <StatusMark status={status} />
      <span className="trc-check-label">{label}</span>
      <span className="trc-check-meta">
        <span className="trc-check-value" title={title}>{value || '—'}</span>
      </span>
    </div>
  )
}

function DiagnosticList({ items }) {
  const visible = items.filter(Boolean)
  if (!visible.length) return <p className="trc-diagnostic-empty">No additional diagnostics.</p>
  return (
    <div className="trc-diagnostics">
      {visible.map((item, index) => (
        <p key={`${index}-${item.label}`}>
          <b>{item.label}</b>
          <span>{item.value || '—'}</span>
        </p>
      ))}
    </div>
  )
}

function Section({ title, status = 'WARNING', children, diagnostics }) {
  return (
    <section className={`trc-section trc-section--${status.toLowerCase()}`}>
      <header className="trc-section-head">
        <h3>{title}</h3>
        <details className="trc-expand">
          <summary aria-label={`Show ${title.toLowerCase()} diagnostics`} title={`Technical details · ${status}`}>
            <span className={`trc-light trc-light--${status.toLowerCase()}`} aria-hidden="true" />
          </summary>
          <DiagnosticList items={diagnostics} />
        </details>
      </header>
      <div className="trc-section-content">{children}</div>
    </section>
  )
}

function formatNumber(value, digits = 2) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return Number(value).toLocaleString('en-IN', { maximumFractionDigits: digits })
}

function formatMoney(value) {
  return value == null || !Number.isFinite(Number(value)) ? '—' : `₹${formatNumber(value)}`
}

function statusOf(row) {
  return rawState(row?.status)
}

function sectionStatus(...statuses) {
  if (statuses.includes('FAIL')) return 'FAIL'
  if (statuses.includes('WARNING')) return 'WARNING'
  return 'PASS'
}

function decisionState(finalDecision, finalEligibility, mode) {
  if (String(finalDecision?.status ?? '').toUpperCase().includes('POSITION OPEN') || finalDecision?.open_position) {
    return { label: 'POSITION OPEN', status: 'WARNING' }
  }
  if (finalDecision?.entry_eligible === true) {
    return mode === 'paper'
      ? { label: 'READY', status: 'PASS' }
      : { label: 'BLOCKED', status: 'FAIL' }
  }
  const status = String(finalDecision?.status ?? '').toUpperCase()
  const eligibilityStatus = String(finalEligibility?.status ?? '').toUpperCase()
  if (status.includes('NO SIGNAL') || eligibilityStatus === 'NO SIGNAL') {
    return { label: 'NO SIGNAL', status: 'WARNING' }
  }
  if (finalEligibility?.status === 'READY' && mode === 'paper') {
    return { label: 'READY', status: 'PASS' }
  }
  return { label: 'BLOCKED', status: 'FAIL' }
}

function compactReason(value, quorum, readyIndicators, totalIndicators) {
  const text = String(value ?? '').toLowerCase()
  if (!text) return null
  if (text.includes('position open')) return 'Position open; managing exits. No new entry until it closes.'
  const pcr = text.match(/(?:put\/call ratio|pcr)\s*([\d.]+)/)
  if (pcr) return `PCR ${pcr[1]}: put-side pressure.`
  if (text.includes('quorum') || text.includes('signal')) {
    return `Signal quorum ${quorum.agreeing ?? 0}/${quorum.required ?? 2}.`
  }
  if (text.includes('afford')) return 'No affordable eligible contract.'
  if (text.includes('risk') || text.includes('halt') || text.includes('loss limit')) return 'Risk controls block execution.'
  if (text.includes('indicator') || text.includes('candle gap')) return `Indicators ${readyIndicators}/${totalIndicators} ready.`
  if (text.includes('rate limit')) return 'Historical API is rate-limited.'
  if (text.includes('liquidity')) return 'Insufficient contract liquidity.'
  if (text.includes('data') || text.includes('quote') || text.includes('candle')) return 'Required market data is unavailable or stale.'
  return String(value)
    .replace(/\b\d{4}-\d\d-\d\d[T ][^\s,;]*/g, '')
    .replace(/\b\d{5,}\b/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 76)
}

function unique(values) {
  return [...new Set(values.filter(Boolean))]
}

function directionShort(value) {
  const direction = String(value ?? 'neutral').toLowerCase()
  if (direction === 'bullish') return 'BULL'
  if (direction === 'bearish') return 'BEAR'
  return 'NEUTRAL'
}

export default function TradeReadinessChecklist({ readiness, readinessError, agentStatus }) {
  const rows = readiness?.rows ?? []
  const row = (name) => rows.find((item) => item.component === name)
  const coverage = readiness?.option_candle_coverage ?? {}
  const diagnostics = readiness?.decision_diagnostics ?? {}
  const finalDecision = diagnostics.final_decision ?? {}
  const finalEligibility = row('Final trade eligibility')
  const optionSelection = diagnostics.option_selection ?? {}
  const selected = finalDecision.selected_contract
  const selectedSide = selected?.option_type ?? (selected?.symbol?.endsWith('PE') ? 'PE' : 'CE')
  const selectedCandidate = selected
    ? optionSelection[selectedSide]?.candidates?.find((item) => item.instrument_token === selected.instrument_token)
    : null
  const affordability = row('Affordability')
  const risk = row('Risk control')
  const trades = agentStatus?.trades ?? {}
  const paperMode = readiness?.mode ?? agentStatus?.mode
  const signalQuorum = diagnostics.signal_quorum ?? {}
  const families = diagnostics.signal_families ?? []
  const indicatorDiagnostics = readiness?.option_indicator_diagnostics ?? []
  const readyIndicators = indicatorDiagnostics.filter((item) => item.readiness_status === 'READY').length
  const historySync = diagnostics.history_sync
  const historyBackfill = row('Historical backfill')
  const historyLimiter = row('Historical rate limiter')
  const feed = row('WebSocket connection')
  const auth = row('Angel One authentication')
  const niftyQuote = row('NIFTY live quote')
  const niftyCandles = row('NIFTY candles')
  const optionCandles = row('Option candles')
  const ce = coverage.CE ?? {}
  const pe = coverage.PE ?? {}
  const feedStatus = readiness?.feed_state ?? feed?.status
  const feedResult = sectionStatus(statusOf(feed), statusOf(auth))
  const niftyResult = sectionStatus(statusOf(niftyQuote), statusOf(niftyCandles))
  const sideCoverage = (side) => {
    const required = Number(side.required ?? 0)
    const covered = Number(side.covered ?? 0)
    if (required === 0) return 'WARNING'
    return covered === required ? 'PASS' : 'FAIL'
  }
  const optionResult = sectionStatus(
    sideCoverage(ce),
    sideCoverage(pe),
    statusOf(optionCandles),
  )
  const indicatorResult = indicatorDiagnostics.length
    ? (readyIndicators === indicatorDiagnostics.length ? 'PASS' : 'FAIL')
    : statusOf(row('Option indicators'))
  const historyResult = sectionStatus(statusOf(historyBackfill), statusOf(historyLimiter))
  const marketFeedResult = sectionStatus(feedResult, niftyResult)
  const optionIndicatorResult = sectionStatus(optionResult, indicatorResult)
  const availableCount = Number(optionSelection.CE?.affordable_contract_count ?? 0)
    + Number(optionSelection.PE?.affordable_contract_count ?? 0)
  const technicalCount = Number(optionSelection.CE?.technical_eligible_count ?? 0)
    + Number(optionSelection.PE?.technical_eligible_count ?? 0)
  const optionCovered = Number(ce.covered ?? 0) + Number(pe.covered ?? 0)
  const optionRequired = Number(ce.required ?? 0) + Number(pe.required ?? 0)
  const scannedCount = Number(optionSelection.CE?.contracts_scanned ?? 0)
    + Number(optionSelection.PE?.contracts_scanned ?? 0)
  const decision = decisionState(finalDecision, finalEligibility, paperMode)
  const riskResult = statusOf(risk)
  const liveArmed = agentStatus?.live_armed === true
  const modeResult = (paperMode === 'paper' && !liveArmed) || (paperMode === 'live' && liveArmed)
    ? 'PASS'
    : liveArmed
      ? 'FAIL'
      : 'WARNING'
  const activeDirections = unique(families
    .map((family) => String(family.direction ?? '').toLowerCase())
    .filter((direction) => direction && direction !== 'neutral'))
  const familySummary = activeDirections.length > 1
    ? 'Mixed'
    : activeDirections.length === 1
      ? directionShort(activeDirections[0])
      : families.length
        ? 'Neutral'
        : 'No evaluation'
  const signalStatus = signalQuorum.met ? 'PASS' : signalQuorum.agreeing ? 'WARNING' : 'FAIL'
  const directionSummaryStatus = signalQuorum.met
    ? 'PASS'
    : Number(signalQuorum.agreeing ?? 0) > 0
      ? 'WARNING'
      : 'FAIL'
  const selectedValue = selected
    ? `${selectedSide} · ${formatMoney(selected.premium ?? selectedCandidate?.ask ?? selectedCandidate?.ltp)}`
    : 'None'
  const selectionStatus = selected
    ? 'PASS'
    : String(finalDecision.status ?? '').toUpperCase().includes('AFFORD')
      ? 'FAIL'
      : 'WARNING'
  const tradeLimitStatus = trades.remaining == null
    ? 'WARNING'
    : trades.remaining <= 0
      ? 'FAIL'
      : 'PASS'
  const affTechStatus = technicalCount > 0 ? 'PASS' : scannedCount > 0 ? 'FAIL' : 'WARNING'
  const marketSectionStatus = sectionStatus(marketFeedResult, optionIndicatorResult, historyResult)
  const strategySectionStatus = sectionStatus(signalStatus, directionSummaryStatus)
  const optionSectionStatus = sectionStatus(selectionStatus, affTechStatus)
  const riskSectionStatus = sectionStatus(riskResult, tradeLimitStatus, modeResult)
  const historySummary = historyLimiter?.status === 'RATE LIMITED'
    ? 'Limited'
    : String(historySync?.status ?? historyBackfill?.status ?? 'Pending').replaceAll('_', ' ').toLowerCase()

  const blockerReasons = unique([
    ...(finalDecision.rejection_reasons ?? []).map((reason) => compactReason(
      reason, signalQuorum, readyIndicators, indicatorDiagnostics.length,
    )),
    compactReason(finalEligibility?.details, signalQuorum, readyIndicators, indicatorDiagnostics.length),
    indicatorDiagnostics.length && readyIndicators < indicatorDiagnostics.length
      ? `Indicators ${readyIndicators}/${indicatorDiagnostics.length} ready.`
      : null,
    technicalCount === 0 && scannedCount > 0 ? 'No technically eligible option.' : null,
    statusOf(risk) === 'FAIL' ? 'Risk controls block execution.' : null,
    statusOf(niftyQuote) === 'FAIL' || statusOf(niftyCandles) === 'FAIL'
      ? 'NIFTY market data is unavailable or stale.'
      : null,
    optionResult === 'FAIL' ? 'Required CE/PE candles are incomplete or stale.' : null,
  ]).slice(0, 3)
  if (!blockerReasons.length && decision.status !== 'PASS') {
    blockerReasons.push('Backend did not return a blocking reason.')
  }

  const marketDiagnostics = [
    { label: 'Authentication', value: auth?.details },
    { label: 'WebSocket', value: feed?.details },
    { label: 'NIFTY quote', value: niftyQuote?.details },
    { label: 'NIFTY candles', value: niftyCandles?.details },
    { label: 'Option candle coverage', value: optionCandles?.details },
    { label: 'Missing CE contracts', value: (ce.missing_symbols ?? []).join(', ') || 'None' },
    { label: 'Missing PE contracts', value: (pe.missing_symbols ?? []).join(', ') || 'None' },
    { label: 'Historical backfill', value: historyBackfill?.details },
    { label: 'Rate limiter', value: historyLimiter?.details },
    { label: 'History sync', value: historySync?.reason ?? historySync?.last_api_error },
    { label: 'Volume sync', value: diagnostics.volume_sync?.scope ?? diagnostics.volume_sync?.reason },
    ...indicatorDiagnostics.map((item) => ({
      label: `${item.symbol} (${item.instrument_token})`,
      value: `${item.readiness_status} · ${item.candle_count}/${item.required_candle_count ?? '—'} candles · ${item.reason ?? 'Ready'}`,
    })),
  ]
  const strategyDiagnostics = families.map((family) => ({
    label: `${family.family} · ${family.direction} · ${family.status}`,
    value: [...(family.reasons ?? []), `Confidence ${formatNumber(family.confidence)}`].join(' · '),
  }))
  const selectionDiagnostics = ['CE', 'PE'].flatMap((side) => {
    const data = optionSelection[side] ?? {}
    return [
      { label: `${side} selection`, value: data.execution_reason ?? data.selection?.reason },
      { label: `${side} candidate counts`, value: `${data.affordable_contract_count ?? 0} affordable · ${data.technical_eligible_count ?? 0} technically eligible` },
      ...(data.candidates ?? []).map((candidate) => ({
        label: candidate.symbol ?? `${side} candidate`,
        value: `${candidate.status} · ${candidate.affordability_status} · ${contractDiagnostic(candidate)}`,
      })),
    ]
  })
  const riskDiagnostics = [
    { label: 'Risk controls', value: risk?.details },
    { label: 'Consecutive losses', value: `${readiness?.consecutive_losses ?? '—'}/${readiness?.max_consecutive_losses ?? '—'}` },
    { label: 'Open positions', value: String(agentStatus?.positions?.length ?? '—') },
    { label: 'Mode / live arm', value: `${String(paperMode ?? 'unknown').toUpperCase()} · ${liveArmed ? 'ARMED' : 'DISARMED'}` },
  ]
  const finalDiagnostics = [
    { label: 'Backend eligibility', value: finalEligibility?.details },
    { label: 'Decision status', value: finalDecision.status },
    { label: 'Backend blockers', value: (finalDecision.rejection_reasons ?? []).join(' · ') },
    { label: 'Readiness updated', value: readiness?.generated_at },
    { label: 'Read error', value: readinessError?.message },
  ]

  return (
    <aside className="trade-readiness-rail" aria-label="Live trade readiness checklist">
      <div className="trc-scroll">
        <Section title="MARKET DATA" status={marketSectionStatus} diagnostics={marketDiagnostics}>
          <CheckRow
            label="Feed/NIFTY"
            status={marketFeedResult}
            value={`${String(feedStatus ?? 'UNKNOWN').toUpperCase()} · ${niftyResult === 'PASS' ? 'OK' : niftyResult}`}
            title={`Feed ${String(feedStatus ?? 'UNKNOWN').toUpperCase()} · NIFTY ${niftyResult}`}
          />
          <CheckRow
            label="Candles"
            status={optionIndicatorResult}
            value={`${optionCovered}/${optionRequired} · I${readyIndicators}/${indicatorDiagnostics.length || '—'}`}
            title={`CE ${ce.covered ?? 0}/${ce.required ?? 0} · PE ${pe.covered ?? 0}/${pe.required ?? 0} · Indicators ${readyIndicators}/${indicatorDiagnostics.length || '—'}`}
          />
          <CheckRow
            label="History"
            status={historyResult}
            value={historySummary}
          />
        </Section>

        <Section title="STRATEGY" status={strategySectionStatus} diagnostics={strategyDiagnostics}>
          <CheckRow
            label="Signals"
            status={signalStatus}
            value={`${signalQuorum.agreeing ?? 0}/${signalQuorum.required ?? 2}`}
          />
          <CheckRow
            label="Direction"
            status={directionSummaryStatus}
            value={familySummary}
          />
        </Section>

        <Section title="OPTION SELECTION" status={optionSectionStatus} diagnostics={selectionDiagnostics}>
          <CheckRow label="Selected" status={selectionStatus} value={selectedValue} />
          <CheckRow
            label="Aff./tech"
            status={affTechStatus}
            value={`${availableCount}/${technicalCount}`}
            title={`${availableCount} affordable · ${technicalCount}/${scannedCount || '—'} technically eligible`}
          />
        </Section>

        <Section title="RISK & EXECUTION" status={riskSectionStatus} diagnostics={riskDiagnostics}>
          <CheckRow
            label="Risk/day"
            status={sectionStatus(riskResult, tradeLimitStatus)}
            value={`${readiness?.consecutive_losses ?? '—'}/${readiness?.max_consecutive_losses ?? '—'} · ${trades.today ?? '—'}/${trades.max ?? '—'}`}
            title={`${readiness?.consecutive_losses ?? '—'}/${readiness?.max_consecutive_losses ?? '—'} consecutive losses · ${trades.today ?? '—'}/${trades.max ?? '—'} daily trades`}
          />
          <CheckRow
            label="Mode"
            status={modeResult}
            value={`${String(paperMode ?? 'UNKNOWN').toUpperCase()} / ${liveArmed ? 'ARMED' : 'DISARMED'}`}
          />
        </Section>

        <Section title="FINAL DECISION" status={decision.status} diagnostics={finalDiagnostics}>
          <CheckRow label="Decision" status={decision.status} value={decision.label} />
          {blockerReasons.map((reason) => (
            <div className="trc-blocker" key={reason}>
              <StatusMark status={decision.status === 'WARNING' ? 'WARNING' : 'FAIL'} />
              <span>{reason}</span>
            </div>
          ))}
          {!blockerReasons.length && decision.status === 'PASS' && (
            <div className="trc-blocker trc-blocker--clear">
              <StatusMark status="PASS" />
              <span>Backend permits execution.</span>
            </div>
          )}
        </Section>
      </div>
    </aside>
  )
}

function contractDiagnostic(candidate) {
  const premium = candidate.ask ?? candidate.premium ?? candidate.ltp
  return [
    premium == null ? null : `premium ${formatMoney(premium)}`,
    candidate.lot_size == null ? null : `lot ${candidate.lot_size}`,
    candidate.one_lot_total_cost == null ? null : `one lot ${formatMoney(candidate.one_lot_total_cost)}`,
    candidate.estimated_charges == null ? null : `charges ${formatMoney(candidate.estimated_charges)}`,
    candidate.execution_buffer_cost == null ? null : `buffer ${formatMoney(candidate.execution_buffer_cost)}`,
    candidate.age_seconds == null ? null : `quote age ${formatNumber(candidate.age_seconds, 0)}s`,
    candidate.reason,
  ].filter(Boolean).join(' · ')
}
