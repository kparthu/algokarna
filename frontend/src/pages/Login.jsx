import { useEffect, useMemo, useState } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'
import { APP_VERSION } from '../config'
import { istParts, useIstClock } from '../time'

function formatCountdown(seconds) {
  if (seconds == null || Number.isNaN(seconds)) return '—'
  const total = Math.max(0, Math.floor(seconds))
  const hours = String(Math.floor(total / 3600)).padStart(2, '0')
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, '0')
  const secs = String(total % 60).padStart(2, '0')
  return `${hours}:${minutes}:${secs}`
}

export default function Login() {
  const { session, loading, error: sessionError, login, refresh } = useAuth()
  const navigate = useNavigate()
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [config, setConfig] = useState(null)
  const [lockUntil, setLockUntil] = useState(0)
  const now = useIstClock(1000)
  const parts = istParts(now)
  const liveEnabled = config?.live_trading_enabled && config?.mode?.toLowerCase() === 'live'

  useEffect(() => {
    api.publicConfig().then(setConfig).catch(() => setConfig(null))
  }, [])

  const rotation = useMemo(() => {
    if (!config?.next_code_rotation) return null
    return new Date(config.next_code_rotation)
  }, [config])

  const secondsToRotation = rotation ? (rotation.getTime() - now.getTime()) / 1000 : null
  const lockSeconds = Math.max(0, Math.ceil((lockUntil - now.getTime()) / 1000))

  if (!loading && session?.authenticated) {
    return <Navigate to="/" replace />
  }

  const submit = async (event) => {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      await login(code.trim())
      navigate('/', { replace: true })
    } catch (cause) {
      if (cause.status === 429) {
        const wait = Number(cause.retryAfter || 30)
        setLockUntil(Date.now() + wait * 1000)
        setError(cause.message)
      } else if (cause.status === 401) {
        setError('Access code rejected. The gate records failed attempts.')
      } else {
        setError(cause.message || 'Access gate unreachable.')
      }
      setCode('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="gate">
      <div className="gate-bg" aria-hidden="true">
        <span className="gate-vignette" />
        <span className="gate-scan" />
        <span className="gate-orbits" />
      </div>

      <div className="gate-corners" aria-hidden="true">
        <span className="corner corner-tl" />
        <span className="corner corner-tr" />
        <span className="corner corner-bl" />
        <span className="corner corner-br" />
      </div>

      <header className="gate-head">
        <div className="gate-id">
          <div className="gate-badge">
            <img src="/branding/karna-mark.svg" alt="" />
          </div>
          <div className="gate-id-copy">
            <h1>K.A.R.N.A. MAINFRAME</h1>
            <div className="gate-bars" aria-hidden="true">
              <i className="on cyan" style={{ width: '58%' }} />
              <i className="on steel" style={{ width: '34%' }} />
              <i style={{ width: '18%' }} />
            </div>
          </div>
        </div>

        <div className="gate-date">
          <div className="gate-date-main">
            <span className="gate-day">{parts.day}</span>
            <span className="gate-month">{parts.month}</span>
          </div>
          <span className="gate-weekday">{parts.weekday}</span>
        </div>
      </header>

      <div className="gate-emblem" aria-hidden="true">
        <span className="gate-emblem-ring ring-a" />
        <span className="gate-emblem-ring ring-b" />
        <span className="gate-emblem-tick tick-a" />
        <span className="gate-emblem-tick tick-b" />
        <img src="/branding/karna-emblem.svg" alt="" />
      </div>

      <main className="gate-main">
        <div className="gate-panel">
          <div className="gate-panel-inner">
            <div className="gate-panel-head">
              <h2>WELCOME AGENT. ENTER CODE</h2>
              <span className="mono">ACCESS GATE · 01</span>
            </div>

            {sessionError && (
              <div className="gate-session-warning" role="alert">
                <p className="gate-error">
                  Session verification failed{sessionError.status ? ` (API ${sessionError.status})` : ''}.
                  Your access code was not rejected. Check the API/database connection and retry.
                </p>
                <button className="gate-session-retry" type="button" onClick={refresh} disabled={loading}>
                  RETRY SESSION CHECK
                </button>
              </div>
            )}

            <form onSubmit={submit} className="gate-form">
              <label htmlFor="access-code" className="sr-only">Access code</label>
              <div className="gate-row">
                <div className={`gate-input ${error ? 'invalid' : ''} ${code ? 'has-code' : ''}`}>
                  <span className="gate-input-mark mono" aria-hidden="true">◈</span>
                  <div className="gate-code-entry">
                    <input
                      id="access-code"
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      autoFocus
                      value={code}
                      onChange={(event) => setCode(event.target.value.replace(/[^0-9]/g, ''))}
                      maxLength={12}
                      aria-describedby={error ? 'access-error' : undefined}
                      disabled={busy || lockSeconds > 0}
                    />
                    <span className="gate-code-mask" aria-hidden="true">
                      {'◈'.repeat(code.length)}
                    </span>
                  </div>
                  <span className="gate-input-hint mono" aria-hidden="true">
                    {busy ? 'LINKING' : 'CODE'}
                  </span>
                </div>
                <button type="submit" className="gate-go" disabled={busy || !code || lockSeconds > 0}>
                  <span>{busy ? '···' : 'GO'}</span>
                </button>
              </div>
              {error && (
                <p id="access-error" className="gate-error" role="alert">
                  {error}
                  {lockSeconds > 0 && ` Locked for ${lockSeconds}s.`}
                </p>
              )}
            </form>

            <div className="gate-panel-foot">
              <span className="mono">ROTATION <b>{formatCountdown(secondsToRotation)}</b></span>
              <span className="mono">SESSION <b>{config ? `${config.session_hours}H` : '—'}</b></span>
              <span className="mono">LIVE ORDERS <b className="warn">{liveEnabled ? 'GATED' : 'DISABLED'}</b></span>
            </div>
          </div>
        </div>
      </main>

      <footer className="gate-foot">
        <span className="mono">K.A.R.N.A. v{APP_VERSION} · HELICARRIER NODE</span>
        <span className="mono gate-foot-center">DAILY IST CODE · NO CLOUD AI · LOCAL POSTGRESQL</span>
        <span className="mono">OPERATOR ACCESS ONLY</span>
      </footer>
    </div>
  )
}
