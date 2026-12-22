import { describe, expect, it } from "vitest"
import {
  compactRuntimeLabel,
  formatWorkModelShortLabel,
  formatWorkTurnMetadata,
  runtimeLabel,
  visibleRuntimes,
} from "./runtime-label"

describe("Codex source choices", () => {
  const runtimes = [{ id: "codex" }, { id: "codex-app" }, { id: "codex-cli" }, { id: "claude" }]
  it("shows only explicit choices on new daemons and labels them distinctly", () => {
    expect(visibleRuntimes(runtimes).map(({ id }) => runtimeLabel(id))).toEqual(["Codex App", "Codex CLI", "Claude"])
  })
  it("never offers the legacy alias for new bots, including older daemon reports", () => {
    expect(visibleRuntimes([{ id: "codex" }, { id: "antigravity" }])).toEqual([])
    expect(visibleRuntimes(runtimes, "codex")).toEqual(runtimes)
    expect(visibleRuntimes([{ id: "antigravity" }, { id: "agy" }], "antigravity")).toEqual([{ id: "antigravity" }, { id: "agy" }])
    expect(runtimeLabel("codex")).toBe("Codex (automatic)")
  })
  it("normalizes known backend display names with consistent capitalization", () => {
    expect(runtimeLabel("claude")).toBe("Claude")
    expect(runtimeLabel("cursor")).toBe("Cursor")
    expect(runtimeLabel("devin")).toBe("Devin")
    expect(runtimeLabel("grok")).toBe("Grok")
    expect(runtimeLabel("opencode")).toBe("OpenCode")
    expect(runtimeLabel("pi")).toBe("Pi")
    expect(runtimeLabel("antigravity")).toBe("Antigravity")
    expect(runtimeLabel("agy")).toBe("Antigravity CLI")
  })
  it("provides compactRuntimeLabel for space-constrained UI without altering runtimeLabel pickers", () => {
    expect(compactRuntimeLabel("codex")).toBe("Codex")
    expect(compactRuntimeLabel("claude")).toBe("Claude")
    expect(compactRuntimeLabel("gemini")).toBe("Gemini")
    expect(compactRuntimeLabel("opencode")).toBe("OpenCode")
    expect(compactRuntimeLabel("codex-app")).toBe("Codex")
    expect(compactRuntimeLabel("custom-backend")).toBe("custom-backend")
    expect(runtimeLabel("codex")).toBe("Codex (automatic)")
  })
})

describe("formatWorkModelShortLabel & formatWorkTurnMetadata", () => {
  it("strips Bedrock, regional, provider, date, and version suffixes and normalizes Claude families", () => {
    expect(formatWorkModelShortLabel("")).toBe("Default")
    expect(formatWorkModelShortLabel("   ")).toBe("Default")
    expect(formatWorkModelShortLabel("anthropic.claude-haiku-4-5-20251001-v1:0")).toBe("Haiku 4.5")
    expect(formatWorkModelShortLabel("us.anthropic.claude-sonnet-4-6-20250929-v1:0")).toBe("Sonnet 4.6")
    expect(formatWorkModelShortLabel("eu.anthropic.claude-opus-4-6-20260115-v1:0")).toBe("Opus 4.6")
    expect(formatWorkModelShortLabel("ap.anthropic.claude-haiku-4-5-20251001-v1:0")).toBe("Haiku 4.5")
    expect(formatWorkModelShortLabel("global.anthropic.claude-sonnet-4-6-v1:0")).toBe("Sonnet 4.6")
    expect(formatWorkModelShortLabel("bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0")).toBe("Haiku 4.5")
    expect(formatWorkModelShortLabel("openrouter/anthropic/claude-sonnet-4-6")).toBe("Sonnet 4.6")
    expect(formatWorkModelShortLabel("anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("Sonnet 3.5")
    expect(formatWorkModelShortLabel("claude-opus-4-6")).toBe("Opus 4.6")
    expect(formatWorkModelShortLabel("claude-sonnet-4-6-20250929")).toBe("Sonnet 4.6")
    expect(formatWorkModelShortLabel("claude-haiku-4-5@20251001")).toBe("Haiku 4.5")
    expect(formatWorkModelShortLabel("openai/gpt-5.4")).toBe("gpt-5.4")
    expect(formatWorkModelShortLabel("google/gemini-2.5-pro:latest")).toBe("gemini-2.5-pro")
    expect(formatWorkModelShortLabel("meta.llama3-70b-instruct-v1:0")).toBe("llama3-70b-instruct")
    expect(formatWorkModelShortLabel("provider/custom-model:0")).toBe("custom-model")
    const customLongId = "custom-enterprise-model-id-0123456789-abcdefghijklmnopqrstuvwxyz-extra-long-slug"
    expect(formatWorkModelShortLabel(customLongId)).toBe(customLongId)
  })

  it("formats compact work turn header metadata while preserving the full raw model ID for hover title", () => {
    expect(formatWorkTurnMetadata("anthropic.claude-haiku-4-5-20251001-v1:0", "high")).toEqual({
      label: "Haiku 4.5 · high",
      title: "anthropic.claude-haiku-4-5-20251001-v1:0",
    })
    expect(formatWorkTurnMetadata("us.anthropic.claude-sonnet-4-6-20250929-v1:0", null)).toEqual({
      label: "Sonnet 4.6",
      title: "us.anthropic.claude-sonnet-4-6-20250929-v1:0",
    })
    expect(formatWorkTurnMetadata(null, "medium")).toEqual({
      label: "Default · medium",
      title: undefined,
    })
    expect(formatWorkTurnMetadata(undefined, undefined)).toEqual({
      label: "Default",
      title: undefined,
    })
  })
})
