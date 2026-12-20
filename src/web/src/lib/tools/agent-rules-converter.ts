import { SECRET_RULES, detectSecretLabels } from "./session-redactor"
import { RULE_CONCRETE_CMD_RE, RULE_FILLER_PHRASES, RULE_FORBID_RE, clampScore, detectPackageManagers, estimateTokens, gradeFromScore, pluralize, type AuditCheck, type AuditGrade } from "./tool-shared"
import { buildToolEmbedCode } from "./tools-catalog"

export type AgentRulesSourceFormat = "claude-md" | "agents-md" | "cursorrules" | "cursor-mdc" | "copilot" | "windsurf"
export type AgentRulesTargetId = "agents-md" | "claude-md" | "cursor-mdc" | "cursorrules" | "copilot" | "bundle"
export type AgentRulesClaudeMode = "full" | "pointer"
export type AgentRulesMdcOptions = { slug: string; description: string; globs: string; alwaysApply: boolean }
export type AgentRulesBundleFile = { id: "agents-md" | "claude-md" | "cursor-bridge"; path: string; filename: string; content: string; note: string }
export type AgentRulesLintReport = { score: number; grade: AuditGrade; lineCount: number; estimatedTokens: number; summary: string; secretCount: number; canAutoFix: boolean; checks: readonly AuditCheck[] }

export const AGENT_RULES_SOURCE_FORMATS: readonly { id: AgentRulesSourceFormat; label: string; repoPath: string }[] = [
  { id: "agents-md", label: "AGENTS.md", repoPath: "AGENTS.md" },
  { id: "claude-md", label: "CLAUDE.md", repoPath: "CLAUDE.md" },
  { id: "cursor-mdc", label: "Cursor .mdc", repoPath: ".cursor/rules/project.mdc" },
  { id: "cursorrules", label: ".cursorrules", repoPath: ".cursorrules" },
  { id: "copilot", label: "Copilot", repoPath: ".github/copilot-instructions.md" },
  { id: "windsurf", label: "Windsurf", repoPath: ".windsurfrules" },
] as const

export const AGENT_RULES_TARGET_TABS: readonly { id: AgentRulesTargetId; label: string; shortLabel: string; filename: string; repoPath: string }[] = [
  { id: "bundle", label: "@AGENTS.md Bundle", shortLabel: "@AGENTS.md Kit", filename: "agents-sync-bundle.md", repoPath: "3-file @AGENTS.md kit" },
  { id: "agents-md", label: "AGENTS.md", shortLabel: "AGENTS.md", filename: "AGENTS.md", repoPath: "AGENTS.md" },
  { id: "claude-md", label: "CLAUDE.md", shortLabel: "CLAUDE.md", filename: "CLAUDE.md", repoPath: "CLAUDE.md" },
  { id: "cursor-mdc", label: "Cursor .mdc", shortLabel: "Cursor .mdc", filename: "project-rules.mdc", repoPath: ".cursor/rules/project-rules.mdc" },
  { id: "cursorrules", label: ".cursorrules", shortLabel: ".cursorrules", filename: ".cursorrules", repoPath: ".cursorrules" },
  { id: "copilot", label: "GitHub Copilot", shortLabel: "Copilot", filename: "copilot-instructions.md", repoPath: ".github/copilot-instructions.md" },
] as const

export const DEFAULT_MDC_OPTIONS: AgentRulesMdcOptions = { slug: "project-rules", description: "Repository architecture, verification commands, and safety boundaries", globs: "**/*.{ts,tsx}", alwaysApply: true }

type ParsedFrontmatter = { hasFrontmatter: boolean; description?: string; globs?: string; globsList?: string[]; globsRaw?: string; alwaysApplyRaw?: string; body: string }

function unquoteYaml(raw: string): string {
  const t = raw.trim()
  if (t.startsWith('"') && t.endsWith('"')) { try { return String(JSON.parse(t)) } catch { return t.slice(1, -1) } }
  return t.startsWith("'") && t.endsWith("'") ? t.slice(1, -1).replaceAll("''", "'") : t
}

function parseInlineYamlList(raw: string): string[] | null {
  const t = raw.trim()
  if (!t.startsWith("[") || !t.endsWith("]")) return null
  const inner = t.slice(1, -1).trim()
  if (!inner) return []
  const items: string[] = []
  let start = 0, quote: "'" | '"' | null = null
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote === '"') { if (ch === "\\") i += 1; else if (ch === '"') quote = null; continue }
    if (quote === "'") { if (ch === "'" && inner[i + 1] === "'") i += 1; else if (ch === "'") quote = null; continue }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === ",") { items.push(unquoteYaml(inner.slice(start, i))); start = i + 1 }
  }
  if (quote) return null
  items.push(unquoteYaml(inner.slice(start)))
  return items.filter(Boolean)
}

export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/\r\n/g, "\n")
  if (!normalized.startsWith("---\n") && normalized !== "---") return { hasFrontmatter: false, body: normalized }
  const lines = normalized.split("\n")
  const endIdx = lines.findIndex((l, idx) => idx > 0 && l.trim() === "---")
  if (endIdx < 0) return { hasFrontmatter: false, body: normalized }
  let description: string | undefined, globs: string | undefined, globsList: string[] | undefined, globsRaw: string | undefined, alwaysApplyRaw: string | undefined
  const setList = (list: string[]) => { globsList = list; globs = `[${list.map(yamlStr).join(", ")}]` }
  for (let i = 1; i < endIdx; i += 1) {
    const colon = lines[i].indexOf(":")
    if (colon < 1) continue
    const key = lines[i].slice(0, colon).trim(), rawVal = lines[i].slice(colon + 1).trim()
    if (key === "description") description = unquoteYaml(rawVal)
    else if (key === "alwaysApply") alwaysApplyRaw = rawVal
    else if (key === "globs") {
      globsRaw = rawVal
      if (!rawVal) {
        const list: string[] = []
        while (i + 1 < endIdx && /^\s*-\s+/.test(lines[i + 1])) { const item = unquoteYaml(lines[++i].replace(/^\s*-\s+/, "")); if (item) list.push(item) }
        if (list.length) setList(list)
      } else { const inline = parseInlineYamlList(rawVal); if (inline) setList(inline); else globs = unquoteYaml(rawVal) }
    }
  }
  return { hasFrontmatter: true, description, globs, globsList, globsRaw, alwaysApplyRaw, body: lines.slice(endIdx + 1).join("\n").replace(/^\n+/, "") }
}

const CLAUDE_IMPORT_LINE_RE = /^@((?:\.{1,2}\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]+)$/
const CLAUDE_SLASH_RE = /(?:^|[\s`(])(\/(?:compact|clear|init|review|permissions|memory|mcp))\b/g

function rewriteClaudeImports(body: string): string {
  let inFence = false
  return body.split("\n").map((line) => {
    if (line.trim().startsWith("```")) { inFence = !inFence; return line }
    if (inFence) return line
    const imp = line.trim().match(CLAUDE_IMPORT_LINE_RE)
    return imp ? `- Reference \`${imp[1]}\` when working in that area.` : line
  }).join("\n")
}

function extractClaudeSyntax(body: string) {
  const imports = new Set<string>(), slashCommands = new Set<string>()
  let inFence = false
  for (const line of body.split("\n")) {
    if (line.trim().startsWith("```")) { inFence = !inFence; continue }
    if (inFence) continue
    const imp = line.trim().match(CLAUDE_IMPORT_LINE_RE)
    if (imp) imports.add(`@${imp[1]}`)
    for (const m of line.matchAll(CLAUDE_SLASH_RE)) if (m[1]) slashCommands.add(m[1])
  }
  return { imports: [...imports], slashCommands: [...slashCommands] }
}

const HINT_FORMATS: readonly (readonly [string, AgentRulesSourceFormat])[] = [[".mdc", "cursor-mdc"], [".cursorrules", "cursorrules"], [".windsurfrules", "windsurf"], ["copilot-instructions", "copilot"], ["claude.md", "claude-md"], ["agents.md", "agents-md"]]

export function detectAgentRulesFormat(raw: string, filenameHint?: string): AgentRulesSourceFormat {
  const hint = (filenameHint ?? "").toLowerCase()
  const byHint = HINT_FORMATS.find(([needle]) => hint.includes(needle))
  if (byHint) return byHint[1]
  const fm = parseFrontmatter(raw)
  if (fm.hasFrontmatter && (fm.globsRaw !== undefined || fm.alwaysApplyRaw !== undefined || fm.description !== undefined)) return "cursor-mdc"
  const lower = raw.toLowerCase()
  if (/^#\s+claude\.md\b/m.test(lower) || extractClaudeSyntax(fm.body).imports.length > 0 || (/\bclaude code\b/.test(lower) && /\/(?:compact|clear|init|permissions)\b/.test(lower))) return "claude-md"
  if (lower.includes("copilot-instructions") || /^#\s+github copilot\b/m.test(lower)) return "copilot"
  if (lower.includes(".windsurfrules") || /\bwindsurf\b|\bcascade\b/.test(lower)) return "windsurf"
  if (lower.includes(".cursorrules") || (!/\bagents\.md\b/.test(lower) && /\bcursor\b/.test(lower) && !fm.hasFrontmatter)) return "cursorrules"
  return "agents-md"
}

export const sanitizeMdcSlug = (rawSlug: string) => rawSlug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "project-rules"
const yamlStr = (val: string) => JSON.stringify(val.replace(/\r?\n/g, " ").trim())

function buildMdcFrontmatter(opts: AgentRulesMdcOptions & { globsList?: readonly string[] }): string {
  const lines = ["---", `description: ${yamlStr(opts.description.trim() || DEFAULT_MDC_OPTIONS.description)}`]
  const list = opts.globsList ?? (opts.globs.trim() ? parseInlineYamlList(opts.globs) ?? undefined : undefined)
  if (list?.length) lines.push(`globs: [${list.map(yamlStr).join(", ")}]`)
  else if (opts.globs.trim()) lines.push(`globs: ${yamlStr(opts.globs)}`)
  return [...lines, `alwaysApply: ${opts.alwaysApply ? "true" : "false"}`, "---"].join("\n")
}

function normalizeBodyForTarget(body: string, target: Exclude<AgentRulesTargetId, "bundle">): string {
  const trimmed = body.trim()
  if (!trimmed) return ""
  const joined = (target === "claude-md" ? trimmed : rewriteClaudeImports(trimmed)).replace(/\n{3,}/g, "\n\n").trim()
  if (target === "agents-md") return joined.replace(/^#\s+(?:CLAUDE\.md|\.cursorrules|Windsurf Rules)\b/i, "# AGENTS.md") + "\n"
  if (target === "claude-md") return joined.replace(/^#\s+(?:AGENTS\.md|\.cursorrules|Windsurf Rules)\b/i, "# CLAUDE.md") + "\n"
  if (target === "copilot") return (/^#\s+/m.test(joined) ? joined.replace(/^#\s+(?:AGENTS\.md|CLAUDE\.md|\.cursorrules)\b/i, "# Repository instructions") : `# Repository instructions\n\n${joined}`) + "\n"
  return `${joined}\n`
}

export function buildSingleSourceBundle(raw: string, mdcOptions: AgentRulesMdcOptions = DEFAULT_MDC_OPTIONS): readonly AgentRulesBundleFile[] {
  const fm = parseFrontmatter(raw)
  const agentsContent = normalizeBodyForTarget(fm.body, "agents-md") || "# AGENTS.md\n\nAdd your repository commands and guardrails here.\n"
  const claudeContent = "@AGENTS.md\n\n<!-- Keep shared build, test, and architecture rules in AGENTS.md. -->\n<!-- Add Claude Code-only overrides below only when needed. -->\n"
  const bridgeContent = `${buildMdcFrontmatter({ slug: "agents-bridge", description: mdcOptions.description.trim() || "Follow repository-wide engineering rules defined in AGENTS.md", globs: "", alwaysApply: true })}\n\n# Shared repository rules\n\nRead and follow \`AGENTS.md\` at the repository root as the single source of truth for build commands, tests, architecture boundaries, and review rules.\n`
  return [
    { id: "agents-md", path: "AGENTS.md", filename: "AGENTS.md", content: agentsContent, note: "Canonical source of truth read by Codex, OpenCode, Cursor CLI, and teammates." },
    { id: "claude-md", path: "CLAUDE.md", filename: "CLAUDE.md", content: claudeContent, note: "2-line @AGENTS.md pointer so Claude Code inherits AGENTS.md with zero duplication." },
    { id: "cursor-bridge", path: ".cursor/rules/agents-bridge.mdc", filename: "agents-bridge.mdc", content: bridgeContent, note: "Always-on Cursor .mdc bridge pointing Cursor sessions to AGENTS.md." },
  ] as const
}

export function convertAgentRules(
  raw: string,
  target: AgentRulesTargetId,
  options?: { mdc?: AgentRulesMdcOptions; claudeMode?: AgentRulesClaudeMode },
): { content: string; path: string; filename: string; bundleFiles?: readonly AgentRulesBundleFile[] } {
  const mdc = options?.mdc ?? DEFAULT_MDC_OPTIONS
  const spec = AGENT_RULES_TARGET_TABS.find((t) => t.id === target) ?? AGENT_RULES_TARGET_TABS[0]
  if (!raw.trim()) return { content: "# Paste an existing rule file or load a preset on the left.\n", path: spec.repoPath, filename: spec.filename }
  if (target === "bundle") {
    const bundleFiles = buildSingleSourceBundle(raw, mdc)
    return { content: `${bundleFiles.map((f) => `<!-- ===== ${f.path} ===== -->\n${f.content.trimEnd()}`).join("\n\n")}\n`, path: "3-file @AGENTS.md kit", filename: spec.filename, bundleFiles }
  }
  if (target === "claude-md" && options?.claudeMode === "pointer") {
    const f = buildSingleSourceBundle(raw, mdc)[1]
    return { content: f.content, path: f.path, filename: f.filename }
  }
  const fm = parseFrontmatter(raw)
  if (target === "cursor-mdc") {
    const slug = sanitizeMdcSlug(mdc.slug)
    const effective = { slug, description: mdc.description.trim() || fm.description || DEFAULT_MDC_OPTIONS.description, globs: mdc.globs, alwaysApply: mdc.alwaysApply }
    return { content: `${buildMdcFrontmatter(effective)}\n\n${normalizeBodyForTarget(fm.body, "cursor-mdc")}`, path: `.cursor/rules/${slug}.mdc`, filename: `${slug}.mdc` }
  }
  return { content: normalizeBodyForTarget(fm.body, target), path: spec.repoPath, filename: spec.filename }
}

const ENV_VAR_BY_LABEL: Readonly<Record<string, string>> = {
  "PEM private key": "PRIVATE_KEY", "Anthropic API key": "ANTHROPIC_API_KEY", "Stripe secret key": "STRIPE_SECRET_KEY", "API secret key (sk-...)": "API_KEY",
  "GitHub personal access token": "GITHUB_TOKEN", "GitHub fine-grained token": "GITHUB_TOKEN", "AWS access key ID": "AWS_ACCESS_KEY_ID", "Slack token": "SLACK_BOT_TOKEN",
  "Google API key": "GOOGLE_API_KEY", "Service API token": "SERVICE_API_TOKEN",
}

function scrubRuleSecretsToEnv(raw: string): string {
  let next = raw
  for (const [label, pattern] of SECRET_RULES) {
    pattern.lastIndex = 0
    next = next.replace(pattern, (match) => {
      if (label === "database URL credentials") return match.replace(/\/\/[^:\s/@]+:[^@\s/]+@/, "//${DB_USER}:${DB_PASSWORD}@")
      if (label === "Bearer authorization token") return "Bearer ${API_TOKEN}"
      if (label === "inline .env credential") { const eq = match.indexOf("="); return `${match.slice(0, eq + 1)}\${${match.slice(0, eq).trim() || "SECRET_TOKEN"}}` }
      if (label === "JSON secret field") { const colon = match.indexOf(":"); return `${match.slice(0, colon + 1)} "\${API_SECRET}"` }
      return `\${${ENV_VAR_BY_LABEL[label] ?? "API_KEY"}}`
    })
    pattern.lastIndex = 0
  }
  return next
}

function findMdcIssues(fm: ParsedFrontmatter, requireFrontmatter: boolean): string[] {
  if (!fm.hasFrontmatter) return requireFrontmatter ? ["missing YAML frontmatter block (---)"] : []
  const issues: string[] = []
  if (!fm.description?.trim()) issues.push("missing non-empty description")
  if (!fm.globsList && fm.globsRaw?.trim()) {
    const t = fm.globsRaw.trim()
    if (t.startsWith("*") && !t.startsWith('"') && !t.startsWith("'")) issues.push("unquoted globs starting with * (invalid YAML alias)")
    if ((t.match(/\[/g) ?? []).length !== (t.match(/\]/g) ?? []).length) issues.push("unmatched bracket in globs")
  }
  if (fm.alwaysApplyRaw !== undefined && fm.alwaysApplyRaw !== "true" && fm.alwaysApplyRaw !== "false") {
    issues.push(`alwaysApply must be boolean true/false (got "${fm.alwaysApplyRaw}")`)
  }
  return issues
}

function findDuplicateH2s(body: string): string[] {
  const seen = new Set<string>(), dups = new Set<string>()
  let inFence = false
  for (const line of body.split("\n")) {
    if (line.trim().startsWith("```")) { inFence = !inFence; continue }
    if (!inFence && line.startsWith("# ")) { seen.clear(); continue }
    if (!inFence && line.startsWith("## ")) {
      const title = line.slice(3).trim()
      const norm = title.toLowerCase()
      if (norm && seen.has(norm)) dups.add(title)
      else if (norm) seen.add(norm)
    }
  }
  return [...dups]
}

function stripFencedCodeBlocks(body: string): string {
  let inFence = false
  return body.split("\n").filter((line) => (line.trim().startsWith("```") ? ((inFence = !inFence), false) : !inFence)).join("\n")
}

const DIRECTIVE_CONFLICT_PAIRS: readonly (readonly [label: string, a: RegExp, b: RegExp])[] = [
  ["tabs vs spaces", /(?<!\b(?:never|not|don't)\s+)\b(?:use|prefer|indent\s+with)\s+tabs\b/i, /(?<!\b(?:never|not|don't)\s+)\b(?:use|prefer|indent\s+with)\s+(?:[24]\s+)?spaces\b/i],
  ["default vs named exports", /(?<!\b(?:never|not|don't)\s+)\b(?:prefer|use)\s+default\s+exports?\b/i, /(?<!\b(?:never|not|don't)\s+)\b(?:prefer|use)\s+named\s+exports?\b|\b(?:no|avoid|never\s+use)\s+default\s+exports?\b/i],
  ["TypeScript any", /\b(?:never\s+use|forbid|avoid|ban|no)\s+(?:typescript\s+)?`any`|\b(?:never\s+use|forbid|avoid|ban)\s+any(?:\s+types?)?(?=\s*(?:[.,;:\n)]|$|\bin\b))/i, /(?<!\b(?:never|not|don't)\s+)\b(?:allow|use|prefer)\s+(?:typescript\s+)?`any`|(?<!\b(?:never|not|don't)\s+)\b(?:allow|use)\s+any(?:\s+types?)?(?=\s*(?:[.,;:\n)]|$|\bin\b))/i],
  ["test mocking", /\b(?:never\s+mock|no\s+mocks?|avoid\s+mocking)\b/i, /(?<!\b(?:never|not|don't)\s+)\b(?:always\s+mock|mock\s+all)\b/i],
]
const RULE_GUARDRAIL_RE = /\b(?:protected|approval|guardrails?|rollback|deny|without\s+permission)\b/i
const REPORT_STATUS_LABEL: Record<AuditCheck["status"], string> = { pass: "PASS", warning: "WARN", error: "ERROR" }

export const buildAgentRulesLintReportMarkdown = (report: AgentRulesLintReport, formatLabel: string) => [
  `## Agent Rules Lint Report (Grade ${report.grade} · ${report.score}/100)`,
  `- **Format:** ${formatLabel} · **Size:** ${pluralize(report.lineCount, "line")} (est. ${report.estimatedTokens.toLocaleString("en-US")} tokens)`,
  `- **Summary:** ${report.summary}`,
  "",
  ...report.checks.map((c) => `- **[${REPORT_STATUS_LABEL[c.status]}]** ${c.title}: ${c.detail}${c.status !== "pass" && c.fix ? ` *Fix:* ${c.fix}` : ""}`),
  "",
].join("\n")

export function lintAgentRules(raw: string, sourceFormat?: AgentRulesSourceFormat, targetFormat: AgentRulesTargetId = "agents-md"): AgentRulesLintReport {
  const trimmed = raw.trim()
  if (!trimmed) return { score: 0, grade: "F", lineCount: 0, estimatedTokens: 0, summary: "Paste an existing rule file or pick a preset to run portability checks.", secretCount: 0, canAutoFix: false, checks: [] }
  const detected = sourceFormat ?? detectAgentRulesFormat(trimmed)
  const fm = parseFrontmatter(trimmed)
  const lineCount = trimmed.split(/\r?\n/).length
  const estimatedTokens = estimateTokens(trimmed)
  const tokenLabel = `est. ${estimatedTokens.toLocaleString("en-US")} tokens`
  let score = 100
  let canAutoFix = false
  const checks: AuditCheck[] = []
  const record = (penalty: number, check: AuditCheck) => { score -= penalty; checks.push(check) }

  const secretLabels = detectSecretLabels(trimmed)
  if (secretLabels.length) { canAutoFix = true; record(30, { id: "secrets", status: "error", title: "Hardcoded secrets or tokens", detail: `Detected literal credential pattern(s): ${secretLabels.join(", ")}.`, fix: "Click Auto-Fix to replace literal secrets with ${ENV_VAR} placeholders and rotate exposed keys." }) }
  else record(0, { id: "secrets", status: "pass", title: "No hardcoded secrets detected", detail: "Zero API keys, tokens, private keys, or inline credentials found." })

  if (lineCount > 300) record(25, { id: "budget", status: "error", title: "Context length & token budget", detail: `${lineCount} lines (${tokenLabel}) exceeds the 300-line ceiling and crowds out task context.`, fix: "Trim root instructions below 150 lines and move deep specs into docs/ or scoped .mdc rules." })
  else if (lineCount > 150) record(12, { id: "budget", status: "warning", title: "Context length & token budget", detail: `${lineCount} lines (${tokenLabel}) exceeds the 150-line sweet spot for root rule files.`, fix: "Split subsystem rules into nested AGENTS.md or glob-scoped .cursor/rules/*.mdc files." })
  else if (lineCount < 8) record(10, { id: "budget", status: "warning", title: "Context length & token budget", detail: `Only ${lineCount} lines (${tokenLabel}) — likely missing build/test commands or safety guardrails.`, fix: "Add concrete build, test, and lint commands plus protected-path rules." })
  else record(0, { id: "budget", status: "pass", title: "Context length & token budget", detail: `${lineCount} lines (${tokenLabel}) fits cleanly inside the 150-line root budget.` })

  const claudeSyntax = extractClaudeSyntax(fm.body)
  const portabilityIssues = [
    claudeSyntax.imports.length > 0 && targetFormat !== "claude-md" && `Claude-only @import (${claudeSyntax.imports.slice(0, 3).join(", ")})`,
    claudeSyntax.slashCommands.length > 0 && targetFormat !== "claude-md" && `Claude slash command (${claudeSyntax.slashCommands.slice(0, 3).join(", ")})`,
    fm.hasFrontmatter && targetFormat !== "cursor-mdc" && "Cursor .mdc YAML frontmatter (ignored by Codex, Claude Code, and Copilot)",
  ].filter(Boolean) as string[]
  if (portabilityIssues.length) {
    if ((claudeSyntax.imports.length && detected !== "claude-md") || (fm.hasFrontmatter && detected !== "cursor-mdc")) canAutoFix = true
    record(12, { id: "portability", status: "warning", title: "Cross-tool ignored syntax", detail: `Target format silently ignores: ${portabilityIssues.join("; ")}.`, fix: "Use the converted output tab or @AGENTS.md Kit to translate @imports and strip tool-only frontmatter." })
  } else record(0, { id: "portability", status: "pass", title: "Cross-tool syntax portability", detail: "No tool-specific @imports, slash commands, or stray frontmatter conflict with the target format." })

  const mdcIssues = findMdcIssues(fm, detected === "cursor-mdc")
  if (mdcIssues.length) { canAutoFix = true; record(15, { id: "mdc-frontmatter", status: "error", title: "Cursor .mdc frontmatter validity", detail: `Frontmatter issue(s): ${mdcIssues.join("; ")}.`, fix: "Click Auto-Fix to repair description, quote globs, and enforce boolean alwaysApply." }) }
  else record(0, { id: "mdc-frontmatter", status: "pass", title: "Cursor .mdc frontmatter validity", detail: fm.hasFrontmatter ? "Valid YAML frontmatter with description, globs, and boolean alwaysApply." : "Cursor .mdc output tab automatically generates valid YAML frontmatter." })

  const lower = fm.body.toLowerCase()
  const hasCmds = RULE_CONCRETE_CMD_RE.test(fm.body)
  const fillerHits = RULE_FILLER_PHRASES.filter((p) => lower.includes(p))
  if (!hasCmds || fillerHits.length) {
    const parts = [!hasCmds && "no concrete build/test/lint commands found", fillerHits.length > 0 && `vague filler (${fillerHits.slice(0, 2).map((p) => `"${p}"`).join(", ")})`].filter(Boolean)
    record(!hasCmds ? 15 : 8, { id: "commands", status: "warning", title: "Executable verification commands", detail: `Rules need sharper commands: ${parts.join("; ")}.`, fix: "Include literal runnable build, test, and lint commands instead of generic slogans." })
  } else record(0, { id: "commands", status: "pass", title: "Executable verification commands", detail: "Contains concrete build, test, or lint commands without vague filler phrases." })

  const { js: jsPms, py: pyPms } = detectPackageManagers(fm.body)
  const dupH2s = findDuplicateH2s(fm.body)
  if (dupH2s.length) canAutoFix = true
  const conflictParts = [jsPms.length > 1 && `conflicting JS package managers (${jsPms.join(" + ")})`, pyPms.length > 1 && `conflicting Python managers (${pyPms.join(" + ")})`, dupH2s.length > 0 && `duplicate H2 section(s) (${dupH2s.join(", ")})`].filter(Boolean)
  if (conflictParts.length) record(12, { id: "conflicts", status: "warning", title: "Rule conflicts & duplicate sections", detail: `Found ${conflictParts.join("; ")}.`, fix: "Standardize on one package manager and merge duplicate H2 sections." })
  else record(0, { id: "conflicts", status: "pass", title: "Rule conflicts & duplicate sections", detail: "Zero conflicting package managers or duplicate H2 headings found." })

  const proseBody = stripFencedCodeBlocks(fm.body)
  const directiveConflicts = DIRECTIVE_CONFLICT_PAIRS.filter(([, a, b]) => a.test(proseBody) && b.test(proseBody)).map(([label]) => label)
  if (directiveConflicts.length) record(12, { id: "directive-conflicts", status: "warning", title: "Contradictory directives", detail: `Conflicting instructions in the same file: ${directiveConflicts.join(", ")}.`, fix: "Pick one convention per rule and remove the opposing directive." })
  else record(0, { id: "directive-conflicts", status: "pass", title: "Contradictory directives", detail: "No contradictory style, export, typing, or mocking directives found." })

  if (RULE_FORBID_RE.test(proseBody) || RULE_GUARDRAIL_RE.test(proseBody)) record(0, { id: "guardrails", status: "pass", title: "Safety & protected-path guardrails", detail: "Includes explicit never-do boundaries, protected paths, or approval gates." })
  else record(8, { id: "guardrails", status: "warning", title: "Safety & protected-path guardrails", detail: "No explicit never-do boundaries, protected paths, or approval rules found.", fix: "Add a short Guardrails section naming protected files (migrations, secrets, production deploys) and approval gates." })

  const finalScore = clampScore(score)
  const errors = checks.filter((c) => c.status === "error").length
  const warnings = checks.filter((c) => c.status === "warning").length
  const summary = errors > 0 ? `${pluralize(errors, "error")} and ${pluralize(warnings, "warning")} — run Auto-Fix or tighten before syncing.` : warnings > 0 ? `Usable baseline with ${pluralize(warnings, "portability warning")} to tighten.` : "Clean, portable rules ready to sync across coding agents."
  return { score: finalScore, grade: gradeFromScore(finalScore), lineCount, estimatedTokens, summary, secretCount: secretLabels.length, canAutoFix, checks }
}

function mergeDuplicateH2Sections(body: string): string {
  const sections: string[][] = [[]]
  const byKey = new Map<string, string[]>()
  let cur = sections[0], inFence = false
  for (const line of body.split("\n")) {
    if (line.trim().startsWith("```")) { inFence = !inFence; cur.push(line); continue }
    if (!inFence && line.startsWith("## ")) {
      const norm = line.slice(3).trim().toLowerCase()
      const existing = norm ? byKey.get(norm) : undefined
      if (existing) { cur = existing; continue }
      cur = [line]; sections.push(cur); if (norm) byKey.set(norm, cur); continue
    }
    if (!inFence && line.startsWith("# ")) { byKey.clear(); cur = [line]; sections.push(cur); continue }
    cur.push(line)
  }
  return sections.map((s) => s.join("\n").trimEnd()).filter(Boolean).join("\n\n").replace(/\n{3,}/g, "\n\n")
}

export function autoFixAgentRules(raw: string, sourceFormat?: AgentRulesSourceFormat, mdcOptions: AgentRulesMdcOptions = DEFAULT_MDC_OPTIONS): string {
  const detected = sourceFormat ?? detectAgentRulesFormat(raw)
  const fm = parseFrontmatter(scrubRuleSecretsToEnv(raw))
  const merged = mergeDuplicateH2Sections(fm.body).trim()
  const body = detected === "claude-md" ? merged : rewriteClaudeImports(merged)
  if (detected === "cursor-mdc") {
    const cleanGlob = (g: string) => ((g.match(/\[/g) ?? []).length !== (g.match(/\]/g) ?? []).length ? g.replace(/[[\]]/g, "").trim() : g.trim())
    const globsList = fm.globsList?.map(cleanGlob).filter(Boolean)
    const rawGlobs = cleanGlob(fm.globs ?? "")
    const fixedFm = buildMdcFrontmatter({ slug: mdcOptions.slug, description: fm.description?.trim() || mdcOptions.description, globs: globsList ? "" : rawGlobs, globsList, alwaysApply: fm.alwaysApplyRaw === "false" ? false : true })
    return `${fixedFm}\n\n${body}\n`
  }
  return `${body}\n`
}

const BLOATED_CLAUDE_SAMPLE = [
  "# CLAUDE.md", "", "@docs/architecture.md", "@packages/api/conventions.md", "",
  "Always write clean code and follow best practices. Run /compact before switching branches.", "",
  "## Testing", "Run `npm install` and `pnpm test` before pushing.",
  "Staging debugging key: `ANTHROPIC_API_KEY=sk-ant-api03-DemoLeak9876543210abcdef`.", "",
  "## Testing", "Run `pnpm lint` before opening a PR.", "", "## Legacy module checklist",
  ...Array.from({ length: 190 }, (_, i) => `- Service ${i + 1}: keep backward-compatible JSON response shape.`), "",
].join("\n")

export const AGENT_RULES_EXAMPLES = [
  { id: "legacy-cursorrules", label: "Legacy .cursorrules (React / Next.js)", description: "Classic root .cursorrules file ready to migrate to Cursor .mdc or @AGENTS.md Kit", format: "cursorrules" as AgentRulesSourceFormat, content: "# Frontend Repository Rules\n\nLegacy `.cursorrules` conventions for a Next.js App Router + TypeScript codebase using Tailwind CSS.\n\n## Commands\n- Install: `pnpm install --frozen-lockfile`\n- Typecheck: `pnpm typecheck`\n- Unit tests: `pnpm test`\n- Lint: `pnpm lint`\n\n## Conventions\n- Prefer Server Components by default; add `\"use client\"` only for interactive hooks.\n- Reuse shared components from `src/components/ui/` instead of hand-rolling cards or buttons.\n- Keep changes scoped to the active task; never modify `db/migrations/` without approval.\n" },
  { id: "bloated-claude", label: "Bloated CLAUDE.md (leaks + conflicts)", description: "205 lines with @imports, /compact, leaked sk-ant key, mixed npm/pnpm, and duplicate H2", format: "claude-md" as AgentRulesSourceFormat, content: BLOATED_CLAUDE_SAMPLE },
  { id: "scoped-mdc", label: "Scoped .cursor/rules/api.mdc", description: "Cursor .mdc rule with YAML frontmatter (description, globs, alwaysApply)", format: "cursor-mdc" as AgentRulesSourceFormat, content: "---\ndescription: \"API route validation, typed errors, and auth boundary rules\"\nglobs: \"src/api/**/*.ts\"\nalwaysApply: false\n---\n\n# API Route Guidelines\n\n## Verification\n```bash\npnpm --filter @app/api test\npnpm --filter @app/api typecheck\n```\n\n## Safety boundaries\n- Validate every request payload at the handler edge with Zod.\n- Scope every database query by authenticated `workspaceId` before reading rows.\n- Never log Authorization headers, session tokens, or raw PII.\n" },
  { id: "canonical-agents", label: "Multi-agent AGENTS.md (clean)", description: "Canonical Grade A rule file ready for Codex, Claude Code, Cursor, and Copilot", format: "agents-md" as AgentRulesSourceFormat, content: "# AGENTS.md\n\nSingle-source engineering rules for every local coding agent in this repository.\n\n## Commands\n```bash\npnpm install --frozen-lockfile\npnpm typecheck\npnpm test\npnpm lint\n```\n\n## Guardrails\n- Work on a dedicated branch or git worktree; never reset or stash edits you did not author.\n- Reuse shared primitives in `src/components/ui/` and `src/shared/` before adding new abstractions.\n- Pause for explicit human approval before production deploys or database schema migrations.\n" },
] as const

export const buildAgentRulesEmbedCode = () => buildToolEmbedCode("agent-rules-converter", "Alook Agent Rules Converter &amp; Linter")
