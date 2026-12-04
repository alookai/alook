import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeScenarioTrace,
  analyzeListScaling,
  analyzeNavigationLeak,
  analyzeResizeGeometry,
  analyzeLiveCssom,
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
  assert.equal(traceRes.hazards[0].severity, 'warning')
  assert.equal(traceRes.hazards[1].severity, 'warning')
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
