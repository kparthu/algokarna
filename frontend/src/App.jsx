import { Navigate, Route, Routes } from 'react-router-dom'
import { AuthProvider, useAuth } from './auth'
import CommandShell from './components/CommandShell'
import AgentTrading from './pages/AgentTrading'
import AgentTraining from './pages/AgentTraining'
import Backtest from './pages/Backtest'
import Contracts from './pages/Contracts'
import Ledger from './pages/Ledger'
import Login from './pages/Login'
import Portfolio from './pages/Portfolio'
import Reports from './pages/Reports'
import Risk from './pages/Risk'
import Settings from './pages/Settings'
import StrategyVersions from './pages/StrategyVersions'

function BootScreen() {
  return (
    <div className="boot-screen">
      <div className="boot-ring">
        <img src="/branding/karna-mark.svg" alt="K.A.R.N.A." />
      </div>
      <p className="mono">Initialising command link…</p>
    </div>
  )
}

function SessionUnavailable({ error, loading, refresh }) {
  const status = error?.status ? `The API returned ${error.status}.` : 'The API did not respond in time.'
  return (
    <div className="boot-screen">
      <div className="boot-ring">
        <img src="/branding/karna-mark.svg" alt="K.A.R.N.A." />
      </div>
      <p className="mono">SESSION VERIFICATION UNAVAILABLE</p>
      <p className="auth-recovery-copy">
        {status} K.A.R.N.A. could not verify your saved session, so it has not treated this as a logout.
        Check that the API and PostgreSQL are available, then retry.
      </p>
      <button className="ghost-btn" type="button" onClick={refresh} disabled={loading}>
        {loading ? 'CHECKING SESSION' : 'RETRY SESSION CHECK'}
      </button>
    </div>
  )
}

function RequireAuth({ children }) {
  const { session, loading, error, refresh, bootVisible } = useAuth()
  if (bootVisible && (loading || !error)) return <BootScreen />
  if (loading) return null
  if (error) return <SessionUnavailable error={error} loading={loading} refresh={refresh} />
  if (!session?.authenticated) return <Navigate to="/login" replace />
  return children
}

export default function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route
          element={
            <RequireAuth>
              <CommandShell />
            </RequireAuth>
          }
        >
          <Route index element={<AgentTrading />} />
          <Route path="training" element={<AgentTraining />} />
          <Route path="backtest" element={<Backtest />} />
          <Route path="reports" element={<Reports />} />
          <Route path="risk" element={<Risk />} />
          <Route path="portfolio" element={<Portfolio />} />
          <Route path="strategy" element={<StrategyVersions />} />
          <Route path="contracts" element={<Contracts />} />
          <Route path="ledger" element={<Ledger />} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </AuthProvider>
  )
}
