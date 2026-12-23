import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { HOME_MODULE_ROUTE_PATHS, runDocsSheetProbe, runHomeModuleRoutesProbe, runMobileViewportNavigation, runOfflineMachineAlertProbe, runQuickSwitcherProbe, runWorkThreadsProbe } from '../runtime-probe.mjs'
import { runInboxChannelJumpProbe } from '../probes/thread-and-inbox-jump-probes.mjs'
import { scrollVirtualSidebarTo, seedWorkThreads } from '../probes/work-threads-probe.mjs'
import { buildHeavyWorkTurnPayload, connectWorkMockDaemon, pairPerfWorkMachine, PERF_HEAVY_TOOL_COUNT, PERF_STREAM_FRAME_COUNT, PERF_WORK_MACHINE_HOST, runHeavyWorkTurnExpandAndScrollProbe } from '../probes/work-threads-stream-probe.mjs'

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

test('seedWorkThreads creates 30 projects, 158 threads (narrow/broad/archived/working/pinned), and heavy persisted workTurn idempotently', async () => {
  const projects = []
  const threads = []
  const messagesByChannel = new Map()
  const sentFrames = []
  let seq = 0
  let pendingTurnSend = null
  let machineStatus = 'offline'
  let offlineChecksAfterClose = 0
  let pairedTargetMachineId = null

  const owner = {
    baseUrl: 'http://localhost:3000',
    async req(method, pathname, body) {
      if (method === 'GET' && pathname === '/api/work/threads?includeArchived=1') {
        return { projects: [...projects], threads: [...threads] }
      }
      if (method === 'GET' && pathname === '/api/community/machines?view=list') {
        if (machineStatus === 'closing') {
          offlineChecksAfterClose += 1
          if (offlineChecksAfterClose >= 2) machineStatus = 'offline'
        }
        return { machines: [{ id: 'mach-1', hostname: PERF_WORK_MACHINE_HOST, status: machineStatus === 'offline' ? 'offline' : 'online' }] }
      }
      if (method === 'POST' && pathname === '/api/work/projects') {
        const project = { id: `proj-${++seq}`, ...body }
        projects.push(project)
        return { project }
      }
      if (method === 'POST' && pathname === '/api/work/threads') {
        const thread = { channelId: `wt-${++seq}`, pinnedAt: null, archivedAt: null, ...body }
        threads.push(thread)
        return { thread }
      }
      if (method === 'PATCH' && pathname.startsWith('/api/work/threads/')) {
        const id = pathname.split('/').pop()
        const thread = threads.find(t => t.channelId === id)
        if (body.pinned) thread.pinnedAt = '2026-01-01T00:00:00.000Z'
        if (body.archived) thread.archivedAt = '2026-01-01T00:00:00.000Z'
        return { thread }
      }
      if (method === 'DELETE' && pathname.startsWith('/api/work/threads/')) {
        const id = pathname.split('/').pop()
        const idx = threads.findIndex(t => t.channelId === id)
        if (idx >= 0) threads.splice(idx, 1)
        return null
      }
      if (method === 'GET' && pathname.startsWith('/api/community/channels/') && pathname.endsWith('/messages?limit=10')) {
        const id = pathname.split('/')[4]
        return { messages: messagesByChannel.get(id) ?? [] }
      }
      if (method === 'POST' && pathname.startsWith('/api/work/threads/') && pathname.endsWith('/send')) {
        const id = pathname.split('/')[4]
        const turnId = `turn-heavy-${++seq}`
        pendingTurnSend = { type: 'work:send', channelId: id, turnId }
        return { turnId }
      }
      throw new Error(`Unexpected request: ${method} ${pathname}`)
    },
  }

  let closedCount = 0
  const fakeDaemonFactory = async ({ machineId }) => {
    machineStatus = 'online'
    return {
      machineId,
      sendFrame(frame) {
        sentFrames.push(frame)
        if (frame.type === 'work:turn_done') {
          const list = messagesByChannel.get(frame.channelId) ?? []
          list.push({
            id: `msg-${frame.turnId}`,
            embeds: [{ kind: 'work_turn', turnId: frame.turnId, blocks: frame.blocks }],
          })
          messagesByChannel.set(frame.channelId, list)
        }
      },
      async waitForWorkSend(channelId) {
        while (!pendingTurnSend || pendingTurnSend.channelId !== channelId) {
          await new Promise(r => setImmediate(r))
        }
        const next = pendingTurnSend
        pendingTurnSend = null
        return next
      },
      async close() {
        closedCount += 1
        machineStatus = 'closing'
        offlineChecksAfterClose = 0
      },
    }
  }

  const seeded = await seedWorkThreads(owner, {
    machineId: 'mach-1',
    pairWorkMachineFn: async (_owner, mid) => {
      pairedTargetMachineId = mid
      return { machineId: mid, credential: 'cmk_test' }
    },
    connectMachineWsFn: fakeDaemonFactory,
    offlinePollIntervalMs: 1,
  })
  assert.equal(pairedTargetMachineId, 'mach-1')
  assert.equal(seeded.workMachineId, 'mach-1')
  assert.equal(machineStatus, 'offline')
  assert.ok(offlineChecksAfterClose >= 2)
  assert.equal(seeded.projectCount, 30)
  assert.equal(seeded.narrowItemCount, 5)
  assert.equal(seeded.broadItemCount, 120)
  assert.equal(seeded.archivedCount, 30)
  assert.equal(seeded.totalItemCount, 158)
  assert.equal(seeded.heavyTurnSeeded, true)
  assert.ok(seeded.wt1)
  assert.ok(seeded.wt2)
  assert.ok(seeded.wtWorking)
  assert.equal(projects.length, 30)
  assert.equal(threads.length, 158)
  assert.equal(threads.filter(t => t.pinnedAt).length, 1)
  assert.equal(threads.filter(t => t.archivedAt).length, 30)
  assert.equal(closedCount, 1)

  const turnDone = sentFrames.find(f => f.type === 'work:turn_done')
  assert.ok(turnDone)
  const payload = buildHeavyWorkTurnPayload()
  assert.equal(payload.blocks[0].kind, 'reasoning')
  assert.ok(payload.blocks[0].text.length > 300)
  assert.equal(payload.blocks.filter(b => b.kind === 'tool_call').length, PERF_HEAVY_TOOL_COUNT)
  assert.ok(payload.finalText.includes('```ts'))
  assert.ok(payload.finalText.includes('| Surface |'))

  const second = await seedWorkThreads(owner, {
    machineId: 'mach-1',
    pairWorkMachineFn: async (_owner, mid) => ({ machineId: mid, credential: 'cmk_test' }),
    connectMachineWsFn: fakeDaemonFactory,
    offlinePollIntervalMs: 1,
  })
  assert.equal(second.wt1, seeded.wt1)
  assert.equal(machineStatus, 'offline')
  assert.equal(projects.length, 30)
  assert.equal(threads.length, 158)
})

test('scrollVirtualSidebarTo scrolls incrementally to locate offscreen virtualized items and throws if missing', async () => {
  let scrollTop = 0
  const page = {
    async evaluate(_fn, top) {
      if (typeof top === 'number') scrollTop = top
      return { scrollTop, scrollHeight: 1600, clientHeight: 400 }
    },
  }
  const target = {
    async count() {
      return scrollTop >= 900 ? 1 : 0
    },
  }
  await scrollVirtualSidebarTo(page, target, { label: 'archived-toggle' })
  assert.ok(scrollTop >= 900)

  const missing = { async count() { return 0 } }
  await assert.rejects(
    scrollVirtualSidebarTo(page, missing, { label: 'missing-row' }),
    /Failed to locate missing-row in virtualized sidebar/,
  )

  let dynamicScrollTop = 0
  let dynamicScrollHeight = 1000
  const dynamicPage = {
    async evaluate(_fn, top) {
      if (typeof top === 'number') {
        dynamicScrollTop = top
        if (dynamicScrollTop >= 600) dynamicScrollHeight = 1800
      }
      return { scrollTop: dynamicScrollTop, scrollHeight: dynamicScrollHeight, clientHeight: 400 }
    },
  }
  const lateTarget = {
    async count() {
      return dynamicScrollTop >= 1200 ? 1 : 0
    },
  }
  await scrollVirtualSidebarTo(dynamicPage, lateTarget, { label: 'late-measured-row' })
  assert.ok(dynamicScrollTop >= 1200)
})

test('runWorkThreadsProbe exercises virtualized scrolling, heavy 2-tier expand, 60fps streaming burst, O(1) scaling, real DM leak loop, and mobile viewport', async () => {
  const events = []
  const sentFrames = []
  let filterValue = ''
  let currentViewport = { width: 1440, height: 900 }
  let sidebarScrollTop = 0
  let daemonClosed = false
  let postCloseMachinePolls = 0
  let pendingSendFrame = null

  const isRowMounted = (selector) => {
    if (selector.includes('work-pinned-row-wt-1') || selector.includes('work-add-project-button')) {
      return sidebarScrollTop <= 200
    }
    if (selector.includes('work-thread-row-wt-2') || selector.includes('work-archived-toggle')) {
      return sidebarScrollTop >= 600
    }
    return true
  }

  const page = {
    locator(selector) {
      return {
        first() { return this },
        async count() { return isRowMounted(selector) ? 1 : 0 },
        async isEnabled() { return true },
        async getAttribute() { return 'false' },
        async boundingBox() { return { x: 260, y: 80, width: 800, height: 700 } },
        async scrollIntoViewIfNeeded() {},
        async click() {
          if (!isRowMounted(selector)) throw new Error(`Clicked unmounted selector: ${selector} at scrollTop=${sidebarScrollTop}`)
          events.push(`click:${selector}`)
        },
        async fill(value) {
          filterValue = value
          events.push(`fill:${selector}:${value}`)
        },
        async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
      }
    },
    mouse: {
      async move(x, y) { events.push(`mouse.move:${x},${y}`) },
      async wheel(dx, dy) { events.push(`mouse.wheel:${dx},${dy}`) },
    },
    keyboard: {
      async press(key) { events.push(`press:${key}`) },
      async type(text) {
        filterValue += text
        events.push(`type:${text}`)
      },
    },
    async waitForFunction(_fn, arg) {
      events.push(`wait:${arg ?? 'threads'}`)
    },
    async setViewportSize(size) {
      currentViewport = size
      events.push(`viewport:${size.width}x${size.height}`)
    },
    async goto(url) {
      events.push(`goto:${url}`)
    },
    async evaluate(fn, arg) {
      const src = String(fn)
      if (src.includes('scrollWidth')) {
        return { scrollWidth: currentViewport.width, innerWidth: currentViewport.width }
      }
      if (src.includes('vp.scrollTop = 0')) {
        sidebarScrollTop = 0
        return undefined
      }
      if (src.includes('work-threads-sidebar-scroll') || src.includes('scroll-area-viewport')) {
        if (typeof arg === 'number') sidebarScrollTop = arg
        return { scrollTop: sidebarScrollTop, scrollHeight: 1400, clientHeight: 400 }
      }
      if (src.includes('dragstart')) {
        events.push(`drag-hover:${arg}`)
        return undefined
      }
      if (filterValue === 'PerfNarrow') return { domNodes: 910, mountedRows: 5 }
      if (filterValue === 'PerfBroad') return { domNodes: 1080, mountedRows: 28 }
      return { domNodes: 960, mountedRows: 24 }
    },
  }

  const fakeDaemonFactory = async ({ machineId }) => ({
    machineId,
    sendFrame(frame) {
      sentFrames.push(frame)
    },
    async waitForWorkSend(channelId) {
      while (!pendingSendFrame || pendingSendFrame.channelId !== channelId) {
        await new Promise(r => setImmediate(r))
      }
      const next = pendingSendFrame
      pendingSendFrame = null
      return next
    },
    async close() {
      daemonClosed = true
    },
  })

  const apiCalls = []
  const apiRequestFn = async (method, pathname, body) => {
    apiCalls.push({ method, pathname, body })
    if (method === 'GET' && pathname === '/api/community/machines?view=list') {
      if (daemonClosed) {
        postCloseMachinePolls += 1
        return { machines: [{ id: 'work-mach-1', status: postCloseMachinePolls >= 2 ? 'offline' : 'online' }] }
      }
      return { machines: [{ id: 'work-mach-1', status: 'online' }] }
    }
    if (method === 'POST' && pathname.endsWith('/send')) {
      const cid = pathname.split('/')[4]
      if (body?.mode === 'queue') {
        events.push(`api:POST:${pathname}:queue`)
        return { mode: 'queue', queuedPrompt: { id: 'q-1', content: body.content } }
      }
      const turnId = `turn-${cid}`
      pendingSendFrame = { type: 'work:send', channelId: cid, turnId }
      return { turnId }
    }
    if (method === 'DELETE' && pathname.includes('/queue/')) {
      return { ok: true }
    }
    throw new Error(`Unexpected API call: ${method} ${pathname}`)
  }

  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const scalingProbes = []
  const leakProbes = []
  let sampleIdx = 0

  await runWorkThreadsProbe({
    page,
    cdp: {},
    baseUrl: 'http://localhost:3000',
    dataset: {
      dm1: 'dm-1',
      workThreads: {
        wt1: 'wt-1',
        wt2: 'wt-2',
        wtWorking: 'wt-working',
        workMachineId: 'work-mach-1',
        workMachineCredential: 'cmk_test',
        heavyTurnSeeded: true,
        narrowFilterQuery: 'PerfNarrow',
        broadFilterQuery: 'PerfBroad',
        narrowItemCount: 5,
        broadItemCount: 120,
        totalItemCount: 158,
      },
    },
    coveredSurfaces,
    scenarioTraces,
    scalingProbes,
    leakProbes,
    settleFramesFn: async (_page, frames) => { events.push(`settle:${frames}`) },
    withCdpTraceFn: makeTraceRecorder(events),
    sampleCdpMetricsFn: async () => {
      sampleIdx += 1
      return { nodes: 950, listeners: 140 }
    },
    connectMachineWsFn: fakeDaemonFactory,
    apiRequestFn,
    streamFrameIntervalMs: 0,
    offlinePollIntervalMs: 1,
  })

  assert.equal(coveredSurfaces.has('work_threads'), true)
  assert.deepEqual(
    scenarioTraces.map(t => t.scenario),
    ['work_threads', 'work_threads_heavy_turn', 'work_threads_streaming', 'work_threads_mobile_viewport'],
  )
  assert.equal(daemonClosed, true)
  assert.equal(postCloseMachinePolls, 2)

  const startIdx = events.indexOf('trace:start:work_threads')
  const traced = events.slice(startIdx + 1, events.indexOf('trace:end:work_threads'))
  assert.ok(traced.includes('click:[data-testid="community-server-rail-threads"]'))
  assert.ok(traced.includes('type:PerfNarrow'))
  assert.ok(traced.includes('click:[data-testid="work-archived-toggle"]'))
  assert.ok(traced.includes('click:[data-testid="work-add-project-button"]'))
  assert.ok(traced.includes('click:[data-testid="work-runtime-trigger"]'))
  assert.ok(traced.includes('click:[data-testid="work-effort-sub-trigger"]'))
  assert.ok(traced.includes('click:[data-testid="work-pinned-row-wt-1"]'))
  assert.ok(traced.includes('click:[data-testid="work-thread-row-wt-2"]'))
  assert.ok(traced.includes('drag-hover:wt-2'))

  // Heavy workTurn trace fold expand & scroll assertions (ToolCallRow rows are non-expandable 1-line summaries)
  const heavyStart = events.indexOf('trace:start:work_threads_heavy_turn')
  const heavyTraced = events.slice(heavyStart + 1, events.indexOf('trace:end:work_threads_heavy_turn'))
  assert.ok(heavyTraced.includes('click:[data-testid="work-turn-fold-toggle"]'))
  assert.ok(heavyTraced.includes('waitFor:[data-testid="work-tool-call-perf-tool-03"]:visible'))
  assert.ok(heavyTraced.includes('waitFor:[data-testid="work-tool-call-perf-tool-04"]:visible'))
  assert.ok(heavyTraced.includes('mouse.wheel:0,-260'))

  // 60fps streaming burst assertions (36 frames + work:session + work:waiting_input + queue + cleanup)
  const wt2StreamFrames = sentFrames.filter(f => f.type === 'work:stream' && f.channelId === 'wt-2')
  const wt2SessionFrames = sentFrames.filter(f => f.type === 'work:session' && f.channelId === 'wt-2')
  const wt2WaitingFrames = sentFrames.filter(f => f.type === 'work:waiting_input' && f.channelId === 'wt-2')
  const wt2DoneFrames = sentFrames.filter(f => f.type === 'work:turn_done' && f.channelId === 'wt-2')
  assert.equal(wt2StreamFrames.length, PERF_STREAM_FRAME_COUNT)
  assert.ok(wt2SessionFrames.length >= 5)
  assert.equal(wt2WaitingFrames.length, 2)
  assert.equal(wt2DoneFrames.length, 1)
  assert.ok(apiCalls.some(c => c.method === 'POST' && c.pathname === '/api/work/threads/wt-2/send' && c.body?.mode === 'queue'))
  assert.ok(apiCalls.some(c => c.method === 'DELETE' && c.pathname === '/api/work/threads/wt-2/queue/q-1'))
  assert.ok(events.includes('waitFor:[data-testid="work-pending-input-card"]:visible'))
  assert.ok(events.includes('waitFor:[data-testid="work-queued-toggle"]:visible'))
  assert.ok(events.includes('click:[data-testid="work-queued-toggle"]'))
  assert.ok(events.includes('waitFor:[data-testid="work-queued-prompts"]:visible'))
  assert.ok(events.includes('waitFor:[data-testid="work-queued-prompts"]:hidden'))
  assert.ok(events.includes('waitFor:[data-testid="work-queued-toggle"]:hidden'))
  const pendingVisibleIdx = events.indexOf('waitFor:[data-testid="work-pending-input-card"]:visible')
  const queuePostIdx = events.indexOf('api:POST:/api/work/threads/wt-2/send:queue')
  const queuedToggleVisibleIdx = events.indexOf('waitFor:[data-testid="work-queued-toggle"]:visible')
  const queuedToggleClickIdx = events.indexOf('click:[data-testid="work-queued-toggle"]')
  const queuedStripVisibleIdx = events.indexOf('waitFor:[data-testid="work-queued-prompts"]:visible')
  assert.ok(
    pendingVisibleIdx > 0
      && queuePostIdx > pendingVisibleIdx
      && queuedToggleVisibleIdx > queuePostIdx
      && queuedToggleClickIdx > queuedToggleVisibleIdx
      && queuedStripVisibleIdx > queuedToggleClickIdx,
  )

  // O(1) scaling probe compares narrow (5) vs broad (120)
  assert.equal(scalingProbes.length, 1)
  assert.equal(scalingProbes[0].surface, 'work_threads_sidebar')
  assert.equal(scalingProbes[0].smallItems, 5)
  assert.equal(scalingProbes[0].largeItems, 120)
  assert.equal(scalingProbes[0].complexity, 'O(1) bounded')
  assert.equal(scalingProbes[0].hazards.length, 0)

  // 4-cycle leak probe navigates to real DM (/c/me/dm-1) each cycle
  assert.equal(sampleIdx, 4)
  assert.equal(leakProbes.length, 1)
  assert.equal(leakProbes[0].cycleName, 'work_thread_switch')
  assert.equal(leakProbes[0].hazards.length, 0)
  assert.equal(events.filter(e => e === 'click:[data-testid="community-dm-row-dm-1"]').length, 4)
  assert.equal(events.filter(e => e === 'wait:dm-1').length, 4)

  assert.ok(events.includes('viewport:390x844'))
  assert.ok(events.includes('goto:http://localhost:3000/c/me/threads/wt-1'))
  assert.equal(
    events.filter(e => e === 'waitFor:[data-testid="work-threads-sidebar"]:visible [data-slot="work-thread-row"]:visible').length,
    2,
  )
  assert.equal(events.at(-1), 'viewport:1440x900')
})

test('runWorkThreadsProbe flags O(N) unvirtualized sidebar, CLS > 0 on heavy turn, mobile overflow, and restores viewport on error', async () => {
  const events = []
  let filterValue = ''
  const makePage = ({ clsOverride = 0, unvirtualized = false, overflowWidth = 428 } = {}) => ({
    locator(selector) {
      return {
        first() { return this },
        async count() { return 1 },
        async isEnabled() { return true },
        async getAttribute() { return 'false' },
        async boundingBox() { return { x: 260, y: 80, width: 800, height: 700 } },
        async scrollIntoViewIfNeeded() {},
        async click() { events.push(`click:${selector}`) },
        async fill(value) { filterValue = value },
        async waitFor() {},
      }
    },
    mouse: { async move() {}, async wheel() {} },
    keyboard: { async press() {}, async type() {} },
    async waitForFunction() {},
    async setViewportSize(size) { events.push(`viewport:${size.width}x${size.height}`) },
    async goto() {},
    async evaluate(fn) {
      const src = String(fn)
      if (src.includes('scrollWidth')) return { scrollWidth: overflowWidth, innerWidth: 390 }
      if (src.includes('scroll-area-viewport')) return { scrollTop: 0, scrollHeight: 400, clientHeight: 400 }
      if (src.includes('dragstart')) return undefined
      if (unvirtualized) {
        if (filterValue === 'PerfNarrow') return { domNodes: 910, mountedRows: 5 }
        if (filterValue === 'PerfBroad') return { domNodes: 2600, mountedRows: 120 }
      }
      return { domNodes: 900, mountedRows: 20 }
    },
    _clsOverride: clsOverride,
  })

  const scenarioTraces = []
  const scalingProbes = []
  await runWorkThreadsProbe({
    page: makePage({ unvirtualized: true, overflowWidth: 428 }),
    cdp: {},
    baseUrl: 'http://localhost:3000',
    dataset: {
      dm1: 'dm-1',
      workThreads: {
        wt1: 'wt-1',
        wt2: 'wt-2',
        heavyTurnSeeded: true,
        narrowFilterQuery: 'PerfNarrow',
        broadFilterQuery: 'PerfBroad',
        narrowItemCount: 5,
        broadItemCount: 120,
      },
    },
    coveredSurfaces: new Set(),
    scenarioTraces,
    scalingProbes,
    settleFramesFn: async () => {},
    withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
      await fn()
      const clsScore = scenario === 'work_threads_heavy_turn' ? 0.05 : 0
      return { result: undefined, analysis: { scenario, metrics: { clsScore }, hazards: [] } }
    },
  })

  assert.equal(scalingProbes.length, 1)
  assert.equal(scalingProbes[0].complexity, 'O(N) unbounded')
  assert.equal(scalingProbes[0].hazards[0].ruleId, 'runtime-unbounded-list-scaling')

  const heavy = scenarioTraces.find(t => t.scenario === 'work_threads_heavy_turn')
  assert.ok(heavy)
  assert.equal(heavy.hazards[0].ruleId, 'runtime-work-turn-layout-shift')

  const mobile = scenarioTraces.find(t => t.scenario === 'work_threads_mobile_viewport')
  assert.ok(mobile)
  assert.equal(mobile.hazards[0].ruleId, 'runtime-mobile-horizontal-overflow')
  assert.equal(events.at(-1), 'viewport:1440x900')

  // Verify finally restores desktop viewport even if goto throws
  const errorEvents = []
  await assert.rejects(
    runWorkThreadsProbe({
      page: {
        ...makePage(),
        async setViewportSize(size) { errorEvents.push(`viewport:${size.width}x${size.height}`) },
        async goto() { throw new Error('mobile nav boom') },
      },
      cdp: {},
      baseUrl: 'http://localhost:3000',
      dataset: { dm1: 'dm-1', workThreads: { wt1: 'wt-1', wt2: 'wt-2' } },
      coveredSurfaces: new Set(),
      scenarioTraces: [],
      settleFramesFn: async () => {},
      withCdpTraceFn: async (_cdp, _page, scenario, fn) => {
        await fn()
        return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
      },
    }),
    /mobile nav boom/,
  )
  assert.equal(errorEvents.at(-1), 'viewport:1440x900')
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

test('pairPerfWorkMachine reuses existing machine via reconnect + activate(expectedMachineId) without creating a 2nd machine', async () => {
  const reqs = []
  const owner = {
    baseUrl: 'http://localhost:3000',
    async req(method, pathname) {
      reqs.push(`${method} ${pathname}`)
      if (method === 'POST' && pathname === '/api/community/machines/mach-offline-1/reconnect') {
        return { tokenId: 'cmt_reconnect_1' }
      }
      throw new Error(`Unexpected request: ${method} ${pathname}`)
    },
  }
  let activateCall = null
  const result = await pairPerfWorkMachine(owner, 'mach-offline-1', {
    fetchFn: async (url, init) => {
      activateCall = { url, headers: init.headers, body: JSON.parse(init.body) }
      return {
        ok: true,
        status: 200,
        async json() { return { machineId: 'mach-offline-1', credential: 'cmk_reused_1' } },
      }
    },
  })
  assert.deepEqual(reqs, ['POST /api/community/machines/mach-offline-1/reconnect'])
  assert.equal(activateCall.url, 'http://localhost:3000/api/community/daemon/activate')
  assert.equal(activateCall.headers.authorization, 'Bearer cmt_reconnect_1')
  assert.equal(activateCall.body.expectedMachineId, 'mach-offline-1')
  assert.equal(activateCall.body.hostname, 'perf-offline-host')
  assert.deepEqual(activateCall.body.runtimeReport.map(r => r.id), ['claude', 'codex', 'codex-cli'])
  assert.deepEqual(result, { machineId: 'mach-offline-1', credential: 'cmk_reused_1' })
})

test('connectWorkMockDaemon acks machine:heartbeat, survives post-open error, rejects pre-open close, and throws on missing heavy cmd row', async () => {
  const created = []
  class FakeSocket extends EventEmitter {
    static OPEN = 1
    static CLOSED = 3
    constructor() {
      super()
      this.readyState = 0
      this.sent = []
      created.push(this)
      queueMicrotask(() => {
        if (FakeSocket.mode === 'close-before-open') {
          this.readyState = FakeSocket.CLOSED
          this.emit('close', 1008, 'rejected')
          return
        }
        this.readyState = FakeSocket.OPEN
        this.emit('open')
      })
    }
    send(raw) { this.sent.push(JSON.parse(raw)) }
    close() {
      this.readyState = FakeSocket.CLOSED
      this.emit('close', 1000, '')
    }
  }

  FakeSocket.mode = 'open'
  const daemon = await connectWorkMockDaemon({
    baseUrl: 'http://localhost:3000',
    root: '.',
    machineId: 'mach-1',
    credential: 'cmk_test',
    WebSocketImpl: FakeSocket,
  })
  const sock = created.at(-1)
  assert.equal(sock.sent[0].type, 'ready')
  assert.equal(sock.sent[0].hostname, 'perf-offline-host')
  assert.deepEqual(sock.sent[0].runtimeReport.map(r => r.id), ['claude', 'codex', 'codex-cli'])
  sock.emit('message', JSON.stringify({ type: 'machine:heartbeat', nonce: 'hb-42' }))
  assert.deepEqual(sock.sent.at(-1), { type: 'machine_heartbeat_ack', nonce: 'hb-42' })
  assert.doesNotThrow(() => sock.emit('error', new Error('post-open reset')))
  await daemon.close()

  FakeSocket.mode = 'close-before-open'
  await assert.rejects(
    connectWorkMockDaemon({ baseUrl: 'http://localhost:3000', root: '.', machineId: 'mach-1', credential: 'cmk_test', WebSocketImpl: FakeSocket }),
    /closed before open/,
  )

  const missingCmdPage = {
    locator(selector) {
      return {
        first() { return this },
        async waitFor() {},
        async count() { return selector.includes('perf-tool-04') ? 0 : 1 },
        async click() {},
        async getAttribute() { return 'false' },
      }
    },
  }
  await assert.rejects(
    runHeavyWorkTurnExpandAndScrollProbe({
      page: missingCmdPage, cdp: {}, wt1Id: 'wt-1', settleFramesFn: async () => {},
      withCdpTraceFn: async (_c, _p, _s, fn) => { await fn(); return { result: undefined, analysis: { metrics: { clsScore: 0 }, hazards: [] } } },
      scenarioTraces: [],
    }),
    /perf-tool-04 missing/,
  )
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
