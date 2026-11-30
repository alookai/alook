import { describe, expect, it } from "vitest"

import {
  ONBOARDING_HARNESSES,
  ONBOARDING_IDENTITIES,
} from "./onboarding-form-options"

describe("onboarding form options", () => {
  it("offers the supported harnesses with their provider logos and primary/advanced split", () => {
    expect(ONBOARDING_HARNESSES.map(({ value, label, provider, advanced }) => ({
      value,
      label,
      provider,
      advanced: Boolean(advanced),
    }))).toEqual([
      { value: "claude", label: "Claude Code", provider: "claude", advanced: false },
      { value: "agy", label: "Antigravity CLI", provider: "agy", advanced: false },
      { value: "codex-app", label: "Codex App", provider: "codex-app", advanced: false },
      { value: "cursor", label: "Cursor", provider: "cursor", advanced: false },
      { value: "grok", label: "Grok Build", provider: "grok", advanced: false },
      { value: "opencode", label: "OpenCode", provider: "opencode", advanced: false },
      { value: "pi", label: "Pi", provider: "pi", advanced: false },
      { value: "copilot", label: "GitHub Copilot", provider: "copilot", advanced: false },
      { value: "codex-cli", label: "Codex CLI", provider: "codex-cli", advanced: true },
      { value: "qoder", label: "Qoder", provider: "qoder", advanced: true },
      { value: "cursor-sdk", label: "Cursor SDK", provider: "cursor-sdk", advanced: true },
      { value: "pi-durable", label: "Pi Durable", provider: "pi-durable", advanced: true },
    ])
    expect(ONBOARDING_HARNESSES.every((item) => Boolean(item.description?.trim()))).toBe(true)
  })

  it("offers exactly the four preset user identities", () => {
    expect(ONBOARDING_IDENTITIES.map(({ value, label }) => ({ value, label }))).toEqual([
      { value: "office", label: "Work" },
      { value: "developer", label: "Software development" },
      { value: "founder", label: "Building a company" },
      { value: "home", label: "Home and family" },
    ])
  })
})
