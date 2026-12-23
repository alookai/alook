import { round2, sanitizeApiPath } from './attribution-sanitize.mjs'
import {
  extractServerTimingFromHeaders,
  normalizeResourceServerTiming,
} from './server-timing.mjs'

export function classifyTrackedUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null
  if (
    rawUrl.includes('/api/community/')
    || rawUrl.includes('/api/inbox/')
    || rawUrl.includes('/api/pages/')
  ) {
    return 'api'
  }
  if (rawUrl.includes('?_rsc=') || rawUrl.includes('&_rsc=')) {
    return 'rsc'
  }
  if (rawUrl.includes('/_next/static/')) {
    return 'static'
  }
  return null
}

export function isTrackedBenchmarkUrl(rawUrl) {
  return classifyTrackedUrl(rawUrl) !== null
}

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

export function evaluateVisualCommitReady({
  pathname,
  initialPath,
  targetPathFragment,
  targetChannelId,
  surfaceKind,
  querySelector,
  querySelectorAll,
  isVisible,
}) {
  const pathChanged = targetPathFragment
    ? String(pathname || '').includes(targetPathFragment)
    : pathname !== initialPath

  const visible = (el) => {
    if (!el) return false
    if (typeof isVisible === 'function') return isVisible(el)
    if (typeof el.closest === 'function' && el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false
    if (typeof getComputedStyle === 'function') {
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden') return false
    }
    return true
  }

  if (surfaceKind === 'forum') {
    if (!pathChanged) return false
    const list = querySelector('[data-testid="community-forum-post-list"]')
    const surfacePresent = Boolean(list && visible(list))
    if (!surfacePresent) return false
    const ariaBusy = list.getAttribute?.('aria-busy') === 'true'
    const skeletonPresent = Boolean(list.querySelector?.('[data-slot="skeleton"], [data-message-list-skeleton]'))
    if (ariaBusy || skeletonPresent) return false
    const cards = [...(list.querySelectorAll?.('[data-testid^="community-forum-post-"]') ?? [])]
    return cards.some(visible)
  }

  const rootScope = surfaceKind === 'thread'
    ? querySelector('[data-testid="community-thread-split-panel"]')
    : null
  if (surfaceKind === 'thread' && !rootScope) return false

  const candidateSurfaces = rootScope
    ? [...(rootScope.querySelectorAll?.('[data-slot="community-conversation-surface"]') ?? [])]
    : [...(querySelectorAll('[data-slot="community-conversation-surface"]') ?? [])]

  const surface = candidateSurfaces.find(s => {
    if (surfaceKind !== 'thread' && s.closest?.('[data-testid="community-thread-split-panel"]')) return false
    if (targetChannelId && s.getAttribute?.('data-channel-id') !== targetChannelId) return false
    return visible(s)
  })
  if (!surface) return false

  const scroller = surface.querySelector?.('[data-testid="community-message-scroller"]')
  const ariaBusy = surface.getAttribute?.('aria-busy') === 'true' || scroller?.getAttribute?.('aria-busy') === 'true'
  const skeletonPresent = Boolean(
    surface.querySelector?.('[data-slot="skeleton"], [data-message-list-skeleton]'),
  )
  if (ariaBusy || skeletonPresent) return false

  if (!scroller || !visible(scroller)) return false
  const rows = [...(scroller.querySelectorAll?.('[data-msg-id]') ?? [])]
  return rows.some(visible)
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

    const isTrackedUrl = (url) => (
      typeof url === 'string' && (
        url.includes('/api/community/')
        || url.includes('/api/inbox/')
        || url.includes('/api/pages/')
        || url.includes('?_rsc=')
        || url.includes('&_rsc=')
        || url.includes('/_next/static/')
      )
    )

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
          if (!isTrackedUrl(e.name)) continue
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
        if (store.resources.length > 800) store.resources.splice(0, store.resources.length - 800)
      }).observe({ type: 'resource', buffered: false })
    } catch {}

    const isVisibleEl = (el) => {
      if (!el) return false
      if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
      if (el.getClientRects().length === 0) return false
      const style = getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden'
    }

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

          let ready = false
          if (surfaceKind === 'forum') {
            const list = document.querySelector('[data-testid="community-forum-post-list"]')
            const surfacePresent = Boolean(pathChanged && list && isVisibleEl(list))
            const ariaBusy = list?.getAttribute('aria-busy') === 'true'
            const skeletonPresent = Boolean(list?.querySelector('[data-slot="skeleton"], [data-message-list-skeleton]'))
            const contentVisible = Boolean(
              list && [...list.querySelectorAll('[data-testid^="community-forum-post-"]')].some(isVisibleEl),
            )
            ready = surfacePresent && !ariaBusy && !skeletonPresent && contentVisible
          } else {
            const rootScope = surfaceKind === 'thread'
              ? document.querySelector('[data-testid="community-thread-split-panel"]')
              : document
            const surface = rootScope
              ? [...rootScope.querySelectorAll('[data-slot="community-conversation-surface"]')]
                  .find(s =>
                    (surfaceKind === 'thread' || !s.closest('[data-testid="community-thread-split-panel"]'))
                    && (!targetChannelId || s.getAttribute('data-channel-id') === targetChannelId)
                    && isVisibleEl(s),
                  )
              : null
            const surfacePresent = Boolean(surface)
            const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
            const ariaBusy = surface?.getAttribute('aria-busy') === 'true'
              || scroller?.getAttribute('aria-busy') === 'true'
            const skeletonPresent = Boolean(
              surface?.querySelector('[data-slot="skeleton"], [data-message-list-skeleton]'),
            )
            const contentVisible = Boolean(
              scroller
              && isVisibleEl(scroller)
              && [...scroller.querySelectorAll('[data-msg-id]')].some(isVisibleEl),
            )
            ready = surfacePresent && !ariaBusy && !skeletonPresent && contentVisible
          }

          if (ready) {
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
    const category = classifyTrackedUrl(request?.url)
    if (!category) return
    inflight.set(requestId, {
      url: request.url,
      method: request.method,
      category,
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

    const startMs = typeof req.startedMonoSec === 'number' && Number.isFinite(req.startedMonoSec)
      ? round2((req.startedMonoSec - (activeWindowStart ?? req.startedMonoSec)) * 1000)
      : null
    const responseEndMs = typeof timestamp === 'number' && Number.isFinite(timestamp)
      ? round2((timestamp - (activeWindowStart ?? req.startedMonoSec ?? timestamp)) * 1000)
      : null

    const encodedLen = Number(response?.encodedDataLength)
    const entry = {
      method: req.method,
      path: sanitizeApiPath(req.url),
      category: req.category,
      status: response?.status ?? 0,
      startMs,
      endMs: responseEndMs,
      ttfbMs,
      downloadMs: null,
      transferSize: Number.isFinite(encodedLen) && encodedLen > 0 ? Math.round(encodedLen) : null,
      serverTiming: extractServerTimingFromHeaders(response?.headers),
    }
    completed.push(entry)
    receivedById.set(requestId, {
      entry,
      startedMonoSec: req.startedMonoSec,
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
      const origin = activeWindowStart ?? rec.startedMonoSec
      if (typeof origin === 'number' && Number.isFinite(origin)) {
        rec.entry.endMs = round2((timestamp - origin) * 1000)
      }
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
    const category = classifyTrackedUrl(r.name) ?? 'api'
    const ttfbMs = r.responseStart >= r.requestStart && r.requestStart > 0
      ? round2(r.responseStart - r.requestStart)
      : null
    const downloadMs = r.responseEnd >= r.responseStart && r.responseStart > 0
      ? round2(r.responseEnd - r.responseStart)
      : null
    const transferSize = typeof r.transferSize === 'number' && Number.isFinite(r.transferSize) && r.transferSize >= 0
      ? Math.round(r.transferSize)
      : null
    const startMs = typeof r.startTime === 'number' && Number.isFinite(r.startTime)
      ? round2(Math.max(0, r.startTime - clickTs))
      : null
    const endMs = typeof r.responseEnd === 'number' && Number.isFinite(r.responseEnd) && r.responseEnd >= r.startTime
      ? round2(Math.max(0, r.responseEnd - clickTs))
      : null
    return {
      method: 'GET',
      path,
      category,
      status: 200,
      startMs,
      endMs,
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
      category: req.category ?? rt.category,
      startMs: req.startMs !== null && req.startMs !== undefined ? req.startMs : rt.startMs,
      endMs: req.endMs !== null && req.endMs !== undefined ? req.endMs : rt.endMs,
      downloadMs: req.downloadMs !== null && req.downloadMs !== undefined ? req.downloadMs : rt.downloadMs,
      transferSize: req.transferSize !== null && req.transferSize !== undefined ? req.transferSize : rt.transferSize,
      serverTiming: Array.isArray(req.serverTiming) && req.serverTiming.length > 0
        ? req.serverTiming
        : rt.serverTiming,
    }
  })
}

export function summarizeSwitchNetwork(requests = []) {
  const list = Array.isArray(requests) ? requests : []
  const apiLike = list.filter(req => req && req.category !== 'static')
  const staticAssets = list.filter(req => req && req.category === 'static')

  const counts = new Map()
  for (const req of apiLike) {
    const method = String(req.method || 'GET').toUpperCase()
    const path = String(req.path || '')
    const key = `${method} ${path}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  let duplicateRequestCount = 0
  const duplicateRequests = []
  for (const [key, count] of counts.entries()) {
    if (count > 1) {
      duplicateRequestCount += count - 1
      const spaceIdx = key.indexOf(' ')
      duplicateRequests.push({
        method: key.slice(0, spaceIdx),
        path: key.slice(spaceIdx + 1),
        count,
      })
    }
  }

  const intervals = apiLike
    .map(req => {
      const start = typeof req.startMs === 'number' && Number.isFinite(req.startMs) ? req.startMs : null
      let end = typeof req.endMs === 'number' && Number.isFinite(req.endMs) ? req.endMs : null
      if (start !== null && end === null && typeof req.ttfbMs === 'number' && Number.isFinite(req.ttfbMs)) {
        end = start + req.ttfbMs + (typeof req.downloadMs === 'number' && Number.isFinite(req.downloadMs) ? req.downloadMs : 0)
      }
      if (start === null || end === null || end < start) return null
      return { start, end, dur: end - start }
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start || a.end - b.end)

  // Longest sequential chain (waterfall) duration across API/RSC intervals
  let sequentialWaterfallMs = 0
  if (intervals.length > 0) {
    const bestChainDur = new Array(intervals.length).fill(0)
    for (let i = 0; i < intervals.length; i++) {
      let bestPrev = 0
      for (let j = 0; j < i; j++) {
        if (intervals[j].end <= intervals[i].start + 1) {
          if (bestChainDur[j] > bestPrev) bestPrev = bestChainDur[j]
        }
      }
      bestChainDur[i] = bestPrev + intervals[i].dur
      if (bestChainDur[i] > sequentialWaterfallMs) {
        sequentialWaterfallMs = bestChainDur[i]
      }
    }
  }

  let d1RowsRead = 0
  let hasRowsRead = false
  for (const req of apiLike) {
    for (const metric of req.serverTiming ?? []) {
      if (
        (metric?.name === 'd1' || metric?.name === 'd1_max')
        && typeof metric.rowsRead === 'number'
        && Number.isInteger(metric.rowsRead)
        && metric.rowsRead >= 0
      ) {
        d1RowsRead += metric.rowsRead
        hasRowsRead = true
      }
    }
  }

  return {
    apiRequestCount: apiLike.length,
    staticAssetCount: staticAssets.length,
    duplicateRequestCount,
    duplicateRequests,
    sequentialWaterfallMs: round2(sequentialWaterfallMs),
    d1RowsRead: hasRowsRead ? d1RowsRead : null,
  }
}
