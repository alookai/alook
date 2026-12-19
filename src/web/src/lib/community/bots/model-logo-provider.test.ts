import { describe, expect, it } from "vitest"
import {
  hasKnownProviderLogo,
  modelLogoProvider,
  resolveKnownModelLogoProvider,
} from "./model-logo-provider"

describe("model-logo-provider", () => {
  it("maps model names to canonical provider logo ids and falls back to backendId", () => {
    expect(modelLogoProvider("claude-opus-4-6", "agy")).toBe("claude")
    expect(modelLogoProvider("anthropic/claude-sonnet-4-5", "opencode")).toBe("claude")
    expect(modelLogoProvider("Claude Haiku 4.5", "cursor")).toBe("claude")
    expect(modelLogoProvider("gpt-5.4", "codex-app")).toBe("openai")
    expect(modelLogoProvider("openai/o4-mini", "opencode")).toBe("openai")
    expect(modelLogoProvider("Gemini Neon (High)", "agy")).toBe("gemini")
    expect(modelLogoProvider("google/gemini-2.5-pro", "opencode")).toBe("gemini")
    expect(modelLogoProvider("xai/grok-4", "opencode")).toBe("grok")
    expect(modelLogoProvider("moonshot/kimi-k2", "opencode")).toBe("kimi")
    expect(modelLogoProvider("custom-local-llm", "codex-app")).toBe("codex-app")
    expect(modelLogoProvider(null, "agy")).toBe("agy")
  })

  it("recognizes known provider logos and omits unknown/empty providers cleanly", () => {
    expect(hasKnownProviderLogo("claude")).toBe(true)
    expect(hasKnownProviderLogo("codex-app")).toBe(true)
    expect(hasKnownProviderLogo("agy")).toBe(true)
    expect(hasKnownProviderLogo("unknown-agent")).toBe(false)
    expect(hasKnownProviderLogo(null)).toBe(false)
    expect(hasKnownProviderLogo(undefined)).toBe(false)

    expect(resolveKnownModelLogoProvider("claude-sonnet-4-6", null)).toBe("claude")
    expect(resolveKnownModelLogoProvider(null, "cursor")).toBe("cursor")
    expect(resolveKnownModelLogoProvider("custom-local-model", "unknown-runtime")).toBeNull()
    expect(resolveKnownModelLogoProvider(null, "")).toBeNull()
    expect(resolveKnownModelLogoProvider(undefined, undefined)).toBeNull()
  })
})
