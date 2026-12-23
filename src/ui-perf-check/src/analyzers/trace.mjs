export const DEFAULT_FORCED_REFLOW_LOOP_MIN_COUNT = 6
export const DEFAULT_FORCED_REFLOW_LOOP_WINDOW_MS = 50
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
  'runtime-forced-layout-total-budget',
])

function toScenarioSet(input) {
  if (!input) return new Set()
  if (input instanceof Set) return input
  if (Array.isArray(input)) return new Set(input)
  return new Set()
}

function toScenarioMap(input) {
  if (!input) return new Map()
  if (input instanceof Map) return input
  if (Array.isArray(input)) return new Map(input)
  if (typeof input === 'object') return new Map(Object.entries(input))
  return new Map()
}

function toOptionalPositiveNumber(value) {
  if (value === null || value === undefined) return null
  const num = Number(value)
  return Number.isFinite(num) && num > 0 ? num : null
}

function resolveStyleRecalcBlastBudget(scenario, localO1Set, blastBudgetMap) {
  if (blastBudgetMap.has(scenario)) {
    const raw = blastBudgetMap.get(scenario)
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return { maxRatio: raw, minElements: 200 }
    }
    if (raw && typeof raw === 'object') {
      const maxRatio = toOptionalPositiveNumber(raw.maxRatio)
      if (maxRatio !== null) {
        const minElements = toOptionalPositiveNumber(raw.minElements) ?? 200
        return { maxRatio, minElements }
      }
    }
  }
  if (localO1Set.has(scenario)) {
    return { maxRatio: 0.25, minElements: 200 }
  }
  return null
}

function resolveForcedLayoutTotalBudget(scenario, defaultMaxMs, perScenarioMap) {
  const raw = perScenarioMap.has(scenario) ? perScenarioMap.get(scenario) : defaultMaxMs
  const warnMs = toOptionalPositiveNumber(raw)
  if (warnMs === null) return null
  return {
    warnMs,
    errorMs: Math.round(warnMs * (1 + TIMING_JITTER_BUFFER_RATIO)),
  }
}

function resolveWarnErrorBudget(raw) {
  if (typeof raw === 'number') {
    const warnMs = toOptionalPositiveNumber(raw)
    if (warnMs === null) return null
    return { warnMs, errorMs: Math.round(warnMs * (1 + TIMING_JITTER_BUFFER_RATIO)) }
  }
  if (raw && typeof raw === 'object') {
    const resolvedWarn = toOptionalPositiveNumber(raw.warnMs)
    const resolvedError = toOptionalPositiveNumber(raw.errorMs)
    if (resolvedWarn === null && resolvedError === null) return null
    const warnMs = resolvedWarn ?? Math.round(resolvedError / (1 + TIMING_JITTER_BUFFER_RATIO))
    const errorMs = resolvedError ?? Math.round(warnMs * (1 + TIMING_JITTER_BUFFER_RATIO))
    return { warnMs, errorMs }
  }
  return null
}

function resolveLoafForcedLayoutThresholds(scenario, perScenarioMap) {
  if (perScenarioMap.has(scenario)) {
    const custom = resolveWarnErrorBudget(perScenarioMap.get(scenario))
    if (custom) return { ...custom, isScenarioOverride: true }
  }
  return {
    warnMs: LOAF_FORCED_LAYOUT_WARN_MS,
    errorMs: LOAF_FORCED_LAYOUT_ERROR_MS,
    isScenarioOverride: false,
  }
}

function resolveLoafInpThresholds(scenario, switchSet, switchWarnMs, switchErrorMs, perScenarioMap) {
  if (perScenarioMap.has(scenario)) {
    const custom = resolveWarnErrorBudget(perScenarioMap.get(scenario))
    if (custom) return { ...custom, isSwitchOverride: false, isScenarioOverride: true }
  }
  if (!switchSet.has(scenario)) {
    return { warnMs: LOAF_INP_WARN_MS, errorMs: LOAF_INP_ERROR_MS, isSwitchOverride: false, isScenarioOverride: false }
  }
  const resolvedWarn = toOptionalPositiveNumber(switchWarnMs)
  const resolvedError = toOptionalPositiveNumber(switchErrorMs)
  if (resolvedWarn === null && resolvedError === null) {
    return { warnMs: LOAF_INP_WARN_MS, errorMs: LOAF_INP_ERROR_MS, isSwitchOverride: false, isScenarioOverride: false }
  }
  const warnMs = resolvedWarn ?? Math.round(resolvedError / (1 + TIMING_JITTER_BUFFER_RATIO))
  const errorMs = resolvedError ?? Math.round(warnMs * (1 + TIMING_JITTER_BUFFER_RATIO))
  return { warnMs, errorMs, isSwitchOverride: true, isScenarioOverride: false }
}

function round2(n) {
  return Math.round(n * 100) / 100
}

function maxForcedReflowBurstCount(timestampsUs, untimestampedCount, windowUs) {
  if (timestampsUs.length === 0) return untimestampedCount
  const sorted = [...timestampsUs].sort((a, b) => a - b)
  let best = 0
  let left = 0
  for (let right = 0; right < sorted.length; right += 1) {
    while (sorted[right] - sorted[left] > windowUs) left += 1
    const span = right - left + 1
    if (span > best) best = span
  }
  return best + untimestampedCount
}

export function isTimingOnlyFailure(analysis) {
  const errors = (analysis?.hazards ?? []).filter(h => h.severity === 'error')
  return errors.length > 0 && errors.every(h => TIMING_ONLY_HAZARD_RULES.has(h.ruleId))
}

function maxForcedLayoutOf(analysis) {
  const loafs = analysis?.loafs ?? []
  return loafs.length ? Math.max(...loafs.map(l => Number(l.totalForcedLayoutMs ?? 0))) : 0
}

export function selectMedianTimingIndex(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return -1
  if (samples.length === 1) return 0

  const detFailIdx = samples.findIndex(a =>
    (a?.hazards ?? []).some(h => h.severity === 'error' && !TIMING_ONLY_HAZARD_RULES.has(h.ruleId)),
  )
  if (detFailIdx >= 0) return detFailIdx

  const score = (a) => {
    const hasTimingErr = (a?.hazards ?? []).some(
      h => h.severity === 'error' && TIMING_ONLY_HAZARD_RULES.has(h.ruleId),
    ) ? 1 : 0
    return [
      hasTimingErr,
      Number(a?.metrics?.maxLoafMs ?? 0),
      maxForcedLayoutOf(a),
      Number(a?.metrics?.forcedLayoutTotalMs ?? 0),
    ]
  }
  const indices = samples.map((_, i) => i).sort((ia, ib) => {
    const sa = score(samples[ia])
    const sb = score(samples[ib])
    for (let i = 0; i < sa.length; i++) {
      if (sa[i] !== sb[i]) return sa[i] - sb[i]
    }
    return ia - ib
  })
  return indices[Math.floor(indices.length / 2)]
}

export function selectMedianTimingAnalysis(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null
  if (samples.length === 1) return samples[0]

  const chosen = samples[selectMedianTimingIndex(samples)]
  return {
    ...chosen,
    confirmationSamples: samples.map(s => ({
      maxLoafMs: round2(Number(s?.metrics?.maxLoafMs ?? 0)),
      maxForcedLayoutMs: round2(maxForcedLayoutOf(s)),
      forcedLayoutTotalMs: round2(Number(s?.metrics?.forcedLayoutTotalMs ?? 0)),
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

const MAX_SHIFTED_NODE_LENGTH = 180

function formatShiftedNode(source) {
  if (typeof source === 'string') {
    return source.length > MAX_SHIFTED_NODE_LENGTH
      ? `${source.slice(0, MAX_SHIFTED_NODE_LENGTH - 3)}...`
      : source
  }
  if (!source || typeof source !== 'object') return ''
  const base = source.node || '<detached>'
  const nodePart = source.classSummary ? `${base}.${source.classSummary}` : base
  const label = source.ancestor ? `${source.ancestor} > ${nodePart}` : nodePart
  const prev = source.previousRect
  const curr = source.currentRect
  let rectSuffix = ''
  if (prev && curr) {
    const [px, py, pw, ph, cx, cy, cw, ch] = [
      prev.x, prev.y, prev.width, prev.height, curr.x, curr.y, curr.width, curr.height,
    ].map(v => Math.round(v ?? 0))
    rectSuffix = ` (${px},${py},${pw}x${ph}->${cx},${cy},${cw}x${ch} dx=${cx - px} dy=${cy - py})`
  }
  const full = `${label}${rectSuffix}`
  if (full.length <= MAX_SHIFTED_NODE_LENGTH) return full
  if (rectSuffix && rectSuffix.length < MAX_SHIFTED_NODE_LENGTH) {
    const maxLabel = MAX_SHIFTED_NODE_LENGTH - rectSuffix.length
    const trimmed = maxLabel > 3 ? `${label.slice(0, maxLabel - 3)}...` : label.slice(0, maxLabel)
    return `${trimmed}${rectSuffix}`
  }
  return `${full.slice(0, MAX_SHIFTED_NODE_LENGTH - 3)}...`
}

export function analyzeScenarioTrace({
  scenario,
  traceEvents = [],
  totalDomNodes = 0,
  loafEntries = [],
  layoutShifts = [],
  localO1Scenarios = null,
  styleRecalcBlastBudgets = null,
  zeroFullLayoutScenarios = null,
  switchScenarios = null,
  forcedReflowLoopScenarios = null,
  forcedReflowLoopMinCount = null,
  forcedReflowLoopWindowMs = null,
  forcedLayoutTotalMaxMs = null,
  forcedLayoutTotalBudgets = null,
  loafForcedLayoutBudgets = null,
  loafInpBudgets = null,
  switchLoafInpWarnMs = null,
  switchLoafInpErrorMs = null,
  switchTimerFireStormMax = null,
  options = null,
}) {
  const localO1Set = toScenarioSet(localO1Scenarios ?? options?.localO1Scenarios)
  const styleBlastBudgetMap = toScenarioMap(styleRecalcBlastBudgets ?? options?.styleRecalcBlastBudgets)
  const styleBlastBudget = resolveStyleRecalcBlastBudget(scenario, localO1Set, styleBlastBudgetMap)
  const zeroFullLayoutSet = toScenarioSet(zeroFullLayoutScenarios ?? options?.zeroFullLayoutScenarios)
  const switchSet = toScenarioSet(switchScenarios ?? options?.switchScenarios)
  const reflowLoopSet = toScenarioSet(forcedReflowLoopScenarios ?? options?.forcedReflowLoopScenarios)
  const reflowLoopMinCount = Number(
    forcedReflowLoopMinCount ?? options?.forcedReflowLoopMinCount ?? DEFAULT_FORCED_REFLOW_LOOP_MIN_COUNT,
  )
  const reflowLoopWindowMs =
    toOptionalPositiveNumber(forcedReflowLoopWindowMs ?? options?.forcedReflowLoopWindowMs) ??
    DEFAULT_FORCED_REFLOW_LOOP_WINDOW_MS
  const reflowLoopWindowUs = reflowLoopWindowMs * 1000
  const forcedTotalBudget = resolveForcedLayoutTotalBudget(
    scenario,
    forcedLayoutTotalMaxMs ?? options?.forcedLayoutTotalMaxMs,
    toScenarioMap(forcedLayoutTotalBudgets ?? options?.forcedLayoutTotalBudgets),
  )
  const loafForcedLayoutThresholds = resolveLoafForcedLayoutThresholds(
    scenario,
    toScenarioMap(loafForcedLayoutBudgets ?? options?.loafForcedLayoutBudgets),
  )
  const inpThresholds = resolveLoafInpThresholds(
    scenario,
    switchSet,
    switchLoafInpWarnMs ?? options?.switchLoafInpWarnMs,
    switchLoafInpErrorMs ?? options?.switchLoafInpErrorMs,
    toScenarioMap(loafInpBudgets ?? options?.loafInpBudgets),
  )
  const timerFireStormMax = Number(
    switchTimerFireStormMax ?? options?.switchTimerFireStormMax ?? DEFAULT_SWITCH_TIMER_FIRE_STORM_MAX,
  )

  const forcedReflowGroups = new Map()
  const styleBlastEvents = []
  const layoutBlastEvents = []

  function recordForcedReflow({ eventName, stack, durMs, tsUs, elementCount, dirtyObjects, isLocalBlast }) {
    forcedLayoutTotalMs += durMs
    const top = formatStackFrame(stack[0])
    const key = `${eventName}::${top}`
    const hasTs = typeof tsUs === 'number' && Number.isFinite(tsUs)
    const existing = forcedReflowGroups.get(key)
    if (existing) {
      existing.count += 1
      existing.totalMs = round2(existing.totalMs + durMs)
      existing.maxMs = round2(Math.max(existing.maxMs, durMs))
      if (elementCount !== undefined) existing.maxElements = Math.max(existing.maxElements ?? 0, elementCount)
      if (dirtyObjects !== undefined) existing.maxDirtyObjects = Math.max(existing.maxDirtyObjects ?? 0, dirtyObjects)
      existing.isLocalBlast = existing.isLocalBlast || isLocalBlast
      if (hasTs) existing.timestampsUs.push(tsUs)
      else existing.untimestampedCount += 1
      return
    }
    forcedReflowGroups.set(key, {
      eventName,
      topFrame: top,
      stack: stack.slice(0, 4).map(formatStackFrame),
      count: 1,
      totalMs: round2(durMs),
      maxMs: round2(durMs),
      ...(elementCount !== undefined ? { maxElements: elementCount } : {}),
      ...(dirtyObjects !== undefined ? { maxDirtyObjects: dirtyObjects } : {}),
      isLocalBlast,
      timestampsUs: hasTs ? [tsUs] : [],
      untimestampedCount: hasTs ? 0 : 1,
    })
  }

  let recalcCount = 0
  let recalcTotalMs = 0
  let recalcMaxElements = 0
  let layoutCount = 0
  let layoutTotalMs = 0
  let layoutMaxDirtyObjects = 0
  let layoutMaxTotalObjects = 0
  let forcedLayoutTotalMs = 0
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
        const isLocalBlast =
          styleBlastBudget !== null &&
          totalDomNodes > 0 &&
          elementCount >= styleBlastBudget.minElements &&
          elementCount / totalDomNodes >= styleBlastBudget.maxRatio
        recordForcedReflow({ eventName: 'UpdateLayoutTree', stack, durMs, tsUs: ev.ts, elementCount, isLocalBlast })
      }

      if (
        styleBlastBudget !== null &&
        totalDomNodes > 0 &&
        elementCount >= styleBlastBudget.minElements &&
        elementCount / totalDomNodes >= styleBlastBudget.maxRatio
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
        const isLocalBlast =
          zeroFullLayoutSet.has(scenario) &&
          totalObjects > 0 &&
          dirtyObjects >= 100 &&
          dirtyObjects / totalObjects >= 0.25
        recordForcedReflow({ eventName: 'Layout', stack, durMs, tsUs: ev.ts, dirtyObjects, isLocalBlast })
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
        reason: `JavaScript forced full-tree synchronous ${group.eventName} ${group.count}x (max ${group.maxElements ?? group.maxDirtyObjects} nodes, max ${group.maxMs}ms, total ${group.totalMs}ms) during "${scenario}" from ${group.topFrame}.`,
      })
    } else if (reflowLoopSet.has(scenario)) {
      const burstCount = maxForcedReflowBurstCount(
        group.timestampsUs,
        group.untimestampedCount,
        reflowLoopWindowUs,
      )
      if (burstCount >= reflowLoopMinCount) {
        hazards.push({
          ruleId: 'runtime-forced-reflow-loop',
          category: 'forced-reflow',
          severity: 'error',
          scenario,
          eventName: group.eventName,
          count: group.count,
          burstCount,
          burstWindowMs: reflowLoopWindowMs,
          totalMs: group.totalMs,
          maxMs: group.maxMs,
          maxElements: group.maxElements ?? null,
          maxDirtyObjects: group.maxDirtyObjects ?? null,
          topFrame: group.topFrame,
          stack: group.stack,
          reason: `JavaScript forced synchronous ${group.eventName} ${burstCount}x within <=${reflowLoopWindowMs}ms (${group.count}x total, max ${group.maxMs}ms, total ${group.totalMs}ms) during "${scenario}" from ${group.topFrame} — per-row/per-frame layout thrashing.`,
        })
      }
    }
  }

  const roundedForcedLayoutTotalMs = round2(forcedLayoutTotalMs)
  if (forcedTotalBudget !== null && roundedForcedLayoutTotalMs > forcedTotalBudget.warnMs) {
    const severity = roundedForcedLayoutTotalMs > forcedTotalBudget.errorMs ? 'error' : 'warning'
    const topDiag = forcedReflowDiagnostics[0] ?? null
    hazards.push({
      ruleId: 'runtime-forced-layout-total-budget',
      category: 'forced-reflow',
      severity,
      scenario,
      forcedLayoutTotalMs: roundedForcedLayoutTotalMs,
      warnThresholdMs: forcedTotalBudget.warnMs,
      errorThresholdMs: forcedTotalBudget.errorMs,
      forcedReflowSites: forcedReflowGroups.size,
      topFrame: topDiag?.topFrame ?? null,
      stack: topDiag?.stack ?? [],
      reason:
        severity === 'error'
          ? `Scenario "${scenario}" spent ${roundedForcedLayoutTotalMs}ms total across ${forcedReflowGroups.size} forced synchronous layout site(s) (> ${forcedTotalBudget.errorMs}ms error ceiling; ${forcedTotalBudget.warnMs}ms budget + 10% jitter buffer${topDiag ? `; top: ${topDiag.eventName} ${topDiag.count}x ${topDiag.totalMs}ms @ ${topDiag.topFrame}` : ''}).`
          : `Scenario "${scenario}" spent ${roundedForcedLayoutTotalMs}ms total across ${forcedReflowGroups.size} forced synchronous layout site(s) (in ${forcedTotalBudget.warnMs}–${forcedTotalBudget.errorMs}ms +10% jitter buffer band${topDiag ? `; top: ${topDiag.eventName} ${topDiag.count}x ${topDiag.totalMs}ms @ ${topDiag.topFrame}` : ''}).`,
    })
  }

  if (styleBlastEvents.length > 0) {
    const worst = styleBlastEvents.reduce((a, b) => (b.elementCount > a.elementCount ? b : a))
    const maxRatioPct = Math.round((styleBlastBudget?.maxRatio ?? 0.25) * 100)
    hazards.push({
      ruleId: 'runtime-style-recalc-blast-radius',
      category: 'cssom-invalidation',
      severity: 'error',
      scenario,
      occurrences: styleBlastEvents.length,
      worstElementCount: worst.elementCount,
      totalDomNodes: worst.totalDomNodes,
      ratio: worst.ratio,
      maxRatio: styleBlastBudget?.maxRatio ?? 0.25,
      forcedBy: worst.forcedBy,
      reason: `Interaction "${scenario}" invalidated styles on ${worst.elementCount}/${worst.totalDomNodes} DOM nodes (${Math.round(worst.ratio * 100)}%, budget: < ${maxRatioPct}%) — excessive style recalc blast radius.`,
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

    if (totalForcedLayoutMs > loafForcedLayoutThresholds.warnMs) {
      const severity = totalForcedLayoutMs > loafForcedLayoutThresholds.errorMs ? 'error' : 'warning'
      const forcedBaselineLabel = loafForcedLayoutThresholds.isScenarioOverride
        ? `${loafForcedLayoutThresholds.warnMs}ms scenario forced-layout baseline`
        : `${LOAF_FORCED_LAYOUT_WARN_MS}ms W3C Long Task baseline`
      hazards.push({
        ruleId: 'runtime-loaf-forced-layout-stall',
        category: 'forced-reflow',
        severity,
        scenario,
        frameDurationMs: duration,
        forcedStyleAndLayoutMs: totalForcedLayoutMs,
        warnThresholdMs: loafForcedLayoutThresholds.warnMs,
        errorThresholdMs: loafForcedLayoutThresholds.errorMs,
        topScript,
        reason:
          severity === 'error'
            ? `Long Animation Frame (${duration}ms) spent ${totalForcedLayoutMs}ms (> ${loafForcedLayoutThresholds.errorMs}ms error ceiling; ${forcedBaselineLabel} + 10% jitter buffer) in forced style+layout during "${scenario}" (${topScript ? `${topScript.sourceFunctionName} @ ${topScript.sourceURL}` : 'unknown script'}).`
            : `Long Animation Frame (${duration}ms) spent ${totalForcedLayoutMs}ms (in ${loafForcedLayoutThresholds.warnMs}–${loafForcedLayoutThresholds.errorMs}ms +10% jitter buffer band above ${forcedBaselineLabel}) in forced style+layout during "${scenario}" (${topScript ? `${topScript.sourceFunctionName} @ ${topScript.sourceURL}` : 'unknown script'}).`,
      })
    }

    if (duration > inpThresholds.warnMs) {
      const severity = duration > inpThresholds.errorMs ? 'error' : 'warning'
      const baselineLabel = inpThresholds.isScenarioOverride
        ? `${inpThresholds.warnMs}ms scenario INP baseline`
        : inpThresholds.isSwitchOverride
          ? `${inpThresholds.warnMs}ms warm-switch INP baseline`
          : `${LOAF_INP_WARN_MS}ms Google Web Vitals INP baseline`
      hazards.push({
        ruleId: 'runtime-loaf-inp-breach',
        category: 'main-thread-blocking',
        severity,
        scenario,
        frameDurationMs: duration,
        blockingDurationMs: blockingDuration,
        forcedStyleAndLayoutMs: totalForcedLayoutMs,
        warnThresholdMs: inpThresholds.warnMs,
        errorThresholdMs: inpThresholds.errorMs,
        topScript,
        reason:
          severity === 'error'
            ? `Animation frame took ${duration}ms (> ${inpThresholds.errorMs}ms error ceiling; ${baselineLabel} + 10% jitter buffer) during "${scenario}" (${topScript ? `${topScript.invoker} -> ${topScript.sourceFunctionName} @ ${topScript.sourceURL}` : 'unattributed'}).`
            : `Animation frame took ${duration}ms (in ${inpThresholds.warnMs}–${inpThresholds.errorMs}ms +10% jitter buffer band above ${baselineLabel}) during "${scenario}" (${topScript ? `${topScript.invoker} -> ${topScript.sourceFunctionName} @ ${topScript.sourceURL}` : 'unattributed'}).`,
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
      ...new Set(
        unexpectedShifts.flatMap(s =>
          Array.isArray(s.sources) ? s.sources.map(formatShiftedNode).filter(Boolean) : [],
        ),
      ),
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
      forcedLayoutTotalMs: roundedForcedLayoutTotalMs,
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
