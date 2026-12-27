import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { api } from './api'
import { useAgentStream } from './agentStream'
import { useCommandData } from './data'
import { useModeLoaderReducedMotion } from './modeMotion'

const ModeTransitionContext = createContext(null)

export function useModeTransition() {
  return useContext(ModeTransitionContext)
}

const VALID_MODES = ['paper', 'live']

const STEP_LABELS = {
  live: [
    'Validate LIVE mode request',
    'Authorize LIVE and load Angel One RMS capital',
    'Refresh risk limits and capital calculations',
    'Sync P&L, trades and live configuration',
    'Confirm backend LIVE activation',
  ],
  paper: [
    'Validate PAPER mode request',
    'Confirm PAPER and load paper ledger capital',
    'Refresh risk limits and capital calculations',
    'Sync P&L, trades and paper configuration',
    'Confirm backend PAPER activation',
  ],
}

const SUCCESS_ALERTS = {
  live: {
    badge: 'LIVE MODE ACTIVATED',
    message: 'Live trading mode activated successfully. Angel One LIVE account is now active.',
  },
  paper: {
    badge: 'PAPER MODE ACTIVATED',
    message: 'Paper trading mode activated successfully. Paper trading environment is now active.',
  },
}

const SUCCESS_ANIMATION_MS = 560
const ERROR_ANIMATION_MS = 380

const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms))
const waitForAnimation = (ms, reduced) => (reduced ? Promise.resolve() : wait(ms))

export function ModeTransitionProvider({ children }) {
  const {
    respectReducedMotion,
    systemReduced,
    reduceLoaderMotion,
    setRespectReducedMotion,
  } = useModeLoaderReducedMotion()
  const { status: agentStatus, refresh: refreshAgent, setPendingMode } = useAgentStream()
  const { summary, refresh: refreshCommandData } = useCommandData()
  const [transition, setTransition] = useState(null)
  const [toast, setToast] = useState(null)
  const switchingRef = useRef(false)
  const toastTimerRef = useRef(null)
  const loaderRef = useRef(null)
  const previousFocusRef = useRef(null)
  const riskCacheRef = useRef(null)
  const lastLivePhraseRef = useRef(null)
  const modeRef = useRef('paper')
  const reduceLoaderMotionRef = useRef(reduceLoaderMotion)
  modeRef.current = agentStatus?.mode ?? summary?.mode ?? modeRef.current
  reduceLoaderMotionRef.current = reduceLoaderMotion

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = null
    setToast(null)
  }, [])

  const showToast = useCallback((next) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    setToast(next)
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null
      setToast(null)
    }, next.tone === 'error' ? 12000 : 9000)
  }, [])

  useEffect(() => () => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
  }, [])

  const consumeRiskPrefetch = useCallback((mode) => {
    const cached = riskCacheRef.current
    if (!cached || cached.mode !== mode) return null
    riskCacheRef.current = null
    if (Date.now() - cached.at > 20000) return null
    return cached
  }, [])

  const switchMode = useCallback(async (requestedMode, phrase = null) => {
    if (switchingRef.current) {
      return { ok: false, busy: true, error: 'A mode switch is already in progress.' }
    }
    const target = String(requestedMode ?? '').toLowerCase()
    const validTarget = VALID_MODES.includes(target)
    const previousMode = modeRef.current === 'live' ? 'live' : 'paper'
    switchingRef.current = true
    riskCacheRef.current = null
    setPendingMode(validTarget ? target : null)
    let backendChanged = false
    let backendMode = previousMode

    setTransition({
      target: validTarget ? target : previousMode,
      requestedTarget: target,
      previousMode,
      stage: 0,
      phase: 'loading',
    })

    const enterStage = (stage) => {
      setTransition((current) => (current ? { ...current, stage } : current))
    }

    try {
      if (!validTarget) throw new Error('Mode must be PAPER or LIVE.')

      enterStage(1)
      const activation = await api.setAgentMode(target, phrase ?? null)
      backendChanged = true
      backendMode = activation?.mode || target
      if (!activation?.ok || activation?.mode !== target) {
        throw new Error(`Backend did not confirm ${target.toUpperCase()} mode.`)
      }
      if (target === 'live' && activation.live_armed !== true) {
        throw new Error('Backend did not arm LIVE execution.')
      }
      if (target === 'live' && phrase) lastLivePhraseRef.current = phrase

      enterStage(2)
      const [limits, exposure, performance, agentConfig, status] = await Promise.all([
        api.riskLimits(target),
        api.riskExposure(target),
        api.riskPerformance(target),
        api.agentConfig(),
        refreshAgent({ force: true }),
      ])
      if (!status) throw new Error('Backend status could not be refreshed.')
      if (agentConfig?.mode !== target) throw new Error('Mode configuration did not refresh for the requested mode.')
      if (!(Number(agentConfig?.capital) > 0)) {
        throw new Error(target === 'live' ? 'Live capital is unavailable from Angel One RMS.' : 'Paper capital is unavailable.')
      }
      riskCacheRef.current = { mode: target, at: Date.now(), limits, exposure, performance }

      enterStage(3)
      const commandData = await refreshCommandData()
      if (!commandData) throw new Error('Dashboard data could not be refreshed.')
      if (commandData.summary?.mode !== target) {
        throw new Error(`Backend did not confirm ${target.toUpperCase()} mode in the dashboard.`)
      }
      if (commandData.guards?.mode && commandData.guards.mode !== target) {
        throw new Error('Backend guards are not on the requested mode.')
      }

      enterStage(4)
      if (status.mode !== target) {
        throw new Error(`Backend did not confirm ${target.toUpperCase()} mode.`)
      }
      if (target === 'live' && status.live_armed !== true) {
        throw new Error('Live execution is not armed after activation.')
      }
      if (target === 'paper' && status.live_armed === true) {
        throw new Error('Live execution is still armed after switching to PAPER.')
      }
      if (!(Number(status.capital?.configured) > 0)) {
        throw new Error(target === 'live' ? 'Live capital is unavailable from Angel One RMS.' : 'Paper capital is unavailable.')
      }
      if (exposure?.mode !== target) {
        throw new Error('Risk exposure did not refresh for the requested mode.')
      }
      if (!(Number(exposure?.account?.capital) > 0) || exposure?.capital_available === false) {
        throw new Error(target === 'live' ? 'Live capital is unavailable from Angel One RMS.' : 'Paper capital is unavailable.')
      }
      if (target === 'live' && exposure?.capital_source !== 'angel_one_rms') {
        throw new Error('Live capital source is not Angel One RMS. LIVE activation was cancelled.')
      }
      if (!(Number(limits?.capital) > 0) || limits?.capital_available === false) {
        throw new Error(target === 'live' ? 'Live risk limits could not use Angel One RMS capital.' : 'Paper risk limits could not use paper capital.')
      }
      if (performance?.mode && performance.mode !== target) {
        throw new Error('Performance data did not refresh for the requested mode.')
      }

      // All backend checks passed. Only now can progress reach 100%.
      setTransition((current) => (current
        ? { ...current, stage: STEP_LABELS[target].length, phase: 'success' }
        : current))
      await waitForAnimation(SUCCESS_ANIMATION_MS, reduceLoaderMotionRef.current)

      showToast({ tone: 'success', ...SUCCESS_ALERTS[target] })
      return { ok: true, mode: target }
    } catch (cause) {
      let errorMessage = cause?.message || 'Mode activation failed.'
      let restoredMode = previousMode
      riskCacheRef.current = null

      try {
        if (backendChanged && backendMode !== previousMode) {
          if (previousMode === 'paper') {
            const rollback = await api.setAgentMode('paper', null)
            if (!rollback?.ok || rollback?.mode !== 'paper') {
              throw new Error('Rollback to PAPER was not confirmed.')
            }
            restoredMode = 'paper'
            await refreshAgent({ force: true })
            await refreshCommandData()
          } else if (lastLivePhraseRef.current) {
            const rollback = await api.setAgentMode('live', lastLivePhraseRef.current)
            if (!rollback?.ok || rollback?.mode !== 'live') {
              throw new Error('Rollback to LIVE was not confirmed.')
            }
            restoredMode = 'live'
            await refreshAgent({ force: true })
            await refreshCommandData()
          } else {
            errorMessage = `${errorMessage} LIVE mode could not be restored automatically. Check Settings before trading.`
          }
        } else {
          // The backend refused the switch. Reload the previous mode state so
          // the UI cannot keep any partial transition data.
          await refreshAgent({ force: true }).catch(() => null)
        }
      } catch (rollbackError) {
        errorMessage = `${errorMessage} Rollback failed: ${rollbackError.message || 'unknown error'}.`
      }

      setTransition((current) => (current ? { ...current, phase: 'error' } : current))
      await waitForAnimation(ERROR_ANIMATION_MS, reduceLoaderMotionRef.current)

      showToast({
        tone: 'error',
        badge: `${target === 'live' ? 'LIVE' : 'PAPER'} ACTIVATION FAILED`,
        message: errorMessage,
        detail: `PREVIOUS MODE: ${restoredMode.toUpperCase()}`,
        mode: restoredMode,
      })
      return { ok: false, error: errorMessage, cause, mode: restoredMode }
    } finally {
      switchingRef.current = false
      setPendingMode(null)
      setTransition(null)
    }
  }, [refreshAgent, refreshCommandData, setPendingMode, showToast])

  const loaderOpen = Boolean(transition)

  useEffect(() => {
    if (!loaderOpen) return undefined
    previousFocusRef.current = document.activeElement
    const node = loaderRef.current
    if (node) node.focus()
    const onKeyDown = (event) => {
      if (event.key === 'Tab') {
        event.preventDefault()
        node?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const previous = previousFocusRef.current
      if (previous && typeof previous.focus === 'function') previous.focus()
    }
  }, [loaderOpen])

  const steps = transition ? STEP_LABELS[transition.target] : []
  const phase = transition?.phase ?? 'loading'
  const progress = transition
    ? (phase === 'success' ? 100 : Math.min(96, 12 + transition.stage * 21))
    : 0
  const phaseText = transition
    ? (phase === 'success'
      ? 'Backend confirmed. Activation complete.'
      : phase === 'error'
        ? 'Activation failed. Restoring previous mode.'
        : `${steps[transition.stage] ?? 'Confirming activation'}…`)
    : ''

  const value = {
    switching: loaderOpen,
    target: transition?.target ?? null,
    stage: transition?.stage ?? 0,
    switchMode,
    consumeRiskPrefetch,
    toast,
    dismissToast,
    respectReducedMotion,
    systemReduced,
    reduceLoaderMotion,
    setRespectReducedMotion,
  }

  return (
    <ModeTransitionContext.Provider value={value}>
      {children}
      {loaderOpen && (
        <div
          className={`mode-loader mode-loader--${transition.target} mode-loader--from-${transition.previousMode} mode-loader--to-${transition.target} mode-loader--${phase}${reduceLoaderMotion ? ' mode-loader--reduced-motion' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-busy={phase === 'loading'}
          aria-labelledby="mode-loader-title"
          aria-describedby="mode-loader-phase"
          tabIndex={-1}
          ref={loaderRef}
        >
          <div className="mode-loader-shade" aria-hidden="true">
            <span className="mode-loader-grid" />
            <span className="mode-loader-shift" />
            <span className="mode-loader-scan" />
          </div>
          <div className={`mode-loader-sheet mode-loader-sheet--${transition.target}`}>
            <div className="mode-loader-stripe" aria-hidden="true" />
            <header className="mode-loader-head">
              <div className="mode-loader-mark" aria-hidden="true">
                <img src="/branding/karna-emblem.svg" alt="" />
              </div>
              <div className="mode-loader-copy">
                <span className="mono mode-loader-kicker">HELICARRIER COMMAND LINK · MODE TRANSITION</span>
                <h2 id="mode-loader-title">
                  {phase === 'success'
                    ? (transition.target === 'live' ? 'LIVE ENVIRONMENT ARMED' : 'PAPER ENVIRONMENT RESTORED')
                    : phase === 'error'
                      ? 'MODE ACTIVATION INTERRUPTED'
                      : (transition.target === 'live' ? 'ARMING LIVE ENVIRONMENT' : 'RESTORING PAPER ENVIRONMENT')}
                </h2>
                <span className="mode-loader-sub">
                  {phase === 'success'
                    ? (transition.target === 'live' ? 'LIVE EXECUTION IS ARMED AND CONFIRMED' : 'PAPER LEDGER SESSION IS CONFIRMED')
                    : phase === 'error'
                      ? 'BACKEND DID NOT CONFIRM THE MODE CHANGE'
                      : (transition.target === 'live' ? 'ANGEL ONE REAL-MONEY SESSION' : 'SIMULATED PAPER LEDGER SESSION')}
                </span>
              </div>
              <div className={`mode-loader-target mode-loader-target--${transition.target}`}>
                <span>{transition.target.toUpperCase()}</span>
                <small>DESTINATION</small>
              </div>
            </header>
            <div className="mode-loader-track" aria-hidden="true">
              <span className="mode-loader-sweep" />
            </div>
            <div className="mode-loader-body">
              <div className="mode-loader-radar" aria-hidden="true">
                <span className="mode-loader-radar-ring" />
                <span className="mode-loader-radar-ring mode-loader-radar-ring--inner" />
                <span className="mode-loader-hud mode-loader-hud--outer" />
                <span className="mode-loader-hud mode-loader-hud--inner" />
                <span className="mode-loader-radar-sweep" />
                <span className="mode-loader-energy-ring" />
                <span className="mode-loader-energy-ring mode-loader-energy-ring--slow" />
                <img src="/branding/karna-mark.svg" alt="" />
              </div>
              <div className="mode-loader-detail">
                <ol className="mode-loader-steps">
                  {steps.map((label, index) => {
                    const stepState = index < transition.stage ? 'done' : index === transition.stage ? 'active' : 'wait'
                    return (
                      <li key={label} className={`mode-loader-step mode-loader-step--${stepState}`}>
                        <span className="mode-loader-node" aria-hidden="true">
                          {stepState === 'done' ? '✓' : String(index + 1).padStart(2, '0')}
                        </span>
                        <span className="mode-loader-step-label">{label}</span>
                        <em>{stepState === 'done' ? 'COMPLETE' : stepState === 'active' ? 'ACTIVE' : 'QUEUED'}</em>
                      </li>
                    )
                  })}
                </ol>
                <p id="mode-loader-phase" className="mode-loader-phase" role="status" aria-live="polite">
                  {phaseText}
                </p>
                <div
                  className="mode-loader-progress"
                  role="progressbar"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  aria-valuenow={progress}
                  aria-label="Mode transition progress"
                >
                  <span style={{ width: `${progress}%` }} />
                </div>
                <footer className="mode-loader-foot mono">
                  <span>
                    {phase === 'success'
                      ? 'BACKEND CONFIRMATION RECEIVED'
                      : phase === 'error'
                        ? 'MODE CHANGE NOT CONFIRMED'
                        : (transition.target === 'live' ? 'RMS CAPITAL CHECK REQUIRED' : 'PAPER LEDGER CHECK REQUIRED')}
                  </span>
                  <span>
                    {phase === 'success'
                      ? 'ACTIVATION COMPLETE'
                      : phase === 'error'
                        ? 'PREVIOUS MODE RESTORED'
                        : 'DO NOT CLOSE · BACKEND CONFIRMATION REQUIRED'}
                  </span>
                </footer>
              </div>
            </div>
            <div className="mode-loader-stripe mode-loader-stripe--thin" aria-hidden="true" />
            <span className="mode-loader-burst" aria-hidden="true" />
          </div>
        </div>
      )}
      {toast && (
        <div
          className={`mode-toast mode-toast--${toast.tone} mode-toast--${toast.mode ?? 'paper'}`}
          role={toast.tone === 'error' ? 'alert' : 'status'}
          aria-live={toast.tone === 'error' ? 'assertive' : 'polite'}
        >
          <span className="mode-toast-stripe" aria-hidden="true" />
          <div className="mode-toast-body">
            <span className="mono mode-toast-kicker">HELICARRIER COMMAND LINK · MODE CONTROL</span>
            <span className={`mode-toast-badge mode-toast-badge--${toast.tone}`}>
              <span className="tag-dot" aria-hidden="true" />
              {toast.badge}
            </span>
            <p>{toast.message}</p>
            {toast.detail && <small className="mono">{toast.detail}</small>}
          </div>
          <button type="button" className="mode-toast-close" onClick={dismissToast} aria-label="Dismiss notification">
            ×
          </button>
        </div>
      )}
    </ModeTransitionContext.Provider>
  )
}
