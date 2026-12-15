"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, RotateCcw, Shield } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useTransientState } from "@/hooks/use-transient-state"
import { DEFAULT_SKILL_CONFIG, KEBAB_NAME_RE, SKILL_DESC_MAX_CHARS, SKILL_LINT_EXAMPLES, SKILL_TEMPLATES, XML_TAG_RE, autoFixSkillMd, buildSkillGeneratorEmbedCode, generateSkillArtifacts, lintSkillMd, type SkillBuilderConfig, type SkillOutputTabId } from "@/lib/tools/skill-md-generator"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_CARD_CLASS, ToolAuditScoreCard, ToolOutputPanel, ToolPresetMenu, ToolTextInputCard, ToolWorkbenchSection } from "./tool-page-shell"

const EMBED_SNIPPET = buildSkillGeneratorEmbedCode()
const MODES = [{ id: "generate", label: "Generate Skill" }, { id: "lint", label: "Validate & Lint" }] as const
const OUTPUT_TABS = [{ id: "skill-md", label: "SKILL.md" }, { id: "tree", label: "Directory tree" }, { id: "setup-cli", label: "Setup CLI script" }] as const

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
  const lintReport = useMemo(() => lintSkillMd(lintText), [lintText])
  const nameValid = KEBAB_NAME_RE.test(config.name.trim()) && config.name.trim().length <= 64
  const descHasXml = XML_TAG_RE.test(config.description)

  return (
    <ToolWorkbenchSection ariaLabel="SKILL.md generator and linter workbench" mode={mode} onModeChange={(v) => { if (v === "generate" || v === "lint") setMode(v) }} modeAriaLabel="SKILL.md tool mode" modes={MODES}>
      {mode === "generate" ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)]">
          <Card className={`${TOOL_CARD_CLASS} gap-4 p-4 sm:p-5`}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <ToolPresetMenu
                  triggerLabel="Templates & examples" menuLabel={`Starter skills (${SKILL_TEMPLATES.length})`} triggerTestId="skill-templates-trigger"
                  items={SKILL_TEMPLATES.map((t) => ({ id: t.id, label: t.label, description: t.description, selected: activeTemplateId === t.id }))}
                  onSelect={(id) => { const t = SKILL_TEMPLATES.find((x) => x.id === id); if (t) { setConfig(t.config); setActiveTemplateId(t.id) } }}
                />
                <Button type="button" variant="ghost" size="sm" className="min-h-11 px-2.5 text-xs text-muted-foreground sm:min-h-8" onClick={() => { setConfig(DEFAULT_SKILL_CONFIG); setActiveTemplateId(SKILL_TEMPLATES[0].id) }}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button>
              </div>
              {activeTemplateId ? <Badge variant="secondary" className="font-mono text-xs" data-testid="active-skill-template">{SKILL_TEMPLATES.find((t) => t.id === activeTemplateId)?.label}</Badge> : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="skill-name-input">1. Skill name (kebab-case)</Label>
                <Badge variant={nameValid ? "secondary" : "destructive"} className="font-mono text-xs" data-testid="skill-name-status">{nameValid ? "Valid kebab-case" : "Use lowercase-kebab"}</Badge>
              </div>
              <Input id="skill-name-input" value={config.name} onChange={(e) => { setConfig((p) => ({ ...p, name: e.target.value })); setActiveTemplateId(null) }} placeholder="code-review-gate" className="h-9.5 font-mono text-sm" />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="skill-desc-input">2. Frontmatter description</Label>
                <span className={`font-mono text-xs tabular-nums ${config.description.length > SKILL_DESC_MAX_CHARS || descHasXml ? "text-destructive" : "text-muted-foreground"}`} data-testid="skill-desc-counter">{descHasXml ? "XML tags stripped · " : ""}{config.description.length} / {SKILL_DESC_MAX_CHARS}</span>
              </div>
              <Textarea id="skill-desc-input" value={config.description} onChange={(e) => { setConfig((p) => ({ ...p, description: e.target.value })); setActiveTemplateId(null) }} className="min-h-20 text-sm" />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5"><Label htmlFor="skill-when-trigger">3. When to trigger</Label><Textarea id="skill-when-trigger" value={config.whenToTrigger} onChange={(e) => { setConfig((p) => ({ ...p, whenToTrigger: e.target.value })); setActiveTemplateId(null) }} className="min-h-24 text-sm" /></div>
              <div className="flex flex-col gap-1.5"><Label htmlFor="skill-when-not">4. When NOT to trigger</Label><Textarea id="skill-when-not" value={config.whenNotToTrigger} onChange={(e) => { setConfig((p) => ({ ...p, whenNotToTrigger: e.target.value })); setActiveTemplateId(null) }} className="min-h-24 text-sm" /></div>
            </div>

            <div className="flex flex-col gap-1.5"><Label htmlFor="skill-workflow-steps">5. Workflow steps (one per line)</Label><Textarea id="skill-workflow-steps" value={config.workflowSteps} onChange={(e) => { setConfig((p) => ({ ...p, workflowSteps: e.target.value })); setActiveTemplateId(null) }} className="min-h-26 text-sm" /></div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold">6. Progressive-disclosure folders</span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label htmlFor="skill-inc-refs" className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-muted sm:min-h-9"><Checkbox id="skill-inc-refs" checked={config.includeReferences} onCheckedChange={(v) => setConfig((p) => ({ ...p, includeReferences: Boolean(v) }))} /><span>Include <code>references/</code></span></label>
                <label htmlFor="skill-inc-scripts" className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-muted sm:min-h-9"><Checkbox id="skill-inc-scripts" checked={config.includeScripts} onCheckedChange={(v) => setConfig((p) => ({ ...p, includeScripts: Boolean(v) }))} /><span>Include <code>scripts/</code></span></label>
              </div>
            </div>
          </Card>

          <div>
            <ToolOutputPanel
              tabs={OUTPUT_TABS} activeTab={outputTab} onTabChange={(v) => setOutputTab(v as SkillOutputTabId)} tabsAriaLabel="Generated skill artifacts"
              pathLabel={activeArtifact.repoPath} pathTestId="skill-output-path" metaText={pluralize(activeArtifact.content.split("\n").length, "line")}
              previewTestId="skill-output-preview" content={activeArtifact.content} filename={activeArtifact.filename} mimeType={activeArtifact.mime}
              bridge={<><span>Share skills across your teammates&apos; local agents in one workspace on Alook.</span><Link href="/download" className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap underline underline-offset-4 hover:opacity-75">Get started free<ArrowRight className="size-3.5" aria-hidden="true" /></Link></>}
              embed={{ label: "Embed this free SKILL.md builder (<iframe>)", snippet: EMBED_SNIPPET, testId: "skill-generator-embed-snippet" }}
            />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)]">
          <ToolTextInputCard
            presetTriggerLabel="Load example" presetMenuLabel={`Lint examples (${SKILL_LINT_EXAMPLES.length})`} presetTriggerTestId="skill-lint-examples-trigger"
            presetItems={SKILL_LINT_EXAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.summary, selected: activeLintSampleId === s.id }))}
            onSelectPreset={(id) => { const s = SKILL_LINT_EXAMPLES.find((x) => x.id === id); if (s) { setLintText(s.content); setActiveLintSampleId(s.id) } }}
            accept=".md,.txt,text/markdown,text/plain" uploadAriaLabel="Upload SKILL.md file" uploadLabel="Upload .md"
            inputId="skill-lint-input" inputLabel="Paste or drop an existing SKILL.md" placeholder={"---\nname: my-skill\ndescription: ...\n---"}
            value={lintText} onChange={(next) => { setLintText(next); setActiveLintSampleId(null) }} onClear={() => { setLintText(""); setActiveLintSampleId(null) }}
            footer={<p className="m-0 text-xs text-muted-foreground">Validated 100% locally in your browser (up to 512 KiB) — nothing leaves your machine.</p>}
          />
          <div>
            <ToolAuditScoreCard
              score={lintReport.score} grade={lintReport.grade} scoreLabel="/ 100 skill score" progressLabel="SKILL.md readiness score" summary={lintReport.summary}
              metaText={`${lintReport.lineCount} lines · ~${lintReport.estimatedTokens} tokens`} checks={lintReport.checks}
              emptyHint="Paste an existing SKILL.md on the left or pick an example from Load example to inspect frontmatter, XML tags, trigger boundaries, and token budget."
              action={
                lintReport.canAutoFix ? (
                  <Button type="button" size="sm" variant="outline" className="min-h-11 gap-1.5 px-2.5 text-xs sm:min-h-8" onClick={() => { setLintText(autoFixSkillMd(lintText)); setActiveLintSampleId(null); setFixedState("fixed") }} data-testid="skill-autofix-btn">
                    <Shield className="size-3.5 text-primary" aria-hidden="true" />Fix frontmatter &amp; XML tags
                  </Button>
                ) : fixedState === "fixed" ? (
                  <Badge variant="secondary" className="gap-1 font-mono text-xs"><Check className="size-3" aria-hidden="true" />Auto-fixed</Badge>
                ) : null
              }
            />
          </div>
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
