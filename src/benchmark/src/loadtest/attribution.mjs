import { distribution } from '../report.mjs'

export const DEFAULT_BUCKET_SEC = 10
export const DEFAULT_OUTLIER_LIMIT = 10
export const DEFAULT_TOP_SCRIPTS_LIMIT = 10
export const DOM_REGION_NAMES = Object.freeze([
  'ServerRail',
  'ChannelSidebar',
  'MessageList',
  'Composer',
  'overlaysPortals',
  'svg',
])

const MAX_SERVER_TIMING_ENTRIES = 16
const RFC_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/
const STRICT_NON_NEGATIVE_NUMBER_RE = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
const URL_IN_TEXT_RE = /\b(?:https?|wss?):\/\/[^\s"'<>]+/gi
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi
const BETTER_AUTH_COOKIE_RE = /\b(?:__Secure-)?better-auth\.session_token=[^;\s,&"']+/gi
const HEADER_COOKIE_RE = /\b(set-cookie|cookie)\s*[:=]\s*[^\n]+/gi
const SENSITIVE_KV_RE = /\b(authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|session[_-]?seed|invite[_-]?token|token|secret|password|passwd|session)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s;,\]})&]+)/gi

function round2(value) {
  return Math.round(value * 100) / 100
}

function round3(value) {
  return Math.round(value * 1000) / 1000
}

function stripUrlParts(raw) {
  try {
    const parsed = new URL(raw)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return raw.replace(/[?#].*$/, '').replace(/\/\/[^/@\s]+@/, '//')
  }
}

function stripControlChars(input, replacement) {
  let out = ''
  let prevWasControl = false
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code < 32 || code === 127) {
      if (replacement && !prevWasControl) out += replacement
      prevWasControl = true
    } else {
      out += input[i]
      prevWasControl = false
    }
  }
  return out
}

export function redactSensitiveText(input, maxLength = 160) {
  if (typeof input !== 'string') return null
  let cleaned = stripControlChars(input, ' ').trim()
  if (!cleaned) return null

  cleaned = cleaned.replace(URL_IN_TEXT_RE, match => stripUrlParts(match))
  cleaned = cleaned.replace(BETTER_AUTH_COOKIE_RE, '[REDACTED_COOKIE]')
  cleaned = cleaned.replace(HEADER_COOKIE_RE, '$1=[REDACTED]')
  cleaned = cleaned.replace(AUTH_SCHEME_RE, '$1 [REDACTED]')
  cleaned = cleaned.replace(JWT_RE, '[REDACTED_JWT]')
  cleaned = cleaned.replace(SENSITIVE_KV_RE, '$1$2[REDACTED]')

  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength)
  }
  return cleaned
}

export function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = stripControlChars(rawUrl, '').trim()
  if (!trimmed) return null

  let stripped
  if (/^(?:https?|wss?):\/\//i.test(trimmed)) {
    stripped = stripUrlParts(trimmed)
  } else {
    stripped = trimmed.replace(/[?#].*$/, '').replace(/\/\/[^/@\s]+@/, '//')
  }
  return redactSensitiveText(stripped, 200)
}

export function sanitizeError(rawError) {
  return redactSensitiveText(rawError, 160)
}

export function sanitizeMetricDesc(rawDesc) {
  return redactSensitiveText(rawDesc, 120)
}

function splitUnquoted(input, delimiter) {
  const parts = []
  let current = ''
  let inQuotes = false
  let escaped = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (inQuotes && ch === '\\') {
      current += ch
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      current += ch
      continue
    }
    if (!inQuotes && ch === delimiter) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  parts.push(current)
  return parts
}

function unquoteParamValue(raw) {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"')) {
    if (trimmed.length < 2 || !trimmed.endsWith('"')) {
      return trimmed.slice(1).replace(/\\(.)/g, '$1')
    }
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1')
  }
  return trimmed
}

function parseNonNegativeDur(raw) {
  const unquoted = unquoteParamValue(raw).trim()
  if (!STRICT_NON_NEGATIVE_NUMBER_RE.test(unquoted)) return null
  const value = Number(unquoted)
  return Number.isFinite(value) && value >= 0 ? value : null
}

function extractD1QueryCount(rawDesc) {
  if (typeof rawDesc !== 'string' || !rawDesc) return null
  const keyMatch = /(?:^|[\s,;([])(?:n|queries|query_count|q|count)\s*[=:]\s*(\d+)(?:\b|$)/i.exec(rawDesc)
  if (keyMatch) {
    const parsed = Number.parseInt(keyMatch[1], 10)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  const suffixMatch = /(?:^|[\s,;([])(\d+)\s*(?:queries|query|stmts?|statements?)(?:\b|$)/i.exec(rawDesc)
  if (suffixMatch) {
    const parsed = Number.parseInt(suffixMatch[1], 10)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

export function parseServerTiming(header) {
  if (typeof header !== 'string' || !header.trim()) return null

  const rawEntries = splitUnquoted(header, ',')
  const metrics = Object.create(null)
  let metricCount = 0
  let authMs = null
  let d1Ms = null
  let d1Queries = null
  let d1MaxMs = null
  let d1MaxDesc = null
  let wsDoMs = null
  let totalMs = null

  for (const rawEntry of rawEntries) {
    if (metricCount >= MAX_SERVER_TIMING_ENTRIES) break
    const trimmedEntry = rawEntry.trim()
    if (!trimmedEntry) continue

    const segments = splitUnquoted(trimmedEntry, ';')
    const rawName = (segments[0] ?? '').trim()
    if (!RFC_TOKEN_RE.test(rawName)) continue

    const name = rawName.toLowerCase()
    let durMs = null
    let rawDesc = null
    let seenDur = false
    let seenDesc = false

    for (let i = 1; i < segments.length; i++) {
      const param = segments[i].trim()
      if (!param) continue
      const eqIdx = param.indexOf('=')
      if (eqIdx < 1) continue
      const key = param.slice(0, eqIdx).trim().toLowerCase()
      const value = param.slice(eqIdx + 1)

      if (key === 'dur' && !seenDur) {
        seenDur = true
        durMs = parseNonNegativeDur(value)
      } else if (key === 'desc' && !seenDesc) {
        seenDesc = true
        rawDesc = unquoteParamValue(value)
      }
    }

    const safeDesc = rawDesc !== null ? sanitizeMetricDesc(rawDesc) : null
    if (!Object.hasOwn(metrics, name)) {
      metrics[name] = { durMs, desc: safeDesc }
      metricCount++
    } else if (durMs !== null) {
      metrics[name].durMs = metrics[name].durMs === null ? durMs : round3(metrics[name].durMs + durMs)
      if (!metrics[name].desc && safeDesc) metrics[name].desc = safeDesc
    }

    if (name === 'auth' && durMs !== null) {
      authMs = authMs === null ? durMs : round3(authMs + durMs)
    } else if (name === 'd1') {
      if (durMs !== null) d1Ms = d1Ms === null ? durMs : round3(d1Ms + durMs)
      const queries = extractD1QueryCount(rawDesc)
      if (queries !== null) d1Queries = d1Queries === null ? queries : d1Queries + queries
    } else if (name === 'd1_max' || name === 'd1-max') {
      if (durMs !== null) {
        if (d1MaxMs === null || durMs > d1MaxMs) {
          d1MaxMs = durMs
          if (safeDesc !== null) d1MaxDesc = safeDesc
        }
      } else if (d1MaxDesc === null && safeDesc !== null) {
        d1MaxDesc = safeDesc
      }
    } else if ((name === 'ws_do' || name === 'ws-do') && durMs !== null) {
      wsDoMs = wsDoMs === null ? durMs : round3(wsDoMs + durMs)
    } else if (name === 'total' && durMs !== null) {
      totalMs = totalMs === null ? durMs : round3(totalMs + durMs)
    }
  }

  if (metricCount === 0) return null

  return {
    authMs,
    d1Ms,
    d1Queries,
    d1MaxMs,
    d1MaxDesc,
    wsDoMs,
    totalMs,
    metrics,
  }
}

export function compactServerTimingSummary(parsed) {
  if (!parsed || typeof parsed !== 'object') return null
  const authMs = Number.isFinite(parsed.authMs) ? parsed.authMs : null
  const d1Ms = Number.isFinite(parsed.d1Ms) ? parsed.d1Ms : null
  const d1Queries = Number.isInteger(parsed.d1Queries) && parsed.d1Queries >= 0 ? parsed.d1Queries : null
  const d1MaxMs = Number.isFinite(parsed.d1MaxMs) ? parsed.d1MaxMs : null
  const d1MaxDesc = sanitizeMetricDesc(parsed.d1MaxDesc)
  const wsDoMs = Number.isFinite(parsed.wsDoMs) ? parsed.wsDoMs : null
  const totalMs = Number.isFinite(parsed.totalMs) ? parsed.totalMs : null
  if (
    authMs === null
    && d1Ms === null
    && d1Queries === null
    && d1MaxMs === null
    && d1MaxDesc === null
    && wsDoMs === null
    && totalMs === null
  ) {
    return null
  }
  return { authMs, d1Ms, d1Queries, d1MaxMs, d1MaxDesc, wsDoMs, totalMs }
}

function resolveMessageServerTiming(message) {
  if (message?.serverTiming && typeof message.serverTiming === 'object') {
    return message.serverTiming
  }
  if (typeof message?.serverTimingHeader === 'string') {
    return parseServerTiming(message.serverTimingHeader)
  }
  return null
}

function resolveMessageElapsedSec(message, fallbackRatePerSec) {
  if (Number.isFinite(message?.elapsedSec) && message.elapsedSec >= 0) {
    return round3(message.elapsedSec)
  }
  if (Number.isFinite(message?.seq) && Number.isFinite(fallbackRatePerSec) && fallbackRatePerSec > 0) {
    return round3(Math.max(0, message.seq / fallbackRatePerSec))
  }
  return 0
}

function resolveWsReceiveDist(message) {
  if (message?.ws?.receiveMs && typeof message.ws.receiveMs === 'object') {
    return message.ws.receiveMs
  }
  if (Array.isArray(message?.ws?.latenciesMs)) {
    return distribution(message.ws.latenciesMs)
  }
  return distribution([])
}

function computeMessageWsSpread(wsDist) {
  const min = wsDist?.min
  if (!Number.isFinite(min)) {
    return { p50: null, p95: null, max: null }
  }
  return {
    p50: Number.isFinite(wsDist.p50) ? Math.max(0, wsDist.p50 - min) : null,
    p95: Number.isFinite(wsDist.p95) ? Math.max(0, wsDist.p95 - min) : null,
    max: Number.isFinite(wsDist.max) ? Math.max(0, wsDist.max - min) : null,
  }
}

function resolveBrowserStageValues(message) {
  const wsToDom = Array.isArray(message?.browser?.wsToDomLatenciesMs)
    ? message.browser.wsToDomLatenciesMs.filter(Number.isFinite)
    : []
  const domToNextFrame = Array.isArray(message?.browser?.domToNextFrameLatenciesMs)
    ? message.browser.domToNextFrameLatenciesMs.filter(Number.isFinite)
    : []
  return { wsToDom, domToNextFrame }
}

export function computeStageWaterfall(messages) {
  const succeeded = messages.filter(m => m.ok && m.messageId)
  const httpAckValues = []
  const stAuthValues = []
  const stD1Values = []
  const stD1QueryValues = []
  const stD1MaxValues = []
  const stWsDoValues = []
  const stTotalValues = []
  const networkOverheadValues = []
  const sendToFirstWsValues = []
  const ackToFirstWsValues = []
  const wsSpreadP50Values = []
  const wsSpreadP95Values = []
  const wsSpreadMaxValues = []
  const browserWsToDomValues = []
  const browserDomToNextFrameValues = []

  let serverTimingPresentCount = 0
  let ackToFirstWsNegativeCount = 0
  let worstD1MaxMs = -1
  let d1MaxWorstDesc = null

  for (const message of succeeded) {
    if (Number.isFinite(message.ackMs)) {
      httpAckValues.push(message.ackMs)
    }

    const st = resolveMessageServerTiming(message)
    if (st) {
      serverTimingPresentCount++
      if (Number.isFinite(st.authMs)) stAuthValues.push(st.authMs)
      if (Number.isFinite(st.d1Ms)) stD1Values.push(st.d1Ms)
      if (Number.isInteger(st.d1Queries) && st.d1Queries >= 0) stD1QueryValues.push(st.d1Queries)
      if (Number.isFinite(st.d1MaxMs)) {
        stD1MaxValues.push(st.d1MaxMs)
        const safeD1MaxDesc = sanitizeMetricDesc(st.d1MaxDesc)
        if (st.d1MaxMs > worstD1MaxMs) {
          worstD1MaxMs = st.d1MaxMs
          d1MaxWorstDesc = safeD1MaxDesc
        } else if (st.d1MaxMs === worstD1MaxMs && d1MaxWorstDesc === null && safeD1MaxDesc !== null) {
          d1MaxWorstDesc = safeD1MaxDesc
        }
      }
      if (Number.isFinite(st.wsDoMs)) stWsDoValues.push(st.wsDoMs)
      if (Number.isFinite(st.totalMs)) {
        stTotalValues.push(st.totalMs)
        if (Number.isFinite(message.ackMs)) {
          networkOverheadValues.push(Math.max(0, message.ackMs - st.totalMs))
        }
      }
    }

    const wsDist = resolveWsReceiveDist(message)
    if (Number.isFinite(wsDist.min)) {
      sendToFirstWsValues.push(wsDist.min)
      if (Number.isFinite(message.ackMs)) {
        const ackToFirst = wsDist.min - message.ackMs
        ackToFirstWsValues.push(ackToFirst)
        if (ackToFirst < 0) ackToFirstWsNegativeCount++
      }
      const spread = computeMessageWsSpread(wsDist)
      if (Number.isFinite(spread.p50)) wsSpreadP50Values.push(spread.p50)
      if (Number.isFinite(spread.p95)) wsSpreadP95Values.push(spread.p95)
      if (Number.isFinite(spread.max)) wsSpreadMaxValues.push(spread.max)
    }

    const browserStages = resolveBrowserStageValues(message)
    for (const value of browserStages.wsToDom) browserWsToDomValues.push(value)
    for (const value of browserStages.domToNextFrame) browserDomToNextFrameValues.push(value)
  }

  return {
    httpAckMs: distribution(httpAckValues),
    serverTiming: {
      presentCount: serverTimingPresentCount,
      coverage: succeeded.length > 0 ? serverTimingPresentCount / succeeded.length : null,
      authMs: distribution(stAuthValues),
      d1Ms: distribution(stD1Values),
      d1Queries: distribution(stD1QueryValues),
      d1MaxMs: distribution(stD1MaxValues),
      d1MaxWorstDesc,
      wsDoMs: distribution(stWsDoValues),
      totalMs: distribution(stTotalValues),
      networkOverheadMs: distribution(networkOverheadValues),
    },
    sendToFirstWsMs: distribution(sendToFirstWsValues),
    ackToFirstWsMs: distribution(ackToFirstWsValues),
    ackToFirstWsNegativeCount,
    wsSpreadP50Ms: distribution(wsSpreadP50Values),
    wsSpreadP95Ms: distribution(wsSpreadP95Values),
    wsSpreadMaxMs: distribution(wsSpreadMaxValues),
    browserWsToDomMs: distribution(browserWsToDomValues),
    browserDomToNextFrameMs: distribution(browserDomToNextFrameValues),
  }
}

function formatBucketEdge(sec) {
  return Number.isInteger(sec) ? String(sec) : String(Number(sec.toFixed(1)))
}

export function computeTimeBuckets(messages, { bucketSec = DEFAULT_BUCKET_SEC, ratePerSec = 1 } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const safeBucketSec = Number.isFinite(bucketSec) && bucketSec > 0 ? bucketSec : DEFAULT_BUCKET_SEC

  const grouped = new Map()
  let maxBucketIndex = 0

  for (const message of messages) {
    const elapsedSec = resolveMessageElapsedSec(message, ratePerSec)
    const idx = Math.floor(elapsedSec / safeBucketSec)
    if (idx > maxBucketIndex) maxBucketIndex = idx
    let list = grouped.get(idx)
    if (!list) {
      list = []
      grouped.set(idx, list)
    }
    list.push(message)
  }

  const buckets = []
  for (let idx = 0; idx <= maxBucketIndex; idx++) {
    const slice = grouped.get(idx) ?? []
    const succeeded = slice.filter(m => m.ok && m.messageId)
    const failed = slice.length - succeeded.length

    const ackValues = []
    const wsReceiveValues = []
    const wsSpreadP95Values = []
    const browserVisibleValues = []
    const stD1Values = []
    const stWsDoValues = []

    for (const message of succeeded) {
      if (Number.isFinite(message.ackMs)) ackValues.push(message.ackMs)
      if (Array.isArray(message.ws?.latenciesMs)) {
        for (const latency of message.ws.latenciesMs) {
          if (Number.isFinite(latency)) wsReceiveValues.push(latency)
        }
      }
      const wsDist = resolveWsReceiveDist(message)
      const spread = computeMessageWsSpread(wsDist)
      if (Number.isFinite(spread.p95)) wsSpreadP95Values.push(spread.p95)
      if (Array.isArray(message.browser?.visibleLatenciesMs)) {
        for (const visible of message.browser.visibleLatenciesMs) {
          if (Number.isFinite(visible)) browserVisibleValues.push(visible)
        }
      }
      const st = resolveMessageServerTiming(message)
      if (st) {
        if (Number.isFinite(st.d1Ms)) stD1Values.push(st.d1Ms)
        if (Number.isFinite(st.wsDoMs)) stWsDoValues.push(st.wsDoMs)
      }
    }

    const ackDist = distribution(ackValues)
    const wsDist = distribution(wsReceiveValues)
    const spreadDist = distribution(wsSpreadP95Values)
    const browserVisibleDist = distribution(browserVisibleValues)
    const d1Dist = distribution(stD1Values)
    const wsDoDist = distribution(stWsDoValues)

    const startSec = round3(idx * safeBucketSec)
    const endSec = round3((idx + 1) * safeBucketSec)

    buckets.push({
      index: idx,
      startSec,
      endSec,
      label: `${formatBucketEdge(startSec)}–${formatBucketEdge(endSec)}s`,
      attempted: slice.length,
      succeeded: succeeded.length,
      failed,
      httpAckP50Ms: ackDist.p50,
      httpAckP95Ms: ackDist.p95,
      wsReceiveP50Ms: wsDist.p50,
      wsReceiveP95Ms: wsDist.p95,
      wsSpreadP95Ms: spreadDist.p95,
      browserVisibleP95Ms: browserVisibleDist.p95,
      serverTimingD1P95Ms: d1Dist.p95,
      serverTimingWsDoP95Ms: wsDoDist.p95,
    })
  }

  return buckets
}

export function computeOutliers(messages, { limit = DEFAULT_OUTLIER_LIMIT, ratePerSec = 1 } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const maxOutliers = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_OUTLIER_LIMIT

  const candidates = messages.map(message => {
    const wsDist = resolveWsReceiveDist(message)
    const spread = computeMessageWsSpread(wsDist)
    const browserStages = resolveBrowserStageValues(message)
    const wsToDomMax = browserStages.wsToDom.length > 0 ? Math.max(...browserStages.wsToDom) : null
    const domToNextFrameMax = browserStages.domToNextFrame.length > 0 ? Math.max(...browserStages.domToNextFrame) : null
    const browserRenderScore = (wsToDomMax !== null || domToNextFrameMax !== null)
      ? (wsToDomMax ?? 0) + (domToNextFrameMax ?? 0)
      : (Number.isFinite(message.browser?.visibleMs?.max) ? message.browser.visibleMs.max : null)
    const wsDropped = Number.isInteger(message.ws?.dropped) ? message.ws.dropped : 0
    const browserDropped = Number.isInteger(message.browser?.dropped) ? message.browser.dropped : 0
    const isHttpError = !message.ok || !message.messageId
    const parsedTiming = resolveMessageServerTiming(message)

    return {
      entry: {
        seq: message.seq,
        elapsedSec: resolveMessageElapsedSec(message, ratePerSec),
        status: message.status ?? null,
        error: sanitizeError(message.error),
        reasons: [],
        ackMs: Number.isFinite(message.ackMs) ? message.ackMs : null,
        wsMinMs: wsDist.min,
        wsP50Ms: wsDist.p50,
        wsP95Ms: wsDist.p95,
        wsMaxMs: wsDist.max,
        wsSpreadP95Ms: spread.p95,
        wsDropped,
        browserDropped,
        browserWsToDomMs: wsToDomMax,
        browserDomToNextFrameMs: domToNextFrameMax,
        serverTiming: compactServerTimingSummary(parsedTiming),
      },
      isHttpError,
      hasDrop: wsDropped > 0 || browserDropped > 0,
      browserRenderScore,
    }
  })

  const errorOrDropPool = candidates
    .filter(c => c.isHttpError || c.hasDrop)
    .sort((a, b) =>
      Number(b.isHttpError) - Number(a.isHttpError)
      || (b.entry.wsDropped + b.entry.browserDropped) - (a.entry.wsDropped + a.entry.browserDropped)
      || (b.entry.ackMs ?? -1) - (a.entry.ackMs ?? -1)
      || a.entry.seq - b.entry.seq,
    )

  const httpAckPool = candidates
    .filter(c => !c.isHttpError && Number.isFinite(c.entry.ackMs))
    .sort((a, b) => b.entry.ackMs - a.entry.ackMs || a.entry.seq - b.entry.seq)

  const wsFanoutPool = candidates
    .filter(c => !c.isHttpError && (Number.isFinite(c.entry.wsSpreadP95Ms) || Number.isFinite(c.entry.wsP95Ms)))
    .sort((a, b) =>
      (b.entry.wsSpreadP95Ms ?? -1) - (a.entry.wsSpreadP95Ms ?? -1)
      || (b.entry.wsP95Ms ?? -1) - (a.entry.wsP95Ms ?? -1)
      || a.entry.seq - b.entry.seq,
    )

  const browserRenderPool = candidates
    .filter(c => !c.isHttpError && Number.isFinite(c.browserRenderScore))
    .sort((a, b) => b.browserRenderScore - a.browserRenderScore || a.entry.seq - b.entry.seq)

  const pools = [
    { kind: 'error-or-drop', items: errorOrDropPool, cursor: 0 },
    { kind: 'http-ack', items: httpAckPool, cursor: 0 },
    { kind: 'ws-fanout', items: wsFanoutPool, cursor: 0 },
    { kind: 'browser-render', items: browserRenderPool, cursor: 0 },
  ]

  const selectedBySeq = new Map()
  let progressed = true
  while (selectedBySeq.size < maxOutliers && progressed) {
    progressed = false
    for (const pool of pools) {
      if (selectedBySeq.size >= maxOutliers) break
      while (pool.cursor < pool.items.length) {
        const candidate = pool.items[pool.cursor++]
        const seq = candidate.entry.seq
        const existing = selectedBySeq.get(seq)
        if (!existing) {
          selectedBySeq.set(seq, candidate)
          progressed = true
          break
        }
      }
    }
  }

  const topReasonSets = {
    httpAck: new Set(httpAckPool.slice(0, maxOutliers).map(c => c.entry.seq)),
    wsFanout: new Set(wsFanoutPool.slice(0, maxOutliers).map(c => c.entry.seq)),
    browserRender: new Set(browserRenderPool.slice(0, maxOutliers).map(c => c.entry.seq)),
  }

  const selected = [...selectedBySeq.values()].map(candidate => {
    const reasons = []
    if (candidate.isHttpError) reasons.push('http-error')
    if (candidate.entry.wsDropped > 0) reasons.push('ws-drop')
    if (candidate.entry.browserDropped > 0) reasons.push('browser-drop')
    if (topReasonSets.httpAck.has(candidate.entry.seq)) reasons.push('http-ack')
    if (topReasonSets.wsFanout.has(candidate.entry.seq)) reasons.push('ws-fanout')
    if (topReasonSets.browserRender.has(candidate.entry.seq)) reasons.push('browser-render')
    return {
      ...candidate.entry,
      reasons,
      _isErrorOrDrop: candidate.isHttpError || candidate.hasDrop,
      _severity: Math.max(
        candidate.entry.ackMs ?? 0,
        candidate.entry.wsSpreadP95Ms ?? 0,
        candidate.entry.wsP95Ms ?? 0,
        candidate.browserRenderScore ?? 0,
      ),
    }
  })

  selected.sort((a, b) =>
    Number(b._isErrorOrDrop) - Number(a._isErrorOrDrop)
    || b._severity - a._severity
    || a.seq - b.seq,
  )

  return selected.map(({ _isErrorOrDrop, _severity, ...entry }) => entry)
}

export function computeAttribution({
  messages,
  bucketSec = DEFAULT_BUCKET_SEC,
  outlierLimit = DEFAULT_OUTLIER_LIMIT,
  ratePerSec = 1,
}) {
  const safeBucketSec = Number.isFinite(bucketSec) && bucketSec > 0 ? bucketSec : DEFAULT_BUCKET_SEC
  return {
    bucketSec: safeBucketSec,
    stages: computeStageWaterfall(messages),
    timeBuckets: computeTimeBuckets(messages, { bucketSec: safeBucketSec, ratePerSec }),
    outliers: computeOutliers(messages, { limit: outlierLimit, ratePerSec }),
  }
}

export function computeLoafPhaseSplit(entry) {
  const startTime = Number(entry?.startTime)
  const duration = Number(entry?.duration)
  if (!Number.isFinite(startTime) || startTime < 0 || !Number.isFinite(duration) || duration < 0) {
    return {
      valid: false,
      hasRenderPhase: false,
      workBeforeRenderMs: 0,
      preLayoutRenderMs: 0,
      styleAndLayoutMs: 0,
      renderTotalMs: 0,
    }
  }

  const endTime = startTime + duration
  const renderStart = Number(entry?.renderStart ?? 0)
  const styleAndLayoutStart = Number(entry?.styleAndLayoutStart ?? 0)
  const hasRenderStart = Number.isFinite(renderStart) && renderStart > 0 && renderStart >= startTime && renderStart <= endTime

  if (!hasRenderStart) {
    return {
      valid: true,
      hasRenderPhase: false,
      workBeforeRenderMs: duration,
      preLayoutRenderMs: 0,
      styleAndLayoutMs: 0,
      renderTotalMs: 0,
    }
  }

  const workBeforeRenderMs = renderStart - startTime
  const renderTotalMs = endTime - renderStart
  const hasStyleAndLayoutStart = Number.isFinite(styleAndLayoutStart)
    && styleAndLayoutStart > 0
    && styleAndLayoutStart >= renderStart
    && styleAndLayoutStart <= endTime

  if (!hasStyleAndLayoutStart) {
    return {
      valid: true,
      hasRenderPhase: true,
      workBeforeRenderMs,
      preLayoutRenderMs: renderTotalMs,
      styleAndLayoutMs: 0,
      renderTotalMs,
    }
  }

  return {
    valid: true,
    hasRenderPhase: true,
    workBeforeRenderMs,
    preLayoutRenderMs: styleAndLayoutStart - renderStart,
    styleAndLayoutMs: endTime - styleAndLayoutStart,
    renderTotalMs,
  }
}

export function sanitizeLoafScript(script, probeIndex = null) {
  const rawDuration = Number(script?.duration)
  const rawForced = Number(script?.forcedStyleAndLayoutDuration)
  return {
    invoker: redactSensitiveText(script?.invoker, 120) ?? 'unknown',
    sourceURL: sanitizeUrl(script?.sourceURL),
    sourceFunctionName: redactSensitiveText(script?.sourceFunctionName, 120),
    duration: Number.isFinite(rawDuration) && rawDuration >= 0 ? round2(rawDuration) : 0,
    forcedStyleAndLayoutDuration: Number.isFinite(rawForced) && rawForced >= 0 ? round2(rawForced) : 0,
    ...(probeIndex !== null ? { probe: probeIndex } : {}),
  }
}

export function summarizeLoafEntries(entries, { supported = true, topScriptsLimit = DEFAULT_TOP_SCRIPTS_LIMIT, probeIndex = null } = {}) {
  const safeLimit = Number.isInteger(topScriptsLimit) && topScriptsLimit > 0 ? topScriptsLimit : DEFAULT_TOP_SCRIPTS_LIMIT
  if (!supported) {
    return {
      supported: false,
      count: 0,
      maxDurationMs: null,
      totalBlockingDurationMs: null,
      phaseSplitMs: {
        workBeforeRenderMs: null,
        preLayoutRenderMs: null,
        styleAndLayoutMs: null,
        renderTotalMs: null,
        renderPhaseCount: 0,
        noRenderPhaseCount: 0,
      },
      topScripts: [],
    }
  }

  let count = 0
  let maxDurationMs = 0
  let totalBlockingDurationMs = 0
  let workBeforeRenderMs = 0
  let preLayoutRenderMs = 0
  let styleAndLayoutMs = 0
  let renderTotalMs = 0
  let renderPhaseCount = 0
  let noRenderPhaseCount = 0
  const scripts = []

  for (const entry of Array.isArray(entries) ? entries : []) {
    const phase = computeLoafPhaseSplit(entry)
    if (!phase.valid) continue
    count++
    const duration = Number(entry.duration)
    const blocking = Number(entry.blockingDuration ?? 0)
    if (duration > maxDurationMs) maxDurationMs = duration
    if (Number.isFinite(blocking) && blocking > 0) totalBlockingDurationMs += blocking

    workBeforeRenderMs += phase.workBeforeRenderMs
    preLayoutRenderMs += phase.preLayoutRenderMs
    styleAndLayoutMs += phase.styleAndLayoutMs
    renderTotalMs += phase.renderTotalMs
    if (phase.hasRenderPhase) renderPhaseCount++
    else noRenderPhaseCount++

    if (Array.isArray(entry.scripts)) {
      for (const script of entry.scripts) {
        scripts.push(sanitizeLoafScript(script, probeIndex))
      }
    }
  }

  scripts.sort((a, b) =>
    b.duration - a.duration
    || b.forcedStyleAndLayoutDuration - a.forcedStyleAndLayoutDuration,
  )

  return {
    supported: true,
    count,
    maxDurationMs: round2(maxDurationMs),
    totalBlockingDurationMs: round2(totalBlockingDurationMs),
    phaseSplitMs: {
      workBeforeRenderMs: round2(workBeforeRenderMs),
      preLayoutRenderMs: round2(preLayoutRenderMs),
      styleAndLayoutMs: round2(styleAndLayoutMs),
      renderTotalMs: round2(renderTotalMs),
      renderPhaseCount,
      noRenderPhaseCount,
    },
    topScripts: scripts.slice(0, safeLimit),
  }
}

export function mergeProbeLoafSummaries(probeLoafs, { topScriptsLimit = DEFAULT_TOP_SCRIPTS_LIMIT } = {}) {
  const safeLimit = Number.isInteger(topScriptsLimit) && topScriptsLimit > 0 ? topScriptsLimit : DEFAULT_TOP_SCRIPTS_LIMIT
  const list = Array.isArray(probeLoafs) ? probeLoafs.filter(Boolean) : []
  const supportedList = list.filter(item => item.supported)

  if (supportedList.length === 0) {
    return {
      supportedProbes: 0,
      count: 0,
      maxDurationMs: null,
      totalBlockingDurationMs: null,
      phaseSplitMs: {
        workBeforeRenderMs: null,
        preLayoutRenderMs: null,
        styleAndLayoutMs: null,
        renderTotalMs: null,
        renderPhaseCount: 0,
        noRenderPhaseCount: 0,
      },
      topScripts: [],
    }
  }

  let count = 0
  let maxDurationMs = 0
  let totalBlockingDurationMs = 0
  let workBeforeRenderMs = 0
  let preLayoutRenderMs = 0
  let styleAndLayoutMs = 0
  let renderTotalMs = 0
  let renderPhaseCount = 0
  let noRenderPhaseCount = 0
  const allScripts = []

  for (const item of supportedList) {
    count += Number.isInteger(item.count) ? item.count : 0
    if (Number.isFinite(item.maxDurationMs) && item.maxDurationMs > maxDurationMs) {
      maxDurationMs = item.maxDurationMs
    }
    if (Number.isFinite(item.totalBlockingDurationMs)) {
      totalBlockingDurationMs += item.totalBlockingDurationMs
    }
    const split = item.phaseSplitMs ?? {}
    if (Number.isFinite(split.workBeforeRenderMs)) workBeforeRenderMs += split.workBeforeRenderMs
    if (Number.isFinite(split.preLayoutRenderMs)) preLayoutRenderMs += split.preLayoutRenderMs
    if (Number.isFinite(split.styleAndLayoutMs)) styleAndLayoutMs += split.styleAndLayoutMs
    if (Number.isFinite(split.renderTotalMs)) renderTotalMs += split.renderTotalMs
    renderPhaseCount += Number.isInteger(split.renderPhaseCount) ? split.renderPhaseCount : 0
    noRenderPhaseCount += Number.isInteger(split.noRenderPhaseCount) ? split.noRenderPhaseCount : 0

    for (const script of Array.isArray(item.topScripts) ? item.topScripts : []) {
      allScripts.push(sanitizeLoafScript(script, Number.isInteger(script?.probe) ? script.probe : null))
    }
  }

  allScripts.sort((a, b) =>
    b.duration - a.duration
    || b.forcedStyleAndLayoutDuration - a.forcedStyleAndLayoutDuration,
  )

  return {
    supportedProbes: supportedList.length,
    count,
    maxDurationMs: round2(maxDurationMs),
    totalBlockingDurationMs: round2(totalBlockingDurationMs),
    phaseSplitMs: {
      workBeforeRenderMs: round2(workBeforeRenderMs),
      preLayoutRenderMs: round2(preLayoutRenderMs),
      styleAndLayoutMs: round2(styleAndLayoutMs),
      renderTotalMs: round2(renderTotalMs),
      renderPhaseCount,
      noRenderPhaseCount,
    },
    topScripts: allScripts.slice(0, safeLimit),
  }
}

export function summarizeMetricProgression(values) {
  const finite = (Array.isArray(values) ? values : []).filter(Number.isFinite)
  if (finite.length === 0) {
    return { initial: null, peak: null, final: null, delta: null }
  }
  const initial = round2(finite[0])
  const final = round2(finite[finite.length - 1])
  const peak = round2(Math.max(...finite))
  return {
    initial,
    peak,
    final,
    delta: round2(final - initial),
  }
}

export function summarizeProbeSnapshots(snapshots) {
  const list = Array.isArray(snapshots) ? snapshots : []
  const regions = {}
  for (const name of DOM_REGION_NAMES) {
    regions[name] = summarizeMetricProgression(list.map(snap => snap?.regions?.[name]))
  }
  return {
    snapshotCount: list.length,
    cdpAvailable: list.some(snap => snap?.cdpAvailable === true),
    jsHeapUsedMb: summarizeMetricProgression(list.map(snap => snap?.jsHeapUsedMb)),
    domNodes: summarizeMetricProgression(list.map(snap => snap?.domNodes)),
    cdpNodes: summarizeMetricProgression(list.map(snap => snap?.cdpNodes)),
    jsEventListeners: summarizeMetricProgression(list.map(snap => snap?.jsEventListeners)),
    regions,
  }
}

function aggregateProbeProgression(probeSummaries, getter) {
  const initials = []
  const peaks = []
  const finals = []
  for (const summary of probeSummaries) {
    const metric = getter(summary)
    if (Number.isFinite(metric?.initial)) initials.push(metric.initial)
    if (Number.isFinite(metric?.peak)) peaks.push(metric.peak)
    if (Number.isFinite(metric?.final)) finals.push(metric.final)
  }
  if (initials.length === 0 && peaks.length === 0 && finals.length === 0) {
    return { initial: null, peak: null, final: null, delta: null }
  }
  const initial = initials.length > 0 ? round2(Math.max(...initials)) : null
  const peak = peaks.length > 0 ? round2(Math.max(...peaks)) : null
  const final = finals.length > 0 ? round2(Math.max(...finals)) : null
  return {
    initial,
    peak,
    final,
    delta: initial !== null && final !== null ? round2(final - initial) : null,
  }
}

export function summarizeBrowserAttribution(probeAttributions = []) {
  const list = Array.isArray(probeAttributions) ? probeAttributions : []
  const probes = list.map(item => {
    const probe = Number.isInteger(item?.probe) ? item.probe : 0
    const snapshots = Array.isArray(item?.snapshots) ? item.snapshots : []
    const loaf = item?.loaf
      ? {
          supported: Boolean(item.loaf.supported),
          count: Number.isInteger(item.loaf.count) ? item.loaf.count : 0,
          maxDurationMs: Number.isFinite(item.loaf.maxDurationMs) ? round2(item.loaf.maxDurationMs) : null,
          totalBlockingDurationMs: Number.isFinite(item.loaf.totalBlockingDurationMs) ? round2(item.loaf.totalBlockingDurationMs) : null,
          phaseSplitMs: {
            workBeforeRenderMs: Number.isFinite(item.loaf.phaseSplitMs?.workBeforeRenderMs) ? round2(item.loaf.phaseSplitMs.workBeforeRenderMs) : null,
            preLayoutRenderMs: Number.isFinite(item.loaf.phaseSplitMs?.preLayoutRenderMs) ? round2(item.loaf.phaseSplitMs.preLayoutRenderMs) : null,
            styleAndLayoutMs: Number.isFinite(item.loaf.phaseSplitMs?.styleAndLayoutMs) ? round2(item.loaf.phaseSplitMs.styleAndLayoutMs) : null,
            renderTotalMs: Number.isFinite(item.loaf.phaseSplitMs?.renderTotalMs) ? round2(item.loaf.phaseSplitMs.renderTotalMs) : null,
            renderPhaseCount: Number.isInteger(item.loaf.phaseSplitMs?.renderPhaseCount) ? item.loaf.phaseSplitMs.renderPhaseCount : 0,
            noRenderPhaseCount: Number.isInteger(item.loaf.phaseSplitMs?.noRenderPhaseCount) ? item.loaf.phaseSplitMs.noRenderPhaseCount : 0,
          },
          topScripts: (Array.isArray(item.loaf.topScripts) ? item.loaf.topScripts : [])
            .map(script => sanitizeLoafScript(script, probe))
            .slice(0, DEFAULT_TOP_SCRIPTS_LIMIT),
        }
      : summarizeLoafEntries([], { supported: false, probeIndex: probe })
    const resources = summarizeProbeSnapshots(snapshots)
    return {
      probe,
      loaf,
      resources,
      snapshots,
    }
  })

  const resourceSummaries = probes.map(p => p.resources)
  const regions = {}
  for (const name of DOM_REGION_NAMES) {
    regions[name] = aggregateProbeProgression(resourceSummaries, r => r.regions[name])
  }

  return {
    loaf: mergeProbeLoafSummaries(probes.map(p => p.loaf)),
    resources: {
      snapshotCount: resourceSummaries.length > 0 ? Math.max(...resourceSummaries.map(r => r.snapshotCount)) : 0,
      cdpAvailableProbes: resourceSummaries.filter(r => r.cdpAvailable).length,
      jsHeapUsedMb: aggregateProbeProgression(resourceSummaries, r => r.jsHeapUsedMb),
      domNodes: aggregateProbeProgression(resourceSummaries, r => r.domNodes),
      cdpNodes: aggregateProbeProgression(resourceSummaries, r => r.cdpNodes),
      jsEventListeners: aggregateProbeProgression(resourceSummaries, r => r.jsEventListeners),
      regions,
    },
    probes,
  }
}
