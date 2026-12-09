import { chromium } from 'playwright'
import { setTimeout as sleep } from 'node:timers/promises'
import { messageEvents } from '../client.mjs'
import { syncPageClock } from '../browser-probe.mjs'

export const DEFAULT_BROWSER_SELECTORS = {
  pathTemplate: '/c/channels/{serverId}/{channelId}',
  composerSelector: '[data-testid="community-composer-input"] [contenteditable="true"]',
  scrollToPresentSelector: '[data-testid="community-scroll-to-present"]',
  messageSelector: '[data-msg-id]',
  idAttribute: 'data-msg-id',
  optimisticPrefix: 'temp_',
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

function installContinuousLoadProbe({ markerPrefix, messageSelector, idAttribute, optimisticPrefix }) {
  const seen = new Map()
  const queue = []
  const escaped = markerPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matcher = new RegExp(`${escaped}(\\d+):`)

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
    stop() {
      observer.disconnect()
      removeEventListener('scroll', scan, true)
    },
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
      async close() {},
    }
  }

  const mergedSelectors = { ...DEFAULT_BROWSER_SELECTORS, ...selectors }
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
        })

        const clock = await syncPageClock(page)
        probes.push({ context, page, state, clock })
      } catch {
        failedCount++
        await context.close().catch(() => {})
      }
    }
  } catch (error) {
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
    async close() {
      for (const item of probes) {
        await item.page.evaluate(() => window.__LOADTEST_PROBE__?.stop()).catch(() => {})
        await item.context.close().catch(() => {})
      }
      await browser.close().catch(() => {})
    },
  }
}
