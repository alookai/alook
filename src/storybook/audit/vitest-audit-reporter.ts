import { mkdirSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import type { Reporter, TestCase } from "vitest/node"
import type {
  KeyboardFocusGeometryViolation,
  RoundedChildCornerClippingViolation,
  UniversalStoryAuditReport,
} from "./universal-story-audit"

type A11yViolation = {
  id: string
  impact?: "critical" | "serious" | "moderate" | "minor" | null
  help?: string
  nodes?: Array<{ target?: unknown }>
}

type StoryMetaReport = {
  type?: string
  status?: string
  result?: unknown
}

type CollectedStoryAudit = {
  storyId: string
  title: string
  name: string
  state: string
  durationMs: number
  audit: UniversalStoryAuditReport | null
  a11y: {
    violations: A11yViolation[]
    passes: number
    incomplete: number
  } | null
}

function summarizeImpacts(violations: A11yViolation[]) {
  const counts = { critical: 0, serious: 0, moderate: 0, minor: 0, other: 0 }
  for (const v of violations) {
    if (v.impact === "critical") counts.critical += 1
    else if (v.impact === "serious") counts.serious += 1
    else if (v.impact === "moderate") counts.moderate += 1
    else if (v.impact === "minor") counts.minor += 1
    else counts.other += 1
  }
  return counts
}

export class StorybookAuditReporter implements Reporter {
  private readonly outputDir: string
  private readonly entries: CollectedStoryAudit[] = []

  constructor(outputDir: string) {
    this.outputDir = outputDir
  }

  onTestCaseResult(testCase: TestCase) {
    const meta = testCase.meta() as {
      storyId?: string
      reports?: StoryMetaReport[]
      alookAuditReport?: UniversalStoryAuditReport
    }
    if (!meta?.storyId) return

    const result = testCase.result()
    const diagnostic = testCase.diagnostic()
    const reports = Array.isArray(meta.reports) ? meta.reports : []

    let audit: UniversalStoryAuditReport | null = meta.alookAuditReport ?? null
    let a11y: CollectedStoryAudit["a11y"] = null

    for (const report of reports) {
      if (report.type === "alook-audit" && report.result && typeof report.result === "object") {
        audit = report.result as UniversalStoryAuditReport
      } else if (report.type === "a11y" && report.result && typeof report.result === "object") {
        const res = report.result as {
          violations?: A11yViolation[]
          passes?: unknown[]
          incomplete?: unknown[]
        }
        a11y = {
          violations: Array.isArray(res.violations) ? res.violations : [],
          passes: Array.isArray(res.passes) ? res.passes.length : 0,
          incomplete: Array.isArray(res.incomplete) ? res.incomplete.length : 0,
        }
      }
    }

    this.entries.push({
      storyId: meta.storyId,
      title: audit?.title ?? (testCase.parent.type === "suite" ? testCase.parent.name : ""),
      name: audit?.name ?? testCase.name,
      state: result.state,
      durationMs: Math.round((diagnostic?.duration ?? 0) * 10) / 10,
      audit,
      a11y,
    })
  }

  onTestRunEnd() {
    if (this.entries.length === 0) return

    const total = this.entries.length
    const passed = this.entries.filter((e) => e.state === "passed").length
    const failed = this.entries.filter((e) => e.state === "failed").length
    const skipped = this.entries.filter((e) => e.state === "skipped").length

    const geometryCounts = {
      virtualRowOverlaps: 0,
      actionBarViolations: 0,
      horizontalOverflows: 0,
      brokenImages: 0,
      lucideIconBorderRadiusViolations: 0,
      roundedChildCornerClipViolations: 0,
      keyboardFocusViolations: 0,
      keyboardFocusSquareInRounded: 0,
      keyboardFocusClippedByOverflow: 0,
      keyboardFocusRawOutlineAuto: 0,
      keyboardFocusSampled: 0,
      keyboardFocusVisibleMatched: 0,
      hitTestOcclusions: 0,
      hitTestSampled: 0,
    }
    const runtimeCounts = {
      pageErrors: 0,
      unhandledRejections: 0,
      consoleErrors: 0,
      failedAssetResponses: 0,
    }
    const themeParityCounts = {
      checked: 0,
      tokenFailures: 0,
      darkLayoutFailures: 0,
      parityFailures: 0,
    }
    const a11yCounts = {
      storiesAudited: 0,
      storiesWithViolations: 0,
      totalViolations: 0,
      critical: 0,
      serious: 0,
      moderate: 0,
      minor: 0,
    }
    const a11yByRule = new Map<string, { impact: string; count: number; stories: string[] }>()
    const overflowStories: Array<{ storyId: string; stage: string; overflowPx: number }> = []
    const occlusionStories: Array<{ storyId: string; count: number; sample: string }> = []
    const keyboardFocusFindings: Array<{ storyId: string; title: string; name: string; violation: KeyboardFocusGeometryViolation }> = []
    const roundedCornerClipFindings: Array<{ storyId: string; title: string; name: string; violation: RoundedChildCornerClippingViolation }> = []

    for (const entry of this.entries) {
      if (entry.audit) {
        const g = entry.audit.geometry
        geometryCounts.virtualRowOverlaps += g.virtualRowOverlaps.length
        geometryCounts.actionBarViolations += g.actionBarViolations.length
        geometryCounts.horizontalOverflows += g.horizontalOverflows.length
        geometryCounts.brokenImages += g.brokenImages.length
        geometryCounts.lucideIconBorderRadiusViolations += g.lucideIconBorderRadiusViolations.length
        geometryCounts.roundedChildCornerClipViolations += g.roundedChildCornerClipViolations.length
        for (const v of g.roundedChildCornerClipViolations) {
          roundedCornerClipFindings.push({ storyId: entry.storyId, title: entry.title, name: entry.name, violation: v })
        }
        geometryCounts.keyboardFocusViolations += g.keyboardFocusViolations.length
        geometryCounts.keyboardFocusSampled += g.keyboardFocusSampled
        geometryCounts.keyboardFocusVisibleMatched += g.keyboardFocusVisibleMatched
        for (const v of g.keyboardFocusViolations) {
          if (v.kind === "square-focus-ring-in-rounded-parent") geometryCounts.keyboardFocusSquareInRounded += 1
          else if (v.kind === "focus-ring-clipped-by-overflow") geometryCounts.keyboardFocusClippedByOverflow += 1
          else if (v.kind === "raw-browser-outline-auto") geometryCounts.keyboardFocusRawOutlineAuto += 1
          keyboardFocusFindings.push({ storyId: entry.storyId, title: entry.title, name: entry.name, violation: v })
        }
        geometryCounts.hitTestOcclusions += g.hitTestOcclusions.length
        geometryCounts.hitTestSampled += g.hitTestSampled

        for (const ov of g.horizontalOverflows) {
          overflowStories.push({ storyId: entry.storyId, stage: ov.stage, overflowPx: ov.overflowPx })
        }
        if (g.hitTestOcclusions.length > 0) {
          const first = g.hitTestOcclusions[0]!
          occlusionStories.push({
            storyId: entry.storyId,
            count: g.hitTestOcclusions.length,
            sample: `${first.targetTag}("${first.targetLabel}") occluded by ${first.hitTag}${first.hitSlot ? `[${first.hitSlot}]` : ""}`,
          })
        }

        const r = entry.audit.runtime
        runtimeCounts.pageErrors += r.pageErrors.length
        runtimeCounts.unhandledRejections += r.unhandledRejections.length
        runtimeCounts.consoleErrors += r.consoleErrors.length
        runtimeCounts.failedAssetResponses += r.failedAssetResponses.length

        const t = entry.audit.themeParity
        if (t.checked) {
          themeParityCounts.checked += 1
          if (!t.lightTokensResolved || !t.darkTokensResolved) themeParityCounts.tokenFailures += 1
          if (
            t.darkVirtualRowOverlaps.length > 0
            || t.darkActionBarViolations.length > 0
            || t.darkLucideIconBorderRadiusViolations.length > 0
            || t.darkRoundedChildCornerClipViolations.length > 0
            || t.darkKeyboardFocusViolations.length > 0
          ) {
            themeParityCounts.darkLayoutFailures += 1
          }
          if ((t.parityViolations?.length ?? 0) > 0) {
            themeParityCounts.parityFailures += t.parityViolations.length
          }
          for (const v of t.darkRoundedChildCornerClipViolations) {
            roundedCornerClipFindings.push({ storyId: entry.storyId, title: entry.title, name: entry.name, violation: v })
          }
          for (const v of t.darkKeyboardFocusViolations) {
            keyboardFocusFindings.push({ storyId: entry.storyId, title: entry.title, name: entry.name, violation: v })
          }
        }
      }

      if (entry.a11y) {
        a11yCounts.storiesAudited += 1
        if (entry.a11y.violations.length > 0) {
          a11yCounts.storiesWithViolations += 1
          a11yCounts.totalViolations += entry.a11y.violations.length
          const impacts = summarizeImpacts(entry.a11y.violations)
          a11yCounts.critical += impacts.critical
          a11yCounts.serious += impacts.serious
          a11yCounts.moderate += impacts.moderate
          a11yCounts.minor += impacts.minor

          for (const v of entry.a11y.violations) {
            const existing = a11yByRule.get(v.id)
            if (existing) {
              existing.count += 1
              if (existing.stories.length < 5 && !existing.stories.includes(entry.storyId)) {
                existing.stories.push(entry.storyId)
              }
            } else {
              a11yByRule.set(v.id, {
                impact: v.impact ?? "unknown",
                count: 1,
                stories: [entry.storyId],
              })
            }
          }
        }
      }
    }

    const topSlowest = [...this.entries]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 10)
      .map((e) => ({
        storyId: e.storyId,
        durationMs: e.durationMs,
        mountMs: e.audit?.performance.mountDurationMs ?? 0,
        domNodes: e.audit?.performance.domNodeCount ?? 0,
      }))

    const topCls = [...this.entries]
      .filter((e) => (e.audit?.performance.cls ?? 0) > 0)
      .sort((a, b) => (b.audit?.performance.cls ?? 0) - (a.audit?.performance.cls ?? 0))
      .slice(0, 10)
      .map((e) => ({
        storyId: e.storyId,
        cls: e.audit?.performance.cls ?? 0,
      }))

    const topLongTasks = [...this.entries]
      .filter((e) => (e.audit?.performance.longTaskCount ?? 0) > 0)
      .sort((a, b) => (b.audit?.performance.maxLongTaskMs ?? 0) - (a.audit?.performance.maxLongTaskMs ?? 0))
      .slice(0, 10)
      .map((e) => ({
        storyId: e.storyId,
        longTaskCount: e.audit?.performance.longTaskCount ?? 0,
        maxLongTaskMs: e.audit?.performance.maxLongTaskMs ?? 0,
      }))

    const heavyVirtualized = [...this.entries]
      .filter((e) => e.audit?.performance.domNodeDeltaAfterUnmount !== null && e.audit?.performance.domNodeDeltaAfterUnmount !== undefined)
      .sort((a, b) => (b.audit?.performance.domNodeCount ?? 0) - (a.audit?.performance.domNodeCount ?? 0))
      .map((e) => ({
        storyId: e.storyId,
        domNodes: e.audit?.performance.domNodeCount ?? 0,
        externalBodyNodeDelta: e.audit?.performance.domNodeDeltaAfterUnmount ?? 0,
      }))

    const topA11yRules = Array.from(a11yByRule.entries())
      .map(([ruleId, data]) => ({ ruleId, ...data }))
      .sort((a, b) => b.count - a.count)

    const summary = {
      generatedAt: new Date().toISOString(),
      totals: { total, passed, failed, skipped },
      geometry: geometryCounts,
      runtime: runtimeCounts,
      themeParity: themeParityCounts,
      a11y: { ...a11yCounts, rules: topA11yRules },
      performance: {
        topSlowest,
        topCls,
        topLongTasks,
        heavyVirtualized,
      },
      overflowStories,
      occlusionStories: occlusionStories.slice(0, 25),
      roundedCornerClipFindings,
      keyboardFocusFindings,
      stories: this.entries,
    }

    mkdirSync(this.outputDir, { recursive: true })
    writeFileSync(resolve(this.outputDir, "storybook-audit-report.json"), JSON.stringify(summary, null, 2))

    const mdLines: string[] = [
      "# Storybook Chromium 5-Dimension Audit Baseline",
      "",
      `- **Stories**: ${passed}/${total} passed (${failed} failed, ${skipped} skipped)`,
      `- **Geometry**: ${geometryCounts.virtualRowOverlaps} virtual row overlaps, ${geometryCounts.actionBarViolations} action-bar bounds violations, ${geometryCounts.brokenImages} broken images, ${geometryCounts.lucideIconBorderRadiusViolations} lucide icon border-radius violations, ${geometryCounts.roundedChildCornerClipViolations} rounded-child corner-clipping violations, ${geometryCounts.keyboardFocusViolations} keyboard focus violations (square-in-rounded=${geometryCounts.keyboardFocusSquareInRounded}, clipped=${geometryCounts.keyboardFocusClippedByOverflow}, outline-auto=${geometryCounts.keyboardFocusRawOutlineAuto}; ${geometryCounts.keyboardFocusVisibleMatched}/${geometryCounts.keyboardFocusSampled} :focus-visible matched), ${geometryCounts.horizontalOverflows} root horizontal overflows, ${geometryCounts.hitTestOcclusions}/${geometryCounts.hitTestSampled} hit-test occlusions`,
      `- **Runtime Hygiene**: ${runtimeCounts.pageErrors} pageerrors, ${runtimeCounts.unhandledRejections} unhandled rejections, ${runtimeCounts.consoleErrors} console.error, ${runtimeCounts.failedAssetResponses} failed static/asset responses`,
      `- **Theme Parity**: ${themeParityCounts.checked} stories checked (${themeParityCounts.tokenFailures} missing token failures, ${themeParityCounts.darkLayoutFailures} dark layout failures, ${themeParityCounts.parityFailures} Light-vs-Dark parity violations)`,
      `- **Accessibility (axe-core)**: ${a11yCounts.storiesAudited} stories audited, ${a11yCounts.storiesWithViolations} with violations (${a11yCounts.critical} critical, ${a11yCounts.serious} serious, ${a11yCounts.moderate} moderate, ${a11yCounts.minor} minor)`,
      "",
      "## Top Slowest Stories",
      "| Story | Total (ms) | Mount (ms) | DOM Nodes |",
      "|---|---:|---:|---:|",
      ...topSlowest.map((s) => `| \`${s.storyId}\` | ${s.durationMs} | ${s.mountMs} | ${s.domNodes} |`),
      "",
      "## Top CLS Offenders",
      topCls.length === 0
        ? "_None (all stories recorded CLS = 0)._"
        : [
            "| Story | CLS |",
            "|---|---:|",
            ...topCls.map((s) => `| \`${s.storyId}\` | ${s.cls} |`),
          ].join("\n"),
      "",
      "## Top LongTask (>50ms) Offenders",
      topLongTasks.length === 0
        ? "_None (all stories recorded 0 LongTasks > 50ms)._"
        : [
            "| Story | LongTasks | Max (ms) |",
            "|---|---:|---:|",
            ...topLongTasks.map((s) => `| \`${s.storyId}\` | ${s.longTaskCount} | ${s.maxLongTaskMs} |`),
          ].join("\n"),
      "",
      "## Accessibility (axe-core) Rule Breakdown",
      topA11yRules.length === 0
        ? "_0 violations across all audited stories._"
        : [
            "| Rule | Impact | Stories | Examples |",
            "|---|---|---:|---|",
            ...topA11yRules.map((r) => `| \`${r.ruleId}\` | ${r.impact} | ${r.count} | ${r.stories.map((id) => `\`${id}\``).join(", ")} |`),
          ].join("\n"),
      "",
    ]

    if (overflowStories.length > 0) {
      mdLines.push(
        "## Root Horizontal Overflows",
        "| Story | Stage | Overflow (px) |",
        "|---|---|---:|",
        ...overflowStories.slice(0, 25).map((o) => `| \`${o.storyId}\` | \`${o.stage}\` | ${o.overflowPx} |`),
        "",
      )
    }

    if (occlusionStories.length > 0) {
      mdLines.push(
        "## Hit-Test Occlusions (Sampled)",
        "| Story | Count | Sample |",
        "|---|---:|---|",
        ...occlusionStories.slice(0, 25).map((o) => `| \`${o.storyId}\` | ${o.count} | ${o.sample} |`),
        "",
      )
    }

    if (roundedCornerClipFindings.length > 0) {
      mdLines.push(
        "## Rounded-Child Corner-Clipping Violations",
        "| Story | Stage | Target | Max Clip (px) | Ancestor | Detail |",
        "|---|---|---|---:|---|---|",
        ...roundedCornerClipFindings.map(({ storyId, violation: v }) => {
          const escapeCell = (value: string) => value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|")
          const target = `${v.targetTag}${v.targetTestId ? `[data-testid="${v.targetTestId}"]` : v.targetSlot ? `[data-slot="${v.targetSlot}"]` : v.targetRole ? `[role="${v.targetRole}"]` : ""}${v.targetLabel ? ` "${v.targetLabel}"` : ""}`
          const anc = `${v.ancestorTag}${v.ancestorTestId ? `[data-testid="${v.ancestorTestId}"]` : v.ancestorSlot ? `[data-slot="${v.ancestorSlot}"]` : ""} (r=${v.ancestorBorderRadius}, ov=${v.ancestorOverflow})`
          return `| \`${storyId}\` | \`${v.stage}\` | ${escapeCell(target)} | ${v.maxClipDepthPx} | ${escapeCell(anc)} | ${escapeCell(v.detail)} |`
        }),
        "",
      )
    }

    if (keyboardFocusFindings.length > 0) {
      mdLines.push(
        "## Keyboard Focus Geometry Violations",
        "| Story | Stage | Rule | Target | Ring | Ancestor | Detail |",
        "|---|---|---|---|---|---|---|",
        ...keyboardFocusFindings.map(({ storyId, violation: v }) => {
          const escapeCell = (value: string) => value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|")
          const target = `${v.targetTag}${v.targetTestId ? `[data-testid="${v.targetTestId}"]` : v.targetSlot ? `[data-slot="${v.targetSlot}"]` : ""}${v.targetLabel ? ` "${v.targetLabel}"` : ""}`
          const anc = v.ancestorTag
            ? `${v.ancestorTag}${v.ancestorTestId ? `[data-testid="${v.ancestorTestId}"]` : v.ancestorSlot ? `[data-slot="${v.ancestorSlot}"]` : ""} (r=${v.ancestorBorderRadius}, ov=${v.ancestorOverflow})`
            : "-"
          return `| \`${storyId}\` | \`${v.stage}\` | \`${v.kind}\` | ${escapeCell(target)} | ${escapeCell(v.focusRingSummary)} | ${escapeCell(anc)} | ${escapeCell(v.detail)} |`
        }),
        "",
      )
    }

    writeFileSync(resolve(this.outputDir, "storybook-audit-report.md"), mdLines.join("\n"))

    console.log(
      `\n[storybook-audit] ${passed}/${total} stories passed | overlaps=${geometryCounts.virtualRowOverlaps} actionBars=${geometryCounts.actionBarViolations} brokenImgs=${geometryCounts.brokenImages} lucideRadius=${geometryCounts.lucideIconBorderRadiusViolations} focusGeom=${geometryCounts.keyboardFocusViolations}(sq=${geometryCounts.keyboardFocusSquareInRounded},clip=${geometryCounts.keyboardFocusClippedByOverflow},auto=${geometryCounts.keyboardFocusRawOutlineAuto}) parity=${themeParityCounts.parityFailures} overflows=${geometryCounts.horizontalOverflows} runtimeErrs=${runtimeCounts.pageErrors + runtimeCounts.unhandledRejections + runtimeCounts.consoleErrors + runtimeCounts.failedAssetResponses} a11y(crit=${a11yCounts.critical},ser=${a11yCounts.serious},mod=${a11yCounts.moderate},min=${a11yCounts.minor})`,
    )
  }
}
