import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { useModeTransition } from '../modeTransition'

export default function LivePositionModeWait({ open, onComplete, onCancel }) {
  const [positions, setPositions] = useState([])
  const [checking, setChecking] = useState(true)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState(null)
  const completeRef = useRef(onComplete)
  const cancelRef = useRef(onCancel)
  const { switchMode } = useModeTransition()
  const switchModeRef = useRef(switchMode)
  switchModeRef.current = switchMode

  useEffect(() => { completeRef.current = onComplete }, [onComplete])
  useEffect(() => { cancelRef.current = onCancel }, [onCancel])

  useEffect(() => {
    if (!open) return undefined

    let active = true
    let inFlight = false
    let timer = null

    const checkPositions = async () => {
      if (!active || inFlight) return
      inFlight = true
      try {
        await api.liveSyncPositions()
        const result = await api.livePositions()
        if (!active) return
        const openRows = (result?.positions ?? []).filter((position) =>
          ['OPEN', 'CLOSING'].includes(String(position.status ?? '').toUpperCase()),
        )
        setPositions(openRows)
        setChecking(false)
        setError(null)

        if (openRows.length === 0) {
          setSwitching(true)
          const result = await switchModeRef.current('paper')
          if (!active) return
          if (result?.ok) {
            completeRef.current?.()
          } else {
            setSwitching(false)
            setError(result?.error || 'Paper mode activation failed.')
          }
        }
      } catch (cause) {
        if (active) {
          setChecking(false)
          setSwitching(false)
          setError(cause.message || 'Could not confirm live positions. Live mode remains unchanged.')
        }
      } finally {
        inFlight = false
        if (active) timer = window.setTimeout(checkPositions, 10000)
      }
    }

    checkPositions()
    return () => {
      active = false
      if (timer) window.clearTimeout(timer)
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      setPositions([])
      setChecking(true)
      setSwitching(false)
      setError(null)
    }
  }, [open])

  if (!open) return null

  const waiting = positions.length > 0

  const cancelRequest = async () => {
    setError(null)
    try {
      await api.cancelPendingPaperMode()
      cancelRef.current?.()
    } catch (cause) {
      setError(cause.message || 'The Paper mode request could not be cancelled.')
    }
  }

  return (
    <div className="module-overlay" role="dialog" aria-modal="true" aria-label="Waiting for live positions to close">
      <button type="button" className="module-overlay-bg" onClick={cancelRequest} disabled={switching} aria-label="Cancel paper mode request" />
      <div className="module-sheet live-auth-sheet mode-wait-sheet">
        <div className="live-auth-stripe" />
        <header className="module-sheet-head live-auth-head">
          <div className="live-auth-title">
            <span className="live-auth-icon mode-wait-icon" aria-hidden="true">⌛</span>
            <div>
              <span className="mono">MODE TRANSITION HOLD</span>
              <h2>{waiting || checking || error ? 'WAITING FOR LIVE EXIT' : switching ? 'SWITCHING TO PAPER' : 'LIVE POSITIONS CLEAR'}</h2>
              <span className="live-auth-sub">PAPER MODE WAITS FOR LIVE POSITIONS TO CLOSE</span>
            </div>
          </div>
          <button type="button" className="sheet-close" onClick={cancelRequest} disabled={switching} aria-label="Cancel request">×</button>
        </header>
        <div className="live-auth-stripe live-auth-stripe--thin" />
        <div className="live-auth-body">
          <div className="live-auth-warning mode-wait-warning">
            <span className="live-auth-warning-glyph" aria-hidden="true">!</span>
            <div>
              <p className="live-auth-warn">
                {error
                  ? 'Angel One position status could not be confirmed. Live mode remains unchanged while the app retries.'
                  : waiting
                  ? `Paper mode is locked while ${positions.length} live position${positions.length === 1 ? ' is' : 's are'} open. The current execution mode will stay unchanged while the agent keeps managing them. This request will switch to Paper after all live positions close.`
                  : checking
                    ? 'Checking Angel One for open live positions. Live mode remains unchanged while this check runs.'
                    : switching
                      ? 'All live positions are closed. Completing the switch to Paper mode.'
                      : 'No live positions are open. Paper mode is ready.'}
              </p>
              {waiting && (
                <ul className="mode-wait-position-list">
                  {positions.map((position) => (
                    <li key={position.id}>
                      <b>{position.symbol}</b>
                      <span>{position.status === 'CLOSING' ? 'EXIT PENDING' : 'OPEN'}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          {error && <p className="live-auth-error mode-wait-error">{error} Retrying the position check…</p>}
          <div className="live-auth-actions">
            <button type="button" className="angle-btn live-auth-cancel" onClick={cancelRequest} disabled={switching}>
              CANCEL REQUEST
            </button>
            <span className="mode-wait-poll mono">NO NEW ENTRIES · BROKER CHECK 10 SEC</span>
          </div>
        </div>
        <div className="live-auth-stripe" />
      </div>
    </div>
  )
}
