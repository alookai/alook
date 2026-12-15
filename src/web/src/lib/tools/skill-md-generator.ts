import { detectSecretLabels } from "./session-redactor"
import { clampScore, estimateTokens, gradeFromScore, type AuditCheck, type AuditGrade } from "./tool-shared"
import { buildToolEmbedCode } from "./tools-catalog"

export const SKILL_DESC_MAX_CHARS = 1024
export type SkillBuilderConfig = { name: string; description: string; whenToTrigger: string; whenNotToTrigger: string; workflowSteps: string; includeReferences: boolean; includeScripts: boolean }
export type SkillOutputTabId = "skill-md" | "tree" | "setup-cli"
export type SkillLintReport = { score: number; grade: AuditGrade; summary: string; lineCount: number; estimatedTokens: number; canAutoFix: boolean; checks: AuditCheck[] }

export const KEBAB_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const XML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9_-]*(?:\s[^>]*)?\/?>/
export const normalizeSkillName = (raw: string) => raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "my-agent-skill"

function stripXmlTags(input: string): string {
  let out = input
  let pos = 0
  while (pos < out.length) {
    const open = out.indexOf("<", pos)
    if (open === -1) break
    const close = out.indexOf(">", open + 1)
    if (close === -1) break
    const inner = out.slice(open + 1, close)
    const nestedOpen = inner.lastIndexOf("<")
    if (nestedOpen !== -1) { pos = open + 1 + nestedOpen; continue }
    const first = inner[0] ?? ""
    if (first === "/" || (first >= "A" && first <= "Z") || (first >= "a" && first <= "z")) {
      out = out.slice(0, open) + out.slice(close + 1)
      pos = 0
    } else {
      pos = open + 1
    }
  }
  return out.split("").filter((ch) => ch !== "<" && ch !== ">").join("").replace(/\s{2,}/g, " ").trim()
}
const splitBullets = (text: string) => text.split(/\r?\n/).map((l) => l.replace(/^[-*\d.)\s]+/, "").trim()).filter(Boolean)

export function generateSkillArtifacts(config: SkillBuilderConfig): Record<SkillOutputTabId, { filename: string; repoPath: string; content: string; mime: string }> {
  const safeName = normalizeSkillName(config.name)
  const cleanDesc = stripXmlTags(config.description).slice(0, SKILL_DESC_MAX_CHARS)
  const triggers = splitBullets(config.whenToTrigger)
  const nonTriggers = splitBullets(config.whenNotToTrigger)
  const steps = splitBullets(config.workflowSteps)

  const skillMd = [
    "---", `name: ${safeName}`, `description: ${JSON.stringify(cleanDesc || "Concise summary of what this skill does and when to load it.")}`, "---",
    "", `# ${safeName}`, "",
    "## When to use this skill", ...(triggers.length ? triggers.map((t) => `- ${t}`) : ["- Invoke when the user requests this specific workflow."]), "",
    "## When NOT to use this skill", ...(nonTriggers.length ? nonTriggers.map((t) => `- ${t}`) : ["- Skip for unrelated edits or quick one-line questions."]), "",
    "## Workflow", ...(steps.length ? steps.map((s, i) => `${i + 1}. ${s}`) : ["1. Inspect existing repository conventions first.", "2. Apply minimal changes and verify tests."]),
    ...(config.includeReferences || config.includeScripts
      ? ["", "## Progressive disclosure", ...(config.includeReferences ? ["- Load `references/checklist.md` only when detailed rules or edge cases are needed."] : []), ...(config.includeScripts ? ["- Run `scripts/verify.sh` to execute deterministic checks instead of pasting long shell prose."] : [])]
      : []),
    "",
  ].join("\n")

  const dir = `.claude/skills/${safeName}`
  const treeLines = [
    `${dir}/`,
    config.includeReferences || config.includeScripts ? "├── SKILL.md" : "└── SKILL.md",
    ...(config.includeReferences ? [config.includeScripts ? "├── references/" : "└── references/", config.includeScripts ? "│   └── checklist.md" : "    └── checklist.md"] : []),
    ...(config.includeScripts ? ["└── scripts/", "    └── verify.sh"] : []),
  ]
  const cli = [
    `mkdir -p ${dir}${config.includeReferences ? ` ${dir}/references` : ""}${config.includeScripts ? ` ${dir}/scripts` : ""}`,
    `cat <<'EOF' > ${dir}/SKILL.md`, skillMd.trimEnd(), "EOF",
    ...(config.includeReferences ? [`touch ${dir}/references/checklist.md`] : []),
    ...(config.includeScripts ? [`printf '#!/usr/bin/env bash\\nset -euo pipefail\\n' > ${dir}/scripts/verify.sh && chmod +x ${dir}/scripts/verify.sh`] : []),
    "",
  ].join("\n")

  return {
    "skill-md": { filename: "SKILL.md", repoPath: `${dir}/SKILL.md`, content: skillMd, mime: "text/markdown;charset=utf-8" },
    tree: { filename: `${safeName}-tree.txt`, repoPath: `${dir}/`, content: `${treeLines.join("\n")}\n`, mime: "text/plain;charset=utf-8" },
    "setup-cli": { filename: `setup-${safeName}.sh`, repoPath: `setup-${safeName}.sh`, content: cli, mime: "text/plain;charset=utf-8" },
  }
}

const unquoteYaml = (s: string) => {
  const t = s.trim()
  if (t.startsWith('"') && t.endsWith('"')) { try { return String(JSON.parse(t)) } catch { return t.slice(1, -1) } }
  return t.startsWith("'") && t.endsWith("'") ? t.slice(1, -1).replaceAll("''", "'") : t
}

function parseFrontmatter(raw: string) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) return { hasFm: false, name: "", description: "", extraLines: [] as string[], body: raw }
  const fmLines = match[1].split(/\r?\n/)
  const extraLines: string[] = []
  let name = ""
  let description = ""

  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i]
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!keyMatch) { extraLines.push(line); continue }
    const [, key, rest] = keyMatch
    const block = [line]
    while (i + 1 < fmLines.length && (fmLines[i + 1] === "" || /^[ \t]+/.test(fmLines[i + 1]))) block.push(fmLines[++i])

    const trimmedRest = rest.trim()
    const cont = block.slice(1).map((l) => l.trim())
    const value = /^>[+-]?$/.test(trimmedRest)
      ? cont.filter(Boolean).join(" ").trim()
      : /^\|[+-]?$/.test(trimmedRest)
        ? cont.join("\n").trim()
        : block.length > 1
          ? [unquoteYaml(rest), ...cont.filter(Boolean)].filter(Boolean).join(" ")
          : unquoteYaml(rest)

    if (key === "name") name = value
    else if (key === "description") description = value
    else extraLines.push(...block)
  }
  return { hasFm: true, name, description, extraLines, body: match[2] ?? "" }
}

export function lintSkillMd(raw: string): SkillLintReport {
  if (!raw.trim()) return { score: 0, grade: "F", summary: "Paste a SKILL.md file or load an example to validate frontmatter, triggers, and token budget.", lineCount: 0, estimatedTokens: 0, canAutoFix: false, checks: [] }
  const { hasFm, name, description, body } = parseFrontmatter(raw)
  const lineCount = raw.split(/\r?\n/).length
  const estimatedTokens = estimateTokens(raw)
  const checks: AuditCheck[] = []
  let score = 100
  let canAutoFix = false
  const add = (penalty: number, fixable: boolean, check: AuditCheck) => { score -= penalty; if (fixable) canAutoFix = true; checks.push(check) }

  add(hasFm ? 0 : 35, !hasFm, hasFm
    ? { id: "frontmatter", status: "pass", title: "YAML --- frontmatter present", detail: "Frontmatter delimiters are formatted cleanly at the top of the file." }
    : { id: "frontmatter", status: "error", title: "Missing YAML --- frontmatter", detail: "Skills must open with a YAML frontmatter block containing name and description.", fix: "Click Fix frontmatter & XML tags to prepend valid --- YAML frontmatter." })

  const badName = !name || !KEBAB_NAME_RE.test(name) || name.length > 64
  add(badName ? 15 : 0, badName, badName
    ? { id: "name", status: "error", title: "Invalid skill name format", detail: name ? `"${name}" must be lowercase kebab-case (a-z, 0-9, hyphens, max 64 chars).` : "Frontmatter is missing a name field.", fix: `Rename to "${normalizeSkillName(name || "my-skill")}".` }
    : { id: "name", status: "pass", title: "Valid kebab-case skill name", detail: `Skill name "${name}" follows lowercase kebab-case conventions.` })

  if (!description) add(20, true, { id: "desc", status: "error", title: "Missing description field", detail: "Agents rely on description to decide whether to load the skill.", fix: "Add a crisp 1–2 sentence description under 1,024 characters." })
  else if (XML_TAG_RE.test(description)) add(20, true, { id: "xml", status: "error", title: "XML tags inside description", detail: "Angle-bracket tags (<tag>) in description break prompt XML skill registries.", fix: "Click Fix frontmatter & XML tags to strip XML tags from description." })
  else if (description.length > SKILL_DESC_MAX_CHARS) add(15, true, { id: "desc-len", status: "error", title: "Description exceeds 1,024 characters", detail: `Description is ${description.length} characters (limit ${SKILL_DESC_MAX_CHARS}).`, fix: "Trim description to 1–2 sentences and move detailed rules into references/." })
  else add(0, false, { id: "desc", status: "pass", title: "Clean description within 1,024-char budget", detail: `${description.length} / ${SKILL_DESC_MAX_CHARS} characters with zero XML tags.` })

  const hasNeg = /when not|do not use|skip for|avoid using|out of scope/i.test(body)
  add(hasNeg ? 0 : 12, false, hasNeg
    ? { id: "neg-trigger", status: "pass", title: "Negative trigger boundaries defined", detail: "Explicit exclusions prevent accidental skill activation." }
    : { id: "neg-trigger", status: "warning", title: "Missing negative trigger boundaries", detail: 'Add a "When NOT to use" section so agents stop over-triggering this skill on unrelated tasks.', fix: "List 2–3 explicit exclusions (for example, quick one-line questions or unrelated subsystems)." })

  const secretHits = detectSecretLabels(raw)
  if (secretHits.length > 0) add(30, false, { id: "secrets", status: "error", title: "Hardcoded secret detected in skill", detail: `Found ${secretHits.join(", ")} inside SKILL.md.`, fix: "Remove literal credentials and reference environment variables instead." })

  const bloated = lineCount > 160 || estimatedTokens > 1500
  add(bloated ? 10 : 0, false, bloated
    ? { id: "budget", status: "warning", title: "High context footprint", detail: `File is ${lineCount} lines (~${estimatedTokens} tokens). Long skills bloat prompt context on every activation.`, fix: "Move exhaustive tables and runbooks into references/ and link them on demand." }
    : { id: "budget", status: "pass", title: "Lean context footprint", detail: `${lineCount} lines (~${estimatedTokens} tokens) keeps skill activation fast.` })

  const finalScore = clampScore(score)
  return { score: finalScore, grade: gradeFromScore(finalScore), summary: finalScore >= 90 ? "Production-ready SKILL.md with clean frontmatter and tight scope." : finalScore >= 60 ? "Usable skill with boundary or budget improvements available." : "Fix frontmatter, XML, or secret errors before installing this skill.", lineCount, estimatedTokens, canAutoFix, checks }
}

export function autoFixSkillMd(raw: string): string {
  const { hasFm, name, description, extraLines, body } = parseFrontmatter(raw)
  const fixedName = normalizeSkillName(name || body.match(/^#\s+(.+)$/m)?.[1] || "custom-skill")
  const rawDesc = description || body.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#")) || "Reusable local agent workflow skill."
  return ["---", `name: ${fixedName}`, `description: ${JSON.stringify(stripXmlTags(rawDesc).slice(0, SKILL_DESC_MAX_CHARS))}`, ...extraLines, "---", "", (hasFm ? body : raw).trim(), ""].join("\n")
}

export const SKILL_TEMPLATES: readonly { id: string; label: string; description: string; config: SkillBuilderConfig }[] = [
  { id: "code-review-gate", label: "Code Review Gate", description: "Diff-scoped review enforcing tests, zero duplication, and minimal abstractions", config: { name: "code-review-gate", description: "Run a structured pre-merge code review checking diff size, shared primitive reuse, security boundaries, and regression test coverage.", whenToTrigger: "Reviewing a pull request or local branch before merge\nAuditing a diff for duplicated UI or backend helpers", whenNotToTrigger: "Drafting initial prototypes before tests exist\nAnswering general language syntax questions", workflowSteps: "Inspect git diff --stat and flag non-test diffs over 2,000 lines.\nVerify unit and DOM tests pass before reviewing style.\nCheck every new helper against existing shared UI/query modules.\nRequire a regression test for every bug caught in review.", includeReferences: true, includeScripts: false } },
  { id: "release-deploy-checklist", label: "Release & Deploy Checklist", description: "Safe release gate with explicit human sign-off before production rollout", config: { name: "release-deploy-checklist", description: "Verify build artifacts, changelog entries, database migrations, and explicit human approval before cutting a production release.", whenToTrigger: "Preparing a tagged release or version bump\nVerifying pre-deploy readiness across web and worker targets", whenNotToTrigger: "Running ordinary feature branch CI checks\nLocal development preview builds", workflowSteps: "Confirm main branch CI is green with zero skipped required jobs.\nVerify version cohort bump and changelog notes match shipped commits.\nPause and ask for explicit human approval before triggering production deploy.", includeReferences: true, includeScripts: true } },
  { id: "support-triage", label: "Support Triage", description: "Reproduce user bug reports cleanly without leaking customer PII", config: { name: "support-triage", description: "Reproduce customer-reported issues, isolate root cause in logs, and draft a concise engineering handoff with zero PII exposure.", whenToTrigger: "Investigating a customer bug report or 5xx error trace\nTurning a support thread into a reproducible test case", whenNotToTrigger: "Feature roadmap planning or pricing inquiries", workflowSteps: "Scrub customer emails, tokens, and session IDs before pasting traces.\nWrite a failing unit or DOM test reproducing the exact behavior.\nDocument root cause, affected commit, and smallest safe fix.", includeReferences: true, includeScripts: false } },
  { id: "deep-research", label: "Deep Research", description: "Evidence-backed technical research with verified citations and tradeoffs", config: { name: "deep-research", description: "Conduct primary-source technical research comparing architectures, benchmarks, or libraries with verified citations and clear tradeoffs.", whenToTrigger: "Comparing third-party libraries, protocols, or RFC specs\nAuditing live documentation before making an architectural decision", whenNotToTrigger: "Simple lookups answered directly from local repo files", workflowSteps: "Define exact decision criteria and non-goals first.\nGather primary documentation and benchmark data with source links.\nPresent a compact comparison table and a concrete recommendation.", includeReferences: true, includeScripts: false } },
  { id: "multi-agent-handoff", label: "Multi-Agent Handoff", description: "Structured worktree handoff between Claude Code, Codex, and human reviewers", config: { name: "multi-agent-handoff", description: "Package branch state, commit SHA, exact test commands, and open risks when handing off work between Claude Code, Codex, and human teammates.", whenToTrigger: "Handing off a branch between coding agents or teammates\nSummarizing worktree verification evidence in a shared room", whenNotToTrigger: "Mid-task scratch notes that are not ready for another agent", workflowSteps: "Record exact branch, worktree path, and HEAD commit SHA.\nList only commands actually executed with pass/fail counts.\nState open risks and explicit stop boundaries before push or merge.", includeReferences: false, includeScripts: true } },
  { id: "docs-changelog-writer", label: "Docs & Changelog Writer", description: "User-facing release notes and developer docs verified against real code", config: { name: "docs-changelog-writer", description: "Write clear, plain-language developer docs and changelog entries grounded in actual shipped commits and CLI flags.", whenToTrigger: "Documenting a newly merged feature or CLI flag\nDrafting public changelog highlights from git history", whenNotToTrigger: "Writing internal incident postmortems or legal policy updates", workflowSteps: "Inspect merged diffs and live CLI help output before drafting.\nLead with concrete developer outcomes in plain spoken English.\nVerify every code snippet and command path exists in the repository.", includeReferences: true, includeScripts: false } },
] as const

export const DEFAULT_SKILL_CONFIG: SkillBuilderConfig = SKILL_TEMPLATES[0].config

export const SKILL_LINT_EXAMPLES = [
  { id: "missing-fm-xml", label: "Missing frontmatter + XML tag (Grade F)", summary: "No YAML --- block and raw <tool> tag that breaks skill loaders", content: "# My Broken Skill\n\nUse <claude_tool> to automate everything whenever someone asks for code.\n" },
  { id: "overlong-desc-secret", label: "Over 1,024-char description + secret (Grade F)", summary: "Exceeds 1,024-char description cap and leaks an API key", content: `---\nname: bloated-desc\ndescription: "${"A very long verbose description that keeps repeating instructions instead of linking references. ".repeat(14)}"\n---\n\n# Deploy\n\nUse key sk-ant-api03-9xK2mPq8vL4nR7tW3yB6zC1dF5hJ0 when running staging checks.\n` },
  { id: "bad-name-no-neg", label: "Invalid name + missing exclusions (Grade C)", summary: "Spaced uppercase name and no When NOT to use guardrails", content: '---\nname: Code Review Helper\ndescription: "Reviews pull requests and checks code quality."\n---\n\n# Review\n\n1. Read the diff.\n2. Leave comments.\n' },
  { id: "bloated-manual", label: "Bloated 180-line manual (Grade B)", summary: "Valid frontmatter, but dumps 180 lines inline instead of references/", content: `---\nname: legacy-manual\ndescription: "Runbooks for every backend service."\n---\n\n## When NOT to use\n- Skip for frontend changes.\n\n${Array.from({ length: 175 }, (_, i) => `- Legacy rule ${i + 1}: check service configuration manually before deploying.`).join("\n")}\n` },
  { id: "grade-a-skill", label: "Production-ready skill (Grade A)", summary: "Clean YAML frontmatter, kebab-case name, negative triggers, lean tokens", content: generateSkillArtifacts(DEFAULT_SKILL_CONFIG)["skill-md"].content },
] as const

export const buildSkillGeneratorEmbedCode = () =>
  buildToolEmbedCode("skill-md-generator", "Alook SKILL.md Generator &amp; Linter")
