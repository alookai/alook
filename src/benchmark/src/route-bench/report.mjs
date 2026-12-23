import { finiteNumbers, summarizeMetric } from './attribution-sanitize.mjs'
import { buildRouteBenchAttribution, renderAttributionMarkdown } from './attribution-report.mjs'
import { summarizeSwitchNetwork } from './browser-observer.mjs'
import { ROUTE_BENCH_BUDGETS, ROUTE_BENCH_MODES, ROUTE_TYPES } from './constants.mjs'

function fmtPair(dist, decimals = 1) {
  if (!dist || dist.n === 0 || !Number.isFinite(dist.p50) || !Number.isFinite(dist.p95)) return 'n/a'
  return `${dist.p50.toFixed(decimals)} / ${dist.p95.toFixed(decimals)}`
}

function fmtNum(value, decimals = 1) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(decimals) : 'n/a'
}

function resolveSampleNetwork(sample) {
  if (
    typeof sample.apiRequestCount === 'number'
    && typeof sample.duplicateRequestCount === 'number'
  ) {
    return {
      apiRequestCount: sample.apiRequestCount,
      duplicateRequestCount: sample.duplicateRequestCount,
      sequentialWaterfallMs: sample.sequentialWaterfallMs ?? null,
      d1RowsRead: sample.d1RowsRead ?? null,
    }
  }
  return summarizeSwitchNetwork(sample.apiRequests ?? [])
}

export function evaluateRouteBenchBudget(byRouteAndMode, {
  mobile = false,
  enforceBudget = false,
  budgetOverrides = null,
} = {}) {
  const profile = mobile ? 'mobile' : 'desktop'
  const thresholds = {
    ...ROUTE_BENCH_BUDGETS[profile],
    ...(budgetOverrides && typeof budgetOverrides === 'object' ? budgetOverrides : {}),
  }
  const violations = []
  let evaluatedCells = 0

  for (const [routeType, modesObj] of Object.entries(byRouteAndMode ?? {})) {
    for (const [mode, cell] of Object.entries(modesObj ?? {})) {
      if (!cell || cell.succeeded === 0) continue
      evaluatedCells += 1
      const ctiP95 = cell.clickToInteractiveMs?.p95
      const loafP95 = cell.loafMaxMs?.p95
      const dupMax = cell.duplicateRequestCount?.max

      const ctiLimit = mode === 'warm'
        ? thresholds.maxWarmClickToInteractiveP95Ms
        : mode === 'warm-reload'
          ? thresholds.maxWarmReloadClickToInteractiveP95Ms
          : thresholds.maxColdClickToInteractiveP95Ms
      if (typeof ctiLimit === 'number' && typeof ctiP95 === 'number' && ctiP95 > ctiLimit) {
        violations.push(
          `[${routeType}/${mode}] Click->Interactive P95 ${ctiP95.toFixed(1)}ms exceeds ${ctiLimit}ms`,
        )
      }

      const loafLimit = mode === 'warm'
        ? thresholds.maxWarmLoafP95Ms
        : thresholds.maxColdLoafP95Ms
      if (typeof loafLimit === 'number' && typeof loafP95 === 'number' && loafP95 > loafLimit) {
        violations.push(
          `[${routeType}/${mode}] LoAF Max P95 ${loafP95.toFixed(1)}ms exceeds ${loafLimit}ms`,
        )
      }

      if (
        typeof thresholds.maxDuplicateRequestsPerSwitch === 'number'
        && typeof dupMax === 'number'
        && dupMax > thresholds.maxDuplicateRequestsPerSwitch
      ) {
        violations.push(
          `[${routeType}/${mode}] Duplicate requests max ${dupMax} exceeds ${thresholds.maxDuplicateRequestsPerSwitch}`,
        )
      }
    }
  }

  if (evaluatedCells === 0) {
    violations.push('No successful samples available to evaluate route-bench performance budget')
  }

  return {
    enforced: enforceBudget === true,
    profile,
    thresholds,
    evaluatedCells,
    passed: violations.length === 0,
    violations,
  }
}

export function summarizeRouteBench({
  metadata,
  samples = [],
  peaks = null,
  cpuProfiles = null,
  cpuProfileEnabled,
  status,
  error = null,
  failedAt = null,
  completedSamples,
  expectedSamples,
}) {
  const safeSamples = Array.isArray(samples) ? samples : []
  const byRouteAndMode = {}
  const activeRouteTypes = metadata.config?.routes ?? ROUTE_TYPES

  for (const routeType of activeRouteTypes) {
    byRouteAndMode[routeType] = {}
    for (const mode of ROUTE_BENCH_MODES) {
      const group = safeSamples.filter(s => s.routeType === routeType && s.mode === mode)
      if (mode === 'warm-reload' && group.length === 0) continue
      const ok = group.filter(s => s.ok)
      const failed = group.length - ok.length

      const allApiTtfbs = []
      const criticalApiTtfbs = []
      const apiCounts = []
      const duplicateCounts = []
      const waterfalls = []
      const d1RowsReads = []

      for (const sample of ok) {
        if (typeof sample.apiTtfbMaxMs === 'number' && Number.isFinite(sample.apiTtfbMaxMs)) {
          criticalApiTtfbs.push(sample.apiTtfbMaxMs)
        }
        for (const req of sample.apiRequests ?? []) {
          if (req.category !== 'static' && typeof req.ttfbMs === 'number' && Number.isFinite(req.ttfbMs)) {
            allApiTtfbs.push(req.ttfbMs)
          }
        }
        const net = resolveSampleNetwork(sample)
        apiCounts.push(net.apiRequestCount)
        duplicateCounts.push(net.duplicateRequestCount)
        if (typeof net.sequentialWaterfallMs === 'number' && Number.isFinite(net.sequentialWaterfallMs)) {
          waterfalls.push(net.sequentialWaterfallMs)
        }
        if (typeof net.d1RowsRead === 'number' && Number.isFinite(net.d1RowsRead)) {
          d1RowsReads.push(net.d1RowsRead)
        }
      }

      byRouteAndMode[routeType][mode] = {
        attempted: group.length,
        succeeded: ok.length,
        failed,
        apiTtfbMs: summarizeMetric(criticalApiTtfbs),
        apiRequestTtfbMs: summarizeMetric(allApiTtfbs),
        apiRequestCount: summarizeMetric(apiCounts),
        duplicateRequestCount: summarizeMetric(duplicateCounts),
        sequentialWaterfallMs: summarizeMetric(waterfalls),
        d1RowsRead: summarizeMetric(d1RowsReads),
        clickToPaintMs: summarizeMetric(ok.map(s => s.clickToPaintMs)),
        inpMs: summarizeMetric(ok.map(s => s.inpMs)),
        loafMaxMs: summarizeMetric(ok.map(s => s.loafMaxMs)),
        loafBlockingMs: summarizeMetric(ok.map(s => s.loafBlockingMs)),
        clickToInteractiveMs: summarizeMetric(ok.map(s => s.clickToInteractiveMs)),
        jsHeapUsedMb: summarizeMetric(ok.map(s => s.afterMetrics?.jsHeapUsedMb)),
        jsHeapDeltaMb: summarizeMetric(ok.map(s => s.heapDeltaMb)),
        domNodes: summarizeMetric(ok.map(s => s.afterMetrics?.domNodes)),
        domNodesDelta: summarizeMetric(ok.map(s => s.domNodesDelta)),
      }
    }
  }

  const budget = evaluateRouteBenchBudget(byRouteAndMode, {
    mobile: metadata.config?.mobile === true,
    enforceBudget: metadata.config?.enforceBudget === true,
    budgetOverrides: metadata.config?.budgetOverrides ?? null,
  })

  const allOk = safeSamples.filter(s => s.ok)
  const totalFailed = safeSamples.length - allOk.length
  const pageErrors = metadata.pageErrors ?? 0
  const resolvedError = typeof error === 'string' && error.trim().length > 0 ? error.trim() : null
  const budgetFailed = budget.enforced && !budget.passed
  const resolvedStatus = status ?? (resolvedError || totalFailed > 0 || pageErrors > 0 || budgetFailed ? 'failed' : 'passed')
  const resolvedCompleted = typeof completedSamples === 'number' ? completedSamples : safeSamples.length
  const resolvedExpected = typeof expectedSamples === 'number'
    ? expectedSamples
    : (metadata.config?.expectedSamples ?? safeSamples.length)

  const peakJsHeapUsedMb = peaks?.peakJsHeapUsedMb
    ?? (finiteNumbers(allOk.map(s => s.afterMetrics?.jsHeapUsedMb)).length
      ? Math.max(...finiteNumbers(allOk.map(s => s.afterMetrics?.jsHeapUsedMb)))
      : null)
  const peakDomNodes = peaks?.peakDomNodes
    ?? (finiteNumbers(allOk.map(s => s.afterMetrics?.domNodes)).length
      ? Math.max(...finiteNumbers(allOk.map(s => s.afterMetrics?.domNodes)))
      : null)
  const peakCdpNodes = peaks?.peakCdpNodes
    ?? (finiteNumbers(allOk.map(s => s.afterMetrics?.cdpNodes)).length
      ? Math.max(...finiteNumbers(allOk.map(s => s.afterMetrics?.cdpNodes)))
      : null)
  const peakJsEventListeners = peaks?.peakJsEventListeners
    ?? (finiteNumbers(allOk.map(s => s.afterMetrics?.jsEventListeners)).length
      ? Math.max(...finiteNumbers(allOk.map(s => s.afterMetrics?.jsEventListeners)))
      : null)

  const resolvedCpuProfileEnabled = typeof cpuProfileEnabled === 'boolean'
    ? cpuProfileEnabled
    : metadata.config?.cpuProfile !== false

  const attribution = buildRouteBenchAttribution({
    samples: safeSamples,
    cpuProfiles,
    cpuProfileEnabled: resolvedCpuProfileEnabled,
    peaks,
    activeRouteTypes,
  })

  return {
    schemaVersion: 1,
    kind: 'high-cardinality-route-bench',
    status: resolvedStatus,
    error: resolvedError,
    failedAt: failedAt ?? null,
    completedSamples: resolvedCompleted,
    expectedSamples: resolvedExpected,
    runId: metadata.runId,
    startedAt: metadata.startedAt,
    finishedAt: metadata.finishedAt,
    elapsedMs: metadata.elapsedMs,
    config: metadata.config,
    dataset: metadata.dataset,
    runner: metadata.runner,
    totals: {
      attempted: safeSamples.length,
      succeeded: allOk.length,
      failed: totalFailed,
      pageErrors,
    },
    resources: {
      peakJsHeapUsedMb,
      peakDomNodes,
      peakCdpNodes,
      peakJsEventListeners,
      initialJsHeapUsedMb: peaks?.initialJsHeapUsedMb ?? null,
      finalJsHeapUsedMb: peaks?.finalJsHeapUsedMb ?? null,
      initialDomNodes: peaks?.initialDomNodes ?? null,
      finalDomNodes: peaks?.finalDomNodes ?? null,
      initialCdpNodes: peaks?.initialCdpNodes ?? null,
      finalCdpNodes: peaks?.finalCdpNodes ?? null,
      initialJsEventListeners: peaks?.initialJsEventListeners ?? null,
      finalJsEventListeners: peaks?.finalJsEventListeners ?? null,
    },
    byRouteAndMode,
    budget,
    attribution,
  }
}

function formatFailedAt(failedAt) {
  if (!failedAt || typeof failedAt !== 'object') return ''
  const parts = []
  if (failedAt.phase) parts.push(`phase=${failedAt.phase}`)
  if (failedAt.routeType) parts.push(`route=${failedAt.routeType}`)
  if (failedAt.mode) parts.push(`mode=${failedAt.mode}`)
  if (typeof failedAt.sampleIndex === 'number') parts.push(`sample=${failedAt.sampleIndex}`)
  if (failedAt.targetId) parts.push(`target=${failedAt.targetId}`)
  return parts.join(', ')
}

export function routeBenchMarkdown(report) {
  const routes = report.config?.routes ?? Object.keys(report.byRouteAndMode ?? {})
  const completedSamples = report.completedSamples ?? report.totals.attempted
  const expectedSamples = report.expectedSamples ?? report.totals.attempted
  const isFailed = report.status === 'failed' || Boolean(report.error)
  const profileLabel = report.config?.mobile ? `mobile (${report.config?.networkProfile ?? 'fast-4g'}, 4x CPU)` : 'desktop'
  const lines = [
    '# High-Cardinality Route-Switch Benchmark',
    '',
  ]

  if (isFailed) {
    const failedAtText = formatFailedAt(report.failedAt)
    lines.push(
      '> [!CAUTION]',
      `> **Status: FAILED** — Completed ${completedSamples}/${expectedSamples} samples${failedAtText ? ` (${failedAtText})` : ''}.`,
    )
    if (report.error) {
      lines.push('>', `> **Error**: ${report.error.replaceAll('\n', ' ')}`)
    }
    if (report.budget && !report.budget.passed) {
      lines.push('>', `> **Budget Violations**: ${report.budget.violations.length}`)
    }
    lines.push('')
  }

  lines.push(
    `- **Status**: \`${report.status ?? (isFailed ? 'failed' : 'passed')}\` | **Profile**: \`${profileLabel}\` | **Target**: \`${report.config.baseUrl}\` | **Scale**: \`${report.config.scale}\` | **Run ID**: \`${report.runId}\``,
    `- **Dataset**: ${report.dataset.servers} servers, ${report.dataset.hotServerChannels} hot-server channels, ${report.dataset.hotForumPosts} hot-forum posts (${report.dataset.channelsAndPostsTotal} channels+posts), ${report.dataset.dms} DMs, ${report.dataset.textThreads} threads, ${report.dataset.hotMessagesPerTarget} msgs/hot target`,
    `- **Samples**: ${report.totals.succeeded}/${report.totals.attempted} passed (${completedSamples}/${expectedSamples} completed, ${report.totals.failed} failed, ${report.totals.pageErrors} page errors) | **Duration**: ${(report.elapsedMs / 1000).toFixed(1)}s`,
    `- **Peak Resources**: JS Heap ${fmtNum(report.resources.peakJsHeapUsedMb, 1)} MB (init ${fmtNum(report.resources.initialJsHeapUsedMb, 1)} -> final ${fmtNum(report.resources.finalJsHeapUsedMb, 1)} MB) | DOM Nodes ${fmtNum(report.resources.peakDomNodes, 0)} (CDP Nodes peak ${fmtNum(report.resources.peakCdpNodes, 0)})`,
    '',
    '## Route-Switch Latency & Responsiveness (P50 / P95)',
    '',
  )

  const tableRows = []
  for (const routeType of routes) {
    for (const mode of ROUTE_BENCH_MODES) {
      const cell = report.byRouteAndMode?.[routeType]?.[mode]
      if (!cell || cell.attempted === 0) continue
      tableRows.push(
        `| \`${routeType}\` | ${mode} | ${cell.succeeded}/${cell.attempted} | ${fmtPair(cell.apiTtfbMs)} | ${fmtPair(cell.clickToPaintMs)} | ${fmtPair(cell.inpMs)} | ${fmtPair(cell.loafMaxMs)} | ${fmtPair(cell.clickToInteractiveMs)} | ${fmtPair(cell.apiRequestCount, 0)} | ${fmtNum(cell.duplicateRequestCount?.max, 0)} | ${fmtPair(cell.sequentialWaterfallMs)} | ${fmtPair(cell.d1RowsRead, 0)} | ${fmtPair(cell.jsHeapUsedMb)} | ${fmtPair(cell.domNodes, 0)} |`,
      )
    }
  }

  if (tableRows.length > 0) {
    lines.push(
      '| Route | Mode | N | API/D1 TTFB (ms) | Click->Paint (ms) | INP (ms) | LoAF Max (ms) | Click->Interactive (ms) | API Reqs | Dup Max | Waterfall (ms) | D1 Rows Read | JS Heap (MB) | DOM Nodes |',
      '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
      ...tableRows,
    )
  } else {
    lines.push('_No completed route-switch samples were recorded before run termination._')
  }

  if (report.budget) {
    lines.push(
      '',
      '## Performance Budget Gate',
      '',
      `- **Enforced**: \`${report.budget.enforced}\` | **Profile**: \`${report.budget.profile}\` | **Result**: \`${report.budget.passed ? 'PASS' : 'FAIL'}\``,
    )
    if (report.budget.violations.length > 0) {
      for (const v of report.budget.violations) {
        lines.push(`- ${v}`)
      }
    }
  }

  lines.push(
    '',
    'Percentiles use nearest-rank over successful samples. Event Timing (INP) and LoAF entries are filtered strictly to `entry.startTime >= clickTs` per switch.',
    '',
  )

  const attributionMd = renderAttributionMarkdown(report)
  if (attributionMd) {
    lines.push(attributionMd)
  }

  return lines.join('\n')
}
