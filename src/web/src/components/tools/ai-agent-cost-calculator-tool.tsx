"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, Copy, Download, Link2, RotateCcw } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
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
import { TOOL_ACTION_BTN, TOOL_BRIDGE_CLASS, TOOL_BRIDGE_LINK_CLASS, TOOL_CARD_CLASS, TOOL_CHIP_CLASS, TOOL_SURFACE_CLASS, TOOL_TABS_LIST_CLASS, ToolEmbedDisclosure, ToolOutputPanel, ToolPresetMenu, ToolWorkbenchSection, useEmbedMode, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildCostCalculatorEmbedCode()
const MODES = [{ id: "breakdown", label: "Cost Breakdown" }, { id: "markdown", label: "Markdown Budget" }] as const
const TEAM_FIELDS = [
  { id: "cost-teammates", label: "Teammates", key: "teammates", max: 200 },
  { id: "cost-active-bots", label: "Active bots", key: "activeBots", max: 100 },
  { id: "cost-machines", label: "Machines", key: "machines", max: 50 },
] as const
const BENCHMARK_SLIDERS = [
  { id: "cost-cloud-seat", key: "cloudSeatPrice", label: "Cloud workspace seat fee ($/user/mo)", sliderLabel: "Cloud workspace seat fee slider", testId: "cloud-seat-value", fmt: (v: number) => `${formatUsd(v)}/seat` },
  { id: "cost-cloud-markup", key: "cloudMarkupPct", label: "Cloud token / credit markup (%)", sliderLabel: "Cloud token markup slider", testId: "cloud-markup-value", fmt: (v: number) => `${v}%` },
] as const

const parseNum = (raw: string, min: number, max: number) => clampInt(Number.isFinite(Number(raw)) ? Number(raw) : min, min, max)

export function AiAgentCostCalculatorWorkbench() {
  const isEmbed = useEmbedMode(), urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"breakdown" | "markdown">("breakdown")
  const [period, setPeriod] = useState<"monthly" | "annual">("monthly")
  const [userConfig, setUserConfig] = useState<CostCalculatorConfig | null>(null)
  const [copiedState, setCopiedState] = useTransientState<"markdown" | "share" | "embed">(2000)

  const config = useMemo(() => userConfig ?? decodeCostConfigFromHash(urlHash) ?? DEFAULT_COST_CONFIG, [userConfig, urlHash])
  const calc = useMemo(() => calculateAgentCosts(config), [config])
  const markdown = useMemo(() => buildCostMarkdownReport(config, calc), [config, calc])
  const activePreset = useMemo(() => findMatchingCostPreset(config), [config])
  const mult = period === "annual" ? 12 : 1, unit = period === "annual" ? "/yr" : "/mo", altUnit = period === "annual" ? "/mo" : "/yr"

  const updateConfig = (fn: (prev: CostCalculatorConfig) => CostCalculatorConfig) => setUserConfig((prev) => fn(prev ?? decodeCostConfigFromHash(urlHash) ?? DEFAULT_COST_CONFIG))
  const copyText = (kind: "markdown" | "embed", text: string) => { void copyTextToClipboard(text).then(() => setCopiedState(kind)).catch(() => {}) }
  const handleReset = () => {
    setUserConfig(DEFAULT_COST_CONFIG)
    if (typeof window !== "undefined" && window.location.hash.includes("cfg=")) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
  }
  const handleShareLink = async () => {
    const hash = encodeCostConfigToHash(config)
    const url = typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}${hash}` : `${COST_CALCULATOR_URL}${hash}`
    if (typeof window !== "undefined") window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hash}`)
    try { await copyTextToClipboard(url); setCopiedState("share") } catch { /* ignore clipboard denial */ }
  }

  const shareButton = !isEmbed ? <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} onClick={() => void handleShareLink()} data-testid="cost-share-btn">{copiedState === "share" ? <><Check className="size-3.5" aria-hidden="true" />Link copied</> : <><Link2 className="size-3.5" aria-hidden="true" />Share link</>}</Button> : undefined
  const bridgeContent = (<><span>Bring your Claude Code, Codex, and Cursor subscriptions with $0/seat human collaboration.</span><div className="flex flex-wrap items-center gap-x-4 gap-y-1.5"><Link href="/pricing" className={TOOL_BRIDGE_LINK_CLASS}>Compare Alook plans<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link><Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>Connect local agents free<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></div></>)
  const comparisonCards = [
    { testId: "cloud-cost-card", valueTestId: "cloud-total-value", title: "Cloud seat + markup", badge: "Benchmark", badgeVariant: "outline" as const, cardClass: TOOL_SURFACE_CLASS, total: calc.cloudTotalMonthly * mult, alt: period === "annual" ? calc.cloudTotalMonthly : calc.cloudTotalAnnual, rows: [[`Human seats (${config.teammates} × ${formatUsd(config.cloudSeatPrice)})`, formatUsd(calc.cloudSeatMonthly * mult), false], ["Coding CLIs & direct API", formatUsd(calc.teamAiMonthly * mult), false], [`Cloud token markup (${config.cloudMarkupPct}%)`, formatUsd(calc.cloudMarkupMonthly * mult), false]] as const },
    { testId: "alook-cost-card", valueTestId: "alook-total-value", title: "Your CLIs + Alook", badge: "Zero markup", badgeVariant: "secondary" as const, cardClass: "border border-primary/35 bg-primary/5", total: calc.alookTotalMonthly * mult, alt: period === "annual" ? calc.alookTotalMonthly : calc.alookTotalAnnual, rows: [[`Human seats (${pluralize(config.teammates, "member")})`, "$0", true], ["Your CLI plans & direct API", formatUsd(calc.teamAiMonthly * mult), false], [calc.recommendedPlan.name, formatUsd(calc.alookPlatformMonthly * mult), false]] as const },
  ] as const

  return (
    <ToolWorkbenchSection ariaLabel="AI agent cost calculator workbench" mode={mode} onModeChange={(v) => { if (v === "breakdown" || v === "markdown") setMode(v) }} modeAriaLabel="Calculator view" modes={MODES}>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className={`${TOOL_CARD_CLASS} min-w-0 gap-5 p-4 sm:p-5 lg:col-span-5`}>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <ToolPresetMenu triggerLabel="Team presets" menuLabel={`Team scenarios (${TEAM_COST_PRESETS.length})`} triggerTestId="cost-presets-trigger" items={TEAM_COST_PRESETS.map((p) => ({ id: p.id, label: p.label, description: p.description, selected: activePreset?.id === p.id }))} onSelect={(id) => { const p = TEAM_COST_PRESETS.find((x) => x.id === id); if (p) setUserConfig(p.config) }} />
              <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2.5 text-xs text-muted-foreground`} onClick={handleReset}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button>
            </div>
            {activePreset ? <Badge variant="secondary" className="max-w-full truncate font-mono text-xs" data-testid="active-cost-preset">{activePreset.label}</Badge> : null}
          </div>

          <div className="flex flex-col gap-2">
            <span className="font-heading text-sm font-semibold">1. Team size &amp; connected agents</span>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {TEAM_FIELDS.map((f) => (
                <div key={f.id} className="flex flex-col gap-1.5">
                  <Label htmlFor={f.id}>{f.label}</Label>
                  <Input id={f.id} type="number" min={1} max={f.max} value={config[f.key]} onChange={(e) => updateConfig((p) => ({ ...p, [f.key]: parseNum(e.target.value, 1, f.max) }))} className="h-9.5 font-mono text-sm tabular-nums" />
                </div>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-2.5">
            <div className="flex flex-col gap-0.5">
              <span className="font-heading text-sm font-semibold" id="cost-cli-mix-label">2. Primary coding CLI &amp; API mix (per dev / mo)</span>
              <span className="text-xs text-muted-foreground">Public reference list prices — toggle plans or enter custom direct API spend below.</span>
            </div>
            <div className="flex flex-wrap gap-2" role="group" aria-labelledby="cost-cli-mix-label">
              {CODING_CLI_PLANS.map((plan) => {
                const selected = config.cliPlans.includes(plan.id)
                return <Button key={plan.id} type="button" variant="outline" aria-pressed={selected} data-selected={selected ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => updateConfig((p) => ({ ...p, cliPlans: toggleCliPlan(p.cliPlans, plan.id) }))}>{selected ? <Check className="size-3.5" aria-hidden="true" /> : null}{plan.label}</Button>
              })}
            </div>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2"><Label htmlFor="cost-direct-api">Direct API spend per dev ($/mo)</Label><span className="font-mono text-xs text-muted-foreground tabular-nums">Per dev total: {formatUsd(calc.perDevAiSpend)}/mo</span></div>
              <Input id="cost-direct-api" type="number" min={0} max={5000} step={10} value={config.directApiPerDev} onChange={(e) => updateConfig((p) => ({ ...p, directApiPerDev: parseNum(e.target.value, 0, 5000) }))} className="h-9.5 font-mono text-sm tabular-nums" />
            </div>
          </div>

          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-0.5"><span className="font-heading text-sm font-semibold">3. Cloud workspace benchmark (editable)</span><span className="text-xs text-muted-foreground">Adjust seat pricing and cloud credit/token markup to match your vendor quote.</span></div>
            {BENCHMARK_SLIDERS.map((s) => (
              <div key={s.id} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2"><Label htmlFor={s.id}>{s.label}</Label><span className="font-mono text-xs font-medium tabular-nums" data-testid={s.testId}>{s.fmt(config[s.key])}</span></div>
                <div className="flex items-center gap-3">
                  <Slider min={0} max={100} step={5} value={config[s.key]} onValueChange={(v) => updateConfig((p) => ({ ...p, [s.key]: clampInt(Number(v), 0, 100) }))} className="flex-1"><SliderControl><SliderTrack><SliderRange /><SliderThumb aria-label={s.sliderLabel} /></SliderTrack></SliderControl></Slider>
                  <Input id={s.id} type="number" min={0} max={100} value={config[s.key]} onChange={(e) => updateConfig((p) => ({ ...p, [s.key]: parseNum(e.target.value, 0, 100) }))} className="h-8.5 w-20 font-mono text-xs tabular-nums" />
                </div>
              </div>
            ))}
            <label htmlFor="cost-self-hosted" className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm leading-snug transition-colors hover:bg-muted sm:min-h-9">
              <Checkbox id="cost-self-hosted" checked={config.preferSelfHosted} onCheckedChange={(checked) => updateConfig((p) => ({ ...p, preferSelfHosted: Boolean(checked) }))} />
              <span>Compare Apache 2.0 self-hosted ($0 platform fee)</span>
            </label>
          </div>
        </Card>

        <div className="min-w-0 lg:col-span-7">
          {mode === "markdown" ? (
            <ToolOutputPanel tabs={[{ id: "markdown", label: "Markdown Budget" }]} activeTab="markdown" onTabChange={() => {}} tabsAriaLabel="Budget report format" pathLabel="ai-agent-budget.md" pathTestId="cost-markdown-path" metaText={`${pluralize(config.teammates, "teammate")} · ${calc.recommendedPlan.name}`} previewTestId="cost-markdown-preview" content={markdown} filename="ai-agent-budget.md" extraAction={shareButton} bridge={bridgeContent} embed={{ label: "Embed this free calculator (<iframe>)", snippet: EMBED_SNIPPET, testId: "cost-calculator-embed-snippet" }} />
          ) : (
            <Card className={`${TOOL_CARD_CLASS} gap-4 p-4 sm:p-5 ${isEmbed ? "" : "lg:sticky lg:top-19"}`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <Tabs value={period} onValueChange={(v) => { if (v === "monthly" || v === "annual") setPeriod(v) }}>
                  <TabsList aria-label="Billing period" className={TOOL_TABS_LIST_CLASS}><TabsTrigger value="monthly">Monthly</TabsTrigger><TabsTrigger value="annual">Annual</TabsTrigger></TabsList>
                </Tabs>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" size="sm" className={TOOL_ACTION_BTN} onClick={() => copyText("markdown", markdown)} data-testid="cost-copy-md-btn">
                    {copiedState === "markdown" ? <><Check className="size-3.5" aria-hidden="true" />Copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy Markdown</>}
                  </Button>
                  <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} onClick={() => downloadTextFile("ai-agent-budget.md", markdown)}><Download className="size-3.5" aria-hidden="true" />Download .md</Button>
                  {shareButton}
                  <span className="sr-only" role="status" aria-live="polite">{copiedState === "markdown" ? "Markdown budget copied" : copiedState === "share" ? "Share link copied" : copiedState === "embed" ? "Embed code copied" : ""}</span>
                </div>
              </div>

              <div className="rounded-xl border border-primary/30 bg-primary/10 p-4" data-testid="cost-savings-banner">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs font-medium text-foreground">{calc.annualSavings >= 0 ? `Estimated annual savings with ${calc.recommendedPlan.name}` : "Comparison delta vs custom benchmark"}</span>
                  <Badge variant="secondary" className="font-mono text-xs" data-testid="cost-recommended-badge">{calc.recommendedPlan.name} · {formatUsd(calc.recommendedPlan.monthlyPrice)}/mo</Badge>
                </div>
                <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-heading text-3xl font-semibold tracking-tight tabular-nums sm:text-4xl" data-testid="cost-annual-savings">{formatUsd(calc.annualSavings)}/yr</span>
                  <span className="font-mono text-sm text-muted-foreground tabular-nums">({formatUsd(calc.monthlySavings)}/mo{calc.savingsPercent > 0 ? ` · save ${calc.savingsPercent}%` : ""})</span>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {comparisonCards.map((card) => (
                  <div key={card.testId} className={`${card.cardClass} flex flex-col gap-3 rounded-xl p-4`} data-testid={card.testId}>
                    <div className="flex items-center justify-between gap-2"><span className="font-heading text-sm font-semibold">{card.title}</span><Badge variant={card.badgeVariant} className="font-mono text-xs">{card.badge}</Badge></div>
                    <div className="flex items-baseline gap-2">
                      <span className="font-heading text-2xl font-semibold tabular-nums" data-testid={card.valueTestId}>{formatUsd(card.total)}{unit}</span>
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">{formatUsd(card.alt)}{altUnit}</span>
                    </div>
                    <dl className="m-0 flex flex-col gap-1.5 border-t border-border pt-2.5 text-xs text-muted-foreground">
                      {card.rows.map(([label, val, bold]) => (
                        <div key={label} className="flex justify-between gap-2"><dt>{label}</dt><dd className={`m-0 font-mono text-foreground tabular-nums ${bold ? "font-semibold" : ""}`}>{val}</dd></div>
                      ))}
                    </dl>
                  </div>
                ))}
              </div>

              <div className={`${TOOL_SURFACE_CLASS} flex flex-col gap-1.5 rounded-xl p-3.5 text-xs text-muted-foreground`} data-testid="cost-recommended-plan">
                <div className="flex flex-wrap items-center justify-between gap-2 text-foreground">
                  <span className="font-semibold">Auto-recommended tier: {calc.recommendedPlan.name}</span>
                  <span className="font-mono tabular-nums">{pluralize(config.activeBots, "bot")} · {pluralize(config.machines, "machine")}</span>
                </div>
                <p className="m-0 leading-relaxed">{calc.recommendedPlan.summary}.</p>
                <p className="m-0 leading-relaxed">Apache 2.0 self-hosted option: <strong className="font-mono text-foreground">{formatUsd(calc.selfHostedTotalMonthly * mult)}{unit}</strong> total ($0 platform fee · saves <span className="font-mono text-foreground">{formatUsd(calc.selfHostedAnnualSavings)}/yr</span> vs cloud benchmark, excluding your own server).</p>
              </div>

              {!isEmbed ? <div className={TOOL_BRIDGE_CLASS}>{bridgeContent}</div> : null}
              {!isEmbed ? <ToolEmbedDisclosure label="Embed this free calculator (<iframe>)" snippet={EMBED_SNIPPET} testId="cost-calculator-embed-snippet" copied={copiedState === "embed"} onCopy={() => copyText("embed", EMBED_SNIPPET)} /> : null}
            </Card>
          )}
        </div>
      </div>
    </ToolWorkbenchSection>
  )
}
