const STATUS_ICON = { PASS: '✓', WARNING: '!', FAIL: '×' }

const SECTION_ORDER = ['finalDecision', 'marketData', 'optionSelection', 'riskExecution', 'strategy']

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
        <span className="trc-check-value" title={title} aria-label={typeof title === 'string' ? title : undefined}>{value || '—'}</span>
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

function fmtPct(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return `${Number(value) > 0 ? '+' : ''}${formatNumber(value)}%`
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
  const risk = row('Risk control')
  const trades = agentStatus?.trades ?? {}
  const pendingReadiness = readiness?.overall_status === 'PENDING'
  const dayLosses = trades.losses ?? readiness?.today_losses ?? 0
  const dayWins = trades.wins ?? readiness?.today_wins ?? 0
  const dayTrades = trades.today ?? readiness?.today_trades ?? '—'
  const dayMax = trades.max ?? readiness?.max_trades_per_day ?? '—'
  const dayConsec = readiness?.consecutive_losses ?? 0
  const maxConsec = readiness?.max_consecutive_losses ?? '—'
  const maxTradesNum = Number(dayMax)
  const maxConsecNum = Number(maxConsec)
  const tradesLeft = trades.remaining != null
    ? Number(trades.remaining)
    : (Number.isFinite(maxTradesNum) ? Math.max(0, maxTradesNum - Number(dayTrades || 0)) : null)
  const consecLeft = Number.isFinite(maxConsecNum) ? Math.max(0, maxConsecNum - Number(dayConsec || 0)) : null
  const todayPnl = readiness?.today_pnl ?? null
  const todayCharges = readiness?.today_charges ?? null
  const maxDailyLoss = readiness?.max_daily_loss ?? null
  const lossRoom = readiness?.loss_room ?? null
  const lossUtil = Number(readiness?.loss_utilization_pct ?? 0)
  const cooldown = readiness?.reentry_cooldown ?? null
  const cooldownActive = cooldown?.active === true
  const cooldownWait = cooldownActive ? Math.max(1, Math.ceil(Number(cooldown.remaining_seconds ?? 0))) : 0
  const openPosition = (readiness?.open_positions_risk ?? [])[0] ?? null
  const openStopPct = openPosition && openPosition.current_price > 0 && openPosition.effective_stop != null
    ? Math.round(((openPosition.current_price - openPosition.effective_stop) / openPosition.current_price) * 10000) / 100
    : null
  const snapshotAt = readiness?.snapshot_at ?? null
  const snapshotAge = readiness?.snapshot_age_seconds ?? null
  const mismatch = Boolean(agentStatus && readiness && (
    (agentStatus.mode && readiness.mode && agentStatus.mode !== readiness.mode)
    || (trades.today != null && readiness.today_trades != null && Number(trades.today) !== Number(readiness.today_trades))
    || (trades.wins != null && Number(trades.wins) !== Number(readiness.today_wins ?? 0))
    || (trades.losses != null && Number(trades.losses) !== Number(readiness.today_losses ?? 0))
  ))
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
  const extension = readiness?.overextension?.[selectedSide] ?? null
  const extensionStatus = !extension ? 'PENDING' : extension.warning ? 'WARNING' : 'PASS'
  const extensionValue = extension
    ? `${fmtPct(extension.pct_above_close)} close · ${fmtPct(extension.pct_above_vwap)} VWAP`
    : '—'
  const extensionTitle = extension
    ? `${selectedSide} premium ₹${formatNumber(extension.premium)} vs last candle close ₹${formatNumber(extension.last_close)} (${fmtPct(extension.pct_above_close)}) and VWAP ₹${formatNumber(extension.vwap)} (${fmtPct(extension.pct_above_vwap)}). Warning if more than 5% above close or 25% above VWAP.`
    : 'No option premium extension data yet.'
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

  const riskBlockers = []
  if (readiness?.risk_halted) riskBlockers.push(`Trading is halted: ${readiness.risk_halt_reason || 'risk halt'}.`)
  if (readiness?.daily_loss_breached) riskBlockers.push(`Daily loss limit reached (${formatMoney(todayPnl)} of ${formatMoney(maxDailyLoss)}).`)
  if (Number.isFinite(maxTradesNum) && Number(dayTrades) >= maxTradesNum) riskBlockers.push(`Daily trade cap reached (${dayTrades}/${dayMax}).`)
  if (Number.isFinite(maxConsecNum) && Number(dayConsec) >= maxConsecNum) riskBlockers.push(`Consecutive-loss limit reached (${dayConsec}/${maxConsec}).`)
  if (readiness?.reentry_blocked_for_day) riskBlockers.push('Re-entry after a stop exit is blocked for the day.')
  if (cooldownActive) riskBlockers.push(`Re-entry cooldown: wait ${cooldownWait}s.`)
  const riskReason = statusOf(risk) === 'FAIL'
    ? (riskBlockers[0] ?? 'Risk controls block execution.')
    : (cooldownActive ? `Re-entry cooldown: wait ${cooldownWait}s.` : null)
  const blockerReasons = unique([
    ...(finalDecision.rejection_reasons ?? []).map((reason) => compactReason(
      reason, signalQuorum, readyIndicators, indicatorDiagnostics.length,
    )),
    compactReason(finalEligibility?.details, signalQuorum, readyIndicators, indicatorDiagnostics.length),
    indicatorDiagnostics.length && readyIndicators < indicatorDiagnostics.length
      ? `Indicators ${readyIndicators}/${indicatorDiagnostics.length} ready.`
      : null,
    technicalCount === 0 && scannedCount > 0 ? 'No technically eligible option.' : null,
    riskReason,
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
    { label: 'Readiness age', value: snapshotAge == null ? null : `${snapshotAge}s` },
    ...indicatorDiagnostics.map((item) => ({
      label: `${item.symbol} (${item.instrument_token})`,
      value: `${item.readiness_status} · ${item.candle_count}/${item.required_candle_count ?? '—'} candles · ${item.reason ?? 'Ready'}`,
    })),
  ]
  const strategyDiagnostics = families.map((family) => ({
    label: `${family.family} · ${family.direction} · ${family.status}`,
    value: [...(family.reasons ?? []), `Confidence ${formatNumber(family.confidence)}`].join(' · '),
  }))
  const selectionDiagnostics = [
    { label: 'Premium extension', value: extensionTitle },
    ...['CE', 'PE'].flatMap((side) => {
    const data = optionSelection[side] ?? {}
    return [
      { label: `${side} selection`, value: data.execution_reason ?? data.selection?.reason },
      { label: `${side} candidate counts`, value: `${data.affordable_contract_count ?? 0} affordable · ${data.technical_eligible_count ?? 0} technically eligible` },
      ...(data.candidates ?? []).map((candidate) => ({
        label: candidate.symbol ?? `${side} candidate`,
        value: `${candidate.status} · ${candidate.affordability_status} · ${contractDiagnostic(candidate)}`,
      })),
    ]
    }),
  ]
  const riskDiagnostics = [
    { label: 'Risk controls', value: risk?.details },
    { label: 'Today P&L', value: formatMoney(todayPnl) },
    { label: 'Charges today', value: formatMoney(todayCharges) },
    { label: 'Loss room left', value: `${formatMoney(lossRoom)} of ${formatMoney(maxDailyLoss)} (${formatNumber(lossUtil)}% used)` },
    { label: 'Trades left', value: tradesLeft == null ? null : String(tradesLeft) },
    { label: 'Consecutive-loss slots left', value: consecLeft == null ? null : String(consecLeft) },
    { label: 'Cooldown', value: cooldown ? (cooldown.active ? `Active · wait ${cooldownWait}s after ${cooldown.exit_reason || 'stop exit'}` : (cooldown.enabled ? 'Clear' : 'Disabled (0 minutes). Re-entry can occur on the same tick as an exit.')) : null },
    { label: 'Open position risk', value: openPosition ? `${openPosition.symbol ?? 'Open position'} · entry ₹${formatNumber(openPosition.entry_price)} · current ₹${formatNumber(openPosition.current_price)} · stop ₹${formatNumber(openPosition.effective_stop)} · P&L ${formatMoney(openPosition.unrealised_pnl)}` : 'No open position.' },
    { label: 'Source check', value: mismatch ? 'Mismatch between readiness and agent status.' : 'Match' },
    { label: 'Mode / live arm', value: `${String(paperMode ?? 'unknown').toUpperCase()} · ${liveArmed ? 'ARMED' : 'DISARMED'}` },
  ]
  const finalDiagnostics = [
    { label: 'Backend eligibility', value: finalEligibility?.details },
    { label: 'Decision status', value: finalDecision.status },
    { label: 'Backend blockers', value: (finalDecision.rejection_reasons ?? []).join(' · ') },
    { label: 'Scanner snapshot', value: snapshotAt },
    { label: 'Readiness read', value: readiness?.checked_at },
    { label: 'Read error', value: readinessError?.message },
  ]

  const sections = {
    finalDecision: {
      title: 'FINAL DECISION',
      status: decision.status,
      diagnostics: finalDiagnostics,
      content: (
        <>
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
        </>
      ),
    },
    marketData: {
      title: 'MARKET DATA',
      status: marketSectionStatus,
      diagnostics: marketDiagnostics,
      content: (
        <>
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
          {snapshotAge != null && snapshotAge > 60 && (
            <CheckRow
              label="Updated"
              status="WARNING"
              value={`${snapshotAge}s ago`}
              title={snapshotAt ? `Scanner snapshot at ${new Date(snapshotAt).toLocaleTimeString('en-GB', { hour12: false })} IST` : undefined}
            />
          )}
        </>
      ),
    },
    optionSelection: {
      title: 'OPTION SELECTION',
      status: optionSectionStatus,
      diagnostics: selectionDiagnostics,
      content: (
        <>
          <CheckRow label="Selected" status={selectionStatus} value={selectedValue} />
          <CheckRow label="Extension" status={extensionStatus} value={extensionValue} title={extensionTitle} />
          <CheckRow
            label="Aff./tech"
            status={affTechStatus}
            value={`${availableCount}/${technicalCount}`}
            title={`${availableCount} affordable · ${technicalCount}/${scannedCount || '—'} technically eligible`}
          />
        </>
      ),
    },
    riskExecution: {
      title: 'RISK & EXECUTION',
      status: riskSectionStatus,
      diagnostics: riskDiagnostics,
      content: (
        <>
          <CheckRow
            label="Risk/day"
            status={pendingReadiness ? 'WARNING' : sectionStatus(riskResult, tradeLimitStatus)}
            value={pendingReadiness ? 'Pending scan' : (
              <>
                <span style={{ color: 'var(--red)' }}>{dayLosses}L</span>/
                <span style={{ color: 'var(--green)' }}>{dayWins}W</span>{' '}
                · <span style={{ color: 'var(--orange)' }}>{dayTrades}/{dayMax}</span>{' '}
                · C{dayConsec}/{maxConsec}
              </>
            )}
            title={pendingReadiness
              ? 'No scanner snapshot yet. Risk counts appear after the next scan.'
              : `${dayLosses} losses / ${dayWins} wins today · ${dayTrades}/${dayMax} daily trades (${tradesLeft ?? '—'} left) · ${dayConsec}/${maxConsec} consecutive losses (${consecLeft ?? '—'} slots left)`}
          />
          <CheckRow
            label="Loss left"
            status={readiness?.daily_loss_breached ? 'FAIL' : lossUtil >= 80 ? 'WARNING' : lossRoom == null ? 'PENDING' : 'PASS'}
            value={formatMoney(lossRoom)}
            title={`Day P&L ${formatMoney(todayPnl)} · max daily loss ${formatMoney(maxDailyLoss)} · ${formatNumber(lossUtil)}% of limit used · charges today ${formatMoney(todayCharges)}`}
          />
          {cooldownActive && (
            <CheckRow
              label="Cooldown"
              status="WARNING"
              value={`${cooldownWait}s left`}
              title={`Re-entry cooldown after ${cooldown.exit_reason || 'stop exit'}: wait ${cooldownWait}s.`}
            />
          )}
          {openPosition && (
            <CheckRow
              label="Open pos"
              status={openStopPct != null && openStopPct < 2 ? 'WARNING' : 'PASS'}
              value={`₹${formatNumber(openPosition.current_price)} · stop ${openStopPct == null ? '—' : `${formatNumber(openStopPct)}%`}`}
              title={`${openPosition.symbol ?? 'Open position'} · entry ₹${formatNumber(openPosition.entry_price)} · current ₹${formatNumber(openPosition.current_price)} · stop ₹${formatNumber(openPosition.effective_stop)} · P&L ${formatMoney(openPosition.unrealised_pnl)}`}
            />
          )}
          {mismatch && (
            <CheckRow
              label="Sources"
              status="FAIL"
              value="Mismatch"
              title="Readiness and agent status disagree on mode or trade counts. Refresh before you trust these numbers."
            />
          )}
          <CheckRow
            label="Mode"
            status={modeResult}
            value={`${String(paperMode ?? 'UNKNOWN').toUpperCase()} / ${liveArmed ? 'ARMED' : 'DISARMED'}`}
          />
        </>
      ),
    },
    strategy: {
      title: 'STRATEGY',
      status: strategySectionStatus,
      diagnostics: strategyDiagnostics,
      content: (
        <>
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
        </>
      ),
    },
  }

  return (
    <aside className="trade-readiness-rail" aria-label="Live trade readiness checklist">
      <div className="trc-scroll">
        {SECTION_ORDER.map((key) => {
          const section = sections[key]
          return (
            <Section key={key} title={section.title} status={section.status} diagnostics={section.diagnostics}>
              {section.content}
            </Section>
          )
        })}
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
