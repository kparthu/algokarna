import { useEffect, useState } from 'react'

export const IST_TZ = 'Asia/Kolkata'

const partsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: IST_TZ,
  day: '2-digit',
  month: 'short',
  weekday: 'long',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

const numericFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: IST_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export function useIstClock(intervalMs = 1000) {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}

export function istParts(date = new Date()) {
  const parts = Object.fromEntries(
    partsFormatter.formatToParts(date).map((part) => [part.type, part.value]),
  )
  const hour24 = Number(parts.hour)
  return {
    day: parts.day,
    month: parts.month.toUpperCase(),
    weekday: parts.weekday.toUpperCase(),
    hour24: String(hour24),
    hour12: String(hour24 % 12 || 12).padStart(2, '0'),
    minute: parts.minute,
    second: parts.second,
    meridiem: hour24 >= 12 ? 'PM' : 'AM',
  }
}

const weekdayFormatter = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' })
const dayFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric' })
const monthFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short' })

export function buildWeekStrip(date = new Date()) {
  const numeric = Object.fromEntries(
    numericFormatter.formatToParts(date).map((part) => [part.type, part.value]),
  )
  const anchor = new Date(Date.UTC(Number(numeric.year), Number(numeric.month) - 1, Number(numeric.day)))
  const weekStart = new Date(anchor)
  weekStart.setUTCDate(anchor.getUTCDate() - anchor.getUTCDay())

  const cells = Array.from({ length: 7 }, (_, index) => {
    const cellDate = new Date(weekStart)
    cellDate.setUTCDate(weekStart.getUTCDate() + index)
    return {
      initial: weekdayFormatter.format(cellDate).slice(0, 1),
      day: dayFormatter.format(cellDate),
      month: monthFormatter.format(cellDate).toUpperCase(),
      today: index === anchor.getUTCDay(),
      iso: cellDate.toISOString().slice(0, 10),
    }
  })

  return cells
}

export function marketWindowLabel() {
  return 'SESSION 09:15–15:30 IST'
}
