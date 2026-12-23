import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  assertLocalUrl,
  collectBootJsChunks,
  collectLiveCssomSnapshot,
  drainPerfBuffers,
  installPerfObservers,
  resetPerfBuffers,
  runSingleCdpTrace,
  sampleCdpMetrics,
  settleFrames,
  withCdpTrace,
} from '../src/index.mjs'

function createFakeCdp({ metrics = [], traceBatchesByRun = [[]] } = {}) {
  const emitter = new EventEmitter()
  let runIdx = 0
  const commands = []
  return {
    commands,
    on: (ev, fn) => emitter.on(ev, fn),
    once: (ev, fn) => emitter.once(ev, fn),
    off: (ev, fn) => emitter.off(ev, fn),
    async send(method, params) {
      commands.push({ method, params })
      if (method === 'Performance.getMetrics') {
        return { metrics }
      }
      if (method === 'Tracing.end') {
        const batch = traceBatchesByRun[Math.min(runIdx, traceBatchesByRun.length - 1)] ?? []
        runIdx += 1
        if (batch.length > 0) {
          emitter.emit('Tracing.dataCollected', { value: batch })
        }
        queueMicrotask(() => emitter.emit('Tracing.tracingComplete', {}))
        return {}
      }
      return {}
    },
  }
}

test('assertLocalUrl allows localhost/127.0.0.1/::1 and rejects remote hosts or malformed URLs', () => {
  assert.equal(assertLocalUrl('http://localhost:3000/w'), 'http://localhost:3000')
  assert.equal(assertLocalUrl('http://127.0.0.1:4123'), 'http://127.0.0.1:4123')
  assert.equal(assertLocalUrl('http://[::1]:3000'), 'http://[::1]:3000')
  assert.throws(() => assertLocalUrl('https://example.com'), /Refusing non-local/)
  assert.throws(() => assertLocalUrl('not-a-url'), /Invalid --web-url/)
})

test('installPerfObservers, resetPerfBuffers, drainPerfBuffers, and settleFrames operate on injected page', async () => {
  const initScripts = []
  let rafCount = 0
  const state = { loafs: [{ duration: 60 }], shifts: [{ value: 0.02 }] }
  const prevWindow = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  globalThis.window = { __uiPerfCheck: state }
  globalThis.requestAnimationFrame = cb => {
    rafCount += 1
    cb()
  }
  const page = {
    async addInitScript(script) { initScripts.push(script) },
    async evaluate(fn, arg) { return fn(arg) },
  }
  try {
    await installPerfObservers(page)
    assert.equal(initScripts.length, 1)
    assert.match(initScripts[0], /long-animation-frame/)
    assert.match(initScripts[0], /layout-shift/)

    await settleFrames(page, 3)
    assert.equal(rafCount, 3)

    const drained = await drainPerfBuffers(page)
    assert.equal(drained.loafs.length, 1)
    assert.equal(drained.shifts.length, 1)
    assert.equal(state.loafs.length, 0)

    state.loafs.push({ duration: 90 })
    await resetPerfBuffers(page)
    assert.equal(state.loafs.length, 0)
  } finally {
    globalThis.window = prevWindow
    globalThis.requestAnimationFrame = prevRaf
  }
})

test('sampleCdpMetrics triggers GC and rounds Nodes & JSEventListeners metrics', async () => {
  const cdp = createFakeCdp({
    metrics: [
      { name: 'Nodes', value: 1234.6 },
      { name: 'JSEventListeners', value: 210.2 },
    ],
  })
  const sample = await sampleCdpMetrics(cdp)
  assert.deepEqual(sample, { nodes: 1235, listeners: 210 })
  assert.deepEqual(
    cdp.commands.map(c => c.method),
    ['HeapProfiler.collectGarbage', 'Performance.getMetrics'],
  )
})

test('runSingleCdpTrace and withCdpTrace retry 2x on pure timing spike and fail immediately on deterministic error', async () => {
  const loafQueue = [
    [{ duration: 240, blockingDuration: 190, scripts: [] }],
    [{ duration: 60, blockingDuration: 10, scripts: [] }],
    [{ duration: 65, blockingDuration: 15, scripts: [] }],
  ]
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  globalThis.window = { __uiPerfCheck: { loafs: [], shifts: [] } }
  globalThis.document = { getElementsByTagName: () => ({ length: 1000 }) }
  globalThis.requestAnimationFrame = cb => cb()

  let drainCall = 0
  const page = {
    async evaluate(fn, arg) {
      const res = fn(arg)
      if (res && typeof res === 'object' && 'loafs' in res && 'shifts' in res) {
        const nextLoafs = loafQueue[Math.min(drainCall, loafQueue.length - 1)]
        drainCall += 1
        return { loafs: nextLoafs, shifts: [] }
      }
      return res
    },
  }

  try {
    const cdp = createFakeCdp({ traceBatchesByRun: [[], [], []] })
    let retryHookCalls = 0
    let fnCalls = 0
    const { result, analysis } = await withCdpTrace(
      cdp,
      page,
      'sidebar_toggle',
      async () => {
        fnCalls += 1
        return `run-${fnCalls}`
      },
      { beforeRetry: async () => { retryHookCalls += 1 } },
    )
    assert.equal(fnCalls, 3)
    assert.equal(retryHookCalls, 2)
    assert.equal(result, 'run-3')
    assert.equal(analysis.hazards.length, 0)
    assert.equal(analysis.confirmationSamples.length, 3)

    // beforeRetry returning false stops retrying cleanly and keeps the failing analysis
    drainCall = 0
    let abortFnCalls = 0
    const abortCdp = createFakeCdp({ traceBatchesByRun: [[]] })
    const abortRes = await withCdpTrace(
      abortCdp,
      page,
      'sidebar_toggle',
      async () => { abortFnCalls += 1; return 'first-only' },
      { beforeRetry: async () => false },
    )
    assert.equal(abortFnCalls, 1)
    assert.equal(abortRes.result, 'first-only')
    assert.equal(abortRes.analysis.hazards[0].ruleId, 'runtime-loaf-inp-breach')
    assert.equal(abortRes.analysis.confirmationSamples, undefined)

    // Deterministic timer storm should NOT retry even if confirmTimingBreach is true
    const timerBatch = Array.from({ length: 120 }, () => ({ ph: 'X', name: 'TimerFire', dur: 100 }))
    const detCdp = createFakeCdp({ traceBatchesByRun: [timerBatch] })
    let detCalls = 0
    const detRes = await withCdpTrace(
      detCdp,
      page,
      'warm_room_switch',
      async () => { detCalls += 1 },
      { traceOptions: { switchScenarios: ['warm_room_switch'] } },
    )
    assert.equal(detCalls, 1)
    assert.equal(detRes.analysis.hazards[0].ruleId, 'runtime-timer-fire-storm')

    // Single trace forwards traceOptions directly
    const singleCdp = createFakeCdp({ traceBatchesByRun: [timerBatch] })
    const single = await runSingleCdpTrace(
      singleCdp,
      page,
      'warm_room_switch',
      async () => 'ok',
      { traceOptions: { switchScenarios: ['warm_room_switch'] } },
    )
    assert.equal(single.result, 'ok')
    assert.equal(single.analysis.metrics.timerFireCount, 120)

    // Selected result must align with the median attempt even when median !== last attempt
    const medianSecondLoafs = [
      [{ duration: 240, blockingDuration: 190, scripts: [] }],
      [{ duration: 65, blockingDuration: 15, scripts: [] }],
      [{ duration: 60, blockingDuration: 10, scripts: [] }],
    ]
    let medianDrainCall = 0
    const medianPage = {
      async evaluate(fn, arg) {
        const res = fn(arg)
        if (res && typeof res === 'object' && 'loafs' in res && 'shifts' in res) {
          const nextLoafs = medianSecondLoafs[Math.min(medianDrainCall, medianSecondLoafs.length - 1)]
          medianDrainCall += 1
          return { loafs: nextLoafs, shifts: [] }
        }
        return res
      },
    }
    let medianRun = 0
    const medianCdp = createFakeCdp({ traceBatchesByRun: [[], [], []] })
    const medianRes = await withCdpTrace(
      medianCdp,
      medianPage,
      'sidebar_toggle',
      async () => {
        medianRun += 1
        return { attempt: medianRun }
      },
    )
    assert.equal(medianRun, 3)
    assert.deepEqual(medianRes.result, { attempt: 2 })
    assert.equal(medianRes.analysis.metrics.maxLoafMs, 65)
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDoc
    globalThis.requestAnimationFrame = prevRaf
  }
})

test('collectBootJsChunks filters and deduplicates resource entries by prefix and extension', async () => {
  const prevPerf = globalThis.performance
  const prevLocation = globalThis.location
  globalThis.location = { href: 'http://localhost:3000/w' }
  globalThis.performance = {
    getEntriesByType: () => [
      { name: 'http://localhost:3000/_next/static/chunks/app.js', decodedBodySize: 2048, transferSize: 512 },
      { name: 'http://localhost:3000/_next/static/chunks/app.js', decodedBodySize: 2048, transferSize: 512 },
      { name: 'http://localhost:3000/_next/static/chunks/style.css', decodedBodySize: 1024, transferSize: 256 },
      { name: 'http://localhost:3000/assets/other.js', decodedBodySize: 4096, transferSize: 1024 },
    ],
  }
  const page = { async evaluate(fn, arg) { return fn(arg) } }
  try {
    const chunks = await collectBootJsChunks(page)
    assert.deepEqual(chunks, [{ name: 'app.js', decodedBytes: 2048, transferBytes: 512 }])

    const custom = await collectBootJsChunks(page, { chunkPrefix: '/assets/', chunkExtension: '.js' })
    assert.deepEqual(custom, [{ name: 'other.js', decodedBytes: 4096, transferBytes: 1024 }])
  } finally {
    globalThis.performance = prevPerf
    globalThis.location = prevLocation
  }
})

test('collectLiveCssomSnapshot collects parameterized root :has() rules and leaked @container rules', async () => {
  const prevDoc = globalThis.document
  const prevGetComputedStyle = globalThis.getComputedStyle
  globalThis.document = {
    styleSheets: [
      {
        cssRules: [
          { selectorText: '[data-app-shell]:has(.dialog)' },
          { selectorText: '.card:has(.badge)' },
          {
            constructor: { name: 'CSSContainerRule' },
            conditionText: 'video-player (min-width: 400px)',
            cssText: '@container video-player (min-width: 400px) {}',
          },
          {
            constructor: { name: 'CSSContainerRule' },
            conditionText: 'active-panel (min-width: 300px)',
            cssText: '@container active-panel (min-width: 300px) {}',
          },
        ],
      },
    ],
    querySelectorAll: () => [{ containerName: 'active-panel' }],
  }
  globalThis.getComputedStyle = el => ({ containerName: el.containerName })
  const page = { async evaluate(fn, arg) { return fn(arg) } }
  try {
    const snap = await collectLiveCssomSnapshot(page, {
      rootHasPattern: /(?:^|[\s>+~,(])(?:html|body|:root|\*|\[data-app-shell[^\]]*\]):has\(/i,
      unrelatedContainerPattern: /^(?:video|landing)/i,
    })
    assert.deepEqual(snap.rootHasRules, ['[data-app-shell]:has(.dialog)'])
    assert.deepEqual(snap.leakedContainerRules, [
      { name: 'video-player', condition: 'video-player (min-width: 400px)' },
    ])
    assert.equal(snap.totalContainerRules, 2)
  } finally {
    globalThis.document = prevDoc
    globalThis.getComputedStyle = prevGetComputedStyle
  }
})

test('runSingleCdpTrace settles pending frames before resetting buffers, sampling totalDomNodes, and starting CDP trace', async () => {
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const order = []
  let rafCount = 0
  let domCount = 878
  const perfStore = { loafs: [{ duration: 99 }], shifts: [{ value: 0.05 }] }
  globalThis.window = { __uiPerfCheck: perfStore }
  globalThis.document = {
    getElementsByTagName: () => {
      order.push(`dom:${domCount}`)
      return { length: domCount }
    },
  }
  globalThis.requestAnimationFrame = cb => {
    rafCount += 1
    if (rafCount === 3) domCount = 1279
    order.push(`raf:${rafCount}`)
    cb()
  }
  const page = { async evaluate(fn, arg) { return fn(arg) } }
  const cdp = createFakeCdp({ traceBatchesByRun: [[]] })
  const origSend = cdp.send.bind(cdp)
  cdp.send = async (method, params) => {
    order.push(`cdp:${method}`)
    return origSend(method, params)
  }
  try {
    const { analysis } = await runSingleCdpTrace(cdp, page, 'thread_panel_toggle', async () => {
      order.push('fn')
      assert.equal(perfStore.loafs.length, 0)
      assert.equal(perfStore.shifts.length, 0)
    }, { settleFrameCount: 3 })
    assert.equal(analysis.metrics.totalDomNodes, 1279)
    assert.deepEqual(order.slice(0, 6), ['raf:1', 'raf:2', 'raf:3', 'dom:1279', 'cdp:Tracing.start', 'fn'])
    assert.deepEqual(order.slice(6), ['raf:4', 'raf:5', 'raf:6', 'cdp:Tracing.end', 'dom:1279'])
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDoc
    globalThis.requestAnimationFrame = prevRaf
  }
})

test('runSingleCdpTrace uses max(before, peak, after) DOM denominator so normal panel toggles pass while true storms fail', async () => {
  const prevWindow = globalThis.window
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  let domCount = 1000
  globalThis.window = { __uiPerfCheck: { loafs: [], shifts: [] } }
  globalThis.document = { getElementsByTagName: () => ({ length: domCount }) }
  globalThis.requestAnimationFrame = cb => cb()
  const page = { async evaluate(fn, arg) { return fn(arg) } }
  const traceOptions = { styleRecalcBlastBudgets: { panel_toggle: { maxRatio: 0.5, minElements: 200 } } }
  try {
    const normalCdp = createFakeCdp({
      traceBatchesByRun: [[{ ph: 'X', name: 'UpdateLayoutTree', dur: 4000, args: { elementCount: 550 } }]],
    })
    const normal = await runSingleCdpTrace(normalCdp, page, 'panel_toggle', async ({ sampleDomNodes }) => {
      domCount = 1500
      await sampleDomNodes()
      domCount = 1000
    }, { traceOptions })
    assert.equal(normal.analysis.metrics.totalDomNodes, 1500)
    assert.equal(normal.analysis.hazards.length, 0)

    const stormCdp = createFakeCdp({
      traceBatchesByRun: [[{ ph: 'X', name: 'UpdateLayoutTree', dur: 9000, args: { elementCount: 900 } }]],
    })
    const storm = await runSingleCdpTrace(stormCdp, page, 'panel_toggle', async ({ sampleDomNodes }) => {
      domCount = 1500
      await sampleDomNodes()
      domCount = 1000
    }, { traceOptions })
    assert.equal(storm.analysis.metrics.totalDomNodes, 1500)
    assert.deepEqual(storm.analysis.hazards.map(h => h.ruleId), ['runtime-style-recalc-blast-radius'])

    const growCdp = createFakeCdp({
      traceBatchesByRun: [[{ ph: 'X', name: 'UpdateLayoutTree', dur: 4000, args: { elementCount: 550 } }]],
    })
    domCount = 1000
    const grown = await runSingleCdpTrace(growCdp, page, 'panel_toggle', async () => {
      domCount = 1400
    }, { traceOptions })
    assert.equal(grown.analysis.metrics.totalDomNodes, 1400)
    assert.equal(grown.analysis.hazards.length, 0)
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDoc
    globalThis.requestAnimationFrame = prevRaf
  }
})

test('installPerfObservers enriches layout-shift sources with ancestor slot/testid, class summary, and rect deltas', async () => {
  const initScripts = []
  const observers = []
  const prevWindow = globalThis.window
  const prevPerformanceObserver = globalThis.PerformanceObserver
  globalThis.window = {}
  globalThis.PerformanceObserver = class FakePerformanceObserver {
    constructor(cb) {
      this.cb = cb
      this.observedType = null
      observers.push(this)
    }
    observe(opts) {
      this.observedType = opts?.type ?? null
    }
  }
  const page = {
    async addInitScript(script) { initScripts.push(script) },
    async evaluate(fn, arg) { return fn(arg) },
  }

  try {
    await installPerfObservers(page)
    assert.equal(initScripts.length, 1)
    new Function(initScripts[0])()

    const shiftObserver = observers.find(o => o.observedType === 'layout-shift')
    assert.ok(shiftObserver)

    const makeEl = ({ tagName, id = '', attrs = {}, className = '', parentElement = null }) => ({
      tagName,
      id,
      className,
      parentElement,
      getAttribute: name => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    })

    const directNode = makeEl({
      tagName: 'ASIDE',
      attrs: { 'data-testid': 'sidebar-pane' },
      className: 'w-60 shrink-0',
    })
    const slotAncestor = makeEl({
      tagName: 'SECTION',
      attrs: { 'data-slot': 'scroll-area-viewport' },
    })
    const bareDiv = makeEl({
      tagName: 'DIV',
      className: 'flex flex-col gap-2 min-h-0 overflow-hidden',
      parentElement: slotAncestor,
    })
    const testIdAncestor = makeEl({
      tagName: 'MAIN',
      attrs: { 'data-testid': 'mobile-shell' },
    })
    const bareChildNoClass = makeEl({
      tagName: 'DIV',
      parentElement: testIdAncestor,
    })

    shiftObserver.cb({
      getEntries: () => [
        {
          value: 0.06,
          hadRecentInput: false,
          sources: [
            {
              node: directNode,
              previousRect: { x: 0, y: 0, width: 240, height: 800 },
              currentRect: { x: 0, y: 48, width: 240, height: 800 },
            },
            {
              node: bareDiv,
              previousRect: { x: 0, y: 48, width: 390, height: 600 },
              currentRect: { x: 0, y: 96, width: 390, height: 600 },
            },
            {
              node: bareChildNoClass,
              previousRect: { x: 10, y: 20, width: 370, height: 500 },
              currentRect: { x: 10, y: 68, width: 370, height: 500 },
            },
            {
              node: null,
              previousRect: { x: 0, y: 10, width: 100, height: 40 },
              currentRect: { x: 0, y: 30, width: 100, height: 40 },
            },
          ],
        },
      ],
    })

    const drained = await drainPerfBuffers(page)
    assert.equal(drained.shifts.length, 1)
    assert.deepEqual(drained.shifts[0].sources, [
      {
        node: 'aside[data-testid=sidebar-pane]',
        ancestor: '',
        classSummary: '',
        previousRect: { x: 0, y: 0, width: 240, height: 800 },
        currentRect: { x: 0, y: 48, width: 240, height: 800 },
      },
      {
        node: 'div',
        ancestor: 'section[data-slot=scroll-area-viewport]',
        classSummary: 'flex.flex-col.gap-2',
        previousRect: { x: 0, y: 48, width: 390, height: 600 },
        currentRect: { x: 0, y: 96, width: 390, height: 600 },
      },
      {
        node: 'div',
        ancestor: 'main[data-testid=mobile-shell]',
        classSummary: '',
        previousRect: { x: 10, y: 20, width: 370, height: 500 },
        currentRect: { x: 10, y: 68, width: 370, height: 500 },
      },
      {
        node: '<detached>',
        ancestor: '',
        classSummary: '',
        previousRect: { x: 0, y: 10, width: 100, height: 40 },
        currentRect: { x: 0, y: 30, width: 100, height: 40 },
      },
    ])
  } finally {
    globalThis.window = prevWindow
    globalThis.PerformanceObserver = prevPerformanceObserver
  }
})
