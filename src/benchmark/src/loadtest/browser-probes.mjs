import { chromium } from 'playwright'
import { setTimeout as sleep } from 'node:timers/promises'
import { messageEvents } from '../client.mjs'
import { syncPageClock } from '../browser-probe.mjs'
import {
  DEFAULT_TOP_SCRIPTS_LIMIT,
  DOM_REGION_NAMES,
  sanitizeLoafScript,
  summarizeBrowserAttribution,
  summarizeLoafEntries,
} from './attribution.mjs'

export const DEFAULT_DOM_REGION_SELECTORS = Object.freeze({
  ServerRail: '[data-alook="server-rail"], [data-testid="community-server-rail-scroll"]',
  ChannelSidebar: '[data-alook="channel-sidebar"], [data-testid="community-channel-sidebar-scroll"]',
  MessageList: '[data-alook="message-stream"], [data-testid="community-message-scroller"], [data-message-list-content]',
  Composer: '[data-testid="community-composer-shell"], [data-alook="composer"], [data-testid="community-composer-input"]',
  overlaysPortals: '[data-base-ui-portal], [data-slot="dialog-portal"], [data-slot="popover-portal"], [data-slot="sheet-portal"], [data-slot="tooltip-portal"], [data-slot="dialog-overlay"], [data-slot="dialog-content"], [data-slot="popover-content"], [data-slot="sheet-content"], [data-slot="sheet-overlay"], [data-slot="tooltip-content"], [data-slot="dropdown-menu-content"], [data-sonner-toaster], [role="dialog"]',
})

export const DEFAULT_BROWSER_SELECTORS = {
  pathTemplate: '/c/channels/{serverId}/{channelId}',
  composerSelector: '[data-testid="community-composer-input"] [contenteditable="true"]',
  scrollToPresentSelector: '[data-testid="community-scroll-to-present"]',
  messageSelector: '[data-msg-id]',
  idAttribute: 'data-msg-id',
  optimisticPrefix: 'temp_',
  regions: DEFAULT_DOM_REGION_SELECTORS,
}

function parseCookies(cookie, baseUrl) {
  if (!cookie) return []
  const isHttps = new URL(baseUrl).protocol === 'https:'
  return cookie.split(';').map(part => {
    const index = part.indexOf('=')
    if (index < 1) throw new Error('Invalid participant cookie')
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    return {
      name,
      value,
      url: baseUrl,
      ...(isHttps || name.startsWith('__Secure-') ? { secure: true } : {}),
    }
  })
}

function installContinuousLoadProbe({
  markerPrefix,
  messageSelector,
  idAttribute,
  optimisticPrefix,
  maxTopScripts,
}) {
  const seen = new Map()
  const queue = []
  const escaped = markerPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matcher = new RegExp(`${escaped}(\\d+):`)
  const scriptCap = Number.isInteger(maxTopScripts) && maxTopScripts > 0 ? maxTopScripts : 20

  function now() {
    return performance.timeOrigin + performance.now()
  }

  function isVisible(element) {
    if (document.visibilityState !== 'visible' || !element.isConnected) return false
    const rect = element.getBoundingClientRect()
    return rect.width >= 1 && rect.height >= 1
  }

  function scan() {
    for (const row of document.querySelectorAll(messageSelector)) {
      const text = row.textContent
      if (!text || !text.includes(markerPrefix)) continue
      const match = matcher.exec(text)
      if (!match) continue
      const seq = Number(match[1])
      if (!Number.isInteger(seq)) continue
      const id = row.getAttribute(idAttribute)
      if (!id || id.startsWith(optimisticPrefix)) continue
      if (seen.has(seq) || !isVisible(row)) continue
      const visibleMs = now()
      const record = { seq, messageId: id, visibleMs, nextFrameMs: null }
      seen.set(seq, record)
      queue.push(record)
      requestAnimationFrame(() => {
        if (record.nextFrameMs === null) record.nextFrameMs = now()
      })
    }
  }

  const loafState = {
    supported: false,
    count: 0,
    maxDurationMs: 0,
    totalBlockingDurationMs: 0,
    workBeforeRenderMs: 0,
    preLayoutRenderMs: 0,
    styleAndLayoutMs: 0,
    renderTotalMs: 0,
    renderPhaseCount: 0,
    noRenderPhaseCount: 0,
    topScripts: [],
  }

  function stripUrlInPage(raw) {
    if (typeof raw !== 'string' || !raw) return null
    try {
      const parsed = new URL(raw)
      return `${parsed.origin}${parsed.pathname}`
    } catch {
      return raw.replace(/[?#].*$/, '').replace(/\/\/[^/@\s]+@/, '//')
    }
  }

  function recordLoafScript(script) {
    const duration = Number(script?.duration ?? 0)
    const forced = Number(script?.forcedStyleAndLayoutDuration ?? 0)
    const entry = {
      invoker: typeof script?.invoker === 'string' ? script.invoker.slice(0, 120) : 'unknown',
      sourceURL: stripUrlInPage(script?.sourceURL),
      sourceFunctionName: typeof script?.sourceFunctionName === 'string' && script.sourceFunctionName
        ? script.sourceFunctionName.slice(0, 120)
        : null,
      duration: Number.isFinite(duration) && duration >= 0 ? duration : 0,
      forcedStyleAndLayoutDuration: Number.isFinite(forced) && forced >= 0 ? forced : 0,
    }
    if (loafState.topScripts.length < scriptCap) {
      loafState.topScripts.push(entry)
      loafState.topScripts.sort((a, b) => b.duration - a.duration || b.forcedStyleAndLayoutDuration - a.forcedStyleAndLayoutDuration)
      return
    }
    const tail = loafState.topScripts[loafState.topScripts.length - 1]
    if (entry.duration > tail.duration || (entry.duration === tail.duration && entry.forcedStyleAndLayoutDuration > tail.forcedStyleAndLayoutDuration)) {
      loafState.topScripts[loafState.topScripts.length - 1] = entry
      loafState.topScripts.sort((a, b) => b.duration - a.duration || b.forcedStyleAndLayoutDuration - a.forcedStyleAndLayoutDuration)
    }
  }

  function recordLoafEntry(entry) {
    const startTime = Number(entry?.startTime)
    const duration = Number(entry?.duration)
    if (!Number.isFinite(startTime) || startTime < 0 || !Number.isFinite(duration) || duration < 0) return
    const endTime = startTime + duration
    const blocking = Number(entry?.blockingDuration ?? 0)
    const renderStart = Number(entry?.renderStart ?? 0)
    const styleAndLayoutStart = Number(entry?.styleAndLayoutStart ?? 0)

    loafState.count++
    if (duration > loafState.maxDurationMs) loafState.maxDurationMs = duration
    if (Number.isFinite(blocking) && blocking > 0) loafState.totalBlockingDurationMs += blocking

    const hasRenderStart = Number.isFinite(renderStart) && renderStart > 0 && renderStart >= startTime && renderStart <= endTime
    if (!hasRenderStart) {
      loafState.workBeforeRenderMs += duration
      loafState.noRenderPhaseCount++
    } else {
      const workBeforeRender = renderStart - startTime
      const renderTotal = endTime - renderStart
      loafState.workBeforeRenderMs += workBeforeRender
      loafState.renderTotalMs += renderTotal
      loafState.renderPhaseCount++

      const hasStyleAndLayoutStart = Number.isFinite(styleAndLayoutStart)
        && styleAndLayoutStart > 0
        && styleAndLayoutStart >= renderStart
        && styleAndLayoutStart <= endTime
      if (hasStyleAndLayoutStart) {
        loafState.preLayoutRenderMs += styleAndLayoutStart - renderStart
        loafState.styleAndLayoutMs += endTime - styleAndLayoutStart
      } else {
        loafState.preLayoutRenderMs += renderTotal
      }
    }

    if (Array.isArray(entry?.scripts)) {
      for (const script of entry.scripts) recordLoafScript(script)
    }
  }

  let loafObserver = null
  try {
    if (typeof PerformanceObserver === 'function') {
      const supportedTypes = PerformanceObserver.supportedEntryTypes
      if (!Array.isArray(supportedTypes) || supportedTypes.includes('long-animation-frame')) {
        loafObserver = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) recordLoafEntry(entry)
        })
        loafObserver.observe({ type: 'long-animation-frame', buffered: false })
        loafState.supported = true
      }
    }
  } catch {
    loafObserver = null
    loafState.supported = false
  }

  const observer = new MutationObserver(scan)
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
  addEventListener('scroll', scan, true)
  scan()

  window.__LOADTEST_PROBE__ = {
    drain() {
      const ready = []
      const pending = []
      for (const item of queue) {
        if (item.nextFrameMs !== null) ready.push(item)
        else pending.push(item)
      }
      queue.length = 0
      queue.push(...pending)
      return ready
    },
    drainAll() {
      const items = queue.slice()
      queue.length = 0
      return items
    },
    getLoafSummary() {
      if (loafObserver && typeof loafObserver.takeRecords === 'function') {
        for (const entry of loafObserver.takeRecords()) recordLoafEntry(entry)
      }
      return {
        supported: loafState.supported,
        count: loafState.count,
        maxDurationMs: loafState.supported ? loafState.maxDurationMs : null,
        totalBlockingDurationMs: loafState.supported ? loafState.totalBlockingDurationMs : null,
        phaseSplitMs: loafState.supported
          ? {
              workBeforeRenderMs: loafState.workBeforeRenderMs,
              preLayoutRenderMs: loafState.preLayoutRenderMs,
              styleAndLayoutMs: loafState.styleAndLayoutMs,
              renderTotalMs: loafState.renderTotalMs,
              renderPhaseCount: loafState.renderPhaseCount,
              noRenderPhaseCount: loafState.noRenderPhaseCount,
            }
          : {
              workBeforeRenderMs: null,
              preLayoutRenderMs: null,
              styleAndLayoutMs: null,
              renderTotalMs: null,
              renderPhaseCount: 0,
              noRenderPhaseCount: 0,
            },
        topScripts: loafState.topScripts.slice(),
      }
    },
    stop() {
      observer.disconnect()
      if (loafObserver) {
        loafObserver.disconnect()
        loafObserver = null
      }
      removeEventListener('scroll', scan, true)
    },
  }
}

export function measureDomRegionsInPage(regionSelectors) {
  const domNodes = document.getElementsByTagName('*').length
  const regions = {}
  for (const [name, selector] of Object.entries(regionSelectors ?? {})) {
    let total = 0
    if (typeof selector === 'string' && selector.trim()) {
      try {
        const matched = Array.from(document.querySelectorAll(selector))
        const topLevel = matched.filter(
          el => !matched.some(other => other !== el && other.contains(el)),
        )
        for (const root of topLevel) {
          total += 1 + root.getElementsByTagName('*').length
        }
      } catch {
        total = 0
      }
    }
    regions[name] = total
  }
  regions.svg = document.getElementsByTagName('svg').length
  return { domNodes, regions }
}

function normalizeDomSnapshot(raw) {
  if (!raw || typeof raw !== 'object') {
    return { domNodes: null, regions: null }
  }
  const domNodes = Number.isFinite(raw.domNodes) ? Math.round(raw.domNodes) : null
  const regions = {}
  let hasRegion = false
  for (const name of DOM_REGION_NAMES) {
    const count = raw.regions?.[name]
    if (Number.isFinite(count) && count >= 0) {
      regions[name] = Math.round(count)
      hasRegion = true
    } else {
      regions[name] = null
    }
  }
  return { domNodes, regions: hasRegion ? regions : null }
}

function normalizeCdpMetrics(metricsList) {
  if (!Array.isArray(metricsList)) {
    return {
      cdpAvailable: false,
      jsHeapUsedMb: null,
      cdpNodes: null,
      jsEventListeners: null,
    }
  }
  const map = new Map(metricsList.map(item => [item.name, item.value]))
  const heapBytes = Number(map.get('JSHeapUsedSize'))
  const cdpNodes = Number(map.get('Nodes'))
  const jsEventListeners = Number(map.get('JSEventListeners'))
  return {
    cdpAvailable: true,
    jsHeapUsedMb: Number.isFinite(heapBytes) && heapBytes >= 0
      ? Math.round((heapBytes / (1024 * 1024)) * 100) / 100
      : null,
    cdpNodes: Number.isFinite(cdpNodes) && cdpNodes >= 0 ? Math.round(cdpNodes) : null,
    jsEventListeners: Number.isFinite(jsEventListeners) && jsEventListeners >= 0 ? Math.round(jsEventListeners) : null,
  }
}

export async function launchBrowserProbes({
  baseUrl,
  serverId,
  channelId,
  accounts,
  markerPrefix,
  timeoutMs = 15000,
  headless = true,
  executablePath,
  selectors = DEFAULT_BROWSER_SELECTORS,
  onWsMessage,
}) {
  if (!accounts.length) {
    return {
      browserVersion: null,
      probes: [],
      failedCount: 0,
      async drain() { return [] },
      async collectSnapshot() { return [] },
      async collectAttribution() { return summarizeBrowserAttribution([]) },
      async close() {},
    }
  }

  const mergedSelectors = {
    ...DEFAULT_BROWSER_SELECTORS,
    ...selectors,
    regions: {
      ...DEFAULT_DOM_REGION_SELECTORS,
      ...selectors?.regions,
    },
  }
  const routePath = mergedSelectors.pathTemplate
    .replace('{serverId}', encodeURIComponent(serverId))
    .replace('{channelId}', encodeURIComponent(channelId))
  const targetUrl = new URL(routePath, baseUrl).href

  const browser = await chromium.launch({
    headless,
    ...(executablePath ? { executablePath } : {}),
    args: [
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  })

  const probes = []
  let failedCount = 0

  try {
    for (let probeIndex = 0; probeIndex < accounts.length; probeIndex++) {
      const account = accounts[probeIndex]
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
        serviceWorkers: 'block',
      })
      let cdp = null
      try {
        await context.addCookies(parseCookies(account.cookie, baseUrl))
        const page = await context.newPage()
        const state = {
          probe: probeIndex,
          userId: account.userId,
          wsReady: false,
          wsDrops: 0,
          pageErrors: 0,
          consoleErrors: 0,
          observations: [],
          snapshots: [],
        }

        page.on('pageerror', () => { state.pageErrors++ })
        page.on('console', msg => { if (msg.type() === 'error') state.consoleErrors++ })
        page.on('websocket', socket => {
          socket.on('framereceived', ({ payload }) => {
            const at = performance.now()
            if (typeof payload !== 'string') return
            let parsed
            try { parsed = JSON.parse(payload) } catch { return }
            if (parsed?.type === 'auth.ok') {
              state.wsReady = true
              return
            }
            for (const event of messageEvents(parsed)) {
              if (event.channelId !== channelId) continue
              onWsMessage?.({
                probe: probeIndex,
                messageId: event.message.id,
                clientNonce: event.message.clientNonce ?? null,
                at,
              })
            }
          })
          socket.on('close', () => {
            if (state.wsReady) state.wsDrops++
            state.wsReady = false
          })
        })

        if (typeof context.newCDPSession === 'function') {
          try {
            cdp = await context.newCDPSession(page)
            await cdp.send('Performance.enable')
          } catch {
            if (cdp) await cdp.detach?.().catch(() => {})
            cdp = null
          }
        }

        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.max(timeoutMs, 30000) })
        await page.locator(mergedSelectors.composerSelector).waitFor({ state: 'visible', timeout: timeoutMs })

        const deadline = performance.now() + timeoutMs
        while (!state.wsReady && performance.now() < deadline) {
          await sleep(25)
        }
        if (!state.wsReady) {
          throw new Error(`Browser probe ${probeIndex} WS did not authenticate within ${timeoutMs}ms`)
        }

        const scroll = page.locator(mergedSelectors.scrollToPresentSelector)
        while (await scroll.isVisible().catch(() => false)) {
          if (performance.now() >= deadline) break
          await scroll.click().catch(() => {})
          await sleep(250)
        }

        await page.evaluate(installContinuousLoadProbe, {
          markerPrefix,
          messageSelector: mergedSelectors.messageSelector,
          idAttribute: mergedSelectors.idAttribute,
          optimisticPrefix: mergedSelectors.optimisticPrefix,
          maxTopScripts: DEFAULT_TOP_SCRIPTS_LIMIT * 2,
        })

        const clock = await syncPageClock(page)
        probes.push({ context, page, cdp, state, clock })
      } catch {
        failedCount++
        if (cdp) await cdp.detach?.().catch(() => {})
        await context.close().catch(() => {})
      }
    }
  } catch (error) {
    for (const item of probes) {
      if (item.cdp) await item.cdp.detach?.().catch(() => {})
      await item.context.close().catch(() => {})
    }
    await browser.close().catch(() => {})
    throw error
  }

  return {
    browserVersion: browser.version(),
    probes,
    failedCount,
    async drain(all = false) {
      const drained = []
      for (const item of probes) {
        try {
          const entries = await item.page.evaluate(drainAll => {
            const probe = window.__LOADTEST_PROBE__
            if (!probe) return []
            return drainAll ? probe.drainAll() : probe.drain()
          }, all)
          for (const entry of entries) {
            drained.push({
              probe: item.state.probe,
              seq: entry.seq,
              messageId: entry.messageId,
              visibleNodeMs: entry.visibleMs + item.clock.offsetMs,
              nextFrameNodeMs: entry.nextFrameMs !== null ? entry.nextFrameMs + item.clock.offsetMs : null,
            })
          }
        } catch {}
      }
      return drained
    },
    async collectSnapshot(phase, elapsedSec) {
      const roundedElapsedSec = Number.isFinite(elapsedSec) ? Math.round(Math.max(0, elapsedSec) * 1000) / 1000 : 0
      const collected = []
      for (const item of probes) {
        let cdpData = {
          cdpAvailable: false,
          jsHeapUsedMb: null,
          cdpNodes: null,
          jsEventListeners: null,
        }
        if (item.cdp) {
          try {
            const result = await item.cdp.send('Performance.getMetrics')
            cdpData = normalizeCdpMetrics(result?.metrics)
          } catch {}
        }

        let domData = { domNodes: null, regions: null }
        try {
          const rawDom = await item.page.evaluate(measureDomRegionsInPage, mergedSelectors.regions)
          domData = normalizeDomSnapshot(rawDom)
        } catch {}

        const snapshot = {
          probe: item.state.probe,
          phase,
          elapsedSec: roundedElapsedSec,
          cdpAvailable: cdpData.cdpAvailable,
          jsHeapUsedMb: cdpData.jsHeapUsedMb,
          domNodes: domData.domNodes,
          cdpNodes: cdpData.cdpNodes,
          jsEventListeners: cdpData.jsEventListeners,
          regions: domData.regions,
        }
        item.state.snapshots.push(snapshot)
        collected.push(snapshot)
      }
      return collected
    },
    async collectAttribution() {
      const probeAttributions = []
      for (const item of probes) {
        let loaf = summarizeLoafEntries([], { supported: false, probeIndex: item.state.probe })
        try {
          const rawLoaf = await item.page.evaluate(() => window.__LOADTEST_PROBE__?.getLoafSummary?.() ?? null)
          if (rawLoaf && typeof rawLoaf === 'object') {
            loaf = {
              supported: Boolean(rawLoaf.supported),
              count: Number.isInteger(rawLoaf.count) ? rawLoaf.count : 0,
              maxDurationMs: Number.isFinite(rawLoaf.maxDurationMs) ? rawLoaf.maxDurationMs : null,
              totalBlockingDurationMs: Number.isFinite(rawLoaf.totalBlockingDurationMs) ? rawLoaf.totalBlockingDurationMs : null,
              phaseSplitMs: rawLoaf.phaseSplitMs ?? null,
              topScripts: (Array.isArray(rawLoaf.topScripts) ? rawLoaf.topScripts : [])
                .map(script => sanitizeLoafScript(script, item.state.probe))
                .slice(0, DEFAULT_TOP_SCRIPTS_LIMIT),
            }
          }
        } catch {}
        probeAttributions.push({
          probe: item.state.probe,
          loaf,
          snapshots: item.state.snapshots.slice(),
        })
      }
      return summarizeBrowserAttribution(probeAttributions)
    },
    async close() {
      try {
        for (const item of probes) {
          try {
            await item.page.evaluate(() => window.__LOADTEST_PROBE__?.stop()).catch(() => {})
          } finally {
            if (item.cdp) await item.cdp.detach?.().catch(() => {})
            await item.context.close().catch(() => {})
          }
        }
      } finally {
        await browser.close().catch(() => {})
      }
    },
  }
}
