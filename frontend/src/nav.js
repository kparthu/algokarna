// K.A.R.N.A. is a focused autonomous NIFTY options-buying application.
// Core application decks. Paper Ledger is only shown while Paper mode is active.

export const PRIMARY_TABS = [
  { path: '/', label: 'TRADING', code: 'AT-01', icon: 'command' },
  { path: '/training', label: 'TRAINING', code: 'AT-02', icon: 'learning' },
  { path: '/backtest', label: 'BACKTESTING', code: 'AT-03', icon: 'strategies' },
  { path: '/reports', label: 'REPORTS', code: 'AT-04', icon: 'market' },
  { path: '/risk', label: 'STRATEGY & RISK', code: 'AT-05', icon: 'shield' },
  { path: '/settings', label: 'SETTINGS', code: 'AT-07', icon: 'transcripts' },
]

export const QUICK_LINKS = [
  { path: '/', label: 'Trading', code: 'AT-01', glyph: '◉', state: 'active' },
  { path: '/training', label: 'Training', code: 'AT-02', glyph: '⌁', state: 'active' },
  { path: '/backtest', label: 'Backtesting', code: 'AT-03', glyph: '▤', state: 'active' },
  { path: '/reports', label: 'Reports', code: 'AT-04', glyph: '▦', state: 'active' },
  { path: '/risk', label: 'Strategy & Risk', code: 'AT-05', glyph: '◈', state: 'active' },
  { path: '/ledger', label: 'Ledger', code: 'AT-07', glyph: '₹', state: 'active' },
  { path: '/settings', label: 'Settings', code: 'AT-08', glyph: '⚙', state: 'active' },
]

export const MODULE_GROUPS = [
  {
    label: 'Autonomous Agent',
    items: [
      { path: '/', label: 'Trading', code: 'AT-01', state: 'active' },
      { path: '/training', label: 'Training', code: 'AT-02', state: 'active' },
      { path: '/backtest', label: 'Backtesting', code: 'AT-03', state: 'active' },
    ],
  },
  {
    label: 'Operations',
    items: [
      { path: '/reports', label: 'Reports', code: 'AT-04', state: 'active' },
      { path: '/risk', label: 'Strategy & Risk', code: 'AT-05', state: 'active' },
      { path: '/contracts', label: 'Contracts', code: 'AT-06', state: 'active' },
      { path: '/ledger', label: 'Ledger', code: 'AT-07', state: 'active' },
      { path: '/settings', label: 'Settings', code: 'AT-08', state: 'active' },
    ],
  },
]

// Context-sensitive submenu of each main deck. Keys become `?view=` values,
// so every section is linkable, survives back/forward and never relies on a
// page-local tab state that could desync from the URL.
export const PAGE_MENUS = {
  '/': {
    code: 'AT-01',
    title: 'AI AGENT TRADING',
    items: [
      { key: 'overview', label: 'Overview', icon: 'grid' },
      { key: 'option-scanner', label: 'Option Scanner', icon: 'chart' },
      { key: 'live-position', label: 'Live Position', icon: 'target' },
      { key: 'market-analysis', label: 'Market Analysis', icon: 'chart' },
      { key: 'ai-activity', label: 'AI Activity', icon: 'pulse' },
      { key: 'trade-history', label: 'Trade History', icon: 'history' },
    ],
  },
  '/training': {
    code: 'AT-02',
    title: 'AI AGENT TRAINING',
    items: [
      { key: 'training-overview', label: 'Training Overview', icon: 'grid' },
      { key: 'historical-data', label: 'Historical Data', icon: 'database' },
      { key: 'feature-engineering', label: 'Feature Engineering', icon: 'sliders' },
      { key: 'model-training', label: 'Model Training', icon: 'cpu' },
      { key: 'model-evaluation', label: 'Model Evaluation', icon: 'check' },
      { key: 'learning-progress', label: 'Learning Progress', icon: 'trend' },
    ],
  },
  '/backtest': {
    code: 'AT-03',
    title: 'AI AGENT BACKTESTING',
    items: [
      { key: 'backtest-overview', label: 'Backtest Overview', icon: 'grid' },
      { key: 'configuration', label: 'Configuration', icon: 'sliders' },
      { key: 'strategy-results', label: 'Strategy Results', icon: 'results' },
      { key: 'equity-curve', label: 'Equity Curve', icon: 'curve' },
      { key: 'trade-analysis', label: 'Trade Analysis', icon: 'list' },
      { key: 'trailing-comparison', label: 'Trailing Comparison', icon: 'shield' },
    ],
  },
  '/reports': {
    code: 'AT-04',
    title: 'REPORTS',
    items: [
      { key: 'performance-summary', label: 'Performance Summary', icon: 'summary' },
      { key: 'daily-reports', label: 'Daily Reports', icon: 'calendar' },
      { key: 'trade-history', label: 'Trade History', icon: 'history' },
      { key: 'strategy-performance', label: 'Strategy Performance', icon: 'strategy' },
      { key: 'risk-drawdown', label: 'Risk & Drawdown', icon: 'shield' },
      { key: 'post-market', label: 'Post-Market Analysis', icon: 'pulse' },
    ],
  },
  '/risk': {
    code: 'AT-05',
    title: 'STRATEGY & RISK',
    items: [
      { key: 'risk', label: 'Risk', icon: 'shield', path: '/risk' },
      { key: 'portfolio', label: 'Portfolio', icon: 'wallet', path: '/portfolio' },
      { key: 'versions', label: 'Strategy Versions', icon: 'strategy', path: '/strategy' },
    ],
  },
  '/portfolio': {
    code: 'AT-05',
    title: 'STRATEGY & RISK',
    items: [
      { key: 'risk', label: 'Risk', icon: 'shield', path: '/risk' },
      { key: 'portfolio', label: 'Portfolio', icon: 'wallet', path: '/portfolio' },
      { key: 'versions', label: 'Strategy Versions', icon: 'strategy', path: '/strategy' },
    ],
  },
  '/strategy': {
    code: 'AT-06',
    title: 'STRATEGY & RISK',
    items: [
      { key: 'risk', label: 'Risk', icon: 'shield', path: '/risk' },
      { key: 'portfolio', label: 'Portfolio', icon: 'wallet', path: '/portfolio' },
      { key: 'versions', label: 'Strategy Versions', icon: 'strategy', path: '/strategy' },
    ],
  },
  '/contracts': {
    code: 'AT-05',
    title: 'CONTRACT REPORT',
    items: [
      { key: 'all-contracts', label: 'All Contracts', icon: 'database' },
    ],
  },
  '/ledger': {
    code: 'AT-06',
    title: 'PAPER ACCOUNT LEDGER',
    items: [
      { key: 'deposit-entry', label: 'Deposit Entry', icon: 'wallet' },
      { key: 'withdraw-entry', label: 'Withdraw Entry', icon: 'wallet' },
      { key: 'report', label: 'Report', icon: 'summary' },
    ],
  },
  '/settings': {
    code: 'AT-05',
    title: 'SETTINGS',
    items: [
      { key: 'general', label: 'General', icon: 'gear' },
      { key: 'trading-capital-risk', label: 'Capital & risk', icon: 'wallet' },
      { key: 'angel-one-connection', label: 'Angel One Connection', icon: 'plug' },
      { key: 'ai-models', label: 'AI Models', icon: 'chip' },
      { key: 'notifications', label: 'Notifications', icon: 'bell' },
      { key: 'system-health', label: 'System Health', icon: 'health' },
    ],
  },
}

const lastViews = new Map()

export function menuFor(pathname) {
  return PAGE_MENUS[pathname] ?? null
}

export function defaultView(pathname) {
  return PAGE_MENUS[pathname]?.items[0]?.key ?? null
}

export function viewFromSearch(search) {
  return new URLSearchParams(search).get('view')
}

export function resolveView(pathname, search) {
  const menu = PAGE_MENUS[pathname]
  if (!menu) return null
  const candidate = viewFromSearch(search)
  return menu.items.some((item) => item.key === candidate) ? candidate : menu.items[0].key
}

export function rememberView(pathname, view) {
  if (pathname && view) lastViews.set(pathname, view)
}

// Returning to a deck from the launcher restores the section last open there.
export function hrefForPage(pathname) {
  const view = lastViews.get(pathname)
  if (!view || view === defaultView(pathname)) return pathname
  return `${pathname}?view=${view}`
}
