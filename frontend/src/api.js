const API_BASE = '/api'

let csrfToken = null

function readCookie(name) {
  return document.cookie
    .split('; ')
    .find((row) => row.startsWith(`${name}=`))
    ?.split('=')[1]
}

export function setCsrfToken(token) {
  csrfToken = token || null
}

async function request(path, { method = 'GET', body, headers = {}, timeoutMs = 0 } = {}) {
  const options = {
    method,
    credentials: 'include',
    headers: { ...headers },
  }
  const controller = timeoutMs > 0 ? new AbortController() : null
  let timeoutId = null
  if (controller) {
    options.signal = controller.signal
    timeoutId = setTimeout(() => controller.abort(), timeoutMs)
  }
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(body)
  }
  if (!['GET', 'HEAD'].includes(method)) {
    const token = csrfToken || readCookie('karna_csrf')
    if (token) options.headers['X-CSRF-Token'] = decodeURIComponent(token)
  }

  try {
    const response = await fetch(`${API_BASE}${path}`, options)
    const text = await response.text()
    let data = null
    let parseFailed = false
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      parseFailed = true
    }

    if (!response.ok) {
      const error = new Error(
        typeof data?.detail === 'string' ? data.detail : `Request failed (${response.status})`,
      )
      error.status = response.status
      error.retryAfter = response.headers.get('Retry-After')
      error.data = data
      throw error
    }
    if (text && parseFailed) {
      const error = new Error('The API returned a non-JSON response. Check that the backend is running and reachable.')
      error.status = response.status
      throw error
    }
    return data
  } catch (cause) {
    if (cause?.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.ceil(timeoutMs / 1000)} seconds. Check the K.A.R.N.A. API and database connection.`)
    }
    throw cause
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId)
  }
}

export const api = {
  publicConfig: () => request('/public/config'),
  session: async () => {
    const session = await request('/auth/session', { timeoutMs: 10_000 })
    if (session?.csrf_token) csrfToken = session.csrf_token
    return session
  },
  login: async (code) => {
    const result = await request('/auth/login', { method: 'POST', body: { code }, timeoutMs: 15_000 })
    csrfToken = result.csrf_token
    return result
  },
  logout: () => request('/auth/logout', { method: 'POST' }),
  health: () => request('/system/health'),
  guards: () => request('/system/guards'),
  schedulerStatus: () => request('/system/scheduler'),
  dbBackup: () => request('/system/db-backup', { method: 'POST', timeoutMs: 120000 }),
  dbBackups: () => request('/system/db-backups'),
  dbRestore: (body) => request('/system/db-restore', { method: 'POST', body, timeoutMs: 300000 }),
  dbRestoreStatus: () => request('/system/db-restore/status'),
  systemAi: () => request('/system/ai'),
  setAiPreference: (model) => request('/system/ai/preference', { method: 'PUT', body: { model } }),
  dashboard: () => request('/dashboard/summary'),
  readiness: () => request('/dashboard/readiness'),
  brokerStatus: () => request('/broker/status'),
  saveBrokerCredentials: (body) => request('/broker/credentials', { method: 'POST', body }),
  updateBrokerCredentials: (body) => request('/broker/credentials', { method: 'PUT', body }),
  testBroker: () => request('/broker/test', { method: 'POST' }),
  connectBroker: () => request('/broker/connect', { method: 'POST' }),
  refreshBroker: () => request('/broker/session/refresh', { method: 'POST' }),
  logoutBroker: () => request('/broker/session/logout', { method: 'POST' }),
  marketStatus: () => request('/market/status'),
  marketContracts: (expiry) =>
    request(`/market/contracts${expiry ? `?expiry=${encodeURIComponent(expiry)}` : ''}`),
  marketContractReport: () => request('/market/contracts/report'),
  refreshMarketContractPrices: () =>
    request('/market/contracts/report/refresh', { method: 'POST' }),
  marketSyncInstruments: () => request('/market/instruments/sync', { method: 'POST' }),
  marketChain: (expiry) =>
    request(`/market/option-chain${expiry ? `?expiry=${encodeURIComponent(expiry)}` : ''}`),
  marketCaptureChain: (expiry) =>
    request(`/market/option-chain/capture${expiry ? `?expiry=${encodeURIComponent(expiry)}` : ''}`, {
      method: 'POST',
    }),
  marketCandles: (interval = 'ONE_MINUTE', instrumentToken = 99926000) =>
    request(`/market/candles?interval=${encodeURIComponent(interval)}&instrument_token=${encodeURIComponent(instrumentToken)}`),
  marketCandleContracts: (interval = 'FIVE_MINUTE') =>
    request(`/market/candles/contracts?interval=${encodeURIComponent(interval)}`),
  marketFetchCandles: (interval = 'ONE_MINUTE', days = 5, instrumentToken = 99926000) =>
    request(
      `/market/candles/fetch?interval=${encodeURIComponent(interval)}&days=${encodeURIComponent(days)}&instrument_token=${encodeURIComponent(instrumentToken)}`,
      { method: 'POST' },
    ),
  marketStartFeed: () => request('/market/feed/start', { method: 'POST' }),
  marketStopFeed: () => request('/market/feed/stop', { method: 'POST' }),

  strategies: () => request('/strategies'),
  strategy: (id) => request(`/strategies/${id}`),
  createStrategy: (body) => request('/strategies', { method: 'POST', body }),
  updateStrategy: (id, body) => request(`/strategies/${id}`, { method: 'PUT', body }),
  setStrategyStatus: (id, status) =>
    request(`/strategies/${id}/status`, { method: 'POST', body: { status } }),
  setStrategyConditions: (id, conditions) =>
    request(`/strategies/${id}/conditions`, { method: 'PUT', body: { conditions } }),
  validateStrategy: (id) => request(`/strategies/${id}/validate`, { method: 'POST' }),
  deleteStrategy: (id) => request(`/strategies/${id}`, { method: 'DELETE' }),

  riskLimits: (mode) => request(`/risk/limits${mode ? `?mode=${encodeURIComponent(mode)}` : ''}`),
  updateRiskLimits: (body, mode) =>
    request(`/risk/limits${mode ? `?mode=${encodeURIComponent(mode)}` : ''}`, { method: 'PUT', body }),
  riskExposure: (mode) => request(`/risk/exposure${mode ? `?mode=${encodeURIComponent(mode)}` : ''}`),
  setHalt: (active, reason, mode) =>
    request('/risk/halt', { method: 'POST', body: { active, reason, ...(mode ? { mode } : {}) } }),
  emergencyLock: () => request('/risk/emergency-lock'),
  setEmergencyLock: (active, reason) =>
    request('/risk/emergency-lock', { method: 'POST', body: { active, reason } }),
  riskPerformance: (mode = 'paper') => request(`/risk/performance?mode=${mode}`),
  riskPerformanceSnapshot: (mode = 'paper') =>
    request('/risk/performance/snapshot', { method: 'POST', body: { mode } }),
  qualityWeights: () => request('/risk/quality-weights'),
  updateQualityWeights: (body) => request('/risk/quality-weights', { method: 'PUT', body }),

  paperSummary: () => request('/paper/summary'),
  paperLedger: () => request('/paper/ledger'),
  paperLedgerDeposit: (body) => request('/paper/ledger/deposits', { method: 'POST', body }),
  paperLedgerWithdrawal: (body) => request('/paper/ledger/withdrawals', { method: 'POST', body }),
  paperPositions: () => request('/paper/positions'),
  paperOrders: () => request('/paper/orders'),
  placePaperOrder: (body) => request('/paper/orders', { method: 'POST', body }),
  closePaperPosition: (id, body) =>
    request(`/paper/positions/${id}/close`, { method: 'POST', body }),

  journal: (mode = 'paper', outcome) =>
    request(`/journal?mode=${mode}${outcome ? `&outcome=${outcome}` : ''}`),
  journalStats: (mode = 'paper') => request(`/journal/stats?mode=${mode}`),

  reportSummary: (period = 'daily', mode = 'paper') =>
    request(`/reports/summary?period=${period}&mode=${mode}`),
  reportCsvUrl: (period = 'daily', mode = 'paper') =>
    `${API_BASE}/reports/export.csv?period=${period}&mode=${mode}`,

  postMarketReports: (mode = 'paper') =>
    request(`/post-market/reports?mode=${encodeURIComponent(mode)}`),
  postMarketReport: (day, mode = 'paper') =>
    request(`/post-market/reports/${encodeURIComponent(day)}?mode=${encodeURIComponent(mode)}`),
  postMarketStatus: (day, mode = 'paper') =>
    request(`/post-market/status?day=${encodeURIComponent(day)}&mode=${encodeURIComponent(mode)}`),
  runPostMarketAnalysis: (day, mode = 'paper') =>
    request('/post-market/run', { method: 'POST', body: { day, mode }, timeoutMs: 270_000 }),

  strategyState: () => request('/strategy/state'),
  strategyVersion: (id) => request(`/strategy/versions/${id}`),
  createStrategyVersion: (body) => request('/strategy/versions', { method: 'POST', body }),
  assignStrategyPaperTest: (id, body = {}) =>
    request(`/strategy/versions/${id}/paper-test`, { method: 'POST', body }),
  clearStrategyPaperTest: (body = {}) =>
    request('/strategy/paper-test/clear', { method: 'POST', body }),
  validateStrategyVersion: (id) => request(`/strategy/versions/${id}/validate`, { method: 'POST' }),
  promoteStrategyVersion: (id, body) =>
    request(`/strategy/versions/${id}/promote`, { method: 'POST', body }),
  rollbackStrategyVersion: (body) => request('/strategy/rollback', { method: 'POST', body }),

  backtestRuns: () => request('/backtest/runs'),
  runBacktest: (body) => request('/backtest/run', { method: 'POST', body }),
  runTrailingComparison: (body) =>
    request('/backtest/trailing-comparison', { method: 'POST', body }),
  trailingReadiness: (timeframe = '5m', execution_instrument_token, dataset_mode = 'single') =>
    request(`/backtest/trailing-readiness?timeframe=${encodeURIComponent(timeframe)}&execution_instrument_token=${encodeURIComponent(execution_instrument_token)}&dataset_mode=${encodeURIComponent(dataset_mode)}`),

  intelligenceContext: () => request('/intelligence/context'),
  intelligenceDecisions: () => request('/intelligence/decisions'),
  intelligenceDecide: (strategyId) =>
    request('/intelligence/decide', { method: 'POST', body: { strategy_id: strategyId ?? null } }),

  learningModels: () => request('/learning/models', { timeoutMs: 20000 }),
  learningReadiness: () => request('/learning/readiness', { timeoutMs: 20000 }),
  createLearningModel: (body) => request('/learning/models', { method: 'POST', body }),
  learningRuns: () => request('/learning/runs', { timeoutMs: 20000 }),
  runLearningTraining: (modelId = null) =>
    request('/learning/train', { method: 'POST', body: modelId == null ? {} : { model_id: modelId } }),
  runLearningEvaluation: (modelId) =>
    request('/learning/runs', { method: 'POST', body: { model_id: modelId } }),
  learningVersions: () => request('/learning/versions', { timeoutMs: 20000 }),
  promoteLearningVersion: (id) => request(`/learning/versions/${id}/promote`, { method: 'POST' }),
  learningPredictions: () => request('/learning/predictions', { timeoutMs: 20000 }),

  transcripts: () => request('/transcripts'),
  ingestTranscript: (body) => request('/transcripts', { method: 'POST', body }),
  transcript: (id) => request(`/transcripts/${id}`),
  deleteTranscript: (id) => request(`/transcripts/${id}`, { method: 'DELETE' }),
  extractTranscript: (id) => request(`/transcripts/${id}/extract`, { method: 'POST' }),
  transcriptSearch: (q) => request(`/transcripts/search?q=${encodeURIComponent(q)}`),
  knowledge: () => request('/transcripts/knowledge'),
  addKnowledge: (id, body) => request(`/transcripts/${id}/knowledge`, { method: 'POST', body }),
  setKnowledgeStatus: (id, status) =>
    request(`/transcripts/knowledge/${id}/status`, { method: 'POST', body: { status } }),

  liveStatus: () => request('/live/status'),
  liveArm: (phrase) => request('/live/arm', { method: 'POST', body: { phrase } }),
  liveDisarm: (reason) => request('/live/disarm', { method: 'POST', body: { reason } }),
  liveOrders: () => request('/live/orders'),
  livePositions: () => request('/live/positions'),
  livePlaceOrder: (payload) => request('/live/order', { method: 'POST', body: payload }),
  liveModifyOrder: (id, payload) => request('/live/order/' + id + '/modify', { method: 'POST', body: payload }),
  liveCancelOrder: (id) => request('/live/order/' + id + '/cancel', { method: 'POST' }),
  liveSyncOrders: () => request('/live/sync/orders', { method: 'POST' }),
  liveSyncPositions: () => request('/live/sync/positions', { method: 'POST' }),
  liveSyncTrades: () => request('/live/sync/trades', { method: 'POST' }),

  chatConversations: () => request('/chat/conversations'),
  chatConversation: (id) => request(`/chat/conversations/${id}`),
  sendChat: (message, conversationId) =>
    request('/chat/messages', {
      method: 'POST',
      body: { message, conversation_id: conversationId ?? null },
    }),

  agentStatus: () => request('/agent/status'),
  agentScanner: () => request('/agent/scanner', { timeoutMs: 30_000 }),
  agentConfig: () => request('/agent/config'),
  setAgentConfig: (body) => request('/agent/config', { method: 'PUT', body }),
  setAgentMode: (mode, phrase) => request('/agent/mode', { method: 'POST', body: { mode, phrase } }),
  cancelPendingPaperMode: () => request('/agent/mode/pending/cancel', { method: 'POST' }),
  agentDecide: (execute = false) => request('/agent/decide', { method: 'POST', body: { execute } }),
  agentCycle: () => request('/agent/cycle', { method: 'POST' }),
  agentDecisions: () => request('/agent/decisions'),
  agentActivity: () => request('/agent/activity'),
  agentExit: (id, mode) =>
    request(`/agent/positions/${id}/exit`, { method: 'POST', body: { mode } }),
}

export function agentSocketUrl() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${window.location.host}/api/ws/live`
}
