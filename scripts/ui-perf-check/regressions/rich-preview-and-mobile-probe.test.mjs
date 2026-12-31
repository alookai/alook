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
import {
  INBOX_SKELETON_SELECTOR,
  RICH_PREVIEW_FRAME_SELECTOR,
  RICH_PREVIEW_SKELETON_SELECTOR,
  settleChannelWarmVisit,
  startIframeRemountObserver,
  stopIframeRemountObserver,
  waitForRichPreviewReady,
  WARM_SWITCH_SKELETON_SELECTOR,
} from '../probes/journey-floor-analyzers.mjs'
import {
  collectMessageListScalingSnapshot,
  runChannelInteractionProbes,
  runWarmSwitchWithFloor,
  waitForPainted,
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

  // 3. Calibrated baseline (tightened 50% from 2 -> 1 skeleton flash, 0 remounts, 0 blocking fetches) passes
  assert.equal(RICH_PREVIEW_REVISIT_FLOOR_BUDGET.maxSkeletonFlashes, 1)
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

test('RICH_PREVIEW_SKELETON_SELECTOR deduplicates a loading host and its nested skeleton into 1 preview', () => {
  const parts = RICH_PREVIEW_SKELETON_SELECTOR.split(',').map(part => part.trim())
  assert.equal(parts.length, 2)
  assert.ok(
    parts.every(part => part.startsWith('[data-html-preview]') && !part.includes(' ')),
    `expected host-level selectors to prevent double-counting nested skeletons: ${RICH_PREVIEW_SKELETON_SELECTOR}`,
  )
  assert.ok(parts.includes('[data-html-preview][data-html-preview-status="loading"]'))
  assert.ok(parts.includes('[data-html-preview]:has([data-slot="skeleton"])'))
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
  assert.equal(alookConfig.trace.forcedLayoutTotalBudgets.get('mobile_viewport_navigation'), 280)
  assert.deepEqual(
    alookConfig.trace.loafForcedLayoutBudgets.get('mobile_viewport_navigation'),
    { warnMs: 50, errorMs: 60 },
  )
  assert.deepEqual(
    alookConfig.trace.loafInpBudgets.get('mobile_viewport_navigation'),
    { warnMs: 420, errorMs: 490 },
  )
  assert.equal(alookConfig.trace.forcedLayoutTotalBudgets.has('warm_channel_switch'), false)
  assert.equal(alookConfig.trace.loafInpBudgets.has('warm_channel_switch'), false)
  assert.match(WARM_SWITCH_SKELETON_SELECTOR, /:not\(\[data-html-preview\] \[data-slot="skeleton"\]\)/)

  const jitterWarn = analyzeScenarioTrace({
    scenario: 'mobile_viewport_navigation',
    totalDomNodes: 1200,
    options: alookConfig.trace,
    loafEntries: [{ duration: 450, blockingDuration: 400, scripts: [] }],
  })
  assert.deepEqual(jitterWarn.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-loaf-inp-breach', 'warning'],
  ])

  const realRegression = analyzeScenarioTrace({
    scenario: 'mobile_viewport_navigation',
    totalDomNodes: 1200,
    options: alookConfig.trace,
    loafEntries: [{ duration: 495, blockingDuration: 445, scripts: [] }],
  })
  assert.deepEqual(realRegression.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-loaf-inp-breach', 'error'],
  ])
})

function installFakeDomRuntime() {
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevElement = globalThis.Element
  const prevMutationObserver = globalThis.MutationObserver
  const prevRaf = globalThis.requestAnimationFrame

  const observers = new Set()

  const matchesSimpleSelector = (el, sel) => {
    const trimmed = sel.trim()
    if (!trimmed) return false
    if (trimmed.includes(',')) {
      return trimmed.split(',').some(part => matchesSimpleSelector(el, part))
    }
    const tagMatch = trimmed.match(/^([a-zA-Z0-9_-]+)/)
    if (tagMatch && el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false
    const attrRe = /\[([^\]=^$*~]+)(?:(\^?=)"([^"]*)")?\]/g
    let match
    while ((match = attrRe.exec(trimmed)) !== null) {
      const [, name, op, expected] = match
      const actual = el.getAttribute(name)
      if (actual === null) return false
      if (op === '=' && actual !== expected) return false
      if (op === '^=' && !actual.startsWith(expected)) return false
    }
    return true
  }

  const notifyObservers = (record) => {
    for (const obs of observers) {
      if (!obs.active) continue
      if (record.type === 'attributes') {
        if (!obs.options?.attributes) continue
        if (Array.isArray(obs.options.attributeFilter) && !obs.options.attributeFilter.includes(record.attributeName)) continue
      }
      if (record.type === 'childList' && !obs.options?.childList) continue
      obs.callback([record])
    }
  }

  class FakeElement {
    constructor(tagName, attrs = {}) {
      this.tagName = tagName.toUpperCase()
      this.attrs = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]))
      this.parentElement = null
      this.children = []
    }
    get childElementCount() { return this.children.length }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null }
    setAttribute(name, value) {
      this.attrs.set(name, String(value))
      notifyObservers({ type: 'attributes', target: this, attributeName: name, addedNodes: [], removedNodes: [] })
    }
    setAttributeSilent(name, value) {
      this.attrs.set(name, String(value))
    }
    appendChild(child, { silent = false } = {}) {
      child.parentElement = this
      this.children.push(child)
      if (!silent) {
        notifyObservers({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] })
      }
      return child
    }
    removeChild(child, { silent = false } = {}) {
      const idx = this.children.indexOf(child)
      if (idx >= 0) this.children.splice(idx, 1)
      child.parentElement = null
      if (!silent) {
        notifyObservers({ type: 'childList', target: this, addedNodes: [], removedNodes: [child] })
      }
      return child
    }
    matches(selector) { return matchesSimpleSelector(this, selector) }
    closest(selector) {
      let cur = this
      while (cur) {
        if (cur.matches(selector)) return cur
        cur = cur.parentElement
      }
      return null
    }
    querySelectorAll(selector) {
      const out = []
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child)
          walk(child)
        }
      }
      walk(this)
      return out
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.active = false
      this.options = null
    }
    observe(_target, options) {
      this.active = true
      this.options = options
      observers.add(this)
    }
    disconnect() {
      this.active = false
      observers.delete(this)
    }
  }

  const root = new FakeElement('html')
  const doc = {
    documentElement: root,
    querySelectorAll: selector => root.querySelectorAll(selector),
    querySelector: selector => root.querySelector(selector),
  }
  globalThis.window = {}
  globalThis.document = doc
  globalThis.Element = FakeElement
  globalThis.MutationObserver = FakeMutationObserver
  globalThis.requestAnimationFrame = cb => cb()

  return {
    root,
    FakeElement,
    page: {
      async evaluate(fn, arg) { return fn(arg) },
      async waitForFunction(fn, arg) {
        if (!fn(arg)) throw new Error('waitForFunction predicate returned false')
      },
    },
    restore() {
      globalThis.window = prevWindow
      globalThis.document = prevDocument
      globalThis.Element = prevElement
      globalThis.MutationObserver = prevMutationObserver
      globalThis.requestAnimationFrame = prevRaf
    },
  }
}

test('startIframeRemountObserver enforces canonical frame testid, strict ready status, symmetric disconnect scan, and remount counts', async () => {
  assert.match(RICH_PREVIEW_FRAME_SELECTOR, /iframe\[data-testid\^="community-html-preview-frame-"\]/)
  assert.equal(INBOX_SKELETON_SELECTOR.includes('inbox-work-thread-card-skeleton'), false)

  const dom = installFakeDomRuntime()
  try {
    // 1. Legacy non-canonical iframe testid and hosted loading/error iframes must NEVER count as observed ready previews
    const legacyFrame = new dom.FakeElement('iframe', { 'data-testid': 'html-preview-frame-legacy' })
    dom.root.appendChild(legacyFrame, { silent: true })

    const loadingHost = new dom.FakeElement('div', {
      'data-html-preview': '',
      'data-testid': 'community-html-preview-att1',
      'data-html-preview-status': 'loading',
    })
    const loadingFrame = new dom.FakeElement('iframe', { 'data-testid': 'community-html-preview-frame-att1' })
    loadingHost.appendChild(loadingFrame, { silent: true })
    dom.root.appendChild(loadingHost, { silent: true })

    await startIframeRemountObserver(dom.page, 'case-loading-error')
    loadingHost.setAttribute('data-html-preview-status', 'error')
    const errorHostAdded = new dom.FakeElement('div', {
      'data-html-preview': '',
      'data-testid': 'community-html-preview-att2',
      'data-html-preview-status': 'error',
    })
    errorHostAdded.appendChild(
      new dom.FakeElement('iframe', { 'data-testid': 'community-html-preview-frame-att2' }),
      { silent: true },
    )
    dom.root.appendChild(errorHostAdded)
    const loadingStats = await stopIframeRemountObserver(dom.page, 'case-loading-error')
    assert.equal(loadingStats.observedPreviewCount, 0)
    assert.equal(loadingStats.remountCount, 0)

    // 2. Attribute transition to ready and remount detection are accurately recorded
    await startIframeRemountObserver(dom.page, 'case-ready-and-remount')
    loadingHost.setAttribute('data-html-preview-status', 'ready')
    loadingHost.removeChild(loadingFrame)
    loadingHost.appendChild(new dom.FakeElement('iframe', { 'data-testid': 'community-html-preview-frame-att1' }))
    const readyStats = await stopIframeRemountObserver(dom.page, 'case-ready-and-remount')
    assert.ok(readyStats.observedPreviewCount >= 1)
    assert.equal(readyStats.disconnectedCount, 1)
    assert.equal(readyStats.connectedCount, 1)
    assert.equal(readyStats.remountCount, 1)

    // 3. Symmetric disconnect() scan catches standalone canonical preview iframe attached without observer mutations
    dom.root.children.length = 0
    await startIframeRemountObserver(dom.page, 'case-disconnect-scan')
    dom.root.appendChild(
      new dom.FakeElement('iframe', { 'data-testid': 'community-html-preview-frame-standalone' }),
      { silent: true },
    )
    const disconnectStats = await stopIframeRemountObserver(dom.page, 'case-disconnect-scan')
    assert.equal(disconnectStats.observedPreviewCount, 1)
  } finally {
    dom.restore()
  }
})

test('waitForRichPreviewReady and waitForPainted enforce channel surface scoping, ready status, and list-only skeleton checks', async () => {
  const dom = installFakeDomRuntime()
  try {
    const surface = new dom.FakeElement('div', {
      'data-slot': 'community-conversation-surface',
      'data-channel-id': 'ch-beta',
    })
    const scroller = new dom.FakeElement('div', { 'data-testid': 'community-message-scroller' })
    for (let i = 1; i <= 5; i += 1) {
      const row = new dom.FakeElement('div', { 'data-msg-id': `msg-${i}` })
      if (i === 5) {
        // Message-internal skeleton (lazy image) and preview-internal skeleton must NOT block waitForPainted
        row.appendChild(new dom.FakeElement('div', { 'data-slot': 'skeleton' }), { silent: true })
        const previewHost = new dom.FakeElement('div', {
          'data-html-preview': '',
          'data-html-preview-status': 'loading',
        })
        previewHost.appendChild(new dom.FakeElement('div', { 'data-slot': 'skeleton' }), { silent: true })
        previewHost.appendChild(new dom.FakeElement('iframe', { 'data-testid': 'community-html-preview-frame-1' }), { silent: true })
        row.appendChild(previewHost, { silent: true })
      }
      scroller.appendChild(row, { silent: true })
    }
    surface.appendChild(scroller, { silent: true })
    dom.root.appendChild(surface, { silent: true })

    // waitForPainted passes despite message/preview-internal skeletons
    await waitForPainted(dom.page, 'ch-beta', 5)

    // waitForPainted blocks when a list-level skeleton is mounted inside scroller
    const listSkeleton = new dom.FakeElement('div', { 'data-slot': 'skeleton' })
    scroller.appendChild(listSkeleton, { silent: true })
    await assert.rejects(() => waitForPainted(dom.page, 'ch-beta', 5))
    scroller.removeChild(listSkeleton, { silent: true })

    // waitForRichPreviewReady rejects while hosted preview is loading or error, and resolves once ready
    await assert.rejects(() => waitForRichPreviewReady(dom.page, 'ch-beta', { timeoutMs: 50 }))
    const previewHost = scroller.querySelector('[data-html-preview]')
    previewHost.setAttributeSilent('data-html-preview-status', 'error')
    await assert.rejects(() => waitForRichPreviewReady(dom.page, 'ch-beta', { timeoutMs: 50 }))
    previewHost.setAttributeSilent('data-html-preview-status', 'ready')
    assert.equal(await waitForRichPreviewReady(dom.page, 'ch-beta', { timeoutMs: 50 }), true)
  } finally {
    dom.restore()
  }
})

test('settleChannelWarmVisit with expectRichPreview clicks scroll-to-present when visible and waits for ready preview', async () => {
  const events = []
  let scrollBtnVisible = true
  const emitter = new EventEmitter()
  emitter.locator = selector => ({
    first() { return this },
    async isVisible() {
      events.push(`isVisible:${selector}`)
      return selector === '[data-testid="community-scroll-to-present"]' ? scrollBtnVisible : false
    },
    async click() {
      events.push(`click:${selector}`)
      if (selector === '[data-testid="community-scroll-to-present"]') scrollBtnVisible = false
    },
    async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
  })
  emitter.waitForFunction = async (_fn, arg) => { events.push(`waitForRichPreviewReady:${arg.cid}`) }
  emitter.waitForTimeout = async () => {}
  emitter.evaluate = async () => {}

  await settleChannelWarmVisit(
    emitter,
    'ch-beta',
    async () => { events.push('trigger:ch-beta') },
    async (_p, cid, min) => { events.push(`waitForPainted:${cid}:${min}`) },
    { expectRichPreview: true },
  )

  assert.deepEqual(events, [
    'trigger:ch-beta',
    'waitForPainted:ch-beta:5',
    'isVisible:[data-testid="community-scroll-to-present"]',
    'click:[data-testid="community-scroll-to-present"]',
    'waitFor:[data-testid="community-scroll-to-present"]:hidden',
    'waitForRichPreviewReady:ch-beta',
  ])
})

test('settleChannelWarmVisit with expectReadAck scrolls to present and waits for PUT /read completion', async () => {
  const events = []
  let scrollBtnVisible = true
  const emitter = new EventEmitter()
  const readReq = { url: () => 'http://localhost:3000/api/community/channels/ch-b/read' }
  emitter.locator = selector => ({
    first() { return this },
    async isVisible() {
      events.push(`isVisible:${selector}`)
      return selector === '[data-testid="community-scroll-to-present"]' ? scrollBtnVisible : false
    },
    async click() {
      events.push(`click:${selector}`)
      if (selector === '[data-testid="community-scroll-to-present"]') {
        scrollBtnVisible = false
        emitter.emit('request', readReq)
      }
    },
    async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
  })
  emitter.waitForTimeout = async (ms) => {
    events.push(`waitForTimeout:${ms}`)
    await new Promise(r => setTimeout(r, 25))
  }
  emitter.evaluate = async () => { events.push('raf') }

  const settlePromise = settleChannelWarmVisit(
    emitter,
    'ch-b',
    async () => { events.push('trigger:ch-b') },
    async (_p, cid, min) => { events.push(`waitForPainted:${cid}:${min}`) },
    { expectReadAck: true, readAckTimeoutMs: 500 },
  )
  await new Promise(r => setTimeout(r, 10))
  events.push('finish:read')
  emitter.emit('requestfinished', readReq)
  await settlePromise

  assert.ok(events.includes('click:[data-testid="community-scroll-to-present"]'))
  assert.ok(events.indexOf('finish:read') < events.indexOf('raf'))
})

test('runChannelInteractionProbes warms betaCh rich preview, waits before switching to largeCh, and still fails closed when preview never becomes ready', async () => {
  const runWarmChannelSwitchFlow = async ({ previewReady }) => {
    const events = []
    const warmCalls = []
    const emitter = new EventEmitter()
    const makeLoc = selector => ({
      first() { return this },
      locator(child) { return makeLoc(`${selector} ${child}`) },
      async count() {
        if (selector.includes('community-channel-row-')) return 1
        return 0
      },
      async click() { events.push(`click:${selector}`) },
      async evaluate() { return false },
      async boundingBox() { return null },
    })
    emitter.locator = makeLoc
    emitter.mouse = { async move() {}, async click() {}, async wheel() {} }
    emitter.evaluate = async (fn, arg) => {
      if (typeof arg === 'string') {
        if (arg.startsWith('warm-switch-iframe:')) {
          return {
            disconnectedCount: 0,
            connectedCount: 0,
            remountCount: 0,
            observedPreviewCount: previewReady ? 1 : 0,
          }
        }
        return 0
      }
      if (arg && typeof arg === 'object' && 'observerKey' in arg) return undefined
      return fn.toString().includes('return null') ? null : []
    }
    const scenarioTraces = []
    await runChannelInteractionProbes({
      page: emitter,
      cdp: {},
      dataset: { serverA: { id: 'srv-a', betaCh: 'ch-beta', largeCh: 'ch-large', threadAnchorMsgId: null } },
      coveredSurfaces: new Set(),
      scenarioTraces,
      leakProbes: [],
      includeInboxProbes: false,
      settleChannelWarmVisitFn: async (_page, channelId, triggerFn, _waitFn, opts = {}) => {
        warmCalls.push({ channelId, opts })
        await triggerFn()
      },
      waitForPaintedFn: async (_page, channelId, min) => { events.push(`waitForPainted:${channelId}:${min}`) },
      waitForRichPreviewReadyFn: async (_page, channelId) => {
        events.push(`waitForRichPreviewReady:${channelId}`)
        if (!previewReady) throw new Error('preview timed out')
        return true
      },
      settleFramesFn: async () => {},
      withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
        const result = await fn()
        return { result, analysis: { scenario, metrics: {}, hazards: [] } }
      },
    })
    const warmTrace = scenarioTraces.find(t => t.scenario === 'warm_channel_switch')
    return { events, warmCalls, warmTrace }
  }

  const clean = await runWarmChannelSwitchFlow({ previewReady: true })
  assert.deepEqual(clean.warmCalls, [
    { channelId: 'ch-beta', opts: { expectReadAck: false, expectRichPreview: true } },
    { channelId: 'ch-large', opts: {} },
    { channelId: 'ch-beta', opts: { expectRichPreview: true } },
    { channelId: 'ch-large', opts: {} },
  ])
  const measuredIdx = clean.events.indexOf('waitForPainted:ch-beta:5')
  assert.deepEqual(clean.events.slice(measuredIdx - 1, measuredIdx + 4), [
    'click:[data-testid="community-channel-row-ch-beta"]',
    'waitForPainted:ch-beta:5',
    'waitForRichPreviewReady:ch-beta',
    'click:[data-testid="community-channel-row-ch-large"]',
    'waitForPainted:ch-large:5',
  ])
  assert.equal(clean.warmTrace.hazards.length, 0)

  const timedOut = await runWarmChannelSwitchFlow({ previewReady: false })
  assert.deepEqual(
    timedOut.warmTrace.hazards.map(h => h.ruleId),
    ['runtime-rich-preview-revisit-not-observed'],
  )
})
