import {
  analyzeNavigationLeak,
  sampleCdpMetrics,
  settleFrames,
} from '../lib.mjs'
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
  leakProbes.push(analyzeNavigationLeak({ cycleName: 'quick_switcher_open_close', samples: switcherSamples }))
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
  leakProbes.push(analyzeNavigationLeak({ cycleName: 'offline_machine_alert_open_close', samples: alertSamples }))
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
}) {
  await page.setViewportSize({ width: 390, height: 844 })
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
          await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2)
          for (let i = 0; i < 4; i++) {
            await page.mouse.wheel(0, -240)
            await settleFramesFn(page, 2)
          }
        }
        await backBtn.click()
        await betaMobileRow.waitFor({ state: 'visible', timeout: 15000 })
        await settleFramesFn(page, 2)
        await betaMobileRow.click()
        await waitForPaintedFn(page, dataset.serverA.betaCh, 5)
      })
      scenarioTraces.push(analysis)
    }
  } finally {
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

  const navigateRoute = async ({ href, loc }) => {
    await loc.click()
    await page.waitForFunction(
      expected => window.location.pathname === expected,
      href,
      { timeout: 15000 },
    )
    await settleFramesFn(page, 2)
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
