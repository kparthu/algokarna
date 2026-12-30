import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom'
import { useAuth } from '../auth'
import { APP_VERSION, SESSION_HOURS_FALLBACK } from '../config'
import { CommandDataProvider, useCommandData } from '../data'
import { MODULE_GROUPS, PRIMARY_TABS, QUICK_LINKS, hrefForPage } from '../nav'
import { istParts, useIstClock } from '../time'
import { StatusTag, Plate, statusText } from '../ui'
import { api } from '../api'
import { AgentStreamProvider, useAgentStream } from '../agentStream'
import { ModeTransitionProvider, useModeTransition } from '../modeTransition'
import ContextNav from './ContextNav'
import LivePositionModeWait from './LivePositionModeWait'
import TradeReadinessChecklist from './TradeReadinessChecklist'

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
})

const STATE_TEXT = { active: 'READY', locked: 'LOCKED', queued: 'QUEUED' }
const RESTORE_STEPS = [
  { key: 'verifying', label: 'Verify backup file' },
  { key: 'saving_safety', label: 'Save safety backup' },
  { key: 'restoring', label: 'Restore data' },
]
const RESTORE_STAGE_ORDER = ['preparing', 'verifying', 'saving_safety', 'restoring', 'complete']

const CORE_STATE_TEXT = {
  online: 'ONLINE',
  offline: 'OFFLINE',
  disconnected: 'OFFLINE',
  degraded: 'DEGRADED',
  not_configured: 'NOT SET',
  configured: 'SET',
  session_expired: 'EXPIRED',
  connection_failed: 'FAILED',
  not_started: 'NOT RUN',
  not_running: 'NOT RUN',
  live: 'LIVE',
  delayed: 'DELAYED',
  stale: 'OUTDATED',
  connecting: 'LINKING',
  closed: 'CLOSED',
}

function fmtMoney(value) {
  return value == null ? '—' : inr.format(value)
}

function component(health, needle) {
  return health?.components?.find((item) => item.name.toLowerCase().includes(needle.toLowerCase()))
}

function Identity() {
  return (
    <div className="os-identity karna-identity">
      <div className="os-badge karna-logo">
        <img src="/branding/karna-emblem.svg" alt="K.A.R.N.A. logo" />
      </div>
      <div className="os-id-shield">
        <img
          className="shield-art"
          src="/branding/shield-tag.webp"
          alt=""
          aria-hidden="true"
        />
        <div className="shield-copy">
          <span className="shield-title">K.A.R.N.A. OS</span>
          <span className="shield-ver">Ver {APP_VERSION}</span>
          <span className="shield-sub">LOCAL TRADING MODULE</span>
        </div>
      </div>
    </div>
  )
}

function LauncherGlyph({ name }) {
  const common = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    focusable: 'false',
    'aria-hidden': 'true',
  }

  switch (name) {
    case 'command':
      return <svg {...common}><rect x="3.5" y="4.5" width="17" height="15" rx="1.5" /><path d="m7 9 3 3-3 3m5 0h5" /></svg>
    case 'market':
      return <svg {...common}><path d="M4 19.5h16M6.5 17V10m0-3v3m5 7V6m0-2v2m5 11v-5m0-3v3" /><path d="M5 10h3m3-4h3m1 6h3" /></svg>
    case 'intelligence':
      return <svg {...common}><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="4.5" /><circle cx="12" cy="12" r="1" /><path d="M12 1.5v2m10.5 8.5h-2M12 20.5v2M3.5 12h-2" /></svg>
    case 'strategies':
      return <svg {...common}><circle cx="6" cy="6" r="2" /><circle cx="18" cy="6" r="2" /><circle cx="12" cy="18" r="2" /><path d="M8 6h5a3 3 0 0 1 3 3v1m-4 6v-2a3 3 0 0 0-3-3H6" /></svg>
    case 'learning':
      return <svg {...common}><path d="M3.5 5.5c3.1-.9 5.9-.4 8.5 1.5v13c-2.6-1.9-5.4-2.4-8.5-1.5zm17 0c-3.1-.9-5.9-.4-8.5 1.5v13c2.6-1.9 5.4-2.4 8.5-1.5z" /><path d="M7 9h2m-2 3h2m6-3h2m-2 3h2" /></svg>
    case 'shield':
      return <svg {...common}><path d="M12 3.5 19 6.5v6c0 4-3 7-7 8.5-4-1.5-7-4.5-7-8.5v-6l7-3z" /></svg>
    case 'transcripts':
      return <svg {...common}><path d="M6 3.5h9l4 4v13H6zM15 3.5v4h4M9 12h7m-7 3h7m-7 3h5" /></svg>
    default:
      return null
  }
}

function LauncherNav({ openIndex }) {
  return (
    <nav className="launcher-nav" aria-label="Primary modules" role="navigation">
      {PRIMARY_TABS.map((tab) => (
        <NavLink
          key={tab.path}
          to={hrefForPage(tab.path)}
          end={tab.path === '/'}
          className={({ isActive }) => `launcher-btn ${isActive ? 'active' : ''}`}
        >
          <span className="launcher-icon"><LauncherGlyph name={tab.icon} /></span>
          <span className="launcher-label">{tab.label}</span>
        </NavLink>
      ))}
      <button
        type="button"
        className="launcher-more"
        aria-label="Open all modules"
        onClick={openIndex}
      >
        <span aria-hidden="true">+</span>
        <span>ALL</span>
      </button>
    </nav>
  )
}

function DateCluster({ now }) {
  const parts = istParts(now)
  return (
    <div className="date-cluster">
      <div className="date-block">
        <span className="date-day">{parts.day}</span>
        <span className="date-month">{parts.month}</span>
      </div>
    </div>
  )
}

function CoreSystems({ health }) {
  const tradingItem = component(health, 'trading engine')
  const rows = [
    { label: 'Backend API', item: component(health, 'backend') },
    { label: 'PostgreSQL', item: component(health, 'postgres') },
    { label: 'Ollama', item: component(health, 'ollama') },
    { label: 'Angel One', item: component(health, 'angel one') },
    { label: 'NIFTY feed', item: component(health, 'feed') },
    {
      label: tradingItem?.name.toLowerCase().startsWith('paper') ? 'Paper trade' : 'Trading',
      item: tradingItem,
    },
  ]

  return (
    <section className="core-panel">
      <img className="core-panel-skin" src="/branding/core-systems-panel.png" alt="" aria-hidden="true" />
      <header className="core-head">
        <span>CORE SYSTEMS</span>
        <span className="mono">SYS-00</span>
      </header>
      <div className="core-body">
        <ul className="core-list">
          {rows.map((row) => (
            <li className="core-row" key={row.label}>
              <span className="core-name">{row.label}</span>
              <span className={`core-state core-${row.item?.status ?? 'unknown'}`}>
                {CORE_STATE_TEXT[row.item?.status] ?? row.item?.status?.replace(/_/g, ' ').toUpperCase() ?? 'PROBING'}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}

function QuickStack({ mode }) {
  const links = QUICK_LINKS.filter((link) => link.path !== '/ledger' || mode === 'paper')
  return (
    <nav className="quick-stack" aria-label="Quick modules">
      {links.map((link) => (
        <NavLink
          key={link.path}
          to={hrefForPage(link.path)}
          className={({ isActive }) => `quick-link ${isActive ? 'active' : ''} state-${link.state}`}
        >
          <span className="quick-index" aria-hidden="true">{link.glyph}</span>
          <span className="quick-code" aria-hidden="true">{link.code}</span>
          <span className="quick-copy">
            <span className="quick-label">{link.label}</span>
            <span className="quick-code">{link.code}</span>
          </span>
          <span className={`quick-state ${link.state}`}>{STATE_TEXT[link.state]}</span>
        </NavLink>
      ))}
    </nav>
  )
}

function MeterRail({ summary, config, session, now }) {
  const account = summary?.paper_account
  const risk = summary?.risk
  const performance = summary?.today_performance

  const deployed = account?.equity
    ? Math.max(0, Math.min(100, ((account.equity - account.available_cash) / account.equity) * 100))
    : 0
  const riskUsed = risk?.max_daily_loss && performance?.net_pnl < 0
    ? Math.max(0, Math.min(100, (-performance.net_pnl / risk.max_daily_loss) * 100))
    : 0
  const sessionHours = config?.session_hours ?? SESSION_HOURS_FALLBACK
  const remaining = session?.expires_at ? new Date(session.expires_at).getTime() - now.getTime() : 0
  const sessionPct = Math.max(0, Math.min(100, (1 - remaining / (sessionHours * 3600000)) * 100))

  const meters = [
    { key: 'EQY', title: 'Capital deployed', pct: deployed },
    { key: 'RSK', title: 'Risk budget used', pct: riskUsed },
    { key: 'SES', title: 'Session elapsed', pct: sessionPct },
  ]

  return (
    <aside className="meter-rail" aria-label="Operating meters">
      {meters.map((meter) => (
        <div className="meter-col" key={meter.key} title={`${meter.title}: ${Math.round(meter.pct)}%`}>
          <span className="meter-name">{meter.key}</span>
          <div className="meter-track">
          <span className="meter-fill" style={{ height: `${meter.pct}%` }} />
            {[100, 90, 80, 70, 60, 50, 40, 30, 20, 10].map((tick) => (
              <span className="meter-tick" key={tick} style={{ bottom: `${tick}%` }}>{tick}</span>
            ))}
          </div>
          <span className="meter-value">{Math.round(meter.pct)}</span>
        </div>
      ))}
    </aside>
  )
}

function PnlPlate({ agentStatus, summary }) {
  const realised = agentStatus?.pnl?.realised_today ?? summary?.today_performance?.net_pnl
  const unrealised = agentStatus?.pnl?.unrealised ?? 0
  const pnl = realised == null ? null : Number(realised) + Number(unrealised)
  const live = agentStatus?.mode === 'live'
  const configuredCapital = agentStatus?.capital?.configured ?? summary?.paper_account?.starting_capital
  const availableCapital = agentStatus?.capital?.available ?? summary?.paper_account?.available_cash
  return (
    <Plate title="TODAY'S P&L" className="" bodyClassName="" right={<span style={{ fontFamily: 'var(--mono)', fontSize: 9, letterSpacing: '0.16em', color: live ? 'var(--green)' : 'var(--orange)' }}>{live ? 'LIVE' : 'PAPER'}</span>} >
      <span style={{ fontSize: 30, fontWeight: 'bold', display: 'block', textAlign: 'center', color: (pnl ?? 0) > 0 ? '#03b903' : (pnl ?? 0) === 0 ? 'var(--orange)' : '#ff1e00' }}>
        {pnl == null ? '—' : `₹${Number(pnl).toLocaleString('en-IN')}`}
      </span>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, marginTop: 0, fontSize: 12 }}>
        <span>Configured capital</span>
        <span className="mono">{configuredCapital == null ? '—' : `₹${Number(configuredCapital).toLocaleString('en-IN')}`}</span>
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
        <span>Available</span>
        <span className="mono" style={{ color: (Number(availableCapital ?? 0)) < 0 ? 'var(--red)' : 'inherit' }}>{availableCapital == null ? '—' : `₹${Number(availableCapital).toLocaleString('en-IN')}`}</span>
      </div>
    </Plate>
  )
}

function CommandBar({ summary, health, config, refresh, error, logout, mobilePanel, onOpenPanel }) {
  const { status: agentStatus, connected, refresh: refreshAgent } = useAgentStream()
  const { switchMode, switching, target: switchingTarget } = useModeTransition()
  const [modeError, setModeError] = useState(null)
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupResult, setBackupResult] = useState(null)
  const [backupError, setBackupError] = useState(null)
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [restoreBackups, setRestoreBackups] = useState([])
  const [restoreFile, setRestoreFile] = useState('')
  const [restorePhrase, setRestorePhrase] = useState('')
  const [restoreBusy, setRestoreBusy] = useState(false)
  const [restoreError, setRestoreError] = useState(null)
  const [restoreNotice, setRestoreNotice] = useState(null)
  const [restoreProgress, setRestoreProgress] = useState(null)
  const [livePromptOpen, setLivePromptOpen] = useState(false)
  const [paperWaitOpen, setPaperWaitOpen] = useState(false)
  const [livePhrase, setLivePhrase] = useState('')
  const database = component(health, 'postgres')
  const account = summary?.paper_account
  const positions = summary?.counts?.open_positions ?? 0
  const probe = health ? new Date(health.checked_at).toLocaleTimeString('en-GB', { hour12: false }) : '—'
  const live = agentStatus?.mode === 'live'

  useEffect(() => {
    if (agentStatus?.paper_switch_pending) setPaperWaitOpen(true)
  }, [agentStatus?.paper_switch_pending])

  const toggleMode = async () => {
    setModeError(null)
    if (switching) return
    if (live) {
      const result = await switchMode('paper')
      if (!result.ok) {
        if (result.cause?.status === 409 && /paper mode is waiting for live position/i.test(result.cause?.message || '')) {
          setPaperWaitOpen(true)
        } else {
          setModeError(result.error || 'Could not switch to paper.')
        }
      }
      return
    }
    setLivePhrase('')
    setLivePromptOpen(true)
  }

  const confirmLive = async () => {
    if (livePhrase.trim().toUpperCase() !== 'LIVE TRADE') {
      setModeError('Confirmation phrase did not match.')
      return
    }
    if (switching) return
    setLivePromptOpen(false)
    setModeError(null)
    const result = await switchMode('live', livePhrase.trim())
    if (!result.ok) setModeError(result.error || 'Live mode was refused.')
  }

  const finishPaperWait = async () => {
    setPaperWaitOpen(false)
    await refreshAgent()
    await refresh()
  }

  const runBackup = async () => {
    setBackupBusy(true)
    setBackupError(null)
    setBackupResult(null)
    try {
      setBackupResult(await api.dbBackup())
    } catch (cause) {
      setBackupError(cause?.message || 'Database backup failed.')
    } finally {
      setBackupBusy(false)
    }
  }

  const openRestore = async () => {
    setRestoreOpen(true)
    setRestoreError(null)
    setRestoreNotice(null)
    setRestorePhrase('')
    setRestoreBackups([])
    setRestoreFile('')
    setRestoreProgress(null)
    try {
      const data = await api.dbBackups()
      const list = data?.backups ?? []
      setRestoreBackups(list)
      setRestoreFile(list[0]?.file ?? '')
      if (!list.length) setRestoreError('No backup file is available. Create a backup first.')
    } catch (cause) {
      setRestoreError(cause?.message || 'Backups could not be loaded.')
    }
  }

  const confirmRestore = async () => {
    if (restorePhrase.trim().toUpperCase() !== 'RESTORE DATABASE') {
      setRestoreError('Type RESTORE DATABASE to confirm.')
      return
    }
    if (!restoreFile) {
      setRestoreError('Select a backup file.')
      return
    }
    setRestoreBusy(true)
    setRestoreError(null)
    setRestoreNotice(null)
    setRestoreProgress({ stage: 'verifying', message: 'Starting restore and verifying the backup…' })
    let pollActive = true
    let pollInFlight = false
    const poll = window.setInterval(async () => {
      if (pollInFlight) return
      pollInFlight = true
      try {
        const status = await api.dbRestoreStatus()
        if (pollActive && status?.maintenance?.progress) setRestoreProgress(status.maintenance.progress)
      } catch {
        // Keep the last known stage while the restore request is active.
      } finally {
        pollInFlight = false
      }
    }, 600)
    let restored = false
    try {
      const result = await api.dbRestore({ file: restoreFile, confirm: restorePhrase.trim() })
      restored = true
      setRestoreProgress({ stage: 'complete', message: 'Restore complete.' })
      setRestoreNotice(`Restore complete from ${result.restored_file}. Safety backup: ${result.safety_backup}. Reloading…`)
      window.setTimeout(() => window.location.reload(), 1800)
    } catch (cause) {
      setRestoreError(cause?.message || 'Database restore failed.')
      setRestoreProgress(null)
    } finally {
      pollActive = false
      window.clearInterval(poll)
      // Keep the dialog locked after success until the page reloads.
      if (!restored) setRestoreBusy(false)
    }
  }

  return (
    <>
    <footer className="cmd-bar">
      <div className="cmd-group cmd-left">
        <span className={`cmd-chip ${live ? 'good' : 'warn'}`}>{live ? 'LIVE' : 'PAPER'} MODE</span>
        <button
          type="button"
          className="mobile-dock-btn"
          onClick={() => onOpenPanel('left')}
          aria-expanded={mobilePanel === 'left'}
          aria-label="Open systems and module menu"
        >
          MENU
        </button>
        <button
          type="button"
          className="mobile-dock-btn"
          onClick={() => onOpenPanel('right')}
          aria-expanded={mobilePanel === 'right'}
          aria-label="Open P&L and trade readiness"
        >
          STATUS
        </button>
      </div>
      <div className="cmd-group cmd-center">
        <span className="cmd-status">EXECUTION <b>{live ? 'LIVE' : 'SIMULATED'}</b></span>
        <span className="cmd-status">FEED <b>{statusText(String(agentStatus?.market?.feed_state ?? summary?.market?.status ?? 'UNKNOWN')).toUpperCase()}</b></span>
        <span className="cmd-status">AGENT <b>{agentStatus?.agent_state ?? 'PAUSED'}</b></span>
        <span className="cmd-status">STREAM <b>{connected ? 'LIVE' : 'RECONNECTING'}</b></span>
        {error && <span className="cmd-status bad">TELEMETRY <b>OUTDATED</b></span>}
        {backupBusy && <span className="cmd-status">DB BACKUP <b>RUNNING</b></span>}
        {backupError && <span className="cmd-status bad" title={backupError}>DB BACKUP <b>FAILED</b></span>}
        {backupResult && <span className="cmd-status">DB BACKUP <b>SAVED</b></span>}
      </div>
      <div className="cmd-group cmd-right">
        <span className="cmd-metric"><em>DB</em><b>{database?.latency_ms != null ? `${database.latency_ms}ms` : '—'}</b></span>
        <span className="cmd-metric"><em>POS</em><b>{positions}</b></span>
        <span className="cmd-metric"><em>EQUITY</em><b>{fmtMoney(account?.equity)}</b></span>
        <span className="cmd-metric"><em>PROBE</em><b>{probe}</b></span>
        <button
          type="button"
          className="sprite-btn mode-toggle"
          onClick={toggleMode}
          disabled={switching}
          aria-busy={switching}
          title={modeError || (switching ? `Switching to ${String(switchingTarget).toUpperCase()}` : (live ? 'Return to paper trading' : 'Authorize live trading'))}
          aria-label={live ? 'Switch to paper trading' : 'Authorize live trading'}
        >
          <svg className="cmd-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3 19 6v5c0 4.6-2.7 8-7 10-4.3-2-7-5.4-7-10V6l7-3Z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
        </button>
        <button type="button" className="cmd-refresh sprite-btn" onClick={refresh} aria-label="Refresh telemetry" title="Refresh telemetry">
          <svg className="cmd-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20 7v5h-5" />
            <path d="M19 12a7.5 7.5 0 0 0-13.2-4.9L4 9m0 0V4m0 5h5" />
            <path d="M5 12a7.5 7.5 0 0 0 13.2 4.9L20 15" />
          </svg>
        </button>
        <button
          type="button"
          className="sprite-btn db-backup-btn"
          onClick={runBackup}
          disabled={backupBusy}
          aria-busy={backupBusy}
          aria-label="Back up database"
          title={backupBusy ? 'Creating database backup…' : (backupError || (backupResult ? `Backup saved: ${backupResult.file}` : 'Back up database'))}
        >
          {backupBusy ? (
            <span className="db-spinner" aria-hidden="true" />
          ) : (
            <svg className="cmd-icon" viewBox="0 0 24 24" aria-hidden="true">
              <ellipse cx="12" cy="5" rx="7" ry="2.5" />
              <path d="M5 5v7c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V5" />
              <path d="M5 12v7c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5v-7" />
              <path d="M12 12v5" />
              <path d="m9.5 14.5 2.5-2.5 2.5 2.5" />
            </svg>
          )}
        </button>
        <button
          type="button"
          className="sprite-btn db-restore-btn"
          onClick={openRestore}
          aria-label="Restore database from backup"
          title="Restore database from backup"
        >
          <svg className="cmd-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 12a8 8 0 1 0 2.3-5.7" />
            <path d="M4 4v4h4" />
            <path d="M12 8v5l3 2" />
          </svg>
        </button>
        <button type="button" className="sprite-btn logout-btn" onClick={logout} aria-label="Log off" title="Log off">
          <svg className="cmd-icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M12 3v9" />
            <path d="M7.1 5.8A8 8 0 1 0 16.9 5.8" />
          </svg>
        </button>
      </div>
    </footer>
    {livePromptOpen && (
      <div className="module-overlay" role="dialog" aria-modal="true" aria-label="Authorize live trading">
        <button type="button" className="module-overlay-bg" onClick={() => setLivePromptOpen(false)} aria-label="Close" />
        <div className="module-sheet live-auth-sheet" style={{ maxWidth: 520 }}>
          <div className="live-auth-stripe" />
          <header className="module-sheet-head live-auth-head">
            <div className="live-auth-title">
              <span className="live-auth-icon">!</span>
              <div>
                <span className="mono">LIVE EXECUTION AUTHORIZATION</span>
                <h2>GO LIVE</h2>
                <span className="live-auth-sub">ARM REAL-MONEY EXECUTION ON ANGEL ONE</span>
              </div>
            </div>
            <button type="button" className="sheet-close" onClick={() => setLivePromptOpen(false)} aria-label="Close">×</button>
          </header>
          <div className="live-auth-stripe live-auth-stripe--thin" />
          <div className="live-auth-body">
            <div className="live-auth-warning">
              <span className="live-auth-warning-glyph">⚠</span>
              <div>
                <p className="live-auth-warn">You are arming <b>real-money execution</b> on Angel One. Type <b>LIVE TRADE</b> to confirm.</p>
                <div className="live-auth-status">
                  <span><em>TARGET</em><b>ANGEL ONE</b></span>
                  <span><em>MODE</em><b>LIVE</b></span>
                  <span><em>RISK</em><b>ARMED</b></span>
                </div>
              </div>
            </div>
            <div className="live-auth-input-wrap">
              <span className="live-auth-prompt">&gt;</span>
              <input
                type="text"
                value={livePhrase}
                onChange={(e) => setLivePhrase(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') confirmLive() }}
                placeholder="LIVE TRADE"
                autoFocus
                className="live-auth-input"
              />
            </div>
            {modeError && <p className="live-auth-error">{modeError}</p>}
            <div className="live-auth-actions">
              <button type="button" className="angle-btn live-auth-cancel" onClick={() => setLivePromptOpen(false)}>CANCEL</button>
              <button type="button" className="angle-btn danger live-auth-confirm" onClick={confirmLive} disabled={switching}>{switching ? 'ARMING' : 'CONFIRM'}</button>
            </div>
          </div>
          <div className="live-auth-stripe" />
        </div>
      </div>
    )}
    {backupBusy && (
      <div className="module-overlay" role="dialog" aria-modal="true" aria-label="Back up database">
        <div className="module-overlay-bg" aria-hidden="true" />
        <div className="module-sheet" style={{ maxWidth: 560 }}>
          <header className="module-sheet-head">
            <div>
              <span className="mono">DATABASE BACKUP</span>
              <h2>BACK UP DATABASE</h2>
            </div>
          </header>
          <div className="live-auth-body">
            <div className="restore-progress" role="status" aria-live="polite">
              <div className="restore-step active">
                <span className="restore-step-mark"><span className="db-spinner" aria-hidden="true" /></span>
                <span>Creating database backup</span>
              </div>
              <p className="restore-progress-message">Saving a full copy of the current database. Keep this page open.</p>
            </div>
          </div>
        </div>
      </div>
    )}
    {restoreOpen && (
      <div className="module-overlay" role="dialog" aria-modal="true" aria-label="Restore database">
        <button type="button" className="module-overlay-bg" onClick={() => { if (!restoreBusy) setRestoreOpen(false) }} aria-label="Close" />
        <div className="module-sheet" style={{ maxWidth: 560 }}>
          <header className="module-sheet-head">
            <div>
              <span className="mono">DATABASE RESTORE</span>
              <h2>RESTORE DATABASE</h2>
            </div>
            <button type="button" className="sheet-close" onClick={() => setRestoreOpen(false)} disabled={restoreBusy} aria-label="Close">×</button>
          </header>
          <div className="live-auth-body">
            <div className="live-auth-warning">
              <span className="live-auth-warning-glyph">⚠</span>
              <div>
                <p className="live-auth-warn">This replaces all current database data. The app verifies the backup and saves a safety backup first. Type <b>RESTORE DATABASE</b> to confirm.</p>
              </div>
            </div>
            {restoreProgress && (
              <div className="restore-progress" role="status" aria-live="polite">
                {RESTORE_STEPS.map((step, index) => {
                  const activeIndex = RESTORE_STAGE_ORDER.indexOf(restoreProgress.stage)
                  const stepState = restoreProgress.stage === 'complete' || activeIndex > index + 1
                    ? 'done'
                    : activeIndex === index + 1 ? 'active' : 'wait'
                  return (
                    <div className={`restore-step ${stepState}`} key={step.key}>
                      <span className="restore-step-mark">
                        {stepState === 'done' ? '✓' : (stepState === 'active' ? <span className="db-spinner" aria-hidden="true" /> : String(index + 1).padStart(2, '0'))}
                      </span>
                      <span>{step.label}</span>
                    </div>
                  )
                })}
                <p className="restore-progress-message">{restoreProgress.message || 'Working…'}</p>
              </div>
            )}
            {restoreError && <p className="live-auth-error">{restoreError}</p>}
            {restoreNotice && <p className="notice ok">{restoreNotice}</p>}
            <label className="field">
              <span>BACKUP FILE</span>
              <select value={restoreFile} onChange={(event) => setRestoreFile(event.target.value)} disabled={restoreBusy || restoreBackups.length === 0}>
                {restoreBackups.length === 0 ? (
                  <option value="">NO BACKUPS FOUND</option>
                ) : restoreBackups.map((backup) => (
                  <option key={backup.file} value={backup.file}>
                    {backup.file} · {Math.max(1, Math.round(backup.size_bytes / 1024))} KB · {new Date(backup.modified_at).toLocaleString('en-GB', { hour12: false })}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>CONFIRMATION PHRASE</span>
              <input
                type="text"
                value={restorePhrase}
                onChange={(event) => setRestorePhrase(event.target.value)}
                placeholder="RESTORE DATABASE"
                disabled={restoreBusy}
                autoFocus
              />
            </label>
            <div className="live-auth-actions">
              <button type="button" className="angle-btn live-auth-cancel" onClick={() => setRestoreOpen(false)} disabled={restoreBusy}>CANCEL</button>
              <button
                type="button"
                className="angle-btn danger live-auth-confirm"
                onClick={confirmRestore}
                disabled={restoreBusy || !restoreFile || restorePhrase.trim().toUpperCase() !== 'RESTORE DATABASE'}
              >
                {restoreBusy ? 'RESTORING' : 'RESTORE DATABASE'}
              </button>
            </div>
          </div>
        </div>
      </div>
    )}
    <LivePositionModeWait
      open={paperWaitOpen}
      onComplete={finishPaperWait}
      onCancel={() => setPaperWaitOpen(false)}
    />
    </>
  )
}

function ModuleOverlay({ onClose, mode }) {
  return (
    <div className="module-overlay" role="dialog" aria-modal="true" aria-label="All modules">
      <button type="button" className="module-overlay-bg" onClick={onClose} aria-label="Close module index" />
      <div className="module-sheet">
        <header className="module-sheet-head">
          <div>
            <span className="mono">HELICARRIER MODULE INDEX</span>
            <h2>ALL DECKS</h2>
          </div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="Close">×</button>
        </header>
        <div className="module-groups">
          {MODULE_GROUPS
            .map((group) => ({
              ...group,
              items: group.items.filter((item) => item.path !== '/ledger' || mode === 'paper'),
            }))
            .filter((group) => group.items.length > 0)
            .map((group) => (
            <section className="module-group" key={group.label}>
              <h3>{group.label}</h3>
              <div className="module-cards">
                {group.items.map((item) => (
                  <Link to={hrefForPage(item.path)} className="module-card" key={item.path} onClick={onClose}>
                    <span className="module-code mono">{item.code}</span>
                    <span className="module-label">{item.label}</span>
                    <span className={`module-state ${item.state}`}>{STATE_TEXT[item.state] ?? item.state.toUpperCase()}</span>
                  </Link>
                ))}
              </div>
            </section>
          ))}
        </div>
        <footer className="module-sheet-foot mono">
          <span>K.A.R.N.A. v{APP_VERSION} · CORE-SHELL</span>
          <span>ESC TO CLOSE · ALL ROUTES LOCAL</span>
        </footer>
      </div>
    </div>
  )
}

function AlertStack({ alerts }) {
  const active = Array.isArray(alerts) ? alerts : []
  const seenRef = useRef(new Set())
  const [permission, setPermission] = useState(() => (
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission
  ))
  const alertKey = active.map((alert) => `${alert.key}:${alert.message}`).join('|')

  useEffect(() => {
    if (typeof Notification === 'undefined') return
    setPermission(Notification.permission)
    if (Notification.permission !== 'granted') {
      seenRef.current = new Set(active.map((alert) => alert.key))
      return
    }
    for (const alert of active) {
      if (!seenRef.current.has(alert.key)) {
        try {
          new Notification(alert.title, { body: alert.message, tag: alert.key })
        } catch {
          /* browser notification failed; the on-page alert still shows */
        }
      }
    }
    seenRef.current = new Set(active.map((alert) => alert.key))
  }, [alertKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const enableBrowserAlerts = async () => {
    if (typeof Notification === 'undefined') return
    const next = await Notification.requestPermission()
    setPermission(next)
  }

  if (active.length === 0) return null

  return (
    <div className="ops-alerts" role="alert" aria-live="assertive" aria-label="Trading alerts">
      {active.map((alert) => (
        <div className={`ops-alert ops-alert--${alert.severity ?? 'critical'}`} key={alert.key}>
          <span className="ops-alert-icon" aria-hidden="true">!</span>
          <div className="ops-alert-copy">
            <strong>{alert.title}</strong>
            <p>{alert.message}</p>
            {alert.since ? <small>ACTIVE SINCE {new Date(alert.since).toLocaleString('en-GB', { hour12: false })}</small> : null}
          </div>
          {permission === 'default' && (
            <div className="ops-alert-actions">
              <button type="button" className="ops-alert-btn" onClick={enableBrowserAlerts}>
                ENABLE BROWSER ALERTS
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

function ConsoleFrame() {
  const { session, logout } = useAuth()
  const { summary, health, config, refresh, error, readiness, readinessError } = useCommandData()
  const { status: agentStatus, refresh: refreshAgent } = useAgentStream()
  const activeMode = agentStatus?.mode ?? summary?.mode ?? null
  const scopedReadiness = readiness && activeMode && readiness.mode === activeMode ? readiness : null
  const scopedReadinessError = readinessError || (readiness && activeMode && readiness.mode !== activeMode
    ? 'Readiness is refreshing for the active mode.'
    : null)
  const location = useLocation()
  const now = useIstClock(1000)
  const [indexOpen, setIndexOpen] = useState(false)
  const [mobilePanel, setMobilePanel] = useState(null)
  useEffect(() => {
    setIndexOpen(false)
    setMobilePanel(null)
  }, [location.pathname])

  useEffect(() => {
    if (!mobilePanel && !indexOpen) return undefined
    const onKey = (event) => {
      if (event.key !== 'Escape') return
      setMobilePanel(null)
      setIndexOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mobilePanel, indexOpen])

  const handleLogout = async () => {
    await logout()
  }

  const year = useMemo(() => istParts(now).day, [now])

  return (
    <div className="console">
      <div className="console-bg" aria-hidden="true">
        <span className="console-grid" />
        <span className="console-scan" />
        <span className="console-glow" />
      </div>
      <img
        className="workspace-top-border"
        src="/branding/top-border.webp"
        alt=""
        aria-hidden="true"
      />
      <Identity />
      <ContextNav openIndex={() => setIndexOpen(true)} />
      <DateCluster now={now} />
      <MeterRail summary={summary} config={config} session={session} now={now} />
      <aside className="dock-left">
        <CoreSystems health={health} />
        <QuickStack mode={agentStatus?.mode} />
      </aside>
      <main className="stage">
        <img className="stage-watermark" src="/branding/karna-emblem.svg" alt="" aria-hidden="true" />
        <span className="stage-code mono" aria-hidden="true">{year}</span>
        <div className="stage-content">
          <AlertStack alerts={agentStatus?.alerts ?? []} />
          <div className="stage-workspace">
            <div className="stage-view">
              <Outlet />
            </div>
          </div>
        </div>
      </main>
      <aside className="dock-right">
        <PnlPlate agentStatus={agentStatus} summary={summary} />
        <TradeReadinessChecklist
          readiness={scopedReadiness}
          readinessError={scopedReadinessError}
          agentStatus={agentStatus}
        />
      </aside>
      <CommandBar
        summary={summary}
        health={health}
        config={config}
        refresh={refresh}
        error={error}
        logout={handleLogout}
        mobilePanel={mobilePanel}
        onOpenPanel={setMobilePanel}
      />

      {mobilePanel && (
        <div
          className={`mobile-dock-overlay mobile-dock-overlay--${mobilePanel}`}
          role="dialog"
          aria-modal="true"
          aria-label={mobilePanel === 'left' ? 'Systems and module menu' : 'P&L and trade readiness'}
        >
          <button
            type="button"
            className="mobile-dock-bg"
            onClick={() => setMobilePanel(null)}
            aria-label="Close panel"
          />
          <div id={`mobile-dock-${mobilePanel}`} className={`mobile-dock mobile-dock--${mobilePanel}`}>
            <header className="mobile-dock-head">
              <span className="mono">
                {mobilePanel === 'left' ? 'SYSTEMS · MODULE MENU' : 'STATUS · READINESS'}
              </span>
              <button type="button" className="sheet-close" onClick={() => setMobilePanel(null)} aria-label="Close">
                ×
              </button>
            </header>
            <div
              className="mobile-dock-body"
              onClick={(event) => {
                if (event.target.closest('a')) setMobilePanel(null)
              }}
            >
              {mobilePanel === 'left' ? (
                <>
                  <CoreSystems health={health} />
                  <QuickStack mode={agentStatus?.mode} />
                </>
              ) : (
                <>
                  <PnlPlate agentStatus={agentStatus} summary={summary} />
                  <TradeReadinessChecklist
                    readiness={scopedReadiness}
                    readinessError={scopedReadinessError}
                    agentStatus={agentStatus}
                  />
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {indexOpen && <ModuleOverlay onClose={() => setIndexOpen(false)} mode={agentStatus?.mode} />}
    </div>
  )
}

export default function CommandShell() {
  return (
    <CommandDataProvider>
      <AgentStreamProvider>
        <ModeTransitionProvider>
          <ConsoleFrame />
        </ModeTransitionProvider>
      </AgentStreamProvider>
    </CommandDataProvider>
  )
}
