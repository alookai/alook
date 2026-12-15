import { describe, expect, it } from "vitest"
import {
  AGENTS_MD_TOOL_URL,
  CODING_AGENTS,
  COLLABORATION_MODES,
  DEFAULT_GENERATOR_CONFIG,
  ENGINEERING_GUARDRAILS,
  STARTER_PRESETS,
  TECH_STACKS,
  buildAgentsMdEmbedCode,
  generateAgentsMd,
  getTechStackSpec,
  type GeneratorConfig,
} from "./agents-md-generator"

describe("agents-md-generator", () => {
  it("generates deterministic AGENTS.md output for the default configuration", () => {
    const first = generateAgentsMd(DEFAULT_GENERATOR_CONFIG)
    const second = generateAgentsMd(DEFAULT_GENERATOR_CONFIG)

    expect(first).toEqual(second)
    expect(first.filename).toBe("AGENTS.md")
    expect(first.bridgeFilename).toBeUndefined()
    expect(first.content).toContain("# AGENTS.md — my-nextjs-app")
    expect(first.content).toContain("pnpm test")
    expect(first.content).toContain("pnpm typecheck && pnpm lint")
    expect(first.content).toContain("**Claude Code**")
    expect(first.content).toContain("**OpenAI Codex**")
    expect(first.content).toContain("shared team channel")
    expect(first.lineCount).toBeGreaterThan(20)
    expect(first.estimatedTokens).toBeGreaterThan(100)
  })

  it("switches heading and filename for CLAUDE.md format", () => {
    const result = generateAgentsMd({
      ...DEFAULT_GENERATOR_CONFIG,
      format: "claude-md",
    })

    expect(result.filename).toBe("CLAUDE.md")
    expect(result.bridgeContent).toBeUndefined()
    expect(result.content).toContain("# CLAUDE.md — my-nextjs-app")
    expect(result.content).not.toContain("Companion `CLAUDE.md` bridge")
  })

  it("includes a 2-line CLAUDE.md @AGENTS.md bridge when format is both", () => {
    const result = generateAgentsMd({
      ...DEFAULT_GENERATOR_CONFIG,
      format: "both",
    })

    expect(result.filename).toBe("AGENTS.md")
    expect(result.bridgeFilename).toBe("CLAUDE.md")
    expect(result.bridgeContent).toContain("@AGENTS.md")
    expect(result.content).toContain("Companion `CLAUDE.md` bridge")
    expect(result.content).toContain("@AGENTS.md")
  })

  it.each(TECH_STACKS)("supports stack preset $id", (stack) => {
    const result = generateAgentsMd({
      ...DEFAULT_GENERATOR_CONFIG,
      stack: stack.id,
      projectName: "",
      testCommand: "",
      lintCommand: "",
    })

    expect(getTechStackSpec(stack.id).id).toBe(stack.id)
    expect(result.content).toContain(stack.defaultProjectName)
    expect(result.content).toContain(stack.defaultTestCommand)
    expect(result.content).toContain(stack.defaultLintCommand)
    expect(result.content).toContain(stack.installCommand)
  })

  it.each(COLLABORATION_MODES)("tailors handoff rules for collaboration mode $id", (mode) => {
    const result = generateAgentsMd({
      ...DEFAULT_GENERATOR_CONFIG,
      collaboration: mode.id,
    })

    expect(result.content).toContain("## Collaboration & handoff")
    if (mode.id === "solo") {
      expect(result.content).toContain("Summarize changed files")
    } else if (mode.id === "multi-agent-review") {
      expect(result.content).toContain("Separate implementation from review")
    } else {
      expect(result.content).toContain("Keep task handoffs visible in the shared team channel")
    }
  })

  it("omits empty guardrail and agent sections cleanly when none are selected", () => {
    const result = generateAgentsMd({
      ...DEFAULT_GENERATOR_CONFIG,
      agents: [],
      guardrails: [],
    })

    expect(result.content).not.toContain("## Engineering guardrails")
    expect(result.content).not.toContain("## Active coding agents")
  })

  it("includes all agents and guardrails when all options are selected", () => {
    const allConfig: GeneratorConfig = {
      ...DEFAULT_GENERATOR_CONFIG,
      agents: CODING_AGENTS.map((agent) => agent.id),
      guardrails: ENGINEERING_GUARDRAILS.map((item) => item.id),
    }
    const result = generateAgentsMd(allConfig)

    for (const agent of CODING_AGENTS) {
      expect(result.content).toContain(`**${agent.label}**`)
    }
    for (const guardrail of ENGINEERING_GUARDRAILS) {
      expect(result.content).toContain(`**${guardrail.label}**`)
    }
  })

  it("sanitizes newlines, code fences, and heading injection in user inputs", () => {
    const result = generateAgentsMd({
      ...DEFAULT_GENERATOR_CONFIG,
      projectName: "acme\n# Injected <script>`bad`",
      testCommand: "pnpm test\n```bash\nrm -rf /",
      lintCommand: "pnpm lint\r\n```",
    })

    expect(result.content).toContain("# AGENTS.md — acme Injected scriptbad")
    expect(result.content).not.toContain("<script>")
    expect(result.content).not.toContain("```bash\nrm -rf /")
    expect(result.content.match(/```/g)).toHaveLength(2)
  })

  it.each(STARTER_PRESETS)("generates valid markdown for starter preset $id", (preset) => {
    const result = generateAgentsMd(preset.config)
    expect(result.content).toContain(preset.config.projectName)
    expect(result.content).toContain(preset.config.testCommand)
  })

  it("builds a clean iframe embed snippet pointing to ?embed=1 with attribution", () => {
    const snippet = buildAgentsMdEmbedCode()
    expect(snippet).toContain(`src="${AGENTS_MD_TOOL_URL}?embed=1"`)
    expect(snippet).toContain(`href="${AGENTS_MD_TOOL_URL}"`)
    expect(snippet).toContain("Powered by")
    expect(snippet).toContain('loading="lazy"')
  })
})
