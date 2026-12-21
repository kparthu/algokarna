import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag, statusText } from '../ui'
import { api } from '../api'

const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })
const compact = new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 2 })

const FEED_TAG = {
  live: 'online',
  delayed: 'degraded',
  stale: 'degraded',
  connecting: 'connecting',
  closed: 'closed',
  disconnected: 'disconnected',
}

const INTERVALS = [
  { value: 'ONE_MINUTE', label: '1m' },
  { value: 'FIVE_MINUTE', label: '5m' },
  { value: 'FIFTEEN_MINUTE', label: '15m' },
  { value: 'THIRTY_MINUTE', label: '30m' },
  { value: 'ONE_HOUR', label: '1h' },
  { value: 'ONE_DAY', label: '1D' },
]

function candleFetchDays(interval) {
  if (interval === 'ONE_DAY') return 60
  if (interval === 'ONE_HOUR') return 30
  return 5
}

function fmt(value, formatter = number) {
  return value == null ? '—' : formatter.format(value)
}

function fmtTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('en-GB', { hour12: false })
}

function fmtOi(value) {
  return value == null ? '—' : compact.format(value)
}

export default function Market() {
  const [overview, setOverview] = useState(null)
  const [chain, setChain] = useState(null)
  const [candles, setCandles] = useState(null)
  const [interval, setInterval] = useState('ONE_MINUTE')
  const [expiry, setExpiry] = useState('')
  const [optionContracts, setOptionContracts] = useState([])
  const [optionToken, setOptionToken] = useState('')
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState(null)
  const [error, setError] = useState(null)
  const alive = useRef(true)

  const loadOverview = useCallback(async () => {
    try {
      const data = await api.marketStatus()
      if (!alive.current) return
      setOverview(data)
      setError(null)
      setExpiry((current) => current || data.expiries?.[0]?.expiry || '')
    } catch (cause) {
      if (!alive.current) return
      setError(cause.message || 'Market telemetry could not be loaded.')
    }
  }, [])

  const loadChain = useCallback(async (targetExpiry) => {
    try {
      const data = await api.marketChain(targetExpiry || undefined)
      if (!alive.current) return
      setChain(data)
    } catch (cause) {
      if (!alive.current) return
      setError(cause.message || 'Option chain could not be loaded.')
    }
  }, [])

  const loadCandles = useCallback(async (targetInterval) => {
    try {
      const data = await api.marketCandles(targetInterval)
      if (!alive.current) return
      setCandles(data)
    } catch (cause) {
      if (!alive.current) return
      setError(cause.message || 'Stored candles could not be loaded.')
    }
  }, [])

  useEffect(() => {
    alive.current = true
    loadOverview()
    loadCandles('ONE_MINUTE')
    const timer = window.setInterval(loadOverview, 5000)
    return () => {
      alive.current = false
      window.clearInterval(timer)
    }
  }, [loadOverview, loadCandles])

  // Show whatever chain is stored as soon as an expiry is known.
  useEffect(() => {
    if (expiry) loadChain(expiry)
  }, [expiry, loadChain])

  useEffect(() => {
    let active = true
    if (!expiry) {
      setOptionContracts([])
      setOptionToken('')
      return () => { active = false }
    }
    api.marketContracts(expiry)
      .then((data) => {
        if (!active) return
        const items = data.contracts ?? []
        setOptionContracts(items)
        setOptionToken((current) =>
          items.some((item) => String(item.instrument_token) === current)
            ? current
            : String(items[0]?.instrument_token ?? ''),
        )
      })
      .catch((cause) => {
        if (active) setError(cause.message || 'NIFTY option contracts could not be loaded.')
      })
    return () => { active = false }
  }, [expiry])

  const run = async (label, action, success) => {
    setBusy(label)
    setNotice(null)
    setError(null)
    try {
      const result = await action()
      setNotice(success(result))
      await loadOverview()
      return result
    } catch (cause) {
      setError(cause.message || 'The action failed.')
      return null
    } finally {
      setBusy('')
    }
  }

  const handleSync = () =>
    run(
      'sync',
      () => api.marketSyncInstruments(),
      (result) =>
        `Contract master synced: ${result.contracts} NIFTY contracts, ${result.options} options, ${result.expiries} expiries.`,
    )

  const handleCapture = () =>
    run(
      'capture',
      () => api.marketCaptureChain(expiry || undefined),
      (result) =>
        `Captured ${result.rows?.length ?? 0} strikes for ${result.expiry}${result.pcr != null ? ` · PCR ${result.pcr}` : ''}.`,
    ).then((result) => {
      if (result) setChain(result)
    })

  const handleFetchCandles = () =>
    run(
      'candles',
      () => api.marketFetchCandles(interval, candleFetchDays(interval)),
      (result) => `${result.count} stored ${result.interval} candles for NIFTY spot.`,
    ).then((result) => {
      if (result) setCandles(result)
    })

  const handleFetchOptionCandles = () =>
    run(
      'option-candles',
      () => api.marketFetchCandles(interval, candleFetchDays(interval), optionToken),
      (result) => `${result.stored_this_fetch ?? result.count} new ${result.interval} candles saved for ${result.symbol}.`,
    )

  const handleFeed = () =>
    run(
      overview?.feed?.running ? 'stop' : 'start',
      () => (overview?.feed?.running ? api.marketStopFeed() : api.marketStartFeed()),
      (result) => `Feed ${result.running ? 'started' : 'stopped'}: ${result.state.replace(/_/g, ' ')}.`,
    )

  const handleExpiry = (value) => {
    setExpiry(value)
  }

  const handleInterval = (value) => {
    setInterval(value)
    loadCandles(value)
  }

  const feed = overview?.feed
  const instruments = overview?.instruments
  const collection = overview?.collection
  const collector = collection?.collector
  const rows = chain?.rows ?? []
  const spot = feed?.last_price ?? chain?.spot ?? null
  const candlesList = candles?.candles ?? []
  const lastCandle = candlesList[candlesList.length - 1]
  const chainPcr = chain?.pcr ?? overview?.last_chain?.pcr ?? null

  const atm = useMemo(() => chain?.atm_strike ?? null, [chain])

  return (
    <div className="page-block market">
      <PageHead
        eyebrow="MARKET SURVEILLANCE · MS-02"
        title="MARKET SURVEILLANCE"
        sub="NIFTY spot, option chain and stored candles from Angel One. Quote values are only shown when the broker returned them; the feed reports how old its newest tick is."
        actions={
          <>
            <StatusTag status={FEED_TAG[feed?.state] ?? 'disconnected'} text={statusText(feed?.state?.replace(/_/g, ' ').toUpperCase() ?? 'PROBING')} />
            <GhostButton onClick={handleSync} disabled={busy === 'sync'}>
              {busy === 'sync' ? 'SYNCING' : 'SYNC INSTRUMENTS'}
            </GhostButton>
            <GhostButton onClick={handleFeed} disabled={busy === 'start' || busy === 'stop'}>
              {overview?.feed?.running ? 'STOP FEED' : 'START FEED'}
            </GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="inline-note">{notice}</p>}

      <div className="market-strip">
        <Plate title="NIFTY 50" code="SPOT" className="market-quote">
          <div className="market-price">
            <strong>{spot == null ? '—' : number.format(spot)}</strong>
            <span className="mono">{spot == null ? 'NO VERIFIED QUOTE' : 'STREAM LTP'}</span>
          </div>
          <p className="plate-note">{feed?.reason ?? 'Reading feed state…'}</p>
          <Matrix
            rows={[
              ['Last tick', fmtTime(feed?.last_tick_at)],
              ['Ticks received', fmt(feed?.ticks, number)],
              ['Subscribed tokens', fmt(feed?.tokens, number)],
              ['Market session', feed?.market_open ? 'OPEN' : 'CLOSED', feed?.market_open ? '' : 'warn'],
            ]}
          />
        </Plate>

        <Plate title="CONTRACT MASTER" code="NIFTY · NFO" className="market-quote">
          <div className="market-metric-row">
            <Readout label="CONTRACTS" value={fmt(instruments?.total, number)} />
            <Readout label="OPTIONS" value={fmt(instruments?.options, number)} />
            <Readout label="FAILED" value={fmt(instruments ? instruments.total - instruments.active : null, number)} />
          </div>
          <Matrix
            rows={[
              ['Last sync', fmtTime(instruments?.synced_at)],
              ['Nearest expiry', overview?.expiries?.[0]?.expiry ?? '—'],
              ['Expiries stored', fmt(overview?.expiries?.length, number)],
              ['Source', 'PUBLIC CONTRACT MASTER'],
            ]}
          />
          <p className="plate-note">
            {instruments?.total
              ? 'Synced from the public Angel One contract master; no session needed.'
              : 'Nothing stored yet. Sync the contract master to populate strikes and expiries.'}
          </p>
        </Plate>

        <Plate
          title="AUTOMATIC COLLECTION"
          code={collector?.running ? 'RUNNING' : 'STOPPED'}
          className="market-quote"
        >
          <Matrix
            rows={[
              ['Last collector cycle', fmtTime(collector?.last_cycle_at)],
              ['Last candle collection', fmtTime(collector?.last_success_at)],
              ['Last option-chain capture', fmtTime(collector?.option_chain_last_success_at)],
              ['Last Greeks capture', fmtTime(collector?.greeks_last_success_at)],
              ['Angel One API', collector?.smartapi?.status ?? 'UNKNOWN'],
              ['Requests / minute', fmt(collector?.requests_per_minute, number)],
              ['Rate-limit errors', fmt(collector?.rate_limit_errors, number)],
              ['Last API success', fmtTime(Object.values(collector?.smartapi?.endpoints ?? {})
                .map((item) => item.last_success_at).filter(Boolean).sort().at(-1))],
              ['Next retry', fmtTime(Object.values(collector?.smartapi?.endpoints ?? {})
                .map((item) => item.next_retry_at).filter(Boolean).sort()[0])],
              ['Scanned CE / PE contracts', fmt(collection?.scanned_contracts, number)],
              [
                'Saved candles / indicators / chains',
                collection?.saved_snapshots
                  ? `${fmt(collection.saved_snapshots.candles, number)} / ${fmt(collection.saved_snapshots.indicators, number)} / ${fmt(collection.saved_snapshots.option_chains, number)}`
                  : '—',
              ],
              ['Recorded decisions', fmt(collection?.recorded_decisions, number)],
              ['Paper entries / open positions', `${fmt(collection?.paper_entries, number)} / ${fmt(collection?.open_paper_positions, number)}`],
              ['Paper journal records', fmt(collection?.paper_trade_records, number)],
              ['Session scheduler last tick', fmtTime(collection?.scheduler?.last_tick_at)],
            ]}
          />
          {(collector?.last_error || collector?.option_chain_last_error || collector?.greeks_last_error) && (
            <p className="plate-note">
              Collection errors: {[collector.last_error, collector.option_chain_last_error, collector.greeks_last_error]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </Plate>
      </div>

      <Plate
        title="OPTION CHAIN"
        code={chain?.expiry ?? 'NO SNAPSHOT'}
        right={
          <>
            <select
              className="market-select"
              value={expiry}
              onChange={(event) => handleExpiry(event.target.value)}
              aria-label="Expiry"
            >
              <option value="">{overview?.expiries?.length ? 'SELECT EXPIRY' : 'NO EXPIRIES'}</option>
              {(overview?.expiries ?? []).map((item) => (
                <option key={item.expiry} value={item.expiry}>
                  {item.expiry} · {item.contracts}
                </option>
              ))}
            </select>
            <GhostButton onClick={handleCapture} disabled={busy === 'capture' || !expiry}>
              {busy === 'capture' ? 'CAPTURING' : 'CAPTURE LIVE CHAIN'}
            </GhostButton>
          </>
        }
      >
        {rows.length === 0 ? (
          <div className="market-empty">
            <p>
              No option-chain snapshot has been captured.
              {overview?.broker?.state === 'connected'
                ? ' Capture a live chain to store genuine premiums and open interest.'
                : ' Connect the Angel One broker in Settings first — quotes require a verified session.'}
            </p>
            <span className="mono">ATM IV IS LEFT BLANK BECAUSE SMARTAPI QUOTES DO NOT CARRY IT</span>
          </div>
        ) : (
          <>
            <div className="market-chain-meta">
              <Readout label="SPOT" value={fmt(chain?.spot ?? spot)} />
              <Readout label="ATM" value={fmt(atm)} />
              <Readout label="PCR (OI)" value={chainPcr == null ? '—' : number.format(chainPcr)} tone={chainPcr > 1.2 ? 'pos' : chainPcr < 0.8 ? 'neg' : ''} />
              <Readout label="CE OI" value={fmtOi(chain?.total_ce_oi)} />
              <Readout label="PE OI" value={fmtOi(chain?.total_pe_oi)} />
              <Readout label="CAPTURED" value={fmtTime(chain?.captured_at)} />
            </div>
            <div className="chain-table" role="table" aria-label="NIFTY option chain">
              <div className="chain-row chain-head" role="row">
                <span>PE OI</span>
                <span>PE LTP</span>
                <span className="chain-strike">STRIKE</span>
                <span>CE LTP</span>
                <span>CE OI</span>
              </div>
              {rows.map((row) => (
                <div
                  key={row.strike}
                  role="row"
                  className={`chain-row ${atm != null && row.strike === atm ? 'atm' : ''}`}
                >
                  <span>{fmtOi(row.pe_oi)}</span>
                  <span className="neg">{row.pe_ltp == null ? '—' : number.format(row.pe_ltp)}</span>
                  <span className="chain-strike">{number.format(row.strike)}</span>
                  <span className="pos">{row.ce_ltp == null ? '—' : number.format(row.ce_ltp)}</span>
                  <span>{fmtOi(row.ce_oi)}</span>
                </div>
              ))}
            </div>
            <p className="plate-note">
              Source: Angel One quote API. Capture time {fmtTime(chain?.captured_at)}. PCR is put open
              interest divided by call open interest across these strikes.
            </p>
          </>
        )}
      </Plate>

      <div className="market-strip">
        <Plate
          title="STORED CANDLES"
          code={candles?.interval ?? interval}
          right={
            <>
              <div className="market-tabs" role="group" aria-label="Candle interval">
                {INTERVALS.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    className={`market-tab ${interval === item.value ? 'active' : ''}`}
                    onClick={() => handleInterval(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <GhostButton onClick={handleFetchCandles} disabled={busy === 'candles'}>
                {busy === 'candles' ? 'FETCHING' : `FETCH ${candleFetchDays(interval)}D`}
              </GhostButton>
            </>
          }
        >
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
            <select
              className="market-select"
              value={optionToken}
              onChange={(event) => setOptionToken(event.target.value)}
              aria-label="NIFTY option contract for premium candle capture"
              disabled={!optionContracts.length}
            >
              <option value="">{optionContracts.length ? 'SELECT OPTION CONTRACT' : 'SELECT AN EXPIRY ABOVE'}</option>
              {optionContracts.map((item) => (
                <option key={item.instrument_token} value={item.instrument_token}>
                  {item.symbol} · {item.lot_size ?? '—'} LOT
                </option>
              ))}
            </select>
            <GhostButton
              onClick={handleFetchOptionCandles}
              disabled={busy === 'option-candles' || !optionToken}
            >
              {busy === 'option-candles' ? 'FETCHING PREMIUM' : `FETCH OPTION ${candleFetchDays(interval)}D`}
            </GhostButton>
            <span className="muted-note">Genuine option OHLC; no synthetic premium bars.</span>
          </div>
          {candlesList.length === 0 ? (
            <p className="plate-note">
              No candles stored for this interval. Fetching them requires a verified Angel One session
              and writes genuine OHLCV rows to PostgreSQL — nothing is generated locally.
            </p>
          ) : (
            <>
              <div className="market-metric-row">
                <Readout label="BARS" value={fmt(candlesList.length, number)} />
                <Readout label="LAST CLOSE" value={fmt(lastCandle?.close)} />
                <Readout label="LAST BAR" value={fmtTime(lastCandle?.ts)} />
              </div>
              <div className="candle-list">
                {candlesList.slice(-6).reverse().map((candle) => (
                  <div className="candle-row" key={candle.ts}>
                    <span className="mono">{fmtTime(candle.ts)}</span>
                    <span>O {number.format(candle.open)}</span>
                    <span>H {number.format(candle.high)}</span>
                    <span>L {number.format(candle.low)}</span>
                    <span className={candle.close >= candle.open ? 'pos' : 'neg'}>C {number.format(candle.close)}</span>
                  </div>
                ))}
              </div>
            </>
          )}
          <p className="plate-note">
            Option premium history is required for contract-priced backtests. Historical bid/ask, IV and Greeks are not provided by these OHLC candles.
          </p>
        </Plate>

        <Plate title="LAST RECORDED TICK" code="LIVE_TICKS">
          {overview?.last_tick ? (
            <Matrix
              rows={[
                ['Token', String(overview.last_tick.instrument_token)],
                ['Price', number.format(overview.last_tick.ltp)],
                ['Received', fmtTime(overview.last_tick.ts)],
                ['Age', feed?.last_tick_at ? feed.reason.replace(/\.$/, '') : '—'],
              ]}
            />
          ) : (
            <p className="plate-note">
              No tick has ever been persisted. Start the feed during a live session; every stored tick
              is written by the streaming socket, not simulated.
            </p>
          )}
          <p className="plate-note">
            Feed state is derived from the age of the newest tick: LIVE ≤ 10s, DELAYED ≤ 60s, then OUTDATED.
          </p>
        </Plate>
      </div>
    </div>
  )
}
