// Shared helpers for mode-scoped UI state.
// A response is accepted only when it belongs to the active mode and to the
// latest request. This prevents an old response from overwriting new data.

export function clearedModeView(mode = null) {
  return { mode, data: null, loading: Boolean(mode), error: null }
}

export function isCurrentModeResponse({
  activeMode,
  requestedMode,
  payloadMode,
  requestId,
  latestRequestId,
}) {
  return Boolean(activeMode)
    && requestedMode === activeMode
    && payloadMode === activeMode
    && requestId === latestRequestId
}

export function filterModeRows(activeMode, rows) {
  if (!activeMode) return []
  return (rows ?? []).filter((row) => row?.mode === activeMode)
}
