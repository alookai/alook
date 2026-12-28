import {
  analyzeNavigationLeak,
  sampleCdpMetrics,
  settleFrames,
} from '../lib.mjs'
import { LEAK_PROBE_STEADY_BUDGET } from '../config.mjs'
import { waitForPainted, withAlookCdpTrace } from './shell-and-channel-probes.mjs'

export const HOME_MODULE_ROUTE_PATHS = [
  '/c/me/friends',
  '/c/me/machines',
  '/c/me/bots',
  '/c/me/schedule',
  '/c/me/privacy',
]

export async function runQuickSwitcherProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
}) {
  const triggerBtn = page.locator('[data-testid="community-server-rail-quick-switcher"]:visible').first()
  if (!(await triggerBtn.count())) return

  const dialog = page.locator('[data-slot="quick-switcher-dialog"]').first()
  const input = dialog.locator('[role="combobox"]').first()

  const ensureClosed = async () => {
    if (await dialog.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  await triggerBtn.click()
  await input.waitFor({ state: 'visible', timeout: 8000 })
  await settleFramesFn(page, 2)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden', timeout: 5000 })
  await settleFramesFn(page, 2)

  coveredSurfaces.add('quick_switcher')
  const { analysis } = await withCdpTraceFn(
    cdp,
    page,
    'quick_switcher_spotlight',
    async () => {
      await triggerBtn.click()
      await input.waitFor({ state: 'visible', timeout: 8000 })
      await settleFramesFn(page, 2)
      await page.keyboard.type('prfl', { delay: 12 })
      await settleFramesFn(page, 2)
      await page.keyboard.press('ArrowDown')
      await settleFramesFn(page, 2)
      await page.keyboard.press('ArrowUp')
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 5000 })
      await settleFramesFn(page, 2)
    },
    { beforeRetry: ensureClosed },
  )
  scenarioTraces.push(analysis)

  const switcherSamples = []
  for (let c = 1; c <= 4; c++) {
    await triggerBtn.click()
    await input.waitFor({ state: 'visible', timeout: 8000 })
    await page.keyboard.type('prfl', { delay: 8 })
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden', timeout: 5000 })
    await settleFramesFn(page, 2)
    const m = await sampleCdpMetricsFn(cdp)
    switcherSamples.push({ cycle: c, ...m })
  }
  leakProbes.push(
    analyzeNavigationLeak({
      cycleName: 'quick_switcher_open_close',
      samples: switcherSamples,
      budget: LEAK_PROBE_STEADY_BUDGET,
    }),
  )
}

export async function runOfflineMachineAlertProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
}) {
  const triggerBtn = page.locator('[data-testid="community-server-rail-offline-machines"]').first()
  if ((await triggerBtn.count()) === 0) return

  const popover = page.locator('[data-testid="community-server-rail-offline-machines-popover"]').first()
  const ensureClosed = async () => {
    if (await popover.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  await triggerBtn.click()
  await popover.waitFor({ state: 'visible', timeout: 8000 })
  await settleFramesFn(page, 2)
  await page.keyboard.press('Escape')
  await popover.waitFor({ state: 'hidden', timeout: 5000 })
  await settleFramesFn(page, 2)

  coveredSurfaces.add('offline_machine_alert')
  const { analysis } = await withCdpTraceFn(
    cdp,
    page,
    'offline_machine_alert_popover',
    async () => {
      await triggerBtn.click()
      await popover.waitFor({ state: 'visible', timeout: 8000 })
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'hidden', timeout: 5000 })
      await settleFramesFn(page, 2)
    },
    { beforeRetry: ensureClosed },
  )
  scenarioTraces.push(analysis)

  const alertSamples = []
  for (let c = 1; c <= 4; c++) {
    await triggerBtn.click()
    await popover.waitFor({ state: 'visible', timeout: 8000 })
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden', timeout: 5000 })
    await settleFramesFn(page, 2)
    const m = await sampleCdpMetricsFn(cdp)
    alertSamples.push({ cycle: c, ...m })
  }
  leakProbes.push(
    analyzeNavigationLeak({
      cycleName: 'offline_machine_alert_open_close',
      samples: alertSamples,
      budget: LEAK_PROBE_STEADY_BUDGET,
    }),
  )
}

export async function runServerRailFolderProbe({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  cycles = 2,
  transitionWaitMs = 240,
}) {
  const folderId = dataset?.railFolder?.id
  if (!folderId) return

  const folderSelector = `[data-testid="community-server-folder-${folderId}"]`
  const folderBtn = page.locator(folderSelector).first()
  if ((await folderBtn.count()) === 0) return

  const expandedBtn = page.locator(`${folderSelector}[aria-expanded="true"]`).first()
  const collapsedBtn = page.locator(`${folderSelector}[aria-expanded="false"]`).first()

  const waitTransition = async () => {
    if (transitionWaitMs > 0) await page.waitForTimeout(transitionWaitMs)
    await settleFramesFn(page, 2)
  }

  const ensureCollapsed = async () => {
    if ((await folderBtn.getAttribute('aria-expanded')) === 'true') {
      await folderBtn.click()
      await collapsedBtn.waitFor({ state: 'visible', timeout: 5000 })
      await waitTransition()
    }
  }

  try {
    await ensureCollapsed()

    await folderBtn.click()
    await expandedBtn.waitFor({ state: 'visible', timeout: 5000 })
    await waitTransition()
    await folderBtn.click()
    await collapsedBtn.waitFor({ state: 'visible', timeout: 5000 })
    await waitTransition()

    coveredSurfaces.add('server_rail_folder_toggle')
    const { analysis } = await withCdpTraceFn(
      cdp,
      page,
      'server_rail_folder_toggle',
      async () => {
        for (let c = 0; c < cycles; c++) {
          await folderBtn.click()
          await expandedBtn.waitFor({ state: 'visible', timeout: 5000 })
          await waitTransition()
          await folderBtn.click()
          await collapsedBtn.waitFor({ state: 'visible', timeout: 5000 })
          await waitTransition()
        }
      },
      { beforeRetry: ensureCollapsed },
    )
    scenarioTraces.push(analysis)
  } finally {
    await ensureCollapsed().catch(() => {})
  }
}

export async function runMemberProfileCardProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
  cycles = 3,
}) {
  const authorBtn = page.locator('[data-testid="community-message-scroller"] [data-message-author-line] button:visible').first()
  if ((await authorBtn.count()) === 0) return

  const resolveAuthorPoint = async () => {
    if (typeof page.evaluate !== 'function') return null
    return page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller) return null
      const sr = scroller.getBoundingClientRect()
      const buttons = Array.from(scroller.querySelectorAll('[data-message-author-line] button'))
      for (const btn of buttons) {
        const b = btn.getBoundingClientRect()
        if (b.width > 4 && b.height > 4 && b.top >= sr.top + 8 && b.bottom <= sr.bottom - 8) {
          return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }
        }
      }
      return null
    })
  }

  let cachedAuthorPoint = null
  const clickAuthor = async () => {
    if (cachedAuthorPoint) {
      await page.mouse.click(cachedAuthorPoint.x, cachedAuthorPoint.y)
    } else {
      await authorBtn.click()
    }
  }

  const profileCard = page.locator('[data-testid="community-profile-card"]').first()

  const closeCard = async () => {
    await page.keyboard.press('Escape')
    const closedByEsc = await profileCard.waitFor({ state: 'hidden', timeout: 2500 }).then(() => true, () => false)
    if (!closedByEsc && (await profileCard.isVisible().catch(() => false))) {
      await page.mouse.click(4, 4)
      await profileCard.waitFor({ state: 'hidden', timeout: 5000 })
    }
    await settleFramesFn(page, 2)
  }

  const ensureCardClosed = async () => {
    if (await profileCard.isVisible().catch(() => false)) {
      await closeCard()
    }
  }

  try {
    await ensureCardClosed()
    cachedAuthorPoint = await resolveAuthorPoint()

    await clickAuthor()
    await profileCard.waitFor({ state: 'visible', timeout: 8000 })
    await settleFramesFn(page, 2)
    await closeCard()

    cachedAuthorPoint = (await resolveAuthorPoint()) ?? cachedAuthorPoint

    coveredSurfaces.add('member_profile_card')
    const { analysis } = await withCdpTraceFn(
      cdp,
      page,
      'member_profile_card',
      async () => {
        for (let c = 0; c < cycles; c++) {
          await clickAuthor()
          await profileCard.waitFor({ state: 'visible', timeout: 8000 })
          await settleFramesFn(page, 3)
          await closeCard()
        }
      },
      { beforeRetry: ensureCardClosed },
    )
    scenarioTraces.push(analysis)

    const profileSamples = []
    for (let c = 1; c <= 4; c++) {
      await clickAuthor()
      await profileCard.waitFor({ state: 'visible', timeout: 8000 })
      await closeCard()
      const m = await sampleCdpMetricsFn(cdp)
      profileSamples.push({ cycle: c, ...m })
    }
    leakProbes.push(
      analyzeNavigationLeak({
        cycleName: 'member_profile_card_open_close',
        samples: profileSamples,
        budget: LEAK_PROBE_STEADY_BUDGET,
      }),
    )
  } finally {
    await ensureCardClosed().catch(() => {})
  }
}

export const MOBILE_VIEWPORT_METRICS = Object.freeze({
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
})

export const MOBILE_CPU_THROTTLE_RATE = 4

async function dispatchMobileTouchSwipe(cdp, { x, y, deltaY, steps = 4, stepDelayMs = 16 }) {
  const startX = Math.round(x)
  const startY = Math.round(y)
  // Drag finger downward (+distance) to scroll older history upward (deltaY < 0).
  const fingerDeltaY = -deltaY
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: startX, y: startY, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
  })
  for (let s = 1; s <= steps; s++) {
    if (stepDelayMs > 0) await new Promise(r => setTimeout(r, stepDelayMs))
    const curY = Math.round(startY + (fingerDeltaY * s) / steps)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: startX, y: curY, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
    })
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  })
}

export async function runMobileViewportNavigation({
  page,
  cdp,
  baseUrl,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  waitForPaintedFn = waitForPainted,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  touchStepDelayMs = 16,
}) {
  const hasCdpSend = typeof cdp?.send === 'function'
  await page.setViewportSize({ width: MOBILE_VIEWPORT_METRICS.width, height: MOBILE_VIEWPORT_METRICS.height })
  if (hasCdpSend) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...MOBILE_VIEWPORT_METRICS })
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: MOBILE_CPU_THROTTLE_RATE })
  }
  try {
    await page.goto(`${baseUrl}/c/channels/${dataset.serverA.id}/${dataset.serverA.largeCh}`, { waitUntil: 'domcontentloaded', timeout: 60000 })
    await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
    await settleFramesFn(page, 3)

    const backBtn = page.locator('header button[aria-label="Back"]:visible').first()
    if (await backBtn.count()) {
      const betaMobileRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.betaCh}"]:visible`).first()
      const largeMobileRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]:visible`).first()

      await backBtn.click()
      await betaMobileRow.waitFor({ state: 'visible', timeout: 15000 })
      await settleFramesFn(page, 2)
      await betaMobileRow.click()
      await waitForPaintedFn(page, dataset.serverA.betaCh, 5)
      await settleFramesFn(page, 3)
      await backBtn.click()
      await largeMobileRow.waitFor({ state: 'visible', timeout: 15000 })
      await settleFramesFn(page, 2)
      await largeMobileRow.click()
      await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
      await settleFramesFn(page, 3)

      coveredSurfaces.add('mobile_viewport')
      const { analysis } = await withCdpTraceFn(cdp, page, 'mobile_viewport_navigation', async () => {
        const scrollerBox = await page.locator('[data-slot="community-conversation-surface"]:visible [data-testid="community-message-scroller"]').first().boundingBox()
        if (scrollerBox) {
          const midX = scrollerBox.x + scrollerBox.width / 2
          const midY = scrollerBox.y + scrollerBox.height / 2
          if (hasCdpSend) {
            for (let i = 0; i < 4; i++) {
              await dispatchMobileTouchSwipe(cdp, { x: midX, y: midY, deltaY: -240, stepDelayMs: touchStepDelayMs })
              await settleFramesFn(page, 2)
            }
          } else {
            await page.mouse.move(midX, midY)
            for (let i = 0; i < 4; i++) {
              await page.mouse.wheel(0, -240)
              await settleFramesFn(page, 2)
            }
          }
        }
        await backBtn.click()
        await betaMobileRow.waitFor({ state: 'visible', timeout: 15000 })
        await settleFramesFn(page, 2)
        await betaMobileRow.click()
        await waitForPaintedFn(page, dataset.serverA.betaCh, 5)
      })
      scenarioTraces.push(analysis)
      const moreBtn = page.locator('header button[aria-label="More channel options"]:visible').first()
      if (await moreBtn.count()) {
        await moreBtn.click()
        const pinnedItem = page.locator('[role="menuitemcheckbox"]:has-text("Pinned messages"):visible').first()
        if (await pinnedItem.count()) {
          await pinnedItem.click()
          const pinnedDialog = page.locator('[data-channel-pinned-dialog]:visible').first()
          await pinnedDialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
          await settleFramesFn(page, 2)
          await page.keyboard?.press('Escape')
          await pinnedDialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
        } else {
          await page.keyboard?.press('Escape')
        }
      }

      const shareInDialog = page.locator('[data-testid="community-share-in-dialog"]').first()
      if (await shareInDialog.count()) {
        await shareInDialog.waitFor({ state: 'visible', timeout: 5000 })
      }
    }
  } finally {
    if (hasCdpSend) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {})
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {})
      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
    }
    await page.setViewportSize({ width: 1440, height: 900 })
  }
}

export async function runHomeModuleRoutesProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
}) {
  const presentLinks = []
  for (const href of HOME_MODULE_ROUTE_PATHS) {
    const loc = page.locator(`a[href="${href}"]:visible`).first()
    if (await loc.count()) presentLinks.push({ href, loc })
  }
  if (presentLinks.length < HOME_MODULE_ROUTE_PATHS.length) return

  const exerciseMachineHelpGallery = async () => {
    const helpBtn = page.locator('button[aria-label="How machines work"]:visible').first()
    if ((await helpBtn.count()) === 0) return
    const dialog = page.locator('[data-testid="machine-help-gallery"]').first()
    await helpBtn.click()
    if (typeof dialog.waitFor === 'function') {
      await dialog.waitFor({ state: 'visible', timeout: 8000 })
    }
    await settleFramesFn(page, 2)
    const nextBtn = page.locator('[data-testid="machine-help-gallery"] button:has-text("Next")').first()
    if (await nextBtn.count()) {
      await nextBtn.click()
      await settleFramesFn(page, 2)
    }
    if (page.keyboard) {
      await page.keyboard.press('Escape')
    }
    if (typeof dialog.waitFor === 'function') {
      await dialog.waitFor({ state: 'hidden', timeout: 5000 })
    }
    await settleFramesFn(page, 2)
  }

  const navigateRoute = async ({ href, loc }) => {
    await loc.click()
    await page.waitForFunction(
      expected => window.location.pathname === expected,
      href,
      { timeout: 15000 },
    )
    await settleFramesFn(page, 2)
    if (href === '/c/me/machines') {
      await exerciseMachineHelpGallery()
    }
  }

  for (const item of presentLinks) {
    await navigateRoute(item)
  }

  coveredSurfaces.add('home_module_routes')
  const { analysis } = await withCdpTraceFn(cdp, page, 'home_module_routes', async () => {
    for (const item of presentLinks) {
      await navigateRoute(item)
    }
  })
  scenarioTraces.push(analysis)
}
