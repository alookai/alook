import { normalizeApiEndpoint, round2, sanitizeAttributionText } from './attribution-sanitize.mjs'
import { ROUTE_TYPES } from './constants.mjs'
import { DOM_REGION_NAMES, summarizeMemoryAndDomRetention } from './dom-memory.mjs'
import { aggregateLoafAttribution } from './loaf-attribution.mjs'
import { summarizeApiAttribution } from './server-timing.mjs'

function fmtPair(dist, decimals = 1) {
  if (!dist || dist.n === 0 || !Number.isFinite(dist.p50) || !Number.isFinite(dist.p95)) return 'n/a'
  return `${dist.p50.toFixed(decimals)} / ${dist.p95.toFixed(decimals)}`
}

function fmtNum(value, decimals = 1) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(decimals) : 'n/a'
}

function fmtDelta(value, decimals = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a'
  const prefix = value > 0 ? '+' : ''
  return `${prefix}${value.toFixed(decimals)}`
}

function escapeMdCell(value, fallback = 'n/a') {
  const clean = sanitizeAttributionText(String(value ?? ''), { maxLength: 140 })
  if (!clean) return fallback
  return clean.replaceAll('|', '\\|').replaceAll('`', "'")
}

function pickSlowestEndpoint(apiRequests) {
  if (!Array.isArray(apiRequests) || apiRequests.length === 0) return null
  let slowest = null
  for (const req of apiRequests) {
    if (!req) continue
    const ttfb = typeof req.ttfbMs === 'number' && Number.isFinite(req.ttfbMs) ? req.ttfbMs : -1
    if (!slowest || ttfb > slowest.ttfbMs) {
      slowest = {
        method: String(req.method || 'GET').toUpperCase(),
        endpoint: normalizeApiEndpoint(req.path || ''),
        ttfbMs: ttfb >= 0 ? round2(ttfb) : null,
      }
    }
  }
  return slowest
}

export function buildSlowestSamples(samples = [], { activeRouteTypes = ROUTE_TYPES, topN = 5 } = {}) {
  const okSamples = Array.isArray(samples) ? samples.filter(s => s && s.ok) : []
  const byRouteAndMode = {}

  for (const routeType of activeRouteTypes) {
    byRouteAndMode[routeType] = {}
    for (const mode of ['cold', 'warm']) {
      const group = okSamples
        .filter(s => s.routeType === routeType && s.mode === mode)
        .slice()
        .sort((a, b) => {
          const ctiDiff = (b.clickToInteractiveMs ?? -1) - (a.clickToInteractiveMs ?? -1)
          if (ctiDiff !== 0) return ctiDiff
          const inpDiff = (b.inpMs ?? -1) - (a.inpMs ?? -1)
          if (inpDiff !== 0) return inpDiff
          return (a.sampleIndex ?? 0) - (b.sampleIndex ?? 0)
        })
        .slice(0, topN)

      byRouteAndMode[routeType][mode] = group.map(sample => ({
        sampleIndex: sample.sampleIndex ?? null,
        targetId: sanitizeAttributionText(String(sample.targetId ?? ''), { maxLength: 80, fallback: 'unknown' }),
        clickToInteractiveMs: sample.clickToInteractiveMs ?? null,
        clickToPaintMs: sample.clickToPaintMs ?? null,
        inpMs: sample.inpMs ?? null,
        loafMaxMs: sample.loafMaxMs ?? null,
        loafBlockingMs: sample.loafBlockingMs ?? null,
        apiTtfbMaxMs: sample.apiTtfbMaxMs ?? null,
        slowestEndpoint: pickSlowestEndpoint(sample.apiRequests),
        jsHeapUsedMb: sample.afterMetrics?.jsHeapUsedMb ?? null,
        domNodes: sample.afterMetrics?.domNodes ?? null,
      }))
    }
  }

  return byRouteAndMode
}

export function buildRouteBenchAttribution({
  samples = [],
  cpuProfiles = null,
  cpuProfileEnabled = true,
  peaks = null,
  activeRouteTypes = ROUTE_TYPES,
  topN = 10,
} = {}) {
  const loaf = aggregateLoafAttribution(samples, { activeRouteTypes, topN })
  const domAndMemory = summarizeMemoryAndDomRetention({ samples, peaks, activeRouteTypes })
  const api = summarizeApiAttribution(samples, { activeRouteTypes })
  const slowestSamples = buildSlowestSamples(samples, { activeRouteTypes, topN: Math.min(5, topN) })

  return {
    loaf,
    cpuProfiles: {
      enabled: cpuProfileEnabled !== false,
      byRoute: cpuProfiles && typeof cpuProfiles === 'object' ? cpuProfiles : {},
    },
    domAndMemory,
    api,
    slowestSamples,
  }
}

function formatD1MaxCell(d1Max) {
  if (!d1Max || d1Max.count === 0) return 'n/a'
  const dur = fmtPair(d1Max.durMs)
  if (!d1Max.slowestDesc) return dur
  return `${dur} (\`${escapeMdCell(d1Max.slowestDesc)}\`)`
}

function formatStagesSummary(stages) {
  const entries = Object.entries(stages ?? {})
  if (entries.length === 0) return 'n/a'
  const parts = []
  for (const [name, stat] of entries) {
    if (!stat) continue
    const dur = stat.durMs?.n > 0 ? `${fmtNum(stat.durMs.p50)}/${fmtNum(stat.durMs.p95)}ms` : 'n/a'
    const countSuffix = stat.queryCount?.n > 0 ? ` (n=${fmtNum(stat.queryCount.p50, 0)}/${fmtNum(stat.queryCount.p95, 0)})` : ''
    const descSuffix = name === 'd1_max' && stat.slowestDesc ? ` (${escapeMdCell(stat.slowestDesc)})` : ''
    parts.push(`${escapeMdCell(name)}: ${dur}${countSuffix}${descSuffix}`)
  }
  return parts.join(', ') || 'n/a'
}

export function renderAttributionMarkdown(report) {
  const attribution = report?.attribution
  if (!attribution) return ''

  const routes = report.config?.routes ?? Object.keys(report.byRouteAndMode ?? {})
  const lines = []

  // 1. LoAF Phase Split & Top Scripts
  const loafPhaseRows = []
  for (const routeType of routes) {
    for (const mode of ['cold', 'warm']) {
      const cell = attribution.loaf?.byRouteAndMode?.[routeType]?.[mode]
      if (!cell || cell.entryCount === 0) continue
      loafPhaseRows.push(
        `| \`${routeType}\` | ${mode} | ${cell.entryCount} (${cell.renderEntryCount}r/${cell.nonRenderEntryCount}nr) | ${fmtPair(cell.scriptMs)} | ${fmtPair(cell.styleAndLayoutMs)} | ${fmtPair(cell.preLayoutRenderMs)} | ${fmtPair(cell.forcedStyleAndLayoutMs)} |`,
      )
    }
  }

  lines.push('## LoAF Phase Split & Top Offending Scripts', '')
  if (loafPhaseRows.length > 0) {
    lines.push(
      '| Route | Mode | LoAF Entries (render/non-render) | Script (ms P50/P95) | Style+Layout (ms P50/P95) | Pre-Layout Render (ms P50/P95) | Forced Layout (ms P50/P95) |',
      '|---|---|---:|---:|---:|---:|---:|',
      ...loafPhaseRows,
      '',
    )
  } else {
    lines.push('_No Long Animation Frames (LoAF) were recorded in completed samples._', '')
  }

  const topScripts = attribution.loaf?.topScripts ?? []
  if (topScripts.length > 0) {
    lines.push(
      '### Top LoAF Scripts / Invokers',
      '',
      '| Invoker / Function | Type | Source URL | Hits | Total (ms) | Max (ms) | Forced Layout (ms) |',
      '|---|---|---|---:|---:|---:|---:|',
    )
    for (const script of topScripts.slice(0, 10)) {
      const fnLabel = script.sourceFunctionName && script.invoker && script.sourceFunctionName !== script.invoker
        ? `${script.invoker} -> ${script.sourceFunctionName}`
        : (script.invoker || script.sourceFunctionName || '(anonymous)')
      lines.push(
        `| \`${escapeMdCell(fnLabel)}\` | ${escapeMdCell(script.invokerType, '-')} | \`${escapeMdCell(script.sourceURL, '-')}\` | ${script.count} | ${fmtNum(script.totalDurationMs)} | ${fmtNum(script.maxDurationMs)} | ${fmtNum(script.totalForcedLayoutMs)} |`,
      )
    }
    lines.push('')
  }

  // 2. Post-Measurement Diagnostic CPU Profiles
  lines.push('## Post-Measurement Diagnostic CPU Profiles (Top Hot Functions)', '')
  const cpuSection = attribution.cpuProfiles
  if (cpuSection?.enabled === false) {
    lines.push('_Diagnostic CPU profiling disabled via `--no-cpu-profile`. Timed samples ran unperturbed._', '')
  } else {
    lines.push('_Timed cold/warm samples ran strictly without `Profiler.start`. Each profile below reflects 1 dedicated warm diagnostic switch executed after timed samples completed._', '')
    const routeKeys = routes.filter(r => cpuSection?.byRoute?.[r])
    if (routeKeys.length === 0) {
      lines.push('_No diagnostic CPU profiles were captured._', '')
    } else {
      for (const routeType of routeKeys) {
        const prof = cpuSection.byRoute[routeType]
        if (!prof.ok) {
          lines.push(`- **\`${routeType}\`**: diagnostic CPU profile failed (${escapeMdCell(prof.error, 'unknown error')})`)
          continue
        }
        lines.push(
          `### Route \`${routeType}\` (switch ${fmtNum(prof.switchMs)}ms | active CPU ${fmtNum(prof.activeCpuMs)}ms / total ${fmtNum(prof.totalProfileMs)}ms | ${prof.sampleCount} samples)`,
          '',
        )
        if (Array.isArray(prof.hotFunctions) && prof.hotFunctions.length > 0) {
          lines.push(
            '| Function | Source | Self (ms) | Self % | Total (ms) | Hits |',
            '|---|---|---:|---:|---:|---:|',
          )
          for (const fn of prof.hotFunctions.slice(0, 10)) {
            const loc = fn.url
              ? `${escapeMdCell(fn.url)}${fn.lineNumber !== null && fn.lineNumber !== undefined ? `:${fn.lineNumber}` : ''}`
              : '-'
            lines.push(
              `| \`${escapeMdCell(fn.functionName)}\` | \`${loc}\` | ${fmtNum(fn.selfMs)} | ${fmtNum(fn.selfPct)}% | ${fmtNum(fn.totalMs)} | ${fn.hitCount} |`,
            )
          }
          lines.push('')
        } else {
          lines.push('_No active JS samples recorded in diagnostic profile._', '')
        }
      }
    }
  }

  // 3. DOM Region Breakdown & Memory / Listener Retention
  const domMem = attribution.domAndMemory
  lines.push('## DOM Region Breakdown & Memory / Listener Retention', '')
  if (domMem?.progression) {
    const p = domMem.progression
    lines.push(
      '| Metric | Initial | Peak | Final | Net Delta |',
      '|---|---:|---:|---:|---:|',
      `| JS Heap (MB) | ${fmtNum(p.jsHeapUsedMb.initial)} | ${fmtNum(p.jsHeapUsedMb.peak)} | ${fmtNum(p.jsHeapUsedMb.final)} | ${fmtDelta(p.jsHeapUsedMb.netDelta)} |`,
      `| DOM Nodes | ${fmtNum(p.domNodes.initial, 0)} | ${fmtNum(p.domNodes.peak, 0)} | ${fmtNum(p.domNodes.final, 0)} | ${fmtDelta(p.domNodes.netDelta, 0)} |`,
      `| CDP Nodes | ${fmtNum(p.cdpNodes.initial, 0)} | ${fmtNum(p.cdpNodes.peak, 0)} | ${fmtNum(p.cdpNodes.final, 0)} | ${fmtDelta(p.cdpNodes.netDelta, 0)} |`,
      `| JS Event Listeners | ${fmtNum(p.jsEventListeners.initial, 0)} | ${fmtNum(p.jsEventListeners.peak, 0)} | ${fmtNum(p.jsEventListeners.final, 0)} | ${fmtDelta(p.jsEventListeners.netDelta, 0)} |`,
      '',
    )
  }

  const domRows = []
  for (const routeType of routes) {
    for (const mode of ['cold', 'warm']) {
      const cell = domMem?.domBreakdown?.byRouteAndMode?.[routeType]?.[mode]
      if (!cell || cell.breakdownSampleCount === 0) continue
      const cols = DOM_REGION_NAMES.map(name => fmtNum(cell.regions?.[name]?.p50, 0))
      domRows.push(
        `| \`${routeType}\` | ${mode} | ${cols.join(' | ')} | ${fmtNum(cell.svgNodes?.p50, 0)} | ${fmtDelta(cell.jsHeapDeltaMb?.p50, 1)} | ${fmtDelta(cell.jsEventListenersDelta?.p50, 0)} |`,
      )
    }
  }
  if (domRows.length > 0) {
    lines.push(
      `| Route | Mode | ${DOM_REGION_NAMES.join(' | ')} | \`<svg>\` | Heap Δ P50 (MB) | Listeners Δ P50 |`,
      `|---|---|${DOM_REGION_NAMES.map(() => '---:').join('|')}|---:|---:|---:|`,
      ...domRows,
      '',
    )
  }

  const peakContainers = domMem?.domBreakdown?.peak?.topContainers ?? []
  if (peakContainers.length > 0) {
    lines.push(
      '### Peak DOM Heavy Containers',
      '',
      '| Container | Nodes | `<svg>` |',
      '|---|---:|---:|',
      ...peakContainers.slice(0, 8).map(c => `| \`${escapeMdCell(c.descriptor)}\` | ${c.nodes} | ${c.svgs} |`),
      '',
    )
  }

  // 4. API Endpoint Latency & Server-Timing Breakdown
  const endpoints = Object.entries(attribution.api?.byEndpoint ?? {})
  lines.push('## API Endpoint Latency & Server-Timing Breakdown', '')
  if (endpoints.length > 0) {
    lines.push(
      '| Endpoint | N | TTFB (ms P50/P95) | Download (ms P50/P95) | Transfer (B P50) | Server Total (ms P50/P95) | Net Overhead (ms P50/P95) | D1 Rows Read (P50/P95) | D1 Max (ms P50/P95) | Server-Timing Stages (P50/P95) |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---|---|',
    )
    for (const [key, stat] of endpoints.slice(0, 20)) {
      lines.push(
        `| \`${escapeMdCell(key)}\` | ${stat.count} | ${fmtPair(stat.ttfbMs)} | ${fmtPair(stat.downloadMs)} | ${fmtNum(stat.transferSize?.p50, 0)} | ${fmtPair(stat.serverTotalMs)} | ${fmtPair(stat.networkOverheadMs)} | ${fmtPair(stat.d1RowsRead, 0)} | ${formatD1MaxCell(stat.d1Max)} | ${formatStagesSummary(stat.stages)} |`,
      )
    }
    lines.push('')
  } else {
    lines.push('_No community API requests were captured during timed route switches._', '')
  }

  // 5. Slowest Samples / Outlier Drilldown
  const outlierRows = []
  for (const routeType of routes) {
    for (const mode of ['cold', 'warm']) {
      const list = attribution.slowestSamples?.[routeType]?.[mode] ?? []
      for (const item of list.slice(0, 3)) {
        const ep = item.slowestEndpoint
          ? `${item.slowestEndpoint.method} ${item.slowestEndpoint.endpoint} (${fmtNum(item.slowestEndpoint.ttfbMs)}ms)`
          : 'n/a'
        outlierRows.push(
          `| \`${routeType}\` | ${mode} | #${item.sampleIndex ?? '-'} | \`${escapeMdCell(item.targetId)}\` | ${fmtNum(item.clickToInteractiveMs)} | ${fmtNum(item.inpMs)} | ${fmtNum(item.loafMaxMs)} | ${fmtNum(item.apiTtfbMaxMs)} | \`${escapeMdCell(ep)}\` |`,
        )
      }
    }
  }
  lines.push('## Slowest Samples / Outlier Drilldown', '')
  if (outlierRows.length > 0) {
    lines.push(
      '| Route | Mode | Sample | Target | Click->Interactive (ms) | INP (ms) | LoAF Max (ms) | API TTFB Max (ms) | Slowest API Endpoint |',
      '|---|---|---|---|---:|---:|---:|---:|---|',
      ...outlierRows,
      '',
    )
  } else {
    lines.push('_No outlier samples available._', '')
  }

  return lines.join('\n')
}
