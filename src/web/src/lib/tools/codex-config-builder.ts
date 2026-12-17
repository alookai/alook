import { detectSecretLabels } from "./session-redactor"
import { clampScore, decodeHashConfig, encodeHashConfig, gradeFromScore, type AuditCheck, type AuditGrade } from "./tool-shared"
import { buildToolEmbedCode, toolUrl } from "./tools-catalog"

export type CodexScope = "global" | "project" | "profile"
export type CodexOs = "unix" | "windows"
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access"
export type CodexApprovalPolicy = "untrusted" | "on-request" | "on-failure" | "never"
export type CodexReasoningEffort = "low" | "medium" | "high" | "xhigh"
export type CodexTomlConfig = {
  scope: CodexScope; os: CodexOs; profileName: string; model: string; reasoningEffort: CodexReasoningEffort; sandboxMode: CodexSandboxMode; approvalPolicy: CodexApprovalPolicy
  webSearch: boolean; historyPersistence: "save-all" | "none"; historyMaxBytes: number; projectDocMaxBytes: number; fallbackFilenames: string[]
  useCustomProvider: boolean; providerId: string; providerName: string; providerBaseUrl: string; providerEnvKey: string
}
export type CodexExtractedProfile = { name: string; path: string; content: string }

export const CODEX_CONFIG_URL = toolUrl("codex-config-generator")
export const CODEX_SCHEMA_HEADER = "#:schema https://developers.openai.com/codex/config.schema.json"
const CODEX_FORBIDDEN_PROJECT_KEYS = ["model_provider", "auth", "notify", "otel"] as const
export const CODEX_REASONING_LEVELS: readonly CodexReasoningEffort[] = ["low", "medium", "high", "xhigh"]
export const CODEX_FALLBACK_CHOICES = ["AGENTS.md", "CLAUDE.md", "TEAM_GUIDE.md"] as const
export const CODEX_SANDBOX_MODES: ReadonlyArray<{ id: CodexSandboxMode; label: string; hint: string }> = [
  { id: "read-only", label: "read-only", hint: "Codex CLI setting: reads files only; blocks writes and network." },
  { id: "workspace-write", label: "workspace-write", hint: "Codex CLI setting: allows edits inside the active repo workspace." },
  { id: "danger-full-access", label: "danger-full-access", hint: "Codex CLI setting: disables Codex CLI's local sandbox restrictions." },
]
export const CODEX_APPROVAL_POLICIES: ReadonlyArray<{ id: CodexApprovalPolicy; label: string; hint: string }> = [
  { id: "untrusted", label: "untrusted", hint: "Prompts before running commands outside trusted read-only tools." },
  { id: "on-request", label: "on-request", hint: "Default interactive mode: Codex asks when elevation is needed." },
  { id: "on-failure", label: "on-failure", hint: "Runs inside Codex sandbox first; prompts only on command failure." },
  { id: "never", label: "never", hint: "Non-interactive CI mode: never pauses for interactive approval." },
]
export const CODEX_PRECEDENCE_LAYERS = [
  { rank: 1, name: "Built-in defaults", location: "Codex CLI binary", detail: "Baseline model, workspace-write sandbox, and on-request approvals shipped with the CLI." },
  { rank: 2, name: "System config", location: "/etc/codex/config.toml", detail: "Machine-wide defaults set by OS or workstation administrators." },
  { rank: 3, name: "Managed policy", location: "Org / MDM requirements.toml", detail: "Enterprise guardrails constraining allowed models, approvals, or providers." },
  { rank: 4, name: "User config", location: "~/.codex/config.toml", detail: "Your personal global config (or %USERPROFILE%\\.codex\\config.toml on Windows)." },
  { rank: 5, name: "Standalone profile", location: "$CODEX_HOME/<name>.config.toml", detail: "Selected explicitly with codex --profile <name> for task-specific defaults." },
  { rank: 6, name: "Trusted project", location: ".codex/config.toml", detail: "Repo-checked settings loaded after trusting the folder; user-only keys are ignored." },
  { rank: 7, name: "CLI -c overrides", location: "codex -c key=value", detail: "Highest priority: single-run TOML overrides passed directly on the command line." },
] as const

export const DEFAULT_CODEX_CONFIG: CodexTomlConfig = {
  scope: "global", os: "unix", profileName: "review", model: "gpt-5.2-codex", reasoningEffort: "medium", sandboxMode: "workspace-write", approvalPolicy: "on-request",
  webSearch: true, historyPersistence: "save-all", historyMaxBytes: 1048576, projectDocMaxBytes: 32768, fallbackFilenames: ["AGENTS.md"],
  useCustomProvider: false, providerId: "openrouter", providerName: "OpenRouter", providerBaseUrl: "https://openrouter.ai/api/v1", providerEnvKey: "OPENROUTER_API_KEY",
}
export const CODEX_PRESETS: ReadonlyArray<{ id: string; label: string; description: string; config: CodexTomlConfig }> = [
  { id: "daily-coding", label: "Daily Workspace Coding", description: "Balanced workspace-write Codex sandbox, on-request approval, and AGENTS.md fallback.", config: DEFAULT_CODEX_CONFIG },
  { id: "readonly-reviewer", label: "Safe Read-Only Reviewer", description: "Read-only Codex CLI sandbox with untrusted approval for PR audits and triage.", config: { ...DEFAULT_CODEX_CONFIG, scope: "profile", profileName: "pr-review", reasoningEffort: "high", sandboxMode: "read-only", approvalPolicy: "untrusted", webSearch: false } },
  { id: "openrouter-gateway", label: "Custom OpenRouter / Gateway (Responses API)", description: "Custom [model_providers.*] using wire_api = \"responses\" and env_key (no plaintext keys).", config: { ...DEFAULT_CODEX_CONFIG, model: "openai/gpt-5.2-codex", useCustomProvider: true } },
  { id: "local-proxy-high", label: "Local Proxy / High Reasoning", description: "xhigh reasoning pointed at a local Responses-compatible gateway with history disabled.", config: { ...DEFAULT_CODEX_CONFIG, reasoningEffort: "xhigh", historyPersistence: "none", useCustomProvider: true, providerId: "local_gateway", providerName: "Local Gateway", providerBaseUrl: "http://127.0.0.1:4000/v1", providerEnvKey: "LOCAL_GATEWAY_KEY" } },
]

const escToml = (s: string) => JSON.stringify(s)
const safeId = (s: string, fb: string) => s.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+/, "").replace(/_+$/, "") || fb
const VALID_ENUMS: Record<string, readonly string[]> = { sandbox_mode: CODEX_SANDBOX_MODES.map((m) => m.id), approval_policy: CODEX_APPROVAL_POLICIES.map((a) => a.id), model_reasoning_effort: CODEX_REASONING_LEVELS, persistence: ["save-all", "none"] }

export function getCodexFilePath(scope: CodexScope, os: CodexOs, profileName: string) {
  if (scope === "project") return { path: ".codex/config.toml", filename: "config.toml", launchCmd: "codex" }
  if (scope === "profile") { const c = safeId(profileName, "review"); return { path: `$CODEX_HOME/${c}.config.toml`, filename: `${c}.config.toml`, launchCmd: `codex --profile ${c}` } }
  return { path: os === "windows" ? "%USERPROFILE%\\.codex\\config.toml" : "~/.codex/config.toml", filename: "config.toml", launchCmd: "codex" }
}

export function buildCodexToml(config: CodexTomlConfig): { toml: string; strippedKeys: string[] } {
  const strippedKeys: string[] = []
  const lines = [
    CODEX_SCHEMA_HEADER, `model = ${escToml(config.model.trim() || "gpt-5.2-codex")}`, `model_reasoning_effort = ${escToml(config.reasoningEffort)}`,
    `sandbox_mode = ${escToml(config.sandboxMode)}`, `approval_policy = ${escToml(config.approvalPolicy)}`, `project_doc_max_bytes = ${Math.max(4096, Math.round(config.projectDocMaxBytes))}`,
    ...(config.fallbackFilenames.length ? [`project_doc_fallback_filenames = [${config.fallbackFilenames.map(escToml).join(", ")}]`] : []),
  ]
  if (config.useCustomProvider) {
    if (config.scope === "project") strippedKeys.push("model_provider", "[model_providers.*]")
    else {
      const pid = safeId(config.providerId, "custom")
      lines.push(`model_provider = ${escToml(pid)}`, "", `[model_providers.${pid}]`, `name = ${escToml(config.providerName.trim() || pid)}`, `base_url = ${escToml(config.providerBaseUrl.trim() || "https://api.openai.com/v1")}`, `env_key = ${escToml(config.providerEnvKey.trim() || "OPENAI_API_KEY")}`, 'wire_api = "responses"')
    }
  }
  lines.push("", "[tools]", `web_search = ${config.webSearch ? "true" : "false"}`, "", "[history]", `persistence = ${escToml(config.historyPersistence)}`, `max_bytes = ${Math.max(0, Math.round(config.historyMaxBytes))}`)
  return { toml: `${lines.join("\n")}\n`, strippedKeys }
}

export const CODEX_VALIDATION_SAMPLES: ReadonlyArray<{ id: string; label: string; description: string; scope: "global" | "project"; content: string }> = [
  { id: "broken-startup", label: "Broken config (wire_api chat + sk- key + inline profile)", scope: "global", description: "Reproduces 'codex configuration could not be loaded' with deprecated wire_api, inline [profiles.*], enum typos, and plaintext key.", content: `model = "gpt-5.2-codex"\nsandbox_mode = "workspace_write"\napproval_policy = "on_request"\nmodel_provider = "gateway"\n\n[model_providers.gateway]\nname = "Company Gateway"\nbase_url = "https://gateway.example.com/v1"\napi_key = "sk-proj-demo1234567890abcdef123456"\nwire_api = "chat"\n\n[profiles.review]\nmodel = "gpt-5.2-codex"\nsandbox_mode = "read-only"\napproval_policy = "untrusted"\n` },
  { id: "project-forbidden", label: "Project .codex/config.toml with forbidden user keys", scope: "project", description: "Contains model_provider, auth, notify, and otel keys blocked or ignored inside project repos.", content: `${CODEX_SCHEMA_HEADER}\nmodel = "gpt-5.2-codex"\nsandbox_mode = "workspace-write"\napproval_policy = "on-request"\nmodel_provider = "openrouter"\nnotify = ["terminal-notifier"]\n\n[auth]\nmethod = "apikey"\n\n[otel]\nenabled = true\n` },
  { id: "clean-config", label: "Valid modern config.toml", scope: "global", description: "Clean config with official schema header, Responses API provider, and AGENTS.md fallback.", content: buildCodexToml(CODEX_PRESETS[2].config).toml },
]

function scanTomlLine(line: string): { clean: string; unclosedQuote: boolean; unclosedBracket: boolean } {
  let quote: string | null = null, brackets = 0
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote) { if (ch === "\\" && quote === '"') i += 1; else if (ch === quote) quote = null }
    else if (ch === '"' || ch === "'") quote = ch
    else if (ch === "#") return { clean: line.slice(0, i).trim(), unclosedQuote: false, unclosedBracket: brackets !== 0 }
    else if (ch === "[") brackets += 1
    else if (ch === "]") brackets -= 1
  }
  return { clean: line.trim(), unclosedQuote: quote !== null, unclosedBracket: brackets !== 0 }
}

const isForbiddenProjectSection = (sec: string) => sec === "auth" || sec === "otel" || sec.startsWith("model_providers")

export function validateCodexToml(raw: string, targetScope: "global" | "project" = "global") {
  const lines = raw.split(/\r?\n/), checks: AuditCheck[] = [], extractedProfiles: CodexExtractedProfile[] = [], syntaxErrors: string[] = [], enumTypos: string[] = [], forbiddenFound = new Set<string>()
  let score = 100, canAutoFix = false, hasWireApiChat = false, currentProfile: { name: string; lines: string[] } | null = null
  const flushProfile = () => { if (currentProfile) { extractedProfiles.push({ name: currentProfile.name, path: `$CODEX_HOME/${currentProfile.name}.config.toml`, content: `${CODEX_SCHEMA_HEADER}\n${currentProfile.lines.join("\n")}\n` }); currentProfile = null } }
  for (let idx = 0; idx < lines.length; idx += 1) {
    const { clean, unclosedQuote, unclosedBracket } = scanTomlLine(lines[idx])
    if (unclosedQuote) syntaxErrors.push(`Line ${idx + 1}: unclosed string quote`)
    if (unclosedBracket) syntaxErrors.push(`Line ${idx + 1}: unclosed bracket`)
    if (!clean) continue
    if (clean.startsWith("[")) {
      if (!clean.endsWith("]")) { syntaxErrors.push(`Line ${idx + 1}: unclosed [table] header`); continue }
      let sec = clean
      while (sec.startsWith("[")) sec = sec.slice(1)
      while (sec.endsWith("]")) sec = sec.slice(0, -1)
      sec = sec.trim()
      flushProfile()
      if (sec.startsWith("profiles.")) currentProfile = { name: safeId(sec.slice(9), "profile"), lines: [] }
      if (targetScope === "project" && isForbiddenProjectSection(sec)) forbiddenFound.add(`[${sec}]`)
      continue
    }
    const eq = clean.indexOf("=")
    if (eq <= 0) { syntaxErrors.push(`Line ${idx + 1}: expected key = value assignment`); continue }
    const key = clean.slice(0, eq).trim(), val = clean.slice(eq + 1).trim(), unquoted = val.replace(/^["']|["']$/g, ""), allowed = VALID_ENUMS[key]
    if (!val) syntaxErrors.push(`Line ${idx + 1}: missing value for ${key}`)
    if (currentProfile) currentProfile.lines.push(clean)
    if (key === "wire_api" && unquoted === "chat") hasWireApiChat = true
    if (targetScope === "project" && (CODEX_FORBIDDEN_PROJECT_KEYS as readonly string[]).includes(key)) forbiddenFound.add(key)
    if (allowed && !allowed.includes(unquoted)) enumTypos.push(`${key} = ${val} (expected ${allowed.join(" | ")})`)
  }
  flushProfile()
  const secrets = detectSecretLabels(raw), add = (id: string, status: AuditCheck["status"], penalty: number, title: string, detail: string, fix?: string) => { score -= penalty; checks.push({ id, status, title, detail, fix }) }
  add("toml-syntax", syntaxErrors.length ? "error" : "pass", syntaxErrors.length ? 30 : 0, syntaxErrors.length ? "TOML syntax error" : "Valid TOML syntax", syntaxErrors.length ? syntaxErrors.slice(0, 2).join("; ") : "Headers, quotes, and key/value assignments parse cleanly.", syntaxErrors.length ? "Close quotes, brackets, and verify key = value syntax." : undefined)
  if (hasWireApiChat) { canAutoFix = true; add("wire-api", "error", 25, 'Deprecated wire_api = "chat"', 'Recent Codex CLI releases reject wire_api = "chat" with "codex configuration could not be loaded".', 'Change wire_api = "chat" to wire_api = "responses".') } else add("wire-api", "pass", 0, "Responses wire_api compatible", 'No deprecated wire_api = "chat" entries found.')
  if (extractedProfiles.length) { canAutoFix = true; add("inline-profiles", "warning", 15, `Legacy inline [profiles.*] (${extractedProfiles.length})`, `Inline [profiles.${extractedProfiles.map((p) => p.name).join(", ")}] should move to standalone $CODEX_HOME/<name>.config.toml files.`, "Click Auto-Fix to split each profile into a standalone file.") } else add("inline-profiles", "pass", 0, "No legacy inline [profiles.*]", "Uses standalone profile files rather than deprecated inline tables.")
  if (forbiddenFound.size) { canAutoFix = true; add("project-keys", "error", 20, "User-only keys in project .codex/config.toml", `Found ${[...forbiddenFound].join(", ")} — Codex ignores or rejects user/auth/provider keys in repo configs.`, "Move model_provider, auth, notify, and otel to ~/.codex/config.toml.") } else add("project-keys", "pass", 0, targetScope === "project" ? "Project-scope keys clean" : "Global scope compatible", targetScope === "project" ? "No forbidden user-only keys detected for .codex/config.toml." : "Scope allows global provider and auth settings.")
  if (enumTypos.length) { canAutoFix = true; add("enum-values", "error", 20, "Invalid or misspelled enum value", enumTypos.join("; "), "Use kebab-case values like workspace-write and on-request.") } else add("enum-values", "pass", 0, "Valid Codex enum values", "sandbox_mode, approval_policy, reasoning effort, and history match schema.")
  if (secrets.length) { canAutoFix = true; add("plaintext-secret", "error", 30, "Plaintext API key detected", `Detected ${secrets.join(", ")} directly inside config.toml.`, 'Replace hardcoded keys with env_key = "OPENAI_API_KEY" and export in shell.') } else add("plaintext-secret", "pass", 0, "No hardcoded secrets", "No plaintext sk-... keys or credentials detected.")
  if (!raw.includes("#:schema")) { canAutoFix = true; add("schema-header", "warning", 5, "Missing #:schema directive", "Adding the official Codex JSON schema header unlocks IDE autocomplete.", `Prepend ${CODEX_SCHEMA_HEADER} at line 1.`) }

  const finalScore = clampScore(score), errs = checks.filter((c) => c.status === "error").length, warns = checks.filter((c) => c.status === "warning").length
  return { score: finalScore, grade: gradeFromScore(finalScore) as AuditGrade, summary: errs ? `${errs} error${errs > 1 ? "s" : ""} will break Codex startup` : warns ? `Ready with ${warns} recommended fix${warns > 1 ? "es" : ""}` : "Ready for Codex CLI", lineCount: lines.length, checks, canAutoFix, extractedProfiles }
}

export function autoFixCodexToml(raw: string, targetScope: "global" | "project" = "global") {
  const report = validateCodexToml(raw, targetScope), out: string[] = []
  let skip = false
  for (const rawLine of raw.split(/\r?\n/)) {
    const { clean } = scanTomlLine(rawLine)
    if (clean.startsWith("[") && clean.endsWith("]")) {
      const sec = clean.slice(1, -1).trim()
      skip = sec.startsWith("profiles.") || (targetScope === "project" && isForbiddenProjectSection(sec))
      if (!skip) out.push(rawLine)
      continue
    }
    if (skip) continue
    const eq = clean.indexOf("=")
    if (eq > 0) {
      const key = clean.slice(0, eq).trim()
      if (targetScope === "project" && (CODEX_FORBIDDEN_PROJECT_KEYS as readonly string[]).includes(key)) continue
      if (key === "wire_api") { out.push('wire_api = "responses"'); continue }
      if (key === "api_key" || detectSecretLabels(rawLine).length > 0) { out.push('env_key = "OPENAI_API_KEY"'); continue }
      if (key in VALID_ENUMS && key !== "model_reasoning_effort") { const n = clean.slice(eq + 1).trim().replace(/^["']|["']$/g, "").replace(/_/g, "-"); out.push(`${key} = ${escToml(VALID_ENUMS[key].includes(n) ? n : VALID_ENUMS[key][0])}`); continue }
    }
    out.push(rawLine)
  }
  const body = out.join("\n").replace(/\n{3,}/g, "\n\n").trim()
  return { fixed: body.startsWith("#:schema") ? `${body}\n` : `${CODEX_SCHEMA_HEADER}\n${body}\n`, profiles: report.extractedProfiles }
}

export function buildCodexCliOverride(o: { profile?: string; model?: string; reasoningEffort?: CodexReasoningEffort; sandboxMode?: CodexSandboxMode; approvalPolicy?: CodexApprovalPolicy; webSearch?: boolean }): string {
  return ["codex", ...(o.profile?.trim() ? [`--profile ${safeId(o.profile, "review")}`] : []), ...(o.model?.trim() ? [`-c model=${escToml(o.model.trim())}`] : []), ...(o.reasoningEffort ? [`-c model_reasoning_effort=${escToml(o.reasoningEffort)}`] : []), ...(o.sandboxMode ? [`-c sandbox_mode=${escToml(o.sandboxMode)}`] : []), ...(o.approvalPolicy ? [`-c approval_policy=${escToml(o.approvalPolicy)}`] : []), ...(o.webSearch !== undefined ? [`-c tools.web_search=${o.webSearch ? "true" : "false"}`] : [])].join(" \\\n  ")
}

export const encodeCodexConfigToHash = (config: CodexTomlConfig) => encodeHashConfig(config)
export function decodeCodexConfigFromHash(hash: string): CodexTomlConfig | null {
  const r = decodeHashConfig(hash)
  if (!r) return null
  return { ...DEFAULT_CODEX_CONFIG, scope: r.scope === "project" || r.scope === "profile" ? r.scope : "global", os: r.os === "windows" ? "windows" : "unix", profileName: typeof r.profileName === "string" ? r.profileName : "review", model: typeof r.model === "string" ? r.model : DEFAULT_CODEX_CONFIG.model, reasoningEffort: VALID_ENUMS.model_reasoning_effort.includes(String(r.reasoningEffort)) ? (r.reasoningEffort as CodexReasoningEffort) : "medium", sandboxMode: VALID_ENUMS.sandbox_mode.includes(String(r.sandboxMode)) ? (r.sandboxMode as CodexSandboxMode) : "workspace-write", approvalPolicy: VALID_ENUMS.approval_policy.includes(String(r.approvalPolicy)) ? (r.approvalPolicy as CodexApprovalPolicy) : "on-request", webSearch: typeof r.webSearch === "boolean" ? r.webSearch : true, useCustomProvider: typeof r.useCustomProvider === "boolean" ? r.useCustomProvider : false }
}
export const buildCodexEmbedCode = () => buildToolEmbedCode("codex-config-generator", "Codex CLI config.toml Generator & Validator — Alook", "Alook Codex CLI Config Generator", 780)
