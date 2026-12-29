import {
  INBOX_COLD_OPEN_FLOOR_BUDGET,
  INBOX_TOGGLE_FLOOR_BUDGET,
  MOBILE_INBOX_DRAWER_FLOOR_BUDGET,
} from '../config.mjs'
import {
  analyzeInboxToggleFloor,
  INBOX_ERROR_SELECTOR,
  INBOX_SKELETON_SELECTOR,
  startDomSelectorObserver,
  stopDomSelectorObserver,
} from './journey-floor-analyzers.mjs'

function classifyInboxRequest(req) {
  if (req.method() !== 'GET') return null
  try {
    const parsed = new URL(req.url())
    if (parsed.pathname === '/api/community/users/me/attention') {
      return { kind: 'attention', path: `${parsed.pathname}${parsed.search}` }
    }
    if (/^\/api\/community\/channels\/[^/]+\/messages$/.test(parsed.pathname)) {
      return { kind: 'messages', path: `${parsed.pathname}${parsed.search}` }
    }
  } catch {}
  return null
}

export async function triggerInboxAndMeasureWallClock(page, inboxBtn, { mode = 'desktop' } = {}) {
  if (typeof page.evaluate !== 'function') {
    await inboxBtn.click()
    return { firstVisibleMotionMs: null, messagesPaintedMs: null }
  }
  try {
    const wallClock = await page.evaluate(({ surfaceMode }) => {
      return new Promise((resolve) => {
        const triggers = Array.from(document.querySelectorAll('[data-testid="community-inbox-trigger"]'))
        const trigger = triggers.find((el) => {
          const rect = el.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0
        }) ?? triggers[0]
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
          if (firstVisibleMotionMs === null) {
            if (surfaceMode === 'mobile') {
              const drawer = document.querySelector('[data-slot="user-bar-swipe"][data-inbox="true"]')
              if (drawer && !drawer.hasAttribute('inert')) {
                const anims = typeof drawer.getAnimations === 'function' ? drawer.getAnimations() : []
                if (anims.length > 0 || drawer.hasAttribute('data-open')) {
                  firstVisibleMotionMs = elapsed
                }
              }
            } else {
              const card = document.querySelector('[data-alook-userbar-card]')
              const positioner = card?.closest('[data-slot="popover-positioner"]')
              const positionerVisible = !positioner || positioner.style.opacity !== '0'
              if (card && positionerVisible) {
                const anims = typeof card.getAnimations === 'function' ? card.getAnimations() : []
                if (anims.length > 0 || Boolean(positioner?.hasAttribute('data-open'))) {
                  firstVisibleMotionMs = elapsed
                }
              }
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
          pointerType: surfaceMode === 'mobile' ? 'touch' : 'mouse',
        }))
        requestAnimationFrame(sample)
        window.setTimeout(() => {
          trigger.dispatchEvent(new PointerEvent('pointerup', {
            bubbles: true,
            cancelable: true,
            button: 0,
            buttons: 0,
            pointerType: surfaceMode === 'mobile' ? 'touch' : 'mouse',
          }))
          trigger.dispatchEvent(new MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            button: 0,
            detail: 1,
          }))
        }, 12)
      })
    }, { surfaceMode: mode })
    return {
      firstVisibleMotionMs: wallClock?.firstVisibleMotionMs ?? null,
      messagesPaintedMs: wallClock?.messagesPaintedMs ?? null,
    }
  } catch {
    return { firstVisibleMotionMs: null, messagesPaintedMs: null }
  }
}

async function observeInboxOpenAttempt(page, keyPrefix, runFn, { trackInFlight = false } = {}) {
  const canObserve = typeof page.evaluate === 'function'
  const canListen = typeof page.on === 'function' && typeof page.off === 'function'
  const attentionRequests = []
  const messageRequests = []
  let inFlight = 0
  let resolveIdle = null
  const onReq = req => {
    const matched = classifyInboxRequest(req)
    if (!matched) return
    if (trackInFlight) inFlight += 1
    if (matched.kind === 'attention') attentionRequests.push(matched.path)
    else if (matched.kind === 'messages') messageRequests.push(matched.path)
  }
  const onDone = req => {
    if (!classifyInboxRequest(req)) return
    inFlight = Math.max(0, inFlight - 1)
    if (inFlight === 0 && resolveIdle) resolveIdle()
  }
  const waitForIdle = async (timeoutMs = 5000) => {
    if (inFlight <= 0) return
    await Promise.race([
      new Promise(r => { resolveIdle = r }),
      page.waitForTimeout(timeoutMs),
    ])
  }
  if (canObserve) {
    await startDomSelectorObserver(page, `${keyPrefix}-error`, INBOX_ERROR_SELECTOR)
    await startDomSelectorObserver(page, `${keyPrefix}-skeleton`, INBOX_SKELETON_SELECTOR)
  }
  if (canListen) {
    page.on('request', onReq)
    if (trackInFlight) {
      page.on('requestfinished', onDone)
      page.on('requestfailed', onDone)
    }
  }
  let loadErrorCount = 0
  let skeletonCount = 0
  let wallClock = { firstVisibleMotionMs: null, messagesPaintedMs: null }
  try {
    wallClock = await runFn({ waitForIdle })
  } finally {
    if (canListen) {
      page.off('request', onReq)
      if (trackInFlight) {
        page.off('requestfinished', onDone)
        page.off('requestfailed', onDone)
      }
    }
    if (canObserve) {
      loadErrorCount = await stopDomSelectorObserver(page, `${keyPrefix}-error`)
      skeletonCount = await stopDomSelectorObserver(page, `${keyPrefix}-skeleton`)
    }
  }
  return { canObserve, loadErrorCount, skeletonCount, attentionRequests, messageRequests, wallClock }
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
  if ((await inboxBtn.count()) === 0) {
    throw new Error(
      'Expected [data-testid="community-inbox-trigger"] for inbox_popover probe (fail-closed)',
    )
  }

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
      const obs = await observeInboxOpenAttempt(
        page,
        'inbox-cold',
        async ({ waitForIdle }) => {
          const wallClock = await triggerInboxAndMeasureWallClock(page, inboxBtn)
          await tabList.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
          await settleFramesFn(page, 2)
          await page.locator(INBOX_SKELETON_SELECTOR).first()
            .waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
          await waitForIdle(5000)
          await page.locator(INBOX_SKELETON_SELECTOR).first()
            .waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
          await settleFramesFn(page, 2)
          return wallClock
        },
        { trackInFlight: true },
      )
      return analyzeInboxToggleFloor({
        scenario: 'popover_inbox_cold_open',
        loadErrorCount: obs.loadErrorCount,
        skeletonCount: obs.skeletonCount,
        attentionRequests: obs.attentionRequests,
        messageRequests: obs.messageRequests,
        firstVisibleMotionMs: obs.wallClock.firstVisibleMotionMs,
        messagesPaintedMs: obs.wallClock.messagesPaintedMs,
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
      const obs = await observeInboxOpenAttempt(page, 'inbox', async () => {
        const wallClock = await triggerInboxAndMeasureWallClock(page, inboxBtn)
        await tabList.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
        await settleFramesFn(page, 2)
        await page.keyboard.press('Escape')
        await tabList.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
        return wallClock
      })
      const inboxFloor = analyzeInboxToggleFloor({
        scenario: 'popover_inbox_toggle',
        loadErrorCount: obs.loadErrorCount,
        skeletonCount: obs.skeletonCount,
        attentionRequests: obs.attentionRequests,
        messageRequests: obs.messageRequests,
        firstVisibleMotionMs: obs.wallClock.firstVisibleMotionMs,
        messagesPaintedMs: obs.wallClock.messagesPaintedMs,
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

export async function runMobileInboxDrawerProbe({
  page,
  cdp,
  scenarioTraces,
  withCdpTraceFn,
  settleFramesFn,
}) {
  const mobileInboxBtn = page.locator('[data-testid="community-inbox-trigger"]:visible').first()
  if ((await mobileInboxBtn.count()) === 0) {
    throw new Error(
      'Expected [data-testid="community-inbox-trigger"]:visible for mobile_inbox_drawer_open probe (fail-closed)',
    )
  }

  const mobileTabList = page.locator('[data-testid="community-inbox-tab-list"]')
  const ensureMobileInboxClosed = async () => {
    if (await mobileTabList.isVisible?.().catch(() => false)) {
      await page.keyboard?.press('Escape')
      await mobileTabList.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  const { result: drawerFloor, analysis: drawerAnalysis } = await withCdpTraceFn(
    cdp,
    page,
    'mobile_inbox_drawer_open',
    async () => {
      const obs = await observeInboxOpenAttempt(page, 'mobile-inbox', async () => {
        const wallClock = await triggerInboxAndMeasureWallClock(page, mobileInboxBtn, { mode: 'mobile' })
        await mobileTabList.waitFor({ state: 'visible', timeout: 8000 })
        await settleFramesFn(page, 2)
        await page.keyboard?.press('Escape')
        await mobileTabList.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
        await settleFramesFn(page, 2)
        return wallClock
      })
      return analyzeInboxToggleFloor({
        scenario: 'mobile_inbox_drawer_open',
        loadErrorCount: obs.loadErrorCount,
        skeletonCount: obs.skeletonCount,
        attentionRequests: obs.attentionRequests,
        messageRequests: obs.messageRequests,
        firstVisibleMotionMs: obs.wallClock.firstVisibleMotionMs,
        messagesPaintedMs: obs.wallClock.messagesPaintedMs,
        requireWallClock: obs.canObserve,
        budget: MOBILE_INBOX_DRAWER_FLOOR_BUDGET,
      })
    },
    { beforeRetry: ensureMobileInboxClosed },
  )
  if (drawerFloor && typeof drawerFloor === 'object' && Array.isArray(drawerFloor.hazards)) {
    drawerAnalysis.inboxFloor = drawerFloor
    drawerAnalysis.hazards.push(...drawerFloor.hazards)
  }
  scenarioTraces.push(drawerAnalysis)
  await ensureMobileInboxClosed()
}
