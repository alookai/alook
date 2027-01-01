import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import {
  assertLocalUrl,
  installPerfObservers,
  settleFrames,
} from './lib.mjs'
import { ALL_DECLARED_SURFACES } from './config.mjs'
import { BENCH_PASSWORD, OWNER_EMAIL, seedDataset } from './probes/dataset-seeder.mjs'
import {
  analyzeColdChannelSwitchFloor,
  analyzeRichPreviewRevisitFloor,
  collectCommunityBootJsChunks,
  runBootAndScalingProbes,
  runChannelInteractionProbes,
  runInboxPopoverProbes,
  runMemberForumAndDmProbes,
  runServerResizeAndDragProbes,
  withAlookCdpTrace,
} from './probes/shell-and-channel-probes.mjs'
import {
  createLiveActiveSessionsFixture,
  HOME_MODULE_ROUTE_PATHS,
  MOBILE_CPU_THROTTLE_RATE,
  MOBILE_VIEWPORT_METRICS,
  runActiveSessionsPopoverProbe,
  runHomeModuleRoutesProbe,
  runMemberProfileCardProbe,
  runMobileViewportNavigation,
  runOfflineMachineAlertProbe,
  runQuickSwitcherProbe,
  runServerRailFolderProbe,
  runThemeSwitchProbe,
} from './probes/overlay-and-route-probes.mjs'
import { analyzeDocsSheetProbe, DOCS_SHEET_BUDGET, runDocsSheetProbe } from './probes/docs-sheet-probe.mjs'
import { runFeedbackPopoverProbe } from './probes/feedback-popover-probe.mjs'
import {
  createLiveBotTaskFixture,
  runTasksRailPopoverProbe,
} from './probes/tasks-rail-popover-probe.mjs'
import { runInboxChannelJumpProbe, runThreadFirstOpenAndCreateProbe } from './probes/thread-and-inbox-jump-probes.mjs'
import { analyzeThemeSwitchFloor } from './probes/journey-floor-analyzers.mjs'

export {
  ALL_DECLARED_SURFACES,
  analyzeColdChannelSwitchFloor,
  analyzeDocsSheetProbe,
  analyzeRichPreviewRevisitFloor,
  analyzeThemeSwitchFloor,
  collectCommunityBootJsChunks,
  createLiveActiveSessionsFixture,
  createLiveBotTaskFixture,
  DOCS_SHEET_BUDGET,
  HOME_MODULE_ROUTE_PATHS,
  MOBILE_CPU_THROTTLE_RATE,
  MOBILE_VIEWPORT_METRICS,
  runActiveSessionsPopoverProbe,
  runDocsSheetProbe,
  runFeedbackPopoverProbe,
  runHomeModuleRoutesProbe,
  runMemberProfileCardProbe,
  runMobileViewportNavigation,
  runOfflineMachineAlertProbe,
  runQuickSwitcherProbe,
  runServerRailFolderProbe,
  runTasksRailPopoverProbe,
  runThemeSwitchProbe,
}

export async function installOfflineMachineBackdateRoute(page, targetMachineId) {
  await page.route('**/api/community/machines?view=list', async route => {
    try {
      const response = await route.fetch()
      if (!response.ok()) {
        await route.fulfill({ response })
        return
      }
      const body = await response.json()
      const backdated = new Date(Date.now() - 4 * 60 * 1000).toISOString()
      if (Array.isArray(body?.machines)) {
        body.machines = body.machines.map(machine => (
          machine?.id === targetMachineId && machine.status === 'offline'
            ? { ...machine, lastSeenAt: backdated }
            : machine
        ))
      }
      await route.fulfill({ response, json: body })
    } catch (err) {
      if (
        page.isClosed?.()
        || /Target closed|Request context disposed/i.test(String(err?.message ?? err))
      ) {
        return
      }
      throw err
    }
  })
}

export async function closeRuntimeProbeBrowser(page, browser) {
  if (typeof page.unrouteAll === 'function') {
    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
  }
  await browser.close()
}

export async function runRuntimeProbe({ root, webUrl }) {
  const baseUrl = assertLocalUrl(webUrl)
  const requireFromWeb = createRequire(resolve(root, 'src/web/package.json'))
  const { chromium } = requireFromWeb('@playwright/test')

  console.error(`[ui-perf-check] Seeding runtime dataset on ${baseUrl}...`)
  const dataset = await seedDataset(baseUrl, root)

  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const page = await context.newPage()
  await installPerfObservers(page)

  const cdp = await context.newCDPSession(page)
  await cdp.send('Performance.enable')

  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const scalingProbes = []
  const leakProbes = []
  let cssomAnalysis = null
  let communityBootBundle = null
  let communityBootApis = null
  let resizeGeometry = null
  let sidebarDragGeometry = null
  let docsSheetProbe = null
  const runtimeErrors = []

  page.on('pageerror', err => runtimeErrors.push(`pageerror: ${err.message}`))

  if (dataset.offlineMachineId) {
    await installOfflineMachineBackdateRoute(page, dataset.offlineMachineId)
  }

  try {
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' })
    const authRes = await page.evaluate(async ({ email, password }) => {
      const r = await fetch('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      return { ok: r.ok, status: r.status }
    }, { email: OWNER_EMAIL, password: BENCH_PASSWORD })
    if (!authRes.ok) throw new Error(`Browser sign-in failed: ${authRes.status}`)

    const boot = await runBootAndScalingProbes({
      page,
      cdp,
      baseUrl,
      dataset,
      coveredSurfaces,
      scalingProbes,
      scenarioTraces,
    })
    communityBootBundle = boot.communityBootBundle
    communityBootApis = boot.communityBootApis
    cssomAnalysis = boot.cssomAnalysis

    await runInboxPopoverProbes({
      page,
      cdp,
      coveredSurfaces,
      scenarioTraces,
      withCdpTraceFn: withAlookCdpTrace,
      settleFramesFn: settleFrames,
    })

    await runThreadFirstOpenAndCreateProbe({
      page,
      cdp,
      dataset,
      coveredSurfaces,
      scenarioTraces,
    })

    await runInboxChannelJumpProbe({
      page,
      cdp,
      dataset,
      coveredSurfaces,
      scenarioTraces,
    })

    await runChannelInteractionProbes({
      page,
      cdp,
      dataset,
      coveredSurfaces,
      scenarioTraces,
      leakProbes,
      includeInboxProbes: false,
    })

    await runQuickSwitcherProbe({ page, cdp, coveredSurfaces, scenarioTraces, leakProbes })
    await runFeedbackPopoverProbe({ page, cdp, coveredSurfaces, scenarioTraces, leakProbes })
    await runOfflineMachineAlertProbe({ page, cdp, coveredSurfaces, scenarioTraces, leakProbes })
    await runActiveSessionsPopoverProbe({
      page,
      cdp,
      baseUrl,
      replaceMachineId: dataset.offlineMachineId ?? null,
      coveredSurfaces,
      scenarioTraces,
      leakProbes,
    })
    await runTasksRailPopoverProbe({
      page,
      cdp,
      baseUrl,
      dataset,
      coveredSurfaces,
      scenarioTraces,
      leakProbes,
    })
    await runThemeSwitchProbe({ page, cdp, coveredSurfaces, scenarioTraces })
    await runServerRailFolderProbe({ page, cdp, dataset, coveredSurfaces, scenarioTraces })

    const geom = await runServerResizeAndDragProbes({
      page,
      cdp,
      dataset,
      coveredSurfaces,
      scenarioTraces,
      leakProbes,
    })
    resizeGeometry = geom.resizeGeometry
    sidebarDragGeometry = geom.sidebarDragGeometry

    await runMemberProfileCardProbe({ page, cdp, coveredSurfaces, scenarioTraces, leakProbes })

    const forumAndDm = await runMemberForumAndDmProbes({
      page,
      cdp,
      dataset,
      coveredSurfaces,
      scenarioTraces,
      runDocsSheetProbeFn: runDocsSheetProbe,
    })
    docsSheetProbe = forumAndDm.docsSheetProbe

    await runHomeModuleRoutesProbe({ page, cdp, baseUrl, coveredSurfaces, scenarioTraces })

    await runMobileViewportNavigation({
      page,
      cdp,
      baseUrl,
      dataset,
      coveredSurfaces,
      scenarioTraces,
    })
  } finally {
    await closeRuntimeProbeBrowser(page, browser)
  }

  const uncoveredSurfaces = ALL_DECLARED_SURFACES.filter(s => !coveredSurfaces.has(s))

  return {
    webUrl: baseUrl,
    runtimeErrors,
    cssomAnalysis,
    communityBootBundle,
    communityBootApis,
    scalingProbes,
    leakProbes,
    resizeGeometry,
    sidebarDragGeometry,
    docsSheetProbe,
    scenarioTraces,
    surfaceCoverage: {
      declared: ALL_DECLARED_SURFACES.length,
      covered: [...coveredSurfaces].sort(),
      uncovered: uncoveredSurfaces,
      coveragePercent: Math.round((coveredSurfaces.size / ALL_DECLARED_SURFACES.length) * 1000) / 10,
    },
  }
}
