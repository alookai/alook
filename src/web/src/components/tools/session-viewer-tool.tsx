"use client"

import { useDeferredValue, useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Bot, Brain, ChevronDown, Shield, Terminal, User } from "@/components/icons/lucide"
import { ZoneLink } from "@/components/layout/public-layout"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { SESSION_SAMPLES, buildSessionViewerEmbedCode, exportSession, filterSessionTurns, formatCostUsd, formatTokenCount, parseSessionInput, roleLabel, type SessionExportId, type SessionFilterId, type SessionTurn } from "@/lib/tools/session-jsonl-parser"
import { DEFAULT_REDACTION_OPTIONS, tokenizeRedactedText, type RedactionOptions } from "@/lib/tools/session-redactor"
import { MAX_SESSION_UPLOAD_BYTES } from "@/lib/tools/tool-browser-actions"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_CLASS, TOOL_BRIDGE_LINK_CLASS, TOOL_CARD_CLASS, TOOL_CHIP_CLASS, TOOL_SUMMARY_CLASS, TOOL_SURFACE_CLASS, ToolOutputPanel, ToolTextInputCard, ToolWorkbenchSection, useEmbedMode } from "./tool-page-shell"

const EMBED_SNIPPET = buildSessionViewerEmbedCode()
const MODES = [{ id: "inspect", label: "Inspect & Redact" }, { id: "export", label: "Export for Team" }] as const
const FILTER_OPTIONS: readonly { id: SessionFilterId; label: string }[] = [{ id: "all", label: "All" }, { id: "prompts", label: "Prompts" }, { id: "tools", label: "Tools" }, { id: "redacted", label: "Redacted" }]
const EXPORT_TABS = [{ id: "markdown", label: "PR Review Markdown" }, { id: "html", label: "Standalone HTML" }, { id: "handoff", label: "Handoff Prompt" }] as const

function RedactedText({ text }: { text: string }) {
  const segments = useMemo(() => tokenizeRedactedText(text), [text])
  return <>{segments.map((seg, idx) => seg.redacted ? <span key={`${idx}-${seg.text}`} className="mx-0.5 inline-flex items-center rounded-md border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 font-mono text-xs font-semibold leading-tight text-destructive" data-slot="redacted-pill">{seg.text}</span> : <span key={`${idx}-${seg.text.slice(0, 12)}`}>{seg.text}</span>)}</>
}

function SessionTurnCard({ turn, index }: { turn: SessionTurn; index: number }) {
  const isUser = turn.role === "user"
  return (
    <article className={`${TOOL_SURFACE_CLASS} flex flex-col gap-2.5 rounded-xl p-3.5`} data-testid="session-turn">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={isUser ? "secondary" : "outline"} className="gap-1 text-xs font-medium">{isUser ? <User className="size-3" aria-hidden="true" /> : <Bot className="size-3" aria-hidden="true" />}{index + 1}. {roleLabel(turn.role)}</Badge>
          {turn.model ? <span className="font-mono text-xs text-muted-foreground">{turn.model}</span> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {turn.redactionCount > 0 ? <Badge variant="destructive" className="font-mono text-xs">{turn.redactionCount} redacted</Badge> : null}
          {turn.timestamp ? <span className="font-mono text-xs text-muted-foreground">{turn.timestamp.replace("T", " ").replace("Z", " UTC")}</span> : null}
        </div>
      </header>
      {turn.text ? <p className="m-0 text-sm leading-relaxed wrap-break-word whitespace-pre-wrap text-foreground"><RedactedText text={turn.text} /></p> : null}
      {turn.thinking.map((thought, idx) => (
        <details key={`${turn.id}-think-${idx}`} className="rounded-lg border border-border bg-muted/40">
          <summary data-slot="tool-summary" className={`${TOOL_SUMMARY_CLASS} px-3 py-2 text-xs font-medium text-muted-foreground`}><span className="inline-flex items-center gap-1.5"><Brain className="size-3.5" aria-hidden="true" />Thinking</span><ChevronDown className="size-3.5" aria-hidden="true" /></summary>
          <p className="m-0 border-t border-border px-3 py-2.5 text-xs leading-relaxed wrap-break-word whitespace-pre-wrap text-muted-foreground"><RedactedText text={thought} /></p>
        </details>
      ))}
      {turn.toolCalls.map((call) => (
        <details key={call.id} className="rounded-lg border border-border bg-muted/30">
          <summary data-slot="tool-summary" className={`${TOOL_SUMMARY_CLASS} px-3 py-2 text-xs font-medium text-foreground`}>
            <span className="inline-flex min-w-0 items-center gap-1.5 font-mono"><Terminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="truncate">{call.name}</span>{call.isError ? <Badge variant="destructive" className="text-xs">Error</Badge> : null}</span>
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </summary>
          <div className="flex flex-col gap-2 border-t border-border px-3 py-2.5">
            {call.input ? <pre className="m-0 rounded-md bg-muted px-2.5 py-2 font-mono text-xs leading-relaxed wrap-break-word whitespace-pre-wrap"><RedactedText text={call.input} /></pre> : null}
            {call.output ? <div className="flex flex-col gap-1"><span className="font-mono text-xs text-muted-foreground">Output</span><pre className="m-0 rounded-md bg-muted/70 px-2.5 py-2 font-mono text-xs leading-relaxed wrap-break-word whitespace-pre-wrap"><RedactedText text={call.output} /></pre></div> : null}
          </div>
        </details>
      ))}
    </article>
  )
}

export function SessionViewerWorkbench() {
  const isEmbed = useEmbedMode()
  const [mode, setMode] = useState<"inspect" | "export">("inspect")
  const [rawInput, setRawInput] = useState<string>(SESSION_SAMPLES[0].content)
  const [activeSampleId, setActiveSampleId] = useState<string | null>(SESSION_SAMPLES[0].id)
  const [redaction, setRedaction] = useState<RedactionOptions>(DEFAULT_REDACTION_OPTIONS)
  const [filter, setFilter] = useState<SessionFilterId>("all")
  const [exportTab, setExportTab] = useState<SessionExportId>("markdown")

  const deferredRawInput = useDeferredValue(rawInput)
  const parsed = useMemo(() => parseSessionInput(deferredRawInput, redaction), [deferredRawInput, redaction])
  const visibleTurns = useMemo(() => filterSessionTurns(parsed.turns, filter), [parsed.turns, filter])
  const activeExport = useMemo(() => exportSession(parsed, exportTab), [exportTab, parsed])
  const totalTokens = parsed.stats.inputTokens + parsed.stats.outputTokens + parsed.stats.cacheTokens

  const ruleRows: readonly { id: keyof Pick<RedactionOptions, "secrets" | "pii" | "paths">; label: string; count: number }[] = [
    { id: "secrets", label: "API keys & tokens", count: parsed.stats.redactionCounts.secrets },
    { id: "pii", label: "Emails & IPs", count: parsed.stats.redactionCounts.pii },
    { id: "paths", label: "Local paths", count: parsed.stats.redactionCounts.paths },
  ]
  const kpiCards = [
    { label: "Turns", testId: "stat-turns", content: <span className="font-heading text-lg font-semibold tabular-nums">{parsed.stats.turnCount}</span> },
    { label: "Tool calls", testId: "stat-tools", content: <span className="font-heading text-lg font-semibold tabular-nums">{parsed.stats.toolCallCount}</span> },
    { label: "Est. tokens & cost", testId: "stat-tokens", content: <span className="font-heading text-sm font-semibold tabular-nums leading-snug">{totalTokens > 0 ? `${formatTokenCount(totalTokens)} · ${formatCostUsd(parsed.stats.estimatedCostUsd)}` : "—"}</span> },
    { label: "Privacy scan", testId: "stat-redacted", content: <Badge variant={parsed.stats.redactionCounts.total > 0 ? "destructive" : "secondary"} className="max-w-full truncate font-mono text-xs tabular-nums">{pluralize(parsed.stats.redactionCounts.total, "secret")} redacted</Badge> },
  ]

  return (
    <ToolWorkbenchSection ariaLabel="Claude Code and Codex session viewer workbench" mode={mode} onModeChange={(v) => { if (v === "inspect" || v === "export") setMode(v) }} modeAriaLabel="Session viewer mode" modes={MODES}>
      {mode === "inspect" ? (
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-12">
          <ToolTextInputCard
            className="lg:col-span-5" presetTriggerLabel="Load sample" presetMenuLabel={`Built-in sessions (${SESSION_SAMPLES.length})`} presetTriggerTestId="session-samples-trigger"
            presetItems={SESSION_SAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.description, selected: activeSampleId === s.id }))}
            onSelectPreset={(id) => { const s = SESSION_SAMPLES.find((x) => x.id === id); if (s) { setRawInput(s.content); setActiveSampleId(s.id); setFilter("all") } }}
            accept=".jsonl,.json,.txt,application/json,text/plain" uploadAriaLabel="Upload .jsonl session file" uploadLabel="Upload .jsonl" maxBytes={MAX_SESSION_UPLOAD_BYTES}
            inputId="session-jsonl-input" inputLabel="Paste or drop a Claude Code / Codex .jsonl file" placeholder='{"type":"user","message":{"role":"user","content":"..."}}'
            textareaClassName="min-h-56 font-mono text-xs leading-relaxed sm:min-h-68"
            value={rawInput} onChange={(next) => { setRawInput(next); setActiveSampleId(null) }} onFileLoaded={(text) => { setRawInput(text); setActiveSampleId(null); setFilter("all") }} onClear={() => { setRawInput(""); setActiveSampleId(null); setFilter("all") }}
            footer={<div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-muted-foreground"><span>Format: {parsed.format} · {pluralize(parsed.stats.totalLines, "line")}{parsed.stats.skippedLines > 0 ? ` (${parsed.stats.skippedLines} skipped)` : ""}</span><span>100% browser local</span></div>}
          >
            <div className="flex flex-col gap-2.5 border-t border-border pt-3.5">
              <span className="inline-flex items-center gap-1.5 font-heading text-sm font-semibold"><Shield className="size-4 text-primary" aria-hidden="true" />Redaction rules</span>
              <div className="flex flex-col gap-1.5">
                {ruleRows.map((rule) => (
                  <div key={rule.id} className="flex min-h-11 items-center justify-between gap-2 rounded-lg px-2 py-1 text-sm hover:bg-muted sm:min-h-9">
                    <label htmlFor={`redact-rule-${rule.id}`} className="flex flex-1 cursor-pointer items-center gap-2">
                      <Checkbox id={`redact-rule-${rule.id}`} checked={redaction[rule.id]} onCheckedChange={(c) => setRedaction((p) => ({ ...p, [rule.id]: Boolean(c) }))} />
                      <span>{rule.label}</span>
                    </label>
                    <Badge variant={rule.count > 0 ? "destructive" : "secondary"} className="font-mono text-xs tabular-nums" data-testid={`redaction-count-${rule.id}`}>{rule.count}</Badge>
                  </div>
                ))}
              </div>
              <div className="flex flex-col gap-1.5 pt-1">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="session-custom-terms">Custom terms (comma-separated)</Label>
                  {parsed.stats.redactionCounts.custom > 0 ? <Badge variant="destructive" className="font-mono text-xs tabular-nums" data-testid="redaction-count-custom">{parsed.stats.redactionCounts.custom}</Badge> : null}
                </div>
                <Input id="session-custom-terms" value={redaction.customTerms} onChange={(e) => setRedaction((p) => ({ ...p, customTerms: e.target.value }))} placeholder="ProjectApollo, AcmeCorp, internal-host" className="h-9.5 text-sm" />
              </div>
            </div>
          </ToolTextInputCard>

          <Card className={`${TOOL_CARD_CLASS} gap-4 p-4 sm:p-5 lg:col-span-7`}>
            <CardHeader className="flex flex-col gap-3 p-0">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-[minmax(0,0.68fr)_minmax(0,0.78fr)_minmax(0,1.14fr)_minmax(0,1.4fr)]">
                {kpiCards.map((card) => (
                  <div key={card.testId} className={`${TOOL_SURFACE_CLASS} rounded-xl px-3 py-2.5`}>
                    <div className="font-mono text-xs text-muted-foreground">{card.label}</div>
                    <div className="mt-0.5" data-testid={card.testId}>{card.content}</div>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Filter transcript turns">
                {FILTER_OPTIONS.map((item) => <Button key={item.id} type="button" variant="outline" aria-pressed={filter === item.id} data-selected={filter === item.id ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => setFilter(item.id)}>{item.label}</Button>)}
              </div>
            </CardHeader>
            <CardContent className="p-0">
              <ScrollArea className="h-112 sm:h-132">
                {visibleTurns.length === 0 ? (
                  <div className={`${TOOL_SURFACE_CLASS} rounded-xl p-5 text-sm text-muted-foreground`}>{parsed.turns.length === 0 ? "Paste a Claude Code or Codex .jsonl log on the left, drop a file, or pick a preset from Load sample." : "No turns match the current filter. Switch back to All to inspect the full transcript."}</div>
                ) : (
                  <div className="flex flex-col gap-3 pr-2" data-testid="session-timeline">{visibleTurns.map((turn, idx) => <SessionTurnCard key={turn.id} turn={turn} index={idx} />)}</div>
                )}
              </ScrollArea>
            </CardContent>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3.5">
              <span className="text-xs text-muted-foreground">Scrubbed locally for PRs &amp; handoffs.</span>
              <Button type="button" size="sm" className={TOOL_ACTION_BTN} onClick={() => setMode("export")} data-testid="session-quick-export-btn">
                Export PR / Handoff<ArrowRight className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
            {!isEmbed ? (
              <div className={TOOL_BRIDGE_CLASS} data-testid="session-inspect-bridge">
                <span>Run Claude Code, Codex &amp; teammates in one live room.</span>
                <Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>
                  Connect your local agents free on Alook<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
                </Link>
              </div>
            ) : null}
          </Card>
        </div>
      ) : (
        <ToolOutputPanel
          tabs={EXPORT_TABS} activeTab={exportTab} onTabChange={(v) => { if (v === "markdown" || v === "html" || v === "handoff") setExportTab(v) }} tabsAriaLabel="Export output format"
          extraBadge={<Badge variant="secondary" className="gap-1.5 font-mono text-xs" data-testid="export-redacted-badge"><Shield className="size-3.5 text-primary" aria-hidden="true" />Redacted · {pluralize(parsed.stats.redactionCounts.total, "item")} scrubbed</Badge>}
          pathLabel={activeExport.filename} pathTestId="export-filename" metaText={pluralize(activeExport.content.split("\n").length, "line")}
          previewTestId="session-export-preview" content={activeExport.content} filename={activeExport.filename} mimeType={activeExport.mime}
          bridge={<><span>Tired of exporting static <code>.jsonl</code> files? Put your Claude Code, Codex &amp; teammates in one live Alook room with built-in local PII filters.</span><div className="flex flex-wrap items-center gap-3"><ZoneLink href="/blog/share-claude-code-session" zone="main" className={TOOL_BRIDGE_LINK_CLASS}>Read the session sharing guide<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></ZoneLink><Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>Try Alook free<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></div></>}
          embed={{ label: "Embed this free viewer (<iframe>)", snippet: EMBED_SNIPPET, testId: "session-viewer-embed-snippet" }}
        />
      )}
    </ToolWorkbenchSection>
  )
}
