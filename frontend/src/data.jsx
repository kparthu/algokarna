import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { api } from './api'

const CommandDataContext = createContext(null)

export function useCommandData() {
  return useContext(CommandDataContext)
}

async function loadCommandData() {
  const [summary, health, guards, config] = await Promise.all([
    api.dashboard(),
    api.health(),
    api.guards(),
    api.publicConfig(),
  ])
  return { summary, health, guards, config }
}

export function CommandDataProvider({ children }) {
  const [state, setState] = useState({
    summary: null,
    health: null,
    guards: null,
    config: null,
    readiness: null,
    readinessError: null,
    loading: true,
    refreshing: false,
    error: null,
  })
  const alive = useRef(true)
  const readinessInFlight = useRef(null)

  const refreshReadiness = useCallback(async () => {
    if (readinessInFlight.current) return readinessInFlight.current
    const pending = api.readiness()
      .then((readiness) => {
        if (alive.current) {
          setState((current) => ({ ...current, readiness, readinessError: null }))
        }
      })
      .catch((cause) => {
        if (alive.current) {
          setState((current) => ({ ...current, readinessError: cause }))
        }
      })
      .finally(() => {
        readinessInFlight.current = null
      })
    readinessInFlight.current = pending
    return pending
  }, [])

  const refresh = useCallback(async () => {
    setState((current) => ({ ...current, refreshing: true }))
    try {
      const [next, readiness] = await Promise.all([loadCommandData(), refreshReadiness()])
      if (!alive.current) return null
      setState((current) => ({
        ...current,
        ...next,
        loading: false,
        refreshing: false,
        error: null,
      }))
      return { ...next, readiness }
    } catch (cause) {
      if (!alive.current) return null
      setState((current) => ({
        ...current,
        loading: false,
        refreshing: false,
        error: cause,
      }))
      return null
    }
  }, [refreshReadiness])

  useEffect(() => {
    alive.current = true
    refresh()
    const timer = window.setInterval(refresh, 45000)
    const readinessTimer = window.setInterval(refreshReadiness, 30000)
    return () => {
      alive.current = false
      window.clearInterval(timer)
      window.clearInterval(readinessTimer)
      readinessInFlight.current = null
    }
  }, [refresh, refreshReadiness])

  return (
    <CommandDataContext.Provider value={{ ...state, refresh }}>
      {children}
    </CommandDataContext.Provider>
  )
}
