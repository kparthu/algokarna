import { Link } from 'react-router-dom'

export const STATUS_LABELS = {
  online: 'ONLINE',
  offline: 'OFFLINE',
  degraded: 'DEGRADED',
  disconnected: 'DISCONNECTED',
  not_configured: 'NOT CONFIGURED',
  configured: 'CONFIGURED',
  connected: 'CONNECTED',
  session_expired: 'SESSION EXPIRED',
  connection_failed: 'CONNECTION FAILED',
  not_started: 'NOT STARTED',
  not_running: 'NOT RUNNING',
  live: 'LIVE',
  delayed: 'DELAYED',
  stale: 'OUTDATED',
  connecting: 'CONNECTING',
  closed: 'CLOSED',
  active: 'ACTIVE',
  pending: 'QUEUED',
  locked: 'LOCKED',
}

const STATUS_TEXT = {
  'WAITING FOR DATA': 'PENDING',
  'WAITING FOR CANDLES': 'PENDING',
  'WAITING FOR QUOTE': 'PENDING',
  STALE: 'OUTDATED',
}

// User-facing status wording. Backend status codes are never changed.
export function statusText(value) {
  if (typeof value !== 'string') return value
  const exact = STATUS_TEXT[value.trim().toUpperCase()]
  if (exact) return exact
  return value
    .replace(/\bWAITING FOR (DATA|CANDLES|QUOTE)\b/gi, 'PENDING')
    .replace(/\bSTALE\b/g, 'OUTDATED')
}

export function StatusTag({ status, text, className = '' }) {
  const label = text ?? statusText(STATUS_LABELS[status] ?? status?.toUpperCase() ?? 'UNKNOWN')
  return (
    <span className={`state-tag tag-${status ?? 'unknown'} ${className}`}>
      <span className="tag-dot" aria-hidden="true" />
      {label}
    </span>
  )
}

export function Plate({ title, code, right, children, className = '', bodyClassName = '' }) {
  return (
    <section className={`plate ${className}`}>
      <div className="plate-inner">
        {(title || right) && (
          <header className="plate-head">
            <span className="plate-title">{title}</span>
            {code && <span className="plate-code">{code}</span>}
            {right && <span className="plate-head-right">{right}</span>}
          </header>
        )}
        <div className={`plate-body ${bodyClassName}`}>{children}</div>
      </div>
    </section>
  )
}

export function PageHead({ eyebrow, title, sub, actions }) {
  return (
    <header className="page-head">
      <div className="page-head-copy">
        <p className="page-eyebrow">{eyebrow}</p>
        <h1 className="page-title">{title}</h1>
        {sub && <p className="page-sub">{sub}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  )
}

export function Readout({ label, value, sub, tone = '', className = '' }) {
  return (
    <div className={`readout ${className}`}>
      <span className="readout-label">{label}</span>
      <strong className={`readout-value ${tone}`}>{value}</strong>
      {sub && <span className="readout-sub">{sub}</span>}
    </div>
  )
}

export function Matrix({ rows }) {
  return (
    <dl className="matrix">
      {rows.map(([key, value, tone = '']) => (
        <div className="matrix-row" key={key}>
          <dt>{key}</dt>
          <dd className={tone}>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

export function GhostButton({ children, onClick, to, href, disabled, type = 'button', className = '' }) {
  const classes = `ghost-btn ${className}`.trim()
  if (to) {
    return (
      <Link className={classes} to={to}>
        {children}
      </Link>
    )
  }
  if (href) {
    return (
      <a className={classes} href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    )
  }
  return (
    <button className={classes} type={type} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  )
}
