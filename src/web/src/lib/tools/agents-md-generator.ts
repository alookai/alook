export type OutputFormat = "agents-md" | "claude-md" | "both"
export type TechStackId = "nextjs-ts" | "python-fastapi" | "go-service" | "rust" | "fullstack-monorepo"
export type CodingAgentId = "claude-code" | "codex" | "cursor-cli" | "opencode" | "pi" | "grok-build"
export type CollaborationMode = "solo" | "multi-agent-review" | "shared-team-rooms"
export type GuardrailId =
  | "tests-before-review"
  | "typecheck-lint-gate"
  | "human-approval-deploy-db"
  | "isolated-worktrees"
  | "local-pii-redaction"
  | "focused-diffs"
export type StarterPresetId = "nextjs-claude-codex" | "python-api-solo" | "multi-agent-team"

export type GeneratorConfig = {
  format: OutputFormat
  projectName: string
  testCommand: string
  lintCommand: string
  stack: TechStackId
  agents: readonly CodingAgentId[]
  collaboration: CollaborationMode
  guardrails: readonly GuardrailId[]
}

type TechStackSpec = {
  id: TechStackId
  label: string
  defaultProjectName: string
  defaultTestCommand: string
  defaultLintCommand: string
  installCommand: string
  devCommand: string
  conventions: readonly string[]
}

export const TECH_STACKS: readonly TechStackSpec[] = [
  {
    id: "nextjs-ts",
    label: "Next.js / TypeScript",
    defaultProjectName: "my-nextjs-app",
    defaultTestCommand: "pnpm test",
    defaultLintCommand: "pnpm typecheck && pnpm lint",
    installCommand: "pnpm install --frozen-lockfile",
    devCommand: "pnpm dev",
    conventions: [
      "Keep Server Components default; add `\"use client\"` only for stateful or browser-only islands.",
      "Prefer strict TypeScript types over `any`, and colocate component tests next to the feature.",
    ],
  },
  {
    id: "python-fastapi",
    label: "Python / FastAPI",
    defaultProjectName: "orders-api",
    defaultTestCommand: "uv run pytest",
    defaultLintCommand: "uv run ruff check . && uv run mypy src",
    installCommand: "uv sync --frozen",
    devCommand: "uv run fastapi dev src/app/main.py",
    conventions: [
      "Validate request and response payloads with Pydantic v2 models instead of raw dicts.",
      "Keep route handlers thin and isolate business logic plus database queries in service modules.",
    ],
  },
  {
    id: "go-service",
    label: "Go Service",
    defaultProjectName: "billing-service",
    defaultTestCommand: "go test -race ./...",
    defaultLintCommand: "golangci-lint run && go vet ./...",
    installCommand: "go mod download",
    devCommand: "go run ./cmd/server",
    conventions: [
      "Pass `context.Context` as the first parameter on all I/O and database calls.",
      "Wrap errors with `%w` so callers can inspect failures with `errors.Is` and `errors.As`.",
    ],
  },
  {
    id: "rust",
    label: "Rust",
    defaultProjectName: "sync-engine",
    defaultTestCommand: "cargo test --workspace",
    defaultLintCommand: "cargo clippy --workspace --all-targets -- -D warnings && cargo fmt --check",
    installCommand: "cargo fetch --locked",
    devCommand: "cargo run",
    conventions: [
      "Avoid `unwrap()` and `expect()` in production paths; return typed `Result` errors.",
      "Keep `unsafe` blocks isolated, documented with a `// SAFETY:` invariant, and covered by unit tests.",
    ],
  },
  {
    id: "fullstack-monorepo",
    label: "Full-Stack Monorepo",
    defaultProjectName: "acme-platform",
    defaultTestCommand: "pnpm turbo run test --affected",
    defaultLintCommand: "pnpm turbo run typecheck lint --affected",
    installCommand: "pnpm install --frozen-lockfile",
    devCommand: "pnpm dev",
    conventions: [
      "Share schemas, API contracts, and validators from `packages/shared` instead of duplicating types across apps.",
      "Run scoped workspace checks (`--filter` or `--affected`) during iteration before running full repo verification.",
    ],
  },
] as const

export const CODING_AGENTS: readonly { id: CodingAgentId; label: string; instructionNote: string }[] = [
  { id: "claude-code", label: "Claude Code", instructionNote: "Reads `CLAUDE.md` natively (or imports `AGENTS.md` via `@AGENTS.md`)." },
  { id: "codex", label: "OpenAI Codex", instructionNote: "Reads repository root and nested `AGENTS.md` files automatically." },
  { id: "cursor-cli", label: "Cursor CLI", instructionNote: "Reads `AGENTS.md` at repo root alongside `.cursor/rules`." },
  { id: "opencode", label: "OpenCode", instructionNote: "Loads `AGENTS.md` automatically at session start." },
  { id: "pi", label: "Pi", instructionNote: "Follows root and subdirectory `AGENTS.md` instructions." },
  { id: "grok-build", label: "Grok Build", instructionNote: "Uses `AGENTS.md` for repo commands, style rules, and review gates." },
] as const

export const COLLABORATION_MODES: readonly { id: CollaborationMode; label: string; summary: string }[] = [
  { id: "solo", label: "Solo Developer", summary: "One engineer guiding local agents on a single machine." },
  { id: "multi-agent-review", label: "Multi-Agent Code Review", summary: "One agent implements while a second agent reviews diffs and tests." },
  { id: "shared-team-rooms", label: "Shared Team & Client Rooms", summary: "Multiple humans and local coding agents collaborating in shared rooms." },
] as const

export const ENGINEERING_GUARDRAILS: readonly { id: GuardrailId; label: string; rule: string }[] = [
  { id: "tests-before-review", label: "Tests green before review", rule: "Run the affected test suite and paste the exact pass summary before requesting review. Never ask reviewers to inspect failing tests." },
  { id: "typecheck-lint-gate", label: "Typecheck & lint gate", rule: "Run typecheck and lint with zero errors and zero new warnings before committing." },
  { id: "human-approval-deploy-db", label: "Human approval before deploy/DB migration", rule: "Pause for explicit human approval before running production deploys, destructive commands, billing changes, or database schema migrations." },
  { id: "isolated-worktrees", label: "Isolated git worktrees per task", rule: "Use a dedicated branch and isolated `git worktree` per task. Never reset, amend, or stash another agent's or teammate's changes." },
  { id: "local-pii-redaction", label: "Local PII & secret redaction", rule: "Keep `.env` files, API tokens, and customer PII local. Redact credentials and private identifiers before posting logs or diffs to shared channels." },
  { id: "focused-diffs", label: "Keep diffs focused (<2k lines)", rule: "Keep each PR focused on one goal and under 2,000 changed lines. Reuse existing primitives instead of copying or hand-rolling lookalike code." },
] as const

export const OUTPUT_FORMATS: readonly { id: OutputFormat; label: string; filename: string }[] = [
  { id: "agents-md", label: "AGENTS.md", filename: "AGENTS.md" },
  { id: "claude-md", label: "CLAUDE.md", filename: "CLAUDE.md" },
  { id: "both", label: "Both (bridge)", filename: "AGENTS.md" },
] as const

export const DEFAULT_GENERATOR_CONFIG: GeneratorConfig = {
  format: "agents-md",
  projectName: "my-nextjs-app",
  testCommand: "pnpm test",
  lintCommand: "pnpm typecheck && pnpm lint",
  stack: "nextjs-ts",
  agents: ["claude-code", "codex"],
  collaboration: "shared-team-rooms",
  guardrails: [
    "tests-before-review",
    "typecheck-lint-gate",
    "human-approval-deploy-db",
    "isolated-worktrees",
    "local-pii-redaction",
    "focused-diffs",
  ],
}

export const STARTER_PRESETS: readonly { id: StarterPresetId; label: string; config: GeneratorConfig }[] = [
  {
    id: "nextjs-claude-codex",
    label: "Next.js + Claude & Codex",
    config: {
      ...DEFAULT_GENERATOR_CONFIG,
      format: "both",
      projectName: "web-app",
      stack: "nextjs-ts",
      agents: ["claude-code", "codex"],
      collaboration: "multi-agent-review",
      guardrails: ["tests-before-review", "typecheck-lint-gate", "isolated-worktrees", "focused-diffs"],
    },
  },
  {
    id: "python-api-solo",
    label: "Python API Solo",
    config: {
      format: "claude-md",
      projectName: "orders-api",
      testCommand: "uv run pytest",
      lintCommand: "uv run ruff check . && uv run mypy src",
      stack: "python-fastapi",
      agents: ["claude-code"],
      collaboration: "solo",
      guardrails: ["tests-before-review", "typecheck-lint-gate", "human-approval-deploy-db"],
    },
  },
  {
    id: "multi-agent-team",
    label: "Multi-Agent Team",
    config: {
      format: "both",
      projectName: "acme-platform",
      testCommand: "pnpm turbo run test --affected",
      lintCommand: "pnpm turbo run typecheck lint --affected",
      stack: "fullstack-monorepo",
      agents: ["claude-code", "codex", "cursor-cli", "opencode"],
      collaboration: "shared-team-rooms",
      guardrails: [
        "tests-before-review",
        "typecheck-lint-gate",
        "human-approval-deploy-db",
        "isolated-worktrees",
        "local-pii-redaction",
        "focused-diffs",
      ],
    },
  },
] as const

export const AGENTS_MD_TOOL_URL = "https://alook.ai/tools/agents-md-generator"

export function getTechStackSpec(stackId: TechStackId): TechStackSpec {
  return TECH_STACKS.find((item) => item.id === stackId) ?? TECH_STACKS[0]
}

function sanitizeInlineText(raw: string, fallback: string, maxLength = 80): string {
  return (
    raw.replace(/[\r\n\t]+/g, " ").replace(/[`#<>]/g, "").replace(/\s{2,}/g, " ").trim().slice(0, maxLength) ||
    fallback
  )
}

function sanitizeCommand(raw: string, fallback: string, maxLength = 140): string {
  return raw.replace(/[\r\n]+/g, " ").replace(/```+/g, "").replace(/\s{2,}/g, " ").trim().slice(0, maxLength) || fallback
}

function buildCollaborationRules(mode: CollaborationMode): readonly string[] {
  if (mode === "solo") {
    return [
      "Summarize changed files, exact commands run, and any remaining edge cases before closing a task.",
      "Ask before making breaking API changes or expanding scope beyond the current request.",
    ]
  }
  if (mode === "multi-agent-review") {
    return [
      "Separate implementation from review: the authoring agent delivers a clean diff with green tests, and a second agent audits behavior, regressions, and edge cases.",
      "Every bug caught in code review must add or strengthen a regression test alongside the fix.",
      "Report concrete evidence in handoffs: branch name, file paths, commands run, and observed output.",
    ]
  }
  return [
    "Keep task handoffs visible in the shared team channel: post scope, commit SHA, test output, and screenshots when UI changes.",
    "Respect active teammates and sibling agents: coordinate ownership before editing shared modules, and never claim another task's branch.",
    "Route production deploys, schema migrations, and external client-facing actions through explicit human approval before executing.",
    "Keep local folders and secrets on your own machine; share only scrubbed summaries, diffs, and approved artifacts in team or client rooms.",
  ]
}

export type GeneratedMarkdownResult = {
  filename: string
  content: string
  bridgeFilename?: string
  bridgeContent?: string
  lineCount: number
  estimatedTokens: number
}

export function generateAgentsMd(config: GeneratorConfig): GeneratedMarkdownResult {
  const stack = getTechStackSpec(config.stack)
  const projectName = sanitizeInlineText(config.projectName, stack.defaultProjectName)
  const testCommand = sanitizeCommand(config.testCommand, stack.defaultTestCommand)
  const lintCommand = sanitizeCommand(config.lintCommand, stack.defaultLintCommand)
  const selectedAgents = CODING_AGENTS.filter((agent) => config.agents.includes(agent.id))
  const selectedGuardrails = ENGINEERING_GUARDRAILS.filter((guardrail) => config.guardrails.includes(guardrail.id))

  const isClaudePrimary = config.format === "claude-md"
  const filename = isClaudePrimary ? "CLAUDE.md" : "AGENTS.md"
  const lines: string[] = [
    `${isClaudePrimary ? "# CLAUDE.md" : "# AGENTS.md"} — ${projectName}`,
    "",
    `Repository instructions for coding agents working on **${projectName}** (${stack.label}). Keep this file concise, concrete, and updated whenever build or review rules change.`,
    "",
    "## Commands",
    "",
    "```bash",
    "# Install dependencies",
    stack.installCommand,
    "",
    "# Run local dev",
    stack.devCommand,
    "",
    "# Run tests",
    testCommand,
    "",
    "# Typecheck & lint",
    lintCommand,
    "```",
    "",
    "## Stack conventions",
    "",
    ...stack.conventions.map((rule) => `- ${rule}`),
  ]

  if (selectedGuardrails.length > 0) {
    lines.push("", "## Engineering guardrails", "", ...selectedGuardrails.map((g) => `- **${g.label}**: ${g.rule}`))
  }

  lines.push("", "## Collaboration & handoff", "", ...buildCollaborationRules(config.collaboration).map((r) => `- ${r}`))

  if (selectedAgents.length > 0) {
    lines.push("", "## Active coding agents", "", ...selectedAgents.map((a) => `- **${a.label}**: ${a.instructionNote}`))
  }

  let bridgeContent: string | undefined
  let bridgeFilename: string | undefined
  if (config.format === "both") {
    bridgeFilename = "CLAUDE.md"
    bridgeContent = "@AGENTS.md\n\nFollow `AGENTS.md` as the single source of truth for commands, guardrails, and team handoffs."
    lines.push(
      "",
      "---",
      "",
      "## Companion `CLAUDE.md` bridge (2 lines)",
      "",
      "Save the snippet below as `CLAUDE.md` at the repo root so Claude Code stays synced with `AGENTS.md` without duplicating rules:",
      "",
      "```markdown",
      bridgeContent,
      "```",
    )
  }

  const content = `${lines.join("\n")}\n`
  return {
    filename,
    content,
    ...(bridgeFilename ? { bridgeFilename } : {}),
    ...(bridgeContent ? { bridgeContent } : {}),
    lineCount: lines.length,
    estimatedTokens: Math.max(1, Math.round(content.length / 4)),
  }
}

export function buildAgentsMdEmbedCode(): string {
  return [
    `<iframe src="${AGENTS_MD_TOOL_URL}?embed=1" title="Alook AGENTS.md &amp; CLAUDE.md Generator" width="100%" height="760" style="border:1px solid #d6cec0;border-radius:16px" loading="lazy"></iframe>`,
    `<p style="margin-top:8px;font-size:13px">Powered by <a href="${AGENTS_MD_TOOL_URL}" target="_blank" rel="noopener">Alook AGENTS.md Generator</a></p>`,
  ].join("\n")
}
