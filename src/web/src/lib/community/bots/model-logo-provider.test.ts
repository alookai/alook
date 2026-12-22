import { describe, expect, it } from "vitest"
import {
  formatSessionModelLabel,
  hasKnownProviderLogo,
  modelLogoProvider,
  resolveKnownRuntimeLogoProvider,
  resolveTaskModelDisplay,
} from "./model-logo-provider"

describe("model-logo-provider", () => {
  it("maps model names including dot-prefixed IDs to canonical provider logo ids and avoids false o-series matches", () => {
    expect(modelLogoProvider("claude-opus-4-6", "agy")).toBe("claude")
    expect(modelLogoProvider("anthropic/claude-sonnet-4-5", "opencode")).toBe("claude")
    expect(modelLogoProvider("us.anthropic.claude-4", "opencode")).toBe("claude")
    expect(modelLogoProvider("Claude Haiku 4.5", "cursor")).toBe("claude")
    expect(modelLogoProvider("gpt-5.4", "codex-app")).toBe("openai")
    expect(modelLogoProvider("us.openai.gpt-5.4", "opencode")).toBe("openai")
    expect(modelLogoProvider("openai/o4-mini", "opencode")).toBe("openai")
    expect(modelLogoProvider("o3", "opencode")).toBe("openai")
    expect(modelLogoProvider("us.openai.o1", "opencode")).toBe("openai")
    expect(modelLogoProvider("Gemini Neon (High)", "agy")).toBe("gemini")
    expect(modelLogoProvider("google/gemini-2.5-pro", "opencode")).toBe("gemini")
    expect(modelLogoProvider("google.gemini-2.5-pro", "opencode")).toBe("gemini")
    expect(modelLogoProvider("x-ai/grok-4", "opencode")).toBe("grok")
    expect(modelLogoProvider("xai.grok-4", "opencode")).toBe("grok")
    expect(modelLogoProvider("moonshot/kimi-k2", "opencode")).toBe("kimi")
    expect(modelLogoProvider("swe-2-1-medium", "devin")).toBe("devin")
    expect(modelLogoProvider("cognition/swe-1-6-fast", "opencode")).toBe("devin")
    expect(modelLogoProvider("sweet-llm", "opencode")).toBe("opencode")

    expect(modelLogoProvider("o365-custom", "opencode")).toBe("opencode")
    expect(modelLogoProvider("custom-o100", "cursor")).toBe("cursor")
    expect(modelLogoProvider("v2-o40", "agy")).toBe("agy")
    expect(modelLogoProvider("deepseek-r1", "opencode")).toBe("opencode")
    expect(modelLogoProvider("qwen3-coder", "codex-app")).toBe("codex-app")
    expect(modelLogoProvider(null, "agy")).toBe("agy")
  })

  it("resolves known runtime provider logos case-insensitively and omits unknown/empty runtimes cleanly", () => {
    expect(hasKnownProviderLogo("claude")).toBe(true)
    expect(hasKnownProviderLogo("codex-app")).toBe(true)
    expect(hasKnownProviderLogo("agy")).toBe(true)
    expect(hasKnownProviderLogo("devin")).toBe(true)
    expect(hasKnownProviderLogo("unknown-agent")).toBe(false)
    expect(hasKnownProviderLogo(null)).toBe(false)
    expect(hasKnownProviderLogo(undefined)).toBe(false)

    expect(resolveKnownRuntimeLogoProvider("agy")).toBe("agy")
    expect(resolveKnownRuntimeLogoProvider("AGY")).toBe("agy")
    expect(resolveKnownRuntimeLogoProvider("codex-cli")).toBe("codex-cli")
    expect(resolveKnownRuntimeLogoProvider(" Claude ")).toBe("claude")
    expect(resolveKnownRuntimeLogoProvider(" OpenAI ")).toBe("openai")
    expect(resolveKnownRuntimeLogoProvider("unknown-runtime")).toBeNull()
    expect(resolveKnownRuntimeLogoProvider("")).toBeNull()
    expect(resolveKnownRuntimeLogoProvider("   ")).toBeNull()
    expect(resolveKnownRuntimeLogoProvider(null)).toBeNull()
    expect(resolveKnownRuntimeLogoProvider(undefined)).toBeNull()
  })

  it("formats compact session model labels by stripping runtime prefix and snapshot date suffixes with runtimeLabel fallback", () => {
    expect(formatSessionModelLabel("claude", "claude-opus-4-6")).toBe("opus-4-6")
    expect(formatSessionModelLabel("claude", "claude-sonnet-4-5-20250929")).toBe("sonnet-4-5")
    expect(formatSessionModelLabel(" CLAUDE ", "claude-haiku-4-5-20251001")).toBe("haiku-4-5")
    expect(formatSessionModelLabel("codex-cli", "gpt-5.4")).toBe("gpt-5.4")
    expect(formatSessionModelLabel("agy", "gemini-4-neon")).toBe("gemini-4-neon")
    expect(formatSessionModelLabel("agy", "Gemini Neon (High)")).toBe("Gemini Neon (High)")
    expect(formatSessionModelLabel("claude", null)).toBe("Claude")
    expect(formatSessionModelLabel("agy", "   ")).toBe("Antigravity CLI")
    expect(formatSessionModelLabel(null, "-20250929")).toBe("-20250929")
    expect(formatSessionModelLabel(null, null)).toBeNull()
  })

  it("resolves parallel task display with strict task.backend precedence, legacy model fallback, and parent fallback", () => {
    expect(
      resolveTaskModelDisplay({ backend: "claude", model: "claude-sonnet-4-5-20250929" }, "agy", "gemini-4-neon"),
    ).toEqual({
      modelProvider: "claude",
      displayModelLabel: "sonnet-4-5",
      modelTitle: "claude-sonnet-4-5-20250929",
    })
    expect(
      resolveTaskModelDisplay({ backend: "agy", model: "claude-sonnet-4-5-20250929" }, "agy", "gemini-4-neon"),
    ).toEqual({
      modelProvider: "agy",
      displayModelLabel: "claude-sonnet-4-5",
      modelTitle: "claude-sonnet-4-5-20250929",
    })
    expect(
      resolveTaskModelDisplay({ backend: null, model: "claude-sonnet-4-5-20250929" }, "agy", "gemini-4-neon"),
    ).toEqual({
      modelProvider: "claude",
      displayModelLabel: "sonnet-4-5",
      modelTitle: "claude-sonnet-4-5-20250929",
    })
    expect(
      resolveTaskModelDisplay({ backend: "claude", model: null }, "agy", "gemini-4-neon"),
    ).toEqual({
      modelProvider: "claude",
      displayModelLabel: "Claude",
      modelTitle: "Claude",
    })
    expect(
      resolveTaskModelDisplay({ backend: null, model: null }, "agy", "gemini-4-neon"),
    ).toEqual({
      modelProvider: "agy",
      displayModelLabel: "gemini-4-neon",
      modelTitle: "gemini-4-neon",
    })
    expect(
      resolveTaskModelDisplay({ backend: null, model: null }, null, null),
    ).toEqual({
      modelProvider: null,
      displayModelLabel: null,
      modelTitle: undefined,
    })
  })
})
