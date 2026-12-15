"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, Link2, RotateCcw } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { AUDIT_SAMPLES, auditAgentsMd } from "@/lib/tools/agents-md-auditor"
import { AGENTS_MD_TOOL_URL, CODING_AGENTS, COLLABORATION_MODES, DEFAULT_GENERATOR_CONFIG, ENGINEERING_GUARDRAILS, OUTPUT_FORMATS, STARTER_PRESETS, TECH_STACKS, buildAgentsMdEmbedCode, decodeConfigFromHash, encodeConfigToHash, generateAgentsMd, getTechStackSpec, type CodingAgentId, type CollaborationMode, type GeneratedArtifactId, type GeneratorConfig, type GuardrailId, type OutputFormat, type TechStackId } from "@/lib/tools/agents-md-generator"
import { TOOL_CARD_CLASS, TOOL_CHIP_CLASS, TOOL_SURFACE_CLASS, ToolAuditScoreCard, ToolOutputPanel, ToolPresetMenu, ToolTextInputCard, ToolWorkbenchSection, useEmbedMode, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildAgentsMdEmbedCode()
const MODES = [{ id: "generate", label: "Generate" }, { id: "audit", label: "Audit Existing" }] as const

export function AgentsMdGeneratorWorkbench() {
  const isEmbed = useEmbedMode()
  const urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"generate" | "audit">("generate")
  const [userConfig, setUserConfig] = useState<GeneratorConfig | null>(null)
  const [activePresetId, setActivePresetId] = useState<string | null>(null)
  const [activeFileId, setActiveFileId] = useState<GeneratedArtifactId>("agents-md")
  const [sharedCopied, setSharedCopied] = useTransientState<"share">(2000)
  const [auditSource, setAuditSource] = useState<string>(AUDIT_SAMPLES[0].content)
  const [activeSampleId, setActiveSampleId] = useState<string | null>(AUDIT_SAMPLES[0].id)

  const config = useMemo(() => userConfig ?? decodeConfigFromHash(urlHash) ?? DEFAULT_GENERATOR_CONFIG, [userConfig, urlHash])
  const generated = useMemo(() => generateAgentsMd(config), [config])
  const auditReport = useMemo(() => auditAgentsMd(auditSource), [auditSource])
  const activeFile = generated.files.find((f) => f.id === activeFileId) ?? generated.files[0]
  const activePreset = STARTER_PRESETS.find((preset) => preset.id === activePresetId) ?? null
  const stackSpec = getTechStackSpec(config.stack)
  const updateConfig = (fn: (prev: GeneratorConfig) => GeneratorConfig) =>
    setUserConfig((prev) => fn(prev ?? decodeConfigFromHash(urlHash) ?? DEFAULT_GENERATOR_CONFIG))

  function handleStackChange(nextStackId: TechStackId) {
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

  async function handleShareLink() {
    const hash = encodeConfigToHash(config)
    const url = typeof window !== "undefined" ? `${window.location.origin}${window.location.pathname}${hash}` : `${AGENTS_MD_TOOL_URL}${hash}`
    if (typeof window !== "undefined") window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hash}`)
    try { await copyTextToClipboard(url); setSharedCopied("share") } catch { /* ignore clipboard denial */ }
  }

  const commandFields: readonly [string, string, keyof Pick<GeneratorConfig, "projectName" | "buildCommand" | "testCommand" | "lintCommand">, string][] = [
    ["agents-md-project-name", "Project name", "projectName", stackSpec.defaultProjectName],
    ["agents-md-build-command", "Build command", "buildCommand", stackSpec.defaultBuildCommand],
    ["agents-md-test-command", "Test command", "testCommand", stackSpec.defaultTestCommand],
    ["agents-md-lint-command", "Lint & typecheck command", "lintCommand", stackSpec.defaultLintCommand],
  ]

  return (
    <ToolWorkbenchSection ariaLabel="AGENTS.md and CLAUDE.md interactive tool" mode={mode} onModeChange={(v) => { if (v === "generate" || v === "audit") setMode(v) }} modeAriaLabel="Tool mode" modes={MODES}>
      {mode === "audit" ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)]">
          <ToolTextInputCard
            presetTriggerLabel="Load example" presetMenuLabel={`Audit examples (${AUDIT_SAMPLES.length})`} presetTriggerTestId="audit-examples-trigger"
            presetItems={AUDIT_SAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.summary, selected: activeSampleId === s.id }))}
            onSelectPreset={(id) => { const s = AUDIT_SAMPLES.find((x) => x.id === id); if (s) { setAuditSource(s.content); setActiveSampleId(s.id) } }}
            accept=".md,.mdc,.txt,text/markdown,text/plain" uploadAriaLabel="Upload AGENTS.md or CLAUDE.md file" uploadLabel="Upload .md"
            inputId="agents-md-audit-input" inputLabel="Paste or drop your AGENTS.md / CLAUDE.md"
            placeholder={"# AGENTS.md\nPaste an existing instruction file or drop a .md file here..."}
            textareaClassName="min-h-80 font-mono text-sm leading-relaxed sm:min-h-105"
            value={auditSource} onChange={(next) => { setAuditSource(next); setActiveSampleId(null) }} onClear={() => { setAuditSource(""); setActiveSampleId(null) }}
            footer={<p className="m-0 text-xs text-muted-foreground">Audited locally in your browser (up to 512 KiB) — nothing leaves your machine.</p>}
          />
          <div>
            <ToolAuditScoreCard score={auditReport.score} grade={auditReport.grade} scoreLabel="/ 100 readiness score" progressLabel="AGENTS.md readiness score" summary={auditReport.summary} metaText={`${auditReport.lineCount} lines · ~${auditReport.estimatedTokens} tokens`} checks={auditReport.checks} emptyHint="Paste an existing file on the left or choose one from Load example to inspect secret, shell, package-manager, and token-budget checks." />
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.06fr)]">
          <Card className={`${TOOL_CARD_CLASS} gap-5 p-4 sm:p-5`}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <ToolPresetMenu
                  triggerLabel="Templates & examples" menuLabel={`Starter templates (${STARTER_PRESETS.length})`} triggerTestId="generator-templates-trigger"
                  items={STARTER_PRESETS.map((p) => ({ id: p.id, label: p.label, description: p.description, selected: activePresetId === p.id }))}
                  onSelect={(id) => { const p = STARTER_PRESETS.find((x) => x.id === id); if (p) { setUserConfig(p.config); setActivePresetId(p.id) } }}
                />
                <Button type="button" variant="ghost" size="sm" className="min-h-11 px-2.5 text-xs text-muted-foreground sm:min-h-8" onClick={handleReset}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button>
              </div>
              {activePreset ? <Badge variant="secondary" className="max-w-full truncate font-mono text-xs" data-testid="active-template-badge">{activePreset.label}</Badge> : null}
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="output-format-label">1. Output format</span>
              <Tabs value={config.format} onValueChange={(v) => { if (v === "agents-md" || v === "claude-md" || v === "multi-tool") updateConfig((p) => ({ ...p, format: v as OutputFormat })) }}>
                <TabsList aria-labelledby="output-format-label" className="w-full">{OUTPUT_FORMATS.map((o) => <TabsTrigger key={o.id} value={o.id} className="flex-auto">{o.label}</TabsTrigger>)}</TabsList>
              </Tabs>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="tech-stack-label">2. Tech stack preset</span>
              <div className="flex flex-wrap gap-2" role="group" aria-labelledby="tech-stack-label">
                {TECH_STACKS.map((s) => { const sel = config.stack === s.id; return <Button key={s.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => handleStackChange(s.id)}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{s.label}</Button> })}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold">3. Project &amp; primary commands</span>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {commandFields.map(([id, label, field, placeholder]) => (
                  <div key={id} className="flex flex-col gap-1.5"><Label htmlFor={id}>{label}</Label><Input id={id} value={config[field]} onChange={(e) => updateConfig((p) => ({ ...p, [field]: e.target.value }))} placeholder={placeholder} className="h-9.5 font-mono text-sm" /></div>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold">4. Landmines &amp; do-not-touch</span>
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-col gap-1.5"><Label htmlFor="agents-md-do-not-touch">Do-not-touch / generated paths</Label><Input id="agents-md-do-not-touch" value={config.doNotTouch} onChange={(e) => updateConfig((p) => ({ ...p, doNotTouch: e.target.value }))} placeholder="migrations/, src/generated/, dist/" className="h-9.5 font-mono text-sm" /></div>
                <div className="flex flex-col gap-1.5"><Label htmlFor="agents-md-gotchas">Repo gotchas &amp; past agent mistakes (optional)</Label><Textarea id="agents-md-gotchas" value={config.gotchas} onChange={(e) => updateConfig((p) => ({ ...p, gotchas: e.target.value }))} placeholder="One per line — e.g. Never use raw SQL strings; run scoped workspace tests first." className="min-h-18 text-sm" /></div>
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="active-agents-label">5. Active coding agents</span>
              <div className="flex flex-wrap gap-2" role="group" aria-labelledby="active-agents-label">
                {CODING_AGENTS.map((a) => { const sel = config.agents.includes(a.id); return <Button key={a.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => updateConfig((p) => ({ ...p, agents: p.agents.includes(a.id) ? p.agents.filter((x) => x !== a.id) : [...p.agents, a.id] as CodingAgentId[] }))}>{sel ? <Check className="size-3.5" aria-hidden="true" /> : null}{a.label}</Button> })}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="collab-mode-label">6. Collaboration mode</span>
              <RadioGroup aria-labelledby="collab-mode-label" value={config.collaboration} onValueChange={(v) => { if (v === "solo" || v === "multi-agent-review" || v === "shared-team-rooms") updateConfig((p) => ({ ...p, collaboration: v as CollaborationMode })) }}>
                {COLLABORATION_MODES.map((m) => (
                  <label key={m.id} htmlFor={`collab-mode-${m.id}`} data-selected={config.collaboration === m.id ? "true" : undefined} className={`${TOOL_SURFACE_CLASS} flex cursor-pointer items-start gap-2.5 rounded-xl px-3 py-2.5 transition-colors data-[selected=true]:border-primary/50 data-[selected=true]:bg-primary/10`}>
                    <RadioGroupItem id={`collab-mode-${m.id}`} value={m.id} className="mt-0.5" />
                    <span className="flex min-w-0 flex-col gap-0.5"><span className="text-sm font-semibold leading-snug">{m.label}</span><span className="text-xs leading-normal text-muted-foreground">{m.summary}</span></span>
                  </label>
                ))}
              </RadioGroup>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold">7. Engineering guardrails</span>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {ENGINEERING_GUARDRAILS.map((g) => (
                  <label key={g.id} htmlFor={`guardrail-${g.id}`} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm leading-snug transition-colors hover:bg-muted sm:min-h-9">
                    <Checkbox id={`guardrail-${g.id}`} checked={config.guardrails.includes(g.id)} onCheckedChange={(n) => updateConfig((p) => ({ ...p, guardrails: n ? (p.guardrails.includes(g.id) ? p.guardrails : [...p.guardrails, g.id]) : p.guardrails.filter((x) => x !== g.id) as GuardrailId[] }))} />
                    <span>{g.label}</span>
                  </label>
                ))}
              </div>
            </div>
          </Card>

          <div>
            <ToolOutputPanel
              tabs={generated.files.map((f) => ({ id: f.id, label: f.tabLabel }))} activeTab={activeFile.id} onTabChange={(v) => setActiveFileId(v as GeneratedArtifactId)} tabsAriaLabel="Generated output files"
              pathLabel={activeFile.repoPath} pathTestId="active-output-path" metaText={`${activeFile.lineCount} lines · ~${activeFile.estimatedTokens} tokens`}
              previewTestId="agents-md-preview" content={activeFile.content} filename={activeFile.filename}
              extraAction={!isEmbed ? <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={() => void handleShareLink()}>{sharedCopied === "share" ? <><Check className="size-3.5" aria-hidden="true" />Link copied</> : <><Link2 className="size-3.5" aria-hidden="true" />Share link</>}</Button> : undefined}
              bridge={<><span>Want Claude Code, Codex &amp; teammates in one live room?</span><Link href="/download" className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap underline underline-offset-4 hover:opacity-75">Connect your local agents free on Alook<ArrowRight className="size-3.5" aria-hidden="true" /></Link></>}
              embed={{ label: "Embed this free generator (<iframe>)", snippet: EMBED_SNIPPET, testId: "agents-md-embed-snippet" }}
            />
          </div>
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
