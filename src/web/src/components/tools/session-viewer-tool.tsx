"use client"

import { Fragment, useDeferredValue, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { ArrowRight, Bot, Brain, ChevronDown, RotateCcw, Shield, Terminal, Upload, User } from "@/components/icons/lucide"
import { ZoneLink } from "@/components/layout/public-layout"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { SESSION_SAMPLES, buildSessionViewerEmbedCode, exportSession, filterSessionTurns, formatCostUsd, formatTokenCount, parseSessionInput, roleLabel, type SessionExportId, type SessionFilterId, type SessionTurn } from "@/lib/tools/session-jsonl-parser"
import { DEFAULT_REDACTION_OPTIONS, tokenizeRedactedText, type RedactionOptions } from "@/lib/tools/session-redactor"
import { MAX_SESSION_UPLOAD_BYTES, readBoundedLocalFile } from "@/lib/tools/tool-browser-actions"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_CLASS, TOOL_BRIDGE_LINK_CLASS, TOOL_SPLIT_CLASS, TOOL_SUMMARY_CLASS, TOOL_TABS_LIST_CLASS, TOOL_TABS_SCROLL_CLASS, ToolAdvancedDisclosure, ToolOutputPanel, ToolPresetMenu, ToolStep, ToolSteps, ToolWorkbenchSection, useEmbedMode } from "./tool-page-shell"

const EMBED_SNIPPET = buildSessionViewerEmbedCode()
const MODES = [{ id: "inspect", label: "Inspect & Redact" }, { id: "export", label: "Export for Team" }] as const
const FILTER_OPTIONS: readonly { id: SessionFilterId; label: string }[] = [{ id: "all", label: "All" }, { id: "prompts", label: "Prompts" }, { id: "tools", label: "Tools" }, { id: "redacted", label: "Redacted" }]
const EXPORT_TABS = [{ id: "markdown", label: "PR Markdown" }, { id: "html", label: "HTML" }, { id: "handoff", label: "Handoff" }] as const

const renderRedacted = (text: string) =>
  tokenizeRedactedText(text).map((seg, idx) =>
    seg.redacted
      ? <span key={`${idx}-${seg.text}`} className="mx-0.5 inline-flex items-center rounded-md border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 font-mono text-xs font-semibold leading-tight text-destructive" data-slot="redacted-pill">{seg.text}</span>
      : <span key={`${idx}-${seg.text.slice(0, 12)}`}>{seg.text}</span>,
  )

function RedactedText({ text, formatInlineCode = false }: { text: string; formatInlineCode?: boolean }) {
  return useMemo(() => {
    if (!formatInlineCode || !text.includes("`")) return <>{renderRedacted(text)}</>
    return <>{text.split(/(`[^`\n]+`)/g).map((part, idx) => part.length > 2 && part.startsWith("`") && part.endsWith("`") ? <code key={idx} className="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">{renderRedacted(part.slice(1, -1))}</code> : part ? <Fragment key={idx}>{renderRedacted(part)}</Fragment> : null)}</>
  }, [formatInlineCode, text])
}

function SessionTurnRow({ turn, index }: { turn: SessionTurn; index: number }) {
  const isUser = turn.role === "user"
  return (
    <article className="flex flex-col gap-2 px-4 py-3.5" data-testid="session-turn">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">{isUser ? <User className="size-3.5 text-muted-foreground" aria-hidden="true" /> : <Bot className="size-3.5 text-primary" aria-hidden="true" />}{index + 1}. {roleLabel(turn.role)}</span>
          {turn.model ? <span className="font-mono text-xs text-muted-foreground">{turn.model}</span> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {turn.redactionCount > 0 ? <Badge variant="destructive" className="font-mono text-xs">{turn.redactionCount} redacted</Badge> : null}
          {turn.timestamp ? <span className="font-mono text-xs text-muted-foreground">{turn.timestamp.replace("T", " ").replace("Z", " UTC")}</span> : null}
        </div>
      </header>
      {turn.text ? <p className="m-0 text-sm leading-relaxed wrap-break-word whitespace-pre-wrap text-foreground"><RedactedText text={turn.text} formatInlineCode /></p> : null}
      {turn.thinking.map((thought, idx) => (
        <details key={`${turn.id}-think-${idx}`} className="rounded-lg border border-border bg-muted/40">
          <summary data-slot="tool-summary" className={`${TOOL_SUMMARY_CLASS} px-3 py-2 text-xs font-medium text-muted-foreground`}><span className="inline-flex items-center gap-1.5"><Brain className="size-3.5" aria-hidden="true" />Thinking</span><ChevronDown className="size-3.5" aria-hidden="true" /></summary>
          <p className="m-0 border-t border-border px-3 py-2 text-xs leading-relaxed wrap-break-word whitespace-pre-wrap text-muted-foreground"><RedactedText text={thought} formatInlineCode /></p>
        </details>
      ))}
      {turn.toolCalls.map((call) => (
        <details key={call.id} className="rounded-lg border border-border bg-muted/30">
          <summary data-slot="tool-summary" className={`${TOOL_SUMMARY_CLASS} px-3 py-2 text-xs font-medium text-foreground`}>
            <span className="inline-flex min-w-0 items-center gap-1.5 font-mono"><Terminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="truncate">{call.name}</span>{call.isError ? <Badge variant="destructive" className="text-xs">Error</Badge> : null}</span>
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </summary>
          <div className="flex flex-col gap-2 border-t border-border px-3 py-2">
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
  const fileRef = useRef<HTMLInputElement>(null)
  const [mode, setMode] = useState<"inspect" | "export">("inspect")
  const [rawInput, setRawInput] = useState<string>(SESSION_SAMPLES[0].content)
  const [activeSampleId, setActiveSampleId] = useState<string | null>(SESSION_SAMPLES[0].id)
  const [uploadedName, setUploadedName] = useState<string | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [redaction, setRedaction] = useState<RedactionOptions>(DEFAULT_REDACTION_OPTIONS)
  const [filter, setFilter] = useState<SessionFilterId>("all")
  const [exportTab, setExportTab] = useState<SessionExportId>("markdown")

  const deferredRawInput = useDeferredValue(rawInput)
  const parsed = useMemo(() => parseSessionInput(deferredRawInput, redaction), [deferredRawInput, redaction])
  const visibleTurns = useMemo(() => filterSessionTurns(parsed.turns, filter), [parsed.turns, filter])
  const activeExport = useMemo(() => exportSession(parsed, exportTab), [exportTab, parsed])
  const totalTokens = parsed.stats.inputTokens + parsed.stats.outputTokens + parsed.stats.cacheTokens

  async function handleFile(file: File | null | undefined) {
    const res = await readBoundedLocalFile(file, MAX_SESSION_UPLOAD_BYTES)
    if (!res) return
    if ("error" in res) { setUploadError(res.error); return }
    setUploadError(null); setUploadedName(res.name); setRawInput(res.text); setActiveSampleId(null); setFilter("all")
  }

  const ruleRows: readonly { id: keyof Pick<RedactionOptions, "secrets" | "pii" | "paths">; label: string; count: number }[] = [
    { id: "secrets", label: "API keys & tokens", count: parsed.stats.redactionCounts.secrets },
    { id: "pii", label: "Emails & IPs", count: parsed.stats.redactionCounts.pii },
    { id: "paths", label: "Local paths", count: parsed.stats.redactionCounts.paths },
  ]

  return (
    <ToolWorkbenchSection ariaLabel="Claude Code and Codex session viewer workbench" mode={mode} onModeChange={(v) => { if (v === "inspect" || v === "export") setMode(v) }} modeAriaLabel="Session viewer mode" modes={MODES}>
      {mode === "inspect" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void handleFile(e.dataTransfer.files?.[0]) }}>
            <ToolSteps>
              <ToolStep step={1} title="Drop a .jsonl log or load a sample" hint={`${parsed.format} · ${pluralize(parsed.stats.totalLines, "line")} loaded${uploadedName ? ` (${uploadedName})` : ""}`}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <input ref={fileRef} type="file" accept=".jsonl,.json,.txt,application/json,text/plain" className="sr-only" aria-label="Upload .jsonl session file" onChange={(e) => { void handleFile(e.target.files?.[0]); e.target.value = "" }} />
                  <Button type="button" variant="outline" size="sm" className={`${TOOL_ACTION_BTN} px-2.5 text-xs`} onClick={() => fileRef.current?.click()}><Upload className="size-3.5" aria-hidden="true" />Upload .jsonl</Button>
                  <ToolPresetMenu triggerLabel="Load sample" menuLabel={`Built-in sessions (${SESSION_SAMPLES.length})`} triggerTestId="session-samples-trigger" items={SESSION_SAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.description, selected: activeSampleId === s.id }))} onSelect={(id) => { const s = SESSION_SAMPLES.find((x) => x.id === id); if (s) { setRawInput(s.content); setActiveSampleId(s.id); setUploadedName(null); setUploadError(null); setFilter("all") } }} />
                  <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`} onClick={() => { setRawInput(""); setActiveSampleId(null); setUploadedName(null); setUploadError(null); setFilter("all") }}><RotateCcw className="size-3.5" aria-hidden="true" />Clear</Button>
                </div>
                {uploadError ? <p role="alert" className="m-0 text-xs font-medium text-destructive">{uploadError}</p> : null}
                <details open={rawInput === ""} className="group rounded-lg border border-border bg-background/60">
                  <summary data-slot="tool-summary" className={`${TOOL_SUMMARY_CLASS} px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground`}>
                    <span>Paste or edit raw JSONL</span>
                    <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />
                  </summary>
                  <div className="border-t border-border p-2.5">
                    <Label htmlFor="session-jsonl-input" className="sr-only">Paste or drop a Claude Code / Codex .jsonl file</Label>
                    <Textarea id="session-jsonl-input" value={rawInput} onChange={(e) => { setRawInput(e.target.value); setActiveSampleId(null); setUploadError(null) }} placeholder='{"type":"user","message":{"role":"user","content":"..."}}' className="min-h-40 font-mono text-xs leading-relaxed" />
                  </div>
                </details>
              </ToolStep>

              <ToolStep step={2} title="Scrub secrets & PII live" hint="Auto-redacted before export — nothing leaves your browser.">
                <div className="flex flex-col gap-1">
                  {ruleRows.map((rule) => (
                    <div key={rule.id} className="flex min-h-9 items-center justify-between gap-2 rounded-lg px-2 py-1 text-sm hover:bg-muted">
                      <label htmlFor={`redact-rule-${rule.id}`} className="flex flex-1 cursor-pointer items-center gap-2">
                        <Checkbox id={`redact-rule-${rule.id}`} checked={redaction[rule.id]} onCheckedChange={(c) => setRedaction((p) => ({ ...p, [rule.id]: Boolean(c) }))} />
                        <span>{rule.label}</span>
                      </label>
                      <Badge variant={rule.count > 0 ? "destructive" : "secondary"} className="font-mono text-xs tabular-nums" data-testid={`redaction-count-${rule.id}`}>{rule.count}</Badge>
                    </div>
                  ))}
                </div>
              </ToolStep>
            </ToolSteps>

            <ToolAdvancedDisclosure label="Scrub custom words" summary={redaction.customTerms.trim() ? `${parsed.stats.redactionCounts.custom} matches` : "Optional"}>
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="session-custom-terms" className="text-xs">Custom terms (comma-separated)</Label>
                  {parsed.stats.redactionCounts.custom > 0 ? <Badge variant="destructive" className="font-mono text-xs tabular-nums" data-testid="redaction-count-custom">{parsed.stats.redactionCounts.custom}</Badge> : null}
                </div>
                <Input id="session-custom-terms" value={redaction.customTerms} onChange={(e) => setRedaction((p) => ({ ...p, customTerms: e.target.value }))} placeholder="ProjectApollo, AcmeCorp, internal-host" className="h-9 text-xs" />
              </div>
            </ToolAdvancedDisclosure>
          </div>

          <div className="flex min-w-0 flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/20 px-4 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-muted-foreground tabular-nums">
                <span><strong className="text-foreground" data-testid="stat-turns">{parsed.stats.turnCount}</strong> turns</span>
                <span><strong className="text-foreground" data-testid="stat-tools">{parsed.stats.toolCallCount}</strong> tools</span>
                <span data-testid="stat-tokens"><strong className="text-foreground">{totalTokens > 0 ? `${formatTokenCount(totalTokens)} · ${formatCostUsd(parsed.stats.estimatedCostUsd)}` : "—"}</strong></span>
              </div>
              <Badge variant={parsed.stats.redactionCounts.total > 0 ? "destructive" : "secondary"} className="font-mono text-xs tabular-nums" data-testid="stat-redacted">{pluralize(parsed.stats.redactionCounts.total, "secret")} redacted</Badge>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
              <Tabs value={filter} onValueChange={(v) => { if (FILTER_OPTIONS.some((o) => o.id === v)) setFilter(v as SessionFilterId) }} className="max-w-full">
                <div className={TOOL_TABS_SCROLL_CLASS}>
                  <TabsList size="sm" aria-label="Filter transcript turns" className={TOOL_TABS_LIST_CLASS}>
                    {FILTER_OPTIONS.map((item) => <TabsTrigger key={item.id} value={item.id}>{item.label}</TabsTrigger>)}
                  </TabsList>
                </div>
              </Tabs>
              <Button type="button" size="sm" className={TOOL_ACTION_BTN} onClick={() => setMode("export")} data-testid="session-quick-export-btn">Export PR / Handoff<ArrowRight className="size-3.5" aria-hidden="true" /></Button>
            </div>
            <ScrollArea className="h-104 flex-1 bg-background/60 sm:h-120">
              {visibleTurns.length === 0 ? (
                <div className="p-5 text-sm text-muted-foreground">{parsed.turns.length === 0 ? "Paste a Claude Code or Codex .jsonl log on the left, drop a file, or pick a preset from Load sample." : "No turns match the current filter. Switch back to All to inspect the full transcript."}</div>
              ) : (
                <div className="flex flex-col divide-y divide-border" data-testid="session-timeline">{visibleTurns.map((turn, idx) => <SessionTurnRow key={turn.id} turn={turn} index={idx} />)}</div>
              )}
            </ScrollArea>
            {!isEmbed ? (
              <div className={TOOL_BRIDGE_CLASS} data-testid="session-inspect-bridge">
                <span>Run Claude Code, Codex &amp; teammates in one live room.</span>
                <Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>Connect your local agents free on Alook<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link>
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        <ToolOutputPanel
          tabs={EXPORT_TABS} activeTab={exportTab} onTabChange={(v) => { if (v === "markdown" || v === "html" || v === "handoff") setExportTab(v) }} tabsAriaLabel="Export output format"
          extraBadge={<Badge variant="secondary" className="gap-1 font-mono text-xs" data-testid="export-redacted-badge"><Shield className="size-3 text-primary" aria-hidden="true" />{pluralize(parsed.stats.redactionCounts.total, "item")} scrubbed</Badge>}
          pathLabel={activeExport.filename} pathTestId="export-filename" metaText={pluralize(activeExport.content.split("\n").length, "line")}
          previewTestId="session-export-preview" content={activeExport.content} filename={activeExport.filename} mimeType={activeExport.mime}
          bridge={<><span>Tired of exporting static <code>.jsonl</code> files? Put Claude Code, Codex &amp; teammates in one live Alook room with built-in local PII filters.</span><div className="flex flex-wrap items-center gap-3"><ZoneLink href="/blog/share-claude-code-session" zone="main" className={TOOL_BRIDGE_LINK_CLASS}>Session sharing guide<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></ZoneLink><Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>Try Alook free<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></div></>}
          embed={{ label: "Embed this free viewer (<iframe>)", snippet: EMBED_SNIPPET, testId: "session-viewer-embed-snippet" }}
        />
      )}
    </ToolWorkbenchSection>
  )
}
