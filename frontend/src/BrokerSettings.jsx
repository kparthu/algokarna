import { useEffect, useState } from 'react'
import { api } from './api'
import { GhostButton, Matrix, Plate } from './ui'

export const BROKER_STATE_LABELS = {
  not_configured: 'NOT CONFIGURED',
  configured: 'CONFIGURED',
  connected: 'CONNECTED',
  session_expired: 'SESSION EXPIRED',
  connection_failed: 'CONNECTION FAILED',
}

const EMPTY_FORM = {
  client_id: '',
  api_key: '',
  pin: '',
  totp_secret: '',
}

function formatMoment(value) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
}

function SecretField({
  label,
  value,
  onChange,
  revealed,
  onToggle,
  placeholder,
  hint,
  disabled,
  inputMode,
}) {
  return (
    <label className="broker-field">
      <span className="broker-label">{label}</span>
      <span className="broker-secret">
        <input
          type={revealed ? 'text' : 'password'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          autoComplete="new-password"
          spellCheck={false}
          inputMode={inputMode}
          disabled={disabled}
        />
        <button
          className="broker-reveal"
          type="button"
          onClick={onToggle}
          disabled={disabled}
          aria-label={`${revealed ? 'Hide' : 'Show'} ${label}`}
        >
          {revealed ? 'HIDE' : 'SHOW'}
        </button>
      </span>
      {hint && <small className="broker-hint">{hint}</small>}
    </label>
  )
}

export default function BrokerSettings({ broker, loading, loadError, onRefresh, onDataChanged }) {
  const [form, setForm] = useState(EMPTY_FORM)
  const [revealed, setRevealed] = useState({ api_key: false, pin: false, totp_secret: false })
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState(null)

  useEffect(() => {
    setForm((current) =>
      current.client_id || !broker?.client_id ? current : { ...current, client_id: broker.client_id },
    )
  }, [broker?.client_id])

  const configured = Boolean(broker?.configured)
  const state = broker?.state ?? 'not_configured'
  const encryptionReady = broker?.encryption_ready !== false
  const disabled = Boolean(busy) || loading || !encryptionReady
  const hasSecretInput = Boolean(form.api_key || form.pin || form.totp_secret)
  const clientChanged = Boolean(form.client_id.trim()) && form.client_id.trim() !== (broker?.client_id ?? '')
  const hasUnsaved = hasSecretInput || clientChanged
  const canCreate =
    !configured &&
    Boolean(form.client_id.trim() && form.api_key && form.pin && form.totp_secret) &&
    !disabled
  const canUpdate = configured && hasUnsaved && !disabled
  const canTest = configured && !hasUnsaved && !disabled
  const canLogout =
    ['connected', 'expired', 'refreshing'].includes(broker?.session_status) && !disabled

  const updateField = (key) => (value) => setForm((current) => ({ ...current, [key]: value }))
  const toggleReveal = (key) => () =>
    setRevealed((current) => ({ ...current, [key]: !current[key] }))

  const payload = () => ({
    client_id: form.client_id.trim() || null,
    api_key: form.api_key || null,
    pin: form.pin || null,
    totp_secret: form.totp_secret || null,
  })

  const clearSecrets = (savedClientId) => {
    setForm({ ...EMPTY_FORM, client_id: savedClientId ?? broker?.client_id ?? '' })
    setRevealed({ api_key: false, pin: false, totp_secret: false })
  }

  const run = async (kind, operation) => {
    setBusy(kind)
    setNotice(null)
    try {
      const result = await operation()
      if (result?.ok === false) {
        setNotice({ tone: 'error', text: result.message })
      } else if (result?.message) {
        setNotice({ tone: 'ok', text: result.message })
      }
      await onRefresh()
      await onDataChanged()
      return result
    } catch (cause) {
      setNotice({ tone: 'error', text: cause.message || 'Broker operation failed.' })
      return null
    } finally {
      setBusy('')
    }
  }

  const handleSave = async () => {
    if (!canCreate) return
    const result = await run('save', () => api.saveBrokerCredentials(payload()))
    if (result && result.ok !== false) {
      setNotice({ tone: 'ok', text: 'Credentials saved and encrypted. Test the connection to verify them.' })
      clearSecrets(result.client_id)
    }
  }

  const handleUpdate = async () => {
    if (!canUpdate) return
    if (clientChanged && !(form.api_key && form.pin && form.totp_secret)) {
      setNotice({
        tone: 'error',
        text: 'Changing Client ID requires a new API key, PIN and TOTP secret.',
      })
      return
    }
    const result = await run('update', () => api.updateBrokerCredentials(payload()))
    if (result && result.ok !== false) {
      setNotice({ tone: 'ok', text: 'Credentials updated and encrypted. Test the connection to verify them.' })
      clearSecrets(result.client_id)
    }
  }

  const handleTest = () =>
    run('test', async () => {
      const result = await api.testBroker()
      return { ...result, message: result.message }
    })

  const handleRefresh = () => run('refresh', () => api.refreshBroker())
  const handleLogout = () => run('logout', () => api.logoutBroker())

  const handleSubmit = (event) => {
    event.preventDefault()
    if (configured) handleUpdate()
    else handleSave()
  }

  const stored = [
    broker?.has_api_key ? 'API KEY' : null,
    broker?.has_pin ? 'PIN' : null,
    broker?.has_totp ? 'TOTP' : null,
  ].filter(Boolean)

  return (
    <Plate
      title="ANGEL ONE BROKER CONFIGURATION"
      code="SMARTAPI"
      className="broker-panel"
      right={
        <span className={`broker-state broker-state-${state}`}>
          {loading ? 'LOADING' : BROKER_STATE_LABELS[state] ?? state.replace(/_/g, ' ').toUpperCase()}
        </span>
      }
    >
      <p className="broker-intro">
        Credentials are encrypted with AES-256-GCM before storage and are never returned to the
        browser. The TOTP code is generated server-side at connection time.
      </p>

      {loadError && <p className="broker-alert broker-alert-error">{loadError}</p>}
      {!encryptionReady && (
        <p className="broker-alert broker-alert-error">
          The server encryption key is unavailable. Credential changes and connection tests are
          disabled until <code>KARNA_CREDENTIAL_ENCRYPTION_KEY</code> is configured.
        </p>
      )}
      {notice && <p className={`broker-alert broker-alert-${notice.tone}`}>{notice.text}</p>}

      <form className="broker-form" onSubmit={handleSubmit} autoComplete="off">
        <div className="broker-fields">
          <label className="broker-field">
            <span className="broker-label">Client ID</span>
            <input
              className="broker-input"
              type="text"
              value={form.client_id}
              onChange={(event) => updateField('client_id')(event.target.value)}
              placeholder="e.g. A12345"
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
            />
            <small className="broker-hint">
              {configured ? 'Saved Client ID is shown. Secrets remain hidden.' : 'Your Angel One client code.'}
            </small>
          </label>

          <SecretField
            label="API Key"
            value={form.api_key}
            onChange={updateField('api_key')}
            revealed={revealed.api_key}
            onToggle={toggleReveal('api_key')}
            placeholder={configured ? 'Stored — enter a replacement' : 'SmartAPI API key'}
            hint={configured && broker?.has_api_key ? 'A key is stored. Leave blank to keep it.' : undefined}
            disabled={disabled}
          />

          <SecretField
            label="PIN"
            value={form.pin}
            onChange={updateField('pin')}
            revealed={revealed.pin}
            onToggle={toggleReveal('pin')}
            placeholder={configured ? 'Stored — enter a replacement' : 'Trading PIN'}
            hint={configured && broker?.has_pin ? 'A PIN is stored. Leave blank to keep it.' : undefined}
            disabled={disabled}
            inputMode="numeric"
          />

          <SecretField
            label="TOTP Secret (Base32)"
            value={form.totp_secret}
            onChange={updateField('totp_secret')}
            revealed={revealed.totp_secret}
            onToggle={toggleReveal('totp_secret')}
            placeholder={configured ? 'Stored — enter a replacement' : 'Base32 TOTP seed'}
            hint={
              configured && broker?.has_totp
                ? 'A TOTP seed is stored. Leave blank to keep it.'
                : 'Spaces and hyphens are accepted.'
            }
            disabled={disabled}
          />
        </div>

        <div className="broker-actions">
          <GhostButton
            className="broker-primary"
            onClick={handleSave}
            disabled={!canCreate}
            type="button"
          >
            {busy === 'save' ? 'SAVING…' : 'SAVE CREDENTIALS'}
          </GhostButton>
          <GhostButton onClick={handleUpdate} disabled={!canUpdate} type="button">
            {busy === 'update' ? 'UPDATING…' : 'UPDATE CREDENTIALS'}
          </GhostButton>
          <GhostButton onClick={handleTest} disabled={!canTest} type="button">
            {busy === 'test' ? 'TESTING…' : 'TEST CONNECTION'}
          </GhostButton>
          <GhostButton onClick={handleRefresh} disabled={!canTest} type="button">
            {busy === 'refresh' ? 'REFRESHING…' : 'REFRESH SESSION'}
          </GhostButton>
          <GhostButton onClick={handleLogout} disabled={!canLogout} type="button">
            {busy === 'logout' ? 'ENDING…' : 'END BROKER SESSION'}
          </GhostButton>
        </div>
        {configured && hasUnsaved && (
          <small className="broker-hint">Save your changes before testing the connection.</small>
        )}
      </form>

      <div className="broker-status">
        <Matrix
          rows={[
            ['Connection state', BROKER_STATE_LABELS[state] ?? state.replace(/_/g, ' ').toUpperCase()],
            ['Session status', broker?.session_status?.replace(/_/g, ' ').toUpperCase() ?? 'NO SESSION'],
            ['Last successful connection', formatMoment(broker?.last_connected_at)],
            ['Session expires', formatMoment(broker?.session_expires_at)],
            ['Last verified', formatMoment(broker?.last_verified_at)],
            ['Stored secrets', stored.length ? stored.join(' · ') : 'NONE'],
          ]}
        />
        {broker?.error && broker.error !== notice?.text && (
          <p className="broker-alert broker-alert-error">{broker.error}</p>
        )}
      </div>
    </Plate>
  )
}
