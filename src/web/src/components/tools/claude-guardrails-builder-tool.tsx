"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import * as m from "#paraglide/messages"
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
const VALIDATE_JSON_PLACEHOLDER = '{"permissions": { ... }, "hooks": { ... }}'
const MODES = [
  { id: "permissions", label: m.tools_guardrails_mode_permissions() },
  { id: "hooks", label: m.tools_guardrails_mode_hooks() },
  { id: "subagents", label: m.tools_guardrails_mode_subagents() },
] as const
const HOOK_VIEWS = [
  { id: "build", label: m.tools_guardrails_hook_view_build() },
  { id: "validate", label: m.tools_guardrails_hook_view_validate() },
] as const
const SHORT_PRESET: Record<string, string> = {
  "standard-coding": m.tools_guardrails_preset_standard(),
  "safe-team-review": m.tools_guardrails_preset_review(),
  "strict-secrets-lock": m.tools_guardrails_preset_strict(),
  "ci-test-runner": m.tools_guardrails_preset_ci(),
}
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
  const bridge = (
    <>
      <span>{m.tools_guardrails_bridge_text()}</span>
      <Link href="/" className={TOOL_BRIDGE_LINK_CLASS}>
        {m.home_demo_section_aria()}
        <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
      </Link>
    </>
  )
  const embed = {
    label: m.tools_guardrails_embed_label(),
    snippet: EMBED_SNIPPET,
    testId: "guardrails-embed-snippet",
  }

  const settingsOutput = (
    <ToolOutputPanel
      tabs={SETTINGS_SCOPES.map((s) => ({ id: s.id, label: s.label }))}
      activeTab={config.scope}
      onTabChange={(v) => updateConfig((p) => ({ ...p, scope: v as GuardrailsConfig["scope"] }))}
      tabsAriaLabel={m.tools_guardrails_scope_tabs_aria()}
      pathLabel={scopeSpec.path}
      pathTestId="guardrails-output-path"
      metaText={`${pluralize(config.deny.length + config.ask.length + config.allow.length, "rule")} · ${pluralize(config.hookIds.length, "hook")}`}
      previewTestId="guardrails-output-preview"
      content={settingsJson}
      filename={scopeSpec.path.split("/").pop() ?? "settings.json"}
      mimeType="application/json;charset=utf-8"
      extraAction={shareButton}
      bridge={bridge}
      embed={embed}
    />
  )

  return (
    <ToolWorkbenchSection
      ariaLabel={m.tools_guardrails_workbench_aria()}
      mode={mode}
      onModeChange={(v) => {
        if (v === "permissions" || v === "hooks" || v === "subagents") setMode(v)
      }}
      modeAriaLabel={m.tools_guardrails_mode_aria()}
      modes={MODES}
    >
      {mode === "permissions" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <ToolSteps>
              <ToolStep
                step={1}
                title={m.tools_guardrails_step_posture()}
                hint={activePreset?.description ?? m.tools_guardrails_custom_hint()}
                action={
                  activePresetId !== GUARDRAIL_PRESETS[0].id ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`}
                      onClick={() => {
                        setUserConfig(DEFAULT_GUARDRAILS_CONFIG)
                        setActivePresetId(GUARDRAIL_PRESETS[0].id)
                      }}
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      {m.tools_common_reset()}
                    </Button>
                  ) : null
                }
              >
                <div
                  className="grid grid-cols-2 gap-1.5"
                  role="group"
                  aria-label={m.tools_guardrails_presets_aria()}
                  data-testid="guardrails-presets-trigger"
                >
                  {GUARDRAIL_PRESETS.map((p) => { const sel = activePresetId === p.id; return <Button key={p.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={`${TOOL_CHIP_CLASS} justify-start`} onClick={() => { setUserConfig(p.config); setActivePresetId(p.id) }}>{sel ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : null}<span className="truncate">{SHORT_PRESET[p.id] ?? p.label}</span></Button> })}
                </div>
              </ToolStep>

              <ToolStep step={2} title={m.tools_guardrails_sim_title()} hint={m.tools_guardrails_sim_hint()}>
                <div className="flex flex-col gap-2" data-testid="command-simulator-box">
                  <div className="relative">
                    <Label htmlFor="guardrail-sim-input" className="sr-only">
                      {m.tools_guardrails_sim_label()}
                    </Label>
                    <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 font-mono text-xs font-semibold text-muted-foreground" aria-hidden="true">$</span>
                    <Input
                      id="guardrail-sim-input"
                      value={simInput}
                      onChange={(e) => setSimInput(e.target.value)}
                      placeholder={m.tools_guardrails_sim_placeholder()}
                      className="h-9.5 pl-7 font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground">
                    <span>{m.tools_guardrails_sim_try()}</span>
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

            <ToolAdvancedDisclosure
              label={m.tools_guardrails_adv_label()}
              summary={m.tools_guardrails_adv_summary({
                mode: config.defaultMode,
                deny: String(config.deny.length),
                ask: String(config.ask.length),
                allow: String(config.allow.length),
              })}
            >
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="guardrail-default-mode" className="text-xs">
                  {m.tools_guardrails_default_mode_label()}
                </Label>
                <Select value={config.defaultMode} onValueChange={(v) => { if (v) updateConfig((p) => ({ ...p, defaultMode: v as GuardrailDefaultMode })) }}>
                  <SelectTrigger id="guardrail-default-mode" size="sm" className="w-40 font-mono text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {DEFAULT_MODES.map((opt) => (
                      <SelectItem key={opt.id} value={opt.id} className="font-mono text-xs">{opt.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Tabs value={activeBucket} onValueChange={(v) => { if (v === "deny" || v === "ask" || v === "allow") setActiveBucket(v) }} className="max-w-full">
                <div className={TOOL_TABS_SCROLL_CLASS}>
                  <TabsList size="sm" aria-label={m.tools_guardrails_bucket_aria()} className={TOOL_TABS_LIST_CLASS}>
                    <TabsTrigger value="deny">
                      {m.tools_guardrails_bucket_deny({ count: String(config.deny.length) })}
                    </TabsTrigger>
                    <TabsTrigger value="ask">
                      {m.tools_guardrails_bucket_ask({ count: String(config.ask.length) })}
                    </TabsTrigger>
                    <TabsTrigger value="allow">
                      {m.tools_guardrails_bucket_allow({ count: String(config.allow.length) })}
                    </TabsTrigger>
                  </TabsList>
                </div>
              </Tabs>
              <div className="flex flex-wrap gap-1.5">
                {config[activeBucket].map((rule) => (
                  <span key={rule} className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 font-mono text-xs">
                    <span className="break-all">{rule}</span>
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      tooltip={m.tools_guardrails_remove_rule_tooltip({ rule, bucket: activeBucket })}
                      onClick={() => updateConfig((p) => ({
                        ...p,
                        [activeBucket]: p[activeBucket].filter((r) => r !== rule),
                      }))}
                      className="size-6 text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </IconButton>
                  </span>
                ))}
              </div>
              <div className="flex gap-2">
                <Input
                  value={draftRule}
                  onChange={(e) => setDraftRule(e.target.value)}
                  onKeyDown={onEnterSubmit(addRule)}
                  placeholder={BUCKET_HINT[activeBucket]}
                  aria-label={m.tools_guardrails_add_rule_aria({ bucket: activeBucket })}
                  className="h-8.5 flex-1 font-mono text-xs"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-8.5 px-2.5 text-xs"
                  onClick={addRule}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  {m.community_messages_annotate_action_add()}
                </Button>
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
                <TabsList aria-label={m.tools_guardrails_hooks_mode_aria()} className={TOOL_TABS_LIST_CLASS}>
                  {HOOK_VIEWS.map((v) => <TabsTrigger key={v.id} value={v.id}>{v.label}</TabsTrigger>)}
                </TabsList>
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
                stepNumber={1}
                stepTitle={m.tools_guardrails_validate_step_paste()}
                presetTriggerLabel={m.tools_guardrails_validate_load_example()}
                presetMenuLabel={m.tools_guardrails_validate_examples_menu({
                  count: String(VALIDATION_SAMPLES.length),
                })}
                presetTriggerTestId="guardrails-validate-examples"
                presetItems={VALIDATION_SAMPLES.map((s) => ({
                  id: s.id,
                  label: s.label,
                  description: s.description,
                  selected: activeSampleId === s.id,
                }))}
                onSelectPreset={(id) => {
                  const s = VALIDATION_SAMPLES.find((x) => x.id === id)
                  if (s) {
                    setRawJson(s.content)
                    setActiveSampleId(s.id)
                  }
                }}
                extraToolbar={(
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={`${TOOL_ACTION_BTN} px-2.5 text-xs`}
                    onClick={() => {
                      setRawJson(settingsJson)
                      setActiveSampleId(null)
                    }}
                  >
                    {m.tools_guardrails_use_builder_json()}
                  </Button>
                )}
                accept=".json,application/json,text/plain"
                uploadAriaLabel={m.tools_guardrails_validate_upload_aria()}
                uploadLabel={m.tools_guardrails_validate_upload_label()}
                inputId="guardrails-validate-input"
                inputLabel={m.tools_guardrails_validate_input_label()}
                placeholder={VALIDATE_JSON_PLACEHOLDER}
                value={rawJson}
                onChange={(next) => {
                  setRawJson(next)
                  setActiveSampleId(null)
                }}
                onClear={() => {
                  setRawJson("")
                  setActiveSampleId(null)
                }}
                footer={<p className="m-0 text-xs text-muted-foreground">{m.tools_guardrails_validate_footer()}</p>}
              />
              <ToolAuditScoreCard
                score={validation.score}
                grade={validation.grade}
                scoreLabel={m.tools_guardrails_audit_score_label()}
                progressLabel={m.tools_guardrails_audit_progress()}
                summary={validation.summary}
                metaText={pluralize(validation.lineCount, "line")}
                checks={validation.checks}
                emptyHint={m.tools_guardrails_audit_empty()}
              />
            </div>
          )}
        </div>
      ) : (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <ToolSteps>
              <ToolStep
                step={1}
                title={m.tools_guardrails_subagent_role_step()}
                hint={m.tools_guardrails_subagent_role_hint()}
              >
                <div className="flex flex-wrap gap-1.5">
                  {SUBAGENT_TEMPLATES.map((tpl) => <Button key={tpl.id} type="button" variant="outline" aria-pressed={subagent.id === tpl.id} data-selected={subagent.id === tpl.id ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => setSubagent(tpl)}>{subagent.id === tpl.id ? <Check className="size-3.5" aria-hidden="true" /> : null}{tpl.name}</Button>)}
                </div>
              </ToolStep>
              <ToolStep step={2} title={m.tools_guardrails_subagent_model_step()}>
                <div className="flex flex-wrap gap-1.5">
                  {(["sonnet", "haiku", "opus"] as const).map((model) => (
                    <Button
                      key={model}
                      type="button"
                      variant="outline"
                      aria-pressed={subagent.model === model}
                      data-selected={subagent.model === model ? "true" : undefined}
                      className={`${TOOL_CHIP_CLASS} font-mono`}
                      onClick={() => setSubagent((p) => ({ ...p, model }))}
                    >
                      {model}
                    </Button>
                  ))}
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="subagent-body" className="text-xs">
                    {m.tools_guardrails_subagent_instructions()}
                  </Label>
                  <Textarea
                    id="subagent-body"
                    value={subagent.instructions}
                    onChange={(e) => setSubagent((p) => ({ ...p, instructions: e.target.value }))}
                    className="min-h-24 text-xs"
                  />
                </div>
              </ToolStep>
            </ToolSteps>
            <ToolAdvancedDisclosure
              label={m.tools_guardrails_subagent_adv_label()}
              summary={m.tools_guardrails_subagent_adv_summary({
                name: subagent.name,
                count: String(subagent.tools.split(",").length),
              })}
            >
              <div className="flex flex-col gap-1">
                <Label htmlFor="subagent-name" className="text-xs">{m.tools_guardrails_subagent_name_label()}</Label>
                <Input
                  id="subagent-name"
                  value={subagent.name}
                  onChange={(e) => setSubagent((p) => ({ ...p, name: e.target.value }))}
                  className="h-8.5 font-mono text-xs"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="subagent-desc" className="text-xs">
                  {m.tools_guardrails_subagent_description_label()}
                </Label>
                <Input
                  id="subagent-desc"
                  value={subagent.description}
                  onChange={(e) => setSubagent((p) => ({ ...p, description: e.target.value }))}
                  className="h-8.5 text-xs"
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="subagent-tools" className="text-xs">{m.tools_guardrails_subagent_tools_label()}</Label>
                <Input
                  id="subagent-tools"
                  value={subagent.tools}
                  onChange={(e) => setSubagent((p) => ({ ...p, tools: e.target.value }))}
                  className="h-8.5 font-mono text-xs"
                />
              </div>
            </ToolAdvancedDisclosure>
          </div>
          <ToolOutputPanel
            tabs={[]}
            activeTab="agent-md"
            onTabChange={() => {}}
            tabsAriaLabel={m.tools_guardrails_subagent_output_aria()}
            pathLabel={`.claude/agents/${subagent.name.trim() || "custom-agent"}.md`}
            pathTestId="subagent-output-path"
            metaText={`${pluralize(subagentMd.split("\n").length, "line")} · ${subagent.model}`}
            previewTestId="subagent-output-preview"
            content={subagentMd}
            filename={`${subagent.name.trim() || "custom-agent"}.md`}
            extraAction={shareButton}
            bridge={bridge}
            embed={embed}
          />
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
