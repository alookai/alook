import {
  analyzeBootApis,
  analyzeBootBundle,
  analyzeListScaling,
  analyzeLiveCssom,
  collectBootJsChunks,
  collectLiveCssomSnapshot,
  settleFrames,
} from '../lib.mjs'
import {
  COLD_SWITCH_WATERFALL_BUDGET,
  COMMUNITY_BOOT_API_BUDGET,
  COMMUNITY_BOOT_API_RULE_IDS,
  COMMUNITY_BOOT_BUNDLE_RULE_ID,
  COMMUNITY_BOOT_JS_BUDGET,
  COMMUNITY_LIVE_ROOT_HAS_PATTERN,
  COMMUNITY_UNRELATED_CONTAINER_PATTERN,
} from '../config.mjs'
import {
  analyzeColdChannelSwitchFloor,
  collectApiRequestsDuring,
} from './journey-floor-analyzers.mjs'
import {
  waitForPainted,
  withAlookCdpTrace,
} from './shell-and-channel-probes.mjs'

export async function collectCommunityBootJsChunks(page) {
  return collectBootJsChunks(page, {
    chunkPrefix: '/_next/static/chunks/',
    chunkExtension: '.js',
  })
}

export async function collectMessageListScalingSnapshot(page, channelId = null) {
  return page.evaluate((cid) => {
    const surface = cid
      ? document.querySelector(`[data-slot="community-conversation-surface"][data-channel-id="${cid}"]`)
      : document.querySelector('[data-slot="community-conversation-surface"]')
    const scroller = surface?.querySelector('[data-testid="community-message-scroller"]')
      ?? document.querySelector('[data-testid="community-message-scroller"]')
    return {
      domNodes: scroller ? scroller.getElementsByTagName('*').length : 0,
      mountedRows: scroller ? scroller.querySelectorAll('[data-msg-id]').length : 0,
    }
  }, channelId)
}

export function isColdSwitchBackgroundRequest(req, { baseOrigin, serverId, channelId }) {
  try {
    const parsed = new URL(req.url())
    if (parsed.origin !== baseOrigin) return false
    const method = req.method()
    if (method === 'PUT' && parsed.pathname === `/api/community/channels/${channelId}/read`) {
      return true
    }
    if (method !== 'GET') return false
    return (
      parsed.pathname === `/api/community/channels/${channelId}/pins`
      || parsed.pathname === `/api/community/channels/${channelId}/permissions`
      || parsed.pathname === `/api/community/servers/${serverId}/forum-counts`
    )
  } catch {
    return false
  }
}

export function createColdSwitchBackgroundDrain(
  page,
  { baseOrigin, serverId, channelId, maxWaitMs = 1_500 },
) {
  const canListen = typeof page?.on === 'function' && typeof page?.off === 'function'
  if (!canListen) {
    return {
      drain: async () => ({ drained: 0, timedOut: false }),
      detach: () => {},
    }
  }
  const inFlight = new Set()
  let trackedTotal = 0
  let resolveDrained = null
  let detached = false
  const onRequest = req => {
    if (!isColdSwitchBackgroundRequest(req, { baseOrigin, serverId, channelId })) return
    inFlight.add(req)
    trackedTotal += 1
  }
  const onSettled = req => {
    if (!inFlight.delete(req)) return
    if (inFlight.size === 0 && resolveDrained) {
      const done = resolveDrained
      resolveDrained = null
      done()
    }
  }
  page.on('request', onRequest)
  page.on('requestfinished', onSettled)
  page.on('requestfailed', onSettled)
  const detach = () => {
    if (detached) return
    detached = true
    page.off('request', onRequest)
    page.off('requestfinished', onSettled)
    page.off('requestfailed', onSettled)
  }
  const drain = async () => {
    if (inFlight.size === 0) {
      detach()
      return { drained: trackedTotal, timedOut: false }
    }
    let timer = null
    let timedOut = false
    try {
      await new Promise(resolve => {
        resolveDrained = resolve
        timer = setTimeout(() => {
          timedOut = inFlight.size > 0
          resolveDrained = null
          resolve()
        }, maxWaitMs)
      })
    } finally {
      if (timer !== null) clearTimeout(timer)
      detach()
    }
    return { drained: trackedTotal, timedOut }
  }
  return { drain, detach }
}

export async function runBootAndScalingProbes({
  page,
  cdp = null,
  baseUrl,
  dataset,
  coveredSurfaces,
  scalingProbes,
  scenarioTraces = null,
  withCdpTraceFn = withAlookCdpTrace,
  waitForPaintedFn = waitForPainted,
  settleFramesFn = settleFrames,
  collectLiveCssomFn = collectLiveCssomSnapshot,
  nowFn = () => performance.now(),
}) {
  const smallUrl = `${baseUrl}/c/channels/${dataset.serverA.id}/${dataset.serverA.smallCh}`
  const baseOrigin = new URL(baseUrl).origin
  const bootApiRequests = await collectApiRequestsDuring(page, baseOrigin, async () => {
    await page.goto(smallUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
    await waitForPaintedFn(page, dataset.serverA.smallCh, 5)
    await settleFramesFn(page, 4)
  })
  const bootChunks = await collectCommunityBootJsChunks(page)
  const communityBootBundle = analyzeBootBundle({
    route: '/c',
    chunks: bootChunks,
    budget: COMMUNITY_BOOT_JS_BUDGET,
    ruleId: COMMUNITY_BOOT_BUNDLE_RULE_ID,
  })
  const communityBootApis = analyzeBootApis({
    route: '/c/channels/*',
    requests: bootApiRequests,
    budget: COMMUNITY_BOOT_API_BUDGET,
    apiLabel: '/api/community/*',
    ruleIds: COMMUNITY_BOOT_API_RULE_IDS,
  })
  const smallSnap = await collectMessageListScalingSnapshot(page, dataset.serverA.smallCh)

  const largeChannelRowSelector = `[data-testid="community-channel-row-${dataset.serverA.largeCh}"]`
  await page.locator(largeChannelRowSelector).waitFor({ state: 'visible', timeout: 30000 })

  let coldSwitchRequests = []
  const coldSwitchBgDrain = createColdSwitchBackgroundDrain(page, {
    baseOrigin,
    serverId: dataset.serverA.id,
    channelId: dataset.serverA.largeCh,
  })
  const runColdSwitch = async () => {
    let clickToPaintMs = 0
    let startMs = 0
    let paintEndMs = 0
    let fetchStartMs = null
    let fetchEndMs = null
    const targetMessagesPath = `/api/community/channels/${dataset.serverA.largeCh}/messages`
    const isTargetMessagesRequest = req => {
      try {
        const parsed = new URL(req.url())
        return req.method() === 'GET' && parsed.origin === baseOrigin && parsed.pathname === targetMessagesPath
      } catch {
        return false
      }
    }
    const onColdRequest = req => {
      if (fetchStartMs === null && isTargetMessagesRequest(req)) fetchStartMs = nowFn()
    }
    const onColdRequestDone = req => {
      if (fetchStartMs !== null && fetchEndMs === null && isTargetMessagesRequest(req)) fetchEndMs = nowFn()
    }
    page.on('request', onColdRequest)
    page.on('requestfinished', onColdRequestDone)
    page.on('requestfailed', onColdRequestDone)
    try {
      coldSwitchRequests = await collectApiRequestsDuring(
        page,
        baseOrigin,
        async () => {
          startMs = nowFn()
          await page.locator(largeChannelRowSelector).click()
          await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
          paintEndMs = nowFn()
          clickToPaintMs = Math.max(0, paintEndMs - startMs)
          await settleFramesFn(page, 4)
        },
        { slicePreviousEntries: true },
      )
    } finally {
      page.off('request', onColdRequest)
      page.off('requestfinished', onColdRequestDone)
      page.off('requestfailed', onColdRequestDone)
    }
    const clickToFetchStartMs = fetchStartMs !== null ? fetchStartMs - startMs : null
    const messagesApiMs = fetchStartMs !== null && fetchEndMs !== null ? fetchEndMs - fetchStartMs : null
    const fetchEndToPaintMs = fetchEndMs !== null ? paintEndMs - fetchEndMs : null
    return analyzeColdChannelSwitchFloor({
      scenario: 'cold_channel_switch',
      clickToPaintMs,
      clickToFetchStartMs,
      messagesApiMs,
      fetchEndToPaintMs,
    })
  }
  try {
    if (cdp && Array.isArray(scenarioTraces)) {
      coveredSurfaces.add('cold_channel_switch')
      const { result: coldFloor, analysis } = await withCdpTraceFn(
        cdp,
        page,
        'cold_channel_switch',
        runColdSwitch,
        { confirmTimingBreach: false },
      )
      if (coldFloor) {
        analysis.coldChannelSwitchFloor = coldFloor
        analysis.hazards.push(...coldFloor.hazards)
      }
      scenarioTraces.push(analysis)
    } else {
      await runColdSwitch()
    }
    const coldSwitchWaterfall = analyzeBootApis({
      route: '/c/channels/* (cold switch)',
      requests: coldSwitchRequests,
      budget: COLD_SWITCH_WATERFALL_BUDGET,
      apiLabel: '/api/community/*',
      ruleIds: COMMUNITY_BOOT_API_RULE_IDS,
    })
    communityBootApis.serialWaterfalls.push(...coldSwitchWaterfall.serialWaterfalls)
    communityBootApis.errorResponses.push(...coldSwitchWaterfall.errorResponses)
    communityBootApis.hazards.push(...coldSwitchWaterfall.hazards)
    const largeSnap = await collectMessageListScalingSnapshot(page, dataset.serverA.largeCh)

    coveredSurfaces.add('channel_message_list')
    scalingProbes.push(
      analyzeListScaling({
        surface: 'channel_message_list',
        smallItems: dataset.smallCount,
        smallDomNodes: smallSnap.domNodes,
        smallMountedRows: smallSnap.mountedRows,
        largeItems: dataset.largeCount,
        largeDomNodes: largeSnap.domNodes,
        largeMountedRows: largeSnap.mountedRows,
      }),
    )

    coveredSurfaces.add('community_shell_cssom')
    const liveCssom = await collectLiveCssomFn(page, {
      rootHasPattern: COMMUNITY_LIVE_ROOT_HAS_PATTERN,
      unrelatedContainerPattern: COMMUNITY_UNRELATED_CONTAINER_PATTERN,
    })
    const cssomAnalysis = analyzeLiveCssom({
      route: '/c',
      rootHasRules: liveCssom.rootHasRules,
      leakedContainerRules: liveCssom.leakedContainerRules,
    })

    await coldSwitchBgDrain.drain()
    return { communityBootBundle, communityBootApis, cssomAnalysis }
  } finally {
    coldSwitchBgDrain.detach()
  }
}
