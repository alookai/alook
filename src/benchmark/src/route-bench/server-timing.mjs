import {
  normalizeApiEndpoint,
  round2,
  sanitizeAttributionText,
  summarizeMetric,
} from './attribution-sanitize.mjs'
import { ROUTE_TYPES } from './constants.mjs'

const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const QUERY_COUNT_PATTERNS = [
  /\b(?:queries|query_count|q|count|n)\s*[:=]\s*(\d+)\b/i,
  /\b(\d+)\s+quer(?:y|ies)\b/i,
]

function splitRespectingQuotes(input, delimiter) {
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

function unquoteParamValue(raw) {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    let out = ''
    let escaped = false
    for (let i = 1; i < trimmed.length - 1; i++) {
      const ch = trimmed[i]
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

function parseQueryCountFromDesc(desc) {
  if (typeof desc !== 'string' || !desc) return null
  for (const pattern of QUERY_COUNT_PATTERNS) {
    const match = desc.match(pattern)
    if (match) {
      const parsed = Number.parseInt(match[1], 10)
      if (Number.isInteger(parsed) && parsed >= 0) return parsed
    }
  }
  return null
}

function parseNonNegativeDuration(raw) {
  const numeric = typeof raw === 'number' ? raw : Number(unquoteParamValue(String(raw ?? '')))
  if (!Number.isFinite(numeric) || numeric < 0) return null
  return round2(numeric)
}

export function parseServerTimingHeader(headerValue, { maxEntries = 32, maxDescLength = 120 } = {}) {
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
    const name = rawName.toLowerCase().slice(0, 48)

    let durMs = null
    let desc = null

    for (let i = 1; i < tokens.length; i++) {
      const param = tokens[i].trim()
      if (!param) continue
      const eqIdx = param.indexOf('=')
      if (eqIdx <= 0) continue
      const key = param.slice(0, eqIdx).trim().toLowerCase()
      const val = param.slice(eqIdx + 1)
      if (key === 'dur') {
        const candidate = parseNonNegativeDuration(val)
        if (candidate !== null) durMs = candidate
      } else if (key === 'desc') {
        const cleanDesc = sanitizeAttributionText(unquoteParamValue(val), { maxLength: maxDescLength })
        if (cleanDesc) desc = cleanDesc
      }
    }

    const queryCount = parseQueryCountFromDesc(desc)
    parsed.push({
      name,
      durMs,
      desc,
      ...(queryCount !== null ? { queryCount } : {}),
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
    const queryCount = parseQueryCountFromDesc(desc)
    out.push({
      name,
      durMs,
      desc,
      ...(queryCount !== null ? { queryCount } : {}),
    })
  }
  return out
}

export function extractServerTimingFromHeaders(headers, opts) {
  if (!headers || typeof headers !== 'object') return []
  if (typeof headers.get === 'function') {
    return parseServerTimingHeader(headers.get('server-timing'), opts)
  }
  const values = []
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === 'server-timing' && val !== undefined && val !== null) {
      values.push(Array.isArray(val) ? val.join(', ') : String(val))
    }
  }
  if (values.length === 0) return []
  return parseServerTimingHeader(values, opts)
}

function summarizeRequestGroup(requests) {
  const ttfbs = []
  const downloads = []
  const transfers = []
  const serverTotals = []
  const networkOverheads = []
  const stageBuckets = new Map()
  const d1MaxDurs = []
  const d1MaxDescBuckets = new Map()
  let d1MaxCount = 0
  let slowestD1MaxDur = -1
  let slowestD1MaxDesc = null
  let serverTimingSampleCount = 0

  for (const req of requests) {
    if (typeof req.ttfbMs === 'number' && Number.isFinite(req.ttfbMs)) ttfbs.push(req.ttfbMs)
    if (typeof req.downloadMs === 'number' && Number.isFinite(req.downloadMs)) downloads.push(req.downloadMs)
    if (typeof req.transferSize === 'number' && Number.isFinite(req.transferSize)) transfers.push(req.transferSize)

    const timings = Array.isArray(req.serverTiming) ? req.serverTiming : []
    if (timings.length === 0) continue
    serverTimingSampleCount += 1

    let totalDurMs = null
    for (const metric of timings) {
      if (!metric || typeof metric.name !== 'string') continue
      let bucket = stageBuckets.get(metric.name)
      if (!bucket) {
        bucket = { count: 0, durs: [], queryCounts: [], slowestDur: -1, slowestDesc: null }
        stageBuckets.set(metric.name, bucket)
      }
      bucket.count += 1
      const hasDur = typeof metric.durMs === 'number' && Number.isFinite(metric.durMs)
      const cleanDesc = typeof metric.desc === 'string' && metric.desc.trim()
        ? sanitizeAttributionText(metric.desc, { maxLength: 120 })
        : null
      if (hasDur) {
        bucket.durs.push(metric.durMs)
        if (metric.name === 'total' && totalDurMs === null) {
          totalDurMs = metric.durMs
        }
        if (cleanDesc && metric.durMs > bucket.slowestDur) {
          bucket.slowestDur = metric.durMs
          bucket.slowestDesc = cleanDesc
        }
      } else if (cleanDesc && bucket.slowestDesc === null) {
        bucket.slowestDesc = cleanDesc
      }
      if (typeof metric.queryCount === 'number' && Number.isInteger(metric.queryCount) && metric.queryCount >= 0) {
        bucket.queryCounts.push(metric.queryCount)
      }
      if (metric.name === 'd1_max') {
        d1MaxCount += 1
        if (hasDur) {
          d1MaxDurs.push(metric.durMs)
          if (cleanDesc && metric.durMs > slowestD1MaxDur) {
            slowestD1MaxDur = metric.durMs
            slowestD1MaxDesc = cleanDesc
          }
        } else if (cleanDesc && slowestD1MaxDesc === null) {
          slowestD1MaxDesc = cleanDesc
        }
        if (cleanDesc) {
          let descBucket = d1MaxDescBuckets.get(cleanDesc)
          if (!descBucket) {
            descBucket = { desc: cleanDesc, count: 0, durs: [] }
            d1MaxDescBuckets.set(cleanDesc, descBucket)
          }
          descBucket.count += 1
          if (hasDur) descBucket.durs.push(metric.durMs)
        }
      }
    }

    if (totalDurMs !== null) {
      serverTotals.push(totalDurMs)
      if (typeof req.ttfbMs === 'number' && Number.isFinite(req.ttfbMs)) {
        networkOverheads.push(round2(Math.max(0, req.ttfbMs - totalDurMs)))
      }
    }
  }

  const stages = {}
  for (const [name, bucket] of [...stageBuckets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    stages[name] = {
      count: bucket.count,
      durMs: summarizeMetric(bucket.durs),
      queryCount: summarizeMetric(bucket.queryCounts),
      ...(name === 'd1_max' ? { slowestDesc: bucket.slowestDesc } : {}),
    }
  }

  const topD1MaxDescs = [...d1MaxDescBuckets.values()]
    .map(item => {
      const dist = summarizeMetric(item.durs)
      return {
        desc: item.desc,
        count: item.count,
        maxDurMs: dist.max,
        p95DurMs: dist.p95,
      }
    })
    .sort((a, b) => {
      const maxDiff = (b.maxDurMs ?? -1) - (a.maxDurMs ?? -1)
      if (maxDiff !== 0) return maxDiff
      if (b.count !== a.count) return b.count - a.count
      return a.desc.localeCompare(b.desc)
    })
    .slice(0, 5)

  return {
    count: requests.length,
    ttfbMs: summarizeMetric(ttfbs),
    downloadMs: summarizeMetric(downloads),
    transferSize: summarizeMetric(transfers),
    hasServerTiming: serverTimingSampleCount > 0,
    serverTimingSampleCount,
    serverTotalMs: summarizeMetric(serverTotals),
    networkOverheadMs: summarizeMetric(networkOverheads),
    d1Max: {
      count: d1MaxCount,
      durMs: summarizeMetric(d1MaxDurs),
      slowestDesc: slowestD1MaxDesc,
      topDescs: topD1MaxDescs,
    },
    stages,
  }
}

export function summarizeApiAttribution(samples = [], { activeRouteTypes = ROUTE_TYPES } = {}) {
  const safeSamples = Array.isArray(samples) ? samples.filter(s => s && s.ok) : []
  const byEndpointMap = new Map()
  const byRouteAndMode = {}

  for (const routeType of activeRouteTypes) {
    byRouteAndMode[routeType] = {}
    for (const mode of ['cold', 'warm']) {
      const groupReqs = []
      for (const sample of safeSamples) {
        if (sample.routeType !== routeType || sample.mode !== mode) continue
        for (const req of sample.apiRequests ?? []) {
          groupReqs.push(req)
        }
      }
      byRouteAndMode[routeType][mode] = summarizeRequestGroup(groupReqs)
    }
  }

  for (const sample of safeSamples) {
    for (const req of sample.apiRequests ?? []) {
      const method = String(req.method || 'GET').toUpperCase()
      const endpoint = normalizeApiEndpoint(req.path || '')
      const key = `${method} ${endpoint}`
      let bucket = byEndpointMap.get(key)
      if (!bucket) {
        bucket = { method, endpoint, requests: [] }
        byEndpointMap.set(key, bucket)
      }
      bucket.requests.push(req)
    }
  }

  const sortedEntries = [...byEndpointMap.entries()]
    .map(([key, bucket]) => ({
      key,
      method: bucket.method,
      endpoint: bucket.endpoint,
      ...summarizeRequestGroup(bucket.requests),
    }))
    .sort((a, b) => {
      const p95Diff = (b.ttfbMs.p95 ?? -1) - (a.ttfbMs.p95 ?? -1)
      if (p95Diff !== 0) return p95Diff
      if (b.count !== a.count) return b.count - a.count
      return a.key.localeCompare(b.key)
    })

  const byEndpoint = {}
  for (const item of sortedEntries) {
    const { key, ...rest } = item
    byEndpoint[key] = rest
  }

  return {
    byEndpoint,
    byRouteAndMode,
  }
}
