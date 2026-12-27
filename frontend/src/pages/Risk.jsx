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

function Bar({ value, max, tone }) {
  const pct = max ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
  return (
    <div className={`bar ${tone || ''}`}>
      <span style={{ width: `${pct}%` }} />
    </div>
  )
}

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
  const [performance, setPerformance] = useState(null)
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
        setPerformance(cached.performance)
        setForm((current) => current ?? cached.limits)
        setError(null)
        return
      }
      const [limits, state, perf] = await Promise.all([
        api.riskLimits(activeMode),
        api.riskExposure(activeMode),
        api.riskPerformance(activeMode).catch(() => null),
      ])
      if (modeRef.current !== activeMode) return
      if (state?.mode && state.mode !== activeMode) return
      if (perf?.mode && perf.mode !== activeMode) return
      setExposure(state)
      setPerformance(perf)
      setForm((current) => current ?? limits)
      setError(null)
    } catch (cause) {
      if (modeRef.current !== activeMode) return
      setError(errorText(cause, 'Risk state could not be loaded.'))
    }
  }, [activeMode, consumeRiskPrefetch])

  useEffect(() => {
    // Drop the previous mode's values before the new mode is loaded.
    setExposure(null)
    setPerformance(null)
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

  const saveSnapshot = async () => {
    setBusy('snapshot')
    setError(null)
    try {
      setPerformance(await api.riskPerformanceSnapshot(mode))
      setNotice('Performance snapshot saved.')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const usage = exposure?.usage
  const limits = exposure?.limits
  const latest = exposure?.latest_decision
  const live = exposure?.live_context
  const quality = latest?.quality_score ?? live?.trade_quality ?? null
  const condition = latest?.market_condition ?? live?.market_condition ?? null
  const qualitySource = latest?.quality_source ?? (live?.trade_quality ? 'live_analysis' : null)
  const conditionSource = latest?.condition_source ?? (live?.market_condition ? 'live_analysis' : null)
  const metrics = performance?.metrics
  const positions = exposure?.positions ?? []
  const checklist = exposure?.checklist ?? []

  return (
    <div className="page-block">
      <PageHead
        eyebrow="PORTFOLIO & RISK · RM-10"
        title="PORTFOLIO & RISK"
        sub="Risk percentages and trading rules are shared across PAPER and LIVE. Capital and calculated amounts use only the active trading mode. The risk engine runs server-side at decision time and again at execution time."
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

      <Plate title="EXPOSURE" code={mode.toUpperCase()}>
        <div className="metric-row">
          <Readout label="EQUITY" value={money(exposure?.account?.equity)} />
          <Readout label="AVAILABLE CASH" value={money(exposure?.account?.available_cash)} />
          <Readout
            label="TODAY NET P&L"
            value={usage ? Number(usage.day_net_pnl).toFixed(2) : '—'}
            tone={(usage?.day_net_pnl ?? 0) < 0 ? 'neg' : 'pos'}
          />
          <Readout label="RISK BUDGET / TRADE" value={usage?.risk_budget != null ? money(usage.risk_budget) : '—'} />
        </div>
        <Matrix
          rows={[
            ['Open positions', usage ? `${usage.open_positions} / ${usage.max_open_positions}` : '—'],
            ['Trades today', usage ? `${usage.trades_today} / ${usage.max_trades_per_day}` : '—'],
            ['Consecutive losses (today)', usage ? `${usage.consecutive_losses} / ${usage.max_consecutive_losses}` : '—', usage && usage.consecutive_losses >= usage.max_consecutive_losses ? 'bad' : ''],
            ['Daily loss used', usage ? `${Number(usage.daily_loss_utilization_pct).toFixed(1)}% of ${money(usage.max_daily_loss)}` : '—', usage && usage.daily_loss_utilization_pct >= 100 ? 'bad' : ''],
            ['Live risk utilization', usage ? `${Number(usage.risk_utilization_pct).toFixed(1)}% (open risk ${money(usage.open_risk)} of risk budget)` : '—', usage && usage.risk_utilization_pct > 100 ? 'bad' : ''],
            ['Re-entry after stop', usage?.reentry_blocked ? 'BLOCKED FOR TODAY' : 'NOT BLOCKED', usage?.reentry_blocked ? 'warn' : ''],
          ]}
        />
        <div className="form-grid">
          <div>
            <span className="mono">POSITION SLOTS</span>
            <Bar value={usage?.open_positions ?? 0} max={usage?.max_open_positions ?? 1} />
          </div>
          <div>
            <span className="mono">TRADE SLOTS</span>
            <Bar value={usage?.trades_today ?? 0} max={usage?.max_trades_per_day ?? 1} tone="warn" />
          </div>
          <div>
            <span className="mono">DAILY LOSS UTILIZATION</span>
            <Bar value={usage?.daily_loss_utilization_pct ?? 0} max={100} tone="bad" />
          </div>
          <div>
            <span className="mono">RISK UTILIZATION</span>
            <Bar value={usage?.risk_utilization_pct ?? 0} max={100} tone="warn" />
          </div>
        </div>
      </Plate>

      <Plate title="CURRENT STOPS" code={`${positions.length} OPEN`}>
        {positions.length === 0 ? (
          <p className="plate-note">No open position. No stop-loss or trailing stop is active.</p>
        ) : (
          <Matrix
            rows={positions.flatMap((p) => [
              [`${p.symbol} · QTY ${p.quantity}`, `entry ${Number(p.entry_price).toFixed(2)} · SL ${p.initial_stop_loss ?? p.stop_loss ?? '—'} · trail ${p.trailing_stop ?? '—'} · effective ${p.effective_stop ?? '—'} · ${String(p.trailing_mode ?? 'fixed_pct').toUpperCase()} · P&L ${money(p.unrealised_pnl)}`],
            ])}
          />
        )}
      </Plate>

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

      <Plate
        title="PERFORMANCE INTELLIGENCE"
        code={metrics ? `${metrics.trades} TRADES` : 'NO DATA'}
        right={<GhostButton onClick={saveSnapshot} disabled={busy === 'snapshot'}>{busy === 'snapshot' ? 'SAVING' : 'SAVE SNAPSHOT'}</GhostButton>}
      >
        {!metrics ? (
          <p className="plate-note">Performance metrics are unavailable.</p>
        ) : (
          <>
            <div className="metric-row">
              <Readout label="NET P&L (AFTER CHARGES)" value={money(metrics.net_pnl)} tone={(metrics.net_pnl ?? 0) < 0 ? 'neg' : 'pos'} />
              <Readout label="WIN RATE" value={metrics.win_rate != null ? `${metrics.win_rate}%` : '—'} />
              <Readout label="PROFIT FACTOR" value={metrics.profit_factor != null ? String(metrics.profit_factor) : '—'} />
              <Readout label="MAX DRAWDOWN" value={money(metrics.max_drawdown)} tone="neg" />
            </div>
            <Matrix
              rows={[
                ['Trades / wins / losses', `${metrics.trades} / ${metrics.wins} / ${metrics.losses}`],
                ['Average win / average loss', `${money(metrics.avg_win)} / ${money(metrics.avg_loss)}`],
                ['Expectancy per trade', money(metrics.expectancy)],
                ['Average MFE / MAE', `${money(metrics.avg_mfe)} / ${money(metrics.avg_mae)}`],
                ['Entry efficiency (higher = closer to low)', metrics.entry_efficiency_pct != null ? `${metrics.entry_efficiency_pct}%` : '—'],
                ['Exit efficiency (higher = more of peak captured)', metrics.exit_efficiency_pct != null ? `${metrics.exit_efficiency_pct}%` : '—'],
                ['Average holding time', metrics.avg_holding_minutes != null ? `${metrics.avg_holding_minutes} min` : '—'],
                ['Charges per trade / total', `${money(metrics.charges_per_trade)} / ${money(metrics.charges_total)}`],
                ['Average entry slippage', metrics.avg_entry_slippage_pct != null ? `${metrics.avg_entry_slippage_pct}%` : '—'],
                ['Average stop-exit slippage', metrics.avg_stop_slippage_pct != null ? `${metrics.avg_stop_slippage_pct}%` : '—'],
              ]}
            />
            <div className="plate-line" />
            <span className="plate-title">RECURRING WEAKNESSES</span>
            {performance?.weaknesses?.length ? (
              <Matrix
                rows={performance.weaknesses.map((w) => [
                  w.finding,
                  `${w.evidence} · sample ${w.sample_size}${w.reliable ? '' : ' · SMALL SAMPLE'}`,
                  w.reliable ? 'warn' : '',
                ])}
              />
            ) : (
              <p className="plate-note">No weaknesses found in the current data.</p>
            )}
            <p className="plate-note">
              Read-only analysis of completed trades. It never changes the live strategy automatically.
            </p>
          </>
        )}
      </Plate>
    </div>
  )
}
