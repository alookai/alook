import {
  extractServerTimingFromHeaders,
  normalizeResourceServerTiming,
  parseServerTimingEntries,
} from '../telemetry/server-timing.mjs'
import {
  normalizeApiEndpoint,
  round2,
  sanitizeAttributionText,
  summarizeMetric,
} from './attribution-sanitize.mjs'
import { ROUTE_TYPES } from './constants.mjs'

export {
  extractServerTimingFromHeaders,
  normalizeResourceServerTiming,
}

export function parseServerTimingHeader(headerValue, opts = {}) {
  return parseServerTimingEntries(headerValue, {
    maxEntries: opts.maxEntries ?? 32,
    maxDescLength: opts.maxDescLength ?? 120,
    strictDur: false,
    roundDur: true,
  })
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
  const d1RowsReadValues = []
  let d1RowsReadTotal = 0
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
    let reqRowsRead = 0
    let hasReqRowsRead = false
    for (const metric of timings) {
      if (!metric || typeof metric.name !== 'string') continue
      let bucket = stageBuckets.get(metric.name)
      if (!bucket) {
        bucket = { count: 0, durs: [], queryCounts: [], rowsRead: [], slowestDur: -1, slowestDesc: null }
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
      if (typeof metric.rowsRead === 'number' && Number.isInteger(metric.rowsRead) && metric.rowsRead >= 0) {
        bucket.rowsRead.push(metric.rowsRead)
        if (metric.name === 'd1' || metric.name === 'd1_max') {
          reqRowsRead += metric.rowsRead
          hasReqRowsRead = true
        }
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

    if (hasReqRowsRead) {
      d1RowsReadValues.push(reqRowsRead)
      d1RowsReadTotal += reqRowsRead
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
      ...(bucket.rowsRead.length > 0 ? { rowsRead: summarizeMetric(bucket.rowsRead) } : {}),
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
    d1RowsRead: summarizeMetric(d1RowsReadValues),
    d1RowsReadTotal: d1RowsReadValues.length > 0 ? d1RowsReadTotal : null,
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
    for (const mode of ['cold', 'warm', 'warm-reload']) {
      const groupReqs = []
      for (const sample of safeSamples) {
        if (sample.routeType !== routeType || sample.mode !== mode) continue
        for (const req of sample.apiRequests ?? []) {
          groupReqs.push(req)
        }
      }
      if (mode !== 'warm-reload' || groupReqs.length > 0) {
        byRouteAndMode[routeType][mode] = summarizeRequestGroup(groupReqs)
      }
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
