"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, Plus, Shield } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useTransientState } from "@/hooks/use-transient-state"
import { MCP_CONFIG_EXAMPLES, MCP_OUTPUT_TABS, MCP_SERVER_PRESETS, auditMcpConfig, buildMcpConverterEmbedCode, parseMcpConfig, sanitizeMcpConfigSecrets, serializeMcpConfig, type McpOutputId } from "@/lib/tools/mcp-config-converter"
import { pluralize } from "@/lib/tools/tool-shared"
import { ToolAuditScoreCard, ToolOutputPanel, ToolPresetMenu, ToolTextInputCard, ToolWorkbenchSection } from "./tool-page-shell"

const EMBED_SNIPPET = buildMcpConverterEmbedCode()
const MODES = [{ id: "convert", label: "Convert & Sync" }, { id: "audit", label: "Audit & Sanitize" }] as const

export function McpConfigWorkbench() {
  const [mode, setMode] = useState<"convert" | "audit">("convert")
  const [sourceText, setSourceText] = useState<string>(MCP_CONFIG_EXAMPLES[0].content)
  const [activeExampleId, setActiveExampleId] = useState<string | null>(MCP_CONFIG_EXAMPLES[0].id)
  const [outputTab, setOutputTab] = useState<McpOutputId>("codex")
  const [presetHint, setPresetHint] = useState<string | null>(null)
  const [sanitizedState, setSanitizedState] = useTransientState<"sanitized">(2000)

  const parsed = useMemo(() => parseMcpConfig(sourceText), [sourceText])
  const audit = useMemo(() => auditMcpConfig(sourceText), [sourceText])
  const activeTabSpec = MCP_OUTPUT_TABS.find((t) => t.id === outputTab) ?? MCP_OUTPUT_TABS[0]
  const outputContent = useMemo(
    () => (parsed.error ? `// Fix input error to generate ${activeTabSpec.label} output:\n// ${parsed.error}\n` : serializeMcpConfig(parsed.servers, outputTab)),
    [activeTabSpec.label, outputTab, parsed.error, parsed.servers],
  )

  function handleAddPreset(id: string) {
    const preset = MCP_SERVER_PRESETS.find((p) => p.name === id)
    if (!preset) return
    if (parsed.error) { setPresetHint("Fix the syntax error above (or click Clear) before adding a server preset."); return }
    const next = parsed.servers.some((s) => s.name === preset.name) ? parsed.servers : [...parsed.servers, preset]
    setSourceText(serializeMcpConfig(next, parsed.detectedFormat === "unknown" ? "claude-code" : parsed.detectedFormat))
    setActiveExampleId(null); setPresetHint(null)
  }

  return (
    <ToolWorkbenchSection ariaLabel="MCP config converter and validator workbench" mode={mode} onModeChange={(v) => { if (v === "convert" || v === "audit") setMode(v) }} modeAriaLabel="MCP tool mode" modes={MODES}>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-5">
          <ToolTextInputCard
            presetTriggerLabel="Load example" presetMenuLabel={`Sample MCP configs (${MCP_CONFIG_EXAMPLES.length})`} presetTriggerTestId="mcp-examples-trigger"
            presetItems={MCP_CONFIG_EXAMPLES.map((ex) => ({ id: ex.id, label: ex.label, description: ex.description, selected: activeExampleId === ex.id }))}
            onSelectPreset={(id) => { const ex = MCP_CONFIG_EXAMPLES.find((x) => x.id === id); if (ex) { setSourceText(ex.content); setActiveExampleId(ex.id); setPresetHint(null) } }}
            extraToolbar={<ToolPresetMenu triggerLabel="Add preset" menuLabel={`Popular MCP servers (${MCP_SERVER_PRESETS.length})`} triggerTestId="mcp-presets-trigger" icon={<Plus className="size-3.5" aria-hidden="true" />} items={MCP_SERVER_PRESETS.map((p) => ({ id: p.name, label: p.label, description: p.blurb, selected: parsed.servers.some((s) => s.name === p.name) }))} onSelect={handleAddPreset} />}
            rightBadges={<Badge variant="secondary" className="font-mono text-xs" data-testid="mcp-detected-format">{parsed.detectedFormat === "unknown" ? "Auto-detect" : `Detected: ${parsed.detectedFormat}`}</Badge>}
            accept=".json,.toml,.txt,application/json,text/plain" uploadAriaLabel="Upload MCP config file" uploadLabel="Upload"
            inputId="mcp-source-input" inputLabel="Paste or drop JSON (.mcp.json / opencode.json) or Codex config.toml" placeholder='{"mcpServers": { ... }}'
            value={sourceText} onChange={(next) => { setSourceText(next); setActiveExampleId(null); setPresetHint(null) }} onClear={() => { setSourceText(""); setActiveExampleId(null); setPresetHint(null) }}
            footer={
              <>
                {presetHint ? <p role="alert" className="m-0 text-xs font-medium text-destructive">{presetHint}</p> : null}
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-muted-foreground">
                  <span>{parsed.error ? parsed.error : `${pluralize(parsed.servers.length, "server")} parsed`}</span>
                  <span>Zero uploads · Pure browser</span>
                </div>
              </>
            }
          />
        </div>
        <div className="min-w-0 lg:col-span-7">
          {mode === "convert" ? (
            <ToolOutputPanel
              tabs={MCP_OUTPUT_TABS.map((t) => ({ id: t.id, label: t.label }))} activeTab={outputTab} onTabChange={(v) => setOutputTab(v as McpOutputId)} tabsAriaLabel="Target MCP client format"
              pathLabel={activeTabSpec.repoPath} pathTestId="mcp-output-path" metaText={pluralize(outputContent.split("\n").length, "line")}
              previewTestId="mcp-output-preview" content={outputContent} filename={activeTabSpec.filename} mimeType={activeTabSpec.mime} disabled={Boolean(parsed.error)}
              bridge={<><span>Synced MCP across Claude Code &amp; Codex? Let both agents collaborate in the same team room on Alook.</span><Link href="/download" className="inline-flex items-center gap-1.5 font-semibold whitespace-nowrap underline underline-offset-4 hover:opacity-75">Connect your local agents free<ArrowRight className="size-3.5" aria-hidden="true" /></Link></>}
              embed={{ label: "Embed this free converter (<iframe>)", snippet: EMBED_SNIPPET, testId: "mcp-converter-embed-snippet" }}
            />
          ) : (
            <ToolAuditScoreCard
              score={audit.score} grade={audit.grade} scoreLabel="/ 100 config score" progressLabel="MCP config readiness score" summary={audit.summary}
              metaText={`${pluralize(parsed.servers.length, "server")} · ${pluralize(audit.secretCount, "secret")}`} checks={audit.checks}
              emptyHint="Paste an MCP JSON or Codex TOML config on the left or pick an example to check syntax, root keys, Windows npx, and hardcoded secrets."
              action={
                audit.secretCount > 0 ? (
                  <Button type="button" size="sm" variant="outline" className="min-h-11 gap-1.5 px-2.5 text-xs sm:min-h-8" onClick={() => { const res = sanitizeMcpConfigSecrets(sourceText); if (res.replacedCount > 0) { setSourceText(res.sanitized); setActiveExampleId(null); setSanitizedState("sanitized") } }} data-testid="mcp-sanitize-btn">
                    <Shield className="size-3.5 text-primary" aria-hidden="true" />Replace secrets with {"${ENV_VAR}"}
                  </Button>
                ) : sanitizedState === "sanitized" ? (
                  <Badge variant="secondary" className="gap-1 font-mono text-xs"><Check className="size-3" aria-hidden="true" />Secrets sanitized</Badge>
                ) : null
              }
            />
          )}
        </div>
      </div>
    </ToolWorkbenchSection>
  )
}
