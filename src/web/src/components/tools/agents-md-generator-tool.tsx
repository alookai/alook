"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, RotateCcw } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { AUDIT_SAMPLES, auditAgentsMd } from "@/lib/tools/agents-md-auditor"
import { AGENTS_MD_TOOL_URL, CODING_AGENTS, COLLABORATION_MODES, DEFAULT_GENERATOR_CONFIG, ENGINEERING_GUARDRAILS, STARTER_PRESETS, TECH_STACKS, buildAgentsMdEmbedCode, decodeConfigFromHash, encodeConfigToHash, generateAgentsMd, getTechStackSpec, type CodingAgentId, type CollaborationMode, type GeneratedArtifactId, type GeneratorConfig, type GuardrailId, type OutputFormat, type TechStackId } from "@/lib/tools/agents-md-generator"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, TOOL_SURFACE_CLASS, TOOL_TABS_LIST_CLASS, TOOL_TABS_SCROLL_CLASS, ToolAdvancedDisclosure, ToolAuditScoreCard, ToolOutputPanel, ToolPresetMenu, ToolShareButton, ToolStep, ToolSteps, ToolTextInputCard, ToolWorkbenchSection, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildAgentsMdEmbedCode()
const MODES = [{ id: "generate", label: "Generate" }, { id: "audit", label: "Audit Existing" }] as const
const FORMAT_TABS: readonly { id: OutputFormat; label: string }[] = [{ id: "agents-md", label: "AGENTS.md" }, { id: "claude-md", label: "CLAUDE.md" }, { id: "multi-tool", label: "Multi-tool" }]
const SHORT_STACK_LABELS: Record<TechStackId, string> = { "nextjs-ts": "Next.js / TS", "python-fastapi": "Python / FastAPI", "go-service": "Go", rust: "Rust", "fullstack-monorepo": "Monorepo" }
const SHORT_FILE_LABELS: Record<GeneratedArtifactId, string> = { "agents-md": "AGENTS.md", "claude-md": "CLAUDE.md", "cursor-mdc": "Cursor", copilot: "Copilot", "setup-cli": "CLI" }

export function AgentsMdGeneratorWorkbench() {
  const urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"generate" | "audit">("generate")
  const [userConfig, setUserConfig] = useState<GeneratorConfig | null>(null)
  const [activePresetId, setActivePresetId] = useState<string | null>(null)
  const [activeFileId, setActiveFileId] = useState<GeneratedArtifactId>("agents-md")
  const [auditSource, setAuditSource] = useState<string>(AUDIT_SAMPLES[0].content)
  const [activeSampleId, setActiveSampleId] = useState<string | null>(AUDIT_SAMPLES[0].id)

  const config = useMemo(() => userConfig ?? decodeConfigFromHash(urlHash) ?? DEFAULT_GENERATOR_CONFIG, [userConfig, urlHash])
  const generated = useMemo(() => generateAgentsMd(config), [config])
  const auditReport = useMemo(() => auditAgentsMd(auditSource), [auditSource])
  const activeFile = generated.files.find((f) => f.id === activeFileId) ?? generated.files[0]
  const stackSpec = getTechStackSpec(config.stack)
  const collabShort = config.collaboration === "solo" ? "Solo" : config.collaboration === "multi-agent-review" ? "Multi-agent" : "Shared rooms"
  const updateConfig = (fn: (prev: GeneratorConfig) => GeneratorConfig) =>
    setUserConfig((prev) => fn(prev ?? decodeConfigFromHash(urlHash) ?? DEFAULT_GENERATOR_CONFIG))

  function handleStackChange(nextStackId: TechStackId) {
    setActivePresetId(null)
    updateConfig((prev) => {
      const a = getTechStackSpec(prev.stack), b = getTechStackSpec(nextStackId)
      const pick = (v: string, oldDef: string, newDef: string) => (!v.trim() || v === oldDef ? newDef : v)
      return { ...prev, stack: nextStackId, projectName: pick(prev.projectName, a.defaultProjectName, b.defaultProjectName), buildCommand: pick(prev.buildCommand, a.defaultBuildCommand, b.defaultBuildCommand), testCommand: pick(prev.testCommand, a.defaultTestCommand, b.defaultTestCommand), lintCommand: pick(prev.lintCommand, a.defaultLintCommand, b.defaultLintCommand), doNotTouch: pick(prev.doNotTouch, a.defaultDoNotTouch, b.defaultDoNotTouch) }
    })
  }

  function handleReset() {
    setUserConfig(DEFAULT_GENERATOR_CONFIG); setActivePresetId(null); setActiveFileId("agents-md")
    if (typeof window !== "undefined" && window.location.hash.includes("cfg=")) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`)
  }

  return (
    <ToolWorkbenchSection ariaLabel="AGENTS.md and CLAUDE.md interactive tool" mode={mode} onModeChange={(v) => { if (v === "generate" || v === "audit") setMode(v) }} modeAriaLabel="Tool mode" modes={MODES}>
      {mode === "audit" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <ToolTextInputCard
            stepNumber={1} stepTitle="Paste or drop file"
            presetTriggerLabel="Load example" presetMenuLabel={`Audit examples (${AUDIT_SAMPLES.length})`} presetTriggerTestId="audit-examples-trigger"
            presetItems={AUDIT_SAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.summary, selected: activeSampleId === s.id }))}
            onSelectPreset={(id) => { const s = AUDIT_SAMPLES.find((x) => x.id === id); if (s) { setAuditSource(s.content); setActiveSampleId(s.id) } }}
            accept=".md,.mdc,.txt,text/markdown,text/plain" uploadAriaLabel="Upload AGENTS.md or CLAUDE.md file" uploadLabel="Upload .md"
            inputId="agents-md-audit-input" inputLabel="Paste or drop your AGENTS.md / CLAUDE.md"
            placeholder={"# AGENTS.md\nPaste an existing instruction file or drop a .md file here..."}
            value={auditSource} onChange={(next) => { setAuditSource(next); setActiveSampleId(null) }} onClear={() => { setAuditSource(""); setActiveSampleId(null) }}
            footer={<p className="m-0 text-xs text-muted-foreground">Audited locally in your browser (up to 512 KiB) — nothing leaves your machine.</p>}
          />
          <ToolAuditScoreCard score={auditReport.score} grade={auditReport.grade} scoreLabel="/ 100 readiness score" progressLabel="AGENTS.md readiness score" summary={auditReport.summary} metaText={`${auditReport.lineCount} lines · ~${auditReport.estimatedTokens} tokens`} checks={auditReport.checks} emptyHint="Paste an existing file on the left or choose one from Load example to inspect secret, shell, package-manager, and token-budget checks." />
        </div>
      ) : (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <ToolSteps>
              <ToolStep
                step={1} title="Pick your stack"
                action={(
                  <>
                    <ToolPresetMenu triggerLabel="More templates" menuLabel={`Starter templates (${STARTER_PRESETS.length})`} triggerTestId="generator-templates-trigger" items={STARTER_PRESETS.map((p) => ({ id: p.id, label: p.label, description: p.description, selected: activePresetId === p.id }))} onSelect={(id) => { const p = STARTER_PRESETS.find((x) => x.id === id); if (p) { setUserConfig(p.config); setActivePresetId(p.id) } }} />
                    <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`} onClick={handleReset}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button>
                  </>
                )}
              >
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Tech stack preset">
                  {TECH_STACKS.map((s) => { const sel = config.stack === s.id; return <Button key={s.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => handleStackChange(s.id)}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{SHORT_STACK_LABELS[s.id]}</Button> })}
                </div>
              </ToolStep>

              <ToolStep step={2} title="File target & basics">
                <Tabs value={config.format} onValueChange={(v) => { if (v === "agents-md" || v === "claude-md" || v === "multi-tool") updateConfig((p) => ({ ...p, format: v as OutputFormat })) }} className="max-w-full">
                  <div className={TOOL_TABS_SCROLL_CLASS}>
                    <TabsList aria-label="Output format" className={TOOL_TABS_LIST_CLASS}>{FORMAT_TABS.map((o) => <TabsTrigger key={o.id} value={o.id} className="shrink-0">{o.label}</TabsTrigger>)}</TabsList>
                  </div>
                </Tabs>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="flex flex-col gap-1"><Label htmlFor="agents-md-project-name" className="text-xs">Project name</Label><Input id="agents-md-project-name" value={config.projectName} onChange={(e) => updateConfig((p) => ({ ...p, projectName: e.target.value }))} placeholder={stackSpec.defaultProjectName} className="h-9 font-mono text-xs" /></div>
                  <div className="flex flex-col gap-1"><Label htmlFor="agents-md-test-command" className="text-xs">Test command</Label><Input id="agents-md-test-command" value={config.testCommand} onChange={(e) => updateConfig((p) => ({ ...p, testCommand: e.target.value }))} placeholder={stackSpec.defaultTestCommand} className="h-9 font-mono text-xs" /></div>
                </div>
              </ToolStep>
            </ToolSteps>

            <ToolAdvancedDisclosure label="Customize build, agents & guardrails" summary={`${config.agents.length} agents · ${collabShort} · ${config.guardrails.length} guardrails`}>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1"><Label htmlFor="agents-md-build-command" className="text-xs">Build command</Label><Input id="agents-md-build-command" value={config.buildCommand} onChange={(e) => updateConfig((p) => ({ ...p, buildCommand: e.target.value }))} placeholder={stackSpec.defaultBuildCommand} className="h-8.5 font-mono text-xs" /></div>
                <div className="flex flex-col gap-1"><Label htmlFor="agents-md-lint-command" className="text-xs">Lint &amp; typecheck</Label><Input id="agents-md-lint-command" value={config.lintCommand} onChange={(e) => updateConfig((p) => ({ ...p, lintCommand: e.target.value }))} placeholder={stackSpec.defaultLintCommand} className="h-8.5 font-mono text-xs" /></div>
              </div>
              <div className="flex flex-col gap-1"><Label htmlFor="agents-md-do-not-touch" className="text-xs">Do-not-touch / generated paths</Label><Input id="agents-md-do-not-touch" value={config.doNotTouch} onChange={(e) => updateConfig((p) => ({ ...p, doNotTouch: e.target.value }))} placeholder="migrations/, src/generated/, dist/" className="h-8.5 font-mono text-xs" /></div>
              <div className="flex flex-col gap-1"><Label htmlFor="agents-md-gotchas" className="text-xs">Repo gotchas (one per line)</Label><Textarea id="agents-md-gotchas" value={config.gotchas} onChange={(e) => updateConfig((p) => ({ ...p, gotchas: e.target.value }))} placeholder="Never use raw SQL strings; run scoped workspace tests first." className="min-h-16 text-xs" /></div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-foreground" id="active-agents-label">Active coding agents</span>
                <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="active-agents-label">
                  {CODING_AGENTS.map((a) => { const sel = config.agents.includes(a.id); return <Button key={a.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => updateConfig((p) => ({ ...p, agents: p.agents.includes(a.id) ? p.agents.filter((x) => x !== a.id) : [...p.agents, a.id] as CodingAgentId[] }))}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{a.label}</Button> })}
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-foreground" id="collab-mode-label">Collaboration mode</span>
                <RadioGroup aria-labelledby="collab-mode-label" value={config.collaboration} onValueChange={(v) => { if (v === "solo" || v === "multi-agent-review" || v === "shared-team-rooms") updateConfig((p) => ({ ...p, collaboration: v as CollaborationMode })) }}>
                  {COLLABORATION_MODES.map((m) => (
                    <label key={m.id} htmlFor={`collab-mode-${m.id}`} data-selected={config.collaboration === m.id ? "true" : undefined} className={`${TOOL_SURFACE_CLASS} flex cursor-pointer items-start gap-2 rounded-lg px-2.5 py-2 text-xs transition-colors data-[selected=true]:border-primary/50 data-[selected=true]:bg-primary/10`}>
                      <RadioGroupItem id={`collab-mode-${m.id}`} value={m.id} className="mt-0.5" />
                      <span className="min-w-0"><strong className="block font-semibold text-foreground">{m.label}</strong><span className="text-muted-foreground">{m.summary}</span></span>
                    </label>
                  ))}
                </RadioGroup>
              </div>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-foreground">Engineering guardrails</span>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {ENGINEERING_GUARDRAILS.map((g) => (
                    <label key={g.id} htmlFor={`guardrail-${g.id}`} className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-xs leading-snug transition-colors hover:bg-muted">
                      <Checkbox id={`guardrail-${g.id}`} checked={config.guardrails.includes(g.id)} onCheckedChange={(n) => updateConfig((p) => ({ ...p, guardrails: n ? (p.guardrails.includes(g.id) ? p.guardrails : [...p.guardrails, g.id]) : p.guardrails.filter((x) => x !== g.id) as GuardrailId[] }))} />
                      <span>{g.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </ToolAdvancedDisclosure>
          </div>

          <ToolOutputPanel
            tabs={generated.files.map((f) => ({ id: f.id, label: SHORT_FILE_LABELS[f.id] ?? f.tabLabel }))} activeTab={activeFile.id} onTabChange={(v) => setActiveFileId(v as GeneratedArtifactId)} tabsAriaLabel="Generated output files"
            pathLabel={activeFile.repoPath} pathTestId="active-output-path" metaText={`${activeFile.lineCount} lines · ~${activeFile.estimatedTokens} tokens`}
            previewTestId="agents-md-preview" content={activeFile.content} filename={activeFile.filename}
            extraAction={<ToolShareButton fallbackUrl={AGENTS_MD_TOOL_URL} getHash={() => encodeConfigToHash(config)} testId="agents-md-share-btn" />}
            bridge={<><span>Want Claude Code, Codex &amp; teammates in one live room?</span><Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>Connect your local agents free on Alook<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></>}
            embed={{ label: "Embed this free generator (<iframe>)", snippet: EMBED_SNIPPET, testId: "agents-md-embed-snippet" }}
          />
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
