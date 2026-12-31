"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { tools_common_file_agents_md } from "#paraglide/messages/tools_common_file_agents_md"
import { tools_common_file_claude_md } from "#paraglide/messages/tools_common_file_claude_md"
import * as m from "#paraglide/messages"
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
const ENV_VAR_PLACEHOLDER = "${ENV_VAR}"
const MDC_GLOBS_PLACEHOLDER = "**/*.{ts,tsx}"
const MODES = [
  { id: "convert", label: m.tools_common_mode_convert_sync() },
  { id: "lint", label: m.tools_rules_mode_lint() },
] as const
const BUNDLE_VIEWS = [
  { id: "all", label: m.tools_rules_bundle_all() },
  { id: "agents-md", label: tools_common_file_agents_md() },
  { id: "claude-md", label: tools_common_file_claude_md() },
  { id: "cursor-bridge", label: "agents-bridge.mdc" },
] as const
const CLAUDE_EXPORT_MODES = [
  { id: "full", label: m.tools_rules_claude_full(), mono: false },
  { id: "pointer", label: m.tools_rules_claude_pointer(), mono: true },
] as const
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

  const linesTokensMeta = m.tools_rules_lines_tokens_meta({
    lines: pluralize(lint.lineCount, "line"),
    tokens: lint.estimatedTokens.toLocaleString("en-US"),
  })

  return (
    <ToolWorkbenchSection
      ariaLabel={m.tools_rules_workbench_aria()}
      mode={mode}
      onModeChange={(v) => {
        if (v === "convert" || v === "lint") setMode(v)
      }}
      modeAriaLabel={m.tools_rules_mode_aria()}
      modes={MODES}
      headerRight={(
        <button
          type="button"
          onClick={() => setMode("lint")}
          data-testid="rules-health-badge"
          className={cn(
            badgeVariants({
              variant: lint.score >= 80 ? "secondary" : lint.score >= 55 ? "outline" : "destructive",
            }),
            "h-6 cursor-pointer px-2.5 font-mono text-xs tabular-nums hover:opacity-85",
          )}
        >
          {m.tools_common_grade_score({ grade: lint.grade, score: String(lint.score) })}{" "}
          <span className="sr-only">{m.tools_rules_open_lint_sr()}</span>
        </button>
      )}
    >
      <div className={TOOL_SPLIT_CLASS}>
        <ToolTextInputCard
          stepNumber={1}
          stepTitle={m.tools_rules_step_paste()}
          presetTriggerLabel={m.tools_common_examples()}
          presetMenuLabel={m.tools_rules_examples_menu({ count: String(AGENT_RULES_EXAMPLES.length) })}
          presetTriggerTestId="rules-examples-trigger"
          presetItems={AGENT_RULES_EXAMPLES.map((ex) => ({
            id: ex.id,
            label: ex.label,
            description: ex.description,
            selected: activeExampleId === ex.id,
          }))}
          onSelectPreset={(id) => {
            const ex = AGENT_RULES_EXAMPLES.find((x) => x.id === id)
            if (!ex) return
            setSourceText(ex.content)
            setActiveExampleId(ex.id)
            setSourceOverride("auto")
            setUploadedFilename(undefined)
            syncMdcFromText(ex.content)
          }}
          extraToolbar={(
            <ToolPresetMenu
              triggerLabel={sourceOverride === "auto" ? m.tools_common_auto() : SOURCE_LABEL(sourceOverride)}
              menuLabel={m.tools_rules_format_menu()}
              triggerTestId="rules-format-trigger"
              items={[
                {
                  id: "auto",
                  label: m.tools_common_auto_detect(),
                  description: m.tools_rules_detected_desc({ format: SOURCE_LABEL(autoDetected) }),
                  selected: sourceOverride === "auto",
                },
                ...AGENT_RULES_SOURCE_FORMATS.map((f) => ({
                  id: f.id,
                  label: f.label,
                  description: f.repoPath,
                  selected: sourceOverride === f.id,
                })),
              ]}
              onSelect={(id) => setSourceOverride(id as AgentRulesSourceFormat | "auto")}
            />
          )}
          rightBadges={(
            <Badge variant="secondary" className="font-mono text-xs" data-testid="rules-detected-format">
              {m.tools_common_detected_prefix({ value: SOURCE_LABEL(detectedFormat) })}
            </Badge>
          )}
          accept=".md,.mdc,.cursorrules,.windsurfrules,.txt,text/markdown,text/plain"
          uploadAriaLabel={m.tools_rules_upload_aria()}
          uploadLabel={m.tools_common_upload()}
          inputId="rules-source-input"
          inputLabel={m.tools_rules_input_label()}
          placeholder={m.tools_rules_input_placeholder()}
          value={sourceText}
          onChange={(next) => {
            setSourceText(next)
            setActiveExampleId(null)
            if (!next.trim()) {
              setUploadedFilename(undefined)
              setMdcOptions(DEFAULT_MDC_OPTIONS)
            } else if (fmHead(next) !== fmHead(sourceText)) {
              syncMdcFromText(next)
            }
          }}
          onFileLoaded={(text, name) => {
            setSourceText(text)
            setUploadedFilename(name)
            setSourceOverride("auto")
            setActiveExampleId(null)
            syncMdcFromText(text)
          }}
          onClear={() => {
            setSourceText("")
            setUploadedFilename(undefined)
            setActiveExampleId(null)
          }}
          footer={(
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-muted-foreground">
              <span>{linesTokensMeta}</span>
              {lint.lineCount > 150 ? (
                <Link
                  href="/tools/claude-context-window-calculator"
                  className="font-sans font-medium text-foreground underline underline-offset-4 hover:opacity-75"
                >
                  {m.tools_rules_measure_context()}
                </Link>
              ) : null}
            </div>
          )}
        />

        {mode === "convert" ? (
          <ToolOutputPanel
            tabs={AGENT_RULES_TARGET_TABS.map((t) => ({ id: t.id, label: t.shortLabel }))}
            activeTab={outputTab}
            onTabChange={(v) => setOutputTab(v as AgentRulesTargetId)}
            tabsAriaLabel={m.tools_rules_output_tabs_aria()}
            pathLabel={previewPath}
            pathTestId="rules-output-path"
            metaText={pluralize(previewContent.split("\n").length, "line")}
            previewTestId="rules-output-preview"
            content={previewContent}
            filename={previewFilename}
            mimeType="text/markdown;charset=utf-8"
            disabled={!sourceText.trim()}
            topBanner={(
              <>
                {outputTab === "cursor-mdc" ? (
                  <div
                    className="grid grid-cols-1 gap-2 border-b border-border bg-muted/15 px-4 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,11rem)_auto]"
                    data-testid="rules-mdc-controls"
                  >
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="mdc-desc-input" className="text-xs text-muted-foreground">description</Label>
                      <Input
                        id="mdc-desc-input"
                        value={mdcOptions.description}
                        onChange={(e) => setMdcOptions((p) => ({ ...p, description: e.target.value }))}
                        className="h-8 font-mono text-xs"
                        placeholder={m.tools_rules_mdc_desc_placeholder()}
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="mdc-globs-input" className="text-xs text-muted-foreground">globs</Label>
                      <Input
                        id="mdc-globs-input"
                        value={mdcOptions.globs}
                        onChange={(e) => setMdcOptions((p) => ({ ...p, globs: e.target.value }))}
                        className="h-8 font-mono text-xs"
                        placeholder={MDC_GLOBS_PLACEHOLDER}
                      />
                    </div>
                    <div className="flex items-end">
                      <label
                        htmlFor="mdc-always-apply"
                        className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 font-mono text-xs text-foreground"
                      >
                        <Checkbox
                          id="mdc-always-apply"
                          checked={mdcOptions.alwaysApply}
                          onCheckedChange={(v) => setMdcOptions((p) => ({ ...p, alwaysApply: Boolean(v) }))}
                          data-testid="mdc-always-apply-toggle"
                        />
                        <span translate="no">alwaysApply</span>
                      </label>
                    </div>
                  </div>
                ) : null}
                {outputTab === "claude-md" ? (
                  <div className="border-b border-border bg-muted/15 px-4 py-2" data-testid="rules-claude-controls">
                    <Tabs value={claudeMode} onValueChange={(v) => { if (v === "full" || v === "pointer") setClaudeMode(v) }} className="max-w-full">
                      <div className={TOOL_TABS_SCROLL_CLASS}>
                        <TabsList
                          size="sm"
                          aria-label={m.tools_rules_claude_export_aria()}
                          className={TOOL_TABS_LIST_CLASS}
                        >
                          {CLAUDE_EXPORT_MODES.map((opt) => (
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
                        <TabsList size="sm" aria-label={m.tools_rules_bundle_aria()} className={TOOL_TABS_LIST_CLASS}>
                          {BUNDLE_VIEWS.map((view) => (
                            <TabsTrigger
                              key={view.id}
                              value={view.id}
                              className="font-mono"
                              data-testid={`rules-bundle-${view.id}`}
                            >
                              {view.label}
                            </TabsTrigger>
                          ))}
                        </TabsList>
                      </div>
                    </Tabs>
                  </div>
                ) : null}
                <ToolSecretBanner
                  secretCount={lint.secretCount}
                  actionLabel={m.tools_rules_scrub_env({ placeholder: ENV_VAR_PLACEHOLDER })}
                  onAction={handleAutoFix}
                  actionTestId="rules-autofix-btn"
                  bannerTestId="rules-secret-banner"
                  done={uiState === "fixed"}
                  doneText={m.tools_rules_fixed_banner()}
                />
              </>
            )}
            bridge={(
              <>
                <span>{m.tools_rules_bridge_text()}</span>
                <Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>
                  {m.tools_common_connect_local_agents()}
                  <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
                </Link>
              </>
            )}
            embed={{
              label: m.tools_rules_embed_label(),
              snippet: EMBED_SNIPPET,
              testId: "agent-rules-embed-snippet",
            }}
          />
        ) : (
          <ToolAuditScoreCard
            score={lint.score}
            grade={lint.grade}
            scoreLabel={m.tools_rules_audit_score_label()}
            progressLabel={m.tools_rules_audit_progress()}
            summary={lint.summary}
            metaText={linesTokensMeta}
            checks={lint.checks}
            emptyHint={m.tools_rules_audit_empty()}
            action={(
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="gap-1.5 px-2.5 text-xs"
                  disabled={lint.checks.length === 0}
                  onClick={handleCopyReport}
                  data-testid="rules-copy-report-btn"
                >
                  {uiState === "copied" ? (
                    <>
                      <Check className="size-3.5" aria-hidden="true" />
                      {m.tools_rules_copied_report()}
                    </>
                  ) : (
                    <>
                      <Copy className="size-3.5" aria-hidden="true" />
                      {m.tools_rules_copy_report()}
                    </>
                  )}
                </Button>
                {lint.canAutoFix ? (
                  <Button
                    type="button"
                    size="sm"
                    className="gap-1.5 px-2.5 text-xs"
                    onClick={handleAutoFix}
                    data-testid="rules-lint-autofix-btn"
                  >
                    <Shield className="size-3.5" aria-hidden="true" />
                    {m.tools_common_auto_fix()}
                  </Button>
                ) : uiState === "fixed" ? (
                  <Badge variant="secondary" className="gap-1 font-mono text-xs">
                    <Check className="size-3" aria-hidden="true" />
                    {m.tools_common_auto_fixed()}
                  </Badge>
                ) : null}
              </>
            )}
            footer={
              lint.lineCount > 150 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/15 px-4 py-2.5 text-xs text-muted-foreground sm:px-5">
                  <span>{m.tools_rules_over_150_hint()}</span>
                  <Link
                    href="/tools/claude-context-window-calculator"
                    className="font-medium text-foreground underline underline-offset-4 hover:opacity-75"
                  >
                    {m.tools_rules_open_context_calc()}
                  </Link>
                </div>
              ) : undefined
            }
          />
        )}
      </div>
    </ToolWorkbenchSection>
  )
}
