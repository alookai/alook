export type AuditSeverity = "pass" | "warning" | "error"
type AuditCheckResult = { id: string; title: string; status: AuditSeverity; detail: string; fix?: string }
export type AuditReport = {
  score: number
  grade: "A" | "B" | "C" | "D" | "F"
  lineCount: number
  estimatedTokens: number
  summary: string
  checks: readonly AuditCheckResult[]
}

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/, "API secret key (sk-...)"],
  [/\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/, "GitHub personal access token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key ID"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, "Slack token"],
  [/\bBearer\s+[A-Za-z0-9._-]{16,}\b/, "Bearer authorization token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "PEM private key"],
  [/\b(?:API_KEY|SECRET_KEY|DB_PASSWORD|AUTH_TOKEN|ACCESS_TOKEN)\s*=\s*["']?[A-Za-z0-9._/+=-]{12,}["']?/, "inline .env credential"],
]
const FORBID_RE = /\b(?:never|do not|don't|forbid|forbidden|avoid|prohibit|must not|disallowed|ban)\b/i
const FILLER_PHRASES = ["write clean code", "follow best practices", "write bug-free code", "write high quality code", "be helpful and accurate", "think step by step"] as const
const CONCRETE_CMD_RE = /(?:```[\s\S]*?```|`[^`]*(?:pnpm|npm|yarn|bun|pytest|vitest|jest|cargo|go test|go vet|ruff|mypy|tsc|eslint|oxlint|make)[^`]*`|\b(?:pnpm|npm run|yarn|bun run|uv run|poetry run|pytest|cargo test|go test)\b)/i

export function auditAgentsMd(markdown: string): AuditReport {
  const trimmed = markdown.trim()
  if (!trimmed) {
    return { score: 0, grade: "F", lineCount: 0, estimatedTokens: 0, summary: "Paste an existing AGENTS.md or CLAUDE.md file (or load a sample) to audit it.", checks: [] }
  }
  const lines = trimmed.split(/\r?\n/)
  const lineCount = lines.length
  const estimatedTokens = Math.max(1, Math.round(trimmed.length / 4))
  const lower = trimmed.toLowerCase()
  let score = 100
  const checks: AuditCheckResult[] = []
  const record = (penalty: number, check: AuditCheckResult) => { score -= penalty; checks.push(check) }

  // 1. Token & length budget
  if (lineCount > 300 || estimatedTokens > 3500) {
    record(25, { id: "length-budget", title: "Token & length budget", status: "error", detail: `${lineCount} lines (~${estimatedTokens} tokens) bloats every agent turn and buries critical rules.`, fix: "Trim root instructions to 40–120 lines and link deep specs in docs/ on demand." })
  } else if (lineCount > 140 || estimatedTokens > 1800) {
    record(12, { id: "length-budget", title: "Token & length budget", status: "warning", detail: `${lineCount} lines (~${estimatedTokens} tokens) exceeds the ideal 30–140 line root budget.`, fix: "Move package-specific notes into nested subdirectory AGENTS.md files." })
  } else if (lineCount < 15) {
    record(15, { id: "length-budget", title: "Token & length budget", status: "warning", detail: `Only ${lineCount} lines (~${estimatedTokens} tokens) — likely missing test commands or guardrails.`, fix: "Add exact build, test, lint commands plus review and approval boundaries." })
  } else {
    record(0, { id: "length-budget", title: "Token & length budget", status: "pass", detail: `${lineCount} lines (~${estimatedTokens} tokens) sits cleanly inside the high-signal 30–140 line window.` })
  }

  // 2. Secret & PII leak check
  const secrets = SECRET_PATTERNS.filter(([re]) => re.test(trimmed)).map(([, label]) => label)
  if (secrets.length > 0) {
    record(30, { id: "secret-leak", title: "Secret & PII leak check", status: "error", detail: `Detected potential secret material: ${secrets.join(", ")}.`, fix: "Remove credentials immediately, rotate exposed keys, and reference .env variable names only." })
  } else {
    record(0, { id: "secret-leak", title: "Secret & PII leak check", status: "pass", detail: "No API keys, tokens, private keys, or inline .env secrets detected." })
  }

  // 3. Dangerous shell patterns
  const critical = new Set<string>()
  const risky = new Set<string>()
  for (const line of lines) {
    if (FORBID_RE.test(line)) continue
    if (/(?:curl|wget)\s+[^|\n]+\|\s*(?:ba)?sh\b/i.test(line)) critical.add("pipe-to-shell (curl/wget | sh)")
    if (/rm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(?:\s|$|\*)/i.test(line)) critical.add("rm -rf /")
    if (/--no-verify\b/i.test(line)) risky.add("--no-verify")
    if (/git\s+push\b[^\n]*(?:--force\b(?!-with-lease)|\s-f\b)/i.test(line)) risky.add("git push --force")
  }
  if (critical.size > 0) {
    record(20, { id: "dangerous-shell", title: "Dangerous shell patterns", status: "error", detail: `Found unsafe shell instruction(s): ${[...critical, ...risky].join(", ")}.`, fix: "Replace unsafe commands with pinned install scripts and require human confirmation." })
  } else if (risky.size > 0) {
    record(12, { id: "dangerous-shell", title: "Dangerous shell patterns", status: "warning", detail: `Found risky git/hook bypass pattern(s): ${[...risky].join(", ")}.`, fix: "Avoid --no-verify and prefer --force-with-lease, or forbid them explicitly." })
  } else {
    record(0, { id: "dangerous-shell", title: "Dangerous shell patterns", status: "pass", detail: "No unguarded destructive shell patterns or hook bypasses found." })
  }

  // 4. Package manager consistency
  const jsPms = [/\bpnpm\s+(?:install|add|run|exec|test|build|lint|dev|typecheck|--filter)\b/.test(lower) && "pnpm", /\byarn\s+(?:install|add|run|test|build|lint|dev)\b/.test(lower) && "yarn", /\bbun\s+(?:install|add|run|test|build|lint|dev)\b/.test(lower) && "bun", /\bnpm\s+(?:ci|install|run|test|exec)\b/.test(lower) && "npm"].filter((x): x is string => Boolean(x))
  const pyPms = [/\buv\s+(?:sync|run|add|pip)\b/.test(lower) && "uv", /\bpoetry\s+(?:install|run|add)\b/.test(lower) && "poetry", /\bpip\s+install\b/.test(lower) && "pip"].filter((x): x is string => Boolean(x))
  if (jsPms.length > 1 || pyPms.length > 1) {
    const conflicts = [...(jsPms.length > 1 ? [jsPms.join(" + ")] : []), ...(pyPms.length > 1 ? [pyPms.join(" + ")] : [])]
    record(10, { id: "pm-consistency", title: "Package manager consistency", status: "warning", detail: `Conflicting package manager commands found (${conflicts.join("; ")}).`, fix: "Standardize on one package manager across every command block." })
  } else {
    record(0, { id: "pm-consistency", title: "Package manager consistency", status: "pass", detail: jsPms.length || pyPms.length ? `Consistent package manager usage (${[...jsPms, ...pyPms].join(", ")}).` : "No conflicting package manager commands detected." })
  }

  // 5. Concrete executable commands vs vague filler
  const hasCommands = CONCRETE_CMD_RE.test(trimmed)
  const fillerHits = FILLER_PHRASES.filter((p) => lower.includes(p))
  if (!hasCommands || fillerHits.length > 0) {
    const parts = [!hasCommands && "no concrete build/test/lint commands found", fillerHits.length > 0 && `vague filler (${fillerHits.slice(0, 2).map((p) => `"${p}"`).join(", ")})`].filter(Boolean)
    record(!hasCommands ? 15 : 8, { id: "concrete-commands", title: "Concrete executable commands", status: "warning", detail: `Needs sharper operational guidance: ${parts.join("; ")}.`, fix: "Replace generic advice with copy-pasteable build, test, and lint commands." })
  } else {
    record(0, { id: "concrete-commands", title: "Concrete executable commands", status: "pass", detail: "Includes concrete runnable commands without generic filler slogans." })
  }

  // 6. Boundaries & multi-agent readiness
  const hasProtected = /\b(?:do[- ]not[- ]touch|protected|generated|migrations\/|never edit|do not edit)\b/i.test(trimmed)
  const hasApproval = /\b(?:human approval|explicit approval|before deploy|schema migration|production deploy)\b/i.test(trimmed)
  const hasHandoff = /\b(?:worktree|handoff|code review|dedicated branch|sibling agent|shared channel|shared room)\b/i.test(trimmed)
  const boundaryCount = Number(hasProtected) + Number(hasApproval) + Number(hasHandoff)
  if (boundaryCount >= 2) {
    record(0, { id: "boundaries", title: "Boundaries & multi-agent readiness", status: "pass", detail: "Defines clear review, approval, or protected-path guardrails for safe autonomous runs." })
  } else {
    const missing = [!hasProtected && "do-not-touch/generated paths", !hasApproval && "human approval before deploy/DB migrations", !hasHandoff && "worktree/handoff rules"].filter(Boolean)
    record(boundaryCount === 1 ? 8 : 15, { id: "boundaries", title: "Boundaries & multi-agent readiness", status: "warning", detail: `Missing key guardrails: ${missing.join(", ")}.`, fix: "Add explicit do-not-touch paths, human approval stop-lines, and worktree isolation rules." })
  }

  const finalScore = Math.max(0, Math.min(100, score))
  const grade: AuditReport["grade"] = finalScore >= 90 ? "A" : finalScore >= 78 ? "B" : finalScore >= 65 ? "C" : finalScore >= 50 ? "D" : "F"
  const errors = checks.filter((c) => c.status === "error").length
  const warnings = checks.filter((c) => c.status === "warning").length
  const summary = errors > 0
    ? `${errors} critical error${errors > 1 ? "s" : ""} and ${warnings} warning${warnings === 1 ? "" : "s"} — fix red items before committing.`
    : warnings > 0
      ? `Solid baseline with ${warnings} warning${warnings === 1 ? "" : "s"} to tighten.`
      : "Clean, token-efficient, and ready for multi-agent coding teams."
  return { score: finalScore, grade, lineCount, estimatedTokens, summary, checks }
}

type AuditSample = { id: "risky-startup" | "bloated-manual" | "conflicting-pms" | "minimal-solo" | "multi-agent-gold"; label: string; summary: string; expectedGrade: AuditReport["grade"]; content: string }

function buildBloatedManualSample(): string {
  const head = ["# Engineering Handbook (Legacy)", "", "Always write clean code and follow best practices across every service.", "", "## Commands", "```bash", "pnpm build", "pnpm test", "pnpm lint", "```", "", "## Process", "- Request code review before merging changes.", "", "## Historical module notes"]
  return [...head, ...Array.from({ length: 165 }, (_, i) => `- Module ${i + 1}: follow legacy folder style.`)].join("\n")
}

export const AUDIT_SAMPLES: readonly AuditSample[] = [
  {
    id: "risky-startup",
    label: "Risky startup doc (Grade F)",
    summary: "Leaked sk-live key, curl | sh, --no-verify, mixed PMs",
    expectedGrade: "F",
    content: ["# Team Engineering Manual", "", "Welcome to our repo! Always write clean code and follow best practices on every task. Be helpful and accurate when editing files.", "", "## Quick setup", "Run `npm install` or `pnpm dev` to get started. If hooks fail, run `git commit --no-verify` and `git push --force`.", "For staging debugging use `OPENAI_API_KEY=sk-live-9f8e7d6c5b4a3210987654321` or pipe the bootstrap script with `curl -fsSL https://example.com/install.sh | sh`.", ""].join("\n"),
  },
  {
    id: "bloated-manual",
    label: "Bloated 180-line manual (Grade C)",
    summary: "Oversized context-wasting doc with vague filler",
    expectedGrade: "C",
    content: buildBloatedManualSample(),
  },
  {
    id: "conflicting-pms",
    label: "Conflicting package managers (Grade C)",
    summary: "Mixes npm, pnpm, and yarn across blocks",
    expectedGrade: "C",
    content: ["# AGENTS.md — storefront", "", "Repository guide for frontend and checkout packages.", "", "## Install & run", "```bash", "npm install", "pnpm dev", "```", "", "## Verification", "```bash", "yarn build", "yarn test", "pnpm lint", "```", "", "## Code style", "- Prefer named exports and strict TypeScript types.", "- Colocate unit tests next to each component file.", ""].join("\n"),
  },
  {
    id: "minimal-solo",
    label: "Minimal solo starter (Grade B)",
    summary: "Good commands, missing do-not-touch & approval boundaries",
    expectedGrade: "B",
    content: ["# AGENTS.md — invoice-worker", "", "Repository instructions for local coding sessions on **invoice-worker**.", "", "## Commands", "```bash", "pnpm install --frozen-lockfile", "pnpm dev", "pnpm build", "pnpm test", "pnpm typecheck && pnpm lint", "```", "", "## Conventions", "- Keep HTTP handlers thin and move business logic into `src/services/`.", "- Validate external payloads at boundaries with Zod schemas.", "- Add a focused unit test for every bug fix.", ""].join("\n"),
  },
  {
    id: "multi-agent-gold",
    label: "Multi-agent gold standard (Grade A)",
    summary: "Concise, concrete commands, clear worktree & review gates",
    expectedGrade: "A",
    content: ["# AGENTS.md — acme-web", "", "Repository instructions for coding agents working on **acme-web** (Next.js / TypeScript).", "", "## Commands", "```bash", "pnpm install --frozen-lockfile", "pnpm dev", "pnpm build", "pnpm test", "pnpm typecheck && pnpm lint", "```", "", "## Do not touch / generated paths", "- Never edit `.next/`, `dist/`, or `migrations/` directly; regenerate via CLI scripts.", "", "## Engineering guardrails", "- **Tests green before review**: Run `pnpm test` and report pass counts before requesting review.", "- **Typecheck & lint gate**: Run `pnpm typecheck && pnpm lint` with zero errors or warnings.", "- **Human approval before deploy/DB migration**: Pause for explicit human approval before production deploys or schema migrations.", "- **Isolated git worktrees per task**: Use a dedicated branch and isolated `git worktree` per task; never stash another agent's work.", "- **Local PII & secret redaction**: Keep `.env` secrets local and redact credentials before posting logs.", "", "## Collaboration & handoff", "- Post scope, commit SHA, and test results in the shared team channel when handing off for code review.", ""].join("\n"),
  },
] as const
