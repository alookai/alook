"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, Plus, RotateCcw, Shield, ShieldAlert, Terminal, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { DEFAULT_GUARDRAILS_CONFIG, DEFAULT_MODES, GUARDRAILS_BUILDER_URL, GUARDRAIL_PRESETS, HOOK_TEMPLATES, SETTINGS_SCOPES, SIMULATOR_SAMPLES, SUBAGENT_TEMPLATES, VALIDATION_SAMPLES, buildGuardrailsEmbedCode, buildSettingsJson, buildSubagentMarkdown, decodeGuardrailsConfigFromHash, encodeGuardrailsConfigToHash, evaluateGuardrailCommand, validateSettingsJson, type GuardrailBucket, type GuardrailsConfig, type SubagentConfig } from "@/lib/tools/claude-guardrails-builder"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_LINK_CLASS, TOOL_CARD_CLASS, TOOL_CHIP_CLASS, TOOL_SURFACE_CLASS, TOOL_TABS_LIST_CLASS, ToolAuditScoreCard, ToolOutputPanel, ToolPresetMenu, ToolShareButton, ToolTextInputCard, ToolWorkbenchSection, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildGuardrailsEmbedCode()
const MODES = [{ id: "permissions", label: "Permissions & Simulator" }, { id: "hooks", label: "Lifecycle Hooks" }, { id: "subagents", label: "Subagent Roles" }] as const
const HOOK_VIEWS = [{ id: "build", label: "Hook templates" }, { id: "validate", label: "Paste & validate JSON" }] as const
const BUCKET_META: ReadonlyArray<{ id: GuardrailBucket; label: string; placeholder: string; badge: "destructive" | "outline" | "secondary" }> = [
  { id: "deny", label: "deny (highest priority)", placeholder: "Read(.env*) or Bash(rm -rf:*)", badge: "destructive" },
  { id: "ask", label: "ask (prompt user)", placeholder: "Bash(git push:*) or WebFetch(domain:*)", badge: "outline" },
  { id: "allow", label: "allow (auto-approve)", placeholder: "Bash(npm test:*) or Read(*)", badge: "secondary" },
]

export function ClaudeGuardrailsWorkbench() {
  const urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"permissions" | "hooks" | "subagents">("permissions")
  const [hookView, setHookView] = useState<"build" | "validate">("build")
  const [userConfig, setUserConfig] = useState<GuardrailsConfig | null>(null)
  const [activePresetId, setActivePresetId] = useState<string | null>(GUARDRAIL_PRESETS[0].id)
  const [draftRules, setDraftRules] = useState<Record<GuardrailBucket, string>>({ deny: "", ask: "", allow: "" })
  const [simInput, setSimInput] = useState<string>(SIMULATOR_SAMPLES[0])
  const [rawJson, setRawJson] = useState<string>(VALIDATION_SAMPLES[0].content)
  const [activeSampleId, setActiveSampleId] = useState<string | null>(VALIDATION_SAMPLES[0].id)
  const [subagent, setSubagent] = useState<SubagentConfig>(SUBAGENT_TEMPLATES[0])

  const config = useMemo(() => userConfig ?? decodeGuardrailsConfigFromHash(urlHash) ?? DEFAULT_GUARDRAILS_CONFIG, [userConfig, urlHash])
  const scopeSpec = SETTINGS_SCOPES.find((s) => s.id === config.scope) ?? SETTINGS_SCOPES[0]
  const settingsJson = useMemo(() => buildSettingsJson(config), [config])
  const simResult = useMemo(() => evaluateGuardrailCommand(simInput, config), [simInput, config])
  const validation = useMemo(() => validateSettingsJson(rawJson), [rawJson])
  const subagentMd = useMemo(() => buildSubagentMarkdown(subagent), [subagent])

  const updateConfig = (fn: (prev: GuardrailsConfig) => GuardrailsConfig) => { setActivePresetId(null); setUserConfig((prev) => fn(prev ?? decodeGuardrailsConfigFromHash(urlHash) ?? DEFAULT_GUARDRAILS_CONFIG)) }
  const addRule = (bucket: GuardrailBucket) => {
    const val = draftRules[bucket].trim()
    if (!val) return
    updateConfig((p) => (p[bucket].includes(val) ? p : { ...p, [bucket]: [...p[bucket], val] }))
    setDraftRules((d) => ({ ...d, [bucket]: "" }))
  }
  const shareButton = <ToolShareButton fallbackUrl={GUARDRAILS_BUILDER_URL} getHash={() => encodeGuardrailsConfigToHash(config)} testId="guardrails-share-btn" />
  const bridge = (<><span>Local hooks guard one machine at a time. Share Claude Code, Codex, and OpenCode in invited Alook rooms with local privacy filters and human approval cards — free unlimited human members.</span><Link href="/" className={TOOL_BRIDGE_LINK_CLASS}>Explore Alook<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></>)
  const embed = { label: "Embed this free guardrails builder (<iframe>)", snippet: EMBED_SNIPPET, testId: "guardrails-embed-snippet" }

  const settingsOutput = (
    <ToolOutputPanel
      tabs={SETTINGS_SCOPES.map((s) => ({ id: s.id, label: s.label }))} activeTab={config.scope} onTabChange={(v) => updateConfig((p) => ({ ...p, scope: v as GuardrailsConfig["scope"] }))}
      tabsAriaLabel="settings.json scope path" pathLabel={scopeSpec.path} pathTestId="guardrails-output-path"
      metaText={`${pluralize(config.deny.length + config.ask.length + config.allow.length, "rule")} · ${pluralize(config.hookIds.length, "hook")}`}
      previewTestId="guardrails-output-preview" content={settingsJson} filename={scopeSpec.path.split("/").pop() ?? "settings.json"} mimeType="application/json;charset=utf-8"
      extraAction={shareButton} bridge={bridge} embed={embed}
    />
  )

  return (
    <ToolWorkbenchSection ariaLabel="Claude Code guardrails and hooks builder workbench" mode={mode} onModeChange={(v) => { if (v === "permissions" || v === "hooks" || v === "subagents") setMode(v) }} modeAriaLabel="Guardrails builder tabs" modes={MODES}>
      {mode === "permissions" ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <Card className={`${TOOL_CARD_CLASS} min-w-0 gap-4 p-4 sm:p-5 lg:col-span-6`}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <ToolPresetMenu triggerLabel="Guardrail presets" menuLabel={`Starter presets (${GUARDRAIL_PRESETS.length})`} triggerTestId="guardrails-presets-trigger" items={GUARDRAIL_PRESETS.map((p) => ({ id: p.id, label: p.label, description: p.description, selected: activePresetId === p.id }))} onSelect={(id) => { const p = GUARDRAIL_PRESETS.find((x) => x.id === id); if (p) { setUserConfig(p.config); setActivePresetId(p.id) } }} />
                <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2.5 text-xs text-muted-foreground`} onClick={() => { setUserConfig(DEFAULT_GUARDRAILS_CONFIG); setActivePresetId(GUARDRAIL_PRESETS[0].id) }}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button>
              </div>
              {activePresetId ? <Badge variant="secondary" className="max-w-full truncate font-mono text-xs" data-testid="active-guardrail-preset">{GUARDRAIL_PRESETS.find((p) => p.id === activePresetId)?.label}</Badge> : null}
            </div>

            <div className={`${TOOL_SURFACE_CLASS} flex flex-col gap-3 rounded-xl p-3.5`} data-testid="command-simulator-box">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="guardrail-sim-input" className="inline-flex items-center gap-1.5 font-heading text-sm font-semibold"><Terminal className="size-4 text-primary" aria-hidden="true" />Live command simulator (deny &gt; ask &gt; allow)</Label>
                <Badge variant={simResult.decision === "deny" ? "destructive" : simResult.decision === "ask" ? "outline" : "secondary"} className="font-mono text-xs" data-testid="sim-decision-badge">{simResult.label}</Badge>
              </div>
              <Input id="guardrail-sim-input" value={simInput} onChange={(e) => setSimInput(e.target.value)} placeholder="Type bash or tool call, e.g. git push --force origin main" className="h-9.5 font-mono text-xs" />
              <div className="flex flex-wrap gap-1.5">{SIMULATOR_SAMPLES.map((cmd) => <Button key={cmd} type="button" variant="outline" size="sm" className="h-auto min-h-8 rounded-lg px-2.5 py-1 font-mono text-xs" onClick={() => setSimInput(cmd)}>{cmd}</Button>)}</div>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/60 px-3 py-2 text-xs" data-testid="sim-result-detail">
                <span className="inline-flex items-center gap-1.5 text-foreground">{simResult.decision === "deny" ? <ShieldAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" /> : <Shield className="size-3.5 shrink-0 text-primary" aria-hidden="true" />}{simResult.reason}</span>
                {simResult.matchedRule ? <Badge variant="secondary" className="font-mono text-xs" data-testid="sim-matched-rule">{simResult.matchedRule}</Badge> : null}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <span className="font-heading text-sm font-semibold" id="default-mode-label">1. permissions.defaultMode</span>
              <div className="flex flex-wrap gap-2" role="group" aria-labelledby="default-mode-label">
                {DEFAULT_MODES.map((m) => <Button key={m.id} type="button" variant="outline" aria-pressed={config.defaultMode === m.id} data-selected={config.defaultMode === m.id ? "true" : undefined} className={`${TOOL_CHIP_CLASS} font-mono`} onClick={() => updateConfig((p) => ({ ...p, defaultMode: m.id }))}>{config.defaultMode === m.id ? <Check className="size-3.5" aria-hidden="true" /> : null}{m.label}</Button>)}
              </div>
              <p className="m-0 text-xs text-muted-foreground">{DEFAULT_MODES.find((m) => m.id === config.defaultMode)?.hint}</p>
            </div>

            <div className="flex flex-col gap-3">
              <span className="font-heading text-sm font-semibold">2. Permission rules</span>
              {BUCKET_META.map((b) => (
                <div key={b.id} className={`${TOOL_SURFACE_CLASS} flex flex-col gap-2 rounded-xl p-3`}>
                  <div className="flex items-center justify-between gap-2"><Label htmlFor={`rule-add-${b.id}`} className="font-mono text-xs font-semibold">{b.label}</Label><Badge variant={b.badge} className="font-mono text-xs">{config[b.id].length}</Badge></div>
                  <div className="flex flex-wrap gap-1.5">
                    {config[b.id].map((rule) => (
                      <span key={rule} className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 font-mono text-xs">
                        <span className="break-all">{rule}</span>
                        <IconButton type="button" variant="ghost" size="icon-xs" tooltip={`Remove ${rule} from ${b.id}`} onClick={() => updateConfig((p) => ({ ...p, [b.id]: p[b.id].filter((r) => r !== rule) }))} className="size-5 text-muted-foreground hover:text-foreground"><X className="size-3" aria-hidden="true" /></IconButton>
                      </span>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <Input id={`rule-add-${b.id}`} value={draftRules[b.id]} onChange={(e) => setDraftRules((d) => ({ ...d, [b.id]: e.target.value }))} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addRule(b.id) } }} placeholder={b.placeholder} className="h-8.5 flex-1 font-mono text-xs" />
                    <Button type="button" variant="outline" size="sm" className="min-h-8.5 px-2.5 text-xs" onClick={() => addRule(b.id)}><Plus className="size-3.5" aria-hidden="true" />Add</Button>
                  </div>
                </div>
              ))}
            </div>
          </Card>
          <div className="min-w-0 lg:col-span-6">{settingsOutput}</div>
        </div>
      ) : mode === "hooks" ? (
        <div className="flex flex-col gap-4">
          <Tabs value={hookView} onValueChange={(v) => { if (v === "build" || v === "validate") setHookView(v) }}>
            <TabsList aria-label="Hooks mode" className={TOOL_TABS_LIST_CLASS}>{HOOK_VIEWS.map((v) => <TabsTrigger key={v.id} value={v.id}>{v.label}</TabsTrigger>)}</TabsList>
          </Tabs>
          {hookView === "build" ? (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              <Card className={`${TOOL_CARD_CLASS} min-w-0 gap-3 p-4 sm:p-5 lg:col-span-6`}>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                  <span className="font-heading text-sm font-semibold">Toggle Claude Code lifecycle hooks</span>
                  <span className="font-mono text-xs text-muted-foreground">{scopeSpec.note}</span>
                </div>
                <div className="flex flex-col gap-2.5">
                  {HOOK_TEMPLATES.map((tpl) => (
                    <label key={tpl.id} htmlFor={`hook-${tpl.id}`} className={`${TOOL_SURFACE_CLASS} flex cursor-pointer items-start gap-3 rounded-xl p-3 hover:bg-muted/50`}>
                      <Checkbox id={`hook-${tpl.id}`} checked={config.hookIds.includes(tpl.id)} className="mt-0.5" onCheckedChange={(v) => updateConfig((p) => ({ ...p, hookIds: v ? [...p.hookIds, tpl.id] : p.hookIds.filter((x) => x !== tpl.id) }))} />
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2"><span className="text-sm font-semibold text-foreground">{tpl.label}</span><Badge variant="outline" className="font-mono text-xs">{tpl.event}</Badge>{tpl.matcher ? <Badge variant="secondary" className="font-mono text-xs">matcher: {tpl.matcher}</Badge> : null}</div>
                        <span className="text-xs leading-snug text-muted-foreground">{tpl.description}</span>
                      </div>
                    </label>
                  ))}
                </div>
              </Card>
              <div className="min-w-0 lg:col-span-6">{settingsOutput}</div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              <div className="min-w-0 lg:col-span-6">
                <ToolTextInputCard
                  presetTriggerLabel="Load JSON example" presetMenuLabel={`Validation examples (${VALIDATION_SAMPLES.length})`} presetTriggerTestId="guardrails-validate-examples"
                  presetItems={VALIDATION_SAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.description, selected: activeSampleId === s.id }))}
                  onSelectPreset={(id) => { const s = VALIDATION_SAMPLES.find((x) => x.id === id); if (s) { setRawJson(s.content); setActiveSampleId(s.id) } }}
                  extraToolbar={<Button type="button" variant="outline" size="sm" className={`${TOOL_ACTION_BTN} px-3 text-xs`} onClick={() => { setRawJson(settingsJson); setActiveSampleId(null) }}>Use current builder JSON</Button>}
                  accept=".json,application/json,text/plain" uploadAriaLabel="Upload settings.json file" uploadLabel="Upload .json"
                  inputId="guardrails-validate-input" inputLabel="Paste an existing .claude/settings.json to validate" placeholder='{"permissions": { ... }, "hooks": { ... }}'
                  value={rawJson} onChange={(next) => { setRawJson(next); setActiveSampleId(null) }} onClear={() => { setRawJson(""); setActiveSampleId(null) }}
                  footer={<p className="m-0 text-xs text-muted-foreground">Checks JSON syntax, hook lifecycle names, missing matchers, and shadowed allow rules 100% locally.</p>}
                />
              </div>
              <div className="min-w-0 lg:col-span-6">
                <ToolAuditScoreCard score={validation.score} grade={validation.grade} scoreLabel="/ 100 guardrail score" progressLabel="settings.json guardrail score" summary={validation.summary} metaText={pluralize(validation.lineCount, "line")} checks={validation.checks} emptyHint="Paste a Claude Code settings.json file on the left to inspect syntax, hook event names, matchers, and rule precedence." />
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <Card className={`${TOOL_CARD_CLASS} min-w-0 gap-4 p-4 sm:p-5 lg:col-span-6`}>
            <div className="flex flex-col gap-2 border-b border-border pb-3.5">
              <span className="font-heading text-sm font-semibold">Select a role template (.claude/agents/*.md)</span>
              <div className="flex flex-wrap gap-2">
                {SUBAGENT_TEMPLATES.map((tpl) => <Button key={tpl.id} type="button" variant="outline" aria-pressed={subagent.id === tpl.id} data-selected={subagent.id === tpl.id ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => setSubagent(tpl)}>{subagent.id === tpl.id ? <Check className="size-3.5" aria-hidden="true" /> : null}{tpl.name}</Button>)}
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5"><Label htmlFor="subagent-name">name (kebab-case)</Label><Input id="subagent-name" value={subagent.name} onChange={(e) => setSubagent((p) => ({ ...p, name: e.target.value }))} className="h-9.5 font-mono text-xs" /></div>
              <div className="flex flex-col gap-1.5">
                <Label>model</Label>
                <div className="flex flex-wrap gap-1.5">{(["sonnet", "haiku", "opus"] as const).map((m) => <Button key={m} type="button" variant="outline" aria-pressed={subagent.model === m} data-selected={subagent.model === m ? "true" : undefined} className={`${TOOL_CHIP_CLASS} font-mono`} onClick={() => setSubagent((p) => ({ ...p, model: m }))}>{m}</Button>)}</div>
              </div>
            </div>
            <div className="flex flex-col gap-1.5"><Label htmlFor="subagent-desc">description</Label><Input id="subagent-desc" value={subagent.description} onChange={(e) => setSubagent((p) => ({ ...p, description: e.target.value }))} className="h-9.5 text-sm" /></div>
            <div className="flex flex-col gap-1.5"><Label htmlFor="subagent-tools">tools (comma-separated allow-list)</Label><Input id="subagent-tools" value={subagent.tools} onChange={(e) => setSubagent((p) => ({ ...p, tools: e.target.value }))} className="h-9.5 font-mono text-xs" /></div>
            <div className="flex flex-col gap-1.5"><Label htmlFor="subagent-body">Role instructions (one bullet per line)</Label><Textarea id="subagent-body" value={subagent.instructions} onChange={(e) => setSubagent((p) => ({ ...p, instructions: e.target.value }))} className="min-h-28 text-sm" /></div>
          </Card>
          <div className="min-w-0 lg:col-span-6">
            <ToolOutputPanel tabs={[{ id: "agent-md", label: ".claude/agents/*.md" }]} activeTab="agent-md" onTabChange={() => {}} tabsAriaLabel="Subagent Markdown output" pathLabel={`.claude/agents/${subagent.name.trim() || "custom-agent"}.md`} pathTestId="subagent-output-path" metaText={`${pluralize(subagentMd.split("\n").length, "line")} · ${subagent.model}`} previewTestId="subagent-output-preview" content={subagentMd} filename={`${subagent.name.trim() || "custom-agent"}.md`} extraAction={shareButton} bridge={bridge} embed={embed} />
          </div>
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
