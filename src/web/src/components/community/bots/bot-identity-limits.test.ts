import { describe, expect, it } from "vitest"
import { isBotIdentityOverLimit } from "./bot-identity-limits"

describe("isBotIdentityOverLimit", () => {
  it("allows 40-character names and 8000-character descriptions", () => {
    expect(isBotIdentityOverLimit("n".repeat(40), "d".repeat(8000))).toBe(false)
  })

  it("flags either field once it passes its limit", () => {
    expect(isBotIdentityOverLimit("n".repeat(41), "")).toBe(true)
    expect(isBotIdentityOverLimit("Helper", "d".repeat(8001))).toBe(true)
  })
})
