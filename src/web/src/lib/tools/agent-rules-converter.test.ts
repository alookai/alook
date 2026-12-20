import { describe, expect, it } from "vitest"
import {
  AGENT_RULES_EXAMPLES,
  DEFAULT_MDC_OPTIONS,
  autoFixAgentRules,
  buildAgentRulesEmbedCode,
  buildAgentRulesLintReportMarkdown,
  buildSingleSourceBundle,
  convertAgentRules,
  detectAgentRulesFormat,
  lintAgentRules,
  parseFrontmatter,
  sanitizeMdcSlug,
} from "./agent-rules-converter"
import {
  AGENT_RULES_FAQS,
  AGENT_RULES_FORMAT_ROWS,
  AGENT_RULES_MIGRATION_TRAPS,
  AGENT_RULES_SYNC_PRACTICES,
} from "./agent-rules-guide"

describe("agent-rules-converter", () => {
  it("auto-detects all 6 supported rule formats by filename or content", () => {
    expect(AGENT_RULES_EXAMPLES).toHaveLength(4)
    expect(detectAgentRulesFormat(AGENT_RULES_EXAMPLES[0].content)).toBe("cursorrules")
    expect(detectAgentRulesFormat(AGENT_RULES_EXAMPLES[1].content)).toBe("claude-md")
    expect(detectAgentRulesFormat(AGENT_RULES_EXAMPLES[2].content)).toBe("cursor-mdc")
    expect(detectAgentRulesFormat(AGENT_RULES_EXAMPLES[3].content)).toBe("agents-md")
    expect(detectAgentRulesFormat("# GitHub Copilot instructions\nUse pnpm.", undefined)).toBe("copilot")
    expect(detectAgentRulesFormat("Windsurf Cascade workspace rules", undefined)).toBe("windsurf")

    expect(detectAgentRulesFormat("plain rules", ".cursor/rules/ui.mdc")).toBe("cursor-mdc")
    expect(detectAgentRulesFormat("plain rules", ".cursorrules")).toBe("cursorrules")
    expect(detectAgentRulesFormat("plain rules", ".windsurfrules")).toBe("windsurf")
    expect(detectAgentRulesFormat("plain rules", ".github/copilot-instructions.md")).toBe("copilot")
    expect(detectAgentRulesFormat("plain rules", "CLAUDE.md")).toBe("claude-md")
    expect(detectAgentRulesFormat("plain rules", "AGENTS.md")).toBe("agents-md")
  })

  it("converts bidirectionally across all 6 targets and builds the 3-file @AGENTS.md bundle", () => {
    const legacy = AGENT_RULES_EXAMPLES[0].content
    const toAgents = convertAgentRules(legacy, "agents-md")
    expect(toAgents.path).toBe("AGENTS.md")
    expect(toAgents.content).toContain("pnpm test")
    expect(toAgents.content).not.toContain("---")

    const toMdc = convertAgentRules(legacy, "cursor-mdc", {
      mdc: { slug: "API Rules!!", description: "API conventions", globs: "src/api/**/*.ts", alwaysApply: false },
    })
    expect(toMdc.path).toBe(".cursor/rules/api-rules.mdc")
    expect(toMdc.content).toContain('description: "API conventions"')
    expect(toMdc.content).toContain('globs: "src/api/**/*.ts"')
    expect(toMdc.content).toContain("alwaysApply: false")

    const toClaudePointer = convertAgentRules(legacy, "claude-md", { claudeMode: "pointer" })
    expect(toClaudePointer.path).toBe("CLAUDE.md")
    expect(toClaudePointer.content.startsWith("@AGENTS.md\n")).toBe(true)

    const toCopilot = convertAgentRules(AGENT_RULES_EXAMPLES[1].content, "copilot")
    expect(toCopilot.path).toBe(".github/copilot-instructions.md")
    expect(toCopilot.content).toContain("- Reference `docs/architecture.md`")
    expect(toCopilot.content).not.toMatch(/^@docs\/architecture\.md$/m)

    const bundle = buildSingleSourceBundle(AGENT_RULES_EXAMPLES[2].content, DEFAULT_MDC_OPTIONS)
    expect(bundle).toHaveLength(3)
    expect(bundle.map((f) => f.path)).toEqual(["AGENTS.md", "CLAUDE.md", ".cursor/rules/agents-bridge.mdc"])
    expect(bundle[0].content).not.toContain("alwaysApply:")
    expect(bundle[1].content).toContain("@AGENTS.md")
    expect(bundle[2].content).toContain("alwaysApply: true")
    expect(bundle[2].content).toContain("AGENTS.md")

    expect(sanitizeMdcSlug("  My_Weird/Rule  ")).toBe("my-weird-rule")
    expect(sanitizeMdcSlug("___")).toBe("project-rules")
    expect(buildAgentRulesEmbedCode()).toContain('allow="clipboard-write"')
  })

  it("runs all 8 static linter checks and idempotently auto-fixes secrets, frontmatter, and duplicate H2s", () => {
    const bloatedReport = lintAgentRules(AGENT_RULES_EXAMPLES[1].content, "claude-md", "agents-md")
    expect(bloatedReport.checks).toHaveLength(8)
    expect(bloatedReport.secretCount).toBeGreaterThan(0)
    expect(bloatedReport.canAutoFix).toBe(true)
    expect(bloatedReport.checks.find((c) => c.id === "secrets")?.status).toBe("error")
    expect(bloatedReport.checks.find((c) => c.id === "budget")?.status).toBe("warning")
    expect(bloatedReport.checks.find((c) => c.id === "portability")?.status).toBe("warning")
    expect(bloatedReport.checks.find((c) => c.id === "commands")?.status).toBe("warning")
    expect(bloatedReport.checks.find((c) => c.id === "conflicts")?.status).toBe("warning")
    expect(bloatedReport.checks.find((c) => c.id === "directive-conflicts")?.status).toBe("pass")
    expect(bloatedReport.checks.find((c) => c.id === "guardrails")?.status).toBe("warning")

    const fixed = autoFixAgentRules(AGENT_RULES_EXAMPLES[1].content, "claude-md")
    expect(fixed).not.toContain("sk-ant-api03-")
    expect(fixed).toContain("${ANTHROPIC_API_KEY}")
    expect(fixed.match(/^## Testing$/gm)).toHaveLength(1)
    expect(fixed).toContain("Run `pnpm lint` before opening a PR.")
    const postFixLint = lintAgentRules(fixed, "claude-md", "agents-md")
    expect(postFixLint.secretCount).toBe(0)
    expect(postFixLint.canAutoFix).toBe(false)
    // Idempotent second pass
    expect(autoFixAgentRules(fixed, "claude-md")).toBe(fixed)

    // Preserves valid bracketed Next.js dynamic route globs during Auto-Fix
    const bracketedMdc = ["---", 'globs: "src/app/[slug]/page.tsx"', "alwaysApply: yes", "---", "", "# Routes", "Run `pnpm test`."].join("\n")
    const fixedBracketed = autoFixAgentRules(bracketedMdc, "cursor-mdc")
    expect(parseFrontmatter(fixedBracketed).globs).toBe("src/app/[slug]/page.tsx")

    // Generic AGENTS.md mentioning Cursor stays detected as agents-md
    expect(detectAgentRulesFormat("Shared AGENTS.md rules for Codex and Cursor.\nRun `pnpm test`.")).toBe("agents-md")

    // Broken Cursor .mdc frontmatter check + Auto-Fix
    const brokenMdc = ["---", "globs: **/*.ts", "alwaysApply: yes", "---", "", "# Rules", "Run `pnpm test`."].join("\n")
    const mdcLint = lintAgentRules(brokenMdc, "cursor-mdc", "cursor-mdc")
    expect(mdcLint.checks.find((c) => c.id === "mdc-frontmatter")?.status).toBe("error")
    const fixedMdc = autoFixAgentRules(brokenMdc, "cursor-mdc")
    const reparsedFm = parseFrontmatter(fixedMdc)
    expect(reparsedFm.hasFrontmatter).toBe(true)
    expect(reparsedFm.description).toBeTruthy()
    expect(reparsedFm.alwaysApplyRaw).toBe("true")
    expect(lintAgentRules(fixedMdc, "cursor-mdc", "cursor-mdc").checks.find((c) => c.id === "mdc-frontmatter")?.status).toBe("pass")

    // Clean presets earn Grade A with zero false positives across all 8 checks
    for (const [idx, fmt, target] of [[0, "cursorrules", "agents-md"], [2, "cursor-mdc", "cursor-mdc"], [3, "agents-md", "agents-md"]] as const) {
      const report = lintAgentRules(AGENT_RULES_EXAMPLES[idx].content, fmt, target)
      expect(report.checks).toHaveLength(8)
      expect(report.grade).toBe("A")
      expect(report.score).toBe(100)
      expect(report.checks.every((c) => c.status === "pass")).toBe(true)
    }
  })

  it("detects all 4 contradictory directive pairs outside code fences, avoids negative-clause self-conflicts, flags missing guardrails, and builds a Markdown PR report", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["tabs vs spaces", "Use tabs for indentation.\nUse 2 spaces for indentation."],
      ["default vs named exports", "Prefer default exports.\nPrefer named exports."],
      ["TypeScript any", "Allow any in handlers.\nNever use any."],
      ["test mocking", "Mock all external services.\nNever mock database layers."],
    ]
    for (const [label, conflictLines] of cases) {
      const doc = ["# AGENTS.md", "Run `pnpm test` and `pnpm typecheck`.", "Never touch production migrations.", conflictLines, "", "", "", ""].join("\n")
      const report = lintAgentRules(doc, "agents-md", "agents-md")
      const check = report.checks.find((c) => c.id === "directive-conflicts")
      expect(check?.status).toBe("warning")
      expect(check?.detail).toContain(label)
    }

    // R1 P1: single negative rules must NOT self-trigger the positive branch
    for (const singleNegative of [
      "Never use default exports.",
      "Never use `any`.",
      "Never use tabs; use 2 spaces.",
      "Do not mock all; avoid mocking DB.",
    ]) {
      const doc = ["# AGENTS.md", "Run `pnpm test` and `pnpm lint`.", singleNegative, "", "", "", "", ""].join("\n")
      const report = lintAgentRules(doc, "agents-md", "agents-md")
      expect(report.checks.find((c) => c.id === "directive-conflicts")?.status).toBe("pass")
    }

    // Ignores contradictory directives inside fenced code blocks and ordinary English "any" phrases
    const fencedDoc = [
      "# AGENTS.md",
      "Run `pnpm test` and `pnpm lint`.",
      "Never use any hardcoded keys. Use any local editor for diffs.",
      "```md",
      "Use tabs and use 2 spaces. Never mock and always mock.",
      "```",
      "Protect production migrations with approval.",
      "",
    ].join("\n")
    const fencedReport = lintAgentRules(fencedDoc, "agents-md", "agents-md")
    expect(fencedReport.checks.find((c) => c.id === "directive-conflicts")?.status).toBe("pass")
    expect(fencedReport.checks.find((c) => c.id === "guardrails")?.status).toBe("pass")

    // Flags missing safety guardrails (-8 pts) even when doc mentions "production build" or "migrations"
    const noGuardrailsDoc = ["# AGENTS.md", "## Commands", "- `pnpm install`", "- `pnpm typecheck`", "- `pnpm test`", "- `pnpm lint`", "- Run `pnpm build` for production builds and apply migrations.", "Keep PRs small."].join("\n")
    const noGuardrailsReport = lintAgentRules(noGuardrailsDoc, "agents-md", "agents-md")
    expect(noGuardrailsReport.score).toBe(92)
    expect(noGuardrailsReport.checks.find((c) => c.id === "guardrails")?.status).toBe("warning")

    // Builds Markdown lint report with grade, score, format, all 8 checks, and fix hints only on non-pass checks
    const bloated = lintAgentRules(AGENT_RULES_EXAMPLES[1].content, "claude-md", "agents-md")
    const md = buildAgentRulesLintReportMarkdown(bloated, "CLAUDE.md")
    expect(md).toContain(`## Agent Rules Lint Report (Grade ${bloated.grade} · ${bloated.score}/100)`)
    expect(md).toContain("**Format:** CLAUDE.md")
    expect(md).toContain("**[ERROR]** Hardcoded secrets or tokens:")
    expect(md).toContain("*Fix:*")
    expect(md).toContain("**[WARN]** Safety & protected-path guardrails:")
    expect(md).toContain("**[PASS]** Contradictory directives:")
    expect(md.match(/^- \*\*\[(?:PASS|WARN|ERROR)\]\*\*/gm)).toHaveLength(8)
  })

  it("R1 regressions: fenced @imports, YAML escaping + inline/multiline globs idempotency, H1-scoped H2 merge, and FAQ #6 copy", () => {
    // R1 P1-1: autoFixAgentRules preserves @file inside fenced code blocks while rewriting bare outside imports
    const fencedImportDoc = ["# AGENTS.md", "", "@docs/outside.md", "", "```md", "@AGENTS.md", "```", "", "Run `pnpm test`."].join("\n")
    const fixedFenced = autoFixAgentRules(fencedImportDoc, "agents-md")
    expect(fixedFenced).toContain("- Reference `docs/outside.md` when working in that area.")
    expect(fixedFenced).toContain("```md\n@AGENTS.md\n```")

    // R1 P1-2: YAML scalar unescaping + inline & multiline YAML array globs + 2-pass idempotency
    const escapedMdc = ["---", 'description: "Use \\"strict\\" TypeScript"', 'globs: ["src/**/*.ts", "apps/**/*.tsx"]', "alwaysApply: false", "---", "", "# Rules", "Run `pnpm test`."].join("\n")
    expect(parseFrontmatter(escapedMdc).description).toBe('Use "strict" TypeScript')
    const escapedPass1 = autoFixAgentRules(escapedMdc, "cursor-mdc")
    const escapedPass2 = autoFixAgentRules(escapedPass1, "cursor-mdc")
    expect(escapedPass1).toContain('description: "Use \\"strict\\" TypeScript"')
    expect(escapedPass1).toContain('globs: ["src/**/*.ts", "apps/**/*.tsx"]')
    expect(escapedPass2).toBe(escapedPass1)

    const multilineGlobsMdc = ["---", 'description: "Backend rules"', "globs:", '  - "src/api/**/*.ts"', '  - "src/lib/**/*.ts"', "alwaysApply: false", "---", "", "# API", "Run `pnpm test`."].join("\n")
    const multiPass1 = autoFixAgentRules(multilineGlobsMdc, "cursor-mdc")
    const multiPass2 = autoFixAgentRules(multiPass1, "cursor-mdc")
    expect(multiPass1).toContain('globs: ["src/api/**/*.ts", "src/lib/**/*.ts"]')
    expect(multiPass2).toBe(multiPass1)
    expect(lintAgentRules(multilineGlobsMdc, "cursor-mdc", "cursor-mdc").checks.find((c) => c.id === "mdc-frontmatter")?.status).toBe("pass")

    // R1 P2-3: H2 deduplication resets across distinct # H1 sections
    const multiH1Doc = ["# Frontend", "## Testing", "Run `pnpm --filter web test`.", "", "# Backend", "## Testing", "Run `pnpm --filter api test`."].join("\n")
    expect(lintAgentRules(multiH1Doc, "agents-md", "agents-md").checks.find((c) => c.id === "conflicts")?.status).toBe("pass")
    const fixedMultiH1 = autoFixAgentRules(multiH1Doc, "agents-md")
    expect(fixedMultiH1.match(/^## Testing$/gm)).toHaveLength(2)
    expect(fixedMultiH1.indexOf("# Backend")).toBeLessThan(fixedMultiH1.indexOf("pnpm --filter api test"))

    // R1 P2-4: Privacy FAQ accurately distinguishes 6 source formats -> 5 target formats + @AGENTS.md kit
    expect(AGENT_RULES_FAQS[6].answer).toContain("six rule formats to five target formats")
    // New 8-check linter FAQ enforces zero scrub, zero em-dash, zero single tilde, and zero internal jargon
    const linterFaq = AGENT_RULES_FAQS[5]
    expect(linterFaq.question).toContain("linter")
    expect(linterFaq.answer).toContain("8 local static checks")
    expect(`${linterFaq.question}\n${linterFaq.answer}`).not.toMatch(/scrub|—|~|local clones|alook cli|approval cards|decision cards|Alook Pages/i)
  })

  it("enforces zero single-tilde (~) approximation characters in linter messages and guide copy", () => {
    const allCopy = [
      ...AGENT_RULES_FORMAT_ROWS.flatMap((r) => [r.format, r.path, r.details]),
      ...AGENT_RULES_SYNC_PRACTICES.flatMap((x) => [x.title, x.body]),
      ...AGENT_RULES_MIGRATION_TRAPS.flatMap((x) => [x.title, x.body]),
      ...AGENT_RULES_FAQS.flatMap((f) => [f.question, f.answer]),
      ...lintAgentRules(AGENT_RULES_EXAMPLES[1].content).checks.flatMap((c) => [c.title, c.detail, c.fix ?? ""]),
    ].join("\n")
    expect(allCopy).not.toContain("~")
  })
})
