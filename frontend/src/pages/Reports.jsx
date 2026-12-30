import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { GhostButton, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'
import { useCommandData } from '../data'
import { isCurrentModeResponse } from '../modeScope'
import PostMarket from './PostMarket'

const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })
const PERIODS = ['daily', 'weekly', 'monthly']
const VIEWS = ['performance-summary', 'daily-reports', 'trade-history', 'strategy-performance', 'risk-drawdown', 'post-market']
const TRADE_COLUMNS = '1.6fr .4fr .6fr .65fr .6fr .75fr .65fr .75fr'

function moment(value) {
  if (!value) return '—'
  const stamp = new Date(value)
  if (Number.isNaN(stamp.getTime())) return '—'
  return `${stamp.toLocaleDateString('en-GB')} ${stamp.toLocaleTimeString('en-GB', { hour12: false })}`
}

function money(value) {
  return value == null ? '—' : number.format(value)
}

function TradeDetails({ rows }) {
  if (rows.length === 0) {
    return <p className="plate-note">No closed trades in this range.</p>
  }
  return (
    <div>
      <div className="scroll-inner trade-scroll">
        <div className="data-table">
          <div className="data-row data-head" style={{ gridTemplateColumns: TRADE_COLUMNS }}>
            <span style={{ textAlign: 'left' }}>SYMBOL</span>
            <span>QTY</span>
            <span>ENTRY</span>
            <span>HIGH</span>
            <span>EXIT</span>
            <span>GROSS P&amp;L</span>
            <span>CHARGES</span>
            <span>NET</span>
          </div>
          {rows.map((row) => (
        <div key={row.id}>
          <div
            className={`data-row ${row.outcome === 'win' ? 'positive' : row.outcome === 'loss' ? 'negative' : ''}`}
            style={{ gridTemplateColumns: TRADE_COLUMNS, borderBottom: 'none' }}
          >
            <span style={{ textAlign: 'left' }}>{row.symbol}</span>
            <span>{row.quantity}</span>
            <span>{money(row.entry_price)}</span>
            <span>{money(row.high)}</span>
            <span>{money(row.exit_price)}</span>
            <span className={(row.gross_pnl ?? 0) < 0 ? 'neg' : 'pos'}>{money(row.gross_pnl)}</span>
            <span className="neg">{money(row.charges)}</span>
            <span className={(row.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>{money(row.net_pnl)}</span>
          </div>
          <div className="trade-meta">
            <span>
              <b>ENTRY</b> {moment(row.entry_time)}
            </span>
            <span>
              <b>EXIT</b> {moment(row.exit_time ?? row.ts)}
            </span>
            {row.features?.exit_decision_price != null && (
              <span>
                <b>EXIT DECISION</b> {money(row.features.exit_decision_price)}
              </span>
            )}
            {row.features?.exit_slippage != null && (
              <span>
                <b>SLIPPAGE</b> {money(row.features.exit_slippage)}
              </span>
            )}
          </div>
          <div className="trade-reasons">
            <span>
              <b>ENTRY</b> {row.entry_reason || 'No entry reason recorded.'}
            </span>
            <span>
              <b>EXIT</b> {row.exit_reason || 'No exit reason recorded.'}
            </span>
          </div>
            </div>
          ))}
        </div>
      </div>
      <p className="plate-note" style={{ marginTop: 10 }}>
        HIGH is the highest premium recorded on the live feed between the entry and exit timestamps. EXIT DECISION is the shared decision price. EXIT is the simulated fill or the broker fill. SLIPPAGE is EXIT minus EXIT DECISION.
      </p>
    </div>
  )
}

export default function Reports() {
  const { summary } = useCommandData()
  const activeMode = summary?.mode?.toLowerCase() === 'live'
    ? 'live'
    : summary?.mode?.toLowerCase() === 'paper' ? 'paper' : null
  const mode = activeMode ?? 'paper'
  const [period, setPeriod] = useState('daily')
  const [report, setReport] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const requestRef = useRef(0)
  const modeRef = useRef(activeMode)
  modeRef.current = activeMode
  const [searchParams] = useSearchParams()
  const requested = searchParams.get('view')
  const view = VIEWS.includes(requested) ? requested : 'performance-summary'

  const load = useCallback(async () => {
    if (!activeMode) return
    const requestId = ++requestRef.current
    // Clear the previous mode's report before the new mode request starts.
    setReport(null)
    setError(null)
    setLoading(true)
    try {
      const data = await api.reportSummary(period, activeMode)
      if (requestId !== requestRef.current || modeRef.current !== activeMode) return
      if (!isCurrentModeResponse({
        activeMode,
        requestedMode: activeMode,
        payloadMode: data?.mode,
        requestId,
        latestRequestId: requestRef.current,
      })) return
      setReport(data)
      setError(null)
    } catch (cause) {
      if (requestId !== requestRef.current || modeRef.current !== activeMode) return
      setError(errorText(cause, 'Report could not be generated.'))
    } finally {
      if (requestId === requestRef.current) setLoading(false)
    }
  }, [period, activeMode])

  useEffect(() => {
    setReport(null)
    setError(null)
    if (!activeMode) {
      setLoading(false)
      return undefined
    }
    load()
    return () => { requestRef.current += 1 }
  }, [load, activeMode])

  const current = report && report.mode === mode ? report : null
  const totals = current?.totals
  const curve = current?.equity_curve ?? []
  const maxAbs = Math.max(1, ...curve.map((point) => Math.abs(point.cumulative_net_pnl)))
  const strategies = current?.strategies ?? []
  const liveStrategies = current?.live_strategies ?? []
  const journal = current?.journal ?? []
  const drawdowns = strategies.filter((row) => row.max_drawdown != null)
  const worstDrawdown = drawdowns.reduce((worst, row) => Math.max(worst, row.max_drawdown), 0)
  const averageDrawdown = drawdowns.length
    ? drawdowns.reduce((sum, row) => sum + row.max_drawdown, 0) / drawdowns.length
    : null

  return (
    <div className="page-block">
      <PageHead
        eyebrow="REPORTS · RP-14"
        title="PERFORMANCE REPORTS"
        sub={`${mode.toUpperCase()} records only. Aggregated from stored daily performance and the trade journal for the active trading mode. Nothing is estimated.`}
        actions={
          <>
            <StatusTag status={mode === 'paper' ? 'pending' : 'offline'} text={mode === 'paper' ? 'SIMULATED' : 'LIVE'} />
            {activeMode && <GhostButton href={api.reportCsvUrl(period, activeMode)}>EXPORT CSV</GhostButton>}
            <GhostButton onClick={load} disabled={!activeMode || loading}>{loading ? 'BUILDING' : 'REFRESH'}</GhostButton>
          </>
        }
      />

      {!activeMode && <p className="notice">Waiting for the active trading mode…</p>}
      {error && <p className="inline-alert">{error}</p>}

      {view === 'post-market' && <PostMarket mode={activeMode} />}

      {(view === 'performance-summary' || view === 'daily-reports') && (
        <div className="tab-panel">
          <Plate title="RANGE" code={report ? `${report.start} → ${report.end}` : '—'}>
            <div className="form-actions">
              {PERIODS.map((item) => (
                <GhostButton key={item} onClick={() => setPeriod(item)}>
                  {item.toUpperCase()}{period === item ? ' ✓' : ''}
                </GhostButton>
              ))}
              <span className="muted-note">mode: {mode.toUpperCase()} · ACTIVE MODE ONLY</span>
            </div>
          </Plate>

          {view === 'performance-summary' && (
            <Plate title="TOTALS" code={period.toUpperCase()}>
              <div className="metric-row" style={{ justifyContent: 'space-between' }}>
                <Readout label="TRADES" value={totals?.trades ?? 0} />
                <Readout label="WINS" value={totals?.wins ?? 0} />
                <Readout label="LOSSES" value={totals?.losses ?? 0} />
                <Readout label="WIN RATE" value={totals?.win_rate == null ? '—' : `${number.format(totals.win_rate)}%`} />
                <Readout label="GROSS P&L" value={totals ? number.format(totals.gross_pnl) : '—'} />
                <Readout label="CHARGES" value={totals ? number.format(totals.charges) : '—'} />
                <Readout
                  label="NET P&L"
                  value={totals ? number.format(totals.net_pnl) : '—'}
                  tone={(totals?.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}
                />
                <Readout
                  label="PROFIT FACTOR"
                  value={totals?.profit_factor == null ? '—' : totals.profit_factor.toFixed(2)}
                />
                <Readout
                  label="AVG / TRADE"
                  value={totals?.avg_net_per_trade == null ? '—' : number.format(totals.avg_net_per_trade)}
                />
              </div>
              {current && !current.data_available && (
                <p className="notice">
                  {current.note ?? 'No stored performance for this range yet.'}
                </p>
              )}
            </Plate>
          )}

          {view === 'performance-summary' && (
            <Plate title="TRADES IN RANGE" code={`${journal.length} TRADES`}>
              <TradeDetails rows={journal} />
            </Plate>
          )}

          {view === 'daily-reports' && (
            <Plate title="DAILY PERFORMANCE" code={`${curve.length} DAYS`}>
              {curve.length === 0 ? (
                <p className="plate-note">No daily performance rows in this range.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {curve.map((point) => (
                    <div key={point.day} style={{ display: 'grid', gridTemplateColumns: '130px 1fr 130px', gap: 12, alignItems: 'center' }}>
                      <span className="mono" style={{ fontSize: 13 }}>{point.day}</span>
                      <div className="bar" style={{ height: 16 }}>
                        <span
                          style={{
                            width: `${(Math.abs(point.cumulative_net_pnl) / maxAbs) * 100}%`,
                            background: point.cumulative_net_pnl < 0 ? 'var(--red)' : 'var(--green)',
                          }}
                        />
                      </div>
                      <span style={{ fontSize: 15, textAlign: 'right', fontWeight: 600 }}>{number.format(point.cumulative_net_pnl)}</span>
                    </div>
                  ))}
                </div>
              )}
            </Plate>
          )}
        </div>
      )}

      {view === 'trade-history' && (
        <div className="tab-panel">
          <Plate title="TRADE HISTORY" code={`${journal.length} ROWS`}>
            <TradeDetails rows={journal} />
          </Plate>
        </div>
      )}

      {view === 'strategy-performance' && (
        <div className="tab-panel">
          <Plate title="STRATEGY RESULTS" code={`${mode.toUpperCase()} TRADES`}>
            {liveStrategies.length === 0 ? (
              <p className="plate-note">No {mode} trades are linked to a strategy yet. Strategies only appear here once an ensemble decision executes a trade.</p>
            ) : (
              <div className="data-table">
                <div className="data-row data-head" style={{ gridTemplateColumns: '1.6fr .8fr .6fr .7fr .9fr .6fr' }}>
                  <span style={{ textAlign: 'left' }}>STRATEGY</span>
                  <span>WINDOW</span>
                  <span>TRADES</span>
                  <span>WIN%</span>
                  <span>NET</span>
                  <span>DD</span>
                </div>
                {liveStrategies.map((row) => (
                  <div className="data-row" key={row.strategy_id} style={{ gridTemplateColumns: '1.6fr .8fr .6fr .7fr .9fr .6fr' }}>
                    <span style={{ textAlign: 'left' }}>{row.name}</span>
                    <span>{(row.window || '—').toUpperCase()}</span>
                    <span>{row.trades}</span>
                    <span>{row.win_rate == null ? '—' : `${(row.win_rate * 100).toFixed(1)}%`}</span>
                    <span className={(row.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>
                      {row.net_pnl == null ? '—' : number.format(row.net_pnl)}
                    </span>
                    <span>{row.max_drawdown == null ? '—' : number.format(row.max_drawdown)}</span>
                  </div>
                ))}
              </div>
            )}
            <p className="plate-note" style={{ marginTop: 10 }}>
              This view shows only {mode.toUpperCase()} trades linked to a strategy (no backtest results).
              A strategy appears here only after one of its decisions executes a trade.
            </p>
          </Plate>
        </div>
      )}

      {view === 'risk-drawdown' && (
        <div className="tab-panel">
          <div className="metric-row">
            <Readout
              label="WORST DRAWDOWN"
              value={drawdowns.length ? number.format(worstDrawdown) : '—'}
              tone="neg"
            />
            <Readout
              label="AVERAGE DRAWDOWN"
              value={averageDrawdown == null ? '—' : number.format(averageDrawdown)}
            />
            <Readout label="STRATEGIES" value={strategies.length} />
            <Readout label="NET P&L" value={totals ? number.format(totals.net_pnl) : '—'} tone={(totals?.net_pnl ?? 0) < 0 ? 'neg' : 'pos'} />
          </div>
          <Plate title="DRAWDOWN BY STRATEGY" code={`${drawdowns.length} MEASURED`}>
            {drawdowns.length === 0 ? (
              <p className="plate-note">No strategy result has a stored drawdown yet. Run a backtest first.</p>
            ) : (
              <div className="data-table">
                <div className="data-row data-head" style={{ gridTemplateColumns: '2fr 1fr 1fr' }}>
                  <span style={{ textAlign: 'left' }}>STRATEGY</span>
                  <span>MAX DD</span>
                  <span>NET</span>
                </div>
                {drawdowns.map((row) => (
                  <div className="data-row" key={row.strategy_id} style={{ gridTemplateColumns: '2fr 1fr 1fr' }}>
                    <span style={{ textAlign: 'left' }}>{row.name}</span>
                    <span className="neg">{number.format(row.max_drawdown)}</span>
                    <span className={(row.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>
                      {row.net_pnl == null ? '—' : number.format(row.net_pnl)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </Plate>
          <Plate title="RISK READ" code="NOT ESTIMATED">
            <p className="plate-note">
              Drawdown is taken from each strategy&apos;s stored backtest result. Performance totals above come from
              the journal for the selected range; no figure is modelled or projected.
            </p>
          </Plate>
        </div>
      )}
    </div>
  )
}
