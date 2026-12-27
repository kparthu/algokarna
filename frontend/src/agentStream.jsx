import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { agentSocketUrl, api } from './api'

const AgentStreamContext = createContext(null)

export function useAgentStream() {
  return useContext(AgentStreamContext)
}

export function AgentStreamProvider({ children }) {
  const [status, setStatus] = useState(null)
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState(null)
  const socketRef = useRef(null)
  const retryRef = useRef(0)
  const aliveRef = useRef(true)
  const pendingModeRef = useRef(null)
  const lastFrameAtRef = useRef(null)
  const refreshMsRef = useRef(null)
  const refreshInFlightRef = useRef(null)

  const refresh = useCallback(async (options = {}) => {
    const force = options?.force === true
    if (refreshInFlightRef.current) {
      if (!force) return refreshInFlightRef.current
      await refreshInFlightRef.current.catch(() => null)
    }
    const started = performance.now()
    const pending = (async () => {
      try {
        const next = await api.agentStatus()
        if (aliveRef.current) {
          refreshMsRef.current = Math.round(performance.now() - started)
          setStatus((previous) => retainUnchanged(previous, withClientMetrics(next, null, refreshMsRef.current)))
          setError(null)
        }
        return next
      } catch (cause) {
        if (aliveRef.current) setError(cause)
        return null
      } finally {
        refreshInFlightRef.current = null
      }
    })()
    refreshInFlightRef.current = pending
    return pending
  }, [])

  useEffect(() => {
    aliveRef.current = true
    let retryTimer = null

    const connect = () => {
      if (!aliveRef.current) return
      let socket
      try {
        socket = new WebSocket(agentSocketUrl())
      } catch (cause) {
        setError(cause)
        return
      }
      socketRef.current = socket

      socket.onopen = () => {
        retryRef.current = 0
        setConnected(true)
        setError(null)
      }
      socket.onmessage = (event) => {
        try {
          const next = JSON.parse(event.data)
          if (next?.error) {
            setError(new Error(next.error))
            return
          }
          if (pendingModeRef.current && next?.mode && next.mode !== pendingModeRef.current) {
            // Ignore stale frames during a mode switch.
            return
          }
          const now = performance.now()
          const frameInterval = lastFrameAtRef.current == null ? null : Math.round(now - lastFrameAtRef.current)
          lastFrameAtRef.current = now
          setStatus((previous) => retainUnchanged(previous, withClientMetrics(next, frameInterval, refreshMsRef.current)))
        } catch {
          /* ignore malformed frames */
        }
      }
      socket.onerror = () => {
        /* onclose handles recovery */
      }
      socket.onclose = () => {
        setConnected(false)
        if (!aliveRef.current) return
        const delay = Math.min(1000 * 2 ** retryRef.current, 15000)
        retryRef.current += 1
        retryTimer = window.setTimeout(connect, delay)
      }
    }

    connect()
    refresh()

    return () => {
      aliveRef.current = false
      if (retryTimer) window.clearTimeout(retryTimer)
      if (socketRef.current) {
        try {
          socketRef.current.close()
        } catch {
          /* noop */
        }
      }
      refreshInFlightRef.current = null
    }
  }, [refresh])

  const setPendingMode = useCallback((mode) => {
    pendingModeRef.current = mode
  }, [])

  return (
    <AgentStreamContext.Provider value={{ status, connected, error, refresh, setPendingMode }}>
      {children}
    </AgentStreamContext.Provider>
  )
}

function withClientMetrics(status, frameInterval, apiRoundTrip) {
  if (!status?.option_scanner) return status
  return {
    ...status,
    option_scanner: {
      ...status.option_scanner,
      performance: {
        ...(status.option_scanner.performance ?? {}),
        client_frame_interval_ms: frameInterval,
        client_api_round_trip_ms: apiRoundTrip,
      },
    },
  }
}

export function retainUnchanged(previous, next) {
  if (Object.is(previous, next)) return previous
  if (Array.isArray(previous) && Array.isArray(next) && previous.length === next.length) {
    let changed = false
    const merged = next.map((value, index) => {
      const stable = retainUnchanged(previous[index], value)
      if (stable !== previous[index]) changed = true
      return stable
    })
    return changed ? merged : previous
  }
  if (previous && next && typeof previous === 'object' && typeof next === 'object' && !Array.isArray(previous) && !Array.isArray(next)) {
    const previousKeys = Object.keys(previous)
    const nextKeys = Object.keys(next)
    if (previousKeys.length !== nextKeys.length || nextKeys.some((key) => !Object.hasOwn(previous, key))) return next
    let changed = false
    const merged = {}
    for (const key of nextKeys) {
      merged[key] = retainUnchanged(previous[key], next[key])
      if (merged[key] !== previous[key]) changed = true
    }
    return changed ? merged : previous
  }
  return next
}
