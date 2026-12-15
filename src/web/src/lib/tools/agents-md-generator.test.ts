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
  decodeConfigFromHash,
  encodeConfigToHash,
  generateAgentsMd,
  getTechStackSpec,
  type GeneratorConfig,
} from "./agents-md-generator"

describe("agents-md-generator", () => {
  it("generates deterministic multi-tool bundle with 5 clean artifacts by default", () => {
    const first = generateAgentsMd(DEFAULT_GENERATOR_CONFIG)
    const second = generateAgentsMd(DEFAULT_GENERATOR_CONFIG)

    expect(first).toEqual(second)
    expect(first.filename).toBe("AGENTS.md")
    expect(first.files.map((f) => f.id)).toEqual(["agents-md", "claude-md", "cursor-mdc", "copilot", "setup-cli"])
    expect(first.content).toContain("# AGENTS.md — my-nextjs-app")
    expect(first.content).toContain("pnpm build")
    expect(first.content).toContain("pnpm test")
    expect(first.content).toContain("shared team channel")
    // Primary AGENTS.md stays clean with no embedded bridge instructions
    expect(first.content).not.toContain("Companion `CLAUDE.md` bridge")

    const claudeFile = first.files.find((f) => f.id === "claude-md")
    expect(claudeFile?.content).toContain("@AGENTS.md")
    const cursorFile = first.files.find((f) => f.id === "cursor-mdc")
    expect(cursorFile?.repoPath).toBe(".cursor/rules/project.mdc")
    expect(cursorFile?.content).toContain("alwaysApply: true")
    const copilotFile = first.files.find((f) => f.id === "copilot")
    expect(copilotFile?.repoPath).toBe(".github/copilot-instructions.md")
    const cliFile = first.files.find((f) => f.id === "setup-cli")
    expect(cliFile?.content).toContain("mkdir -p .cursor/rules .github")
    expect(cliFile?.content).toContain("> AGENTS.md")
  })

  it("produces single clean file for agents-md and claude-md formats", () => {
    const agentsOnly = generateAgentsMd({ ...DEFAULT_GENERATOR_CONFIG, format: "agents-md" })
    expect(agentsOnly.files).toHaveLength(1)
    expect(agentsOnly.filename).toBe("AGENTS.md")

    const claudeOnly = generateAgentsMd({ ...DEFAULT_GENERATOR_CONFIG, format: "claude-md" })
    expect(claudeOnly.files).toHaveLength(1)
    expect(claudeOnly.filename).toBe("CLAUDE.md")
    expect(claudeOnly.content).toContain("# CLAUDE.md — my-nextjs-app")
  })

  it("smartly omits Do-Not-Touch and Gotchas sections when empty and includes them when populated", () => {
    const empty = generateAgentsMd({ ...DEFAULT_GENERATOR_CONFIG, doNotTouch: "  ", gotchas: "" })
    expect(empty.content).not.toContain("## Do not touch / generated paths")
    expect(empty.content).not.toContain("## Repo gotchas & past agent mistakes")

    const filled = generateAgentsMd({
      ...DEFAULT_GENERATOR_CONFIG,
      doNotTouch: "migrations/, src/generated/",
      gotchas: "- Never use raw SQL strings\n- Keep diffs under 2k lines",
    })
    expect(filled.content).toContain("## Do not touch / generated paths")
    expect(filled.content).toContain("`migrations/`")
    expect(filled.content).toContain("## Repo gotchas & past agent mistakes")
    expect(filled.content).toContain("- Never use raw SQL strings")
  })

  it.each(TECH_STACKS)("supports stack preset $id", (stack) => {
    const result = generateAgentsMd({
      ...DEFAULT_GENERATOR_CONFIG,
      stack: stack.id,
      projectName: "",
      buildCommand: "",
      testCommand: "",
      lintCommand: "",
    })

    expect(getTechStackSpec(stack.id).id).toBe(stack.id)
    expect(result.content).toContain(stack.defaultProjectName)
    expect(result.content).toContain(stack.defaultBuildCommand)
    expect(result.content).toContain(stack.defaultTestCommand)
    expect(result.content).toContain(stack.defaultLintCommand)
  })

  it.each(COLLABORATION_MODES)("tailors handoff rules for collaboration mode $id", (mode) => {
    const result = generateAgentsMd({ ...DEFAULT_GENERATOR_CONFIG, collaboration: mode.id })
    expect(result.content).toContain("## Collaboration & handoff")
  })

  it("sanitizes newlines, code fences, and heading injection in user inputs", () => {
    const result = generateAgentsMd({
      ...DEFAULT_GENERATOR_CONFIG,
      format: "agents-md",
      projectName: "acme\n# Injected <script>`bad`",
      testCommand: "pnpm test\n```bash\nrm -rf /",
      lintCommand: "pnpm lint\r\n```",
      gotchas: "Avoid ```fences``` inside gotchas",
    })

    expect(result.content).toContain("# AGENTS.md — acme Injected scriptbad")
    expect(result.content).not.toContain("<script>")
    expect(result.content.match(/```/g)).toHaveLength(2)

    const withColon = generateAgentsMd({ ...DEFAULT_GENERATOR_CONFIG, projectName: "acme: core" })
    const cursorMdc = withColon.files.find((f) => f.id === "cursor-mdc")
    expect(cursorMdc?.content).toContain('description: "Core engineering rules and verification commands for acme: core"')
  })

  it("round-trips shareable URL #cfg= hash safely and rejects malformed hashes", () => {
    const custom: GeneratorConfig = {
      ...DEFAULT_GENERATOR_CONFIG,
      projectName: "billing-core",
      gotchas: "Use Drizzle ORM operators only",
      agents: CODING_AGENTS.map((a) => a.id),
      guardrails: ENGINEERING_GUARDRAILS.map((g) => g.id),
    }
    const hash = encodeConfigToHash(custom)
    expect(hash.startsWith("#cfg=")).toBe(true)
    expect(decodeConfigFromHash(hash)).toEqual(custom)
    expect(decodeConfigFromHash("#cfg=not-valid-base64!!!")).toBeNull()
    expect(decodeConfigFromHash("#other=123")).toBeNull()
  })

  it("exposes 8 distinct starter templates with descriptions, protected paths, and gotchas", () => {
    expect(STARTER_PRESETS).toHaveLength(8)
    expect(new Set(STARTER_PRESETS.map((p) => p.id)).size).toBe(8)
    for (const preset of STARTER_PRESETS) {
      expect(preset.description.trim().length).toBeGreaterThan(10)
      expect(preset.config.doNotTouch.trim().length).toBeGreaterThan(0)
      expect(preset.config.gotchas.trim().length).toBeGreaterThan(0)
    }
  })

  it.each(STARTER_PRESETS)("generates valid output for starter preset $id", (preset) => {
    const result = generateAgentsMd(preset.config)
    expect(result.content).toContain(preset.config.projectName)
    expect(result.content).toContain(preset.config.testCommand)
    expect(result.content).toContain("## Do not touch / generated paths")
    expect(result.content).toContain("## Repo gotchas & past agent mistakes")
  })

  it("builds a clean iframe embed snippet with allow=clipboard-write and attribution", () => {
    const snippet = buildAgentsMdEmbedCode()
    expect(snippet).toContain(`src="${AGENTS_MD_TOOL_URL}?embed=1"`)
    expect(snippet).toContain('allow="clipboard-write"')
    expect(snippet).toContain(`href="${AGENTS_MD_TOOL_URL}"`)
    expect(snippet).toContain("Powered by")
  })
})
