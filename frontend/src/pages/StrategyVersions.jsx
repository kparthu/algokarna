import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

const STATUS_TAG = {
  active: 'online',
  paper: 'configured',
  draft: 'pending',
  inactive: 'locked',
  rejected: 'offline',
}

const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })

function money(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  const amount = Number(value)
  return `${amount < 0 ? '-' : ''}₹${number.format(Math.abs(amount))}`
}

function pct(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return `${number.format(value)}%`
}

function moment(value) {
  if (!value) return '—'
  const stamp = new Date(value)
  if (Number.isNaN(stamp.getTime())) return '—'
  return stamp.toLocaleString('en-GB', { hour12: false })
}

function showActual(value) {
  if (value == null) return '—'
  if (typeof value === 'boolean') return value ? 'YES' : 'NO'
  if (typeof value === 'number') return number.format(value)
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.length ? value.join(', ') : 'NONE'
  if (typeof value === 'object') {
    return Object.entries(value)
      .map(([key, val]) => `${key.replaceAll('_', ' ')} ${typeof val === 'number' ? number.format(val) : String(val)}`)
      .join(' · ')
  }
  return String(value)
}

function versionLabel(version) {
  return version ? `${version.version} · ${version.name ?? ''}`.trim() : '—'
}

function ValidationReport({ validation }) {
  if (!validation) {
    return <p className="plate-note">No validation has been run for this version yet. Run validation to check the PAPER evidence.</p>
  }
  const metrics = validation.metrics ?? {}
  const window = validation.window ?? {}
  const checks = validation.checks ?? []
  const shadowA = validation.shadow?.guard_a
  const shadowD = validation.shadow?.guard_d
  const conditions = Object.entries(validation.market_conditions ?? {})
  const passed = validation.status === 'passed'
  return (
    <>
      <p className={`notice ${passed ? 'ok' : 'bad'}`}>
        {passed
          ? `Validation passed for ${validation.version} at ${moment(validation.evaluated_at)}. Promotion still needs your explicit approval phrase.`
          : `Validation failed for ${validation.version} at ${moment(validation.evaluated_at)}. Failed checks: ${(validation.failed_checks ?? []).map((check) => check.label ?? check.key).join(', ') || 'none'}.`}
      </p>
      <p className="muted-note">
        PAPER only. {window.paper_sessions ?? 0} PAPER session(s) and {window.decisions ?? 0} PAPER decision(s) tagged with this version,
        from {moment(window.first_decision_at)} to {moment(window.last_decision_at)}. LIVE decisions and trades are excluded.
      </p>

      <div className="plate-line" />
      <span className="plate-title">METRICS</span>
      <div className="metric-row">
        <Readout label="TRADES" value={metrics.total_trades ?? 0} sub={`${metrics.wins ?? 0} W / ${metrics.losses ?? 0} L / ${metrics.breakeven ?? 0} BE`} />
        <Readout label="NET P&L AFTER CHARGES" value={money(metrics.net_pnl_after_charges)} tone={(metrics.net_pnl_after_charges ?? 0) < 0 ? 'neg' : 'pos'} sub={`charges ${money(metrics.charges)}`} />
        <Readout label="PROFIT FACTOR" value={metrics.profit_factor == null ? '—' : number.format(metrics.profit_factor)} />
        <Readout label="WIN RATE" value={pct(metrics.win_rate_pct)} />
        <Readout label="MAX DRAWDOWN" value={money(metrics.max_drawdown)} tone="neg" sub={`${pct(metrics.drawdown_pct_of_paper_capital)} of ${money(metrics.paper_capital)}`} />
        <Readout label="MAX CONSECUTIVE LOSSES" value={metrics.max_consecutive_losses ?? 0} />
        <Readout label="LOSING DAYS" value={`${metrics.losing_days ?? 0} / ${metrics.traded_days ?? 0}`} sub={pct(metrics.losing_days_ratio_pct)} />
      </div>

      <div className="plate-line" />
      <span className="plate-title">CHECKS</span>
      <div className="data-table scroll-inner">
        <div className="data-row data-head" style={{ gridTemplateColumns: '1.6fr .5fr 1.2fr 1fr' }}>
          <span style={{ textAlign: 'left' }}>CHECK</span>
          <span>RESULT</span>
          <span style={{ textAlign: 'left' }}>ACTUAL</span>
          <span style={{ textAlign: 'left' }}>REQUIRED</span>
        </div>
        {checks.map((check) => (
          <div className="data-row" key={check.key} style={{ gridTemplateColumns: '1.6fr .5fr 1.2fr 1fr' }}>
            <span style={{ textAlign: 'left' }}>{check.label}</span>
            <span className={check.pass ? 'pos' : 'neg'}>{check.pass ? 'PASS' : 'FAIL'}</span>
            <span style={{ textAlign: 'left' }}>{showActual(check.actual)}</span>
            <span style={{ textAlign: 'left' }}>{check.required}</span>
          </div>
        ))}
      </div>

      {conditions.length > 0 && (
        <>
          <div className="plate-line" />
          <span className="plate-title">PERFORMANCE BY MARKET CONDITION</span>
          <div className="data-table scroll-inner">
            <div className="data-row data-head" style={{ gridTemplateColumns: '1.4fr .5fr .5fr .5fr .8fr .7fr' }}>
              <span style={{ textAlign: 'left' }}>CONDITION</span>
              <span>TRADES</span>
              <span>WINS</span>
              <span>LOSSES</span>
              <span>NET P&amp;L</span>
              <span>WIN RATE</span>
            </div>
            {conditions.map(([key, bucket]) => (
              <div className="data-row" key={key} style={{ gridTemplateColumns: '1.4fr .5fr .5fr .5fr .8fr .7fr' }}>
                <span style={{ textAlign: 'left' }}>{key.replaceAll('_', ' ')}</span>
                <span>{bucket.trades}</span>
                <span>{bucket.wins}</span>
                <span>{bucket.losses}</span>
                <span className={(bucket.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>{money(bucket.net_pnl)}</span>
                <span>{pct(bucket.win_rate_pct)}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {(validation.shadow?.guard_enabled_in_version || shadowA) && (
        <>
          <div className="plate-line" />
          <span className="plate-title">MOMENTUM GUARD SHADOW EVIDENCE · PAPER ONLY</span>
          <Matrix
            rows={[
              ['Guard enabled in this version', validation.shadow?.guard_enabled_in_version ? `YES · ${String(validation.shadow?.guard_scope_in_version ?? 'all').replaceAll('_', ' ').toUpperCase()}` : 'NO'],
              ['Guard A flagged completed / losing / profitable', shadowA ? `${shadowA.flagged_completed ?? 0} / ${shadowA.losing_entries_flagged ?? 0} / ${shadowA.profitable_entries_flagged ?? 0}` : '—'],
              ['Guard A false entry blocks / missed net profit', shadowA ? `${shadowA.missed_profitable_opportunities ?? 0} / ${money(shadowA.missed_net_pnl)}` : '—'],
              ['Guard D flagged completed / losing / profitable', shadowD ? `${shadowD.flagged_completed ?? 0} / ${shadowD.losing_entries_flagged ?? 0} / ${shadowD.profitable_entries_flagged ?? 0}` : '—'],
            ]}
          />
          <p className="muted-note">{validation.shadow?.note}</p>
        </>
      )}
    </>
  )
}

export default function StrategyVersions() {
  const navigate = useNavigate()
  const [view, setView] = useState(null)
  const [selectedId, setSelectedId] = useState(null)
  const [detail, setDetail] = useState(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [validation, setValidation] = useState(null)

  const [draftName, setDraftName] = useState('')
  const [draftDescription, setDraftDescription] = useState('')
  const [draftDefinition, setDraftDefinition] = useState('')
  const [draftBaseId, setDraftBaseId] = useState(null)

  const [testReason, setTestReason] = useState('')
  const [promoteReason, setPromoteReason] = useState('')
  const [promotePhrase, setPromotePhrase] = useState('')
  const [rollbackTargetId, setRollbackTargetId] = useState('')
  const [rollbackReason, setRollbackReason] = useState('')
  const [rollbackPhrase, setRollbackPhrase] = useState('')

  const loadDetail = useCallback(async (id) => {
    if (!id) return
    try {
      const data = await api.strategyVersion(id)
      setDetail(data)
      setValidation(data.validation ?? null)
    } catch (cause) {
      setError(errorText(cause, 'Strategy version could not be loaded.'))
    }
  }, [])

  const refresh = useCallback(async (preferredId = null) => {
    try {
      const data = await api.strategyState()
      setView(data)
      setError(null)
      const versions = data.versions ?? []
      const nextId = preferredId
        ?? (versions.some((item) => item.id === selectedId) ? selectedId : null)
        ?? data.state?.active_version_id
      setSelectedId(nextId ?? null)
      if (nextId) await loadDetail(nextId)
      return data
    } catch (cause) {
      setError(errorText(cause, 'Strategy versions could not be loaded.'))
      return null
    } finally {
      setLoading(false)
    }
  }, [selectedId, loadDetail])

  useEffect(() => {
    refresh()
    // Load once on mount; later refreshes are explicit or follow an action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const active = view?.active ?? null
  const paperCandidate = view?.paper_candidate ?? null
  const versions = view?.versions ?? []
  const inactiveVersions = versions.filter((item) => item.status === 'inactive')

  // When the active version changes or the page opens, seed the draft editor
  // from the active definition so a new draft starts as an exact copy.
  useEffect(() => {
    if (!active) return
    if (draftBaseId === active.id) return
    setDraftBaseId(active.id)
    setDraftDefinition(JSON.stringify(active.definition, null, 2))
  }, [active, draftBaseId])

  useEffect(() => {
    if (!inactiveVersions.length) {
      if (rollbackTargetId) setRollbackTargetId('')
      return
    }
    if (inactiveVersions.some((item) => String(item.id) === String(rollbackTargetId))) return
    setRollbackTargetId(String(inactiveVersions[0].id))
  }, [inactiveVersions, rollbackTargetId])

  const selectVersion = async (id) => {
    setSelectedId(id)
    setNotice(null)
    setError(null)
    setPromotePhrase('')
    setPromoteReason('')
    await loadDetail(id)
  }

  const run = async (label, action, message) => {
    setBusy(label)
    setError(null)
    setNotice(null)
    try {
      const result = await action()
      if (message) setNotice(message(result))
      return result
    } catch (cause) {
      setError(errorText(cause))
      return null
    } finally {
      setBusy('')
    }
  }

  const createDraft = () =>
    run(
      'create',
      async () => {
        if (!draftName.trim()) throw new Error('Draft name is required.')
        let definition
        try {
          definition = JSON.parse(draftDefinition)
        } catch {
          throw new Error('The strategy definition is not valid JSON. Check the brackets, quotes and commas.')
        }
        const result = await api.createStrategyVersion({
          name: draftName.trim(),
          description: draftDescription.trim() || null,
          definition,
          base_version_id: active?.id ?? null,
        })
        setDraftName('')
        setDraftDescription('')
        await refresh(result.version.id)
        return result
      },
      (result) => `Draft ${result.version.version} created from ${active?.version ?? 'the active version'}. It is not live in either mode.`,
    )

  const assignPaper = () =>
    run(
      'paper',
      async () => {
        await api.assignStrategyPaperTest(selectedId, { reason: testReason.trim() || null })
        setTestReason('')
        await refresh(selectedId)
      },
      () => `${detail?.version ?? 'The version'} is now the PAPER test candidate. LIVE keeps the active version until you promote it.`,
    )

  const clearPaper = () =>
    run(
      'clear',
      async () => {
        await api.clearStrategyPaperTest({ version_id: selectedId, reason: testReason.trim() || null })
        setTestReason('')
        await refresh(selectedId)
      },
      () => 'PAPER test candidate cleared. PAPER uses the active version again.',
    )

  const validate = () =>
    run(
      'validate',
      async () => {
        const result = await api.validateStrategyVersion(selectedId)
        setValidation(result)
        await refresh(selectedId)
        return result
      },
      (result) => (result.status === 'passed'
        ? `Validation passed for ${result.version}. Review the checks, then promote with the approval phrase.`
        : `Validation failed for ${result.version}. ${(result.failed_checks ?? []).map((check) => check.key).join(', ')}`),
    )

  const promote = () =>
    run(
      'promote',
      async () => {
        const result = await api.promoteStrategyVersion(selectedId, {
          approval_phrase: promotePhrase,
          reason: promoteReason.trim() || null,
        })
        setPromotePhrase('')
        setPromoteReason('')
        await refresh(selectedId)
        return result
      },
      (result) => `${result.promoted.version} is now the shared active version for PAPER and LIVE. The previous active version is kept for rollback.`,
    )

  const rollback = () =>
    run(
      'rollback',
      async () => {
        const target = versions.find((item) => String(item.id) === String(rollbackTargetId))
        const result = await api.rollbackStrategyVersion({
          target_version_id: Number(rollbackTargetId),
          approval_phrase: rollbackPhrase,
          reason: rollbackReason.trim() || null,
        })
        setRollbackPhrase('')
        setRollbackReason('')
        await refresh(target?.id ?? selectedId)
        return result
      },
      (result) => `Rolled back to ${result.rolled_back_to.version}. PAPER and LIVE use it again.`,
    )

  const canTestInPaper = detail && ['draft'].includes(detail.status)
  const isPaperCandidate = detail && paperCandidate && paperCandidate.id === detail.id
  const canPromote = detail && ['draft', 'paper'].includes(detail.status)
  const promoteExpected = detail ? `PROMOTE ${detail.version}` : ''
  const promoteMatches = detail && promotePhrase.trim().toUpperCase() === promoteExpected
  const rollbackTarget = versions.find((item) => String(item.id) === String(rollbackTargetId)) ?? null
  const rollbackExpected = rollbackTarget ? `ROLLBACK ${rollbackTarget.version}` : ''
  const rollbackMatches = rollbackTarget && rollbackPhrase.trim().toUpperCase() === rollbackExpected

  const storedValidation = validation ?? detail?.validation ?? null

  return (
    <div className="page-block">
      <PageHead
        eyebrow="SHARED STRATEGY VERSIONS · SV-01"
        title="STRATEGY VERSIONS"
        sub="PAPER and LIVE use one shared strategy engine. PAPER can test a candidate version. Promotion to the shared active version needs a passing validation and your explicit approval phrase. LIVE orders and open positions are never changed by promotion or rollback."
        actions={
          <>
            <StatusTag
              status={active ? 'online' : 'not_configured'}
              text={active ? `ACTIVE ${active.version}` : 'NO ACTIVE VERSION'}
            />
            <GhostButton onClick={() => navigate('/risk')}>RISK</GhostButton>
            <GhostButton onClick={() => refresh(selectedId)} disabled={loading || busy !== ''}>
              {loading ? 'LOADING' : 'REFRESH'}
            </GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}

      <Plate title="SHARED STATE" code={view?.state ? `UPDATED ${moment(view.state.updated_at)}` : 'LOADING'}>
        <Matrix
          rows={[
            ['Shared active · PAPER and LIVE', active ? versionLabel(active) : '—', ''],
            ['PAPER test candidate', paperCandidate ? versionLabel(paperCandidate) : 'NONE · PAPER USES THE ACTIVE VERSION', ''],
            ['PAPER resolves', view?.resolved?.paper != null ? versionLabel(versions.find((item) => item.id === view.resolved.paper)) : '—'],
            ['LIVE resolves', view?.resolved?.live != null ? versionLabel(versions.find((item) => item.id === view.resolved.live)) : '—'],
            ['Last state change by', view?.state?.updated_by ?? '—'],
          ]}
        />
      </Plate>

      <div className="two-col">
        <Plate title="VERSIONS" code={`${versions.length} VERSIONS`}>
          {versions.length === 0 && !loading ? (
            <p className="plate-note">No strategy versions found.</p>
          ) : (
            <div className="list-rail">
              {versions.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={`list-item ${selectedId === item.id ? 'active' : ''}`}
                  onClick={() => selectVersion(item.id)}
                >
                  <span>
                    <strong>{item.version} · {item.name}</strong>
                    <small>
                      {item.status === 'active' && view?.resolved?.live === item.id ? 'SHARED ACTIVE · PAPER + LIVE' : ''}
                      {item.id === paperCandidate?.id ? ' PAPER TEST CANDIDATE' : ''}
                      {item.status === 'inactive' ? ' ROLLBACK VERSION' : ''}
                      {` · VALIDATION ${String(item.validation_status ?? 'not_run').replaceAll('_', ' ').toUpperCase()}`}
                    </small>
                  </span>
                  <StatusTag status={STATUS_TAG[item.status] ?? 'pending'} text={String(item.status ?? 'unknown').toUpperCase()} />
                </button>
              ))}
            </div>
          )}

          <div className="plate-line" />
          <span className="plate-title">CREATE DRAFT FROM ACTIVE</span>
          <p className="muted-note">
            The draft copies the active version ({active?.version ?? '—'}). Edit the definition below to change strategy parameters before creating it.
            Risk percentages and capital stay in the shared risk profile and are not part of this definition.
          </p>
          <div className="form-grid">
            <label className="field">
              <span>DRAFT NAME</span>
              <input
                value={draftName}
                maxLength={120}
                onChange={(event) => setDraftName(event.target.value)}
                placeholder="Momentum guard enabled"
              />
            </label>
            <label className="field">
              <span>DESCRIPTION</span>
              <input
                value={draftDescription}
                maxLength={300}
                onChange={(event) => setDraftDescription(event.target.value)}
                placeholder="What changes and why"
              />
            </label>
            <label className="field wide">
              <span>STRATEGY DEFINITION (JSON · COPIED FROM {active?.version ?? 'ACTIVE'})</span>
              <textarea
                value={draftDefinition}
                rows={16}
                spellCheck={false}
                onChange={(event) => setDraftDefinition(event.target.value)}
                style={{ fontFamily: 'var(--mono)', fontSize: 11 }}
              />
            </label>
          </div>
          <div className="form-actions">
            <GhostButton
              onClick={() => active && setDraftDefinition(JSON.stringify(active.definition, null, 2))}
              disabled={!active}
            >
              RESET TO ACTIVE DEFINITION
            </GhostButton>
            <GhostButton onClick={createDraft} disabled={busy === 'create' || !draftName.trim() || !active}>
              {busy === 'create' ? 'CREATING' : 'CREATE DRAFT'}
            </GhostButton>
          </div>
        </Plate>

        <Plate
          title={detail ? `${detail.version} · ${detail.name}`.toUpperCase() : 'VERSION DETAIL'}
          code={detail ? detail.definition_hash.slice(0, 12) : '—'}
          right={detail && (
            <StatusTag status={STATUS_TAG[detail.status] ?? 'pending'} text={String(detail.status ?? 'unknown').toUpperCase()} />
          )}
        >
          {!detail ? (
            <p className="plate-note">Select a version to see its details.</p>
          ) : (
            <>
              {detail.description && <p className="plate-note">{detail.description}</p>}
              <Matrix
                rows={[
                  ['Status', String(detail.status ?? '—').toUpperCase()],
                  ['Parent version', detail.parent_version_id == null ? '—' : (versions.find((item) => item.id === detail.parent_version_id)?.version ?? detail.parent_version_id)],
                  ['Definition hash', detail.definition_hash],
                  ['Created', `${moment(detail.created_at)} · ${detail.created_by ?? '—'}`],
                  ['PAPER test started', moment(detail.paper_test_started_at)],
                  ['Validation', `${String(detail.validation_status ?? 'not_run').replaceAll('_', ' ').toUpperCase()}${detail.validated_at ? ` · ${moment(detail.validated_at)}` : ''}`],
                  ['Approved', detail.approved_at ? `${moment(detail.approved_at)} · ${detail.approved_by ?? '—'}` : '—'],
                  ['Deployed', moment(detail.deployed_at)],
                ]}
              />

              <div className="plate-line" />
              <span className="plate-title">ACTIONS</span>
              {detail.status === 'active' && (
                <p className="muted-note">
                  This is the shared active version. Create a draft to test a change in PAPER. To restore a previous version, use rollback below.
                </p>
              )}
              {detail.status === 'rejected' && (
                <p className="plate-note">This version is rejected and cannot be tested or promoted.</p>
              )}
              {detail.status === 'inactive' && (
                <p className="plate-note">This is the preserved rollback version. Restore it with the rollback action below.</p>
              )}
              {canTestInPaper && (
                <>
                  <label className="field wide">
                    <span>PAPER TEST REASON (OPTIONAL)</span>
                    <input
                      value={testReason}
                      maxLength={300}
                      onChange={(event) => setTestReason(event.target.value)}
                      placeholder="Test momentum guard in PAPER"
                    />
                  </label>
                  <div className="form-actions">
                    <GhostButton onClick={assignPaper} disabled={busy === 'paper'}>
                      {busy === 'paper' ? 'ASSIGNING' : 'ASSIGN AS PAPER TEST CANDIDATE'}
                    </GhostButton>
                  </div>
                  <p className="muted-note">
                    PAPER entries then use this draft. LIVE keeps the active version. The common engine runs the same code path in both modes.
                  </p>
                </>
              )}
              {isPaperCandidate && (
                <>
                  <div className="form-actions">
                    <GhostButton onClick={clearPaper} disabled={busy === 'clear'}>
                      {busy === 'clear' ? 'CLEARING' : 'CLEAR PAPER TEST CANDIDATE'}
                    </GhostButton>
                  </div>
                  <p className="muted-note">Clearing returns PAPER to the shared active version. The version becomes a draft again.</p>
                </>
              )}
              {['draft', 'paper', 'inactive', 'rejected'].includes(detail.status) && (
                <div className="form-actions">
                  <GhostButton onClick={validate} disabled={busy === 'validate'}>
                    {busy === 'validate' ? 'VALIDATING' : 'RUN VALIDATION'}
                  </GhostButton>
                </div>
              )}

              {canPromote && (
                <>
                  <div className="plate-line" />
                  <span className="plate-title">PROMOTE TO SHARED ACTIVE · PAPER + LIVE</span>
                  <p className="muted-note">
                    Promotion reruns validation first. If validation fails, nothing changes. Open positions keep their recorded exit configuration. Type
                    {' '}<b>{promoteExpected}</b>{' '}to approve.
                  </p>
                  <div className="form-grid">
                    <label className="field">
                      <span>APPROVAL PHRASE</span>
                      <input
                        value={promotePhrase}
                        onChange={(event) => setPromotePhrase(event.target.value)}
                        placeholder={promoteExpected}
                        autoComplete="off"
                      />
                    </label>
                    <label className="field">
                      <span>REASON (OPTIONAL)</span>
                      <input
                        value={promoteReason}
                        maxLength={300}
                        onChange={(event) => setPromoteReason(event.target.value)}
                        placeholder="PAPER validation passed"
                      />
                    </label>
                  </div>
                  <div className="form-actions">
                    <GhostButton onClick={promote} disabled={busy === 'promote' || !promoteMatches}>
                      {busy === 'promote' ? 'PROMOTING' : `PROMOTE ${detail.version}`}
                    </GhostButton>
                  </div>
                  {!promoteMatches && promotePhrase.trim() !== '' && (
                    <p className="inline-alert">The approval phrase must be exactly {promoteExpected}.</p>
                  )}
                </>
              )}

              {inactiveVersions.length > 0 && (
                <>
                  <div className="plate-line" />
                  <span className="plate-title">ROLLBACK TO A PREVIOUS VERSION · PAPER + LIVE</span>
                  <p className="muted-note">
                    Rollback restores a preserved inactive version for both modes. Open positions keep their recorded exit configuration. Type
                    {' '}<b>{rollbackExpected || 'ROLLBACK vX'}</b>{' '}to approve.
                  </p>
                  <div className="form-grid">
                    <label className="field">
                      <span>ROLLBACK TARGET</span>
                      <select
                        value={rollbackTargetId}
                        onChange={(event) => {
                          setRollbackTargetId(event.target.value)
                          setRollbackPhrase('')
                        }}
                      >
                        {inactiveVersions.map((item) => (
                          <option key={item.id} value={item.id}>{item.version} · {item.name}</option>
                        ))}
                      </select>
                    </label>
                    <label className="field">
                      <span>APPROVAL PHRASE</span>
                      <input
                        value={rollbackPhrase}
                        onChange={(event) => setRollbackPhrase(event.target.value)}
                        placeholder={rollbackExpected || 'ROLLBACK vX'}
                        autoComplete="off"
                      />
                    </label>
                    <label className="field wide">
                      <span>REASON (OPTIONAL)</span>
                      <input
                        value={rollbackReason}
                        maxLength={300}
                        onChange={(event) => setRollbackReason(event.target.value)}
                        placeholder="Restore previous strategy"
                      />
                    </label>
                  </div>
                  <div className="form-actions">
                    <GhostButton onClick={rollback} disabled={busy === 'rollback' || !rollbackMatches}>
                      {busy === 'rollback' ? 'ROLLING BACK' : `ROLLBACK ${rollbackTarget?.version ?? ''}`}
                    </GhostButton>
                  </div>
                  {rollbackTarget && !rollbackMatches && rollbackPhrase.trim() !== '' && (
                    <p className="inline-alert">The approval phrase must be exactly {rollbackExpected}.</p>
                  )}
                </>
              )}

              <div className="plate-line" />
              <span className="plate-title">DEFINITION</span>
              <pre
                className="mono"
                style={{ margin: 0, padding: 10, overflowX: 'auto', fontSize: 11, lineHeight: 1.5, border: '1px solid var(--line, #23303a)', borderRadius: 4 }}
              >
                {JSON.stringify(detail.definition, null, 2)}
              </pre>
            </>
          )}
        </Plate>
      </div>

      {detail && (
        <Plate title={`VALIDATION · ${detail.version}`} code={String(storedValidation?.status ?? 'NOT RUN').toUpperCase()}>
          <ValidationReport validation={storedValidation} />
        </Plate>
      )}

      {detail && (
        <Plate title="VERSION EVENTS" code={`${(detail.events ?? []).length} EVENTS`}>
          {(detail.events ?? []).length === 0 ? (
            <p className="plate-note">No events recorded for this version.</p>
          ) : (
            <div className="data-table scroll-inner">
              <div className="data-row data-head" style={{ gridTemplateColumns: '1fr 1.2fr .6fr 1.8fr' }}>
                <span style={{ textAlign: 'left' }}>WHEN</span>
                <span style={{ textAlign: 'left' }}>EVENT</span>
                <span>ACTOR</span>
                <span style={{ textAlign: 'left' }}>REASON</span>
              </div>
              {detail.events.map((event) => (
                <div className="data-row" key={event.id} style={{ gridTemplateColumns: '1fr 1.2fr .6fr 1.8fr' }}>
                  <span style={{ textAlign: 'left' }}>{moment(event.ts ?? event.created_at)}</span>
                  <span style={{ textAlign: 'left' }}>{String(event.event_type ?? '').replaceAll('_', ' ').toUpperCase()}</span>
                  <span>{event.actor ?? '—'}</span>
                  <span style={{ textAlign: 'left' }}>{event.reason ?? '—'}</span>
                </div>
              ))}
            </div>
          )}
        </Plate>
      )}
    </div>
  )
}
