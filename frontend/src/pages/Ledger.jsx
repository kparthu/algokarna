import { useCallback, useEffect, useState } from 'react'
import { Navigate, useSearchParams } from 'react-router-dom'
import { api } from '../api'
import { useAgentStream } from '../agentStream'
import { errorText } from '../errors'
import { GhostButton, PageHead, Plate, Readout, StatusTag } from '../ui'

const VIEWS = ['deposit-entry', 'withdraw-entry', 'report']
const money = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

function localDate() {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function displayDate(value) {
  if (!value) return '—'
  const parsed = new Date(`${value}T00:00:00`)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString('en-IN')
}

export default function Ledger() {
  const { status } = useAgentStream()
  const [searchParams] = useSearchParams()
  const requestedView = searchParams.get('view')
  const view = VIEWS.includes(requestedView) ? requestedView : 'deposit-entry'
  const [ledger, setLedger] = useState(null)
  const [amount, setAmount] = useState('')
  const [entryDate, setEntryDate] = useState(localDate)
  const [description, setDescription] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const load = useCallback(async () => {
    if (status?.mode !== 'paper') {
      setLedger(null)
      return
    }
    setLoading(true)
    try {
      setLedger(await api.paperLedger())
      setError(null)
    } catch (cause) {
      setError(errorText(cause, 'Paper ledger could not be loaded.'))
    } finally {
      setLoading(false)
    }
  }, [status?.mode])

  useEffect(() => {
    load()
  }, [load])

  if (status?.mode === 'live') return <Navigate to="/" replace />

  const submit = async (event) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const createEntry = view === 'deposit-entry'
        ? api.paperLedgerDeposit
        : api.paperLedgerWithdrawal
      const next = await createEntry({
        amount: Number(amount),
        entry_date: entryDate,
        description: description.trim() || null,
      })
      setLedger(next)
      setNotice(view === 'deposit-entry' ? 'Paper deposit recorded.' : 'Paper withdrawal recorded.')
      setAmount('')
      setDescription('')
    } catch (cause) {
      setError(errorText(cause, 'Ledger entry could not be saved.'))
    } finally {
      setBusy(false)
    }
  }

  const totals = ledger?.totals
  const rows = ledger?.rows ?? []
  const isDeposit = view === 'deposit-entry'

  return (
    <div className="page-block paper-ledger-page">
      <PageHead
        eyebrow="PAPER ACCOUNT · AT-06"
        title="PAPER CASH LEDGER"
        sub="Record Paper deposits and withdrawals without changing the configured trading capital. Realized P&L comes from closed Paper trades."
        actions={
          <>
            <StatusTag status="pending" text="PAPER ONLY" />
            <GhostButton onClick={load} disabled={loading || busy}>{loading ? 'LOADING' : 'REFRESH'}</GhostButton>
          </>
        }
      />

      {status == null && <p className="notice">Checking current trading mode…</p>}
      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}

      <div className="metric-row ledger-metrics">
        <Readout label="OPENING CAPITAL" value={totals ? money.format(totals.opening_balance) : '—'} />
        <Readout
          label="REALIZED TRADING P&L"
          value={totals ? money.format(totals.trading_pnl) : '—'}
          tone={(totals?.trading_pnl ?? 0) < 0 ? 'neg' : 'pos'}
        />
        <Readout label="DEPOSITS" value={totals ? money.format(totals.deposits) : '—'} tone="pos" />
        <Readout label="WITHDRAWALS" value={totals ? money.format(totals.withdrawals) : '—'} />
        <Readout
          label="LEDGER BALANCE"
          value={totals ? money.format(totals.ledger_balance) : '—'}
          tone={(totals?.ledger_balance ?? 0) < 0 ? 'neg' : 'pos'}
        />
      </div>

      {view === 'report' ? (
        <Plate title="PAPER ACCOUNT ACTIVITY" code={`${rows.length} ENTRIES`}>
          <div className="ledger-report-meta">
            <span>CONFIGURED CAPITAL <b>{ledger ? money.format(ledger.account.configured_capital) : '—'}</b></span>
            <span>FREE PAPER CASH <b>{ledger ? money.format(ledger.account.available_cash) : '—'}</b></span>
            <span>OPEN P&amp;L <b className={(totals?.unrealized_pnl ?? 0) < 0 ? 'neg' : 'pos'}>{totals ? money.format(totals.unrealized_pnl) : '—'}</b></span>
          </div>
          {!ledger ? (
            <p className="plate-note">{loading ? 'Loading Paper ledger…' : 'Ledger data is unavailable. Refresh after the API reconnects.'}</p>
          ) : rows.length === 0 ? (
            <p className="plate-note">
              The API returned an empty ledger. Opening capital should always be listed here; refresh the report, and if it stays empty restart the backend to load the latest ledger data.
            </p>
          ) : (
            <div className="scroll-inner ledger-scroll">
              <div className="data-table ledger-table">
                <div className="data-row data-head">
                  <span>DATE</span>
                  <span>ENTRY</span>
                  <span style={{ textAlign: 'left' }}>DETAIL</span>
                  <span>CREDIT</span>
                  <span>DEBIT</span>
                  <span>BALANCE</span>
                </div>
                {rows.map((row, index) => (
                  <div className="data-row" key={`${row.date}-${row.type}-${index}`}>
                    <span className="mono">{displayDate(row.date)}</span>
                    <span className={`ledger-type ledger-${row.type.toLowerCase()}`}>
                      {row.type === 'TRADING_PNL'
                        ? 'TRADING P&L'
                        : row.type === 'LEGACY_RESERVE'
                          ? 'UNRESOLVED RESERVE'
                          : row.type}
                    </span>
                    <span className="ledger-detail" style={{ textAlign: 'left' }}>{row.description}</span>
                    <span className={row.amount > 0 ? 'pos' : ''}>
                      {row.amount > 0 ? money.format(row.amount) : ''}
                    </span>
                    <span className={row.amount < 0 ? 'neg' : ''}>
                      {row.amount < 0 ? money.format(Math.abs(row.amount)) : ''}
                    </span>
                    <span>{money.format(row.balance)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          <p className="plate-note ledger-note">
            Ledger balance includes opening capital, closed-trade net P&amp;L, deposits, withdrawals, and any conservative reserve for an unresolved legacy position. Open P&amp;L is shown separately until a Paper position closes.
          </p>
        </Plate>
      ) : (
        <Plate title={isDeposit ? 'DEPOSIT ENTRY' : 'WITHDRAW ENTRY'} code="PAPER ACCOUNT">
          <form className="ledger-form" onSubmit={submit}>
            <div className="form-grid">
              <label className="field">
                <span>{isDeposit ? 'DEPOSIT AMOUNT · INR' : 'WITHDRAWAL AMOUNT · INR'}</span>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  placeholder="0.00"
                  required
                />
              </label>
              <label className="field">
                <span>ENTRY DATE</span>
                <input
                  type="date"
                  value={entryDate}
                  max={localDate()}
                  onChange={(event) => setEntryDate(event.target.value)}
                  required
                />
              </label>
              <label className="field wide">
                <span>NOTE · OPTIONAL</span>
                <input
                  type="text"
                  maxLength="240"
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  placeholder={isDeposit ? 'e.g. Additional demo funds' : 'e.g. Paper cash withdrawal'}
                />
              </label>
            </div>
            <div className="form-actions ledger-actions">
              <GhostButton type="submit" disabled={busy || !amount || !entryDate}>
                {busy ? 'SAVING' : isDeposit ? 'RECORD DEPOSIT' : 'RECORD WITHDRAWAL'}
              </GhostButton>
              <span className="muted-note">
                {isDeposit
                  ? `Configured capital stays ${ledger ? money.format(ledger.account.configured_capital) : 'unchanged'}.`
                  : `Free Paper cash: ${ledger ? money.format(ledger.account.available_cash) : '—'}.`}
              </span>
            </div>
          </form>
        </Plate>
      )}
    </div>
  )
}
