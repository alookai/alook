import {
  round2,
  sanitizeAttributionText,
  sanitizeUrl,
  summarizeMetric,
} from './attribution-sanitize.mjs'
import { ROUTE_TYPES } from './constants.mjs'

function nonNegativeFinite(value) {
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? num : 0
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min
  if (value < min) return min
  if (value > max) return max
  return value
}

export function sanitizeLoafScript(script) {
  if (!script || typeof script !== 'object') {
    return {
      invoker: '',
      invokerType: '',
      sourceURL: '',
      sourceFunctionName: '',
      duration: 0,
      forcedStyleAndLayoutDuration: 0,
      executionStart: 0,
    }
  }
  return {
    invoker: sanitizeAttributionText(script.invoker ?? '', { maxLength: 120 }),
    invokerType: sanitizeAttributionText(script.invokerType ?? '', { maxLength: 48 }),
    sourceURL: sanitizeUrl(script.sourceURL ?? '', { maxLength: 180 }),
    sourceFunctionName: sanitizeAttributionText(script.sourceFunctionName ?? '', { maxLength: 100 }),
    duration: round2(nonNegativeFinite(script.duration)),
    forcedStyleAndLayoutDuration: round2(nonNegativeFinite(script.forcedStyleAndLayoutDuration)),
    executionStart: round2(nonNegativeFinite(script.executionStart)),
  }
}

export function computeLoafPhases(entry) {
  const startTime = nonNegativeFinite(entry?.startTime)
  const duration = nonNegativeFinite(entry?.duration)
  const blockingDuration = nonNegativeFinite(entry?.blockingDuration)
  const renderStart = nonNegativeFinite(entry?.renderStart)
  const styleAndLayoutStart = nonNegativeFinite(entry?.styleAndLayoutStart)
  const firstUIEventTimestamp = nonNegativeFinite(entry?.firstUIEventTimestamp)
  const frameEnd = startTime + duration

  const hasRender = renderStart > 0 && renderStart >= startTime && renderStart <= frameEnd
  let scriptMs = 0
  let preLayoutRenderMs = 0
  let styleAndLayoutMs = 0

  if (hasRender) {
    scriptMs = clamp(renderStart - startTime, 0, duration)
    const hasStyleAndLayout = (
      styleAndLayoutStart > 0
      && styleAndLayoutStart >= renderStart
      && styleAndLayoutStart <= frameEnd
    )
    if (hasStyleAndLayout) {
      preLayoutRenderMs = clamp(styleAndLayoutStart - renderStart, 0, frameEnd - renderStart)
      styleAndLayoutMs = clamp(frameEnd - styleAndLayoutStart, 0, frameEnd - styleAndLayoutStart)
    } else {
      preLayoutRenderMs = clamp(frameEnd - renderStart, 0, duration - scriptMs)
      styleAndLayoutMs = 0
    }
  } else {
    scriptMs = duration
    preLayoutRenderMs = 0
    styleAndLayoutMs = 0
  }

  let forcedStyleAndLayoutMs = 0
  if (Array.isArray(entry?.scripts)) {
    for (const s of entry.scripts) {
      forcedStyleAndLayoutMs += nonNegativeFinite(s?.forcedStyleAndLayoutDuration)
    }
  }

  return {
    startTime: round2(startTime),
    duration: round2(duration),
    blockingDuration: round2(blockingDuration),
    renderStart: round2(renderStart),
    styleAndLayoutStart: round2(styleAndLayoutStart),
    firstUIEventTimestamp: round2(firstUIEventTimestamp),
    hasRender,
    scriptMs: round2(scriptMs),
    styleAndLayoutMs: round2(styleAndLayoutMs),
    preLayoutRenderMs: round2(preLayoutRenderMs),
    forcedStyleAndLayoutMs: round2(forcedStyleAndLayoutMs),
  }
}

export function sanitizeLoafEntry(entry, { maxScripts = 10 } = {}) {
  const phases = computeLoafPhases(entry)
  const rawScripts = Array.isArray(entry?.scripts) ? entry.scripts : []
  const scripts = rawScripts
    .map(sanitizeLoafScript)
    .sort((a, b) => {
      if (b.duration !== a.duration) return b.duration - a.duration
      return b.forcedStyleAndLayoutDuration - a.forcedStyleAndLayoutDuration
    })
    .slice(0, maxScripts)

  return {
    startTime: phases.startTime,
    duration: phases.duration,
    blockingDuration: phases.blockingDuration,
    renderStart: phases.renderStart,
    styleAndLayoutStart: phases.styleAndLayoutStart,
    firstUIEventTimestamp: phases.firstUIEventTimestamp,
    hasRender: phases.hasRender,
    phases: {
      scriptMs: phases.scriptMs,
      styleAndLayoutMs: phases.styleAndLayoutMs,
      preLayoutRenderMs: phases.preLayoutRenderMs,
      forcedStyleAndLayoutMs: phases.forcedStyleAndLayoutMs,
    },
    scripts,
  }
}

export function extractLoafAttribution(loafEntries, clickTs, { maxEntries = 30, maxScripts = 10 } = {}) {
  if (!Array.isArray(loafEntries) || typeof clickTs !== 'number' || !Number.isFinite(clickTs)) {
    return {
      count: 0,
      renderFrameCount: 0,
      nonRenderFrameCount: 0,
      phaseTotals: {
        scriptMs: 0,
        styleAndLayoutMs: 0,
        preLayoutRenderMs: 0,
        forcedStyleAndLayoutMs: 0,
      },
      entries: [],
    }
  }

  const filtered = loafEntries.filter(entry =>
    entry && typeof entry.startTime === 'number' && Number.isFinite(entry.startTime) && entry.startTime >= clickTs,
  )
  if (filtered.length === 0) {
    return {
      count: 0,
      renderFrameCount: 0,
      nonRenderFrameCount: 0,
      phaseTotals: {
        scriptMs: 0,
        styleAndLayoutMs: 0,
        preLayoutRenderMs: 0,
        forcedStyleAndLayoutMs: 0,
      },
      entries: [],
    }
  }

  const sanitizedAll = filtered.map(entry => sanitizeLoafEntry(entry, { maxScripts }))
  let renderFrameCount = 0
  let nonRenderFrameCount = 0
  let scriptMs = 0
  let styleAndLayoutMs = 0
  let preLayoutRenderMs = 0
  let forcedStyleAndLayoutMs = 0

  for (const item of sanitizedAll) {
    if (item.hasRender) renderFrameCount += 1
    else nonRenderFrameCount += 1
    scriptMs += item.phases.scriptMs
    styleAndLayoutMs += item.phases.styleAndLayoutMs
    preLayoutRenderMs += item.phases.preLayoutRenderMs
    forcedStyleAndLayoutMs += item.phases.forcedStyleAndLayoutMs
  }

  const keptEntries = sanitizedAll.length > maxEntries
    ? sanitizedAll
        .slice()
        .sort((a, b) => b.duration - a.duration)
        .slice(0, maxEntries)
        .sort((a, b) => a.startTime - b.startTime)
    : sanitizedAll

  return {
    count: sanitizedAll.length,
    renderFrameCount,
    nonRenderFrameCount,
    phaseTotals: {
      scriptMs: round2(scriptMs),
      styleAndLayoutMs: round2(styleAndLayoutMs),
      preLayoutRenderMs: round2(preLayoutRenderMs),
      forcedStyleAndLayoutMs: round2(forcedStyleAndLayoutMs),
    },
    entries: keptEntries,
  }
}

function accumulateScripts(entries, scriptMap) {
  for (const entry of entries) {
    for (const rawScript of entry.scripts ?? []) {
      const script = sanitizeLoafScript(rawScript)
      const label = script.invoker || script.sourceFunctionName || script.sourceURL || '(anonymous)'
      const key = `${script.invoker}|${script.invokerType}|${script.sourceURL}|${script.sourceFunctionName}`
      let agg = scriptMap.get(key)
      if (!agg) {
        agg = {
          label,
          invoker: script.invoker,
          invokerType: script.invokerType,
          sourceURL: script.sourceURL,
          sourceFunctionName: script.sourceFunctionName,
          count: 0,
          totalDurationMs: 0,
          maxDurationMs: 0,
          totalForcedLayoutMs: 0,
          maxForcedLayoutMs: 0,
        }
        scriptMap.set(key, agg)
      }
      agg.count += 1
      agg.totalDurationMs += script.duration
      if (script.duration > agg.maxDurationMs) agg.maxDurationMs = script.duration
      agg.totalForcedLayoutMs += script.forcedStyleAndLayoutDuration
      if (script.forcedStyleAndLayoutDuration > agg.maxForcedLayoutMs) {
        agg.maxForcedLayoutMs = script.forcedStyleAndLayoutDuration
      }
    }
  }
}

function finalizeScriptStats(scriptMap, topN) {
  const all = [...scriptMap.values()].map(item => ({
    ...item,
    totalDurationMs: round2(item.totalDurationMs),
    maxDurationMs: round2(item.maxDurationMs),
    totalForcedLayoutMs: round2(item.totalForcedLayoutMs),
    maxForcedLayoutMs: round2(item.maxForcedLayoutMs),
  }))

  const topScripts = all
    .slice()
    .sort((a, b) => {
      if (b.totalDurationMs !== a.totalDurationMs) return b.totalDurationMs - a.totalDurationMs
      if (b.totalForcedLayoutMs !== a.totalForcedLayoutMs) return b.totalForcedLayoutMs - a.totalForcedLayoutMs
      return a.label.localeCompare(b.label)
    })
    .slice(0, topN)

  const topForcedLayoutScripts = all
    .filter(item => item.totalForcedLayoutMs > 0)
    .sort((a, b) => {
      if (b.totalForcedLayoutMs !== a.totalForcedLayoutMs) return b.totalForcedLayoutMs - a.totalForcedLayoutMs
      if (b.totalDurationMs !== a.totalDurationMs) return b.totalDurationMs - a.totalDurationMs
      return a.label.localeCompare(b.label)
    })
    .slice(0, topN)

  return { topScripts, topForcedLayoutScripts }
}

function extractEntriesFromSample(sample) {
  const raw = sample?.loafAttribution?.entries ?? sample?.loafEntries ?? []
  if (!Array.isArray(raw)) return []
  return raw.map(entry => (entry?.phases ? entry : sanitizeLoafEntry(entry)))
}

export function aggregateLoafAttribution(samples = [], { activeRouteTypes = ROUTE_TYPES, topN = 10 } = {}) {
  const okSamples = Array.isArray(samples) ? samples.filter(s => s && s.ok) : []
  const byRouteAndMode = {}
  const globalScriptMap = new Map()

  for (const routeType of activeRouteTypes) {
    byRouteAndMode[routeType] = {}
    for (const mode of ['cold', 'warm']) {
      const groupSamples = okSamples.filter(s => s.routeType === routeType && s.mode === mode)
      const entries = []
      for (const sample of groupSamples) {
        entries.push(...extractEntriesFromSample(sample))
      }

      const scriptMap = new Map()
      accumulateScripts(entries, scriptMap)
      accumulateScripts(entries, globalScriptMap)
      const { topScripts, topForcedLayoutScripts } = finalizeScriptStats(scriptMap, topN)

      let renderEntryCount = 0
      let nonRenderEntryCount = 0
      for (const entry of entries) {
        if (entry.hasRender) renderEntryCount += 1
        else nonRenderEntryCount += 1
      }

      byRouteAndMode[routeType][mode] = {
        entryCount: entries.length,
        renderEntryCount,
        nonRenderEntryCount,
        scriptMs: summarizeMetric(entries.map(e => e.phases.scriptMs)),
        styleAndLayoutMs: summarizeMetric(entries.map(e => e.phases.styleAndLayoutMs)),
        preLayoutRenderMs: summarizeMetric(entries.map(e => e.phases.preLayoutRenderMs)),
        forcedStyleAndLayoutMs: summarizeMetric(entries.map(e => e.phases.forcedStyleAndLayoutMs)),
        topScripts,
        topForcedLayoutScripts,
      }
    }
  }

  const { topScripts, topForcedLayoutScripts } = finalizeScriptStats(globalScriptMap, topN)
  return {
    byRouteAndMode,
    topScripts,
    topForcedLayoutScripts,
  }
}
