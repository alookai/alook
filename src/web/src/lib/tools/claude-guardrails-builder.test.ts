import { describe, expect, it } from "vitest"
import {
  DEFAULT_GUARDRAILS_CONFIG,
  GUARDRAIL_PRESETS,
  HOOK_TEMPLATES,
  SUBAGENT_TEMPLATES,
  VALIDATION_SAMPLES,
  buildGuardrailsEmbedCode,
  buildSettingsJson,
  buildSubagentMarkdown,
  decodeGuardrailsConfigFromHash,
  encodeGuardrailsConfigToHash,
  evaluateGuardrailCommand,
  validateSettingsJson,
} from "./claude-guardrails-builder"

describe("claude-guardrails-builder", () => {
  it("evaluates deny > ask > allow precedence accurately across shell and file-read commands", () => {
    expect(evaluateGuardrailCommand("rm -rf ./dist", DEFAULT_GUARDRAILS_CONFIG)).toMatchObject({
      decision: "deny",
      label: "Blocked",
      matchedRule: "Bash(rm -rf:*)",
    })
    expect(evaluateGuardrailCommand("git push --force origin main", DEFAULT_GUARDRAILS_CONFIG)).toMatchObject({
      decision: "deny",
      label: "Blocked",
      matchedRule: "Bash(git push --force:*)",
    })
    expect(evaluateGuardrailCommand("cat .env.production", DEFAULT_GUARDRAILS_CONFIG)).toMatchObject({
      decision: "deny",
      label: "Blocked",
      matchedRule: "Read(.env*)",
    })
    expect(evaluateGuardrailCommand("npm test", DEFAULT_GUARDRAILS_CONFIG)).toMatchObject({
      decision: "allow",
      label: "Allowed",
      matchedRule: "Bash(npm test:*)",
    })
    expect(evaluateGuardrailCommand("git push origin feat", DEFAULT_GUARDRAILS_CONFIG)).toMatchObject({
      decision: "ask",
      label: "Prompt User",
      matchedRule: "Bash(git push:*)",
    })

    const shadowed = { ...DEFAULT_GUARDRAILS_CONFIG, allow: ["Bash(git push --force:*)"], deny: ["Bash(git push --force:*)"] }
    expect(evaluateGuardrailCommand("git push --force origin main", shadowed).decision).toBe("deny")
  })

  it("handles defaultMode fallbacks (default, acceptEdits, plan, dontAsk)", () => {
    const base = { ...DEFAULT_GUARDRAILS_CONFIG, deny: [], ask: [], allow: [] }
    expect(evaluateGuardrailCommand("Edit(src/app.ts)", { ...base, defaultMode: "acceptEdits" }).decision).toBe("allow")
    expect(evaluateGuardrailCommand("Edit(src/app.ts)", { ...base, defaultMode: "plan" }).decision).toBe("deny")
    expect(evaluateGuardrailCommand("Read(src/app.ts)", { ...base, defaultMode: "plan" }).decision).toBe("ask")
    expect(evaluateGuardrailCommand("ls -la", { ...base, defaultMode: "dontAsk" }).decision).toBe("deny")
    expect(evaluateGuardrailCommand("ls -la", { ...base, defaultMode: "default" }).decision).toBe("ask")
  })

  it("generates valid settings.json for every preset and all five lifecycle hook events", () => {
    for (const preset of GUARDRAIL_PRESETS) {
      const parsed = JSON.parse(buildSettingsJson(preset.config)) as { permissions: { defaultMode: string }; hooks?: Record<string, unknown[]> }
      expect(parsed.permissions.defaultMode).toBe(preset.config.defaultMode)
    }
    const allHooksJson = buildSettingsJson({ ...DEFAULT_GUARDRAILS_CONFIG, hookIds: HOOK_TEMPLATES.map((h) => h.id) })
    const parsed = JSON.parse(allHooksJson) as { hooks: Record<string, unknown[]> }
    expect(Object.keys(parsed.hooks).sort()).toEqual(["Notification", "PostToolUse", "PreToolUse", "Stop", "SubagentStop"])
  })

  it("catches invalid JSON, bad hook event names, missing matchers, shadowed rules, and Bash(*) in Paste & Validate", () => {
    const syntax = validateSettingsJson("{bad json")
    expect(syntax.grade).toBe("F")
    expect(syntax.checks[0]?.id).toBe("json-syntax")

    const broken = validateSettingsJson(VALIDATION_SAMPLES[0].content)
    const ids = broken.checks.map((c) => c.id)
    expect(ids).toEqual(expect.arrayContaining(["shadowed-rules", "broad-bash-allow", "invalid-hook-event", "missing-matcher"]))
    expect(broken.score).toBeLessThan(40)

    const clean = validateSettingsJson(VALIDATION_SAMPLES[1].content)
    expect(clean.score).toBe(100)
    expect(clean.grade).toBe("A")
  })

  it("generates YAML frontmatter for subagent templates and round-trips hash configs & embed code", () => {
    for (const tpl of SUBAGENT_TEMPLATES) {
      const md = buildSubagentMarkdown(tpl)
      expect(md.startsWith(`---\nname: ${tpl.name}\n`)).toBe(true)
      expect(md).toContain(`model: ${tpl.model}`)
      expect(md).toContain(`tools: ${tpl.tools}`)
    }
    const preset = GUARDRAIL_PRESETS[2].config
    const decoded = decodeGuardrailsConfigFromHash(encodeGuardrailsConfigToHash(preset))
    expect(decoded).toEqual(preset)

    const embed = buildGuardrailsEmbedCode()
    expect(embed).toContain('src="https://alook.ai/tools/claude-code-guardrails-builder?embed=1"')
    expect(embed).toContain('allow="clipboard-write"')
  })

  it("matches wildcards linearly without regex ReDoS on pathological multi-star patterns", () => {
    const redosConfig = {
      ...DEFAULT_GUARDRAILS_CONFIG,
      deny: ["Bash(*a*a*a*a*a*a*a*a*a*a*b)", "Read(**/*.pem)", "Read(src/?.ts)"],
      ask: [],
      allow: [],
    }
    expect(evaluateGuardrailCommand("Read(keys/prod.pem)", redosConfig).decision).toBe("deny")
    expect(evaluateGuardrailCommand("Read(src/x.ts)", redosConfig).decision).toBe("deny")
    const startedAt = performance.now()
    const result = evaluateGuardrailCommand("a".repeat(60), redosConfig)
    expect(result.decision).toBe("ask")
    expect(result.matchedRule).toBeNull()
    expect(performance.now() - startedAt).toBeLessThan(100)
  })

  it("passes file paths safely via positional $1 in auto-format-save hook without inline {} interpolation", () => {
    const json = buildSettingsJson({ ...DEFAULT_GUARDRAILS_CONFIG, hookIds: ["auto-format-save"] })
    const parsed = JSON.parse(json) as { hooks: { PostToolUse: Array<{ hooks: Array<{ command: string }> }> } }
    const cmd = parsed.hooks.PostToolUse[0]?.hooks[0]?.command ?? ""
    expect(cmd).toContain(`"$1"`)
    expect(cmd).toContain("_ {}")
    const shScript = cmd.match(/sh -c '([^']*)'/)?.[1] ?? ""
    expect(shScript).not.toContain("{}")
  })
})
