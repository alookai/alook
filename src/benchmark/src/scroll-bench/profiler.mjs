import {
  round2,
  sanitizeAttributionText,
  sanitizeUrl,
} from '../route-bench/attribution-sanitize.mjs'
import { SCROLL_BENCH_DEFAULTS, SCROLL_BENCH_LEGS } from './constants.mjs'

export const SCROLL_TRACE_CATEGORIES = Object.freeze([
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'disabled-by-default-devtools.timeline.stack',
  'blink.user_timing',
  'cc',
  'benchmark',
])

export const CPU_BUCKET_NAMES = Object.freeze([
  'list-virtualizer-react-ws',
  'number-flow-animation',
  'browser-paint-compositing',
  'unclassified-minified',
])

const META_EXCLUDED_FUNCTIONS = new Set(['(root)', '(idle)'])

const NUMBER_FLOW_FRAME_RE = /number-?flow|numberticker|scrollcontrol|composeraccessoryrail|animationsstart|animationsfinish|element\.animate/i
const LIST_REACT_WS_FRAME_RE = /tanstack|virtual|messagelist|conversation-?scroll|use-?messages|handlemessagecreate|appendcontiguoustail|projectcommunity|streamdown|shiki|react-dom|scheduler|performwork|commitmutation|flushpassive|useselector|reconcile|websocket/i
const BROWSER_NATIVE_FRAME_RE = /^\(program\)$|^\(garbage collector\)$|resizeobserver|intersectionobserver|mutationobserver|getboundingclientrect|offsetwidth|offsetheight|scrolltop|recalc|layout|paint|composite/i

function withTimeout(promise, timeoutMs, label) {
  const limit = Math.max(100, Number(timeoutMs) || 10000)
  let timer = null
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${limit}ms`))
    }, limit)
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

function normalizeCallFrame(callFrame) {
  const rawName = typeof callFrame?.functionName === 'string' && callFrame.functionName.trim()
    ? callFrame.functionName.trim()
    : '(anonymous)'
  const functionName = sanitizeAttributionText(rawName, { maxLength: 120, fallback: '(anonymous)' })
  const url = sanitizeUrl(callFrame?.url ?? '', { maxLength: 180 })
  const lineNumber = Number.isInteger(callFrame?.lineNumber) && callFrame.lineNumber >= 0
    ? callFrame.lineNumber
    : null
  const columnNumber = Number.isInteger(callFrame?.columnNumber) && callFrame.columnNumber >= 0
    ? callFrame.columnNumber
    : null
  const location = url
    ? `${url}${lineNumber !== null ? `:${lineNumber + 1}` : ''}${columnNumber !== null ? `:${columnNumber + 1}` : ''}`
    : ''
  const key = `${functionName}|${url}|${lineNumber ?? ''}|${columnNumber ?? ''}`
  return { key, functionName, url, lineNumber, columnNumber, location }
}

export function classifyFrameBucket(frame) {
  const fn = frame?.functionName ?? ''
  const url = frame?.url ?? ''
  const combined = `${fn} ${url}`
  if (NUMBER_FLOW_FRAME_RE.test(combined)) return 'number-flow-animation'
  if (LIST_REACT_WS_FRAME_RE.test(combined)) return 'list-virtualizer-react-ws'
  if (BROWSER_NATIVE_FRAME_RE.test(fn) || (!url && fn.startsWith('('))) return 'browser-paint-compositing'
  return 'unclassified-minified'
}

export function aggregateFullTreeCpuProfile(profile, { topN = 25 } = {}) {
  const emptyBuckets = Object.fromEntries(
    CPU_BUCKET_NAMES.map(name => [name, { selfMs: 0, selfPct: 0, hitCount: 0 }]),
  )
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.nodes)) {
    return {
      sampleCount: 0,
      totalProfileMs: 0,
      activeCpuMs: 0,
      idleMs: 0,
      buckets: emptyBuckets,
      hotFunctions: [],
    }
  }

  const nodeById = new Map()
  const parentById = new Map()
  const frameByNodeId = new Map()

  for (const node of profile.nodes) {
    if (!node || typeof node.id !== 'number') continue
    nodeById.set(node.id, node)
    frameByNodeId.set(node.id, normalizeCallFrame(node.callFrame))
    if (Array.isArray(node.children)) {
      for (const childId of node.children) {
        if (typeof childId === 'number' && !parentById.has(childId)) {
          parentById.set(childId, node.id)
        }
      }
    }
  }

  const samples = Array.isArray(profile.samples) ? profile.samples : []
  const timeDeltas = Array.isArray(profile.timeDeltas) ? profile.timeDeltas : []
  const fallbackDeltaUs = (
    samples.length > 0
    && typeof profile.startTime === 'number'
    && typeof profile.endTime === 'number'
    && profile.endTime > profile.startTime
  )
    ? (profile.endTime - profile.startTime) / samples.length
    : 0

  const statsByKey = new Map()
  const bucketUs = Object.fromEntries(CPU_BUCKET_NAMES.map(name => [name, { selfUs: 0, hitCount: 0 }]))
  let totalProfileUs = 0
  let idleUs = 0
  let rootUs = 0
  let validSamples = 0

  const ensureStat = (frame) => {
    let stat = statsByKey.get(frame.key)
    if (!stat) {
      stat = {
        functionName: frame.functionName,
        url: frame.url,
        lineNumber: frame.lineNumber,
        columnNumber: frame.columnNumber,
        location: frame.location,
        bucket: classifyFrameBucket(frame),
        hitCount: 0,
        selfUs: 0,
        totalUs: 0,
      }
      statsByKey.set(frame.key, stat)
    }
    return stat
  }

  for (let i = 0; i < samples.length; i++) {
    const nodeId = samples[i]
    if (!nodeById.has(nodeId)) continue
    validSamples += 1
    const rawDelta = i < timeDeltas.length ? Number(timeDeltas[i]) : fallbackDeltaUs
    const deltaUs = Number.isFinite(rawDelta) && rawDelta >= 0 ? rawDelta : 0
    totalProfileUs += deltaUs

    const leafFrame = frameByNodeId.get(nodeId)
    if (leafFrame.functionName === '(idle)') {
      idleUs += deltaUs
    } else if (leafFrame.functionName === '(root)') {
      rootUs += deltaUs
    } else {
      const bucket = classifyFrameBucket(leafFrame)
      bucketUs[bucket].selfUs += deltaUs
      bucketUs[bucket].hitCount += 1
    }

    const leafStat = ensureStat(leafFrame)
    leafStat.hitCount += 1
    leafStat.selfUs += deltaUs

    const seenKeys = new Set()
    const visitedNodes = new Set()
    let cursor = nodeId
    while (cursor !== undefined && !visitedNodes.has(cursor)) {
      visitedNodes.add(cursor)
      const frame = frameByNodeId.get(cursor)
      if (frame && !seenKeys.has(frame.key)) {
        seenKeys.add(frame.key)
        ensureStat(frame).totalUs += deltaUs
      }
      cursor = parentById.get(cursor)
    }
  }

  const activeCpuUs = Math.max(0, totalProfileUs - idleUs - rootUs)
  const pctDenominatorUs = activeCpuUs > 0 ? activeCpuUs : totalProfileUs

  const buckets = {}
  for (const name of CPU_BUCKET_NAMES) {
    buckets[name] = {
      selfMs: round2(bucketUs[name].selfUs / 1000),
      selfPct: pctDenominatorUs > 0 ? round2((bucketUs[name].selfUs / pctDenominatorUs) * 100) : 0,
      hitCount: bucketUs[name].hitCount,
    }
  }

  const hotFunctions = [...statsByKey.values()]
    .filter(item => !META_EXCLUDED_FUNCTIONS.has(item.functionName))
    .filter(item => item.selfUs > 0 || item.totalUs > 0)
    .sort((a, b) => {
      if (b.selfUs !== a.selfUs) return b.selfUs - a.selfUs
      if (b.totalUs !== a.totalUs) return b.totalUs - a.totalUs
      return a.functionName.localeCompare(b.functionName)
    })
    .slice(0, topN)
    .map(item => ({
      functionName: item.functionName,
      url: item.url,
      lineNumber: item.lineNumber,
      columnNumber: item.columnNumber,
      location: item.location,
      bucket: item.bucket,
      hitCount: item.hitCount,
      selfMs: round2(item.selfUs / 1000),
      totalMs: round2(item.totalUs / 1000),
      selfPct: pctDenominatorUs > 0 ? round2((item.selfUs / pctDenominatorUs) * 100) : 0,
    }))

  return {
    sampleCount: validSamples,
    totalProfileMs: round2(totalProfileUs / 1000),
    activeCpuMs: round2(activeCpuUs / 1000),
    idleMs: round2(idleUs / 1000),
    buckets,
    hotFunctions,
  }
}

export async function runScrollCpuProfile({
  cdp,
  timeoutMs = SCROLL_BENCH_DEFAULTS.timeoutMs,
  cdpCommandTimeoutMs = 10000,
  samplingIntervalUs = SCROLL_BENCH_DEFAULTS.cpuSamplingIntervalUs,
  runAction,
  topN = 25,
}) {
  if (!cdp || typeof cdp.send !== 'function') {
    throw new Error('runScrollCpuProfile requires a CDP session with send()')
  }
  if (typeof runAction !== 'function') {
    throw new Error('runScrollCpuProfile requires a runAction callback')
  }

  const cmdTimeout = Math.max(100, Math.min(timeoutMs, cdpCommandTimeoutMs))
  let enabled = false
  let started = false

  try {
    await withTimeout(cdp.send('Profiler.enable'), cmdTimeout, 'Profiler.enable')
    enabled = true
    await withTimeout(
      cdp.send('Profiler.setSamplingInterval', { interval: samplingIntervalUs }),
      cmdTimeout,
      'Profiler.setSamplingInterval',
    ).catch(() => {})
    await withTimeout(cdp.send('Profiler.start'), cmdTimeout, 'Profiler.start')
    started = true

    const actionResult = await withTimeout(runAction(), timeoutMs, 'Scroll CPU profile action')
    const stopped = await withTimeout(cdp.send('Profiler.stop'), cmdTimeout, 'Profiler.stop')
    started = false

    const summary = aggregateFullTreeCpuProfile(stopped?.profile, { topN })
    return {
      ok: true,
      actionResult: actionResult ?? null,
      ...summary,
    }
  } catch (error) {
    return {
      ok: false,
      error: sanitizeAttributionText(error instanceof Error ? error.message : String(error), { maxLength: 300 }),
      actionResult: null,
      ...aggregateFullTreeCpuProfile(null, { topN }),
    }
  } finally {
    const cleanupTimeout = Math.min(3000, cmdTimeout)
    if (started) {
      await withTimeout(cdp.send('Profiler.stop'), cleanupTimeout, 'Profiler.stop cleanup').catch(() => {})
    }
    if (enabled) {
      await withTimeout(cdp.send('Profiler.disable'), cleanupTimeout, 'Profiler.disable cleanup').catch(() => {})
    }
  }
}

function createPhaseAccumulator() {
  const mk = () => ({ count: 0, totalMs: 0, maxMs: 0 })
  return {
    styleAndLayout: {
      updateLayoutTree: mk(),
      layout: mk(),
      maxRecalcElements: 0,
      maxLayoutDirtyObjects: 0,
    },
    paintAndCompositing: {
      prePaint: mk(),
      paint: mk(),
      paintImage: mk(),
      layerize: mk(),
      commit: mk(),
      compositeLayers: mk(),
      rasterTask: mk(),
      drawFrame: mk(),
      droppedFrames: 0,
    },
    mainThread: {
      runTask: mk(),
      functionCall: mk(),
      fireAnimationFrame: mk(),
      eventDispatch: mk(),
    },
    forcedReflowGroups: new Map(),
  }
}

function addEventStat(stat, durMs) {
  stat.count += 1
  stat.totalMs += durMs
  if (durMs > stat.maxMs) stat.maxMs = durMs
}

function formatTraceStackFrame(frame) {
  const norm = normalizeCallFrame(frame)
  return {
    label: norm.location ? `${norm.functionName} @ ${norm.location}` : norm.functionName,
    bucket: classifyFrameBucket(norm),
  }
}

function finalizePhaseAccumulator(acc) {
  const roundStat = (s) => ({
    count: s.count,
    totalMs: round2(s.totalMs),
    maxMs: round2(s.maxMs),
  })
  const forcedReflows = [...acc.forcedReflowGroups.values()]
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 15)
    .map(item => ({
      ...item,
      totalMs: round2(item.totalMs),
      maxMs: round2(item.maxMs),
    }))
  const paintCompositeTotalMs = round2(
    acc.paintAndCompositing.prePaint.totalMs
    + acc.paintAndCompositing.paint.totalMs
    + acc.paintAndCompositing.paintImage.totalMs
    + acc.paintAndCompositing.layerize.totalMs
    + acc.paintAndCompositing.commit.totalMs
    + acc.paintAndCompositing.compositeLayers.totalMs
    + acc.paintAndCompositing.rasterTask.totalMs
    + acc.paintAndCompositing.drawFrame.totalMs,
  )
  return {
    styleAndLayout: {
      updateLayoutTree: roundStat(acc.styleAndLayout.updateLayoutTree),
      layout: roundStat(acc.styleAndLayout.layout),
      totalMs: round2(acc.styleAndLayout.updateLayoutTree.totalMs + acc.styleAndLayout.layout.totalMs),
      maxRecalcElements: acc.styleAndLayout.maxRecalcElements,
      maxLayoutDirtyObjects: acc.styleAndLayout.maxLayoutDirtyObjects,
    },
    paintAndCompositing: {
      prePaint: roundStat(acc.paintAndCompositing.prePaint),
      paint: roundStat(acc.paintAndCompositing.paint),
      paintImage: roundStat(acc.paintAndCompositing.paintImage),
      layerize: roundStat(acc.paintAndCompositing.layerize),
      commit: roundStat(acc.paintAndCompositing.commit),
      compositeLayers: roundStat(acc.paintAndCompositing.compositeLayers),
      rasterTask: roundStat(acc.paintAndCompositing.rasterTask),
      drawFrame: roundStat(acc.paintAndCompositing.drawFrame),
      totalMs: paintCompositeTotalMs,
      droppedFrames: acc.paintAndCompositing.droppedFrames,
    },
    mainThread: {
      runTask: roundStat(acc.mainThread.runTask),
      functionCall: roundStat(acc.mainThread.functionCall),
      fireAnimationFrame: roundStat(acc.mainThread.fireAnimationFrame),
      eventDispatch: roundStat(acc.mainThread.eventDispatch),
    },
    forcedReflows,
  }
}

export function extractPhaseWindowsFromTrace(traceEvents) {
  const windows = {}
  for (const phase of SCROLL_BENCH_LEGS) {
    windows[phase] = { startUs: null, endUs: null }
  }
  for (const ev of traceEvents ?? []) {
    if (!ev || typeof ev.name !== 'string' || typeof ev.ts !== 'number') continue
    if (!ev.name.startsWith('scroll-bench:')) continue
    const match = /^scroll-bench:([a-z-]+):(start|end)$/.exec(ev.name)
    if (!match) continue
    const [, phase, edge] = match
    if (!Object.hasOwn(windows, phase)) continue
    if (edge === 'start' && (windows[phase].startUs === null || ev.ts < windows[phase].startUs)) {
      windows[phase].startUs = ev.ts
    } else if (edge === 'end' && (windows[phase].endUs === null || ev.ts > windows[phase].endUs)) {
      windows[phase].endUs = ev.ts
    }
  }
  return windows
}

function recordTraceEventInto(acc, ev) {
  const name = ev.name
  if (name === 'DroppedFrame') {
    acc.paintAndCompositing.droppedFrames += 1
    return
  }
  if (name === 'PipelineReporter') {
    const state = ev.args?.chrome_frame_reporter?.state ?? ev.args?.state ?? ''
    if (typeof state === 'string' && state.toUpperCase().includes('DROPPED')) {
      acc.paintAndCompositing.droppedFrames += 1
    }
    return
  }
  if (ev.ph !== 'X') return
  const durMs = typeof ev.dur === 'number' && Number.isFinite(ev.dur) && ev.dur >= 0 ? ev.dur / 1000 : 0

  if (name === 'UpdateLayoutTree') {
    addEventStat(acc.styleAndLayout.updateLayoutTree, durMs)
    const count = Number(ev.args?.elementCount ?? 0)
    if (count > acc.styleAndLayout.maxRecalcElements) acc.styleAndLayout.maxRecalcElements = count
    const stack = Array.isArray(ev.args?.beginData?.stackTrace) ? ev.args.beginData.stackTrace : []
    if (stack.length > 0 && (durMs >= 0.5 || count >= 10)) {
      const top = formatTraceStackFrame(stack[0])
      const key = `UpdateLayoutTree::${top.label}`
      const existing = acc.forcedReflowGroups.get(key)
      if (existing) {
        existing.count += 1
        existing.totalMs += durMs
        if (durMs > existing.maxMs) existing.maxMs = durMs
      } else {
        acc.forcedReflowGroups.set(key, {
          eventName: 'UpdateLayoutTree',
          topFrame: top.label,
          bucket: top.bucket,
          count: 1,
          totalMs: durMs,
          maxMs: durMs,
        })
      }
    }
  } else if (name === 'Layout') {
    addEventStat(acc.styleAndLayout.layout, durMs)
    const dirty = Number(ev.args?.beginData?.dirtyObjects ?? 0)
    if (dirty > acc.styleAndLayout.maxLayoutDirtyObjects) acc.styleAndLayout.maxLayoutDirtyObjects = dirty
    const stack = Array.isArray(ev.args?.beginData?.stackTrace) ? ev.args.beginData.stackTrace : []
    if (stack.length > 0 && (durMs >= 0.5 || dirty >= 5)) {
      const top = formatTraceStackFrame(stack[0])
      const key = `Layout::${top.label}`
      const existing = acc.forcedReflowGroups.get(key)
      if (existing) {
        existing.count += 1
        existing.totalMs += durMs
        if (durMs > existing.maxMs) existing.maxMs = durMs
      } else {
        acc.forcedReflowGroups.set(key, {
          eventName: 'Layout',
          topFrame: top.label,
          bucket: top.bucket,
          count: 1,
          totalMs: durMs,
          maxMs: durMs,
        })
      }
    }
  } else if (name === 'PrePaint') {
    addEventStat(acc.paintAndCompositing.prePaint, durMs)
  } else if (name === 'Paint') {
    addEventStat(acc.paintAndCompositing.paint, durMs)
  } else if (name === 'PaintImage' || name === 'Decode Image') {
    addEventStat(acc.paintAndCompositing.paintImage, durMs)
  } else if (name === 'Layerize' || name === 'UpdateLayerTree') {
    addEventStat(acc.paintAndCompositing.layerize, durMs)
  } else if (name === 'Commit') {
    addEventStat(acc.paintAndCompositing.commit, durMs)
  } else if (name === 'CompositeLayers') {
    addEventStat(acc.paintAndCompositing.compositeLayers, durMs)
  } else if (name === 'RasterTask') {
    addEventStat(acc.paintAndCompositing.rasterTask, durMs)
  } else if (name === 'DrawFrame') {
    addEventStat(acc.paintAndCompositing.drawFrame, durMs)
  } else if (name === 'RunTask') {
    addEventStat(acc.mainThread.runTask, durMs)
  } else if (name === 'FunctionCall') {
    addEventStat(acc.mainThread.functionCall, durMs)
  } else if (name === 'FireAnimationFrame') {
    addEventStat(acc.mainThread.fireAnimationFrame, durMs)
  } else if (name === 'EventDispatch') {
    addEventStat(acc.mainThread.eventDispatch, durMs)
  }
}

export function summarizeScrollTrace(traceEvents = [], { dataLossOccurred = false, maxBufferPercentFull = null } = {}) {
  const safeEvents = Array.isArray(traceEvents) ? traceEvents : []
  const phaseWindows = extractPhaseWindowsFromTrace(safeEvents)
  const overall = createPhaseAccumulator()
  const byPhaseAcc = Object.fromEntries(SCROLL_BENCH_LEGS.map(phase => [phase, createPhaseAccumulator()]))

  for (const ev of safeEvents) {
    if (!ev || typeof ev.name !== 'string') continue
    recordTraceEventInto(overall, ev)
    if (typeof ev.ts === 'number') {
      for (const phase of SCROLL_BENCH_LEGS) {
        const win = phaseWindows[phase]
        if (win.startUs !== null && win.endUs !== null && ev.ts >= win.startUs && ev.ts <= win.endUs) {
          recordTraceEventInto(byPhaseAcc[phase], ev)
        }
      }
    }
  }

  const byPhase = {}
  for (const phase of SCROLL_BENCH_LEGS) {
    const win = phaseWindows[phase]
    byPhase[phase] = {
      durationMs: (win.startUs !== null && win.endUs !== null && win.endUs >= win.startUs)
        ? round2((win.endUs - win.startUs) / 1000)
        : null,
      ...finalizePhaseAccumulator(byPhaseAcc[phase]),
    }
  }

  return {
    eventCount: safeEvents.length,
    dataLossOccurred: Boolean(dataLossOccurred),
    maxBufferPercentFull: typeof maxBufferPercentFull === 'number' && Number.isFinite(maxBufferPercentFull)
      ? round2(maxBufferPercentFull)
      : null,
    overall: finalizePhaseAccumulator(overall),
    byPhase,
  }
}

export async function runScrollTracePass({
  cdp,
  timeoutMs = SCROLL_BENCH_DEFAULTS.timeoutMs,
  flushTimeoutMs = SCROLL_BENCH_DEFAULTS.traceFlushTimeoutMs,
  runAction,
  keepRawTrace = false,
}) {
  if (!cdp || typeof cdp.send !== 'function') {
    throw new Error('runScrollTracePass requires a CDP session with send()')
  }
  if (typeof runAction !== 'function') {
    throw new Error('runScrollTracePass requires a runAction callback')
  }

  const events = []
  let maxBufferPercentFull = null
  let dataLossOccurred = false
  let started = false

  const onData = ({ value }) => {
    if (Array.isArray(value)) events.push(...value)
  }
  const onBufferUsage = ({ percentFull }) => {
    const pct = Number(percentFull)
    if (Number.isFinite(pct) && (maxBufferPercentFull === null || pct > maxBufferPercentFull)) {
      maxBufferPercentFull = pct
    }
  }
  let resolveComplete = null
  const onComplete = (payload) => {
    if (payload?.dataLossOccurred) dataLossOccurred = true
    resolveComplete?.(payload)
  }

  cdp.on('Tracing.dataCollected', onData)
  cdp.on('Tracing.bufferUsage', onBufferUsage)

  try {
    await withTimeout(
      cdp.send('Tracing.start', {
        bufferUsageReportingInterval: 500,
        traceConfig: {
          recordMode: 'recordUntilFull',
          includedCategories: [...SCROLL_TRACE_CATEGORIES],
        },
      }),
      Math.min(10000, timeoutMs),
      'Tracing.start',
    )
    started = true

    const actionResult = await withTimeout(runAction(), timeoutMs, 'Scroll trace pass action')

    // Register Tracing.tracingComplete strictly BEFORE calling Tracing.end.
    const completePromise = new Promise(resolve => {
      resolveComplete = resolve
      cdp.once('Tracing.tracingComplete', onComplete)
    })
    await withTimeout(cdp.send('Tracing.end'), Math.min(10000, flushTimeoutMs), 'Tracing.end')
    started = false
    await withTimeout(completePromise, Math.max(30000, flushTimeoutMs), 'Tracing.tracingComplete')

    const summary = summarizeScrollTrace(events, { dataLossOccurred, maxBufferPercentFull })
    return {
      ok: true,
      actionResult: actionResult ?? null,
      summary,
      ...(keepRawTrace ? { rawTraceEvents: events } : {}),
    }
  } catch (error) {
    return {
      ok: false,
      error: sanitizeAttributionText(error instanceof Error ? error.message : String(error), { maxLength: 300 }),
      actionResult: null,
      summary: summarizeScrollTrace(events, { dataLossOccurred, maxBufferPercentFull }),
      ...(keepRawTrace ? { rawTraceEvents: events } : {}),
    }
  } finally {
    if (started) {
      const cleanupDone = new Promise(resolve => {
        resolveComplete = resolve
        cdp.once('Tracing.tracingComplete', onComplete)
      })
      await withTimeout(cdp.send('Tracing.end'), 3000, 'Tracing.end cleanup').catch(() => {})
      await withTimeout(cleanupDone, 5000, 'Tracing.tracingComplete cleanup').catch(() => {})
    }
    cdp.off('Tracing.dataCollected', onData)
    cdp.off('Tracing.bufferUsage', onBufferUsage)
    cdp.off('Tracing.tracingComplete', onComplete)
  }
}
