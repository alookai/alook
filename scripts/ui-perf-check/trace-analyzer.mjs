/**
 * Pure, deterministic analyzer for Chrome CDP `devtools.timeline` traces,
 * Long Animation Frame (LoAF) entries, LayoutShift entries, asymptotic O(1)/O(N)
 * scaling probes, repeated-cycle leak probes, and resize geometry stability.
 *
 * Zero machine-fitted magic thresholds: every hazard maps to an engine-level
 * complexity law (O(1) vs O(N)), browser rendering pipeline violation (forced
 * synchronous layout), or universal standard (0px geometry bounce, Google Web
 * Vitals 16.67ms frame / 200ms INP boundary).
 */

export const LOCAL_O1_SCENARIOS = new Set([
  'message_hover_sweep',
  'composer_typing',
  'message_click',
  'sidebar_drag_resize',
])

export const ZERO_FULL_LAYOUT_SCENARIOS = new Set([
  'message_hover_sweep',
  'composer_typing',
])

export const SWITCH_SCENARIOS = new Set([
  'warm_channel_switch',
  'warm_server_switch',
  'warm_dm_switch',
])

export const FORCED_REFLOW_LOOP_SCENARIOS = new Set([
  ...SWITCH_SCENARIOS,
])

export const FORCED_REFLOW_LOOP_MIN_COUNT = 6
export const SWITCH_TIMER_FIRE_STORM_MAX = 100

// Pure wall-clock LoAF/forced-layout budgets carry a +10% shared-runner jitter
// buffer band: values between the W3C / Web Vitals baseline and +10% emit a
// visible `warning` (preventing creeping regressions from going unnoticed
// without failing unrelated PRs), while values above +10% hard-fail as `error`.
export const TIMING_JITTER_BUFFER_RATIO = 0.1
export const LOAF_FORCED_LAYOUT_WARN_MS = 50
export const LOAF_FORCED_LAYOUT_ERROR_MS = Math.round(
  LOAF_FORCED_LAYOUT_WARN_MS * (1 + TIMING_JITTER_BUFFER_RATIO),
)
export const LOAF_INP_WARN_MS = 200
export const LOAF_INP_ERROR_MS = Math.round(
  LOAF_INP_WARN_MS * (1 + TIMING_JITTER_BUFFER_RATIO),
)

export const TIMING_ONLY_HAZARD_RULES = new Set([
  'runtime-loaf-inp-breach',
  'runtime-loaf-forced-layout-stall',
])

export function isTimingOnlyFailure(analysis) {
  const errors = (analysis?.hazards ?? []).filter(h => h.severity === 'error')
  return errors.length > 0 && errors.every(h => TIMING_ONLY_HAZARD_RULES.has(h.ruleId))
}

function maxForcedLayoutOf(analysis) {
  const loafs = analysis?.loafs ?? []
  return loafs.length ? Math.max(...loafs.map(l => Number(l.totalForcedLayoutMs ?? 0))) : 0
}

/**
 * Confirm-on-timing-breach median selector (3 samples).
 * - Never masks deterministic (non-timing) errors on any attempt.
 * - For pure wall-clock LoAF/forced-layout timing breaches, selects the median
 *   sample ordered by (hasTimingError, maxLoafMs, maxForcedLayoutMs):
 *   1/3 transient runner spikes pass; >= 2/3 sustained breaches still hard-fail.
 */
export function selectMedianTimingAnalysis(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null
  if (samples.length === 1) return samples[0]

  const detFail = samples.find(a =>
    (a?.hazards ?? []).some(h => h.severity === 'error' && !TIMING_ONLY_HAZARD_RULES.has(h.ruleId)),
  )
  const score = (a) => {
    const hasTimingErr = (a?.hazards ?? []).some(
      h => h.severity === 'error' && TIMING_ONLY_HAZARD_RULES.has(h.ruleId),
    ) ? 1 : 0
    return [
      hasTimingErr,
      Number(a?.metrics?.maxLoafMs ?? 0),
      maxForcedLayoutOf(a),
    ]
  }
  const sorted = [...samples].sort((a, b) => {
    const sa = score(a)
    const sb = score(b)
    for (let i = 0; i < sa.length; i++) {
      if (sa[i] !== sb[i]) return sa[i] - sb[i]
    }
    return 0
  })
  const chosen = detFail ?? sorted[Math.floor(sorted.length / 2)]
  return {
    ...chosen,
    confirmationSamples: samples.map(s => ({
      maxLoafMs: round2(Number(s?.metrics?.maxLoafMs ?? 0)),
      maxForcedLayoutMs: round2(maxForcedLayoutOf(s)),
      errorCount: (s?.hazards ?? []).filter(h => h.severity === 'error').length,
    })),
  }
}

function round2(n) {
  return Math.round(n * 100) / 100
}

function isHarnessStack(stack) {
  if (!Array.isArray(stack) || stack.length === 0) return false
  const top = stack[0]
  const url = top?.url || ''
  const fn = top?.functionName || ''
  // Playwright injected script / evaluate harness frames have empty URL and internal names
  if (!url && /^(?:expectHitTarget|computeBox|computeElementStyleVisibilityVisible|isElementVisible|check|eval|listener|raf)$/.test(fn)) {
    return true
  }
  return stack.every(f => !f?.url)
}

function formatStackFrame(frame) {
  if (!frame) return '<unknown>'
  const fn = frame.functionName || '<anonymous>'
  const rawUrl = frame.url || '<inline>'
  const shortUrl = rawUrl.replace(/^https?:\/\/[^/]+/, '')
  const line = typeof frame.lineNumber === 'number' ? frame.lineNumber + 1 : '?'
  const col = typeof frame.columnNumber === 'number' ? frame.columnNumber + 1 : '?'
  return `${fn} @ ${shortUrl}:${line}:${col}`
}

/**
 * Analyze raw Chrome trace events captured during one interactive scenario window.
 */
export function analyzeScenarioTrace({
  scenario,
  traceEvents = [],
  totalDomNodes = 0,
  loafEntries = [],
  layoutShifts = [],
}) {
  const forcedReflowGroups = new Map()
  const styleBlastEvents = []
  const layoutBlastEvents = []

  let recalcCount = 0
  let recalcTotalMs = 0
  let recalcMaxElements = 0
  let layoutCount = 0
  let layoutTotalMs = 0
  let layoutMaxDirtyObjects = 0
  let layoutMaxTotalObjects = 0
  let timerFireCount = 0

  for (const ev of traceEvents) {
    if (!ev) continue
    if ((ev.ph === 'X' || ev.ph === 'B') && ev.name === 'TimerFire') {
      timerFireCount += 1
      continue
    }
    if (ev.ph !== 'X') continue
    const durMs = typeof ev.dur === 'number' ? ev.dur / 1000 : 0

    if (ev.name === 'UpdateLayoutTree') {
      const elementCount = Number(ev.args?.elementCount ?? 0)
      const stack = Array.isArray(ev.args?.beginData?.stackTrace) ? ev.args.beginData.stackTrace : []
      recalcCount += 1
      recalcTotalMs += durMs
      if (elementCount > recalcMaxElements) recalcMaxElements = elementCount

      if (stack.length > 0 && !isHarnessStack(stack) && (durMs >= 1.0 || elementCount >= 20)) {
        const top = formatStackFrame(stack[0])
        const key = `UpdateLayoutTree::${top}`
        const isLocalBlast =
          LOCAL_O1_SCENARIOS.has(scenario) &&
          totalDomNodes > 0 &&
          elementCount >= 200 &&
          elementCount / totalDomNodes >= 0.25
        const existing = forcedReflowGroups.get(key)
        if (existing) {
          existing.count += 1
          existing.totalMs = round2(existing.totalMs + durMs)
          existing.maxMs = round2(Math.max(existing.maxMs, durMs))
          existing.maxElements = Math.max(existing.maxElements, elementCount)
          existing.isLocalBlast = existing.isLocalBlast || isLocalBlast
        } else {
          forcedReflowGroups.set(key, {
            eventName: 'UpdateLayoutTree',
            topFrame: top,
            stack: stack.slice(0, 4).map(formatStackFrame),
            count: 1,
            totalMs: round2(durMs),
            maxMs: round2(durMs),
            maxElements: elementCount,
            isLocalBlast,
          })
        }
      }

      if (
        LOCAL_O1_SCENARIOS.has(scenario) &&
        totalDomNodes > 0 &&
        elementCount >= 200 &&
        elementCount / totalDomNodes >= 0.25
      ) {
        styleBlastEvents.push({
          elementCount,
          totalDomNodes,
          ratio: round2(elementCount / totalDomNodes),
          durationMs: round2(durMs),
          forcedBy: stack.length > 0 ? formatStackFrame(stack[0]) : null,
        })
      }
    } else if (ev.name === 'Layout') {
      const dirtyObjects = Number(ev.args?.beginData?.dirtyObjects ?? 0)
      const totalObjects = Number(ev.args?.beginData?.totalObjects ?? 0)
      const stack = Array.isArray(ev.args?.beginData?.stackTrace) ? ev.args.beginData.stackTrace : []
      layoutCount += 1
      layoutTotalMs += durMs
      if (dirtyObjects > layoutMaxDirtyObjects) layoutMaxDirtyObjects = dirtyObjects
      if (totalObjects > layoutMaxTotalObjects) layoutMaxTotalObjects = totalObjects

      if (stack.length > 0 && !isHarnessStack(stack) && (durMs >= 1.0 || dirtyObjects >= 10)) {
        const top = formatStackFrame(stack[0])
        const key = `Layout::${top}`
        const isLocalBlast =
          ZERO_FULL_LAYOUT_SCENARIOS.has(scenario) &&
          totalObjects > 0 &&
          dirtyObjects >= 100 &&
          dirtyObjects / totalObjects >= 0.25
        const existing = forcedReflowGroups.get(key)
        if (existing) {
          existing.count += 1
          existing.totalMs = round2(existing.totalMs + durMs)
          existing.maxMs = round2(Math.max(existing.maxMs, durMs))
          existing.maxDirtyObjects = Math.max(existing.maxDirtyObjects ?? 0, dirtyObjects)
          existing.isLocalBlast = existing.isLocalBlast || isLocalBlast
        } else {
          forcedReflowGroups.set(key, {
            eventName: 'Layout',
            topFrame: top,
            stack: stack.slice(0, 4).map(formatStackFrame),
            count: 1,
            totalMs: round2(durMs),
            maxMs: round2(durMs),
            maxDirtyObjects: dirtyObjects,
            isLocalBlast,
          })
        }
      }

      if (
        ZERO_FULL_LAYOUT_SCENARIOS.has(scenario) &&
        totalObjects > 0 &&
        dirtyObjects >= 100 &&
        dirtyObjects / totalObjects >= 0.25
      ) {
        layoutBlastEvents.push({
          dirtyObjects,
          totalObjects,
          ratio: round2(dirtyObjects / totalObjects),
          durationMs: round2(durMs),
          forcedBy: stack.length > 0 ? formatStackFrame(stack[0]) : null,
        })
      }
    }
  }

  const hazards = []

  // 1. Forced Synchronous Layout / Forced Style Recalc
  // Hardware-independent blocking invariant: a JS stack forces full-tree style recalc
  // (>= 25% DOM & >= 200 els) or full-tree layout (>= 25% objects & >= 100 objs)
  // during a local O(1) interaction. All other forced reflow sites are preserved as
  // structured telemetry in `forcedReflowDiagnostics`.
  const forcedReflowDiagnostics = [...forcedReflowGroups.values()]
    .sort((a, b) => b.totalMs - a.totalMs)
    .map(g => ({
      scenario,
      eventName: g.eventName,
      count: g.count,
      totalMs: g.totalMs,
      maxMs: g.maxMs,
      maxElements: g.maxElements ?? null,
      maxDirtyObjects: g.maxDirtyObjects ?? null,
      topFrame: g.topFrame,
      stack: g.stack,
    }))

  for (const group of forcedReflowGroups.values()) {
    if (group.isLocalBlast) {
      hazards.push({
        ruleId: 'runtime-forced-synchronous-layout',
        category: 'forced-reflow',
        severity: 'error',
        scenario,
        eventName: group.eventName,
        count: group.count,
        totalMs: group.totalMs,
        maxMs: group.maxMs,
        maxElements: group.maxElements ?? null,
        maxDirtyObjects: group.maxDirtyObjects ?? null,
        topFrame: group.topFrame,
        stack: group.stack,
        reason: `JavaScript forced full-tree synchronous ${group.eventName} ${group.count}x (max ${group.maxElements ?? group.maxDirtyObjects} nodes, max ${group.maxMs}ms, total ${group.totalMs}ms) during O(1) interaction "${scenario}" from ${group.topFrame}.`,
      })
    } else if (FORCED_REFLOW_LOOP_SCENARIOS.has(scenario) && group.count >= FORCED_REFLOW_LOOP_MIN_COUNT) {
      hazards.push({
        ruleId: 'runtime-forced-reflow-loop',
        category: 'forced-reflow',
        severity: 'error',
        scenario,
        eventName: group.eventName,
        count: group.count,
        totalMs: group.totalMs,
        maxMs: group.maxMs,
        maxElements: group.maxElements ?? null,
        maxDirtyObjects: group.maxDirtyObjects ?? null,
        topFrame: group.topFrame,
        stack: group.stack,
        reason: `JavaScript forced synchronous ${group.eventName} ${group.count}x in a loop (max ${group.maxMs}ms, total ${group.totalMs}ms) during "${scenario}" from ${group.topFrame} — per-row/per-frame layout thrashing.`,
      })
    }
  }

  // 2. O(1) Local Interaction Style Recalc Blast Radius (UI Full Table Scan)
  if (styleBlastEvents.length > 0) {
    const worst = styleBlastEvents.reduce((a, b) => (b.elementCount > a.elementCount ? b : a))
    hazards.push({
      ruleId: 'runtime-style-recalc-blast-radius',
      category: 'cssom-invalidation',
      severity: 'error',
      scenario,
      occurrences: styleBlastEvents.length,
      worstElementCount: worst.elementCount,
      totalDomNodes: worst.totalDomNodes,
      ratio: worst.ratio,
      forcedBy: worst.forcedBy,
      reason: `Local O(1) interaction "${scenario}" invalidated styles on ${worst.elementCount}/${worst.totalDomNodes} DOM nodes (${Math.round(worst.ratio * 100)}%) — full-document style recalc storm.`,
    })
  }

  // 3. O(1) Local Interaction Layout Blast Radius
  if (layoutBlastEvents.length > 0) {
    const worst = layoutBlastEvents.reduce((a, b) => (b.dirtyObjects > a.dirtyObjects ? b : a))
    hazards.push({
      ruleId: 'runtime-layout-blast-radius',
      category: 'layout-thrashing',
      severity: 'error',
      scenario,
      occurrences: layoutBlastEvents.length,
      worstDirtyObjects: worst.dirtyObjects,
      totalObjects: worst.totalObjects,
      ratio: worst.ratio,
      forcedBy: worst.forcedBy,
      reason: `Local O(1) interaction "${scenario}" dirtied ${worst.dirtyObjects}/${worst.totalObjects} layout objects (${Math.round(worst.ratio * 100)}%) — full-tree reflow on hover/typing.`,
    })
  }

  // 4. Long Animation Frame (LoAF) Attribution
  const attributedLoafs = []
  for (const entry of loafEntries) {
    const duration = round2(Number(entry.duration ?? 0))
    const blockingDuration = round2(Number(entry.blockingDuration ?? 0))
    const scripts = Array.isArray(entry.scripts)
      ? entry.scripts.map(s => ({
          invoker: s.invoker || '<unknown>',
          invokerType: s.invokerType || '<unknown>',
          sourceURL: (s.sourceURL || '<inline>').replace(/^https?:\/\/[^/]+/, ''),
          sourceFunctionName: s.sourceFunctionName || '<anonymous>',
          duration: round2(Number(s.duration ?? 0)),
          forcedStyleAndLayoutDuration: round2(Number(s.forcedStyleAndLayoutDuration ?? 0)),
        }))
      : []
    const totalForcedLayoutMs = round2(
      scripts.reduce((sum, s) => sum + s.forcedStyleAndLayoutDuration, 0),
    )
    const topScript = scripts.length
      ? scripts.reduce((a, b) => (b.duration > a.duration ? b : a))
      : null

    attributedLoafs.push({
      duration,
      blockingDuration,
      totalForcedLayoutMs,
      topScript,
      scripts: scripts.slice(0, 5),
    })

    if (totalForcedLayoutMs > LOAF_FORCED_LAYOUT_WARN_MS) {
      const severity = totalForcedLayoutMs > LOAF_FORCED_LAYOUT_ERROR_MS ? 'error' : 'warning'
      hazards.push({
        ruleId: 'runtime-loaf-forced-layout-stall',
        category: 'forced-reflow',
        severity,
        scenario,
        frameDurationMs: duration,
        forcedStyleAndLayoutMs: totalForcedLayoutMs,
        warnThresholdMs: LOAF_FORCED_LAYOUT_WARN_MS,
        errorThresholdMs: LOAF_FORCED_LAYOUT_ERROR_MS,
        topScript,
        reason:
          severity === 'error'
            ? `Long Animation Frame (${duration}ms) spent ${totalForcedLayoutMs}ms (> ${LOAF_FORCED_LAYOUT_ERROR_MS}ms error ceiling; ${LOAF_FORCED_LAYOUT_WARN_MS}ms W3C Long Task baseline + 10% jitter buffer) in forced style+layout during "${scenario}" (${topScript ? `${topScript.sourceFunctionName} @ ${topScript.sourceURL}` : 'unknown script'}).`
            : `Long Animation Frame (${duration}ms) spent ${totalForcedLayoutMs}ms (in ${LOAF_FORCED_LAYOUT_WARN_MS}–${LOAF_FORCED_LAYOUT_ERROR_MS}ms +10% jitter buffer band above W3C Long Task baseline) in forced style+layout during "${scenario}" (${topScript ? `${topScript.sourceFunctionName} @ ${topScript.sourceURL}` : 'unknown script'}).`,
      })
    }

    if (duration > LOAF_INP_WARN_MS) {
      const severity = duration > LOAF_INP_ERROR_MS ? 'error' : 'warning'
      hazards.push({
        ruleId: 'runtime-loaf-inp-breach',
        category: 'main-thread-blocking',
        severity,
        scenario,
        frameDurationMs: duration,
        blockingDurationMs: blockingDuration,
        forcedStyleAndLayoutMs: totalForcedLayoutMs,
        warnThresholdMs: LOAF_INP_WARN_MS,
        errorThresholdMs: LOAF_INP_ERROR_MS,
        topScript,
        reason:
          severity === 'error'
            ? `Animation frame took ${duration}ms (> ${LOAF_INP_ERROR_MS}ms error ceiling; ${LOAF_INP_WARN_MS}ms Google Web Vitals INP baseline + 10% jitter buffer) during "${scenario}" (${topScript ? `${topScript.invoker} -> ${topScript.sourceFunctionName} @ ${topScript.sourceURL}` : 'unattributed'}).`
            : `Animation frame took ${duration}ms (in ${LOAF_INP_WARN_MS}–${LOAF_INP_ERROR_MS}ms +10% jitter buffer band above Google Web Vitals INP baseline) during "${scenario}" (${topScript ? `${topScript.invoker} -> ${topScript.sourceFunctionName} @ ${topScript.sourceURL}` : 'unattributed'}).`,
      })
    }
  }

  // 4b. Main-thread timer storm during warm switches (e.g. setTimeout(0) bursts)
  if (SWITCH_SCENARIOS.has(scenario) && timerFireCount > SWITCH_TIMER_FIRE_STORM_MAX) {
    hazards.push({
      ruleId: 'runtime-timer-fire-storm',
      category: 'main-thread-blocking',
      severity: 'error',
      scenario,
      timerFireCount,
      threshold: SWITCH_TIMER_FIRE_STORM_MAX,
      reason: `Warm switch "${scenario}" fired ${timerFireCount} JS timers (> ${SWITCH_TIMER_FIRE_STORM_MAX} across the 2-switch window) — excessive setTimeout scheduling storm.`,
    })
  }

  // 5. Unexpected Layout Shifts (CLS)
  const unexpectedShifts = layoutShifts.filter(s => !s.hadRecentInput && Number(s.value ?? 0) > 0)
  const clsScore = round2(unexpectedShifts.reduce((sum, s) => sum + Number(s.value ?? 0), 0))
  if (clsScore > 0.01) {
    const shiftedNodes = [
      ...new Set(unexpectedShifts.flatMap(s => (Array.isArray(s.sources) ? s.sources : []))),
    ].slice(0, 6)
    hazards.push({
      ruleId: 'runtime-layout-shift',
      category: 'layout-stability',
      severity: 'error',
      scenario,
      clsScore,
      shiftCount: unexpectedShifts.length,
      shiftedNodes,
      reason: `Unexpected layout shift (CLS=${clsScore} across ${unexpectedShifts.length} shifts) during "${scenario}" on nodes: ${shiftedNodes.join(', ') || '<unknown>'}.`,
    })
  }

  return {
    scenario,
    metrics: {
      totalDomNodes,
      recalcCount,
      recalcTotalMs: round2(recalcTotalMs),
      recalcMaxElements,
      layoutCount,
      layoutTotalMs: round2(layoutTotalMs),
      layoutMaxDirtyObjects,
      layoutMaxTotalObjects,
      forcedReflowSites: forcedReflowGroups.size,
      timerFireCount,
      loafCount: attributedLoafs.length,
      maxLoafMs: attributedLoafs.length ? Math.max(...attributedLoafs.map(l => l.duration)) : 0,
      clsScore,
    },
    loafs: attributedLoafs,
    forcedReflowDiagnostics,
    hazards,
  }
}

/**
 * Algorithmic O(1) vs O(N) list DOM scaling analysis.
 * Virtualized lists have ΔDOM / Δitems ≈ 0 regardless of total message count.
 */
export function analyzeListScaling({
  surface,
  smallItems,
  smallDomNodes,
  smallMountedRows = null,
  largeItems,
  largeDomNodes,
  largeMountedRows = null,
}) {
  const deltaItems = largeItems - smallItems
  const deltaDom = largeDomNodes - smallDomNodes
  const nodesPerExtraItem = deltaItems > 0 ? round2(deltaDom / deltaItems) : 0
  const deltaMountedRows =
    smallMountedRows !== null && largeMountedRows !== null
      ? largeMountedRows - smallMountedRows
      : null
  const rowsPerExtraItem =
    deltaMountedRows !== null && deltaItems > 0 ? round2(deltaMountedRows / deltaItems) : null
  const hazards = []

  const rowRatioUnbounded = rowsPerExtraItem !== null && rowsPerExtraItem > 0.5
  const domRatioUnbounded = rowsPerExtraItem === null && nodesPerExtraItem > 3.0

  if (deltaItems >= 20 && (rowRatioUnbounded || domRatioUnbounded || nodesPerExtraItem > 10.0)) {
    hazards.push({
      ruleId: 'runtime-unbounded-list-scaling',
      category: 'dom-complexity',
      severity: 'error',
      surface,
      smallItems,
      smallDomNodes,
      smallMountedRows,
      largeItems,
      largeDomNodes,
      largeMountedRows,
      nodesPerExtraItem,
      rowsPerExtraItem,
      reason: `Surface "${surface}" scales linearly O(N): +${deltaDom} DOM nodes (${nodesPerExtraItem} nodes/item)${deltaMountedRows !== null ? ` and +${deltaMountedRows} mounted rows (${rowsPerExtraItem} rows/item)` : ''} for +${deltaItems} extra items.`,
    })
  }

  return {
    surface,
    smallItems,
    smallDomNodes,
    smallMountedRows,
    largeItems,
    largeDomNodes,
    largeMountedRows,
    deltaItems,
    deltaDom,
    nodesPerExtraItem,
    rowsPerExtraItem,
    complexity: hazards.length > 0 ? 'O(N) unbounded' : 'O(1) bounded',
    hazards,
  }
}

/**
 * Repeated navigation cycle resource/listener leak check.
 * Flags strictly monotonic unbounded growth across K >= 4 identical cycles.
 */
export function analyzeNavigationLeak({ cycleName, samples }) {
  // samples: Array<{ cycle: number, nodes: number, listeners: number }>
  const hazards = []
  if (!Array.isArray(samples) || samples.length < 4) {
    return { cycleName, samples: samples ?? [], nodeDelta: 0, listenerDelta: 0, hazards }
  }

  const first = samples[0]
  const last = samples[samples.length - 1]
  const nodeDelta = last.nodes - first.nodes
  const listenerDelta = last.listeners - first.listeners

  let nodesStrictlyIncreasing = true
  let listenersStrictlyIncreasing = true
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].nodes <= samples[i - 1].nodes) nodesStrictlyIncreasing = false
    if (samples[i].listeners <= samples[i - 1].listeners) listenersStrictlyIncreasing = false
  }

  if (nodesStrictlyIncreasing && nodeDelta >= 40) {
    hazards.push({
      ruleId: 'runtime-navigation-dom-leak',
      category: 'memory-leak',
      severity: 'error',
      cycleName,
      cycles: samples.length,
      startNodes: first.nodes,
      endNodes: last.nodes,
      nodeDelta,
      reason: `Repeated "${cycleName}" cycles (${samples.length}x) leaked DOM nodes monotonically on every cycle (${first.nodes} -> ${last.nodes}, +${nodeDelta} nodes).`,
    })
  }

  if (listenersStrictlyIncreasing && listenerDelta >= 15) {
    hazards.push({
      ruleId: 'runtime-navigation-listener-leak',
      category: 'memory-leak',
      severity: 'error',
      cycleName,
      cycles: samples.length,
      startListeners: first.listeners,
      endListeners: last.listeners,
      listenerDelta,
      reason: `Repeated "${cycleName}" cycles (${samples.length}x) leaked JS event listeners monotonically on every cycle (${first.listeners} -> ${last.listeners}, +${listenerDelta} listeners).`,
    })
  }

  return { cycleName, samples, nodeDelta, listenerDelta, hazards }
}

/**
 * Resize geometry stability invariant (0px bounce & 0px shell top drift).
 */
export function analyzeResizeGeometry({ sidebarBounceMaxPx = 0, shellTopDriftPx = 0, userBarDesyncMaxPx = 0 }) {
  const hazards = []
  if (sidebarBounceMaxPx > 1) {
    hazards.push({
      ruleId: 'runtime-resize-sidebar-bounce',
      category: 'layout-stability',
      severity: 'error',
      sidebarBounceMaxPx: round2(sidebarBounceMaxPx),
      reason: `Window width resize caused ${round2(sidebarBounceMaxPx)}px sidebar width bounce (invariant: ≤ 1px).`,
    })
  }
  if (shellTopDriftPx > 1) {
    hazards.push({
      ruleId: 'runtime-resize-shell-drift',
      category: 'layout-stability',
      severity: 'error',
      shellTopDriftPx: round2(shellTopDriftPx),
      reason: `Window width resize caused ${round2(shellTopDriftPx)}px shell top drift (invariant: ≤ 1px).`,
    })
  }
  if (userBarDesyncMaxPx > 1) {
    hazards.push({
      ruleId: 'runtime-resize-userbar-desync',
      category: 'layout-stability',
      severity: 'error',
      userBarDesyncMaxPx: round2(userBarDesyncMaxPx),
      reason: `Window width resize caused ${round2(userBarDesyncMaxPx)}px UserBar/sidebar right-edge drift (invariant: ≤ 1px).`,
    })
  }
  return {
    sidebarBounceMaxPx: round2(sidebarBounceMaxPx),
    shellTopDriftPx: round2(shellTopDriftPx),
    userBarDesyncMaxPx: round2(userBarDesyncMaxPx),
    hazards,
  }
}

/**
 * Interactive sidebar drag geometry & post-drag channel-switch UserBar alignment invariant.
 * Proves off-center handle hit-zone drags actually unlock & move the sidebar and UserBar
 * stays locked within <= 1px during drag AND after subsequent channel-switch re-renders.
 */
export function analyzeSidebarDragGeometry({
  edgeDragDeltaPx = 0,
  returnDragDeltaPx = 0,
  expectedMinDeltaPx = 20,
  userBarDesyncMaxPx = 0,
  postSwitchUserBarDesyncPx = 0,
}) {
  const hazards = []
  const absEdge = Math.abs(edgeDragDeltaPx)
  const absReturn = Math.abs(returnDragDeltaPx)
  if (absEdge < expectedMinDeltaPx || absReturn < expectedMinDeltaPx) {
    hazards.push({
      ruleId: 'runtime-sidebar-drag-stuck',
      category: 'interaction-responsiveness',
      severity: 'error',
      edgeDragDeltaPx: round2(edgeDragDeltaPx),
      returnDragDeltaPx: round2(returnDragDeltaPx),
      expectedMinDeltaPx,
      reason: `Off-center sidebar handle drag failed to resize sidebar (forward Δ=${round2(edgeDragDeltaPx)}px, return Δ=${round2(returnDragDeltaPx)}px; expected ≥ ${expectedMinDeltaPx}px) — handle hit-zone locked.`,
    })
  }
  const worstDesync = Math.max(userBarDesyncMaxPx, postSwitchUserBarDesyncPx)
  if (worstDesync > 1) {
    hazards.push({
      ruleId: 'runtime-sidebar-drag-userbar-desync',
      category: 'layout-stability',
      severity: 'error',
      userBarDesyncMaxPx: round2(userBarDesyncMaxPx),
      postSwitchUserBarDesyncPx: round2(postSwitchUserBarDesyncPx),
      reason: `Sidebar drag / post-drag channel switch caused ${round2(worstDesync)}px UserBar/sidebar right-edge drift (mid-drag=${round2(userBarDesyncMaxPx)}px, post-switch=${round2(postSwitchUserBarDesyncPx)}px; invariant: ≤ 1px).`,
    })
  }
  return {
    edgeDragDeltaPx: round2(edgeDragDeltaPx),
    returnDragDeltaPx: round2(returnDragDeltaPx),
    userBarDesyncMaxPx: round2(userBarDesyncMaxPx),
    postSwitchUserBarDesyncPx: round2(postSwitchUserBarDesyncPx),
    hazards,
  }
}

// Calibrated to the live authenticated `/c` boot baseline (~10-15% headroom):
//   61 chunks, 5,528.3 KiB decoded (1,703.8 KiB transferred), max single chunk 990.8 KiB decoded.
export const COMMUNITY_BOOT_JS_BUDGET = {
  maxJsChunkCount: 70,
  maxJsDecodedBytes: 6050 * 1024,
  maxSingleJsChunkDecodedBytes: 1100 * 1024,
}

/**
 * Inspect live `/_next/static/chunks/*.js` resources fetched on authenticated `/c`
 * initial boot to prevent eager vendor leaks or shell chunk bloat.
 */
export function analyzeCommunityBootBundle({
  route = '/c',
  chunks = [],
  budget = COMMUNITY_BOOT_JS_BUDGET,
}) {
  const unique = new Map()
  for (const c of chunks) {
    if (!c || !c.name) continue
    if (!unique.has(c.name)) {
      unique.set(c.name, {
        name: c.name,
        decodedBytes: Math.max(0, Number(c.decodedBytes ?? 0)),
        transferBytes: Math.max(0, Number(c.transferBytes ?? 0)),
      })
    }
  }
  const items = [...unique.values()]
  const totalDecodedBytes = items.reduce((sum, item) => sum + item.decodedBytes, 0)
  const totalTransferBytes = items.reduce((sum, item) => sum + item.transferBytes, 0)
  const topChunks = [...items].sort((a, b) => b.decodedBytes - a.decodedBytes).slice(0, 10)
  const largestChunk = topChunks[0] ?? null

  const hazards = []
  if (items.length > budget.maxJsChunkCount) {
    hazards.push({
      ruleId: 'runtime-community-initial-js-budget',
      category: 'bundle-budget',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" boot loaded ${items.length} JS chunks (budget: ≤ ${budget.maxJsChunkCount}).`,
    })
  }
  if (totalDecodedBytes > budget.maxJsDecodedBytes) {
    hazards.push({
      ruleId: 'runtime-community-initial-js-budget',
      category: 'bundle-budget',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" boot decoded JS size ${(totalDecodedBytes / 1024).toFixed(1)} KiB exceeds ${(budget.maxJsDecodedBytes / 1024).toFixed(1)} KiB budget.`,
    })
  }
  if (largestChunk && largestChunk.decodedBytes > budget.maxSingleJsChunkDecodedBytes) {
    hazards.push({
      ruleId: 'runtime-community-initial-js-budget',
      category: 'bundle-budget',
      severity: 'error',
      route,
      reason: `Largest authenticated "${route}" boot JS chunk "${largestChunk.name}" is ${(largestChunk.decodedBytes / 1024).toFixed(1)} KiB decoded (budget: ≤ ${(budget.maxSingleJsChunkDecodedBytes / 1024).toFixed(1)} KiB).`,
    })
  }

  return {
    route,
    chunkCount: items.length,
    totalDecodedBytes,
    totalTransferBytes,
    largestChunk,
    topChunks,
    budget,
    hazards,
  }
}

// Calibrated to the live authenticated `/c/channels/*` cold-boot baseline:
//   19 /api/community/* JSON requests, 0 duplicates, 0 eager /friends/* calls.
export const COMMUNITY_BOOT_API_BUDGET = {
  maxApiRequests: 21,
  maxDuplicateRequestCount: 1,
  forbiddenBootApiPatterns: [
    {
      pattern: /^\/api\/community\/friends\/(?:accepted|blocked|pending)$/,
      label: 'eager /api/community/friends/* fetch on server channel boot',
    },
    {
      pattern: /^\/api\/work\//,
      label: 'eager /api/work/* fetch on server channel boot',
    },
  ],
}

/**
 * Inspect live `/api/community/*` JSON requests fired during authenticated
 * `/c/channels/*` cold boot to prevent unnecessary API fan-out, duplicate
 * identical requests, and non-channel eager fetches.
 */
export function analyzeCommunityBootApis({
  route = '/c/channels/*',
  requests = [],
  budget = COMMUNITY_BOOT_API_BUDGET,
}) {
  const normalized = []
  const byKey = new Map()
  for (const r of requests) {
    if (!r || !r.pathname) continue
    const method = String(r.method ?? 'GET').toUpperCase()
    const pathname = String(r.pathname)
    const search = String(r.search ?? '')
    const key = `${method} ${pathname}${search}`
    normalized.push({ method, pathname, search, key })
    byKey.set(key, (byKey.get(key) ?? 0) + 1)
  }

  const duplicates = [...byKey.entries()]
    .filter(([, count]) => count > budget.maxDuplicateRequestCount)
    .map(([key, count]) => ({ key, count }))

  const forbidden = []
  const patterns = budget.forbiddenBootApiPatterns ?? []
  for (const req of normalized) {
    for (const rule of patterns) {
      if (rule.pattern.test(req.pathname)) {
        forbidden.push({ key: req.key, label: rule.label })
      }
    }
  }

  const hazards = []
  if (normalized.length > budget.maxApiRequests) {
    hazards.push({
      ruleId: 'runtime-community-boot-api-budget',
      category: 'network-fanout',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" cold boot fired ${normalized.length} /api/community/* requests (budget: ≤ ${budget.maxApiRequests}).`,
    })
  }
  for (const dup of duplicates) {
    hazards.push({
      ruleId: 'runtime-community-boot-api-duplicate',
      category: 'network-fanout',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" cold boot fired "${dup.key}" ${dup.count} times (budget: ≤ ${budget.maxDuplicateRequestCount}).`,
    })
  }
  for (const hit of forbidden) {
    hazards.push({
      ruleId: 'runtime-community-boot-api-forbidden',
      category: 'network-fanout',
      severity: 'error',
      route,
      reason: `Authenticated "${route}" cold boot fired forbidden request "${hit.key}" (${hit.label}).`,
    })
  }

  return {
    route,
    totalRequests: normalized.length,
    uniqueRequests: byKey.size,
    requestCounts: [...byKey.entries()].map(([key, count]) => ({ key, count })),
    duplicates,
    forbidden,
    budget: {
      maxApiRequests: budget.maxApiRequests,
      maxDuplicateRequestCount: budget.maxDuplicateRequestCount,
      forbiddenCount: patterns.length,
    },
    hazards,
  }
}

/**
 * Inspect live CSSOM @container rules loaded on `/c` to detect leaked unrelated-route
 * container queries (e.g., eager video/media/landing stylesheets imported into `/c`).
 */
export function analyzeLiveCssom({ route, rootHasRules = [], leakedContainerRules = [] }) {
  const hazards = []
  for (const selector of rootHasRules) {
    hazards.push({
      ruleId: 'runtime-cssom-root-has',
      category: 'cssom-invalidation',
      severity: 'error',
      route,
      selector,
      reason: `Live compiled CSSOM on "${route}" contains root-anchored :has() selector: ${selector}`,
    })
  }
  for (const rule of leakedContainerRules) {
    hazards.push({
      ruleId: 'runtime-cssom-leaked-container-query',
      category: 'cssom-bloat',
      severity: 'error',
      route,
      containerName: rule.name,
      condition: rule.condition,
      reason: `Live compiled CSSOM on "${route}" loads unrelated @container rule (${rule.condition}) whose container "${rule.name}" does not exist on this route.`,
    })
  }
  return { route, rootHasCount: rootHasRules.length, leakedContainerCount: leakedContainerRules.length, hazards }
}

export const DOCS_SHEET_BUDGET = {
  maxOpenToPaintMs: 500,
  maxCoverRequests: 0,
  maxIframeCount: 0,
  maxTiptapReadChunks: 0,
  maxMicromarkReadChunks: 0,
}

/**
 * Enforce Alook Docs (`type: "docs"`) 50KB open-path performance & Read-mode
 * isolation invariants:
 *   - 50KB cold/warm click -> Reader paint must stay <= 500ms
 *   - 0 `/cover` requests (Docs cards render excerpt, never cover PNGs)
 *   - 0 `<iframe>` mounts in Read mode (pure React AST rendering)
 *   - 0 Tiptap (`ProseMirror`) chunks downloaded in Read mode
 *   - 0 `micromark` / `remark-parse` parser chunks downloaded in Read mode
 */
export function analyzeDocsSheetProbe({
  docBytes = 0,
  openToPaintMs = 0,
  sheetMountMs = 0,
  readerDomMs = 0,
  coverRequests = [],
  iframeCount = 0,
  tiptapReadChunks = [],
  micromarkReadChunks = [],
  budget = DOCS_SHEET_BUDGET,
}) {
  const hazards = []
  if (openToPaintMs > budget.maxOpenToPaintMs) {
    hazards.push({
      ruleId: 'runtime-docs-open-budget',
      category: 'docs-latency',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Opening ${Math.round(docBytes / 1024)}KB Doc took ${round2(openToPaintMs)}ms to paint (budget: ≤ ${budget.maxOpenToPaintMs}ms; sheet=${round2(sheetMountMs)}ms, dom=${round2(readerDomMs)}ms).`,
    })
  }
  if (coverRequests.length > budget.maxCoverRequests) {
    hazards.push({
      ruleId: 'runtime-docs-cover-fetch',
      category: 'docs-isolation',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Docs card/sheet fired ${coverRequests.length} /cover request(s) (${coverRequests[0]}), expected ${budget.maxCoverRequests}.`,
    })
  }
  if (iframeCount > budget.maxIframeCount) {
    hazards.push({
      ruleId: 'runtime-docs-read-iframe',
      category: 'docs-isolation',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Docs Read mode mounted ${iframeCount} iframe(s), expected ${budget.maxIframeCount}.`,
    })
  }
  if (tiptapReadChunks.length > budget.maxTiptapReadChunks) {
    hazards.push({
      ruleId: 'runtime-docs-read-tiptap-leak',
      category: 'docs-isolation',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Docs Read mode eagerly loaded ${tiptapReadChunks.length} Tiptap/ProseMirror chunk(s) (${tiptapReadChunks[0]}), expected ${budget.maxTiptapReadChunks}.`,
    })
  }
  if (micromarkReadChunks.length > budget.maxMicromarkReadChunks) {
    hazards.push({
      ruleId: 'runtime-docs-read-micromark-leak',
      category: 'docs-isolation',
      severity: 'error',
      surface: 'docs_sheet',
      reason: `Docs Read mode loaded ${micromarkReadChunks.length} browser-side micromark/remark parser chunk(s) (${micromarkReadChunks[0]}), expected ${budget.maxMicromarkReadChunks}.`,
    })
  }

  return {
    surface: 'docs_sheet',
    docBytes,
    openToPaintMs: round2(openToPaintMs),
    sheetMountMs: round2(sheetMountMs),
    readerDomMs: round2(readerDomMs),
    coverRequestCount: coverRequests.length,
    iframeCount,
    tiptapReadChunkCount: tiptapReadChunks.length,
    micromarkReadChunkCount: micromarkReadChunks.length,
    budget,
    hazards,
  }
}
