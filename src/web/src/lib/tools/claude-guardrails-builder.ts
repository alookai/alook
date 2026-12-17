import { clampScore, decodeHashConfig, encodeHashConfig, gradeFromScore, isRecord, type AuditCheck, type AuditGrade } from "./tool-shared"
import { buildToolEmbedCode, toolUrl } from "./tools-catalog"

export type GuardrailDefaultMode = "default" | "acceptEdits" | "plan" | "dontAsk"
export type GuardrailScopeId = "project" | "local" | "global"
export type GuardrailBucket = "deny" | "ask" | "allow"
export type HookEventName = "PreToolUse" | "PostToolUse" | "Notification" | "Stop" | "SubagentStop"
export type GuardrailsConfig = { scope: GuardrailScopeId; defaultMode: GuardrailDefaultMode; deny: string[]; ask: string[]; allow: string[]; hookIds: string[] }
export type SubagentConfig = { id: string; name: string; description: string; tools: string; model: "sonnet" | "haiku" | "opus"; instructions: string }
export type GuardrailEvalResult = { decision: GuardrailBucket; label: "Blocked" | "Prompt User" | "Allowed"; source: GuardrailBucket | "defaultMode"; matchedRule: string | null; reason: string }

const GUARDRAILS_BUILDER_SLUG = "claude-code-guardrails-builder"
export const GUARDRAILS_BUILDER_URL = toolUrl(GUARDRAILS_BUILDER_SLUG)
export const SIMULATOR_SAMPLES = ["rm -rf ./dist", "git push --force origin main", "cat .env.production", "npm test"] as const

export const SETTINGS_SCOPES: ReadonlyArray<{ id: GuardrailScopeId; label: string; path: string; note: string }> = [
  { id: "project", label: "Team repo", path: ".claude/settings.json", note: "Committed to git for everyone in the repo." },
  { id: "local", label: "Local override", path: ".claude/settings.local.json", note: "Gitignored machine-only overrides for this repo." },
  { id: "global", label: "User global", path: "~/.claude/settings.json", note: "Personal defaults across all repositories." },
]

export const DEFAULT_MODES: ReadonlyArray<{ id: GuardrailDefaultMode; label: string; hint: string }> = [
  { id: "default", label: "default", hint: "Prompt on edits & shell unless allowed" },
  { id: "acceptEdits", label: "acceptEdits", hint: "Auto-approve file edits; prompt on shell" },
  { id: "plan", label: "plan", hint: "Read-only planning; prompts/blocks mutations" },
  { id: "dontAsk", label: "dontAsk", hint: "Non-interactive: deny anything not explicitly allowed" },
]

export const GUARDRAIL_PRESETS: ReadonlyArray<{ id: string; label: string; description: string; config: GuardrailsConfig }> = [
  { id: "standard-coding", label: "Standard Repo Coding", description: "Allow tests & git reads, ask on push/network, block .env & force push.", config: { scope: "project", defaultMode: "default", deny: ["Read(.env*)", "Edit(.env*)", "Bash(git push --force:*)", "Bash(rm -rf:*)"], ask: ["Bash(git push:*)", "Bash(npm publish:*)", "WebFetch(domain:*)"], allow: ["Read(*)", "Bash(npm test:*)", "Bash(pnpm test:*)", "Bash(git status:*)", "Bash(git diff:*)"], hookIds: ["block-env-edits", "auto-format-save"] } },
  { id: "safe-team-review", label: "Safe Team Review (Read-Only)", description: "Plan-first PR review blocking edits, writes, pushes, and secret reads.", config: { scope: "project", defaultMode: "plan", deny: ["Edit(*)", "Write(*)", "Read(.env*)", "Bash(rm -rf:*)", "Bash(git push:*)"], ask: ["WebFetch(domain:*)"], allow: ["Read(*)", "Grep(*)", "Glob(*)", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)"], hookIds: ["block-env-edits", "subagent-stop-audit"] } },
  { id: "strict-secrets-lock", label: "Strict Secrets Lock (.env & prod blocked)", description: "Auto-accepts src edits while hard-blocking .env, keys, prod, and WebFetch.", config: { scope: "project", defaultMode: "acceptEdits", deny: ["Read(.env*)", "Edit(.env*)", "Read(**/*.pem)", "Bash(*prod*)", "Bash(git push --force:*)", "Bash(rm -rf:*)", "WebFetch(*)"], ask: ["Bash(git push:*)", "Bash(docker *:*)"], allow: ["Read(src/**)", "Edit(src/**)", "Bash(pnpm test:*)", "Bash(npm test:*)"], hookIds: ["block-env-edits", "block-dangerous-shell", "desktop-notify"] } },
  { id: "ci-test-runner", label: "CI / Test Runner", description: "Non-interactive dontAsk runner allowing only deterministic lint & test commands.", config: { scope: "local", defaultMode: "dontAsk", deny: ["Read(.env*)", "Edit(.env*)", "Bash(git push:*)", "Bash(rm -rf:*)", "WebFetch(*)"], ask: [], allow: ["Read(*)", "Bash(npm test:*)", "Bash(pnpm test:*)", "Bash(pnpm lint:*)", "Bash(git diff:*)"], hookIds: ["block-dangerous-shell", "stop-verify"] } },
]
export const DEFAULT_GUARDRAILS_CONFIG: GuardrailsConfig = GUARDRAIL_PRESETS[0].config

export const HOOK_TEMPLATES: ReadonlyArray<{ id: string; event: HookEventName; label: string; description: string; matcher?: string; command: string }> = [
  { id: "block-env-edits", event: "PreToolUse", label: "Block .env edits (exit 2)", description: "Exits with code 2 before Edit or Write touches .env or secret files.", matcher: "Edit|Write|MultiEdit", command: `jq -r '.tool_input.file_path // ""' | grep -Eq '(^|/)\\.env(\\..+)?$|\\.pem$' && { echo "Blocked: .env and secret edits are disabled" >&2; exit 2; } || exit 0` },
  { id: "block-dangerous-shell", event: "PreToolUse", label: "Block destructive SQL & force push (exit 2)", description: "Intercepts DROP TABLE, force push, or prod deploy commands in Bash.", matcher: "Bash", command: `jq -r '.tool_input.command // ""' | grep -Eiq 'drop\\s+table|git\\s+push\\s+.*--force|deploy\\s+--prod' && { echo "Blocked: destructive shell or prod deploy command" >&2; exit 2; } || exit 0` },
  { id: "auto-format-save", event: "PostToolUse", label: "Auto-run Prettier / ESLint after save", description: "Formats modified TypeScript/JS files right after Edit or Write succeeds.", matcher: "Edit|Write", command: `jq -r '.tool_input.file_path // ""' | xargs -I{} sh -c 'test -f "$1" && npx --no-install prettier --write "$1" 2>/dev/null || true' _ {}` },
  { id: "desktop-notify", event: "Notification", label: "Desktop alert when waiting for input", description: "Sends a native notification when Claude Code pauses for approval.", command: `osascript -e 'display notification "Claude Code is waiting for input" with title "Claude Code"' 2>/dev/null || true` },
  { id: "stop-verify", event: "Stop", label: "Log git summary on Stop", description: "Prints a concise working-tree diff summary when the main turn completes.", command: `git status --short | head -n 20` },
  { id: "subagent-stop-audit", event: "SubagentStop", label: "Audit subagent completion", description: "Appends a timestamped marker when a delegated subagent finishes.", command: `printf '[%s] subagent finished\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> .claude/subagent-audit.log` },
]

export const SUBAGENT_TEMPLATES: ReadonlyArray<SubagentConfig> = [
  { id: "pr-reviewer", name: "pr-reviewer", description: "Read-only PR reviewer checking bugs, edge cases, and test gaps without modifying files.", tools: "Read, Grep, Glob, Bash(git diff:*), Bash(git log:*)", model: "sonnet", instructions: "Inspect only changed files in the current branch diff.\nReport concrete bugs, security risks, or missing test assertions with file paths and line numbers.\nNever modify source files or run destructive git commands." },
  { id: "test-runner", name: "test-runner", description: "Focused test executor that runs targeted unit tests and summarizes failing assertions.", tools: "Read, Grep, Glob, Bash(pnpm test:*), Bash(npm test:*), Bash(npx vitest:*)", model: "haiku", instructions: "Run only the test files related to changed modules.\nReturn exact failing test names, stack frames, and minimal reproduction commands.\nDo not install dependencies or push commits." },
  { id: "security-auditor", name: "security-auditor", description: "Read-only security reviewer scanning diffs for secret leaks, auth bypasses, and unsafe shell calls.", tools: "Read, Grep, Glob", model: "opus", instructions: "Audit changed code for hardcoded credentials, injection risks, missing auth checks, and unsafe HTML parsing.\nList findings by severity (High / Medium / Low) with concrete remediation steps." },
]

export const VALIDATION_SAMPLES: ReadonlyArray<{ id: string; label: string; description: string; content: string }> = [
  { id: "broken-rules", label: "Shadowed allow + bad hook event", description: "Demonstrates an invalid hook event, missing matcher, and silent no-op allow rule.", content: JSON.stringify({ permissions: { defaultMode: "default", allow: ["Bash(git push --force:*)", "Bash(*)"], deny: ["Bash(git push --force:*)"] }, hooks: { BeforeToolRun: [{ hooks: [{ type: "command", command: "echo nope" }] }], PreToolUse: [{ hooks: [{ type: "command", command: "exit 2" }] }] } }, null, 2) },
  { id: "clean-config", label: "Valid team settings.json", description: "Clean project config with explicit deny guards and a matched PreToolUse hook.", content: JSON.stringify({ permissions: { defaultMode: "default", deny: ["Read(.env*)", "Bash(git push --force:*)"], ask: ["Bash(git push:*)"], allow: ["Read(*)", "Bash(npm test:*)"] }, hooks: { PreToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "echo check && exit 0" }] }] } }, null, 2) },
]

const VALID_HOOK_EVENTS = new Set(["PreToolUse", "PostToolUse", "Notification", "Stop", "SubagentStop", "UserPromptSubmit", "PreCompact", "SessionStart", "SessionEnd"])
const TOOL_MATCHER_EVENTS = new Set(["PreToolUse", "PostToolUse"])

function matchGlob(pattern: string, value: string): boolean {
  const p = pattern.toLowerCase(), v = value.toLowerCase()
  let pi = 0, vi = 0, star = -1, match = 0
  while (vi < v.length) {
    if (pi < p.length && (p[pi] === "?" || p[pi] === v[vi])) { pi += 1; vi += 1 }
    else if (pi < p.length && p[pi] === "*") { star = pi; match = vi; pi += 1 }
    else if (star !== -1) { pi = star + 1; match += 1; vi = match }
    else return false
  }
  while (pi < p.length && p[pi] === "*") pi += 1
  return pi === p.length
}

const parseRule = (rule: string) => { const m = rule.trim().match(/^([A-Za-z]+)\((.*)\)$/); return m ? { tool: m[1].toLowerCase(), arg: m[2].trim() } : null }

function ruleMatchesAction(rule: string, tool: string, arg: string): boolean {
  const parsed = parseRule(rule)
  if (!parsed || parsed.tool !== tool.toLowerCase()) return false
  if (parsed.arg === "*" || parsed.arg === "**") return true
  if (parsed.arg.endsWith(":*")) {
    const prefix = parsed.arg.slice(0, -2)
    return arg === prefix || arg.startsWith(`${prefix} `) || arg.startsWith(`${prefix}/`) || matchGlob(`${prefix}*`, arg)
  }
  return matchGlob(parsed.arg, arg)
}

export function evaluateGuardrailCommand(command: string, config: GuardrailsConfig): GuardrailEvalResult {
  const trimmed = command.trim()
  if (!trimmed) return { decision: "ask", label: "Prompt User", source: "defaultMode", matchedRule: null, reason: "Enter a bash command or tool call (e.g. Read(.env)) to simulate precedence." }
  const explicit = parseRule(trimmed)
  const actions = explicit ? [explicit] : [{ tool: "bash", arg: trimmed }]
  if (!explicit) {
    const rm = trimmed.match(/^(?:cat|less|head|tail|bat|more)\s+([^\s|;&]+)/i)
    if (rm) actions.push({ tool: "read", arg: rm[1].replace(/^['"]|['"]$/g, "") })
  }
  const order = [
    { bucket: "deny" as const, label: "Blocked" as const, rules: config.deny, reason: "Matched deny rule — deny always overrides ask and allow." },
    { bucket: "ask" as const, label: "Prompt User" as const, rules: config.ask, reason: "Matched ask rule — ask overrides allow and requires human confirmation." },
    { bucket: "allow" as const, label: "Allowed" as const, rules: config.allow, reason: "Matched allow rule with no higher-priority deny or ask match." },
  ]
  for (const { bucket, label, rules, reason } of order) {
    const hit = rules.find((rule) => actions.some((a) => ruleMatchesAction(rule, a.tool, a.arg)))
    if (hit) return { decision: bucket, label, source: bucket, matchedRule: hit, reason }
  }
  const primary = actions[0]
  if (config.defaultMode === "dontAsk") return { decision: "deny", label: "Blocked", source: "defaultMode", matchedRule: null, reason: "No rule matched and defaultMode is dontAsk (unmatched actions are denied)." }
  if (config.defaultMode === "acceptEdits" && (primary.tool === "edit" || primary.tool === "write")) return { decision: "allow", label: "Allowed", source: "defaultMode", matchedRule: null, reason: "No rule matched; defaultMode acceptEdits auto-approves file edits." }
  if (config.defaultMode === "plan" && !["read", "grep", "glob"].includes(primary.tool)) return { decision: "deny", label: "Blocked", source: "defaultMode", matchedRule: null, reason: "No rule matched and defaultMode is plan (read-only planning mode)." }
  return { decision: "ask", label: "Prompt User", source: "defaultMode", matchedRule: null, reason: `No rule matched — falls back to defaultMode "${config.defaultMode}" (prompts user).` }
}

export function buildSettingsJson(config: GuardrailsConfig): string {
  const hooksByEvent: Record<string, Array<{ matcher?: string; hooks: Array<{ type: "command"; command: string }> }>> = {}
  for (const tpl of HOOK_TEMPLATES.filter((h) => config.hookIds.includes(h.id))) {
    ;(hooksByEvent[tpl.event] ??= []).push({ ...(tpl.matcher ? { matcher: tpl.matcher } : {}), hooks: [{ type: "command", command: tpl.command }] })
  }
  const payload: Record<string, unknown> = { permissions: { defaultMode: config.defaultMode, allow: config.allow, ask: config.ask, deny: config.deny } }
  if (Object.keys(hooksByEvent).length > 0) payload.hooks = hooksByEvent
  return `${JSON.stringify(payload, null, 2)}\n`
}

export function buildSubagentMarkdown(agent: SubagentConfig): string {
  const cleanName = agent.name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-") || "custom-agent"
  const bullets = agent.instructions.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => (l.startsWith("-") ? l : `- ${l}`))
  return ["---", `name: ${cleanName}`, `description: ${agent.description.trim() || "Focused subagent role."}`, `tools: ${agent.tools.trim() || "Read, Grep, Glob"}`, `model: ${agent.model}`, "---", "", `# ${cleanName}`, "", ...bullets, ""].join("\n")
}

export function validateSettingsJson(raw: string): { score: number; grade: AuditGrade; summary: string; lineCount: number; checks: AuditCheck[] } {
  const trimmed = raw.trim(), lineCount = trimmed ? raw.split("\n").length : 0
  if (!trimmed) return { score: 0, grade: "F", summary: "Paste a settings.json file to validate.", lineCount: 0, checks: [] }
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch (err) {
    return { score: 15, grade: "F", summary: "Invalid JSON — Claude Code will reject this file.", lineCount, checks: [{ id: "json-syntax", status: "error", title: "Invalid JSON syntax", detail: err instanceof Error ? err.message : "Invalid JSON", fix: "Remove trailing commas, fix quotes, or validate brackets." }] }
  }
  if (!isRecord(parsed)) return { score: 20, grade: "F", summary: "Root value must be a JSON object.", lineCount, checks: [{ id: "root-obj", status: "error", title: "Root must be an object", detail: "Claude Code settings.json expects a top-level JSON object." }] }

  const checks: AuditCheck[] = [{ id: "json-valid", status: "pass", title: "Valid JSON structure", detail: "Top-level object parses cleanly without syntax errors." }]
  let score = 100
  const perms = isRecord(parsed.permissions) ? parsed.permissions : null
  const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])
  const allow = strList(perms?.allow), ask = strList(perms?.ask), deny = strList(perms?.deny)

  const shadowed = allow.filter((a) => deny.some((d) => d.trim() === a.trim()) || ask.some((k) => k.trim() === a.trim()))
  if (shadowed.length > 0) { score -= 22; checks.push({ id: "shadowed-rules", status: "warning", title: "Rule shadowing (silent no-op)", detail: `Allow rule "${shadowed[0]}" is overridden by deny or ask because precedence is deny > ask > allow.`, fix: "Remove the conflicting allow rule or narrow the deny/ask pattern." }) }
  if (allow.some((r) => /^Bash\(\*\)$/i.test(r.trim()))) { score -= 25; checks.push({ id: "broad-bash-allow", status: "error", title: "Unrestricted Bash(*) allow rule", detail: "Allowing all shell commands bypasses prompt review for destructive scripts.", fix: "Replace Bash(*) with scoped prefixes such as Bash(npm test:*) and add Read(.env*) to deny." }) }
  if (deny.length === 0) { score -= 12; checks.push({ id: "missing-deny", status: "warning", title: "No deny guardrails defined", detail: "Adding explicit deny rules for .env and force pushes protects shared repos.", fix: `Add "Read(.env*)" and "Bash(git push --force:*)" under permissions.deny.` }) }
  else checks.push({ id: "has-deny", status: "pass", title: `${deny.length} explicit deny rule${deny.length === 1 ? "" : "s"}`, detail: "Explicit deny entries run first and cannot be bypassed by allow rules." })

  if (isRecord(parsed.hooks)) {
    const badEvents = Object.keys(parsed.hooks).filter((k) => !VALID_HOOK_EVENTS.has(k))
    if (badEvents.length > 0) { score -= 28; checks.push({ id: "invalid-hook-event", status: "error", title: `Unknown hook event: ${badEvents.join(", ")}`, detail: "Claude Code only runs documented events (PreToolUse, PostToolUse, Notification, Stop, SubagentStop).", fix: "Rename the key to a valid lifecycle event (for example, PreToolUse)." }) }
    const missingMatcher = Object.entries(parsed.hooks).flatMap(([ev, entries]) => (TOOL_MATCHER_EVENTS.has(ev) && Array.isArray(entries) && entries.some((e) => isRecord(e) && (typeof e.matcher !== "string" || !e.matcher.trim())) ? [ev] : []))
    if (missingMatcher.length > 0) { score -= 18; checks.push({ id: "missing-matcher", status: "warning", title: `Missing matcher on ${missingMatcher.join(", ")}`, detail: "Tool hooks without a matcher can misfire across unrelated tools.", fix: `Add a regex matcher such as "Bash" or "Edit|Write".` }) }
    if (badEvents.length === 0 && missingMatcher.length === 0) checks.push({ id: "hooks-valid", status: "pass", title: "Hook lifecycle keys & matchers valid", detail: "All configured hook events match supported Claude Code lifecycle names." })
  }
  const finalScore = clampScore(score), errs = checks.filter((c) => c.status === "error").length, warns = checks.filter((c) => c.status === "warning").length
  const summary = errs > 0 ? `${errs} error${errs === 1 ? "" : "s"} and ${warns} warning${warns === 1 ? "" : "s"} found.` : warns > 0 ? `Valid JSON with ${warns} guardrail warning${warns === 1 ? "" : "s"}.` : "Ready to drop into .claude/settings.json."
  return { score: finalScore, grade: gradeFromScore(finalScore), summary, lineCount, checks }
}

export const encodeGuardrailsConfigToHash = (config: GuardrailsConfig): string => encodeHashConfig(config)

export function decodeGuardrailsConfigFromHash(hash: string): GuardrailsConfig | null {
  const raw = decodeHashConfig(hash)
  if (!raw) return null
  const strArr = (v: unknown, fb: string[]) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 30) : fb)
  return {
    scope: SETTINGS_SCOPES.some((s) => s.id === raw.scope) ? (raw.scope as GuardrailScopeId) : "project",
    defaultMode: DEFAULT_MODES.some((m) => m.id === raw.defaultMode) ? (raw.defaultMode as GuardrailDefaultMode) : "default",
    deny: strArr(raw.deny, DEFAULT_GUARDRAILS_CONFIG.deny),
    ask: strArr(raw.ask, DEFAULT_GUARDRAILS_CONFIG.ask),
    allow: strArr(raw.allow, DEFAULT_GUARDRAILS_CONFIG.allow),
    hookIds: strArr(raw.hookIds, DEFAULT_GUARDRAILS_CONFIG.hookIds).filter((id) => HOOK_TEMPLATES.some((h) => h.id === id)),
  }
}

export const buildGuardrailsEmbedCode = () => buildToolEmbedCode(GUARDRAILS_BUILDER_SLUG, "Claude Code Guardrails & Hooks Builder by Alook", "Alook Claude Code Guardrails Builder", 800)
