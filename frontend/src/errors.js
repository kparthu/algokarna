// Turn an API error into one readable line, including field-level validation.
export function errorText(cause, fallback = 'The request failed.') {
  if (!cause) return fallback
  const detail = cause.data?.detail
  if (typeof detail === 'string') return detail
  if (detail && Array.isArray(detail.errors) && detail.errors.length) {
    return detail.errors.join(' ')
  }
  if (Array.isArray(detail) && detail.length) {
    return detail.map((item) => item.msg ?? String(item)).join(' ')
  }
  return cause.message || fallback
}
