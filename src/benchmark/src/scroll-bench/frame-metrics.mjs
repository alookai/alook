import { distribution } from '../telemetry/stats.mjs'
import { finiteNumbers, round2 } from '../route-bench/attribution-sanitize.mjs'

export const DEFAULT_FRAME_BUDGET_MS = 16.67
export const MIN_CALIBRATED_FRAME_BUDGET_MS = 8
export const MAX_CALIBRATED_FRAME_BUDGET_MS = 34

export function summarizeDistributionWithP99(values) {
  const clean = finiteNumbers(values)
  const dist = distribution(clean)
  const sorted = clean.slice().sort((a, b) => a - b)
  const p99 = sorted.length > 0
    ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.99) - 1))]
    : null
  const mean = clean.length > 0
    ? round2(clean.reduce((sum, v) => sum + v, 0) / clean.length)
    : null
  return {
    n: dist.n,
    min: dist.min !== null ? round2(dist.min) : null,
    p50: dist.p50 !== null ? round2(dist.p50) : null,
    p95: dist.p95 !== null ? round2(dist.p95) : null,
    p99: p99 !== null ? round2(p99) : null,
    max: dist.max !== null ? round2(dist.max) : null,
    mean,
  }
}

export function calibrateFrameBudgetMs(idleIntervalsMs) {
  const clean = finiteNumbers(idleIntervalsMs).filter(v => v > 1 && v < 250)
  if (clean.length < 3) {
    return {
      nominalFrameBudgetMs: DEFAULT_FRAME_BUDGET_MS,
      observedMedianMs: null,
      sampleCount: clean.length,
      clamped: false,
      fallback: true,
    }
  }
  const sorted = clean.slice().sort((a, b) => a - b)
  const median = sorted[Math.floor((sorted.length - 1) / 2)]
  const clampedVal = Math.max(MIN_CALIBRATED_FRAME_BUDGET_MS, Math.min(MAX_CALIBRATED_FRAME_BUDGET_MS, median))
  return {
    nominalFrameBudgetMs: round2(clampedVal),
    observedMedianMs: round2(median),
    sampleCount: clean.length,
    clamped: clampedVal !== median,
    fallback: false,
  }
}

export function summarizeFrameIntervals(frameTimestampsMs, nominalFrameBudgetMs = DEFAULT_FRAME_BUDGET_MS) {
  const budget = typeof nominalFrameBudgetMs === 'number' && Number.isFinite(nominalFrameBudgetMs) && nominalFrameBudgetMs > 0
    ? nominalFrameBudgetMs
    : DEFAULT_FRAME_BUDGET_MS
  const timestamps = finiteNumbers(frameTimestampsMs)
  const intervals = []
  for (let i = 1; i < timestamps.length; i++) {
    const dt = timestamps[i] - timestamps[i - 1]
    if (Number.isFinite(dt) && dt >= 0) intervals.push(dt)
  }

  let jankFramesOver25ms = 0
  let jankFramesOver33ms = 0
  let jankFramesOver50ms = 0
  let estimatedDroppedFrames = 0
  for (const dt of intervals) {
    if (dt > 25) jankFramesOver25ms += 1
    if (dt > 33.33) jankFramesOver33ms += 1
    if (dt >= 50) jankFramesOver50ms += 1
    const missed = Math.max(0, Math.round(dt / budget) - 1)
    estimatedDroppedFrames += missed
  }

  const recordedFrames = intervals.length
  const totalExpectedFrames = recordedFrames + estimatedDroppedFrames
  const droppedFrameRatio = totalExpectedFrames > 0
    ? round2(estimatedDroppedFrames / totalExpectedFrames)
    : 0

  return {
    recordedFrames,
    nominalFrameBudgetMs: round2(budget),
    frameIntervalMs: summarizeDistributionWithP99(intervals),
    jankFramesOver25ms,
    jankFramesOver33ms,
    jankFramesOver50ms,
    estimatedDroppedFrames,
    droppedFrameRatio,
  }
}

export function normalizeCdpPerfMetrics(metricsList, domNodes = null) {
  const map = new Map(Array.isArray(metricsList) ? metricsList.map(item => [item.name, Number(item.value)]) : [])
  const getNum = (key) => {
    const val = map.get(key)
    return typeof val === 'number' && Number.isFinite(val) ? val : null
  }
  const heapBytes = getNum('JSHeapUsedSize')
  return {
    cdpTimestampSec: getNum('Timestamp'),
    layoutCount: getNum('LayoutCount') !== null ? Math.round(getNum('LayoutCount')) : null,
    layoutDurationSec: getNum('LayoutDuration'),
    recalcStyleCount: getNum('RecalcStyleCount') !== null ? Math.round(getNum('RecalcStyleCount')) : null,
    recalcStyleDurationSec: getNum('RecalcStyleDuration'),
    scriptDurationSec: getNum('ScriptDuration'),
    taskDurationSec: getNum('TaskDuration'),
    taskOtherDurationSec: getNum('TaskOtherDuration'),
    jsHeapUsedMb: heapBytes !== null ? round2(heapBytes / (1024 * 1024)) : null,
    cdpNodes: getNum('Nodes') !== null ? Math.round(getNum('Nodes')) : null,
    jsEventListeners: getNum('JSEventListeners') !== null ? Math.round(getNum('JSEventListeners')) : null,
    domNodes: typeof domNodes === 'number' && Number.isFinite(domNodes) ? Math.round(domNodes) : null,
  }
}

function diffMs(beforeSec, afterSec) {
  if (typeof beforeSec !== 'number' || typeof afterSec !== 'number') return null
  if (!Number.isFinite(beforeSec) || !Number.isFinite(afterSec)) return null
  return round2(Math.max(0, (afterSec - beforeSec) * 1000))
}

function diffInt(before, after) {
  if (typeof before !== 'number' || typeof after !== 'number') return null
  if (!Number.isFinite(before) || !Number.isFinite(after)) return null
  return Math.round(after - before)
}

export function computeCdpMetricsDelta(before, after) {
  if (!before || !after) {
    return {
      layoutCountDelta: null,
      layoutDurationMsDelta: null,
      recalcStyleCountDelta: null,
      recalcStyleDurationMsDelta: null,
      scriptDurationMsDelta: null,
      taskDurationMsDelta: null,
      taskOtherDurationMsDelta: null,
      jsHeapDeltaMb: null,
      cdpNodesDelta: null,
      jsEventListenersDelta: null,
      domNodesDelta: null,
    }
  }
  return {
    layoutCountDelta: diffInt(before.layoutCount, after.layoutCount),
    layoutDurationMsDelta: diffMs(before.layoutDurationSec, after.layoutDurationSec),
    recalcStyleCountDelta: diffInt(before.recalcStyleCount, after.recalcStyleCount),
    recalcStyleDurationMsDelta: diffMs(before.recalcStyleDurationSec, after.recalcStyleDurationSec),
    scriptDurationMsDelta: diffMs(before.scriptDurationSec, after.scriptDurationSec),
    taskDurationMsDelta: diffMs(before.taskDurationSec, after.taskDurationSec),
    taskOtherDurationMsDelta: diffMs(before.taskOtherDurationSec, after.taskOtherDurationSec),
    jsHeapDeltaMb: (typeof before.jsHeapUsedMb === 'number' && typeof after.jsHeapUsedMb === 'number')
      ? round2(after.jsHeapUsedMb - before.jsHeapUsedMb)
      : null,
    cdpNodesDelta: diffInt(before.cdpNodes, after.cdpNodes),
    jsEventListenersDelta: diffInt(before.jsEventListeners, after.jsEventListeners),
    domNodesDelta: diffInt(before.domNodes, after.domNodes),
  }
}

export function buildCounterbalancedSchedule(pairs) {
  const count = Math.max(1, Number.isInteger(pairs) ? pairs : 1)
  return Array.from({ length: count }, (_, pairIndex) => ({
    pairIndex,
    order: pairIndex % 2 === 0 ? ['control', 'arrivals'] : ['arrivals', 'control'],
  }))
}

export function computeEffectiveWheelSteps({
  requestedSteps,
  fixedStartTop,
  minSafeScrollTop,
  stepPx,
  minEffectiveSteps = 15,
}) {
  if (!Number.isFinite(fixedStartTop) || !Number.isFinite(minSafeScrollTop) || !Number.isFinite(stepPx) || stepPx <= 0) {
    throw new Error('Invalid scroll bounds for effective wheel step calculation')
  }
  const availablePx = Math.max(0, fixedStartTop - minSafeScrollTop)
  const maxSafeSteps = Math.floor(availablePx / stepPx)
  const effectiveSteps = Math.min(requestedSteps, maxSafeSteps)
  if (effectiveSteps < minEffectiveSteps) {
    throw new Error(
      `Insufficient bounded scroll height: fixedStartTop=${Math.round(fixedStartTop)}px, ` +
      `minSafeScrollTop=${Math.round(minSafeScrollTop)}px -> maxSafeSteps=${maxSafeSteps} (< required ${minEffectiveSteps})`,
    )
  }
  return effectiveSteps
}
