import { useCallback, useEffect, useState } from 'react'

const STORAGE_KEY = 'karna.modeLoader.respectReducedMotion'
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

function readRespectReducedMotion() {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === 'true'
  } catch {
    return false
  }
}

function readSystemReducedMotion() {
  return typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_MOTION_QUERY).matches
}

export function useModeLoaderReducedMotion() {
  const [respectReducedMotion, setRespectState] = useState(readRespectReducedMotion)
  const [systemReduced, setSystemReduced] = useState(readSystemReducedMotion)

  useEffect(() => {
    const sync = () => {
      setRespectState(readRespectReducedMotion())
      setSystemReduced(readSystemReducedMotion())
    }
    const media = window.matchMedia?.(REDUCED_MOTION_QUERY)
    window.addEventListener('storage', sync)
    media?.addEventListener?.('change', sync)
    return () => {
      window.removeEventListener('storage', sync)
      media?.removeEventListener?.('change', sync)
    }
  }, [])

  const setRespectReducedMotion = useCallback((value) => {
    const next = Boolean(value)
    try {
      if (next) window.localStorage.setItem(STORAGE_KEY, 'true')
      else window.localStorage.removeItem(STORAGE_KEY)
    } catch {
      // The setting still applies for this session.
    }
    setRespectState(next)
  }, [])

  return {
    respectReducedMotion,
    systemReduced,
    reduceLoaderMotion: respectReducedMotion && systemReduced,
    setRespectReducedMotion,
  }
}
