import { detectSecretLabels } from "./session-redactor"
import { clampScore, decodeHashConfig, encodeHashConfig, gradeFromScore, isRecord, type AuditCheck, type AuditGrade } from "./tool-shared"
import { buildToolEmbedCode, toolUrl } from "./tools-catalog"

export type OpenCodeFormat = "json" | "jsonc"
export type OpenCodeOsPath = "unix" | "windows" | "project"
export type OpenCodePerm = "allow" | "ask" | "deny"
type OpenCodeMcpServer = { id: string; type: "local" | "remote"; command: string; url: string; oauth: boolean; disabled: boolean }
type OpenCodeAgentCfg = { id: "build" | "plan" | "review"; label: string; enabled: boolean; edit: OpenCodePerm; bash: OpenCodePerm }
export type OpenCodeToolConfig = { format: OpenCodeFormat; osPath: OpenCodeOsPath; model: string; autoupdate: boolean; serverPort: number; providerIds: string[]; agents: OpenCodeAgentCfg[]; mcpServers: OpenCodeMcpServer[] }
export type MergeProvenanceEntry = { path: string; source: "global" | "project" | "merged"; preview: string }

export const OPENCODE_CONFIG_URL = toolUrl("opencode-config-generator")
export const OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json"
export const OPENCODE_OS_PATHS: ReadonlyArray<{ id: OpenCodeOsPath; label: string; pathFor: (fmt: OpenCodeFormat) => string }> = [
  { id: "unix", label: "macOS / Linux", pathFor: (f) => `~/.config/opencode/opencode.${f}` },
  { id: "windows", label: "Windows", pathFor: (f) => `%USERPROFILE%\\.config\\opencode\\opencode.${f}` },
  { id: "project", label: "Project Root", pathFor: (f) => `opencode.${f}` },
]
export const OPENCODE_PROVIDERS = [
  { id: "openrouter", label: "OpenRouter", pkg: "@ai-sdk/openai-compatible", baseURL: "https://openrouter.ai/api/v1", envVar: "OPENROUTER_API_KEY", modelId: "anthropic/claude-sonnet-4-5" },
  { id: "ollama", label: "Local Ollama", pkg: "@ai-sdk/openai-compatible", baseURL: "http://127.0.0.1:11434/v1", envVar: "OLLAMA_API_KEY", modelId: "qwen2.5-coder:32b" },
  { id: "litellm", label: "LiteLLM Gateway", pkg: "@ai-sdk/openai-compatible", baseURL: "http://127.0.0.1:4000/v1", envVar: "LITELLM_API_KEY", modelId: "claude-sonnet-4-5" },
  { id: "openai-compat", label: "OpenAI-Compatible", pkg: "@ai-sdk/openai-compatible", baseURL: "https://api.example.com/v1", envVar: "CUSTOM_GATEWAY_KEY", modelId: "gpt-5.2-codex" },
] as const

const BASE_AGENTS: OpenCodeAgentCfg[] = [{ id: "build", label: "Build", enabled: true, edit: "allow", bash: "ask" }, { id: "plan", label: "Plan", enabled: true, edit: "deny", bash: "deny" }, { id: "review", label: "Review", enabled: true, edit: "deny", bash: "ask" }]
const BASE_MCP: OpenCodeMcpServer[] = [{ id: "context7", type: "local", command: "npx -y @upstash/context7-mcp", url: "", oauth: false, disabled: false }, { id: "linear", type: "remote", command: "", url: "https://mcp.linear.app/mcp", oauth: true, disabled: false }]
export const DEFAULT_OPENCODE_CONFIG: OpenCodeToolConfig = { format: "json", osPath: "unix", model: "anthropic/claude-sonnet-4-5", autoupdate: true, serverPort: 4096, providerIds: [], agents: BASE_AGENTS, mcpServers: [BASE_MCP[0]] }

export const OPENCODE_PRESETS: ReadonlyArray<{ id: string; label: string; description: string; config: OpenCodeToolConfig }> = [
  { id: "standard", label: "Anthropic / OpenAI Standard", description: "Clean opencode.json with schema header, Build/Plan/Review agents, and local Context7 MCP.", config: DEFAULT_OPENCODE_CONFIG },
  { id: "hybrid-ollama", label: "OpenRouter + Local Ollama Hybrid", description: "Routes cloud models via OpenRouter and local weights via Ollama using env vars.", config: { ...DEFAULT_OPENCODE_CONFIG, format: "jsonc", model: "openrouter/anthropic/claude-sonnet-4-5", providerIds: ["openrouter", "ollama"], mcpServers: BASE_MCP } },
  { id: "team-safe", label: "Team Shared Repo Config (Safe Permissions)", description: "Project opencode.jsonc with conservative ask/deny permissions and autoupdate off.", config: { ...DEFAULT_OPENCODE_CONFIG, format: "jsonc", osPath: "project", autoupdate: false, agents: [{ id: "build", label: "Build", enabled: true, edit: "ask", bash: "ask" }, { id: "plan", label: "Plan", enabled: true, edit: "deny", bash: "deny" }, { id: "review", label: "Review", enabled: true, edit: "deny", bash: "deny" }] } },
  { id: "readonly-review", label: "Read-Only Review Agent + MCP", description: "Locks edits and shell access while keeping local & remote OAuth MCP servers ready.", config: { ...DEFAULT_OPENCODE_CONFIG, model: "openai/gpt-5.2-codex", agents: [{ id: "build", label: "Build", enabled: false, edit: "deny", bash: "deny" }, { id: "plan", label: "Plan", enabled: true, edit: "deny", bash: "deny" }, { id: "review", label: "Review", enabled: true, edit: "deny", bash: "deny" }], mcpServers: BASE_MCP } },
]

const isSafeKey = (k: string) => k !== "__proto__" && k !== "constructor" && k !== "prototype"
const safeObj = (): Record<string, unknown> => Object.create(null) as Record<string, unknown>
const getMcpServers = (obj: Record<string, unknown>) => (isRecord(obj.mcp) && isRecord(obj.mcp.servers) ? obj.mcp.servers : isRecord(obj.mcp) ? obj.mcp : null)

export function stripJsoncToJson(raw: string): { json: string; removedComments: number; removedTrailingCommas: number; error?: string } {
  let nc = "", inStr = false, esc = false, inLine = false, inBlock = false, removedComments = 0
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i], next = raw[i + 1]
    if (inLine) { if (ch === "\n") { inLine = false; nc += "\n" } continue }
    if (inBlock) { if (ch === "*" && next === "/") { inBlock = false; i += 1 } else if (ch === "\n") nc += "\n"; continue }
    if (inStr) { nc += ch; if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue }
    if (ch === '"') { inStr = true; nc += ch; continue }
    if (ch === "/" && next === "/") { inLine = true; removedComments += 1; i += 1; continue }
    if (ch === "/" && next === "*") { inBlock = true; removedComments += 1; i += 1; continue }
    nc += ch
  }
  let out = "", removedTrailingCommas = 0
  inStr = false; esc = false
  for (let i = 0; i < nc.length; i += 1) {
    const ch = nc[i]
    if (inStr) { out += ch; if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue }
    if (ch === '"') { inStr = true; out += ch; continue }
    if (ch === ",") {
      let j = i + 1
      while (j < nc.length && (nc[j] === " " || nc[j] === "\t" || nc[j] === "\r" || nc[j] === "\n")) j += 1
      if (nc[j] === "}" || nc[j] === "]") { removedTrailingCommas += 1; continue }
    }
    out += ch
  }
  try { return { json: `${JSON.stringify(JSON.parse(out) as unknown, null, 2)}\n`, removedComments, removedTrailingCommas } }
  catch (err) { return { json: out, removedComments, removedTrailingCommas, error: err instanceof Error ? err.message : "Invalid JSON syntax" } }
}

export function buildOpenCodeConfig(config: OpenCodeToolConfig): string {
  const doc: Record<string, unknown> = { $schema: OPENCODE_SCHEMA_URL, model: config.model.trim() || "anthropic/claude-sonnet-4-5", autoupdate: config.autoupdate, server: { port: Math.max(1024, Math.min(65535, Math.round(config.serverPort || 4096))) } }
  const provs = OPENCODE_PROVIDERS.filter((p) => config.providerIds.includes(p.id))
  if (provs.length) doc.providers = Object.fromEntries(provs.map((s) => [s.id, { package: s.pkg, env: [s.envVar], settings: { baseURL: s.baseURL }, models: { [s.modelId]: { name: s.modelId } } }]))
  const activeAgents = config.agents.filter((a) => a.enabled)
  if (activeAgents.length) doc.agent = Object.fromEntries(activeAgents.map((a) => [a.id, { permission: { edit: a.edit, bash: a.bash } }]))
  if (config.mcpServers.length) doc.mcp = { servers: Object.fromEntries(config.mcpServers.map((s) => [s.id.trim() || "server", s.type === "remote" ? { type: "remote", url: s.url.trim() || "https://mcp.example.com/mcp", ...(s.oauth ? { oauth: {} } : {}), disabled: s.disabled } : { type: "local", command: s.command.trim().split(/\s+/).filter(Boolean), disabled: s.disabled }])) }
  const strict = JSON.stringify(doc, null, 2)
  if (config.format === "json") return `${strict}\n`
  const commented = strict.replace(`"$schema": "${OPENCODE_SCHEMA_URL}",`, `"$schema": "${OPENCODE_SCHEMA_URL}", // IDE autocomplete & schema check`).replace(`"model": ${JSON.stringify(doc.model)},`, `"model": ${JSON.stringify(doc.model)}, // Always use provider/model-id format`).replace('"mcp": {', '// MCP servers use "disabled": false (not "enabled") and array commands\n  "mcp": {')
  return `// OpenCode configuration (JSONC — comments allowed locally; convert to strict .json for jq/CI)\n${commented}\n`
}

export const OPENCODE_LINT_SAMPLES: ReadonlyArray<{ id: string; label: string; description: string; content: string }> = [
  { id: "broken-jsonc", label: "Broken JSONC (enabled, string command, https://, sk- key)", description: "Comments + trailing commas + URLs + 'enabled' typo + string command + missing type + plaintext key.", content: `{\n  // Team OpenCode config with comments and URLs\n  "model": "claude-sonnet-4-5",\n  "providers": {\n    "openrouter": {\n      /* Keep https:// intact when stripping comments */\n      "package": "@ai-sdk/openai-compatible",\n      "settings": { "baseURL": "https://openrouter.ai/api/v1", "apiKey": "sk-proj-demo1234567890abcdef123456" },\n    },\n  },\n  "mcp": {\n    "servers": {\n      "context7": { "command": "npx -y @upstash/context7-mcp", "enabled": true },\n      "linear": { "url": "https://mcp.linear.app/mcp", "enabled": false, },\n    },\n  },\n}\n` },
  { id: "clean-jsonc", label: "Valid opencode.jsonc with comments", description: "Valid JSONC ready to convert cleanly to strict JSON for jq or CI pipelines.", content: buildOpenCodeConfig(OPENCODE_PRESETS[1].config) },
]

export const OPENCODE_MERGE_SAMPLES = {
  global: `{\n  "$schema": "https://opencode.ai/config.json",\n  "model": "anthropic/claude-sonnet-4-5",\n  "autoupdate": true,\n  "server": { "port": 4096 },\n  "providers": { "openrouter": { "env": ["OPENROUTER_API_KEY"], "settings": { "baseURL": "https://openrouter.ai/api/v1" } } },\n  "mcp": { "servers": { "context7": { "type": "local", "command": ["npx", "-y", "@upstash/context7-mcp"], "disabled": false } } }\n}\n`,
  project: `{\n  // Project overrides model and adds a repo-specific remote MCP\n  "model": "openai/gpt-5.2-codex",\n  "agent": { "review": { "permission": { "edit": "deny", "bash": "deny" } } },\n  "mcp": { "servers": { "linear": { "type": "remote", "url": "https://mcp.linear.app/mcp", "oauth": {}, "disabled": false } } }\n}\n`,
}

export function lintOpenCodeConfig(raw: string) {
  const stripped = stripJsoncToJson(raw), lineCount = raw ? raw.split(/\r?\n/).length : 0, checks: AuditCheck[] = []
  let score = 100, canAutoFix = false
  const add = (id: string, status: AuditCheck["status"], penalty: number, title: string, detail: string, fix?: string) => { score -= penalty; checks.push({ id, status, title, detail, fix }) }
  if (stripped.error) { add("json-syntax", "error", 60, "Invalid JSON / JSONC syntax", stripped.error, "Fix missing commas, quotes, or brackets before loading in OpenCode."); return { score: 40, grade: "D" as AuditGrade, summary: "Syntax error prevents parsing", lineCount, checks, canAutoFix: false, strictJson: "", removedComments: stripped.removedComments, removedTrailingCommas: stripped.removedTrailingCommas } }
  const parsed: unknown = JSON.parse(stripped.json)
  if (!isRecord(parsed)) { add("root-object", "error", 50, "Root must be a JSON object", "opencode.json must start with `{ ... }` at the top level."); return { score: 50, grade: "D" as AuditGrade, summary: "Root value is not an object", lineCount, checks, canAutoFix: false, strictJson: stripped.json, removedComments: stripped.removedComments, removedTrailingCommas: stripped.removedTrailingCommas } }

  const hadJsonc = stripped.removedComments > 0 || stripped.removedTrailingCommas > 0
  add("json-syntax", "pass", 0, hadJsonc ? "Valid JSONC (ready for strict JSON)" : "Valid strict JSON", hadJsonc ? `Parsed cleanly after stripping ${stripped.removedComments} comment(s) and ${stripped.removedTrailingCommas} trailing comma(s) while preserving URLs.` : "Parses cleanly as strict JSON.")
  if (parsed.$schema !== OPENCODE_SCHEMA_URL) { canAutoFix = true; add("schema", "warning", 10, "Missing $schema property", `Expected "$schema": "${OPENCODE_SCHEMA_URL}".`, "Click Auto-Fix to inject the official OpenCode schema URL.") } else add("schema", "pass", 0, "Official $schema configured", "Editor autocomplete and schema checks are enabled.")
  if (typeof parsed.model === "string" && !parsed.model.includes("/")) { canAutoFix = true; add("model-prefix", "error", 20, "Model missing provider/ prefix", `"${parsed.model}" must include a provider prefix such as "anthropic/${parsed.model}".`, 'Use "provider/model-id" format.') } else add("model-prefix", "pass", 0, "Valid provider/model-id format", "Model identifier includes a provider prefix.")

  const mcpRoot = getMcpServers(parsed), enabledBugs: string[] = [], cmdBugs: string[] = [], typeBugs: string[] = []
  if (mcpRoot) for (const [id, e] of Object.entries(mcpRoot)) { if (!isRecord(e)) continue; if ("enabled" in e) enabledBugs.push(id); if (typeof e.command === "string") cmdBugs.push(id); if (e.type !== "local" && e.type !== "remote") typeBugs.push(id) }
  if (enabledBugs.length) { canAutoFix = true; add("mcp-enabled", "error", 20, 'Uses "enabled" instead of "disabled"', `MCP server(s) ${enabledBugs.join(", ")} set "enabled" — OpenCode expects "disabled": false/true.`, 'Replace "enabled": true with "disabled": false.') } else add("mcp-enabled", "pass", 0, 'MCP uses "disabled" flag correctly', 'No invalid "enabled" keys found on MCP servers.')
  if (cmdBugs.length) { canAutoFix = true; add("mcp-command", "error", 20, "MCP command is a string instead of array", `Server(s) ${cmdBugs.join(", ")} pass a flat string instead of ["npx", "-y", "..."].`, "Split command into a JSON string array.") } else add("mcp-command", "pass", 0, "MCP command arrays valid", "Local MCP commands use string arrays.")
  if (typeBugs.length) { canAutoFix = true; add("mcp-type", "error", 15, 'Missing MCP server "type"', `Server(s) ${typeBugs.join(", ")} omit "type": "local" or "remote".`, 'Add explicit "type": "local" or "type": "remote".') } else add("mcp-type", "pass", 0, 'MCP server "type" declared', 'Every MCP server declares "local" or "remote".')

  const secrets = detectSecretLabels(stripped.json)
  if (secrets.length) { canAutoFix = true; add("plaintext-key", "error", 30, "Plaintext API key detected", `Found ${secrets.join(", ")} inside config JSON.`, 'Move hardcoded keys to env: ["API_KEY_VAR"] on the provider.') } else add("plaintext-key", "pass", 0, "No hardcoded API keys", "No plaintext credentials found in config.")

  const finalScore = clampScore(score), errs = checks.filter((c) => c.status === "error").length
  return { score: finalScore, grade: gradeFromScore(finalScore) as AuditGrade, summary: errs ? `${errs} fatal issue${errs > 1 ? "s" : ""} found` : canAutoFix ? "Valid with minor schema fix available" : "Ready for OpenCode", lineCount, checks, canAutoFix, strictJson: stripped.json, removedComments: stripped.removedComments, removedTrailingCommas: stripped.removedTrailingCommas }
}

export function autoFixOpenCodeConfig(raw: string): string {
  const stripped = stripJsoncToJson(raw)
  if (stripped.error) return raw
  const parsed: unknown = JSON.parse(stripped.json)
  if (!isRecord(parsed)) return stripped.json
  const out: Record<string, unknown> = { $schema: OPENCODE_SCHEMA_URL, ...parsed }
  if (typeof out.model === "string" && !out.model.includes("/")) out.model = out.model.startsWith("gpt") || out.model.startsWith("o3") ? `openai/${out.model}` : `anthropic/${out.model}`
  const providers = isRecord(out.providers) ? out.providers : isRecord(out.provider) ? out.provider : null
  if (providers) for (const [pid, pval] of Object.entries(providers)) {
    if (!isRecord(pval)) continue
    const cfg = isRecord(pval.settings) ? pval.settings : isRecord(pval.options) ? pval.options : null
    for (const k of ["apiKey", "api_key"] as const) if (cfg && typeof cfg[k] === "string" && detectSecretLabels(cfg[k]).length > 0) { delete cfg[k]; if (!Array.isArray(pval.env)) pval.env = [`${pid.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`] }
  }
  const mcpRoot = getMcpServers(out)
  if (mcpRoot) for (const e of Object.values(mcpRoot)) {
    if (!isRecord(e)) continue
    if ("enabled" in e) { e.disabled = !Boolean(e.enabled); delete e.enabled }
    if (typeof e.command === "string") e.command = e.command.trim().split(/\s+/).filter(Boolean)
    if (e.type !== "local" && e.type !== "remote") e.type = typeof e.url === "string" ? "remote" : "local"
  }
  return `${JSON.stringify(out, null, 2)}\n`
}

function deepMergeWithProvenance(gObj: Record<string, unknown>, pObj: Record<string, unknown>, prefix = ""): { merged: Record<string, unknown>; entries: MergeProvenanceEntry[] } {
  const merged = safeObj(), entries: MergeProvenanceEntry[] = []
  for (const key of new Set([...Object.keys(gObj), ...Object.keys(pObj)])) {
    if (!isSafeKey(key)) continue
    const path = prefix ? `${prefix}.${key}` : key, hasG = Object.hasOwn(gObj, key), hasP = Object.hasOwn(pObj, key), gv = gObj[key], pv = pObj[key]
    if (hasG && hasP && isRecord(gv) && isRecord(pv)) { const nested = deepMergeWithProvenance(gv, pv, path); merged[key] = nested.merged; entries.push(...nested.entries) }
    else if (hasP) { merged[key] = pv; entries.push({ path, source: hasG ? "merged" : "project", preview: JSON.stringify(pv) }) }
    else { merged[key] = gv; entries.push({ path, source: "global", preview: JSON.stringify(gv) }) }
  }
  return { merged, entries }
}

export function mergeOpenCodeConfigs(globalRaw: string, projectRaw: string) {
  const g = stripJsoncToJson(globalRaw.trim() || "{}"), p = stripJsoncToJson(projectRaw.trim() || "{}")
  if (g.error || p.error) return { mergedJson: "", entries: [] as MergeProvenanceEntry[], error: g.error ? `Global config error: ${g.error}` : `Project config error: ${p.error}` }
  const gObj: unknown = JSON.parse(g.json), pObj: unknown = JSON.parse(p.json)
  if (!isRecord(gObj) || !isRecord(pObj)) return { mergedJson: "", entries: [] as MergeProvenanceEntry[], error: "Both global and project configs must be JSON objects." }
  const res = deepMergeWithProvenance(gObj, pObj)
  return { mergedJson: `${JSON.stringify(res.merged, null, 2)}\n`, entries: res.entries }
}

export const encodeOpenCodeConfigToHash = (c: OpenCodeToolConfig) => encodeHashConfig({ format: c.format, osPath: c.osPath, model: c.model, autoupdate: c.autoupdate, serverPort: c.serverPort, providerIds: c.providerIds })
export function decodeOpenCodeConfigFromHash(hash: string): OpenCodeToolConfig | null {
  const r = decodeHashConfig(hash)
  return r ? { ...DEFAULT_OPENCODE_CONFIG, format: r.format === "jsonc" ? "jsonc" : "json", osPath: r.osPath === "windows" || r.osPath === "project" ? r.osPath : "unix", model: typeof r.model === "string" ? r.model : DEFAULT_OPENCODE_CONFIG.model, autoupdate: typeof r.autoupdate === "boolean" ? r.autoupdate : true, serverPort: typeof r.serverPort === "number" ? r.serverPort : 4096, providerIds: Array.isArray(r.providerIds) ? r.providerIds.map(String) : [] } : null
}
export const buildOpenCodeEmbedCode = () => buildToolEmbedCode("opencode-config-generator", "OpenCode opencode.json Config Builder & Linter — Alook", "Alook OpenCode Config Builder", 780)
