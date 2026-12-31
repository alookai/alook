"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { tools_common_file_skill_md } from "#paraglide/messages/tools_common_file_skill_md"
import { tools_skill_lint_placeholder } from "#paraglide/messages/tools_skill_lint_placeholder"
import * as m from "#paraglide/messages"
import { ArrowRight, Check, RotateCcw, Shield } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useTransientState } from "@/hooks/use-transient-state"
import { DEFAULT_SKILL_CONFIG, KEBAB_NAME_RE, SKILL_DESC_MAX_CHARS, SKILL_LINT_EXAMPLES, SKILL_TEMPLATES, XML_TAG_RE, autoFixSkillMd, buildSkillGeneratorEmbedCode, generateSkillArtifacts, lintSkillMd, type SkillBuilderConfig, type SkillOutputTabId } from "@/lib/tools/skill-md-generator"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, ToolAdvancedDisclosure, ToolAuditScoreCard, ToolOutputPanel, ToolStep, ToolSteps, ToolTextInputCard, ToolWorkbenchSection } from "./tool-page-shell"

const EMBED_SNIPPET = buildSkillGeneratorEmbedCode()
const MODES = [
  { id: "generate", label: m.tools_skill_mode_generate() },
  { id: "lint", label: m.tools_skill_mode_lint() },
] as const
const OUTPUT_TABS = [
  { id: "skill-md", label: tools_common_file_skill_md() },
  { id: "tree", label: m.tools_skill_tab_tree() },
  { id: "setup-cli", label: m.tools_skill_tab_install_cli() },
] as const

export function SkillMdWorkbench() {
  const [mode, setMode] = useState<"generate" | "lint">("generate")
  const [config, setConfig] = useState<SkillBuilderConfig>(DEFAULT_SKILL_CONFIG)
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(SKILL_TEMPLATES[0].id)
  const [outputTab, setOutputTab] = useState<SkillOutputTabId>("skill-md")
  const [lintText, setLintText] = useState<string>(SKILL_LINT_EXAMPLES[0].content)
  const [activeLintSampleId, setActiveLintSampleId] = useState<string | null>(SKILL_LINT_EXAMPLES[0].id)
  const [fixedState, setFixedState] = useTransientState<"fixed">(2000)

  const artifacts = useMemo(() => generateSkillArtifacts(config), [config])
  const activeArtifact = artifacts[outputTab]
  const liveLint = useMemo(() => lintSkillMd(artifacts["skill-md"].content), [artifacts])
  const lintReport = useMemo(() => lintSkillMd(lintText), [lintText])
  const nameValid = KEBAB_NAME_RE.test(config.name.trim()) && config.name.trim().length <= 64
  const descHasXml = XML_TAG_RE.test(config.description)

  const triggerCount = config.whenToTrigger.split("\n").filter((l) => l.trim()).length
  const excludeCount = config.whenNotToTrigger.split("\n").filter((l) => l.trim()).length
  const stepCount = config.workflowSteps.split("\n").filter((l) => l.trim()).length
  const folders = [config.includeReferences ? "references/" : null, config.includeScripts ? "scripts/" : null].filter(Boolean).join(", ")
  const advBase = m.tools_skill_adv_summary({
    triggers: String(triggerCount),
    exclusions: String(excludeCount),
    steps: String(stepCount),
  })
  const advSummary = `${advBase}${folders ? ` · ${folders}` : ""}`

  return (
    <ToolWorkbenchSection
      ariaLabel={m.tools_skill_workbench_aria()}
      mode={mode}
      onModeChange={(v) => {
        if (v === "generate" || v === "lint") setMode(v)
      }}
      modeAriaLabel={m.tools_skill_mode_aria()}
      modes={MODES}
    >
      {mode === "generate" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <ToolSteps>
              <ToolStep
                step={1}
                title={m.tools_skill_step_starter()}
                action={
                  activeTemplateId !== SKILL_TEMPLATES[0].id ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`}
                      onClick={() => {
                        setConfig(DEFAULT_SKILL_CONFIG)
                        setActiveTemplateId(SKILL_TEMPLATES[0].id)
                      }}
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
                  aria-label={m.tools_skill_templates_aria()}
                  data-testid="skill-templates-trigger"
                >
                  {SKILL_TEMPLATES.map((t) => {
                    const sel = activeTemplateId === t.id
                    return <Button key={t.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => { setConfig(t.config); setActiveTemplateId(t.id) }}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{t.label}</Button>
                  })}
                </div>
              </ToolStep>

              <ToolStep step={2} title={m.tools_skill_step_describe()}>
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="skill-name-input" className="text-xs">{m.tools_skill_name_label()}</Label>
                    {!nameValid ? (
                      <Badge variant="destructive" className="font-mono text-xs" data-testid="skill-name-status">
                        {m.tools_skill_name_invalid()}
                      </Badge>
                    ) : null}
                  </div>
                  <Input id="skill-name-input" value={config.name} onChange={(e) => { setConfig((p) => ({ ...p, name: e.target.value })); setActiveTemplateId(null) }} placeholder="code-review-gate" className="h-9 font-mono text-xs" />
                </div>
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="skill-desc-input" className="text-xs">{m.tools_skill_desc_label()}</Label>
                    <span
                      className={`font-mono text-xs tabular-nums ${
                        config.description.length > SKILL_DESC_MAX_CHARS || descHasXml
                          ? "text-destructive"
                          : "text-muted-foreground"
                      }`}
                      data-testid="skill-desc-counter"
                    >
                      {`${descHasXml ? m.tools_skill_xml_stripped_prefix() : ""}${
                        config.description.length
                      } / ${SKILL_DESC_MAX_CHARS}`}
                    </span>
                  </div>
                  <Textarea id="skill-desc-input" value={config.description} onChange={(e) => { setConfig((p) => ({ ...p, description: e.target.value })); setActiveTemplateId(null) }} className="min-h-18 text-xs leading-relaxed" />
                </div>
              </ToolStep>
            </ToolSteps>

            <ToolAdvancedDisclosure label={m.tools_skill_adv_label()} summary={advSummary}>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="skill-when-trigger" className="text-xs">{m.tools_skill_when_trigger()}</Label>
                  <Textarea
                    id="skill-when-trigger"
                    value={config.whenToTrigger}
                    onChange={(e) => {
                      setConfig((p) => ({ ...p, whenToTrigger: e.target.value }))
                      setActiveTemplateId(null)
                    }}
                    className="min-h-20 text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="skill-when-not" className="text-xs">{m.tools_skill_when_not()}</Label>
                  <Textarea
                    id="skill-when-not"
                    value={config.whenNotToTrigger}
                    onChange={(e) => {
                      setConfig((p) => ({ ...p, whenNotToTrigger: e.target.value }))
                      setActiveTemplateId(null)
                    }}
                    className="min-h-20 text-xs"
                  />
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="skill-workflow-steps" className="text-xs">{m.tools_skill_workflow_steps()}</Label>
                <Textarea
                  id="skill-workflow-steps"
                  value={config.workflowSteps}
                  onChange={(e) => {
                    setConfig((p) => ({ ...p, workflowSteps: e.target.value }))
                    setActiveTemplateId(null)
                  }}
                  className="min-h-22 text-xs"
                />
              </div>
              <div className="flex flex-wrap gap-4">
                <label htmlFor="skill-inc-refs" className="flex min-h-8 cursor-pointer items-center gap-2 text-xs">
                  <Checkbox
                    id="skill-inc-refs"
                    checked={config.includeReferences}
                    onCheckedChange={(v) => setConfig((p) => ({ ...p, includeReferences: Boolean(v) }))}
                  />
                  <span>
                    {m.tools_skill_include_prefix()}
                    <code>references/</code>
                  </span>
                </label>
                <label htmlFor="skill-inc-scripts" className="flex min-h-8 cursor-pointer items-center gap-2 text-xs">
                  <Checkbox
                    id="skill-inc-scripts"
                    checked={config.includeScripts}
                    onCheckedChange={(v) => setConfig((p) => ({ ...p, includeScripts: Boolean(v) }))}
                  />
                  <span>
                    {m.tools_skill_include_prefix()}
                    <code>scripts/</code>
                  </span>
                </label>
              </div>
            </ToolAdvancedDisclosure>
          </div>

          <ToolOutputPanel
            tabs={OUTPUT_TABS}
            activeTab={outputTab}
            onTabChange={(v) => setOutputTab(v as SkillOutputTabId)}
            tabsAriaLabel={m.tools_skill_output_tabs_aria()}
            pathLabel={activeArtifact.repoPath}
            pathTestId="skill-output-path"
            metaText={pluralize(activeArtifact.content.split("\n").length, "line")}
            extraBadge={(
              <Badge variant="secondary" className="font-mono text-xs tabular-nums">
                {m.tools_common_grade_score({ grade: liveLint.grade, score: String(liveLint.score) })}
              </Badge>
            )}
            previewTestId="skill-output-preview"
            content={activeArtifact.content}
            filename={activeArtifact.filename}
            mimeType={activeArtifact.mime}
            copySuccessHook={{ message: m.tools_skill_copy_hook() }}
            bridge={(
              <>
                <span>{m.tools_skill_bridge_text()}</span>
                <Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>
                  {m.agents_hub_closing_cta_start()}
                  <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
                </Link>
              </>
            )}
            embed={{
              label: m.tools_skill_embed_label(),
              snippet: EMBED_SNIPPET,
              testId: "skill-generator-embed-snippet",
            }}
          />
        </div>
      ) : (
        <div className={TOOL_SPLIT_CLASS}>
          <ToolTextInputCard
            stepNumber={1}
            stepTitle={m.tools_skill_lint_step_paste()}
            presetTriggerLabel={m.tools_common_load_example()}
            presetMenuLabel={m.tools_skill_lint_examples_menu({ count: String(SKILL_LINT_EXAMPLES.length) })}
            presetTriggerTestId="skill-lint-examples-trigger"
            presetItems={SKILL_LINT_EXAMPLES.map((s) => ({
              id: s.id,
              label: s.label,
              description: s.summary,
              selected: activeLintSampleId === s.id,
            }))}
            onSelectPreset={(id) => {
              const s = SKILL_LINT_EXAMPLES.find((x) => x.id === id)
              if (s) {
                setLintText(s.content)
                setActiveLintSampleId(s.id)
              }
            }}
            accept=".md,.txt,text/markdown,text/plain"
            uploadAriaLabel={m.tools_skill_upload_aria()}
            uploadLabel={m.tools_common_upload_md()}
            inputId="skill-lint-input"
            inputLabel={m.tools_skill_lint_input_label()}
            placeholder={tools_skill_lint_placeholder()}
            value={lintText}
            onChange={(next) => {
              setLintText(next)
              setActiveLintSampleId(null)
            }}
            onClear={() => {
              setLintText("")
              setActiveLintSampleId(null)
            }}
            footer={(
              <div className="flex flex-wrap gap-1.5 pt-1">
                {SKILL_LINT_EXAMPLES.map((s) => <Button key={s.id} type="button" variant="outline" size="sm" aria-pressed={activeLintSampleId === s.id} data-selected={activeLintSampleId === s.id ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => { setLintText(s.content); setActiveLintSampleId(s.id) }}>{s.label}</Button>)}
              </div>
            )}
          />
          <ToolAuditScoreCard
            score={lintReport.score}
            grade={lintReport.grade}
            scoreLabel={m.tools_skill_audit_score_label()}
            progressLabel={m.tools_skill_audit_progress()}
            summary={lintReport.summary}
            metaText={m.tools_common_lines_approx_tokens({
              lines: String(lintReport.lineCount),
              tokens: String(lintReport.estimatedTokens),
            })}
            checks={lintReport.checks}
            emptyHint={m.tools_skill_audit_empty()}
            action={
              lintReport.canAutoFix ? (
                <Button
                  type="button"
                  size="sm"
                  className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`}
                  onClick={() => {
                    setLintText(autoFixSkillMd(lintText))
                    setActiveLintSampleId(null)
                    setFixedState("fixed")
                  }}
                  data-testid="skill-autofix-btn"
                >
                  <Shield className="size-3.5" aria-hidden="true" />
                  {m.tools_skill_fix_frontmatter()}
                </Button>
              ) : fixedState === "fixed" ? (
                <Badge variant="secondary" className="gap-1 font-mono text-xs">
                  <Check className="size-3" aria-hidden="true" />
                  {m.tools_common_auto_fixed()}
                </Badge>
              ) : null
            }
          />
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
