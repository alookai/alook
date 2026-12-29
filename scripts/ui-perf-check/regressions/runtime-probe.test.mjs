import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  INBOX_COLD_OPEN_FLOOR_BUDGET,
  MOBILE_INBOX_DRAWER_FLOOR_BUDGET,
} from '../config.mjs'
import { CURRENT_DAEMON_VERSION, readCurrentDaemonVersion } from '../probes/dataset-seeder.mjs'
import {
  closeRuntimeProbeBrowser,
  createLiveActiveSessionsFixture,
  HOME_MODULE_ROUTE_PATHS,
  installOfflineMachineBackdateRoute,
  runActiveSessionsPopoverProbe,
  runDocsSheetProbe,
  runFeedbackPopoverProbe,
  runHomeModuleRoutesProbe,
  runMobileViewportNavigation,
  runOfflineMachineAlertProbe,
  runQuickSwitcherProbe,
  runThemeSwitchProbe,
} from '../runtime-probe.mjs'
import {
  runBootAndScalingProbes,
  runChannelInteractionProbes,
  runMemberForumAndDmProbes,
} from '../probes/shell-and-channel-probes.mjs'
import {
  runInboxChannelJumpProbe,
  runThreadFirstOpenAndCreateProbe,
} from '../probes/thread-and-inbox-jump-probes.mjs'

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
  assert.deepEqual(
    scenarioTraces.map(trace => trace.scenario),
    ['mobile_viewport_navigation', 'mobile_inbox_drawer_open'],
  )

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

test('runFeedbackPopoverProbe warms up, traces open/type/close, and runs a 4-cycle leak probe', async () => {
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

  await runFeedbackPopoverProbe({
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

  assert.equal(coveredSurfaces.has('feedback_popover'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'feedback_popover_toggle')
  assert.equal(sampleIdx, 4)
  assert.equal(leakProbes.length, 1)
  assert.equal(leakProbes[0].cycleName, 'feedback_popover_open_close')
  assert.equal(leakProbes[0].hazards.length, 0)
  const traceStart = events.indexOf('trace:start:feedback_popover_toggle')
  const traceEnd = events.indexOf('trace:end:feedback_popover_toggle')
  assert.ok(traceStart > 0)
  const traced = events.slice(traceStart + 1, traceEnd)
  assert.ok(traced.includes('click:[data-testid="community-server-rail-feedback"]:visible'))
  assert.ok(traced.includes('type:Crisp rail feel'))
  assert.ok(traced.includes('press:Escape'))

  // Fail-closed when feedback trigger is missing from DOM
  const missingPage = {
    locator: () => ({
      first() { return this },
      async count() { return 0 },
    }),
  }
  await assert.rejects(
    runFeedbackPopoverProbe({
      page: missingPage,
      cdp: {},
      coveredSurfaces: new Set(),
      scenarioTraces: [],
      leakProbes: [],
    }),
    /community-server-rail-feedback.*fail-closed/,
  )
})

test(
  'runHomeModuleRoutesProbe warms /c/me/* routes and exercises MachineHelpGallery & BotRolesDialog',
  async () => {
  const events = []
  let registeredMatcher = null
  let registeredHandler = null
  const page = {
    url() { return 'http://localhost:3000/c/me/friends' },
    async goto(href) { events.push(`goto:${href}`) },
    async route(matcher, handler) {
      registeredMatcher = matcher
      registeredHandler = handler
      events.push('route:bots-and-machines')
    },
    async unroute(matcher, handler) {
      assert.equal(matcher, registeredMatcher)
      assert.equal(handler, registeredHandler)
      events.push('unroute:bots-and-machines')
    },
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
    mouse: {
      async move(x, y) { events.push(`move:${x},${y}`) },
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
  assert.equal(coveredSurfaces.has('local_triggers_info_popover'), true)
  assert.equal(scenarioTraces.length, 2)
  assert.equal(scenarioTraces[0].scenario, 'home_module_routes')
  assert.equal(scenarioTraces[1].scenario, 'local_triggers_info_popover')
  assert.equal(typeof registeredMatcher, 'function')
  assert.equal(registeredMatcher(new URL('http://localhost:3000/api/community/bots?view=list')), true)
  assert.equal(registeredMatcher(new URL('http://localhost:3000/api/community/machines?view=list')), true)
  assert.equal(registeredMatcher(new URL('http://localhost:3000/api/community/bots/usage')), false)
  // Verify bots returns [] and empty machines injects one schema-valid online machine fallback.
  const fulfilled = []
  await registeredHandler({
    request: () => ({ method: () => 'GET', url: () => 'http://localhost:3000/api/community/bots' }),
    fetch: async () => ({ ok: () => true, json: async () => ({ bots: [{ id: 'b1' }], observed: true }) }),
    fulfill: async (arg) => { fulfilled.push(arg.json) },
  })
  await registeredHandler({
    request: () => ({ method: () => 'GET', url: () => 'http://localhost:3000/api/community/machines?view=list' }),
    fetch: async () => ({ ok: () => true, json: async () => ({ machines: [], observed: true, complete: true }) }),
    fulfill: async (arg) => { fulfilled.push(arg.json) },
  })
  assert.deepEqual(fulfilled[0], { bots: [], observed: true })
  assert.equal(fulfilled[1].machines.length, 1)
  assert.equal(fulfilled[1].machines[0].status, 'online')
  const liveDaemonVersion = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../../../src/daemon/package.json'), 'utf8'),
  ).version
  assert.equal(fulfilled[1].machines[0].daemonVersion, liveDaemonVersion)
  assert.notEqual(fulfilled[1].machines[0].daemonVersion, '0.1.84')
  assert.ok(events.includes('route:bots-and-machines'))
  assert.ok(events.includes('goto:http://localhost:3000/c/me/bots'))
  assert.ok(events.includes('unroute:bots-and-machines'))
  const startIdx = events.indexOf('trace:start:home_module_routes')
  assert.ok(startIdx > 0)
  const traced = events.slice(startIdx + 1, events.indexOf('trace:end:home_module_routes'))
  for (const href of HOME_MODULE_ROUTE_PATHS) {
    assert.ok(traced.includes(`path:${href}`))
  }
  assert.ok(traced.includes('click:button[aria-label="How machines work"]:visible'))
  assert.ok(traced.includes('waitFor:[data-testid="machine-help-gallery"]:visible'))
  assert.ok(traced.includes('click:[data-testid="machine-help-gallery"] button:has-text("Next")'))
  assert.ok(traced.includes('click:button:has-text("Browse bot roles"):visible'))
  assert.ok(traced.includes('waitFor:[data-testid="bot-roles-dialog"]:visible'))
  assert.ok(traced.includes('click:[data-testid="bot-roles-dialog"] button[aria-label="Next role"]'))
  assert.ok(traced.includes('waitFor:[data-testid="bot-roles-dialog"]:hidden'))
  assert.ok(traced.includes('press:Escape'))
  assert.ok(traced.includes('waitFor:[data-testid="machine-help-gallery"]:hidden'))
  const popoverStartIdx = events.indexOf('trace:start:local_triggers_info_popover')
  assert.ok(popoverStartIdx > 0)
  const popoverTraced = events.slice(
    popoverStartIdx + 1,
    events.indexOf('trace:end:local_triggers_info_popover'),
  )
  assert.ok(popoverTraced.includes('click:[data-testid="local-triggers-info-trigger"]:visible'))
  assert.ok(popoverTraced.includes('waitFor:[data-testid="local-triggers-info-popover"]:visible'))
  assert.ok(popoverTraced.includes('waitFor:[data-testid="local-triggers-info-popover"]:hidden'))
})

test('runHomeModuleRoutesProbe fails closed when Browse bot roles trigger is missing and still unroutes', async () => {
  const events = []
  const page = {
    async route() { events.push('route:bots') },
    async unroute() { events.push('unroute:bots') },
    locator(selector) {
      return {
        first() { return this },
        async count() { return selector.includes('Browse bot roles') ? 0 : 1 },
        async click() { events.push(`click:${selector}`) },
        async waitFor() {},
      }
    },
    keyboard: { async press() {} },
    async waitForFunction() {},
  }
  await assert.rejects(
    runHomeModuleRoutesProbe({
      page,
      cdp: {},
      coveredSurfaces: new Set(),
      scenarioTraces: [],
      settleFramesFn: async () => {},
      withCdpTraceFn: makeTraceRecorder(events),
    }),
    /Expected trigger button:has-text\("Browse bot roles"\):visible/,
  )
  assert.ok(events.includes('route:bots'))
  assert.ok(events.includes('unroute:bots'))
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

    const matchesEntry = (selector, entry) => {
      if (!entry) return false
      const prefix = entry.kind === 'dm'
        ? 'community-inbox-unread-dm-'
        : 'community-inbox-unread-channel-'
      const fullTestId = `${prefix}${entry.id}`
      if (selector.includes(`:not([data-testid="${fullTestId}"])`)) return false
      if (selector.includes(`[data-testid="${fullTestId}"]`)) return true
      if (selector.includes(`[data-testid^="${prefix}"]`)) return true
      return false
    }

    const normalizeEntry = item => (
      typeof item === 'string' ? { id: item, kind: 'channel' } : item
    )

    const makeLocator = (selector) => ({
      first() { return this },
      async count() {
        if (selector === '[data-testid="community-inbox-trigger"]') return 1
        if (selector.includes('community-channel-row-ch-large')) return 1
        if (selector.includes('community-inbox-deck-dots')) return 0
        return matchesEntry(selector, activeUnread) ? 1 : 0
      },
      async isVisible() {
        if (selector === '[data-testid="community-inbox-tab-list"]') return inboxOpen
        return false
      },
      async waitFor() {},
      async getAttribute(attr) {
        if (attr === 'data-testid' && activeUnread) {
          const prefix = activeUnread.kind === 'dm'
            ? 'community-inbox-unread-dm-'
            : 'community-inbox-unread-channel-'
          return `${prefix}${activeUnread.id}`
        }
        return null
      },
      async hover() { events.push(`hover:${activeUnread?.id}`) },
      async click() {
        if (selector === '[data-testid="community-inbox-trigger"]') {
          inboxOpen = true
          const next = queue.shift()
          activeUnread = next ? normalizeEntry(next) : null
          events.push(`open-inbox:${activeUnread?.id ?? 'empty'}`)
          return
        }
        if (selector.includes('community-channel-row-ch-large')) {
          events.push('return:ch-large')
          return
        }
        if (
          selector.includes('community-inbox-unread-channel-')
          || selector.includes('community-inbox-unread-dm-')
        ) {
          inboxOpen = false
          events.push(`jump:${activeUnread?.id}`)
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

  // Case 5: Callback returns analyzeInboxJumpFloor result and median result is consumed when attempts are clean
  let returnedFloors = []
  const h5 = makeInboxHarness({ unreadQueue: ['ch-beta', 'ch-server-b', 'ch-dm-1'], sampleHazards: [spike, [], []] })
  const traces5 = []
  await runInboxChannelJumpProbe({
    page: h5.page,
    cdp: {},
    dataset,
    coveredSurfaces: new Set(),
    scenarioTraces: traces5,
    withCdpTraceFn: async (_cdp, _page, scenario, fn, opts) => {
      const results = []
      for (let i = 0; i < 3; i += 1) {
        if (i > 0) await opts.beforeRetry()
        results.push(await fn())
      }
      returnedFloors = results
      return { result: results[1], analysis: { scenario, metrics: { maxLoafMs: 40 }, hazards: [], sampleCount: 3 } }
    },
    waitForPaintedFn: async () => {},
    settleFramesFn: async () => {},
  })
  assert.equal(returnedFloors.length, 3)
  assert.strictEqual(traces5[0].inboxJumpFloor, returnedFloors[1])
  assert.equal(traces5[0].hazards.length, 0)

  // Case 6: When text channels exhaust after attempt 1, beforeRetry falls back cleanly to unread DM cards
  const c6 = await runCase({
    unreadQueue: [
      { id: 'ch-beta', kind: 'channel' },
      { id: 'dm-1', kind: 'dm' },
      { id: 'dm-2', kind: 'dm' },
    ],
    sampleHazards: [spike, [], []],
  })
  assert.equal(c6.trace.sampleCount, 3)
  assert.equal(c6.trace.hazards.length, 0)
  assert.deepEqual(
    c6.events.filter(e => e.startsWith('jump:') || e.startsWith('return:')),
    ['jump:ch-beta', 'return:ch-large', 'jump:dm-1', 'return:ch-large', 'jump:dm-2', 'return:ch-large'],
  )

  // Case 7: Already-attempted channel is excluded via :not(...) on retry so stale deck cards are skipped
  const c7 = await runCase({
    unreadQueue: [
      { id: 'ch-beta', kind: 'channel' },
      { id: 'ch-beta', kind: 'channel' },
    ],
    sampleHazards: [spike, [], []],
  })
  assert.equal(c7.trace.sampleCount, 1)
})

test('popover_inbox_toggle aligns inboxFloor with the selected median attempt across withCdpTrace retries', async () => {
  const runInboxToggleRetry = async (attemptSkeletons) => {
    let attemptIdx = -1
    const emitter = new EventEmitter()
    const makeLoc = selector => ({
      first() { return this },
      locator(child) { return makeLoc(`${selector} ${child}`) },
      async count() {
        if (selector.includes('community-channel-row-') || selector === '[data-testid="community-inbox-trigger"]') return 1
        return 0
      },
      async click() {},
      async waitFor() {},
      async isVisible() { return false },
      async evaluate() { return false },
      async boundingBox() { return null },
    })
    emitter.locator = makeLoc
    emitter.keyboard = { async press() {} }
    emitter.mouse = { async move() {}, async click() {}, async wheel() {} }
    emitter.waitForTimeout = async () => {}
    emitter.evaluate = async (fn, arg) => {
      if (arg === 'inbox-skeleton') return attemptSkeletons[Math.max(0, attemptIdx)]
      if (arg === 'inbox-error') return 0
      if (typeof arg === 'string') {
        if (arg.startsWith('warm-switch-iframe:')) {
          return { disconnectedCount: 0, connectedCount: 0, remountCount: 0, observedPreviewCount: 1 }
        }
        return 0
      }
      if (arg && typeof arg === 'object' && 'observerKey' in arg) return undefined
      if (fn.toString().includes('community-inbox-trigger')) {
        return { firstVisibleMotionMs: 24, messagesPaintedMs: 58 }
      }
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
      settleChannelWarmVisitFn: async () => {},
      waitForPaintedFn: async () => {},
      waitForRichPreviewReadyFn: async () => true,
      settleFramesFn: async () => {},
      withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
        if (scenario !== 'popover_inbox_toggle') {
          const res = await fn()
          return { result: res, analysis: { scenario, metrics: {}, hazards: [] } }
        }
        const results = []
        for (let i = 0; i < 3; i += 1) {
          attemptIdx = i
          results.push(await fn())
        }
        // Median attempt is attempt index 1
        return { result: results[1], analysis: { scenario, metrics: { maxLoafMs: 55 }, hazards: [] } }
      },
    })
    return scenarioTraces.find(t => t.scenario === 'popover_inbox_toggle')
  }

  // Median attempt 2 is clean; dirty attempt 3 must not overwrite it
  const cleanMedian = await runInboxToggleRetry([0, 0, 2])
  assert.equal(cleanMedian.inboxFloor.skeletonCount, 0)
  assert.equal(cleanMedian.hazards.length, 0)

  // Median attempt 2 has a skeleton flash; clean attempt 3 must not mask it
  const regressedMedian = await runInboxToggleRetry([0, 2, 0])
  assert.equal(regressedMedian.inboxFloor.skeletonCount, 2)
  assert.deepEqual(regressedMedian.hazards.map(h => h.ruleId), ['runtime-inbox-skeleton-flash'])
})

test('runChannelInteractionProbes traces cold open before warm toggle and flags cold errors', async () => {
  const emitter = new EventEmitter()
  const makeLoc = selector => ({
    first() { return this },
    locator(child) { return makeLoc(`${selector} ${child}`) },
    async count() {
      if (
        selector.includes('community-channel-row-')
        || selector === '[data-testid="community-inbox-trigger"]'
      ) {
        return 1
      }
      return 0
    },
    async click() {},
    async waitFor() {},
    async isVisible() { return false },
    async evaluate() { return false },
    async boundingBox() { return null },
  })
  emitter.locator = makeLoc
  emitter.keyboard = { async press() {} }
  emitter.mouse = { async move() {}, async click() {}, async wheel() {} }
  emitter.waitForTimeout = async () => {}
  emitter.evaluate = async (fn, arg) => {
    if (arg === 'inbox-cold-error') return 1
    if (typeof arg === 'string') {
      if (arg.startsWith('warm-switch-iframe:')) {
        return { disconnectedCount: 0, connectedCount: 0, remountCount: 0, observedPreviewCount: 1 }
      }
      return 0
    }
    if (arg && typeof arg === 'object' && 'observerKey' in arg) return undefined
    if (fn.toString().includes('community-inbox-trigger')) {
      return { firstVisibleMotionMs: 42, messagesPaintedMs: 96 }
    }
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
    settleChannelWarmVisitFn: async () => {},
    waitForPaintedFn: async () => {},
    waitForRichPreviewReadyFn: async () => true,
    settleFramesFn: async () => {},
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      const result = await fn()
      return { result, analysis: { scenario, metrics: {}, hazards: [] } }
    },
  })
  const coldIdx = scenarioTraces.findIndex(t => t.scenario === 'popover_inbox_cold_open')
  const warmIdx = scenarioTraces.findIndex(t => t.scenario === 'popover_inbox_toggle')
  assert.ok(coldIdx >= 0 && warmIdx > coldIdx, 'expected popover_inbox_cold_open before popover_inbox_toggle')
  assert.deepEqual(
    scenarioTraces[coldIdx].hazards.map(h => h.ruleId),
    ['runtime-inbox-load-error-flash'],
  )

  // Fail-closed: throwing page.evaluate during wall-clock capture must emit missing-timing errors
  const brokenEmitter = new EventEmitter()
  brokenEmitter.locator = makeLoc
  brokenEmitter.keyboard = { async press() {} }
  brokenEmitter.mouse = { async move() {}, async click() {}, async wheel() {} }
  brokenEmitter.waitForTimeout = async () => {}
  brokenEmitter.evaluate = async (fn, arg) => {
    if (typeof arg === 'string') return 0
    if (arg && typeof arg === 'object' && 'observerKey' in arg) return undefined
    if (fn.toString().includes('community-inbox-trigger')) throw new Error('Execution context destroyed')
    return fn.toString().includes('return null') ? null : []
  }
  const brokenTraces = []
  await runChannelInteractionProbes({
    page: brokenEmitter,
    cdp: {},
    dataset: { serverA: { id: 'srv-a', betaCh: 'ch-beta', largeCh: 'ch-large', threadAnchorMsgId: null } },
    coveredSurfaces: new Set(),
    scenarioTraces: brokenTraces,
    leakProbes: [],
    settleChannelWarmVisitFn: async () => {},
    waitForPaintedFn: async () => {},
    waitForRichPreviewReadyFn: async () => true,
    settleFramesFn: async () => {},
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      const result = await fn()
      return { result, analysis: { scenario, metrics: {}, hazards: [] } }
    },
  })
  const brokenToggle = brokenTraces.find(t => t.scenario === 'popover_inbox_toggle')
  assert.deepEqual(
    brokenToggle.hazards.map(h => h.ruleId),
    ['runtime-inbox-first-visible-motion-missing', 'runtime-inbox-messages-painted-missing'],
  )

  // Real measurements in popover_inbox_cold_open (no hardcoded 0 / [] / [])
  const coldMeasuredEmitter = new EventEmitter()
  coldMeasuredEmitter.locator = makeLoc
  coldMeasuredEmitter.keyboard = { async press() {} }
  coldMeasuredEmitter.mouse = { async move() {}, async click() {}, async wheel() {} }
  coldMeasuredEmitter.waitForTimeout = async () => {}
  coldMeasuredEmitter.evaluate = async (fn, arg) => {
    if (arg === 'inbox-cold-error') return 0
    if (arg === 'inbox-cold-skeleton') return INBOX_COLD_OPEN_FLOOR_BUDGET.maxSkeletonFlashes + 1
    if (typeof arg === 'string') {
      if (arg.startsWith('warm-switch-iframe:')) {
        return { disconnectedCount: 0, connectedCount: 0, remountCount: 0, observedPreviewCount: 1 }
      }
      return 0
    }
    if (arg && typeof arg === 'object' && 'observerKey' in arg) return undefined
    if (fn.toString().includes('community-inbox-trigger')) {
      coldMeasuredEmitter.emit('request', {
        method: () => 'GET',
        url: () => 'http://localhost:3000/api/community/users/me/attention?limit=50',
      })
      coldMeasuredEmitter.emit('request', {
        method: () => 'GET',
        url: () => 'http://localhost:3000/api/community/channels/ch-beta/messages?entry=1',
      })
      coldMeasuredEmitter.emit('requestfinished', {
        method: () => 'GET',
        url: () => 'http://localhost:3000/api/community/users/me/attention?limit=50',
      })
      coldMeasuredEmitter.emit('requestfinished', {
        method: () => 'GET',
        url: () => 'http://localhost:3000/api/community/channels/ch-beta/messages?entry=1',
      })
      return { firstVisibleMotionMs: 65, messagesPaintedMs: 140 }
    }
    return fn.toString().includes('return null') ? null : []
  }
  const coldMeasuredTraces = []
  await runChannelInteractionProbes({
    page: coldMeasuredEmitter,
    cdp: {},
    dataset: { serverA: { id: 'srv-a', betaCh: 'ch-beta', largeCh: 'ch-large', threadAnchorMsgId: null } },
    coveredSurfaces: new Set(),
    scenarioTraces: coldMeasuredTraces,
    leakProbes: [],
    settleChannelWarmVisitFn: async () => {},
    waitForPaintedFn: async () => {},
    waitForRichPreviewReadyFn: async () => true,
    settleFramesFn: async () => {},
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      const result = await fn()
      return { result, analysis: { scenario, metrics: {}, hazards: [] } }
    },
  })
  const coldMeasured = coldMeasuredTraces.find(t => t.scenario === 'popover_inbox_cold_open')
  assert.equal(coldMeasured.inboxFloor.skeletonCount, INBOX_COLD_OPEN_FLOOR_BUDGET.maxSkeletonFlashes + 1)
  assert.deepEqual(
    coldMeasured.inboxFloor.attentionRequests,
    ['/api/community/users/me/attention?limit=50'],
  )
  assert.deepEqual(
    coldMeasured.inboxFloor.messageRequests,
    ['/api/community/channels/ch-beta/messages?entry=1'],
  )
  assert.deepEqual(
    coldMeasured.hazards.map(h => h.ruleId),
    ['runtime-inbox-skeleton-flash', 'runtime-inbox-cached-reopen-attention-fetch'],
  )

  // Fail-closed when community-inbox-trigger is absent
  const missingInboxEmitter = new EventEmitter()
  missingInboxEmitter.locator = selector => ({
    first() { return this },
    locator(child) { return missingInboxEmitter.locator(`${selector} ${child}`) },
    async count() { return selector.includes('community-channel-row-') ? 1 : 0 },
    async click() {},
    async waitFor() {},
    async isVisible() { return false },
    async evaluate() { return false },
    async boundingBox() { return null },
  })
  missingInboxEmitter.keyboard = { async press() {} }
  missingInboxEmitter.mouse = { async move() {}, async click() {}, async wheel() {} }
  missingInboxEmitter.evaluate = async (fn, arg) => {
    if (typeof arg === 'string') {
      if (arg.startsWith('warm-switch-iframe:')) {
        return { disconnectedCount: 0, connectedCount: 0, remountCount: 0, observedPreviewCount: 1 }
      }
      return 0
    }
    if (arg && typeof arg === 'object' && 'observerKey' in arg) return undefined
    return fn.toString().includes('return null') ? null : []
  }
  await assert.rejects(
    runChannelInteractionProbes({
      page: missingInboxEmitter,
      cdp: {},
      dataset: { serverA: { id: 'srv-a', betaCh: 'ch-beta', largeCh: 'ch-large', threadAnchorMsgId: null } },
      coveredSurfaces: new Set(),
      scenarioTraces: [],
      leakProbes: [],
      settleChannelWarmVisitFn: async () => {},
      waitForPaintedFn: async () => {},
      waitForRichPreviewReadyFn: async () => true,
      settleFramesFn: async () => {},
      withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
        const result = await fn()
        return { result, analysis: { scenario, metrics: {}, hazards: [] } }
      },
    }),
    /community-inbox-trigger.*fail-closed/,
  )
})

test(
  'runMobileViewportNavigation flags load errors and wall-clock breaches during mobile_inbox_drawer_open',
  async () => {
  const events = []
  const page = createFakePage(events)
  page.evaluate = async (fn, arg) => {
    if (arg === 'mobile-inbox-error') return 1
    if (arg === 'mobile-inbox-skeleton') return 0
    if (arg && typeof arg === 'object' && 'surfaceMode' in arg) {
      assert.equal(arg.surfaceMode, 'mobile')
      events.push('install:mobile-inbox-wall-clock')
      return undefined
    }
    if (fn.toString().includes('__alookMobileInboxWallClockPromise')) {
      events.push('read:mobile-inbox-wall-clock')
      return { firstVisibleMotionMs: 210, messagesPaintedMs: 520 }
    }
    return undefined
  }
  const scenarioTraces = []

  await runMobileViewportNavigation({
    page,
    cdp: {},
    baseUrl: 'http://localhost:3000',
    dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large', betaCh: 'ch-beta' } },
    coveredSurfaces: new Set(),
    scenarioTraces,
    waitForPaintedFn: async () => {},
    settleFramesFn: async () => {},
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      const result = await fn()
      return { result, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
  })

  const installIdx = events.indexOf('install:mobile-inbox-wall-clock')
  const clickIdx = events.indexOf('click:[data-testid="community-inbox-trigger"]:visible')
  const readIdx = events.indexOf('read:mobile-inbox-wall-clock')
  assert.ok(installIdx >= 0 && clickIdx > installIdx && readIdx > clickIdx)

  const drawerTrace = scenarioTraces.find(t => t.scenario === 'mobile_inbox_drawer_open')
  assert.ok(drawerTrace, 'expected mobile_inbox_drawer_open trace')
  assert.equal(
    drawerTrace.inboxFloor.budget.maxFirstVisibleMotionMs,
    MOBILE_INBOX_DRAWER_FLOOR_BUDGET.maxFirstVisibleMotionMs,
  )
  assert.equal(
    drawerTrace.inboxFloor.budget.maxMessagesPaintedMs,
    MOBILE_INBOX_DRAWER_FLOOR_BUDGET.maxMessagesPaintedMs,
  )
  assert.equal(drawerTrace.inboxFloor.firstVisibleMotionMs, 210)
  assert.equal(drawerTrace.inboxFloor.messagesPaintedMs, 520)
  assert.deepEqual(
    drawerTrace.hazards.map(h => h.ruleId),
    ['runtime-inbox-load-error-flash'],
  )

  // Wall-clock breach + skeleton flash on mobile drawer are flagged
  const slowPage = createFakePage([])
  slowPage.evaluate = async (fn, arg) => {
    if (arg === 'mobile-inbox-error') return 0
    if (arg === 'mobile-inbox-skeleton') return 1
    if (arg && typeof arg === 'object' && 'surfaceMode' in arg) {
      assert.equal(arg.surfaceMode, 'mobile')
      return undefined
    }
    if (fn.toString().includes('__alookMobileInboxWallClockPromise')) {
      return {
        firstVisibleMotionMs: MOBILE_INBOX_DRAWER_FLOOR_BUDGET.maxFirstVisibleMotionMs + 50,
        messagesPaintedMs: MOBILE_INBOX_DRAWER_FLOOR_BUDGET.maxMessagesPaintedMs + 80,
      }
    }
    return undefined
  }
  const slowTraces = []
  await runMobileViewportNavigation({
    page: slowPage,
    cdp: {},
    baseUrl: 'http://localhost:3000',
    dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large', betaCh: 'ch-beta' } },
    coveredSurfaces: new Set(),
    scenarioTraces: slowTraces,
    waitForPaintedFn: async () => {},
    settleFramesFn: async () => {},
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      const result = await fn()
      return { result, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
  })
  const slowDrawer = slowTraces.find(t => t.scenario === 'mobile_inbox_drawer_open')
  assert.deepEqual(
    slowDrawer.hazards.map(h => h.ruleId),
    [
      'runtime-inbox-skeleton-flash',
      'runtime-inbox-first-visible-motion-budget',
      'runtime-inbox-messages-painted-budget',
    ],
  )
})

test('runThreadFirstOpenAndCreateProbe aligns opener requests and unknown skeleton count with the selected median attempt', async () => {
  const runThreadRetry = async ({ attemptUnknowns, attemptRedundantOpener }) => {
    let attemptIdx = -1
    const emitter = new EventEmitter()
    const makeLoc = selector => ({
      first() { return this },
      async count() { return selector.includes('community-thread-indicator-msg-anchor') ? 1 : 0 },
      async isVisible() { return false },
      async hover() {},
      async click() {
        if (selector.includes('community-thread-indicator-msg-anchor') && attemptRedundantOpener[attemptIdx]) {
          emitter.emit('request', {
            method: () => 'GET',
            url: () => 'http://localhost:3000/api/community/messages/msg-anchor',
          })
        }
      },
      async waitFor() {},
    })
    emitter.locator = makeLoc
    emitter.waitForTimeout = async () => {}
    emitter.evaluate = async (_fn, arg) => {
      if (arg === 'thread-open:unknown') return attemptUnknowns[Math.max(0, attemptIdx)]
      if (arg && typeof arg === 'object' && 'observerKey' in arg) return undefined
      return null
    }
    const scenarioTraces = []
    await runThreadFirstOpenAndCreateProbe({
      page: emitter,
      cdp: {},
      dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large', threadAnchorMsgId: 'msg-anchor' } },
      coveredSurfaces: new Set(),
      scenarioTraces,
      settleFramesFn: async () => {},
      withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
        const results = []
        for (let i = 0; i < 3; i += 1) {
          attemptIdx = i
          results.push(await fn({ sampleDomNodes: async () => {} }))
        }
        return { result: results[1], analysis: { scenario, metrics: { maxLoafMs: 45 }, hazards: [] } }
      },
    })
    return scenarioTraces[0]
  }

  // Median attempt 2 is clean; dirty attempt 3 must not leak into threadOpenFloor
  const cleanMedian = await runThreadRetry({
    attemptUnknowns: [0, 0, 1],
    attemptRedundantOpener: [false, false, true],
  })
  assert.equal(cleanMedian.threadOpenFloor.unknownSkeletonCount, 0)
  assert.deepEqual(cleanMedian.threadOpenFloor.redundantOpenerRequests, [])
  assert.equal(cleanMedian.hazards.some(h => h.ruleId === 'runtime-thread-unknown-skeleton-flash'), false)
  assert.equal(cleanMedian.hazards.some(h => h.ruleId === 'runtime-thread-redundant-opener-fetch'), false)

  // Median attempt 2 has both regressions; clean attempt 3 must not mask them
  const regressedMedian = await runThreadRetry({
    attemptUnknowns: [0, 1, 0],
    attemptRedundantOpener: [false, true, false],
  })
  assert.equal(regressedMedian.threadOpenFloor.unknownSkeletonCount, 1)
  assert.deepEqual(regressedMedian.threadOpenFloor.redundantOpenerRequests, ['/api/community/messages/msg-anchor'])
  assert.ok(regressedMedian.hazards.some(h => h.ruleId === 'runtime-thread-unknown-skeleton-flash'))
  assert.ok(regressedMedian.hazards.some(h => h.ruleId === 'runtime-thread-redundant-opener-fetch'))
})

test('runMemberForumAndDmProbes warms dm1 and dm2 with settleChannelWarmVisit and expectReadAck before warm_dm_switch', async () => {
  const warmCalls = []
  const events = []
  const emitter = new EventEmitter()
  const makeLoc = selector => ({
    first() { return this },
    async count() { return 0 },
    async waitFor() {},
    async click() { events.push(`click:${selector}`) },
  })
  emitter.locator = makeLoc
  emitter.evaluate = async (_fn, arg) => {
    if (typeof arg === 'string') {
      if (arg.startsWith('warm-switch-iframe:')) {
        return { disconnectedCount: 0, connectedCount: 0, remountCount: 0, observedPreviewCount: 0 }
      }
      return 0
    }
    return undefined
  }

  const scenarioTraces = []
  const coveredSurfaces = new Set()
  await runMemberForumAndDmProbes({
    page: emitter,
    cdp: {},
    dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large', forumCh: null }, dm1: 'dm-1', dm2: 'dm-2' },
    coveredSurfaces,
    scenarioTraces,
    runDocsSheetProbeFn: async () => null,
    settleChannelWarmVisitFn: async (_page, channelId, triggerFn, _waitFn, opts = {}) => {
      warmCalls.push({ channelId, opts })
      await triggerFn()
    },
    waitForPaintedFn: async (_page, channelId, min) => { events.push(`waitForPainted:${channelId}:${min}`) },
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      const result = await fn()
      return { result, analysis: { scenario, metrics: {}, hazards: [] } }
    },
  })

  assert.equal(coveredSurfaces.has('dm_switch'), true)
  assert.deepEqual(warmCalls, [
    { channelId: 'dm-1', opts: { expectReadAck: true } },
    { channelId: 'dm-2', opts: { expectReadAck: true } },
    { channelId: 'dm-1', opts: {} },
  ])
  assert.equal(scenarioTraces.find(t => t.scenario === 'warm_dm_switch')?.hazards.length, 0)
})

test('runBootAndScalingProbes traces cold_channel_switch with click-to-paint timing and waterfall checks', async () => {
  const runBootCase = async ({ elapsedMs, withCdp = true }) => {
    const events = []
    let now = 100
    const emitter = new EventEmitter()
    emitter.goto = async (url) => { events.push(`goto:${url}`) }
    emitter.locator = selector => ({
      first() { return this },
      async click() {
        events.push(`click:${selector}`)
        now += elapsedMs
      },
    })
    emitter.evaluate = async (fn, arg) => {
      if (typeof arg === 'string') {
        return { domNodes: 400, mountedRows: 15 }
      }
      if (arg && typeof arg === 'object' && 'prefix' in arg) {
        return [{ name: 'shell.js', decodedBytes: 120 * 1024, transferBytes: 40 * 1024 }]
      }
      const src = fn.toString()
      if (src.includes('getEntriesByType')) return []
      return { domNodes: 400, mountedRows: 15 }
    }
    const coveredSurfaces = new Set()
    const scalingProbes = []
    const scenarioTraces = []
    const res = await runBootAndScalingProbes({
      page: emitter,
      cdp: withCdp ? {} : null,
      baseUrl: 'http://localhost:3000',
      dataset: {
        smallCount: 25,
        largeCount: 50,
        serverA: { id: 'srv-a', smallCh: 'ch-small', largeCh: 'ch-large' },
      },
      coveredSurfaces,
      scalingProbes,
      scenarioTraces: withCdp ? scenarioTraces : null,
      waitForPaintedFn: async (_p, cid) => { events.push(`painted:${cid}`) },
      settleFramesFn: async () => {},
      collectLiveCssomFn: async () => ({ rootHasRules: [], leakedContainerRules: [] }),
      nowFn: () => now,
      withCdpTraceFn: async (_cdp, _page, scenario, fn, opts) => {
        assert.equal(opts.confirmTimingBreach, false)
        const result = await fn()
        return { result, analysis: { scenario, metrics: { maxLoafMs: 80, clsScore: 0 }, hazards: [] } }
      },
    })
    return { res, coveredSurfaces, scalingProbes, scenarioTraces, events }
  }

  const fast = await runBootCase({ elapsedMs: 185 })
  assert.equal(fast.coveredSurfaces.has('cold_channel_switch'), true)
  assert.equal(fast.coveredSurfaces.has('channel_message_list'), true)
  assert.equal(fast.coveredSurfaces.has('community_shell_cssom'), true)
  assert.equal(fast.scenarioTraces.length, 1)
  assert.equal(fast.scenarioTraces[0].scenario, 'cold_channel_switch')
  assert.equal(fast.scenarioTraces[0].coldChannelSwitchFloor.clickToPaintMs, 185)
  assert.equal(fast.scenarioTraces[0].hazards.length, 0)

  const slow = await runBootCase({ elapsedMs: 1500 })
  assert.deepEqual(
    slow.scenarioTraces[0].hazards.map(h => h.ruleId),
    ['runtime-cold-channel-switch-budget'],
  )

  const noCdp = await runBootCase({ elapsedMs: 120, withCdp: false })
  assert.equal(noCdp.coveredSurfaces.has('cold_channel_switch'), false)
  assert.equal(noCdp.scenarioTraces.length, 0)
})

test('createLiveActiveSessionsFixture connects WS, reports working bot+clone, and cleans up resources', async () => {
  const sentFrames = []
  const reqLog = []
  let closed = false

  const makeSocket = ({ failOnOpen = false } = {}) => {
    const emitter = new EventEmitter()
    emitter.readyState = 1
    emitter.addEventListener = (ev, fn) => emitter.once(ev, fn)
    emitter.send = frame => sentFrames.push(JSON.parse(frame))
    emitter.close = () => {
      closed = true
      emitter.readyState = 3
      queueMicrotask(() => emitter.emit('close'))
    }
    queueMicrotask(() => emitter.emit(failOnOpen ? 'error' : 'open', new Error('ws boom')))
    return emitter
  }

  const fakeClient = {
    async auth() { return { user: { id: 'u1' } } },
    async req(method, path) {
      reqLog.push(`${method} ${path}`)
      if (path === '/api/community/machines/pair') return { tokenId: 'tok_1' }
      if (path === '/api/community/machines?view=list') {
        return { machines: [{ id: 'm_1', status: 'online' }] }
      }
      if (path === '/api/community/bots') return { bot: { id: 'bot_1' } }
      return {}
    },
  }

  const fixture = await createLiveActiveSessionsFixture({
    baseUrl: 'http://localhost:3000',
    httpClientFactory: () => fakeClient,
    webSocketFactory: (url, opts) => {
      assert.equal(url, 'ws://localhost:3000/api/ws/community-machine')
      assert.equal(opts.headers.authorization, 'Bearer cred_1')
      return makeSocket()
    },
    fetchFn: async () => ({
      ok: true,
      async json() { return { machineId: 'm_1', credential: 'cred_1' } },
    }),
    pollDelayMs: 0,
  })

  const liveDaemonVersion = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../../../src/daemon/package.json'), 'utf8'),
  ).version
  assert.equal(CURRENT_DAEMON_VERSION, liveDaemonVersion)
  assert.notEqual(CURRENT_DAEMON_VERSION, '0.1.84')

  const badRoot = mkdtempSync(join(tmpdir(), 'alook-ui-perf-daemon-ver-'))
  try {
    mkdirSync(join(badRoot, 'src/daemon'), { recursive: true })
    writeFileSync(join(badRoot, 'src/daemon/package.json'), '{"name":"@alook/daemon","version":"  "}\n')
    assert.throws(() => readCurrentDaemonVersion(badRoot), /Missing non-empty daemon version/)
  } finally {
    rmSync(badRoot, { recursive: true, force: true })
  }

  assert.equal(fixture.botId, 'bot_1')
  assert.equal(fixture.machineId, 'm_1')
  assert.equal(sentFrames[0].type, 'ready')
  assert.equal(sentFrames[0].daemonVersion, liveDaemonVersion)
  assert.notEqual(sentFrames[0].daemonVersion, '0.1.84')
  assert.equal(sentFrames[1].type, 'agent_activity')
  assert.equal(sentFrames[1].agentId, 'bot_1')
  assert.equal(sentFrames[1].state, 'running')
  assert.equal(sentFrames[1].clones[0].status, 'working')

  await fixture.cleanup()
  assert.equal(closed, true)
  assert.ok(reqLog.includes('DELETE /api/community/bots/bot_1'))
  assert.ok(reqLog.includes('DELETE /api/community/machines/m_1'))

  // Fails closed returning null when pairing does not yield tokenId
  const missingPair = await createLiveActiveSessionsFixture({
    baseUrl: 'http://localhost:3000',
    httpClientFactory: () => ({
      async auth() {},
      async req() { return {} },
    }),
    pollDelayMs: 0,
  })
  assert.equal(missingPair, null)

  // Cleans up machine when WebSocket fails to open
  reqLog.length = 0
  await assert.rejects(
    () => createLiveActiveSessionsFixture({
      baseUrl: 'http://localhost:3000',
      httpClientFactory: () => fakeClient,
      webSocketFactory: () => makeSocket({ failOnOpen: true }),
      fetchFn: async () => ({
        ok: true,
        async json() { return { machineId: 'm_err', credential: 'cred_err' } },
      }),
      pollDelayMs: 0,
    }),
    /ws boom/,
  )
  assert.ok(reqLog.includes('DELETE /api/community/machines/m_err'))

  // Returns null and cleans up when bot creation returns no bot id
  reqLog.length = 0
  const missingBot = await createLiveActiveSessionsFixture({
    baseUrl: 'http://localhost:3000',
    httpClientFactory: () => ({
      async auth() { return { user: { id: 'u1' } } },
      async req(method, path) {
        reqLog.push(`${method} ${path}`)
        if (path === '/api/community/machines/pair') return { tokenId: 'tok_2' }
        if (path === '/api/community/machines?view=list') {
          return { machines: [{ id: 'm_nobot', status: 'online' }] }
        }
        return {}
      },
    }),
    webSocketFactory: () => makeSocket(),
    fetchFn: async () => ({
      ok: true,
      async json() { return { machineId: 'm_nobot', credential: 'cred_2' } },
    }),
    pollDelayMs: 0,
  })
  assert.equal(missingBot, null)
  assert.ok(reqLog.includes('DELETE /api/community/machines/m_nobot'))

  // Recovers from 409 MACHINE_LIMIT_REACHED by cascade-deleting the existing machine slot and retrying pair
  const retryLog = []
  let pairAttempts = 0
  const quotaFixture = await createLiveActiveSessionsFixture({
    baseUrl: 'http://localhost:3000',
    httpClientFactory: () => ({
      async auth() { return { user: { id: 'u1' } } },
      async req(method, path, body) {
        retryLog.push({ method, path, body })
        if (path === '/api/community/machines/pair') {
          pairAttempts += 1
          if (pairAttempts === 1) {
            const err = new Error('MACHINE_LIMIT_REACHED')
            err.status = 409
            throw err
          }
          return { tokenId: 'tok_retry' }
        }
        if (path === '/api/community/machines?view=list') {
          return { machines: [{ id: 'm_old', status: pairAttempts === 1 ? 'offline' : 'online' }] }
        }
        if (path === '/api/community/bots') return { bot: { id: 'bot_retry' } }
        return {}
      },
    }),
    webSocketFactory: () => makeSocket(),
    fetchFn: async () => ({
      ok: true,
      async json() { return { machineId: 'm_old', credential: 'cred_retry' } },
    }),
    pollDelayMs: 0,
  })
  assert.equal(quotaFixture.botId, 'bot_retry')
  assert.ok(
    retryLog.some(r => r.method === 'DELETE' && r.path === '/api/community/machines/m_old' && r.body?.cascade === true),
  )
  await quotaFixture.cleanup()
})

test(
  'runActiveSessionsPopoverProbe exercises pinned open/close, traces, runs 4-cycle leak probe, and cleans up',
  async () => {
  const events = []
  let popoverOpen = false
  let cleanedUp = false
  const makeLoc = selector => ({
    first() { return this },
    async isVisible() {
      if (selector.includes('active-sessions-popover')) return popoverOpen
      if (selector.includes('active-sessions-close')) return popoverOpen
      return true
    },
    async click() {
      events.push(`click:${selector}`)
      if (selector.includes('active-sessions-close')) popoverOpen = false
      else if (selector.includes('active-sessions')) popoverOpen = !popoverOpen
    },
    async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
  })
  const page = {
    locator: makeLoc,
    mouse: { async move(x, y) { events.push(`mouse.move:${x},${y}`) } },
  }
  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const leakProbes = []
  let sampleIdx = 0

  await runActiveSessionsPopoverProbe({
    page,
    cdp: {},
    baseUrl: 'http://localhost:3000',
    coveredSurfaces,
    scenarioTraces,
    leakProbes,
    setupActiveSessionFn: async () => ({
      botId: 'bot_1',
      machineId: 'm_1',
      async cleanup() { cleanedUp = true },
    }),
    settleFramesFn: async (_p, n) => { events.push(`settle:${n}`) },
    withCdpTraceFn: async (_cdp, _page, scenario, fn, opts) => {
      events.push(`trace:start:${scenario}`)
      await fn()
      popoverOpen = true
      await opts.beforeRetry()
      assert.equal(popoverOpen, false)
      events.push(`trace:end:${scenario}`)
      return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
    sampleCdpMetricsFn: async () => {
      sampleIdx += 1
      return { nodes: 1400, listeners: 800 }
    },
  })

  assert.equal(coveredSurfaces.has('active_sessions_popover'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'active_sessions_popover_toggle')
  assert.equal(sampleIdx, 4)
  assert.equal(leakProbes.length, 1)
  assert.equal(leakProbes[0].cycleName, 'active_sessions_popover_open_close')
  assert.equal(leakProbes[0].hazards.length, 0)
  assert.equal(cleanedUp, true)
  assert.equal(popoverOpen, false)

  const traceStart = events.indexOf('trace:start:active_sessions_popover_toggle')
  const traceEnd = events.indexOf('trace:end:active_sessions_popover_toggle')
  const traced = events.slice(traceStart + 1, traceEnd)
  assert.ok(traced.includes('click:[data-testid="community-server-rail-active-sessions"]'))
  assert.ok(traced.includes('click:[data-testid="community-server-rail-active-sessions-close"]'))

  // Returns cleanly without marking surface covered when fixture setup returns null
  const emptyCovered = new Set()
  await runActiveSessionsPopoverProbe({
    page,
    cdp: {},
    baseUrl: 'http://localhost:3000',
    coveredSurfaces: emptyCovered,
    scenarioTraces: [],
    leakProbes: [],
    setupActiveSessionFn: async () => null,
  })
  assert.equal(emptyCovered.size, 0)
})

test(
  'runThemeSwitchProbe toggles Light<->Dark, checks root parity, flags drift, and restores initial theme',
  async () => {
  const runThemeCase = async ({ initialMode = 'light', brokenDarkAttr = false, settingsCount = 1 } = {}) => {
    const events = []
    let mode = initialMode
    let settingsOpen = false
    const makeLoc = selector => ({
      first() { return this },
      async count() {
        if (selector.includes('community-user-settings-open')) return settingsCount
        return 1
      },
      async isVisible() {
        if (selector.includes('community-settings-shell')) return settingsOpen
        return true
      },
      async click() {
        events.push(`click:${selector}`)
        if (selector.includes('community-user-settings-open')) settingsOpen = true
        else if (selector.includes('community-settings-close')) settingsOpen = false
        else if (selector.includes('button:has-text("Dark")')) mode = 'dark'
        else if (selector.includes('button:has-text("Light")')) mode = 'light'
      },
      async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
    })
    const page = {
      locator: makeLoc,
      async waitForTimeout() {},
      async waitForFunction() {},
      async evaluate() {
        return {
          hasDarkClass: mode === 'dark',
          hasLightClass: mode === 'light',
          colorMode: brokenDarkAttr && mode === 'dark' ? 'light' : mode,
          tnMode: brokenDarkAttr && mode === 'dark' ? 'light' : mode,
          colorScheme: brokenDarkAttr && mode === 'dark' ? 'light' : mode,
        }
      },
    }
    const coveredSurfaces = new Set()
    const scenarioTraces = []
    await runThemeSwitchProbe({
      page,
      cdp: {},
      coveredSurfaces,
      scenarioTraces,
      settleFramesFn: async () => {},
      transitionWaitMs: 0,
      withCdpTraceFn: async (_cdp, _page, scenario, fn, opts) => {
        const result = await fn()
        if (opts?.beforeRetry) {
          mode = 'dark'
          await opts.beforeRetry()
          assert.equal(mode, 'light')
        }
        return { result, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
      },
    })
    return { coveredSurfaces, scenarioTraces, finalMode: mode, settingsOpen, events }
  }

  const clean = await runThemeCase({ initialMode: 'light' })
  assert.equal(clean.coveredSurfaces.has('theme_switch'), true)
  assert.equal(clean.scenarioTraces.length, 1)
  assert.equal(clean.scenarioTraces[0].scenario, 'theme_switch')
  assert.equal(clean.scenarioTraces[0].themeSwitchFloor.transitionsCompleted, 2)
  assert.equal(clean.scenarioTraces[0].hazards.length, 0)
  assert.equal(clean.finalMode, 'light')
  assert.equal(clean.settingsOpen, false)

  const restoreDark = await runThemeCase({ initialMode: 'dark' })
  assert.equal(restoreDark.finalMode, 'dark')
  assert.equal(restoreDark.settingsOpen, false)

  const drifted = await runThemeCase({ initialMode: 'light', brokenDarkAttr: true })
  assert.deepEqual(
    drifted.scenarioTraces[0].hazards.map(h => h.ruleId),
    ['runtime-theme-switch-incomplete', 'runtime-theme-switch-mode-mismatch'],
  )

  const missingBtn = await runThemeCase({ settingsCount: 0 })
  assert.equal(missingBtn.coveredSurfaces.size, 0)
  assert.equal(missingBtn.scenarioTraces.length, 0)

  // Bidirectional restore: an error thrown after switching to dark from initial light still restores light & closes
  let thrownMode = 'light'
  let thrownSettingsOpen = false
  const makeThrowLoc = selector => ({
    first() { return this },
    async count() { return 1 },
    async isVisible() { return selector.includes('community-settings-shell') ? thrownSettingsOpen : true },
    async click() {
      if (selector.includes('community-user-settings-open')) thrownSettingsOpen = true
      else if (selector.includes('community-settings-close')) thrownSettingsOpen = false
      else if (selector.includes('button:has-text("Dark")')) thrownMode = 'dark'
      else if (selector.includes('button:has-text("Light")')) thrownMode = 'light'
    },
    async waitFor() {},
  })
  const throwPage = {
    locator: makeThrowLoc,
    async waitForTimeout() {},
    async waitForFunction() {},
    async evaluate() {
      return {
        hasDarkClass: thrownMode === 'dark',
        hasLightClass: thrownMode === 'light',
        colorMode: thrownMode,
        tnMode: thrownMode,
        colorScheme: thrownMode,
      }
    },
  }
  await assert.rejects(
    () => runThemeSwitchProbe({
      page: throwPage,
      cdp: {},
      coveredSurfaces: new Set(),
      scenarioTraces: [],
      settleFramesFn: async () => {},
      transitionWaitMs: 0,
      withCdpTraceFn: async () => {
        thrownMode = 'dark'
        throw new Error('simulated mid-trace theme abort')
      },
    }),
    /simulated mid-trace theme abort/,
  )
  assert.equal(thrownMode, 'light')
  assert.equal(thrownSettingsOpen, false)
})

test('installOfflineMachineBackdateRoute handles teardown races fail-closed and closeRuntimeProbeBrowser unroutes before close', async () => {
  let handler = null
  let closed = false
  const events = []
  const page = {
    isClosed: () => closed,
    async route(pattern, fn) {
      events.push(`route:${pattern}`)
      handler = fn
    },
    async unrouteAll(opts) {
      events.push(`unrouteAll:${opts?.behavior}`)
    },
  }

  await installOfflineMachineBackdateRoute(page, 'm-offline')
  assert.equal(events[0], 'route:**/api/community/machines?view=list')
  assert.equal(typeof handler, 'function')

  // Happy path backdates only the matching offline machine
  const fulfilled = []
  await handler({
    fetch: async () => ({
      ok: () => true,
      json: async () => ({
        machines: [
          { id: 'm-offline', status: 'offline', lastSeenAt: '2099-01-01T00:00:00.000Z' },
          { id: 'm-online', status: 'online', lastSeenAt: '2099-01-01T00:00:00.000Z' },
        ],
      }),
    }),
    fulfill: async arg => { fulfilled.push(arg.json) },
  })
  assert.notEqual(fulfilled[0].machines[0].lastSeenAt, '2099-01-01T00:00:00.000Z')
  assert.equal(fulfilled[0].machines[1].lastSeenAt, '2099-01-01T00:00:00.000Z')

  // Teardown race errors are ignored cleanly
  const disposedErr = new Error('route.fetch: Request context disposed')
  disposedErr.name = 'TargetClosedError2'
  await handler({ fetch: async () => { throw disposedErr }, fulfill: async () => {} })

  closed = true
  await handler({ fetch: async () => { throw new Error('Target page has been closed') }, fulfill: async () => {} })

  // Non-teardown errors while page is open still fail closed
  closed = false
  await assert.rejects(
    handler({ fetch: async () => { throw new Error('ECONNREFUSED') }, fulfill: async () => {} }),
    /ECONNREFUSED/,
  )

  // closeRuntimeProbeBrowser unroutes with ignoreErrors before closing browser, even if unrouteAll rejects
  await closeRuntimeProbeBrowser(page, { async close() { events.push('browser.close') } })
  assert.deepEqual(events.slice(-2), ['unrouteAll:ignoreErrors', 'browser.close'])

  let closedAfterReject = false
  await closeRuntimeProbeBrowser(
    { async unrouteAll() { throw new Error('already disposed') } },
    { async close() { closedAfterReject = true } },
  )
  assert.equal(closedAfterReject, true)
})
