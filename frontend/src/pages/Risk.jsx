import { useCallback, useEffect, useRef, useState } from 'react'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'
import { useCommandData } from '../data'
import { useModeTransition } from '../modeTransition'

const NUMERIC_FIELDS = [
  ['risk_per_trade_pct', 'RISK / TRADE % (HARD CAP 10)'],
  ['stop_loss_pct', 'STOP LOSS % (MINIMUM)'],
  ['stop_atr_multiplier', 'STOP ATR MULTIPLIER'],
  ['stop_atr_max_pct', 'STOP ATR MAX %'],
  ['breakeven_activation_pct', 'BREAKEVEN AT +%'],
  ['target_pct', 'TARGET % (TRAIL RUNS AFTER)'],
  ['trail_activation_pct', 'TRAIL ACTIVATION %'],
  ['trailing_stop_pct', 'TRAILING STOP %'],
  ['entry_spike_pullback_pct', 'SPIKE PULLBACK MIN %'],
]
const INTEGER_FIELDS = [
  ['max_trades_per_day', 'MAX TRADES / DAY (HARD CAP 5)'],
  ['max_open_positions', 'MAX OPEN POSITIONS'],
  ['max_consecutive_losses', 'MAX CONSECUTIVE LOSSES'],
  ['max_holding_minutes', 'MAX HOLDING MINUTES'],
  ['reentry_cooldown_minutes', 'RE-ENTRY COOLDOWN (MIN)'],
]

function money(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—'
  return `₹${Number(value).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
}

export default function Risk() {
  const { config, summary } = useCommandData()
  const { consumeRiskPrefetch } = useModeTransition()
  const activeMode = summary?.mode?.toLowerCase() === 'live'
    ? 'live'
    : summary?.mode?.toLowerCase() === 'paper' ? 'paper' : null
  const mode = activeMode ?? 'paper'
  const liveEnabled = config?.live_trading_enabled && mode === 'live'
  const [exposure, setExposure] = useState(null)
  const [form, setForm] = useState(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const modeRef = useRef(activeMode)
  modeRef.current = activeMode

  const load = useCallback(async () => {
    if (!activeMode) return
    try {
      const cached = consumeRiskPrefetch(activeMode)
      if (cached) {
        if (modeRef.current !== mode) return
        setExposure(cached.exposure)
        setForm((current) => current ?? cached.limits)
        setError(null)
        return
      }
      const [limits, state] = await Promise.all([
        api.riskLimits(activeMode),
        api.riskExposure(activeMode),
      ])
      if (modeRef.current !== activeMode) return
      if (state?.mode && state.mode !== activeMode) return
      setExposure(state)
      setForm((current) => current ?? limits)
      setError(null)
    } catch (cause) {
      if (modeRef.current !== activeMode) return
      setError(errorText(cause, 'Risk state could not be loaded.'))
    }
  }, [activeMode, consumeRiskPrefetch, mode])

  useEffect(() => {
    // Drop the previous mode's values before the new mode is loaded.
    setExposure(null)
    setForm(null)
    setError(null)
    setNotice(null)
    load()
    const timer = window.setInterval(load, 20000)
    return () => window.clearInterval(timer)
  }, [load])

  const save = async () => {
    setBusy('save')
    setError(null)
    setNotice(null)
    try {
      const payload = {}
      for (const [key] of [...NUMERIC_FIELDS, ...INTEGER_FIELDS]) {
        if (form?.[key] !== undefined) payload[key] = form[key]
      }
      if (form?.trailing_mode !== undefined) payload.trailing_mode = form.trailing_mode
      if (form?.eod_exit_time !== undefined) payload.eod_exit_time = form.eod_exit_time
      const updated = await api.updateRiskLimits(payload, mode)
      if (modeRef.current !== mode) return
      setForm(updated)
      await load()
      setNotice('Risk limits saved. Hard risk limits cannot be exceeded.')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const toggleHalt = async () => {
    setBusy('halt')
    setError(null)
    setNotice(null)
    try {
      const halted = exposure?.halted
      await api.setHalt(!halted, halted ? '' : reason, mode)
      setReason('')
      await load()
      setNotice(halted ? 'Trading resumed.' : 'Emergency halt engaged.')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const toggleEmergencyLock = async () => {
    setBusy('lock')
    setError(null)
    setNotice(null)
    try {
      const active = exposure?.emergency_lock?.active === true
      await api.setEmergencyLock(!active, active ? null : (reason || 'Emergency risk lock engaged by operator.'))
      setReason('')
      await load()
      setNotice(active ? 'Emergency risk lock cleared.' : 'Emergency risk lock engaged. It persists across restarts and days.')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const limits = exposure?.limits
  const latest = exposure?.latest_decision
  const live = exposure?.live_context
  const quality = latest?.quality_score ?? live?.trade_quality ?? null
  const condition = latest?.market_condition ?? live?.market_condition ?? null
  const qualitySource = latest?.quality_source ?? (live?.trade_quality ? 'live_analysis' : null)
  const conditionSource = latest?.condition_source ?? (live?.market_condition ? 'live_analysis' : null)
  const checklist = exposure?.checklist ?? []

  return (
    <div className="page-block">
      <PageHead
        eyebrow="RISK · RM-10"
        title="RISK"
        sub="Risk percentages and trading rules are shared across PAPER and LIVE. The risk engine runs server-side at decision time and again at execution time."
        actions={
          <>
            <StatusTag status={exposure?.halted ? 'offline' : 'online'} text={exposure?.halted ? 'HALTED' : 'ACTIVE'} />
            <GhostButton onClick={load}>REFRESH</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}

      {exposure?.breaches?.length > 0 && (
        <p className="notice bad">Breaches: {exposure.breaches.join(' ')}</p>
      )}
      {exposure?.mode === 'live' && exposure?.capital_available === false && (
        <p className="notice bad">Live capital is unavailable from Angel One RMS. Live risk limits are not calculated from paper capital, and live entries are blocked until a live balance is available.</p>
      )}

      <div className="two-col">
        <Plate title="KILL SWITCH" code="EMERGENCY">
          <p className="plate-note">
            {exposure?.halted
              ? `Trading is halted: ${exposure.halt_reason || 'no reason recorded'}.`
              : (exposure?.emergency_lock?.active
                ? `Emergency risk lock active: ${exposure.emergency_lock.reason}`
                : 'No halt is active. Engaging it blocks every new entry until resumed.')}
          </p>
          <label className="field">
            <span>REASON (REQUIRED TO HALT OR LOCK)</span>
            <input
              value={reason}
              maxLength={300}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Manual intervention"
            />
          </label>
          <div className="form-actions">
            <GhostButton
              onClick={toggleHalt}
              disabled={busy === 'halt' || (!exposure?.halted && !reason.trim())}
            >
              {exposure?.halted ? 'RESUME TRADING' : 'HALT TRADING'}
            </GhostButton>
            <GhostButton
              onClick={toggleEmergencyLock}
              disabled={busy === 'lock' || (!exposure?.emergency_lock?.active && !reason.trim())}
            >
              {exposure?.emergency_lock?.active ? 'CLEAR EMERGENCY LOCK' : 'ENGAGE EMERGENCY LOCK'}
            </GhostButton>
          </div>
          <div className="plate-line" />
          <span className="plate-title">LIVE TRADING</span>
          <Matrix
            rows={[
              ['Live orders', liveEnabled ? 'ON · PREFLIGHT GATED' : 'DISABLED · CONFIG', liveEnabled ? '' : 'warn'],
              ['Confirmation', 'LIVE TRADE PHRASE'],
              ['AI order access', 'NONE'],
              ['Emergency lock', exposure?.emergency_lock?.active ? 'ACTIVE · PERSISTED' : 'OFF', exposure?.emergency_lock?.active ? 'bad' : ''],
            ]}
          />
        </Plate>

        <Plate
          title="LIMITS"
          code={limits ? `${limits.risk_per_trade_pct ?? '—'}% RISK` : 'DEFAULT'}
          right={<GhostButton onClick={save} disabled={busy === 'save' || !form}>{busy === 'save' ? 'SAVING' : 'SAVE'}</GhostButton>}
        >
          {!form ? (
            <p className="plate-note">Loading limits…</p>
          ) : (
            <>
              <Matrix
                rows={[
                  ['Max capital / trade (derived from capital)', money(limits?.max_capital_per_trade ?? form.max_capital_per_trade)],
                  ['Max daily loss (derived from capital)', money(limits?.max_daily_loss ?? form.max_daily_loss)],
                ]}
              />
              <div className="form-grid" style={{ alignItems: 'end' }}>
                {NUMERIC_FIELDS.map(([key, label]) => (
                  <label className="field" key={key}>
                    <span>{label}</span>
                    <input
                      type="number"
                      step="0.1"
                      value={form[key] ?? ''}
                      onChange={(event) => setForm({ ...form, [key]: event.target.value })}
                    />
                  </label>
                ))}
                {INTEGER_FIELDS.map(([key, label]) => (
                  <label className="field" key={key}>
                    <span>{label}</span>
                    <input
                      type="number"
                      step="1"
                      value={form[key] ?? ''}
                      onChange={(event) => setForm({ ...form, [key]: event.target.value })}
                    />
                  </label>
                ))}
                <label className="field">
                  <span>TRAILING ENGINE</span>
                  <select
                    value={form.trailing_mode ?? 'fixed_pct'}
                    onChange={(event) => setForm({ ...form, trailing_mode: event.target.value })}
                  >
                    <option value="fixed_pct">FIXED %</option>
                    <option value="ratchet">GAIN RATCHET</option>
                    <option value="volatility">VOLATILITY (ATR)</option>
                  </select>
                </label>
                <label className="field">
                  <span>END-OF-DAY EXIT (IST)</span>
                  <input
                    type="time"
                    step="60"
                    value={form.eod_exit_time ?? ''}
                    onChange={(event) => setForm({ ...form, eod_exit_time: event.target.value })}
                  />
                </label>
              </div>
              <p className="plate-note">
                Hard ceilings: max trades/day {form?.hard_ceilings?.max_trades_per_day}, daily loss {form?.hard_ceilings?.max_daily_loss_pct}%,
                risk/trade {form?.hard_ceilings?.risk_per_trade_pct}%, stop {form?.hard_ceilings?.stop_loss_pct}%, trailing {form?.hard_ceilings?.trailing_stop_pct}%.
                Re-entry after a stop exit is allowed within the daily trade cap. Stops use ATR when it fits the risk budget, else the fixed stop.
                A stop exits when price reaches it. Breakeven is optional at +{form?.breakeven_activation_pct ?? 8}%; trailing starts at +{form?.trail_activation_pct ?? 10}% and protects profit. Set breakeven to 0 to disable it.
              </p>
            </>
          )}
        </Plate>
      </div>

      <div className="two-col">
        <Plate
          title="TRADE QUALITY & MARKET CONDITION"
          code={latest ? String(latest.status ?? '').toUpperCase() : (quality || condition ? 'LIVE ANALYSIS' : 'NO DECISIONS')}
        >
          {!quality && !condition ? (
            <p className="plate-note">
              {latest ? 'The latest decision has no quality score or market condition yet. Run an agent cycle to fill them.' : 'No decision has been recorded yet.'}
            </p>
          ) : (
            <>
              <div className="metric-row">
                <Readout label="QUALITY SCORE" value={quality?.total != null ? `${quality.total} / 100` : '—'} />
                <Readout label="MINIMUM" value={limits?.quality_min_score != null ? String(limits.quality_min_score) : '—'} />
                <Readout label="MARKET CONDITION" value={condition?.condition ?? '—'} />
                <Readout label="CONFIDENCE" value={condition?.confidence != null ? `${condition.confidence}%` : '—'} />
              </div>
              <p className="plate-note">
                Source: {qualitySource === 'decision' || conditionSource === 'decision' ? 'latest decision' : 'live analysis'}
                {live?.captured_at && qualitySource !== 'decision' ? ` · captured ${new Date(live.captured_at).toLocaleTimeString('en-GB', { hour12: false })}` : ''}.
              </p>
              {quality?.components?.length > 0 && (
                <Matrix
                  rows={quality.components.map((c) => [
                    `${c.label} (${c.weight}%)`,
                    `${c.score}/100${(c.reasons ?? [])[0] ? ` · ${(c.reasons ?? [])[0]}` : ''}`,
                  ])}
                />
              )}
              {condition?.reasons?.length > 0 && (
                <p className="plate-note">Market condition: {condition.reasons.join(' ')}</p>
              )}
              <p className="plate-note">
                Latest rejection reason: {latest?.rejection_reason || 'None (not blocked).'}
              </p>
            </>
          )}
        </Plate>

        <Plate title="ENTRY CHECKLIST" code={exposure?.entry_gate?.allowed ? 'PERMITTED' : 'REJECTED'}>
          <p className="plate-note">
            {exposure?.entry_gate?.allowed
              ? 'Every risk check passed. A new entry is permitted if the strategy and quality checks also pass.'
              : 'A new entry is blocked by the risk engine. Exact reasons are shown below.'}
          </p>
          {checklist.length === 0 ? (
            <p className="plate-note">Checklist is unavailable.</p>
          ) : (
            <Matrix
              rows={checklist.map((row) => [
                row.label,
                `${row.status} · ${row.detail}`,
                row.status === 'PASS' ? '' : 'bad',
              ])}
            />
          )}
        </Plate>
      </div>
    </div>
  )
}
