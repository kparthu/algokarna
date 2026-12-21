import { useCallback, useEffect, useMemo, useState } from 'react'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })

export default function Paper() {
  const [summary, setSummary] = useState(null)
  const [positions, setPositions] = useState([])
  const [orders, setOrders] = useState([])
  const [contracts, setContracts] = useState([])
  const [expiries, setExpiries] = useState([])
  const [expiry, setExpiry] = useState('')
  const [token, setToken] = useState('')
  const [quantity, setQuantity] = useState('')
  const [reference, setReference] = useState('')
  const [exitPrice, setExitPrice] = useState({})
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const load = useCallback(async () => {
    try {
      const [state, positionData, orderData, market] = await Promise.all([
        api.paperSummary(),
        api.paperPositions(),
        api.paperOrders(),
        api.marketStatus(),
      ])
      setSummary(state)
      setPositions(positionData.positions ?? [])
      setOrders(orderData.orders ?? [])
      const available = (market.expiries ?? []).map((item) => item.expiry)
      setExpiries(available)
      setExpiry((current) => current || available[0] || '')
      setError(null)
    } catch (cause) {
      setError(errorText(cause, 'Paper trading state could not be loaded.'))
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (!expiry) return
    let alive = true
    api
      .marketContracts(expiry)
      .then((data) => {
        if (!alive) return
        setContracts(data.contracts ?? [])
        setToken((current) => current || String(data.contracts?.[0]?.instrument_token ?? ''))
      })
      .catch(() => setContracts([]))
    return () => {
      alive = false
    }
  }, [expiry])

  const selectedContract = useMemo(
    () => contracts.find((item) => String(item.instrument_token) === String(token)),
    [contracts, token],
  )

  const place = async () => {
    setBusy('place')
    setError(null)
    setNotice(null)
    try {
      const result = await api.placePaperOrder({
        instrument_token: Number(token),
        quantity: Number(quantity),
        reference_price: reference === '' ? null : Number(reference),
      })
      setNotice(
        `Simulated fill: ${result.order.symbol} × ${result.order.quantity} @ ${number.format(result.order.filled_price)}.`,
      )
      setQuantity('')
      setReference('')
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const close = async (position) => {
    setBusy(`close-${position.id}`)
    setError(null)
    setNotice(null)
    try {
      const raw = exitPrice[position.id]
      const result = await api.closePaperPosition(position.id, {
        exit_price: raw === undefined || raw === '' ? null : Number(raw),
      })
      setNotice(
        `Closed ${position.symbol}: net P&L ${number.format(result.position.realised_pnl)} (simulated).`,
      )
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const account = summary?.account
  const open = positions.filter((row) => row.status === 'OPEN')

  return (
    <div className="page-block">
      <PageHead
        eyebrow="PAPER TRADING · PT-07"
        title="PAPER TRADING"
        sub="Simulated option buying against stored ticks, or an explicit reference price when no live tick exists. Nothing here is sent to Angel One."
        actions={
          <>
            <StatusTag status="pending" text="SIMULATED" />
            <GhostButton onClick={load}>{busy ? 'SYNCING' : 'REFRESH'}</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}
      {!summary && !error && <p className="plate-note">Loading paper account…</p>}

      <Plate title="ACCOUNT" code="SIMULATED">
        <div className="metric-row">
          <Readout label="EQUITY" value={account ? number.format(account.equity) : '—'} sub={account?.name} />
          <Readout label="AVAILABLE CASH" value={account ? number.format(account.available_cash) : '—'} />
          <Readout
            label="REALISED P&L"
            value={account ? number.format(account.realised_pnl) : '—'}
            tone={(account?.realised_pnl ?? 0) < 0 ? 'neg' : 'pos'}
          />
          <Readout label="UNREALISED" value={summary ? number.format(summary.unrealised_pnl) : '—'} />
          <Readout label="OPEN" value={summary?.open_positions ?? 0} />
        </div>
        <Matrix
          rows={[
            ['Today trades', String(summary?.today?.trades ?? 0)],
            ['Today net P&L (simulated)', summary?.today ? number.format(summary.today.net_pnl) : '—', (summary?.today?.net_pnl ?? 0) < 0 ? 'neg' : ''],
            ['Today charges', summary?.today ? number.format(summary.today.charges) : '—'],
          ]}
        />
        <p className="muted-note">{summary?.note ?? 'Paper fills are simulated.'}</p>
      </Plate>

      <Plate title="NEW ORDER" code="OPTION BUY">
        <div className="form-grid">
          <label className="field">
            <span>EXPIRY</span>
            <select value={expiry} onChange={(event) => setExpiry(event.target.value)}>
              <option value="">{expiries.length ? 'SELECT' : 'NO EXPIRIES'}</option>
              {expiries.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
          <label className="field wide">
            <span>CONTRACT</span>
            <select value={token} onChange={(event) => setToken(event.target.value)}>
              {contracts.length === 0 && <option value="">Sync the contract master on the Market deck</option>}
              {contracts.map((item) => (
                <option key={item.instrument_token} value={item.instrument_token}>
                  {item.strike} {item.option_type} · {item.symbol}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>QUANTITY</span>
            <input
              type="number"
              min="1"
              step={selectedContract?.lot_size ?? 1}
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
              placeholder={selectedContract?.lot_size ? String(selectedContract.lot_size) : '75'}
            />
          </label>
          <label className="field">
            <span>REFERENCE PRICE (IF NO TICK)</span>
            <input
              type="number"
              step="0.05"
              min="0"
              value={reference}
              onChange={(event) => setReference(event.target.value)}
              placeholder="optional"
            />
          </label>
        </div>
        <div className="form-actions">
          <GhostButton onClick={place} disabled={busy === 'place' || !token || !quantity}>
            {busy === 'place' ? 'PLACING' : 'PLACE SIMULATED BUY'}
          </GhostButton>
          <span className="muted-note">
            Lot size {selectedContract?.lot_size ?? '—'} · orders are checked against the risk limits.
          </span>
        </div>
      </Plate>

      <Plate title="OPEN POSITIONS" code={`${open.length} OPEN`}>
        {open.length === 0 ? (
          <p className="plate-note">No open positions.</p>
        ) : (
          <div className="data-table">
            <div className="data-row data-head" style={{ gridTemplateColumns: '1.5fr .6fr .8fr .8fr .8fr 1fr auto' }}>
              <span style={{ textAlign: 'left' }}>SYMBOL</span>
              <span>QTY</span>
              <span>ENTRY</span>
              <span>MARK</span>
              <span>U-P&L</span>
              <span>EXIT PX</span>
              <span />
            </div>
            {open.map((row) => (
              <div
                className={`data-row ${row.unrealised_pnl >= 0 ? 'positive' : 'negative'}`}
                key={row.id}
                style={{ gridTemplateColumns: '1.5fr .6fr .8fr .8fr .8fr 1fr auto' }}
              >
                <span style={{ textAlign: 'left' }}>
                  {row.symbol}
                  <small className="mono" style={{ display: 'block', color: 'var(--dim)' }}>
                    {row.priced_from === 'live_tick' ? 'TICK' : 'ENTRY'}
                  </small>
                </span>
                <span>{row.quantity}</span>
                <span>{number.format(row.entry_price)}</span>
                <span>{number.format(row.current_price)}</span>
                <span className={row.unrealised_pnl < 0 ? 'neg' : 'pos'}>
                  {number.format(row.unrealised_pnl)}
                </span>
                <input
                  className="market-select"
                  value={exitPrice[row.id] ?? ''}
                  onChange={(event) => setExitPrice({ ...exitPrice, [row.id]: event.target.value })}
                  placeholder="optional"
                />
                <GhostButton
                  onClick={() => close(row)}
                  disabled={busy === `close-${row.id}`}
                >
                  CLOSE
                </GhostButton>
              </div>
            ))}
          </div>
        )}
      </Plate>

      <Plate title="ORDER HISTORY" code="SIMULATED">
        {orders.length === 0 ? (
          <p className="plate-note">No orders yet.</p>
        ) : (
          <div className="data-table">
            <div className="data-row data-head" style={{ gridTemplateColumns: '.7fr 1.6fr .5fr .6fr .8fr .8fr 1.2fr' }}>
              <span style={{ textAlign: 'left' }}>SIDE</span>
              <span style={{ textAlign: 'left' }}>SYMBOL</span>
              <span>QTY</span>
              <span>FILL</span>
              <span>CHARGES</span>
              <span>STATUS</span>
              <span>PLACED</span>
            </div>
            {orders.map((row) => (
              <div
                className="data-row"
                key={row.id}
                style={{ gridTemplateColumns: '.7fr 1.6fr .5fr .6fr .8fr .8fr 1.2fr' }}
              >
                <span style={{ textAlign: 'left' }}>{row.side}</span>
                <span style={{ textAlign: 'left' }}>{row.symbol}</span>
                <span>{row.quantity}</span>
                <span>{row.filled_price == null ? '—' : number.format(row.filled_price)}</span>
                <span>{row.charges == null ? '—' : number.format(row.charges)}</span>
                <span>{row.status}</span>
                <span>{new Date(row.placed_at).toLocaleString('en-GB', { hour12: false })}</span>
              </div>
            ))}
          </div>
        )}
      </Plate>
    </div>
  )
}
