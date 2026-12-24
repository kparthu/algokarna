import { useCallback, useEffect, useState } from 'react'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

export default function Live() {
  const [status, setStatus] = useState(null)
  const [orders, setOrders] = useState([])
  const [positions, setPositions] = useState([])
  const [phrase, setPhrase] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const load = useCallback(async () => {
    try {
      const [state, orderData, positionData] = await Promise.all([
        api.liveStatus(),
        api.liveOrders(),
        api.livePositions(),
      ])
      setStatus(state)
      setOrders(orderData.orders ?? [])
      setPositions(positionData.positions ?? [])
      setError(null)
    } catch (cause) {
      setError(errorText(cause, 'Live trading status could not be loaded.'))
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const arm = async () => {
    setBusy('arm')
    setError(null)
    setNotice(null)
    try {
      const result = await api.liveArm(phrase)
      setNotice(result?.message ?? 'Live trading armed.')
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const ready = status?.ready
  const executionEnabled = status?.enabled === true
  const canSubmit = phrase.toUpperCase() === (status?.confirmation_phrase ?? 'LIVE TRADE').toUpperCase()

  return (
    <div className="page-block">
      <PageHead
        eyebrow="LIVE TRADING · LT-08"
        title="LIVE TRADING"
        sub={executionEnabled
          ? 'Real-money execution via Angel One SmartAPI. Arm with LIVE TRADE after all checks pass.'
          : status?.note ?? 'Live order execution is disabled for this runtime.'}
        actions={
          <>
            <StatusTag status={executionEnabled ? (status?.armed ? 'online' : 'locked') : 'offline'} text={executionEnabled ? (status?.armed ? 'ARMED' : 'LOCKED') : 'DISABLED'} />
            <GhostButton onClick={load}>REFRESH</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice bad">{notice}</p>}

      <div className="two-col">
        <Plate title="PRE-FLIGHT" code={ready ? 'READY' : 'BLOCKED'}>
          <div className="metric-row">
            <Readout label="EXECUTION" value={executionEnabled ? 'ENABLED' : 'DISABLED'} tone={executionEnabled ? 'pos' : 'neg'} />
            <Readout label="ARMED" value={status?.armed ? 'YES' : 'NO'} />
            <Readout label="BROKER" value={status?.broker?.state?.toUpperCase() ?? '—'} />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
            {(status?.checks ?? []).map((check) => (
              <div className="notice" key={check.key} style={{ borderColor: check.ok ? 'var(--green)' : 'var(--red)' }}>
                <strong>{check.ok ? 'PASS' : 'FAIL'} · {check.label}</strong>
                <div className="muted-note">{check.detail}</div>
              </div>
            ))}
          </div>

          <div className="plate-line" />
          <label className="field">
            <span>CONFIRMATION PHRASE</span>
            <input
              value={phrase}
              onChange={(event) => setPhrase(event.target.value)}
              placeholder={status?.confirmation_phrase ?? 'LIVE TRADE'}
            />
          </label>
          <div className="form-actions">
            <GhostButton onClick={arm} disabled={busy === 'arm' || !canSubmit || !executionEnabled}>
              {busy === 'arm' ? 'CHECKING' : 'ARM LIVE TRADING'}
            </GhostButton>
          </div>
          <p className="muted-note">{status?.note ?? 'Live trading is locked.'}</p>
        </Plate>

        <div>
          <Plate title="LIVE ORDERS" code={`${orders.length} ROWS`}>
            {orders.length === 0 ? (
              <p className="plate-note">No live orders exist yet.</p>
            ) : (
              <Matrix rows={orders.map((row) => [row.symbol, `${row.side} ${row.quantity} · ${row.status}`])} />
            )}
          </Plate>

          <Plate title="LIVE POSITIONS" code={`${positions.length} ROWS`}>
            {positions.length === 0 ? (
              <p className="plate-note">No broker positions are stored.</p>
            ) : (
              <Matrix
                rows={positions.map((row) => [
                  row.symbol,
                  `${row.quantity} @ ${row.average_price ?? '—'} · P&L ${row.pnl ?? '—'}`,
                ])}
              />
            )}
            <p className="muted-note">
              Broker positions are only populated from a verified Angel One session; this table is never
              filled with sample rows.
            </p>
          </Plate>
        </div>
      </div>
    </div>
  )
}
