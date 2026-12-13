import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeScenarioTrace,
  analyzeListScaling,
  analyzeNavigationLeak,
  analyzeResizeGeometry,
  analyzeSidebarDragGeometry,
  analyzeLiveCssom,
  analyzeCommunityBootBundle,
  analyzeCommunityBootApis,
  analyzeDocsSheetProbe,
  COMMUNITY_BOOT_JS_BUDGET,
  COMMUNITY_BOOT_API_BUDGET,
  LOAF_FORCED_LAYOUT_WARN_MS,
  LOAF_FORCED_LAYOUT_ERROR_MS,
  LOAF_INP_WARN_MS,
  LOAF_INP_ERROR_MS,
  isTimingOnlyFailure,
  selectMedianTimingAnalysis,
} from './trace-analyzer.mjs'

test('catches forced synchronous layout with exact JS stack trace and ignores normal frame commits', () => {
  const res = analyzeScenarioTrace({
    scenario: 'message_hover_sweep',
    totalDomNodes: 1100,
    traceEvents: [
      // Normal frame commit (no stackTrace) -> NOT a forced reflow
      { ph: 'X', name: 'UpdateLayoutTree', dur: 2500, args: { elementCount: 18 } },
      { ph: 'X', name: 'Layout', dur: 1800, args: { beginData: { dirtyObjects: 6, totalObjects: 800 } } },
      // Forced synchronous layout mid-JS (has stackTrace!) -> MUST be caught!
      {
        ph: 'X',
        name: 'UpdateLayoutTree',
        dur: 6400,
        args: {
          elementCount: 950,
          beginData: {
            stackTrace: [
              { functionName: 'syncThemeColor', url: 'http://localhost:3000/_next/static/chunks/app.js', lineNumber: 41, columnNumber: 12 },
            ],
          },
        },
      },
      {
        ph: 'X',
        name: 'Layout',
        dur: 4200,
        args: {
          beginData: {
            dirtyObjects: 320,
            totalObjects: 800,
            stackTrace: [
              { functionName: 'measureSafeArea', url: 'http://localhost:3000/_next/static/chunks/shell.js', lineNumber: 88, columnNumber: 4 },
            ],
          },
        },
      },
    ],
  })

  const ids = res.hazards.map(h => h.ruleId)
  assert.ok(ids.includes('runtime-forced-synchronous-layout'))
  assert.ok(ids.includes('runtime-style-recalc-blast-radius'))
  assert.ok(ids.includes('runtime-layout-blast-radius'))
  const fsl = res.hazards.filter(h => h.ruleId === 'runtime-forced-synchronous-layout')
  assert.equal(fsl.length, 2)
  assert.match(fsl[0].topFrame, /syncThemeColor @ \/_next\/static\/chunks\/app\.js:42:13/)
})

test('ignores Playwright inline harness frames and small local library reads while recording telemetry', () => {
  const res = analyzeScenarioTrace({
    scenario: 'warm_channel_switch',
    totalDomNodes: 1100,
    traceEvents: [
      {
        ph: 'X',
        name: 'Layout',
        dur: 2000,
        args: {
          beginData: {
            dirtyObjects: 50,
            totalObjects: 800,
            stackTrace: [{ functionName: 'expectHitTarget', url: '', lineNumber: 7845, columnNumber: 29 }],
          },
        },
      },
      {
        ph: 'X',
        name: 'UpdateLayoutTree',
        dur: 1200,
        args: {
          elementCount: 40,
          beginData: {
            stackTrace: [{ functionName: 'measureElement', url: 'http://localhost:3000/_next/static/chunks/virt.js', lineNumber: 10, columnNumber: 4 }],
          },
        },
      },
    ],
  })
  assert.equal(res.hazards.length, 0)
  assert.equal(res.forcedReflowDiagnostics.length, 1)
  assert.match(res.forcedReflowDiagnostics[0].topFrame, /measureElement/)
})

test('does not falsely flag virtualized message_list_scroll initial row style compute as local blast radius', () => {
  const res = analyzeScenarioTrace({
    scenario: 'message_list_scroll',
    totalDomNodes: 1200,
    traceEvents: [
      { ph: 'X', name: 'UpdateLayoutTree', dur: 4500, args: { elementCount: 900 } },
    ],
  })
  assert.equal(res.hazards.length, 0)
})

test('detects O(N) unvirtualized list scaling without any magic DOM count limit', () => {
  const unvirtualized = analyzeListScaling({
    surface: 'channel_messages',
    smallItems: 25,
    smallDomNodes: 1550,
    smallMountedRows: 25,
    largeItems: 50,
    largeDomNodes: 2950,
    largeMountedRows: 50,
  })
  assert.equal(unvirtualized.complexity, 'O(N) unbounded')
  assert.equal(unvirtualized.hazards.length, 1)
  assert.equal(unvirtualized.hazards[0].ruleId, 'runtime-unbounded-list-scaling')

  const virtualized = analyzeListScaling({
    surface: 'channel_messages',
    smallItems: 25,
    smallDomNodes: 1120,
    smallMountedRows: 17,
    largeItems: 50,
    largeDomNodes: 1145,
    largeMountedRows: 18,
  })
  assert.equal(virtualized.complexity, 'O(1) bounded')
  assert.equal(virtualized.hazards.length, 0)
})

test('detects monotonic DOM and event-listener leaks across repeated cycles without flaking on cache warmup', () => {
  const leaky = analyzeNavigationLeak({
    cycleName: 'server_switch',
    samples: [
      { cycle: 1, nodes: 1100, listeners: 220 },
      { cycle: 2, nodes: 1140, listeners: 228 },
      { cycle: 3, nodes: 1182, listeners: 236 },
      { cycle: 4, nodes: 1225, listeners: 244 },
    ],
  })
  assert.deepEqual(leaky.hazards.map(h => h.ruleId), [
    'runtime-navigation-dom-leak',
    'runtime-navigation-listener-leak',
  ])

  const healthy = analyzeNavigationLeak({
    cycleName: 'server_switch',
    samples: [
      { cycle: 1, nodes: 1100, listeners: 220 },
      { cycle: 2, nodes: 1135, listeners: 226 },
      { cycle: 3, nodes: 1118, listeners: 224 },
      { cycle: 4, nodes: 1120, listeners: 224 },
    ],
  })
  assert.equal(healthy.hazards.length, 0)
})

test('attributes LoAF forced-layout stalls, INP breaches, CLS shifts, resize bounce, and leaked CSSOM', () => {
  const traceRes = analyzeScenarioTrace({
    scenario: 'thread_panel_toggle',
    totalDomNodes: 1100,
    loafEntries: [
      {
        duration: 240,
        blockingDuration: 190,
        scripts: [
          {
            invoker: 'EventTarget.addEventListener:click',
            invokerType: 'event-listener',
            sourceURL: 'http://localhost:3000/_next/static/chunks/thread.js',
            sourceFunctionName: 'openThreadPanel',
            duration: 185,
            forcedStyleAndLayoutDuration: 62,
          },
        ],
      },
    ],
    layoutShifts: [
      { hadRecentInput: false, value: 0.08, sources: ['aside[data-sidebar]'] },
    ],
  })
  assert.deepEqual(traceRes.hazards.map(h => h.ruleId), [
    'runtime-loaf-forced-layout-stall',
    'runtime-loaf-inp-breach',
    'runtime-layout-shift',
  ])
  assert.equal(traceRes.hazards[0].severity, 'error')
  assert.equal(traceRes.hazards[1].severity, 'error')
  assert.equal(traceRes.hazards[2].severity, 'error')

  const resizeRes = analyzeResizeGeometry({ sidebarBounceMaxPx: 72.52, shellTopDriftPx: 0, userBarDesyncMaxPx: 3.5 })
  assert.deepEqual(resizeRes.hazards.map(h => h.ruleId), [
    'runtime-resize-sidebar-bounce',
    'runtime-resize-userbar-desync',
  ])

  const cssomRes = analyzeLiveCssom({
    route: '/c',
    rootHasRules: ['body:has([data-community-shell])'],
    leakedContainerRules: [{ name: 'video-player', condition: 'video-player (min-width: 400px)' }],
  })
  assert.deepEqual(cssomRes.hazards.map(h => h.ruleId), [
    'runtime-cssom-root-has',
    'runtime-cssom-leaked-container-query',
  ])
})

test('blocks switch forced-reflow loops, timer storms, switch/drag INP breaches, and sidebar drag regressions as errors', () => {
  const loopEvents = Array.from({ length: 6 }, () => ({
    ph: 'X',
    name: 'UpdateLayoutTree',
    dur: 3200,
    args: {
      elementCount: 45,
      beginData: {
        stackTrace: [
          { functionName: 'measureElement', url: 'http://localhost:3000/_next/static/chunks/virt.js', lineNumber: 12, columnNumber: 4 },
        ],
      },
    },
  }))
  const timerEvents = Array.from({ length: 120 }, () => ({ ph: 'X', name: 'TimerFire', dur: 150 }))

  const switchRes = analyzeScenarioTrace({
    scenario: 'warm_server_switch',
    totalDomNodes: 1100,
    traceEvents: [...loopEvents, ...timerEvents],
    loafEntries: [{ duration: 245, blockingDuration: 195, scripts: [] }],
  })
  const switchRules = new Map(switchRes.hazards.map(h => [h.ruleId, h.severity]))
  assert.equal(switchRules.get('runtime-forced-reflow-loop'), 'error')
  assert.equal(switchRules.get('runtime-loaf-inp-breach'), 'error')
  assert.equal(switchRules.get('runtime-timer-fire-storm'), 'error')
  assert.equal(switchRes.metrics.timerFireCount, 120)

  const dragTrace = analyzeScenarioTrace({
    scenario: 'sidebar_drag_resize',
    totalDomNodes: 1000,
    traceEvents: [
      {
        ph: 'X',
        name: 'UpdateLayoutTree',
        dur: 8000,
        args: {
          elementCount: 600,
          beginData: {
            stackTrace: [
              { functionName: 'syncDesktopUserBarWidth', url: 'http://localhost:3000/_next/static/chunks/shell.js', lineNumber: 20, columnNumber: 2 },
            ],
          },
        },
      },
    ],
    loafEntries: [{ duration: 225, blockingDuration: 175, scripts: [] }],
  })
  const dragRules = new Map(dragTrace.hazards.map(h => [h.ruleId, h.severity]))
  assert.equal(dragRules.get('runtime-forced-synchronous-layout'), 'error')
  assert.equal(dragRules.get('runtime-style-recalc-blast-radius'), 'error')
  assert.equal(dragRules.get('runtime-loaf-inp-breach'), 'error')

  const stuckDrag = analyzeSidebarDragGeometry({
    edgeDragDeltaPx: 0,
    returnDragDeltaPx: 0,
    userBarDesyncMaxPx: 0,
    postSwitchUserBarDesyncPx: 42,
  })
  assert.deepEqual(stuckDrag.hazards.map(h => h.ruleId), [
    'runtime-sidebar-drag-stuck',
    'runtime-sidebar-drag-userbar-desync',
  ])
  assert.ok(stuckDrag.hazards.every(h => h.severity === 'error'))

  const cleanDrag = analyzeSidebarDragGeometry({
    edgeDragDeltaPx: 55,
    returnDragDeltaPx: 38,
    userBarDesyncMaxPx: 0.5,
    postSwitchUserBarDesyncPx: 0.25,
  })
  assert.equal(cleanDrag.hazards.length, 0)
})

test('confirm-on-timing-breach median suppresses 1/3 runner spikes while blocking 2/3 regressions and all deterministic errors', () => {
  const passSample = analyzeScenarioTrace({
    scenario: 'member_sidebar_toggle',
    totalDomNodes: 1000,
    traceEvents: [],
    loafEntries: [{ duration: 72, blockingDuration: 22, scripts: [] }],
  })
  const timingSpike = analyzeScenarioTrace({
    scenario: 'member_sidebar_toggle',
    totalDomNodes: 1000,
    traceEvents: [],
    loafEntries: [{
      duration: 108,
      blockingDuration: 58,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/a.js', sourceFunctionName: 'toggle', duration: 90, forcedStyleAndLayoutDuration: 56 }],
    }],
  })
  const detFail = analyzeScenarioTrace({
    scenario: 'warm_channel_switch',
    totalDomNodes: 1000,
    traceEvents: Array.from({ length: 120 }, () => ({ ph: 'X', name: 'TimerFire', dur: 100 })),
    loafEntries: [{ duration: 220, blockingDuration: 170, scripts: [] }],
  })

  assert.equal(isTimingOnlyFailure(passSample), false)
  assert.equal(isTimingOnlyFailure(timingSpike), true)
  assert.equal(isTimingOnlyFailure(detFail), false)

  // 1/3 transient spike -> median passes cleanly
  const transient = selectMedianTimingAnalysis([timingSpike, passSample, passSample])
  assert.equal(transient.hazards.length, 0)
  assert.equal(transient.confirmationSamples.length, 3)

  // 2/3 sustained breach -> median still hard-fails as error
  const sustained = selectMedianTimingAnalysis([timingSpike, passSample, timingSpike])
  assert.equal(sustained.hazards.some(h => h.ruleId === 'runtime-loaf-forced-layout-stall' && h.severity === 'error'), true)

  // Deterministic error on any attempt is NEVER masked by median selection
  const neverMasked = selectMedianTimingAnalysis([passSample, detFail, passSample])
  assert.equal(neverMasked.hazards.some(h => h.ruleId === 'runtime-timer-fire-storm' && h.severity === 'error'), true)
})

test('applies +10% jitter buffer warning band (50-55ms forced layout, 200-220ms INP) and hard-fails above ceiling', () => {
  assert.equal(LOAF_FORCED_LAYOUT_WARN_MS, 50)
  assert.equal(LOAF_FORCED_LAYOUT_ERROR_MS, 55)
  assert.equal(LOAF_INP_WARN_MS, 200)
  assert.equal(LOAF_INP_ERROR_MS, 220)

  const atBaseline = analyzeScenarioTrace({
    scenario: 'docs_sheet_open_50kb',
    totalDomNodes: 800,
    loafEntries: [{
      duration: 200,
      blockingDuration: 150,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/doc.js', sourceFunctionName: 'open', duration: 150, forcedStyleAndLayoutDuration: 50 }],
    }],
  })
  assert.equal(atBaseline.hazards.length, 0)

  const inBuffer = analyzeScenarioTrace({
    scenario: 'docs_sheet_open_50kb',
    totalDomNodes: 800,
    loafEntries: [{
      duration: 215,
      blockingDuration: 165,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/doc.js', sourceFunctionName: 'open', duration: 170, forcedStyleAndLayoutDuration: 54.9 }],
    }],
  })
  assert.deepEqual(
    inBuffer.hazards.map(h => [h.ruleId, h.severity]),
    [
      ['runtime-loaf-forced-layout-stall', 'warning'],
      ['runtime-loaf-inp-breach', 'warning'],
    ],
  )
  assert.equal(isTimingOnlyFailure(inBuffer), false)

  const atUpperBufferEdge = analyzeScenarioTrace({
    scenario: 'docs_sheet_open_50kb',
    totalDomNodes: 800,
    loafEntries: [{
      duration: 220,
      blockingDuration: 170,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/doc.js', sourceFunctionName: 'open', duration: 180, forcedStyleAndLayoutDuration: 55 }],
    }],
  })
  assert.deepEqual(
    atUpperBufferEdge.hazards.map(h => [h.ruleId, h.severity]),
    [
      ['runtime-loaf-forced-layout-stall', 'warning'],
      ['runtime-loaf-inp-breach', 'warning'],
    ],
  )

  const aboveBuffer = analyzeScenarioTrace({
    scenario: 'docs_sheet_open_50kb',
    totalDomNodes: 800,
    loafEntries: [{
      duration: 220.1,
      blockingDuration: 170.1,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/doc.js', sourceFunctionName: 'open', duration: 180, forcedStyleAndLayoutDuration: 55.1 }],
    }],
  })
  assert.deepEqual(
    aboveBuffer.hazards.map(h => [h.ruleId, h.severity]),
    [
      ['runtime-loaf-forced-layout-stall', 'error'],
      ['runtime-loaf-inp-breach', 'error'],
    ],
  )
  assert.equal(isTimingOnlyFailure(aboveBuffer), true)
})

test('analyzeCommunityBootBundle passes within budget and fails on excess chunks, decoded size, or single-chunk bloat', () => {
  const clean = analyzeCommunityBootBundle({
    route: '/c',
    chunks: [
      { name: 'a.js', decodedBytes: 120 * 1024, transferBytes: 40 * 1024 },
      { name: 'b.js', decodedBytes: 180 * 1024, transferBytes: 60 * 1024 },
      { name: 'a.js', decodedBytes: 120 * 1024, transferBytes: 40 * 1024 },
    ],
  })
  assert.equal(clean.chunkCount, 2)
  assert.equal(clean.totalDecodedBytes, 300 * 1024)
  assert.equal(clean.hazards.length, 0)

  const bloated = analyzeCommunityBootBundle({
    route: '/c',
    chunks: [
      { name: 'a.js', decodedBytes: 600 * 1024, transferBytes: 200 * 1024 },
      { name: 'b.js', decodedBytes: 600 * 1024, transferBytes: 200 * 1024 },
      { name: 'c.js', decodedBytes: 600 * 1024, transferBytes: 200 * 1024 },
    ],
    budget: {
      ...COMMUNITY_BOOT_JS_BUDGET,
      maxJsChunkCount: 2,
      maxJsDecodedBytes: 1000 * 1024,
      maxSingleJsChunkDecodedBytes: 500 * 1024,
    },
  })
  assert.equal(bloated.hazards.length, 3)
  assert.ok(bloated.hazards.every(h => h.ruleId === 'runtime-community-initial-js-budget' && h.severity === 'error'))
})

test('analyzeCommunityBootApis passes clean channel boot and fails on excess fan-out, duplicate identical URLs, or forbidden /friends/* fetches', () => {
  const clean = analyzeCommunityBootApis({
    route: '/c/channels/*',
    requests: [
      { method: 'GET', pathname: '/api/community/users/me/attention', search: '' },
      { method: 'GET', pathname: '/api/community/servers', search: '' },
      { method: 'GET', pathname: '/api/community/channels/ch1/messages', search: '?includeRefs=1' },
    ],
  })
  assert.equal(clean.totalRequests, 3)
  assert.equal(clean.uniqueRequests, 3)
  assert.equal(clean.hazards.length, 0)

  const regressed = analyzeCommunityBootApis({
    route: '/c/channels/*',
    requests: [
      { method: 'GET', pathname: '/api/community/channels/ch1/messages', search: '?includeRefs=1' },
      { method: 'GET', pathname: '/api/community/channels/ch1/messages', search: '?includeRefs=1' },
      { method: 'GET', pathname: '/api/community/friends/accepted', search: '' },
      { method: 'GET', pathname: '/api/community/servers', search: '' },
    ],
    budget: {
      ...COMMUNITY_BOOT_API_BUDGET,
      maxApiRequests: 3,
      maxDuplicateRequestCount: 1,
    },
  })
  assert.deepEqual(regressed.hazards.map(h => h.ruleId), [
    'runtime-community-boot-api-budget',
    'runtime-community-boot-api-duplicate',
    'runtime-community-boot-api-forbidden',
  ])
  assert.ok(regressed.hazards.every(h => h.severity === 'error'))
})

test('analyzeCommunityBootApis rejects eager /api/work/* fetches on /c/channels/* cold boot as error hazards', () => {
  const leaked = analyzeCommunityBootApis({
    route: '/c/channels/*',
    requests: [
      { method: 'GET', pathname: '/api/community/servers', search: '' },
      { method: 'GET', pathname: '/api/work/threads', search: '?includeArchived=1' },
    ],
  })
  assert.equal(leaked.forbidden.length, 1)
  assert.equal(leaked.forbidden[0].key, 'GET /api/work/threads?includeArchived=1')
  assert.deepEqual(leaked.hazards.map(h => h.ruleId), ['runtime-community-boot-api-forbidden'])
  assert.equal(leaked.hazards[0].severity, 'error')
})

test('analyzeDocsSheetProbe passes fast isolated 50KB Docs open and catches >500ms, /cover, iframe, Tiptap, and micromark leaks', () => {
  const clean = analyzeDocsSheetProbe({
    docBytes: 51 * 1024,
    openToPaintMs: 123.4,
    sheetMountMs: 38.2,
    readerDomMs: 92.1,
    coverRequests: [],
    iframeCount: 0,
    tiptapReadChunks: [],
    micromarkReadChunks: [],
  })
  assert.equal(clean.hazards.length, 0)
  assert.equal(clean.openToPaintMs, 123.4)

  const regressed = analyzeDocsSheetProbe({
    docBytes: 51 * 1024,
    openToPaintMs: 4334.3,
    sheetMountMs: 324.1,
    readerDomMs: 4278.7,
    coverRequests: ['http://localhost:3000/api/community/pages/pg_1/cover'],
    iframeCount: 1,
    tiptapReadChunks: ['http://localhost:3000/_next/static/chunks/tiptap.js'],
    micromarkReadChunks: ['http://localhost:3000/_next/static/chunks/micromark.js'],
  })
  assert.deepEqual(regressed.hazards.map(h => h.ruleId), [
    'runtime-docs-open-budget',
    'runtime-docs-cover-fetch',
    'runtime-docs-read-iframe',
    'runtime-docs-read-tiptap-leak',
    'runtime-docs-read-micromark-leak',
  ])
  assert.ok(regressed.hazards.every(h => h.severity === 'error'))
})
