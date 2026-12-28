import {
  analyzeInboxToggleFloor,
  INBOX_ERROR_SELECTOR,
  INBOX_SKELETON_SELECTOR,
  startDomSelectorObserver,
  stopDomSelectorObserver,
} from './journey-floor-analyzers.mjs'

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
      try {
        await inboxBtn.click()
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
      try {
        await inboxBtn.click()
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
