import { afterEach, describe, it, expect } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { STATUS_PRESETS, getStatusPresetLabel, hasStatus, matchingPreset } from "./status-presets"

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("hasStatus", () => {
  it("false when both emoji and text are null/undefined/empty", () => {
    expect(hasStatus(null, null)).toBe(false)
    expect(hasStatus(undefined, undefined)).toBe(false)
    expect(hasStatus("", "")).toBe(false)
  })

  it("true when only emoji is set", () => {
    expect(hasStatus("🎧", null)).toBe(true)
    expect(hasStatus("🎧", "")).toBe(true)
  })

  it("true when only text is set", () => {
    expect(hasStatus(null, "Vibing")).toBe(true)
    expect(hasStatus("", "Vibing")).toBe(true)
  })

  it("true when both are set", () => {
    expect(hasStatus("🎧", "Vibing")).toBe(true)
  })
})

describe("matchingPreset", () => {
  it("finds the exact preset for a matching emoji+text pair", () => {
    expect(matchingPreset("🎧", "Vibing")).toEqual({ emoji: "🎧", text: "Vibing" })
  })

  it("returns undefined for a custom (non-preset) pair", () => {
    expect(matchingPreset("🍕", "Pizza time")).toBeUndefined()
  })

  it("returns undefined when the emoji is overridden away from its preset pairing", () => {
    // Same term as a preset, but a different emoji — not an exact preset match.
    expect(matchingPreset("🍕", "Vibing")).toBeUndefined()
  })

  it("every preset is internally self-consistent (round-trips through matchingPreset)", () => {
    for (const preset of STATUS_PRESETS) {
      expect(matchingPreset(preset.emoji, preset.text)).toEqual(preset)
    }
  })
})

describe("getStatusPresetLabel", () => {
  it("maps every preset label in English and passes through custom text", () => {
    expect(STATUS_PRESETS.map((p) => getStatusPresetLabel(p.text))).toEqual([
      "Vibing",
      "Gaming",
      "Chillin'",
      "Snack break",
      "On a call",
      "Afk",
      "Do not disturb",
    ])
    expect(getStatusPresetLabel("Shipping PR")).toBe("Shipping PR")
  })

  it("localizes every preset label dynamically when locale changes", () => {
    setLocale("zh-CN", { reload: false })
    expect(STATUS_PRESETS.map((p) => getStatusPresetLabel(p.text))).toEqual([
      m.community_social_status_preset_vibing(),
      m.community_social_status_preset_gaming(),
      m.community_social_status_preset_chillin(),
      m.community_social_status_preset_snack_break(),
      m.community_social_status_preset_on_a_call(),
      m.community_social_status_preset_afk(),
      m.community_social_status_preset_dnd(),
    ])
    expect(getStatusPresetLabel("Custom text")).toBe("Custom text")
  })
})
