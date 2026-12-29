"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import * as m from "#paraglide/messages"
import { ArrowRight, Check, Plus, Shield } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { useTransientState } from "@/hooks/use-transient-state"
import { MCP_CONFIG_EXAMPLES, MCP_OUTPUT_TABS, MCP_SERVER_PRESETS, auditMcpConfig, buildMcpConverterEmbedCode, parseMcpConfig, sanitizeMcpConfigSecrets, serializeMcpConfig, type McpCliScope, type McpOutputId } from "@/lib/tools/mcp-config-converter"
import { pluralize } from "@/lib/tools/tool-shared"
import { TOOL_ACTION_BTN, TOOL_BRIDGE_LINK_CLASS, TOOL_CHIP_CLASS, TOOL_SPLIT_CLASS, ToolAuditScoreCard, ToolOutputPanel, ToolPresetMenu, ToolSecretBanner, ToolTextInputCard, ToolWorkbenchSection } from "./tool-page-shell"

const EMBED_SNIPPET = buildMcpConverterEmbedCode()
const ENV_VAR_PLACEHOLDER = "${ENV_VAR}"
const MCP_SNIPPET_PLACEHOLDER = '{"mcpServers": { ... }}'
const MODES = [
  { id: "convert", label: m.tools_common_mode_convert_sync() },
  { id: "audit", label: m.tools_mcp_mode_audit() },
] as const
const SHORT_MCP_TABS: Record<McpOutputId, string> = {
  "claude-code": m.tools_mcp_tab_claude(),
  codex: m.tools_mcp_tab_codex(),
  cursor: m.tools_mcp_tab_cursor(),
  opencode: m.tools_mcp_tab_opencode(),
  vscode: m.tools_mcp_tab_vscode(),
  cli: m.tools_mcp_tab_cli(),
}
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
    () =>
      parsed.error
        ? m.tools_mcp_parse_error_comment({ label: activeTabSpec.label, error: parsed.error })
        : serializeMcpConfig(parsed.servers, outputTab, {
            scope: cliScope,
            mode: cliMode,
            windowsCmd: cliWindowsCmd,
          }),
    [activeTabSpec.label, cliMode, cliScope, cliWindowsCmd, outputTab, parsed.error, parsed.servers],
  )

  function handleAddPreset(id: string) {
    const preset = MCP_SERVER_PRESETS.find((p) => p.name === id)
    if (!preset) return
    if (parsed.error) {
      setPresetHint(m.tools_mcp_preset_fix_syntax_hint())
      return
    }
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
    <ToolWorkbenchSection
      ariaLabel={m.tools_mcp_workbench_aria()}
      mode={mode}
      onModeChange={(v) => {
        if (v === "convert" || v === "audit") setMode(v)
      }}
      modeAriaLabel={m.tools_mcp_mode_aria()}
      modes={MODES}
    >
      <div className={TOOL_SPLIT_CLASS}>
        <ToolTextInputCard
          stepNumber={1}
          stepTitle={m.tools_mcp_step_paste()}
          presetTriggerLabel={m.tools_common_examples()}
          presetMenuLabel={m.tools_mcp_examples_menu({ count: String(MCP_CONFIG_EXAMPLES.length) })}
          presetTriggerTestId="mcp-examples-trigger"
          presetItems={MCP_CONFIG_EXAMPLES.map((ex) => ({ id: ex.id, label: ex.label, description: ex.description, selected: activeExampleId === ex.id }))}
          onSelectPreset={(id) => { const ex = MCP_CONFIG_EXAMPLES.find((x) => x.id === id); if (ex) { setSourceText(ex.content); setActiveExampleId(ex.id); setPresetHint(null) } }}
          extraToolbar={(
            <ToolPresetMenu
              triggerLabel={m.tools_mcp_server_trigger()}
              menuLabel={m.tools_mcp_servers_menu({ count: String(MCP_SERVER_PRESETS.length) })}
              triggerTestId="mcp-presets-trigger"
              icon={<Plus className="size-3.5" aria-hidden="true" />}
              items={MCP_SERVER_PRESETS.map((p) => ({
                id: p.name,
                label: p.label,
                description: p.blurb,
                selected: parsed.servers.some((s) => s.name === p.name),
              }))}
              onSelect={handleAddPreset}
            />
          )}
          rightBadges={(
            <Badge variant="secondary" className="font-mono text-xs" data-testid="mcp-detected-format">
              {parsed.detectedFormat === "unknown"
                ? m.tools_common_auto_detect()
                : m.tools_common_detected_prefix({ value: parsed.detectedFormat })}
            </Badge>
          )}
          accept=".json,.toml,.sh,.txt,application/json,text/plain"
          uploadAriaLabel={m.tools_mcp_upload_aria()}
          uploadLabel={m.tools_common_upload()}
          inputId="mcp-source-input"
          inputLabel={m.tools_mcp_input_label()}
          placeholder={m.tools_mcp_input_placeholder({ snippet: MCP_SNIPPET_PLACEHOLDER })}
          value={sourceText}
          onChange={(next) => {
            setSourceText(next)
            setActiveExampleId(null)
            setPresetHint(null)
          }}
          onClear={() => {
            setSourceText("")
            setActiveExampleId(null)
            setPresetHint(null)
          }}
          footer={(
            <>
              {presetHint ? <p role="alert" className="m-0 text-xs font-medium text-destructive">{presetHint}</p> : null}
              <p className="m-0 truncate font-mono text-xs text-muted-foreground">{serverSummary}</p>
            </>
          )}
        />
        {mode === "convert" ? (
          <ToolOutputPanel
            tabs={MCP_OUTPUT_TABS.map((t) => ({ id: t.id, label: SHORT_MCP_TABS[t.id] }))}
            activeTab={outputTab}
            onTabChange={(v) => setOutputTab(v as McpOutputId)}
            tabsAriaLabel={m.tools_mcp_output_tabs_aria()}
            pathLabel={
              outputTab === "cli"
                ? `claude mcp ${cliMode}${cliScope === "local" ? "" : ` --scope ${cliScope}`}`
                : activeTabSpec.repoPath
            }
            pathTestId="mcp-output-path"
            metaText={pluralize(outputContent.split("\n").length, "line")}
            previewTestId="mcp-output-preview"
            content={outputContent}
            filename={activeTabSpec.filename}
            mimeType={activeTabSpec.mime}
            disabled={Boolean(parsed.error)}
            topBanner={(
              <>
                {outputTab === "cli" ? (
                  <div
                    className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-muted/15 px-4 py-2 text-xs"
                    data-testid="mcp-cli-controls"
                  >
                    <div className="flex items-center gap-1" role="group" aria-label={m.tools_mcp_cli_scope_aria()}>
                      <span className="font-mono text-muted-foreground">--scope</span>
                      {CLI_SCOPES.map((scope) => (
                        <Button key={scope} type="button" variant="outline" size="sm" aria-pressed={cliScope === scope} data-selected={cliScope === scope ? "true" : undefined} className={`${TOOL_CHIP_CLASS} min-h-8 py-1 font-mono`} onClick={() => setCliScope(scope)} data-testid={`mcp-cli-scope-${scope}`}>{scope}</Button>
                      ))}
                    </div>
                    <div className="flex items-center gap-1" role="group" aria-label={m.tools_mcp_cli_mode_aria()}>
                      {CLI_MODES.map((modeOpt) => (
                        <Button
                          key={modeOpt}
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-pressed={cliMode === modeOpt}
                          data-selected={cliMode === modeOpt ? "true" : undefined}
                          className={`${TOOL_CHIP_CLASS} min-h-8 py-1 font-mono`}
                          onClick={() => setCliMode(modeOpt)}
                          data-testid={`mcp-cli-mode-${modeOpt}`}
                        >
                          {modeOpt}
                        </Button>
                      ))}
                    </div>
                    <label
                      htmlFor="mcp-cli-windows"
                      className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 font-mono text-xs text-foreground"
                    >
                      <Checkbox
                        id="mcp-cli-windows"
                        checked={cliWindowsCmd}
                        onCheckedChange={(v) => setCliWindowsCmd(Boolean(v))}
                        data-testid="mcp-cli-windows-toggle"
                      />
                      <span>{m.tools_mcp_cli_windows_cmd()}</span>
                    </label>
                  </div>
                ) : null}
                <ToolSecretBanner
                  secretCount={audit.secretCount}
                  actionLabel={m.tools_mcp_replace_with_env({ placeholder: ENV_VAR_PLACEHOLDER })}
                  onAction={handleSanitize}
                  actionTestId="mcp-sanitize-btn"
                  bannerTestId="mcp-secret-banner"
                  done={sanitizedState === "sanitized"}
                  doneText={m.tools_mcp_secrets_replaced_done({ placeholder: ENV_VAR_PLACEHOLDER })}
                />
              </>
            )}
            bridge={(
              <>
                <span>{m.tools_mcp_bridge_text()}</span>
                <Link href="/download" className={TOOL_BRIDGE_LINK_CLASS}>
                  {m.tools_common_connect_local_agents()}
                  <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
                </Link>
              </>
            )}
            embed={{
              label: m.tools_mcp_embed_label(),
              snippet: EMBED_SNIPPET,
              testId: "mcp-converter-embed-snippet",
            }}
          />
        ) : (
          <ToolAuditScoreCard
            score={audit.score}
            grade={audit.grade}
            scoreLabel={m.tools_mcp_audit_score_label()}
            progressLabel={m.tools_mcp_audit_progress()}
            summary={audit.summary}
            metaText={`${pluralize(parsed.servers.length, "server")} · ${pluralize(audit.secretCount, "secret")}`}
            checks={audit.checks}
            emptyHint={m.tools_mcp_audit_empty()}
            action={
              audit.secretCount > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  className={`${TOOL_ACTION_BTN} gap-1.5 px-2.5 text-xs`}
                  onClick={handleSanitize}
                  data-testid="mcp-sanitize-btn"
                >
                  <Shield className="size-3.5" aria-hidden="true" />
                  {m.tools_mcp_replace_secrets_env({ placeholder: ENV_VAR_PLACEHOLDER })}
                </Button>
              ) : sanitizedState === "sanitized" ? (
                <Badge variant="secondary" className="gap-1 font-mono text-xs">
                  <Check className="size-3" aria-hidden="true" />
                  {m.tools_mcp_secrets_sanitized()}
                </Badge>
              ) : null
            }
          />
        )}
      </div>
    </ToolWorkbenchSection>
  )
}
