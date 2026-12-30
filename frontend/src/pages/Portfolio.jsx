import { useCallback, useEffect, useRef, useState } from 'react'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'
import { useCommandData } from '../data'
import { useModeTransition } from '../modeTransition'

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

export default function Portfolio() {
  const { config, summary } = useCommandData()
  const { consumeRiskPrefetch } = useModeTransition()
  const activeMode = summary?.mode?.toLowerCase() === 'live'
    ? 'live'
    : summary?.mode?.toLowerCase() === 'paper' ? 'paper' : null
  const mode = activeMode ?? 'paper'
  const [exposure, setExposure] = useState(null)
  const [performance, setPerformance] = useState(null)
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
        setError(null)
        return
      }
      const [state, perf] = await Promise.all([
        api.riskExposure(activeMode),
        api.riskPerformance(activeMode).catch(() => null),
      ])
      if (modeRef.current !== activeMode) return
      if (state?.mode && state.mode !== activeMode) return
      if (perf?.mode && perf.mode !== activeMode) return
      setExposure(state)
      setPerformance(perf)
      setError(null)
    } catch (cause) {
      if (modeRef.current !== activeMode) return
      setError(errorText(cause, 'Portfolio state could not be loaded.'))
    }
  }, [activeMode, consumeRiskPrefetch, mode])

  useEffect(() => {
    setExposure(null)
    setPerformance(null)
    setError(null)
    setNotice(null)
    load()
    const timer = window.setInterval(load, 20000)
    return () => window.clearInterval(timer)
  }, [load])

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
  const metrics = performance?.metrics
  const positions = exposure?.positions ?? []

  return (
    <div className="page-block">
      <PageHead
        eyebrow="PORTFOLIO · RM-10"
        title="PORTFOLIO"
        sub="Portfolio values use only the active trading mode. Risk limits and trading rules are managed on the Risk page."
        actions={
          <>
            <StatusTag status={exposure?.halted ? 'offline' : 'online'} text={exposure?.halted ? 'HALTED' : 'ACTIVE'} />
            <GhostButton onClick={load}>REFRESH</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}

      {exposure?.mode === 'live' && exposure?.capital_available === false && (
        <p className="notice bad">Live capital is unavailable from Angel One RMS. Live risk limits are not calculated from paper capital, and live entries are blocked until a live balance is available.</p>
      )}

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
