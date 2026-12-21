import { useCallback, useEffect, useState } from 'react'
import { GhostButton, Matrix, PageHead, Plate, Readout, StatusTag } from '../ui'
import { api } from '../api'
import { errorText } from '../errors'

const TAG = { 'BUY CE': 'online', 'BUY PE': 'online', 'NO TRADE': 'pending' }

export default function Intelligence() {
  const [context, setContext] = useState(null)
  const [strategies, setStrategies] = useState([])
  const [decisions, setDecisions] = useState([])
  const [strategyId, setStrategyId] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const load = useCallback(async () => {
    try {
      const [ctx, list, history] = await Promise.all([
        api.intelligenceContext(),
        api.strategies(),
        api.intelligenceDecisions(),
      ])
      setContext(ctx)
      setStrategies(list.strategies ?? [])
      setDecisions(history.decisions ?? [])
      setError(null)
    } catch (cause) {
      setError(errorText(cause, 'Intelligence context could not be loaded.'))
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const decide = async () => {
    setBusy('decide')
    setError(null)
    setNotice(null)
    try {
      const result = await api.intelligenceDecide(strategyId ? Number(strategyId) : null)
      setNotice(`Decision recorded: ${result.decision} (confidence ${(result.confidence * 100).toFixed(0)}%).`)
      await load()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="page-block">
      <PageHead
        eyebrow="AI INTELLIGENCE CENTRE · IC-03"
        title="INTELLIGENCE CENTRE"
        sub="A decision is derived only from stored chain snapshots, market context and the newest NIFTY tick. If the evidence is missing the engine refuses and names what it needs."
        actions={
          <>
            <StatusTag status={context?.complete ? 'online' : 'degraded'} text={context?.complete ? 'CONTEXT COMPLETE' : 'PARTIAL DATA'} />
            <GhostButton onClick={load}>REFRESH</GhostButton>
          </>
        }
      />

      {error && <p className="inline-alert">{error}</p>}
      {notice && <p className="notice ok">{notice}</p>}

      <div className="two-col">
        <Plate title="CONTEXT" code={context?.underlying ?? 'NIFTY'}>
          <div className="metric-row">
            <Readout label="SPOT" value={context?.spot == null ? 'Nil' : context.spot.toFixed(2)} sub={context?.spot_at ? new Date(context.spot_at).toLocaleString('en-GB', { hour12: false }) : 'no tick stored'} />
            <Readout label="PCR" value={context?.pcr == null ? 'Nil' : context.pcr.toFixed(3)} />
            <Readout label="ATM STRIKE" value={context?.atm_strike ?? '—'} />
          </div>
          <Matrix
            rows={[
              ['ATM IV', context?.atm_iv == null ? '—' : `${context.atm_iv.toFixed(2)}%`],
              ['CE OI total', context?.total_ce_oi ?? '—'],
              ['PE OI total', context?.total_pe_oi ?? '—'],
              ['Snapshot at', context?.snapshot_at ? new Date(context.snapshot_at).toLocaleString('en-GB', { hour12: false }) : 'NOT CAPTURED'],
              ['Context trend', context?.trend ?? 'NOT STORED'],
            ]}
          />
          {context?.missing?.length > 0 && (
            <p className="notice">Missing: {context.missing.join('; ')}.</p>
          )}

          <div className="plate-line" />
          <label className="field">
            <span>ATTACH STRATEGY (OPTIONAL)</span>
            <select value={strategyId} onChange={(event) => setStrategyId(event.target.value)}>
              <option value="">none</option>
              {strategies.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <div className="form-actions">
            <GhostButton onClick={decide} disabled={busy === 'decide'}>
              {busy === 'decide' ? 'COMPUTING' : 'COMPUTE DECISION'}
            </GhostButton>
          </div>
          <p className="muted-note">
            Rule-based: PCR band plus stored context trend. Stop and target percentages come from the
            active risk profile; an entry price needs a live quote for the chosen contract.
          </p>
        </Plate>

        <Plate title="DECISION LOG" code={`${decisions.length} RECORDED`}>
          {decisions.length === 0 ? (
            <p className="plate-note">No decisions have been computed yet.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="data-row data-head" style={{ gridTemplateColumns: '1fr .7fr .6fr 1.2fr' }}>
                <span style={{ textAlign: 'left' }}>TIME</span>
                <span>DECISION</span>
                <span>CONF</span>
                <span>STATUS</span>
              </div>
              {decisions.map((row) => (
                <div key={row.id} className="chat-msg assistant" style={{ borderLeftWidth: 3 }}>
                  <small>
                    {new Date(row.ts).toLocaleString('en-GB', { hour12: false })} ·{' '}
                    {row.decision} · {(row.confidence * 100).toFixed(0)}% confidence · {row.status}
                  </small>
                  <p>{row.reasons.join(' ')}</p>
                  {row.invalidations?.length > 0 && (
                    <div className="chat-sources">INVALIDATION: {row.invalidations.join(' ')}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </Plate>
      </div>
    </div>
  )
}
