"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { onEnterSubmit } from "@/lib/ime"
import { ArrowRight, Check, Plus, RotateCcw, Shield, ShieldAlert, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { DEFAULT_GUARDRAILS_CONFIG, DEFAULT_MODES, GUARDRAILS_BUILDER_URL, GUARDRAIL_PRESETS, HOOK_TEMPLATES, SETTINGS_SCOPES, SIMULATOR_SAMPLES, SUBAGENT_TEMPLATES, VALIDATION_SAMPLES, buildGuardrailsEmbedCode, buildSettingsJson, buildSubagentMarkdown, decodeGuardrailsConfigFromHash, encodeGuardrailsConfigToHash, evaluateGuardrailCommand, validateSettingsJson, type GuardrailBucket, type GuardrailDefaultMode, type GuardrailsConfig, type SubagentConfig } from "@/lib/tools/claude-guardrails-builder"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, TOOL_TABS_LIST_CLASS, TOOL_TABS_SCROLL_CLASS, ToolAdvancedDisclosure, ToolAuditScoreCard, ToolOutputPanel, ToolShareButton, ToolStep, ToolSteps, ToolTextInputCard, ToolWorkbenchSection, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildGuardrailsEmbedCode()
const MODES = [{ id: "permissions", label: "Permissions" }, { id: "hooks", label: "Hooks" }, { id: "subagents", label: "Subagents" }] as const
const HOOK_VIEWS = [{ id: "build", label: "Hook templates" }, { id: "validate", label: "Paste & validate JSON" }] as const
const SHORT_PRESET: Record<string, string> = { "standard-coding": "Standard Coding", "safe-team-review": "Read-Only Review", "strict-secrets-lock": "Strict Secrets", "ci-test-runner": "CI Runner" }
const BUCKET_HINT: Record<GuardrailBucket, string> = { deny: "Read(.env*) or Bash(rm -rf:*)", ask: "Bash(git push:*) or WebFetch(domain:*)", allow: "Bash(npm test:*) or Read(*)" }

export function ClaudeGuardrailsWorkbench() {
  const urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"permissions" | "hooks" | "subagents">("permissions")
  const [hookView, setHookView] = useState<"build" | "validate">("build")
  const [userConfig, setUserConfig] = useState<GuardrailsConfig | null>(null)
  const [activePresetId, setActivePresetId] = useState<string | null>(GUARDRAIL_PRESETS[0].id)
  const [activeBucket, setActiveBucket] = useState<GuardrailBucket>("deny")
  const [draftRule, setDraftRule] = useState("")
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
  const activePreset = GUARDRAIL_PRESETS.find((p) => p.id === activePresetId) ?? null

  const updateConfig = (fn: (prev: GuardrailsConfig) => GuardrailsConfig) => { setActivePresetId(null); setUserConfig((prev) => fn(prev ?? decodeGuardrailsConfigFromHash(urlHash) ?? DEFAULT_GUARDRAILS_CONFIG)) }
  const addRule = () => { const v = draftRule.trim(); if (!v) return; updateConfig((p) => (p[activeBucket].includes(v) ? p : { ...p, [activeBucket]: [...p[activeBucket], v] })); setDraftRule("") }
  const shareButton = <ToolShareButton fallbackUrl={GUARDRAILS_BUILDER_URL} getHash={() => encodeGuardrailsConfigToHash(config)} testId="guardrails-share-btn" />
  const bridge = (<><span>Local hooks guard one machine at a time. Share Claude Code, Codex, and OpenCode in invited Alook rooms with local privacy filters — free unlimited human members.</span><Link href="/" className={TOOL_BRIDGE_LINK_CLASS}>Explore Alook<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></>)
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
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <ToolSteps>
              <ToolStep
                step={1} title="Pick a safety posture" hint={activePreset?.description ?? "Custom permissions & hooks active."}
                action={activePresetId !== GUARDRAIL_PRESETS[0].id ? <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`} onClick={() => { setUserConfig(DEFAULT_GUARDRAILS_CONFIG); setActivePresetId(GUARDRAIL_PRESETS[0].id) }}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button> : null}
              >
                <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Safety posture presets" data-testid="guardrails-presets-trigger">
                  {GUARDRAIL_PRESETS.map((p) => { const sel = activePresetId === p.id; return <Button key={p.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={`${TOOL_CHIP_CLASS} justify-start`} onClick={() => { setUserConfig(p.config); setActivePresetId(p.id) }}>{sel ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : null}<span className="truncate">{SHORT_PRESET[p.id] ?? p.label}</span></Button> })}
                </div>
              </ToolStep>

              <ToolStep step={2} title="Test any command live" hint="Evaluates deny > ask > allow strictly in order.">
                <div className="flex flex-col gap-2" data-testid="command-simulator-box">
                  <div className="relative">
                    <Label htmlFor="guardrail-sim-input" className="sr-only">Live command simulator</Label>
                    <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 font-mono text-xs font-semibold text-muted-foreground" aria-hidden="true">$</span>
                    <Input id="guardrail-sim-input" value={simInput} onChange={(e) => setSimInput(e.target.value)} placeholder="git push --force origin main" className="h-9.5 pl-7 font-mono text-xs" />
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground">
                    <span>Try:</span>
                    {SIMULATOR_SAMPLES.map((cmd) => (
                      <button key={cmd} type="button" onClick={() => setSimInput(cmd)} className={`inline-flex min-h-6 items-center rounded-sm px-1.5 py-0.5 font-mono text-xs underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 ${simInput === cmd ? "font-semibold text-foreground underline" : ""}`}>
                        {cmd}
                      </button>
                    ))}
                  </div>
                  <div className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${simResult.decision === "deny" ? "border-destructive/35 bg-destructive/10" : simResult.decision === "ask" ? "border-warning/40 bg-warning/10" : "border-primary/35 bg-primary/10"}`} data-testid="sim-result-detail">
                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                      {simResult.decision === "deny" ? <ShieldAlert className="size-3.5 shrink-0 text-destructive" aria-hidden="true" /> : <Shield className="size-3.5 shrink-0 text-primary" aria-hidden="true" />}
                      <span className="font-mono font-semibold" data-testid="sim-decision-badge">{simResult.label}</span>
                      <span className="text-muted-foreground">— {simResult.reason}</span>
                    </span>
                    {simResult.matchedRule ? <Badge variant="secondary" className="font-mono text-xs" data-testid="sim-matched-rule">{simResult.matchedRule}</Badge> : null}
                  </div>
                </div>
              </ToolStep>
            </ToolSteps>

            <ToolAdvancedDisclosure label="Customize rules & defaultMode" summary={`${config.defaultMode} · ${config.deny.length} deny · ${config.ask.length} ask · ${config.allow.length} allow`}>
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="guardrail-default-mode" className="text-xs">permissions.defaultMode</Label>
                <Select value={config.defaultMode} onValueChange={(v) => { if (v) updateConfig((p) => ({ ...p, defaultMode: v as GuardrailDefaultMode })) }}>
                  <SelectTrigger id="guardrail-default-mode" size="sm" className="w-40 font-mono text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>{DEFAULT_MODES.map((m) => <SelectItem key={m.id} value={m.id} className="font-mono text-xs">{m.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <Tabs value={activeBucket} onValueChange={(v) => { if (v === "deny" || v === "ask" || v === "allow") setActiveBucket(v) }} className="max-w-full">
                <div className={TOOL_TABS_SCROLL_CLASS}>
                  <TabsList size="sm" aria-label="Rule bucket" className={TOOL_TABS_LIST_CLASS}>
                    <TabsTrigger value="deny">Deny ({config.deny.length})</TabsTrigger>
                    <TabsTrigger value="ask">Ask ({config.ask.length})</TabsTrigger>
                    <TabsTrigger value="allow">Allow ({config.allow.length})</TabsTrigger>
                  </TabsList>
                </div>
              </Tabs>
              <div className="flex flex-wrap gap-1.5">
                {config[activeBucket].map((rule) => (
                  <span key={rule} className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 font-mono text-xs">
                    <span className="break-all">{rule}</span>
                    <IconButton type="button" variant="ghost" size="icon-xs" tooltip={`Remove ${rule} from ${activeBucket}`} onClick={() => updateConfig((p) => ({ ...p, [activeBucket]: p[activeBucket].filter((r) => r !== rule) }))} className="size-6 text-muted-foreground hover:text-foreground"><X className="size-3" aria-hidden="true" /></IconButton>
                  </span>
                ))}
              </div>
              <div className="flex gap-2">
                <Input
                  value={draftRule}
                  onChange={(e) => setDraftRule(e.target.value)}
                  onKeyDown={onEnterSubmit(addRule)}
                  placeholder={BUCKET_HINT[activeBucket]}
                  aria-label={`Add ${activeBucket} rule`}
                  className="h-8.5 flex-1 font-mono text-xs"
                />
                <Button type="button" variant="outline" size="sm" className="min-h-8.5 px-2.5 text-xs" onClick={addRule}><Plus className="size-3.5" aria-hidden="true" />Add</Button>
              </div>
            </ToolAdvancedDisclosure>
          </div>
          {settingsOutput}
        </div>
      ) : mode === "hooks" ? (
        <div className="flex flex-col">
          <div className="bg-muted/15 px-4 py-2">
            <Tabs value={hookView} onValueChange={(v) => { if (v === "build" || v === "validate") setHookView(v) }} className="max-w-full">
              <div className={TOOL_TABS_SCROLL_CLASS}>
                <TabsList aria-label="Hooks mode" className={TOOL_TABS_LIST_CLASS}>{HOOK_VIEWS.map((v) => <TabsTrigger key={v.id} value={v.id}>{v.label}</TabsTrigger>)}</TabsList>
              </div>
            </Tabs>
          </div>
          {hookView === "build" ? (
            <div className={TOOL_SPLIT_CLASS}>
              <div className="flex flex-col gap-2 p-2">
                {HOOK_TEMPLATES.map((tpl) => (
                  <label key={tpl.id} htmlFor={`hook-${tpl.id}`} className="flex cursor-pointer items-start gap-3 px-4 py-3 transition-colors hover:bg-muted/40 sm:px-5">
                    <Checkbox id={`hook-${tpl.id}`} checked={config.hookIds.includes(tpl.id)} className="mt-0.5" onCheckedChange={(v) => updateConfig((p) => ({ ...p, hookIds: v ? [...p.hookIds, tpl.id] : p.hookIds.filter((x) => x !== tpl.id) }))} />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="text-sm font-semibold text-foreground">{tpl.label}</span>
                      <span className="font-mono text-xs text-muted-foreground">{tpl.matcher ? `${tpl.event} · ${tpl.matcher}` : tpl.event}</span>
                      <span className="text-xs leading-snug text-muted-foreground">{tpl.description}</span>
                    </div>
                  </label>
                ))}
              </div>
              {settingsOutput}
            </div>
          ) : (
            <div className={TOOL_SPLIT_CLASS}>
              <ToolTextInputCard
                stepNumber={1} stepTitle="Paste .claude/settings.json"
                presetTriggerLabel="Load JSON example" presetMenuLabel={`Validation examples (${VALIDATION_SAMPLES.length})`} presetTriggerTestId="guardrails-validate-examples"
                presetItems={VALIDATION_SAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.description, selected: activeSampleId === s.id }))}
                onSelectPreset={(id) => { const s = VALIDATION_SAMPLES.find((x) => x.id === id); if (s) { setRawJson(s.content); setActiveSampleId(s.id) } }}
                extraToolbar={<Button type="button" variant="outline" size="sm" className={`${TOOL_ACTION_BTN} px-2.5 text-xs`} onClick={() => { setRawJson(settingsJson); setActiveSampleId(null) }}>Use builder JSON</Button>}
                accept=".json,application/json,text/plain" uploadAriaLabel="Upload settings.json file" uploadLabel="Upload .json"
                inputId="guardrails-validate-input" inputLabel="Existing Claude Code settings.json" placeholder='{"permissions": { ... }, "hooks": { ... }}'
                value={rawJson} onChange={(next) => { setRawJson(next); setActiveSampleId(null) }} onClear={() => { setRawJson(""); setActiveSampleId(null) }}
                footer={<p className="m-0 text-xs text-muted-foreground">Checks JSON syntax, hook lifecycle names, missing matchers, and shadowed allow rules locally.</p>}
              />
              <ToolAuditScoreCard score={validation.score} grade={validation.grade} scoreLabel="/ 100 guardrail score" progressLabel="settings.json guardrail score" summary={validation.summary} metaText={pluralize(validation.lineCount, "line")} checks={validation.checks} emptyHint="Paste a Claude Code settings.json file on the left to inspect syntax, hook event names, matchers, and rule precedence." />
            </div>
          )}
        </div>
      ) : (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <ToolSteps>
              <ToolStep step={1} title="Pick a subagent role" hint="Generates .claude/agents/<name>.md with YAML frontmatter.">
                <div className="flex flex-wrap gap-1.5">
                  {SUBAGENT_TEMPLATES.map((tpl) => <Button key={tpl.id} type="button" variant="outline" aria-pressed={subagent.id === tpl.id} data-selected={subagent.id === tpl.id ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => setSubagent(tpl)}>{subagent.id === tpl.id ? <Check className="size-3.5" aria-hidden="true" /> : null}{tpl.name}</Button>)}
                </div>
              </ToolStep>
              <ToolStep step={2} title="Model & instructions">
                <div className="flex flex-wrap gap-1.5">{(["sonnet", "haiku", "opus"] as const).map((m) => <Button key={m} type="button" variant="outline" aria-pressed={subagent.model === m} data-selected={subagent.model === m ? "true" : undefined} className={`${TOOL_CHIP_CLASS} font-mono`} onClick={() => setSubagent((p) => ({ ...p, model: m }))}>{m}</Button>)}</div>
                <div className="flex flex-col gap-1"><Label htmlFor="subagent-body" className="text-xs">Role instructions (one bullet per line)</Label><Textarea id="subagent-body" value={subagent.instructions} onChange={(e) => setSubagent((p) => ({ ...p, instructions: e.target.value }))} className="min-h-24 text-xs" /></div>
              </ToolStep>
            </ToolSteps>
            <ToolAdvancedDisclosure label="Customize frontmatter & tools" summary={`${subagent.name} · ${subagent.tools.split(",").length} tools`}>
              <div className="flex flex-col gap-1"><Label htmlFor="subagent-name" className="text-xs">name (kebab-case)</Label><Input id="subagent-name" value={subagent.name} onChange={(e) => setSubagent((p) => ({ ...p, name: e.target.value }))} className="h-8.5 font-mono text-xs" /></div>
              <div className="flex flex-col gap-1"><Label htmlFor="subagent-desc" className="text-xs">description</Label><Input id="subagent-desc" value={subagent.description} onChange={(e) => setSubagent((p) => ({ ...p, description: e.target.value }))} className="h-8.5 text-xs" /></div>
              <div className="flex flex-col gap-1"><Label htmlFor="subagent-tools" className="text-xs">tools (comma-separated allow-list)</Label><Input id="subagent-tools" value={subagent.tools} onChange={(e) => setSubagent((p) => ({ ...p, tools: e.target.value }))} className="h-8.5 font-mono text-xs" /></div>
            </ToolAdvancedDisclosure>
          </div>
          <ToolOutputPanel tabs={[]} activeTab="agent-md" onTabChange={() => {}} tabsAriaLabel="Subagent Markdown output" pathLabel={`.claude/agents/${subagent.name.trim() || "custom-agent"}.md`} pathTestId="subagent-output-path" metaText={`${pluralize(subagentMd.split("\n").length, "line")} · ${subagent.model}`} previewTestId="subagent-output-preview" content={subagentMd} filename={`${subagent.name.trim() || "custom-agent"}.md`} extraAction={shareButton} bridge={bridge} embed={embed} />
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
