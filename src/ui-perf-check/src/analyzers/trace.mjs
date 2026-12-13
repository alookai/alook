export const DEFAULT_FORCED_REFLOW_LOOP_MIN_COUNT = 6
export const DEFAULT_SWITCH_TIMER_FIRE_STORM_MAX = 100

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

function toScenarioSet(input) {
  if (!input) return new Set()
  if (input instanceof Set) return input
  if (Array.isArray(input)) return new Set(input)
  return new Set()
}

function round2(n) {
  return Math.round(n * 100) / 100
}

export function isTimingOnlyFailure(analysis) {
  const errors = (analysis?.hazards ?? []).filter(h => h.severity === 'error')
  return errors.length > 0 && errors.every(h => TIMING_ONLY_HAZARD_RULES.has(h.ruleId))
}

function maxForcedLayoutOf(analysis) {
  const loafs = analysis?.loafs ?? []
  return loafs.length ? Math.max(...loafs.map(l => Number(l.totalForcedLayoutMs ?? 0))) : 0
}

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

function isHarnessStack(stack) {
  if (!Array.isArray(stack) || stack.length === 0) return false
  const top = stack[0]
  const url = top?.url || ''
  const fn = top?.functionName || ''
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

export function analyzeScenarioTrace({
  scenario,
  traceEvents = [],
  totalDomNodes = 0,
  loafEntries = [],
  layoutShifts = [],
  localO1Scenarios = null,
  zeroFullLayoutScenarios = null,
  switchScenarios = null,
  forcedReflowLoopScenarios = null,
  forcedReflowLoopMinCount = null,
  switchTimerFireStormMax = null,
  options = null,
}) {
  const localO1Set = toScenarioSet(localO1Scenarios ?? options?.localO1Scenarios)
  const zeroFullLayoutSet = toScenarioSet(zeroFullLayoutScenarios ?? options?.zeroFullLayoutScenarios)
  const switchSet = toScenarioSet(switchScenarios ?? options?.switchScenarios)
  const reflowLoopSet = toScenarioSet(forcedReflowLoopScenarios ?? options?.forcedReflowLoopScenarios)
  const reflowLoopMinCount = Number(
    forcedReflowLoopMinCount ?? options?.forcedReflowLoopMinCount ?? DEFAULT_FORCED_REFLOW_LOOP_MIN_COUNT,
  )
  const timerFireStormMax = Number(
    switchTimerFireStormMax ?? options?.switchTimerFireStormMax ?? DEFAULT_SWITCH_TIMER_FIRE_STORM_MAX,
  )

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
          localO1Set.has(scenario) &&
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
        localO1Set.has(scenario) &&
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
          zeroFullLayoutSet.has(scenario) &&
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
        zeroFullLayoutSet.has(scenario) &&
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
    } else if (reflowLoopSet.has(scenario) && group.count >= reflowLoopMinCount) {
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

  if (switchSet.has(scenario) && timerFireCount > timerFireStormMax) {
    hazards.push({
      ruleId: 'runtime-timer-fire-storm',
      category: 'main-thread-blocking',
      severity: 'error',
      scenario,
      timerFireCount,
      threshold: timerFireStormMax,
      reason: `Warm switch "${scenario}" fired ${timerFireCount} JS timers (> ${timerFireStormMax} across the 2-switch window) — excessive setTimeout scheduling storm.`,
    })
  }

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
