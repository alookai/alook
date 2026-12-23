import { round2 } from '../route-bench/attribution-sanitize.mjs'
import { SCROLL_BENCH_BUDGETS, SCROLL_BENCH_LEGS } from './constants.mjs'
import { summarizeDistributionWithP99 } from './frame-metrics.mjs'
import { CPU_BUCKET_NAMES } from './profiler.mjs'

export const SCROLL_BENCH_ATTRIBUTION_LIMITS = Object.freeze([
  'Control also rolls <NumberTicker> continuously during active scroll-up and scroll-down legs (belowCount changes on every wheel sweep). Therefore a small Arrivals - Control delta does NOT exonerate <NumberTicker>; always inspect absolute Control and Arrivals metrics plus the stationary-hold phase alongside paired deltas.',
  'Live arrivals bundle multiple coupled subsystems: WebSocket frame decode, TanStack DB/Query cache updates (projectCommunityWsEventToDb + appendContiguousTailMessageToWindow), MessageList array/scroll bookkeeping (useConversationScroll.syncLayout + syncIndicators + read observer), ScrollControl/<NumberTicker> WAAPI + Shadow DOM layout reads, and paint/mask invalidation. Confirming a single root cause requires targeted follow-up A/B isolation.',
  'Headless Linux (GitHub Actions ubuntu-latest) uses software rasterization (SwiftShader/Skia CPU) and software DelayBasedTimeSource (~60 Hz) rather than hardware GPU compositing or physical 60/120 Hz ProMotion/VRR display vsync, and cannot reproduce WebKit/WKWebView compositing.',
  'Separate post-timed CDP Tracing (especially stack capture) and V8 CPU Profiler passes add observer overhead and capture single runs; use them for proportional bucket attribution rather than direct wall-time comparison against timed runs.',
  'Staging edge/DO network jitter varies exact WS arrival timing across runs, which can shift whether an arrival overlaps an active wheel frame or lands in an idle gap.',
  'Lazy async embed images (<RemoteContentImage loading="lazy" decoding="async">) populate Blink decoded-image cache during warmup; counterbalanced pairs control drift across pairs but do not measure cold first-ever decode.',
  'Timed sweeps deliberately remain inside a bounded non-evicting window (<= 5 pages, hasMoreNewer === false, mode === "scroll") so <NumberTicker> remains mounted; deep-history pagination/eviction (> 8 pages, mode === "jump") is out of scope.',
  'Production Staging JS chunks are minified; V8 CPU frames outside recognizable library/runtime symbols are reported explicitly under unclassified-minified with chunk:line:col coordinates for offline source-map symbolication.',
])

function fmtNum(val, decimals = 1) {
  return typeof val === 'number' && Number.isFinite(val) ? val.toFixed(decimals) : 'n/a'
}

function fmtSigned(val, decimals = 1) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 'n/a'
  return `${val > 0 ? '+' : ''}${val.toFixed(decimals)}`
}

function fmtTriplet(dist, decimals = 1) {
  if (!dist || dist.n === 0) return 'n/a'
  return `${fmtNum(dist.p50, decimals)} / ${fmtNum(dist.p95, decimals)} / ${fmtNum(dist.max, decimals)}`
}

function extractLegMetric(sample, legName, readFn) {
  const leg = sample?.legs?.[legName]
  if (!leg) return null
  const val = readFn(leg)
  return typeof val === 'number' && Number.isFinite(val) ? val : null
}

function summarizeLegForCondition(samples, legName) {
  const legSamples = samples.filter(s => s?.ok && s.legs?.[legName])
  const pick = (fn) => summarizeDistributionWithP99(legSamples.map(s => extractLegMetric(s, legName, fn)))
  return {
    n: legSamples.length,
    durationMs: pick(l => l.durationMs),
    frameIntervalP50Ms: pick(l => l.frameMetrics?.frameIntervalMs?.p50),
    frameIntervalP95Ms: pick(l => l.frameMetrics?.frameIntervalMs?.p95),
    frameIntervalP99Ms: pick(l => l.frameMetrics?.frameIntervalMs?.p99),
    frameIntervalMaxMs: pick(l => l.frameMetrics?.frameIntervalMs?.max),
    estimatedDroppedFrames: pick(l => l.frameMetrics?.estimatedDroppedFrames),
    droppedFrameRatio: pick(l => l.frameMetrics?.droppedFrameRatio),
    jankFramesOver25ms: pick(l => l.frameMetrics?.jankFramesOver25ms),
    jankFramesOver50ms: pick(l => l.frameMetrics?.jankFramesOver50ms),
    loafCount: pick(l => l.loafCount),
    loafTotalMs: pick(l => l.loafTotalMs),
    loafMaxMs: pick(l => l.loafMaxMs),
    loafBlockingMs: pick(l => l.loafBlockingMs),
    loafStyleAndLayoutMs: pick(l => l.loafAttribution?.phaseTotals?.styleAndLayoutMs),
    loafScriptMs: pick(l => l.loafAttribution?.phaseTotals?.scriptMs),
    loafForcedLayoutMs: pick(l => l.loafAttribution?.phaseTotals?.forcedStyleAndLayoutMs),
    layoutCountDelta: pick(l => l.cdpDeltas?.layoutCountDelta),
    layoutDurationMsDelta: pick(l => l.cdpDeltas?.layoutDurationMsDelta),
    recalcStyleCountDelta: pick(l => l.cdpDeltas?.recalcStyleCountDelta),
    recalcStyleDurationMsDelta: pick(l => l.cdpDeltas?.recalcStyleDurationMsDelta),
    scriptDurationMsDelta: pick(l => l.cdpDeltas?.scriptDurationMsDelta),
    taskDurationMsDelta: pick(l => l.cdpDeltas?.taskDurationMsDelta),
    actualScrollDeltaPx: pick(l => l.actualScrollDeltaPx),
    returnStartDistanceFromEndPx: pick(l => l.returnStartDistanceFromEndPx),
    historyPaginationRequests: pick(l => l.historyPaginationRequests),
    blankFrameCount: pick(l => l.blankFrameCount),
    observedIframeCount: pick(l => l.observedIframeCount),
    iframeRemountCount: pick(l => l.iframeRemountCount),
  }
}

export function evaluateScrollBenchBudget(byLeg, {
  paginationJump = null,
  mobile = false,
  enforceBudget = false,
  budgetOverrides = null,
} = {}) {
  const profile = mobile ? 'mobile' : 'desktop'
  const thresholds = {
    ...SCROLL_BENCH_BUDGETS[profile],
    ...(budgetOverrides && typeof budgetOverrides === 'object' ? budgetOverrides : {}),
  }
  const violations = []
  let evaluatedCells = 0
  let maxObservedIframes = 0

  for (const legName of ['scroll-up', 'scroll-down']) {
    for (const cond of ['control', 'arrivals']) {
      const cell = byLeg?.[legName]?.[cond]
      if (!cell || cell.n === 0) continue
      evaluatedCells += 1
      const frameP95 = cell.frameIntervalP95Ms?.p95
      const loafMax = cell.loafMaxMs?.max
      const blankMax = cell.blankFrameCount?.max
      const observedIframes = cell.observedIframeCount?.max ?? 0
      const iframeRemountMax = cell.iframeRemountCount?.max
      if (typeof observedIframes === 'number' && observedIframes > maxObservedIframes) {
        maxObservedIframes = observedIframes
      }

      if (typeof thresholds.maxFrameIntervalP95Ms === 'number' && typeof frameP95 === 'number' && frameP95 > thresholds.maxFrameIntervalP95Ms) {
        violations.push(`[${legName}/${cond}] Frame interval P95 ${frameP95.toFixed(1)}ms exceeds ${thresholds.maxFrameIntervalP95Ms}ms`)
      }
      if (typeof thresholds.maxLoafMaxMs === 'number' && typeof loafMax === 'number' && loafMax > thresholds.maxLoafMaxMs) {
        violations.push(`[${legName}/${cond}] LoAF max ${loafMax.toFixed(1)}ms exceeds ${thresholds.maxLoafMaxMs}ms`)
      }
      if (typeof thresholds.maxBlankFrames === 'number' && typeof blankMax === 'number' && blankMax > thresholds.maxBlankFrames) {
        violations.push(`[${legName}/${cond}] Blank frames max ${blankMax} exceeds ${thresholds.maxBlankFrames}`)
      }
      if (typeof thresholds.maxIframeRemounts === 'number' && typeof iframeRemountMax === 'number' && iframeRemountMax > thresholds.maxIframeRemounts) {
        violations.push(`[${legName}/${cond}] Iframe remounts max ${iframeRemountMax} exceeds ${thresholds.maxIframeRemounts}`)
      }
    }
  }

  if (evaluatedCells === 0) {
    violations.push('No successful scroll samples available to evaluate performance budget')
  } else if (thresholds.requireHtmlPreview === true && maxObservedIframes < 1) {
    violations.push('No HTML preview <iframe> was observed during scroll legs; refusing vacuous iframeRemountCount=0 pass')
  }

  if (paginationJump) {
    if (!paginationJump.ok) {
      violations.push(`[pagination-prepend] Anchor verification failed (${paginationJump.reason ?? 'unknown'})`)
    } else if (
      typeof thresholds.maxScrollJumpPx === 'number'
      && typeof paginationJump.scrollJumpPx === 'number'
      && paginationJump.scrollJumpPx > thresholds.maxScrollJumpPx
    ) {
      violations.push(
        `[pagination-prepend] Scroll jump ${paginationJump.scrollJumpPx.toFixed(2)}px exceeds ${thresholds.maxScrollJumpPx}px`,
      )
    }
  }

  return {
    enforced: enforceBudget === true,
    profile,
    thresholds,
    evaluatedCells,
    maxObservedIframes,
    passed: violations.length === 0,
    violations,
  }
}

function summarizePairedDeltas(samples, legName) {
  const byPair = new Map()
  for (const s of samples) {
    if (!s?.ok || typeof s.pairIndex !== 'number' || s.pairIndex < 0) continue
    let pair = byPair.get(s.pairIndex)
    if (!pair) {
      pair = { control: null, arrivals: null }
      byPair.set(s.pairIndex, pair)
    }
    if (s.condition === 'control') pair.control = s
    else if (s.condition === 'arrivals') pair.arrivals = s
  }

  const matched = [...byPair.values()].filter(p => p.control && p.arrivals)
  const deltaMetric = (readFn) => {
    const deltas = []
    let arrivalsHigher = 0
    for (const pair of matched) {
      const c = extractLegMetric(pair.control, legName, readFn)
      const a = extractLegMetric(pair.arrivals, legName, readFn)
      if (c === null || a === null) continue
      const diff = round2(a - c)
      deltas.push(diff)
      if (diff > 0) arrivalsHigher += 1
    }
    const dist = summarizeDistributionWithP99(deltas)
    return {
      pairs: deltas.length,
      medianDelta: dist.p50,
      meanDelta: dist.mean,
      minDelta: dist.min,
      maxDelta: dist.max,
      arrivalsHigherCount: arrivalsHigher,
    }
  }

  return {
    matchedPairs: matched.length,
    frameIntervalP95Ms: deltaMetric(l => l.frameMetrics?.frameIntervalMs?.p95),
    estimatedDroppedFrames: deltaMetric(l => l.frameMetrics?.estimatedDroppedFrames),
    droppedFrameRatio: deltaMetric(l => l.frameMetrics?.droppedFrameRatio),
    loafTotalMs: deltaMetric(l => l.loafTotalMs),
    loafMaxMs: deltaMetric(l => l.loafMaxMs),
    loafBlockingMs: deltaMetric(l => l.loafBlockingMs),
    layoutDurationMsDelta: deltaMetric(l => l.cdpDeltas?.layoutDurationMsDelta),
    recalcStyleDurationMsDelta: deltaMetric(l => l.cdpDeltas?.recalcStyleDurationMsDelta),
    scriptDurationMsDelta: deltaMetric(l => l.cdpDeltas?.scriptDurationMsDelta),
    durationMs: deltaMetric(l => l.durationMs),
  }
}

export function summarizeScrollBench({
  metadata,
  samples = [],
  profiles = null,
  status,
  error = null,
}) {
  const safeSamples = Array.isArray(samples) ? samples : []
  const okSamples = safeSamples.filter(s => s?.ok)
  const failedSamples = safeSamples.length - okSamples.length
  const pageErrors = metadata.pageErrors ?? 0
  const resolvedError = typeof error === 'string' && error.trim().length > 0 ? error.trim() : null
  const resolvedStatus = status ?? (resolvedError || failedSamples > 0 || pageErrors > 0 ? 'failed' : 'passed')

  const controlSamples = okSamples.filter(s => s.condition === 'control')
  const arrivalsSamples = okSamples.filter(s => s.condition === 'arrivals')

  const byLeg = {}
  for (const legName of SCROLL_BENCH_LEGS) {
    byLeg[legName] = {
      control: summarizeLegForCondition(controlSamples, legName),
      arrivals: summarizeLegForCondition(arrivalsSamples, legName),
      pairedDelta: summarizePairedDeltas(okSamples, legName),
    }
  }

  const paginationJump = metadata.environment?.paginationJump ?? null
  const budget = evaluateScrollBenchBudget(byLeg, {
    paginationJump,
    mobile: metadata.config?.mobile === true,
    enforceBudget: metadata.config?.enforceBudget === true,
    budgetOverrides: metadata.config?.budgetOverrides ?? null,
  })
  const budgetFailed = budget.enforced && !budget.passed
  const finalStatus = status ?? (resolvedError || failedSamples > 0 || pageErrors > 0 || budgetFailed ? 'failed' : 'passed')

  const traceDataLoss = Boolean(
    profiles?.tracing?.control?.summary?.dataLossOccurred
    || profiles?.tracing?.arrivals?.summary?.dataLossOccurred,
  )

  return {
    schemaVersion: 1,
    kind: 'staging-scroll-benchmark',
    status: finalStatus,
    error: resolvedError,
    runId: metadata.runId,
    startedAt: metadata.startedAt,
    finishedAt: metadata.finishedAt,
    elapsedMs: metadata.elapsedMs,
    config: metadata.config,
    environment: metadata.environment,
    fixture: metadata.fixture,
    runner: metadata.runner,
    totals: {
      attempted: safeSamples.length,
      succeeded: okSamples.length,
      failed: failedSamples,
      controlSucceeded: controlSamples.length,
      arrivalsSucceeded: arrivalsSamples.length,
      pageErrors,
      wsDrops: metadata.wsDrops ?? 0,
    },
    byLeg,
    paginationJump,
    budget,
    profiling: {
      enabled: profiles?.enabled !== false,
      traceDataLossOccurred: traceDataLoss,
      tracing: {
        control: profiles?.tracing?.control ?? null,
        arrivals: profiles?.tracing?.arrivals ?? null,
      },
      cpu: {
        control: profiles?.cpu?.control ?? null,
        arrivals: profiles?.cpu?.arrivals ?? null,
        arrivalsStationaryHold: profiles?.cpu?.arrivalsStationaryHold ?? null,
      },
    },
    attributionLimits: [...SCROLL_BENCH_ATTRIBUTION_LIMITS],
  }
}

export function scrollBenchMarkdown(report) {
  const lines = [
    '# Staging History-Scroll & Rolling Count Benchmark',
    '',
  ]

  if (report.status === 'failed' || report.error) {
    lines.push(
      '> [!CAUTION]',
      `> **Status: FAILED** — ${report.totals.succeeded}/${report.totals.attempted} runs passed (${report.totals.pageErrors} page errors).`,
    )
    if (report.error) {
      lines.push('>', `> **Error**: ${report.error.replaceAll('\n', ' ')}`)
    }
    lines.push('')
  }

  lines.push(
    `- **Status**: \`${report.status}\` | **Target**: \`${report.config?.baseUrl ?? 'n/a'}\` | **Channel**: \`${report.config?.channelId ?? 'n/a'}\` | **Run ID**: \`${report.runId}\``,
    `- **Schedule**: ${report.config?.pairs ?? 0} counterbalanced pairs (${report.totals.controlSucceeded} control / ${report.totals.arrivalsSucceeded} arrivals passed) | **Effective Wheel Steps**: ${report.environment?.effectiveWheelSteps ?? 'n/a'} (requested ${report.config?.wheelSteps ?? 'n/a'}) | **Arrival Interval**: ${report.config?.arrivalIntervalMs ?? 'n/a'} ms`,
    `- **Frame Budget Calibration**: ${fmtNum(report.environment?.frameCalibration?.nominalFrameBudgetMs, 2)} ms (observed median ${fmtNum(report.environment?.frameCalibration?.observedMedianMs, 2)} ms) | **Fixed Start Anchor**: scrollTop=${report.environment?.anchorGeometry?.fixedStartTop ?? 'n/a'}px | **Duration**: ${fmtNum((report.elapsedMs ?? 0) / 1000, 1)}s`,
    '',
    '## Absolute Metrics by Leg (Control vs Arrivals — P50 / P95 / Max)',
    '',
    '| Leg | Condition | N | Frame P95 (ms) | Dropped Frames | LoAF Total (ms) | LoAF Max (ms) | Blank Frames | Iframe Remounts | Layout Dur (ms) | Style Recalc (ms) | Scroll Δ (px) |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  )

  for (const legName of SCROLL_BENCH_LEGS) {
    for (const cond of ['control', 'arrivals']) {
      const cell = report.byLeg?.[legName]?.[cond]
      if (!cell || cell.n === 0) continue
      lines.push(
        `| \`${legName}\` | ${cond} | ${cell.n} | ${fmtTriplet(cell.frameIntervalP95Ms)} | ${fmtTriplet(cell.estimatedDroppedFrames, 0)} | ${fmtTriplet(cell.loafTotalMs)} | ${fmtTriplet(cell.loafMaxMs)} | ${fmtNum(cell.blankFrameCount?.max, 0)} | ${fmtNum(cell.iframeRemountCount?.max, 0)} | ${fmtTriplet(cell.layoutDurationMsDelta)} | ${fmtTriplet(cell.recalcStyleDurationMsDelta)} | ${fmtNum(cell.actualScrollDeltaPx?.p50, 0)} |`,
      )
    }
  }

  if (report.paginationJump) {
    lines.push(
      '',
      '## Pagination Scroll-Jump Oracle',
      '',
      `- **OK**: \`${report.paginationJump.ok}\` | **Anchor**: \`${report.paginationJump.anchorMessageId ?? 'n/a'}\` | **Scroll Jump**: ${fmtNum(report.paginationJump.scrollJumpPx, 2)} px | **Prepended Rows**: ${report.paginationJump.prependedRows ?? 'n/a'}`,
    )
  }

  if (report.budget) {
    lines.push(
      '',
      '## Performance Budget Gate',
      '',
      `- **Enforced**: \`${report.budget.enforced}\` | **Profile**: \`${report.budget.profile}\` | **Result**: \`${report.budget.passed ? 'PASS' : 'FAIL'}\``,
    )
    for (const v of report.budget.violations ?? []) {
      lines.push(`- ${v}`)
    }
  }

  lines.push(
    '',
    '## Within-Pair Deltas (Arrivals − Control)',
    '',
    '| Leg | Pairs | Frame P95 Δ Median (ms) | Dropped Frames Δ Median | LoAF Total Δ Median (ms) | LoAF Max Δ Median (ms) | Layout Δ Median (ms) | Style Recalc Δ Median (ms) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  )

  for (const legName of SCROLL_BENCH_LEGS) {
    const pd = report.byLeg?.[legName]?.pairedDelta
    if (!pd || pd.matchedPairs === 0) continue
    lines.push(
      `| \`${legName}\` | ${pd.matchedPairs} | ${fmtSigned(pd.frameIntervalP95Ms?.medianDelta)} | ${fmtSigned(pd.estimatedDroppedFrames?.medianDelta, 1)} | ${fmtSigned(pd.loafTotalMs?.medianDelta)} | ${fmtSigned(pd.loafMaxMs?.medianDelta)} | ${fmtSigned(pd.layoutDurationMsDelta?.medianDelta)} | ${fmtSigned(pd.recalcStyleDurationMsDelta?.medianDelta)} |`,
    )
  }

  lines.push('', '## Separate Post-Timed Profiling Summary', '')
  if (report.profiling?.enabled === false) {
    lines.push('_Profiling disabled via `--no-profile`. Timed samples ran unperturbed._', '')
  } else {
    if (report.profiling?.traceDataLossOccurred) {
      lines.push('> [!WARNING]', '> Chromium reported `dataLossOccurred=true` during CDP Tracing; trace totals may be truncated.', '')
    }

    lines.push(
      '### CDP Tracing Phase Breakdown (ms)',
      '',
      '| Condition | Phase | Style+Layout (ms) | Paint+Composite (ms) | RasterTask (ms) | CompositeLayers (ms) | CC Dropped Frames |',
      '|---|---|---:|---:|---:|---:|---:|',
    )
    for (const cond of ['control', 'arrivals']) {
      const tr = report.profiling?.tracing?.[cond]
      if (!tr?.ok || !tr.summary?.byPhase) continue
      for (const phase of SCROLL_BENCH_LEGS) {
        const p = tr.summary.byPhase[phase]
        if (!p) continue
        lines.push(
          `| ${cond} | \`${phase}\` | ${fmtNum(p.styleAndLayout?.totalMs)} | ${fmtNum(p.paintAndCompositing?.totalMs)} | ${fmtNum(p.paintAndCompositing?.rasterTask?.totalMs)} | ${fmtNum(p.paintAndCompositing?.compositeLayers?.totalMs)} | ${p.paintAndCompositing?.droppedFrames ?? 0} |`,
        )
      }
    }

    lines.push(
      '',
      '### Full-Tree V8 CPU Profile Buckets (Active CPU Self ms / %)',
      '',
      '| Profile Pass | Active CPU (ms) | List / Virtualizer / React / WS | NumberFlow Animation | Browser / Paint / GC | Unclassified / Minified |',
      '|---|---:|---:|---:|---:|---:|',
    )
    for (const [label, prof] of [
      ['control', report.profiling?.cpu?.control],
      ['arrivals', report.profiling?.cpu?.arrivals],
      ['arrivals-stationary-hold', report.profiling?.cpu?.arrivalsStationaryHold],
    ]) {
      if (!prof?.ok || !prof.buckets) continue
      const cols = CPU_BUCKET_NAMES.map(name => {
        const b = prof.buckets[name]
        return `${fmtNum(b?.selfMs)} (${fmtNum(b?.selfPct)}%)`
      })
      lines.push(`| \`${label}\` | ${fmtNum(prof.activeCpuMs)} | ${cols.join(' | ')} |`)
    }
    lines.push('')
  }

  lines.push('## Attribution Limits', '')
  for (const note of report.attributionLimits ?? []) {
    lines.push(`- ${note}`)
  }
  lines.push('')

  return lines.join('\n')
}
