"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import * as m from "#paraglide/messages"
import { ArrowRight, Check, Copy, Download, InfoIcon, RotateCcw, TriangleAlertIcon } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Slider, SliderControl, SliderRange, SliderThumb, SliderTrack } from "@/components/ui/slider"
import { Textarea } from "@/components/ui/textarea"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import {
  CONTEXT_CALCULATOR_URL,
  CONTEXT_MODELS,
  CONTEXT_PRESETS,
  DEFAULT_CONTEXT_CONFIG,
  IGNORE_STACKS,
  auditContextBloat,
  buildContextCalculatorEmbedCode,
  buildContextReportMarkdown,
  calculateContextWaterfall,
  calculatePromptCaching,
  decodeContextConfigFromHash,
  encodeContextConfigToHash,
  formatTokens,
  generateClaudeIgnore,
  type ContextCalcConfig,
  type ContextWaterfallSegmentId,
  type IgnoreStackId,
} from "@/lib/tools/claude-context-calculator"
import { downloadTextFile } from "@/lib/tools/tool-browser-actions"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_CLASS, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, ToolAdvancedDisclosure, ToolAuditScoreCard, ToolEmbedDisclosure, ToolOutputPanel, ToolShareButton, ToolStep, ToolSteps, ToolWorkbenchSection, useEmbedMode, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildContextCalculatorEmbedCode()
const MODES = [
  { id: "waterfall", label: m.tools_context_mode_waterfall() },
  { id: "caching", label: m.tools_context_mode_caching() },
  { id: "bloat", label: m.tools_context_mode_bloat() },
] as const
const IGNORE_TABS = [
  { id: "claudeignore", label: ".claudeignore" },
  { id: "cursorignore", label: ".cursorignore" },
] as const
const SHORT_SCENARIO: Record<string, string> = {
  "monorepo-30-mcp": m.tools_context_preset_monorepo(),
  "lean-repo": m.tools_context_preset_lean(),
  "heavy-bloat-compact": m.tools_context_preset_compaction(),
  "codex-compare": m.tools_context_preset_codex(),
}

function getContextSegmentLabel(id: ContextWaterfallSegmentId): string {
  switch (id) {
    case "system":
      return m.tools_context_seg_label_system_baseline()
    case "instructions":
      return m.tools_context_seg_label_instructions()
    case "mcp":
      return m.tools_context_seg_label_mcp_schemas()
    case "workspace":
      return m.tools_context_seg_label_pasted_content()
  }
}

export function ClaudeContextCalculatorWorkbench() {
  const isEmbed = useEmbedMode(), urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"waterfall" | "caching" | "bloat">("waterfall")
  const [userConfig, setUserConfig] = useState<ContextCalcConfig | null>(null)
  const [activePresetId, setActivePresetId] = useState<string | null>(CONTEXT_PRESETS[0].id)
  const [ignoreFile, setIgnoreFile] = useState<"claudeignore" | "cursorignore">("claudeignore")
  const [copiedState, setCopiedState] = useTransientState<"report" | "embed">(2000)

  const config = useMemo(() => userConfig ?? decodeContextConfigFromHash(urlHash) ?? DEFAULT_CONTEXT_CONFIG, [userConfig, urlHash])
  const wf = useMemo(() => calculateContextWaterfall(config), [config])
  const cache = useMemo(() => calculatePromptCaching(wf.totalUsed, config.cacheTurns, config.longPauses, wf.model.inputUsdPer1M), [wf.totalUsed, config.cacheTurns, config.longPauses, wf.model.inputUsdPer1M])
  const audit = useMemo(() => auditContextBloat(config, wf), [config, wf])
  const reportMd = useMemo(() => buildContextReportMarkdown(config, wf, cache), [config, wf, cache])
  const ignoreContent = useMemo(() => generateClaudeIgnore(config.ignoreStacks), [config.ignoreStacks])

  const updateConfig = (fn: (prev: ContextCalcConfig) => ContextCalcConfig) => { setActivePresetId(null); setUserConfig((prev) => fn(prev ?? decodeContextConfigFromHash(urlHash) ?? DEFAULT_CONTEXT_CONFIG)) }
  const toggleStack = (id: IgnoreStackId) => updateConfig((p) => ({ ...p, ignoreStacks: p.ignoreStacks.includes(id) ? p.ignoreStacks.filter((x) => x !== id) : [...p.ignoreStacks, id] }))
  const copyText = (kind: "report" | "embed", text: string) => { void copyTextToClipboard(text).then(() => setCopiedState(kind)).catch(() => {}) }

  const shareButton = <ToolShareButton fallbackUrl={CONTEXT_CALCULATOR_URL} getHash={() => encodeContextConfigToHash(config)} testId="context-share-btn" />
  const bridge = (
    <>
      <span>{m.tools_context_bridge_text()}</span>
      <Link href="/" className={TOOL_BRIDGE_LINK_CLASS}>
        {m.tools_common_try_alook_free()}
        <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
      </Link>
    </>
  )
  const embed = { label: m.tools_context_embed_label(), snippet: EMBED_SNIPPET, testId: "context-embed-snippet" }

  const cacheCards = [
    {
      id: "none",
      title: m.tools_context_cache_none_title(),
      badge: m.tools_context_cache_none_badge(),
      data: cache.uncached,
      active: cache.winner === "none",
      note: m.tools_context_cache_none_note(),
    },
    {
      id: "5m",
      title: m.tools_context_cache_5m_title(),
      badge: m.tools_context_cache_5m_badge(),
      data: cache.ttl5m,
      active: cache.winner === "5m",
      note: m.tools_context_cache_5m_note({
        writes: pluralize(cache.ttl5m.writes, "cache write"),
        pauses: pluralize(config.longPauses, "pause"),
      }),
    },
    {
      id: "1h",
      title: m.tools_context_cache_1h_title(),
      badge: m.tools_context_cache_1h_badge(),
      data: cache.ttl1h,
      active: cache.winner === "1h",
      note: m.tools_context_cache_1h_note(),
    },
  ] as const

  return (
    <ToolWorkbenchSection
      ariaLabel={m.tools_context_workbench_aria()}
      mode={mode}
      onModeChange={(v) => {
        if (v === "waterfall" || v === "caching" || v === "bloat") setMode(v)
      }}
      modeAriaLabel={m.tools_context_mode_aria()}
      modes={MODES}
    >
      {mode === "waterfall" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="order-2 flex min-w-0 flex-col lg:order-1">
            <ToolSteps>
              <ToolStep
                step={1}
                title={m.tools_context_step_scenario()}
                action={
                  activePresetId !== CONTEXT_PRESETS[0].id ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`}
                      onClick={() => {
                        setUserConfig(DEFAULT_CONTEXT_CONFIG)
                        setActivePresetId(CONTEXT_PRESETS[0].id)
                      }}
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      {m.tools_common_reset()}
                    </Button>
                  ) : null
                }
              >
                <div
                  className="grid grid-cols-2 gap-1.5"
                  role="group"
                  aria-label={m.tools_context_presets_aria()}
                  data-testid="context-presets-trigger"
                >
                  {CONTEXT_PRESETS.map((p) => { const sel = activePresetId === p.id; return <Button key={p.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={`${TOOL_CHIP_CLASS} justify-start`} onClick={() => { setUserConfig(p.config); setActivePresetId(p.id) }}>{sel ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : null}<span className="truncate">{SHORT_SCENARIO[p.id] ?? p.label}</span></Button> })}
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="ctx-model-select" className="text-xs">{m.tools_context_model_label()}</Label>
                  <Select value={config.modelId} onValueChange={(v) => { if (v) updateConfig((p) => ({ ...p, modelId: v })) }}>
                    <SelectTrigger id="ctx-model-select" size="sm" className="w-full font-mono text-xs"><SelectValue>{wf.model.label}</SelectValue></SelectTrigger>
                    <SelectContent>
                      {CONTEXT_MODELS.map((model) => (
                        <SelectItem key={model.id} value={model.id} className="font-mono text-xs">
                          {model.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </ToolStep>

              <ToolStep step={2} title={m.tools_context_step_tune()}>
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium">{m.tools_context_mcp_tools_label()}</span>
                    <span className="font-mono text-muted-foreground tabular-nums" data-testid="ctx-mcp-count">
                      {config.mcpTools} · {formatTokens(wf.mcpTokens)} tok
                    </span>
                  </div>
                  <Slider
                    min={0}
                    max={250}
                    step={5}
                    value={config.mcpTools}
                    onValueChange={(v) => updateConfig((p) => ({ ...p, mcpTools: Math.round(Number(v)) }))}
                  >
                    <SliderControl>
                      <SliderTrack>
                        <SliderRange />
                        <SliderThumb aria-label={m.tools_context_mcp_slider_aria()} />
                      </SliderTrack>
                    </SliderControl>
                  </Slider>
                </div>
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="ctx-workspace-text" className="text-xs">
                      {m.tools_context_workspace_label()}
                    </Label>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {formatTokens(wf.workspaceTokens)} tok
                    </span>
                  </div>
                  <Textarea
                    id="ctx-workspace-text"
                    value={config.workspaceText}
                    onChange={(e) => updateConfig((p) => ({ ...p, workspaceText: e.target.value }))}
                    placeholder={m.tools_context_workspace_placeholder()}
                    className="min-h-24 font-mono text-xs leading-relaxed"
                  />
                </div>
              </ToolStep>
            </ToolSteps>

            <ToolAdvancedDisclosure
              label={m.tools_context_adv_label()}
              summary={m.tools_context_adv_summary({
                tokens: formatTokens(wf.instructionTokens),
                skills: String(config.loadedSkills),
              })}
            >
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-medium">{m.tools_context_skills_label()}</span>
                  <span className="font-mono text-muted-foreground tabular-nums" data-testid="ctx-skills-count">
                    {m.tools_context_skills_count({
                      count: String(config.loadedSkills),
                      tokens: formatTokens(wf.skillTokens),
                    })}
                  </span>
                </div>
                <Slider
                  min={0}
                  max={60}
                  step={1}
                  value={config.loadedSkills}
                  onValueChange={(v) => updateConfig((p) => ({ ...p, loadedSkills: Math.round(Number(v)) }))}
                >
                  <SliderControl>
                    <SliderTrack>
                      <SliderRange />
                      <SliderThumb aria-label={m.tools_context_skills_slider_aria()} />
                    </SliderTrack>
                  </SliderControl>
                </Slider>
              </div>
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="ctx-claude-md" className="text-xs">
                    {m.tools_context_claude_md_label()}
                  </Label>
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {formatTokens(wf.instructionTokens)} tok
                  </span>
                </div>
                <Textarea
                  id="ctx-claude-md"
                  value={config.claudeMdText}
                  onChange={(e) => updateConfig((p) => ({ ...p, claudeMdText: e.target.value }))}
                  placeholder={m.tools_context_claude_md_placeholder()}
                  className="min-h-24 font-mono text-xs leading-relaxed"
                />
              </div>
            </ToolAdvancedDisclosure>
          </div>

          <div className="order-1 flex min-w-0 flex-col lg:order-2">
            <div className="flex flex-col gap-3 p-4 sm:p-5" data-testid="context-waterfall-summary">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-baseline gap-2">
                  <span className="font-heading text-4xl font-semibold tracking-tight tabular-nums" data-testid="ctx-total-tokens">{formatTokens(wf.totalUsed)}</span>
                  <span className="font-mono text-xs text-muted-foreground">/ {formatTokens(wf.model.windowTokens)} ({wf.usedPct}%)</span>
                </div>
                <Badge variant={wf.isCompactionZone ? "destructive" : "secondary"} className="gap-1 font-mono text-xs" data-testid="ctx-compaction-badge">
                  {wf.isCompactionZone ? (
                    <>
                      <TriangleAlertIcon className="size-3.5" aria-hidden="true" />
                      {m.tools_context_compaction_zone({ pct: String(wf.model.compactPct) })}
                    </>
                  ) : (
                    <>
                      {m.tools_context_healthy_badge({ tokens: formatTokens(wf.tokensUntilCompact) })}
                    </>
                  )}
                </Badge>
              </div>
              <div className="relative">
                <div
                  className="flex h-5 w-full overflow-hidden rounded-lg bg-muted"
                  role="progressbar"
                  aria-label={m.tools_context_progress_aria()}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.min(100, Math.round(wf.usedPct))}
                >
                  {wf.segments.map((seg) => {
                    const segLabel = getContextSegmentLabel(seg.id)
                    return (
                      <div
                        key={seg.id}
                        className={`h-full ${seg.tokens > 0 ? "min-w-1.5" : ""} ${seg.barClass}`}
                        style={{ width: `${seg.pct}%` }}
                        title={m.tools_context_seg_title({
                          label: segLabel,
                          tokens: formatTokens(seg.tokens),
                        })}
                      />
                    )
                  })}
                </div>
                <span
                  className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-destructive/80"
                  style={{ left: `${wf.model.compactPct}%` }}
                  aria-hidden="true"
                />
              </div>
              <div className="flex items-center justify-between font-mono text-xs text-muted-foreground">
                <span>0%</span>
                <span className="text-destructive">
                  {m.tools_context_compact_marker({
                    pct: String(wf.model.compactPct),
                    tokens: formatTokens(wf.compactThreshold),
                  })}
                </span>
                <span>100%</span>
              </div>
            </div>

            <ul className="m-0 flex list-none flex-col gap-1 px-4 py-1 sm:px-5">
              {wf.segments.map((seg) => (
                <li
                  key={seg.id}
                  className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs odd:bg-muted/20"
                >
                  <span className="inline-flex items-center gap-2 font-medium text-foreground">
                    <span className={`size-2 rounded-full ${seg.barClass}`} aria-hidden="true" />
                    {getContextSegmentLabel(seg.id)}
                  </span>
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {formatTokens(seg.tokens)} ({seg.pct}%)
                  </span>
                </li>
              ))}
            </ul>

            <div className="grid grid-cols-3 gap-2.5 px-4 py-3 text-center sm:px-5">
              {[
                [m.tools_context_kpi_overhead(), `${wf.overheadPct}%`, `${formatTokens(wf.fixedOverhead)} tok`],
                [
                  m.tools_context_kpi_turns(),
                  wf.isCompactionZone ? "0" : `~${wf.remainingTurns}`,
                  m.tools_context_kpi_turns_sub(),
                ],
                [
                  m.tools_context_kpi_bloat(),
                  `${audit.score}/100`,
                  m.tools_audit_grade({ grade: audit.grade }),
                ],
              ].map(([label, val, sub]) => (
                <div key={label} className="rounded-xl bg-muted/30 px-2 py-3">
                  <span className="block text-xs text-muted-foreground">{label}</span>
                  <span className="mt-0.5 block font-heading text-lg font-semibold tabular-nums">{val}</span>
                  <span className="block font-mono text-xs text-muted-foreground">{sub}</span>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 sm:px-5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TOOL_ACTION_BTN}
                onClick={() => copyText("report", reportMd)}
                data-testid="context-copy-btn"
              >
                {copiedState === "report" ? (
                  <>
                    <Check className="size-3.5" aria-hidden="true" />
                    {m.common_state_copied()}
                  </>
                ) : (
                  <>
                    <Copy className="size-3.5" aria-hidden="true" />
                    {m.tools_context_copy_summary()}
                  </>
                )}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={TOOL_ACTION_BTN}
                onClick={() => downloadTextFile("context-window-audit.md", reportMd)}
              >
                <Download className="size-3.5" aria-hidden="true" />
                {m.tools_context_export_md()}
              </Button>
              {shareButton}
            </div>

            <p className="m-0 flex items-center gap-2 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground sm:px-5">
              <InfoIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span>
                {m.tools_context_heuristic_p1()}
                <code>/v1/messages/count_tokens</code>
                {m.tools_context_heuristic_p2()}
              </span>
            </p>
            {!isEmbed ? <div className={TOOL_BRIDGE_CLASS}>{bridge}</div> : null}
            {!isEmbed ? <ToolEmbedDisclosure label={embed.label} snippet={embed.snippet} testId={embed.testId} copied={copiedState === "embed"} onCopy={() => copyText("embed", embed.snippet)} /> : null}
          </div>
        </div>
      ) : mode === "caching" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <ToolSteps>
            <ToolStep
              step={1}
              title={m.tools_context_caching_step_turns()}
              hint={m.tools_context_caching_step_hint({
                tokens: formatTokens(wf.totalUsed),
                rate: String(wf.model.inputUsdPer1M),
              })}
            >
              {[
                {
                  id: "cache-turns",
                  key: "cacheTurns" as const,
                  label: m.tools_context_caching_turns_label(),
                  val: m.tools_context_caching_turns_val({ count: String(config.cacheTurns) }),
                  testId: "cache-turns-val",
                  min: 1,
                  max: 40,
                },
                {
                  id: "cache-pauses",
                  key: "longPauses" as const,
                  label: m.tools_context_caching_pauses_label(),
                  val: pluralize(config.longPauses, "pause"),
                  testId: "cache-pauses-val",
                  min: 0,
                  max: 8,
                },
              ].map((s) => (
                <div key={s.id} className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs"><span className="font-medium">{s.label}</span><span className="font-mono font-medium tabular-nums" data-testid={s.testId}>{s.val}</span></div>
                  <Slider min={s.min} max={s.max} step={1} value={config[s.key]} onValueChange={(v) => updateConfig((p) => ({ ...p, [s.key]: Math.round(Number(v)) }))}><SliderControl><SliderTrack><SliderRange /><SliderThumb aria-label={s.label} /></SliderTrack></SliderControl></Slider>
                </div>
              ))}
            </ToolStep>
            <ToolStep step={2} title={m.tools_context_caching_step_spend()} status="idle">
              <p className="m-0 text-xs leading-relaxed text-muted-foreground">
                {m.tools_context_caching_spend_prefix()}
                <Link href="/tools/ai-agent-cost-calculator" className={TOOL_BRIDGE_LINK_CLASS}>
                  {m.campaign_ai_team_chat_pillar_rel_4_title()}
                </Link>
                {m.common_sentence_period()}
              </p>
            </ToolStep>
          </ToolSteps>

          <div className="flex min-w-0 flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/20 px-4 py-3">
              <span className="font-heading text-sm font-semibold">{m.tools_context_caching_heading()}</span>
              <Badge variant="secondary" className="font-mono text-xs" data-testid="cache-winner-badge">
                {m.tools_context_caching_best_fit({
                  winner:
                    cache.winner === "1h"
                      ? m.tools_context_caching_winner_1h()
                      : cache.winner === "5m"
                        ? m.tools_context_caching_winner_5m()
                        : m.tools_context_caching_winner_none(),
                })}
              </Badge>
            </div>
            <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-3">
              {cacheCards.map((c) => (
                <div
                  key={c.id}
                  className={`flex flex-col gap-1.5 rounded-xl p-4 ${c.active ? "bg-primary/8" : "bg-muted/30"}`}
                  data-testid={`cache-card-${c.id}`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="font-heading text-sm font-semibold">{c.title}</span>
                    {c.active ? (
                      <Badge variant="secondary" className="font-mono text-xs">
                        {m.tools_context_caching_lowest_badge()}
                      </Badge>
                    ) : null}
                  </div>
                  <span className="font-mono text-xs text-muted-foreground">{c.badge}</span>
                  <span className="font-heading text-2xl font-semibold tabular-nums">${c.data.usd.toFixed(3)}</span>
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    {`${formatTokens(c.data.tokens)} eq.${
                      c.data.savingsPct > 0
                        ? m.tools_cost_save_pct_suffix({ pct: String(c.data.savingsPct) })
                        : ""
                    }`}
                  </span>
                  <p className="mt-1 mb-0 text-xs leading-snug text-muted-foreground">{c.note}</p>
                </div>
              ))}
            </div>
            {!isEmbed ? <div className={TOOL_BRIDGE_CLASS}>{bridge}</div> : null}
          </div>
        </div>
      ) : (
        <div className={TOOL_SPLIT_CLASS}>
          <ToolAuditScoreCard
            score={audit.score}
            grade={audit.grade}
            scoreLabel={m.tools_context_audit_score_label()}
            progressLabel={m.tools_context_audit_progress()}
            summary={audit.summary}
            metaText={m.tools_context_audit_meta({
              pct: String(wf.usedPct),
              tools: String(config.mcpTools),
            })}
            checks={audit.checks}
            emptyHint={m.tools_context_audit_empty()}
          />
          <div className="flex min-w-0 flex-col">
            <div className="p-4">
              <span className="block font-heading text-sm font-semibold">
                {m.tools_context_ignore_heading()}
              </span>
              <div className="mt-2 grid grid-cols-2 gap-1.5">
                {IGNORE_STACKS.map((st) => <label key={st.id} htmlFor={`ig-${st.id}`} className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-muted"><Checkbox id={`ig-${st.id}`} checked={config.ignoreStacks.includes(st.id)} onCheckedChange={() => toggleStack(st.id)} /><span>{st.label}</span></label>)}
              </div>
            </div>
            <ToolOutputPanel
              tabs={IGNORE_TABS}
              activeTab={ignoreFile}
              onTabChange={(v) => setIgnoreFile(v as "claudeignore" | "cursorignore")}
              tabsAriaLabel={m.tools_context_ignore_tabs_aria()}
              pathLabel={`.${ignoreFile}`}
              pathTestId="claudeignore-output-path"
              metaText={pluralize(ignoreContent.split("\n").length, "line")}
              previewTestId="claudeignore-output-preview"
              content={ignoreContent}
              filename={`.${ignoreFile}`}
              mimeType="text/plain;charset=utf-8"
              extraAction={shareButton}
              bridge={bridge}
              embed={embed}
            />
          </div>
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
