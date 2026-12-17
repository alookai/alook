"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, Copy, Download, Gauge, InfoIcon, RotateCcw, TriangleAlertIcon } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { Slider, SliderControl, SliderRange, SliderThumb, SliderTrack } from "@/components/ui/slider"
import { Textarea } from "@/components/ui/textarea"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { CONTEXT_CALCULATOR_URL, CONTEXT_MODELS, CONTEXT_PRESETS, DEFAULT_CONTEXT_CONFIG, IGNORE_STACKS, auditContextBloat, buildContextCalculatorEmbedCode, buildContextReportMarkdown, calculateContextWaterfall, calculatePromptCaching, decodeContextConfigFromHash, encodeContextConfigToHash, formatTokens, generateClaudeIgnore, type ContextCalcConfig, type IgnoreStackId } from "@/lib/tools/claude-context-calculator"
import { downloadTextFile } from "@/lib/tools/tool-browser-actions"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_CLASS, TOOL_BRIDGE_LINK_CLASS, TOOL_CARD_CLASS, TOOL_CHIP_CLASS, TOOL_SURFACE_CLASS, ToolAuditScoreCard, ToolEmbedDisclosure, ToolOutputPanel, ToolPresetMenu, ToolShareButton, ToolWorkbenchSection, useEmbedMode, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildContextCalculatorEmbedCode()
const MODES = [{ id: "waterfall", label: "Context Waterfall" }, { id: "caching", label: "Prompt Caching (5m vs 1h)" }, { id: "bloat", label: "Bloat Audit & .claudeignore" }] as const
const IGNORE_TABS = [{ id: "claudeignore", label: ".claudeignore" }, { id: "cursorignore", label: ".cursorignore" }] as const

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
  const bridge = (<><span>One overloaded agent window hits compaction fast. Split frontend, backend, and review across separate local agents in one shared Alook room — zero per-seat human fees.</span><Link href="/" className={TOOL_BRIDGE_LINK_CLASS}>Try Alook free<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></>)
  const embed = { label: "Embed this free context calculator (<iframe>)", snippet: EMBED_SNIPPET, testId: "context-embed-snippet" }

  const overheadSliders = [
    { id: "ctx-mcp-tools", key: "mcpTools" as const, label: "MCP tools attached", sliderLabel: "MCP tools count slider", max: 200, inputMax: 250, step: 5, meta: `${config.mcpTools} (${formatTokens(wf.mcpTokens)} tok)`, testId: "ctx-mcp-count" },
    { id: "ctx-skills-count", key: "loadedSkills" as const, label: "Loaded SKILL.md files", sliderLabel: "Loaded skills slider", max: 40, inputMax: 60, step: 1, meta: `${config.loadedSkills} (${formatTokens(wf.skillTokens)} tok)`, testId: "ctx-skills-count" },
  ] as const

  const cacheCards = [
    { id: "none", title: "No prompt cache", badge: "1.0x every turn", data: cache.uncached, active: cache.winner === "none", note: "Re-sends the full shared prefix at base rate on every turn." },
    { id: "5m", title: "5-min ephemeral TTL", badge: "1.25x write · 0.1x read", data: cache.ttl5m, active: cache.winner === "5m", note: `${pluralize(cache.ttl5m.writes, "cache write")} (${pluralize(config.longPauses, "pause")} >5m) · breaks even at turn 2.` },
    { id: "1h", title: "1-hour extended TTL", badge: "2.0x write · 0.1x read", data: cache.ttl1h, active: cache.winner === "1h", note: "1 cache write across long review pauses · breaks even at turn 3." },
  ] as const

  return (
    <ToolWorkbenchSection ariaLabel="Claude Code context window and token calculator workbench" mode={mode} onModeChange={(v) => { if (v === "waterfall" || v === "caching" || v === "bloat") setMode(v) }} modeAriaLabel="Context calculator tabs" modes={MODES}>
      {mode === "waterfall" ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <Card className={`${TOOL_CARD_CLASS} order-2 min-w-0 gap-4 p-4 sm:p-5 lg:order-1 lg:col-span-6`}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <ToolPresetMenu triggerLabel="Load scenario" menuLabel={`Starter scenarios (${CONTEXT_PRESETS.length})`} triggerTestId="context-presets-trigger" items={CONTEXT_PRESETS.map((p) => ({ id: p.id, label: p.label, description: p.description, selected: activePresetId === p.id }))} onSelect={(id) => { const p = CONTEXT_PRESETS.find((x) => x.id === id); if (p) { setUserConfig(p.config); setActivePresetId(p.id) } }} />
                <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2.5 text-xs text-muted-foreground`} onClick={() => { setUserConfig(DEFAULT_CONTEXT_CONFIG); setActivePresetId(CONTEXT_PRESETS[0].id) }}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button>
              </div>
              {activePresetId ? <Badge variant="secondary" className="max-w-full truncate font-mono text-xs" data-testid="active-context-preset">{CONTEXT_PRESETS.find((p) => p.id === activePresetId)?.label}</Badge> : null}
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="context-model-label">1. Model context window</span>
              <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="context-model-label">
                {CONTEXT_MODELS.map((m) => <Button key={m.id} type="button" variant="outline" aria-pressed={config.modelId === m.id} data-selected={config.modelId === m.id ? "true" : undefined} className={`${TOOL_CHIP_CLASS} font-mono`} onClick={() => updateConfig((p) => ({ ...p, modelId: m.id }))}>{config.modelId === m.id ? <Check className="size-3.5" aria-hidden="true" /> : null}{m.shortLabel}</Button>)}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {overheadSliders.map((s) => (
                <div key={s.id} className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2"><Label htmlFor={s.id}>{s.label}</Label><span className="font-mono text-xs font-medium tabular-nums" data-testid={s.testId}>{s.meta}</span></div>
                  <div className="flex items-center gap-2.5">
                    <Slider min={0} max={s.max} step={s.step} value={config[s.key]} onValueChange={(v) => updateConfig((p) => ({ ...p, [s.key]: Math.round(Number(v)) }))} className="flex-1"><SliderControl><SliderTrack><SliderRange /><SliderThumb aria-label={s.sliderLabel} /></SliderTrack></SliderControl></Slider>
                    <Input id={s.id} type="number" min={0} max={s.inputMax} value={config[s.key]} onChange={(e) => updateConfig((p) => ({ ...p, [s.key]: Math.max(0, Math.min(s.inputMax, Number(e.target.value) || 0)) }))} className="h-8.5 w-18 font-mono text-xs tabular-nums" />
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2"><Label htmlFor="ctx-claude-md">2. CLAUDE.md / AGENTS.md / MEMORY.md</Label><span className="font-mono text-xs text-muted-foreground tabular-nums">{formatTokens(wf.instructionTokens)} tok</span></div>
              <Textarea id="ctx-claude-md" value={config.claudeMdText} onChange={(e) => updateConfig((p) => ({ ...p, claudeMdText: e.target.value }))} placeholder="Paste your CLAUDE.md or AGENTS.md rules..." className="min-h-24 font-mono text-xs leading-relaxed" />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2"><Label htmlFor="ctx-workspace-text">3. Prompt, code files, or PR diff</Label><span className="font-mono text-xs text-muted-foreground tabular-nums">{wf.workStats.chars.toLocaleString()} chars · {wf.workStats.words.toLocaleString()} words · {formatTokens(wf.workspaceTokens)} tok</span></div>
              <Textarea id="ctx-workspace-text" value={config.workspaceText} onChange={(e) => updateConfig((p) => ({ ...p, workspaceText: e.target.value }))} placeholder="Paste prompt text, source code, JSON, or diffs..." className="min-h-32 font-mono text-xs leading-relaxed" />
            </div>
          </Card>

          <Card className={`${TOOL_CARD_CLASS} order-1 min-w-0 gap-4 p-4 sm:p-5 lg:order-2 lg:col-span-6 ${isEmbed ? "" : "lg:sticky lg:top-19"}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-heading text-sm font-semibold"><Gauge className="size-4 text-primary" aria-hidden="true" />{wf.model.label}</span>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" className={TOOL_ACTION_BTN} onClick={() => copyText("report", reportMd)} data-testid="context-copy-btn">{copiedState === "report" ? <><Check className="size-3.5" aria-hidden="true" />Copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy summary</>}</Button>
                <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} onClick={() => downloadTextFile("context-window-audit.md", reportMd)}><Download className="size-3.5" aria-hidden="true" />Export .md</Button>
                {shareButton}
              </div>
            </div>

            <div className={`rounded-xl border p-4 ${wf.isCompactionZone ? "border-destructive/40 bg-destructive/8" : "border-primary/30 bg-primary/8"}`} data-testid="context-waterfall-summary">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-baseline gap-2"><span className="font-heading text-3xl font-semibold tabular-nums" data-testid="ctx-total-tokens">{formatTokens(wf.totalUsed)}</span><span className="font-mono text-xs text-muted-foreground">/ {formatTokens(wf.model.windowTokens)} ({wf.usedPct}%)</span></div>
                <Badge variant={wf.isCompactionZone ? "destructive" : "secondary"} className="gap-1 font-mono text-xs" data-testid="ctx-compaction-badge">{wf.isCompactionZone ? <><TriangleAlertIcon className="size-3.5" aria-hidden="true" />Auto-compaction zone (&gt;={wf.model.compactPct}%)</> : <>Healthy · {formatTokens(wf.tokensUntilCompact)} to /compact</>}</Badge>
              </div>
              <div className="relative mt-3.5">
                <div className="flex h-3.5 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Context window utilization" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(wf.usedPct))}>
                  {wf.segments.map((seg) => <div key={seg.id} className={`h-full ${seg.barClass}`} style={{ width: `${seg.pct}%` }} title={`${seg.label}: ${formatTokens(seg.tokens)} tokens`} />)}
                </div>
                <Separator orientation="vertical" className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-destructive/80" style={{ left: `${wf.model.compactPct}%` }} aria-hidden="true" />
              </div>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-muted-foreground"><span>0%</span><span className="text-destructive">{wf.model.compactPct}% auto-compact ({formatTokens(wf.compactThreshold)})</span><span>100%</span></div>
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {wf.segments.map((seg) => (
                <div key={seg.id} className={`${TOOL_SURFACE_CLASS} flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-xs`}>
                  <span className="inline-flex items-center gap-2 font-medium text-foreground"><span className={`size-2 rounded-full ${seg.barClass}`} aria-hidden="true" />{seg.label}</span>
                  <span className="font-mono text-muted-foreground tabular-nums">{formatTokens(seg.tokens)} ({seg.pct}%)</span>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-3 gap-2.5 text-center">
              {[["Pre-turn tax", `${wf.overheadPct}%`, `${formatTokens(wf.fixedOverhead)} tok`], ["Est. turns left", wf.isCompactionZone ? "0" : `~${wf.remainingTurns}`, "before /compact"], ["Bloat score", `${audit.score}/100`, `Grade ${audit.grade}`]].map(([label, val, sub]) => (
                <div key={label} className={`${TOOL_SURFACE_CLASS} rounded-xl px-2.5 py-2.5`}><span className="block text-xs text-muted-foreground">{label}</span><span className="mt-0.5 block font-heading text-lg font-semibold tabular-nums">{val}</span><span className="block font-mono text-xs text-muted-foreground">{sub}</span></div>
              ))}
            </div>

            <p className="m-0 flex items-start gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-xs leading-relaxed text-muted-foreground">
              <InfoIcon className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span>Browser-local code-aware heuristic (weights prose, code, and JSON separately; zero API key, zero upload). For billing-exact Anthropic counts, use <code>/v1/messages/count_tokens</code>.</span>
            </p>
            {!isEmbed ? <div className={TOOL_BRIDGE_CLASS}>{bridge}</div> : null}
            {!isEmbed ? <ToolEmbedDisclosure label={embed.label} snippet={embed.snippet} testId={embed.testId} copied={copiedState === "embed"} onCopy={() => copyText("embed", embed.snippet)} /> : null}
          </Card>
        </div>
      ) : mode === "caching" ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <Card className={`${TOOL_CARD_CLASS} min-w-0 gap-4 p-4 sm:p-5 lg:col-span-5`}>
            <div className="flex flex-col gap-1 border-b border-border pb-3"><span className="font-heading text-sm font-semibold">Multi-turn prompt caching inputs</span><span className="text-xs text-muted-foreground">Uses your Waterfall prefix ({formatTokens(wf.totalUsed)} tokens) at ${wf.model.inputUsdPer1M}/1M base input.</span></div>
            {[{ id: "cache-turns", key: "cacheTurns" as const, label: "Conversation turns", val: `${config.cacheTurns} turns`, testId: "cache-turns-val", min: 1, max: 40 }, { id: "cache-pauses", key: "longPauses" as const, label: "Pauses >5 minutes (5m cache expires)", val: pluralize(config.longPauses, "pause"), testId: "cache-pauses-val", min: 0, max: 8 }].map((s) => (
              <div key={s.id} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2"><span className="text-sm font-medium">{s.label}</span><span className="font-mono text-xs font-medium tabular-nums" data-testid={s.testId}>{s.val}</span></div>
                <Slider min={s.min} max={s.max} step={1} value={config[s.key]} onValueChange={(v) => updateConfig((p) => ({ ...p, [s.key]: Math.round(Number(v)) }))}><SliderControl><SliderTrack><SliderRange /><SliderThumb aria-label={s.label} /></SliderTrack></SliderControl></Slider>
              </div>
            ))}
            <p className="m-0 text-xs text-muted-foreground">Each pause over 5 minutes expires the 5-min cache and forces a 1.25x rewrite, while a 1-hour extended cache stays warm.</p>
            <div className={`${TOOL_SURFACE_CLASS} rounded-xl p-3.5 text-xs leading-relaxed text-muted-foreground`}>Need full monthly team budgets across Claude Code, Codex, Cursor, and API spend? Open the <Link href="/tools/ai-agent-cost-calculator" className={TOOL_BRIDGE_LINK_CLASS}>AI Agent Cost Calculator</Link>.</div>
          </Card>

          <Card className={`${TOOL_CARD_CLASS} min-w-0 gap-4 p-4 sm:p-5 lg:col-span-7`}>
            <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-heading text-sm font-semibold">5-min vs. 1-hour cache break-even comparison</span><Badge variant="secondary" className="font-mono text-xs" data-testid="cache-winner-badge">Best fit: {cache.winner === "1h" ? "1-hour TTL" : cache.winner === "5m" ? "5-min TTL" : "No cache"}</Badge></div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {cacheCards.map((c) => (
                <div key={c.id} className={`flex flex-col gap-2 rounded-xl border p-3.5 ${c.active ? "border-primary/45 bg-primary/8" : "border-border bg-background"}`} data-testid={`cache-card-${c.id}`}>
                  <div className="flex items-center justify-between gap-1.5"><span className="font-heading text-sm font-semibold">{c.title}</span>{c.active ? <Badge variant="secondary" className="font-mono text-xs">Lowest</Badge> : null}</div>
                  <span className="font-mono text-xs text-muted-foreground">{c.badge}</span>
                  <span className="font-heading text-2xl font-semibold tabular-nums">${c.data.usd.toFixed(3)}</span>
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">{formatTokens(c.data.tokens)} billable eq.{c.data.savingsPct > 0 ? ` · save ${c.data.savingsPct}%` : ""}</span>
                  <p className="m-0 border-t border-border pt-2 text-xs leading-snug text-muted-foreground">{c.note}</p>
                </div>
              ))}
            </div>
            {!isEmbed ? <div className={TOOL_BRIDGE_CLASS}>{bridge}</div> : null}
          </Card>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-6"><ToolAuditScoreCard score={audit.score} grade={audit.grade} scoreLabel="/ 100 context health" progressLabel="Context bloat health score" summary={audit.summary} metaText={`${wf.usedPct}% used · ${config.mcpTools} MCP tools`} checks={audit.checks} emptyHint="Adjust your CLAUDE.md, MCP tool count, or pasted prompt in Context Waterfall to inspect bloat diagnostics." /></div>
          <div className="flex min-w-0 flex-col gap-4 lg:col-span-6">
            <Card className={`${TOOL_CARD_CLASS} gap-3 p-4 sm:p-5`}>
              <span className="font-heading text-sm font-semibold">Select stacks for .claudeignore / .cursorignore</span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {IGNORE_STACKS.map((st) => <label key={st.id} htmlFor={`ig-${st.id}`} className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-sm hover:bg-muted"><Checkbox id={`ig-${st.id}`} checked={config.ignoreStacks.includes(st.id)} onCheckedChange={() => toggleStack(st.id)} /><span>{st.label}</span></label>)}
              </div>
            </Card>
            <ToolOutputPanel tabs={IGNORE_TABS} activeTab={ignoreFile} onTabChange={(v) => setIgnoreFile(v as "claudeignore" | "cursorignore")} tabsAriaLabel="Ignore file format" pathLabel={`.${ignoreFile}`} pathTestId="claudeignore-output-path" metaText={pluralize(ignoreContent.split("\n").length, "line")} previewTestId="claudeignore-output-preview" content={ignoreContent} filename={`.${ignoreFile}`} mimeType="text/plain;charset=utf-8" extraAction={shareButton} bridge={bridge} embed={embed} />
          </div>
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
