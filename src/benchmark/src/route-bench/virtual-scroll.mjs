export const VIRTUAL_SCROLL_CONTAINERS = Object.freeze({
  serverRail: '[data-testid="community-server-rail-scroll"]',
  channelSidebar: '[data-testid="community-channel-sidebar-scroll"]',
  forumPostList: '[data-testid="community-forum-post-list"]',
  dmList: '[data-slot="dm-sidebar-list"]',
  messageList: '[data-testid="community-message-scroller"]',
})

export function messageScrollerSelector(channelId) {
  if (typeof channelId === 'string' && channelId.length > 0) {
    return `[data-slot="community-conversation-surface"][data-channel-id="${channelId}"] ${VIRTUAL_SCROLL_CONTAINERS.messageList}`
  }
  return VIRTUAL_SCROLL_CONTAINERS.messageList
}

async function waitAnimationFrames(page, frames = 2) {
  await page.evaluate((count) => new Promise((resolve) => {
    let remaining = Math.max(1, count)
    const tick = () => {
      remaining -= 1
      if (remaining <= 0) {
        resolve()
        return
      }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }), frames)
}

async function sleep(ms) {
  if (ms <= 0) return
  await new Promise(resolve => setTimeout(resolve, ms))
}

async function waitForVisibleContainer(page, containerSelector, targetDesc, timeoutMs) {
  try {
    await page.waitForFunction(
      (selector) => {
        const nodes = [...document.querySelectorAll(selector)]
        return nodes.some((el) => {
          if (!(el instanceof HTMLElement)) return false
          if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
          const style = getComputedStyle(el)
          return el.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden'
        })
      },
      containerSelector,
      { timeout: Math.max(100, timeoutMs) },
    )
  } catch {
    throw new Error(
      `scrollVirtualizedListToTarget timed out after ${timeoutMs}ms waiting for visible container ` +
      `container="${containerSelector}" (target="${targetDesc}")`,
    )
  }
}

async function readOrUpdateViewport(page, containerSelector, nextScrollTop = null) {
  return page.evaluate(({ selector, desiredScrollTop }) => {
    const isVisible = (el) => {
      if (!(el instanceof HTMLElement)) return false
      if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
      const style = getComputedStyle(el)
      return el.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden'
    }
    const canScrollY = (el) => {
      const oy = getComputedStyle(el).overflowY
      return oy === 'auto' || oy === 'scroll' || oy === 'overlay'
    }
    const hasOverflowY = (el) => canScrollY(el) && el.scrollHeight > el.clientHeight + 1

    const container = [...document.querySelectorAll(selector)].find(isVisible) ?? null
    if (!container) return null

    let viewport = null
    if (hasOverflowY(container)) {
      viewport = container
    } else {
      const slotViewports = [...container.querySelectorAll('[data-slot="scroll-area-viewport"]')].filter(isVisible)
      viewport = slotViewports.find(hasOverflowY)
        ?? [...container.querySelectorAll('*')].find(el => isVisible(el) && hasOverflowY(el))
        ?? (canScrollY(container) ? container : null)
        ?? slotViewports[0]
        ?? [...container.querySelectorAll('*')].find(el => isVisible(el) && canScrollY(el))
        ?? container
    }

    const previousScrollTop = viewport.scrollTop
    let changed = false
    if (typeof desiredScrollTop === 'number' && Number.isFinite(desiredScrollTop)) {
      viewport.scrollTop = desiredScrollTop
      changed = Math.abs(viewport.scrollTop - previousScrollTop) > 0.5
    }

    return {
      scrollTop: Math.round(viewport.scrollTop),
      scrollHeight: Math.round(viewport.scrollHeight),
      clientHeight: Math.round(viewport.clientHeight),
      changed,
    }
  }, { selector: containerSelector, desiredScrollTop: nextScrollTop })
}

async function isTargetMountedAndVisible(locator) {
  if ((await locator.count()) === 0) return false
  return locator.isVisible().catch(() => false)
}

async function revealAndSettleTarget(page, locator, remainingMs) {
  const stepTimeout = Math.max(250, remainingMs)
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: stepTimeout })
  } catch {
    return false
  }
  await waitAnimationFrames(page, 2)

  let prevBox = await locator.boundingBox().catch(() => null)
  for (let attempt = 0; attempt < 4; attempt++) {
    await waitAnimationFrames(page, 1)
    const nextBox = await locator.boundingBox().catch(() => null)
    if (
      prevBox
      && nextBox
      && Math.abs(prevBox.x - nextBox.x) <= 1
      && Math.abs(prevBox.y - nextBox.y) <= 1
    ) {
      break
    }
    prevBox = nextBox
  }

  return isTargetMountedAndVisible(locator)
}

export async function scrollVirtualizedListToTarget(
  page,
  {
    containerSelector,
    targetSelector,
    targetLocator,
    timeoutMs = 30000,
  } = {},
) {
  if (typeof containerSelector !== 'string' || !containerSelector.trim()) {
    throw new Error('scrollVirtualizedListToTarget requires a non-empty containerSelector')
  }
  if (!targetLocator && (typeof targetSelector !== 'string' || !targetSelector.trim())) {
    throw new Error('scrollVirtualizedListToTarget requires targetSelector or targetLocator')
  }

  const locator = targetLocator ?? page.locator(targetSelector).first()
  const targetDesc = targetSelector ?? 'targetLocator'
  const deadline = Date.now() + timeoutMs

  await waitForVisibleContainer(page, containerSelector, targetDesc, timeoutMs)

  let lastMetrics = await readOrUpdateViewport(page, containerSelector, null)
  if (await isTargetMountedAndVisible(locator)) {
    const settled = await revealAndSettleTarget(page, locator, deadline - Date.now())
    if (settled) {
      lastMetrics = (await readOrUpdateViewport(page, containerSelector, null)) ?? lastMetrics
      return { found: true, fastPath: true, passes: 0, steps: 0, metrics: lastMetrics }
    }
  }

  let passes = 0
  let steps = 0

  while (Date.now() < deadline) {
    passes += 1

    const resetMetrics = await readOrUpdateViewport(page, containerSelector, 0)
    if (resetMetrics) lastMetrics = resetMetrics
    await waitAnimationFrames(page, resetMetrics?.changed ? 2 : 1)

    if (await isTargetMountedAndVisible(locator)) {
      const settled = await revealAndSettleTarget(page, locator, deadline - Date.now())
      if (settled) {
        lastMetrics = (await readOrUpdateViewport(page, containerSelector, null)) ?? lastMetrics
        return { found: true, fastPath: false, passes, steps, metrics: lastMetrics }
      }
    }

    let metrics = await readOrUpdateViewport(page, containerSelector, null)
    if (metrics) lastMetrics = metrics
    let currentTop = metrics?.scrollTop ?? 0

    while (metrics && Date.now() < deadline) {
      const maxScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
      if (currentTop >= maxScrollTop - 1) break

      const stepSize = Math.max(120, Math.floor((metrics.clientHeight || 400) * 0.7))
      const nextTop = Math.min(maxScrollTop, currentTop + stepSize)
      steps += 1

      const afterSet = await readOrUpdateViewport(page, containerSelector, nextTop)
      if (afterSet) lastMetrics = afterSet
      await waitAnimationFrames(page, 2)

      if (await isTargetMountedAndVisible(locator)) {
        const settled = await revealAndSettleTarget(page, locator, deadline - Date.now())
        if (settled) {
          lastMetrics = (await readOrUpdateViewport(page, containerSelector, null)) ?? lastMetrics
          return { found: true, fastPath: false, passes, steps, metrics: lastMetrics }
        }
      }

      metrics = (await readOrUpdateViewport(page, containerSelector, null)) ?? afterSet
      if (!metrics) break
      lastMetrics = metrics

      const updatedMax = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
      if (metrics.scrollTop <= currentTop && nextTop >= updatedMax - 1) break
      currentTop = metrics.scrollTop > currentTop ? metrics.scrollTop : nextTop
    }

    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await sleep(Math.min(120, remaining))
  }

  throw new Error(
    `scrollVirtualizedListToTarget timed out after ${timeoutMs}ms: ` +
    `target="${targetDesc}" not found in container="${containerSelector}" ` +
    `(passes=${passes}, steps=${steps}, scrollHeight=${lastMetrics?.scrollHeight ?? 'n/a'}, ` +
    `clientHeight=${lastMetrics?.clientHeight ?? 'n/a'}, scrollTop=${lastMetrics?.scrollTop ?? 'n/a'})`,
  )
}
