import { estimateTokens } from "./tool-shared"
import { buildToolEmbedCode, toolUrl } from "./tools-catalog"

export type OutputFormat = "agents-md" | "claude-md" | "multi-tool"
export type TechStackId = "nextjs-ts" | "python-fastapi" | "go-service" | "rust" | "fullstack-monorepo"
export type CodingAgentId = "claude-code" | "codex" | "cursor-cli" | "opencode" | "pi" | "grok-build"
export type CollaborationMode = "solo" | "multi-agent-review" | "shared-team-rooms"
export type GuardrailId = "tests-before-review" | "typecheck-lint-gate" | "human-approval-deploy-db" | "isolated-worktrees" | "local-pii-redaction" | "focused-diffs"
export type GeneratedArtifactId = "agents-md" | "claude-md" | "cursor-mdc" | "copilot" | "setup-cli"

export type GeneratorConfig = {
  format: OutputFormat; projectName: string; buildCommand: string; testCommand: string; lintCommand: string
  doNotTouch: string; gotchas: string; stack: TechStackId; agents: readonly CodingAgentId[]
  collaboration: CollaborationMode; guardrails: readonly GuardrailId[]
}
type GeneratedArtifact = { id: GeneratedArtifactId; tabLabel: string; filename: string; repoPath: string; content: string; lineCount: number; estimatedTokens: number }
export type GeneratedMarkdownResult = { filename: string; content: string; files: readonly GeneratedArtifact[]; lineCount: number; estimatedTokens: number }
type TechStackSpec = { id: TechStackId; label: string; defaultProjectName: string; defaultBuildCommand: string; defaultTestCommand: string; defaultLintCommand: string; defaultDoNotTouch: string; installCommand: string; devCommand: string; conventions: readonly string[] }

export const TECH_STACKS: readonly TechStackSpec[] = [
  { id: "nextjs-ts", label: "Next.js / TypeScript", defaultProjectName: "my-nextjs-app", defaultBuildCommand: "pnpm build", defaultTestCommand: "pnpm test", defaultLintCommand: "pnpm typecheck && pnpm lint", defaultDoNotTouch: ".next/, dist/, migrations/", installCommand: "pnpm install --frozen-lockfile", devCommand: "pnpm dev", conventions: ["Keep Server Components default; add `\"use client\"` only for stateful or browser-only islands.", "Prefer strict TypeScript types over `any`, and colocate component tests next to the feature."] },
  { id: "python-fastapi", label: "Python / FastAPI", defaultProjectName: "orders-api", defaultBuildCommand: "uv build", defaultTestCommand: "uv run pytest", defaultLintCommand: "uv run ruff check . && uv run mypy src", defaultDoNotTouch: ".venv/, dist/, alembic/versions/", installCommand: "uv sync --frozen", devCommand: "uv run fastapi dev src/app/main.py", conventions: ["Validate request and response payloads with Pydantic v2 models instead of raw dicts.", "Keep route handlers thin and isolate business logic plus database queries in service modules."] },
  { id: "go-service", label: "Go Service", defaultProjectName: "billing-service", defaultBuildCommand: "go build ./...", defaultTestCommand: "go test -race ./...", defaultLintCommand: "golangci-lint run && go vet ./...", defaultDoNotTouch: "vendor/, bin/", installCommand: "go mod download", devCommand: "go run ./cmd/server", conventions: ["Pass `context.Context` as the first parameter on all I/O and database calls.", "Wrap errors with `%w` so callers can inspect failures with `errors.Is` and `errors.As`."] },
  { id: "rust", label: "Rust", defaultProjectName: "sync-engine", defaultBuildCommand: "cargo build --workspace", defaultTestCommand: "cargo test --workspace", defaultLintCommand: "cargo clippy --workspace --all-targets -- -D warnings && cargo fmt --check", defaultDoNotTouch: "target/, migrations/", installCommand: "cargo fetch --locked", devCommand: "cargo run", conventions: ["Avoid `unwrap()` and `expect()` in production paths; return typed `Result` errors.", "Keep `unsafe` blocks isolated, documented with a `// SAFETY:` invariant, and covered by unit tests."] },
  { id: "fullstack-monorepo", label: "Full-Stack Monorepo", defaultProjectName: "acme-platform", defaultBuildCommand: "pnpm turbo run build --affected", defaultTestCommand: "pnpm turbo run test --affected", defaultLintCommand: "pnpm turbo run typecheck lint --affected", defaultDoNotTouch: ".next/, dist/, migrations/", installCommand: "pnpm install --frozen-lockfile", devCommand: "pnpm dev", conventions: ["Share schemas, API contracts, and validators from `packages/shared` instead of duplicating types across apps.", "Run scoped workspace checks (`--filter` or `--affected`) during iteration before running full repo verification."] },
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

export const OUTPUT_FORMATS: readonly { id: OutputFormat; label: string }[] = [
  { id: "agents-md", label: "AGENTS.md" },
  { id: "claude-md", label: "CLAUDE.md" },
  { id: "multi-tool", label: "Multi-tool bundle" },
] as const

export const AGENTS_MD_TOOL_URL = toolUrl("agents-md-generator")
export const getTechStackSpec = (stackId: TechStackId): TechStackSpec => TECH_STACKS.find((i) => i.id === stackId) ?? TECH_STACKS[0]

const ALL_GUARDRAILS = ENGINEERING_GUARDRAILS.map((g) => g.id)
function presetFromStack(stack: TechStackId, overrides: Partial<GeneratorConfig> = {}): GeneratorConfig {
  const s = getTechStackSpec(stack)
  return { format: "multi-tool", projectName: s.defaultProjectName, buildCommand: s.defaultBuildCommand, testCommand: s.defaultTestCommand, lintCommand: s.defaultLintCommand, doNotTouch: s.defaultDoNotTouch, gotchas: "", stack, agents: ["claude-code", "codex"], collaboration: "shared-team-rooms", guardrails: ALL_GUARDRAILS, ...overrides }
}

export const DEFAULT_GENERATOR_CONFIG: GeneratorConfig = presetFromStack("nextjs-ts")

export const STARTER_PRESETS = [
  { id: "nextjs-claude-codex", label: "Next.js + Claude & Codex", description: "Multi-agent review, App Router & strict TS", config: presetFromStack("nextjs-ts", { projectName: "web-app", gotchas: 'Keep Server Components default; add "use client" only at interactive islands.\nNever suppress TypeScript errors with @ts-ignore or any.', collaboration: "multi-agent-review", guardrails: ["tests-before-review", "typecheck-lint-gate", "isolated-worktrees", "focused-diffs"] }) },
  { id: "fullstack-monorepo-team", label: "Full-Stack Monorepo Team", description: "Turborepo + shared team & client rooms", config: presetFromStack("fullstack-monorepo", { doNotTouch: ".next/, dist/, migrations/, packages/shared/generated/", gotchas: "Run scoped --affected tasks first; avoid full-repo runs when one package changed.\nKeep shared schemas and API contracts in packages/shared only.", agents: ["claude-code", "codex", "cursor-cli"] }) },
  { id: "python-fastapi-api", label: "Python FastAPI API", description: "Solo uv + pytest + ruff + Pydantic v2", config: presetFromStack("python-fastapi", { format: "claude-md", gotchas: "Validate every request and response with Pydantic v2 models instead of raw dicts.\nKeep database queries inside service modules, never in FastAPI route handlers.", agents: ["claude-code"], collaboration: "solo", guardrails: ["tests-before-review", "typecheck-lint-gate", "human-approval-deploy-db"] }) },
  { id: "go-microservice", label: "Go Microservice", description: "go test -race + golangci-lint + DB migration gate", config: presetFromStack("go-service", { format: "agents-md", doNotTouch: "vendor/, bin/, db/migrations/", gotchas: "Pass context.Context first on all I/O and DB calls; avoid context.Background() in handlers.\nPause for human approval before modifying db/migrations/ or production rollouts.", agents: ["codex", "claude-code"], collaboration: "multi-agent-review", guardrails: ["tests-before-review", "typecheck-lint-gate", "human-approval-deploy-db", "focused-diffs"] }) },
  { id: "rust-workspace-cli", label: "Rust Workspace / CLI", description: "cargo clippy -D warnings, zero unwrap()", config: presetFromStack("rust", { format: "agents-md", doNotTouch: "target/, Cargo.lock, migrations/", gotchas: "Avoid unwrap() and expect() in production paths; propagate typed Result errors.\nEvery unsafe block needs a // SAFETY: comment and dedicated unit test.", agents: ["codex", "opencode"], collaboration: "solo", guardrails: ["tests-before-review", "typecheck-lint-gate", "focused-diffs"] }) },
  { id: "ai-agent-startup", label: "AI Agent Startup (Multi-Agent)", description: "4 local CLIs, isolated worktrees & PII redaction", config: presetFromStack("fullstack-monorepo", { projectName: "agent-workspace", doNotTouch: ".next/, dist/, migrations/, src/generated/", gotchas: "Use an isolated git worktree per task; never reset or stash sibling agent branches.\nScrub .env keys, tokens, and customer PII locally before sharing logs in team rooms.", agents: ["claude-code", "codex", "cursor-cli", "opencode"] }) },
  { id: "open-source-library", label: "Open-Source Library", description: "Public semver contract, focused diffs & changelog gate", config: presetFromStack("nextjs-ts", { format: "agents-md", projectName: "kit-sdk", buildCommand: "pnpm build && pnpm publint", testCommand: "pnpm test --run", doNotTouch: "dist/, CHANGELOG.md, .changeset/", gotchas: "Treat exported types and signatures as public semver contracts; avoid breaking changes.\nInclude a changeset entry and migration note for every user-facing API change.", collaboration: "multi-agent-review", guardrails: ["tests-before-review", "typecheck-lint-gate", "focused-diffs"] }) },
  { id: "desktop-mobile-app", label: "Desktop / Mobile App", description: "Cross-platform build + 1440/390 visual QA gate", config: presetFromStack("fullstack-monorepo", { projectName: "companion-app", buildCommand: "pnpm build:desktop && pnpm build:mobile", testCommand: "pnpm test:unit && pnpm test:ui", lintCommand: "pnpm typecheck && pnpm lint", doNotTouch: "ios/Pods/, android/.gradle/, dist/, src-tauri/target/", gotchas: "Capture 1440px desktop and 390px mobile visual QA screenshots before opening a PR.\nGuard hover styles in @media (hover: hover) so touch targets never swallow first taps.", agents: ["claude-code", "codex", "cursor-cli"], guardrails: ["tests-before-review", "typecheck-lint-gate", "isolated-worktrees", "human-approval-deploy-db", "focused-diffs"] }) },
] as const

const cleanInline = (raw: string, fb: string, max = 80) => raw.replace(/[\r\n\t]+/g, " ").replace(/[`#<>]/g, "").replace(/\s{2,}/g, " ").trim().slice(0, max) || fb
const cleanCmd = (raw: string, fb: string) => raw.replace(/[\r\n]+/g, " ").replace(/```+/g, "").replace(/\s{2,}/g, " ").trim().slice(0, 140) || fb
const cleanPaths = (raw: string) => raw.split(/[,\n]+/).map((p) => p.replace(/[`#<>\r\t]/g, "").trim().slice(0, 80)).filter(Boolean).slice(0, 12)
const cleanGotchas = (raw: string) => raw.split(/\r?\n/).map((l) => l.replace(/^[-*•]\s*/, "").replace(/```+/g, "").trim().slice(0, 220)).filter(Boolean).slice(0, 10)

const COLLAB_RULES: Record<CollaborationMode, readonly string[]> = {
  solo: [
    "Summarize changed files, exact commands run, and any remaining edge cases before closing a task.",
    "Ask before making breaking API changes or expanding scope beyond the current request.",
  ],
  "multi-agent-review": [
    "Separate implementation from review: the authoring agent delivers a clean diff with green tests, and a second agent audits behavior, regressions, and edge cases.",
    "Every bug caught in code review must add or strengthen a regression test alongside the fix.",
    "Report concrete evidence in handoffs: branch name, file paths, commands run, and observed output.",
  ],
  "shared-team-rooms": [
    "Keep task handoffs visible in the shared team channel: post scope, commit SHA, test output, and screenshots when UI changes.",
    "Respect active teammates and sibling agents: coordinate ownership before editing shared modules, and never claim another task's branch.",
    "Route production deploys, schema migrations, and external client-facing actions through explicit human approval before executing.",
    "Keep local folders and secrets on your own machine; share only scrubbed summaries, diffs, and approved artifacts in team or client rooms.",
  ],
}

function makeArtifact(id: GeneratedArtifactId, tabLabel: string, filename: string, repoPath: string, raw: string): GeneratedArtifact {
  const content = raw.endsWith("\n") ? raw : `${raw}\n`
  return { id, tabLabel, filename, repoPath, content, lineCount: content.trimEnd().split("\n").length, estimatedTokens: estimateTokens(content) }
}

export function generateAgentsMd(config: GeneratorConfig): GeneratedMarkdownResult {
  const stack = getTechStackSpec(config.stack)
  const projectName = cleanInline(config.projectName, stack.defaultProjectName)
  const buildCommand = cleanCmd(config.buildCommand, stack.defaultBuildCommand)
  const testCommand = cleanCmd(config.testCommand, stack.defaultTestCommand)
  const lintCommand = cleanCmd(config.lintCommand, stack.defaultLintCommand)
  const protectedPaths = cleanPaths(config.doNotTouch)
  const gotchas = cleanGotchas(config.gotchas)
  const selectedAgents = CODING_AGENTS.filter((a) => config.agents.includes(a.id))
  const selectedGuardrails = ENGINEERING_GUARDRAILS.filter((g) => config.guardrails.includes(g.id))

  const isClaude = config.format === "claude-md"
  const lines: string[] = [
    `${isClaude ? "# CLAUDE.md" : "# AGENTS.md"} — ${projectName}`, "",
    `Repository instructions for coding agents working on **${projectName}** (${stack.label}). Keep this file concise, concrete, and updated whenever build or review rules change.`, "",
    "## Commands", "", "```bash", "# Install dependencies", stack.installCommand, "", "# Run local dev & production build", stack.devCommand, buildCommand, "", "# Run tests, typecheck & lint", testCommand, lintCommand, "```", "",
    "## Stack conventions", "", ...stack.conventions.map((r) => `- ${r}`),
  ]
  if (protectedPaths.length) lines.push("", "## Do not touch / generated paths", "", `- Never hand-edit generated or protected paths: ${protectedPaths.map((p) => `\`${p}\``).join(", ")}. Regenerate via repo scripts instead.`)
  if (gotchas.length) lines.push("", "## Repo gotchas & past agent mistakes", "", ...gotchas.map((g) => `- ${g}`))
  if (selectedGuardrails.length) lines.push("", "## Engineering guardrails", "", ...selectedGuardrails.map((g) => `- **${g.label}**: ${g.rule}`))
  lines.push("", "## Collaboration & handoff", "", ...COLLAB_RULES[config.collaboration].map((r) => `- ${r}`))
  if (selectedAgents.length) lines.push("", "## Active coding agents", "", ...selectedAgents.map((a) => `- **${a.label}**: ${a.instructionNote}`))

  const primaryName = isClaude ? "CLAUDE.md" : "AGENTS.md"
  const primary = makeArtifact(isClaude ? "claude-md" : "agents-md", primaryName, primaryName, primaryName, lines.join("\n"))
  if (config.format !== "multi-tool") return { filename: primary.filename, content: primary.content, files: [primary], lineCount: primary.lineCount, estimatedTokens: primary.estimatedTokens }

  const checkBullets = [`- Build: \`${buildCommand}\``, `- Test: \`${testCommand}\``, `- Lint & typecheck: \`${lintCommand}\``]
  const protectedInline = protectedPaths.map((p) => `\`${p}\``).join(", ")
  const claudeBridge = makeArtifact("claude-md", "CLAUDE.md", "CLAUDE.md", "CLAUDE.md", "@AGENTS.md\n\nFollow `AGENTS.md` as the single source of truth for commands, guardrails, and team handoffs.")
  const cursorMdc = makeArtifact("cursor-mdc", ".cursor/rules", "project.mdc", ".cursor/rules/project.mdc", [
    "---", `description: ${JSON.stringify(`Core engineering rules and verification commands for ${projectName}`)}`, "alwaysApply: true", "---", "",
    `Follow \`AGENTS.md\` at the repo root for **${projectName}** (${stack.label}).`, "", ...checkBullets,
    ...(protectedPaths.length ? [`- Do not hand-edit: ${protectedInline}`] : []),
    ...selectedGuardrails.slice(0, 4).map((g) => `- **${g.label}**: ${g.rule}`),
  ].join("\n"))
  const copilotMd = makeArtifact("copilot", "Copilot", "copilot-instructions.md", ".github/copilot-instructions.md", [
    `# GitHub Copilot instructions — ${projectName}`, "", `Use \`AGENTS.md\` as the canonical repository guide for **${projectName}** (${stack.label}).`, "",
    "## Required checks", ...checkBullets,
    ...(protectedPaths.length ? ["", "## Protected paths", `- Do not edit directly: ${protectedInline}`] : []),
    ...(gotchas.length ? ["", "## Repo gotchas", ...gotchas.map((g) => `- ${g}`)] : []),
  ].join("\n"))

  const cliLines = ["#!/usr/bin/env bash", "set -euo pipefail", "", "mkdir -p .cursor/rules .github", ""]
  for (const file of [primary, claudeBridge, cursorMdc, copilotMd]) {
    let tag = "ALOOK_EOF"
    while (file.content.includes(tag)) tag += "_END"
    cliLines.push(`cat <<'${tag}' > ${file.repoPath}`, file.content.trimEnd(), tag, "")
  }
  cliLines.push('echo "Wrote AGENTS.md, CLAUDE.md, .cursor/rules/project.mdc, and .github/copilot-instructions.md"')
  const setupCli = makeArtifact("setup-cli", "Setup CLI", "setup-agent-files.sh", "setup-agent-files.sh", cliLines.join("\n"))
  return { filename: primary.filename, content: primary.content, files: [primary, claudeBridge, cursorMdc, copilotMd, setupCli], lineCount: primary.lineCount, estimatedTokens: primary.estimatedTokens }
}

export function encodeConfigToHash(config: GeneratorConfig): string {
  let binary = ""
  for (const b of new TextEncoder().encode(JSON.stringify(config))) binary += String.fromCharCode(b)
  return `#cfg=${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`
}

const pickStr = (v: unknown, fb: string, max: number) => (typeof v === "string" ? v.slice(0, max) : fb)
export function decodeConfigFromHash(hash: string): GeneratorConfig | null {
  const match = hash.match(/cfg=([A-Za-z0-9_-]+)/)
  if (!match) return null
  try {
    const padded = match[1].replace(/-/g, "+").replace(/_/g, "/") + "===".slice((match[1].length + 3) % 4)
    const raw = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)))) as Partial<Record<keyof GeneratorConfig, unknown>>
    if (!raw || typeof raw !== "object") return null
    const stack = TECH_STACKS.some((s) => s.id === raw.stack) ? (raw.stack as TechStackId) : DEFAULT_GENERATOR_CONFIG.stack
    const spec = getTechStackSpec(stack)
    return {
      format: OUTPUT_FORMATS.some((f) => f.id === raw.format) ? (raw.format as OutputFormat) : DEFAULT_GENERATOR_CONFIG.format,
      projectName: pickStr(raw.projectName, spec.defaultProjectName, 80), buildCommand: pickStr(raw.buildCommand, spec.defaultBuildCommand, 140),
      testCommand: pickStr(raw.testCommand, spec.defaultTestCommand, 140), lintCommand: pickStr(raw.lintCommand, spec.defaultLintCommand, 140),
      doNotTouch: pickStr(raw.doNotTouch, spec.defaultDoNotTouch, 240), gotchas: pickStr(raw.gotchas, "", 800), stack,
      agents: Array.isArray(raw.agents) ? raw.agents.filter((a): a is CodingAgentId => CODING_AGENTS.some((x) => x.id === a)) : DEFAULT_GENERATOR_CONFIG.agents,
      collaboration: COLLABORATION_MODES.some((m) => m.id === raw.collaboration) ? (raw.collaboration as CollaborationMode) : DEFAULT_GENERATOR_CONFIG.collaboration,
      guardrails: Array.isArray(raw.guardrails) ? raw.guardrails.filter((g): g is GuardrailId => ENGINEERING_GUARDRAILS.some((x) => x.id === g)) : DEFAULT_GENERATOR_CONFIG.guardrails,
    }
  } catch { return null }
}

export const buildAgentsMdEmbedCode = () =>
  buildToolEmbedCode("agents-md-generator", "Alook AGENTS.md &amp; CLAUDE.md Generator", "Alook AGENTS.md Generator", 780)
