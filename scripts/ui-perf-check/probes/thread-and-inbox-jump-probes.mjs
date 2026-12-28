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
  withCdpTraceFn = withAlookCdpTrace,
  settleFramesFn = settleFrames,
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
      await settleFramesFn(page, 2)
    }
  }

  const attemptOpenStats = []
  const { result: openResult, analysis } = await withCdpTraceFn(
    cdp,
    page,
    'thread_first_open_and_create',
    async ({ sampleDomNodes }) => {
      const openerRequests = []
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
        } catch {}
      }
      await startDomSelectorObserver(page, 'thread-open:unknown', UNKNOWN_SUBTYPE_SKELETON_SELECTOR)
      page.on('request', onRequest)
      let unknownSkeletonCount = 0
      try {
        // Cold first-visit hover + click on existing thread pill
        await page.locator(triggerSel).hover()
        await page.waitForTimeout(160)
        await page.locator(triggerSel).click()
        await page.locator(panelSel).waitFor({ state: 'visible', timeout: 10000 })
        await page.locator(`${panelSel} [data-msg-id]`).first().waitFor({ state: 'visible', timeout: 10000 })
        await settleFramesFn(page, 2)
        await sampleDomNodes()
      } finally {
        page.off('request', onRequest)
        unknownSkeletonCount = await stopDomSelectorObserver(page, 'thread-open:unknown')
      }
      const stats = { openerRequests, unknownSkeletonCount }
      attemptOpenStats.push(stats)
      return stats
    },
    { beforeRetry: ensureClosed },
  )
  const selectedOpenStats =
    openResult && typeof openResult === 'object' && Array.isArray(openResult.openerRequests)
      ? openResult
      : (attemptOpenStats.at(-1) ?? { openerRequests: [], unknownSkeletonCount: 0 })
  const existingOpenerRequests = selectedOpenStats.openerRequests
  const existingUnknownSkeletonCount = selectedOpenStats.unknownSkeletonCount
  await ensureClosed()

  // Phase 2: Real "Create Thread" on a visible message without a thread yet,
  // verifying POST /api/community/channels succeeds and opens with 0 follow-up
  // GET /messages, 0 redundant opener fetches, and 0 unknown-subtype skeletons.
  const createParentMsgId = await page.evaluate((excludeId) => {
    const rows = Array.from(document.querySelectorAll('[data-msg-id]'))
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const el = rows[i]
      const id = el.getAttribute('data-msg-id')
      if (!id || id === excludeId) continue
      if (el.querySelector('[data-testid^="community-thread-indicator-"]')) continue
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight) {
        return id
      }
    }
    return null
  }, dataset.serverA.threadAnchorMsgId ?? null)

  let createdThreadId = null
  const createOpenerRequests = []
  const channelMessageRequests = []
  let createUnknownSkeletonCount = 0
  if (createParentMsgId) {
    const onCreateRequest = req => {
      if (req.method() !== 'GET') return
      try {
        const parsed = new URL(req.url())
        if (parsed.pathname === `/api/community/messages/${createParentMsgId}`) {
          createOpenerRequests.push(parsed.pathname)
        }
        const m = parsed.pathname.match(/^\/api\/community\/channels\/([^/]+)\/messages$/)
        if (m && m[1] !== dataset.serverA.largeCh) {
          channelMessageRequests.push({ channelId: m[1], path: `${parsed.pathname}${parsed.search}` })
        }
      } catch {}
    }
    await startDomSelectorObserver(page, 'thread-create:unknown', UNKNOWN_SUBTYPE_SKELETON_SELECTOR)
    page.on('request', onCreateRequest)
    try {
      const targetRow = page.locator(`[data-msg-id="${createParentMsgId}"]`).first()
      const createPostPromise = page.waitForResponse(
        res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/community/channels' && res.ok(),
        { timeout: 10000 },
      ).catch(() => null)
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await targetRow.hover()
        const moreBtn = page.getByRole('button', { name: 'More actions' }).first()
        const clickedMore = await moreBtn.click({ timeout: 2500 }).then(() => true).catch(() => false)
        if (!clickedMore) continue
        const createItem = page.getByRole('menuitem', { name: 'Create Thread' }).first()
        const clickedCreate = await createItem.click({ timeout: 2500 }).then(() => true).catch(() => false)
        if (clickedCreate) break
      }
      const createPostRes = await createPostPromise
      if (createPostRes) {
        const body = await createPostRes.json().catch(() => null)
        if (body?.type === 'thread' && typeof body?.id === 'string') {
          createdThreadId = body.id
        }
      }
      if (createdThreadId) {
        await page.locator(panelSel).waitFor({ state: 'visible', timeout: 10000 })
        await page.locator(`${panelSel} [contenteditable="true"]`).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {})
        await settleFramesFn(page, 2)
      }
    } finally {
      page.off('request', onCreateRequest)
      createUnknownSkeletonCount = await stopDomSelectorObserver(page, 'thread-create:unknown')
    }
    await ensureClosed()
  }

  const createdThreadMessageRequests = createdThreadId
    ? channelMessageRequests.filter(r => r.channelId === createdThreadId).map(r => r.path)
    : []
  const threadFloor = analyzeThreadOpenFloor({
    scenario: 'thread_first_open_and_create',
    unknownSkeletonCount: existingUnknownSkeletonCount + createUnknownSkeletonCount,
    createdThreadId,
    requireCreatedThread: true,
    newThreadMessageRequests: createdThreadMessageRequests,
    redundantOpenerRequests: [...existingOpenerRequests, ...createOpenerRequests],
  })
  analysis.threadOpenFloor = threadFloor
  analysis.hazards.push(...threadFloor.hazards)
  scenarioTraces.push(analysis)
}

export async function runInboxChannelJumpProbe({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  withCdpTraceFn = withAlookCdpTrace,
  waitForPaintedFn = waitForPainted,
  settleFramesFn = settleFrames,
}) {
  const inboxBtn = page.locator('[data-testid="community-inbox-trigger"]').first()
  if (!(await inboxBtn.count())) return

  const tabList = page.locator('[data-testid="community-inbox-tab-list"]')
  const ensureClosed = async () => {
    if (await tabList.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await tabList.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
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
    await settleFramesFn(page, 2)
  }

  const preferredChannelId = dataset.serverA.betaCh ?? null
  const preferredSel = preferredChannelId
    ? `[data-deck-active="true"] [data-testid="community-inbox-unread-channel-${preferredChannelId}"]`
    : null
  const baseExcludedIds = [dataset.serverA.largeCh, dataset.serverA.forumCh, dataset.serverA.docsCh]
    .filter(Boolean)
  const attemptedChannelIds = new Set()
  const buildFallbackSelectors = () => {
    const excludedIds = [...new Set([...baseExcludedIds, ...attemptedChannelIds])]
    const notChannel = excludedIds
      .map(id => `:not([data-testid="community-inbox-unread-channel-${id}"])`)
      .join('')
    const notDm = excludedIds
      .map(id => `:not([data-testid="community-inbox-unread-dm-${id}"])`)
      .join('')
    return {
      channelSel: `[data-deck-active="true"] [data-testid^="community-inbox-unread-channel-"]${notChannel}`,
      dmSel: `[data-deck-active="true"] [data-testid^="community-inbox-unread-dm-"]${notDm}`,
    }
  }
  const nextDot = page.locator('[data-testid="community-inbox-deck-dots"] button[aria-current="true"] + button').first()
  const firstDot = page.locator('[data-testid="community-inbox-deck-dots"] button').first()
  const rewindDeck = async () => {
    if (await firstDot.count()) {
      await firstDot.click()
      await waitForDeckSettled()
    }
  }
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

  const openInboxAndPrepareTarget = async () => {
    await ensureClosed()
    await inboxBtn.click()
    await tabList.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {})
    await page.locator(INBOX_SKELETON_SELECTOR).first().waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
    await waitForDeckSettled()

    const canUsePreferred = Boolean(preferredSel && !attemptedChannelIds.has(preferredChannelId))
    let channelLink = canUsePreferred ? await stepToMatch(preferredSel) : null
    if (!channelLink) {
      const { channelSel, dmSel } = buildFallbackSelectors()
      await rewindDeck()
      channelLink = await stepToMatch(channelSel)
      if (!channelLink) {
        await rewindDeck()
        channelLink = await stepToMatch(dmSel)
      }
    }
    if (!channelLink) {
      await ensureClosed()
      return null
    }

    const testId = await channelLink.getAttribute('data-testid')
    const targetChannelId = testId?.replace(/^community-inbox-unread-(?:channel|dm)-/, '') ?? null
    if (!targetChannelId) {
      await ensureClosed()
      return null
    }

    // Hover intent warmup (parity with ChannelSidebar hover before click)
    const warmupResponse = page
      .waitForResponse(
        res => res.request().method() === 'GET' && res.url().includes(`/api/community/channels/${targetChannelId}/messages`),
        { timeout: 1500 },
      )
      .catch(() => null)
    await channelLink.hover()
    await warmupResponse
    await settleFramesFn(page, 2)
    return { channelLink, targetChannelId }
  }

  let settledCurrentTarget = false
  const settleReadAndReturnToLargeChannel = async (channelId) => {
    if (settledCurrentTarget) return
    settledCurrentTarget = true
    // Let target channel finish settling its tail read ack before returning to serverA.largeCh
    // so subsequent probes or retries do not observe a mid-flight lastReadSeq flip.
    const scrollToPresentBtn = page.locator('[data-testid="community-scroll-to-present"]').first()
    const readAck = page
      .waitForResponse(
        res => res.request().method() === 'PUT' && res.url().includes(`/api/community/channels/${channelId}/read`),
        { timeout: 1500 },
      )
      .catch(() => null)
    if (await scrollToPresentBtn.isVisible().catch(() => false)) {
      await scrollToPresentBtn.click().catch(() => {})
    }
    await readAck
    await settleFramesFn(page, 2)

    // Return cleanly to serverA.largeCh so subsequent probes/retries start from expected channel
    const srvABtn = page.locator(`[data-testid="community-server-icon-${dataset.serverA.id}"]`).first()
    const largeRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`)
    if (!(await largeRow.count()) && (await srvABtn.count())) {
      await srvABtn.click()
      await largeRow.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {})
    }
    if (await largeRow.count()) {
      await largeRow.click()
      await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
      await settleFramesFn(page, 2)
    }
  }

  let target = await openInboxAndPrepareTarget()
  if (!target) return

  coveredSurfaces.add('inbox_popover')
  const jumpFloors = []
  const { result: jumpResult, analysis } = await withCdpTraceFn(
    cdp,
    page,
    'inbox_channel_jump',
    async () => {
      settledCurrentTarget = false
      const { channelLink, targetChannelId } = target
      attemptedChannelIds.add(targetChannelId)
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
        await waitForPaintedFn(page, targetChannelId, 1)
        backdropStillMountedOnCommit = await page.evaluate(
          sel => document.querySelectorAll(sel).length > 0,
          INBOX_BACKDROP_SELECTOR,
        )
        await settleFramesFn(page, 2)
      } finally {
        page.off('request', onRequest)
        skeletonCount = await stopDomSelectorObserver(page, 'inbox-jump:skeleton')
      }
      const floor = analyzeInboxJumpFloor({
        scenario: 'inbox_channel_jump',
        skeletonCount,
        blockingMessageRequests,
        backdropStillMountedOnCommit,
      })
      jumpFloors.push(floor)
      return floor
    },
    {
      beforeRetry: async () => {
        await settleReadAndReturnToLargeChannel(target.targetChannelId)
        const next = await openInboxAndPrepareTarget()
        if (!next) return false
        target = next
        return true
      },
    },
  )

  const finalJumpFloor =
    jumpFloors.find(f => f.hazards.length > 0)
    ?? (jumpResult && typeof jumpResult === 'object' && Array.isArray(jumpResult.hazards) ? jumpResult : null)
    ?? jumpFloors.at(-1)
    ?? null
  if (finalJumpFloor) {
    analysis.inboxJumpFloor = finalJumpFloor
    analysis.hazards.push(...finalJumpFloor.hazards)
  }
  scenarioTraces.push(analysis)

  await settleReadAndReturnToLargeChannel(target.targetChannelId)
}
