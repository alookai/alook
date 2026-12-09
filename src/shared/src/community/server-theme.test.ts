import { describe, expect, it } from "vitest"
import {
  ServerThemeConfigSchema,
  parseServerThemeConfig,
  serializeServerThemeConfig,
} from "./server-theme"

describe("server theme config schema", () => {
  it("parses bare pack ids for forward/backward compatibility", () => {
    expect(parseServerThemeConfig("editorial")).toEqual({
      v: 1,
      pack: "editorial",
      mode: "inherit",
    })
    expect(parseServerThemeConfig("  technostalgia  ")).toEqual({
      v: 1,
      pack: "technostalgia",
      mode: "inherit",
    })
  })

  it("parses and serializes full versioned json configs with token and layout reservations", () => {
    const config = {
      v: 1 as const,
      pack: "editorial",
      mode: "dark" as const,
      tokens: {
        light: { accent: "#2f6f4e", radiusScale: "sharp" as const },
        dark: { accent: "#6ee7b7", fontPreset: "serif" as const },
      },
      layout: {
        channelPanel: { position: "right" as const, behavior: "hover" as const, defaultWidth: 260 },
        messageFlow: { width: "reading" as const, density: "compact" as const },
      },
    }
    const raw = serializeServerThemeConfig(config)
    expect(raw).not.toBeNull()
    expect(parseServerThemeConfig(raw)).toEqual(config)
  })

  it("rejects unknown keys, invalid hex colors, and malformed inputs", () => {
    expect(parseServerThemeConfig(null)).toBeNull()
    expect(parseServerThemeConfig(undefined)).toBeNull()
    expect(parseServerThemeConfig("")).toBeNull()
    expect(parseServerThemeConfig("INVALID_UPPER")).toBeNull()
    expect(parseServerThemeConfig("{not-json")).toBeNull()
    expect(parseServerThemeConfig(JSON.stringify({ v: 1, pack: "editorial", unknownKey: true }))).toBeNull()
    expect(
      ServerThemeConfigSchema.safeParse({
        v: 1,
        pack: "editorial",
        tokens: { light: { accent: "red" } },
      }).success,
    ).toBe(false)
  })
})
