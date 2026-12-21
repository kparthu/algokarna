import { GhostButton, Matrix, Plate, Readout, StatusTag, statusText } from '../ui'
import { useCommandData } from '../data'

const BROKER_STATUS_TEXT = {
  online: 'CONNECTED',
  configured: 'CONFIGURED',
  session_expired: 'SESSION EXPIRED',
  connection_failed: 'CONNECTION FAILED',
  not_configured: 'NOT SET',
}

const FEED_TAG = {
  LIVE: 'online',
  DELAYED: 'degraded',
  STALE: 'degraded',
  CONNECTING: 'connecting',
  CLOSED: 'closed',
  DISCONNECTED: 'disconnected',
}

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
  'CLOSED': 'closed',
  BLOCKED: 'offline',
  FAILED: 'offline',
  'NO SIGNAL': 'closed',
  'NOT READY': 'offline',
}

const num = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
})

function fmtMoney(value) {
  return value == null ? '—' : inr.format(value)
}

function find(components, needle) {
  return components.find((item) => item.name.toLowerCase().includes(needle.toLowerCase()))
}

export default function Dashboard() {
  const { summary, health, loading, refresh, error, readiness } = useCommandData()

  if (loading && !summary) {
    return (
      <div className="page-state">
        <span className="page-state-line" aria-hidden="true" />
        <p className="mono">PULLING COMMAND TELEMETRY…</p>
      </div>
    )
  }

  const components = health?.components ?? []
  const market = summary?.market ?? { status: 'DISCONNECTED', reason: 'No collector attached.' }
  const account = summary?.paper_account
  const risk = summary?.risk
  const database = find(components, 'postgres')
  const broker = find(components, 'angel one')
  const activity = summary?.recent_activity ?? []

  return (
    <div className="dash">
      <header className="dash-head">
        <div>
          <p className="page-eyebrow">COMMAND CENTRE · CC-01</p>
          <h1 className="dash-title">MARKET COMMAND</h1>
        </div>
        <div className="dash-head-right">
          <span className="mono">{summary?.trading_day ?? '—'} · IST</span>
          <StatusTag status="active" text="PAPER MODE" />
          <GhostButton onClick={refresh}>{loading ? 'SYNCING' : 'SYNC'}</GhostButton>
        </div>
      </header>

      {error && <p className="inline-alert">Telemetry link degraded. Last known deck state is shown.</p>}

      <div className="dash-body">
        <div className="dash-emblem" aria-hidden="true">
          <span className="dash-emblem-ring" />
          <img src="/branding/karna-emblem.svg" alt="" />
        </div>

        <div className="dash-side">
          <Plate
            title="MARKET FEED"
            code="NIFTY 50"
            right={<StatusTag status={FEED_TAG[market.status] ?? 'disconnected'} text={statusText(market.status)} />}
            className="dash-plate"
          >
            <div className="dash-quote">
              <strong>{market.price == null ? '—' : num.format(market.price)}</strong>
              <span className="mono">
                {market.price == null
                  ? 'NO TICK RECEIVED'
                  : `TICK ${new Date(market.last_tick_at).toLocaleTimeString('en-GB', { hour12: false })}`}
              </span>
            </div>
            <p className="plate-note">{market.reason}</p>
            <div className="signal-bars" aria-hidden="true">
              {Array.from({ length: 9 }, (_, index) => <span key={index} />)}
            </div>
          </Plate>

          <Plate title="CAPITAL" code="PAPER ACCOUNT" className="dash-plate">
            <Readout label="PAPER EQUITY" value={fmtMoney(account?.equity)} sub={`Start ${fmtMoney(account?.starting_capital)}`} />
            <Matrix
              rows={[
                ['Available cash', fmtMoney(account?.available_cash)],
                ['Today net P&L', summary?.today_performance ? fmtMoney(summary.today_performance.net_pnl) : '—', (summary?.today_performance?.net_pnl ?? 0) < 0 ? 'neg' : ''],
              ]}
            />
          </Plate>
        </div>

        <div className="dash-center">
          <div className="dash-stamp">
            <span className="mono">POSTURE</span>
            <strong>NO TRADE</strong>
            <small className="mono">DECISION ENGINE OFFLINE</small>
          </div>
        </div>

        <div className="dash-side">
          <Plate title="EXECUTION" code="GUARDED" className="dash-plate">
            <div className="dash-posture">
              <strong>PAPER</strong>
              <span className="mono">LIVE ORDERS LOCKED</span>
            </div>
            <Matrix
              rows={[
                ['Broker', BROKER_STATUS_TEXT[broker?.status] ?? broker?.status?.replace(/_/g, ' ').toUpperCase() ?? 'PROBING', broker?.status === 'online' ? '' : 'warn'],
                ['Positions', String(summary?.counts?.open_paper_positions ?? 0)],
                ['Database', database?.status?.toUpperCase() ?? 'PROBING'],
                ['Confirm', 'TYPED PHRASE'],
              ]}
            />
          </Plate>

          <Plate title="RISK ENVELOPE" code={risk?.max_trades_per_day != null ? `${risk.max_trades_per_day}/DAY` : 'PROFILE 01'} className="dash-plate dash-risk">
            <Matrix
              rows={[
                ['Max / trade', fmtMoney(risk?.max_capital_per_trade)],
                ['Max daily loss', fmtMoney(risk?.max_daily_loss)],
                ['Stop / trail activation', risk ? `${risk.stop_loss_pct ?? '—'}% / ${risk.target_pct ?? '—'}%` : '—'],
                ['Circuit breaker', risk?.daily_loss_circuit_breaker ? 'ARMED' : 'OFF', risk?.daily_loss_circuit_breaker ? '' : 'warn'],
              ]}
            />
          </Plate>
        </div>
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
        {readiness && (
          <p className="plate-note">
            Consecutive losses today {readiness.consecutive_losses} / {readiness.max_consecutive_losses}
            {' · '}feed {readiness.feed_state}
          </p>
        )}
      </Plate>

      <div className="dash-ticker">
        <span className="ticker-label mono">AGENT LOG</span>
        <div className="ticker-track">
          {activity.length ? (
            activity.slice(0, 2).map((entry) => (
              <span className="ticker-item" key={entry.id}>
                <em className="mono">{new Date(entry.ts).toLocaleTimeString('en-GB', { hour12: false })}</em>
                <b>{entry.agent}</b>
                {entry.detail ?? entry.action}
              </span>
            ))
          ) : (
            <span className="ticker-empty mono">NO AGENT ACTIVITY RECORDED · RESEARCH AND SURVEILLANCE MODULES QUEUED</span>
          )}
        </div>
        <GhostButton to="/system">DIAGNOSTICS</GhostButton>
      </div>
    </div>
  )
}
