import { useCallback, useEffect, useState } from 'react'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag, statusText } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

const TIMEFRAMES = ['1m', '5m', '15m', '30m', '1h', '1D']
const DIRECTIONS = ['long', 'short', 'both']
const OPERATORS = [
  ['gt', '>'],
  ['gte', '>='],
  ['lt', '<'],
  ['lte', '<='],
  ['cross_above', 'crosses above'],
  ['cross_below', 'crosses below'],
  ['between', 'between'],
]
const STATUS_TAG = {
  research: 'pending',
  validated: 'configured',
  enabled: 'online',
  disabled: 'not_started',
  archived: 'locked',
}
const BLANK_FORM = { name: '', description: '', timeframe: '5m', direction: 'long' }

function toPayload(conditions) {
  return conditions.map((row, index) => {
    let value = row.raw
    if (row.operator === 'between') {
      value = String(row.raw)
        .split(',')
        .map((part) => Number(part.trim()))
        .filter((part) => !Number.isNaN(part))
    } else {
      const numeric = Number(row.raw)
      value = row.raw !== '' && !Number.isNaN(numeric) ? numeric : row.raw
    }
    return {
      indicator: row.indicator,
      operator: row.operator,
      value,
      group_no: 1,
      sort_order: index + 1,
    }
  })
}

function fromDetail(detail) {
  return (detail.conditions_detail ?? []).map((row) => ({
    indicator: row.indicator,
    operator: row.operator,
    raw: Array.isArray(row.value) ? row.value.join(', ') : String(row.value ?? ''),
  }))
}

export default function Strategies() {
  const [list, setList] = useState([])
  const [selected, setSelected] = useState(null)
  const [form, setForm] = useState(BLANK_FORM)
  const [conditions, setConditions] = useState([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [validation, setValidation] = useState(null)

  const loadList = useCallback(async () => {
    try {
      const data = await api.strategies()
      setList(data.strategies ?? [])
      setError(null)
    } catch (cause) {
      setError(errorText(cause, 'Strategies could not be loaded.'))
    } finally {
      setLoading(false)
    }
  }, [])

  const open = useCallback(async (id) => {
    try {
      const detail = await api.strategy(id)
      setSelected(detail)
      setForm({
        name: detail.name,
        description: detail.description ?? '',
        timeframe: detail.timeframe ?? '5m',
        direction: detail.direction ?? 'long',
      })
      setConditions(fromDetail(detail))
      setValidation(null)
      setNotice(null)
      setError(null)
    } catch (cause) {
      setError(errorText(cause, 'Strategy could not be loaded.'))
    }
  }, [])

  useEffect(() => {
    loadList()
  }, [loadList])

  useEffect(() => {
    if (!selected && list.length) open(list[0].id)
  }, [list, selected, open])

  const startNew = () => {
    setSelected(null)
    setForm(BLANK_FORM)
    setConditions([{ indicator: 'CLOSE', operator: 'gt', value: 0, raw: '' }])
    setValidation(null)
    setNotice(null)
    setError(null)
  }

  const run = async (label, action, message) => {
    setBusy(label)
    setError(null)
    setNotice(null)
    try {
      const result = await action()
      if (message) setNotice(message(result))
      await loadList()
      return result
    } catch (cause) {
      setError(errorText(cause))
      return null
    } finally {
      setBusy('')
    }
  }

  const save = () =>
    run(
      'save',
      async () => {
        const payload = { ...form, description: form.description || null }
        const saved = selected
          ? await api.updateStrategy(selected.id, payload)
          : await api.createStrategy(payload)
        const detail = await api.setStrategyConditions(saved.id, toPayload(conditions))
        setSelected(detail)
        setForm({
          name: detail.name,
          description: detail.description ?? '',
          timeframe: detail.timeframe ?? '5m',
          direction: detail.direction ?? 'long',
        })
        setConditions(fromDetail(detail))
        return detail
      },
      () => 'Strategy saved with its conditions.',
    )

  const validate = () =>
    run(
      'validate',
      async () => {
        if (!selected) throw new Error('Save the strategy first.')
        const result = await api.validateStrategy(selected.id)
        setValidation(result)
        setSelected(result.strategy)
        return result
      },
      (result) => (result.ok ? 'Validation passed.' : 'Validation failed.'),
    )

  const toggleStatus = () =>
    run(
      'status',
      async () => {
        if (!selected) throw new Error('Save the strategy first.')
        const next = selected.status === 'enabled' ? 'disabled' : 'enabled'
        const detail = await api.setStrategyStatus(selected.id, next)
        setSelected(detail)
        return detail
      },
      (detail) => `Strategy is now ${detail.status.toUpperCase()}.`,
    )

  const remove = () => {
    if (!selected) return
    if (!window.confirm(`Delete strategy "${selected.name}"? This cannot be undone.`)) return
    run(
      'delete',
      async () => {
        await api.deleteStrategy(selected.id)
        setSelected(null)
        setForm(BLANK_FORM)
        setConditions([])
        return {}
      },
      () => 'Strategy deleted.',
    )
  }

  const updateCondition = (index, patch) => {
    setConditions((current) =>
      current.map((row, position) => (position === index ? { ...row, ...patch } : row)),
    )
  }

  const performance = selected?.performance

  return (
    <div className="page-block">
      <PageHead
        eyebrow="STRATEGY MASTER · SM-04"
        title="STRATEGY MASTER"
        sub="Define entry conditions, validate them and control which strategies are enabled. Signals are evaluated by the local engine and backtester — nothing here places an order."
        actions={
          <>
            <GhostButton onClick={loadList} disabled={busy === 'refresh'}>
              {loading ? 'LOADING' : 'REFRESH'}
            </GhostButton>
            <GhostButton onClick={startNew}>NEW STRATEGY</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}

      <div className="two-col">
        <Plate title="REGISTRY" code={`${list.length} STRATEGIES`}>
          {list.length === 0 && !loading ? (
            <p className="plate-note">
              No strategies yet. Create one, add entry conditions, then validate and enable it.
            </p>
          ) : (
            <div className="list-rail">
              {list.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={`list-item ${selected?.id === item.id ? 'active' : ''}`}
                  onClick={() => open(item.id)}
                >
                  <span>
                    <strong>{item.name}</strong>
                    <small>
                      {item.timeframe?.toUpperCase()} · {item.conditions} CONDITION(S)
                    </small>
                  </span>
                  <StatusTag status={STATUS_TAG[item.status] ?? 'pending'} text={statusText(item.status?.toUpperCase())} />
                </button>
              ))}
            </div>
          )}
        </Plate>

        <Plate
          title={selected ? selected.name.toUpperCase() : 'NEW STRATEGY'}
          code={selected ? `v${selected.version}` : 'DRAFT'}
          right={
            selected && (
              <StatusTag status={STATUS_TAG[selected.status] ?? 'pending'} text={statusText(selected.status?.toUpperCase())} />
            )
          }
        >
          <div className="form-grid">
            <label className="field wide">
              <span>NAME</span>
              <input
                value={form.name}
                maxLength={120}
                onChange={(event) => setForm({ ...form, name: event.target.value })}
                placeholder="EMA pullback continuation"
              />
            </label>
            <label className="field wide">
              <span>DESCRIPTION</span>
              <textarea
                value={form.description}
                maxLength={2000}
                onChange={(event) => setForm({ ...form, description: event.target.value })}
                placeholder="What the strategy does and when it should not trade."
              />
            </label>
            <label className="field">
              <span>TIMEFRAME</span>
              <select
                value={form.timeframe}
                onChange={(event) => setForm({ ...form, timeframe: event.target.value })}
              >
                {TIMEFRAMES.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>DIRECTION</span>
              <select
                value={form.direction}
                onChange={(event) => setForm({ ...form, direction: event.target.value })}
              >
                {DIRECTIONS.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="plate-line" />
          <span className="plate-title">ENTRY CONDITIONS</span>
          <p className="muted-note">
            Indicators: CLOSE, OPEN, HIGH, LOW, VOLUME, SMA_n, EMA_n, RSI_n, ATR_n, SUPERTREND_n, VWAP, MACD, MACD_SIGNAL, PCR, OI.
            Use a number or another indicator as the threshold.
          </p>

          {conditions.length === 0 && (
            <p className="plate-note">No conditions yet — add at least one before enabling.</p>
          )}

          {conditions.map((row, index) => (
            <div className="cond-row" key={index}>
              <label className="field">
                <span>INDICATOR</span>
                <input
                  value={row.indicator}
                  onChange={(event) => updateCondition(index, { indicator: event.target.value })}
                  placeholder="EMA_21"
                />
              </label>
              <label className="field">
                <span>OPERATOR</span>
                <select
                  value={row.operator}
                  onChange={(event) => updateCondition(index, { operator: event.target.value })}
                >
                  {OPERATORS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>VALUE</span>
                <input
                  value={row.raw}
                  onChange={(event) => updateCondition(index, { raw: event.target.value })}
                  placeholder={row.operator === 'between' ? '100, 200' : 'CLOSE or 70'}
                />
              </label>
              <GhostButton onClick={() => setConditions(conditions.filter((_, i) => i !== index))}>
                REMOVE
              </GhostButton>
            </div>
          ))}

          <div className="form-actions">
            <GhostButton
              onClick={() =>
                setConditions([
                  ...conditions,
                  { indicator: 'RSI_14', operator: 'lt', value: 0, raw: '70' },
                ])
              }
            >
              ADD CONDITION
            </GhostButton>
            <GhostButton onClick={save} disabled={busy === 'save' || !form.name.trim()}>
              {busy === 'save' ? 'SAVING' : 'SAVE STRATEGY'}
            </GhostButton>
            <GhostButton onClick={validate} disabled={!selected || busy === 'validate'}>
              {busy === 'validate' ? 'VALIDATING' : 'VALIDATE'}
            </GhostButton>
            <GhostButton onClick={toggleStatus} disabled={!selected || busy === 'status'}>
              {selected?.status === 'enabled' ? 'DISABLE' : 'ENABLE'}
            </GhostButton>
            <GhostButton onClick={remove} disabled={!selected || busy === 'delete'}>
              DELETE
            </GhostButton>
          </div>

          {validation && (
            <div className={`notice ${validation.ok ? 'ok' : 'bad'}`}>
              {validation.ok
                ? 'All conditions are structurally valid.'
                : validation.errors.join(' ')}
            </div>
          )}

          {performance && (
            <>
              <div className="plate-line" />
              <span className="plate-title">LATEST PERFORMANCE · {performance.window.toUpperCase()}</span>
              <div className="metric-row">
                <Readout label="TRADES" value={performance.trades} />
                <Readout
                  label="WIN RATE"
                  value={performance.win_rate == null ? '—' : `${(performance.win_rate * 100).toFixed(1)}%`}
                />
                <Readout
                  label="NET P&L"
                  value={performance.net_pnl == null ? '—' : performance.net_pnl.toFixed(2)}
                  tone={(performance.net_pnl ?? 0) < 0 ? 'neg' : 'pos'}
                />
                <Readout
                  label="PROFIT FACTOR"
                  value={performance.profit_factor == null ? '—' : performance.profit_factor.toFixed(2)}
                />
                <Readout
                  label="MAX DD"
                  value={performance.max_drawdown == null ? '—' : performance.max_drawdown.toFixed(2)}
                />
              </div>
            </>
          )}

          {selected && (
            <Matrix
              rows={[
                ['Backtests', String(selected.backtests ?? 0)],
                ['Updated', selected.updated_at ? new Date(selected.updated_at).toLocaleString() : '—'],
                ['Production', selected.is_production ? 'YES' : 'NO'],
              ]}
            />
          )}
        </Plate>
      </div>
    </div>
  )
}
