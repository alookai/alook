import { round2, sanitizeApiPath } from './attribution-sanitize.mjs'
import {
  extractServerTimingFromHeaders,
  normalizeResourceServerTiming,
} from './server-timing.mjs'

export function filterEntriesSince(entries, clickTs) {
  if (!Array.isArray(entries) || typeof clickTs !== 'number' || !Number.isFinite(clickTs)) {
    return []
  }
  return entries.filter(entry =>
    entry && typeof entry.startTime === 'number' && Number.isFinite(entry.startTime) && entry.startTime >= clickTs,
  )
}

export function extractInpMs(eventEntries, clickTs) {
  const filtered = filterEntriesSince(eventEntries, clickTs)
  if (filtered.length === 0) return 0
  const interactionEntries = filtered.filter(e =>
    (e.interactionId && e.interactionId > 0)
    || e.name === 'click'
    || e.name === 'pointerup'
    || e.name === 'pointerdown',
  )
  const pool = interactionEntries.length > 0 ? interactionEntries : filtered
  return Math.max(...pool.map(e => Number(e.duration ?? 0)))
}

export function extractLoafSummary(loafEntries, clickTs) {
  const filtered = filterEntriesSince(loafEntries, clickTs)
  if (filtered.length === 0) {
    return { count: 0, maxMs: 0, blockingMs: 0 }
  }
  let maxMs = 0
  let blockingMs = 0
  for (const entry of filtered) {
    const dur = Number(entry.duration ?? 0)
    const block = Number(entry.blockingDuration ?? 0)
    if (dur > maxMs) maxMs = dur
    blockingMs += block
  }
  return { count: filtered.length, maxMs, blockingMs }
}

export async function installRouteBenchObserver(page) {
  await page.addInitScript(() => {
    const store = {
      events: [],
      loafs: [],
      resources: [],
      paintObserver: null,
      firstPaintTs: null,
      activeClickTs: null,
    }

    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          store.events.push({
            startTime: e.startTime,
            duration: e.duration ?? 0,
            name: e.name ?? '',
            interactionId: e.interactionId ?? 0,
          })
        }
        if (store.events.length > 500) store.events.splice(0, store.events.length - 500)
      }).observe({ type: 'event', durationThreshold: 0, buffered: false })
    } catch {}

    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const rawScripts = Array.isArray(e.scripts) ? e.scripts : []
          const scripts = rawScripts.slice(0, 20).map(s => ({
            invoker: typeof s?.invoker === 'string' ? s.invoker : '',
            invokerType: typeof s?.invokerType === 'string' ? s.invokerType : '',
            sourceURL: typeof s?.sourceURL === 'string' ? s.sourceURL : '',
            sourceFunctionName: typeof s?.sourceFunctionName === 'string' ? s.sourceFunctionName : '',
            duration: Number(s?.duration ?? 0),
            forcedStyleAndLayoutDuration: Number(s?.forcedStyleAndLayoutDuration ?? 0),
            executionStart: Number(s?.executionStart ?? 0),
          }))
          store.loafs.push({
            startTime: e.startTime,
            duration: e.duration ?? 0,
            blockingDuration: e.blockingDuration ?? 0,
            renderStart: e.renderStart ?? 0,
            styleAndLayoutStart: e.styleAndLayoutStart ?? 0,
            firstUIEventTimestamp: e.firstUIEventTimestamp ?? 0,
            scripts,
          })
        }
        if (store.loafs.length > 300) store.loafs.splice(0, store.loafs.length - 300)
      }).observe({ type: 'long-animation-frame', buffered: false })
    } catch {}

    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (typeof e.name !== 'string' || !e.name.includes('/api/community/')) continue
          const serverTiming = Array.isArray(e.serverTiming)
            ? e.serverTiming.slice(0, 32).map(st => ({
                name: typeof st?.name === 'string' ? st.name : '',
                duration: Number(st?.duration ?? 0),
                description: typeof st?.description === 'string' ? st.description : '',
              }))
            : []
          store.resources.push({
            name: e.name,
            startTime: e.startTime,
            requestStart: e.requestStart ?? 0,
            responseStart: e.responseStart ?? 0,
            responseEnd: e.responseEnd ?? 0,
            transferSize: e.transferSize ?? 0,
            serverTiming,
          })
        }
        if (store.resources.length > 500) store.resources.splice(0, store.resources.length - 500)
      }).observe({ type: 'resource', buffered: false })
    } catch {}

    window.__ROUTE_BENCH__ = {
      markSwitchStart({ targetPathFragment, targetChannelId, surfaceKind }) {
        if (store.paintObserver) {
          store.paintObserver.disconnect()
          store.paintObserver = null
        }
        const now = performance.now()
        store.activeClickTs = now
        store.firstPaintTs = null
        store.events = store.events.filter(item => item.startTime >= now)
        store.loafs = store.loafs.filter(item => item.startTime >= now)
        store.resources = store.resources.filter(item => item.startTime >= now)

        const initialPath = location.pathname
        let paintScheduled = false
        const checkVisualCommit = () => {
          if (paintScheduled) return
          const pathChanged = targetPathFragment
            ? location.pathname.includes(targetPathFragment)
            : location.pathname !== initialPath
          let surfacePresent = false
          if (surfaceKind === 'forum') {
            surfacePresent = pathChanged && Boolean(document.querySelector('[data-testid="community-forum-post-list"]'))
          } else if (surfaceKind === 'thread') {
            surfacePresent = Boolean(
              document.querySelector(`[data-testid="community-thread-split-panel"] [data-slot="community-conversation-surface"][data-channel-id="${targetChannelId}"]`),
            )
          } else if (targetChannelId) {
            surfacePresent = Boolean(
              document.querySelector(`[data-slot="community-conversation-surface"][data-channel-id="${targetChannelId}"]`),
            )
          }
          if (pathChanged || surfacePresent) {
            paintScheduled = true
            if (store.paintObserver) {
              store.paintObserver.disconnect()
              store.paintObserver = null
            }
            requestAnimationFrame(() => {
              if (store.firstPaintTs === null) {
                store.firstPaintTs = performance.now()
              }
            })
          }
        }

        const mo = new MutationObserver(checkVisualCommit)
        mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true })
        store.paintObserver = mo
        return now
      },
      collectSince(clickTs) {
        if (store.paintObserver) {
          store.paintObserver.disconnect()
          store.paintObserver = null
        }
        return {
          now: performance.now(),
          firstPaintTs: store.firstPaintTs,
          events: store.events.filter(item => item.startTime >= clickTs),
          loafs: store.loafs.filter(item => item.startTime >= clickTs),
          resources: store.resources.filter(item => item.startTime >= clickTs),
        }
      },
    }
  })
}

export function attachNetworkTracker(cdp) {
  const inflight = new Map()
  const receivedById = new Map()
  const completed = []
  let activeWindowStart = null

  const onRequest = ({ requestId, request, timestamp }) => {
    if (!request?.url || !request.url.includes('/api/community/')) return
    inflight.set(requestId, {
      url: request.url,
      method: request.method,
      startedMonoSec: timestamp,
    })
  }

  const onResponse = ({ requestId, response, timestamp }) => {
    const req = inflight.get(requestId)
    if (!req) return
    inflight.delete(requestId)
    if (activeWindowStart !== null && typeof req.startedMonoSec === 'number' && req.startedMonoSec < activeWindowStart) {
      return
    }
    const timing = response?.timing
    let ttfbMs = null
    if (timing && typeof timing.sendEnd === 'number' && timing.sendEnd >= 0) {
      const headersStart = typeof timing.receiveHeadersStart === 'number' && timing.receiveHeadersStart >= 0
        ? timing.receiveHeadersStart
        : timing.receiveHeadersEnd
      if (typeof headersStart === 'number' && headersStart >= timing.sendEnd) {
        ttfbMs = round2(headersStart - timing.sendEnd)
      }
    }
    if (ttfbMs === null && typeof timestamp === 'number' && timestamp >= req.startedMonoSec) {
      ttfbMs = round2((timestamp - req.startedMonoSec) * 1000)
    }

    const encodedLen = Number(response?.encodedDataLength)
    const entry = {
      method: req.method,
      path: sanitizeApiPath(req.url),
      status: response?.status ?? 0,
      ttfbMs,
      downloadMs: null,
      transferSize: Number.isFinite(encodedLen) && encodedLen > 0 ? Math.round(encodedLen) : null,
      serverTiming: extractServerTimingFromHeaders(response?.headers),
    }
    completed.push(entry)
    receivedById.set(requestId, {
      entry,
      responseMonoSec: typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : null,
    })
  }

  const onLoadingFinished = ({ requestId, timestamp, encodedDataLength }) => {
    const rec = receivedById.get(requestId)
    if (!rec) return
    receivedById.delete(requestId)
    if (
      typeof timestamp === 'number'
      && Number.isFinite(timestamp)
      && rec.responseMonoSec !== null
      && timestamp >= rec.responseMonoSec
    ) {
      rec.entry.downloadMs = round2((timestamp - rec.responseMonoSec) * 1000)
    }
    const bytes = Number(encodedDataLength)
    if (Number.isFinite(bytes) && bytes >= 0) {
      rec.entry.transferSize = Math.round(bytes)
    }
  }

  const onLoadingFailed = ({ requestId }) => {
    inflight.delete(requestId)
    receivedById.delete(requestId)
  }

  cdp.on('Network.requestWillBeSent', onRequest)
  cdp.on('Network.responseReceived', onResponse)
  cdp.on('Network.loadingFinished', onLoadingFinished)
  cdp.on('Network.loadingFailed', onLoadingFailed)

  return {
    reset(windowStartMonoSec) {
      activeWindowStart = typeof windowStartMonoSec === 'number' && Number.isFinite(windowStartMonoSec)
        ? windowStartMonoSec
        : null
      completed.length = 0
      receivedById.clear()
      if (activeWindowStart !== null) {
        for (const [reqId, req] of inflight.entries()) {
          if (typeof req.startedMonoSec === 'number' && req.startedMonoSec < activeWindowStart) {
            inflight.delete(reqId)
          }
        }
      }
    },
    drain() {
      const out = completed.slice()
      completed.length = 0
      receivedById.clear()
      return out
    },
    detach() {
      cdp.off('Network.requestWillBeSent', onRequest)
      cdp.off('Network.responseReceived', onResponse)
      cdp.off('Network.loadingFinished', onLoadingFinished)
      cdp.off('Network.loadingFailed', onLoadingFailed)
    },
  }
}

export function mergeApiRequests(cdpRequests, resourceEntries, clickTs) {
  const rtEntries = filterEntriesSince(resourceEntries, clickTs).map(r => {
    const path = sanitizeApiPath(r.name)
    const ttfbMs = r.responseStart >= r.requestStart && r.requestStart > 0
      ? round2(r.responseStart - r.requestStart)
      : null
    const downloadMs = r.responseEnd >= r.responseStart && r.responseStart > 0
      ? round2(r.responseEnd - r.responseStart)
      : null
    const transferSize = typeof r.transferSize === 'number' && Number.isFinite(r.transferSize) && r.transferSize >= 0
      ? Math.round(r.transferSize)
      : null
    return {
      method: 'GET',
      path,
      status: 200,
      ttfbMs,
      downloadMs,
      transferSize,
      serverTiming: normalizeResourceServerTiming(r.serverTiming),
    }
  })

  if (!Array.isArray(cdpRequests) || cdpRequests.length === 0) {
    return rtEntries
  }

  const rtBuckets = new Map()
  for (const rt of rtEntries) {
    let list = rtBuckets.get(rt.path)
    if (!list) {
      list = []
      rtBuckets.set(rt.path, list)
    }
    list.push(rt)
  }

  return cdpRequests.map(req => {
    const queue = rtBuckets.get(req.path)
    const rt = queue && queue.length > 0 ? queue.shift() : null
    if (!rt) return req
    return {
      ...req,
      downloadMs: req.downloadMs !== null && req.downloadMs !== undefined ? req.downloadMs : rt.downloadMs,
      transferSize: req.transferSize !== null && req.transferSize !== undefined ? req.transferSize : rt.transferSize,
      serverTiming: Array.isArray(req.serverTiming) && req.serverTiming.length > 0
        ? req.serverTiming
        : rt.serverTiming,
    }
  })
}
