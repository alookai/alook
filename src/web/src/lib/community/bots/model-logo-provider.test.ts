import { describe, expect, it } from "vitest"
import {
  hasKnownProviderLogo,
  modelLogoProvider,
  resolveKnownRuntimeLogoProvider,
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
})
