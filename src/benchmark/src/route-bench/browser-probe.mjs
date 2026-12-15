import { chromium } from 'playwright'
import { api } from '../client.mjs'
import { COMMUNITY_CONTRACT_VERSION } from '../community-contract.mjs'
import {
  VIRTUAL_SCROLL_CONTAINERS,
  messageScrollerSelector,
  scrollVirtualizedListToTarget,
} from './virtual-scroll.mjs'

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

function parseCookiesForContext(cookie, baseUrl) {
  if (!cookie) return []
  const isHttps = new URL(baseUrl).protocol === 'https:'
  return cookie.split(';').map(part => {
    const idx = part.indexOf('=')
    if (idx < 1) throw new Error('Invalid static-session cookie')
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    return {
      name,
      value,
      url: baseUrl,
      ...(isHttps || name.startsWith('__Secure-') ? { secure: true } : {}),
    }
  })
}

async function installRouteBenchObserver(page) {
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
          store.loafs.push({
            startTime: e.startTime,
            duration: e.duration ?? 0,
            blockingDuration: e.blockingDuration ?? 0,
          })
        }
        if (store.loafs.length > 300) store.loafs.splice(0, store.loafs.length - 300)
      }).observe({ type: 'long-animation-frame', buffered: false })
    } catch {}

    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          if (typeof e.name !== 'string' || !e.name.includes('/api/community/')) continue
          store.resources.push({
            name: e.name,
            startTime: e.startTime,
            requestStart: e.requestStart ?? 0,
            responseStart: e.responseStart ?? 0,
            responseEnd: e.responseEnd ?? 0,
            transferSize: e.transferSize ?? 0,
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

async function samplePageResources(cdp, page) {
  const [{ metrics }, domNodes] = await Promise.all([
    cdp.send('Performance.getMetrics'),
    page.evaluate(() => document.getElementsByTagName('*').length),
  ])
  const map = new Map(metrics.map(item => [item.name, item.value]))
  const heapBytes = Number(map.get('JSHeapUsedSize') ?? 0)
  return {
    cdpTimestampSec: Number(map.get('Timestamp') ?? 0),
    jsHeapUsedBytes: Math.round(heapBytes),
    jsHeapUsedMb: Math.round((heapBytes / (1024 * 1024)) * 100) / 100,
    cdpNodes: Math.round(Number(map.get('Nodes') ?? 0)),
    jsEventListeners: Math.round(Number(map.get('JSEventListeners') ?? 0)),
    domNodes,
  }
}

async function waitNextPaint(page) {
  return page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => resolve(performance.now()))
  }))
}

async function waitConversationInteractive(page, { channelId, pathFragment, splitPanel = false, timeoutMs = 30000 }) {
  await page.waitForFunction(
    ({ targetChannelId, expectedPath, inSplit }) => {
      if (expectedPath && !location.pathname.includes(expectedPath)) return false
      const isVisible = (el) => {
        if (!el) return false
        const style = getComputedStyle(el)
        return (
          !el.closest('[hidden], [inert], [aria-hidden="true"]')
          && el.getClientRects().length > 0
          && style.display !== 'none'
          && style.visibility !== 'hidden'
        )
      }
      const rootScope = inSplit
        ? document.querySelector('[data-testid="community-thread-split-panel"]')
        : document
      if (!rootScope) return false
      const surfaces = [...rootScope.querySelectorAll('[data-slot="community-conversation-surface"]')]
        .filter(s => s.getAttribute('data-channel-id') === targetChannelId && isVisible(s))
      if (surfaces.length === 0) return false
      const surface = surfaces[0]
      if (surface.getAttribute('aria-busy') === 'true') return false
      const scroller = surface.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller || !isVisible(scroller) || scroller.getAttribute('aria-busy') === 'true') return false
      if (scroller.querySelector('[data-slot="skeleton"]')) return false
      const content = scroller.querySelector('[data-message-list-content]')
      if (!content || !isVisible(content)) return false
      if (content.getAttribute('data-initial-position-phase') !== 'revealed') return false
      if (content.getAttribute('data-read-position-ready') !== 'true') return false
      const rows = [...content.querySelectorAll('[data-msg-id]')]
      if (!rows.some(r => isVisible(r))) return false
      const composer = surface.querySelector('[data-testid="community-composer-input"] [contenteditable="true"]')
      if (!composer || !isVisible(composer)) return false
      return true
    },
    { targetChannelId: channelId, expectedPath: pathFragment, inSplit: splitPanel },
    { timeout: timeoutMs },
  )
  return waitNextPaint(page)
}

async function waitForumInteractive(page, { forumId, timeoutMs = 30000 }) {
  await page.waitForFunction(
    ({ targetForumId }) => {
      if (!location.pathname.includes(targetForumId)) return false
      const list = document.querySelector('[data-testid="community-forum-post-list"]')
      if (!list) return false
      const style = getComputedStyle(list)
      if (list.getClientRects().length === 0 || style.display === 'none' || style.visibility === 'hidden') return false
      const readyNode = list.getAttribute('data-read-position-ready') === 'true'
        ? list
        : list.querySelector('[data-read-position-ready="true"]')
      if (!readyNode) return false
      const cards = [...list.querySelectorAll('[data-testid^="community-forum-post-"]')]
      return cards.some(card => card.getClientRects().length > 0)
    },
    { targetForumId: forumId },
    { timeout: timeoutMs },
  )
  return waitNextPaint(page)
}

export function attachNetworkTracker(cdp) {
  const inflight = new Map()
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
        ttfbMs = Math.round((headersStart - timing.sendEnd) * 100) / 100
      }
    }
    if (ttfbMs === null && typeof timestamp === 'number' && timestamp >= req.startedMonoSec) {
      ttfbMs = Math.round((timestamp - req.startedMonoSec) * 1000 * 100) / 100
    }
    let pathname = req.url
    try {
      const parsed = new URL(req.url)
      pathname = `${parsed.pathname}${parsed.search}`
    } catch {}
    completed.push({
      method: req.method,
      path: pathname,
      status: response?.status ?? 0,
      ttfbMs,
    })
  }

  cdp.on('Network.requestWillBeSent', onRequest)
  cdp.on('Network.responseReceived', onResponse)

  return {
    reset(windowStartMonoSec) {
      activeWindowStart = typeof windowStartMonoSec === 'number' && Number.isFinite(windowStartMonoSec)
        ? windowStartMonoSec
        : null
      completed.length = 0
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
      return out
    },
    detach() {
      cdp.off('Network.requestWillBeSent', onRequest)
      cdp.off('Network.responseReceived', onResponse)
    },
  }
}

export async function verifyFixturePresent({ baseUrl, viewerAccount, topology, timeoutMs = 15000 }) {
  const res = await api(baseUrl, viewerAccount, '/api/community/servers', {
    communityContractVersion: COMMUNITY_CONTRACT_VERSION,
    timeoutMs,
  })
  if (!res.ok || res.parseError || res.protocolError || !Array.isArray(res.data?.servers)) {
    throw new Error(`Preflight GET /api/community/servers failed (HTTP ${res.status}); verify static-session auth and target server health`)
  }
  const anchorServerId = topology.hotTargets.anchor.serverId
  const found = res.data.servers.some(server => server?.id === anchorServerId)
  if (!found) {
    throw new Error(
      `High-cardinality route-bench fixture (${anchorServerId}, scale=${topology.scale}) is missing on ${baseUrl}. ` +
      `Seed locally first: pnpm --filter @alook/benchmark exec tsx src/cli.mjs seed-route-bench --target <staging|local> --scale ${topology.scale}`,
    )
  }
  return { serverCount: res.data.servers.length }
}

async function openFreshBenchSession({ browser, baseUrl, viewerAccount, topology, timeoutMs }) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
  })
  await context.addCookies(parseCookiesForContext(viewerAccount.cookie, baseUrl))
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', err => pageErrors.push(err.message))
  await installRouteBenchObserver(page)

  const cdp = await context.newCDPSession(page)
  await cdp.send('Performance.enable')
  await cdp.send('Network.enable')
  const network = attachNetworkTracker(cdp)

  const anchor = topology.hotTargets.anchor
  await page.goto(`${baseUrl}/c/channels/${encodeURIComponent(anchor.serverId)}/${encodeURIComponent(anchor.channelId)}`, {
    waitUntil: 'domcontentloaded',
    timeout: timeoutMs,
  })
  const anchorServerSelector = `[data-testid="community-server-icon-${anchor.serverId}"]`
  await scrollVirtualizedListToTarget(page, {
    containerSelector: VIRTUAL_SCROLL_CONTAINERS.serverRail,
    targetSelector: anchorServerSelector,
    targetLocator: page.locator(anchorServerSelector).first(),
    timeoutMs,
  })
  await waitConversationInteractive(page, {
    channelId: anchor.channelId,
    pathFragment: `/c/channels/${anchor.serverId}/${anchor.channelId}`,
    timeoutMs,
  })

  return {
    context,
    page,
    cdp,
    network,
    pageErrors,
    async close() {
      network.detach()
      await context.close()
    },
  }
}

async function clickMeasured({
  session,
  routeType,
  mode,
  sampleIndex,
  targetId,
  locator,
  targetSelector,
  scrollContainerSelector,
  targetPathFragment,
  targetChannelId,
  surfaceKind,
  waitReady,
  timeoutMs,
}) {
  const { page, cdp, network } = session
  if (scrollContainerSelector) {
    await scrollVirtualizedListToTarget(page, {
      containerSelector: scrollContainerSelector,
      targetSelector,
      targetLocator: locator,
      timeoutMs,
    })
  } else {
    await locator.waitFor({ state: 'visible', timeout: timeoutMs })
    await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs })
  }
  await waitNextPaint(page)

  const beforeMetrics = await samplePageResources(cdp, page)
  network.reset(beforeMetrics.cdpTimestampSec)

  const clickTs = await page.evaluate(
    (opts) => window.__ROUTE_BENCH__.markSwitchStart(opts),
    { targetPathFragment, targetChannelId, surfaceKind },
  )

  try {
    await locator.click({ timeout: timeoutMs })
    const interactiveTs = await waitReady()
    // Allow Chromium to flush async Event Timing (INP) and LoAF observer queues
    // after interactiveTs is already locked so fast warm switches never drop entries.
    await page.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => setTimeout(resolve, 20))
    }))
    const collected = await page.evaluate(ts => window.__ROUTE_BENCH__.collectSince(ts), clickTs)
    const afterMetrics = await samplePageResources(cdp, page)
    const cdpRequests = network.drain()

    const mergedRequests = cdpRequests.length > 0
      ? cdpRequests
      : filterEntriesSince(collected.resources, clickTs).map(r => {
          let pathname = r.name
          try {
            const parsed = new URL(r.name)
            pathname = `${parsed.pathname}${parsed.search}`
          } catch {}
          const ttfb = r.responseStart >= r.requestStart && r.requestStart > 0
            ? Math.round((r.responseStart - r.requestStart) * 100) / 100
            : null
          return { method: 'GET', path: pathname, status: 200, ttfbMs: ttfb }
        })

    const ttfbValues = mergedRequests.map(r => r.ttfbMs).filter(v => typeof v === 'number' && Number.isFinite(v))
    const apiTtfbMaxMs = ttfbValues.length > 0 ? Math.max(...ttfbValues) : null
    const paintTs = typeof collected.firstPaintTs === 'number' && collected.firstPaintTs >= clickTs
      ? collected.firstPaintTs
      : interactiveTs
    const clickToPaintMs = Math.round(Math.max(0, paintTs - clickTs) * 100) / 100
    const clickToInteractiveMs = Math.round(Math.max(0, interactiveTs - clickTs) * 100) / 100
    const inpMs = Math.round(extractInpMs(collected.events, clickTs) * 100) / 100
    const loaf = extractLoafSummary(collected.loafs, clickTs)

    return {
      ok: true,
      routeType,
      mode,
      sampleIndex,
      targetId,
      apiTtfbMaxMs,
      apiRequests: mergedRequests,
      clickToPaintMs,
      inpMs,
      loafCount: loaf.count,
      loafMaxMs: Math.round(loaf.maxMs * 100) / 100,
      loafBlockingMs: Math.round(loaf.blockingMs * 100) / 100,
      clickToInteractiveMs,
      beforeMetrics,
      afterMetrics,
      heapDeltaMb: Math.round((afterMetrics.jsHeapUsedMb - beforeMetrics.jsHeapUsedMb) * 100) / 100,
      domNodesDelta: afterMetrics.domNodes - beforeMetrics.domNodes,
    }
  } catch (error) {
    network.drain()
    return {
      ok: false,
      routeType,
      mode,
      sampleIndex,
      targetId,
      error: error instanceof Error ? error.message : String(error),
      apiTtfbMaxMs: null,
      apiRequests: [],
      clickToPaintMs: null,
      inpMs: null,
      loafCount: 0,
      loafMaxMs: null,
      loafBlockingMs: null,
      clickToInteractiveMs: null,
      beforeMetrics,
      afterMetrics: null,
      heapDeltaMb: null,
      domNodesDelta: null,
    }
  }
}

async function scrollToTarget(page, containerSelector, targetSelector, timeoutMs) {
  const locator = page.locator(targetSelector).first()
  await scrollVirtualizedListToTarget(page, {
    containerSelector,
    targetSelector,
    targetLocator: locator,
    timeoutMs,
  })
  return locator
}

async function navigateUntimedToAnchor(session, topology, timeoutMs) {
  const { page } = session
  const anchor = topology.hotTargets.anchor
  const serverIcon = await scrollToTarget(
    page,
    VIRTUAL_SCROLL_CONTAINERS.serverRail,
    `[data-testid="community-server-icon-${anchor.serverId}"]`,
    timeoutMs,
  )
  await serverIcon.click({ timeout: timeoutMs })
  const anchorRow = await scrollToTarget(
    page,
    VIRTUAL_SCROLL_CONTAINERS.channelSidebar,
    `[data-testid="community-channel-row-${anchor.channelId}"]`,
    timeoutMs,
  )
  if (!page.url().includes(anchor.channelId)) {
    await anchorRow.click({ timeout: timeoutMs })
  }
  await waitConversationInteractive(page, {
    channelId: anchor.channelId,
    pathFragment: `/c/channels/${anchor.serverId}/${anchor.channelId}`,
    timeoutMs,
  })
}

async function navigateUntimedToHotForum(session, topology, timeoutMs) {
  const { page } = session
  const hotForum = topology.hotTargets.forum[0]
  if (!page.url().includes(hotForum.serverId)) {
    const serverIcon = await scrollToTarget(
      page,
      VIRTUAL_SCROLL_CONTAINERS.serverRail,
      `[data-testid="community-server-icon-${hotForum.serverId}"]`,
      timeoutMs,
    )
    await serverIcon.click({ timeout: timeoutMs })
  }
  const forumRow = await scrollToTarget(
    page,
    VIRTUAL_SCROLL_CONTAINERS.channelSidebar,
    `[data-testid="community-channel-row-${hotForum.forumId}"]`,
    timeoutMs,
  )
  await forumRow.click({ timeout: timeoutMs })
  await waitForumInteractive(page, { forumId: hotForum.forumId, timeoutMs })
}

async function navigateUntimedToDmBaseline(session, topology, timeoutMs) {
  const { page } = session
  const homeBtn = page.locator('[data-testid="community-home-button"]').first()
  await homeBtn.click({ timeout: timeoutMs })
  const baselineDm = topology.dms[topology.dms.length - 1]
  const baselineRow = await scrollToTarget(
    page,
    VIRTUAL_SCROLL_CONTAINERS.dmList,
    `[data-testid="community-dm-row-${baselineDm.id}"]`,
    timeoutMs,
  )
  await baselineRow.click({ timeout: timeoutMs })
  await waitConversationInteractive(page, {
    channelId: baselineDm.id,
    pathFragment: `/c/me/${baselineDm.id}`,
    timeoutMs,
  })
}

async function runSingleRouteSample({ session, routeType, mode, sampleIndex, target, topology, timeoutMs }) {
  const { page } = session
  if (routeType === 'server') {
    await navigateUntimedToAnchor(session, topology, timeoutMs)
    const targetSelector = `[data-testid="community-server-icon-${target.serverId}"]`
    const locator = page.locator(targetSelector).first()
    return clickMeasured({
      session,
      routeType,
      mode,
      sampleIndex,
      targetId: target.serverId,
      locator,
      targetSelector,
      scrollContainerSelector: VIRTUAL_SCROLL_CONTAINERS.serverRail,
      targetPathFragment: `/c/channels/${target.serverId}`,
      targetChannelId: target.landingChannelId,
      surfaceKind: 'conversation',
      waitReady: () => waitConversationInteractive(page, {
        channelId: target.landingChannelId,
        pathFragment: `/c/channels/${target.serverId}/${target.landingChannelId}`,
        timeoutMs,
      }),
      timeoutMs,
    })
  }

  if (routeType === 'text') {
    await navigateUntimedToAnchor(session, topology, timeoutMs)
    const targetSelector = `[data-testid="community-channel-row-${target.channelId}"]`
    const locator = page.locator(targetSelector).first()
    return clickMeasured({
      session,
      routeType,
      mode,
      sampleIndex,
      targetId: target.channelId,
      locator,
      targetSelector,
      scrollContainerSelector: VIRTUAL_SCROLL_CONTAINERS.channelSidebar,
      targetPathFragment: `/c/channels/${target.serverId}/${target.channelId}`,
      targetChannelId: target.channelId,
      surfaceKind: 'conversation',
      waitReady: () => waitConversationInteractive(page, {
        channelId: target.channelId,
        pathFragment: `/c/channels/${target.serverId}/${target.channelId}`,
        timeoutMs,
      }),
      timeoutMs,
    })
  }

  if (routeType === 'forum') {
    await navigateUntimedToAnchor(session, topology, timeoutMs)
    const targetSelector = `[data-testid="community-channel-row-${target.forumId}"]`
    const locator = page.locator(targetSelector).first()
    return clickMeasured({
      session,
      routeType,
      mode,
      sampleIndex,
      targetId: target.forumId,
      locator,
      targetSelector,
      scrollContainerSelector: VIRTUAL_SCROLL_CONTAINERS.channelSidebar,
      targetPathFragment: `/c/channels/${target.serverId}/${target.forumId}`,
      targetChannelId: target.forumId,
      surfaceKind: 'forum',
      waitReady: () => waitForumInteractive(page, { forumId: target.forumId, timeoutMs }),
      timeoutMs,
    })
  }

  if (routeType === 'post') {
    await navigateUntimedToHotForum(session, topology, timeoutMs)
    const targetSelector = `[data-testid="community-forum-post-${target.postId}"]`
    const locator = page.locator(targetSelector).first()
    return clickMeasured({
      session,
      routeType,
      mode,
      sampleIndex,
      targetId: target.postId,
      locator,
      targetSelector,
      scrollContainerSelector: VIRTUAL_SCROLL_CONTAINERS.forumPostList,
      targetPathFragment: `/c/channels/${target.serverId}/${target.postId}`,
      targetChannelId: target.postId,
      surfaceKind: 'conversation',
      waitReady: () => waitConversationInteractive(page, {
        channelId: target.postId,
        pathFragment: `/c/channels/${target.serverId}/${target.postId}`,
        timeoutMs,
      }),
      timeoutMs,
    })
  }

  if (routeType === 'dm') {
    await navigateUntimedToDmBaseline(session, topology, timeoutMs)
    const targetSelector = `[data-testid="community-dm-row-${target.dmId}"]`
    const locator = page.locator(targetSelector).first()
    return clickMeasured({
      session,
      routeType,
      mode,
      sampleIndex,
      targetId: target.dmId,
      locator,
      targetSelector,
      scrollContainerSelector: VIRTUAL_SCROLL_CONTAINERS.dmList,
      targetPathFragment: `/c/me/${target.dmId}`,
      targetChannelId: target.dmId,
      surfaceKind: 'conversation',
      waitReady: () => waitConversationInteractive(page, {
        channelId: target.dmId,
        pathFragment: `/c/me/${target.dmId}`,
        timeoutMs,
      }),
      timeoutMs,
    })
  }

  if (routeType === 'thread') {
    const closeBtn = page.locator('[data-testid="community-thread-split-close"]').first()
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click({ timeout: timeoutMs })
      await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'hidden', timeout: timeoutMs }).catch(() => {})
    }
    await navigateUntimedToAnchor(session, topology, timeoutMs)
    const targetSelector = `[data-testid="community-thread-indicator-${target.parentMessageId}"]`
    const locator = page.locator(targetSelector).first()
    return clickMeasured({
      session,
      routeType,
      mode,
      sampleIndex,
      targetId: target.threadId,
      locator,
      targetSelector,
      scrollContainerSelector: messageScrollerSelector(target.parentChannelId),
      targetPathFragment: `/c/channels/${target.serverId}/${target.threadId}`,
      targetChannelId: target.threadId,
      surfaceKind: 'thread',
      waitReady: () => waitConversationInteractive(page, {
        channelId: target.threadId,
        pathFragment: `/c/channels/${target.serverId}/${target.threadId}`,
        splitPanel: true,
        timeoutMs,
      }),
      timeoutMs,
    })
  }

  throw new Error(`Unsupported routeType: ${routeType}`)
}

export function planRouteBenchTargetSequence({ targets, coldSamples, warmSamples }) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('targets must be a non-empty array')
  }
  const coldPlan = []
  const visitedIndices = new Set()
  let hydratedIndices = []

  for (let i = 0; i < coldSamples; i++) {
    const targetIndex = i % targets.length
    const recycleContext = visitedIndices.has(targetIndex)
    if (recycleContext) {
      visitedIndices.clear()
      hydratedIndices = []
    }
    visitedIndices.add(targetIndex)
    hydratedIndices.push(targetIndex)
    coldPlan.push({
      sampleIndex: i,
      targetIndex,
      target: targets[targetIndex],
      recycleContext,
    })
  }

  const warmPoolIndices = hydratedIndices.length > 0 ? hydratedIndices : [0]
  const warmPlan = []
  for (let i = 0; i < warmSamples; i++) {
    const targetIndex = warmPoolIndices[i % warmPoolIndices.length]
    warmPlan.push({
      sampleIndex: i,
      targetIndex,
      target: targets[targetIndex],
    })
  }

  return {
    coldPlan,
    warmPlan,
    hydratedIndices: [...warmPoolIndices],
  }
}

function targetIdForRoute(routeType, target) {
  if (!target) return null
  if (routeType === 'server') return target.serverId ?? null
  if (routeType === 'text') return target.channelId ?? null
  if (routeType === 'forum') return target.forumId ?? null
  if (routeType === 'post') return target.postId ?? null
  if (routeType === 'dm') return target.dmId ?? null
  if (routeType === 'thread') return target.threadId ?? null
  return null
}

export async function runRouteBenchBrowser({
  baseUrl,
  viewerAccount,
  topology,
  routes,
  coldSamples,
  warmSamples,
  timeoutMs = 30000,
  headless = true,
  executablePath,
  onSample,
  onState,
}) {
  const browser = await chromium.launch({
    headless,
    ...(executablePath ? { executablePath } : {}),
    args: [
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  })

  const browserVersion = browser.version()
  const samples = []
  let totalPageErrors = 0
  let initialMetrics = null
  let finalMetrics = null
  let peakJsHeapUsedMb = 0
  let peakDomNodes = 0
  let peakCdpNodes = 0

  const trackMetrics = (m) => {
    if (!m) return
    if (initialMetrics === null) initialMetrics = m
    finalMetrics = m
    if (m.jsHeapUsedMb > peakJsHeapUsedMb) peakJsHeapUsedMb = m.jsHeapUsedMb
    if (m.domNodes > peakDomNodes) peakDomNodes = m.domNodes
    if (m.cdpNodes > peakCdpNodes) peakCdpNodes = m.cdpNodes
  }

  const snapshotPeaks = () => ({
    peakJsHeapUsedMb,
    peakDomNodes,
    peakCdpNodes,
    initialJsHeapUsedMb: initialMetrics?.jsHeapUsedMb ?? null,
    finalJsHeapUsedMb: finalMetrics?.jsHeapUsedMb ?? null,
    initialDomNodes: initialMetrics?.domNodes ?? null,
    finalDomNodes: finalMetrics?.domNodes ?? null,
  })

  let session = null
  const emitState = (patch = {}) => {
    onState?.({
      browserVersion,
      pageErrors: totalPageErrors + (session?.pageErrors?.length ?? 0),
      peaks: snapshotPeaks(),
      ...patch,
    })
  }

  try {
    emitState({ phase: 'open-session', routeType: null, mode: null, sampleIndex: null, targetId: null })
    session = await openFreshBenchSession({ browser, baseUrl, viewerAccount, topology, timeoutMs })
    trackMetrics(await samplePageResources(session.cdp, session.page))
    emitState({ phase: 'session-ready', routeType: null, mode: null, sampleIndex: null, targetId: null })

    for (const routeType of routes) {
      const targets = topology.hotTargets[routeType]
      if (!Array.isArray(targets) || targets.length === 0) {
        throw new Error(`No hot targets defined for routeType "${routeType}"`)
      }

      const plan = planRouteBenchTargetSequence({ targets, coldSamples, warmSamples })
      const hydratedTargetsInCurrentContext = []

      for (const step of plan.coldPlan) {
        const targetId = targetIdForRoute(routeType, step.target)
        if (step.recycleContext) {
          totalPageErrors += session.pageErrors.length
          await session.close()
          session = null
          emitState({ phase: 'recycle-session', routeType, mode: 'cold', sampleIndex: step.sampleIndex, targetId })
          session = await openFreshBenchSession({ browser, baseUrl, viewerAccount, topology, timeoutMs })
          hydratedTargetsInCurrentContext.length = 0
        }
        emitState({ phase: 'route-sample', routeType, mode: 'cold', sampleIndex: step.sampleIndex, targetId })
        const sample = await runSingleRouteSample({
          session,
          routeType,
          mode: 'cold',
          sampleIndex: step.sampleIndex,
          target: step.target,
          topology,
          timeoutMs,
        })
        trackMetrics(sample.beforeMetrics)
        trackMetrics(sample.afterMetrics)
        samples.push(sample)
        onSample?.(sample)
        emitState({ phase: 'route-sample', routeType, mode: 'cold', sampleIndex: step.sampleIndex, targetId })
        if (sample.ok && !hydratedTargetsInCurrentContext.includes(step.target)) {
          hydratedTargetsInCurrentContext.push(step.target)
        }
      }

      const warmTargets = hydratedTargetsInCurrentContext.length > 0
        ? hydratedTargetsInCurrentContext
        : [targets[plan.hydratedIndices[0] ?? 0]]
      for (let i = 0; i < warmSamples; i++) {
        const target = warmTargets[i % warmTargets.length]
        const targetId = targetIdForRoute(routeType, target)
        emitState({ phase: 'route-sample', routeType, mode: 'warm', sampleIndex: i, targetId })
        const sample = await runSingleRouteSample({
          session,
          routeType,
          mode: 'warm',
          sampleIndex: i,
          target,
          topology,
          timeoutMs,
        })
        trackMetrics(sample.beforeMetrics)
        trackMetrics(sample.afterMetrics)
        samples.push(sample)
        onSample?.(sample)
        emitState({ phase: 'route-sample', routeType, mode: 'warm', sampleIndex: i, targetId })
      }
    }

    totalPageErrors += session.pageErrors.length
    const finalPeaks = snapshotPeaks()
    emitState({ phase: 'completed', routeType: null, mode: null, sampleIndex: null, targetId: null })
    return {
      browserVersion,
      pageErrors: totalPageErrors,
      samples,
      peaks: finalPeaks,
    }
  } finally {
    emitState()
    if (session) await session.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}
