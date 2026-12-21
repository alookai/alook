import { settleFrames } from '../lib.mjs'
import { waitForPainted, withAlookCdpTrace } from './shell-and-channel-probes.mjs'
import {
  analyzeInboxJumpFloor,
  analyzeThreadOpenFloor,
  INBOX_BACKDROP_SELECTOR,
  INBOX_SKELETON_SELECTOR,
  startDomSelectorObserver,
  stopDomSelectorObserver,
  UNKNOWN_SUBTYPE_SKELETON_SELECTOR,
  WARM_SWITCH_SKELETON_SELECTOR,
} from './journey-floor-analyzers.mjs'

export async function runThreadFirstOpenAndCreateProbe({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
}) {
  const triggerSel = dataset.serverA.threadAnchorMsgId
    ? `[data-testid="community-thread-indicator-${dataset.serverA.threadAnchorMsgId}"]`
    : null
  const panelSel = '[data-testid="community-thread-split-panel"]'
  const closeSel = `${panelSel} button[aria-label="Back"]`
  if (!triggerSel || !(await page.locator(triggerSel).count())) return

  coveredSurfaces.add('thread_split_panel')
  const ensureClosed = async () => {
    const panel = page.locator(panelSel)
    if (await panel.isVisible().catch(() => false)) {
      await page.locator(closeSel).click().catch(() => {})
      await panel.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {})
      await settleFrames(page, 2)
    }
  }

  let threadFloor = null
  const { analysis } = await withAlookCdpTrace(
    cdp,
    page,
    'thread_first_open_and_create',
    async ({ sampleDomNodes }) => {
      const openerRequests = []
      const createdThreadMessageRequests = []
      let createdThreadId = null
      const onRequest = req => {
        if (req.method() !== 'GET') return
        try {
          const parsed = new URL(req.url())
          if (
            dataset.serverA.threadAnchorMsgId
            && parsed.pathname === `/api/community/messages/${dataset.serverA.threadAnchorMsgId}`
          ) {
            openerRequests.push(parsed.pathname)
          }
          if (createdThreadId && parsed.pathname === `/api/community/channels/${createdThreadId}/messages`) {
            createdThreadMessageRequests.push(`${parsed.pathname}${parsed.search}`)
          }
        } catch {}
      }
      const onResponse = async res => {
        if (res.request().method() !== 'POST') return
        try {
          const parsed = new URL(res.url())
          if (parsed.pathname === '/api/community/channels' && res.ok()) {
            const body = await res.json().catch(() => null)
            if (body?.type === 'thread' && typeof body?.id === 'string') {
              createdThreadId = body.id
            }
          }
        } catch {}
      }
      await startDomSelectorObserver(page, 'thread-open:unknown', UNKNOWN_SUBTYPE_SKELETON_SELECTOR)
      page.on('request', onRequest)
      page.on('response', onResponse)
      let unknownSkeletonCount = 0
      try {
        // Cold first-visit hover + click on existing thread pill
        await page.locator(triggerSel).hover()
        await page.waitForTimeout(160)
        await page.locator(triggerSel).click()
        await page.locator(panelSel).waitFor({ state: 'visible', timeout: 10000 })
        await page.locator(`${panelSel} [data-msg-id]`).first().waitFor({ state: 'visible', timeout: 10000 })
        await settleFrames(page, 2)
        await sampleDomNodes()
      } finally {
        page.off('request', onRequest)
        page.off('response', onResponse)
        unknownSkeletonCount = await stopDomSelectorObserver(page, 'thread-open:unknown')
      }
      threadFloor = analyzeThreadOpenFloor({
        scenario: 'thread_first_open_and_create',
        unknownSkeletonCount,
        newThreadMessageRequests: createdThreadMessageRequests,
        redundantOpenerRequests: openerRequests,
      })
    },
    { beforeRetry: ensureClosed },
  )
  await ensureClosed()
  if (threadFloor) {
    analysis.threadOpenFloor = threadFloor
    analysis.hazards.push(...threadFloor.hazards)
  }
  scenarioTraces.push(analysis)
}

export async function runInboxChannelJumpProbe({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
}) {
  const inboxBtn = page.locator('[data-testid="community-inbox-trigger"]').first()
  if (!(await inboxBtn.count())) return

  const tabList = page.locator('[data-testid="community-inbox-tab-list"]')
  const ensureClosed = async () => {
    if (await tabList.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await tabList.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFrames(page, 2)
    }
  }

  const waitForDeckSettled = async () => {
    await page.waitForFunction(() => {
      const vp = document.querySelector('[data-deck-phase]')
      if (!vp) return true
      return vp.getAttribute('data-deck-phase') === 'idle'
        && !vp.hasAttribute('data-deck-commit')
        && !vp.hasAttribute('data-deck-entering')
    }, { timeout: 5000 }).catch(() => {})
    await settleFrames(page, 2)
  }

  await inboxBtn.click()
  await tabList.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
  await page.locator(INBOX_SKELETON_SELECTOR).first().waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
  await waitForDeckSettled()

  const preferredSel = dataset.serverA.betaCh
    ? `[data-deck-active="true"] [data-testid="community-inbox-unread-channel-${dataset.serverA.betaCh}"]`
    : null
  const fallbackSel = '[data-deck-active="true"] [data-testid^="community-inbox-unread-channel-"]'
  const nextDot = page.locator('[data-testid="community-inbox-deck-dots"] button[aria-current="true"] + button').first()
  const firstDot = page.locator('[data-testid="community-inbox-deck-dots"] button').first()
  const stepToMatch = async (sel) => {
    const loc = page.locator(sel).first()
    if (await loc.count()) return loc
    for (let step = 0; step < 24; step++) {
      if (!(await nextDot.count())) break
      await nextDot.click()
      await waitForDeckSettled()
      if (await loc.count()) return loc
    }
    return null
  }
  let channelLink = preferredSel ? await stepToMatch(preferredSel) : null
  if (!channelLink) {
    if (await firstDot.count()) {
      await firstDot.click()
      await waitForDeckSettled()
    }
    channelLink = await stepToMatch(fallbackSel)
  }
  if (!channelLink) {
    await ensureClosed()
    return
  }

  const testId = await channelLink.getAttribute('data-testid')
  const targetChannelId = testId?.replace('community-inbox-unread-channel-', '') ?? null
  if (!targetChannelId) {
    await ensureClosed()
    return
  }

  coveredSurfaces.add('inbox_popover')
  // Hover intent warmup (parity with ChannelSidebar hover before click)
  const warmupResponse = page
    .waitForResponse(
      res => res.request().method() === 'GET' && res.url().includes(`/api/community/channels/${targetChannelId}/messages`),
      { timeout: 1500 },
    )
    .catch(() => null)
  await channelLink.hover()
  await warmupResponse
  await settleFrames(page, 2)

  let jumpFloor = null
  const { analysis } = await withAlookCdpTrace(
    cdp,
    page,
    'inbox_channel_jump',
    async () => {
      const blockingMessageRequests = []
      const onRequest = req => {
        if (req.method() !== 'GET') return
        try {
          const parsed = new URL(req.url())
          if (parsed.pathname === `/api/community/channels/${targetChannelId}/messages`) {
            blockingMessageRequests.push(`${parsed.pathname}${parsed.search}`)
          }
        } catch {}
      }
      await startDomSelectorObserver(page, 'inbox-jump:skeleton', WARM_SWITCH_SKELETON_SELECTOR)
      page.on('request', onRequest)
      let skeletonCount = 0
      let backdropStillMountedOnCommit = false
      try {
        await channelLink.click()
        await waitForPainted(page, targetChannelId, 1)
        backdropStillMountedOnCommit = await page.evaluate(
          sel => document.querySelectorAll(sel).length > 0,
          INBOX_BACKDROP_SELECTOR,
        )
        await settleFrames(page, 2)
      } finally {
        page.off('request', onRequest)
        skeletonCount = await stopDomSelectorObserver(page, 'inbox-jump:skeleton')
      }
      jumpFloor = analyzeInboxJumpFloor({
        scenario: 'inbox_channel_jump',
        skeletonCount,
        blockingMessageRequests,
        backdropStillMountedOnCommit,
      })
    },
    { beforeRetry: ensureClosed, confirmTimingBreach: false },
  )

  if (jumpFloor) {
    analysis.inboxJumpFloor = jumpFloor
    analysis.hazards.push(...jumpFloor.hazards)
  }
  scenarioTraces.push(analysis)

  // Let target channel finish settling its tail read ack before returning to serverA.largeCh
  // so subsequent warm_channel_switch does not observe a mid-flight lastReadSeq flip.
  const scrollToPresentBtn = page.locator('[data-testid="community-scroll-to-present"]').first()
  const readAck = page
    .waitForResponse(
      res => res.request().method() === 'PUT' && res.url().includes(`/api/community/channels/${targetChannelId}/read`),
      { timeout: 1500 },
    )
    .catch(() => null)
  if (await scrollToPresentBtn.isVisible().catch(() => false)) {
    await scrollToPresentBtn.click().catch(() => {})
  }
  await readAck
  await settleFrames(page, 2)

  // Return cleanly to serverA.largeCh so subsequent probes start from expected channel
  const srvABtn = page.locator(`[data-testid="community-server-icon-${dataset.serverA.id}"]`).first()
  const largeRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`)
  if (!(await largeRow.count()) && (await srvABtn.count())) {
    await srvABtn.click()
    await largeRow.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
  }
  if (await largeRow.count()) {
    await largeRow.click()
    await waitForPainted(page, dataset.serverA.largeCh, 5)
    await settleFrames(page, 2)
  }
}
