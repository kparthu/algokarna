import { useCallback, useEffect, useRef, useState } from 'react'
import { GhostButton, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'
import { useCommandData } from '../data'
import { filterModeRows, isCurrentModeResponse } from '../modeScope'

const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })
const OUTCOMES = ['', 'win', 'loss', 'breakeven']

export default function Journal() {
  const { summary } = useCommandData()
  const activeMode = summary?.mode?.toLowerCase() === 'live'
    ? 'live'
    : summary?.mode?.toLowerCase() === 'paper' ? 'paper' : null
  const mode = activeMode ?? 'paper'
  const [outcome, setOutcome] = useState('')
  const [trades, setTrades] = useState([])
  const [stats, setStats] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const requestRef = useRef(0)
  const modeRef = useRef(activeMode)
  modeRef.current = activeMode

  const load = useCallback(async () => {
    if (!activeMode) return
    const requestId = ++requestRef.current
    setTrades([])
    setStats(null)
    setError(null)
    setLoading(true)
    try {
      const [journal, journalStats] = await Promise.all([
        api.journal(activeMode, outcome || undefined),
        api.journalStats(activeMode),
      ])
      if (requestId !== requestRef.current || modeRef.current !== activeMode) return
      if (!isCurrentModeResponse({
        activeMode,
        requestedMode: activeMode,
        payloadMode: journal?.mode,
        requestId,
        latestRequestId: requestRef.current,
      })) return
      if (!isCurrentModeResponse({
        activeMode,
        requestedMode: activeMode,
        payloadMode: journalStats?.mode,
        requestId,
        latestRequestId: requestRef.current,
      })) return
      setTrades(filterModeRows(activeMode, journal.journal ?? []))
      setStats(journalStats)
      setError(null)
    } catch (cause) {
      if (requestId !== requestRef.current || modeRef.current !== activeMode) return
      setError(errorText(cause, 'Journal could not be loaded.'))
    } finally {
      if (requestId === requestRef.current) setLoading(false)
    }
  }, [activeMode, outcome])

  useEffect(() => {
    setTrades([])
    setStats(null)
    setError(null)
    if (!activeMode) {
      setLoading(false)
      return undefined
    }
    load()
    return () => { requestRef.current += 1 }
  }, [load, activeMode])

  return (
    <div className="page-block">
      <PageHead
        eyebrow="TRADE JOURNAL · TJ-13"
        title="TRADE JOURNAL"
        sub={`Every closed round trip for the active trading mode (${mode.toUpperCase()}) with its charges and outcome. The other mode is never included.`}
        actions={
          <>
            <StatusTag status={mode === 'paper' ? 'pending' : 'offline'} text={mode === 'paper' ? 'SIMULATED' : 'LIVE'} />
            <GhostButton onClick={load} disabled={!activeMode || loading}>{loading ? 'LOADING' : 'REFRESH'}</GhostButton>
          </>
        }
      />

      {!activeMode && <p className="notice">Waiting for the active trading mode…</p>}
      {error && <p className="inline-alert">{error}</p>}

      <Plate title="FILTERS" code={`${mode.toUpperCase()} ONLY`}>
        <div className="form-actions">
          <span className="muted-note">mode: {mode.toUpperCase()} · ACTIVE MODE ONLY</span>
          <span className="muted-note">outcome:</span>
          {OUTCOMES.map((item) => (
            <GhostButton key={item || 'all'} onClick={() => setOutcome(item)}>
              {(item || 'ALL').toUpperCase()}{outcome === item ? ' ✓' : ''}
            </GhostButton>
          ))}
        </div>
      </Plate>

      <Plate title="STATISTICS" code={mode.toUpperCase()}>
        <div className="metric-row">
          <Readout label="TRADES" value={stats?.trades ?? 0} />
          <Readout label="WINS" value={stats?.wins ?? 0} />
          <Readout label="LOSSES" value={stats?.losses ?? 0} />
          <Readout
            label="WIN RATE"
            value={stats?.win_rate == null ? '—' : `${(stats.win_rate * 100).toFixed(1)}%`}
          />
          <Readout
            label="NET P&L"
            value={stats ? number.format(stats.net_pnl) : '—'}
            tone={(stats?.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}
          />
          <Readout label="CHARGES" value={stats ? number.format(stats.charges) : '—'} />
        </div>
      </Plate>

      <Plate title="CLOSED TRADES" code={`${trades.length} SHOWN`}>
        {loading ? (
          <p className="plate-note">Loading {mode} trades…</p>
        ) : trades.length === 0 ? (
          <p className="plate-note">
            No closed trades recorded for this filter. Close a {mode} position to create one.
          </p>
        ) : (
          <div className="data-table">
            <div
              className="data-row data-head"
              style={{ gridTemplateColumns: '.9fr 1.6fr .5fr .6fr .6fr .8fr .8fr .7fr' }}
            >
              <span style={{ textAlign: 'left' }}>WHEN</span>
              <span style={{ textAlign: 'left' }}>SYMBOL</span>
              <span>QTY</span>
              <span>ENTRY</span>
              <span>EXIT</span>
              <span>CHARGES</span>
              <span>NET</span>
              <span>OUTCOME</span>
            </div>
            {trades.map((row) => (
              <div
                className={`data-row ${row.outcome === 'win' ? 'positive' : row.outcome === 'loss' ? 'negative' : ''}`}
                key={row.id}
                style={{ gridTemplateColumns: '.9fr 1.6fr .5fr .6fr .6fr .8fr .8fr .7fr' }}
              >
                <span style={{ textAlign: 'left' }}>
                  {new Date(row.ts).toLocaleDateString('en-GB')}
                </span>
                <span style={{ textAlign: 'left' }}>{row.symbol}</span>
                <span>{row.quantity}</span>
                <span>{row.entry_price == null ? '—' : number.format(row.entry_price)}</span>
                <span>{row.exit_price == null ? '—' : number.format(row.exit_price)}</span>
                <span>{row.charges == null ? '—' : number.format(row.charges)}</span>
                <span className={(row.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>
                  {row.net_pnl == null ? '—' : number.format(row.net_pnl)}
                </span>
                <span style={{ textAlign: 'right' }}>{(row.outcome ?? '—').toUpperCase()}</span>
              </div>
            ))}
          </div>
        )}
      </Plate>
    </div>
  )
}
