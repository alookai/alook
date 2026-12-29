"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import * as m from "#paraglide/messages"
import { ArrowRight, Check, Copy, Download, RotateCcw } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Slider, SliderControl, SliderRange, SliderThumb, SliderTrack } from "@/components/ui/slider"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { downloadTextFile } from "@/lib/tools/tool-browser-actions"
import { CODING_CLI_PLANS, COST_CALCULATOR_URL, DEFAULT_COST_CONFIG, TEAM_COST_PRESETS, buildCostCalculatorEmbedCode, buildCostMarkdownReport, calculateAgentCosts, clampInt, decodeCostConfigFromHash, encodeCostConfigToHash, findMatchingCostPreset, formatUsd, toggleCliPlan, type CostCalculatorConfig } from "@/lib/tools/ai-agent-cost-calculator"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_CLASS, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, TOOL_TABS_LIST_CLASS, TOOL_TABS_SCROLL_CLASS, ToolAdvancedDisclosure, ToolEmbedDisclosure, ToolOutputPanel, ToolShareButton, ToolStep, ToolSteps, ToolWorkbenchSection, useEmbedMode, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildCostCalculatorEmbedCode()
const MODES = [
  { id: "breakdown", label: m.tools_cost_mode_breakdown() },
  { id: "markdown", label: m.tools_cost_mode_markdown() },
] as const
const SHORT_PRESET_LABELS: Record<string, string> = {
  "solo-indie": m.tools_agents_md_collab_solo(),
  "startup-5": m.tools_cost_preset_startup(),
  "squad-12": m.tools_cost_preset_squad(),
  "heavy-api": m.tools_cost_preset_heavy_api(),
}
const SHORT_CLI_LABELS: Record<string, string> = {
  "claude-pro": m.tools_cost_cli_claude_pro(),
  "claude-max": m.tools_cost_cli_claude_max(),
  "codex-plus": m.tools_cost_cli_codex_plus(),
  "codex-pro": m.tools_cost_cli_codex_pro(),
  "cursor-pro": m.tools_cost_cli_cursor_pro(),
}
const TEAM_FIELDS = [
  { id: "cost-teammates", label: m.tools_cost_field_teammates(), key: "teammates", max: 200 },
  { id: "cost-active-bots", label: m.tools_cost_field_active_bots(), key: "activeBots", max: 100 },
  { id: "cost-machines", label: m.home_preview_machines_heading(), key: "machines", max: 50 },
] as const
const BENCHMARK_SLIDERS = [
  {
    id: "cost-cloud-seat",
    key: "cloudSeatPrice",
    label: m.tools_cost_slider_seat_label(),
    sliderLabel: m.tools_cost_slider_seat_aria(),
    testId: "cloud-seat-value",
    fmt: (v: number) => `${formatUsd(v)}/seat`,
  },
  {
    id: "cost-cloud-markup",
    key: "cloudMarkupPct",
    label: m.tools_cost_slider_markup_label(),
    sliderLabel: m.tools_cost_slider_markup_aria(),
    testId: "cloud-markup-value",
    fmt: (v: number) => `${v}%`,
  },
] as const
const parseNum = (raw: string, min: number, max: number) => clampInt(Number.isFinite(Number(raw)) ? Number(raw) : min, min, max)

export function AiAgentCostCalculatorWorkbench() {
  const isEmbed = useEmbedMode(), urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"breakdown" | "markdown">("breakdown")
  const [period, setPeriod] = useState<"monthly" | "annual">("annual")
  const [userConfig, setUserConfig] = useState<CostCalculatorConfig | null>(null)
  const [copiedState, setCopiedState] = useTransientState<"markdown" | "embed">(2000)

  const config = useMemo(() => userConfig ?? decodeCostConfigFromHash(urlHash) ?? DEFAULT_COST_CONFIG, [userConfig, urlHash])
  const calc = useMemo(() => calculateAgentCosts(config), [config])
  const markdown = useMemo(() => buildCostMarkdownReport(config, calc), [config, calc])
  const activePreset = useMemo(() => findMatchingCostPreset(config), [config])
  const mult = period === "annual" ? 12 : 1, unit = period === "annual" ? "/yr" : "/mo", altUnit = period === "annual" ? "/mo" : "/yr"
  const heroSavings = period === "annual" ? calc.annualSavings : calc.monthlySavings
  const subSavings = period === "annual" ? calc.monthlySavings : calc.annualSavings
  const maxBar = Math.max(1, calc.cloudTotalMonthly, calc.alookTotalMonthly)

  const updateConfig = (fn: (prev: CostCalculatorConfig) => CostCalculatorConfig) => setUserConfig((prev) => fn(prev ?? decodeCostConfigFromHash(urlHash) ?? DEFAULT_COST_CONFIG))
  const copyText = (kind: "markdown" | "embed", text: string) => { void copyTextToClipboard(text).then(() => setCopiedState(kind)).catch(() => {}) }
  const handleReset = () => {
    setUserConfig(DEFAULT_COST_CONFIG)
    if (typeof window !== "undefined" && window.location.hash.includes("cfg=")) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
  }

  const shareButton = <ToolShareButton fallbackUrl={COST_CALCULATOR_URL} getHash={() => encodeCostConfigToHash(config)} testId="cost-share-btn" />
  const bridgeContent = (
    <>
      <span>{m.tools_cost_bridge_text()}</span>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Link href="/pricing" className={TOOL_BRIDGE_LINK_CLASS}>
          {m.tools_cost_bridge_compare()}
          <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
        </Link>
        <Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>
          {m.tools_common_connect_local_agents()}
          <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
        </Link>
      </div>
    </>
  )
  const comparisonCols = [
    {
      testId: "cloud-cost-card",
      valueTestId: "cloud-total-value",
      title: m.tools_cost_col_cloud_title(),
      total: calc.cloudTotalMonthly * mult,
      alt: period === "annual" ? calc.cloudTotalMonthly : calc.cloudTotalAnnual,
      rows: [
        [
          m.tools_cost_col_cloud_seats({
            teammates: String(config.teammates),
            price: formatUsd(config.cloudSeatPrice),
          }),
          formatUsd(calc.cloudSeatMonthly * mult),
          false,
        ],
        [m.tools_cost_col_cloud_clis(), formatUsd(calc.teamAiMonthly * mult), false],
        [
          m.tools_cost_col_cloud_markup({ pct: String(config.cloudMarkupPct) }),
          formatUsd(calc.cloudMarkupMonthly * mult),
          false,
        ],
      ] as const,
    },
    {
      testId: "alook-cost-card",
      valueTestId: "alook-total-value",
      title: m.tools_cost_col_alook_title(),
      total: calc.alookTotalMonthly * mult,
      alt: period === "annual" ? calc.alookTotalMonthly : calc.alookTotalAnnual,
      rows: [
        [
          m.tools_cost_col_alook_seats({ members: pluralize(config.teammates, "member") }),
          "$0",
          true,
        ],
        [m.tools_cost_col_alook_clis(), formatUsd(calc.teamAiMonthly * mult), false],
        [calc.recommendedPlan.name, formatUsd(calc.alookPlatformMonthly * mult), false],
      ] as const,
    },
  ] as const

  return (
    <ToolWorkbenchSection
      ariaLabel={m.tools_cost_workbench_aria()}
      mode={mode}
      onModeChange={(v) => {
        if (v === "breakdown" || v === "markdown") setMode(v)
      }}
      modeAriaLabel={m.tools_cost_mode_aria()}
      modes={MODES}
    >
      <div className={TOOL_SPLIT_CLASS}>
        <div className="flex min-w-0 flex-col">
          <ToolSteps>
            <ToolStep
              step={1}
              title={m.tools_cost_step_team()}
              action={
                activePreset?.id !== TEAM_COST_PRESETS[1].id ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`}
                    onClick={handleReset}
                  >
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    {m.tools_common_reset()}
                  </Button>
                ) : null
              }
            >
              <div
                className="flex flex-wrap gap-1.5"
                role="group"
                aria-label={m.tools_cost_presets_aria()}
                data-testid="cost-presets-trigger"
              >
                {TEAM_COST_PRESETS.map((p) => { const sel = activePreset?.id === p.id; return <Button key={p.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => setUserConfig(p.config)}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{SHORT_PRESET_LABELS[p.id] ?? p.label}</Button> })}
              </div>
              <div className="grid grid-cols-3 gap-2">
                {TEAM_FIELDS.map((f) => (
                  <div key={f.id} className="flex flex-col gap-1">
                    <Label htmlFor={f.id} className="text-xs">{f.label}</Label>
                    <Input id={f.id} type="number" min={1} max={f.max} value={config[f.key]} onChange={(e) => updateConfig((p) => ({ ...p, [f.key]: parseNum(e.target.value, 1, f.max) }))} className="h-9 font-mono text-xs tabular-nums" />
                  </div>
                ))}
              </div>
            </ToolStep>

            <ToolStep step={2} title={m.tools_cost_step_clis()} hint={m.tools_cost_step_clis_hint()}>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label={m.tools_cost_clis_aria()}>
                {CODING_CLI_PLANS.map((plan) => { const sel = config.cliPlans.includes(plan.id); return <Button key={plan.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => updateConfig((p) => ({ ...p, cliPlans: toggleCliPlan(p.cliPlans, plan.id) }))}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{SHORT_CLI_LABELS[plan.id] ?? plan.label}</Button> })}
              </div>
            </ToolStep>
          </ToolSteps>

          <ToolAdvancedDisclosure
            label={m.tools_cost_adv_label()}
            summary={m.tools_cost_adv_summary({
              api: String(config.directApiPerDev),
              seat: String(config.cloudSeatPrice),
              markup: String(config.cloudMarkupPct),
            })}
          >
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="cost-direct-api" className="text-xs">
                  {m.tools_cost_direct_api_label()}
                </Label>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {formatUsd(calc.perDevAiSpend)}/dev/mo
                </span>
              </div>
              <Input id="cost-direct-api" type="number" min={0} max={5000} step={10} value={config.directApiPerDev} onChange={(e) => updateConfig((p) => ({ ...p, directApiPerDev: parseNum(e.target.value, 0, 5000) }))} className="h-8.5 font-mono text-xs tabular-nums" />
            </div>
            {BENCHMARK_SLIDERS.map((s) => (
              <div key={s.id} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2"><Label htmlFor={s.id} className="text-xs">{s.label}</Label><span className="font-mono text-xs font-medium tabular-nums" data-testid={s.testId}>{s.fmt(config[s.key])}</span></div>
                <div className="flex items-center gap-2.5">
                  <Slider min={0} max={100} step={5} value={config[s.key]} onValueChange={(v) => updateConfig((p) => ({ ...p, [s.key]: clampInt(Number(v), 0, 100) }))} className="flex-1"><SliderControl><SliderTrack><SliderRange /><SliderThumb aria-label={s.sliderLabel} /></SliderTrack></SliderControl></Slider>
                  <Input id={s.id} type="number" min={0} max={100} value={config[s.key]} onChange={(e) => updateConfig((p) => ({ ...p, [s.key]: parseNum(e.target.value, 0, 100) }))} className="h-8 w-16 font-mono text-xs tabular-nums" />
                </div>
              </div>
            ))}
            <label htmlFor="cost-self-hosted" className="flex min-h-8 cursor-pointer items-center gap-2 text-xs">
              <Checkbox id="cost-self-hosted" checked={config.preferSelfHosted} onCheckedChange={(checked) => updateConfig((p) => ({ ...p, preferSelfHosted: Boolean(checked) }))} />
              <span>{m.tools_cost_self_hosted_label()}</span>
            </label>
          </ToolAdvancedDisclosure>
        </div>

        {mode === "markdown" ? (
          <ToolOutputPanel
            tabs={[]}
            activeTab="markdown"
            onTabChange={() => {}}
            tabsAriaLabel={m.tools_cost_output_aria()}
            pathLabel="ai-agent-budget.md"
            pathTestId="cost-markdown-path"
            metaText={`${pluralize(config.teammates, "teammate")} · ${calc.recommendedPlan.name}`}
            previewTestId="cost-markdown-preview"
            content={markdown}
            filename="ai-agent-budget.md"
            extraAction={shareButton}
            bridge={bridgeContent}
            embed={{
              label: m.tools_cost_embed_label(),
              snippet: EMBED_SNIPPET,
              testId: "cost-calculator-embed-snippet",
            }}
          />
        ) : (
          <div className="flex min-w-0 flex-col">
            <div className="flex flex-col gap-4 p-4 sm:p-5" data-testid="cost-savings-banner">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs font-medium text-muted-foreground">
                  {calc.annualSavings >= 0
                    ? m.tools_cost_savings_heading({ plan: calc.recommendedPlan.name })
                    : m.tools_cost_delta_heading()}
                </span>
                <Tabs value={period} onValueChange={(v) => { if (v === "monthly" || v === "annual") setPeriod(v) }} className="max-w-full">
                  <div className={TOOL_TABS_SCROLL_CLASS}>
                    <TabsList aria-label={m.tools_cost_period_aria()} className={TOOL_TABS_LIST_CLASS}>
                      <TabsTrigger value="monthly">{m.pricing_studio_chip()}</TabsTrigger>
                      <TabsTrigger value="annual">{m.tools_cost_period_annual()}</TabsTrigger>
                    </TabsList>
                  </div>
                </Tabs>
              </div>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="font-heading text-4xl font-semibold tracking-tight tabular-nums" data-testid="cost-annual-savings">{formatUsd(heroSavings)}{unit}</span>
                <span className="font-mono text-xs text-muted-foreground tabular-nums">
                  {`(${formatUsd(subSavings)}${altUnit}${
                    calc.savingsPercent > 0
                      ? m.tools_cost_save_pct_suffix({ pct: String(calc.savingsPercent) })
                      : ""
                  })`}
                </span>
              </div>
              <div className="flex flex-col gap-2">
                {[
                  {
                    label: m.tools_cost_bar_cloud(),
                    val: calc.cloudTotalMonthly * mult,
                    pct: Math.round((calc.cloudTotalMonthly / maxBar) * 100),
                    cls: "bg-muted-foreground/45",
                  },
                  {
                    label: m.tools_cost_col_alook_title(),
                    val: calc.alookTotalMonthly * mult,
                    pct: Math.round((calc.alookTotalMonthly / maxBar) * 100),
                    cls: "bg-primary",
                  },
                ].map((bar) => (
                  <div key={bar.label} className="flex flex-col gap-1">
                    <div className="flex items-center justify-between text-xs"><span className="text-muted-foreground">{bar.label}</span><span className="font-mono font-medium tabular-nums">{formatUsd(bar.val)}{unit}</span></div>
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-muted"><div className={`h-full rounded-full ${bar.cls}`} style={{ width: `${Math.max(4, bar.pct)}%` }} /></div>
                  </div>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 px-4 py-1 sm:grid-cols-2">
              {comparisonCols.map((col) => (
                <div key={col.testId} className="flex flex-col gap-2.5 rounded-xl bg-muted/35 p-4" data-testid={col.testId}>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-heading text-sm font-semibold">{col.title}</span>
                    <span className="font-heading text-xl font-semibold tabular-nums" data-testid={col.valueTestId}>{formatUsd(col.total)}{unit}</span>
                  </div>
                  <dl className="m-0 flex flex-col gap-1 text-xs text-muted-foreground">
                    {col.rows.map(([label, val, bold]) => <div key={label} className="flex justify-between gap-2"><dt>{label}</dt><dd className={`m-0 font-mono text-foreground tabular-nums ${bold ? "font-semibold" : ""}`}>{val}</dd></div>)}
                  </dl>
                </div>
              ))}
            </div>

            <div className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/25 px-4 py-2.5 text-xs text-muted-foreground" data-testid="cost-recommended-plan">
              <span>
                {m.tools_cost_recommended_prefix()}
                <strong className="text-foreground" data-testid="cost-recommended-badge">
                  {m.tools_cost_plan_price_monthly({
                    name: calc.recommendedPlan.name,
                    price: formatUsd(calc.recommendedPlan.monthlyPrice),
                  })}
                </strong>
                {m.tools_cost_recommended_self_hosted()}
              </span>
              <span className="font-mono tabular-nums">{pluralize(config.activeBots, "bot")} · {pluralize(config.machines, "machine")}</span>
            </div>

            <div className="flex flex-wrap items-center gap-2 px-4 py-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TOOL_ACTION_BTN}
                onClick={() => copyText("markdown", markdown)}
                data-testid="cost-copy-md-btn"
              >
                {copiedState === "markdown" ? (
                  <>
                    <Check className="size-3.5" aria-hidden="true" />
                    {m.common_state_copied()}
                  </>
                ) : (
                  <>
                    <Copy className="size-3.5" aria-hidden="true" />
                    {m.community_social_invite_badge_copy_markdown()}
                  </>
                )}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TOOL_ACTION_BTN}
                onClick={() => downloadTextFile("ai-agent-budget.md", markdown)}
              >
                <Download className="size-3.5" aria-hidden="true" />
                {m.tools_cost_download_md()}
              </Button>
              {shareButton}
              <span className="sr-only" role="status" aria-live="polite">
                {copiedState === "markdown"
                  ? m.tools_cost_status_md_copied()
                  : copiedState === "embed"
                    ? m.tools_shell_embed_copied()
                    : ""}
              </span>
            </div>

            {!isEmbed ? <div className={TOOL_BRIDGE_CLASS}>{bridgeContent}</div> : null}
            {!isEmbed ? (
              <ToolEmbedDisclosure
                label={m.tools_cost_embed_label()}
                snippet={EMBED_SNIPPET}
                testId="cost-calculator-embed-snippet"
                copied={copiedState === "embed"}
                onCopy={() => copyText("embed", EMBED_SNIPPET)}
              />
            ) : null}
          </div>
        )}
      </div>
    </ToolWorkbenchSection>
  )
}
