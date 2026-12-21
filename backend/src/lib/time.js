import { config } from '../config.js';

export const IST_TZ = 'Asia/Kolkata';

const istFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: IST_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  weekday: 'short',
});

export function istParts(date = new Date()) {
  const parts = Object.fromEntries(
    istFormatter.formatToParts(date).map((part) => [part.type, part.value]),
  );
  const hour = Number(parts.hour === '24' ? 0 : parts.hour);
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: parts.weekday,
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${String(hour).padStart(2, '0')}:${parts.minute}:${parts.second}`,
  };
}

export function nowIso() {
  return new Date().toISOString();
}

export function todayIst(date = new Date()) {
  return istParts(date).date;
}

export function minutesIst(date = new Date()) {
  const p = istParts(date);
  return p.hour * 60 + p.minute;
}

function parseHHMM(value) {
  const [h, m] = String(value).split(':').map(Number);
  return h * 60 + (m || 0);
}

export function isWeekend(date = new Date()) {
  const day = istParts(date).weekday;
  return day === 'Sat' || day === 'Sun';
}

export function isHoliday(date = new Date()) {
  return config.marketHolidays.includes(todayIst(date));
}

export function isTradingDay(date = new Date()) {
  return !isWeekend(date) && !isHoliday(date);
}

export function isMarketOpen(date = new Date()) {
  if (!isTradingDay(date)) return false;
  const current = minutesIst(date);
  return current >= parseHHMM(config.marketOpen) && current <= parseHHMM(config.marketClose);
}

export function marketSessionState(date = new Date()) {
  if (!isTradingDay(date)) return 'CLOSED';
  const current = minutesIst(date);
  if (current < parseHHMM(config.marketOpen)) return 'PRE_OPEN';
  if (current > parseHHMM(config.marketClose)) return 'CLOSED';
  return 'OPEN';
}

export function canEnterNewTrade(date = new Date()) {
  if (!isMarketOpen(date)) return { allowed: false, reason: 'Market session closed.' };
  if (minutesIst(date) < parseHHMM(config.noTradeBefore)) {
    return { allowed: false, reason: `No trade before ${config.noTradeBefore} IST.` };
  }
  if (minutesIst(date) >= parseHHMM(config.noTradeAfter)) {
    return { allowed: false, reason: `No new entry from ${config.noTradeAfter} IST onward. Open positions stay under management.` };
  }
  return { allowed: true, reason: null };
}

// Align a timestamp down to the start of the given minute bucket.
export function bucketStart(date, minutes) {
  const ms = new Date(date).getTime();
  const size = minutes * 60_000;
  return new Date(Math.floor(ms / size) * size);
}

export function nextCodeRotation(date = new Date()) {
  const p = istParts(date);
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  // IST midnight is 18:30 UTC of the previous calendar day.
  return new Date(next.getTime() - 5.5 * 3600_000 + 5.5 * 3600_000 - 5.5 * 3600_000 + 0);
}

// Exact next IST midnight as a UTC Date.
export function nextIstMidnight(date = new Date()) {
  const p = istParts(date);
  // Construct 00:00 IST for next day: IST = UTC+5:30.
  const utcMidnight = Date.UTC(p.year, p.month - 1, p.day + 1, 0, 0, 0);
  return new Date(utcMidnight - 5.5 * 3600_000);
}

export function secondsBetween(a, b) {
  return Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
}
