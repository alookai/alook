import { SECRET_RULES, hasHardcodedSecretValue } from "./session-redactor"
import { clampScore, gradeFromScore, isRecord, type AuditCheck, type AuditGrade } from "./tool-shared"
import { buildToolEmbedCode } from "./tools-catalog"

type McpFormatId = "claude-code" | "codex" | "cursor" | "opencode" | "vscode"
export type McpOutputId = McpFormatId | "cli"
export type McpCliScope = "local" | "project" | "user"
export type McpCliOptions = { scope?: McpCliScope; mode?: "add" | "add-json"; windowsCmd?: boolean }
type McpTransport = "stdio" | "http" | "sse"
export type McpServerEntry = { name: string; transport: McpTransport; command?: string; args?: string[]; url?: string; env?: Record<string, string>; headers?: Record<string, string> }
export type McpParseResult = { detectedFormat: McpOutputId | "unknown"; servers: McpServerEntry[]; error?: string; rawRootKey?: string }
export type McpAuditReport = { score: number; grade: AuditGrade; summary: string; secretCount: number; checks: AuditCheck[] }

export const MCP_OUTPUT_TABS: readonly { id: McpOutputId; label: string; filename: string; repoPath: string; mime: string }[] = [
  { id: "claude-code", label: "Claude Code", filename: "mcp.json", repoPath: ".mcp.json", mime: "application/json;charset=utf-8" },
  { id: "codex", label: "Codex TOML", filename: "config.toml", repoPath: "~/.codex/config.toml", mime: "text/plain;charset=utf-8" },
  { id: "cursor", label: "Cursor", filename: "mcp.json", repoPath: ".cursor/mcp.json", mime: "application/json;charset=utf-8" },
  { id: "opencode", label: "OpenCode", filename: "opencode.json", repoPath: "opencode.json", mime: "application/json;charset=utf-8" },
  { id: "vscode", label: "VS Code", filename: "mcp.json", repoPath: ".vscode/mcp.json", mime: "application/json;charset=utf-8" },
  { id: "cli", label: "CLI commands", filename: "claude-mcp-add.sh", repoPath: "claude mcp add", mime: "text/plain;charset=utf-8" },
] as const

const isSafeKey = (k: string) => k !== "__proto__" && k !== "constructor" && k !== "prototype"
const safeRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>
const toStrArr = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map(String).filter(Boolean) : undefined)
const toStrMap = (v: unknown): Record<string, string> | undefined => {
  if (!isRecord(v)) return undefined
  const out = safeRecord<string>()
  for (const [k, val] of Object.entries(v)) if (isSafeKey(k) && val != null) out[k] = String(val)
  return Object.keys(out).length ? out : undefined
}

function unquoteToml(raw: string): string {
  const s = raw.trim()
  if (s.startsWith('"') && s.endsWith('"')) { try { return String(JSON.parse(s)) } catch { return s.slice(1, -1) } }
  return s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1) : s
}

function walkUnquoted(text: string, onChar: (ch: string, i: number) => boolean | void) {
  let quote: string | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\" && quote === '"') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (onChar(ch, i) === false) return
  }
}

function stripComment(line: string): string {
  let cut = line.length
  walkUnquoted(line, (ch, i) => { if (ch === "#") { cut = i; return false } })
  return line.slice(0, cut)
}

function splitUnquoted(text: string, delim: string, nest = false): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  walkUnquoted(text, (ch, i) => {
    if (nest && (ch === "[" || ch === "{")) depth += 1
    else if (nest && (ch === "]" || ch === "}")) depth = Math.max(0, depth - 1)
    else if (ch === delim && depth === 0) { parts.push(text.slice(start, i)); start = i + 1 }
  })
  return [...parts, text.slice(start)]
}

function parseTomlValue(raw: string): unknown {
  const s = raw.trim()
  if (!s) return ""
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return unquoteToml(s)
  if (s === "true" || s === "false") return s === "true"
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s)
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim()
    return inner ? splitUnquoted(inner, ",", true).map(parseTomlValue).filter((x) => x !== "") : []
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const obj = safeRecord<unknown>()
    const inner = s.slice(1, -1).trim()
    if (inner) {
      for (const pair of splitUnquoted(inner, ",", true)) {
        const eq = pair.indexOf("=")
        const key = eq > 0 ? unquoteToml(pair.slice(0, eq)) : ""
        if (key && isSafeKey(key)) obj[key] = parseTomlValue(pair.slice(eq + 1))
      }
    }
    return obj
  }
  return s
}

function parseCodexToml(raw: string): McpParseResult {
  const servers = new Map<string, McpServerEntry>()
  const ensure = (name: string) => servers.get(name) ?? (servers.set(name, { name, transport: "stdio" }), servers.get(name)!)
  let current: { name: string; sub?: "env" | "http_headers" } | null = null
  let buffer = ""
  let depth = 0
  const lines: string[] = []

  for (const rawLine of raw.split(/\r?\n/)) {
    const clean = stripComment(rawLine).trim()
    if (!clean) continue
    buffer = buffer ? `${buffer} ${clean}` : clean
    walkUnquoted(clean, (ch) => { if (ch === "[") depth += 1; else if (ch === "]") depth = Math.max(0, depth - 1) })
    if (depth === 0) { lines.push(buffer); buffer = "" }
  }
  if (buffer) return { detectedFormat: "codex", servers: [], error: "Unclosed bracket in TOML config." }

  for (const line of lines) {
    if (line.startsWith("[[") && line.endsWith("]]")) { current = null; continue }
    if (line.startsWith("[") && line.endsWith("]")) {
      const segs = splitUnquoted(line.slice(1, -1), ".").map(unquoteToml).filter(Boolean)
      const name = segs[1] ?? ""
      current = segs[0] === "mcp_servers" && name && isSafeKey(name)
        ? { name, sub: segs[2] === "env" ? "env" : segs[2] === "http_headers" ? "http_headers" : undefined }
        : null
      if (current) ensure(current.name)
      continue
    }
    if (!current) continue
    const eq = line.indexOf("=")
    if (eq < 1) return { detectedFormat: "codex", servers: [], error: `Invalid TOML assignment: "${line.slice(0, 48)}"` }
    const key = unquoteToml(line.slice(0, eq))
    if (!isSafeKey(key)) continue
    const val = parseTomlValue(line.slice(eq + 1))
    const entry = ensure(current.name)
    if (current.sub === "env") entry.env = Object.assign(safeRecord<string>(), entry.env, { [key]: String(val) })
    else if (current.sub === "http_headers") entry.headers = Object.assign(safeRecord<string>(), entry.headers, { [key]: String(val) })
    else if (key === "command") { entry.command = String(val); entry.transport = "stdio" }
    else if (key === "args") entry.args = toStrArr(val)
    else if (key === "url") { entry.url = String(val); entry.transport = String(val).includes("/sse") ? "sse" : "http" }
    else if (key === "env") entry.env = toStrMap(val)
    else if (key === "http_headers" || key === "headers") entry.headers = toStrMap(val)
  }
  return { detectedFormat: "codex", servers: [...servers.values()], rawRootKey: "mcp_servers" }
}

function normalizeShellLines(raw: string): string[] {
  const out: string[] = []
  let buf = ""
  for (const rawLine of raw.split(/\r?\n/)) {
    const t = rawLine.trim()
    if (!buf && (!t || t.startsWith("#"))) continue
    const cont = t.endsWith("\\") && !t.endsWith("\\\\")
    buf = `${buf ? `${buf} ` : ""}${cont ? t.slice(0, -1).trimEnd() : t}`
    if (!cont) { out.push(buf); buf = "" }
  }
  return buf ? [...out, buf] : out
}

function tokenizeShell(line: string): string[] | { error: string } {
  const tokens: string[] = []
  let cur = "", inTok = false, quote: "'" | '"' | null = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === "'") { if (ch === "'") quote = null; else cur += ch; continue }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length && ['"', "\\", "$", "`"].includes(line[i + 1])) { cur += line[++i] }
      else if (ch === '"') quote = null
      else cur += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; inTok = true }
    else if (ch === "#" && !inTok) break
    else if (ch === "\\" && i + 1 < line.length) { cur += line[++i]; inTok = true }
    else if (ch === " " || ch === "\t") { if (inTok) { tokens.push(cur); cur = ""; inTok = false } }
    else { cur += ch; inTok = true }
  }
  if (quote) return { error: "Unclosed quote in claude mcp add command." }
  if (inTok) tokens.push(cur)
  return tokens
}

function parseJsonServerEntry(name: string, rawEntry: Record<string, unknown>, format: McpFormatId): McpServerEntry {
  if (format === "opencode") {
    if (rawEntry.type === "remote" || typeof rawEntry.url === "string") {
      const url = typeof rawEntry.url === "string" ? rawEntry.url : undefined
      return { name, transport: url?.includes("/sse") ? "sse" : "http", url, headers: toStrMap(rawEntry.headers) }
    }
    const cmd = toStrArr(rawEntry.command) ?? []
    return { name, transport: "stdio", command: cmd[0], args: cmd.slice(1), env: toStrMap(rawEntry.environment ?? rawEntry.env) }
  }
  const t = typeof rawEntry.type === "string" ? rawEntry.type.toLowerCase() : ""
  const url = typeof rawEntry.url === "string" ? rawEntry.url : undefined
  const transport: McpTransport = t === "sse" ? "sse" : t === "http" || t === "streamable-http" || (!rawEntry.command && url) ? "http" : "stdio"
  return { name, transport, command: typeof rawEntry.command === "string" ? rawEntry.command : undefined, args: toStrArr(rawEntry.args), url, env: toStrMap(rawEntry.env), headers: toStrMap(rawEntry.headers) }
}

function parseClaudeCli(raw: string): McpParseResult {
  const servers: McpServerEntry[] = []
  for (const rawLine of normalizeShellLines(raw)) {
    const clean = rawLine.startsWith("$ ") ? rawLine.slice(2).trim() : rawLine
    const tokens = tokenizeShell(clean)
    if (!Array.isArray(tokens)) return { detectedFormat: "cli", servers: [], error: tokens.error }
    if (!tokens.length) continue
    if (tokens[0] !== "claude" || tokens[1] !== "mcp" || (tokens[2] !== "add" && tokens[2] !== "add-json")) {
      return { detectedFormat: "cli", servers: [], error: `Expected "claude mcp add" or "claude mcp add-json", got "${tokens.slice(0, 3).join(" ")}".` }
    }
    const isAddJson = tokens[2] === "add-json"
    let explicitTransport: McpTransport | null = null
    const env = safeRecord<string>(), headers = safeRecord<string>(), positional: string[] = []
    let dashArgs: string[] | null = null
    for (let i = 3; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (!isAddJson && tok === "--") { dashArgs = tokens.slice(i + 1); break }
      const flagVal = (p: string) => (tok.startsWith(`${p}=`) ? tok.slice(p.length + 1) : null)
      const nextVal = () => (i + 1 < tokens.length ? tokens[++i] : "")
      if (tok === "--scope" || tok === "-s") { nextVal(); continue }
      if (flagVal("--scope") !== null) continue
      if (tok === "--transport" || tok === "-t" || flagVal("--transport") !== null) {
        const tv = (flagVal("--transport") ?? nextVal()).toLowerCase()
        explicitTransport = tv === "sse" ? "sse" : tv === "http" || tv === "streamable-http" ? "http" : "stdio"
        continue
      }
      if (tok === "-e" || tok === "--env" || flagVal("--env") !== null) {
        const pair = flagVal("--env") ?? nextVal(), eq = pair.indexOf("="), k = eq > 0 ? pair.slice(0, eq).trim() : ""
        if (k && isSafeKey(k)) env[k] = pair.slice(eq + 1)
        continue
      }
      if (tok === "-H" || tok === "--header" || flagVal("--header") !== null) {
        const pair = flagVal("--header") ?? nextVal(), colon = pair.indexOf(":"), k = colon > 0 ? pair.slice(0, colon).trim() : ""
        if (k && isSafeKey(k)) headers[k] = pair.slice(colon + 1).trim()
        continue
      }
      positional.push(tok)
    }
    const name = positional[0] ?? ""
    if (!name) return { detectedFormat: "cli", servers: [], error: `Missing server name in "${clean.slice(0, 52)}".` }
    if (!isSafeKey(name)) continue
    if (isAddJson) {
      if (!positional[1]) return { detectedFormat: "cli", servers: [], error: `Missing JSON payload for "${name}" in claude mcp add-json.` }
      let parsed: unknown
      try { parsed = JSON.parse(positional[1]) } catch { return { detectedFormat: "cli", servers: [], error: `Invalid JSON payload in claude mcp add-json for "${name}".` } }
      if (!isRecord(parsed)) return { detectedFormat: "cli", servers: [], error: `JSON payload for "${name}" must be an object.` }
      servers.push(parseJsonServerEntry(name, parsed, "claude-code"))
      continue
    }
    const remoteCandidate = positional[1]
    const isRemote = explicitTransport === "http" || explicitTransport === "sse" || (!dashArgs && Boolean(remoteCandidate && /^https?:\/\//i.test(remoteCandidate)))
    if (isRemote) servers.push({ name, transport: explicitTransport === "sse" || remoteCandidate?.includes("/sse") ? "sse" : "http", url: remoteCandidate, ...(Object.keys(headers).length ? { headers } : {}) })
    else { const argv = dashArgs ?? positional.slice(1); servers.push({ name, transport: "stdio", command: argv[0], args: argv.slice(1), ...(Object.keys(env).length ? { env } : {}) }) }
  }
  return { detectedFormat: "cli", servers, rawRootKey: "cli" }
}

const isClaudeCliSnippet = (trimmed: string) =>
  normalizeShellLines(trimmed).some((line) => {
    const clean = line.startsWith("$ ") ? line.slice(2).trim() : line
    return /^claude\s+mcp\s+add(?:-json)?(?:\s|$)/.test(clean)
  })

export function parseMcpConfig(raw: string): McpParseResult {
  const trimmed = raw.trim()
  if (!trimmed) return { detectedFormat: "unknown", servers: [] }
  if (!trimmed.startsWith("{") && isClaudeCliSnippet(trimmed)) return parseClaudeCli(trimmed)
  if (/^\[mcp_servers\./m.test(trimmed) || (!trimmed.startsWith("{") && trimmed.includes("[mcp_servers"))) return parseCodexToml(trimmed)
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) }
  catch (err) { return { detectedFormat: "unknown", servers: [], error: err instanceof Error ? `JSON syntax error: ${err.message}` : "Invalid JSON syntax." } }
  if (!isRecord(parsed)) return { detectedFormat: "unknown", servers: [], error: "Top-level config must be a JSON object, Codex TOML, or claude mcp add CLI." }

  let format: McpFormatId = "claude-code"
  let map: Record<string, unknown> | null = null
  let rawRootKey = ""
  if (isRecord(parsed.mcpServers)) {
    map = parsed.mcpServers; rawRootKey = "mcpServers"
    format = Object.values(map).some((v) => isRecord(v) && typeof v.type === "string") ? "claude-code" : "cursor"
  } else if (isRecord(parsed.servers)) { map = parsed.servers; rawRootKey = "servers"; format = "vscode" }
  else if (isRecord(parsed.mcp)) { map = parsed.mcp; rawRootKey = "mcp"; format = "opencode" }
  else return { detectedFormat: "unknown", servers: [], error: 'Missing root key ("mcpServers", "servers", "mcp", TOML [mcp_servers.*], or claude mcp add).' }

  const servers: McpServerEntry[] = []
  for (const [name, rawEntry] of Object.entries(map)) {
    if (!isSafeKey(name) || !isRecord(rawEntry)) continue
    servers.push(parseJsonServerEntry(name, rawEntry, format))
  }
  return { detectedFormat: format, servers, rawRootKey }
}

const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k))
const shellQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const STRICT_ENV_VAR_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/

export function serializeMcpConfig(servers: readonly McpServerEntry[], target: McpOutputId, cliOptions?: McpCliOptions): string {
  if (target === "codex") {
    if (!servers.length) return "# Add an MCP server or load an example to generate ~/.codex/config.toml\n"
    return servers.map((s) => {
      const k = tomlKey(s.name)
      const lines = [`[mcp_servers.${k}]`]
      if (s.transport === "stdio") {
        if (s.command) lines.push(`command = ${JSON.stringify(s.command)}`)
        if (s.args?.length) lines.push(`args = [${s.args.map((a) => JSON.stringify(a)).join(", ")}]`)
      } else if (s.url) lines.push(`url = ${JSON.stringify(s.url)}`)
      if (s.env && Object.keys(s.env).length) lines.push("", `[mcp_servers.${k}.env]`, ...Object.entries(s.env).map(([ek, ev]) => `${tomlKey(ek)} = ${JSON.stringify(ev)}`))
      if (s.headers && Object.keys(s.headers).length) lines.push("", `[mcp_servers.${k}.http_headers]`, ...Object.entries(s.headers).map(([hk, hv]) => `${tomlKey(hk)} = ${JSON.stringify(hv)}`))
      return lines.join("\n")
    }).join("\n\n") + "\n"
  }
  if (target === "cli") {
    if (!servers.length) return "# No MCP servers to generate CLI commands for.\n"
    const scope = cliOptions?.scope ?? "local"
    const scopeFlag = scope === "local" ? "" : ` --scope ${scope}`
    const isAddJson = cliOptions?.mode === "add-json"
    const windowsCmd = Boolean(cliOptions?.windowsCmd)
    return servers.map((s) => {
      const baseCmd = s.command ?? "npx"
      const baseArgs = s.args ?? []
      const stdioArgv = windowsCmd && baseCmd === "npx" ? ["cmd", "/c", "npx", ...baseArgs] : [baseCmd, ...baseArgs]
      if (isAddJson) {
        const payload = s.transport === "stdio"
          ? { type: "stdio", command: stdioArgv[0], args: stdioArgv.slice(1), ...(s.env && Object.keys(s.env).length ? { env: s.env } : {}) }
          : { type: s.transport, url: s.url ?? "", ...(s.headers && Object.keys(s.headers).length ? { headers: s.headers } : {}) }
        return `claude mcp add-json${scopeFlag} ${shellQuote(s.name)} ${shellQuote(JSON.stringify(payload))}`
      }
      if (s.transport !== "stdio") {
        if (!s.url) return `# Missing remote url for ${JSON.stringify(s.name)}`
        const headers = Object.entries(s.headers ?? {}).map(([k, v]) => `-H ${shellQuote(`${k}: ${v}`)}`).join(" ")
        return `claude mcp add${scopeFlag} --transport ${s.transport} ${shellQuote(s.name)} ${shellQuote(s.url)}${headers ? ` ${headers}` : ""}`
      }
      const envFlags: string[] = []
      const warnings: string[] = []
      for (const [k, v] of Object.entries(s.env ?? {})) {
        if (!VALID_ENV_KEY_RE.test(k)) { warnings.push(`# Skipped invalid env var name for ${JSON.stringify(s.name)}`); continue }
        envFlags.push(`-e ${k}=${STRICT_ENV_VAR_RE.test(v) ? `"${v}"` : shellQuote(v)}`)
      }
      const line = `claude mcp add${scopeFlag} ${shellQuote(s.name)}${envFlags.length ? ` ${envFlags.join(" ")}` : ""} -- ${stdioArgv.map(shellQuote).join(" ")}`
      return warnings.length ? `${warnings.join("\n")}\n${line}` : line
    }).join("\n") + "\n"
  }
  if (target === "opencode") {
    const mcp = safeRecord<unknown>()
    for (const s of servers) {
      mcp[s.name] = s.transport === "stdio"
        ? { type: "local", command: [s.command ?? "npx", ...(s.args ?? [])], ...(s.env ? { environment: s.env } : {}), enabled: true }
        : { type: "remote", url: s.url ?? "", ...(s.headers ? { headers: s.headers } : {}), enabled: true }
    }
    return JSON.stringify({ $schema: "https://opencode.ai/config.json", mcp }, null, 2) + "\n"
  }
  const map = safeRecord<unknown>()
  for (const s of servers) {
    const withType = target === "claude-code" || target === "vscode"
    map[s.name] = s.transport === "stdio"
      ? { ...(withType ? { type: "stdio" } : {}), command: s.command ?? "npx", args: s.args ?? [], ...(s.env ? { env: s.env } : {}) }
      : { ...(withType ? { type: s.transport } : {}), url: s.url ?? "", ...(s.headers ? { headers: s.headers } : {}) }
  }
  return JSON.stringify(target === "vscode" ? { servers: map } : { mcpServers: map }, null, 2) + "\n"
}

const PLACEHOLDER_RE = /^\$\{[A-Z0-9_]+\}$|^<[A-Z0-9_-]+>$|^your[-_]/i
const SENSITIVE_KEY_RE = /(TOKEN|SECRET|KEY|PASSWORD|AUTH|DSN|DATABASE_URL|CONN)/i
const DB_URL_CRED_RE = /((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/)(?!\$\{)([^:\s/@]+):([^@\s/]+)@/gi

const isHardcodedSecret = (k: string, v: string) => {
  const t = v.trim()
  return Boolean(t && !PLACEHOLDER_RE.test(t) && (hasHardcodedSecretValue(t) || (SENSITIVE_KEY_RE.test(k) && !t.includes("${") && t.length >= 10)))
}
const toEnvName = (server: string, key: string) => {
  const n = key.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_|_$/g, "").toUpperCase()
  return n.length >= 3 ? n : `${server.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}_SECRET`
}

function scrubInlineSecret(raw: string, fallbackVar: string): { text: string; changed: boolean } {
  let next = raw.replace(DB_URL_CRED_RE, "$1${DB_USER}:${DB_PASSWORD}@")
  if (hasHardcodedSecretValue(next)) {
    for (const [, pattern] of SECRET_RULES) {
      pattern.lastIndex = 0
      next = next.replace(pattern, (m) => {
        if (/^Bearer\s+/i.test(m)) return `Bearer \${${fallbackVar}}`
        const eq = m.indexOf("=")
        return eq > 0 && /^[A-Z][A-Z0-9_]+/.test(m) ? `${m.slice(0, eq + 1)}\${${fallbackVar}}` : `\${${fallbackVar}}`
      })
      pattern.lastIndex = 0
    }
  }
  return { text: next, changed: next !== raw }
}

function scrubMap(map: Record<string, string> | undefined, server: string, bearer: boolean) {
  if (!map) return { next: undefined, count: 0 }
  const next = Object.assign(safeRecord<string>(), map)
  let count = 0
  for (const [k, v] of Object.entries(next)) {
    if (!isHardcodedSecret(k, v)) continue
    const ref = `\${${toEnvName(server, k)}}`
    const rep = bearer && /^Bearer\s+/i.test(v) ? `Bearer ${ref}` : ref
    if (rep !== v) { next[k] = rep; count += 1 }
  }
  return { next, count }
}

export function sanitizeMcpConfigSecrets(raw: string): { sanitized: string; replacedCount: number } {
  const parsed = parseMcpConfig(raw)
  if (parsed.error || !parsed.servers.length) return { sanitized: raw, replacedCount: 0 }
  let replacedCount = 0
  const next = parsed.servers.map((s) => {
    const envRes = scrubMap(s.env, s.name, false)
    const hdrRes = scrubMap(s.headers, s.name, true)
    replacedCount += envRes.count + hdrRes.count
    let url = s.url
    if (url && hasHardcodedSecretValue(url)) {
      const r = scrubInlineSecret(url, toEnvName(s.name, "API_KEY"))
      if (r.changed) { url = r.text; replacedCount += 1 }
    }
    const args = s.args?.map((arg) => {
      if (!hasHardcodedSecretValue(arg)) return arg
      const r = scrubInlineSecret(arg, toEnvName(s.name, "SECRET"))
      if (r.changed) { replacedCount += 1; return r.text }
      return arg
    })
    return { ...s, env: envRes.next, headers: hdrRes.next, url, args }
  })
  return replacedCount === 0
    ? { sanitized: raw, replacedCount: 0 }
    : { sanitized: serializeMcpConfig(next, parsed.detectedFormat === "unknown" ? "claude-code" : parsed.detectedFormat), replacedCount }
}

export function auditMcpConfig(raw: string): McpAuditReport {
  if (!raw.trim()) return { score: 0, grade: "F", summary: "Paste an MCP JSON, Codex TOML, or claude mcp add CLI snippet to run diagnostics.", secretCount: 0, checks: [] }
  const parsed = parseMcpConfig(raw)
  if (parsed.error) {
    return { score: 15, grade: "F", summary: "Config could not be parsed cleanly.", secretCount: 0, checks: [{ id: "syntax", status: "error", title: "Config syntax & root structure", detail: parsed.error, fix: "Fix trailing commas, quotes, or brackets, and wrap entries under mcpServers, servers, mcp, or [mcp_servers.*]." }] }
  }
  const checks: AuditCheck[] = [{ id: "syntax", status: "pass", title: "Config syntax & root structure", detail: `Parsed ${parsed.servers.length} server(s) from ${parsed.detectedFormat} format.` }]
  let score = 100
  let secretCount = 0
  let missingFields = 0
  let windowsNpx = 0

  if (parsed.rawRootKey === "servers") {
    score -= 10
    checks.push({ id: "root-key", status: "warning", title: "VS Code `servers` root key", detail: 'This file uses VS Code\'s "servers" key, which Claude Code and Cursor ignore.', fix: 'Use the Claude Code or Cursor output tab ("mcpServers") when syncing across CLI agents.' })
  }
  for (const s of parsed.servers) {
    if (s.transport === "stdio") { if (!s.command) missingFields += 1; if (s.command === "npx") windowsNpx += 1 }
    else if (!s.url) missingFields += 1
    for (const [k, v] of Object.entries(s.env ?? {})) if (isHardcodedSecret(k, v)) secretCount += 1
    for (const [k, v] of Object.entries(s.headers ?? {})) if (isHardcodedSecret(k, v)) secretCount += 1
    for (const arg of s.args ?? []) if (hasHardcodedSecretValue(arg)) secretCount += 1
    if (s.url && hasHardcodedSecretValue(s.url)) secretCount += 1
  }
  if (secretCount > 0) { score -= Math.min(45, secretCount * 20); checks.push({ id: "secrets", status: "error", title: "Hardcoded secrets in config", detail: `Found ${secretCount} literal credential(s) in env, headers, args, or URL.`, fix: "Click Replace secrets with ${ENV_VAR} placeholders before committing or sharing." }) }
  else checks.push({ id: "secrets", status: "pass", title: "No hardcoded secrets detected", detail: "Environment variables, headers, args, and URLs use safe placeholders." })
  if (missingFields > 0) { score -= 25; checks.push({ id: "fields", status: "error", title: "Missing required command or url", detail: `${missingFields} server entry is missing a stdio command or remote url.`, fix: "Add command + args for stdio servers or url for HTTP/SSE servers." }) }
  else checks.push({ id: "fields", status: "pass", title: "Required transport fields present", detail: "Every server defines a valid stdio command or remote endpoint." })
  if (windowsNpx > 0) { score -= 10; checks.push({ id: "win-npx", status: "warning", title: "Windows npx compatibility note", detail: `${windowsNpx} server(s) invoke bare "npx", which fails on Windows native shells without cmd /c.`, fix: 'On Windows teammates\' machines, wrap as command: "cmd", args: ["/c", "npx", ...].' }) }
  const finalScore = clampScore(score)
  return { score: finalScore, grade: gradeFromScore(finalScore), summary: finalScore >= 90 ? "Clean, portable MCP configuration ready to share." : finalScore >= 60 ? "Valid config with portability or hygiene warnings." : "Fix errors and scrub hardcoded credentials before sharing.", secretCount, checks }
}

export const MCP_SERVER_PRESETS: readonly (McpServerEntry & { label: string; blurb: string })[] = [
  { name: "github", label: "GitHub", blurb: "Repos, PRs & issues", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_PERSONAL_ACCESS_TOKEN}" } },
  { name: "postgres", label: "Postgres", blurb: "Read-only SQL schema & queries", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres", "${DATABASE_URL}"] },
  { name: "playwright", label: "Playwright", blurb: "Browser automation & QA", transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest"] },
  { name: "linear", label: "Linear", blurb: "Issues, projects & cycles", transport: "http", url: "https://mcp.linear.app/mcp" },
  { name: "sentry", label: "Sentry", blurb: "Error traces & alerts", transport: "http", url: "https://mcp.sentry.dev/mcp" },
  { name: "context7", label: "Context7", blurb: "Up-to-date library docs", transport: "stdio", command: "npx", args: ["-y", "@upstash/context7-mcp"] },
  { name: "filesystem", label: "Filesystem", blurb: "Scoped local folder read/write", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "./src"] },
  { name: "fetch", label: "Fetch", blurb: "HTTP fetch to Markdown", transport: "stdio", command: "uvx", args: ["mcp-server-fetch"] },
  { name: "chrome-devtools", label: "Chrome DevTools", blurb: "Live browser inspection", transport: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] },
  { name: "slack", label: "Slack", blurb: "Channels & workspace search", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-slack"], env: { SLACK_BOT_TOKEN: "${SLACK_BOT_TOKEN}", SLACK_TEAM_ID: "${SLACK_TEAM_ID}" } },
  { name: "notion", label: "Notion", blurb: "Docs, wikis & databases", transport: "http", url: "https://mcp.notion.com/mcp" },
  { name: "stripe", label: "Stripe", blurb: "Billing, invoices & API docs", transport: "stdio", command: "npx", args: ["-y", "@stripe/mcp", "--tools=all"], env: { STRIPE_SECRET_KEY: "${STRIPE_SECRET_KEY}" } },
] as const

export const MCP_CONFIG_EXAMPLES = [
  { id: "claude-multi", label: "Claude Code multi-server (.mcp.json)", description: "GitHub stdio, Playwright browser QA, and remote Linear HTTP server", content: serializeMcpConfig([MCP_SERVER_PRESETS[0], MCP_SERVER_PRESETS[2], MCP_SERVER_PRESETS[3]], "claude-code") },
  { id: "codex-toml", label: "Codex CLI config (~/.codex/config.toml)", description: "TOML tables with [mcp_servers.<name>] and nested .env section", content: serializeMcpConfig([MCP_SERVER_PRESETS[0], MCP_SERVER_PRESETS[5]], "codex") },
  { id: "vscode-servers", label: "VS Code workspace (.vscode/mcp.json)", description: 'Uses VS Code\'s "servers" root key with Context7 and Playwright', content: serializeMcpConfig([MCP_SERVER_PRESETS[5], MCP_SERVER_PRESETS[2]], "vscode") },
  { id: "opencode-json", label: "OpenCode config (opencode.json)", description: "Local command array, environment map, and remote Notion MCP", content: serializeMcpConfig([MCP_SERVER_PRESETS[0], MCP_SERVER_PRESETS[10]], "opencode") },
  { id: "risky-hardcoded", label: "Risky config (hardcoded keys + Windows npx)", description: "Leaked GitHub token, Stripe key, and bare npx for testing Audit & Sanitize", content: serializeMcpConfig([{ ...MCP_SERVER_PRESETS[0], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456" } }, { ...MCP_SERVER_PRESETS[11], args: ["-y", "@stripe/mcp"], env: { STRIPE_SECRET_KEY: "sk_live_9876543210abcdef123456" } }], "claude-code") },
  {
    id: "claude-cli",
    label: "Claude Code CLI snippet (claude mcp add)",
    description: "Reverse-parse claude mcp add & add-json commands into Codex TOML, Cursor, or OpenCode",
    content: [
      'claude mcp add --scope project github -e GITHUB_PERSONAL_ACCESS_TOKEN="${GITHUB_PERSONAL_ACCESS_TOKEN}" -- npx -y @modelcontextprotocol/server-github',
      'claude mcp add --transport http linear https://mcp.linear.app/mcp -H "Authorization: Bearer ${LINEAR_API_KEY}"',
      `claude mcp add-json sentry '{"type":"http","url":"https://mcp.sentry.dev/mcp"}'`,
      "",
    ].join("\n"),
  },
] as const

export const buildMcpConverterEmbedCode = () => buildToolEmbedCode("mcp-config-converter", "Alook MCP Config Converter &amp; Validator")
