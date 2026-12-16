import {
  round2,
  sanitizeAttributionText,
  sanitizeUrl,
} from './attribution-sanitize.mjs'

const META_EXCLUDED_FUNCTIONS = new Set(['(root)', '(idle)'])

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
  const key = `${functionName}|${url}|${lineNumber ?? ''}`
  return { key, functionName, url, lineNumber }
}

export function aggregateCpuProfile(profile, { topN = 15 } = {}) {
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.nodes)) {
    return {
      sampleCount: 0,
      totalProfileMs: 0,
      activeCpuMs: 0,
      idleMs: 0,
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
    hotFunctions,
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
  if (!cdp || typeof cdp.send !== 'function') {
    throw new Error('runDiagnosticCpuProfile requires a CDP session with send()')
  }
  if (typeof runSwitch !== 'function') {
    throw new Error('runDiagnosticCpuProfile requires a runSwitch callback')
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

    const switchResult = await withTimeout(runSwitch(), timeoutMs, 'Diagnostic CPU profile switch')
    const stopped = await withTimeout(cdp.send('Profiler.stop'), cmdTimeout, 'Profiler.stop')
    started = false

    const summary = aggregateCpuProfile(stopped?.profile, { topN })
    return {
      ok: true,
      switchMs: typeof switchResult?.clickToInteractiveMs === 'number'
        ? switchResult.clickToInteractiveMs
        : null,
      ...summary,
    }
  } catch (error) {
    return {
      ok: false,
      error: sanitizeAttributionText(error instanceof Error ? error.message : String(error), { maxLength: 300 }),
      switchMs: null,
      sampleCount: 0,
      totalProfileMs: 0,
      activeCpuMs: 0,
      idleMs: 0,
      hotFunctions: [],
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
