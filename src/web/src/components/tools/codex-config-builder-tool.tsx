"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import * as m from "#paraglide/messages"
import { ArrowRight, Check, Copy, RotateCcw, Shield, Terminal, TriangleAlertIcon } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { CODEX_APPROVAL_POLICIES, CODEX_CONFIG_URL, CODEX_FALLBACK_CHOICES, CODEX_PRECEDENCE_LAYERS, CODEX_PRESETS, CODEX_REASONING_LEVELS, CODEX_SANDBOX_MODES, CODEX_VALIDATION_SAMPLES, DEFAULT_CODEX_CONFIG, autoFixCodexToml, buildCodexCliOverride, buildCodexEmbedCode, buildCodexToml, decodeCodexConfigFromHash, encodeCodexConfigToHash, getCodexFilePath, validateCodexToml, type CodexApprovalPolicy, type CodexTomlConfig, type CodexExtractedProfile, type CodexOs, type CodexReasoningEffort, type CodexSandboxMode, type CodexScope } from "@/lib/tools/codex-config-builder"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, TOOL_SURFACE_CLASS, TOOL_TABS_LIST_CLASS, TOOL_TABS_SCROLL_CLASS, ToolAdvancedDisclosure, ToolAuditScoreCard, ToolOutputPanel, ToolShareButton, ToolStep, ToolSteps, ToolTextInputCard, ToolWorkbenchSection, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildCodexEmbedCode()
const VALIDATE_TOML_PLACEHOLDER = '#:schema https://developers.openai.com/codex/config.schema.json\nmodel = "gpt-5.2-codex"'
const MODES = [
  { id: "build", label: m.tools_common_mode_build() },
  { id: "validate", label: m.tools_codex_mode_validate() },
  { id: "precedence", label: m.tools_codex_mode_precedence() },
] as const
const SCOPE_TABS: ReadonlyArray<{ id: CodexScope; label: string }> = [
  { id: "global", label: m.tools_common_scope_global() },
  { id: "project", label: m.tools_codex_scope_project_repo() },
  { id: "profile", label: m.tools_codex_scope_profile() },
]
const SHORT_PRESET: Record<string, string> = {
  "daily-coding": m.tools_codex_preset_daily(),
  "readonly-reviewer": m.tools_guardrails_preset_review(),
  "openrouter-gateway": m.tools_codex_preset_openrouter(),
  "local-proxy-high": m.tools_codex_preset_local_proxy(),
}

export function CodexConfigBuilderWorkbench() {
  const urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"build" | "validate" | "precedence">("build")
  const [userConfig, setUserConfig] = useState<CodexTomlConfig | null>(null)
  const [activePresetId, setActivePresetId] = useState<string | null>(CODEX_PRESETS[0].id)
  const [rawToml, setRawToml] = useState<string>(CODEX_VALIDATION_SAMPLES[0].content)
  const [validateScope, setValidateScope] = useState<"global" | "project">(CODEX_VALIDATION_SAMPLES[0].scope)
  const [activeSampleId, setActiveSampleId] = useState<string | null>(CODEX_VALIDATION_SAMPLES[0].id)
  const [splitProfiles, setSplitProfiles] = useState<CodexExtractedProfile[]>([])
  const [cliProfile, setCliProfile] = useState("")
  const [fixedState, setFixedState] = useTransientState<"fixed">(2000)
  const [copiedProfile, setCopiedProfile] = useTransientState<string>(2000)

  const config = useMemo(() => userConfig ?? decodeCodexConfigFromHash(urlHash) ?? DEFAULT_CODEX_CONFIG, [userConfig, urlHash])
  const generated = useMemo(() => buildCodexToml(config), [config])
  const fileMeta = useMemo(() => getCodexFilePath(config.scope, config.os, config.profileName), [config.scope, config.os, config.profileName])
  const validation = useMemo(() => validateCodexToml(rawToml, validateScope), [rawToml, validateScope])
  const cliCommand = useMemo(() => buildCodexCliOverride({ profile: cliProfile, model: config.model, reasoningEffort: config.reasoningEffort, sandboxMode: config.sandboxMode, approvalPolicy: config.approvalPolicy, webSearch: config.webSearch }), [cliProfile, config.model, config.reasoningEffort, config.sandboxMode, config.approvalPolicy, config.webSearch])

  const updateConfig = (fn: (prev: CodexTomlConfig) => CodexTomlConfig) => { setActivePresetId(null); setUserConfig((prev) => fn(prev ?? decodeCodexConfigFromHash(urlHash) ?? DEFAULT_CODEX_CONFIG)) }
  const toggleFallback = (name: string) => updateConfig((p) => ({ ...p, fallbackFilenames: p.fallbackFilenames.includes(name) ? p.fallbackFilenames.filter((x) => x !== name) : [...p.fallbackFilenames, name] }))
  const shareButton = <ToolShareButton fallbackUrl={CODEX_CONFIG_URL} getHash={() => encodeCodexConfigToHash(config)} testId="codex-share-btn" />
  const copySuccessHook = { message: m.tools_codex_copy_hook() }
  const bridge = (
    <>
      <span>{m.tools_codex_bridge_text()}</span>
      <Link href="/agents/codex" className={TOOL_BRIDGE_LINK_CLASS}>
        {m.tools_codex_bridge_link()}
        <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
      </Link>
    </>
  )
  const embed = { label: m.tools_codex_embed_label(), snippet: EMBED_SNIPPET, testId: "codex-embed-snippet" }
  const advSummary = `${config.model} · ${config.reasoningEffort}${config.webSearch ? " · web_search" : ""}${config.useCustomProvider ? ` · ${config.providerId}` : ""}`

  return (
    <ToolWorkbenchSection
      ariaLabel={m.tools_codex_workbench_aria()}
      mode={mode}
      onModeChange={(v) => {
        if (v === "build" || v === "validate" || v === "precedence") setMode(v)
      }}
      modeAriaLabel={m.tools_codex_mode_aria()}
      modes={MODES}
    >
      {mode === "build" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <ToolSteps>
              <ToolStep
                step={1}
                title={m.tools_codex_step_setup()}
                action={
                  activePresetId !== CODEX_PRESETS[0].id ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`}
                      onClick={() => {
                        setUserConfig(DEFAULT_CODEX_CONFIG)
                        setActivePresetId(CODEX_PRESETS[0].id)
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
                  aria-label={m.tools_codex_presets_aria()}
                  data-testid="codex-presets-trigger"
                >
                  {CODEX_PRESETS.map((p) => { const sel = activePresetId === p.id; return <Button key={p.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={`${TOOL_CHIP_CLASS} justify-start`} onClick={() => { setUserConfig(p.config); setActivePresetId(p.id) }}>{sel ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : null}<span className="truncate">{SHORT_PRESET[p.id] ?? p.label}</span></Button> })}
                </div>
              </ToolStep>

              <ToolStep
                step={2}
                title={m.tools_codex_step_safety()}
                hint={m.tools_codex_step_safety_hint()}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Tabs value={config.scope} onValueChange={(v) => updateConfig((p) => ({ ...p, scope: v as CodexScope }))} className="max-w-full">
                    <div className={TOOL_TABS_SCROLL_CLASS}>
                      <TabsList size="sm" aria-label={m.tools_codex_scope_aria()} className={TOOL_TABS_LIST_CLASS}>
                        {SCOPE_TABS.map((s) => (
                          <TabsTrigger key={s.id} value={s.id} className="shrink-0">{s.label}</TabsTrigger>
                        ))}
                      </TabsList>
                    </div>
                  </Tabs>
                  {config.scope === "global" ? (
                    <Select value={config.os} onValueChange={(v) => { if (v) updateConfig((p) => ({ ...p, os: v as CodexOs })) }}>
                      <SelectTrigger size="sm" aria-label={m.tools_codex_os_aria()} className="w-32 text-xs">
                        <SelectValue>
                          {config.os === "windows"
                            ? m.download_platform_windows()
                            : m.tools_codex_os_unix()}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="unix" className="text-xs">{m.tools_codex_os_unix()}</SelectItem>
                        <SelectItem value="windows" className="text-xs">
                          {m.download_platform_windows()}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  ) : null}
                </div>
                {config.scope === "profile" ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Label htmlFor="codex-profile-name" className="text-xs">
                      {m.tools_codex_scope_profile()}
                    </Label>
                    <Input id="codex-profile-name" value={config.profileName} onChange={(e) => updateConfig((p) => ({ ...p, profileName: e.target.value }))} className="h-8 w-32 font-mono text-xs" />
                    <Badge variant="outline" className="font-mono text-xs" data-testid="codex-profile-cmd">{fileMeta.launchCmd}</Badge>
                  </div>
                ) : null}
                {config.scope === "project" ? (
                  <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-snug text-foreground" data-testid="codex-project-guard-note">
                    <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
                    <span>
                      {m.tools_common_scope_project()}
                      {" "}
                      <code>.codex/config.toml</code>
                      {m.tools_codex_project_guard_mid()}
                      <code>model_provider</code>, <code>auth</code>, <code>notify</code>,{" "}
                      <code>otel</code>)<span>{m.tools_codex_project_guard_ignored()}</span>
                      {generated.strippedKeys.length > 0 ? (
                        <span>
                          {m.tools_codex_project_guard_stripped({
                            keys: generated.strippedKeys.join(", "),
                          })}
                        </span>
                      ) : null}
                    </span>
                  </div>
                ) : null}

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="codex-sandbox-select" className="text-xs">sandbox_mode</Label>
                    <Select value={config.sandboxMode} onValueChange={(v) => { if (v) updateConfig((p) => ({ ...p, sandboxMode: v as CodexSandboxMode })) }}>
                      <SelectTrigger id="codex-sandbox-select" size="sm" className="w-full font-mono text-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {CODEX_SANDBOX_MODES.map((opt) => (
                          <SelectItem key={opt.id} value={opt.id} className="font-mono text-xs">
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="codex-approval-select" className="text-xs">approval_policy</Label>
                    <Select value={config.approvalPolicy} onValueChange={(v) => { if (v) updateConfig((p) => ({ ...p, approvalPolicy: v as CodexApprovalPolicy })) }}>
                      <SelectTrigger id="codex-approval-select" size="sm" className="w-full font-mono text-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>{CODEX_APPROVAL_POLICIES.map((a) => <SelectItem key={a.id} value={a.id} className="font-mono text-xs">{a.label}</SelectItem>)}</SelectContent>
                    </Select>
                  </div>
                </div>
                <p className="m-0 text-xs text-muted-foreground">
                  {CODEX_SANDBOX_MODES.find((opt) => opt.id === config.sandboxMode)?.hint}{" "}
                  {CODEX_APPROVAL_POLICIES.find((a) => a.id === config.approvalPolicy)?.hint}
                </p>
              </ToolStep>
            </ToolSteps>

            <ToolAdvancedDisclosure label={m.tools_codex_adv_label()} summary={advSummary}>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="codex-model" className="text-xs">{m.tools_codex_model_label()}</Label>
                  <Input
                    id="codex-model"
                    value={config.model}
                    onChange={(e) => updateConfig((p) => ({ ...p, model: e.target.value }))}
                    placeholder="gpt-5.2-codex"
                    className="h-8.5 font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="codex-effort-select" className="text-xs">model_reasoning_effort</Label>
                  <Select value={config.reasoningEffort} onValueChange={(v) => { if (v) updateConfig((p) => ({ ...p, reasoningEffort: v as CodexReasoningEffort })) }}>
                    <SelectTrigger id="codex-effort-select" size="sm" className="w-full font-mono text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>{CODEX_REASONING_LEVELS.map((lvl) => <SelectItem key={lvl} value={lvl} className="font-mono text-xs">{lvl}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                <label htmlFor="codex-web-search" className="flex min-h-8 cursor-pointer items-center gap-2 text-xs"><Checkbox id="codex-web-search" checked={config.webSearch} onCheckedChange={(v) => updateConfig((p) => ({ ...p, webSearch: Boolean(v) }))} /><span><code>[tools] web_search</code></span></label>
                <label htmlFor="codex-history-save" className="flex min-h-8 cursor-pointer items-center gap-2 text-xs">
                  <Checkbox
                    id="codex-history-save"
                    checked={config.historyPersistence === "save-all"}
                    onCheckedChange={(v) =>
                      updateConfig((p) => ({ ...p, historyPersistence: v ? "save-all" : "none" }))
                    }
                  />
                  <span>
                    {m.tools_codex_save_prefix()}
                    <code>[history]</code>
                  </span>
                </label>
                {CODEX_FALLBACK_CHOICES.map((f) => <label key={f} htmlFor={`codex-fb-${f}`} className="flex min-h-8 cursor-pointer items-center gap-1.5 font-mono text-xs"><Checkbox id={`codex-fb-${f}`} checked={config.fallbackFilenames.includes(f)} onCheckedChange={() => toggleFallback(f)} /><span>{f}</span></label>)}
              </div>
              <label
                htmlFor="codex-custom-provider"
                className="mt-1 flex min-h-8 cursor-pointer items-center gap-2 text-xs font-medium"
              >
                <Checkbox
                  id="codex-custom-provider"
                  checked={config.useCustomProvider}
                  onCheckedChange={(v) => updateConfig((p) => ({ ...p, useCustomProvider: Boolean(v) }))}
                />
                <span>
                  {m.tools_codex_custom_prefix()}
                  <code>[model_providers.&lt;id&gt;]</code> (<code>wire_api = &quot;responses&quot;</code>
                  {" + "}<code>env_key</code>)
                </span>
              </label>
              {config.useCustomProvider ? (
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="codex-prov-id" className="text-xs">
                      {m.tools_codex_provider_id_label()}
                    </Label>
                    <Input
                      id="codex-prov-id"
                      value={config.providerId}
                      onChange={(e) => updateConfig((p) => ({ ...p, providerId: e.target.value }))}
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="codex-prov-env" className="text-xs">
                      {m.tools_codex_provider_env_label()}
                    </Label>
                    <Input
                      id="codex-prov-env"
                      value={config.providerEnvKey}
                      onChange={(e) => updateConfig((p) => ({ ...p, providerEnvKey: e.target.value }))}
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1 sm:col-span-2">
                    <Label htmlFor="codex-prov-url" className="text-xs">
                      {m.tools_codex_provider_url_label()}
                    </Label>
                    <Input
                      id="codex-prov-url"
                      value={config.providerBaseUrl}
                      onChange={(e) => updateConfig((p) => ({ ...p, providerBaseUrl: e.target.value }))}
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                </div>
              ) : null}
              <p className="m-0 text-xs text-muted-foreground">
                {m.tools_codex_mcp_hint_prefix()}
                <code>[mcp_servers.*]</code>
                {m.tools_codex_mcp_hint_suffix()}
                <Link href="/tools/mcp-config-converter" className={TOOL_BRIDGE_LINK_CLASS}>
                  {m.tools_codex_open_mcp_converter()}
                  <ArrowRight className="size-3" aria-hidden="true" />
                </Link>
              </p>
            </ToolAdvancedDisclosure>
          </div>

          <ToolOutputPanel
            tabs={[]}
            activeTab={config.scope}
            onTabChange={() => {}}
            tabsAriaLabel={m.tools_codex_output_aria()}
            pathLabel={fileMeta.path}
            pathTestId="codex-output-path"
            metaText={`${pluralize(generated.toml.trim().split("\n").length, "line")} · ${config.sandboxMode}`}
            previewTestId="codex-output-preview"
            content={generated.toml}
            filename={fileMeta.filename}
            mimeType="text/plain;charset=utf-8"
            extraAction={shareButton}
            copySuccessHook={copySuccessHook}
            bridge={bridge}
            embed={embed}
          />
        </div>
      ) : mode === "validate" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <ToolTextInputCard
            stepNumber={1}
            stepTitle={m.tools_codex_validate_step_paste()}
            presetTriggerLabel={m.tools_codex_validate_load_example()}
            presetMenuLabel={m.tools_guardrails_validate_examples_menu({
              count: String(CODEX_VALIDATION_SAMPLES.length),
            })}
            presetTriggerTestId="codex-validate-examples"
            presetItems={CODEX_VALIDATION_SAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.description, selected: activeSampleId === s.id }))}
            onSelectPreset={(id) => { const s = CODEX_VALIDATION_SAMPLES.find((x) => x.id === id); if (s) { setRawToml(s.content); setValidateScope(s.scope); setActiveSampleId(s.id); setSplitProfiles([]) } }}
            extraToolbar={(
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`${TOOL_ACTION_BTN} px-2.5 text-xs`}
                onClick={() => {
                  setRawToml(generated.toml)
                  setValidateScope(config.scope === "project" ? "project" : "global")
                  setActiveSampleId(null)
                  setSplitProfiles([])
                }}
              >
                {m.tools_codex_use_builder_toml()}
              </Button>
            )}
            rightBadges={(
              <Tabs
                value={validateScope}
                onValueChange={(v) => setValidateScope(v as "global" | "project")}
                className="max-w-full"
              >
                <div className={TOOL_TABS_SCROLL_CLASS}>
                  <TabsList
                    size="sm"
                    aria-label={m.tools_codex_validate_scope_aria()}
                    className={TOOL_TABS_LIST_CLASS}
                  >
                    <TabsTrigger value="global">{m.tools_common_scope_global()}</TabsTrigger>
                    <TabsTrigger value="project">{m.tools_common_scope_project()}</TabsTrigger>
                  </TabsList>
                </div>
              </Tabs>
            )}
            accept=".toml,.txt,text/plain"
            uploadAriaLabel={m.tools_codex_validate_upload_aria()}
            uploadLabel={m.tools_codex_validate_upload_label()}
            inputId="codex-validate-input"
            inputLabel={m.tools_codex_validate_input_label()}
            placeholder={VALIDATE_TOML_PLACEHOLDER}
            value={rawToml}
            onChange={(next) => {
              setRawToml(next)
              setActiveSampleId(null)
            }}
            onClear={() => {
              setRawToml("")
              setActiveSampleId(null)
              setSplitProfiles([])
            }}
            footer={(
              <p className="m-0 text-xs text-muted-foreground">
                {m.tools_codex_validate_footer_p1()}
                <code>wire_api = &quot;chat&quot;</code>
                {m.tools_codex_validate_footer_p2()}
                <code>[profiles.*]</code>
                {m.tools_codex_validate_footer_p3()}
                <code>sk-...</code>
                {m.tools_codex_validate_footer_p4()}
              </p>
            )}
          />
          <ToolAuditScoreCard
            score={validation.score}
            grade={validation.grade}
            scoreLabel={m.tools_codex_audit_score_label()}
            progressLabel={m.tools_codex_audit_progress()}
            summary={validation.summary}
            metaText={pluralize(validation.lineCount, "line")}
            checks={validation.checks}
            emptyHint={m.tools_codex_audit_empty()}
            action={
              validation.canAutoFix ? (
                <Button
                  type="button"
                  size="sm"
                  className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`}
                  data-testid="codex-autofix-btn"
                  onClick={() => {
                    const res = autoFixCodexToml(rawToml, validateScope)
                    setRawToml(res.fixed)
                    setSplitProfiles(res.profiles)
                    setActiveSampleId(null)
                    setFixedState("fixed")
                  }}
                >
                  <Shield className="size-3.5" aria-hidden="true" />
                  {m.tools_codex_autofix_issues()}
                </Button>
              ) : fixedState === "fixed" ? (
                <Badge variant="secondary" className="gap-1 font-mono text-xs">
                  <Check className="size-3" aria-hidden="true" />
                  {m.tools_common_fixed_badge()}
                </Badge>
              ) : null
            }
            footer={splitProfiles.length > 0 ? (
              <div className="flex flex-col gap-3 p-4">
                {splitProfiles.map((prof) => (
                  <div
                    key={prof.name}
                    className="flex flex-col gap-2 rounded-xl bg-muted/25 p-4"
                    data-testid="codex-split-profile-card"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold">
                        {m.tools_codex_extracted_profile({ path: prof.path })}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={TOOL_ACTION_BTN}
                        onClick={() => {
                          void copyTextToClipboard(prof.content)
                            .then(() => setCopiedProfile(prof.name))
                            .catch(() => {})
                        }}
                      >
                        {copiedProfile === prof.name ? (
                          <>
                            <Check className="size-3.5" aria-hidden="true" />
                            {m.common_state_copied()}
                          </>
                        ) : (
                          <>
                            <Copy className="size-3.5" aria-hidden="true" />
                            {m.tools_codex_copy_profile()}
                          </>
                        )}
                      </Button>
                    </div>
                    <pre className={`${TOOL_SURFACE_CLASS} m-0 rounded-lg p-3 font-mono text-xs leading-relaxed wrap-break-word whitespace-pre-wrap`}><code>{prof.content}</code></pre>
                  </div>
                ))}
              </div>
            ) : null}
          />
        </div>
      ) : (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <div className="flex items-center justify-between gap-2 bg-muted/20 px-4 py-2.5">
              <span className="font-heading text-sm font-semibold">
                {m.tools_codex_precedence_heading()}
              </span>
              <Badge variant="secondary" className="font-mono text-xs">
                {m.tools_codex_precedence_badge()}
              </Badge>
            </div>
            <ol className="m-0 flex list-none flex-col gap-2 p-2" data-testid="codex-precedence-list">
              {CODEX_PRECEDENCE_LAYERS.map((layer) => (
                <li key={layer.rank} className="flex items-start gap-2.5 px-4 py-2.5">
                  <span className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full font-mono text-xs font-semibold tabular-nums ${layer.rank === 7 ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>{layer.rank}</span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-1"><span className="text-xs font-semibold text-foreground">{layer.name}</span><span className="font-mono text-xs text-muted-foreground">{layer.location}</span></div>
                    <p className="mt-0.5 mb-0 text-xs leading-snug text-muted-foreground">{layer.detail}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
          <div className="flex min-w-0 flex-col">
            <div className="flex flex-col gap-2.5 p-4">
              <span className="inline-flex items-center gap-1.5 font-heading text-sm font-semibold">
                <Terminal className="size-4 text-primary" aria-hidden="true" />
                {m.tools_codex_cli_override_prefix()}
                <code>-c</code>
                {m.tools_codex_cli_override_suffix()}
              </span>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <Label htmlFor="codex-cli-profile" className="text-xs">
                    {m.tools_codex_cli_profile_label()}
                  </Label>
                  <Input
                    id="codex-cli-profile"
                    value={cliProfile}
                    onChange={(e) => setCliProfile(e.target.value)}
                    placeholder="review"
                    className="h-8.5 font-mono text-xs"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="codex-cli-model" className="text-xs">
                    {m.tools_codex_cli_model_label()}
                  </Label>
                  <Input
                    id="codex-cli-model"
                    value={config.model}
                    onChange={(e) => updateConfig((p) => ({ ...p, model: e.target.value }))}
                    className="h-8.5 font-mono text-xs"
                  />
                </div>
              </div>
            </div>
            <ToolOutputPanel
              tabs={[]}
              activeTab="cli"
              onTabChange={() => {}}
              tabsAriaLabel={m.tools_codex_cli_output_aria()}
              pathLabel={m.tools_codex_cli_path_label()}
              pathTestId="codex-cli-path"
              metaText={m.tools_codex_cli_meta()}
              previewTestId="codex-cli-preview"
              content={cliCommand}
              filename="codex-override.sh"
              mimeType="text/plain;charset=utf-8"
              extraAction={shareButton}
              copySuccessHook={copySuccessHook}
              bridge={bridge}
              embed={embed}
            />
          </div>
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
