"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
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
import { CONTEXT_CALCULATOR_URL, CONTEXT_MODELS, CONTEXT_PRESETS, DEFAULT_CONTEXT_CONFIG, IGNORE_STACKS, auditContextBloat, buildContextCalculatorEmbedCode, buildContextReportMarkdown, calculateContextWaterfall, calculatePromptCaching, decodeContextConfigFromHash, encodeContextConfigToHash, formatTokens, generateClaudeIgnore, type ContextCalcConfig, type IgnoreStackId } from "@/lib/tools/claude-context-calculator"
import { downloadTextFile } from "@/lib/tools/tool-browser-actions"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_CLASS, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, ToolAdvancedDisclosure, ToolAuditScoreCard, ToolEmbedDisclosure, ToolOutputPanel, ToolShareButton, ToolStep, ToolSteps, ToolWorkbenchSection, useEmbedMode, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildContextCalculatorEmbedCode()
const MODES = [{ id: "waterfall", label: "Waterfall" }, { id: "caching", label: "Caching" }, { id: "bloat", label: "Bloat & Ignore" }] as const
const IGNORE_TABS = [{ id: "claudeignore", label: ".claudeignore" }, { id: "cursorignore", label: ".cursorignore" }] as const
const SHORT_SCENARIO: Record<string, string> = { "monorepo-30-mcp": "Monorepo + 30 MCP", "lean-repo": "Lean Repo", "heavy-bloat-compact": "Compaction Risk", "codex-compare": "Codex 200K" }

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

  const cacheCards = [
    { id: "none", title: "No prompt cache", badge: "1.0x every turn", data: cache.uncached, active: cache.winner === "none", note: "Re-sends the full shared prefix at base rate on every turn." },
    { id: "5m", title: "5-min ephemeral TTL", badge: "1.25x write · 0.1x read", data: cache.ttl5m, active: cache.winner === "5m", note: `${pluralize(cache.ttl5m.writes, "cache write")} (${pluralize(config.longPauses, "pause")} >5m) · breaks even at turn 2.` },
    { id: "1h", title: "1-hour extended TTL", badge: "2.0x write · 0.1x read", data: cache.ttl1h, active: cache.winner === "1h", note: "1 cache write across long review pauses · breaks even at turn 3." },
  ] as const

  return (
    <ToolWorkbenchSection ariaLabel="Claude Code context window and token calculator workbench" mode={mode} onModeChange={(v) => { if (v === "waterfall" || v === "caching" || v === "bloat") setMode(v) }} modeAriaLabel="Context calculator tabs" modes={MODES}>
      {mode === "waterfall" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="order-2 flex min-w-0 flex-col lg:order-1">
            <ToolSteps>
              <ToolStep
                step={1} title="Pick a scenario & model"
                action={activePresetId !== CONTEXT_PRESETS[0].id ? <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`} onClick={() => { setUserConfig(DEFAULT_CONTEXT_CONFIG); setActivePresetId(CONTEXT_PRESETS[0].id) }}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button> : null}
              >
                <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Context scenarios" data-testid="context-presets-trigger">
                  {CONTEXT_PRESETS.map((p) => { const sel = activePresetId === p.id; return <Button key={p.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={`${TOOL_CHIP_CLASS} justify-start`} onClick={() => { setUserConfig(p.config); setActivePresetId(p.id) }}>{sel ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : null}<span className="truncate">{SHORT_SCENARIO[p.id] ?? p.label}</span></Button> })}
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="ctx-model-select" className="text-xs">Model window</Label>
                  <Select value={config.modelId} onValueChange={(v) => { if (v) updateConfig((p) => ({ ...p, modelId: v })) }}>
                    <SelectTrigger id="ctx-model-select" size="sm" className="w-full font-mono text-xs"><SelectValue>{wf.model.label}</SelectValue></SelectTrigger>
                    <SelectContent>{CONTEXT_MODELS.map((m) => <SelectItem key={m.id} value={m.id} className="font-mono text-xs">{m.label}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              </ToolStep>

              <ToolStep step={2} title="Tune MCP load or paste prompt / diff">
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs"><span className="font-medium">MCP tools attached</span><span className="font-mono text-muted-foreground tabular-nums" data-testid="ctx-mcp-count">{config.mcpTools} · {formatTokens(wf.mcpTokens)} tok</span></div>
                  <Slider min={0} max={250} step={5} value={config.mcpTools} onValueChange={(v) => updateConfig((p) => ({ ...p, mcpTools: Math.round(Number(v)) }))}><SliderControl><SliderTrack><SliderRange /><SliderThumb aria-label="MCP tools count slider" /></SliderTrack></SliderControl></Slider>
                </div>
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2"><Label htmlFor="ctx-workspace-text" className="text-xs">Prompt, code files, or PR diff</Label><span className="font-mono text-xs text-muted-foreground tabular-nums">{formatTokens(wf.workspaceTokens)} tok</span></div>
                  <Textarea id="ctx-workspace-text" value={config.workspaceText} onChange={(e) => updateConfig((p) => ({ ...p, workspaceText: e.target.value }))} placeholder="Paste prompt text, source code, JSON, or diffs..." className="min-h-24 font-mono text-xs leading-relaxed" />
                </div>
              </ToolStep>
            </ToolSteps>

            <ToolAdvancedDisclosure label="Customize CLAUDE.md & skills" summary={`${formatTokens(wf.instructionTokens)} tok · ${config.loadedSkills} skills`}>
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2 text-xs"><span className="font-medium">Loaded SKILL.md files</span><span className="font-mono text-muted-foreground tabular-nums" data-testid="ctx-skills-count">{config.loadedSkills} ({formatTokens(wf.skillTokens)} tok)</span></div>
                <Slider min={0} max={60} step={1} value={config.loadedSkills} onValueChange={(v) => updateConfig((p) => ({ ...p, loadedSkills: Math.round(Number(v)) }))}><SliderControl><SliderTrack><SliderRange /><SliderThumb aria-label="Loaded skills slider" /></SliderTrack></SliderControl></Slider>
              </div>
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2"><Label htmlFor="ctx-claude-md" className="text-xs">CLAUDE.md / AGENTS.md / MEMORY.md</Label><span className="font-mono text-xs text-muted-foreground tabular-nums">{formatTokens(wf.instructionTokens)} tok</span></div>
                <Textarea id="ctx-claude-md" value={config.claudeMdText} onChange={(e) => updateConfig((p) => ({ ...p, claudeMdText: e.target.value }))} placeholder="Paste your CLAUDE.md or AGENTS.md rules..." className="min-h-24 font-mono text-xs leading-relaxed" />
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
                  {wf.isCompactionZone ? <><TriangleAlertIcon className="size-3.5" aria-hidden="true" />Auto-compaction zone (&gt;={wf.model.compactPct}%)</> : <>Healthy · {formatTokens(wf.tokensUntilCompact)} to /compact</>}
                </Badge>
              </div>
              <div className="relative">
                <div className="flex h-5 w-full overflow-hidden rounded-lg bg-muted" role="progressbar" aria-label="Context window utilization" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(wf.usedPct))}>
                  {wf.segments.map((seg) => <div key={seg.id} className={`h-full ${seg.tokens > 0 ? "min-w-1.5" : ""} ${seg.barClass}`} style={{ width: `${seg.pct}%` }} title={`${seg.label}: ${formatTokens(seg.tokens)} tokens`} />)}
                </div>
                <span
                  className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-destructive/80"
                  style={{ left: `${wf.model.compactPct}%` }}
                  aria-hidden="true"
                />
              </div>
              <div className="flex items-center justify-between font-mono text-xs text-muted-foreground"><span>0%</span><span className="text-destructive">{wf.model.compactPct}% /compact ({formatTokens(wf.compactThreshold)})</span><span>100%</span></div>
            </div>

            <ul className="m-0 flex list-none flex-col gap-1 px-4 py-1 sm:px-5">
              {wf.segments.map((seg) => (
                <li key={seg.id} className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs odd:bg-muted/20">
                  <span className="inline-flex items-center gap-2 font-medium text-foreground"><span className={`size-2 rounded-full ${seg.barClass}`} aria-hidden="true" />{seg.label}</span>
                  <span className="font-mono text-muted-foreground tabular-nums">{formatTokens(seg.tokens)} ({seg.pct}%)</span>
                </li>
              ))}
            </ul>

            <div className="grid grid-cols-3 gap-2.5 px-4 py-3 text-center sm:px-5">
              {[["Pre-turn tax", `${wf.overheadPct}%`, `${formatTokens(wf.fixedOverhead)} tok`], ["Est. turns left", wf.isCompactionZone ? "0" : `~${wf.remainingTurns}`, "to /compact"], ["Bloat score", `${audit.score}/100`, `Grade ${audit.grade}`]].map(([label, val, sub]) => (
                <div key={label} className="rounded-xl bg-muted/30 px-2 py-3">
                  <span className="block text-xs text-muted-foreground">{label}</span>
                  <span className="mt-0.5 block font-heading text-lg font-semibold tabular-nums">{val}</span>
                  <span className="block font-mono text-xs text-muted-foreground">{sub}</span>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 sm:px-5">
              <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} onClick={() => copyText("report", reportMd)} data-testid="context-copy-btn">{copiedState === "report" ? <><Check className="size-3.5" aria-hidden="true" />Copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy summary</>}</Button>
              <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} onClick={() => downloadTextFile("context-window-audit.md", reportMd)}><Download className="size-3.5" aria-hidden="true" />Export .md</Button>
              {shareButton}
            </div>

            <p className="m-0 flex items-center gap-2 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground sm:px-5">
              <InfoIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span>Code-aware browser heuristic (zero API key, zero upload); use Anthropic <code>/v1/messages/count_tokens</code> for exact billing counts.</span>
            </p>
            {!isEmbed ? <div className={TOOL_BRIDGE_CLASS}>{bridge}</div> : null}
            {!isEmbed ? <ToolEmbedDisclosure label={embed.label} snippet={embed.snippet} testId={embed.testId} copied={copiedState === "embed"} onCopy={() => copyText("embed", embed.snippet)} /> : null}
          </div>
        </div>
      ) : mode === "caching" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <ToolSteps>
            <ToolStep step={1} title="Multi-turn session length" hint={`Uses your Waterfall prefix (${formatTokens(wf.totalUsed)} tok) at $${wf.model.inputUsdPer1M}/1M base.`}>
              {[{ id: "cache-turns", key: "cacheTurns" as const, label: "Conversation turns", val: `${config.cacheTurns} turns`, testId: "cache-turns-val", min: 1, max: 40 }, { id: "cache-pauses", key: "longPauses" as const, label: "Pauses >5m (5m cache expires)", val: pluralize(config.longPauses, "pause"), testId: "cache-pauses-val", min: 0, max: 8 }].map((s) => (
                <div key={s.id} className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2 text-xs"><span className="font-medium">{s.label}</span><span className="font-mono font-medium tabular-nums" data-testid={s.testId}>{s.val}</span></div>
                  <Slider min={s.min} max={s.max} step={1} value={config[s.key]} onValueChange={(v) => updateConfig((p) => ({ ...p, [s.key]: Math.round(Number(v)) }))}><SliderControl><SliderTrack><SliderRange /><SliderThumb aria-label={s.label} /></SliderTrack></SliderControl></Slider>
                </div>
              ))}
            </ToolStep>
            <ToolStep step={2} title="Monthly team spend" status="idle">
              <p className="m-0 text-xs leading-relaxed text-muted-foreground">Need full monthly budgets across Claude Code, Codex, Cursor, and API spend? Open the <Link href="/tools/ai-agent-cost-calculator" className={TOOL_BRIDGE_LINK_CLASS}>AI Agent Cost Calculator</Link>.</p>
            </ToolStep>
          </ToolSteps>

          <div className="flex min-w-0 flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/20 px-4 py-3">
              <span className="font-heading text-sm font-semibold">5-min vs. 1-hour cache break-even</span>
              <Badge variant="secondary" className="font-mono text-xs" data-testid="cache-winner-badge">
                Best fit: {cache.winner === "1h" ? "1-hour TTL" : cache.winner === "5m" ? "5-min TTL" : "No cache"}
              </Badge>
            </div>
            <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-3">
              {cacheCards.map((c) => (
                <div
                  key={c.id}
                  className={`flex flex-col gap-1.5 rounded-xl p-4 ${c.active ? "bg-primary/8" : "bg-muted/30"}`}
                  data-testid={`cache-card-${c.id}`}
                >
                  <div className="flex items-center justify-between gap-1.5"><span className="font-heading text-sm font-semibold">{c.title}</span>{c.active ? <Badge variant="secondary" className="font-mono text-xs">Lowest</Badge> : null}</div>
                  <span className="font-mono text-xs text-muted-foreground">{c.badge}</span>
                  <span className="font-heading text-2xl font-semibold tabular-nums">${c.data.usd.toFixed(3)}</span>
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">{`${formatTokens(c.data.tokens)} eq.${c.data.savingsPct > 0 ? ` · save ${c.data.savingsPct}%` : ""}`}</span>
                  <p className="mt-1 mb-0 text-xs leading-snug text-muted-foreground">{c.note}</p>
                </div>
              ))}
            </div>
            {!isEmbed ? <div className={TOOL_BRIDGE_CLASS}>{bridge}</div> : null}
          </div>
        </div>
      ) : (
        <div className={TOOL_SPLIT_CLASS}>
          <ToolAuditScoreCard score={audit.score} grade={audit.grade} scoreLabel="/ 100 context health" progressLabel="Context bloat health score" summary={audit.summary} metaText={`${wf.usedPct}% used · ${config.mcpTools} MCP tools`} checks={audit.checks} emptyHint="Adjust your CLAUDE.md, MCP tool count, or pasted prompt in Waterfall to inspect bloat diagnostics." />
          <div className="flex min-w-0 flex-col">
            <div className="p-4">
              <span className="block font-heading text-sm font-semibold">Select stacks for .claudeignore / .cursorignore</span>
              <div className="mt-2 grid grid-cols-2 gap-1.5">
                {IGNORE_STACKS.map((st) => <label key={st.id} htmlFor={`ig-${st.id}`} className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-muted"><Checkbox id={`ig-${st.id}`} checked={config.ignoreStacks.includes(st.id)} onCheckedChange={() => toggleStack(st.id)} /><span>{st.label}</span></label>)}
              </div>
            </div>
            <ToolOutputPanel tabs={IGNORE_TABS} activeTab={ignoreFile} onTabChange={(v) => setIgnoreFile(v as "claudeignore" | "cursorignore")} tabsAriaLabel="Ignore file format" pathLabel={`.${ignoreFile}`} pathTestId="claudeignore-output-path" metaText={pluralize(ignoreContent.split("\n").length, "line")} previewTestId="claudeignore-output-preview" content={ignoreContent} filename={`.${ignoreFile}`} mimeType="text/plain;charset=utf-8" extraAction={shareButton} bridge={bridge} embed={embed} />
          </div>
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
