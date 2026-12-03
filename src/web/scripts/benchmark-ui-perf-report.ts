export interface StatSummary {
  n: number
  min: number
  p50: number
  mean: number
  p95: number
  max: number
}

export interface TimingBudgetBand {
  good: number
  warn: number
  unit: string
}

export interface StructuralBudgets {
  maxErrors: number
  maxHasRules: number
  maxContainerRules: number
  maxDomNodesOnChannel: number
  maxServerSwitchDomGrowth: number
  maxSidebarBouncePx: number
  maxShellTopDriftPx: number
}

export interface LatencyCeilings {
  warmChannelSwitchToPaintMs: number
  warmServerSwitchToPaintMs: number
  warmDmSwitchToPaintMs: number
  messageClickToPaintMs: number
  messageHoverMsPerHover: number
  composerTypingMsPerKey: number
  messageScrollMsPerStepTask: number
  threadPanelOpenToPaintMs: number
  popoverInboxOpenToPaintMs: number
  settingsModalOpenToPaintMs: number
  resizeMsPerStepTask: number
}

export interface UiPerfBudgetsFile {
  schemaVersion: number
  baselineCommit?: string
  structural: StructuralBudgets
  latencyCeilings?: LatencyCeilings
  timing: Record<string, TimingBudgetBand>
}

export interface CssomHealthSnapshot {
  totalCssRules: number
  hasRuleCount: number
  containerRuleCount: number
  domNodesOnChannel: number
  renderedMessageRows: number
}

export type SeriesSummary = Record<string, StatSummary | undefined>

export interface ServerSwitchSummary {
  [key: string]: StatSummary | number | undefined
  domBeforeLoop?: number
  domAfterLoop?: number
  domGrowthDelta?: number
}

export interface EngineReport {
  engine: string
  browserVersion: string
  cpuThrottle: number
  errors: string[]
  cssom_health: CssomHealthSnapshot
  warm_channel_switch: SeriesSummary
  warm_server_switch: ServerSwitchSummary
  warm_dm_switch: SeriesSummary
  message_click: SeriesSummary
  message_hover_sweep: SeriesSummary
  composer_typing: SeriesSummary
  message_list_scroll: SeriesSummary
  thread_panel_open: SeriesSummary
  thread_panel_close: SeriesSummary
  popover_inbox_open: SeriesSummary
  popover_inbox_close: SeriesSummary
  settings_modal_open: SeriesSummary
  settings_modal_close: SeriesSummary
  window_width_resize: SeriesSummary
}

export interface UiPerfReport {
  schemaVersion: number
  label: string
  timestamp: string
  url: string
  runs: number
  cpuThrottle: number
  datasetSpec: {
    servers: number
    channelsPerServer: number
    channelMessages: number
    dmMessages: number
    threadMessages: number
    authors: number
  }
  host: {
    platform: string
    arch: string
    cpu: string
    cores: number
    node: string
  }
  budgets?: Record<string, TimingBudgetBand>
  engines: Record<string, EngineReport>
}

export interface BudgetViolation {
  engine: string
  metric: string
  actual: number
  limit: number
  unit: string
}

export interface RegressionFinding {
  engine: string
  metric: string
  baseline: number
  candidate: number
  deltaPct: number
  unit: string
}

export interface CompareRow {
  label: string
  extract: (e: EngineReport) => number | undefined
  unit: string
  lowerIsBetter: boolean
  budgetKey: string | null
  gateRegression: boolean
  minAbsDeltaForGate?: number
}

export function summarize(values: ReadonlyArray<number | null | undefined>): StatSummary | null {
  const nums = values
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b)
  if (!nums.length) return null
  const pct = (p: number) => {
    const idx = Math.min(nums.length - 1, Math.max(0, Math.ceil(nums.length * p) - 1))
    return nums[idx]
  }
  const mean = nums.reduce((a, b) => a + b, 0) / nums.length
  return {
    n: nums.length,
    min: Number(nums[0].toFixed(2)),
    p50: Number(pct(0.5).toFixed(2)),
    mean: Number(mean.toFixed(2)),
    p95: Number(pct(0.95).toFixed(2)),
    max: Number(nums[nums.length - 1].toFixed(2)),
  }
}

export function getCompareRows(): CompareRow[] {
  return [
    { label: "Warm Channel Switch (`toPaint` p50)", extract: (e) => e.warm_channel_switch?.toPaintMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "warm_channel_switch_toPaintMs", gateRegression: true, minAbsDeltaForGate: 10 },
    { label: "Warm Channel Switch (`toPaint` p95)", extract: (e) => e.warm_channel_switch?.toPaintMs?.p95, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Warm Channel Switch (`Task` p50)", extract: (e) => e.warm_channel_switch?.taskMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Warm Channel Switch (`Style` p50)", extract: (e) => e.warm_channel_switch?.recalcStyleMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Warm Server Switch (`toPaint` p50)", extract: (e) => (e.warm_server_switch?.toPaintMs as StatSummary | undefined)?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "warm_server_switch_toPaintMs", gateRegression: true, minAbsDeltaForGate: 10 },
    { label: "Warm Server Switch (`DOM growth`)", extract: (e) => e.warm_server_switch?.domGrowthDelta, unit: "", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Warm DM Switch (`toPaint` p50)", extract: (e) => e.warm_dm_switch?.toPaintMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "warm_dm_switch_toPaintMs", gateRegression: true, minAbsDeltaForGate: 10 },
    { label: "Window Resize (`Task/step` p50)", extract: (e) => e.window_width_resize?.msPerStepTask?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "resize_msPerStepTask", gateRegression: true, minAbsDeltaForGate: 5 },
    { label: "Window Resize (`Wall/step` p50)", extract: (e) => e.window_width_resize?.msPerStepWall?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Window Resize (`estFPS` p50)", extract: (e) => e.window_width_resize?.estFps?.p50, unit: "fps", lowerIsBetter: false, budgetKey: null, gateRegression: true, minAbsDeltaForGate: 3 },
    { label: "Window Resize (`Style` total)", extract: (e) => e.window_width_resize?.recalcStyleMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Window Resize (`Layout` total)", extract: (e) => e.window_width_resize?.layoutMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Window Resize (`Sidebar bounce` max)", extract: (e) => e.window_width_resize?.sidebarBounceMaxPx?.max, unit: "px", lowerIsBetter: true, budgetKey: "resize_sidebarBounceMaxPx", gateRegression: true, minAbsDeltaForGate: 1 },
    { label: "Window Resize (`UserBar desync` max)", extract: (e) => e.window_width_resize?.userBarDesyncMaxPx?.max, unit: "px", lowerIsBetter: true, budgetKey: "resize_userBarDesyncMaxPx", gateRegression: false },
    { label: "Window Resize (`Shell top drift` max)", extract: (e) => e.window_width_resize?.shellTopDriftPx?.max, unit: "px", lowerIsBetter: true, budgetKey: "resize_shellTopDriftPx", gateRegression: true, minAbsDeltaForGate: 1 },
    { label: "Message Click (`toPaint` p50)", extract: (e) => e.message_click?.toPaintMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "message_click_toPaintMs", gateRegression: true, minAbsDeltaForGate: 10 },
    { label: "Message Click (`Task` p50)", extract: (e) => e.message_click?.taskMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Message Click (`Style` p50)", extract: (e) => e.message_click?.recalcStyleMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Message Hover Sweep (`ms/hover` p50)", extract: (e) => e.message_hover_sweep?.msPerHover?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "message_hover_sweep_msPerHover", gateRegression: true, minAbsDeltaForGate: 5 },
    { label: "Message Hover Sweep (`Style` total)", extract: (e) => e.message_hover_sweep?.recalcStyleMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Composer Typing (`ms/key` p50)", extract: (e) => e.composer_typing?.msPerKeyP50?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "composer_typing_msPerKey", gateRegression: true, minAbsDeltaForGate: 4 },
    { label: "Composer Typing (`Task/key` p50)", extract: (e) => e.composer_typing?.taskPerKeyMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Message Scroll (`frame` p50)", extract: (e) => e.message_list_scroll?.stepFrameP50Ms?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Message Scroll (`Task/step` p50)", extract: (e) => e.message_list_scroll?.msPerStepTask?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "message_list_scroll_msPerStepTask", gateRegression: true, minAbsDeltaForGate: 3 },
    { label: "Message Scroll (`droppedFrames` max)", extract: (e) => e.message_list_scroll?.droppedFrames?.max, unit: "", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Thread Panel Open (`toPaint` p50)", extract: (e) => e.thread_panel_open?.toPaintMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "thread_panel_open_toPaintMs", gateRegression: true, minAbsDeltaForGate: 15 },
    { label: "Thread Panel Close (`toPaint` p50)", extract: (e) => e.thread_panel_close?.toPaintMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: null, gateRegression: false },
    { label: "Inbox Popover Open (`toPaint` p50)", extract: (e) => e.popover_inbox_open?.toPaintMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "popover_inbox_open_toPaintMs", gateRegression: true, minAbsDeltaForGate: 10 },
    { label: "Settings Modal Open (`toPaint` p50)", extract: (e) => e.settings_modal_open?.toPaintMs?.p50, unit: "ms", lowerIsBetter: true, budgetKey: "settings_modal_open_toPaintMs", gateRegression: true, minAbsDeltaForGate: 10 },
    { label: "CSSOM Active `:has()` Rules", extract: (e) => e.cssom_health?.hasRuleCount, unit: "", lowerIsBetter: true, budgetKey: "cssom_hasRuleCount", gateRegression: true, minAbsDeltaForGate: 1 },
    { label: "CSSOM Active `@container` Rules", extract: (e) => e.cssom_health?.containerRuleCount, unit: "", lowerIsBetter: true, budgetKey: "cssom_containerRuleCount", gateRegression: true, minAbsDeltaForGate: 1 },
    { label: "DOM Nodes on 60-msg Channel", extract: (e) => e.cssom_health?.domNodesOnChannel, unit: "", lowerIsBetter: true, budgetKey: "cssom_domNodesOnChannel", gateRegression: true, minAbsDeltaForGate: 150 },
  ]
}

export function evaluateStructuralBudgets(
  report: UiPerfReport,
  budgets: StructuralBudgets,
  latencyCeilings?: LatencyCeilings,
): { passed: boolean; violations: BudgetViolation[] } {
  const violations: BudgetViolation[] = []
  for (const [engine, data] of Object.entries(report.engines ?? {})) {
    const checkMax = (metric: string, actual: number | undefined, limit: number | undefined, unit: string) => {
      if (typeof actual !== "number" || !Number.isFinite(actual)) return
      if (typeof limit !== "number" || !Number.isFinite(limit)) return
      if (actual > limit) {
        violations.push({ engine, metric, actual, limit, unit })
      }
    }
    checkMax("errors", data.errors?.length ?? 0, budgets.maxErrors, "errors")
    checkMax("cssom_health.hasRuleCount", data.cssom_health?.hasRuleCount, budgets.maxHasRules, "rules")
    checkMax("cssom_health.containerRuleCount", data.cssom_health?.containerRuleCount, budgets.maxContainerRules, "rules")
    checkMax("cssom_health.domNodesOnChannel", data.cssom_health?.domNodesOnChannel, budgets.maxDomNodesOnChannel, "nodes")
    checkMax("warm_server_switch.domGrowthDelta", data.warm_server_switch?.domGrowthDelta, budgets.maxServerSwitchDomGrowth, "nodes")
    checkMax("window_width_resize.sidebarBounceMaxPx", data.window_width_resize?.sidebarBounceMaxPx?.max, budgets.maxSidebarBouncePx, "px")
    checkMax("window_width_resize.shellTopDriftPx", data.window_width_resize?.shellTopDriftPx?.max, budgets.maxShellTopDriftPx, "px")

    if (latencyCeilings) {
      checkMax("warm_channel_switch.toPaintMs.p50", data.warm_channel_switch?.toPaintMs?.p50, latencyCeilings.warmChannelSwitchToPaintMs, "ms")
      checkMax("warm_server_switch.toPaintMs.p50", (data.warm_server_switch?.toPaintMs as StatSummary | undefined)?.p50, latencyCeilings.warmServerSwitchToPaintMs, "ms")
      checkMax("warm_dm_switch.toPaintMs.p50", data.warm_dm_switch?.toPaintMs?.p50, latencyCeilings.warmDmSwitchToPaintMs, "ms")
      checkMax("message_click.toPaintMs.p50", data.message_click?.toPaintMs?.p50, latencyCeilings.messageClickToPaintMs, "ms")
      checkMax("message_hover_sweep.msPerHover.p50", data.message_hover_sweep?.msPerHover?.p50, latencyCeilings.messageHoverMsPerHover, "ms")
      checkMax("composer_typing.msPerKeyP50.p50", data.composer_typing?.msPerKeyP50?.p50, latencyCeilings.composerTypingMsPerKey, "ms")
      checkMax("message_list_scroll.msPerStepTask.p50", data.message_list_scroll?.msPerStepTask?.p50, latencyCeilings.messageScrollMsPerStepTask, "ms")
      checkMax("thread_panel_open.toPaintMs.p50", data.thread_panel_open?.toPaintMs?.p50, latencyCeilings.threadPanelOpenToPaintMs, "ms")
      checkMax("popover_inbox_open.toPaintMs.p50", data.popover_inbox_open?.toPaintMs?.p50, latencyCeilings.popoverInboxOpenToPaintMs, "ms")
      checkMax("settings_modal_open.toPaintMs.p50", data.settings_modal_open?.toPaintMs?.p50, latencyCeilings.settingsModalOpenToPaintMs, "ms")
      checkMax("window_width_resize.msPerStepTask.p50", data.window_width_resize?.msPerStepTask?.p50, latencyCeilings.resizeMsPerStepTask, "ms")
    }
  }
  return { passed: violations.length === 0, violations }
}

function budgetBadge(
  val: number | undefined,
  budgetKey: string | null,
  timingBudgets?: Record<string, TimingBudgetBand>,
): string {
  if (!budgetKey || typeof val !== "number" || !timingBudgets) return ""
  const band = timingBudgets[budgetKey]
  if (!band) return ""
  if (val <= band.good) return "🟢"
  if (val <= band.warn) return "🟡"
  return "🔴"
}

function fmtDelta(a: number | undefined, b: number | undefined, unit: string, lowerIsBetter: boolean): string {
  if (typeof a !== "number" || typeof b !== "number") return "—"
  const diff = b - a
  const pct = a !== 0 ? ((diff / a) * 100).toFixed(1) : b === 0 ? "0.0" : "+∞"
  const sign = diff > 0 ? "+" : ""
  let icon = ""
  if (Math.abs(diff) > 0.2) {
    const better = lowerIsBetter ? diff < 0 : diff > 0
    icon = better ? " ✅" : " ⚠️"
  }
  return `${sign}${diff.toFixed(1)}${unit} (${sign}${pct}%)${icon}`
}

export function compareReports(
  base: UiPerfReport,
  cand: UiPerfReport,
  options?: {
    timingBudgets?: Record<string, TimingBudgetBand>
    maxRegressionPct?: number | null
  },
): { markdown: string; regressions: RegressionFinding[] } {
  const timingBudgets = options?.timingBudgets ?? cand.budgets ?? base.budgets
  const maxRegressionPct = options?.maxRegressionPct ?? null
  const engines = [...new Set([...Object.keys(base.engines ?? {}), ...Object.keys(cand.engines ?? {})])]
  const lines = [`# Alook UI Performance A/B Compare: \`${base.label}\` vs \`${cand.label}\``, ""]
  const regressions: RegressionFinding[] = []

  for (const eng of engines) {
    const b = base.engines?.[eng]
    const c = cand.engines?.[eng]
    if (!b || !c) continue
    lines.push(`## Engine: ${eng} (${c.browserVersion})`, "")
    lines.push(`| Metric | ${base.label} | ${cand.label} | Delta |`)
    lines.push("|---|---:|---:|---|")
    for (const row of getCompareRows()) {
      const bv = row.extract(b)
      const cv = row.extract(c)
      if (bv === undefined && cv === undefined) continue
      const bStr = typeof bv === "number" ? `${budgetBadge(bv, row.budgetKey, timingBudgets)} ${bv}${row.unit}`.trim() : "—"
      const cStr = typeof cv === "number" ? `${budgetBadge(cv, row.budgetKey, timingBudgets)} ${cv}${row.unit}`.trim() : "—"
      lines.push(`| ${row.label} | ${bStr} | ${cStr} | ${fmtDelta(bv, cv, row.unit, row.lowerIsBetter)} |`)

      if (
        maxRegressionPct !== null
        && row.gateRegression
        && typeof bv === "number"
        && typeof cv === "number"
      ) {
        const minAbs = row.minAbsDeltaForGate ?? 0
        const rawDelta = row.lowerIsBetter ? cv - bv : bv - cv
        if (rawDelta >= minAbs) {
          const pct = bv === 0 ? 100 : (rawDelta / Math.abs(bv)) * 100
          if (pct > maxRegressionPct) {
            regressions.push({
              engine: eng,
              metric: row.label,
              baseline: bv,
              candidate: cv,
              deltaPct: Number(pct.toFixed(1)),
              unit: row.unit,
            })
          }
        }
      }
    }
    lines.push("")
  }

  return { markdown: lines.join("\n"), regressions }
}

export function formatSummaryMarkdown(
  report: UiPerfReport,
  budgetsFile: UiPerfBudgetsFile,
): string {
  const check = evaluateStructuralBudgets(report, budgetsFile.structural, budgetsFile.latencyCeilings)
  const lines: string[] = [
    `## Alook UI Performance Benchmark — \`${report.label}\``,
    "",
    `- **UI Performance Gate (Structural + Catastrophic Latency)**: ${check.passed ? "✅ PASS" : `❌ FAIL (${check.violations.length} violation(s))`}`,
    `- **Config**: \`runs=${report.runs}\`, \`cpuThrottle=${report.cpuThrottle}x\`, \`${report.host.cpu}\` (${report.host.cores} cores, Node ${report.host.node})`,
    "",
  ]

  if (!check.passed) {
    lines.push("### ❌ Structural Budget Violations", "")
    lines.push("| Engine | Metric | Actual | Limit |")
    lines.push("|---|---|---:|---:|")
    for (const v of check.violations) {
      lines.push(`| ${v.engine} | \`${v.metric}\` | **${v.actual} ${v.unit}** | ${v.limit} ${v.unit} |`)
    }
    lines.push("")
  }

  for (const [eng, data] of Object.entries(report.engines ?? {})) {
    lines.push(`### Engine: ${eng} (${data.browserVersion})`, "")
    lines.push("| Metric | Value |")
    lines.push("|---|---:|")
    for (const row of getCompareRows()) {
      const val = row.extract(data)
      if (val === undefined) continue
      const badge = budgetBadge(val, row.budgetKey, budgetsFile.timing)
      lines.push(`| ${row.label} | ${`${badge} ${val}${row.unit}`.trim()} |`)
    }
    lines.push("")
  }

  return lines.join("\n")
}
