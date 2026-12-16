import { distribution } from '../report.mjs'

const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const CONTROL_CHARS_RE = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]+`, 'g')

const SECRET_TEXT_PATTERNS = [
  /(?:__secure-)?better-auth\.session_token=[^\s;,'"]+/gi,
  /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{6,}/gi,
  /\b(?:token|secret|password|passwd|apikey|api_key|access_token|refresh_token|session_token|cookie|authorization|auth|signature|sig)\s*[:=]\s*[^\s;,&,'"]+/gi,
]

const SENSITIVE_QUERY_PARAM_RE = /(?:token|secret|cookie|auth|session|password|passwd|key|sig)/i
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCALE_ID_SEGMENT_RE = /^lt_scale_[a-z0-9_]+$/i
const OPAQUE_ID_SEGMENT_RE = /^(?=.*\d)[a-z0-9_-]{16,}$/i

const RESOURCE_ID_PLACEHOLDERS = new Map([
  ['servers', ':serverId'],
  ['channels', ':channelId'],
  ['dms', ':dmId'],
  ['users', ':userId'],
  ['messages', ':messageId'],
  ['threads', ':threadId'],
  ['posts', ':postId'],
  ['bots', ':botId'],
])

export function round2(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.round(value * 100) / 100
}

export function finiteNumbers(values) {
  if (!Array.isArray(values)) return []
  return values.filter(value => typeof value === 'number' && Number.isFinite(value))
}

export function summarizeMetric(values) {
  const clean = finiteNumbers(values)
  const dist = distribution(clean)
  const mean = clean.length > 0
    ? clean.reduce((sum, v) => sum + v, 0) / clean.length
    : null
  return {
    n: dist.n,
    min: dist.min,
    p50: dist.p50,
    p95: dist.p95,
    max: dist.max,
    mean,
  }
}

export function clampString(value, maxLength = 120) {
  if (typeof value !== 'string') return ''
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : 120
  if (value.length <= limit) return value
  if (limit <= 3) return value.slice(0, limit)
  return `${value.slice(0, limit - 3)}...`
}

export function sanitizeAttributionText(raw, { maxLength = 120, fallback = '' } = {}) {
  if (typeof raw !== 'string') return fallback
  let cleaned = raw
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return fallback
  for (const pattern of SECRET_TEXT_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[redacted]')
  }
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim()
  if (!cleaned) return fallback
  return clampString(cleaned, maxLength)
}

function stripQueryAndHash(raw) {
  const qIdx = raw.indexOf('?')
  const hIdx = raw.indexOf('#')
  let cut = raw.length
  if (qIdx >= 0 && qIdx < cut) cut = qIdx
  if (hIdx >= 0 && hIdx < cut) cut = hIdx
  return raw.slice(0, cut)
}

export function sanitizeUrl(rawUrl, { maxLength = 180 } = {}) {
  if (typeof rawUrl !== 'string') return ''
  const trimmed = rawUrl.replace(CONTROL_CHARS_RE, '').trim()
  if (!trimmed) return ''
  if (/^data:/i.test(trimmed)) return '[data-url]'

  let normalized = ''
  if (/^blob:/i.test(trimmed)) {
    const inner = trimmed.slice(5)
    try {
      const parsed = new URL(inner)
      normalized = `blob:${parsed.pathname || '/'}`
    } catch {
      normalized = `blob:${stripQueryAndHash(inner)}`
    }
  } else if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      normalized = parsed.pathname || '/'
    } catch {
      normalized = stripQueryAndHash(trimmed).replace(/^https?:\/\/[^/]*/i, '') || '/'
    }
  } else {
    const withoutQuery = stripQueryAndHash(trimmed)
    normalized = withoutQuery.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1')
  }

  return sanitizeAttributionText(normalized, { maxLength, fallback: '' })
}

export function sanitizeApiPath(rawUrlOrPath, { maxLength = 220 } = {}) {
  if (typeof rawUrlOrPath !== 'string') return ''
  const trimmed = rawUrlOrPath.replace(CONTROL_CHARS_RE, '').trim()
  if (!trimmed) return ''

  let pathname = ''
  let search = ''
  try {
    const parsed = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(trimmed, 'http://route-bench.invalid')
    pathname = parsed.pathname || '/'
    const safeParams = new URLSearchParams()
    for (const [key, val] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) continue
      const safeVal = sanitizeAttributionText(val, { maxLength: 64 })
      if (safeVal !== '[redacted]') safeParams.append(key, safeVal)
    }
    const qs = safeParams.toString()
    search = qs ? `?${qs}` : ''
  } catch {
    pathname = stripQueryAndHash(trimmed)
  }

  return sanitizeAttributionText(`${pathname}${search}`, { maxLength, fallback: '/' })
}

export function normalizeApiEndpoint(rawUrlOrPath) {
  if (typeof rawUrlOrPath !== 'string' || !rawUrlOrPath.trim()) return '/unknown'
  let pathname = ''
  try {
    const parsed = /^https?:\/\//i.test(rawUrlOrPath)
      ? new URL(rawUrlOrPath)
      : new URL(rawUrlOrPath, 'http://route-bench.invalid')
    pathname = parsed.pathname || '/'
  } catch {
    pathname = stripQueryAndHash(rawUrlOrPath.trim()) || '/'
  }

  const parts = pathname.split('/')
  const normalized = []
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]
    if (!seg) {
      normalized.push(seg)
      continue
    }
    const prev = i > 0 ? parts[i - 1] : ''
    const placeholder = RESOURCE_ID_PLACEHOLDERS.get(prev)
    if (placeholder && seg !== 'me' && seg !== 'new') {
      normalized.push(placeholder)
    } else if (SCALE_ID_SEGMENT_RE.test(seg) || UUID_SEGMENT_RE.test(seg) || OPAQUE_ID_SEGMENT_RE.test(seg)) {
      normalized.push(':id')
    } else {
      normalized.push(seg)
    }
  }

  return sanitizeAttributionText(normalized.join('/') || '/', { maxLength: 180, fallback: '/unknown' })
}
