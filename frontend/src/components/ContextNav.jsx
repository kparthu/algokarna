import { useEffect } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { menuFor, rememberView, resolveView } from '../nav'

function ContextGlyph({ name }) {
  const common = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    focusable: 'false',
    'aria-hidden': 'true',
    width: 14,
    height: 14,
  }
  switch (name) {
    case 'grid':
      return <svg {...common}><rect x="3.5" y="3.5" width="7" height="7" rx="1" /><rect x="13.5" y="3.5" width="7" height="7" rx="1" /><rect x="3.5" y="13.5" width="7" height="7" rx="1" /><rect x="13.5" y="13.5" width="7" height="7" rx="1" /></svg>
    case 'target':
      return <svg {...common}><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="4.5" /><circle cx="12" cy="12" r="1.2" fill="currentColor" /></svg>
    case 'chart':
      return <svg {...common}><path d="M4 19.5h16M6 17V11m5 6V7m5 10v-4" /></svg>
    case 'pulse':
      return <svg {...common}><path d="M3 12h4l2-6 4 12 2-6h6" /></svg>
    case 'history':
      return <svg {...common}><path d="M4 12a8 8 0 1 0 2.3-5.7" /><path d="M4 4v4h4M12 8v5l3 2" /></svg>
    case 'database':
      return <svg {...common}><ellipse cx="12" cy="5" rx="7" ry="2.5" /><path d="M5 5v14c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V5M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5" /></svg>
    case 'sliders':
      return <svg {...common}><path d="M4 6h16M4 12h16M4 18h16" /><circle cx="9" cy="6" r="2" fill="var(--bg)" /><circle cx="15" cy="12" r="2" fill="var(--bg)" /><circle cx="7" cy="18" r="2" fill="var(--bg)" /></svg>
    case 'cpu':
      return <svg {...common}><rect x="7" y="7" width="10" height="10" rx="1.5" /><path d="M9 7V4m6 3V4M9 17v3m6-3v3M7 9H4m3 6H4M17 9h3m-3 6h3" /></svg>
    case 'check':
      return <svg {...common}><path d="m5 12.5 4.5 4.5L19 7" /></svg>
    case 'trend':
      return <svg {...common}><path d="M4 17 9 12l4 4 7-9" /><path d="M17 7h3v3" /></svg>
    case 'results':
      return <svg {...common}><path d="M5 19V9m5 10V5m5 14v-7m5 7V11" /></svg>
    case 'curve':
      return <svg {...common}><path d="M4 18c3-1 5-6 8-7s5-1 8-4" /><path d="M4 4v16h16" /></svg>
    case 'list':
      return <svg {...common}><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01" /></svg>
    case 'summary':
      return <svg {...common}><rect x="4" y="4" width="16" height="16" rx="1.5" /><path d="M8 9h8M8 13h6M8 17h4" /></svg>
    case 'calendar':
      return <svg {...common}><rect x="4" y="5" width="16" height="15" rx="1.5" /><path d="M4 9.5h16M8 3v4m8-4v4" /></svg>
    case 'strategy':
    case 'strategies':
      return <svg {...common}><circle cx="6" cy="6" r="2" /><circle cx="18" cy="6" r="2" /><circle cx="12" cy="18" r="2" /><path d="M8 6h5a3 3 0 0 1 3 3v1m-4 6v-2a3 3 0 0 0-3-3H6" /></svg>
    case 'shield':
      return <svg {...common}><path d="M12 3.5 19 6.5v6c0 4-3 7-7 8.5-4-1.5-7-4.5-7-8.5v-6l7-3z" /></svg>
    case 'gear':
      return <svg {...common}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></svg>
    case 'wallet':
      return <svg {...common}><path d="M4 7h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7zm0 0V5a2 2 0 0 1 2-2h10" /><path d="M16 13h.01" /></svg>
    case 'plug':
      return <svg {...common}><path d="M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-5 5 5 5 0 0 1-5-5V7zM12 16v5" /></svg>
    case 'chip':
      return <svg {...common}><rect x="8" y="8" width="8" height="8" rx="1" /><path d="M10 8V5m4 3V5M10 16v3m4-3v3M8 10H5m3 4H5M16 10h3m-3 4h3" /></svg>
    case 'bell':
      return <svg {...common}><path d="M6 9a6 6 0 1 1 12 0c0 4 1.5 5.5 2 6H4c.5-.5 2-2 2-6M10 20a2 2 0 0 0 4 0" /></svg>
    case 'health':
      return <svg {...common}><path d="M12 4v16M4 12h16" /><circle cx="12" cy="12" r="9" /></svg>
    default:
      return null
  }
}

export default function ContextNav({ openIndex }) {
  const { pathname, search } = useLocation()
  const menu = menuFor(pathname)
  const active = resolveView(pathname, search)

  useEffect(() => {
    if (menu && active && !menu.items.some((item) => item.path)) rememberView(pathname, active)
  }, [pathname, active, menu])

  return (
    <nav className="context-nav" aria-label={menu ? `${menu.title} sections` : 'Page sections'}>
      {menu?.items.map((item, index) => {
        const target = item.path || `${pathname}?view=${item.key}`
        const isActive = item.path ? pathname === item.path : item.key === active
        const labelWords = item.label.trim().split(/\s+/)
        return (
          <Link
            key={item.key}
            to={target}
            className={`context-btn ${isActive ? 'active' : ''}`}
            aria-current={isActive ? 'page' : undefined}
            title={item.label}
          >
            <span className="context-icon"><ContextGlyph name={item.icon} /></span>
            <span className="context-index">{String(index + 1).padStart(2, '0')}</span>
            <span className="context-copy">
              <span className="context-label">
                {labelWords.length === 2
                  ? labelWords.map((word, wordIndex) => <span key={`${word}-${wordIndex}`}>{word}</span>)
                  : item.label}
              </span>
            </span>
          </Link>
        )
      })}
      <button type="button" className="context-more" aria-label="Open all modules" onClick={openIndex}>
        <span aria-hidden="true">+</span><span>ALL</span>
      </button>
    </nav>
  )
}
