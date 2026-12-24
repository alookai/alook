import test from 'node:test'
import assert from 'node:assert/strict'
import { HOME_MODULE_ROUTE_PATHS, runDocsSheetProbe, runHomeModuleRoutesProbe, runMobileViewportNavigation, runOfflineMachineAlertProbe, runQuickSwitcherProbe } from '../runtime-probe.mjs'
import { runInboxChannelJumpProbe } from '../probes/thread-and-inbox-jump-probes.mjs'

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

test('runMobileViewportNavigation completes Back -> betaCh -> Back -> largeCh warmup before tracing and restores desktop viewport', async () => {
  const events = []
  const page = createFakePage(events)
  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const dataset = {
    serverA: { id: 'srv-a', largeCh: 'ch-large', betaCh: 'ch-beta' },
  }

  await runMobileViewportNavigation({
    page,
    cdp: {},
    baseUrl: 'http://localhost:3000',
    dataset,
    coveredSurfaces,
    scenarioTraces,
    waitForPaintedFn: async (_page, channelId, minRows) => { events.push(`waitForPainted:${channelId}:${minRows}`) },
    settleFramesFn: async (_page, frames) => { events.push(`settle:${frames}`) },
    withCdpTraceFn: makeTraceRecorder(events),
  })

  assert.equal(coveredSurfaces.has('mobile_viewport'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'mobile_viewport_navigation')

  const traceStartIdx = events.indexOf('trace:start:mobile_viewport_navigation')
  const traceEndIdx = events.indexOf('trace:end:mobile_viewport_navigation')
  assert.ok(traceStartIdx > 0, 'expected warm-up steps before trace start')
  assert.ok(traceEndIdx > traceStartIdx)

  const warmupEvents = events.slice(0, traceStartIdx)
  assert.deepEqual(warmupEvents, [
    'viewport:390x844',
    'goto:http://localhost:3000/c/channels/srv-a/ch-large',
    'waitForPainted:ch-large:5',
    'settle:3',
    'click:header button[aria-label="Back"]:visible',
    'waitFor:[data-testid="community-channel-row-ch-beta"]:visible:visible',
    'settle:2',
    'click:[data-testid="community-channel-row-ch-beta"]:visible',
    'waitForPainted:ch-beta:5',
    'settle:3',
    'click:header button[aria-label="Back"]:visible',
    'waitFor:[data-testid="community-channel-row-ch-large"]:visible:visible',
    'settle:2',
    'click:[data-testid="community-channel-row-ch-large"]:visible',
    'waitForPainted:ch-large:5',
    'settle:3',
  ])

  const tracedEvents = events.slice(traceStartIdx + 1, traceEndIdx)
  assert.ok(tracedEvents.includes('mouse.wheel:0,-240'))
  assert.ok(tracedEvents.includes('click:header button[aria-label="Back"]:visible'))
  assert.ok(tracedEvents.includes('click:[data-testid="community-channel-row-ch-beta"]:visible'))
  assert.ok(tracedEvents.includes('waitForPainted:ch-beta:5'))

  assert.equal(events.at(-1), 'viewport:1440x900')
})

test('runMobileViewportNavigation restores desktop viewport when Back button is absent', async () => {
  const events = []
  const page = createFakePage(events, { backCount: 0 })
  const coveredSurfaces = new Set()
  const scenarioTraces = []

  await runMobileViewportNavigation({
    page,
    cdp: {},
    baseUrl: 'http://localhost:3000',
    dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large', betaCh: 'ch-beta' } },
    coveredSurfaces,
    scenarioTraces,
    waitForPaintedFn: async () => {},
    settleFramesFn: async () => {},
    withCdpTraceFn: async () => {
      throw new Error('should not trace without Back button')
    },
  })

  assert.equal(coveredSurfaces.has('mobile_viewport'), false)
  assert.equal(scenarioTraces.length, 0)
  assert.equal(events.at(-1), 'viewport:1440x900')
})

test('runQuickSwitcherProbe warms up, traces open/fuzzy/arrow/close, and runs a 4-cycle leak probe', async () => {
  const events = []
  const makeLoc = selector => ({
    first() { return this },
    locator(child) { return makeLoc(`${selector} ${child}`) },
    async count() { return 1 },
    async isVisible() { return false },
    async click() { events.push(`click:${selector}`) },
    async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
  })
  const page = {
    locator: makeLoc,
    keyboard: {
      async type(text) { events.push(`type:${text}`) },
      async press(key) { events.push(`press:${key}`) },
    },
  }
  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const leakProbes = []
  let sampleIdx = 0

  await runQuickSwitcherProbe({
    page,
    cdp: {},
    coveredSurfaces,
    scenarioTraces,
    leakProbes,
    settleFramesFn: async (_page, n) => { events.push(`settle:${n}`) },
    withCdpTraceFn: makeTraceRecorder(events),
    sampleCdpMetricsFn: async () => {
      sampleIdx += 1
      return { domNodes: 400, jsEventListeners: 80, jsHeapUsedMb: 20 }
    },
  })

  assert.equal(coveredSurfaces.has('quick_switcher'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'quick_switcher_spotlight')
  assert.equal(sampleIdx, 4)
  assert.equal(leakProbes.length, 1)
  assert.equal(leakProbes[0].cycleName, 'quick_switcher_open_close')
  assert.equal(leakProbes[0].hazards.length, 0)

  const traceStart = events.indexOf('trace:start:quick_switcher_spotlight')
  const traceEnd = events.indexOf('trace:end:quick_switcher_spotlight')
  assert.ok(traceStart > 0)
  const traced = events.slice(traceStart + 1, traceEnd)
  assert.ok(traced.includes('type:prfl'))
  assert.ok(traced.includes('press:ArrowDown'))
  assert.ok(traced.includes('press:ArrowUp'))
  assert.ok(traced.includes('press:Escape'))
})

test('runOfflineMachineAlertProbe warms up, traces open/close, and runs a 4-cycle leak probe', async () => {
  const events = []
  const makeLoc = selector => ({
    first() { return this },
    async count() { return 1 },
    async isVisible() { return false },
    async click() { events.push(`click:${selector}`) },
    async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
  })
  const page = {
    locator: makeLoc,
    keyboard: {
      async press(key) { events.push(`press:${key}`) },
    },
  }
  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const leakProbes = []
  let sampleIdx = 0

  await runOfflineMachineAlertProbe({
    page,
    cdp: {},
    coveredSurfaces,
    scenarioTraces,
    leakProbes,
    settleFramesFn: async (_page, n) => { events.push(`settle:${n}`) },
    withCdpTraceFn: makeTraceRecorder(events),
    sampleCdpMetricsFn: async () => {
      sampleIdx += 1
      return { domNodes: 400, jsEventListeners: 80, jsHeapUsedMb: 20 }
    },
  })

  assert.equal(coveredSurfaces.has('offline_machine_alert'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'offline_machine_alert_popover')
  assert.equal(sampleIdx, 4)
  assert.equal(leakProbes.length, 1)
  assert.equal(leakProbes[0].cycleName, 'offline_machine_alert_open_close')
  assert.equal(leakProbes[0].hazards.length, 0)
  const traceStart = events.indexOf('trace:start:offline_machine_alert_popover')
  const traceEnd = events.indexOf('trace:end:offline_machine_alert_popover')
  assert.ok(traceStart > 0)
  const traced = events.slice(traceStart + 1, traceEnd)
  assert.ok(traced.includes('click:[data-testid="community-server-rail-offline-machines"]'))
  assert.ok(traced.includes('press:Escape'))
})

test('runHomeModuleRoutesProbe warms all five /c/me/* module routes and exercises MachineHelpGallery before and during tracing', async () => {
  const events = []
  const page = {
    locator(selector) {
      return {
        first() { return this },
        async count() { return 1 },
        async click() { events.push(`click:${selector}`) },
        async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
      }
    },
    keyboard: {
      async press(key) { events.push(`press:${key}`) },
    },
    async waitForFunction(_fn, expected) {
      events.push(`path:${expected}`)
    },
  }
  const coveredSurfaces = new Set()
  const scenarioTraces = []

  await runHomeModuleRoutesProbe({
    page,
    cdp: {},
    coveredSurfaces,
    scenarioTraces,
    settleFramesFn: async (_page, frames) => { events.push(`settle:${frames}`) },
    withCdpTraceFn: makeTraceRecorder(events),
  })

  assert.equal(coveredSurfaces.has('home_module_routes'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'home_module_routes')
  const startIdx = events.indexOf('trace:start:home_module_routes')
  assert.ok(startIdx > 0)
  const traced = events.slice(startIdx + 1, events.indexOf('trace:end:home_module_routes'))
  for (const href of HOME_MODULE_ROUTE_PATHS) {
    assert.ok(traced.includes(`path:${href}`))
  }
  assert.ok(traced.includes('click:button[aria-label="How machines work"]:visible'))
  assert.ok(traced.includes('waitFor:[data-testid="machine-help-gallery"]:visible'))
  assert.ok(traced.includes('click:[data-testid="machine-help-gallery"] button:has-text("Next")'))
  assert.ok(traced.includes('press:Escape'))
  assert.ok(traced.includes('waitFor:[data-testid="machine-help-gallery"]:hidden'))
})

test('runDocsSheetProbe opens 50KB Doc card, verifies 0 cover/iframe/Tiptap/micromark leaks, and returns to largeCh', async () => {
  const events = []
  const listeners = { request: new Set(), response: new Set() }
  let sheetOpen = false

  const makeLoc = selector => ({
    first() { return this },
    async count() {
      if (selector.includes('community-open-artifact-frame')) return 0
      return 1
    },
    async isVisible() {
      if (selector.includes('community-open-artifact-sheet')) return sheetOpen
      return true
    },
    async click() {
      events.push(`click:${selector}`)
      if (selector.includes('community-open-artifact-card-')) sheetOpen = true
    },
    async waitFor({ state }) {
      events.push(`waitFor:${selector}:${state}`)
    },
    async boundingBox() {
      return { x: 100, y: 200, width: 320, height: 180 }
    },
  })

  const page = {
    locator: makeLoc,
    on(event, fn) { listeners[event]?.add(fn) },
    off(event, fn) { listeners[event]?.delete(fn) },
    keyboard: {
      async press(key) {
        events.push(`press:${key}`)
        if (key === 'Escape') sheetOpen = false
      },
    },
    mouse: {
      async click(x, y) {
        events.push(`mouse.click:${x},${y}`)
        sheetOpen = true
        for (const fn of listeners.response) {
          fn({
            url: () => 'http://localhost:3000/_next/static/chunks/doc-reader.js',
            status: () => 200,
            text: async () => 'export function AlookDocReader() {}',
          })
        }
      },
    },
    async evaluate() {
      return { sheetMountMs: 36, readerDomMs: 88, openToPaintMs: 118 }
    },
  }

  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const probe = await runDocsSheetProbe({
    page,
    cdp: {},
    dataset: {
      serverA: {
        id: 'srv-a',
        largeCh: 'ch-large',
        docsCh: 'ch-docs',
        docsPageId: 'pg_doc_50kb',
        docsBytes: 51 * 1024,
      },
    },
    coveredSurfaces,
    scenarioTraces,
    waitForPaintedFn: async (_page, cid, min) => { events.push(`waitForPainted:${cid}:${min}`) },
    settleFramesFn: async (_page, n) => { events.push(`settle:${n}`) },
    withCdpTraceFn: makeTraceRecorder(events),
  })

  assert.equal(coveredSurfaces.has('docs_sheet'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'docs_sheet_open_50kb')
  assert.equal(probe.hazards.length, 0)
  assert.equal(probe.openToPaintMs, 118)
  assert.equal(probe.coverRequestCount, 0)
  assert.equal(probe.iframeCount, 0)
  assert.equal(probe.tiptapReadChunkCount, 0)
  assert.equal(probe.micromarkReadChunkCount, 0)
  assert.ok(events.includes('click:[data-testid="community-channel-row-ch-docs"]'))
  assert.ok(events.includes('click:[data-testid="community-channel-row-ch-large"]'))
  assert.ok(events.includes('waitForPainted:ch-large:5'))
})

test('runInboxChannelJumpProbe uses 3-sample timing retry with re-prepared unread targets and never masks deterministic jumpFloor hazards', async () => {
  const dataset = {
    serverA: { id: 'srv-a', largeCh: 'ch-large', betaCh: 'ch-beta', forumCh: 'ch-forum' },
  }

  function makeInboxHarness({ unreadQueue, sampleHazards, skeletonOnAttempt = new Set() }) {
    const queue = [...unreadQueue]
    const events = []
    let activeUnread = null
    let inboxOpen = false
    let attempt = 0
    const requestListeners = new Set()

    const makeLocator = (selector) => ({
      first() { return this },
      async count() {
        if (selector === '[data-testid="community-inbox-trigger"]') return 1
        if (selector.includes('community-inbox-unread-channel-ch-beta')) return activeUnread === 'ch-beta' ? 1 : 0
        if (selector.includes('[data-testid^="community-inbox-unread-channel-"]')) return activeUnread ? 1 : 0
        if (selector.includes('community-channel-row-ch-large')) return 1
        if (selector.includes('community-inbox-deck-dots')) return 0
        return 0
      },
      async isVisible() {
        if (selector === '[data-testid="community-inbox-tab-list"]') return inboxOpen
        return false
      },
      async waitFor() {},
      async getAttribute(attr) {
        if (attr === 'data-testid' && activeUnread) return `community-inbox-unread-channel-${activeUnread}`
        return null
      },
      async hover() { events.push(`hover:${activeUnread}`) },
      async click() {
        if (selector === '[data-testid="community-inbox-trigger"]') {
          inboxOpen = true
          activeUnread = queue.shift() ?? null
          events.push(`open-inbox:${activeUnread ?? 'empty'}`)
          return
        }
        if (selector.includes('community-channel-row-ch-large')) {
          events.push('return:ch-large')
          return
        }
        if (selector.includes('community-inbox-unread-channel-')) {
          inboxOpen = false
          events.push(`jump:${activeUnread}`)
        }
      },
    })

    const page = {
      locator: makeLocator,
      keyboard: { async press(k) { if (k === 'Escape') inboxOpen = false } },
      on(ev, fn) { if (ev === 'request') requestListeners.add(fn) },
      off(ev, fn) { if (ev === 'request') requestListeners.delete(fn) },
      async waitForFunction() {},
      async waitForResponse() { return null },
      async evaluate(fn, arg) {
        if (arg && typeof arg === 'object' && 'observerKey' in arg) return undefined
        if (typeof arg === 'string' && arg.startsWith('inbox-jump:')) {
          return skeletonOnAttempt.has(attempt) ? 1 : 0
        }
        return false
      },
    }

    const withCdpTraceFn = async (_cdp, _page, scenario, fn, opts) => {
      assert.notEqual(opts?.confirmTimingBreach, false, 'inbox_channel_jump must keep 3-sample timing confirmation enabled')
      const samples = []
      for (let i = 0; i < 3; i += 1) {
        if (i > 0) {
          const canRetry = await opts.beforeRetry()
          if (canRetry === false) break
        }
        attempt = i + 1
        await fn()
        const hazards = sampleHazards[i] ?? []
        samples.push({ scenario, metrics: { maxLoafMs: hazards.length ? 260 : 40 }, hazards })
        if (i === 0 && hazards.length === 0) break
      }
      const errCount = samples.filter(s => s.hazards.length > 0).length
      const median = errCount * 2 > samples.length
        ? samples.find(s => s.hazards.length > 0)
        : samples.find(s => s.hazards.length === 0) ?? samples[0]
      return { result: undefined, analysis: { ...median, hazards: [...median.hazards], sampleCount: samples.length } }
    }

    return { page, events, withCdpTraceFn }
  }

  const runCase = async (opts) => {
    const h = makeInboxHarness(opts)
    const traces = []
    await runInboxChannelJumpProbe({
      page: h.page,
      cdp: {},
      dataset,
      coveredSurfaces: new Set(),
      scenarioTraces: traces,
      withCdpTraceFn: h.withCdpTraceFn,
      waitForPaintedFn: async (_p, cid) => { h.events.push(`painted:${cid}`) },
      settleFramesFn: async () => {},
    })
    return { trace: traces[0], events: h.events }
  }

  const spike = [{ ruleId: 'runtime-loaf-inp-breach', severity: 'error' }]

  // Case 1: Single transient timing spike recovers via 2 retries on fresh unread targets
  const c1 = await runCase({ unreadQueue: ['ch-beta', 'ch-server-b', 'ch-dm-1'], sampleHazards: [spike, [], []] })
  assert.equal(c1.trace.sampleCount, 3)
  assert.equal(c1.trace.hazards.length, 0)
  assert.deepEqual(
    c1.events.filter(e => e.startsWith('jump:') || e.startsWith('return:')),
    ['jump:ch-beta', 'return:ch-large', 'jump:ch-server-b', 'return:ch-large', 'jump:ch-dm-1', 'return:ch-large'],
  )

  // Case 2: Persistent 2/3 timing breach still fails hard (0 budget relaxation)
  const c2 = await runCase({ unreadQueue: ['ch-beta', 'ch-server-b', 'ch-dm-1'], sampleHazards: [spike, spike, []] })
  assert.equal(c2.trace.hazards[0].ruleId, 'runtime-loaf-inp-breach')

  // Case 3: Empty unread deck stops retries cleanly without masking attempt 1's deterministic jumpFloor hazard
  const c3 = await runCase({ unreadQueue: ['ch-beta'], sampleHazards: [spike, [], []], skeletonOnAttempt: new Set([1]) })
  assert.equal(c3.trace.sampleCount, 1)
  assert.ok(c3.trace.hazards.some(hz => hz.ruleId === 'runtime-inbox-jump-skeleton-flash'))

  // Case 4: Even when 2 clean retries run, attempt 1's deterministic jumpFloor hazard is preserved
  const c4 = await runCase({ unreadQueue: ['ch-beta', 'ch-server-b', 'ch-dm-1'], sampleHazards: [spike, [], []], skeletonOnAttempt: new Set([1]) })
  assert.equal(c4.trace.sampleCount, 3)
  assert.ok(c4.trace.hazards.some(hz => hz.ruleId === 'runtime-inbox-jump-skeleton-flash'))
})
