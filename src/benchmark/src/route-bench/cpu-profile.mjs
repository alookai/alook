import {
  round2,
  sanitizeAttributionText,
  sanitizeUrl,
} from './attribution-sanitize.mjs'

const META_EXCLUDED_FUNCTIONS = new Set(['(root)', '(idle)'])

export function withTimeout(promise, timeoutMs, label) {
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

export function normalizeCallFrame(callFrame, includeColumn = false) {
  const rawName = typeof callFrame?.functionName === 'string' && callFrame.functionName.trim()
    ? callFrame.functionName.trim()
    : '(anonymous)'
  const functionName = sanitizeAttributionText(rawName, { maxLength: 120, fallback: '(anonymous)' })
  const url = sanitizeUrl(callFrame?.url ?? '', { maxLength: 180 })
  const lineNumber = Number.isInteger(callFrame?.lineNumber) && callFrame.lineNumber >= 0
    ? callFrame.lineNumber
    : null
  if (!includeColumn) {
    const key = `${functionName}|${url}|${lineNumber ?? ''}`
    return { key, functionName, url, lineNumber }
  }
  const columnNumber = Number.isInteger(callFrame?.columnNumber) && callFrame.columnNumber >= 0
    ? callFrame.columnNumber
    : null
  const location = url
    ? `${url}${lineNumber !== null ? `:${lineNumber + 1}` : ''}${columnNumber !== null ? `:${columnNumber + 1}` : ''}`
    : ''
  const key = `${functionName}|${url}|${lineNumber ?? ''}|${columnNumber ?? ''}`
  return { key, functionName, url, lineNumber, columnNumber, location }
}

export function aggregateCpuProfile(
  profile,
  { topN = 15, includeColumn = false, bucketNames = null, classifyBucket = null } = {},
) {
  const hasBuckets = Array.isArray(bucketNames) && typeof classifyBucket === 'function'
  const emptyBuckets = hasBuckets
    ? Object.fromEntries(bucketNames.map(name => [name, { selfMs: 0, selfPct: 0, hitCount: 0 }]))
    : null
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.nodes)) {
    return {
      sampleCount: 0,
      totalProfileMs: 0,
      activeCpuMs: 0,
      idleMs: 0,
      ...(hasBuckets ? { buckets: emptyBuckets } : {}),
      hotFunctions: [],
    }
  }

  const nodeById = new Map()
  const parentById = new Map()
  const frameByNodeId = new Map()

  for (const node of profile.nodes) {
    if (!node || typeof node.id !== 'number') continue
    nodeById.set(node.id, node)
    frameByNodeId.set(node.id, normalizeCallFrame(node.callFrame, includeColumn))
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
  const bucketUs = hasBuckets
    ? Object.fromEntries(bucketNames.map(name => [name, { selfUs: 0, hitCount: 0 }]))
    : null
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
        ...(includeColumn ? { columnNumber: frame.columnNumber, location: frame.location } : {}),
        ...(hasBuckets ? { bucket: classifyBucket(frame) } : {}),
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
    } else if (hasBuckets) {
      const bucket = classifyBucket(leafFrame)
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

  const buckets = hasBuckets
    ? Object.fromEntries(bucketNames.map(name => [name, {
        selfMs: round2(bucketUs[name].selfUs / 1000),
        selfPct: pctDenominatorUs > 0 ? round2((bucketUs[name].selfUs / pctDenominatorUs) * 100) : 0,
        hitCount: bucketUs[name].hitCount,
      }]))
    : null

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
      ...(includeColumn ? { columnNumber: item.columnNumber, location: item.location } : {}),
      ...(hasBuckets ? { bucket: item.bucket } : {}),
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
    ...(hasBuckets ? { buckets } : {}),
    hotFunctions,
  }
}

export async function runCdpCpuProfileSession({
  cdp,
  timeoutMs = 30000,
  cdpCommandTimeoutMs = 10000,
  samplingIntervalUs = 200,
  runAction,
  actionLabel,
  callerName,
  callbackName,
}) {
  if (!cdp || typeof cdp.send !== 'function') {
    throw new Error(`${callerName} requires a CDP session with send()`)
  }
  if (typeof runAction !== 'function') {
    throw new Error(`${callerName} requires a ${callbackName} callback`)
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

    const actionResult = await withTimeout(runAction(), timeoutMs, actionLabel)
    const stopped = await withTimeout(cdp.send('Profiler.stop'), cmdTimeout, 'Profiler.stop')
    started = false
    return { ok: true, actionResult, profile: stopped?.profile }
  } catch (error) {
    return {
      ok: false,
      error: sanitizeAttributionText(error instanceof Error ? error.message : String(error), { maxLength: 300 }),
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

export async function runDiagnosticCpuProfile({
  cdp,
  timeoutMs = 30000,
  cdpCommandTimeoutMs = 10000,
  samplingIntervalUs = 200,
  runSwitch,
  topN = 15,
}) {
  const result = await runCdpCpuProfileSession({
    cdp,
    timeoutMs,
    cdpCommandTimeoutMs,
    samplingIntervalUs,
    runAction: runSwitch,
    actionLabel: 'Diagnostic CPU profile switch',
    callerName: 'runDiagnosticCpuProfile',
    callbackName: 'runSwitch',
  })
  if (!result.ok) {
    return {
      ok: false,
      error: result.error,
      switchMs: null,
      ...aggregateCpuProfile(null, { topN }),
    }
  }
  return {
    ok: true,
    switchMs: typeof result.actionResult?.clickToInteractiveMs === 'number'
      ? result.actionResult.clickToInteractiveMs
      : null,
    ...aggregateCpuProfile(result.profile, { topN }),
  }
}
