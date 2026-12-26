"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, Copy, Shield } from "@/components/icons/lucide"
import { Badge, badgeVariants } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { AGENT_RULES_EXAMPLES, AGENT_RULES_SOURCE_FORMATS, AGENT_RULES_TARGET_TABS, DEFAULT_MDC_OPTIONS, autoFixAgentRules, buildAgentRulesEmbedCode, buildAgentRulesLintReportMarkdown, convertAgentRules, detectAgentRulesFormat, lintAgentRules, parseFrontmatter, type AgentRulesClaudeMode, type AgentRulesMdcOptions, type AgentRulesSourceFormat, type AgentRulesTargetId } from "@/lib/tools/agent-rules-converter"
import { pluralize } from "@/lib/tools/tool-shared"
import { cn } from "@/lib/utils"
import { TOOL_BRIDGE_LINK_CLASS, TOOL_SPLIT_CLASS, TOOL_TABS_LIST_CLASS, TOOL_TABS_SCROLL_CLASS, ToolAuditScoreCard, ToolOutputPanel, ToolPresetMenu, ToolSecretBanner, ToolTextInputCard, ToolWorkbenchSection, useUrlSearchParam } from "./tool-page-shell"

const EMBED_SNIPPET = buildAgentRulesEmbedCode()
const MODES = [{ id: "convert", label: "Convert & Sync" }, { id: "lint", label: "Lint & Auto-Fix" }] as const
const BUNDLE_VIEWS = [{ id: "all", label: "All 3 files" }, { id: "agents-md", label: "AGENTS.md" }, { id: "claude-md", label: "CLAUDE.md" }, { id: "cursor-bridge", label: "agents-bridge.mdc" }] as const
const SOURCE_LABEL = (id: AgentRulesSourceFormat) => AGENT_RULES_SOURCE_FORMATS.find((f) => f.id === id)?.label ?? id

const fmHead = (s: string) => { const n = s.replace(/\r\n/g, "\n"); const end = n.startsWith("---\n") ? n.indexOf("\n---", 3) : -1; return end > 0 ? n.slice(0, end + 4) : "" }

export function AgentRulesConverterWorkbench() {
  const [modeOverride, setMode] = useState<"convert" | "lint" | null>(null)
  const urlMode = useUrlSearchParam("mode")
  const mode = modeOverride ?? (urlMode === "lint" ? "lint" : "convert")
  const [sourceText, setSourceText] = useState<string>(AGENT_RULES_EXAMPLES[0].content)
  const [activeExampleId, setActiveExampleId] = useState<string | null>(AGENT_RULES_EXAMPLES[0].id)
  const [sourceOverride, setSourceOverride] = useState<AgentRulesSourceFormat | "auto">("auto")
  const [uploadedFilename, setUploadedFilename] = useState<string | undefined>(undefined)
  const [outputTab, setOutputTab] = useState<AgentRulesTargetId>("bundle")
  const [claudeMode, setClaudeMode] = useState<AgentRulesClaudeMode>("full")
  const [bundleView, setBundleView] = useState<(typeof BUNDLE_VIEWS)[number]["id"]>("all")
  const [mdcOptions, setMdcOptions] = useState<AgentRulesMdcOptions>(DEFAULT_MDC_OPTIONS)
  const [uiState, setUiState] = useTransientState<"fixed" | "copied">(2000)

  const autoDetected = useMemo(() => detectAgentRulesFormat(sourceText, uploadedFilename), [sourceText, uploadedFilename])
  const detectedFormat = sourceOverride === "auto" ? autoDetected : sourceOverride
  const converted = useMemo(() => convertAgentRules(sourceText, outputTab, { mdc: mdcOptions, claudeMode }), [claudeMode, mdcOptions, outputTab, sourceText])
  const lint = useMemo(() => lintAgentRules(sourceText, detectedFormat, outputTab), [detectedFormat, outputTab, sourceText])

  const activeBundleFile = outputTab === "bundle" && bundleView !== "all" ? converted.bundleFiles?.find((f) => f.id === bundleView) : undefined
  const previewContent = activeBundleFile ? activeBundleFile.content : converted.content
  const previewPath = activeBundleFile ? activeBundleFile.path : converted.path
  const previewFilename = activeBundleFile ? activeBundleFile.filename : converted.filename

  function syncMdcFromText(nextText: string) {
    const fm = parseFrontmatter(nextText)
    setMdcOptions(fm.hasFrontmatter
      ? { slug: DEFAULT_MDC_OPTIONS.slug, description: fm.description || DEFAULT_MDC_OPTIONS.description, globs: fm.globs ?? "", alwaysApply: fm.alwaysApplyRaw === "false" ? false : true }
      : DEFAULT_MDC_OPTIONS)
  }

  function handleAutoFix() { setSourceText(autoFixAgentRules(sourceText, detectedFormat, mdcOptions)); setActiveExampleId(null); setUiState("fixed") }
  function handleCopyReport() { void copyTextToClipboard(buildAgentRulesLintReportMarkdown(lint, SOURCE_LABEL(detectedFormat))).then(() => setUiState("copied")).catch(() => {}) }

  return (
    <ToolWorkbenchSection
      ariaLabel="Agent rules converter and portability linter workbench"
      mode={mode} onModeChange={(v) => { if (v === "convert" || v === "lint") setMode(v) }} modeAriaLabel="Agent rules tool mode" modes={MODES}
      headerRight={
        <button type="button" onClick={() => setMode("lint")} data-testid="rules-health-badge" className={cn(badgeVariants({ variant: lint.score >= 80 ? "secondary" : lint.score >= 55 ? "outline" : "destructive" }), "h-6 cursor-pointer px-2.5 font-mono text-xs tabular-nums hover:opacity-85")}>
          Grade {lint.grade} · {lint.score}/100{" "}<span className="sr-only">(open lint report)</span>
        </button>
      }
    >
      <div className={TOOL_SPLIT_CLASS}>
        <ToolTextInputCard
          stepNumber={1} stepTitle="Paste rule file"
          presetTriggerLabel="Examples" presetMenuLabel={`Sample rule files (${AGENT_RULES_EXAMPLES.length})`} presetTriggerTestId="rules-examples-trigger"
          presetItems={AGENT_RULES_EXAMPLES.map((ex) => ({ id: ex.id, label: ex.label, description: ex.description, selected: activeExampleId === ex.id }))}
          onSelectPreset={(id) => { const ex = AGENT_RULES_EXAMPLES.find((x) => x.id === id); if (!ex) return; setSourceText(ex.content); setActiveExampleId(ex.id); setSourceOverride("auto"); setUploadedFilename(undefined); syncMdcFromText(ex.content) }}
          extraToolbar={
            <ToolPresetMenu
              triggerLabel={sourceOverride === "auto" ? "Auto" : SOURCE_LABEL(sourceOverride)} menuLabel="Source rule format" triggerTestId="rules-format-trigger"
              items={[{ id: "auto", label: "Auto-detect", description: `Currently detected as ${SOURCE_LABEL(autoDetected)}`, selected: sourceOverride === "auto" }, ...AGENT_RULES_SOURCE_FORMATS.map((f) => ({ id: f.id, label: f.label, description: f.repoPath, selected: sourceOverride === f.id }))]}
              onSelect={(id) => setSourceOverride(id as AgentRulesSourceFormat | "auto")}
            />
          }
          rightBadges={<Badge variant="secondary" className="font-mono text-xs" data-testid="rules-detected-format">Detected: {SOURCE_LABEL(detectedFormat)}</Badge>}
          accept=".md,.mdc,.cursorrules,.windsurfrules,.txt,text/markdown,text/plain" uploadAriaLabel="Upload agent rules file" uploadLabel="Upload"
          inputId="rules-source-input" inputLabel="CLAUDE.md, AGENTS.md, .cursorrules, .cursor/rules/*.mdc, Copilot, or .windsurfrules"
          placeholder="# Paste your existing .cursorrules, CLAUDE.md, or AGENTS.md here..."
          value={sourceText} onChange={(next) => { setSourceText(next); setActiveExampleId(null); if (!next.trim()) { setUploadedFilename(undefined); setMdcOptions(DEFAULT_MDC_OPTIONS) } else if (fmHead(next) !== fmHead(sourceText)) syncMdcFromText(next) }}
          onFileLoaded={(text, name) => { setSourceText(text); setUploadedFilename(name); setSourceOverride("auto"); setActiveExampleId(null); syncMdcFromText(text) }}
          onClear={() => { setSourceText(""); setUploadedFilename(undefined); setActiveExampleId(null) }}
          footer={
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-muted-foreground">
              <span>{pluralize(lint.lineCount, "line")} · est. {lint.estimatedTokens.toLocaleString("en-US")} tokens</span>
              {lint.lineCount > 150 ? <Link href="/tools/claude-context-window-calculator" className="font-sans font-medium text-foreground underline underline-offset-4 hover:opacity-75">Measure context budget</Link> : null}
            </div>
          }
        />

        {mode === "convert" ? (
          <ToolOutputPanel
            tabs={AGENT_RULES_TARGET_TABS.map((t) => ({ id: t.id, label: t.shortLabel }))} activeTab={outputTab} onTabChange={(v) => setOutputTab(v as AgentRulesTargetId)} tabsAriaLabel="Target agent rules format"
            pathLabel={previewPath} pathTestId="rules-output-path" metaText={pluralize(previewContent.split("\n").length, "line")}
            previewTestId="rules-output-preview" content={previewContent} filename={previewFilename} mimeType="text/markdown;charset=utf-8" disabled={!sourceText.trim()}
            topBanner={
              <>
                {outputTab === "cursor-mdc" ? (
                  <div className="grid grid-cols-1 gap-2 border-b border-border bg-muted/15 px-4 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,11rem)_auto]" data-testid="rules-mdc-controls">
                    <div className="flex flex-col gap-1"><Label htmlFor="mdc-desc-input" className="text-xs text-muted-foreground">description</Label><Input id="mdc-desc-input" value={mdcOptions.description} onChange={(e) => setMdcOptions((p) => ({ ...p, description: e.target.value }))} className="h-8 font-mono text-xs" placeholder="When Cursor should apply this rule" /></div>
                    <div className="flex flex-col gap-1"><Label htmlFor="mdc-globs-input" className="text-xs text-muted-foreground">globs</Label><Input id="mdc-globs-input" value={mdcOptions.globs} onChange={(e) => setMdcOptions((p) => ({ ...p, globs: e.target.value }))} className="h-8 font-mono text-xs" placeholder="**/*.{ts,tsx}" /></div>
                    <div className="flex items-end"><label htmlFor="mdc-always-apply" className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 font-mono text-xs text-foreground"><Checkbox id="mdc-always-apply" checked={mdcOptions.alwaysApply} onCheckedChange={(v) => setMdcOptions((p) => ({ ...p, alwaysApply: Boolean(v) }))} data-testid="mdc-always-apply-toggle" /><span>alwaysApply</span></label></div>
                  </div>
                ) : null}
                {outputTab === "claude-md" ? (
                  <div className="border-b border-border bg-muted/15 px-4 py-2" data-testid="rules-claude-controls">
                    <Tabs value={claudeMode} onValueChange={(v) => { if (v === "full" || v === "pointer") setClaudeMode(v) }} className="max-w-full">
                      <div className={TOOL_TABS_SCROLL_CLASS}>
                        <TabsList size="sm" aria-label="CLAUDE.md export style" className={TOOL_TABS_LIST_CLASS}>
                          {(
                            [
                              { id: "full", label: "Full CLAUDE.md", mono: false },
                              { id: "pointer", label: "@AGENTS.md pointer", mono: true },
                            ] as const
                          ).map((opt) => (
                            <TabsTrigger
                              key={opt.id}
                              value={opt.id}
                              className={opt.mono ? "font-mono" : undefined}
                              data-testid={`rules-claude-${opt.id}`}
                            >
                              {opt.label}
                            </TabsTrigger>
                          ))}
                        </TabsList>
                      </div>
                    </Tabs>
                  </div>
                ) : null}
                {outputTab === "bundle" ? (
                  <div className="border-b border-border bg-muted/15 px-4 py-2" data-testid="rules-bundle-controls">
                    <Tabs value={bundleView} onValueChange={(v) => { if (BUNDLE_VIEWS.some((b) => b.id === v)) setBundleView(v as (typeof BUNDLE_VIEWS)[number]["id"]) }} className="max-w-full">
                      <div className={TOOL_TABS_SCROLL_CLASS}>
                        <TabsList size="sm" aria-label="Single-source bundle file selector" className={TOOL_TABS_LIST_CLASS}>
                          {BUNDLE_VIEWS.map((view) => (
                            <TabsTrigger key={view.id} value={view.id} className="font-mono" data-testid={`rules-bundle-${view.id}`}>{view.label}</TabsTrigger>
                          ))}
                        </TabsList>
                      </div>
                    </Tabs>
                  </div>
                ) : null}
                <ToolSecretBanner secretCount={lint.secretCount} actionLabel="Scrub to ${ENV_VAR}" onAction={handleAutoFix} actionTestId="rules-autofix-btn" bannerTestId="rules-secret-banner" done={uiState === "fixed"} doneText="Issues auto-fixed locally." />
              </>
            }
            bridge={<><span>Running Claude Code, Codex, and Cursor on the same repo? Coordinate them live in one Alook room.</span><Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>Connect local agents free<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></>}
            embed={{ label: "Embed this free rules converter (<iframe>)", snippet: EMBED_SNIPPET, testId: "agent-rules-embed-snippet" }}
          />
        ) : (
          <ToolAuditScoreCard
            score={lint.score} grade={lint.grade} scoreLabel="/ 100 portability score" progressLabel="Agent rules portability score" summary={lint.summary}
            metaText={`${pluralize(lint.lineCount, "line")} · est. ${lint.estimatedTokens.toLocaleString("en-US")} tokens`} checks={lint.checks}
            emptyHint="Paste a CLAUDE.md, AGENTS.md, .cursorrules, or .mdc file in the input editor to run all 8 static health checks."
            action={
              <>
                <Button type="button" variant="outline" size="sm" className="gap-1.5 px-2.5 text-xs" disabled={lint.checks.length === 0} onClick={handleCopyReport} data-testid="rules-copy-report-btn">
                  {uiState === "copied" ? <><Check className="size-3.5" aria-hidden="true" />Copied report</> : <><Copy className="size-3.5" aria-hidden="true" />Copy report</>}
                </Button>
                {lint.canAutoFix ? <Button type="button" size="sm" className="gap-1.5 px-2.5 text-xs" onClick={handleAutoFix} data-testid="rules-lint-autofix-btn"><Shield className="size-3.5" aria-hidden="true" />Auto-Fix</Button> : uiState === "fixed" ? <Badge variant="secondary" className="gap-1 font-mono text-xs"><Check className="size-3" aria-hidden="true" />Auto-fixed</Badge> : null}
              </>
            }
            footer={lint.lineCount > 150 ? <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/15 px-4 py-2.5 text-xs text-muted-foreground sm:px-5"><span>Over 150 lines? Check how much prompt headroom your rules consume.</span><Link href="/tools/claude-context-window-calculator" className="font-medium text-foreground underline underline-offset-4 hover:opacity-75">Open Context Calculator</Link></div> : undefined}
          />
        )}
      </div>
    </ToolWorkbenchSection>
  )
}
