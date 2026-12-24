import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { GhostButton, Matrix, PageHead, Plate, StatusTag } from '../ui'
import { useAuth } from '../auth'
import { useCommandData } from '../data'
import { useAgentStream } from '../agentStream'
import { api } from '../api'
import { errorText } from '../errors'
import BrokerSettings, { BROKER_STATE_LABELS } from '../BrokerSettings'
import SystemHealth from './SystemHealth'

const VIEWS = [
  'general',
  'trading-capital-risk',
  'angel-one-connection',
  'ai-models',
  'notifications',
  'system-health',
]

export default function Settings() {
  const { session, logout } = useAuth()
  const { config, refresh } = useCommandData()
  const { status, connected, refresh: refreshAgent } = useAgentStream()
  const [searchParams] = useSearchParams()
  const requested = searchParams.get('view')
  const view = VIEWS.includes(requested) ? requested : 'general'

  const [capital, setCapital] = useState('')
  const [maxTrades, setMaxTrades] = useState('')
  const [aiLiveFilterEnabled, setAiLiveFilterEnabled] = useState(null)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState(null)
  const [error, setError] = useState(null)

  const [broker, setBroker] = useState(null)
  const [brokerLoading, setBrokerLoading] = useState(true)
  const [brokerError, setBrokerError] = useState(null)

  const [ai, setAi] = useState(null)
  const [aiChoice, setAiChoice] = useState('')
  const [aiBusy, setAiBusy] = useState(false)
  const [aiMessage, setAiMessage] = useState(null)

  const [modeBusy, setModeBusy] = useState(false)
  const [scheduler, setScheduler] = useState(null)
  const [livePromptOpen, setLivePromptOpen] = useState(false)
  const [livePhrase, setLivePhrase] = useState('')

  const loadBroker = useCallback(async () => {
    try {
      setBroker(await api.brokerStatus())
      setBrokerError(null)
    } catch (cause) {
      setBrokerError(cause.message || 'Broker status could not be loaded.')
    } finally {
      setBrokerLoading(false)
    }
  }, [])

  useEffect(() => {
    loadBroker()
  }, [loadBroker])

  useEffect(() => {
    api.schedulerStatus().then(setScheduler).catch(() => setScheduler(null))
  }, [])

  useEffect(() => {
    if (status) {
      setCapital((current) => current || String(status.capital?.configured ?? ''))
      setMaxTrades((current) => current || String(status.trades?.max ?? ''))
      setAiLiveFilterEnabled((current) =>
        current === null ? Boolean(status.ai_live_filter_enabled) : current,
      )
    }
  }, [status])

  const loadAi = useCallback(async () => {
    try {
      const data = await api.systemAi()
      setAi(data)
      setAiChoice((current) => current || data.resolved || data.preferred || '')
    } catch (cause) {
      setAi({ reachable: false, error: cause.message, models: [], resolved: null, status: 'offline' })
    }
  }, [])

  useEffect(() => {
    loadAi()
  }, [loadAi])

  const saveParameters = async () => {
    setSaving(true)
    setMessage(null)
    setError(null)
    try {
      const payload = {}
      if (capital !== '' && Number(capital) > 0) payload.capital = Number(capital)
      if (maxTrades !== '' && Number(maxTrades) >= 1) payload.max_trades_per_day = Number(maxTrades)
      if (aiLiveFilterEnabled !== null) payload.ai_live_filter_enabled = aiLiveFilterEnabled
      await api.setAgentConfig(payload)
      setMessage('Trading parameters saved.')
      await refreshAgent()
      await refresh()
    } catch (cause) {
      setError(errorText(cause, 'Parameters could not be saved.'))
    } finally {
      setSaving(false)
    }
  }

  const switchMode = async (mode) => {
    setMessage(null)
    setError(null)
    if (mode === 'live') {
      setLivePhrase('')
      setLivePromptOpen(true)
      return
    }
    setModeBusy(true)
    try {
      await api.setAgentMode(mode, null)
      setMessage(mode === 'live' ? 'Live execution armed.' : 'Execution mode set to PAPER.')
      await refreshAgent()
      await refresh()
    } catch (cause) {
      if (mode === 'paper' && cause.status === 409 && /paper mode is waiting for live position/i.test(cause.message || '')) {
        await refreshAgent()
      } else {
        setError(errorText(cause, 'Mode change was refused.'))
      }
    } finally {
      setModeBusy(false)
    }
  }

  const confirmLive = async () => {
    if (livePhrase.trim().toUpperCase() !== 'LIVE TRADE') {
      setError('Confirmation phrase did not match.')
      return
    }
    setLivePromptOpen(false)
    setModeBusy(true)
    setMessage(null)
    setError(null)
    try {
      await api.setAgentMode('live', livePhrase.trim())
      setMessage('Live execution armed.')
      await refreshAgent()
      await refresh()
    } catch (cause) {
      setError(errorText(cause, 'Mode change was refused.'))
    } finally {
      setModeBusy(false)
    }
  }

  const saveAi = async () => {
    setAiBusy(true)
    setAiMessage(null)
    try {
      const data = await api.setAiPreference(aiChoice)
      setAi(data)
      setAiMessage(`Local AI model set to ${data.resolved}.`)
    } catch (cause) {
      setAiMessage(cause.message || 'The model preference could not be saved.')
    } finally {
      setAiBusy(false)
    }
  }

  const brokerState = broker ? BROKER_STATE_LABELS[broker.state] ?? broker.state.replace(/_/g, ' ').toUpperCase() : 'PROBING'
  const mode = status?.mode ?? 'paper'
  const limits = status?.limits ?? {}
  const capitalLimit = Number(status?.capital?.configured)
  const effectiveMoney = (value) => {
    if (value == null) return '—'
    const amount = Number(value)
    const effective = Number.isFinite(capitalLimit) && capitalLimit > 0
      ? Math.min(amount, capitalLimit)
      : amount
    return `₹${effective.toLocaleString('en-IN')}`
  }

  return (
    <div className="page-block">
      <PageHead
        eyebrow="SETTINGS · AT-05"
        title="CONFIGURATION"
        sub="Configure capital, the daily trade limit, Angel One access, and the optional, separately gated Live AI filter."
      />

      {error && <p className="inline-alert">{error}</p>}
      {message && <p className="notice">{message}</p>}

      {view === 'general' && (
        <div className="tab-panel">
          <Plate title="EXECUTION MODE" code="GLOBAL">
            <Matrix
              rows={[
                ['Mode', mode.toUpperCase(), mode === 'live' ? 'neg' : 'warn'],
                ['Agent', status?.agent_state ?? 'PAUSED', status?.enabled ? 'pos' : 'warn'],
                ['Live armed', status?.live_armed ? 'YES' : 'NO'],
                ['Broker session', broker?.session_status?.replace(/_/g, ' ').toUpperCase() ?? 'NO SESSION'],
                ['Confirmation phrase', 'LIVE TRADE'],
              ]}
            />
            <div className="form-actions">
              <GhostButton onClick={() => switchMode('paper')} disabled={modeBusy || mode === 'paper'}>
                GO PAPER
              </GhostButton>
              <GhostButton onClick={() => switchMode('live')} disabled={modeBusy || mode === 'live'}>
                {modeBusy ? 'SWITCHING' : 'GO LIVE'}
              </GhostButton>
              <span className="muted-note">The application always starts in PAPER. Live requires credentials, a session and the phrase.</span>
            </div>
            {livePromptOpen && (
              <div style={{ marginTop: 12, padding: 12, border: '1px solid #444', borderRadius: 6 }}>
                <p style={{ marginBottom: 8 }}>Type <b>LIVE TRADE</b> to authorize live execution.</p>
                <input
                  type="text"
                  value={livePhrase}
                  onChange={(e) => setLivePhrase(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') confirmLive() }}
                  placeholder="LIVE TRADE"
                  autoFocus
                  style={{ width: '100%', padding: '6px 8px', marginBottom: 8 }}
                />
                {error && <p style={{ color: '#ff6b6b', marginBottom: 8 }}>{error}</p>}
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <GhostButton onClick={() => setLivePromptOpen(false)}>CANCEL</GhostButton>
                  <GhostButton onClick={confirmLive} disabled={modeBusy}>{modeBusy ? 'ARMING' : 'CONFIRM'}</GhostButton>
                </div>
              </div>
            )}
          </Plate>

          <Plate title="OPERATOR SESSION" code="ACCESS GATE">
            <Matrix
              rows={[
                ['Operator', session?.user?.display_name ?? session?.user?.username ?? '—'],
                ['Role', session?.user?.role ?? '—'],
                ['Auth method', session?.auth_method === 'admin_password' ? 'ADMINISTRATOR PASSWORD' : 'DAILY IST CODE'],
                ['Session expires', session?.expires_at ? new Date(session.expires_at).toLocaleString() : '—'],
                ['Mode', config?.mode?.toUpperCase() ?? 'PAPER'],
              ]}
            />
            <div className="plate-actions">
              <GhostButton onClick={logout}>END SESSION</GhostButton>
              <GhostButton href="/api/docs">API DOCS</GhostButton>
            </div>
          </Plate>
        </div>
      )}

      {view === 'trading-capital-risk' && (
        <div className="tab-panel">
          <Plate title="TRADING PARAMETERS" code="YOU CONFIGURE">
            <div className="form-grid">
              <label className="field">
                <span>TRADING CAPITAL (INR)</span>
                <input
                  type="number"
                  min="1"
                  value={capital}
                  onChange={(event) => setCapital(event.target.value)}
                />
              </label>
              <label className="field">
                <span>MAX TRADES PER DAY</span>
                <input
                  type="number"
                  min="1"
                  max="500"
                  value={maxTrades}
                  onChange={(event) => setMaxTrades(event.target.value)}
                />
              </label>
              <div className="field wide">
                <span className="muted-note">
                  Capital changes are tracked. The agent sizes every position within the risk engine and never exceeds the per-trade cap.
                </span>
              </div>
              <label className="field wide">
                <span>LIVE AI OUTCOME FILTER</span>
                <span>
                  <input
                    type="checkbox"
                    checked={Boolean(aiLiveFilterEnabled)}
                    onChange={(event) => setAiLiveFilterEnabled(event.target.checked)}
                    disabled={aiLiveFilterEnabled === null}
                  />{' '}
                  Enable the validated Paper outcome model as an additional Live entry filter
                </span>
                <span className="muted-note">
                  Off by default. This filter can only accept or block existing rule-based entries; it cannot create
                  trades or bypass broker, arming, market, or risk controls. Enabling requires a manually promoted
                  model that passes future Paper validation. If enabled but unavailable, Live entries are blocked.
                  Live results are not used to train the model.
                </span>
              </label>
            </div>
            <div className="form-actions">
              <GhostButton onClick={saveParameters} disabled={saving}>
                {saving ? 'SAVING' : 'SAVE PARAMETERS'}
              </GhostButton>
              <span className="muted-note">
                Trades today {status?.trades?.today ?? 0} · remaining {status?.trades?.remaining ?? 0}
              </span>
            </div>
          </Plate>

          <Plate title="RISK LIMITS" code="ENFORCED">
            <Matrix
              rows={[
                ['Configured capital', status?.capital?.configured == null ? '—' : `₹${Number(status.capital.configured).toLocaleString('en-IN')}`],
                ['Per-trade cap', effectiveMoney(limits.max_capital_per_trade)],
                ['Daily loss cap', effectiveMoney(limits.max_daily_loss)],
                ['Max trades per day', status?.trades?.max ?? '—'],
                ['Remaining allowance', status?.trades?.remaining ?? '—'],
                ['Mode', mode.toUpperCase()],
              ]}
            />
            <p className="plate-note">
              These figures come from the risk engine and cannot exceed configured capital. The agent enforces the
              per-trade cap on every position and the daily loss cap halts new entries.
            </p>
          </Plate>
        </div>
      )}

      {view === 'angel-one-connection' && (
        <div className="tab-panel">
          <BrokerSettings
            broker={broker}
            loading={brokerLoading}
            loadError={brokerError}
            onRefresh={loadBroker}
            onDataChanged={refresh}
          />
        </div>
      )}

      {view === 'ai-models' && (
        <div className="tab-panel">
          <Plate title="AI RUNTIME" code="LOCAL MODEL">
            <Matrix
              rows={[
                ['Endpoint', ai?.url ?? '—'],
                ['Status', ai?.status?.toUpperCase() ?? 'PROBING', ai?.status === 'online' ? '' : 'warn'],
                ['In use', ai?.resolved ?? 'NONE'],
                ['Installed', ai ? String(ai.models.length) : '—'],
              ]}
            />
            {ai?.error && <p className="notice bad">{ai.error}</p>}
            {ai?.models?.length > 0 && (
              <label className="field">
                <span>MODEL</span>
                <select value={aiChoice} onChange={(event) => setAiChoice(event.target.value)}>
                  {ai.models.map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </select>
              </label>
            )}
            <div className="form-actions">
              <GhostButton onClick={loadAi}>REFRESH</GhostButton>
              <GhostButton onClick={saveAi} disabled={aiBusy || !ai?.models?.length || !aiChoice}>
                {aiBusy ? 'SAVING' : 'USE THIS MODEL'}
              </GhostButton>
            </div>
            {aiMessage && <p className="notice">{aiMessage}</p>}
            <p className="plate-note">The local model assists explanations and research only. It never places an order.</p>
          </Plate>
        </div>
      )}

      {view === 'notifications' && (
        <div className="tab-panel">
          <Plate title="SESSION SCHEDULER" code={scheduler?.enabled ? 'ENABLED' : 'DISABLED'}>
            {scheduler ? (
              <Matrix
                rows={[
                  ['Scheduler', scheduler.enabled ? 'ENABLED' : 'DISABLED'],
                  ['In automation window', scheduler.in_window ? 'YES' : 'NO'],
                  ['Window reason', scheduler.window_reason ?? '—'],
                  ['Tick', scheduler.tick_seconds == null ? '—' : `${scheduler.tick_seconds}s`],
                  ['Refresh lead', scheduler.refresh_lead_minutes == null ? '—' : `${scheduler.refresh_lead_minutes} min`],
                  ['Retry interval', scheduler.retry_minutes == null ? '—' : `${scheduler.retry_minutes} min`],
                  ['Max attempts / day', scheduler.max_attempts_per_day ?? '—'],
                ]}
              />
            ) : (
              <p className="plate-note">Scheduler status is unavailable. The session scheduler is not reachable from this runtime.</p>
            )}
          </Plate>

          <Plate title="ALERT ROUTES" code="HONEST STATUS">
            <Matrix
              rows={[
                ['In-app command bar', connected ? 'STREAM LIVE' : 'RECONNECTING', connected ? 'pos' : 'warn'],
                ['Broker session alerts', broker?.state === 'connected' ? 'ARMED' : 'WAITING FOR SESSION', broker?.state === 'connected' ? 'pos' : 'warn'],
                ['Windows notification companion', 'NOT DELIVERED', 'warn'],
              ]}
            />
            <p className="plate-note">
              There are no notification preferences to configure yet. The scheduler and broker state above are the
              live inputs; a desktop notification companion is not part of this build.
            </p>
            <div className="form-actions">
              <StatusTag status={connected ? 'online' : 'stale'} text={connected ? 'STREAM CONNECTED' : 'STREAM OFFLINE'} />
              <span className="muted-note">Broker: {brokerState}</span>
            </div>
          </Plate>
        </div>
      )}

      {view === 'system-health' && (
        <div className="tab-panel">
          <SystemHealth embedded />
        </div>
      )}

    </div>
  )
}
