import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { useAgentStream } from '../agentStream'
import { errorText } from '../errors'
import './AgentTraining.css'

const num = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 4 })
const VIEWS = [
  'training-overview',
  'historical-data',
  'feature-engineering',
  'model-training',
  'model-evaluation',
  'learning-progress',
]
const PAGE_INFO = {
  'training-overview': {
    title: 'TRAINING OVERVIEW',
    sub: 'Live readiness and lifecycle status for the Paper Trade Outcome Model. Data refreshes automatically every 30 seconds.',
  },
  'historical-data': {
    title: 'HISTORICAL DATA',
    sub: 'See which completed Paper trades are verified, linked, labeled, or excluded. Legacy closes are never reconstructed from guesses.',
  },
  'feature-engineering': {
    title: 'FEATURE ENGINEERING',
    sub: 'Inspect the frozen entry-time schema used by the outcome model, including its version and feature groups.',
  },
  'model-training': {
    title: 'MODEL TRAINING',
    sub: 'Training is a manual experiment. It unlocks only when sample count, class balance, and chronological validation requirements are met.',
  },
  'model-evaluation': {
    title: 'MODEL EVALUATION',
    sub: 'Compare walk-forward and forward-shadow evidence. Historical metrics alone cannot authorize production use.',
  },
  'learning-progress': {
    title: 'LEARNING PROGRESS',
    sub: 'Follow the complete pipeline from a frozen Paper entry snapshot to a manually promoted model.',
  },
}

function asArray(value) {
  if (Array.isArray(value)) return value
  if (value && Array.isArray(value.models)) return value.models
  if (value && Array.isArray(value.runs)) return value.runs
  if (value && Array.isArray(value.versions)) return value.versions
  if (value && Array.isArray(value.predictions)) return value.predictions
  return []
}

function ProgressMeter({ label, value = 0, target = 0 }) {
  const current = Number(value) || 0
  const maximum = Number(target) || 0
  const percent = maximum > 0 ? Math.min(100, (current / maximum) * 100) : 0
  return (
    <div className="training-progress">
      <div className="training-progress-label">
        <span>{label}</span>
        <strong>{current.toLocaleString('en-IN')} / {maximum.toLocaleString('en-IN')}</strong>
      </div>
      <div
        className="training-progress-track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={maximum}
        aria-valuenow={Math.min(current, maximum)}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
    </div>
  )
}

function PipelineStages({ readiness, runCount, shadowCount, activeVersion }) {
  const history = readiness ?? {}
  const required = Number(history.minimum_samples ?? 80)
  const balance = history.training_eligibility ?? {}
  const resolvedShadowCount = Number(history.forward_shadow_resolved ?? shadowCount ?? 0)
  const stages = [
    {
      label: 'Frozen entry snapshots',
      value: `${history.closed_with_valid_entry_snapshots ?? 0} / ${history.total_closed_paper_trades ?? 0}`,
      detail: 'Captured before Paper order submission',
      done: Number(history.closed_with_valid_entry_snapshots) > 0,
    },
    {
      label: 'Verified closed outcomes',
      value: `${history.completed_linked_trades ?? 0}`,
      detail: 'Decision-linked fills and reconciled P&L',
      done: Number(history.completed_linked_trades) > 0,
    },
    {
      label: 'Labeled examples',
      value: `${history.samples ?? 0} / ${required}`,
      detail: 'Positive or negative net result after charges',
      done: Number(history.samples) >= required,
    },
    {
      label: 'Class balance',
      value: `${balance.profitable ?? 0} profitable / ${balance.losing ?? 0} losing`,
      detail: `At least ${balance.minimum_per_class ?? 10} in each class`,
      done: Boolean(balance.eligible),
    },
    {
      label: 'Manual experiment',
      value: `${runCount} run${runCount === 1 ? '' : 's'}`,
      detail: 'Chronological walk-forward validation',
      done: runCount > 0,
    },
    {
      label: 'Forward evidence',
      value: `${resolvedShadowCount} / 200 shadow outcomes`,
      detail: 'At least 30 sessions and class/economic checks',
      done: resolvedShadowCount >= 200,
    },
    {
      label: 'Manual promotion',
      value: activeVersion ? `v${activeVersion.version} active` : 'Not promoted',
      detail: 'Requires validated forward evidence and explicit approval',
      done: Boolean(activeVersion),
    },
  ]
  return (
    <div className="training-stage-list">
      {stages.map((stage, index) => (
        <div className={`training-stage${stage.done ? ' is-done' : ''}`} key={stage.label}>
          <span className="training-stage-number">{stage.done ? '✓' : index + 1}</span>
          <div>
            <strong>{stage.label}</strong>
            <span>{stage.detail}</span>
          </div>
          <b>{stage.value}</b>
        </div>
      ))}
    </div>
  )
}

function ModelsPlate({ models, busy, onEvaluate, withAction = true }) {
  return (
    <Plate title="MODELS" code={`${models.length} MODELS`}>
      {models.length === 0 ? (
        <p className="plate-note">No models registered yet.</p>
      ) : (
        <div className="data-table scroll-inner">
          <div className="data-row data-head" style={{ gridTemplateColumns: withAction ? '1.4fr .8fr .8fr .8fr' : '1.4fr .8fr .8fr' }}>
            <span style={{ textAlign: 'left' }}>MODEL</span>
            <span>TASK</span>
            <span>STATUS</span>
            {withAction && <span>ACTION</span>}
          </div>
          {models.map((model) => (
            <div className="data-row" key={model.id} style={{ gridTemplateColumns: withAction ? '1.4fr .8fr .8fr .8fr' : '1.4fr .8fr .8fr' }}>
              <span style={{ textAlign: 'left' }}>{model.name}</span>
              <span>{model.task ?? '—'}</span>
              <span>{(model.status ?? '—').toUpperCase()}</span>
              {withAction && (
                <span>
                  <GhostButton onClick={() => onEvaluate(model.id)} disabled={busy}>
                    {busy ? 'RUNNING' : 'EVALUATE'}
                  </GhostButton>
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </Plate>
  )
}

function VersionsPlate({ versions, busy, onPromote }) {
  return (
    <Plate title="MODEL VERSIONS" code={`${versions.length} VERSIONS`}>
      {versions.length === 0 ? (
        <p className="plate-note">No model versions yet. A manual training run becomes available after sample and class-balance checks pass.</p>
      ) : (
        <div className="data-table scroll-inner">
          <div className="data-row data-head" style={{ gridTemplateColumns: '1.1fr .8fr .7fr .8fr 1.1fr' }}>
            <span style={{ textAlign: 'left' }}>VERSION</span>
            <span>STATUS</span>
            <span>ACCURACY</span>
            <span>CREATED</span>
            <span>ACTION</span>
          </div>
          {versions.map((version) => (
            <div className="data-row" key={version.id} style={{ gridTemplateColumns: '1.1fr .8fr .7fr .8fr 1.1fr' }}>
              <span style={{ textAlign: 'left' }}>{version.version}</span>
              <span>{version.status === 'validated' && version.metrics?.promotion_eligible ? 'VALIDATED · MANUAL' : (version.status ?? '—').toUpperCase()}</span>
              <span>{version.metrics?.accuracy == null ? '—' : `${(version.metrics.accuracy * 100).toFixed(1)}%`}</span>
              <span>{version.created_at ? new Date(version.created_at).toLocaleDateString('en-GB') : '—'}</span>
              <span>
                {version.status === 'validated' && version.metrics?.promotion_eligible ? (
                  <GhostButton onClick={() => onPromote(version)} disabled={busy}>
                    {busy ? 'PROMOTING' : 'PROMOTE TO PAPER'}
                  </GhostButton>
                ) : '—'}
              </span>
            </div>
          ))}
        </div>
      )}
    </Plate>
  )
}

function paperCollectionGuidance(readiness, agentStatus, agentError) {
  if (!readiness) return 'Loading paper-trade readiness…'
  if (readiness.samples > 0 && readiness.ready) {
    return 'The 80-trade milestone only permits an experimental walk-forward run. Training is manual; the model stays shadow-only until enough future Paper results pass validation and you explicitly promote it.'
  }
  if (agentError || !agentStatus) {
    return 'Open Trading → AI Activity to confirm the agent, Paper mode, and market feed. The agent records training outcomes after an AI paper position closes.'
  }
  if (agentStatus.mode !== 'paper') {
    return 'Switch the agent to PAPER mode. This model learns only from completed paper trades; live trades are excluded.'
  }
  if (!agentStatus.enabled) {
    return 'Start the autonomous agent from Trading. It will collect decision-linked paper outcomes automatically; no manual entries are needed.'
  }

  const feed = String(agentStatus.market?.feed_state ?? '').toUpperCase()
  if (feed !== 'LIVE') {
    const reason = feed === 'CLOSED'
      ? 'The NSE session is currently closed.'
      : `The NIFTY feed is ${feed || 'unavailable'}.`
    return `${reason} Connect/start the feed during market hours. The active Paper agent will collect outcomes as trades open and close. Backtests do not count because they use an underlying proxy, not option trade P&L.`
  }

  if (agentStatus.market?.actionable === false) {
    const reason = agentStatus.market?.reasons?.find((item) => typeof item === 'string')
    return `Paper collection is active. The agent is waiting for an approved entry signal${reason ? `: ${reason}` : '.'} Outcomes are added only after positions close.`
  }

  return 'Paper collection is active. The agent will add training samples after it opens and closes AI-managed paper positions.'
}

function paperHistoryGuidance(readiness, agentStatus, agentError) {
  if (readiness?.total_closed_paper_trades == null) {
    return 'The current readiness response does not include a verified closed Paper history total. The linked ML count is separate, so no total is assumed.'
  }
  const total = Number(readiness?.total_closed_paper_trades ?? 0)
  if (total === 0) {
    return `There are no closed Paper trades in history yet. ${paperCollectionGuidance(readiness, agentStatus, agentError)}`
  }
  const legacy = Number(readiness?.closed_legacy_trades ?? 0)
  const unresolved = Number(readiness?.unresolved_outcomes ?? 0)
  const parts = [`${total} closed Paper trade${total === 1 ? '' : 's'} remain visible in history.`]
  if (legacy > 0) {
    parts.push(`${legacy} legacy close${legacy === 1 ? '' : 's'} lack a valid frozen entry snapshot and are excluded from model training.`)
  }
  if (unresolved > 0) {
    parts.push(`${unresolved} closed outcome${unresolved === 1 ? '' : 's'} still need reliable persisted P&L and charge evidence.`)
  }
  parts.push(paperCollectionGuidance(readiness, agentStatus, agentError))
  return parts.join(' ')
}

function OutcomeTrainingPlate({ readiness, readinessError, agentStatus, agentError, run, busy, onTrain, onOpenAgent }) {
  const metrics = run?.metrics ?? {}
  const walkForward = metrics.walk_forward_classification ?? {}
  const forward = metrics.forward_shadow_validation ?? {}
  const eligible = Boolean(metrics.promotion_eligible)
  const historicalOutcomeKeys = ['historical_profitable', 'historical_losing', 'historical_breakeven']
  const historicalOutcomeCounts = readiness && historicalOutcomeKeys.every((key) =>
    readiness[key] !== undefined && readiness[key] !== null && Number.isFinite(Number(readiness[key])),
  )
    ? `${readiness.historical_profitable} / ${readiness.historical_losing} / ${readiness.historical_breakeven}`
    : '—'
  return (
    <Plate title="PAPER TRADE OUTCOME MODEL" code={readiness?.status ?? (readinessError ? 'DATA OFFLINE' : 'CHECKING')}>
      <p className="plate-note">
        Learns whether an agent entry is likely to finish with positive net P&amp;L, using completed paper trades and
        entry-time strategy, risk, and market context. Only trades with frozen entry snapshots, verified option execution prices, and reconciled estimated charges count as linked training outcomes. It does not predict NIFTY up or down.
      </p>
      {readiness && (
        <div className="training-readiness">
          <ProgressMeter
            label="Labeled examples toward experimental training"
            value={readiness.samples}
            target={readiness.minimum_samples}
          />
          <strong className={readiness.ready ? 'training-ready' : 'training-waiting'}>
            {readiness.ready ? 'READY FOR MANUAL EXPERIMENT' : readiness.message}
          </strong>
        </div>
      )}
      <Matrix
        rows={[
          ['Total closed Paper trades', readiness?.total_closed_paper_trades ?? '—'],
          ['Closed legacy trades · no valid snapshot', readiness?.closed_legacy_trades ?? '—'],
          ['Closed with valid entry snapshots', readiness?.closed_with_valid_entry_snapshots ?? '—'],
          ['Closed linked Paper trades', readiness?.completed_linked_trades ?? '—'],
          ['Unresolved closed outcomes', readiness?.unresolved_outcomes ?? '—'],
          ['Invalid / excluded from training', readiness?.invalid_or_excluded_trades ?? '—'],
          ['Historical profitable / losing / breakeven', historicalOutcomeCounts],
          ['Labeled training sample', readiness?.samples ?? '—'],
          ['Linked model outcomes · profitable / losing / breakeven', readiness ? `${readiness.profitable} / ${readiness.losing} / ${readiness.breakeven}` : '—'],
          ['Experimental milestone', readiness?.minimum_samples ?? '—'],
          ['Minimum per outcome class', readiness?.training_eligibility?.minimum_per_class ?? '—'],
          ['Ambiguous duplicates excluded', readiness?.duplicates_excluded ?? '—'],
          ['Duplicate Paper trade groups', readiness?.duplicate_paper_trade_groups ?? '—'],
          ['Archived unresolved legacy positions', readiness?.archived_unresolved_legacy_positions ?? '—'],
          ['Current shadow version', readiness?.forward_shadow_version ?? 'none'],
          ['Current shadow forecasts / resolved / pending', readiness
            ? `${readiness.forward_shadow_predictions ?? 0} / ${readiness.forward_shadow_resolved ?? 0} / ${readiness.forward_shadow_pending ?? 0}`
            : '—'],
          ['Resolved shadow sessions', readiness?.forward_shadow_sessions ?? '—'],
          ['Shadow profitable / losing / breakeven', readiness
            ? `${readiness.forward_shadow_profitable ?? 0} / ${readiness.forward_shadow_losing ?? 0} / ${readiness.forward_shadow_breakeven ?? 0}`
            : '—'],
          ['Active version', readiness?.active_version ?? 'none'],
          ['Walk-forward accuracy', walkForward.model?.accuracy == null ? '—' : `${(walkForward.model.accuracy * 100).toFixed(1)}%`],
          ['Majority benchmark', walkForward.majority?.accuracy == null ? '—' : `${(walkForward.majority.accuracy * 100).toFixed(1)}%`],
          ['Resolved future shadow trades', readiness?.forward_shadow_resolved ?? forward.shadow_samples ?? 0],
          ['Model status', eligible ? 'eligible for manual review' : metrics.validation_protocol ? 'shadow only · not promoted' : 'not trained'],
        ]}
      />
      <div className="form-actions">
        <GhostButton onClick={onTrain} disabled={busy || !readiness?.ready}>
          {busy ? 'TRAINING' : 'TRAIN / RETRAIN'}
        </GhostButton>
      </div>
      <p className="muted-note">
        {readinessError
          ? `Readiness refresh failed: ${readinessError}.${readiness ? ' Showing the last successfully loaded counts.' : ' Check that the K.A.R.N.A. API and database are available.'}`
          : readiness?.ready
          ? 'This is an experimental milestone, not approval. Training requires at least 80 labeled trades, at least 10 trades and 20% of the sample in each outcome class, plus minimum class counts in every chronological fold. Historical walk-forward results are diagnostics only. Promotion requires 200 unique future shadow trades across at least 30 sessions, at least 40 wins and 40 losses, a positive session-clustered 95% improvement bound, better balanced accuracy and log loss than the majority benchmark, higher after-cost expectancy and profit factor than the existing strategy, no worse drawdown, positive improvement in at least two of three windows including the latest, and a manual promotion action.'
          : readiness?.samples === 0
          ? paperHistoryGuidance(readiness, agentStatus, agentError)
          : `${readiness?.message ?? 'Checking closed paper-trade data…'} ${paperCollectionGuidance(readiness, agentStatus, agentError)}`}
      </p>
      {!readiness?.ready && !readinessError && (
        <div className="form-actions">
          <GhostButton onClick={onOpenAgent} disabled={busy}>OPEN AI ACTIVITY</GhostButton>
        </div>
      )}
    </Plate>
  )
}

function RunsPlate({ runs, showFeatures = true }) {
  return (
    <Plate title="TRAINING RUNS" code={`${runs.length} RUNS`}>
      {runs.length === 0 ? (
        <p className="plate-note">No training runs recorded.</p>
      ) : (
        <div className="data-table scroll-inner">
          <div
            className="data-row data-head"
            style={{ gridTemplateColumns: showFeatures ? '1.1fr 1.6fr .7fr .7fr .9fr' : '1.1fr 1.6fr .7fr .9fr' }}
          >
            <span style={{ textAlign: 'left' }}>STATUS</span>
            <span style={{ textAlign: 'left' }}>WINDOW</span>
            <span>SAMPLES</span>
            {showFeatures && <span>FEATURES</span>}
            <span>STARTED</span>
          </div>
          {runs.map((run) => (
            <div
              className="data-row"
              key={run.id}
              style={{ gridTemplateColumns: showFeatures ? '1.1fr 1.6fr .7fr .7fr .9fr' : '1.1fr 1.6fr .7fr .9fr' }}
            >
              <span style={{ textAlign: 'left' }}>{(run.status || '—').toUpperCase()}</span>
              <span style={{ textAlign: 'left' }}>{run.dataset_start ?? '—'} → {run.dataset_end ?? '—'}</span>
              <span>{run.sample_count ?? '—'}</span>
              {showFeatures && <span>{run.feature_count ?? '—'}</span>}
              <span>{run.started_at ? new Date(run.started_at).toLocaleDateString('en-GB') : '—'}</span>
            </div>
          ))}
        </div>
      )}
    </Plate>
  )
}

function PredictionsPlate({ predictions }) {
  return (
    <Plate title="PREDICTIONS" code={`${predictions.length} STORED`}>
      {predictions.length === 0 ? (
        <p className="plate-note">No predictions have been generated yet.</p>
      ) : (
        <div className="data-table scroll-inner">
          <div className="data-row data-head" style={{ gridTemplateColumns: '1fr 1.4fr .8fr .8fr' }}>
            <span style={{ textAlign: 'left' }}>WHEN</span>
            <span style={{ textAlign: 'left' }}>PREDICTION</span>
            <span>PROFIT CHANCE</span>
            <span>OUTCOME</span>
          </div>
          {predictions.slice(0, 40).map((row) => (
            <div className="data-row" key={row.id} style={{ gridTemplateColumns: '1fr 1.4fr .8fr .8fr' }}>
              <span style={{ textAlign: 'left' }}>{row.ts ? new Date(row.ts).toLocaleString('en-GB') : '—'}</span>
              <span style={{ textAlign: 'left' }}>{row.profit_probability == null ? JSON.stringify(row.prediction ?? row.value ?? '—') : row.profit_probability >= 0.5 ? 'PROFITABLE' : 'UNPROFITABLE'}</span>
              <span>{row.profit_probability == null ? (row.confidence == null ? '—' : num.format(row.confidence)) : `${(row.profit_probability * 100).toFixed(1)}%`}</span>
              <span>{row.actual_outcome == null ? 'PENDING' : JSON.stringify(row.actual_outcome)}</span>
            </div>
          ))}
        </div>
      )}
    </Plate>
  )
}

function ShadowMetricsPlate({ metrics }) {
  const forward = metrics?.forward_shadow_validation ?? null
  const economics = forward?.economics ?? metrics?.walk_forward_economics ?? null
  if (!economics) {
    return (
      <Plate title="MODEL PERFORMANCE" code="WAITING FOR EVIDENCE">
        <p className="plate-note">
          No walk-forward or future shadow metrics are stored yet. Historical training folds are generated only after
          manual experimental training; future shadow results require later completed Paper trades.
        </p>
      </Plate>
    )
  }
  const strategy = economics.strategy_without_model ?? {}
  const majority = economics.majority_class_filter ?? {}
  const assisted = economics.model_assisted_strategy ?? {}
  const format = (value, kind = 'money') => {
    if (value == null) return '—'
    if (kind === 'percent') return `${(Number(value) * 100).toFixed(1)}%`
    if (kind === 'factor') return num.format(value)
    return `₹${num.format(value)}`
  }
  const comparisons = [
    ['Net P&L', format(strategy.net_pnl), format(majority.net_pnl), format(assisted.net_pnl)],
    ['Net expectancy / trade', format(strategy.net_expectancy), format(majority.net_expectancy), format(assisted.net_expectancy)],
    ['Win rate', format(strategy.win_rate, 'percent'), format(majority.win_rate, 'percent'), format(assisted.win_rate, 'percent')],
    ['Profit factor', format(strategy.profit_factor, 'factor'), format(majority.profit_factor, 'factor'), format(assisted.profit_factor, 'factor')],
    ['Maximum drawdown', format(strategy.maximum_drawdown), format(majority.maximum_drawdown), format(assisted.maximum_drawdown)],
  ]
  const regimes = economics.by_market_regime ?? economics.by_regime ?? {}
  return (
    <Plate title="MODEL PERFORMANCE" code={forward ? 'FORWARD SHADOW' : 'HISTORICAL WALK-FORWARD'}>
      {forward && (
        <Matrix rows={[
          ['Future shadow trades / sessions', `${forward.shadow_samples ?? 0} / ${forward.shadow_sessions ?? 0}`],
          ['Profitable / losing / breakeven', `${forward.shadow_profitable ?? 0} / ${forward.shadow_losing ?? 0} / ${forward.shadow_breakeven ?? 0}`],
          ['Model balanced accuracy', forward.classification?.model?.balanced_accuracy == null ? '—' : `${(forward.classification.model.balanced_accuracy * 100).toFixed(1)}%`],
          ['Majority balanced accuracy', forward.classification?.majority?.balanced_accuracy == null ? '—' : `${(forward.classification.majority.balanced_accuracy * 100).toFixed(1)}%`],
          ['95% session-clustered P&L improvement lower bound', format(economics.paired_mean_net_pnl_improvement_ci95_lower)],
          ['Promotion eligibility', forward.promotion_eligible ? 'ELIGIBLE · MANUAL PROMOTION REQUIRED' : 'NOT ELIGIBLE · SHADOW ONLY'],
        ]} />
      )}
      <div className="data-table scroll-inner">
        <div className="data-row data-head" style={{ gridTemplateColumns: '1.4fr 1fr 1fr 1fr' }}>
          <span style={{ textAlign: 'left' }}>METRIC</span>
          <span>STRATEGY</span>
          <span>MAJORITY CLASS</span>
          <span>MODEL ASSISTED</span>
        </div>
        {comparisons.map(([label, base, majorityValue, modelValue]) => (
          <div className="data-row" key={label} style={{ gridTemplateColumns: '1.4fr 1fr 1fr 1fr' }}>
            <span style={{ textAlign: 'left' }}>{label}</span>
            <span>{base}</span>
            <span>{majorityValue}</span>
            <span>{modelValue}</span>
          </div>
        ))}
      </div>
      {Object.keys(regimes).length > 0 && (
        <div className="data-table scroll-inner">
          <div className="data-row data-head" style={{ gridTemplateColumns: '1.2fr 1fr 1fr 1fr' }}>
            <span style={{ textAlign: 'left' }}>MARKET REGIME</span>
            <span>STRATEGY NET</span>
            <span>MODEL NET</span>
            <span>MODEL MAX DD</span>
          </div>
          {Object.entries(regimes).map(([regime, value]) => {
            const baseline = value.strategy_without_model ?? value.strategy ?? {}
            const filtered = value.model_assisted_strategy ?? value.model_assisted ?? {}
            return (
              <div className="data-row" key={regime} style={{ gridTemplateColumns: '1.2fr 1fr 1fr 1fr' }}>
                <span style={{ textAlign: 'left' }}>{regime.toUpperCase()}</span>
                <span>{format(baseline.net_pnl)}</span>
                <span>{format(filtered.net_pnl)}</span>
                <span>{format(filtered.maximum_drawdown)}</span>
              </div>
            )
          })}
        </div>
      )}
    </Plate>
  )
}

export default function AgentTraining() {
  const { status: agentStatus, error: agentError } = useAgentStream()
  const navigate = useNavigate()
  const mounted = useRef(false)
  const inFlight = useRef(false)
  const [models, setModels] = useState([])
  const [runs, setRuns] = useState([])
  const [versions, setVersions] = useState([])
  const [predictions, setPredictions] = useState([])
  const [readiness, setReadiness] = useState(null)
  const [readinessError, setReadinessError] = useState(null)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [lastUpdated, setLastUpdated] = useState(null)
  const [searchParams] = useSearchParams()
  const requested = searchParams.get('view')
  const view = VIEWS.includes(requested) ? requested : 'training-overview'

  const load = useCallback(async () => {
    if (inFlight.current) return
    inFlight.current = true
    if (mounted.current) setRefreshing(true)
    try {
      const results = await Promise.allSettled([
        api.learningModels(),
        api.learningRuns(),
        api.learningVersions(),
        api.learningPredictions(),
        api.learningReadiness(),
      ])
      if (!mounted.current) return
      const setters = [setModels, setRuns, setVersions, setPredictions]
      const values = results.slice(0, 4)
      const failures = []
      values.forEach((result, index) => {
        if (result.status === 'fulfilled') setters[index](asArray(result.value))
        else failures.push(errorText(result.reason, 'Training data could not be loaded.'))
      })
      const ready = results[4]
      if (ready.status === 'fulfilled') {
        setReadiness(ready.value)
        setReadinessError(null)
        setLastUpdated(new Date())
      } else {
        setReadinessError(errorText(ready.reason, 'The readiness endpoint is unavailable.'))
      }
      setError(failures.length ? failures.join(' ') : null)
    } finally {
      inFlight.current = false
      if (mounted.current) setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    load()
    const timer = window.setInterval(load, 30000)
    return () => {
      mounted.current = false
      window.clearInterval(timer)
    }
  }, [load])

  const evaluate = async (modelId) => {
    setBusy(true)
    try {
      await api.runLearningEvaluation(modelId)
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const train = async () => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await api.runLearningTraining(readiness?.model_id ?? null)
      await load()
      const metrics = result.metrics ?? {}
      setNotice(
        `Paper outcome model v${result.version} completed ${metrics.validation_folds}-fold chronological walk-forward validation. It is stored in shadow mode only; no Paper or Live decisions were changed. Production review requires future shadow evidence and a separate manual promotion.`,
      )
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const promote = async (version) => {
    if (version?.status !== 'validated' || version.metrics?.promotion_eligible !== true) return
    const approved = window.confirm(
      `Promote Paper outcome model v${version.version} for Paper decisions? Live trading remains disarmed.`,
    )
    if (!approved) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await api.promoteLearningVersion(version.id)
      await load()
      setNotice(result.promoted
        ? `Paper outcome model v${version.version} was manually promoted for Paper decisions. Live trading remains disarmed.`
        : `Version ${version.version} remains ${result.status}.`)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }

  const modelRuns = runs.filter((run) => run.model === 'Paper Trade Outcome Model')
  const modelVersions = versions.filter((version) => version.model === 'Paper Trade Outcome Model')
  const modelPredictions = predictions.filter((prediction) => prediction.horizon === 'paper-trade')
  const activeVersion = modelVersions.find((v) => (v.status || '').toLowerCase() === 'production')
  const lastRun = modelRuns[0]
  const accuracy = activeVersion?.metrics?.accuracy ?? lastRun?.metrics?.accuracy
  const featureRuns = modelRuns.filter((run) => run.feature_count != null)
  const forwardMetrics = lastRun?.metrics?.forward_shadow_validation
  const pageInfo = PAGE_INFO[view]
  const featureGroups = (readiness?.feature_names ?? []).reduce((groups, name) => {
    const group = name.endsWith('_score')
      ? 'Strategy votes'
      : name.startsWith('volatility_') || ['momentum_pct', 'pcr', 'session_progress'].includes(name)
        ? 'Market context'
        : 'Entry and risk'
    if (!groups[group]) groups[group] = []
    groups[group].push(name)
    return groups
  }, {})

  return (
    <div className="page-block">
      <PageHead
        eyebrow="TRAINING · MODEL LIFECYCLE"
        title={pageInfo.title}
        sub={pageInfo.sub}
        actions={
          <>
            <StatusTag status={activeVersion ? 'online' : 'pending'} text={activeVersion ? 'MODEL ACTIVE' : 'NO ACTIVE MODEL'} />
            <span className="training-updated">
              {readinessError ? 'READINESS STALE' : lastUpdated ? `UPDATED ${lastUpdated.toLocaleTimeString('en-GB')}` : 'LOADING'}
            </span>
            <GhostButton onClick={load} disabled={busy || refreshing}>{refreshing ? 'UPDATING' : 'REFRESH'}</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}

      {view === 'training-overview' && (
        <div className="tab-panel">
          <div className="metric-row">
            <Readout label="ACTIVE MODEL" value={activeVersion?.model ?? '—'} />
            <Readout label="VERSION" value={activeVersion?.version ?? '—'} />
            <Readout label="STATUS" value={(activeVersion?.status ?? 'none').toUpperCase()} tone={activeVersion ? 'pos' : 'warn'} />
            <Readout label="ACCURACY" value={accuracy == null ? '—' : `${(accuracy * 100).toFixed(1)}%`} />
            <Readout label="TRAINING RUNS" value={modelRuns.length} />
            <Readout label="CLOSED PAPER TRADES" value={readinessError ? '—' : (readiness?.total_closed_paper_trades ?? '—')} />
            <Readout label="ELIGIBLE ML LABELS" value={readinessError ? '—' : (readiness?.samples ?? '—')} />
          </div>

          <Plate title="COLLECTION TO PROMOTION" code="CURRENT PIPELINE">
            <PipelineStages
              readiness={readiness}
              runCount={modelRuns.length}
              shadowCount={readiness?.forward_shadow_resolved ?? forwardMetrics?.shadow_samples ?? 0}
              activeVersion={activeVersion}
            />
          </Plate>
          <OutcomeTrainingPlate readiness={readiness} readinessError={readinessError} agentStatus={agentStatus} agentError={agentError} run={lastRun} busy={busy} onTrain={train} onOpenAgent={() => navigate('/?view=ai-activity')} />
          <ShadowMetricsPlate metrics={lastRun?.metrics} />

          <div className="two-col">
            <Plate title="ACTIVE MODEL" code="PRODUCTION">
              {activeVersion ? (
                <Matrix
                  rows={[
                    ['Model', activeVersion.model ?? '—'],
                    ['Version', activeVersion.version],
                    ['Status', (activeVersion.status || '').toUpperCase()],
                    ['Dataset start', lastRun?.dataset_start ?? '—'],
                    ['Dataset end', lastRun?.dataset_end ?? '—'],
                    ['Accuracy', activeVersion.metrics?.accuracy == null ? '—' : num.format(activeVersion.metrics.accuracy)],
                    ['Version created', activeVersion.created_at ? new Date(activeVersion.created_at).toLocaleString('en-GB') : '—'],
                  ]}
                />
              ) : (
                <p className="plate-note">No validated model is active. The strategy agent continues to make decisions without ML filtering. Shadow versions collect prospective Paper forecasts without affecting any Paper or Live order.</p>
              )}
            </Plate>

            <Plate title="LAST TRAINING RUN" code="PIPELINE">
              {lastRun ? (
                <Matrix
                  rows={[
                    ['Status', (lastRun.status || '').toUpperCase()],
                    ['Dataset', `${lastRun.dataset_start ?? '—'} → ${lastRun.dataset_end ?? '—'}`],
                    ['Samples', lastRun.sample_count ?? '—'],
                    ['Features', lastRun.feature_count ?? '—'],
                    ['Started', lastRun.started_at ? new Date(lastRun.started_at).toLocaleString('en-GB') : '—'],
                    ['Finished', lastRun.finished_at ? new Date(lastRun.finished_at).toLocaleString('en-GB') : '—'],
                  ]}
                />
              ) : (
                <p className="plate-note">No training runs recorded.</p>
              )}
            </Plate>
          </div>
        </div>
      )}

      {view === 'historical-data' && (
        <div className="tab-panel">
          <div className="two-col">
            <Plate title="PAPER HISTORY INVENTORY" code="SOURCE OF TRUTH">
              <Matrix
                rows={[
                  ['Closed Paper round trips', readiness?.total_closed_paper_trades ?? '—'],
                  ['Valid frozen entry snapshots', readiness?.closed_with_valid_entry_snapshots ?? '—'],
                  ['Decision-linked completed outcomes', readiness?.completed_linked_trades ?? '—'],
                  ['Eligible labeled examples', readiness?.samples ?? '—'],
                  ['Legacy closes excluded', readiness?.closed_legacy_trades ?? '—'],
                  ['Unresolved or invalid outcomes', readiness?.unresolved_outcomes ?? '—'],
                  ['Ambiguous duplicate groups', readiness?.duplicate_paper_trade_groups ?? '—'],
                ]}
              />
              <p className="plate-note">{paperHistoryGuidance(readiness, agentStatus, agentError)}</p>
            </Plate>
            <Plate title="LAST TRAINING WINDOW" code="MODEL INPUT">
              {lastRun ? (
                <Matrix
                  rows={[
                    ['From', lastRun.dataset_start ?? '—'],
                    ['To', lastRun.dataset_end ?? '—'],
                    ['Samples', lastRun.sample_count ?? '—'],
                    ['Status', (lastRun.status || '—').toUpperCase()],
                    ['Finished', lastRun.finished_at ? new Date(lastRun.finished_at).toLocaleString('en-GB') : '—'],
                  ]}
                />
              ) : (
                <p className="plate-note">No training window exists yet. The page will populate after the sample and class-balance gates pass and you start a manual experiment.</p>
              )}
            </Plate>
            <Plate title="ELIGIBILITY RULES" code={readiness?.feature_schema_version ?? 'SCHEMA'}>
              <p className="plate-note">
                Dataset rows are read from completed, decision-linked Paper trades. The entry snapshot must be immutable and captured before the fill; option execution prices and estimated charges must reconcile. Historical records without that evidence remain visible as legacy history but are never backfilled.
              </p>
              <Matrix
                rows={[
                  ['Source', 'AI-managed Paper round trips'],
                  ['Target', readiness?.label_definition ?? 'Net result after charges'],
                  ['Feature schema', readiness?.feature_schema_version ?? '—'],
                  ['Minimum labeled rows', readiness?.minimum_samples ?? '—'],
                  ['Runs recorded', modelRuns.length],
                ]}
              />
            </Plate>
          </div>
          <RunsPlate runs={modelRuns} showFeatures={false} />
        </div>
      )}

      {view === 'feature-engineering' && (
        <div className="tab-panel">
          <Plate title="FROZEN ENTRY FEATURE SET" code={readiness?.feature_schema_version ?? 'WAITING FOR API'}>
            {Object.keys(featureGroups).length === 0 ? (
              <p className="plate-note">
                {readinessError
                  ? `The feature schema could not be loaded: ${readinessError}`
                  : 'Loading the feature schema from the backend…'}
              </p>
            ) : (
              <div className="training-feature-groups">
                {Object.entries(featureGroups).map(([group, names]) => (
                  <section className="training-feature-group" key={group}>
                    <h3>{group} <span>{names.length}</span></h3>
                    <div className="training-feature-list">
                      {names.map((name) => (
                        <code key={name}>{name}</code>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            )}
            <p className="muted-note">
              {readiness?.feature_names?.length ?? 0} features · {featureRuns.length} historical run{featureRuns.length === 1 ? '' : 's'} reported a feature count. Features are frozen at entry; post-entry prices are not used to reconstruct them.
            </p>
          </Plate>
          <Plate title="ENGINEERING NOTES" code="DERIVED">
            <p className="plate-note">
              Features are derived from the entry decision: option side, confidence, risk/reward, stop and target distance, quorum, market context, session progress, and strategy-engine votes. The label is a completed Paper trade's net P&amp;L after estimated charges; breakeven is retained in history but excluded from the binary training labels.
            </p>
            <Matrix rows={[
              ['Schema', readiness?.feature_schema_version ?? '—'],
              ['Feature count', readiness?.feature_names?.length ?? '—'],
              ['Training examples', readiness?.samples ?? '—'],
              ['Label definition', readiness?.label_definition ?? '—'],
            ]} />
          </Plate>
        </div>
      )}

      {view === 'model-training' && (
        <div className="tab-panel">
          <Plate title="TRAINING GATES" code={readiness?.ready ? 'ALL GATES PASSED' : 'WAITING FOR DATA'}>
            <Matrix rows={[
              ['Eligible labeled rows', `${readiness?.samples ?? '—'} / ${readiness?.minimum_samples ?? '—'}`],
              ['Profitable examples', readiness?.training_eligibility?.profitable ?? '—'],
              ['Losing examples', readiness?.training_eligibility?.losing ?? '—'],
              ['Minimum in each class', readiness?.training_eligibility?.minimum_per_class ?? '—'],
              ['Chronological validation', readiness?.training_eligibility?.reason ?? 'Loading eligibility…'],
              ['Training behavior', 'Manual only · new version remains shadow'],
            ]} />
          </Plate>
          <OutcomeTrainingPlate readiness={readiness} readinessError={readinessError} agentStatus={agentStatus} agentError={agentError} run={lastRun} busy={busy} onTrain={train} onOpenAgent={() => navigate('/?view=ai-activity')} />
          <RunsPlate runs={modelRuns} />
        </div>
      )}

      {view === 'model-evaluation' && (
        <div className="tab-panel">
          <Plate title="WHAT THE METRICS MEAN" code={forwardMetrics ? 'FORWARD EVIDENCE AVAILABLE' : 'AWAITING RESULTS'}>
            <p className="plate-note">
              Historical walk-forward metrics compare predictions on chronological holdout rows with a majority-class baseline. They are diagnostic, not proof of live performance. Promotion is considered only after prospective Paper shadow outcomes meet the separate sample, session, class-balance, and economic checks.
            </p>
            <Matrix rows={[
              ['Latest training run', lastRun?.status?.toUpperCase() ?? 'none'],
              ['Walk-forward folds', lastRun?.metrics?.validation_folds ?? '—'],
              ['Future shadow outcomes', readiness?.forward_shadow_resolved ?? forwardMetrics?.shadow_samples ?? 0],
              ['Promotion eligible', forwardMetrics?.promotion_eligible ? 'YES · MANUAL ACTION REQUIRED' : 'NO'],
            ]} />
          </Plate>
          <ShadowMetricsPlate metrics={lastRun?.metrics} />
          <ModelsPlate models={models} busy={busy} onEvaluate={evaluate} />
          <PredictionsPlate predictions={modelPredictions} />
        </div>
      )}

      {view === 'learning-progress' && (
        <div className="tab-panel">
          <div className="metric-row">
            <Readout label="ACTIVE VERSION" value={activeVersion?.version ?? '—'} tone={activeVersion ? 'pos' : 'warn'} />
            <Readout label="VERSIONS" value={modelVersions.length} />
            <Readout label="ACCURACY" value={accuracy == null ? '—' : `${(accuracy * 100).toFixed(1)}%`} />
            <Readout label="PREDICTIONS" value={predictions.length} />
          </div>
          <Plate title="PIPELINE CHECKPOINTS" code={readiness?.status ?? 'CHECKING'}>
            <PipelineStages
              readiness={readiness}
              runCount={modelRuns.length}
              shadowCount={readiness?.forward_shadow_resolved ?? forwardMetrics?.shadow_samples ?? 0}
              activeVersion={activeVersion}
            />
          </Plate>
          <OutcomeTrainingPlate readiness={readiness} readinessError={readinessError} agentStatus={agentStatus} agentError={agentError} run={lastRun} busy={busy} onTrain={train} onOpenAgent={() => navigate('/?view=ai-activity')} />
          <VersionsPlate versions={modelVersions} busy={busy} onPromote={promote} />
        </div>
      )}
    </div>
  )
}
