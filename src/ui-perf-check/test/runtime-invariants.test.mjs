import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeBootApis,
  analyzeBootBundle,
  analyzeListScaling,
  analyzeLiveCssom,
  analyzeNavigationLeak,
  analyzeResizeGeometry,
  analyzeSidebarDragGeometry,
} from '../src/index.mjs'

test('detects O(N) unvirtualized list scaling without magic DOM count limits', () => {
  const unvirtualized = analyzeListScaling({
    surface: 'room_messages',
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
    surface: 'room_messages',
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

test('detects monotonic DOM and event-listener leaks across repeated cycles without flaking on warmup', () => {
  const leaky = analyzeNavigationLeak({
    cycleName: 'workspace_switch',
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
    cycleName: 'workspace_switch',
    samples: [
      { cycle: 1, nodes: 1100, listeners: 220 },
      { cycle: 2, nodes: 1135, listeners: 226 },
      { cycle: 3, nodes: 1118, listeners: 224 },
      { cycle: 4, nodes: 1120, listeners: 224 },
    ],
  })
  assert.equal(healthy.hazards.length, 0)
})

test('detects steady-state DOM node and JS event listener ceiling breaches even when cycle delta is zero', () => {
  const budget = { maxSteadyNodes: 6000, maxSteadyListeners: 2200 }

  const bloatedSteady = analyzeNavigationLeak({
    cycleName: 'heavy_view_switch',
    budget,
    samples: [
      { cycle: 1, nodes: 12225, listeners: 2586 },
      { cycle: 2, nodes: 12225, listeners: 2586 },
      { cycle: 3, nodes: 12225, listeners: 2586 },
      { cycle: 4, nodes: 12225, listeners: 2586 },
    ],
  })
  assert.equal(bloatedSteady.nodeDelta, 0)
  assert.equal(bloatedSteady.listenerDelta, 0)
  assert.equal(bloatedSteady.steadyNodes, 12225)
  assert.equal(bloatedSteady.steadyListeners, 2586)
  assert.deepEqual(bloatedSteady.hazards.map(h => h.ruleId), [
    'runtime-navigation-dom-ceiling',
    'runtime-navigation-listener-ceiling',
  ])

  const withinCeiling = analyzeNavigationLeak({
    cycleName: 'normal_view_switch',
    budget,
    samples: [
      { cycle: 1, nodes: 3131, listeners: 1755 },
      { cycle: 2, nodes: 3131, listeners: 1755 },
      { cycle: 3, nodes: 3131, listeners: 1755 },
      { cycle: 4, nodes: 3131, listeners: 1755 },
    ],
  })
  assert.equal(withinCeiling.hazards.length, 0)
})

test('detects resize bounce, shell drift, and companion panel desync with customizable label', () => {
  const resizeRes = analyzeResizeGeometry({
    sidebarBounceMaxPx: 72.52,
    shellTopDriftPx: 2.5,
    userBarDesyncMaxPx: 3.5,
    companionLabel: 'StatusBar',
  })
  assert.deepEqual(resizeRes.hazards.map(h => h.ruleId), [
    'runtime-resize-sidebar-bounce',
    'runtime-resize-shell-drift',
    'runtime-resize-userbar-desync',
  ])
  assert.match(resizeRes.hazards[2].reason, /StatusBar\/sidebar right-edge drift/)

  const defaultLabelRes = analyzeResizeGeometry({ userBarDesyncMaxPx: 4 })
  assert.match(defaultLabelRes.hazards[0].reason, /companion panel\/sidebar right-edge drift/)
})

test('detects stuck sidebar drag and post-drag companion panel desync while passing clean drag', () => {
  const stuckDrag = analyzeSidebarDragGeometry({
    edgeDragDeltaPx: 0,
    returnDragDeltaPx: 0,
    userBarDesyncMaxPx: 0,
    postSwitchUserBarDesyncPx: 42,
    companionLabel: 'StatusBar',
    postSwitchLabel: 'room switch',
  })
  assert.deepEqual(stuckDrag.hazards.map(h => h.ruleId), [
    'runtime-sidebar-drag-stuck',
    'runtime-sidebar-drag-userbar-desync',
  ])
  assert.match(stuckDrag.hazards[1].reason, /StatusBar\/sidebar/)
  assert.match(stuckDrag.hazards[1].reason, /room switch/)

  const cleanDrag = analyzeSidebarDragGeometry({
    edgeDragDeltaPx: 55,
    returnDragDeltaPx: 38,
    userBarDesyncMaxPx: 0.5,
    postSwitchUserBarDesyncPx: 0.25,
  })
  assert.equal(cleanDrag.hazards.length, 0)
})

test('analyzes live CSSOM root :has() selectors and leaked unrelated @container rules', () => {
  const cssomRes = analyzeLiveCssom({
    route: '/w',
    rootHasRules: ['body:has([data-app-shell])'],
    leakedContainerRules: [{ name: 'video-player', condition: 'video-player (min-width: 400px)' }],
  })
  assert.deepEqual(cssomRes.hazards.map(h => h.ruleId), [
    'runtime-cssom-root-has',
    'runtime-cssom-leaked-container-query',
  ])
  assert.equal(cssomRes.rootHasCount, 1)
  assert.equal(cssomRes.leakedContainerCount, 1)
})

test('analyzeBootBundle passes within budget and fails on excess chunks, decoded size, or single-chunk bloat', () => {
  const clean = analyzeBootBundle({
    route: '/w',
    chunks: [
      { name: 'a.js', decodedBytes: 120 * 1024, transferBytes: 40 * 1024 },
      { name: 'b.js', decodedBytes: 180 * 1024, transferBytes: 60 * 1024 },
      { name: 'a.js', decodedBytes: 120 * 1024, transferBytes: 40 * 1024 },
    ],
    budget: {
      maxJsChunkCount: 10,
      maxJsDecodedBytes: 1000 * 1024,
      maxSingleJsChunkDecodedBytes: 500 * 1024,
    },
  })
  assert.equal(clean.chunkCount, 2)
  assert.equal(clean.totalDecodedBytes, 300 * 1024)
  assert.equal(clean.hazards.length, 0)

  const bloated = analyzeBootBundle({
    route: '/w',
    chunks: [
      { name: 'a.js', decodedBytes: 600 * 1024, transferBytes: 200 * 1024 },
      { name: 'b.js', decodedBytes: 600 * 1024, transferBytes: 200 * 1024 },
      { name: 'c.js', decodedBytes: 600 * 1024, transferBytes: 200 * 1024 },
    ],
    budget: {
      maxJsChunkCount: 2,
      maxJsDecodedBytes: 1000 * 1024,
      maxSingleJsChunkDecodedBytes: 500 * 1024,
    },
    ruleId: 'runtime-custom-initial-js-budget',
  })
  assert.equal(bloated.hazards.length, 3)
  assert.ok(bloated.hazards.every(h => h.ruleId === 'runtime-custom-initial-js-budget' && h.severity === 'error'))
})

test('analyzeBootApis passes clean boot and fails on excess fan-out, duplicates, or forbidden requests', () => {
  const budget = {
    maxApiRequests: 3,
    maxDuplicateRequestCount: 1,
    forbiddenBootApiPatterns: [
      {
        pattern: /^\/api\/chat\/contacts\/(?:accepted|pending)$/,
        label: 'eager contacts fetch on room boot',
      },
      {
        pattern: /^\/api\/jobs\//,
        label: 'eager jobs fetch on room boot',
      },
    ],
  }

  const clean = analyzeBootApis({
    route: '/w/rooms/*',
    apiLabel: '/api/chat/*',
    budget,
    requests: [
      { method: 'GET', pathname: '/api/chat/attention', search: '' },
      { method: 'GET', pathname: '/api/chat/rooms', search: '' },
      { method: 'GET', pathname: '/api/chat/rooms/r1/messages', search: '?limit=50' },
    ],
  })
  assert.equal(clean.totalRequests, 3)
  assert.equal(clean.uniqueRequests, 3)
  assert.equal(clean.hazards.length, 0)

  const regressed = analyzeBootApis({
    route: '/w/rooms/*',
    apiLabel: '/api/chat/*',
    budget,
    ruleIds: {
      budget: 'runtime-chat-boot-api-budget',
      duplicate: 'runtime-chat-boot-api-duplicate',
      forbidden: 'runtime-chat-boot-api-forbidden',
    },
    requests: [
      { method: 'GET', pathname: '/api/chat/rooms/r1/messages', search: '?limit=50' },
      { method: 'GET', pathname: '/api/chat/rooms/r1/messages', search: '?limit=50' },
      { method: 'GET', pathname: '/api/chat/contacts/accepted', search: '' },
      { method: 'GET', pathname: '/api/jobs/threads', search: '?archived=1' },
    ],
  })
  assert.deepEqual(regressed.hazards.map(h => h.ruleId), [
    'runtime-chat-boot-api-budget',
    'runtime-chat-boot-api-duplicate',
    'runtime-chat-boot-api-forbidden',
    'runtime-chat-boot-api-forbidden',
  ])
  assert.equal(regressed.forbidden.length, 2)
  assert.match(regressed.hazards[0].reason, /\/api\/chat\/\*/)
})

test('analyzeBootApis enforces maxErrorStatusCount and serialWaterfallPairs while allowing parallel overlap', () => {
  const budget = {
    maxApiRequests: 10,
    maxDuplicateRequestCount: 1,
    maxErrorStatusCount: 0,
    serialWaterfallPairs: [
      {
        predecessorPattern: /\/read-state(?:\/|$)/,
        successorPattern: /\/messages(?:\/|$)/,
        method: 'GET',
        toleranceMs: 1,
        label: 'read-state serialized before messages',
      },
    ],
  }

  const parallel = analyzeBootApis({
    route: '/w/rooms/*',
    budget,
    requests: [
      { method: 'GET', pathname: '/api/chat/rooms/r1/read-state', search: '', status: 200, startTime: 10, responseEnd: 85 },
      { method: 'GET', pathname: '/api/chat/rooms/r1/messages', search: '', status: 200, startTime: 20, responseEnd: 110 },
    ],
  })
  assert.equal(parallel.errorResponses.length, 0)
  assert.equal(parallel.serialWaterfalls.length, 0)
  assert.equal(parallel.hazards.length, 0)

  const regressed = analyzeBootApis({
    route: '/w/rooms/*',
    budget,
    requests: [
      { method: 'GET', pathname: '/api/chat/rooms/r1/read-state', search: '', status: 200, startTime: 10, responseEnd: 80 },
      { method: 'GET', pathname: '/api/chat/rooms/r1/messages', search: '', status: 500, startTime: 82, responseEnd: 140 },
    ],
  })
  assert.equal(regressed.errorResponses.length, 1)
  assert.equal(regressed.serialWaterfalls.length, 1)
  assert.deepEqual(regressed.hazards.map(h => h.ruleId), [
    'runtime-boot-api-error-status',
    'runtime-boot-api-serial-waterfall',
  ])
})
