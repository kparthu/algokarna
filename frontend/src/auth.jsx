import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { api } from './api'

const AuthContext = createContext(null)
const BOOT_KEY = 'karna.boot.seenId'
const BOOT_MIN_MS = 1100

function readSeenBootId() {
  try {
    return window.localStorage.getItem(BOOT_KEY)
  } catch {
    return null
  }
}

function writeSeenBootId(value) {
  try {
    window.localStorage.setItem(BOOT_KEY, value)
  } catch {
    // The loader still works for this page load.
  }
}

export function useAuth() {
  return useContext(AuthContext)
}

export function AuthProvider({ children }) {
  const [session, setSession] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [bootVisible, setBootVisible] = useState(() => readSeenBootId() === null)
  const bootTimerRef = useRef(null)

  useEffect(() => () => {
    if (bootTimerRef.current) window.clearTimeout(bootTimerRef.current)
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const next = await api.session()
      const nextBootId = next?.boot_id ?? null
      if (nextBootId) {
        if (readSeenBootId() !== nextBootId) {
          // A new backend startup: show the startup loader once.
          writeSeenBootId(nextBootId)
          setBootVisible(true)
          if (bootTimerRef.current) window.clearTimeout(bootTimerRef.current)
          bootTimerRef.current = window.setTimeout(() => {
            bootTimerRef.current = null
            setBootVisible(false)
          }, BOOT_MIN_MS)
        }
      } else if (readSeenBootId() === null) {
        setBootVisible(false)
      }
      setSession(next)
      setError(null)
    } catch (cause) {
      setError(cause)
      // An API/database failure is not evidence that the saved session expired.
      // Keep auth unresolved so the app can show a retry state instead of
      // falsely redirecting the operator to the access-code screen.
      setSession(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  const login = useCallback(
    async (code) => {
      const result = await api.login(code)
      await refresh()
      return result
    },
    [refresh],
  )

  const logout = useCallback(async () => {
    await api.logout()
    setSession({ authenticated: false })
  }, [])

  return (
    <AuthContext.Provider value={{ session, loading, error, login, logout, refresh, bootVisible }}>
      {children}
    </AuthContext.Provider>
  )
}
