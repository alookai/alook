"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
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
const MODES = [{ id: "generate", label: "Generate Skill" }, { id: "lint", label: "Validate & Lint" }] as const
const OUTPUT_TABS = [{ id: "skill-md", label: "SKILL.md" }, { id: "tree", label: "Tree" }, { id: "setup-cli", label: "Install CLI" }] as const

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
  const advSummary = `${triggerCount} triggers · ${excludeCount} exclusions · ${stepCount} steps${folders ? ` · ${folders}` : ""}`

  return (
    <ToolWorkbenchSection ariaLabel="SKILL.md generator and linter workbench" mode={mode} onModeChange={(v) => { if (v === "generate" || v === "lint") setMode(v) }} modeAriaLabel="SKILL.md tool mode" modes={MODES}>
      {mode === "generate" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <ToolSteps>
              <ToolStep
                step={1} title="Pick a starter skill"
                action={activeTemplateId !== SKILL_TEMPLATES[0].id ? <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`} onClick={() => { setConfig(DEFAULT_SKILL_CONFIG); setActiveTemplateId(SKILL_TEMPLATES[0].id) }}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button> : null}
              >
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Starter skill templates" data-testid="skill-templates-trigger">
                  {SKILL_TEMPLATES.map((t) => {
                    const sel = activeTemplateId === t.id
                    return <Button key={t.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => { setConfig(t.config); setActiveTemplateId(t.id) }}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{t.label}</Button>
                  })}
                </div>
              </ToolStep>

              <ToolStep step={2} title="Name & describe your skill">
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="skill-name-input" className="text-xs">Skill name (kebab-case)</Label>
                    {!nameValid ? <Badge variant="destructive" className="font-mono text-xs" data-testid="skill-name-status">Use lowercase-kebab</Badge> : null}
                  </div>
                  <Input id="skill-name-input" value={config.name} onChange={(e) => { setConfig((p) => ({ ...p, name: e.target.value })); setActiveTemplateId(null) }} placeholder="code-review-gate" className="h-9 font-mono text-xs" />
                </div>
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="skill-desc-input" className="text-xs">Frontmatter description</Label>
                    <span className={`font-mono text-xs tabular-nums ${config.description.length > SKILL_DESC_MAX_CHARS || descHasXml ? "text-destructive" : "text-muted-foreground"}`} data-testid="skill-desc-counter">{`${descHasXml ? "XML tags stripped · " : ""}${config.description.length} / ${SKILL_DESC_MAX_CHARS}`}</span>
                  </div>
                  <Textarea id="skill-desc-input" value={config.description} onChange={(e) => { setConfig((p) => ({ ...p, description: e.target.value })); setActiveTemplateId(null) }} className="min-h-18 text-xs leading-relaxed" />
                </div>
              </ToolStep>
            </ToolSteps>

            <ToolAdvancedDisclosure label="Customize triggers, workflow & folders" summary={advSummary}>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1"><Label htmlFor="skill-when-trigger" className="text-xs">When to trigger</Label><Textarea id="skill-when-trigger" value={config.whenToTrigger} onChange={(e) => { setConfig((p) => ({ ...p, whenToTrigger: e.target.value })); setActiveTemplateId(null) }} className="min-h-20 text-xs" /></div>
                <div className="flex flex-col gap-1"><Label htmlFor="skill-when-not" className="text-xs">When NOT to trigger</Label><Textarea id="skill-when-not" value={config.whenNotToTrigger} onChange={(e) => { setConfig((p) => ({ ...p, whenNotToTrigger: e.target.value })); setActiveTemplateId(null) }} className="min-h-20 text-xs" /></div>
              </div>
              <div className="flex flex-col gap-1"><Label htmlFor="skill-workflow-steps" className="text-xs">Workflow steps (one per line)</Label><Textarea id="skill-workflow-steps" value={config.workflowSteps} onChange={(e) => { setConfig((p) => ({ ...p, workflowSteps: e.target.value })); setActiveTemplateId(null) }} className="min-h-22 text-xs" /></div>
              <div className="flex flex-wrap gap-4">
                <label htmlFor="skill-inc-refs" className="flex min-h-8 cursor-pointer items-center gap-2 text-xs"><Checkbox id="skill-inc-refs" checked={config.includeReferences} onCheckedChange={(v) => setConfig((p) => ({ ...p, includeReferences: Boolean(v) }))} /><span>Include <code>references/</code></span></label>
                <label htmlFor="skill-inc-scripts" className="flex min-h-8 cursor-pointer items-center gap-2 text-xs"><Checkbox id="skill-inc-scripts" checked={config.includeScripts} onCheckedChange={(v) => setConfig((p) => ({ ...p, includeScripts: Boolean(v) }))} /><span>Include <code>scripts/</code></span></label>
              </div>
            </ToolAdvancedDisclosure>
          </div>

          <ToolOutputPanel
            tabs={OUTPUT_TABS} activeTab={outputTab} onTabChange={(v) => setOutputTab(v as SkillOutputTabId)} tabsAriaLabel="Generated skill artifacts"
            pathLabel={activeArtifact.repoPath} pathTestId="skill-output-path" metaText={pluralize(activeArtifact.content.split("\n").length, "line")}
            extraBadge={<Badge variant="secondary" className="font-mono text-xs tabular-nums">Grade {liveLint.grade} · {liveLint.score}/100</Badge>}
            previewTestId="skill-output-preview" content={activeArtifact.content} filename={activeArtifact.filename} mimeType={activeArtifact.mime}
            copySuccessHook={{ message: "Copied. Want teammates' local agents to share this skill?" }}
            bridge={<><span>Share skills across your teammates&apos; local agents in one workspace on Alook.</span><Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>Get started free<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></>}
            embed={{ label: "Embed this free SKILL.md builder (<iframe>)", snippet: EMBED_SNIPPET, testId: "skill-generator-embed-snippet" }}
          />
        </div>
      ) : (
        <div className={TOOL_SPLIT_CLASS}>
          <ToolTextInputCard
            stepNumber={1} stepTitle="Paste or drop an existing SKILL.md"
            presetTriggerLabel="Load example" presetMenuLabel={`Lint examples (${SKILL_LINT_EXAMPLES.length})`} presetTriggerTestId="skill-lint-examples-trigger"
            presetItems={SKILL_LINT_EXAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.summary, selected: activeLintSampleId === s.id }))}
            onSelectPreset={(id) => { const s = SKILL_LINT_EXAMPLES.find((x) => x.id === id); if (s) { setLintText(s.content); setActiveLintSampleId(s.id) } }}
            accept=".md,.txt,text/markdown,text/plain" uploadAriaLabel="Upload SKILL.md file" uploadLabel="Upload .md"
            inputId="skill-lint-input" inputLabel="Frontmatter + instructions" placeholder={"---\nname: my-skill\ndescription: ...\n---"}
            value={lintText} onChange={(next) => { setLintText(next); setActiveLintSampleId(null) }} onClear={() => { setLintText(""); setActiveLintSampleId(null) }}
            footer={(
              <div className="flex flex-wrap gap-1.5 pt-1">
                {SKILL_LINT_EXAMPLES.map((s) => <Button key={s.id} type="button" variant="outline" size="sm" aria-pressed={activeLintSampleId === s.id} data-selected={activeLintSampleId === s.id ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => { setLintText(s.content); setActiveLintSampleId(s.id) }}>{s.label}</Button>)}
              </div>
            )}
          />
          <ToolAuditScoreCard
            score={lintReport.score} grade={lintReport.grade} scoreLabel="/ 100 skill score" progressLabel="SKILL.md readiness score" summary={lintReport.summary}
            metaText={`${lintReport.lineCount} lines · ~${lintReport.estimatedTokens} tokens`} checks={lintReport.checks}
            emptyHint="Paste an existing SKILL.md on the left or pick a sample below to inspect frontmatter, XML tags, trigger boundaries, and token budget."
            action={lintReport.canAutoFix ? <Button type="button" size="sm" className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`} onClick={() => { setLintText(autoFixSkillMd(lintText)); setActiveLintSampleId(null); setFixedState("fixed") }} data-testid="skill-autofix-btn"><Shield className="size-3.5" aria-hidden="true" />Fix frontmatter &amp; XML tags</Button> : fixedState === "fixed" ? <Badge variant="secondary" className="gap-1 font-mono text-xs"><Check className="size-3" aria-hidden="true" />Auto-fixed</Badge> : null}
          />
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
