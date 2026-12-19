/*
 * Helmx packages/protocol/src/schema-date-range.ts, f8880ec0967c1e00a01a55e39b9ac7459e226735
 *
 * MIT License
 *
 * Copyright (c) 2026 Helmx Authors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/** Temporal formats and ordering for schema range widgets. */
export type SchemaTemporalFormat = 'date' | 'time' | 'date-time'
export type SchemaDateRangeWidget = 'date-range' | 'time-range' | 'date-time-range'

export function schemaDateRangeFormat(widget: unknown): SchemaTemporalFormat | undefined {
  switch (widget) {
    case 'date-range': return 'date'
    case 'time-range': return 'time'
    case 'date-time-range': return 'date-time'
    default: return undefined
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
const OFFSET_TIME = /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d|60)(?:\.(\d+))?(?:[Zz]|([+-])([01]\d|2[0-3]):([0-5]\d))$/
const MINUTES_PER_DAY = 24 * 60

function dateSeconds(value: string): number | undefined {
  if (!DATE.test(value)) return undefined
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date.getTime() / 1000 : undefined
}

interface TemporalPoint {
  seconds: number
  leapSecond: boolean
  fraction: string
}

function temporalPoint(format: SchemaTemporalFormat, value: string): TemporalPoint | undefined {
  const day = format === 'time' ? 0 : dateSeconds(value.slice(0, 10))
  if (day === undefined) return undefined
  if (format === 'date') return value.length === 10 ? { seconds: day, leapSecond: false, fraction: '' } : undefined
  if (format === 'date-time' && value[10] !== 'T' && value[10] !== 't') return undefined
  const match = OFFSET_TIME.exec(format === 'time' ? value : value.slice(11))
  if (match === null) return undefined
  const [, hours, minutes, seconds, fraction = '', offsetSign, offsetHours = '0', offsetMinutes = '0'] = match
  const offset = (Number(offsetHours) * 60 + Number(offsetMinutes)) * (offsetSign === '-' ? -1 : 1)
  const utcMinutes = Number(hours) * 60 + Number(minutes) - offset
  const leapSecond = seconds === '60'
  if (leapSecond && (utcMinutes % MINUTES_PER_DAY + MINUTES_PER_DAY) % MINUTES_PER_DAY !== MINUTES_PER_DAY - 1) return undefined
  // Preserve precision beyond milliseconds and distinguish leap seconds from the following ordinary second.
  return { seconds: day + utcMinutes * 60 + (leapSecond ? 59 : Number(seconds)), leapSecond, fraction }
}

export function isSchemaTemporalValue(format: SchemaTemporalFormat, value: string): boolean {
  return temporalPoint(format, value) !== undefined
}

/** Compare inclusive endpoints. Time-only values share one reference date, including any day rollover caused by the offset. */
export function isSchemaDateRangeReversed(widget: unknown, start: unknown, end: unknown): boolean {
  const format = schemaDateRangeFormat(widget)
  if (format === undefined || typeof start !== 'string' || typeof end !== 'string') return false
  const from = temporalPoint(format, start)
  const to = temporalPoint(format, end)
  if (from === undefined || to === undefined) return false
  if (from.seconds !== to.seconds) return from.seconds > to.seconds
  if (from.leapSecond !== to.leapSecond) return from.leapSecond
  const precision = Math.max(from.fraction.length, to.fraction.length)
  return from.fraction.padEnd(precision, '0') > to.fraction.padEnd(precision, '0')
}

// Intl accepts ICU shortcuts such as PST and CST in addition to tzdb identifiers.
const TZDB_UNQUALIFIED_NAMES = new Set([
  'CET', 'CST6CDT', 'CUBA', 'EET', 'EGYPT', 'EIRE', 'EST', 'EST5EDT', 'FACTORY', 'GB', 'GB-EIRE',
  'GMT', 'GMT+0', 'GMT-0', 'GMT0', 'GREENWICH', 'HONGKONG', 'HST', 'ICELAND', 'IRAN', 'ISRAEL',
  'JAMAICA', 'JAPAN', 'KWAJALEIN', 'LIBYA', 'MET', 'MST', 'MST7MDT', 'NAVAJO', 'NZ', 'NZ-CHAT',
  'POLAND', 'PORTUGAL', 'PRC', 'PST8PDT', 'ROC', 'ROK', 'SINGAPORE', 'TURKEY', 'UCT', 'UNIVERSAL',
  'UTC', 'WET', 'W-SU', 'ZULU',
])

export function isSchemaTimezoneValue(value: string): boolean {
  // Intl can also accept fixed offsets, which belong to the time format instead.
  if (!value.includes('/') && !TZDB_UNQUALIFIED_NAMES.has(value.toUpperCase())) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch { return false }
}
