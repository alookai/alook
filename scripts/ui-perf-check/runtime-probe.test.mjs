import test from 'node:test'
import assert from 'node:assert/strict'
import { HOME_MODULE_ROUTE_PATHS, runDocsSheetProbe, runHomeModuleRoutesProbe, runMobileViewportNavigation, runOfflineMachineAlertProbe, runQuickSwitcherProbe, runWorkThreadsProbe } from './runtime-probe.mjs'

function createFakePage(events, { backCount = 1 } = {}) {
  const makeLocator = selector => ({
    first() {
      return this
    },
    async count() {
      if (selector.includes('aria-label="Back"')) return backCount
      return 1
    },
    async click() {
      events.push(`click:${selector}`)
    },
    async waitFor({ state }) {
      events.push(`waitFor:${selector}:${state}`)
    },
    async boundingBox() {
      events.push(`boundingBox:${selector}`)
      return { x: 0, y: 48, width: 390, height: 736 }
    },
  })

  return {
    async setViewportSize(size) {
      events.push(`viewport:${size.width}x${size.height}`)
    },
    async goto(url) {
      events.push(`goto:${url}`)
    },
    locator(selector) {
      return makeLocator(selector)
    },
    mouse: {
      async move(x, y) {
        events.push(`mouse.move:${x},${y}`)
      },
      async wheel(dx, dy) {
        events.push(`mouse.wheel:${dx},${dy}`)
      },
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
    waitForPaintedFn: async (_page, channelId, minRows) => {
      events.push(`waitForPainted:${channelId}:${minRows}`)
    },
    settleFramesFn: async (_page, frames) => {
      events.push(`settle:${frames}`)
    },
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      events.push(`trace:start:${scenario}`)
      await fn()
      events.push(`trace:end:${scenario}`)
      return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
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
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      events.push(`trace:start:${scenario}`)
      await fn()
      events.push(`trace:end:${scenario}`)
      return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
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
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      events.push(`trace:start:${scenario}`)
      await fn()
      events.push(`trace:end:${scenario}`)
      return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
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

test('runHomeModuleRoutesProbe warms all five /c/me/* module routes before tracing', async () => {
  const events = []
  const page = {
    locator(selector) {
      return {
        first() { return this },
        async count() { return 1 },
        async click() { events.push(`click:${selector}`) },
      }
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
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      events.push(`trace:start:${scenario}`)
      await fn()
      events.push(`trace:end:${scenario}`)
      return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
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
})

test('runWorkThreadsProbe warms and traces Threads tab, AddWorkProjectDialog, and thread selection', async () => {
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
    async waitForFunction() {
      events.push('wait:threads')
    },
  }
  const coveredSurfaces = new Set()
  const scenarioTraces = []

  await runWorkThreadsProbe({
    page,
    cdp: {},
    dataset: { workThreads: { wt1: 'wt-1', wt2: 'wt-2' } },
    coveredSurfaces,
    scenarioTraces,
    settleFramesFn: async (_page, frames) => { events.push(`settle:${frames}`) },
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      events.push(`trace:start:${scenario}`)
      await fn()
      events.push(`trace:end:${scenario}`)
      return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
  })

  assert.equal(coveredSurfaces.has('work_threads'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'work_threads')
  const startIdx = events.indexOf('trace:start:work_threads')
  const traced = events.slice(startIdx + 1, events.indexOf('trace:end:work_threads'))
  assert.ok(traced.includes('click:[data-testid="work-add-project-button"]'))
  assert.ok(traced.includes('press:Escape'))
  assert.ok(traced.includes('click:[data-testid="work-thread-row-wt-1"]'))
  assert.ok(traced.includes('click:[data-testid="work-thread-row-wt-2"]'))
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
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      events.push(`trace:start:${scenario}`)
      await fn()
      events.push(`trace:end:${scenario}`)
      return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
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
