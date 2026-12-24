import {
  VIRTUAL_SCROLL_CONTAINERS,
  messageScrollerSelector,
  scrollVirtualizedListToTarget,
} from './virtual-scroll.mjs'

export async function waitNextPaint(page) {
  return page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => resolve(performance.now()))
  }))
}

export async function waitConversationInteractive(page, { channelId, pathFragment, splitPanel = false, timeoutMs = 30000 }) {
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
      if (!composer || !isVisible(composer)) return false
      return true
    },
    { targetChannelId: channelId, expectedPath: pathFragment, inSplit: splitPanel },
    { timeout: timeoutMs },
  )
  return waitNextPaint(page)
}

export async function waitForumInteractive(page, { forumId, timeoutMs = 30000 }) {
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

export async function ensureMobileListVisible(page, timeoutMs = 15000) {
  const backBtn = page.locator('header button[aria-label="Back"]:visible').first()
  if ((await backBtn.count()) > 0) {
    await backBtn.click({ timeout: timeoutMs })
    await waitNextPaint(page)
    return true
  }
  return false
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

async function navigateUntimedToAnchor(session, topology, timeoutMs, mobile = false) {
  const { page } = session
  const anchor = topology.hotTargets.anchor
  if (mobile) {
    await ensureMobileListVisible(page, timeoutMs)
  }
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
  if (!page.url().includes(anchor.channelId) || mobile) {
    await anchorRow.click({ timeout: timeoutMs })
  }
  await waitConversationInteractive(page, {
    channelId: anchor.channelId,
    pathFragment: `/c/channels/${anchor.serverId}/${anchor.channelId}`,
    timeoutMs,
  })
}

async function navigateUntimedToHotForum(session, topology, timeoutMs, mobile = false) {
  const { page } = session
  const hotForum = topology.hotTargets.forum[0]
  if (mobile) {
    await ensureMobileListVisible(page, timeoutMs)
  }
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

async function navigateUntimedToDmBaseline(session, topology, timeoutMs, mobile = false) {
  const { page } = session
  if (mobile) {
    await ensureMobileListVisible(page, timeoutMs)
  }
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

export async function prepareRouteSwitchTarget({ session, routeType, target, topology, timeoutMs, mobile = false }) {
  const { page } = session
  if (routeType === 'server') {
    await navigateUntimedToAnchor(session, topology, timeoutMs, mobile)
    if (mobile) await ensureMobileListVisible(page, timeoutMs)
    const targetSelector = `[data-testid="community-server-icon-${target.serverId}"]`
    return {
      targetId: target.serverId,
      locator: page.locator(targetSelector).first(),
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
    }
  }

  if (routeType === 'text') {
    await navigateUntimedToAnchor(session, topology, timeoutMs, mobile)
    if (mobile) await ensureMobileListVisible(page, timeoutMs)
    const targetSelector = `[data-testid="community-channel-row-${target.channelId}"]`
    return {
      targetId: target.channelId,
      locator: page.locator(targetSelector).first(),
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
    }
  }

  if (routeType === 'forum') {
    await navigateUntimedToAnchor(session, topology, timeoutMs, mobile)
    if (mobile) await ensureMobileListVisible(page, timeoutMs)
    const targetSelector = `[data-testid="community-channel-row-${target.forumId}"]`
    return {
      targetId: target.forumId,
      locator: page.locator(targetSelector).first(),
      targetSelector,
      scrollContainerSelector: VIRTUAL_SCROLL_CONTAINERS.channelSidebar,
      targetPathFragment: `/c/channels/${target.serverId}/${target.forumId}`,
      targetChannelId: target.forumId,
      surfaceKind: 'forum',
      waitReady: () => waitForumInteractive(page, { forumId: target.forumId, timeoutMs }),
    }
  }

  if (routeType === 'post') {
    await navigateUntimedToHotForum(session, topology, timeoutMs, mobile)
    const targetSelector = `[data-testid="community-forum-post-${target.postId}"]`
    return {
      targetId: target.postId,
      locator: page.locator(targetSelector).first(),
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
    }
  }

  if (routeType === 'dm') {
    await navigateUntimedToDmBaseline(session, topology, timeoutMs, mobile)
    if (mobile) await ensureMobileListVisible(page, timeoutMs)
    const targetSelector = `[data-testid="community-dm-row-${target.dmId}"]`
    return {
      targetId: target.dmId,
      locator: page.locator(targetSelector).first(),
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
    }
  }

  if (routeType === 'thread') {
    const closeBtn = page.locator('button[aria-label="Back"]').first()
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click({ timeout: timeoutMs })
      await page.locator('[data-testid="community-thread-split-panel"]').waitFor({ state: 'hidden', timeout: timeoutMs }).catch(() => {})
    }
    await navigateUntimedToAnchor(session, topology, timeoutMs, mobile)
    const targetSelector = `[data-testid="community-thread-indicator-${target.parentMessageId}"]`
    return {
      targetId: target.threadId,
      locator: page.locator(targetSelector).first(),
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
    }
  }

  throw new Error(`Unsupported routeType: ${routeType}`)
}
