import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })
const TIMEFRAMES = ['1m', '5m', '15m', '30m', '1h', '1D']
const MARKET_INTERVALS = {
  '1m': 'ONE_MINUTE',
  '5m': 'FIVE_MINUTE',
  '15m': 'FIFTEEN_MINUTE',
  '30m': 'THIRTY_MINUTE',
  '1h': 'ONE_HOUR',
  '1D': 'ONE_DAY',
}
const VIEWS = ['backtest-overview', 'configuration', 'strategy-results', 'equity-curve', 'trade-analysis', 'trailing-comparison']

function todayISO(offsetDays = 0) {
  const date = new Date()
  date.setDate(date.getDate() + offsetDays)
  return date.toISOString().slice(0, 10)
}

export default function Backtest() {
  const [strategies, setStrategies] = useState([])
  const [runs, setRuns] = useState([])
  const [optionContracts, setOptionContracts] = useState([])
  const [priceSource, setPriceSource] = useState('spot_proxy')
  const [optionToken, setOptionToken] = useState('')
  const [savedLimits, setSavedLimits] = useState(null)
  const [datasetMode, setDatasetMode] = useState('single')
  const [readinessRefresh, setReadinessRefresh] = useState(0)
  const [form, setForm] = useState({
    strategy_id: '',
    timeframe: '5m',
    start: todayISO(-30),
    end: todayISO(),
    capital: '',
    stop_loss_pct: '',
    target_pct: '',
    trail_activation_pct: '',
  })
  const [result, setResult] = useState(null)
  const [comparison, setComparison] = useState(null)
  const [readiness, setReadiness] = useState(null)
  const [busy, setBusy] = useState(false)
  const [comparisonBusy, setComparisonBusy] = useState(false)
  const [error, setError] = useState(null)
  const [searchParams] = useSearchParams()
  const requested = searchParams.get('view')
  const view = VIEWS.includes(requested) ? requested : 'backtest-overview'

  const load = useCallback(async () => {
    try {
      const [strategyData, runData, limits] = await Promise.all([
        api.strategies(),
        api.backtestRuns(),
        api.riskLimits().catch(() => null),
      ])
      setStrategies(strategyData.strategies ?? [])
      setRuns(runData.runs ?? [])
      setSavedLimits(limits)
      const pick = (key) => limits?.[key] ?? ''
      setForm((current) => ({
        ...current,
        strategy_id: current.strategy_id || String(strategyData.strategies?.[0]?.id ?? ''),
        capital: current.capital === '' && Number(limits?.capital) > 0 ? pick('capital') : current.capital,
        stop_loss_pct: current.stop_loss_pct === '' ? pick('stop_loss_pct') : current.stop_loss_pct,
        target_pct: current.target_pct === '' ? pick('target_pct') : current.target_pct,
        trail_activation_pct: current.trail_activation_pct === '' ? pick('trail_activation_pct') : current.trail_activation_pct,
      }))
      setError(null)
    } catch (cause) {
      setError(errorText(cause, 'Backtest data could not be loaded.'))
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const loadOptionContracts = useCallback(async () => {
    try {
      const data = await api.marketCandleContracts(MARKET_INTERVALS[form.timeframe])
      const contracts = data.contracts ?? []
      setOptionContracts(contracts)
      setOptionToken((current) =>
        contracts.some((contract) => String(contract.instrument_token) === current)
          ? current
          : String(contracts[0]?.instrument_token ?? ''),
      )
    } catch (cause) {
      setError(errorText(cause, 'Stored option candle coverage could not be loaded.'))
    }
  }, [form.timeframe])

  useEffect(() => {
    loadOptionContracts()
  }, [loadOptionContracts])

  useEffect(() => {
    if (!optionToken) {
      setReadiness(null)
      return undefined
    }
    let alive = true
    // Clear first so the status plate never shows counts from the previous
    // contract, timeframe or dataset mode while the new request is pending.
    setReadiness(null)
    api.trailingReadiness(form.timeframe, optionToken, datasetMode)
      .then((data) => { if (alive) setReadiness(data) })
      .catch(() => { if (alive) setReadiness(null) })
    return () => { alive = false }
  }, [optionToken, form.timeframe, datasetMode, readinessRefresh])

  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      const payload = {
        strategy_id: Number(form.strategy_id),
        timeframe: form.timeframe,
        start: form.start,
        end: form.end,
      }
      if (form.capital !== '' && Number(form.capital) > 0) payload.capital = Number(form.capital)
      if (form.stop_loss_pct !== '') payload.stop_loss_pct = Number(form.stop_loss_pct)
      if (form.target_pct !== '') payload.target_pct = Number(form.target_pct)
      if (priceSource === 'option_premium') {
        if (!optionToken) throw new Error('Capture option premium candles in Market Surveillance first.')
        payload.execution_instrument_token = Number(optionToken)
      }
      setResult(await api.runBacktest(payload))
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const runComparison = async () => {
    setComparisonBusy(true)
    setError(null)
    try {
      if (!optionToken) throw new Error('Store option premium candles first; the comparison needs stored option candles.')
      const payload = {
        strategy_id: Number(form.strategy_id),
        timeframe: form.timeframe,
        execution_instrument_token: Number(optionToken),
        dataset_mode: datasetMode,
      }
      if (form.capital !== '' && Number(form.capital) > 0) payload.capital = Number(form.capital)
      if (form.stop_loss_pct !== '') payload.stop_loss_pct = Number(form.stop_loss_pct)
      if (form.target_pct !== '') payload.target_pct = Number(form.target_pct)
      if (form.trail_activation_pct !== '') payload.trail_activation_pct = Number(form.trail_activation_pct)
      setComparison(await api.runTrailingComparison(payload))
      // Refresh through the readiness effect so it always reads the contract,
      // timeframe and dataset mode currently shown in the form. The saved run
      // is committed before the response, so the effect sees the new sample.
      setReadinessRefresh((count) => count + 1)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setComparisonBusy(false)
    }
  }

  const metrics = result?.metrics
  const curve = result?.equity_curve ?? []
  const maxAbs = Math.max(1, ...curve.map((point) => Math.abs(point.cumulative_net_pnl)))
  const lastRun = runs[0]

  const runHistory = (
    <Plate title="RUN HISTORY" code={`${runs.length} RUNS`}>
      {runs.length === 0 ? (
        <p className="plate-note">No backtests have been run yet.</p>
      ) : (
        <div className="data-table">
          <div className="data-row data-head" style={{ gridTemplateColumns: '1.5fr .5fr .6fr .7fr .8fr 1fr' }}>
            <span style={{ textAlign: 'left' }}>STRATEGY</span>
            <span>TF</span>
            <span>TRADES</span>
            <span>WIN%</span>
            <span>NET</span>
            <span>RUN AT</span>
          </div>
          {runs.map((row) => (
            <div className="data-row" key={row.id} style={{ gridTemplateColumns: '1.5fr .5fr .6fr .7fr .8fr 1fr' }}>
              <span style={{ textAlign: 'left' }}>{row.strategy}</span>
              <span>{row.timeframe}</span>
              <span>{row.metrics?.trades ?? '—'}</span>
              <span>
                {row.metrics?.win_rate == null ? '—' : `${(row.metrics.win_rate * 100).toFixed(1)}%`}
              </span>
              <span className={(row.metrics?.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>
                {row.metrics?.net_pnl == null ? '—' : number.format(row.metrics.net_pnl)}
              </span>
              <span>{new Date(row.created_at).toLocaleString('en-GB', { hour12: false })}</span>
            </div>
          ))}
        </div>
      )}
    </Plate>
  )

  const resultSummary = result ? (
    <Plate title="RESULT" code={`${result.strategy.name.toUpperCase()} · ${result.timeframe}`}>
      <div className="metric-row">
        <Readout label="TRADES" value={metrics.trades} />
        <Readout label="WIN RATE" value={metrics.win_rate == null ? '—' : `${(metrics.win_rate * 100).toFixed(1)}%`} />
        <Readout
          label="NET P&L"
          value={number.format(metrics.net_pnl)}
          tone={metrics.net_pnl < 0 ? 'neg' : 'pos'}
        />
        <Readout label="CHARGES" value={number.format(metrics.charges)} />
        <Readout
          label="PROFIT FACTOR"
          value={metrics.profit_factor == null ? '—' : metrics.profit_factor.toFixed(2)}
        />
        <Readout label="MAX DD" value={number.format(metrics.max_drawdown)} />
        <Readout label="RETURN" value={metrics.return_pct == null ? '—' : `${metrics.return_pct}%`} />
      </div>
      <p className="muted-note">
        {result.candles} candles · {result.start} → {result.end} · {result.instrument}. {result.note}
      </p>
    </Plate>
  ) : (
    <Plate title="RESULT" code="NO ACTIVE RUN">
      <p className="plate-note">
        No backtest has been run in this session. Open Configuration, choose a strategy and run it to produce results.
      </p>
    </Plate>
  )

  const curvePlate = (
    <Plate title="EQUITY CURVE" code="BY TRADE">
      {curve.length === 0 ? (
        <p className="plate-note">No trades were produced by these conditions in this window.</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          {curve.map((point, index) => (
            <div key={index} style={{ display: 'grid', gridTemplateColumns: '1fr 70px', gap: 8, alignItems: 'center' }}>
              <div className="bar">
                <span
                  style={{
                    width: `${(Math.abs(point.cumulative_net_pnl) / maxAbs) * 100}%`,
                    background: point.cumulative_net_pnl < 0 ? 'var(--red)' : 'var(--green)',
                  }}
                />
              </div>
              <span style={{ fontSize: 8.5, textAlign: 'right' }}>{number.format(point.cumulative_net_pnl)}</span>
            </div>
          ))}
        </div>
      )}
    </Plate>
  )

  const tradePlate = (
    <Plate title="TRADE LIST" code={`${(result?.trades ?? []).length} TRADES`}>
      {(result?.trades ?? []).length === 0 ? (
        <p className="plate-note">No trades in this run.</p>
      ) : (
        <div className="data-table">
          <div className="data-row data-head" style={{ gridTemplateColumns: '1fr .6fr .7fr .7fr .7fr .9fr' }}>
            <span style={{ textAlign: 'left' }}>ENTRY</span>
            <span>QTY</span>
            <span>IN</span>
            <span>OUT</span>
            <span>NET</span>
            <span>EXIT</span>
          </div>
          {result.trades.slice(-40).map((trade, index) => (
            <div
              className={`data-row ${trade.net_pnl >= 0 ? 'positive' : 'negative'}`}
              key={index}
              style={{ gridTemplateColumns: '1fr .6fr .7fr .7fr .7fr .9fr' }}
            >
              <span style={{ textAlign: 'left' }}>
                {new Date(trade.entry_ts).toLocaleDateString('en-GB')}
              </span>
              <span>{trade.quantity}</span>
              <span>{number.format(trade.entry_price)}</span>
              <span>{number.format(trade.exit_price)}</span>
              <span className={trade.net_pnl < 0 ? 'neg' : 'pos'}>{number.format(trade.net_pnl)}</span>
              <span>{trade.exit_reason?.replace('_', ' ').toUpperCase()}</span>
            </div>
          ))}
        </div>
      )}
    </Plate>
  )

  return (
    <div className="page-block">
      <PageHead
        eyebrow="BACKTESTING CENTRE · BT-09"
        title="BACKTESTING"
        sub={priceSource === 'option_premium'
          ? 'NIFTY spot conditions select entries; stored contract premium OHLC prices the simulated fills. Spreads, historical IV and Greeks are not available in these bars.'
          : 'Simulates a strategy against stored NIFTY spot candles with estimated charges and slippage. This is a directional proxy; option premium P&L is not modelled.'}
        actions={
          <>
            <StatusTag status="pending" text="RESEARCH" />
            <GhostButton onClick={load}>REFRESH</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}

      {readiness && (
        <Plate
          title="BACKTEST STATUS · TRAILING COMPARISON"
          code={readiness.sample_valid ? 'EVALUATED POSSIBLE' : 'REJECTED_SMALL_SAMPLE RISK'}
        >
          <Matrix
            rows={[
              [
                'Sample verdict target',
                readiness.sample_valid
                  ? 'Minimum sample met: next comparison can return EVALUATED.'
                  : `Returns REJECTED_SMALL_SAMPLE until ${readiness.needed?.total_trades ?? 15} more total trade(s) and ${readiness.needed?.out_of_sample_trades ?? 5} more out-of-sample trade(s) exist.`,
                readiness.sample_valid ? 'pos' : 'warn',
              ],
              [
                'Stored option days',
                `${readiness.stored?.trading_days ?? 0} / ${readiness.requirements?.archive_target_trading_days ?? 20} days stored · ${readiness.needed?.trading_days ?? 0} more trading day(s) needed`,
                (readiness.needed?.trading_days ?? 0) > 0 ? 'warn' : 'pos',
              ],
              [
                'Candles',
                `${readiness.stored?.candles ?? 0} stored · ${readiness.needed?.candles ?? 0} more candle(s) needed`,
                (readiness.needed?.candles ?? 0) > 0 ? 'warn' : 'pos',
              ],
              [
                'Total trades',
                `${readiness.latest_sample?.combined_trades ?? 0} / ${readiness.requirements?.minimum_total_trades ?? 15} · ${readiness.needed?.total_trades ?? 15} more trade(s) needed`,
                (readiness.needed?.total_trades ?? 15) > 0 ? 'warn' : 'pos',
              ],
              [
                'Out-of-sample trades',
                `${readiness.latest_sample?.out_of_sample_trades ?? 0} / ${readiness.requirements?.minimum_out_of_sample_trades ?? 5} · ${readiness.needed?.out_of_sample_trades ?? 5} more trade(s) needed`,
                (readiness.needed?.out_of_sample_trades ?? 5) > 0 ? 'warn' : 'pos',
              ],
              [
                readiness.dataset_mode === 'multi_expiry' ? 'Joined expiries' : 'Contract',
                readiness.dataset_mode === 'multi_expiry'
                  ? `${readiness.symbol} · ${readiness.timeframe} · expiries ${readiness.expiries?.join(', ') || '—'} · estimated target date ${readiness.estimated_target_date}`
                  : `${readiness.symbol} · ${readiness.timeframe} · expires ${readiness.contract_expiry ?? '—'} · estimated target date ${readiness.estimated_target_date}${readiness.expires_before_target ? ' · EXPIRES BEFORE TARGET' : ''}`,
                readiness.expires_before_target ? 'bad' : '',
              ],
            ]}
          />
          <p className="muted-note">{readiness.message}</p>
        </Plate>
      )}

      {view === 'backtest-overview' && (
        <div className="tab-panel">
          <div className="metric-row">
            <Readout label="STRATEGIES" value={strategies.length} />
            <Readout label="STORED RUNS" value={runs.length} />
            <Readout label="LAST RUN" value={lastRun ? `${lastRun.strategy} · ${lastRun.timeframe}` : '—'} />
            <Readout
              label="LAST NET"
              value={lastRun?.metrics?.net_pnl == null ? '—' : number.format(lastRun.metrics.net_pnl)}
              tone={(lastRun?.metrics?.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}
            />
            <Readout label="SESSION RESULT" value={result ? 'READY' : 'NONE'} tone={result ? 'pos' : 'warn'} />
          </div>
          {runHistory}
        </div>
      )}

      {view === 'configuration' && (
        <div className="tab-panel">
          <Plate title="RUN CONFIGURATION" code="HISTORICAL">
            <div className="form-grid">
              <label className="field">
                <span>PRICE SOURCE</span>
                <select value={priceSource} onChange={(event) => setPriceSource(event.target.value)}>
                  <option value="spot_proxy">NIFTY SPOT PROXY</option>
                  <option value="option_premium">RECORDED OPTION PREMIUM</option>
                </select>
              </label>
              {priceSource === 'option_premium' && (
                <label className="field wide">
                  <span>OPTION CONTRACT · {optionContracts.length} SERIES</span>
                  <select
                    value={optionToken}
                    onChange={(event) => setOptionToken(event.target.value)}
                    disabled={!optionContracts.length}
                  >
                    <option value="">{optionContracts.length ? 'SELECT STORED CONTRACT' : 'NO PREMIUM CANDLES STORED FOR THIS TIMEFRAME'}</option>
                    {optionContracts.map((item) => (
                      <option key={item.instrument_token} value={item.instrument_token}>
                        {item.symbol} · {item.expiry ?? '—'} · {item.candles} BARS
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="field wide">
                <span>STRATEGY</span>
                <select
                  value={form.strategy_id}
                  onChange={(event) => setForm({ ...form, strategy_id: event.target.value })}
                >
                  <option value="">{strategies.length ? 'SELECT STRATEGY' : 'NO STRATEGIES — CREATE ONE FIRST'}</option>
                  {strategies.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.conditions} condition(s)
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>TIMEFRAME</span>
                <select
                  value={form.timeframe}
                  onChange={(event) => setForm({ ...form, timeframe: event.target.value })}
                >
                  {TIMEFRAMES.map((item) => (
                    <option key={item} value={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>CAPITAL</span>
                <input
                  type="number"
                  value={form.capital}
                  onChange={(event) => setForm({ ...form, capital: event.target.value })}
                />
              </label>
              <label className="field">
                <span>START</span>
                <input type="date" value={form.start} onChange={(event) => setForm({ ...form, start: event.target.value })} />
              </label>
              <label className="field">
                <span>END</span>
                <input type="date" value={form.end} onChange={(event) => setForm({ ...form, end: event.target.value })} />
              </label>
              <label className="field">
                <span>STOP LOSS %</span>
                <input
                  type="number"
                  step="0.5"
                  value={form.stop_loss_pct}
                  onChange={(event) => setForm({ ...form, stop_loss_pct: event.target.value })}
                />
              </label>
              <label className="field">
                <span>{priceSource === 'option_premium' ? 'TRAIL ACTIVATION %' : 'TARGET %'}</span>
                <input
                  type="number"
                  step="0.5"
                  value={form.target_pct}
                  onChange={(event) => setForm({ ...form, target_pct: event.target.value })}
                />
              </label>
            </div>
            <div className="form-actions">
              <GhostButton onClick={run} disabled={busy || !form.strategy_id || (priceSource === 'option_premium' && !optionToken)}>
                {busy ? 'SIMULATING' : 'RUN BACKTEST'}
              </GhostButton>
              {priceSource === 'option_premium' && (
                <GhostButton onClick={loadOptionContracts} disabled={busy}>
                  REFRESH CONTRACTS
                </GhostButton>
              )}
              <span className="muted-note">
                {priceSource === 'option_premium'
                  ? 'Signals use NIFTY spot; fills use timestamp-aligned option OHLC and lot multiples. Capture the chosen contract and timeframe on Market Surveillance first. No missing candles are interpolated.'
                  : 'Needs at least 50 stored candles for the selected timeframe. Fetch candles on the Market deck.'}
                {' '}Empty fields use the saved paper risk limits (capital {savedLimits ? `₹${savedLimits.capital}` : '—'}, stop {savedLimits?.stop_loss_pct ?? '—'}%, target {savedLimits?.target_pct ?? '—'}%).
              </span>
            </div>
          </Plate>
        </div>
      )}

      {view === 'strategy-results' && (
        <div className="tab-panel">
          {resultSummary}
          {runHistory}
        </div>
      )}

      {view === 'equity-curve' && (
        <div className="tab-panel">
          {result ? curvePlate : (
            <Plate title="EQUITY CURVE" code="NO ACTIVE RUN">
              <p className="plate-note">Run a backtest to plot its cumulative net P&amp;L by trade.</p>
            </Plate>
          )}
        </div>
      )}

      {view === 'trade-analysis' && (
        <div className="tab-panel">
          {result ? tradePlate : (
            <Plate title="TRADE LIST" code="NO ACTIVE RUN">
              <p className="plate-note">Run a backtest to inspect the individual trades it produced.</p>
            </Plate>
          )}
        </div>
      )}

      {view === 'trailing-comparison' && (
        <div className="tab-panel">
          <Plate title="TRAILING-STOP COMPARISON" code="IN-SAMPLE / OUT-OF-SAMPLE">
            <p className="plate-note">
              Runs every trailing-stop configuration on the same stored option premium candles. The first 70% of candles are in-sample and the last 30% are out-of-sample. No configuration is selected automatically. A configuration with too few trades is marked REJECTED_SMALL_SAMPLE.
            </p>
            <div className="form-grid">
              <label className="field wide">
                <span>OPTION CONTRACT · {optionContracts.length} SERIES WITH STORED CANDLES</span>
                <select
                  value={optionToken}
                  onChange={(event) => setOptionToken(event.target.value)}
                  disabled={!optionContracts.length}
                >
                  <option value="">{optionContracts.length ? 'SELECT STORED CONTRACT' : 'NO PREMIUM CANDLES STORED FOR THIS TIMEFRAME'}</option>
                  {optionContracts.map((item) => (
                    <option key={item.instrument_token} value={item.instrument_token}>
                      {item.symbol} · {item.expiry ?? '—'} · {item.candles} BARS
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>DATASET MODE</span>
                <select value={datasetMode} onChange={(event) => setDatasetMode(event.target.value)}>
                  <option value="single">SINGLE CONTRACT</option>
                  <option value="multi_expiry">JOIN WEEKLY EXPIRIES · SIMILAR STRIKE</option>
                </select>
              </label>
              <label className="field">
                <span>TIMEFRAME</span>
                <select value={form.timeframe} onChange={(event) => setForm({ ...form, timeframe: event.target.value })}>
                  {TIMEFRAMES.map((item) => (
                    <option key={item} value={item}>{item}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>STRATEGY</span>
                <select value={form.strategy_id} onChange={(event) => setForm({ ...form, strategy_id: event.target.value })}>
                  <option value="">{strategies.length ? 'SELECT STRATEGY' : 'NO STRATEGIES'}</option>
                  {strategies.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>CAPITAL</span>
                <input type="number" value={form.capital} onChange={(event) => setForm({ ...form, capital: event.target.value })} />
              </label>
              <label className="field">
                <span>STOP LOSS %</span>
                <input type="number" step="0.5" value={form.stop_loss_pct} onChange={(event) => setForm({ ...form, stop_loss_pct: event.target.value })} />
              </label>
              <label className="field">
                <span>TARGET %</span>
                <input type="number" step="0.5" value={form.target_pct} onChange={(event) => setForm({ ...form, target_pct: event.target.value })} />
              </label>
              <label className="field">
                <span>TRAIL ACTIVATION %</span>
                <input type="number" step="0.5" value={form.trail_activation_pct} onChange={(event) => setForm({ ...form, trail_activation_pct: event.target.value })} />
              </label>
            </div>
            <div className="form-actions">
              <GhostButton onClick={runComparison} disabled={comparisonBusy || !optionToken || !form.strategy_id}>
                {comparisonBusy ? 'RUNNING COMPARISON' : 'RUN COMPARISON'}
              </GhostButton>
              <GhostButton onClick={loadOptionContracts} disabled={comparisonBusy}>REFRESH CONTRACTS</GhostButton>
              <span className="muted-note">
                The comparison needs at least 120 stored option candles for the selected timeframe. Stored candles only; missing candles are not filled.
                {' '}Multi-expiry mode uses the selected contract's option type and strike. For each stored weekly expiry it picks the strike nearest to that strike. For each trading day it uses only the front (nearest) expiry with stored candles, so a date is never counted twice.
                {' '}Empty fields use the saved paper risk limits (capital {savedLimits ? `₹${savedLimits.capital}` : '—'}, stop {savedLimits?.stop_loss_pct ?? '—'}%, target {savedLimits?.target_pct ?? '—'}%, activation {savedLimits?.trail_activation_pct ?? '—'}%).
              </span>
            </div>
          </Plate>

          {readiness && (
            <Plate
              title="SAMPLE READINESS"
              code={readiness.sample_valid ? 'SAMPLE VALID' : 'MORE DATA NEEDED'}
            >
              <div className="metric-row">
                <Readout
                  label="STORED TRADING DAYS"
                  value={`${readiness.stored?.trading_days ?? 0} / ${readiness.requirements?.archive_target_trading_days ?? 20}`}
                  tone={(readiness.stored?.trading_days ?? 0) >= (readiness.requirements?.archive_target_trading_days ?? 20) ? 'pos' : 'warn'}
                />
                <Readout label="STORED CANDLES" value={readiness.stored?.candles ?? 0} />
                <Readout label="MORE TRADING DAYS NEEDED" value={readiness.needed?.trading_days ?? 0} tone={(readiness.needed?.trading_days ?? 0) > 0 ? 'warn' : 'pos'} />
                <Readout label="MORE CANDLES NEEDED" value={readiness.needed?.candles ?? 0} tone={(readiness.needed?.candles ?? 0) > 0 ? 'warn' : 'pos'} />
              </div>
              <div className="metric-row">
                <Readout
                  label="TOTAL TRADES (MIN 15)"
                  value={`${readiness.latest_sample?.combined_trades ?? 0} / ${readiness.requirements?.minimum_total_trades ?? 15}`}
                  tone={(readiness.needed?.total_trades ?? 15) > 0 ? 'warn' : 'pos'}
                />
                <Readout
                  label="OUT-OF-SAMPLE TRADES (MIN 5)"
                  value={`${readiness.latest_sample?.out_of_sample_trades ?? 0} / ${readiness.requirements?.minimum_out_of_sample_trades ?? 5}`}
                  tone={(readiness.needed?.out_of_sample_trades ?? 5) > 0 ? 'warn' : 'pos'}
                />
                <Readout label="MORE TOTAL TRADES NEEDED" value={readiness.needed?.total_trades ?? 15} tone={(readiness.needed?.total_trades ?? 15) > 0 ? 'warn' : 'pos'} />
                <Readout label="MORE OOS TRADES NEEDED" value={readiness.needed?.out_of_sample_trades ?? 5} tone={(readiness.needed?.out_of_sample_trades ?? 5) > 0 ? 'warn' : 'pos'} />
              </div>
              <p className="plate-note">{readiness.message}</p>
              <p className="muted-note">
                {readiness.symbol} · {readiness.timeframe} · estimated target date {readiness.estimated_target_date}
                {' · '}caps: {readiness.requirements?.max_trades_per_day} trade(s)/day.
                {readiness.dataset_mode === 'multi_expiry' && readiness.expiries?.length
                  ? ` Joined expiries: ${readiness.expiries.join(', ')}.`
                  : ''}
                {readiness.expires_before_target && readiness.contract_expiry
                  ? ` Contract expiry ${readiness.contract_expiry} is before the target date; this contract cannot supply the full history.`
                  : ''}
              </p>
            </Plate>
          )}

          {comparison && (
            <Plate title="TRAILING COMPARISON RESULTS" code={`${comparison.results?.length ?? 0} CONFIGURATIONS`}>
              <div className="metric-row">
                <Readout label={comparison.dataset_mode === 'multi_expiry' ? 'JOINED DATASET' : 'CONTRACT'} value={comparison.instrument} />
                <Readout label="CANDLES" value={comparison.candles} />
                <Readout label="TIMEFRAME" value={comparison.timeframe} />
                <Readout label="AUTO SELECTION" value="NONE" tone="warn" />
              </div>
              {comparison.dataset_mode === 'multi_expiry' && comparison.dataset && (
                <p className="notice">
                  <b>JOINED WEEKLY EXPIRIES:</b> {comparison.dataset.expiries?.join(', ') || '—'} · {comparison.dataset.trading_days ?? 0} trading day(s). {comparison.dataset.roll_rule}
                </p>
              )}
              <p className="muted-note">
                In-sample ends {new Date(comparison.in_sample_end).toLocaleString('en-GB', { hour12: false })}.
                {' '}Out-of-sample starts {new Date(comparison.out_of_sample_start).toLocaleString('en-GB', { hour12: false })}.
                {' '}Execution: {comparison.execution?.entry_fill}, slippage {comparison.execution?.slippage_pct}%, daily loss cap {comparison.execution?.daily_loss_pct}%, max {comparison.execution?.max_trades_per_day} trade(s)/day.
              </p>
              {comparison.analysis?.identical_results && (
                <p className="notice bad">
                  <b>IDENTICAL RESULTS:</b> {comparison.analysis.explanation}
                </p>
              )}
              {comparison.analysis?.never_reached_before_stop_exit?.length > 0 && (
                <p className="notice bad">
                  <b>TRAIL ACTIVATION NOT REACHED:</b>{' '}
                  {comparison.analysis.never_reached_before_stop_exit.join(', ')}.
                  {' '}In these configurations no trade reached the +{comparison.analysis.trail_activation_pct}% trail activation before its {comparison.analysis.stop_loss_pct}% stop-loss exit. The trailing rule never set a stop.
                </p>
              )}
              <div className="data-table">
                <div className="data-row data-head" style={{ gridTemplateColumns: '1.2fr 1fr .6fr .6fr .8fr .6fr .8fr 1fr' }}>
                  <span style={{ textAlign: 'left' }}>CONFIGURATION</span>
                  <span>MODE</span>
                  <span>IS N</span>
                  <span>IS NET</span>
                  <span>IS WIN%</span>
                  <span>OOS N</span>
                  <span>OOS NET</span>
                  <span>VERDICT</span>
                </div>
                {(comparison.results ?? []).map((row) => (
                  <div className="data-row" key={row.config} style={{ gridTemplateColumns: '1.2fr 1fr .6fr .6fr .8fr .6fr .8fr 1fr' }}>
                    <span style={{ textAlign: 'left' }}>{row.config}</span>
                    <span>{row.mode}{row.atr_multiplier ? ` ×${row.atr_multiplier}` : ''} · {row.trailing_stop_pct}%</span>
                    <span>{row.in_sample?.trades ?? 0}</span>
                    <span className={(row.in_sample?.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>
                      {row.in_sample?.net_pnl == null ? '—' : number.format(row.in_sample.net_pnl)}
                    </span>
                    <span>{row.in_sample?.win_rate == null ? '—' : `${(row.in_sample.win_rate * 100).toFixed(1)}%`}</span>
                    <span>{row.out_of_sample?.trades ?? 0}</span>
                    <span className={(row.out_of_sample?.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>
                      {row.out_of_sample?.net_pnl == null ? '—' : number.format(row.out_of_sample.net_pnl)}
                    </span>
                    <span>
                      <StatusTag
                        status={row.status === 'EVALUATED' ? 'online' : 'offline'}
                        text={row.status === 'EVALUATED' ? 'EVALUATED' : 'SMALL SAMPLE'}
                      />
                    </span>
                  </div>
                ))}
              </div>
              <p className="muted-note">
                Each row also records combined trades, out-of-sample win rate and the sample test: need {comparison.results?.[0]?.sample?.minimum_total ?? '—'} total trades and {comparison.results?.[0]?.sample?.minimum_out_of_sample ?? '—'} out-of-sample trades.
              </p>
              <div className="data-table" style={{ marginTop: 10 }}>
                <div className="data-row data-head" style={{ gridTemplateColumns: '1fr .6fr .6fr .9fr 2.4fr' }}>
                  <span style={{ textAlign: 'left' }}>CONFIGURATION</span>
                  <span>COMBINED N</span>
                  <span>OOS WIN%</span>
                  <span>TRAIL ACTIVATION</span>
                  <span style={{ textAlign: 'left' }}>VERDICT / REASON</span>
                </div>
                {(comparison.results ?? []).map((row) => (
                  <div className="data-row" key={`${row.config}-verdict`} style={{ gridTemplateColumns: '1fr .6fr .6fr .9fr 2.4fr' }}>
                    <span style={{ textAlign: 'left' }}>{row.config}</span>
                    <span>{row.combined?.trades ?? 0}</span>
                    <span>{row.out_of_sample?.win_rate == null ? '—' : `${(row.out_of_sample.win_rate * 100).toFixed(1)}%`}</span>
                    <span className={row.trail_activation?.never_reached_before_stop_exit ? 'neg' : ''} title={row.trail_activation?.warning ?? ''}>
                      {row.trail_activation?.never_reached_before_stop_exit
                        ? 'NOT REACHED BEFORE STOP'
                        : `${row.trail_activation?.trades_reached_activation ?? 0}/${row.trail_activation?.trades ?? row.combined?.trades ?? 0} reached`}
                    </span>
                    <span style={{ textAlign: 'left' }} className={row.status === 'EVALUATED' ? '' : 'neg'}>
                      {row.status === 'EVALUATED'
                        ? `EVALUATED · ${row.sample?.in_sample_trades ?? 0} in-sample + ${row.sample?.out_of_sample_trades ?? 0} out-of-sample trade(s) meet the minimum.`
                        : `REJECTED_SMALL_SAMPLE · ${row.rejection_reason ?? 'Not enough trades to validate.'}`}
                      {row.trail_activation?.never_reached_before_stop_exit ? ' · TRAIL ACTIVATION NOT REACHED BEFORE STOP EXIT.' : ''}
                    </span>
                  </div>
                ))}
              </div>
              <p className="muted-note">{comparison.note}</p>
            </Plate>
          )}
        </div>
      )}
    </div>
  )
}
