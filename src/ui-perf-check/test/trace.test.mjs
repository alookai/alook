import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeScenarioTrace,
  DEFAULT_FORCED_REFLOW_LOOP_WINDOW_MS,
  isTimingOnlyFailure,
  LOAF_FORCED_LAYOUT_ERROR_MS,
  LOAF_FORCED_LAYOUT_WARN_MS,
  LOAF_INP_ERROR_MS,
  LOAF_INP_WARN_MS,
  selectMedianTimingAnalysis,
} from '../src/index.mjs'

const TRACE_OPTS = {
  localO1Scenarios: ['row_hover_sweep', 'editor_typing', 'row_click', 'sidebar_drag_resize'],
  zeroFullLayoutScenarios: ['row_hover_sweep', 'editor_typing'],
  switchScenarios: ['warm_room_switch', 'warm_workspace_switch'],
  forcedReflowLoopScenarios: ['warm_room_switch', 'warm_workspace_switch'],
}

test('catches forced synchronous layout with exact JS stack trace and ignores normal frame commits', () => {
  const res = analyzeScenarioTrace({
    scenario: 'row_hover_sweep',
    totalDomNodes: 1100,
    options: TRACE_OPTS,
    traceEvents: [
      { ph: 'X', name: 'UpdateLayoutTree', dur: 2500, args: { elementCount: 18 } },
      { ph: 'X', name: 'Layout', dur: 1800, args: { beginData: { dirtyObjects: 6, totalObjects: 800 } } },
      {
        ph: 'X',
        name: 'UpdateLayoutTree',
        dur: 6400,
        args: {
          elementCount: 950,
          beginData: {
            stackTrace: [
              { functionName: 'syncThemePalette', url: 'http://localhost:3000/_next/static/chunks/app.js', lineNumber: 41, columnNumber: 12 },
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
  assert.match(fsl[0].topFrame, /syncThemePalette @ \/_next\/static\/chunks\/app\.js:42:13/)
})

test('ignores inline automation harness frames and small local library reads while recording telemetry', () => {
  const res = analyzeScenarioTrace({
    scenario: 'warm_room_switch',
    totalDomNodes: 1100,
    options: TRACE_OPTS,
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

test('does not falsely flag non-O(1) list scroll initial row style compute as local blast radius', () => {
  const res = analyzeScenarioTrace({
    scenario: 'list_scroll',
    totalDomNodes: 1200,
    options: TRACE_OPTS,
    traceEvents: [
      { ph: 'X', name: 'UpdateLayoutTree', dur: 4500, args: { elementCount: 900 } },
    ],
  })
  assert.equal(res.hazards.length, 0)
})

test('attributes LoAF forced-layout stalls, INP breaches, and unexpected CLS shifts', () => {
  const traceRes = analyzeScenarioTrace({
    scenario: 'split_panel_toggle',
    totalDomNodes: 1100,
    loafEntries: [
      {
        duration: 240,
        blockingDuration: 190,
        scripts: [
          {
            invoker: 'EventTarget.addEventListener:click',
            invokerType: 'event-listener',
            sourceURL: 'http://localhost:3000/_next/static/chunks/panel.js',
            sourceFunctionName: 'openSplitPanel',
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
  assert.ok(traceRes.hazards.every(h => h.severity === 'error'))
})

test('blocks switch forced-reflow loops, timer storms, and drag O(1) style blast radius as errors', () => {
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
    scenario: 'warm_workspace_switch',
    totalDomNodes: 1100,
    options: TRACE_OPTS,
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
    options: TRACE_OPTS,
    traceEvents: [
      {
        ph: 'X',
        name: 'UpdateLayoutTree',
        dur: 8000,
        args: {
          elementCount: 600,
          beginData: {
            stackTrace: [
              { functionName: 'syncCompanionWidth', url: 'http://localhost:3000/_next/static/chunks/shell.js', lineNumber: 20, columnNumber: 2 },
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
})

test('confirm-on-timing-breach median suppresses 1/3 runner spikes while blocking 2/3 regressions and deterministic errors', () => {
  const passSample = analyzeScenarioTrace({
    scenario: 'sidebar_toggle',
    totalDomNodes: 1000,
    traceEvents: [],
    loafEntries: [{ duration: 72, blockingDuration: 22, scripts: [] }],
  })
  const timingSpike = analyzeScenarioTrace({
    scenario: 'sidebar_toggle',
    totalDomNodes: 1000,
    traceEvents: [],
    loafEntries: [{
      duration: 108,
      blockingDuration: 58,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/a.js', sourceFunctionName: 'toggle', duration: 90, forcedStyleAndLayoutDuration: 56 }],
    }],
  })
  const detFail = analyzeScenarioTrace({
    scenario: 'warm_room_switch',
    totalDomNodes: 1000,
    options: TRACE_OPTS,
    traceEvents: Array.from({ length: 120 }, () => ({ ph: 'X', name: 'TimerFire', dur: 100 })),
    loafEntries: [{ duration: 220, blockingDuration: 170, scripts: [] }],
  })

  assert.equal(isTimingOnlyFailure(passSample), false)
  assert.equal(isTimingOnlyFailure(timingSpike), true)
  assert.equal(isTimingOnlyFailure(detFail), false)

  const transient = selectMedianTimingAnalysis([timingSpike, passSample, passSample])
  assert.equal(transient.hazards.length, 0)
  assert.equal(transient.confirmationSamples.length, 3)

  const sustained = selectMedianTimingAnalysis([timingSpike, passSample, timingSpike])
  assert.equal(sustained.hazards.some(h => h.ruleId === 'runtime-loaf-forced-layout-stall' && h.severity === 'error'), true)

  const neverMasked = selectMedianTimingAnalysis([passSample, detFail, passSample])
  assert.equal(neverMasked.hazards.some(h => h.ruleId === 'runtime-timer-fire-storm' && h.severity === 'error'), true)
})

test('applies +10% jitter buffer warning band (50-55ms forced layout, 200-220ms INP) and hard-fails above ceiling', () => {
  assert.equal(LOAF_FORCED_LAYOUT_WARN_MS, 50)
  assert.equal(LOAF_FORCED_LAYOUT_ERROR_MS, 55)
  assert.equal(LOAF_INP_WARN_MS, 200)
  assert.equal(LOAF_INP_ERROR_MS, 220)

  const atBaseline = analyzeScenarioTrace({
    scenario: 'sheet_open',
    totalDomNodes: 800,
    loafEntries: [{
      duration: 200,
      blockingDuration: 150,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/sheet.js', sourceFunctionName: 'open', duration: 150, forcedStyleAndLayoutDuration: 50 }],
    }],
  })
  assert.equal(atBaseline.hazards.length, 0)

  const inBuffer = analyzeScenarioTrace({
    scenario: 'sheet_open',
    totalDomNodes: 800,
    loafEntries: [{
      duration: 215,
      blockingDuration: 165,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/sheet.js', sourceFunctionName: 'open', duration: 170, forcedStyleAndLayoutDuration: 54.9 }],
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

  const atUpperEdge = analyzeScenarioTrace({
    scenario: 'sheet_open',
    totalDomNodes: 800,
    loafEntries: [{
      duration: 220,
      blockingDuration: 170,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/sheet.js', sourceFunctionName: 'open', duration: 180, forcedStyleAndLayoutDuration: 55 }],
    }],
  })
  assert.deepEqual(
    atUpperEdge.hazards.map(h => [h.ruleId, h.severity]),
    [
      ['runtime-loaf-forced-layout-stall', 'warning'],
      ['runtime-loaf-inp-breach', 'warning'],
    ],
  )

  const aboveBuffer = analyzeScenarioTrace({
    scenario: 'sheet_open',
    totalDomNodes: 800,
    loafEntries: [{
      duration: 220.1,
      blockingDuration: 170.1,
      scripts: [{ invoker: 'click', invokerType: 'event-listener', sourceURL: '/sheet.js', sourceFunctionName: 'open', duration: 180, forcedStyleAndLayoutDuration: 55.1 }],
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

test('catches cross-frame forced synchronous layout totals even when LoAF reports 0ms, with +10% jitter band and 3-sample median', () => {
  const makeReflowEvents = (count, durUs, fnName = 'computeThumb') =>
    Array.from({ length: count }, () => ({
      ph: 'X',
      name: 'UpdateLayoutTree',
      dur: durUs,
      args: {
        elementCount: 80,
        beginData: {
          stackTrace: [
            { functionName: fnName, url: 'http://localhost:3000/_next/static/chunks/scroll.js', lineNumber: 12, columnNumber: 4 },
          ],
        },
      },
    }))

  const traceOpts = { forcedLayoutTotalMaxMs: 42 }

  const clean = analyzeScenarioTrace({
    scenario: 'list_scroll',
    totalDomNodes: 1200,
    options: traceOpts,
    traceEvents: makeReflowEvents(4, 9000),
    loafEntries: [],
  })
  assert.equal(clean.metrics.forcedLayoutTotalMs, 36)
  assert.equal(clean.hazards.length, 0)

  const warnBand = analyzeScenarioTrace({
    scenario: 'list_scroll',
    totalDomNodes: 1200,
    options: traceOpts,
    traceEvents: makeReflowEvents(4, 11000),
    loafEntries: [],
  })
  assert.equal(warnBand.metrics.forcedLayoutTotalMs, 44)
  assert.deepEqual(warnBand.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-forced-layout-total-budget', 'warning'],
  ])
  assert.equal(isTimingOnlyFailure(warnBand), false)

  const errorBreach = analyzeScenarioTrace({
    scenario: 'list_scroll',
    totalDomNodes: 1200,
    options: traceOpts,
    traceEvents: makeReflowEvents(4, 15000),
    loafEntries: [],
  })
  assert.equal(errorBreach.metrics.forcedLayoutTotalMs, 60)
  assert.deepEqual(errorBreach.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-forced-layout-total-budget', 'error'],
  ])
  assert.equal(errorBreach.hazards[0].warnThresholdMs, 42)
  assert.equal(errorBreach.hazards[0].errorThresholdMs, 46)
  assert.match(errorBreach.hazards[0].topFrame, /computeThumb/)
  assert.equal(isTimingOnlyFailure(errorBreach), true)

  const suppressed = selectMedianTimingAnalysis([errorBreach, clean, clean])
  assert.equal(suppressed.hazards.length, 0)
  assert.equal(suppressed.confirmationSamples[0].forcedLayoutTotalMs, 60)

  const sustained = selectMedianTimingAnalysis([errorBreach, clean, errorBreach])
  assert.equal(
    sustained.hazards.some(h => h.ruleId === 'runtime-forced-layout-total-budget' && h.severity === 'error'),
    true,
  )

  const overridden = analyzeScenarioTrace({
    scenario: 'heavy_modal',
    totalDomNodes: 1200,
    options: { forcedLayoutTotalMaxMs: 42, forcedLayoutTotalBudgets: { heavy_modal: 80 } },
    traceEvents: makeReflowEvents(4, 15000),
  })
  assert.equal(overridden.hazards.length, 0)
})

test('supports custom per-scenario styleRecalcBlastBudgets alongside 25% localO1Scenarios', () => {
  const opts = {
    localO1Scenarios: ['popover_toggle'],
    styleRecalcBlastBudgets: {
      split_panel_toggle: { maxRatio: 0.5, minElements: 200 },
    },
  }

  const splitHealthy = analyzeScenarioTrace({
    scenario: 'split_panel_toggle',
    totalDomNodes: 1200,
    options: opts,
    traceEvents: [
      { ph: 'X', name: 'UpdateLayoutTree', dur: 4000, args: { elementCount: 420 } },
    ],
  })
  assert.equal(splitHealthy.hazards.length, 0)

  const splitBlast = analyzeScenarioTrace({
    scenario: 'split_panel_toggle',
    totalDomNodes: 1200,
    options: opts,
    traceEvents: [
      { ph: 'X', name: 'UpdateLayoutTree', dur: 12000, args: { elementCount: 1050 } },
    ],
  })
  assert.deepEqual(splitBlast.hazards.map(h => h.ruleId), ['runtime-style-recalc-blast-radius'])
  assert.equal(splitBlast.hazards[0].maxRatio, 0.5)

  const popoverBlast = analyzeScenarioTrace({
    scenario: 'popover_toggle',
    totalDomNodes: 1200,
    options: opts,
    traceEvents: [
      { ph: 'X', name: 'UpdateLayoutTree', dur: 5000, args: { elementCount: 360 } },
    ],
  })
  assert.deepEqual(popoverBlast.hazards.map(h => h.ruleId), ['runtime-style-recalc-blast-radius'])
  assert.equal(popoverBlast.hazards[0].maxRatio, 0.25)
})

test('enforces tighter switchLoafInpWarnMs / switchLoafInpErrorMs only on switchScenarios', () => {
  const opts = {
    switchScenarios: ['warm_room_switch'],
    switchLoafInpWarnMs: 136,
    switchLoafInpErrorMs: 150,
  }

  const switchWarn = analyzeScenarioTrace({
    scenario: 'warm_room_switch',
    totalDomNodes: 1000,
    options: opts,
    loafEntries: [{ duration: 145, blockingDuration: 95, scripts: [] }],
  })
  assert.deepEqual(switchWarn.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-loaf-inp-breach', 'warning'],
  ])
  assert.equal(switchWarn.hazards[0].errorThresholdMs, 150)

  const switchErr = analyzeScenarioTrace({
    scenario: 'warm_room_switch',
    totalDomNodes: 1000,
    options: opts,
    loafEntries: [{ duration: 182.9, blockingDuration: 132.9, scripts: [] }],
  })
  assert.deepEqual(switchErr.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-loaf-inp-breach', 'error'],
  ])
  assert.equal(isTimingOnlyFailure(switchErr), true)

  const nonSwitchOk = analyzeScenarioTrace({
    scenario: 'modal_open',
    totalDomNodes: 1000,
    options: opts,
    loafEntries: [{ duration: 182.9, blockingDuration: 132.9, scripts: [] }],
  })
  assert.equal(nonSwitchOk.hazards.length, 0)
})

test('evaluates runtime-forced-reflow-loop within a <=50ms burst window while preserving total forced-layout budget', () => {
  assert.equal(DEFAULT_FORCED_REFLOW_LOOP_WINDOW_MS, 50)
  const opts = {
    forcedReflowLoopScenarios: ['message_list_scroll'],
    forcedReflowLoopMinCount: 6,
    forcedLayoutTotalMaxMs: 42,
  }
  const makeScrollLayout = (tsUs, durUs = 400) => ({
    ph: 'X',
    name: 'Layout',
    ts: tsUs,
    dur: durUs,
    args: {
      beginData: {
        dirtyObjects: 40,
        totalObjects: 1200,
        stackTrace: [
          { functionName: 'measureRow', url: 'http://localhost:3000/_next/static/chunks/virt.js', lineNumber: 42, columnNumber: 8 },
        ],
      },
    },
  })

  const spacedScroll = analyzeScenarioTrace({
    scenario: 'message_list_scroll',
    totalDomNodes: 1300,
    options: opts,
    traceEvents: Array.from({ length: 16 }, (_, i) => makeScrollLayout(1_000_000 + i * 60_000, 400)),
  })
  assert.equal(spacedScroll.hazards.length, 0)
  assert.equal(spacedScroll.forcedReflowDiagnostics[0].count, 16)

  const burstLoop = analyzeScenarioTrace({
    scenario: 'message_list_scroll',
    totalDomNodes: 1300,
    options: opts,
    traceEvents: [
      makeScrollLayout(1_000_000, 400),
      ...Array.from({ length: 6 }, (_, i) => makeScrollLayout(2_000_000 + i * 4_000, 400)),
      makeScrollLayout(3_000_000, 400),
    ],
  })
  assert.deepEqual(burstLoop.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-forced-reflow-loop', 'error'],
  ])
  assert.equal(burstLoop.hazards[0].burstCount, 6)
  assert.equal(burstLoop.hazards[0].burstWindowMs, 50)
  assert.equal(burstLoop.hazards[0].count, 8)

  const spacedSlow = analyzeScenarioTrace({
    scenario: 'message_list_scroll',
    totalDomNodes: 1300,
    options: opts,
    traceEvents: Array.from({ length: 16 }, (_, i) => makeScrollLayout(1_000_000 + i * 60_000, 3_500)),
  })
  assert.deepEqual(spacedSlow.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-forced-layout-total-budget', 'error'],
  ])
})

test('formats enriched CLS shifted-node descriptors with ancestor slot/testid, trimmed class summary, rect delta, and bounded length', () => {
  const res = analyzeScenarioTrace({
    scenario: 'mobile_viewport_navigation',
    totalDomNodes: 900,
    layoutShifts: [
      {
        hadRecentInput: false,
        value: 0.06,
        sources: [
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
            ancestor: 'main[data-testid=extremely-long-ancestor-identifier-that-keeps-going-and-going-well-past-normal-limits]',
            classSummary: 'very-long-class-name-one.very-long-class-name-two.very-long-class-name-three',
            previousRect: { x: 0, y: 12, width: 390, height: 100 },
            currentRect: { x: 4, y: 52, width: 390, height: 100 },
          },
          'legacy-div[data-slot=legacy]',
        ],
      },
    ],
  })

  const clsHazard = res.hazards.find(h => h.ruleId === 'runtime-layout-shift')
  assert.ok(clsHazard)
  assert.equal(clsHazard.shiftedNodes[0], 'aside[data-testid=sidebar-pane] (0,0,240x800->0,48,240x800 dx=0 dy=48)')
  assert.equal(clsHazard.shiftedNodes[1], 'section[data-slot=scroll-area-viewport] > div.flex.flex-col.gap-2 (0,48,390x600->0,96,390x600 dx=0 dy=48)')
  assert.ok(clsHazard.shiftedNodes[2].length <= 180)
  assert.match(clsHazard.shiftedNodes[2], /\(0,12,390x100->4,52,390x100 dx=4 dy=40\)$/)
  assert.equal(clsHazard.shiftedNodes[3], 'legacy-div[data-slot=legacy]')
  assert.match(clsHazard.reason, /section\[data-slot=scroll-area-viewport\] > div\.flex\.flex\.col|section\[data-slot=scroll-area-viewport\] > div\.flex\.flex-col\.gap-2/)
})

test('supports per-scenario loafForcedLayoutBudgets and loafInpBudgets without weakening other scenarios', () => {
  const opts = {
    loafForcedLayoutBudgets: {
      mobile_viewport_navigation: { warnMs: 80, errorMs: 90 },
    },
    loafInpBudgets: {
      mobile_viewport_navigation: { warnMs: 430, errorMs: 470 },
    },
  }
  const sampleLoaf = [{
    duration: 393.5,
    blockingDuration: 342.6,
    scripts: [{
      invoker: '#document.onclick',
      invokerType: 'event-listener',
      sourceURL: '/_next/static/chunks/app.js',
      sourceFunctionName: 'clickHandler',
      duration: 280.4,
      forcedStyleAndLayoutDuration: 70.1,
    }],
  }]

  const mobileClean = analyzeScenarioTrace({
    scenario: 'mobile_viewport_navigation',
    totalDomNodes: 1400,
    options: opts,
    loafEntries: sampleLoaf,
  })
  assert.equal(mobileClean.hazards.length, 0)

  const mobileBreach = analyzeScenarioTrace({
    scenario: 'mobile_viewport_navigation',
    totalDomNodes: 1400,
    options: opts,
    loafEntries: [{
      duration: 480,
      blockingDuration: 420,
      scripts: [{
        invoker: '#document.onclick',
        invokerType: 'event-listener',
        sourceURL: '/_next/static/chunks/app.js',
        sourceFunctionName: 'clickHandler',
        duration: 400,
        forcedStyleAndLayoutDuration: 95,
      }],
    }],
  })
  assert.deepEqual(mobileBreach.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-loaf-forced-layout-stall', 'error'],
    ['runtime-loaf-inp-breach', 'error'],
  ])

  const desktopStillStrict = analyzeScenarioTrace({
    scenario: 'warm_channel_switch',
    totalDomNodes: 1400,
    options: opts,
    loafEntries: sampleLoaf,
  })
  assert.deepEqual(desktopStillStrict.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-loaf-forced-layout-stall', 'error'],
    ['runtime-loaf-inp-breach', 'error'],
  ])
})
