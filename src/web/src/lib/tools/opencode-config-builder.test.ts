import { describe, expect, it } from "vitest"
import {
  DEFAULT_OPENCODE_CONFIG,
  OPENCODE_LINT_SAMPLES,
  OPENCODE_MERGE_SAMPLES,
  OPENCODE_OS_PATHS,
  OPENCODE_PRESETS,
  OPENCODE_SCHEMA_URL,
  autoFixOpenCodeConfig,
  buildOpenCodeConfig,
  buildOpenCodeEmbedCode,
  decodeOpenCodeConfigFromHash,
  encodeOpenCodeConfigToHash,
  lintOpenCodeConfig,
  mergeOpenCodeConfigs,
  stripJsoncToJson,
} from "./opencode-config-builder"

describe("opencode-config-builder", () => {
  it("builds valid opencode.json & opencode.jsonc with $schema across all 4 presets and OS paths", () => {
    expect(OPENCODE_OS_PATHS.map((p) => p.pathFor("json"))).toEqual([
      "~/.config/opencode/opencode.json",
      "%USERPROFILE%\\.config\\opencode\\opencode.json",
      "opencode.json",
    ])
    expect(OPENCODE_OS_PATHS[0]?.pathFor("jsonc")).toBe("~/.config/opencode/opencode.jsonc")

    for (const preset of OPENCODE_PRESETS) {
      const text = buildOpenCodeConfig(preset.config)
      const stripped = stripJsoncToJson(text)
      expect(stripped.error).toBeUndefined()
      const parsed = JSON.parse(stripped.json) as Record<string, unknown>
      expect(parsed.$schema).toBe(OPENCODE_SCHEMA_URL)
      expect(lintOpenCodeConfig(text).score).toBe(100)
    }

    const strictJson = buildOpenCodeConfig({ ...DEFAULT_OPENCODE_CONFIG, format: "json" })
    expect(() => JSON.parse(strictJson) as unknown).not.toThrow()
    const jsonc = buildOpenCodeConfig({ ...DEFAULT_OPENCODE_CONFIG, format: "jsonc" })
    expect(jsonc).toContain("// OpenCode configuration")
    expect(stripJsoncToJson(jsonc).removedComments).toBeGreaterThanOrEqual(2)
  })

  it("strips // comments, /* */ block comments, and trailing commas losslessly without corrupting https:// URLs", () => {
    const input = `{
  // Header comment
  "$schema": "https://opencode.ai/config.json",
  /* Block comment mentioning https://example.com */
  "providers": {
    "openrouter": {
      "settings": {
        "baseURL": "https://openrouter.ai/api/v1", // inline comment after URL
        "note": "keep /* literal */ and // intact inside strings",
      },
    },
  },
}`
    const res = stripJsoncToJson(input)
    expect(res.error).toBeUndefined()
    expect(res.removedComments).toBe(3)
    expect(res.removedTrailingCommas).toBe(4)
    const parsed = JSON.parse(res.json) as {
      $schema: string
      providers: { openrouter: { settings: { baseURL: string; note: string } } }
    }
    expect(parsed.$schema).toBe("https://opencode.ai/config.json")
    expect(parsed.providers.openrouter.settings.baseURL).toBe("https://openrouter.ai/api/v1")
    expect(parsed.providers.openrouter.settings.note).toBe("keep /* literal */ and // intact inside strings")
  })

  it("detects and auto-fixes all 6 OpenCode fatal bugs cleanly", () => {
    expect(lintOpenCodeConfig("{bad json").grade).toBe("D")
    expect(lintOpenCodeConfig("[]").checks[0]?.id).toBe("root-object")

    const broken = lintOpenCodeConfig(OPENCODE_LINT_SAMPLES[0].content)
    const failing = broken.checks.filter((c) => c.status !== "pass").map((c) => c.id)
    expect(failing).toEqual(expect.arrayContaining(["schema", "model-prefix", "mcp-enabled", "mcp-command", "mcp-type", "plaintext-key"]))
    expect(broken.canAutoFix).toBe(true)

    const fixed = autoFixOpenCodeConfig(OPENCODE_LINT_SAMPLES[0].content)
    const parsed = JSON.parse(fixed) as {
      $schema: string
      model: string
      providers: { openrouter: { env: string[]; settings: Record<string, unknown> } }
      mcp: { servers: Record<string, Record<string, unknown>> }
    }
    expect(parsed.$schema).toBe(OPENCODE_SCHEMA_URL)
    expect(parsed.model).toBe("anthropic/claude-sonnet-4-5")
    expect(parsed.providers.openrouter.settings.baseURL).toBe("https://openrouter.ai/api/v1")
    expect(parsed.providers.openrouter.settings.apiKey).toBeUndefined()
    expect(parsed.providers.openrouter.env).toEqual(["OPENROUTER_API_KEY"])
    expect(parsed.mcp.servers.context7).toEqual({
      type: "local",
      command: ["npx", "-y", "@upstash/context7-mcp"],
      disabled: false,
    })
    expect(parsed.mcp.servers.linear).toEqual({
      type: "remote",
      url: "https://mcp.linear.app/mcp",
      disabled: true,
    })
    expect(lintOpenCodeConfig(fixed).score).toBe(100)
  })

  it("deep-merges Global + Project configs with source provenance and blocks prototype pollution keys", () => {
    const merged = mergeOpenCodeConfigs(OPENCODE_MERGE_SAMPLES.global, OPENCODE_MERGE_SAMPLES.project)
    expect(merged.error).toBeUndefined()
    const doc = JSON.parse(merged.mergedJson) as {
      model: string
      autoupdate: boolean
      mcp: { servers: Record<string, unknown> }
    }
    expect(doc.model).toBe("openai/gpt-5.2-codex")
    expect(doc.autoupdate).toBe(true)
    expect(Object.keys(doc.mcp.servers).sort()).toEqual(["context7", "linear"])
    expect(merged.entries.find((e) => e.path === "model")?.source).toBe("merged")
    expect(merged.entries.find((e) => e.path === "autoupdate")?.source).toBe("global")
    expect(merged.entries.find((e) => e.path === "agent")?.source).toBe("project")
    expect(merged.entries.find((e) => e.path === "mcp.servers.linear")?.source).toBe("project")

    const malicious = mergeOpenCodeConfigs(
      '{"__proto__":{"polluted":"global"},"model":"anthropic/claude-sonnet-4-5"}',
      '{"__proto__":{"polluted":"project"},"constructor":{"prototype":{"polluted":"ctor"}},"prototype":{"polluted":"proto"},"autoupdate":false}',
    )
    expect(malicious.error).toBeUndefined()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(malicious.mergedJson).not.toContain("__proto__")
    expect(malicious.mergedJson).not.toContain("polluted")
    expect(malicious.entries.map((e) => e.path)).toEqual(["model", "autoupdate"])
  })

  it("round-trips shareable hash configs and builds embed iframe code", () => {
    const preset = OPENCODE_PRESETS[1].config
    const decoded = decodeOpenCodeConfigFromHash(encodeOpenCodeConfigToHash(preset))
    expect(decoded).toMatchObject({
      format: preset.format,
      osPath: preset.osPath,
      model: preset.model,
      autoupdate: preset.autoupdate,
      serverPort: preset.serverPort,
      providerIds: preset.providerIds,
    })

    const embed = buildOpenCodeEmbedCode()
    expect(embed).toContain('src="https://alook.ai/tools/opencode-config-generator?embed=1"')
    expect(embed).toContain('allow="clipboard-write"')
  })
})
