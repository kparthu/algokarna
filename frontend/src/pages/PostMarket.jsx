import { useCallback, useEffect, useState } from 'react'
import { GhostButton, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

const number = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })

function todayIst() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
}

function moment(value) {
  if (!value) return '—'
  const stamp = new Date(value)
  if (Number.isNaN(stamp.getTime())) return '—'
  return stamp.toLocaleString('en-GB', { hour12: false })
}

function money(value) {
  return value == null ? '—' : number.format(value)
}

function renderValue(value) {
  if (value == null) return <span className="muted-note">unavailable</span>
  if (typeof value === 'string') return <p style={{ margin: '4px 0', lineHeight: 1.5 }}>{value}</p>
  if (Array.isArray(value)) {
    if (!value.length) return <p className="plate-note">None recorded.</p>
    return (
      <ul style={{ margin: '4px 0', paddingLeft: 18, lineHeight: 1.55 }}>
        {value.map((item, index) => (
          <li key={index}>{typeof item === 'string' ? item : JSON.stringify(item)}</li>
        ))}
      </ul>
    )
  }
  if (typeof value === 'object') {
    return (
      <dl className="matrix">
        {Object.entries(value).map(([key, val]) => (
          <div className="matrix-row" key={key}>
            <dt>{key.replaceAll('_', ' ').toUpperCase()}</dt>
            <dd>{typeof val === 'string' ? val : JSON.stringify(val)}</dd>
          </div>
        ))}
      </dl>
    )
  }
  return <p>{String(value)}</p>
}

const SECTION_TITLES = [
  ['a_trading_summary', "A. TODAY'S TRADING SUMMARY"],
  ['b_why_lost_money', 'B. WHY WE LOST MONEY'],
  ['c_trade_by_trade_analysis', 'C. TRADE-BY-TRADE ANALYSIS'],
  ['d_ai_decision_quality', 'D. AI DECISION QUALITY'],
  ['e_biggest_mistakes', 'E. BIGGEST MISTAKES'],
  ['f_loss_prevention_plan', 'F. LOSS PREVENTION PLAN'],
  ['g_strategy_improvements', 'G. STRATEGY IMPROVEMENTS'],
  ['h_tomorrows_precautions', "H. TOMORROW'S TRADING PRECAUTIONS"],
  ['i_final_verdict', 'I. FINAL AI VERDICT'],
]

export default function PostMarket({ mode }) {
  const [day, setDay] = useState(todayIst())
  const [report, setReport] = useState(null)
  const [status, setStatus] = useState(null)
  const [reports, setReports] = useState([])
  const [loading, setLoading] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const load = useCallback(async () => {
    if (!mode) return
    setLoading(true)
    setError(null)
    try {
      const [statusData, listData, reportData] = await Promise.all([
        api.postMarketStatus(day, mode),
        api.postMarketReports(mode),
        api.postMarketReport(day, mode),
      ])
      setStatus(statusData)
      setReports(listData.reports ?? [])
      setReport(reportData.report ?? null)
    } catch (cause) {
      setError(errorText(cause, 'Post-market analysis could not be loaded.'))
    } finally {
      setLoading(false)
    }
  }, [day, mode])

  useEffect(() => {
    setReport(null)
    setStatus(null)
    setNotice(null)
    load()
  }, [load])

  const run = async () => {
    if (!mode) return
    setRunning(true)
    setError(null)
    setNotice(null)
    try {
      const result = await api.runPostMarketAnalysis(day, mode)
      setReport(result.report ?? null)
      await load()
      setNotice(result.report?.ai_status === 'complete'
        ? `Post-market analysis stored for ${day}. The Trading AI report is grounded on stored ${mode.toUpperCase()} records.`
        : `Post-market analysis stored for ${day}. The AI model was unavailable, so the deterministic data report is shown. ${result.report?.ai_error ?? ''}`)
    } catch (cause) {
      setError(errorText(cause, 'Post-market analysis failed.'))
    } finally {
      setRunning(false)
    }
  }

  const summary = report?.summary ?? null
  const completeness = report?.data_completeness ?? status?.data_completeness ?? null
  const sections = report?.sections ?? null
  const audit = report?.audit ?? []
  const lossPrevention = report?.loss_prevention ?? []
  const history = report?.history ?? null
  const backtestResults = report?.backtest_results ?? null
  const testedRecommendations = backtestResults?.recommendations ?? []

  return (
    <div className="tab-panel">
      {!mode && <p className="notice">Waiting for the active trading mode…</p>}

      <Plate title="POST-MARKET ANALYSIS" code={status?.status ? String(status.status).toUpperCase() : 'LOADING'}>
        <div className="form-actions" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <label className="field">
            <span>TRADING DATE (IST)</span>
            <input type="date" value={day} max={todayIst()} onChange={(event) => setDay(event.target.value)} />
          </label>
          <GhostButton onClick={run} disabled={!mode || running || !day}>
            {running ? 'ANALYSING' : report ? 'RE-RUN ANALYSIS' : 'RUN ANALYSIS'}
          </GhostButton>
          <GhostButton onClick={load} disabled={loading}>{loading ? 'LOADING' : 'REFRESH'}</GhostButton>
          <StatusTag status={mode === 'paper' ? 'pending' : 'offline'} text={mode ? `${mode.toUpperCase()} ONLY` : '—'} />
        </div>
        <p className="muted-note" style={{ marginTop: 8 }}>
          Automatic analysis runs after {status?.auto_run_after ?? '15:45'} IST on trading days for the active mode.
          Reports are read-only. No report changes the strategy, risk limits or live execution.
        </p>
        {status && (
          <div className="metric-row" style={{ marginTop: 10 }}>
            <Readout label="STATUS" value={String(status.status || 'NOT RUN').replaceAll('_', ' ').toUpperCase()} />
            <Readout label="REPORT" value={status.has_report ? 'STORED' : 'NOT RUN'} />
            <Readout label="AI" value={String(status.ai_status || 'NOT RUN').toUpperCase()} />
            <Readout label="TRADES" value={summary?.total_trades ?? status.trades_recorded ?? '—'} />
            <Readout label="DECISIONS" value={summary?.decisions_recorded ?? status.decisions_recorded ?? '—'} />
          </div>
        )}
        {error && <p className="inline-alert">{error}</p>}
        {notice && <p className="notice ok">{notice}</p>}
      </Plate>

      {completeness && (
        <Plate title="DATA COMPLETENESS" code={completeness.level ?? '—'}>
          <div className="metric-row">
            <Readout label="AVAILABLE" value={`${completeness.available_count ?? 0}/${completeness.total_count ?? 0}`} />
            <Readout label="MISSING" value={(completeness.missing ?? []).length} />
          </div>
          {(completeness.missing ?? []).length > 0 && (
            <p className="notice">Missing data: {(completeness.missing ?? []).join(', ').replaceAll('_', ' ')}. No missing data is invented.</p>
          )}
          <div className="data-table" style={{ marginTop: 8 }}>
            {Object.entries(completeness.fields ?? {}).map(([key, item]) => (
              <div className="data-row" key={key} style={{ gridTemplateColumns: '1fr .5fr 2fr' }}>
                <span style={{ textAlign: 'left' }}>{key.replaceAll('_', ' ').toUpperCase()}</span>
                <span>{item.available ? 'AVAILABLE' : 'MISSING'}</span>
                <span style={{ textAlign: 'left' }}>{item.note}</span>
              </div>
            ))}
          </div>
        </Plate>
      )}

      {summary && (
        <Plate title="DAILY PERFORMANCE SUMMARY" code={report.day}>
          <div className="metric-row" style={{ justifyContent: 'space-between' }}>
            <Readout label="START CAPITAL" value={money(summary.starting_capital)} />
            <Readout label="END CAPITAL" value={money(summary.ending_capital)} />
            <Readout label="TRADES" value={summary.total_trades} />
            <Readout label="WINS" value={summary.winning_trades} />
            <Readout label="LOSSES" value={summary.losing_trades} />
            <Readout label="WIN RATE" value={summary.win_rate == null ? '—' : `${number.format(summary.win_rate)}%`} />
            <Readout label="GROSS PROFIT" value={money(summary.gross_profit)} />
            <Readout label="GROSS LOSS" value={money(summary.gross_loss)} />
            <Readout label="CHARGES" value={money(summary.charges)} />
            <Readout label="NET P&L" value={money(summary.net_pnl)} tone={(summary.net_pnl ?? 0) < 0 ? 'neg' : 'pos'} />
            <Readout label="AVG WIN" value={money(summary.average_profit_per_winning_trade)} />
            <Readout label="AVG LOSS" value={money(summary.average_loss_per_losing_trade)} />
            <Readout label="MAX DRAWDOWN" value={money(summary.max_drawdown)} />
            <Readout label="RULE VIOLATIONS" value={summary.rule_violations} />
            <Readout
              label="RISK LIMIT USED"
              value={summary.risk_limit_utilization?.daily_loss_utilization_pct == null ? '—' : `${number.format(summary.risk_limit_utilization.daily_loss_utilization_pct)}%`}
            />
          </div>
          <p className="muted-note" style={{ marginTop: 8 }}>
            {summary.capital_note} Brokerage {money(summary.brokerage)}, statutory charges {money(summary.statutory_charges)}, GST {money(summary.gst)}.
            {' '}Daily loss limit {money(summary.risk_limit_utilization?.daily_loss_limit)}; trades {summary.risk_limit_utilization?.trades_used ?? '—'}/{summary.risk_limit_utilization?.max_trades_per_day ?? '—'}.
          </p>
        </Plate>
      )}

      {report && (
        <Plate title="AI FINAL REPORT" code={`${sections?.source === 'ai' ? 'AI' : 'DETERMINISTIC'} · ${String(report.ai_status || '').toUpperCase()}`}>
          {report.ai_status !== 'complete' && report.ai_error && (
            <p className="notice">AI model unavailable: {report.ai_error} The report below is built directly from stored records.</p>
          )}
          {SECTION_TITLES.map(([key, title]) => (
            <div key={key} style={{ marginBottom: 14 }}>
              <h4 className="mono" style={{ margin: '6px 0', fontSize: 12, letterSpacing: '0.06em' }}>{title}</h4>
              {renderValue(sections?.[key])}
            </div>
          ))}
        </Plate>
      )}

      {report && audit.length > 0 && (
        <Plate title="TRADE-BY-TRADE AUDIT" code={`${audit.length} TRADES`}>
          <div className="data-table scroll-inner">
            {audit.map((trade) => (
              <div key={trade.journal_id} style={{ borderBottom: '1px solid var(--line, #23303a)', paddingBottom: 8, marginBottom: 8 }}>
                <div className="data-row" style={{ gridTemplateColumns: '1.6fr .5fr .8fr .8fr .8fr 1fr' }}>
                  <span style={{ textAlign: 'left' }}>{trade.symbol}</span>
                  <span>{trade.quantity}</span>
                  <span>{money(trade.entry_price)}</span>
                  <span>{money(trade.exit_price)}</span>
                  <span className={(trade.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>{money(trade.net_pnl)}</span>
                  <span>{trade.classification}</span>
                </div>
                <div className="trade-meta">
                  <span><b>ENTRY</b> {moment(trade.entry_time)}</span>
                  <span><b>EXIT</b> {moment(trade.exit_time)}</span>
                  <span><b>EXIT REASON</b> {trade.exit_reason || '—'}</span>
                  <span><b>STOP</b> {money(trade.stop_loss)}</span>
                  <span><b>QUALITY</b> {trade.quality_score ?? '—'}</span>
                  <span><b>CONDITION</b> {trade.market_condition || '—'}</span>
                </div>
                {(trade.evidence ?? []).length > 0 && (
                  <div className="trade-reasons">
                    <span><b>EVIDENCE</b> {(trade.evidence ?? []).join(' ')}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        </Plate>
      )}

      {report && (
        <Plate title="LOSS PREVENTION PLAN" code={`${lossPrevention.length} ACTIONS`}>
          {lossPrevention.length === 0 ? (
            <p className="plate-note">No preventive action is recommended from this session.</p>
          ) : (
            lossPrevention.map((item, index) => (
              <div key={index} style={{ borderBottom: '1px solid var(--line, #23303a)', padding: '8px 0' }}>
                <strong>{index + 1}. {item.problem}</strong>
                <p className="plate-note"><b>Evidence:</b> {item.evidence}</p>
                <p className="plate-note"><b>Proposed change:</b> {item.proposed_change}</p>
                <p className="plate-note"><b>Expected benefit:</b> {item.expected_benefit}</p>
                <p className="plate-note"><b>Possible downside:</b> {item.possible_downside}</p>
                <p className="plate-note"><b>How to test:</b> {item.test_plan}</p>
                <p className="muted-note">Requires backtesting and user approval. Applied automatically: no.</p>
              </div>
            ))
          )}
        </Plate>
      )}

      {report && (
        <Plate
          title="BACKTEST RESULTS"
          code={testedRecommendations.length
            ? `${testedRecommendations.filter((item) => item.passed).length}/${testedRecommendations.length} PASSED · READ-ONLY`
            : 'NOT RUN · READ-ONLY'}
        >
          {!testedRecommendations.length ? (
            <p className="plate-note">No backtest results are stored for this report yet. Results appear here after the post-market replay is run.</p>
          ) : (
            <>
              <p className="notice">Read-only. No strategy, risk limit or configuration change has been applied. Your approval is required before any change.</p>
              <p className="muted-note">
                Tested on {backtestResults.replay?.day_count ?? 0} stored session(s). Baseline replay: {backtestResults.baseline?.trades ?? 0} trades, net ₹{money(backtestResults.baseline?.net_pnl)}, max drawdown ₹{money(backtestResults.baseline?.max_drawdown)}.
                {' '}Matched actual paper trades: {backtestResults.replay?.matched_paper_trades ?? '—'}/{backtestResults.replay?.actual_paper_trades ?? '—'}.
              </p>
              <p className="muted-note">Pass rule: {backtestResults.criteria?.description}</p>
              {testedRecommendations.map((item) => (
                <div key={item.index} style={{ borderBottom: '1px solid var(--line, #23303a)', padding: '10px 0' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
                    <strong>{item.index + 1}. {item.problem}</strong>
                    <StatusTag
                      status={item.passed ? 'online' : (item.status === 'NOT_TESTED' ? 'pending' : 'offline')}
                      text={String(item.status || 'NOT TESTED').replaceAll('_', ' ')}
                    />
                  </div>
                  <p className="plate-note"><b>Proposed change:</b> {item.proposed_change}</p>
                  <p className="plate-note"><b>Result:</b> {item.summary}</p>
                  {(item.failure_reasons ?? []).length > 0 && (
                    <ul style={{ margin: '4px 0', paddingLeft: 18, lineHeight: 1.55 }}>
                      {item.failure_reasons.map((reason, reasonIndex) => <li key={reasonIndex}>{reason}</li>)}
                    </ul>
                  )}
                  {(item.variants ?? []).length > 0 && (
                    <div className="data-table" style={{ marginTop: 6 }}>
                      <div className="data-row data-head" style={{ gridTemplateColumns: '1.6fr .5fr .5fr .8fr .8fr .7fr .6fr' }}>
                        <span style={{ textAlign: 'left' }}>TESTED CHANGE</span>
                        <span>TRADES</span>
                        <span>WINS</span>
                        <span>NET P&amp;L</span>
                        <span>MAX DD</span>
                        <span>COND. BLOCKED</span>
                        <span>RESULT</span>
                      </div>
                      {item.variants.map((variant) => (
                        <div className="data-row" key={variant.scenario} style={{ gridTemplateColumns: '1.6fr .5fr .5fr .8fr .8fr .7fr .6fr' }}>
                          <span style={{ textAlign: 'left' }}>{variant.scenario}</span>
                          <span>{variant.metrics?.trades ?? 0}</span>
                          <span>{variant.metrics?.wins ?? 0}</span>
                          <span className={(variant.metrics?.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>{money(variant.metrics?.net_pnl)}</span>
                          <span>{money(variant.metrics?.max_drawdown)}</span>
                          <span>{variant.condition_blocks ?? 0}</span>
                          <span className={variant.passed ? 'pos' : 'neg'}>{variant.passed ? 'PASSED' : 'FAILED'}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <p className="muted-note" style={{ marginTop: 6 }}>Approval required: yes · Applied automatically: no</p>
                </div>
              ))}
            </>
          )}
        </Plate>
      )}

      {report && history && (
        <Plate title="HISTORICAL LEARNING" code={`${history.prior_reports_checked ?? 0} PRIOR REPORTS`}>
          <div className="two-col">
            <div>
              <h4 className="mono" style={{ fontSize: 12 }}>RECURRING PROBLEMS</h4>
              {history.recurring_problems?.length ? (
                history.recurring_problems.map((item) => (
                  <p className="plate-note" key={item.problem}>{item.problem} — seen on {item.days?.join(', ')}</p>
                ))
              ) : (
                <p className="plate-note">{history.recurring_note}</p>
              )}
              <p className="muted-note">Prior 30 days ({mode?.toUpperCase()} only): {history.prior_30_days?.trades ?? 0} trades, net ₹{money(history.prior_30_days?.net_pnl)}, win rate {history.prior_30_days?.win_rate == null ? '—' : `${number.format(history.prior_30_days.win_rate)}%`}.</p>
              {history.comparison_vs_recent_avg && (
                <p className="muted-note">
                  Today avg per trade ₹{money(history.comparison_vs_recent_avg.today_avg_per_trade)} vs prior 30-day avg ₹{money(history.comparison_vs_recent_avg.prior_avg_per_trade)}.
                </p>
              )}
            </div>
            <div>
              <h4 className="mono" style={{ fontSize: 12 }}>PREVIOUS SESSIONS</h4>
              {(history.previous_sessions ?? []).length === 0 ? (
                <p className="plate-note">No earlier post-market reports for this mode yet.</p>
              ) : (
                <div className="data-table">
                  {history.previous_sessions.map((session) => (
                    <div className="data-row" key={session.day} style={{ gridTemplateColumns: '1fr .5fr .8fr 1fr' }}>
                      <span style={{ textAlign: 'left' }}>{session.day}</span>
                      <span>{session.trades ?? '—'}</span>
                      <span className={(session.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}>{money(session.net_pnl)}</span>
                      <span style={{ textAlign: 'left' }}>{session.verdict ?? '—'}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Plate>
      )}

      <Plate title="STORED REPORTS" code={`${reports.length} SESSIONS`}>
        {reports.length === 0 ? (
          <p className="plate-note">No post-market reports stored for {mode?.toUpperCase() ?? 'this mode'} yet. Pick a date and run analysis.</p>
        ) : (
          <div className="list-rail">
            {reports.map((row) => (
              <button
                type="button"
                key={row.id}
                className={`list-item ${row.day === day ? 'active' : ''}`}
                onClick={() => setDay(row.day)}
              >
                <span>
                  <strong>{row.day}</strong>
                  <small>{row.trades} TRADES · NET ₹{money(row.net_pnl)} · {row.trigger?.toUpperCase()} · {String(row.ai_status || '').toUpperCase()}</small>
                </span>
                <StatusTag status={row.status?.startsWith('complete') ? 'configured' : 'pending'} text={row.status?.replaceAll('_', ' ').toUpperCase() ?? '—'} />
              </button>
            ))}
          </div>
        )}
      </Plate>
    </div>
  )
}
