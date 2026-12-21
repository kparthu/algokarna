import { useCallback, useEffect, useState } from 'react'
import { GhostButton, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

const BLANK = { name: 'Paper Trade Outcome Model', task: 'trade_outcome', framework: 'local_logistic' }

export default function Learning() {
  const [models, setModels] = useState([])
  const [runs, setRuns] = useState([])
  const [versions, setVersions] = useState([])
  const [predictions, setPredictions] = useState([])
  const [form, setForm] = useState(BLANK)
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const load = useCallback(async () => {
    try {
      const [modelData, runData, versionData, predictionData] = await Promise.all([
        api.learningModels(),
        api.learningRuns(),
        api.learningVersions(),
        api.learningPredictions(),
      ])
      setModels(modelData.models ?? [])
      setRuns(runData.runs ?? [])
      setVersions(versionData.versions ?? [])
      setPredictions(predictionData.predictions ?? [])
      setSelected((current) => current || String(modelData.models?.[0]?.id ?? ''))
      setError(null)
    } catch (cause) {
      setError(errorText(cause, 'Learning data could not be loaded.'))
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const create = async () => {
    setBusy('create')
    setError(null)
    setNotice(null)
    try {
      const model = await api.createLearningModel(form)
      setForm(BLANK)
      setSelected(String(model.id))
      await load()
      setNotice(`Model "${model.name}" registered.`)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const evaluate = async () => {
    setBusy('run')
    setError(null)
    setNotice(null)
    try {
      const result = await api.runLearningEvaluation(Number(selected))
      await load()
      const forward = result.metrics?.forward_shadow_validation ?? {}
      const economics = forward.economics ?? {}
      const base = economics.strategy_without_model ?? {}
      const assisted = economics.model_assisted_strategy ?? {}
      setNotice(
        `Reviewed ${forward.shadow_samples ?? 0} future Paper shadow trades. Strategy net P&L: ₹${base.net_pnl ?? '—'}; model-assisted net P&L: ₹${assisted.net_pnl ?? '—'}. ${result.promotion?.manual_action_required ? 'Validation gates passed; the version is still shadow-only until you explicitly promote it.' : 'Promotion gates were not met; the version remains shadow-only.'}`,
      )
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  const promote = async (version) => {
    setBusy(`promote-${version.id}`)
    setError(null)
    setNotice(null)
    try {
      const result = await api.promoteLearningVersion(version.id)
      await load()
      setNotice(
        result.promoted
          ? `Version ${version.version} was manually promoted. It can filter Paper entries only; Live entries remain unaffected.`
          : `Version ${version.version} remains ${result.status}.`,
      )
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="page-block">
      <PageHead
        eyebrow="AI LEARNING CENTRE · AL-05"
        title="LEARNING CENTRE"
        sub="Paper-outcome model registry, expanding walk-forward diagnostics, and prospective Paper-only shadow history. Promotion is never automatic."
        actions={
          <>
            <StatusTag status={models.length ? 'configured' : 'not_configured'} text={models.length ? `${models.length} MODELS` : 'NO MODELS'} />
            <GhostButton onClick={load}>REFRESH</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}

      <div className="two-col">
        <Plate title="REGISTRY" code="MODELS">
          <div className="form-grid">
            <label className="field wide">
              <span>MODEL NAME</span>
              <input
                value={form.name}
                maxLength={120}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="Paper Trade Outcome Model"
              />
            </label>
            <label className="field">
              <span>TASK</span>
              <select value={form.task} onChange={(event) => setForm({ ...form, task: event.target.value })}>
                {['trade_outcome'].map((item) => (
                  <option key={item} value={item}>{item}</option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>FRAMEWORK</span>
              <input value={form.framework} onChange={(event) => setForm({ ...form, framework: event.target.value })} />
            </label>
          </div>
          <div className="form-actions">
            <GhostButton onClick={create} disabled={busy === 'create' || !form.name.trim()}>
              {busy === 'create' ? 'SAVING' : 'REGISTER MODEL'}
            </GhostButton>
          </div>

          <div className="plate-line" />
          {models.length === 0 ? (
            <p className="plate-note">No models registered.</p>
          ) : (
            <div className="list-rail">
              {models.map((model) => (
                <button
                  type="button"
                  key={model.id}
                  className={`list-item ${selected === String(model.id) ? 'active' : ''}`}
                  onClick={() => setSelected(String(model.id))}
                >
                  <span>
                    <strong>{model.name}</strong>
                    <small>{model.task.toUpperCase()} · {model.versions} VERSION(S)</small>
                  </span>
                  <StatusTag status="configured" text={model.production_version ? `PROD v${model.production_version}` : 'RESEARCH'} />
                </button>
              ))}
            </div>
          )}

          <div className="form-actions">
            <GhostButton onClick={evaluate} disabled={!selected || busy === 'run'}>
              {busy === 'run' ? 'EVALUATING' : 'RUN EVALUATION'}
            </GhostButton>
          </div>
          <p className="muted-note">
            Training and evaluation are manual. New predictions are stored prospectively in Paper shadow mode and never influence Paper or Live decisions. Promotion requires future after-cost validation and a separate explicit action.
          </p>
        </Plate>

        <div>
          <Plate title="MODEL VERSIONS" code={`${versions.length}`}>
            {versions.length === 0 ? (
              <p className="plate-note">No versions yet. Start an experimental training run after the genuine Paper sample and class-balance checks pass.</p>
            ) : (
              <div className="data-table">
                <div className="data-row data-head" style={{ gridTemplateColumns: '1.2fr .4fr .6fr .8fr 1.2fr' }}>
                  <span style={{ textAlign: 'left' }}>MODEL</span>
                  <span>VER</span>
                  <span>ACC</span>
                  <span>STATUS</span>
                  <span>ACTION</span>
                </div>
                {versions.map((row) => (
                  <div className="data-row" key={row.id} style={{ gridTemplateColumns: '1.2fr .4fr .6fr .8fr 1.2fr' }}>
                    <span style={{ textAlign: 'left' }}>{row.model}</span>
                    <span>v{row.version}</span>
                    <span>{row.metrics?.accuracy == null ? '—' : `${(row.metrics.accuracy * 100).toFixed(1)}%`}</span>
                    <span>{row.status === 'validated' && row.metrics?.promotion_eligible ? 'VALIDATED' : row.status.toUpperCase()}</span>
                    <span>
                      {row.status === 'validated' && row.metrics?.promotion_eligible ? (
                        <GhostButton onClick={() => promote(row)} disabled={busy !== ''}>
                          {busy === `promote-${row.id}` ? 'PROMOTING' : 'PROMOTE TO PAPER'}
                        </GhostButton>
                      ) : '—'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </Plate>

          <Plate title="EVALUATION RUNS" code={`${runs.length}`}>
            {runs.length === 0 ? (
              <p className="plate-note">No evaluation runs recorded.</p>
            ) : (
              <div className="data-table">
                <div className="data-row data-head" style={{ gridTemplateColumns: '1.6fr .6fr .7fr .7fr 1fr' }}>
                  <span style={{ textAlign: 'left' }}>MODEL</span>
                  <span>SAMPLES</span>
                  <span>ACCURACY</span>
                  <span>STATUS</span>
                  <span>FINISHED</span>
                </div>
                {runs.map((row) => (
                  <div className="data-row" key={row.id} style={{ gridTemplateColumns: '1.6fr .6fr .7fr .7fr 1fr' }}>
                    <span style={{ textAlign: 'left' }}>{row.model}</span>
                    <span>{row.sample_count}</span>
                    <span>{row.metrics?.accuracy == null ? '—' : `${(row.metrics.accuracy * 100).toFixed(1)}%`}</span>
                    <span>{row.status.toUpperCase()}</span>
                    <span>{row.finished_at ? new Date(row.finished_at).toLocaleString('en-GB', { hour12: false }) : '—'}</span>
                  </div>
                ))}
              </div>
            )}
          </Plate>

          <Plate title="PREDICTIONS" code={`${predictions.length}`}>
            <div className="metric-row">
              <Readout label="RECORDED" value={predictions.length} />
              <Readout label="RESOLVED" value={predictions.filter((row) => row.actual_outcome).length} />
            </div>
            {predictions.length === 0 ? (
              <p className="plate-note">
                No prospective shadow forecasts recorded. Train a version manually after enough closed, decision-linked Paper trades have accumulated.
              </p>
            ) : (
              <div className="data-table">
                <div className="data-row data-head" style={{ gridTemplateColumns: '1fr .7fr .7fr .8fr 1fr' }}>
                  <span style={{ textAlign: 'left' }}>WHEN</span>
                  <span>HORIZON</span>
                  <span>PREDICTION</span>
                  <span>CONF</span>
                  <span>OUTCOME</span>
                </div>
                {predictions.map((row) => (
                  <div className="data-row" key={row.id} style={{ gridTemplateColumns: '1fr .7fr .7fr .8fr 1fr' }}>
                    <span style={{ textAlign: 'left' }}>{new Date(row.ts).toLocaleDateString('en-GB')}</span>
                    <span>{row.horizon}</span>
                    <span>{row.profit_probability == null ? '—' : `${(row.profit_probability * 100).toFixed(1)}%`}</span>
                    <span>{row.confidence == null ? '—' : `${(row.confidence * 100).toFixed(0)}%`}</span>
                    <span>{row.actual_outcome == null ? 'PENDING' : `${row.actual_outcome.label ?? '—'} · ₹${row.actual_outcome.net_pnl ?? '—'}`}</span>
                  </div>
                ))}
              </div>
            )}
          </Plate>
        </div>
      </div>
    </div>
  )
}
