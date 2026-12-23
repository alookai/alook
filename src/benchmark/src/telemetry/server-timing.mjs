import { round2 } from './stats.mjs'
import { sanitizeAttributionText } from './sanitize.mjs'

const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/
const STRICT_NON_NEGATIVE_NUMBER_RE = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

const QUERY_COUNT_PATTERNS = [
  /(?:^|[\s,;([])(?:queries|query_count|q|count|n)\s*[:=]\s*(\d+)(?:\b|$)/i,
  /(?:^|[\s,;([])(\d+)\s*(?:queries|query|stmts?|statements?)(?:\b|$)/i,
]

const ROWS_READ_PATTERNS = [
  /(?:^|[\s,;([])(?:rows_read|rowsRead|rows)\s*[:=]\s*(\d+)(?:\b|$)/i,
  /(?:^|[\s,;([])(\d+)\s+rows?_?read(?:\b|$)/i,
]

export function splitRespectingQuotes(input, delimiter) {
  const parts = []
  let current = ''
  let inQuotes = false
  let escaped = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inQuotes) {
      if (escaped) {
        current += ch
        escaped = false
      } else if (ch === '\\') {
        current += ch
        escaped = true
      } else if (ch === '"') {
        current += ch
        inQuotes = false
      } else {
        current += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
      current += ch
    } else if (ch === delimiter) {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current)
  return parts
}

export function unquoteParamValue(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"')) {
    const body = trimmed.length >= 2 && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed.slice(1)
    let out = ''
    let escaped = false
    for (let i = 0; i < body.length; i++) {
      const ch = body[i]
      if (escaped) {
        out += ch
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else {
        out += ch
      }
    }
    return out
  }
  return trimmed
}

export function parseQueryCountFromDesc(desc) {
  if (typeof desc !== 'string' || !desc) return null
  for (const pattern of QUERY_COUNT_PATTERNS) {
    const match = pattern.exec(desc)
    if (match) {
      const parsed = Number.parseInt(match[1], 10)
      if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
    }
  }
  return null
}

export function parseRowsReadFromDesc(desc) {
  if (typeof desc !== 'string' || !desc) return null
  for (const pattern of ROWS_READ_PATTERNS) {
    const match = pattern.exec(desc)
    if (match) {
      const parsed = Number.parseInt(match[1], 10)
      if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
    }
  }
  return null
}

export function parseNonNegativeDuration(raw, { strict = false, round = true } = {}) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null
    return round ? round2(raw) : raw
  }
  const unquoted = unquoteParamValue(raw).trim()
  if (!unquoted) return null
  if (strict && !STRICT_NON_NEGATIVE_NUMBER_RE.test(unquoted)) return null
  const numeric = Number(unquoted)
  if (!Number.isFinite(numeric) || numeric < 0) return null
  return round ? round2(numeric) : numeric
}

export function parseServerTimingEntries(headerValue, {
  maxEntries = 32,
  maxDescLength = 120,
  strictDur = false,
  roundDur = true,
  sanitizeDesc = (value) => sanitizeAttributionText(value, { maxLength: maxDescLength }) || null,
} = {}) {
  if (headerValue === null || headerValue === undefined) return []
  const rawString = Array.isArray(headerValue)
    ? headerValue.filter(v => typeof v === 'string').join(', ')
    : typeof headerValue === 'string'
      ? headerValue
      : ''
  if (!rawString.trim()) return []

  const normalized = rawString.replace(/\r?\n/g, ', ')
  const rawMetrics = splitRespectingQuotes(normalized, ',')
  const parsed = []

  for (const segment of rawMetrics) {
    if (parsed.length >= maxEntries) break
    const trimmedSegment = segment.trim()
    if (!trimmedSegment) continue

    const tokens = splitRespectingQuotes(trimmedSegment, ';')
    const rawName = (tokens[0] ?? '').trim()
    if (!rawName || !HTTP_TOKEN_RE.test(rawName)) continue
    const name = rawName.toLowerCase().slice(0, 64)

    let durMs = null
    let rawDesc = null
    let seenDur = false
    let seenDesc = false

    for (let i = 1; i < tokens.length; i++) {
      const param = tokens[i].trim()
      if (!param) continue
      const eqIdx = param.indexOf('=')
      if (eqIdx <= 0) continue
      const key = param.slice(0, eqIdx).trim().toLowerCase()
      const val = param.slice(eqIdx + 1)
      if (key === 'dur' && (!strictDur || !seenDur)) {
        seenDur = true
        const candidate = parseNonNegativeDuration(val, { strict: strictDur, round: roundDur })
        if (candidate !== null) durMs = candidate
      } else if (key === 'desc' && (!strictDur || !seenDesc)) {
        seenDesc = true
        rawDesc = unquoteParamValue(val)
      }
    }

    const desc = rawDesc !== null ? sanitizeDesc(rawDesc) : null
    const queryCount = parseQueryCountFromDesc(rawDesc ?? desc)
    const rowsRead = parseRowsReadFromDesc(rawDesc ?? desc)
    parsed.push({
      name,
      durMs,
      desc,
      ...(queryCount !== null ? { queryCount } : {}),
      ...(rowsRead !== null ? { rowsRead } : {}),
    })
  }

  return parsed
}

export function normalizeResourceServerTiming(entries, { maxEntries = 32, maxDescLength = 120 } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const out = []
  for (const entry of entries) {
    if (out.length >= maxEntries) break
    if (!entry || typeof entry !== 'object') continue
    const rawName = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (!rawName || !HTTP_TOKEN_RE.test(rawName)) continue
    const name = rawName.toLowerCase().slice(0, 48)
    const durMs = entry.duration === undefined || entry.duration === null
      ? null
      : parseNonNegativeDuration(entry.duration)
    const rawDesc = typeof entry.description === 'string'
      ? entry.description
      : typeof entry.desc === 'string'
        ? entry.desc
        : ''
    const desc = sanitizeAttributionText(rawDesc, { maxLength: maxDescLength }) || null
    const queryCount = parseQueryCountFromDesc(rawDesc || desc)
    const rowsRead = parseRowsReadFromDesc(rawDesc || desc)
    out.push({
      name,
      durMs,
      desc,
      ...(queryCount !== null ? { queryCount } : {}),
      ...(rowsRead !== null ? { rowsRead } : {}),
    })
  }
  return out
}

export function extractServerTimingFromHeaders(headers, opts) {
  if (!headers || typeof headers !== 'object') return []
  if (typeof headers.get === 'function') {
    return parseServerTimingEntries(headers.get('server-timing'), opts)
  }
  const values = []
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === 'server-timing' && val !== undefined && val !== null) {
      values.push(Array.isArray(val) ? val.join(', ') : String(val))
    }
  }
  if (values.length === 0) return []
  return parseServerTimingEntries(values, opts)
}
