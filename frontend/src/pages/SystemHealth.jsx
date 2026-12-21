import { GhostButton, Matrix, PageHead, Plate, StatusTag } from '../ui'
import { useCommandData } from '../data'

export default function SystemHealth({ embedded = false }) {
  const { health, guards, loading, refresh, error } = useCommandData()
  const liveEnabled = guards?.live_trading_enabled && guards?.mode?.toLowerCase() === 'live'

  return (
    <div className="page-block">
      {!embedded && (
        <PageHead
          eyebrow="SYSTEM HEALTH · SH-15"
          title="DECK DIAGNOSTICS"
          sub="Live component probes. Unavailable services are reported, never simulated."
          actions={
            <>
              <StatusTag status={health?.status ?? 'offline'} />
              <GhostButton onClick={refresh}>{loading ? 'PROBING' : 'RE-PROBE'}</GhostButton>
            </>
          }
        />
      )}

      {error && <p className="inline-alert">Probe link degraded. Last known diagnostics are shown.</p>}

      <div className="health-layout">
        <Plate
          title="COMPONENT PROBES"
          code={health ? `SCAN ${new Date(health.checked_at).toLocaleTimeString('en-GB', { hour12: false })}` : 'AWAITING SCAN'}
          className="health-probes"
        >
          <div className="probe-table">
            <div className="probe-row probe-head mono">
              <span>COMPONENT</span>
              <span>STATE</span>
              <span>DETAIL</span>
              <span>LAT</span>
            </div>
            {(health?.components ?? []).map((component) => (
              <div className="probe-row" key={component.name}>
                <span className="probe-name">{component.name}</span>
                <span><StatusTag status={component.status} /></span>
                <span className="probe-detail">{component.detail}</span>
                <span className="mono probe-lat">
                  {component.latency_ms != null ? `${component.latency_ms}ms` : '—'}
                </span>
              </div>
            ))}
            {!health && <p className="probe-empty mono">AWAITING FIRST PROBE…</p>}
          </div>
        </Plate>

        <Plate title="EXECUTION GUARDS" code={guards?.mode?.toUpperCase() ?? 'PAPER'} className="health-guards">
          <p className="guard-banner">
            <span className="mono">{liveEnabled ? 'LIVE ORDERS AVAILABLE' : 'LIVE ORDERS DISABLED'}</span>
            {liveEnabled
              ? 'Arm after all checks pass.'
              : 'Live orders require KARNA_LIVE_TRADING_ENABLED=true and KARNA_TRADING_MODE=live.'}
          </p>
          <ul className="guard-list">
            {(guards?.guards ?? []).map((guard) => (
              <li key={guard.name}>
                <span>{guard.name}</span>
                <span className={`guard-state guard-${guard.state}`}>{guard.state.replace(/_/g, ' ').toUpperCase()}</span>
              </li>
            ))}
          </ul>
          <Matrix
            rows={[
              ['Confirmation phrase', guards?.live_confirmation_phrase ?? 'LIVE TRADE'],
              ['Kill switch', guards?.kill_switch_available ? 'AVAILABLE' : 'NOT BUILT'],
              ['Build stage', guards?.build_stage ?? 'core-shell'],
              ['Environment', guards?.environment ?? 'development'],
            ]}
          />
        </Plate>
      </div>

      <Plate title="BUILD SCOPE" code="HONEST STATUS" className="scope-panel">
        <div className="scope-grid">
          <div className="scope-col">
            <h3>DELIVERED · CLEAN ROOM v2</h3>
            <ul>
              <li>Node.js + Express service with session-gated REST API</li>
              <li>New PostgreSQL schema (karna_rebuild) with SQL migrations</li>
              <li>Daily IST access code, CSRF, throttling, session expiry</li>
              <li>New market-data engine: WebSocket + REST quotes, live candles, freshness</li>
              <li>Deterministic signals, capital-based option selection, risk and Paper execution</li>
              <li>Backtesting, training pipeline, reporting, local Ollama explanations</li>
            </ul>
          </div>
          <div className="scope-col">
            <h3>LIMITS · HONEST STATUS</h3>
            <ul>
              <li>Historical option candles need Angel One access and are rate-limited</li>
              <li>Broker option Greeks/IV are shown only when supplied; never estimated</li>
              <li>Live trading stays disabled by configuration until explicitly enabled and armed</li>
              <li>Outcome model is promoted only after forward shadow evidence</li>
              <li>Transcript knowledge and desktop notifications are not part of v2</li>
            </ul>
          </div>
        </div>
      </Plate>
    </div>
  )
}
