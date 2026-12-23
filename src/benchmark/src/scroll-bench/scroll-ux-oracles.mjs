import { setTimeout as sleep } from 'node:timers/promises'

export async function dispatchTouchSwipes(cdp, {
  x,
  y,
  steps,
  deltaY,
  intervalMs,
  moveSubSteps = 4,
  moveStepDelayMs = 16,
}) {
  let executed = 0
  // Finger drags DOWN (+distance) to scroll UP (deltaY < 0), and UP (-distance) to scroll DOWN (deltaY > 0).
  const fingerDeltaY = -deltaY
  const safeSubSteps = Math.max(1, moveSubSteps)
  for (let i = 0; i < steps; i++) {
    const tickStart = performance.now()
    const startX = Math.round(x)
    const startY = Math.round(y)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: startX, y: startY, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
    })
    for (let s = 1; s <= safeSubSteps; s++) {
      if (moveStepDelayMs > 0) await sleep(moveStepDelayMs)
      const curY = Math.round(startY + (fingerDeltaY * s) / safeSubSteps)
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: startX, y: curY, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
      })
    }
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    })
    executed += 1
    const remaining = intervalMs - (performance.now() - tickStart)
    if (remaining > 1) await sleep(remaining)
  }
  return executed
}

async function readAnchorSnapshot(page, channelId, anchorId) {
  return page.evaluate(({ cid, id }) => {
    const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
      .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
    const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
    if (!scroller) return null
    const sRect = scroller.getBoundingClientRect()
    const row = scroller.querySelector(`[data-msg-id="${id}"]`)
    const rRect = row?.getBoundingClientRect() ?? null
    return {
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      rowCount: scroller.querySelectorAll('[data-msg-id]').length,
      anchorFound: Boolean(row && rRect),
      relTopPx: rRect ? rRect.top - sRect.top : null,
    }
  }, { cid: channelId, id: anchorId })
}

export async function measurePaginationScrollJump(page, {
  channelId,
  timeoutMs = 15000,
  triggerPrependFn = null,
}) {
  // When using the default older-page trigger, position near the top-band boundary FIRST
  // so `before.anchor` is captured from the top-band visible rows rather than teleporting
  // from the bottom of a long virtualized list.
  if (typeof triggerPrependFn !== 'function') {
    await page.evaluate((cid) => {
      const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
        .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
      const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller) return
      const topBandTarget = Math.max(120, Math.min(scroller.scrollTop, Math.round(scroller.clientHeight * 0.5)))
      if (scroller.scrollTop > topBandTarget) {
        scroller.scrollTop = topBandTarget
      }
    }, channelId)
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
  }

  const before = await page.evaluate((cid) => {
    const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
      .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
    const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
    if (!scroller) return null
    const sRect = scroller.getBoundingClientRect()
    const rows = [...scroller.querySelectorAll('[data-msg-id]')]
    let anchor = null
    for (const row of rows) {
      const rRect = row.getBoundingClientRect()
      if (rRect.height > 0 && rRect.bottom > sRect.top + 8 && rRect.top < sRect.bottom - 8) {
        anchor = {
          messageId: row.getAttribute('data-msg-id'),
          relTopPx: rRect.top - sRect.top,
        }
        break
      }
    }
    return {
      anchor,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      rowCount: rows.length,
    }
  }, channelId)

  if (!before?.anchor?.messageId) {
    return { ok: false, reason: 'no-visible-anchor-row', scrollJumpPx: null }
  }

  let triggerScrollDeltaPx = 0
  if (typeof triggerPrependFn === 'function') {
    await triggerPrependFn()
  } else {
    triggerScrollDeltaPx = await page.evaluate((cid) => {
      const surface = [...document.querySelectorAll('[data-slot="community-conversation-surface"]')]
        .find(s => s.getAttribute('data-channel-id') === cid && !s.closest('[data-testid="community-thread-split-panel"]'))
      const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller) return 0
      const prevTop = scroller.scrollTop
      scroller.scrollTop = 0
      return prevTop - scroller.scrollTop
    }, channelId)
  }

  const deadline = performance.now() + Math.min(timeoutMs, 10000)
  let after = null
  let prepended = false
  let lastNudgeAt = performance.now()
  while (performance.now() < deadline) {
    after = await readAnchorSnapshot(page, channelId, before.anchor.messageId)
    if (after && (after.scrollHeight > before.scrollHeight + 10 || after.rowCount > before.rowCount)) {
      prepended = true
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      after = await readAnchorSnapshot(page, channelId, before.anchor.messageId)
      break
    }
    if (typeof triggerPrependFn !== 'function' && performance.now() - lastNudgeAt >= 500) {
      await page.mouse.wheel(0, -120).catch(() => {})
      lastNudgeAt = performance.now()
    }
    await sleep(40)
  }

  if (!prepended) {
    return {
      ok: false,
      reason: 'pagination-did-not-trigger',
      anchorMessageId: before.anchor.messageId,
      scrollJumpPx: null,
      prependedRows: 0,
      scrollHeightDeltaPx: after ? Math.round(after.scrollHeight - before.scrollHeight) : 0,
    }
  }

  if (!after || !after.anchorFound || after.relTopPx === null) {
    return {
      ok: false,
      reason: 'anchor-lost-after-prepend',
      anchorMessageId: before.anchor.messageId,
      scrollJumpPx: null,
    }
  }
  // Account for the intentional top-band scroll to 0 that triggered pagination on the default path.
  const expectedRelTopPx = before.anchor.relTopPx + triggerScrollDeltaPx
  const scrollJumpPx = Math.round(Math.abs(after.relTopPx - expectedRelTopPx) * 100) / 100
  return {
    ok: true,
    anchorMessageId: before.anchor.messageId,
    beforeTopPx: Math.round(expectedRelTopPx * 100) / 100,
    afterTopPx: Math.round(after.relTopPx * 100) / 100,
    scrollJumpPx,
    prependedRows: Math.max(0, after.rowCount - before.rowCount),
    scrollHeightDeltaPx: Math.round(after.scrollHeight - before.scrollHeight),
  }
}
