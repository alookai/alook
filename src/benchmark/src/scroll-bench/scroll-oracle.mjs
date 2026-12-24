import { setTimeout as sleep } from 'node:timers/promises'
import { api } from '../client.mjs'
import { COMMUNITY_CONTRACT_VERSION } from '../community-contract.mjs'
import {
  SCROLL_BENCH_CHANNEL_ID,
  SCROLL_BENCH_DEFAULTS,
  SCROLL_BENCH_MESSAGE_ID_PREFIX,
  SCROLL_BENCH_SERVER_ID,
  SCROLL_BENCH_TAIL_DRIFT_WARN_THRESHOLD,
} from './constants.mjs'
import { parseCookiesForContext } from '../route-bench/auth.mjs'
import { normalizeCdpPerfMetrics } from './frame-metrics.mjs'
import { dispatchTouchSwipes, measurePaginationScrollJump } from './scroll-ux-oracles.mjs'

export { dispatchTouchSwipes, measurePaginationScrollJump, parseCookiesForContext }

const SCROLL_TO_BOTTOM_ARIA_RE = /^Scroll to bottom,\s*([\d,]+)\s+more below$/i
const JUMP_TO_PRESENT_ARIA_RE = /^Jump to present/i

export function readScrollControlStateInPage({ channelId }) {
  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity || '1') <= 0) {
      return false
    }
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }

  const surfaces = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
    .filter(s =>
      s.getAttribute('data-channel-id') === channelId
      && !s.closest('[data-testid="community-thread-split-panel"]')
      && isVisible(s),
    )
  const surface = surfaces[0] ?? null
  if (!surface) {
    return { surfaceFound: false, visible: false, mode: 'missing', ariaLabel: null, ariaCount: null, renderedCount: null, shadowTextRaw: null, numberFlowVisible: false, activeAnimations: 0, maxAnimationStartTime: null }
  }

  const btn = surface.querySelector('[data-testid="community-scroll-to-present"]')
  if (!btn || !isVisible(btn)) {
    return { surfaceFound: true, visible: false, mode: 'hidden', ariaLabel: btn?.getAttribute('aria-label') ?? null, ariaCount: null, renderedCount: null, shadowTextRaw: null, numberFlowVisible: false, activeAnimations: 0, maxAnimationStartTime: null }
  }

  const ariaLabel = btn.getAttribute('aria-label') ?? ''
  let mode = 'unknown'
  let ariaCount = null
  const scrollMatch = /^Scroll to bottom,\s*([\d,]+)\s+more below$/i.exec(ariaLabel)
  if (scrollMatch) {
    mode = 'scroll'
    ariaCount = Number(scrollMatch[1].replaceAll(',', ''))
  } else if (/^Jump to present/i.test(ariaLabel)) {
    mode = 'jump'
    const unreadMatch = /(\d[\d,]*)\s+unread below/i.exec(ariaLabel)
    if (unreadMatch) ariaCount = Number(unreadMatch[1].replaceAll(',', ''))
  } else if (/Could not load/i.test(ariaLabel)) {
    mode = 'error'
  }

  const ticker = btn.querySelector('[data-slot="number-ticker"]') ?? btn.querySelector('number-flow-react')
  const numberFlowVisible = Boolean(ticker && isVisible(ticker))
  let renderedCount = null
  let shadowTextRaw = null
  let activeAnimations = 0
  let maxAnimationStartTime = null

  if (ticker) {
    let parts = ''
    let anims = []
    if (ticker.matches('[data-slot="number-ticker"]')) {
      parts = [...ticker.querySelectorAll('[data-ticker-part="active"]')]
        .map(node => node.textContent ?? '')
        .join('')
      if (typeof ticker.getAnimations === 'function') {
        anims = ticker.getAnimations({ subtree: true })
      }
    } else if (ticker.shadowRoot) {
      parts = [...ticker.shadowRoot.querySelectorAll(
        '.section:not([inert]) > .digit:not([inert]) > .digit__num:not([inert]), ' +
        '.section:not([inert]) > .symbol:not([inert]) > .symbol__value:not([inert])',
      )].map(node => node.textContent ?? '').join('')
      if (typeof ticker.shadowRoot.getAnimations === 'function') {
        anims = ticker.shadowRoot.getAnimations()
      }
    }
    shadowTextRaw = parts
    const normalized = parts.replaceAll(',', '').trim()
    if (/^\d+$/.test(normalized)) {
      renderedCount = Number(normalized)
    }
    const running = anims.filter(a => a.playState === 'running' || a.pending)
    activeAnimations = running.length
    for (const anim of anims) {
      if (typeof anim.startTime === 'number' && Number.isFinite(anim.startTime)) {
        if (maxAnimationStartTime === null || anim.startTime > maxAnimationStartTime) {
          maxAnimationStartTime = anim.startTime
        }
      }
    }
  }

  return {
    surfaceFound: true,
    visible: true,
    mode,
    ariaLabel,
    ariaCount: Number.isFinite(ariaCount) ? ariaCount : null,
    renderedCount: Number.isFinite(renderedCount) ? renderedCount : null,
    shadowTextRaw,
    numberFlowVisible,
    activeAnimations,
    maxAnimationStartTime,
  }
}

export function parseScrollControlAriaLabel(ariaLabel) {
  if (typeof ariaLabel !== 'string') return { mode: 'unknown', count: null }
  const scrollMatch = SCROLL_TO_BOTTOM_ARIA_RE.exec(ariaLabel)
  if (scrollMatch) {
    return { mode: 'scroll', count: Number(scrollMatch[1].replaceAll(',', '')) }
  }
  if (JUMP_TO_PRESENT_ARIA_RE.test(ariaLabel)) {
    const unreadMatch = /(\d[\d,]*)\s+unread below/i.exec(ariaLabel)
    return { mode: 'jump', count: unreadMatch ? Number(unreadMatch[1].replaceAll(',', '')) : null }
  }
  return { mode: 'unknown', count: null }
}

export async function installScrollBenchObserver(page) {
  await page.addInitScript(() => {
    const store = {
      loafs: [],
      rafActive: false,
      rafId: null,
      rafTimestamps: [],
      uxTracking: {
        channelId: null,
        scroller: null,
        observer: null,
        intersectionObserver: null,
        connectedMsgRows: new Set(),
        visibleMsgRows: new Set(),
        blankFrameCount: 0,
        observedIframeCount: 0,
        iframeDisconnectedCount: 0,
        iframeConnectedCount: 0,
      },
      tickerTracking: {
        channelId: null,
        element: null,
        prepared: false,
        animationsStartCount: 0,
        animationsFinishCount: 0,
        baselineMaxStartTime: null,
        waapiActiveSeen: false,
        maxStartTime: null,
      },
    }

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
        if (store.loafs.length > 500) store.loafs.splice(0, store.loafs.length - 500)
      }).observe({ type: 'long-animation-frame', buffered: false })
    } catch {}

    const readTickerAnimationStats = (ticker) => {
      let runningCount = 0
      let maxStartTime = null
      const anims = ticker?.matches?.('[data-slot="number-ticker"]')
        ? (typeof ticker.getAnimations === 'function' ? ticker.getAnimations({ subtree: true }) : [])
        : (ticker?.shadowRoot && typeof ticker.shadowRoot.getAnimations === 'function' ? ticker.shadowRoot.getAnimations() : [])
      for (const anim of anims) {
        if (anim.playState === 'running' || anim.pending) runningCount += 1
        if (typeof anim.startTime === 'number' && Number.isFinite(anim.startTime)) {
          if (maxStartTime === null || anim.startTime > maxStartTime) {
            maxStartTime = anim.startTime
          }
        }
      }
      return { runningCount, maxStartTime }
    }

    const onAnimationsStart = () => {
      store.tickerTracking.animationsStartCount += 1
      const stats = readTickerAnimationStats(store.tickerTracking.element)
      if (stats.runningCount > 0) {
        store.tickerTracking.waapiActiveSeen = true
      }
      if (
        stats.maxStartTime !== null
        && (store.tickerTracking.maxStartTime === null || stats.maxStartTime > store.tickerTracking.maxStartTime)
      ) {
        store.tickerTracking.maxStartTime = stats.maxStartTime
      }
    }
    const onAnimationsFinish = () => { store.tickerTracking.animationsFinishCount += 1 }

    const findNumberFlow = (channelId) => {
      const surfaces = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
        .filter(s => s.getAttribute('data-channel-id') === channelId && !s.closest('[data-testid="community-thread-split-panel"]'))
      const surface = surfaces[0]
      if (!surface) return null
      return (
        surface.querySelector('[data-testid="community-scroll-to-present"] [data-slot="number-ticker"]')
        ?? surface.querySelector('[data-testid="community-scroll-to-present"] number-flow-react')
      )
    }

    const detachTickerListener = () => {
      if (store.tickerTracking.element) {
        store.tickerTracking.element.removeEventListener('animationsstart', onAnimationsStart)
        store.tickerTracking.element.removeEventListener('animationsfinish', onAnimationsFinish)
        store.tickerTracking.element = null
      }
    }

    const bindTickerListenersOnce = (channelId) => {
      detachTickerListener()
      store.tickerTracking.channelId = channelId ?? null
      store.tickerTracking.animationsStartCount = 0
      store.tickerTracking.animationsFinishCount = 0
      store.tickerTracking.baselineMaxStartTime = null
      store.tickerTracking.waapiActiveSeen = false
      store.tickerTracking.maxStartTime = null
      if (!channelId) return null
      const nf = findNumberFlow(channelId)
      if (nf) {
        store.tickerTracking.element = nf
        nf.addEventListener('animationsstart', onAnimationsStart)
        nf.addEventListener('animationsfinish', onAnimationsFinish)
      }
      return nf
    }

    const finalizeTickerSnapshot = (channelId) => {
      const targetChannel = channelId ?? store.tickerTracking.channelId
      const nf = store.tickerTracking.element?.isConnected
        ? store.tickerTracking.element
        : (targetChannel ? findNumberFlow(targetChannel) : null)
      const stats = readTickerAnimationStats(nf)
      const bestMaxStartTime =
        stats.maxStartTime !== null
        && (store.tickerTracking.maxStartTime === null || stats.maxStartTime > store.tickerTracking.maxStartTime)
          ? stats.maxStartTime
          : store.tickerTracking.maxStartTime
      const startTimeAdvanced = bestMaxStartTime !== null && (
        store.tickerTracking.baselineMaxStartTime === null
        || bestMaxStartTime > store.tickerTracking.baselineMaxStartTime
      )
      const waapiActiveSeen = store.tickerTracking.waapiActiveSeen || stats.runningCount > 0 || startTimeAdvanced
      store.tickerTracking.waapiActiveSeen = waapiActiveSeen
      store.tickerTracking.maxStartTime = bestMaxStartTime
      const snapshot = {
        animationsStartCount: store.tickerTracking.animationsStartCount,
        animationsFinishCount: store.tickerTracking.animationsFinishCount,
        waapiActiveSeen,
        activeAnimationsAtStop: stats.runningCount,
        maxStartTime: bestMaxStartTime,
      }
      detachTickerListener()
      store.tickerTracking.prepared = false
      return snapshot
    }

    const findScroller = (channelId) => {
      if (!channelId) return null
      const surfaces = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
        .filter(s => s.getAttribute('data-channel-id') === channelId && !s.closest('[data-testid="community-thread-split-panel"]'))
      return surfaces[0]?.querySelector('[data-testid="community-message-scroller"]') ?? null
    }

    const collectElementsInSubtree = (node, selector) => {
      if (!(node instanceof Element)) return []
      const matched = []
      if (node.matches(selector)) matched.push(node)
      if (node.childElementCount > 0) {
        matched.push(...node.querySelectorAll(selector))
      }
      return matched
    }

    const stopUxObserver = () => {
      if (store.uxTracking.observer) {
        store.uxTracking.observer.disconnect()
        store.uxTracking.observer = null
      }
      if (store.uxTracking.intersectionObserver) {
        store.uxTracking.intersectionObserver.disconnect()
        store.uxTracking.intersectionObserver = null
      }
      store.uxTracking.scroller = null
      store.uxTracking.connectedMsgRows.clear()
      store.uxTracking.visibleMsgRows.clear()
    }

    const startUxObserver = (channelId, { preserveCounts = false } = {}) => {
      stopUxObserver()
      store.uxTracking.channelId = channelId ?? null
      if (!preserveCounts) {
        store.uxTracking.blankFrameCount = 0
        store.uxTracking.observedIframeCount = 0
        store.uxTracking.iframeDisconnectedCount = 0
        store.uxTracking.iframeConnectedCount = 0
      }
      const scroller = findScroller(channelId)
      if (!scroller) return
      store.uxTracking.scroller = scroller
      const liveIframes = scroller.querySelectorAll('iframe').length
      store.uxTracking.observedIframeCount = preserveCounts
        ? Math.max(store.uxTracking.observedIframeCount, liveIframes)
        : liveIframes

      const sRect = scroller.getBoundingClientRect()
      let io = null
      if (typeof IntersectionObserver === 'function') {
        io = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting && entry.intersectionRect.height > 0 && entry.intersectionRect.width > 0) {
              store.uxTracking.visibleMsgRows.add(entry.target)
            } else {
              store.uxTracking.visibleMsgRows.delete(entry.target)
            }
          }
        }, { root: scroller, threshold: 0 })
        store.uxTracking.intersectionObserver = io
      }

      for (const row of scroller.querySelectorAll('[data-msg-id]')) {
        store.uxTracking.connectedMsgRows.add(row)
        const rRect = row.getBoundingClientRect()
        if (rRect.height > 0 && rRect.bottom > sRect.top && rRect.top < sRect.bottom) {
          store.uxTracking.visibleMsgRows.add(row)
        }
        if (io) io.observe(row)
      }

      const mo = new MutationObserver((records) => {
        for (const rec of records) {
          for (const removed of rec.removedNodes) {
            for (const row of collectElementsInSubtree(removed, '[data-msg-id]')) {
              store.uxTracking.connectedMsgRows.delete(row)
              store.uxTracking.visibleMsgRows.delete(row)
              if (io) io.unobserve(row)
            }
            const removedIframes = collectElementsInSubtree(removed, 'iframe')
            if (removedIframes.length > 0) {
              store.uxTracking.iframeDisconnectedCount += removedIframes.length
            }
          }
          for (const added of rec.addedNodes) {
            for (const row of collectElementsInSubtree(added, '[data-msg-id]')) {
              store.uxTracking.connectedMsgRows.add(row)
              if (io) io.observe(row)
            }
            const addedIframes = collectElementsInSubtree(added, 'iframe')
            if (addedIframes.length > 0) {
              store.uxTracking.iframeConnectedCount += addedIframes.length
              store.uxTracking.observedIframeCount += addedIframes.length
            }
          }
        }
      })
      mo.observe(scroller, { childList: true, subtree: true })
      store.uxTracking.observer = mo
    }

    const rafTick = (ts) => {
      if (!store.rafActive) return
      store.rafTimestamps.push(ts)
      if (store.uxTracking.scroller) {
        if (!store.uxTracking.scroller.isConnected && store.uxTracking.channelId) {
          startUxObserver(store.uxTracking.channelId, { preserveCounts: true })
        }
        const activeCount = store.uxTracking.intersectionObserver
          ? store.uxTracking.visibleMsgRows.size
          : store.uxTracking.connectedMsgRows.size
        if (activeCount === 0) {
          store.uxTracking.blankFrameCount += 1
        }
      }
      store.rafId = requestAnimationFrame(rafTick)
    }

    window.__SCROLL_BENCH__ = {
      prepareTicker(channelId) {
        const nf = bindTickerListenersOnce(channelId)
        const stats = readTickerAnimationStats(nf)
        store.tickerTracking.baselineMaxStartTime = stats.maxStartTime
        store.tickerTracking.prepared = true
        startUxObserver(channelId)
        return { bound: Boolean(nf), baselineMaxStartTime: stats.maxStartTime }
      },
      startLeg(channelId) {
        const now = performance.now()
        store.loafs = store.loafs.filter(item => item.startTime >= now)
        store.rafTimestamps = []
        store.rafActive = true
        store.uxTracking.blankFrameCount = 0
        store.uxTracking.iframeDisconnectedCount = 0
        store.uxTracking.iframeConnectedCount = 0
        if (!store.tickerTracking.prepared && channelId) {
          bindTickerListenersOnce(channelId)
          startUxObserver(channelId)
        }
        store.rafId = requestAnimationFrame(rafTick)
        return now
      },
      stopLeg(startTs, options = {}) {
        store.rafActive = false
        if (store.rafId !== null) {
          cancelAnimationFrame(store.rafId)
          store.rafId = null
        }
        const blankFrameCount = store.uxTracking.blankFrameCount
        const observedIframeCount = store.uxTracking.observedIframeCount
        const iframeDisconnectedCount = store.uxTracking.iframeDisconnectedCount
        const iframeConnectedCount = store.uxTracking.iframeConnectedCount
        const iframeRemountCount = Math.min(iframeDisconnectedCount, iframeConnectedCount)
        stopUxObserver()
        const inspectWaapi = options?.inspectWaapi !== false
        const ticker = inspectWaapi
          ? finalizeTickerSnapshot(store.tickerTracking.channelId)
          : null
        return {
          now: performance.now(),
          frameTimestamps: store.rafTimestamps.slice(),
          loafs: store.loafs.filter(item => item.startTime >= startTs),
          ticker,
          blankFrameCount,
          observedIframeCount,
          iframeRemountCount,
          iframeDisconnectedCount,
          iframeConnectedCount,
        }
      },
      finalizeTicker(channelId) {
        return finalizeTickerSnapshot(channelId)
      },
      calibrateIdleRaf(frameCount = 26) {
        return new Promise((resolve) => {
          const times = []
          const step = (ts) => {
            times.push(ts)
            if (times.length >= frameCount) {
              const deltas = []
              for (let i = 1; i < times.length; i++) deltas.push(times[i] - times[i - 1])
              resolve(deltas)
              return
            }
            requestAnimationFrame(step)
          }
          requestAnimationFrame(step)
        })
      },
    }
  })
}

export async function samplePerfMetrics(cdp, page) {
  const [{ metrics }, domNodes] = await Promise.all([
    cdp.send('Performance.getMetrics'),
    page.evaluate(() => document.getElementsByTagName('*').length),
  ])
  return normalizeCdpPerfMetrics(metrics, domNodes)
}

export async function readScrollerGeometry(page, channelId) {
  return page.evaluate((cid) => {
    const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
      .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
    const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
    if (!scroller) return null
    const rect = scroller.getBoundingClientRect()
    const loadedMessageCount = scroller.querySelectorAll('[data-msg-id]').length
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    const distanceFromEnd = Math.max(0, maxScrollTop - scroller.scrollTop)
    return {
      scrollTop: Math.round(scroller.scrollTop),
      scrollHeight: Math.round(scroller.scrollHeight),
      clientHeight: Math.round(scroller.clientHeight),
      clientWidth: Math.round(scroller.clientWidth),
      maxScrollTop: Math.round(maxScrollTop),
      distanceFromEnd: Math.round(distanceFromEnd),
      loadedMessageCount,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    }
  }, channelId)
}

export async function findSafeWheelTargetPoint(page, channelId) {
  const result = await page.evaluate((cid) => {
    const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
      .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
    const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
    if (!scroller) return { ok: false, reason: 'scroller-not-found' }
    const rect = scroller.getBoundingClientRect()
    if (rect.width <= 40 || rect.height <= 40) return { ok: false, reason: 'scroller-too-small' }

    const hasScrollableDescendant = (hitEl) => {
      for (let node = hitEl; node && node !== scroller; node = node.parentElement) {
        if (!(node instanceof HTMLElement)) continue
        const style = getComputedStyle(node)
        const oy = style.overflowY
        if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && node.scrollHeight > node.clientHeight + 1) {
          return true
        }
      }
      return false
    }

    const candidates = [
      { x: Math.round(rect.left + 16), y: Math.round(rect.top + rect.height * 0.5) },
      { x: Math.round(rect.left + 24), y: Math.round(rect.top + rect.height * 0.35) },
      { x: Math.round(rect.right - 24), y: Math.round(rect.top + rect.height * 0.5) },
      { x: Math.round(rect.left + rect.width * 0.5), y: Math.round(rect.top + rect.height * 0.5) },
    ]
    for (const pt of candidates) {
      const hit = document.elementFromPoint(pt.x, pt.y)
      if (hit && scroller.contains(hit) && !hasScrollableDescendant(hit)) {
        return { ok: true, x: pt.x, y: pt.y, hitTag: hit.tagName.toLowerCase() }
      }
    }
    return { ok: false, reason: 'no-safe-wheel-point-without-scrollable-descendant' }
  }, channelId)

  if (!result.ok) {
    throw new Error(`Safe wheel target check failed (${result.reason})`)
  }
  return result
}

export async function waitConversationReady(page, { channelId, pathFragment, timeoutMs }) {
  await page.waitForFunction(
    ({ cid, expectedPath }) => {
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
      const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
        .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]') && isVisible(s))
      if (!surface || surface.getAttribute('aria-busy') === 'true') return false
      const scroller = surface.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller || !isVisible(scroller) || scroller.getAttribute('aria-busy') === 'true') return false
      const hasListSkeleton = [...scroller.querySelectorAll('[data-slot="skeleton"], [data-message-list-skeleton]')]
        .some(el => !el.closest('[data-msg-id]'))
      if (hasListSkeleton) return false
      const content = scroller.querySelector('[data-message-list-content]')
      if (!content || !isVisible(content)) return false
      if (content.getAttribute('data-initial-position-phase') !== 'revealed') return false
      if (content.getAttribute('data-read-position-ready') !== 'true') return false
      const rows = [...content.querySelectorAll('[data-msg-id]')]
      if (!rows.some(r => isVisible(r))) return false
      const composer = surface.querySelector('[data-testid="community-composer-input"] [contenteditable="true"]')
      return Boolean(composer && isVisible(composer))
    },
    { cid: channelId, expectedPath: pathFragment },
    { timeout: timeoutMs },
  )
}

export async function waitForNumberFlowSettled(page, channelId, timeoutMs = SCROLL_BENCH_DEFAULTS.tickerSettleTimeoutMs) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const state = await page.evaluate(readScrollControlStateInPage, { channelId })
    if (!state.visible || !state.numberFlowVisible || state.activeAnimations === 0) {
      return state
    }
    await sleep(30)
  }
  return page.evaluate(readScrollControlStateInPage, { channelId })
}

export async function verifyScrollBenchFixture({ baseUrl, viewerAccount, channelId = SCROLL_BENCH_CHANNEL_ID, serverId = SCROLL_BENCH_SERVER_ID, timeoutMs = 15000 }) {
  const res = await api(baseUrl, viewerAccount, `/api/community/channels/${encodeURIComponent(channelId)}`, {
    communityContractVersion: COMMUNITY_CONTRACT_VERSION,
    timeoutMs,
  })
  if (!res.ok || res.parseError || res.protocolError) {
    throw new Error(
      `Scroll-bench fixture channel (${channelId}) missing or inaccessible on ${baseUrl} (HTTP ${res.status}). ` +
      'Seed locally first: pnpm --filter @alook/benchmark exec tsx src/cli.mjs seed-scroll-bench --target <staging|local>',
    )
  }
  const channel = res.data?.channel ?? res.data
  if (channel?.serverId !== serverId || channel?.type !== 'text') {
    throw new Error(`Scroll-bench fixture channel mismatch (serverId=${channel?.serverId}, type=${channel?.type})`)
  }
  const messageCount = Number(channel?.messageCount ?? 0)
  const extraTailMessages = Math.max(0, messageCount - 400)
  const tailDriftWarning = extraTailMessages > SCROLL_BENCH_TAIL_DRIFT_WARN_THRESHOLD
    ? `Channel ${channelId} has ${extraTailMessages} extra tail messages beyond the 400 seeded rich rows; consider re-running seed-scroll-bench before the next campaign.`
    : null
  return { serverId, channelId, messageCount, extraTailMessages, tailDriftWarning }
}

export async function dispatchWheelTicks(page, {
  steps,
  deltaY,
  intervalMs,
  checkBounds = false,
  minScrollTop = null,
  maxScrollTop = null,
  channelId = null,
}) {
  let executed = 0
  const enforceBounds = checkBounds === true && (minScrollTop !== null || maxScrollTop !== null)
  for (let i = 0; i < steps; i++) {
    const tickStart = performance.now()
    if (enforceBounds) {
      const geo = await readScrollerGeometry(page, channelId)
      if (geo) {
        if (deltaY < 0 && minScrollTop !== null && geo.scrollTop <= minScrollTop) break
        if (deltaY > 0 && maxScrollTop !== null && geo.scrollTop >= maxScrollTop) break
      }
    }
    await page.mouse.wheel(0, deltaY)
    executed += 1
    const remaining = intervalMs - (performance.now() - tickStart)
    if (remaining > 1) await sleep(remaining)
  }
  return executed
}

export async function waitForReturnToPresentUnmounted(page, { channelId, timeoutMs }) {
  await page.evaluate(({ cid, timeout }) => new Promise((resolve, reject) => {
    const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
      .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
    if (!surface) {
      reject(new Error('Conversation surface missing during return-to-present'))
      return
    }
    const isPillGone = () => !surface.querySelector('[data-testid="community-scroll-to-present"]')
    if (isPillGone()) {
      requestAnimationFrame(() => resolve(true))
      return
    }
    let settled = false
    const finish = (ok, err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      mo.disconnect()
      if (ok) requestAnimationFrame(() => resolve(true))
      else reject(err)
    }
    const mo = new MutationObserver(() => {
      if (isPillGone()) finish(true)
    })
    mo.observe(surface, { childList: true, subtree: true })
    const timer = setTimeout(() => {
      finish(false, new Error(`Timed out after ${timeout}ms waiting for scroll-to-present button to unmount`))
    }, timeout)
  }), { cid: channelId, timeout: timeoutMs })
}

export async function emitMark(page, name) {
  await page.evaluate((markName) => {
    try { performance.mark(markName) } catch {}
  }, name)
}

export async function moveUntimedToFixedStartBand(page, { channelId, fixedStartTop, wheelPoint, timeoutMs }) {
  await page.mouse.move(wheelPoint.x, wheelPoint.y)
  const cur = await readScrollerGeometry(page, channelId)
  if (cur && cur.distanceFromEnd <= SCROLL_BENCH_DEFAULTS.tailAttachTolerancePx) {
    for (let i = 0; i < 4; i++) {
      await page.mouse.wheel(0, -180)
      await sleep(25)
    }
  }
  await page.evaluate(({ cid, targetTop }) => {
    const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
      .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
    const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
    if (scroller) {
      scroller.scrollTop = targetTop
    }
  }, { cid: channelId, targetTop: fixedStartTop })

  const deadline = performance.now() + Math.min(timeoutMs, 5000)
  while (performance.now() < deadline) {
    const state = await page.evaluate(readScrollControlStateInPage, { channelId })
    if (state.visible && state.mode === 'scroll' && state.numberFlowVisible && state.renderedCount !== null && state.renderedCount === state.ariaCount && state.renderedCount > 0) {
      break
    }
    await sleep(40)
  }
  await waitForNumberFlowSettled(page, channelId, SCROLL_BENCH_DEFAULTS.tickerSettleTimeoutMs)
  return {
    geo: await readScrollerGeometry(page, channelId),
    ticker: await page.evaluate(readScrollControlStateInPage, { channelId }),
  }
}

function isChannelMessagesGet(req, channelId) {
  if (req.method() !== 'GET') return false
  let parsed
  try {
    parsed = new URL(req.url())
  } catch {
    return false
  }
  const rawPath = `/api/community/channels/${channelId}/messages`
  const encodedPath = `/api/community/channels/${encodeURIComponent(channelId)}/messages`
  return parsed.pathname === rawPath || parsed.pathname === encodedPath
}

function hasOlderCursorParam(url) {
  try {
    const parsed = new URL(url)
    const cursor = parsed.searchParams.get('cursor')
    return typeof cursor === 'string' && cursor.length > 0
  } catch {
    return false
  }
}

export async function preloadRichWindowAndLocateAnchor(page, { channelId, preloadPages, wheelPoint, timeoutMs }) {
  const targetOlderPages = Math.max(0, preloadPages - 1)
  const inFlight = new Set()
  const statusByReq = new Map()
  let completedOlderPages = 0
  let startedOlderPages = 0

  const onRequest = (req) => {
    if (!isChannelMessagesGet(req, channelId)) return
    inFlight.add(req)
    if (hasOlderCursorParam(req.url())) {
      startedOlderPages += 1
    }
  }
  const onResponse = (res) => {
    const req = res.request()
    if (!isChannelMessagesGet(req, channelId)) return
    statusByReq.set(req, res.status())
  }
  const onRequestFinished = (req) => {
    if (!inFlight.has(req)) return
    inFlight.delete(req)
    const status = statusByReq.get(req) ?? 0
    statusByReq.delete(req)
    if (status >= 200 && status < 300 && hasOlderCursorParam(req.url())) {
      completedOlderPages += 1
    }
  }
  const onRequestFailed = (req) => {
    inFlight.delete(req)
    statusByReq.delete(req)
  }

  page.on('request', onRequest)
  page.on('response', onResponse)
  page.on('requestfinished', onRequestFinished)
  page.on('requestfailed', onRequestFailed)

  const drainInFlight = async (limitDeadline) => {
    while (inFlight.size > 0 && performance.now() < limitDeadline) {
      await sleep(40)
    }
  }

  try {
    await page.mouse.move(wheelPoint.x, wheelPoint.y)
    const overallBudgetMs = Math.max(timeoutMs, Math.min(120000, timeoutMs * Math.max(1, targetOlderPages)))
    const deadline = performance.now() + overallBudgetMs
    await drainInFlight(Math.min(deadline, performance.now() + timeoutMs))

    while (completedOlderPages < targetOlderPages && performance.now() < deadline) {
      const prevCompleted = completedOlderPages
      const prevStarted = startedOlderPages
      const prevGeo = await readScrollerGeometry(page, channelId)
      if (!prevGeo) throw new Error('Message scroller vanished during preload')

      await page.evaluate((cid) => {
        const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
          .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
        const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
        if (!scroller) return
        if (scroller.scrollTop <= 200) {
          scroller.scrollTop = Math.min(scroller.scrollHeight, 360)
        }
        scroller.scrollTop = 0
      }, channelId)

      const pageDeadline = Math.min(deadline, performance.now() + timeoutMs)
      let lastNudgeAt = performance.now()
      while (completedOlderPages === prevCompleted && performance.now() < pageDeadline) {
        if (
          performance.now() - lastNudgeAt >= 600
          && startedOlderPages === prevStarted
          && inFlight.size === 0
        ) {
          await page.mouse.wheel(0, -400)
          lastNudgeAt = performance.now()
        }
        await sleep(40)
      }
      if (completedOlderPages === prevCompleted) {
        throw new Error(
          `Preload timed out waiting for older-page HTTP response (${completedOlderPages}/${targetOlderPages} completed)`,
        )
      }

      await drainInFlight(pageDeadline)

      const growthDeadline = Math.min(pageDeadline, performance.now() + Math.min(timeoutMs, 5000))
      let afterGeo = await readScrollerGeometry(page, channelId)
      while (
        afterGeo
        && afterGeo.scrollHeight <= prevGeo.scrollHeight + 50
        && performance.now() < growthDeadline
      ) {
        await sleep(40)
        afterGeo = await readScrollerGeometry(page, channelId)
      }
      if (!afterGeo) throw new Error('Message scroller vanished after older-page preload response')
      if (afterGeo.scrollHeight <= prevGeo.scrollHeight + 50) {
        throw new Error(
          `Preload older-page response #${completedOlderPages} did not grow scrollHeight ` +
          `(before=${prevGeo.scrollHeight}, after=${afterGeo.scrollHeight})`,
        )
      }
    }

    if (completedOlderPages < targetOlderPages) {
      throw new Error(`Preload completed ${completedOlderPages}/${targetOlderPages} older-page HTTP responses`)
    }

    // Drain any in-flight /messages requests before returning to bottom.
    const returnDeadline = Math.min(deadline, performance.now() + timeoutMs)
    await drainInFlight(returnDeadline)

    // Scroll back to bottom and confirm zero in-flight /messages requests and hidden scroll-to-present pill.
    let returnedToBottom = false
    while (performance.now() < returnDeadline) {
      await page.evaluate((cid) => {
        const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
          .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
        const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
        if (scroller) scroller.scrollTop = scroller.scrollHeight
      }, channelId)
      await sleep(50)
      const [curGeo, pillState] = await Promise.all([
        readScrollerGeometry(page, channelId),
        page.evaluate(readScrollControlStateInPage, { channelId }),
      ])
      if (
        inFlight.size === 0
        && curGeo
        && curGeo.distanceFromEnd <= SCROLL_BENCH_DEFAULTS.tailAttachTolerancePx
        && !pillState.visible
      ) {
        returnedToBottom = true
        break
      }
    }
    if (!returnedToBottom) {
      throw new Error(
        `Preload return-to-bottom did not settle with hidden scroll-to-present pill and zero in-flight /messages requests (inFlight=${inFlight.size})`,
      )
    }

    const geo = await readScrollerGeometry(page, channelId)
    if (!geo) throw new Error('Message scroller unavailable after preload')

    const seededAnchorTop = await page.evaluate(({ cid, anchorMsgId }) => {
      const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
        .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
      const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller) return null
      const row = scroller.querySelector(`[data-msg-id="${anchorMsgId}"]`)
      if (!row) return null
      const scrollerRect = scroller.getBoundingClientRect()
      const rowRect = row.getBoundingClientRect()
      return Math.round(scroller.scrollTop + (rowRect.top - scrollerRect.top))
    }, { cid: channelId, anchorMsgId: `${SCROLL_BENCH_MESSAGE_ID_PREFIX}0400` })

    const prefetchLookaheadPx = Math.ceil(geo.clientHeight * SCROLL_BENCH_DEFAULTS.prefetchViewportMultiplier)
    const minSafeScrollTop = prefetchLookaheadPx + SCROLL_BENCH_DEFAULTS.safeTopMarginPx
    const maxSafeScrollTop = Math.max(0, geo.maxScrollTop - SCROLL_BENCH_DEFAULTS.safeBottomMarginPx)
    const rawAnchorStart = seededAnchorTop !== null
      ? Math.max(0, seededAnchorTop - geo.clientHeight - 200)
      : maxSafeScrollTop
    const fixedStartTop = Math.min(maxSafeScrollTop, Math.max(minSafeScrollTop, rawAnchorStart))

    return {
      scrollHeight: geo.scrollHeight,
      clientHeight: geo.clientHeight,
      maxScrollTop: geo.maxScrollTop,
      loadedMessageCount: geo.loadedMessageCount,
      preloadedOlderPages: completedOlderPages,
      prefetchLookaheadPx,
      minSafeScrollTop,
      maxSafeScrollTop,
      seededAnchorTop,
      fixedStartTop,
    }
  } finally {
    page.off('request', onRequest)
    page.off('response', onResponse)
    page.off('requestfinished', onRequestFinished)
    page.off('requestfailed', onRequestFailed)
  }
}

export function assertVisibleScrollTicker(state, contextLabel) {
  if (!state?.visible) {
    throw new Error(`${contextLabel}: [data-testid="community-scroll-to-present"] is not visible`)
  }
  if (state.mode !== 'scroll') {
    throw new Error(`${contextLabel}: expected scroll-to-present mode="scroll", got mode="${state.mode}" (aria-label="${state.ariaLabel}")`)
  }
  if (!state.numberFlowVisible) {
    throw new Error(`${contextLabel}: number ticker is not visible inside scroll-to-present button`)
  }
  if (state.ariaCount === null || state.renderedCount === null || state.renderedCount !== state.ariaCount) {
    throw new Error(
      `${contextLabel}: visible ticker count (${state.renderedCount}, raw="${state.shadowTextRaw}") ` +
      `does not match aria-label count (${state.ariaCount})`,
    )
  }
}
