import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeRichPreviewRevisitFloor,
  MOBILE_CPU_THROTTLE_RATE,
  MOBILE_VIEWPORT_METRICS,
  runMobileViewportNavigation,
} from '../runtime-probe.mjs'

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

  // Verify clean reset in finally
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

test('analyzeRichPreviewRevisitFloor enforces 0 skeleton flash, 0 iframe remount thrash, and 0 blocking preview requests', () => {
  const clean = analyzeRichPreviewRevisitFloor({
    scenario: 'warm_channel_switch',
    skeletonCount: 0,
    iframeRemountCount: 0,
    blockingPreviewRequests: [],
  })
  assert.equal(clean.hazards.length, 0)

  const regressed = analyzeRichPreviewRevisitFloor({
    scenario: 'warm_channel_switch',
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
