import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  compareReports,
  evaluateStructuralBudgets,
  formatSummaryMarkdown,
  summarize,
  type EngineReport,
  type UiPerfBudgetsFile,
  type UiPerfReport,
} from "./benchmark-ui-perf-report"

function makeStat(val: number) {
  return { n: 5, min: val, p50: val, mean: val, p95: val, max: val }
}

function makeReport(label: string, overrides?: Partial<EngineReport>): UiPerfReport {
  const baseEngine: EngineReport = {
    engine: "chromium",
    browserVersion: "159.0.0.0",
    cpuThrottle: 1,
    errors: [],
    cssom_health: {
      totalCssRules: 6500,
      hasRuleCount: 132,
      containerRuleCount: 13,
      domNodesOnChannel: 1126,
      renderedMessageRows: 18,
    },
    warm_channel_switch: { toPaintMs: makeStat(120), taskMs: makeStat(180), recalcStyleMs: makeStat(90) },
    warm_server_switch: { toPaintMs: makeStat(130), domGrowthDelta: 0 },
    warm_dm_switch: { toPaintMs: makeStat(110) },
    message_click: { toPaintMs: makeStat(100), taskMs: makeStat(90), recalcStyleMs: makeStat(40) },
    message_hover_sweep: { msPerHover: makeStat(30), recalcStyleMs: makeStat(60) },
    composer_typing: { msPerKeyP50: makeStat(16.5), taskPerKeyMs: makeStat(3.5) },
    message_list_scroll: { stepFrameP50Ms: makeStat(16), msPerStepTask: makeStat(8.5), droppedFrames: makeStat(0) },
    thread_panel_open: { toPaintMs: makeStat(190) },
    thread_panel_close: { toPaintMs: makeStat(160) },
    popover_inbox_open: { toPaintMs: makeStat(60) },
    popover_inbox_close: { toPaintMs: makeStat(25) },
    settings_modal_open: { toPaintMs: makeStat(48) },
    settings_modal_close: { toPaintMs: makeStat(20) },
    window_width_resize: {
      msPerStepTask: makeStat(45),
      msPerStepWall: makeStat(100),
      estFps: makeStat(22),
      recalcStyleMs: makeStat(110),
      layoutMs: makeStat(22),
      sidebarBounceMaxPx: makeStat(0),
      userBarDesyncMaxPx: makeStat(2),
      shellTopDriftPx: makeStat(0),
    },
    ...overrides,
  }
  return {
    schemaVersion: 1,
    label,
    timestamp: "2026-12-03T10:00:00.000Z",
    url: "http://127.0.0.1:3150",
    runs: 5,
    cpuThrottle: 1,
    datasetSpec: {
      servers: 2,
      channelsPerServer: 8,
      channelMessages: 60,
      dmMessages: 50,
      threadMessages: 15,
      authors: 3,
    },
    host: {
      platform: "darwin",
      arch: "arm64",
      cpu: "Apple M3 Pro",
      cores: 11,
      node: "v22.22.0",
    },
    engines: { chromium: baseEngine },
  }
}

describe("benchmark-ui-perf-report", () => {
  it("loads and validates ui-perf-budgets.json", () => {
    const filePath = path.resolve(import.meta.dirname, "ui-perf-budgets.json")
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as UiPerfBudgetsFile
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.structural.maxErrors).toBe(0)
    expect(parsed.structural.maxHasRules).toBeGreaterThan(0)
    expect(parsed.structural.maxContainerRules).toBeGreaterThan(0)
    expect(parsed.timing.warm_channel_switch_toPaintMs.good).toBe(50)
  })

  it("summarizes numeric samples and ignores invalid values", () => {
    expect(summarize([])).toBeNull()
    expect(summarize([Number.NaN, null, undefined])).toBeNull()
    expect(summarize([50, 10, 30, 20, 40])).toEqual({
      n: 5,
      min: 10,
      p50: 30,
      mean: 30,
      p95: 50,
      max: 50,
    })
  })

  it("passes structural + catastrophic latency evaluation when within budgets", () => {
    const filePath = path.resolve(import.meta.dirname, "ui-perf-budgets.json")
    const budgets = JSON.parse(fs.readFileSync(filePath, "utf8")) as UiPerfBudgetsFile
    const report = makeReport("good")
    const result = evaluateStructuralBudgets(report, budgets.structural, budgets.latencyCeilings)
    expect(result.passed).toBe(true)
    expect(result.violations).toEqual([])
  })

  it("catches pure-JS catastrophic latency regressions even when DOM and CSSOM stay clean", () => {
    const filePath = path.resolve(import.meta.dirname, "ui-perf-budgets.json")
    const budgets = JSON.parse(fs.readFileSync(filePath, "utf8")) as UiPerfBudgetsFile
    const slowJs = makeReport("slow-js", {
      warm_channel_switch: { toPaintMs: makeStat(620), taskMs: makeStat(650), recalcStyleMs: makeStat(40) },
      message_click: { toPaintMs: makeStat(450), taskMs: makeStat(440), recalcStyleMs: makeStat(20) },
      composer_typing: { msPerKeyP50: makeStat(85), taskPerKeyMs: makeStat(70) },
    })
    const result = evaluateStructuralBudgets(slowJs, budgets.structural, budgets.latencyCeilings)
    expect(result.passed).toBe(false)
    expect(result.violations.map((v) => v.metric)).toEqual(
      expect.arrayContaining([
        "warm_channel_switch.toPaintMs.p50",
        "message_click.toPaintMs.p50",
        "composer_typing.msPerKeyP50.p50",
      ]),
    )
  })

  it("catches structural regressions across CSSOM, DOM growth, resize bounce, and runtime errors", () => {
    const filePath = path.resolve(import.meta.dirname, "ui-perf-budgets.json")
    const budgets = JSON.parse(fs.readFileSync(filePath, "utf8")) as UiPerfBudgetsFile
    const bad = makeReport("bad", {
      errors: ["HTTP 500 /api/community/servers"],
      cssom_health: {
        totalCssRules: 7500,
        hasRuleCount: 250,
        containerRuleCount: 60,
        domNodesOnChannel: 4200,
        renderedMessageRows: 60,
      },
      warm_server_switch: { toPaintMs: makeStat(200), domGrowthDelta: 45 },
      window_width_resize: {
        msPerStepTask: makeStat(60),
        sidebarBounceMaxPx: makeStat(82),
        shellTopDriftPx: makeStat(8),
      },
    })
    const result = evaluateStructuralBudgets(bad, budgets.structural)
    expect(result.passed).toBe(false)
    const metrics = result.violations.map((v) => v.metric)
    expect(metrics).toEqual(
      expect.arrayContaining([
        "errors",
        "cssom_health.hasRuleCount",
        "cssom_health.containerRuleCount",
        "cssom_health.domNodesOnChannel",
        "warm_server_switch.domGrowthDelta",
        "window_width_resize.sidebarBounceMaxPx",
        "window_width_resize.shellTopDriftPx",
      ]),
    )
  })

  it("compares baseline vs candidate and flags regressions exceeding maxRegressionPct", () => {
    const base = makeReport("main")
    const regressed = makeReport("pr", {
      warm_channel_switch: { toPaintMs: makeStat(165), taskMs: makeStat(220), recalcStyleMs: makeStat(110) },
      window_width_resize: {
        msPerStepTask: makeStat(45),
        msPerStepWall: makeStat(100),
        estFps: makeStat(14),
        recalcStyleMs: makeStat(110),
        layoutMs: makeStat(22),
        sidebarBounceMaxPx: makeStat(24),
        userBarDesyncMaxPx: makeStat(2),
        shellTopDriftPx: makeStat(0),
      },
      cssom_health: {
        totalCssRules: 6600,
        hasRuleCount: 160,
        containerRuleCount: 13,
        domNodesOnChannel: 2800,
        renderedMessageRows: 60,
      },
    })
    const { markdown, regressions } = compareReports(base, regressed, { maxRegressionPct: 15 })
    expect(markdown).toContain("Alook UI Performance A/B Compare: `main` vs `pr`")
    expect(markdown).toContain("165ms")
    const flagged = regressions.map((r) => r.metric)
    expect(flagged).toContain("Warm Channel Switch (`toPaint` p50)")
    expect(flagged).toContain("Window Resize (`estFPS` p50)")
    expect(flagged).toContain("Window Resize (`Sidebar bounce` max)")
    expect(flagged).toContain("CSSOM Active `:has()` Rules")
  })

  it("formats single-run Markdown summary with pass and fail ratchet details", () => {
    const filePath = path.resolve(import.meta.dirname, "ui-perf-budgets.json")
    const budgets = JSON.parse(fs.readFileSync(filePath, "utf8")) as UiPerfBudgetsFile
    const goodMd = formatSummaryMarkdown(makeReport("ci-pass"), budgets)
    expect(goodMd).toContain("UI Performance Gate (Structural + Catastrophic Latency)**: ✅ PASS")
    expect(goodMd).toContain("Warm Channel Switch (`toPaint` p50)")

    const badMd = formatSummaryMarkdown(
      makeReport("ci-fail", {
        cssom_health: {
          totalCssRules: 7000,
          hasRuleCount: 250,
          containerRuleCount: 13,
          domNodesOnChannel: 1126,
          renderedMessageRows: 18,
        },
      }),
      budgets,
    )
    expect(badMd).toContain("❌ FAIL (1 violation(s))")
    expect(badMd).toContain("`cssom_health.hasRuleCount`")
  })
})
