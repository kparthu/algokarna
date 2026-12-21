import { createContext, useCallback, useContext, useEffect, useState } from 'react'
import { api } from './api'

const AuthContext = createContext(null)

export function useAuth() {
  return useContext(AuthContext)
}

export function AuthProvider({ children }) {
  const [session, setSession] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const next = await api.session()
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
    <AuthContext.Provider value={{ session, loading, error, login, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  )
}
