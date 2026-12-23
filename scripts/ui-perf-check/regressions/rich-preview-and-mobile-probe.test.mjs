import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  analyzeRichPreviewRevisitFloor,
  MOBILE_CPU_THROTTLE_RATE,
  MOBILE_VIEWPORT_METRICS,
  runMobileViewportNavigation,
} from '../runtime-probe.mjs'
import {
  analyzeListScaling,
  analyzeScenarioTrace,
  withCdpTrace,
} from '../lib.mjs'
import { alookConfig, RICH_PREVIEW_REVISIT_FLOOR_BUDGET } from '../config.mjs'
import { WARM_SWITCH_SKELETON_SELECTOR } from '../probes/journey-floor-analyzers.mjs'
import {
  collectMessageListScalingSnapshot,
  runWarmSwitchWithFloor,
} from '../probes/shell-and-channel-probes.mjs'

function makeTraceRecorder(events) {
  return async (_cdp, _page, scenario, fn) => {
    events.push(`trace:start:${scenario}`)
    await fn()
    events.push(`trace:end:${scenario}`)
    return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
  }
}

function createFakePage(events, { backCount = 1 } = {}) {
  const makeLocator = selector => ({
    first() { return this },
    async count() { return selector.includes('aria-label="Back"') ? backCount : 1 },
    async click() { events.push(`click:${selector}`) },
    async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
    async boundingBox() {
      events.push(`boundingBox:${selector}`)
      return { x: 0, y: 48, width: 390, height: 736 }
    },
  })
  return {
    async setViewportSize(size) { events.push(`viewport:${size.width}x${size.height}`) },
    async goto(url) { events.push(`goto:${url}`) },
    locator(selector) { return makeLocator(selector) },
    mouse: {
      async move(x, y) { events.push(`mouse.move:${x},${y}`) },
      async wheel(dx, dy) { events.push(`mouse.wheel:${dx},${dy}`) },
    },
  }
}

test('runMobileViewportNavigation applies CDP mobile metrics, touch emulation, 4x CPU throttle, real touch swipes, and resets cleanly in finally', async () => {
  const events = []
  const cdpCalls = []
  const page = createFakePage(events)
  const cdp = {
    async send(method, params) {
      cdpCalls.push({ method, params })
      events.push(`cdp:${method}`)
    },
  }
  const coveredSurfaces = new Set()
  const scenarioTraces = []

  await runMobileViewportNavigation({
    page,
    cdp,
    baseUrl: 'http://localhost:3000',
    dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large', betaCh: 'ch-beta' } },
    coveredSurfaces,
    scenarioTraces,
    waitForPaintedFn: async (_page, channelId, minRows) => { events.push(`waitForPainted:${channelId}:${minRows}`) },
    settleFramesFn: async (_page, frames) => { events.push(`settle:${frames}`) },
    withCdpTraceFn: makeTraceRecorder(events),
    touchStepDelayMs: 0,
  })

  assert.equal(coveredSurfaces.has('mobile_viewport'), true)
  assert.deepEqual(cdpCalls[0], {
    method: 'Emulation.setDeviceMetricsOverride',
    params: { ...MOBILE_VIEWPORT_METRICS },
  })
  assert.deepEqual(cdpCalls[1], {
    method: 'Emulation.setTouchEmulationEnabled',
    params: { enabled: true },
  })
  assert.deepEqual(cdpCalls[2], {
    method: 'Emulation.setCPUThrottlingRate',
    params: { rate: MOBILE_CPU_THROTTLE_RATE },
  })

  const touchEvents = cdpCalls.filter(c => c.method === 'Input.dispatchTouchEvent')
  assert.ok(touchEvents.length >= 12, `Expected real touch swipe sequence, got ${touchEvents.length} events`)
  assert.ok(touchEvents.some(e => e.params.type === 'touchStart'))
  assert.ok(touchEvents.some(e => e.params.type === 'touchMove'))
  assert.ok(touchEvents.some(e => e.params.type === 'touchEnd'))
  assert.equal(events.some(e => e.startsWith('mouse.wheel:')), false, 'must use touch swipe instead of desktop mouse.wheel when CDP is present')

  const resetSlice = cdpCalls.slice(-3)
  assert.deepEqual(resetSlice, [
    { method: 'Emulation.setCPUThrottlingRate', params: { rate: 1 } },
    { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false } },
    { method: 'Emulation.clearDeviceMetricsOverride', params: undefined },
  ])
  assert.equal(events.at(-1), 'viewport:1440x900')
})

test('runMobileViewportNavigation resets CDP emulation and desktop viewport even when navigation throws', async () => {
  const events = []
  const cdpCalls = []
  const page = createFakePage(events)
  page.goto = async () => { throw new Error('simulated mobile nav failure') }
  const cdp = {
    async send(method, params) {
      cdpCalls.push({ method, params })
    },
  }

  await assert.rejects(
    () => runMobileViewportNavigation({
      page,
      cdp,
      baseUrl: 'http://localhost:3000',
      dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large', betaCh: 'ch-beta' } },
      coveredSurfaces: new Set(),
      scenarioTraces: [],
      waitForPaintedFn: async () => {},
      settleFramesFn: async () => {},
      withCdpTraceFn: makeTraceRecorder(events),
      touchStepDelayMs: 0,
    }),
    /simulated mobile nav failure/,
  )

  const resetSlice = cdpCalls.slice(-3)
  assert.deepEqual(resetSlice, [
    { method: 'Emulation.setCPUThrottlingRate', params: { rate: 1 } },
    { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false } },
    { method: 'Emulation.clearDeviceMetricsOverride', params: undefined },
  ])
  assert.equal(events.at(-1), 'viewport:1440x900')
})

test('analyzeRichPreviewRevisitFloor enforces observed preview, 0 skeleton flash, 0 iframe remount, and 0 blocking preview requests', () => {
  const clean = analyzeRichPreviewRevisitFloor({
    scenario: 'warm_channel_switch',
    observedPreviewCount: 1,
    requireObservedPreview: true,
    skeletonCount: 0,
    iframeRemountCount: 0,
    blockingPreviewRequests: [],
  })
  assert.equal(clean.hazards.length, 0)

  const vacuous = analyzeRichPreviewRevisitFloor({
    scenario: 'warm_channel_switch',
    observedPreviewCount: 0,
    requireObservedPreview: true,
  })
  assert.deepEqual(vacuous.hazards.map(h => h.ruleId), ['runtime-rich-preview-revisit-not-observed'])

  const regressed = analyzeRichPreviewRevisitFloor({
    scenario: 'warm_channel_switch',
    observedPreviewCount: 1,
    requireObservedPreview: true,
    skeletonCount: 2,
    iframeRemountCount: 1,
    blockingPreviewRequests: ['/api/community/attachments/att_1/content'],
  })
  assert.deepEqual(
    regressed.hazards.map(h => h.ruleId),
    [
      'runtime-rich-preview-revisit-skeleton-flash',
      'runtime-rich-preview-revisit-iframe-remount',
      'runtime-rich-preview-revisit-blocking-fetch',
    ],
  )
})

test('runWarmSwitchWithFloor wires preview skeleton, preview-token requests, iframe remounts, and fail-closed 0-preview check', async () => {
  const makeInstrumentedPage = ({ previewSkeletonCount = 0, iframeRemountCount = 0, observedPreviewCount = 1 } = {}) => {
    const emitter = new EventEmitter()
    emitter.evaluate = async (_fn, arg) => {
      if (typeof arg === 'string') {
        if (arg.startsWith('warm-switch-preview-skeleton:')) return previewSkeletonCount
        if (arg.startsWith('warm-switch-iframe:')) {
          return {
            disconnectedCount: iframeRemountCount,
            connectedCount: iframeRemountCount,
            remountCount: iframeRemountCount,
            observedPreviewCount,
          }
        }
        return 0
      }
      return undefined
    }
    return emitter
  }

  const withTrace = async (_cdp, _page, scenario, fn) => {
    await fn()
    return { result: undefined, analysis: { scenario, metrics: {}, hazards: [] } }
  }

  // 1. Fail closed when expectRichPreview=true and 0 previews were observed
  const emptyPage = makeInstrumentedPage({ observedPreviewCount: 0 })
  const emptyAnalysis = await runWarmSwitchWithFloor({
    cdp: {},
    page: emptyPage,
    scenario: 'warm_channel_switch',
    expectRichPreview: true,
    withCdpTraceFn: withTrace,
    fn: async () => {},
  })
  assert.deepEqual(
    emptyAnalysis.hazards.map(h => h.ruleId),
    ['runtime-rich-preview-revisit-not-observed'],
  )

  // 2. Detect preview skeleton regression above calibrated baseline, iframe remount thrash, and blocking preview-token fetch
  const regressedPage = makeInstrumentedPage({
    previewSkeletonCount: RICH_PREVIEW_REVISIT_FLOOR_BUDGET.maxSkeletonFlashes + 1,
    iframeRemountCount: 1,
    observedPreviewCount: 1,
  })
  const regressedAnalysis = await runWarmSwitchWithFloor({
    cdp: {},
    page: regressedPage,
    scenario: 'warm_channel_switch',
    expectRichPreview: true,
    withCdpTraceFn: withTrace,
    fn: async () => {
      regressedPage.emit('request', {
        method: () => 'POST',
        url: () => 'http://localhost:3000/api/community/channels/ch_beta/attachments/att_1/preview-token',
      })
    },
  })
  assert.deepEqual(
    regressedAnalysis.hazards.map(h => h.ruleId),
    [
      'runtime-rich-preview-revisit-skeleton-flash',
      'runtime-rich-preview-revisit-iframe-remount',
      'runtime-rich-preview-revisit-blocking-fetch',
    ],
  )

  // 3. Pre-PR #2597 calibrated baseline (skeletonCount === maxSkeletonFlashes, 0 remounts, 0 blocking fetches) passes
  const baselinePage = makeInstrumentedPage({
    previewSkeletonCount: RICH_PREVIEW_REVISIT_FLOOR_BUDGET.maxSkeletonFlashes,
    iframeRemountCount: 0,
    observedPreviewCount: 1,
  })
  const baselineAnalysis = await runWarmSwitchWithFloor({
    cdp: {},
    page: baselinePage,
    scenario: 'warm_channel_switch',
    expectRichPreview: true,
    withCdpTraceFn: withTrace,
    fn: async () => {},
  })
  assert.equal(baselineAnalysis.hazards.length, 0)
  assert.equal(baselineAnalysis.richPreviewRevisitFloor.observedPreviewCount, 1)

  // 4. Explicit strict maxRichPreviewSkeletonFlashes=0 still rejects even 1 skeleton flash
  const strictPage = makeInstrumentedPage({ previewSkeletonCount: 1, iframeRemountCount: 0, observedPreviewCount: 1 })
  const strictAnalysis = await runWarmSwitchWithFloor({
    cdp: {},
    page: strictPage,
    scenario: 'warm_channel_switch',
    expectRichPreview: true,
    maxRichPreviewSkeletonFlashes: 0,
    withCdpTraceFn: withTrace,
    fn: async () => {},
  })
  assert.deepEqual(
    strictAnalysis.hazards.map(h => h.ruleId),
    ['runtime-rich-preview-revisit-skeleton-flash'],
  )
})

test('runWarmSwitchWithFloor aligns floor results with the selected median attempt across withCdpTrace retries', async () => {
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  globalThis.window = { __uiPerfCheck: { loafs: [], shifts: [] } }
  globalThis.document = { getElementsByTagName: () => ({ length: 800 }) }
  globalThis.requestAnimationFrame = cb => cb()

  const runRetryScenario = async ({ attemptLoafs, attemptStats }) => {
    const emitter = new EventEmitter()
    let drainIdx = 0
    let attemptIdx = -1
    emitter.evaluate = async (fn, arg) => {
      if (typeof arg === 'string') {
        const stats = attemptStats[Math.max(0, Math.min(attemptIdx, attemptStats.length - 1))]
        if (arg.startsWith('warm-switch-preview-skeleton:')) return stats.previewSkeletonCount
        if (arg.startsWith('warm-switch-iframe:')) {
          return {
            disconnectedCount: stats.iframeRemountCount,
            connectedCount: stats.iframeRemountCount,
            remountCount: stats.iframeRemountCount,
            observedPreviewCount: stats.observedPreviewCount,
          }
        }
        if (arg.startsWith('warm-switch:')) return stats.skeletonCount
      }
      if (arg && typeof arg === 'object' && 'observerKey' in arg) return undefined
      const res = fn(arg)
      if (res && typeof res === 'object' && 'loafs' in res && 'shifts' in res) {
        const loafs = attemptLoafs[Math.min(drainIdx, attemptLoafs.length - 1)]
        drainIdx += 1
        return { loafs, shifts: [] }
      }
      return res
    }
    const cdpEmitter = new EventEmitter()
    const cdp = {
      on: (ev, fn) => cdpEmitter.on(ev, fn),
      once: (ev, fn) => cdpEmitter.once(ev, fn),
      off: (ev, fn) => cdpEmitter.off(ev, fn),
      async send(method) {
        if (method === 'Tracing.end') {
          queueMicrotask(() => cdpEmitter.emit('Tracing.tracingComplete', {}))
        }
        return {}
      },
    }
    return runWarmSwitchWithFloor({
      cdp,
      page: emitter,
      scenario: 'warm_channel_switch',
      expectRichPreview: true,
      withCdpTraceFn: (c, p, s, fn) => withCdpTrace(c, p, s, fn, { traceOptions: alookConfig.trace }),
      fn: async () => {
        attemptIdx += 1
        const stats = attemptStats[Math.min(attemptIdx, attemptStats.length - 1)]
        for (const reqUrl of stats.messageRequests ?? []) {
          emitter.emit('request', { method: () => 'GET', url: () => reqUrl })
        }
      },
    })
  }

  try {
    // Median is attempt 2 (65ms between 60ms and 240ms); attempt 3's floor must NOT overwrite attempt 2's clean floor
    const cleanMedian = await runRetryScenario({
      attemptLoafs: [
        [{ duration: 240, blockingDuration: 190, scripts: [] }],
        [{ duration: 65, blockingDuration: 15, scripts: [] }],
        [{ duration: 60, blockingDuration: 10, scripts: [] }],
      ],
      attemptStats: [
        { skeletonCount: 0, previewSkeletonCount: 0, iframeRemountCount: 0, observedPreviewCount: 1 },
        { skeletonCount: 0, previewSkeletonCount: 0, iframeRemountCount: 0, observedPreviewCount: 1 },
        { skeletonCount: 2, previewSkeletonCount: 5, iframeRemountCount: 1, observedPreviewCount: 0 },
      ],
    })
    assert.equal(cleanMedian.metrics.maxLoafMs, 65)
    assert.equal(cleanMedian.hazards.length, 0)
    assert.equal(cleanMedian.warmSwitchFloor.skeletonCount, 0)
    assert.equal(cleanMedian.richPreviewRevisitFloor.observedPreviewCount, 1)

    // Conversely, if median attempt 2 has a floor regression, clean attempt 3 must NOT erase it
    const regressedMedian = await runRetryScenario({
      attemptLoafs: [
        [{ duration: 240, blockingDuration: 190, scripts: [] }],
        [{ duration: 65, blockingDuration: 15, scripts: [] }],
        [{ duration: 60, blockingDuration: 10, scripts: [] }],
      ],
      attemptStats: [
        { skeletonCount: 0, previewSkeletonCount: 0, iframeRemountCount: 0, observedPreviewCount: 1 },
        {
          skeletonCount: 1,
          previewSkeletonCount: 0,
          iframeRemountCount: 0,
          observedPreviewCount: 1,
          messageRequests: ['http://localhost:3000/api/community/channels/ch_beta/messages?entry=1'],
        },
        { skeletonCount: 0, previewSkeletonCount: 0, iframeRemountCount: 0, observedPreviewCount: 1 },
      ],
    })
    assert.equal(regressedMedian.metrics.maxLoafMs, 65)
    assert.deepEqual(regressedMedian.hazards.map(h => h.ruleId), [
      'runtime-warm-switch-skeleton-flash',
      'runtime-warm-switch-blocking-messages',
    ])
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDoc
    globalThis.requestAnimationFrame = prevRaf
  }
})

test('collectMessageListScalingSnapshot scopes DOM nodes to message scroller so unrelated shell chrome growth does not false-fail', async () => {
  const prevDoc = globalThis.document
  const makeFakeDoc = ({ shellChromeNodes, scrollerNodes, mountedRows, channelId }) => {
    const scroller = {
      getElementsByTagName: () => ({ length: scrollerNodes }),
      querySelectorAll: () => ({ length: mountedRows }),
    }
    const surface = {
      querySelector: sel => (sel === '[data-testid="community-message-scroller"]' ? scroller : null),
    }
    return {
      getElementsByTagName: () => ({ length: shellChromeNodes + scrollerNodes }),
      querySelector: sel => {
        if (sel === `[data-slot="community-conversation-surface"][data-channel-id="${channelId}"]`) return surface
        if (sel === '[data-testid="community-message-scroller"]') return scroller
        return null
      },
    }
  }
  const page = { async evaluate(fn, arg) { return fn(arg) } }
  try {
    // Shell chrome grows by +500 nodes asynchronously between smallCh (25 items) and largeCh (50 items),
    // while the message scroller stays virtualized (mountedRows 16 -> 15, scroller DOM 420 -> 405).
    globalThis.document = makeFakeDoc({ shellChromeNodes: 400, scrollerNodes: 420, mountedRows: 16, channelId: 'ch-small' })
    const smallSnap = await collectMessageListScalingSnapshot(page, 'ch-small')
    globalThis.document = makeFakeDoc({ shellChromeNodes: 900, scrollerNodes: 405, mountedRows: 15, channelId: 'ch-large' })
    const largeSnap = await collectMessageListScalingSnapshot(page, 'ch-large')

    assert.deepEqual(smallSnap, { domNodes: 420, mountedRows: 16 })
    assert.deepEqual(largeSnap, { domNodes: 405, mountedRows: 15 })
    const bounded = analyzeListScaling({
      surface: 'channel_message_list',
      smallItems: 25,
      smallDomNodes: smallSnap.domNodes,
      smallMountedRows: smallSnap.mountedRows,
      largeItems: 50,
      largeDomNodes: largeSnap.domNodes,
      largeMountedRows: largeSnap.mountedRows,
    })
    assert.equal(bounded.complexity, 'O(1) bounded')
    assert.equal(bounded.hazards.length, 0)

    // Real O(N) DOM bloat inside the scroller itself still fails strictly
    globalThis.document = makeFakeDoc({ shellChromeNodes: 400, scrollerNodes: 820, mountedRows: 16, channelId: 'ch-large' })
    const bloatedSnap = await collectMessageListScalingSnapshot(page, 'ch-large')
    const bloated = analyzeListScaling({
      surface: 'channel_message_list',
      smallItems: 25,
      smallDomNodes: smallSnap.domNodes,
      smallMountedRows: smallSnap.mountedRows,
      largeItems: 50,
      largeDomNodes: bloatedSnap.domNodes,
      largeMountedRows: bloatedSnap.mountedRows,
    })
    assert.equal(bloated.complexity, 'O(N) unbounded')
    assert.deepEqual(bloated.hazards.map(h => h.ruleId), ['runtime-unbounded-list-scaling'])
  } finally {
    globalThis.document = prevDoc
  }
})

test('mobile_viewport_navigation has calibrated 4x CPU trace budgets while desktop scenarios stay strict and WARM_SWITCH_SKELETON_SELECTOR excludes preview internals', () => {
  assert.equal(alookConfig.trace.forcedLayoutTotalMaxMs, 42)
  assert.equal(alookConfig.trace.forcedLayoutTotalBudgets.get('mobile_viewport_navigation'), 340)
  assert.deepEqual(alookConfig.trace.loafForcedLayoutBudgets.get('mobile_viewport_navigation'), { warnMs: 80, errorMs: 90 })
  assert.deepEqual(alookConfig.trace.loafInpBudgets.get('mobile_viewport_navigation'), { warnMs: 430, errorMs: 520 })
  assert.equal(alookConfig.trace.forcedLayoutTotalBudgets.has('warm_channel_switch'), false)
  assert.equal(alookConfig.trace.loafInpBudgets.has('warm_channel_switch'), false)
  assert.match(WARM_SWITCH_SKELETON_SELECTOR, /:not\(\[data-html-preview\] \[data-slot="skeleton"\]\)/)

  const jitterWarn = analyzeScenarioTrace({
    scenario: 'mobile_viewport_navigation',
    totalDomNodes: 1200,
    options: alookConfig.trace,
    loafEntries: [{ duration: 476, blockingDuration: 426, scripts: [] }],
  })
  assert.deepEqual(jitterWarn.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-loaf-inp-breach', 'warning'],
  ])

  const realRegression = analyzeScenarioTrace({
    scenario: 'mobile_viewport_navigation',
    totalDomNodes: 1200,
    options: alookConfig.trace,
    loafEntries: [{ duration: 525, blockingDuration: 475, scripts: [] }],
  })
  assert.deepEqual(realRegression.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-loaf-inp-breach', 'error'],
  ])
})
