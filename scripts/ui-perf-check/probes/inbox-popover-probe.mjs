import { INBOX_COLD_OPEN_FLOOR_BUDGET, INBOX_TOGGLE_FLOOR_BUDGET } from '../config.mjs'
import {
  analyzeInboxToggleFloor,
  INBOX_ERROR_SELECTOR,
  INBOX_SKELETON_SELECTOR,
  startDomSelectorObserver,
  stopDomSelectorObserver,
} from './journey-floor-analyzers.mjs'

async function triggerInboxAndMeasureWallClock(page, inboxBtn) {
  if (typeof page.evaluate !== 'function') {
    await inboxBtn.click()
    return { firstVisibleMotionMs: null, messagesPaintedMs: null }
  }
  try {
    const wallClock = await page.evaluate(() => {
      return new Promise((resolve) => {
        const trigger = document.querySelector('[data-testid="community-inbox-trigger"]')
        if (!trigger || typeof trigger.dispatchEvent !== 'function') {
          resolve({ firstVisibleMotionMs: null, messagesPaintedMs: null })
          return
        }
        const startMs = performance.now()
        let firstVisibleMotionMs = null
        let messagesPaintedMs = null
        let messagesDomSeenFrame = false
        let settled = false
        const deadlineMs = startMs + 4000

        const finish = () => {
          if (settled) return
          settled = true
          resolve({ firstVisibleMotionMs, messagesPaintedMs })
        }

        const sample = () => {
          if (settled) return
          const now = performance.now()
          const elapsed = Math.max(0, now - startMs)
          const card = document.querySelector('[data-alook-userbar-card]')
          const positioner = card?.closest('[data-slot="popover-positioner"]')
          const positionerVisible = !positioner || positioner.style.opacity !== '0'
          if (firstVisibleMotionMs === null && card && positionerVisible) {
            const anims = typeof card.getAnimations === 'function' ? card.getAnimations() : []
            if (anims.length > 0 || Boolean(positioner?.hasAttribute('data-open'))) {
              firstVisibleMotionMs = elapsed
            }
          }
          if (messagesPaintedMs === null) {
            const hasMessages = Boolean(
              document.querySelector('[data-slot="inbox-card-messages"] [data-inbox-message-key]'),
            )
            const hasEmptyOrTodo = Boolean(
              document.querySelector('[data-testid="community-inbox-tab-list"]')
              && !document.querySelector('[role="dialog"][aria-label="Inbox"] [data-slot="skeleton"]')
              && (
                document.querySelector('[data-slot="decision-card"]')
                || document.querySelector('[data-slot="inbox-empty-card"]')
              ),
            )
            if (hasMessages || hasEmptyOrTodo) {
              if (messagesDomSeenFrame) {
                messagesPaintedMs = elapsed
              } else {
                messagesDomSeenFrame = true
              }
            }
          }
          if ((firstVisibleMotionMs !== null && messagesPaintedMs !== null) || now >= deadlineMs) {
            finish()
            return
          }
          requestAnimationFrame(sample)
        }

        trigger.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerType: 'mouse',
        }))
        requestAnimationFrame(sample)
        window.setTimeout(() => {
          trigger.dispatchEvent(new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 0,
            pointerType: 'mouse',
          }))
          trigger.dispatchEvent(new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            button: 0,
            detail: 1,
          }))
        }, 12)
      })
    })
    return {
      firstVisibleMotionMs: wallClock?.firstVisibleMotionMs ?? null,
      messagesPaintedMs: wallClock?.messagesPaintedMs ?? null,
    }
  } catch {
    return { firstVisibleMotionMs: null, messagesPaintedMs: null }
  }
}

export async function runInboxPopoverProbes({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  withCdpTraceFn,
  settleFramesFn,
}) {
  const inboxBtn = page.locator('[data-testid="community-inbox-trigger"]').first()
  if (!(await inboxBtn.count())) return

  coveredSurfaces.add('inbox_popover')
  const tabList = page.locator('[data-testid="community-inbox-tab-list"]')
  const ensureInboxClosed = async () => {
    if (await tabList.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await tabList.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  const { result: coldResult, analysis: coldAnalysis } = await withCdpTraceFn(
    cdp,
    page,
    'popover_inbox_cold_open',
    async () => {
      let warmInboxInFlight = 0
      let resolveWarmInboxIdle = null
      const isWarmInboxReq = req => {
        if (req.method() !== 'GET') return false
        try {
          const { pathname } = new URL(req.url())
          return (
            pathname === '/api/community/users/me/attention'
            || /^\/api\/community\/channels\/[^/]+\/messages$/.test(pathname)
          )
        } catch { return false }
      }
      const onWarmInboxReq = req => {
        if (isWarmInboxReq(req)) warmInboxInFlight += 1
      }
      const onWarmInboxDone = req => {
        if (!isWarmInboxReq(req)) return
        warmInboxInFlight = Math.max(0, warmInboxInFlight - 1)
        if (warmInboxInFlight === 0 && resolveWarmInboxIdle) resolveWarmInboxIdle()
      }
      await startDomSelectorObserver(page, 'inbox-cold-error', INBOX_ERROR_SELECTOR)
      page.on('request', onWarmInboxReq)
      page.on('requestfinished', onWarmInboxDone)
      page.on('requestfailed', onWarmInboxDone)
      let coldLoadErrorCount = 0
      let wallClock = { firstVisibleMotionMs: null, messagesPaintedMs: null }
      try {
        // First un-opened Inbox open (precedes inbox_channel_jump, no hover prefetch;
        // boot chunk idle warmup may have run during earlier boot probes).
        wallClock = await triggerInboxAndMeasureWallClock(page, inboxBtn)
        await tabList.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        await settleFramesFn(page, 2)
        await page.locator(INBOX_SKELETON_SELECTOR).first()
          .waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
        if (warmInboxInFlight > 0) {
          await Promise.race([
            new Promise(r => { resolveWarmInboxIdle = r }),
            page.waitForTimeout(5000),
          ])
        }
        await page.locator(INBOX_SKELETON_SELECTOR).first()
          .waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
        await settleFramesFn(page, 2)
      } finally {
        page.off('request', onWarmInboxReq)
        page.off('requestfinished', onWarmInboxDone)
        page.off('requestfailed', onWarmInboxDone)
        coldLoadErrorCount = await stopDomSelectorObserver(page, 'inbox-cold-error')
      }
      return analyzeInboxToggleFloor({
        scenario: 'popover_inbox_cold_open',
        loadErrorCount: coldLoadErrorCount,
        skeletonCount: 0,
        attentionRequests: [],
        messageRequests: [],
        firstVisibleMotionMs: wallClock.firstVisibleMotionMs,
        messagesPaintedMs: wallClock.messagesPaintedMs,
        requireWallClock: true,
        budget: INBOX_COLD_OPEN_FLOOR_BUDGET,
      })
    },
    { confirmTimingBreach: false, beforeRetry: ensureInboxClosed },
  )
  if (coldResult && typeof coldResult === 'object' && Array.isArray(coldResult.hazards)) {
    coldAnalysis.inboxFloor = coldResult
    coldAnalysis.hazards.push(...coldResult.hazards)
  }
  scenarioTraces.push(coldAnalysis)
  await ensureInboxClosed()

  const attemptInboxFloors = []
  const { result: inboxResult, analysis } = await withCdpTraceFn(
    cdp,
    page,
    'popover_inbox_toggle',
    async () => {
      const attentionRequests = []
      const messageRequests = []
      const onInboxReq = req => {
        if (req.method() !== 'GET') return
        try {
          const parsed = new URL(req.url())
          if (parsed.pathname === '/api/community/users/me/attention') {
            attentionRequests.push(`${parsed.pathname}${parsed.search}`)
          } else if (/^\/api\/community\/channels\/[^/]+\/messages$/.test(parsed.pathname)) {
            messageRequests.push(`${parsed.pathname}${parsed.search}`)
          }
        } catch {}
      }
      await startDomSelectorObserver(page, 'inbox-error', INBOX_ERROR_SELECTOR)
      await startDomSelectorObserver(page, 'inbox-skeleton', INBOX_SKELETON_SELECTOR)
      page.on('request', onInboxReq)
      let loadErrorCount = 0
      let skeletonCount = 0
      let wallClock = { firstVisibleMotionMs: null, messagesPaintedMs: null }
      try {
        wallClock = await triggerInboxAndMeasureWallClock(page, inboxBtn)
        await tabList.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        await settleFramesFn(page, 2)
        await page.keyboard.press('Escape')
        await tabList.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      } finally {
        page.off('request', onInboxReq)
        loadErrorCount = await stopDomSelectorObserver(page, 'inbox-error')
        skeletonCount = await stopDomSelectorObserver(page, 'inbox-skeleton')
      }
      const inboxFloor = analyzeInboxToggleFloor({
        scenario: 'popover_inbox_toggle',
        loadErrorCount,
        skeletonCount,
        attentionRequests,
        messageRequests,
        firstVisibleMotionMs: wallClock.firstVisibleMotionMs,
        messagesPaintedMs: wallClock.messagesPaintedMs,
        requireWallClock: true,
        budget: INBOX_TOGGLE_FLOOR_BUDGET,
      })
      attemptInboxFloors.push(inboxFloor)
      return inboxFloor
    },
    { beforeRetry: ensureInboxClosed },
  )
  const selectedInboxFloor =
    inboxResult && typeof inboxResult === 'object' && Array.isArray(inboxResult.hazards)
      ? inboxResult
      : (attemptInboxFloors.at(-1) ?? null)
  if (selectedInboxFloor) {
    analysis.inboxFloor = selectedInboxFloor
    analysis.hazards.push(...selectedInboxFloor.hazards)
  }
  scenarioTraces.push(analysis)
}
