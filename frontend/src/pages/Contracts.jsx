import { useCallback, useEffect, useMemo, useState } from 'react'
import { GhostButton, PageHead, Plate, Readout } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'
import './Contracts.css'

const currency = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
})

const timestamp = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Asia/Kolkata',
})

const contractDate = new Intl.DateTimeFormat('en-IN', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  timeZone: 'Asia/Kolkata',
})

function priceText(value) {
  return value == null ? 'NO QUOTE' : currency.format(value)
}

function dateText(value) {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? '—' : contractDate.format(parsed)
}

function timeText(value) {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? '—' : `${timestamp.format(parsed)} IST`
}

function expiryText(value) {
  if (!value) return '—'
  return contractDate.format(new Date(`${value}T00:00:00+05:30`))
}

function priceSource(value) {
  if (value === 'angel_one_quote') return 'BROKER LTP'
  if (value === 'stored_candle_close') return 'LAST 5M CLOSE'
  return 'NO PRICE SOURCE'
}

export default function Contracts() {
  const [report, setReport] = useState(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [expiry, setExpiry] = useState('all')
  const [search, setSearch] = useState('')

  const load = useCallback(async (fetchQuotes = false) => {
    if (fetchQuotes) setRefreshing(true)
    else setLoading(true)
    setError(null)
    setNotice(null)
    try {
      const data = fetchQuotes
        ? await api.refreshMarketContractPrices()
        : await api.marketContractReport()
      setReport(data)
      if (fetchQuotes) {
        setNotice(
          `Retrieved ${data.quote_count ?? 0} broker prices from ${data.quote_requested ?? 0} contracts. Unquoted rows use the latest stored close where available.`,
        )
      }
    } catch (cause) {
      setError(errorText(cause, fetchQuotes
        ? 'Broker prices could not be refreshed.'
        : 'The contract report could not be loaded.'))
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const contracts = report?.contracts ?? []
  const expiries = useMemo(
    () => [...new Set(contracts.map((item) => item.expiry).filter(Boolean))],
    [contracts],
  )
  const visibleContracts = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return contracts.filter((item) => {
      if (expiry !== 'all' && item.expiry !== expiry) return false
      return !needle || `${item.contract} ${item.type} ${item.strike ?? ''}`.toLowerCase().includes(needle)
    })
  }, [contracts, expiry, search])
  const pricedContracts = contracts.filter((item) => item.price != null).length

  return (
    <div className="page-block contract-report">
      <PageHead
        eyebrow="CONTRACT REPORT · CT-05"
        title="NIFTY OPTION CONTRACTS"
        sub="Standalone contract prices across future expiries. Fetch asks Angel One for the latest LTP and falls back to the last stored five-minute close; no prices are invented."
        actions={
          <GhostButton onClick={() => load(true)} disabled={loading || refreshing}>
            {refreshing ? 'FETCHING PRICES' : loading ? 'LOADING' : 'FETCH LATEST PRICES'}
          </GhostButton>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="contract-report-notice">{notice}</p>}

      <div className="metric-row">
        <Readout label="OPTION CONTRACTS" value={report?.count ?? 0} />
        <Readout label="EXPIRIES" value={expiries.length} />
        <Readout label="PRICES AVAILABLE" value={`${pricedContracts} / ${contracts.length}`} />
        <Readout label="LAST BROKER FETCH" value={timeText(report?.quote_refresh_at)} />
      </div>

      <Plate title="CONTRACT MASTER" code={`${visibleContracts.length} SHOWN`}>
        <div className="contract-controls">
          <label>
            <span>EXPIRY</span>
            <select value={expiry} onChange={(event) => setExpiry(event.target.value)}>
              <option value="all">ALL EXPIRIES</option>
              {expiries.map((item) => <option key={item} value={item}>{expiryText(item)}</option>)}
            </select>
          </label>
          <label>
            <span>CONTRACT</span>
            <input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search contract or type"
            />
          </label>
          <p>
            Start date is when K.A.R.N.A. began tracking the contract, not its original exchange listing date.
          </p>
        </div>

        {loading && !report ? (
          <p className="plate-note">Loading the synced NIFTY contract master…</p>
        ) : visibleContracts.length === 0 ? (
          <p className="plate-note">
            {contracts.length
              ? 'No contracts match these filters.'
              : report
                ? 'No future-expiry contracts are stored. Sync the contract master from Market Surveillance first.'
                : 'No contract report data is available from the API.'}
          </p>
        ) : (
          <div className="contract-table-scroll">
            <div className="contract-table">
              <div className="contract-row contract-head">
                <span>CONTRACT</span>
                <span>TYPE</span>
                <span>PRICE</span>
                <span>START DATE</span>
                <span>EXPIRY</span>
              </div>
              {visibleContracts.map((item) => (
                <div className="contract-row" key={item.instrument_token}>
                  <span className="contract-symbol">{item.contract}</span>
                  <span className={`contract-type ${item.type === 'CE' ? 'call' : 'put'}`}>{item.type}</span>
                  <span className="contract-price">
                    <strong className={item.price == null ? 'contract-no-price' : ''}>
                      {priceText(item.price)}
                    </strong>
                    <small>{item.price == null ? 'FETCH LATEST PRICES' : `${priceSource(item.price_source)} · ${timeText(item.price_as_of)}`}</small>
                  </span>
                  <span>{dateText(item.start_date)}</span>
                  <span>{expiryText(item.expiry)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </Plate>
    </div>
  )
}
