import { describe, expect, it } from "vitest"
import {
  CODEX_PRECEDENCE_LAYERS,
  CODEX_PRESETS,
  CODEX_SCHEMA_HEADER,
  CODEX_VALIDATION_SAMPLES,
  DEFAULT_CODEX_CONFIG,
  autoFixCodexToml,
  buildCodexCliOverride,
  buildCodexEmbedCode,
  buildCodexToml,
  decodeCodexConfigFromHash,
  encodeCodexConfigToHash,
  getCodexFilePath,
  validateCodexToml,
} from "./codex-config-builder"

describe("codex-config-builder", () => {
  it("resolves Global User (macOS/Linux & Windows), Project Repo, and Standalone Profile paths cleanly", () => {
    expect(getCodexFilePath("global", "unix", "review")).toEqual({
      path: "~/.codex/config.toml",
      filename: "config.toml",
      launchCmd: "codex",
    })
    expect(getCodexFilePath("global", "windows", "review")).toEqual({
      path: "%USERPROFILE%\\.codex\\config.toml",
      filename: "config.toml",
      launchCmd: "codex",
    })
    expect(getCodexFilePath("project", "unix", "review")).toEqual({
      path: ".codex/config.toml",
      filename: "config.toml",
      launchCmd: "codex",
    })
    expect(getCodexFilePath("profile", "unix", "PR Review!")).toEqual({
      path: "$CODEX_HOME/pr_review.config.toml",
      filename: "pr_review.config.toml",
      launchCmd: "codex --profile pr_review",
    })
  })

  it("injects official #:schema header, builds all 4 presets cleanly, and strips model_provider in Project Repo scope", () => {
    for (const preset of CODEX_PRESETS) {
      const { toml } = buildCodexToml(preset.config)
      expect(toml.startsWith(`${CODEX_SCHEMA_HEADER}\n`)).toBe(true)
      const report = validateCodexToml(toml, preset.config.scope === "project" ? "project" : "global")
      expect(report.score).toBe(100)
      expect(report.grade).toBe("A")
    }

    const globalCustom = buildCodexToml({ ...DEFAULT_CODEX_CONFIG, scope: "global", useCustomProvider: true })
    expect(globalCustom.strippedKeys).toEqual([])
    expect(globalCustom.toml).toContain('model_provider = "openrouter"')
    expect(globalCustom.toml).toContain("[model_providers.openrouter]")
    expect(globalCustom.toml).toContain('wire_api = "responses"')
    expect(globalCustom.toml).toContain('env_key = "OPENROUTER_API_KEY"')

    const projectCustom = buildCodexToml({ ...DEFAULT_CODEX_CONFIG, scope: "project", useCustomProvider: true })
    expect(projectCustom.strippedKeys).toEqual(["model_provider", "[model_providers.*]"])
    expect(projectCustom.toml).not.toContain("model_provider")
    expect(projectCustom.toml).not.toContain("[model_providers.")
  })

  it("catches all 6 fatal startup errors and auto-fixes them cleanly including standalone profile extraction", () => {
    const syntax = validateCodexToml('model = "unclosed\n[broken_table\nnot_an_assignment\n')
    expect(syntax.checks.find((c) => c.id === "toml-syntax")?.status).toBe("error")

    const broken = validateCodexToml(CODEX_VALIDATION_SAMPLES[0].content, "global")
    const failing = broken.checks.filter((c) => c.status !== "pass").map((c) => c.id)
    expect(failing).toEqual(expect.arrayContaining(["wire-api", "inline-profiles", "enum-values", "plaintext-secret", "schema-header"]))
    expect(broken.canAutoFix).toBe(true)
    expect(broken.extractedProfiles).toHaveLength(1)
    expect(broken.extractedProfiles[0]?.path).toBe("$CODEX_HOME/review.config.toml")

    const { fixed, profiles } = autoFixCodexToml(CODEX_VALIDATION_SAMPLES[0].content, "global")
    expect(fixed.startsWith(`${CODEX_SCHEMA_HEADER}\n`)).toBe(true)
    expect(fixed).toContain('wire_api = "responses"')
    expect(fixed).toContain('sandbox_mode = "workspace-write"')
    expect(fixed).toContain('approval_policy = "on-request"')
    expect(fixed).toContain('env_key = "OPENAI_API_KEY"')
    expect(fixed).not.toContain("sk-proj-")
    expect(fixed).not.toContain("[profiles.review]")
    expect(profiles).toHaveLength(1)
    expect(profiles[0]?.content).toContain(`${CODEX_SCHEMA_HEADER}\n`)
    expect(validateCodexToml(fixed, "global").score).toBe(100)

    const projectBroken = validateCodexToml(CODEX_VALIDATION_SAMPLES[1].content, "project")
    expect(projectBroken.checks.find((c) => c.id === "project-keys")?.status).toBe("error")
    const projectFixed = autoFixCodexToml(CODEX_VALIDATION_SAMPLES[1].content, "project")
    expect(projectFixed.fixed).not.toContain("model_provider")
    expect(projectFixed.fixed).not.toContain("notify =")
    expect(projectFixed.fixed).not.toContain("[auth]")
    expect(projectFixed.fixed).not.toContain("[otel]")
    expect(validateCodexToml(projectFixed.fixed, "project").score).toBe(100)
  })

  it("exposes 7-layer precedence, generates valid codex -c overrides, and round-trips hash & embed code", () => {
    expect(CODEX_PRECEDENCE_LAYERS).toHaveLength(7)
    expect(CODEX_PRECEDENCE_LAYERS.map((l) => l.rank)).toEqual([1, 2, 3, 4, 5, 6, 7])

    const cmd = buildCodexCliOverride({
      profile: "pr-review",
      model: "gpt-5.2-codex",
      reasoningEffort: "high",
      sandboxMode: "read-only",
      approvalPolicy: "untrusted",
      webSearch: false,
    })
    expect(cmd).toContain("codex")
    expect(cmd).toContain("--profile pr-review")
    expect(cmd).toContain('-c model="gpt-5.2-codex"')
    expect(cmd).toContain('-c model_reasoning_effort="high"')
    expect(cmd).toContain('-c sandbox_mode="read-only"')
    expect(cmd).toContain('-c approval_policy="untrusted"')
    expect(cmd).toContain("-c tools.web_search=false")

    const preset = CODEX_PRESETS[1].config
    const decoded = decodeCodexConfigFromHash(encodeCodexConfigToHash(preset))
    expect(decoded).toMatchObject({
      scope: preset.scope,
      profileName: preset.profileName,
      reasoningEffort: preset.reasoningEffort,
      sandboxMode: preset.sandboxMode,
      approvalPolicy: preset.approvalPolicy,
      webSearch: preset.webSearch,
    })

    const embed = buildCodexEmbedCode()
    expect(embed).toContain('src="https://alook.ai/tools/codex-config-generator?embed=1"')
    expect(embed).toContain('allow="clipboard-write"')
  })
})
