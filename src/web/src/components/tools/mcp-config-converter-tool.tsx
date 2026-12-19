"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { ArrowRight, Check, Plus, Shield, TriangleAlertIcon } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { useTransientState } from "@/hooks/use-transient-state"
import { MCP_CONFIG_EXAMPLES, MCP_OUTPUT_TABS, MCP_SERVER_PRESETS, auditMcpConfig, buildMcpConverterEmbedCode, parseMcpConfig, sanitizeMcpConfigSecrets, serializeMcpConfig, type McpCliScope, type McpOutputId } from "@/lib/tools/mcp-config-converter"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, ToolAuditScoreCard, ToolOutputPanel, ToolPresetMenu, ToolTextInputCard, ToolWorkbenchSection } from "./tool-page-shell"

const EMBED_SNIPPET = buildMcpConverterEmbedCode()
const MODES = [{ id: "convert", label: "Convert & Sync" }, { id: "audit", label: "Audit & Sanitize" }] as const
const SHORT_MCP_TABS: Record<McpOutputId, string> = { "claude-code": "Claude", codex: "Codex TOML", cursor: "Cursor", opencode: "OpenCode", vscode: "VS Code", cli: "CLI" }
const CLI_SCOPES: readonly McpCliScope[] = ["local", "project", "user"]
const CLI_MODES: readonly ("add" | "add-json")[] = ["add", "add-json"]

export function McpConfigWorkbench() {
  const [mode, setMode] = useState<"convert" | "audit">("convert")
  const [sourceText, setSourceText] = useState<string>(MCP_CONFIG_EXAMPLES[0].content)
  const [activeExampleId, setActiveExampleId] = useState<string | null>(MCP_CONFIG_EXAMPLES[0].id)
  const [outputTab, setOutputTab] = useState<McpOutputId>("codex")
  const [cliScope, setCliScope] = useState<McpCliScope>("local")
  const [cliMode, setCliMode] = useState<"add" | "add-json">("add")
  const [cliWindowsCmd, setCliWindowsCmd] = useState(false)
  const [presetHint, setPresetHint] = useState<string | null>(null)
  const [sanitizedState, setSanitizedState] = useTransientState<"sanitized">(2000)

  const parsed = useMemo(() => parseMcpConfig(sourceText), [sourceText])
  const audit = useMemo(() => auditMcpConfig(sourceText), [sourceText])
  const activeTabSpec = MCP_OUTPUT_TABS.find((t) => t.id === outputTab) ?? MCP_OUTPUT_TABS[0]
  const outputContent = useMemo(
    () => (parsed.error ? `// Fix input error to generate ${activeTabSpec.label} output:\n// ${parsed.error}\n` : serializeMcpConfig(parsed.servers, outputTab, { scope: cliScope, mode: cliMode, windowsCmd: cliWindowsCmd })),
    [activeTabSpec.label, cliMode, cliScope, cliWindowsCmd, outputTab, parsed.error, parsed.servers],
  )

  function handleAddPreset(id: string) {
    const preset = MCP_SERVER_PRESETS.find((p) => p.name === id)
    if (!preset) return
    if (parsed.error) { setPresetHint("Fix the syntax error above (or click Clear) before adding a server preset."); return }
    const next = parsed.servers.some((s) => s.name === preset.name) ? parsed.servers : [...parsed.servers, preset]
    setSourceText(serializeMcpConfig(next, parsed.detectedFormat === "unknown" ? "claude-code" : parsed.detectedFormat))
    setActiveExampleId(null); setPresetHint(null)
  }

  function handleSanitize() {
    const res = sanitizeMcpConfigSecrets(sourceText)
    if (res.replacedCount > 0) { setSourceText(res.sanitized); setActiveExampleId(null); setSanitizedState("sanitized") }
  }

  const serverSummary = parsed.error
    ? parsed.error
    : `${pluralize(parsed.servers.length, "server")}${parsed.servers.length ? `: ${parsed.servers.map((s) => s.name).join(" · ")}` : ""}`

  return (
    <ToolWorkbenchSection ariaLabel="MCP config converter and validator workbench" mode={mode} onModeChange={(v) => { if (v === "convert" || v === "audit") setMode(v) }} modeAriaLabel="MCP tool mode" modes={MODES}>
      <div className={TOOL_SPLIT_CLASS}>
        <ToolTextInputCard
          stepNumber={1} stepTitle="Paste config"
          presetTriggerLabel="Examples" presetMenuLabel={`Sample MCP configs (${MCP_CONFIG_EXAMPLES.length})`} presetTriggerTestId="mcp-examples-trigger"
          presetItems={MCP_CONFIG_EXAMPLES.map((ex) => ({ id: ex.id, label: ex.label, description: ex.description, selected: activeExampleId === ex.id }))}
          onSelectPreset={(id) => { const ex = MCP_CONFIG_EXAMPLES.find((x) => x.id === id); if (ex) { setSourceText(ex.content); setActiveExampleId(ex.id); setPresetHint(null) } }}
          extraToolbar={<ToolPresetMenu triggerLabel="Server" menuLabel={`Popular MCP servers (${MCP_SERVER_PRESETS.length})`} triggerTestId="mcp-presets-trigger" icon={<Plus className="size-3.5" aria-hidden="true" />} items={MCP_SERVER_PRESETS.map((p) => ({ id: p.name, label: p.label, description: p.blurb, selected: parsed.servers.some((s) => s.name === p.name) }))} onSelect={handleAddPreset} />}
          rightBadges={<Badge variant="secondary" className="font-mono text-xs" data-testid="mcp-detected-format">{parsed.detectedFormat === "unknown" ? "Auto-detect" : `Detected: ${parsed.detectedFormat}`}</Badge>}
          accept=".json,.toml,.sh,.txt,application/json,text/plain" uploadAriaLabel="Upload MCP config file" uploadLabel="Upload"
          inputId="mcp-source-input" inputLabel="JSON (.mcp.json / opencode.json), Codex config.toml, or claude mcp add CLI" placeholder='{"mcpServers": { ... }} or claude mcp add github -- npx -y ...'
          value={sourceText} onChange={(next) => { setSourceText(next); setActiveExampleId(null); setPresetHint(null) }} onClear={() => { setSourceText(""); setActiveExampleId(null); setPresetHint(null) }}
          footer={(
            <>
              {presetHint ? <p role="alert" className="m-0 text-xs font-medium text-destructive">{presetHint}</p> : null}
              <p className="m-0 truncate font-mono text-xs text-muted-foreground">{serverSummary}</p>
            </>
          )}
        />
        {mode === "convert" ? (
          <ToolOutputPanel
            tabs={MCP_OUTPUT_TABS.map((t) => ({ id: t.id, label: SHORT_MCP_TABS[t.id] }))} activeTab={outputTab} onTabChange={(v) => setOutputTab(v as McpOutputId)} tabsAriaLabel="Target MCP client format"
            pathLabel={outputTab === "cli" ? `claude mcp ${cliMode}${cliScope === "local" ? "" : ` --scope ${cliScope}`}` : activeTabSpec.repoPath} pathTestId="mcp-output-path" metaText={pluralize(outputContent.split("\n").length, "line")}
            previewTestId="mcp-output-preview" content={outputContent} filename={activeTabSpec.filename} mimeType={activeTabSpec.mime} disabled={Boolean(parsed.error)}
            topBanner={(
              <>
                {outputTab === "cli" ? (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-muted/15 px-4 py-2 text-xs" data-testid="mcp-cli-controls">
                    <div className="flex items-center gap-1" role="group" aria-label="Claude CLI scope">
                      <span className="font-mono text-muted-foreground">--scope</span>
                      {CLI_SCOPES.map((scope) => (
                        <Button key={scope} type="button" variant="outline" size="sm" aria-pressed={cliScope === scope} data-selected={cliScope === scope ? "true" : undefined} className={`${TOOL_CHIP_CLASS} min-h-8 py-1 font-mono`} onClick={() => setCliScope(scope)} data-testid={`mcp-cli-scope-${scope}`}>{scope}</Button>
                      ))}
                    </div>
                    <div className="flex items-center gap-1" role="group" aria-label="Claude CLI command syntax">
                      {CLI_MODES.map((m) => (
                        <Button key={m} type="button" variant="outline" size="sm" aria-pressed={cliMode === m} data-selected={cliMode === m ? "true" : undefined} className={`${TOOL_CHIP_CLASS} min-h-8 py-1 font-mono`} onClick={() => setCliMode(m)} data-testid={`mcp-cli-mode-${m}`}>{m}</Button>
                      ))}
                    </div>
                    <label htmlFor="mcp-cli-windows" className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 font-mono text-xs text-foreground">
                      <Checkbox id="mcp-cli-windows" checked={cliWindowsCmd} onCheckedChange={(v) => setCliWindowsCmd(Boolean(v))} data-testid="mcp-cli-windows-toggle" />
                      <span>Windows cmd /c</span>
                    </label>
                  </div>
                ) : null}
                {audit.secretCount > 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-foreground" data-testid="mcp-secret-banner">
                    <span className="inline-flex items-center gap-1.5 font-medium"><TriangleAlertIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />{pluralize(audit.secretCount, "hardcoded secret")} found in input</span>
                    <Button type="button" size="sm" variant="destructive" className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`} onClick={handleSanitize} data-testid="mcp-sanitize-btn"><Shield className="size-3.5" aria-hidden="true" />Replace with {"${ENV_VAR}"}</Button>
                  </div>
                ) : sanitizedState === "sanitized" ? (
                  <div className="flex items-center gap-1.5 border-b border-primary/25 bg-primary/8 px-4 py-2 font-mono text-xs text-foreground"><Check className="size-3.5 text-primary" aria-hidden="true" />Hardcoded secrets replaced with {"${ENV_VAR}"} placeholders.</div>
                ) : null}
              </>
            )}
            bridge={<><span>Synced MCP across Claude Code &amp; Codex? Let both agents collaborate in one Alook room.</span><Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>Connect local agents free<ArrowRight className="size-3.5 shrink-0" aria-hidden="true" /></Link></>}
            embed={{ label: "Embed this free converter (<iframe>)", snippet: EMBED_SNIPPET, testId: "mcp-converter-embed-snippet" }}
          />
        ) : (
          <ToolAuditScoreCard
            score={audit.score} grade={audit.grade} scoreLabel="/ 100 config score" progressLabel="MCP config readiness score" summary={audit.summary}
            metaText={`${pluralize(parsed.servers.length, "server")} · ${pluralize(audit.secretCount, "secret")}`} checks={audit.checks}
            emptyHint="Paste an MCP JSON, Codex TOML, or claude mcp add CLI snippet on the left (or pick an example) to check syntax, root keys, Windows npx, and hardcoded secrets."
            action={audit.secretCount > 0 ? <Button type="button" size="sm" className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`} onClick={handleSanitize} data-testid="mcp-sanitize-btn"><Shield className="size-3.5" aria-hidden="true" />Replace secrets with {"${ENV_VAR}"}</Button> : sanitizedState === "sanitized" ? <Badge variant="secondary" className="gap-1 font-mono text-xs"><Check className="size-3" aria-hidden="true" />Secrets sanitized</Badge> : null}
          />
        )}
      </div>
    </ToolWorkbenchSection>
  )
}
