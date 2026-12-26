"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, Code2Icon, Copy, Plus, RotateCcw, Shield, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useTransientState } from "@/hooks/use-transient-state"
import { copyTextToClipboard } from "@/lib/clipboard"
import { DEFAULT_OPENCODE_CONFIG, OPENCODE_CONFIG_URL, OPENCODE_LINT_SAMPLES, OPENCODE_MERGE_SAMPLES, OPENCODE_OS_PATHS, OPENCODE_PRESETS, OPENCODE_PROVIDERS, autoFixOpenCodeConfig, buildOpenCodeConfig, buildOpenCodeEmbedCode, decodeOpenCodeConfigFromHash, encodeOpenCodeConfigToHash, lintOpenCodeConfig, mergeOpenCodeConfigs, stripJsoncToJson, type OpenCodeToolConfig, type OpenCodeFormat, type OpenCodeOsPath, type OpenCodePerm } from "@/lib/tools/opencode-config-builder"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, TOOL_SURFACE_CLASS, TOOL_TABS_LIST_CLASS, TOOL_TABS_SCROLL_CLASS, ToolAdvancedDisclosure, ToolAuditScoreCard, ToolOutputPanel, ToolShareButton, ToolStep, ToolSteps, ToolTextInputCard, ToolWorkbenchSection, useUrlConfigHash } from "./tool-page-shell"

const EMBED_SNIPPET = buildOpenCodeEmbedCode()
const MODES = [{ id: "build", label: "Build" }, { id: "lint", label: "Lint & JSONC" }, { id: "merge", label: "Merge" }] as const
const FORMAT_TABS = [{ id: "json", label: "opencode.json" }, { id: "jsonc", label: "opencode.jsonc" }] as const
const SHORT_PRESET: Record<string, string> = { standard: "Anthropic / OpenAI", "hybrid-ollama": "OpenRouter + Ollama", "team-safe": "Team Safe Repo", "readonly-review": "Read-Only Review" }
const PERMS: readonly OpenCodePerm[] = ["allow", "ask", "deny"]

export function OpenCodeConfigBuilderWorkbench() {
  const urlHash = useUrlConfigHash()
  const [mode, setMode] = useState<"build" | "lint" | "merge">("build")
  const [userConfig, setUserConfig] = useState<OpenCodeToolConfig | null>(null), [activePresetId, setActivePresetId] = useState<string | null>(OPENCODE_PRESETS[0].id)
  const [newMcp, setNewMcp] = useState<{ id: string; type: "local" | "remote"; target: string }>({ id: "", type: "local", target: "" })
  const [lintRaw, setLintRaw] = useState<string>(OPENCODE_LINT_SAMPLES[0].content), [activeSampleId, setActiveSampleId] = useState<string | null>(OPENCODE_LINT_SAMPLES[0].id)
  const [mergeInputs, setMergeInputs] = useState({ global: OPENCODE_MERGE_SAMPLES.global, project: OPENCODE_MERGE_SAMPLES.project })
  const [fixedState, setFixedState] = useTransientState<"fixed" | "converted" | "strictCopied">(2000)

  const config = useMemo(() => userConfig ?? decodeOpenCodeConfigFromHash(urlHash) ?? DEFAULT_OPENCODE_CONFIG, [userConfig, urlHash])
  const generated = useMemo(() => buildOpenCodeConfig(config), [config])
  const outputPath = (OPENCODE_OS_PATHS.find((p) => p.id === config.osPath) ?? OPENCODE_OS_PATHS[0]).pathFor(config.format)
  const lintReport = useMemo(() => lintOpenCodeConfig(lintRaw), [lintRaw]), mergeResult = useMemo(() => mergeOpenCodeConfigs(mergeInputs.global, mergeInputs.project), [mergeInputs])

  const updateConfig = (fn: (prev: OpenCodeToolConfig) => OpenCodeToolConfig) => { setActivePresetId(null); setUserConfig((prev) => fn(prev ?? decodeOpenCodeConfigFromHash(urlHash) ?? DEFAULT_OPENCODE_CONFIG)) }
  const toggleProvider = (id: string) => updateConfig((p) => ({ ...p, providerIds: p.providerIds.includes(id) ? p.providerIds.filter((x) => x !== id) : [...p.providerIds, id] }))
  const setPerm = (agentId: "build" | "plan" | "review", field: "edit" | "bash", val: OpenCodePerm) => updateConfig((p) => ({ ...p, agents: p.agents.map((a) => a.id === agentId ? { ...a, [field]: val } : a) }))
  const addMcp = () => {
    const id = newMcp.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-"), target = newMcp.target.trim()
    if (!id || !target) return
    updateConfig((p) => ({ ...p, mcpServers: [...p.mcpServers.filter((s) => s.id !== id), { id, type: newMcp.type, command: newMcp.type === "local" ? target : "", url: newMcp.type === "remote" ? target : "", oauth: newMcp.type === "remote", disabled: false }] }))
    setNewMcp((m) => ({ ...m, id: "", target: "" }))
  }

  const shareButton = <ToolShareButton fallbackUrl={OPENCODE_CONFIG_URL} getHash={() => encodeOpenCodeConfigToHash(config)} testId="opencode-share-btn" />
  const copySuccessHook = { message: "Copied. Want teammates to run local OpenCode with you?" }
  const bridge = (<><span>Running OpenCode locally and want teammates to work with it directly? Bring local OpenCode together with Claude Code and Codex in one shared Alook room — zero markup and unlimited human teammates free.</span><Link href="/agents/opencode" className={TOOL_BRIDGE_LINK_CLASS}>Use OpenCode in Alook<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></>)
  const embed = { label: "Embed this free OpenCode config builder (<iframe>)", snippet: EMBED_SNIPPET, testId: "opencode-embed-snippet" }
  const enabledAgents = config.agents.filter((a) => a.enabled).length

  return (
    <ToolWorkbenchSection ariaLabel="OpenCode opencode.json config builder and linter workbench" mode={mode} onModeChange={(v) => { if (v === "build" || v === "lint" || v === "merge") setMode(v) }} modeAriaLabel="OpenCode builder tabs" modes={MODES}>
      {mode === "build" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <div className="flex min-w-0 flex-col">
            <ToolSteps>
              <ToolStep
                step={1} title="Pick an OpenCode setup"
                action={activePresetId !== OPENCODE_PRESETS[0].id ? <Button type="button" variant="ghost" size="sm" className={`${TOOL_ACTION_BTN} px-2 text-xs text-muted-foreground`} onClick={() => { setUserConfig(DEFAULT_OPENCODE_CONFIG); setActivePresetId(OPENCODE_PRESETS[0].id) }}><RotateCcw className="size-3.5" aria-hidden="true" />Reset</Button> : null}
              >
                <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="OpenCode starter presets" data-testid="opencode-presets-trigger">
                  {OPENCODE_PRESETS.map((p) => { const sel = activePresetId === p.id; return <Button key={p.id} type="button" variant="outline" aria-pressed={sel} data-selected={sel ? "true" : undefined} className={`${TOOL_CHIP_CLASS} justify-start`} onClick={() => { setUserConfig(p.config); setActivePresetId(p.id) }}>{sel ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : null}<span className="truncate">{SHORT_PRESET[p.id] ?? p.label}</span></Button> })}
                </div>
              </ToolStep>

              <ToolStep step={2} title="Where it lives & default model">
                <Tabs value={config.osPath} onValueChange={(v) => updateConfig((p) => ({ ...p, osPath: v as OpenCodeOsPath }))} className="max-w-full">
                  <div className={TOOL_TABS_SCROLL_CLASS}>
                    <TabsList size="sm" aria-label="OpenCode config location" className={TOOL_TABS_LIST_CLASS}>{OPENCODE_OS_PATHS.map((os) => <TabsTrigger key={os.id} value={os.id} className="shrink-0">{os.label}</TabsTrigger>)}</TabsList>
                  </div>
                </Tabs>
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-1"><Label htmlFor="opencode-model" className="text-xs">Model (provider/model-id)</Label>{!config.model.includes("/") ? <Badge variant="destructive" className="font-mono text-xs">Missing provider/</Badge> : null}</div>
                  <Input id="opencode-model" value={config.model} onChange={(e) => updateConfig((p) => ({ ...p, model: e.target.value }))} placeholder="anthropic/claude-sonnet-4-5" className="h-9 font-mono text-xs" />
                </div>
              </ToolStep>
            </ToolSteps>

            <ToolAdvancedDisclosure label="Customize providers, agents & MCP" summary={`${enabledAgents} agents · ${config.mcpServers.length} MCP · :${config.serverPort}`}>
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-foreground">Custom providers (env vars only)</span>
                <div className="flex flex-wrap gap-1.5">{OPENCODE_PROVIDERS.map((prov) => { const active = config.providerIds.includes(prov.id); return <Button key={prov.id} type="button" variant="outline" aria-pressed={active} data-selected={active ? "true" : undefined} className={TOOL_CHIP_CLASS} onClick={() => toggleProvider(prov.id)}>{active ? <Check className="size-3.5" aria-hidden="true" /> : null}{prov.label}</Button> })}</div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-foreground">Agent roles &amp; permissions</span>
                <div className="flex flex-col divide-y divide-border/60 rounded-lg border border-border bg-card">
                  {config.agents.map((a) => (
                    <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                      <label htmlFor={`oc-agent-${a.id}`} className="flex cursor-pointer items-center gap-2 text-xs font-semibold"><Checkbox id={`oc-agent-${a.id}`} checked={a.enabled} onCheckedChange={(v) => updateConfig((p) => ({ ...p, agents: p.agents.map((x) => x.id === a.id ? { ...x, enabled: Boolean(v) } : x) }))} /><span>{a.label}</span></label>
                      <div className="flex items-center gap-2">
                        {(["edit", "bash"] as const).map((field) => (
                          <div key={field} className="flex items-center gap-1">
                            <span className="font-mono text-xs text-muted-foreground">{field}</span>
                            <Select value={a[field]} onValueChange={(v) => { if (v) setPerm(a.id, field, v as OpenCodePerm) }}>
                              <SelectTrigger size="sm" aria-label={`${a.label} ${field} permission`} className="w-20 font-mono text-xs"><SelectValue /></SelectTrigger>
                              <SelectContent>{PERMS.map((perm) => <SelectItem key={perm} value={perm} className="font-mono text-xs">{perm}</SelectItem>)}</SelectContent>
                            </Select>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-semibold text-foreground">MCP servers (<code>&quot;disabled&quot;: false</code>)</span>
                {config.mcpServers.map((s) => (
                  <div key={s.id} className={`${TOOL_SURFACE_CLASS} flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs`}>
                    <div className="flex min-w-0 items-center gap-1.5"><span className="font-mono font-semibold">{s.id}</span><span className="font-mono text-xs text-muted-foreground">{s.type}</span></div>
                    <div className="flex items-center gap-2">
                      <label className="flex cursor-pointer items-center gap-1.5 font-mono text-xs text-muted-foreground">
                        <Switch size="sm" checked={!s.disabled} onCheckedChange={(on) => updateConfig((p) => ({ ...p, mcpServers: p.mcpServers.map((x) => x.id === s.id ? { ...x, disabled: !on } : x) }))} aria-label={`Enable ${s.id} MCP server`} />
                        <span>disabled: {s.disabled ? "true" : "false"}</span>
                      </label>
                      <IconButton type="button" variant="ghost" size="icon-xs" tooltip={`Remove ${s.id} MCP server`} onClick={() => updateConfig((p) => ({ ...p, mcpServers: p.mcpServers.filter((x) => x.id !== s.id) }))} className="size-6 text-muted-foreground hover:text-foreground"><X className="size-3.5" aria-hidden="true" /></IconButton>
                    </div>
                  </div>
                ))}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-12">
                  <Input value={newMcp.id} onChange={(e) => setNewMcp((m) => ({ ...m, id: e.target.value }))} placeholder="server-id" aria-label="New MCP server ID" className="h-8 font-mono text-xs sm:col-span-3" />
                  <Select value={newMcp.type} onValueChange={(v) => { if (v === "local" || v === "remote") setNewMcp((m) => ({ ...m, type: v })) }}>
                    <SelectTrigger size="sm" aria-label="New MCP server type" className="w-full font-mono text-xs data-[size=sm]:h-8 sm:col-span-3"><SelectValue /></SelectTrigger>
                    <SelectContent><SelectItem value="local" className="font-mono text-xs">local</SelectItem><SelectItem value="remote" className="font-mono text-xs">remote</SelectItem></SelectContent>
                  </Select>
                  <Input value={newMcp.target} onChange={(e) => setNewMcp((m) => ({ ...m, target: e.target.value }))} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addMcp() } }} placeholder={newMcp.type === "local" ? "npx -y @pkg/mcp" : "https://mcp.host/mcp"} aria-label="MCP command or URL" className="h-8 font-mono text-xs sm:col-span-4" />
                  <Button type="button" variant="outline" size="sm" className="h-8 px-2 text-xs sm:col-span-2" onClick={addMcp}><Plus className="size-3.5" aria-hidden="true" />Add</Button>
                </div>
              </div>

              <Separator />

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2"><Label htmlFor="opencode-port" className="text-xs">server.port</Label><Input id="opencode-port" type="number" min={1024} max={65535} value={config.serverPort} onChange={(e) => updateConfig((p) => ({ ...p, serverPort: Number(e.target.value) || 4096 }))} className="h-8 w-24 font-mono text-xs tabular-nums" /></div>
                <label className="flex cursor-pointer items-center gap-2 text-xs"><Switch size="sm" checked={config.autoupdate} onCheckedChange={(v) => updateConfig((p) => ({ ...p, autoupdate: v }))} aria-label="Auto-update OpenCode" /><span>Auto-update</span></label>
              </div>
            </ToolAdvancedDisclosure>
          </div>

          <ToolOutputPanel tabs={FORMAT_TABS} activeTab={config.format} onTabChange={(v) => updateConfig((p) => ({ ...p, format: v as OpenCodeFormat }))} tabsAriaLabel="OpenCode output format" pathLabel={outputPath} pathTestId="opencode-output-path" metaText={`${pluralize(generated.trim().split("\n").length, "line")} · ${config.format.toUpperCase()}`} previewTestId="opencode-output-preview" content={generated} filename={`opencode.${config.format}`} mimeType="application/json;charset=utf-8" extraAction={shareButton} copySuccessHook={copySuccessHook} bridge={bridge} embed={embed} />
        </div>
      ) : mode === "lint" ? (
        <div className={TOOL_SPLIT_CLASS}>
          <ToolTextInputCard
            stepNumber={1} stepTitle="Paste opencode.json or .jsonc"
            presetTriggerLabel="Load JSONC example" presetMenuLabel={`Lint examples (${OPENCODE_LINT_SAMPLES.length})`} presetTriggerTestId="opencode-lint-examples"
            presetItems={OPENCODE_LINT_SAMPLES.map((s) => ({ id: s.id, label: s.label, description: s.description, selected: activeSampleId === s.id }))}
            onSelectPreset={(id) => { const s = OPENCODE_LINT_SAMPLES.find((x) => x.id === id); if (s) { setLintRaw(s.content); setActiveSampleId(s.id) } }}
            extraToolbar={<Button type="button" variant="outline" size="sm" className={`${TOOL_ACTION_BTN} px-2.5 text-xs`} onClick={() => { setLintRaw(generated); setActiveSampleId(null) }}>Use builder config</Button>}
            accept=".json,.jsonc,application/json,text/plain" uploadAriaLabel="Upload opencode.json or jsonc" uploadLabel="Upload .json/.jsonc"
            inputId="opencode-lint-input" inputLabel="Existing opencode.json / .jsonc" placeholder={'{\n  // Paste opencode.jsonc or opencode.json\n}'}
            value={lintRaw} onChange={(next) => { setLintRaw(next); setActiveSampleId(null) }} onClear={() => { setLintRaw(""); setActiveSampleId(null) }}
            footer={<p className="m-0 text-xs text-muted-foreground">String-aware scanner strips <code>{"//"}</code>, <code>{"/* */"}</code>, and trailing commas without breaking <code>https://</code> URLs, and flags 6 OpenCode schema bugs.</p>}
          />
          <ToolAuditScoreCard
            score={lintReport.score} grade={lintReport.grade} scoreLabel="/ 100 lint score" progressLabel="opencode.json lint score" summary={lintReport.summary} metaText={pluralize(lintReport.lineCount, "line")} checks={lintReport.checks}
            emptyHint="Paste opencode.json or opencode.jsonc on the left to lint schema rules and convert comments cleanly."
            action={<div className="flex flex-wrap items-center gap-1.5">{lintReport.canAutoFix ? <Button type="button" size="sm" className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`} data-testid="opencode-autofix-btn" onClick={() => { setLintRaw(autoFixOpenCodeConfig(lintRaw)); setActiveSampleId(null); setFixedState("fixed") }}><Shield className="size-3.5" aria-hidden="true" />Auto-Fix bugs</Button> : null}{lintReport.strictJson ? <Button type="button" size="sm" variant="outline" className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`} data-testid="opencode-convert-json-btn" onClick={() => { const res = stripJsoncToJson(lintRaw); if (!res.error) { setLintRaw(res.json); setActiveSampleId(null); setFixedState("converted") } }}><Code2Icon className="size-3.5" aria-hidden="true" />JSONC → strict JSON</Button> : null}{fixedState === "fixed" || fixedState === "converted" ? <Badge variant="secondary" className="gap-1 font-mono text-xs"><Check className="size-3" aria-hidden="true" />{fixedState === "fixed" ? "Fixed" : "Converted"}</Badge> : null}</div>}
            footer={lintReport.strictJson ? (
              <div className="flex flex-col gap-2 border-t border-border bg-muted/15 p-4" data-testid="opencode-strict-json-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold">Lossless strict JSON ({lintReport.removedComments} comments, {lintReport.removedTrailingCommas} trailing commas stripped)</span>
                  <Button type="button" variant="outline" size="sm" className={TOOL_ACTION_BTN} onClick={() => { void copyTextToClipboard(lintReport.strictJson).then(() => setFixedState("strictCopied")).catch(() => {}) }}>{fixedState === "strictCopied" ? <><Check className="size-3.5" aria-hidden="true" />Copied</> : <><Copy className="size-3.5" aria-hidden="true" />Copy JSON</>}</Button>
                </div>
                <div className={`${TOOL_SURFACE_CLASS} overflow-hidden rounded-lg`}><ScrollArea className="h-48"><pre className="m-0 p-3 font-mono text-xs leading-relaxed wrap-break-word whitespace-pre-wrap" data-testid="opencode-strict-json-preview"><code>{lintReport.strictJson}</code></pre></ScrollArea></div>
              </div>
            ) : null}
          />
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-border">
          <div className="grid grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0">
            {([["global", "1. Global (~/.config/opencode/opencode.json)"], ["project", "2. Project (./opencode.json or .jsonc)"]] as const).map(([key, label]) => (
              <div key={key} className="flex flex-col gap-2 p-4">
                <div className="flex items-center justify-between gap-2"><Label htmlFor={`oc-merge-${key}`} className="font-heading text-xs font-semibold">{label}</Label>{key === "global" ? <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground" onClick={() => setMergeInputs(OPENCODE_MERGE_SAMPLES)}><RotateCcw className="size-3" aria-hidden="true" />Reset sample</Button> : null}</div>
                <Textarea id={`oc-merge-${key}`} value={mergeInputs[key]} onChange={(e) => setMergeInputs((m) => ({ ...m, [key]: e.target.value }))} className="min-h-48 font-mono text-xs leading-relaxed" />
              </div>
            ))}
          </div>
          {mergeResult.error ? (
            <div className="bg-destructive/10 p-4 text-sm text-destructive" role="alert">{mergeResult.error}</div>
          ) : (
            <div className={TOOL_SPLIT_CLASS}>
              <div className="flex min-w-0 flex-col">
                <div className="border-b border-border bg-muted/20 px-4 py-2.5 font-heading text-sm font-semibold">Key provenance (which file won each field)</div>
                <ul className="m-0 flex list-none flex-col divide-y divide-border p-0" data-testid="opencode-merge-provenance">
                  {mergeResult.entries.map((e) => (
                    <li key={e.path} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs">
                      <span className="font-mono font-semibold text-foreground">{e.path}</span>
                      <div className="flex flex-wrap items-center gap-1.5"><span className="max-w-36 truncate font-mono text-muted-foreground">{e.preview}</span><Badge variant={e.source === "merged" ? "default" : e.source === "project" ? "secondary" : "outline"} className="font-mono text-xs">{e.source === "merged" ? "Project override" : e.source === "project" ? "Project only" : "Global"}</Badge></div>
                    </li>
                  ))}
                </ul>
              </div>
              <ToolOutputPanel tabs={[]} activeTab="merged" onTabChange={() => {}} tabsAriaLabel="Merged OpenCode config" pathLabel="Effective opencode.json (Global + Project)" pathTestId="opencode-merge-path" metaText={pluralize(mergeResult.entries.length, "effective key")} previewTestId="opencode-merge-preview" content={mergeResult.mergedJson} filename="opencode.merged.json" mimeType="application/json;charset=utf-8" extraAction={shareButton} copySuccessHook={copySuccessHook} bridge={bridge} embed={embed} />
            </div>
          )}
        </div>
      )}
    </ToolWorkbenchSection>
  )
}
