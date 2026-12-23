import { chromium } from 'playwright'
import { api } from '../client.mjs'
import { COMMUNITY_CONTRACT_VERSION } from '../community-contract.mjs'
import { round2, sanitizeAttributionText } from './attribution-sanitize.mjs'
import { parseCookiesForContext } from './auth.mjs'
import {
  attachNetworkTracker,
  evaluateVisualCommitReady,
  extractInpMs,
  extractLoafSummary,
  filterEntriesSince,
  installRouteBenchObserver,
  mergeApiRequests,
  summarizeSwitchNetwork,
} from './browser-observer.mjs'
import { MOBILE_PROFILE, NETWORK_PROFILES } from './constants.mjs'
import { runDiagnosticCpuProfile } from './cpu-profile.mjs'
import { sampleDomBreakdown } from './dom-memory.mjs'
import { extractLoafAttribution } from './loaf-attribution.mjs'
import {
  VIRTUAL_SCROLL_CONTAINERS,
  scrollVirtualizedListToTarget,
} from './virtual-scroll.mjs'
import {
  prepareRouteSwitchTarget,
  waitConversationInteractive,
  waitNextPaint,
} from './route-targets.mjs'

export {
  attachNetworkTracker,
  evaluateVisualCommitReady,
  extractInpMs,
  extractLoafSummary,
  filterEntriesSince,
  summarizeSwitchNetwork,
}

async function samplePageResources(cdp, page, { includeDomBreakdown = false } = {}) {
  const [{ metrics }, domSample] = await Promise.all([
    cdp.send('Performance.getMetrics'),
    includeDomBreakdown
      ? sampleDomBreakdown(page)
      : page.evaluate(() => ({ totalNodes: document.getElementsByTagName('*').length })),
  ])
  const map = new Map(metrics.map(item => [item.name, item.value]))
  const heapBytes = Number(map.get('JSHeapUsedSize') ?? 0)
  return {
    cdpTimestampSec: Number(map.get('Timestamp') ?? 0),
    jsHeapUsedBytes: Math.round(heapBytes),
    jsHeapUsedMb: round2(heapBytes / (1024 * 1024)),
    cdpNodes: Math.round(Number(map.get('Nodes') ?? 0)),
    jsEventListeners: Math.round(Number(map.get('JSEventListeners') ?? 0)),
    domNodes: domSample?.totalNodes ?? 0,
    ...(includeDomBreakdown && domSample ? { domBreakdown: domSample } : {}),
  }
}

export async function verifyFixturePresent({ baseUrl, viewerAccount, topology, timeoutMs = 15000 }) {
  const res = await api(baseUrl, viewerAccount, '/api/community/servers', {
    communityContractVersion: COMMUNITY_CONTRACT_VERSION,
    timeoutMs,
  })
  if (!res.ok || res.parseError || res.protocolError || !Array.isArray(res.data?.servers)) {
    throw new Error(`Preflight GET /api/community/servers failed (HTTP ${res.status}); verify static-session auth and target server health`)
  }
  const anchorServerId = topology.hotTargets.anchor.serverId
  const found = res.data.servers.some(server => server?.id === anchorServerId)
  if (!found) {
    throw new Error(
      `High-cardinality route-bench fixture (${anchorServerId}, scale=${topology.scale}) is missing on ${baseUrl}. ` +
      `Seed locally first: pnpm --filter @alook/benchmark exec tsx src/cli.mjs seed-route-bench --target <staging|local> --scale ${topology.scale}`,
    )
  }
  return { serverCount: res.data.servers.length }
}

async function openFreshBenchSession({
  browser,
  baseUrl,
  viewerAccount,
  topology,
  timeoutMs,
  mobile = false,
  networkProfile = 'none',
  serviceWorkers = 'allow',
}) {
  const contextOptions = mobile
    ? {
        viewport: { ...MOBILE_PROFILE.viewport },
        deviceScaleFactor: MOBILE_PROFILE.deviceScaleFactor,
        hasTouch: MOBILE_PROFILE.hasTouch,
        isMobile: MOBILE_PROFILE.isMobile,
        serviceWorkers,
      }
    : {
        viewport: { width: 1440, height: 900 },
        serviceWorkers,
      }
  const context = await browser.newContext(contextOptions)
  await context.addCookies(parseCookiesForContext(viewerAccount.cookie, baseUrl))
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', err => pageErrors.push(err.message))
  await installRouteBenchObserver(page)

  const cdp = await context.newCDPSession(page)
  await cdp.send('Performance.enable')
  await cdp.send('Network.enable')
  if (mobile) {
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: MOBILE_PROFILE.cpuThrottleRate })
  }
  const netPreset = NETWORK_PROFILES[networkProfile] ?? null
  if (netPreset) {
    await cdp.send('Network.emulateNetworkConditions', netPreset)
  }
  const network = attachNetworkTracker(cdp)

  const anchor = topology.hotTargets.anchor
  await page.goto(`${baseUrl}/c/channels/${encodeURIComponent(anchor.serverId)}/${encodeURIComponent(anchor.channelId)}`, {
    waitUntil: 'domcontentloaded',
    timeout: timeoutMs,
  })
  if (!mobile) {
    const anchorServerSelector = `[data-testid="community-server-icon-${anchor.serverId}"]`
    await scrollVirtualizedListToTarget(page, {
      containerSelector: VIRTUAL_SCROLL_CONTAINERS.serverRail,
      targetSelector: anchorServerSelector,
      targetLocator: page.locator(anchorServerSelector).first(),
      timeoutMs,
    })
  }
  await waitConversationInteractive(page, {
    channelId: anchor.channelId,
    pathFragment: `/c/channels/${anchor.serverId}/${anchor.channelId}`,
    timeoutMs,
  })

  return {
    context,
    page,
    cdp,
    network,
    pageErrors,
    async close() {
      network.detach()
      if (mobile) {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {})
      }
      if (netPreset) {
        await cdp.send('Network.emulateNetworkConditions', {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        }).catch(() => {})
      }
      await context.close()
    },
  }
}

async function settleTargetBeforeClick(page, { locator, targetSelector, scrollContainerSelector, timeoutMs }) {
  if (scrollContainerSelector) {
    await scrollVirtualizedListToTarget(page, {
      containerSelector: scrollContainerSelector,
      targetSelector,
      targetLocator: locator,
      timeoutMs,
    })
  } else {
    await locator.waitFor({ state: 'visible', timeout: timeoutMs })
    await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs })
  }
  await waitNextPaint(page)
}

function buildRouteSampleSuccess({
  routeType,
  mode,
  sampleIndex,
  targetId,
  mergedRequests,
  clickToPaintMs,
  clickToInteractiveMs,
  inpMs,
  loaf,
  loafAttribution,
  beforeMetrics,
  afterMetrics,
}) {
  const networkSummary = summarizeSwitchNetwork(mergedRequests)
  const apiOnlyRequests = mergedRequests.filter(r => r.category !== 'static')
  const ttfbValues = apiOnlyRequests.map(r => r.ttfbMs).filter(v => typeof v === 'number' && Number.isFinite(v))
  return {
    ok: true,
    routeType,
    mode,
    sampleIndex,
    targetId,
    apiTtfbMaxMs: ttfbValues.length > 0 ? Math.max(...ttfbValues) : null,
    apiRequests: mergedRequests,
    apiRequestCount: networkSummary.apiRequestCount,
    staticAssetCount: networkSummary.staticAssetCount,
    duplicateRequestCount: networkSummary.duplicateRequestCount,
    duplicateRequests: networkSummary.duplicateRequests,
    sequentialWaterfallMs: networkSummary.sequentialWaterfallMs,
    d1RowsRead: networkSummary.d1RowsRead,
    clickToPaintMs,
    inpMs,
    loafCount: loaf.count,
    loafMaxMs: round2(loaf.maxMs),
    loafBlockingMs: round2(loaf.blockingMs),
    loafAttribution,
    clickToInteractiveMs,
    beforeMetrics,
    afterMetrics,
    heapDeltaMb: round2(afterMetrics.jsHeapUsedMb - beforeMetrics.jsHeapUsedMb),
    domNodesDelta: afterMetrics.domNodes - beforeMetrics.domNodes,
    cdpNodesDelta: afterMetrics.cdpNodes - beforeMetrics.cdpNodes,
    jsEventListenersDelta: afterMetrics.jsEventListeners - beforeMetrics.jsEventListeners,
  }
}

function buildRouteSampleFailure({ routeType, mode, sampleIndex, targetId, error, beforeMetrics }) {
  return {
    ok: false,
    routeType,
    mode,
    sampleIndex,
    targetId,
    error: error instanceof Error ? error.message : String(error),
    apiTtfbMaxMs: null,
    apiRequests: [],
    apiRequestCount: 0,
    staticAssetCount: 0,
    duplicateRequestCount: 0,
    duplicateRequests: [],
    sequentialWaterfallMs: null,
    d1RowsRead: null,
    clickToPaintMs: null,
    inpMs: null,
    loafCount: 0,
    loafMaxMs: null,
    loafBlockingMs: null,
    loafAttribution: null,
    clickToInteractiveMs: null,
    beforeMetrics,
    afterMetrics: null,
    heapDeltaMb: null,
    domNodesDelta: null,
    cdpNodesDelta: null,
    jsEventListenersDelta: null,
  }
}

async function clickMeasured({
  session,
  routeType,
  mode,
  sampleIndex,
  targetId,
  locator,
  targetSelector,
  scrollContainerSelector,
  targetPathFragment,
  targetChannelId,
  surfaceKind,
  waitReady,
  timeoutMs,
}) {
  const { page, cdp, network } = session
  await settleTargetBeforeClick(page, { locator, targetSelector, scrollContainerSelector, timeoutMs })

  const beforeMetrics = await samplePageResources(cdp, page, { includeDomBreakdown: false })
  network.reset(beforeMetrics.cdpTimestampSec)

  const clickTs = await page.evaluate(
    (opts) => window.__ROUTE_BENCH__.markSwitchStart(opts),
    { targetPathFragment, targetChannelId, surfaceKind },
  )

  try {
    await locator.click({ timeout: timeoutMs })
    const interactiveTs = await waitReady()
    await page.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => setTimeout(resolve, 20))
    }))
    const collected = await page.evaluate(ts => window.__ROUTE_BENCH__.collectSince(ts), clickTs)
    const afterMetrics = await samplePageResources(cdp, page, { includeDomBreakdown: true })
    const mergedRequests = mergeApiRequests(network.drain(), collected.resources, clickTs)
    const paintTs = typeof collected.firstPaintTs === 'number' && collected.firstPaintTs >= clickTs
      ? collected.firstPaintTs
      : interactiveTs

    return buildRouteSampleSuccess({
      routeType,
      mode,
      sampleIndex,
      targetId,
      mergedRequests,
      clickToPaintMs: round2(Math.max(0, paintTs - clickTs)),
      clickToInteractiveMs: round2(Math.max(0, interactiveTs - clickTs)),
      inpMs: round2(extractInpMs(collected.events, clickTs)),
      loaf: extractLoafSummary(collected.loafs, clickTs),
      loafAttribution: extractLoafAttribution(collected.loafs, clickTs),
      beforeMetrics,
      afterMetrics,
    })
  } catch (error) {
    network.drain()
    return buildRouteSampleFailure({ routeType, mode, sampleIndex, targetId, error, beforeMetrics })
  }
}

export async function measureWarmReloadSample({
  session,
  routeType,
  sampleIndex,
  targetId,
  waitReady,
  timeoutMs,
}) {
  const { page, cdp, network } = session
  const beforeMetrics = await samplePageResources(cdp, page, { includeDomBreakdown: false })
  network.reset(beforeMetrics.cdpTimestampSec)
  const navStartWall = performance.now()

  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs })
    const interactiveTs = await waitReady()
    await page.evaluate(() => new Promise(resolve => {
      requestAnimationFrame(() => setTimeout(resolve, 20))
    }))
    const collected = await page.evaluate(() => window.__ROUTE_BENCH__.collectSince(0))
    const afterMetrics = await samplePageResources(cdp, page, { includeDomBreakdown: true })
    const mergedRequests = mergeApiRequests(network.drain(), collected.resources, 0)
    const wallDurationMs = round2(Math.max(0, performance.now() - navStartWall))
    const clickToInteractiveMs = typeof interactiveTs === 'number' && Number.isFinite(interactiveTs) && interactiveTs > 0
      ? round2(interactiveTs)
      : wallDurationMs
    const rawPaintMs = typeof collected.firstPaintTs === 'number' && Number.isFinite(collected.firstPaintTs) && collected.firstPaintTs > 0
      ? collected.firstPaintTs
      : (typeof collected.fcpTs === 'number' && Number.isFinite(collected.fcpTs) && collected.fcpTs > 0
          ? collected.fcpTs
          : null)
    const clickToPaintMs = rawPaintMs !== null ? round2(rawPaintMs) : clickToInteractiveMs

    return buildRouteSampleSuccess({
      routeType,
      mode: 'warm-reload',
      sampleIndex,
      targetId,
      mergedRequests,
      clickToPaintMs,
      clickToInteractiveMs,
      inpMs: 0,
      loaf: extractLoafSummary(collected.loafs, 0),
      loafAttribution: extractLoafAttribution(collected.loafs, 0),
      beforeMetrics,
      afterMetrics,
    })
  } catch (error) {
    network.drain()
    return buildRouteSampleFailure({ routeType, mode: 'warm-reload', sampleIndex, targetId, error, beforeMetrics })
  }
}

async function runSingleRouteSample({ session, routeType, mode, sampleIndex, target, topology, timeoutMs, mobile = false }) {
  const prepared = await prepareRouteSwitchTarget({ session, routeType, target, topology, timeoutMs, mobile })
  return clickMeasured({
    session,
    routeType,
    mode,
    sampleIndex,
    ...prepared,
    timeoutMs,
  })
}

async function runDiagnosticSwitchForRoute({ session, routeType, target, topology, timeoutMs, mobile = false }) {
  const fallbackTargetId = targetIdForRoute(routeType, target)
  try {
    const prepared = await prepareRouteSwitchTarget({ session, routeType, target, topology, timeoutMs, mobile })
    await settleTargetBeforeClick(session.page, {
      locator: prepared.locator,
      targetSelector: prepared.targetSelector,
      scrollContainerSelector: prepared.scrollContainerSelector,
      timeoutMs,
    })
    const profile = await runDiagnosticCpuProfile({
      cdp: session.cdp,
      timeoutMs,
      runSwitch: async () => {
        const t0 = performance.now()
        await prepared.locator.click({ timeout: timeoutMs })
        await prepared.waitReady()
        return { clickToInteractiveMs: round2(performance.now() - t0) }
      },
    })
    return {
      targetId: prepared.targetId,
      ...profile,
    }
  } catch (error) {
    return {
      targetId: fallbackTargetId,
      ok: false,
      error: sanitizeAttributionText(error instanceof Error ? error.message : String(error), { maxLength: 300 }),
      switchMs: null,
      sampleCount: 0,
      totalProfileMs: 0,
      activeCpuMs: 0,
      idleMs: 0,
      hotFunctions: [],
    }
  }
}

export function planRouteBenchTargetSequence({ targets, coldSamples, warmSamples }) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('targets must be a non-empty array')
  }
  const coldPlan = []
  const visitedIndices = new Set()
  let hydratedIndices = []

  for (let i = 0; i < coldSamples; i++) {
    const targetIndex = i % targets.length
    const recycleContext = visitedIndices.has(targetIndex)
    if (recycleContext) {
      visitedIndices.clear()
      hydratedIndices = []
    }
    visitedIndices.add(targetIndex)
    hydratedIndices.push(targetIndex)
    coldPlan.push({
      sampleIndex: i,
      targetIndex,
      target: targets[targetIndex],
      recycleContext,
    })
  }

  const warmPoolIndices = hydratedIndices.length > 0 ? hydratedIndices : [0]
  const warmPlan = []
  for (let i = 0; i < warmSamples; i++) {
    const targetIndex = warmPoolIndices[i % warmPoolIndices.length]
    warmPlan.push({
      sampleIndex: i,
      targetIndex,
      target: targets[targetIndex],
    })
  }

  return {
    coldPlan,
    warmPlan,
    hydratedIndices: [...warmPoolIndices],
  }
}

function targetIdForRoute(routeType, target) {
  if (!target) return null
  if (routeType === 'server') return target.serverId ?? null
  if (routeType === 'text') return target.channelId ?? null
  if (routeType === 'forum') return target.forumId ?? null
  if (routeType === 'post') return target.postId ?? null
  if (routeType === 'dm') return target.dmId ?? null
  if (routeType === 'thread') return target.threadId ?? null
  return null
}

export async function runRouteBenchBrowser({
  baseUrl,
  viewerAccount,
  topology,
  routes,
  coldSamples,
  warmSamples,
  warmReloadSamples = 0,
  timeoutMs = 30000,
  headless = true,
  mobile = false,
  networkProfile = 'none',
  serviceWorkers = 'allow',
  cpuProfile = true,
  executablePath,
  onSample,
  onState,
}) {
  const browser = await chromium.launch({
    headless,
    ...(executablePath ? { executablePath } : {}),
    args: [
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  })

  const browserVersion = browser.version()
  const samples = []
  const cpuProfiles = {}
  let totalPageErrors = 0
  let initialMetrics = null
  let finalMetrics = null
  let peakJsHeapUsedMb = 0
  let peakDomNodes = 0
  let peakCdpNodes = 0
  let peakJsEventListeners = 0
  let initialDomBreakdown = null
  let peakDomBreakdown = null
  let finalDomBreakdown = null

  const trackMetrics = (m) => {
    if (!m) return
    if (initialMetrics === null) initialMetrics = m
    finalMetrics = m
    if (m.jsHeapUsedMb > peakJsHeapUsedMb) peakJsHeapUsedMb = m.jsHeapUsedMb
    if (m.domNodes > peakDomNodes) peakDomNodes = m.domNodes
    if (m.cdpNodes > peakCdpNodes) peakCdpNodes = m.cdpNodes
    if (typeof m.jsEventListeners === 'number' && m.jsEventListeners > peakJsEventListeners) {
      peakJsEventListeners = m.jsEventListeners
    }
    if (m.domBreakdown) {
      if (initialDomBreakdown === null) initialDomBreakdown = m.domBreakdown
      finalDomBreakdown = m.domBreakdown
      if (!peakDomBreakdown || m.domBreakdown.totalNodes >= peakDomBreakdown.totalNodes) {
        peakDomBreakdown = m.domBreakdown
      }
    }
  }

  const snapshotPeaks = () => ({
    peakJsHeapUsedMb,
    peakDomNodes,
    peakCdpNodes,
    peakJsEventListeners,
    initialJsHeapUsedMb: initialMetrics?.jsHeapUsedMb ?? null,
    finalJsHeapUsedMb: finalMetrics?.jsHeapUsedMb ?? null,
    initialDomNodes: initialMetrics?.domNodes ?? null,
    finalDomNodes: finalMetrics?.domNodes ?? null,
    initialCdpNodes: initialMetrics?.cdpNodes ?? null,
    finalCdpNodes: finalMetrics?.cdpNodes ?? null,
    initialJsEventListeners: initialMetrics?.jsEventListeners ?? null,
    finalJsEventListeners: finalMetrics?.jsEventListeners ?? null,
    initialDomBreakdown,
    peakDomBreakdown,
    finalDomBreakdown,
  })

  let session = null
  const emitState = (patch = {}) => {
    onState?.({
      browserVersion,
      pageErrors: totalPageErrors + (session?.pageErrors?.length ?? 0),
      peaks: snapshotPeaks(),
      cpuProfiles: { ...cpuProfiles },
      ...patch,
    })
  }

  try {
    const openSession = () => openFreshBenchSession({
      browser,
      baseUrl,
      viewerAccount,
      topology,
      timeoutMs,
      mobile,
      networkProfile,
      serviceWorkers,
    })

    emitState({ phase: 'open-session', routeType: null, mode: null, sampleIndex: null, targetId: null })
    session = await openSession()
    trackMetrics(await samplePageResources(session.cdp, session.page, { includeDomBreakdown: true }))
    emitState({ phase: 'session-ready', routeType: null, mode: null, sampleIndex: null, targetId: null })

    for (let routeIdx = 0; routeIdx < routes.length; routeIdx++) {
      const routeType = routes[routeIdx]
      const targets = topology.hotTargets[routeType]
      if (!Array.isArray(targets) || targets.length === 0) {
        throw new Error(`No hot targets defined for routeType "${routeType}"`)
      }

      // Recycle browser context between route types so every route's cold samples start genuinely cold.
      if (routeIdx > 0 && session) {
        totalPageErrors += session.pageErrors.length
        await session.close()
        session = null
        emitState({ phase: 'recycle-session', routeType, mode: 'cold', sampleIndex: 0, targetId: null })
        session = await openSession()
      }

      const plan = planRouteBenchTargetSequence({ targets, coldSamples, warmSamples })
      const hydratedTargetsInCurrentContext = []

      for (const step of plan.coldPlan) {
        const targetId = targetIdForRoute(routeType, step.target)
        if (step.recycleContext) {
          totalPageErrors += session.pageErrors.length
          await session.close()
          session = null
          emitState({ phase: 'recycle-session', routeType, mode: 'cold', sampleIndex: step.sampleIndex, targetId })
          session = await openSession()
          hydratedTargetsInCurrentContext.length = 0
        }
        emitState({ phase: 'route-sample', routeType, mode: 'cold', sampleIndex: step.sampleIndex, targetId })
        const sample = await runSingleRouteSample({
          session,
          routeType,
          mode: 'cold',
          sampleIndex: step.sampleIndex,
          target: step.target,
          topology,
          timeoutMs,
          mobile,
        })
        trackMetrics(sample.beforeMetrics)
        trackMetrics(sample.afterMetrics)
        samples.push(sample)
        onSample?.(sample)
        emitState({ phase: 'route-sample', routeType, mode: 'cold', sampleIndex: step.sampleIndex, targetId })
        if (sample.ok && !hydratedTargetsInCurrentContext.includes(step.target)) {
          hydratedTargetsInCurrentContext.push(step.target)
        }
      }

      const warmTargets = hydratedTargetsInCurrentContext.length > 0
        ? hydratedTargetsInCurrentContext
        : [targets[plan.hydratedIndices[0] ?? 0]]
      for (let i = 0; i < warmSamples; i++) {
        const target = warmTargets[i % warmTargets.length]
        const targetId = targetIdForRoute(routeType, target)
        emitState({ phase: 'route-sample', routeType, mode: 'warm', sampleIndex: i, targetId })
        const sample = await runSingleRouteSample({
          session,
          routeType,
          mode: 'warm',
          sampleIndex: i,
          target,
          topology,
          timeoutMs,
          mobile,
        })
        trackMetrics(sample.beforeMetrics)
        trackMetrics(sample.afterMetrics)
        samples.push(sample)
        onSample?.(sample)
        emitState({ phase: 'route-sample', routeType, mode: 'warm', sampleIndex: i, targetId })
      }

      if (warmReloadSamples > 0) {
        const reloadTarget = warmTargets[0]
        const preparedReload = await prepareRouteSwitchTarget({
          session,
          routeType,
          target: reloadTarget,
          topology,
          timeoutMs,
          mobile,
        })
        await settleTargetBeforeClick(session.page, {
          locator: preparedReload.locator,
          targetSelector: preparedReload.targetSelector,
          scrollContainerSelector: preparedReload.scrollContainerSelector,
          timeoutMs,
        })
        await preparedReload.locator.click({ timeout: timeoutMs })
        await preparedReload.waitReady()

        for (let i = 0; i < warmReloadSamples; i++) {
          emitState({ phase: 'route-sample', routeType, mode: 'warm-reload', sampleIndex: i, targetId: preparedReload.targetId })
          const sample = await measureWarmReloadSample({
            session,
            routeType,
            sampleIndex: i,
            targetId: preparedReload.targetId,
            waitReady: preparedReload.waitReady,
            timeoutMs,
          })
          trackMetrics(sample.beforeMetrics)
          trackMetrics(sample.afterMetrics)
          samples.push(sample)
          onSample?.(sample)
          emitState({ phase: 'route-sample', routeType, mode: 'warm-reload', sampleIndex: i, targetId: preparedReload.targetId })
        }
      }

      if (cpuProfile !== false) {
        const diagTarget = warmTargets[0]
        const diagTargetId = targetIdForRoute(routeType, diagTarget)
        emitState({ phase: 'cpu-profile', routeType, mode: 'diagnostic', sampleIndex: 0, targetId: diagTargetId })
        cpuProfiles[routeType] = await runDiagnosticSwitchForRoute({
          session,
          routeType,
          target: diagTarget,
          topology,
          timeoutMs,
          mobile,
        })
        emitState({ phase: 'cpu-profile', routeType, mode: 'diagnostic', sampleIndex: 0, targetId: diagTargetId })
      }
    }

    totalPageErrors += session.pageErrors.length
    const finalPeaks = snapshotPeaks()
    emitState({ phase: 'completed', routeType: null, mode: null, sampleIndex: null, targetId: null })
    return {
      browserVersion,
      pageErrors: totalPageErrors,
      samples,
      peaks: finalPeaks,
      cpuProfiles,
    }
  } finally {
    emitState()
    if (session) await session.close().catch(() => {})
    await browser.close().catch(() => {})
  }
}
