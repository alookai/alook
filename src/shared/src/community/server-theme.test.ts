import { describe, expect, it } from "vitest"
import {
  IMMUTABLE_THEME_TOKENS,
  KNOWN_SERVER_THEME_PACK_IDS,
  MAX_SERVER_THEME_JSON_BYTES,
  ServerThemeConfigSchema,
  THEME_PALETTE_PRESETS,
  THEME_PALETTE_PRESET_IDS,
  contrastRatioHex,
  derivePaletteTokens,
  hexToOklch,
  oklchToHex,
  parseServerThemeConfig,
  resolveServerThemePaletteInput,
  serializeServerThemeConfig,
} from "./server-theme"

const EDGE_HEX_COLORS = [
  "#ffffff",
  "#000000",
  "#ffff00",
  "#ff00ff",
  "#00ffff",
  "#808080",
  "#777777",
  "#123456",
  "#f5f5dc",
  "#00ff00",
  "#ff0000",
  "#0000ff",
] as const

describe("server theme config schema", () => {
  it("parses bare pack ids including hyphenated and underscored legacy identifiers", () => {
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
    expect(parseServerThemeConfig("clean-warm")).toEqual({
      v: 1,
      pack: "clean-warm",
      mode: "inherit",
    })
    expect(parseServerThemeConfig("my_theme")).toEqual({
      v: 1,
      pack: "my_theme",
      mode: "inherit",
    })
    expect(parseServerThemeConfig("custom_theme_1")).toEqual({
      v: 1,
      pack: "custom_theme_1",
      mode: "inherit",
    })
    expect(parseServerThemeConfig("a".repeat(64))).toEqual({
      v: 1,
      pack: "a".repeat(64),
      mode: "inherit",
    })
    expect(parseServerThemeConfig("a".repeat(65))).toBeNull()
  })

  it("includes and round-trips all five general native Light+Dark server theme pack ids", () => {
    for (const id of ["studio", "forest", "terminal", "nordic", "terracotta"] as const) {
      expect(KNOWN_SERVER_THEME_PACK_IDS).toContain(id)
      expect(parseServerThemeConfig(id)).toEqual({ v: 1, pack: id, mode: "inherit" })
      const raw = serializeServerThemeConfig({ v: 1, pack: id, mode: "inherit" })
      expect(parseServerThemeConfig(raw)).toEqual({ v: 1, pack: id, mode: "inherit" })
    }
  })

  it("round-trips dynamic partner server theme pack ids without treating them as built-in", () => {
    for (const id of ["ai-builders", "ai-agents-berlin", "sf-build-night"] as const) {
      expect(KNOWN_SERVER_THEME_PACK_IDS).not.toContain(id)
      expect(parseServerThemeConfig(id)).toEqual({ v: 1, pack: id, mode: "inherit" })
      const raw = serializeServerThemeConfig({ v: 1, pack: id, mode: "inherit" })
      expect(parseServerThemeConfig(raw)).toEqual({ v: 1, pack: id, mode: "inherit" })
    }
  })

  it("parses and serializes full versioned json configs with preset, surface, customPalette, tokens, and layout", () => {
    const config = {
      v: 1 as const,
      pack: "technostalgia",
      mode: "dark" as const,
      preset: "terracotta" as const,
      surface: {
        radiusScale: "round" as const,
        fontPreset: "serif" as const,
        texture: "paper" as const,
      },
      customPalette: {
        accent: "#3d67a8",
        surfaceTint: "#faf6ee",
        tintStrength: 42,
      },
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

  it("defaults omitted mode and layout sub-fields consistently", () => {
    expect(parseServerThemeConfig(JSON.stringify({ v: 1, pack: "festive-lights" }))).toEqual({
      v: 1,
      pack: "festive-lights",
      mode: "inherit",
    })
    expect(
      parseServerThemeConfig(
        JSON.stringify({
          v: 1,
          pack: "ai-builders",
          layout: { channelPanel: {}, messageFlow: {} },
        }),
      ),
    ).toEqual({
      v: 1,
      pack: "ai-builders",
      mode: "inherit",
      layout: {
        channelPanel: { position: "left", behavior: "pinned" },
        messageFlow: { width: "full", density: "comfortable" },
      },
    })
  })

  it("rejects payloads over MAX_SERVER_THEME_JSON_BYTES UTF-8 bytes", () => {
    const base = JSON.stringify({ v: 1, pack: "technostalgia", mode: "light" })
    const exactFit = `${base}${" ".repeat(MAX_SERVER_THEME_JSON_BYTES - base.length)}`
    expect(new TextEncoder().encode(exactFit).length).toBe(MAX_SERVER_THEME_JSON_BYTES)
    expect(parseServerThemeConfig(exactFit)).toEqual({
      v: 1,
      pack: "technostalgia",
      mode: "light",
    })

    const overByOne = `${exactFit} `
    expect(new TextEncoder().encode(overByOne).length).toBe(MAX_SERVER_THEME_JSON_BYTES + 1)
    expect(parseServerThemeConfig(overByOne)).toBeNull()
  })

  it("rejects unknown keys, invalid hex colors, CSS injection, prototype keys, and malformed inputs", () => {
    expect(parseServerThemeConfig(null)).toBeNull()
    expect(parseServerThemeConfig(undefined)).toBeNull()
    expect(parseServerThemeConfig("")).toBeNull()
    expect(parseServerThemeConfig("INVALID_UPPER")).toBeNull()
    expect(parseServerThemeConfig("../etc/passwd")).toBeNull()
    expect(parseServerThemeConfig("-leading-dash")).toBeNull()
    expect(parseServerThemeConfig("_leading-underscore")).toBeNull()
    expect(parseServerThemeConfig("{not-json")).toBeNull()
    expect(parseServerThemeConfig(JSON.stringify({ v: 2, pack: "editorial" }))).toBeNull()
    expect(parseServerThemeConfig(JSON.stringify({ v: 1, pack: "editorial", unknownKey: true }))).toBeNull()
    expect(parseServerThemeConfig(JSON.stringify({ v: 1, pack: "editorial", surface: { extra: 1 } }))).toBeNull()
    expect(
      parseServerThemeConfig(
        JSON.stringify({ v: 1, pack: "editorial", customPalette: { accent: "#3d67a8", extra: true } }),
      ),
    ).toBeNull()
    expect(
      parseServerThemeConfig(
        JSON.stringify({ v: 1, pack: "editorial", customPalette: { accent: "#3d67a8", tintStrength: 101 } }),
      ),
    ).toBeNull()
    expect(
      parseServerThemeConfig(
        JSON.stringify({ v: 1, pack: "editorial", customPalette: { accent: "#3d67a8", tintStrength: -1 } }),
      ),
    ).toBeNull()

    // CSS injection attempts
    expect(
      parseServerThemeConfig(
        JSON.stringify({ v: 1, pack: "editorial", customPalette: { accent: "url(https://evil.example/x)" } }),
      ),
    ).toBeNull()
    expect(
      parseServerThemeConfig(
        JSON.stringify({ v: 1, pack: "editorial", customPalette: { accent: "#123456; @import url(x)" } }),
      ),
    ).toBeNull()
    expect(
      parseServerThemeConfig(JSON.stringify({ v: 1, pack: "url(javascript:alert(1))" })),
    ).toBeNull()

    // Prototype pollution attempts
    expect(
      parseServerThemeConfig('{"v":1,"pack":"editorial","__proto__":{"polluted":true}}'),
    ).toBeNull()
    expect(
      parseServerThemeConfig('{"v":1,"pack":"editorial","constructor":{"prototype":{"polluted":true}}}'),
    ).toBeNull()
    expect(
      parseServerThemeConfig('{"v":1,"pack":"editorial","surface":{"__proto__":{"polluted":true}}}'),
    ).toBeNull()
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()

    // Non-plain objects and validator error contract
    expect(ServerThemeConfigSchema.safeParse([]).success).toBe(false)
    expect(ServerThemeConfigSchema.safeParse(new Date()).success).toBe(false)
    expect(
      ServerThemeConfigSchema.safeParse({
        v: 1,
        pack: "editorial",
        tokens: { light: { accent: "red" } },
      }).success,
    ).toBe(false)
    expect(() => ServerThemeConfigSchema.parse({ v: 1, pack: "INVALID" })).toThrow()
  })

  it("resolves palette input with customPalette > preset > legacy tokens precedence", () => {
    expect(
      resolveServerThemePaletteInput({
        v: 1,
        pack: "technostalgia",
        mode: "inherit",
        preset: "matcha",
        customPalette: { accent: "#123456", surfaceTint: "#f5f5dc", tintStrength: 60 },
        tokens: { light: { accent: "#ff0000" } },
      }),
    ).toEqual({
      accent: "#123456",
      surfaceTint: "#f5f5dc",
      tintStrength: 60,
    })

    expect(
      resolveServerThemePaletteInput({
        v: 1,
        pack: "technostalgia",
        mode: "inherit",
        preset: "cobalt",
        tokens: { light: { accent: "#ff0000" } },
      }),
    ).toEqual({
      accent: THEME_PALETTE_PRESETS.cobalt.accent,
      surfaceTint: THEME_PALETTE_PRESETS.cobalt.surfaceTint,
      tintStrength: THEME_PALETTE_PRESETS.cobalt.tintStrength,
    })

    expect(
      resolveServerThemePaletteInput(
        {
          v: 1,
          pack: "technostalgia",
          mode: "inherit",
          tokens: {
            light: { accent: "#2f6f4e", surfaceTint: "#faf6ee" },
            dark: { accent: "#6ee7b7" },
          },
        },
        "dark",
      ),
    ).toEqual({
      accent: "#6ee7b7",
    })

    expect(
      resolveServerThemePaletteInput({
        v: 1,
        pack: "technostalgia",
        mode: "inherit",
      }),
    ).toBeNull()
  })
})

describe("derivePaletteTokens OKLCH compiler", () => {
  it("round-trips sRGB hex through OKLCH with high accuracy", () => {
    for (const hex of ["#3d67a8", "#b85a3a", "#4c7a57", "#ffffff", "#000000", "#808080"]) {
      const roundTripped = oklchToHex(hexToOklch(hex))
      expect(roundTripped).toBe(hex)
    }
    expect(contrastRatioHex("#ffffff", "#000000")).toBeCloseTo(21, 5)
    expect(contrastRatioHex("#3d67a8", "#3d67a8")).toBeCloseTo(1, 5)
  })

  it("enforces WCAG AA contrast, dark chroma parity floor, surface separation, neon RGB, and immutable guardrails across all presets and edge colors", () => {
    const testCases: Array<{
      label: string
      accent: string
      surfaceTint?: string
      tintStrength?: number
    }> = [
      ...THEME_PALETTE_PRESET_IDS.map((id) => ({
        label: `preset:${id}`,
        accent: THEME_PALETTE_PRESETS[id].accent,
        surfaceTint: THEME_PALETTE_PRESETS[id].surfaceTint,
        tintStrength: THEME_PALETTE_PRESETS[id].tintStrength,
      })),
      ...EDGE_HEX_COLORS.map((hex) => ({
        label: `edge:${hex}`,
        accent: hex,
      })),
      ...EDGE_HEX_COLORS.map((hex) => ({
        label: `edge-tinted:${hex}`,
        accent: hex,
        surfaceTint: hex,
        tintStrength: 100,
      })),
    ]

    for (const testCase of testCases) {
      for (const mode of ["light", "dark"] as const) {
        const tokens = derivePaletteTokens(
          {
            accent: testCase.accent,
            surfaceTint: testCase.surfaceTint,
            tintStrength: testCase.tintStrength,
          },
          mode,
        )

        const primary = tokens["--primary"]!
        const primaryFg = tokens["--primary-foreground"]!
        const link = tokens["--link"]!
        const bg = tokens["--background"]!
        const sidebar = tokens["--sidebar"]!
        const fg = tokens["--foreground"]!
        const mutedFg = tokens["--muted-foreground"]!
        const neon = tokens["--tn-neon"]!
        const accent = tokens["--accent"]!

        // WCAG AA >= 4.5:1 on primary/ink, link/surfaces, foreground/surfaces, muted-foreground/surfaces
        expect(contrastRatioHex(primary, primaryFg), `${testCase.label} ${mode} primary CR`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(link, bg), `${testCase.label} ${mode} link vs bg CR`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(link, sidebar), `${testCase.label} ${mode} link vs sidebar CR`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(fg, bg), `${testCase.label} ${mode} fg vs bg CR`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(fg, sidebar), `${testCase.label} ${mode} fg vs sidebar CR`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(mutedFg, bg), `${testCase.label} ${mode} mutedFg vs bg CR`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(mutedFg, sidebar), `${testCase.label} ${mode} mutedFg vs sidebar CR`).toBeGreaterThanOrEqual(4.5)

        // Chroma parity floor (Dark C_primary >= 0.075 > CHROMATIC_MIN_CHROMA = 0.045)
        const primaryOklch = hexToOklch(primary)
        if (mode === "dark") {
          expect(primaryOklch.c, `${testCase.label} dark primary chroma`).toBeGreaterThanOrEqual(0.075)
          expect(accent, `${testCase.label} dark accent alpha`).toMatch(/^rgb\(\d{1,3} \d{1,3} \d{1,3} \/ 18%\)$/)
          expect(tokens["--sidebar-accent"]).toBe(accent)
          expect(tokens["--surface-selected"]).toBe(accent)
          expect(tokens["--tn-blue-tint"]).toBe(accent)
        } else {
          expect(primaryOklch.c, `${testCase.label} light primary chroma`).toBeGreaterThanOrEqual(0.055)
        }

        // Surface tint clamping & background/sidebar separation
        // Keep canvas <= 0.018 and sidebar/rail/muted <= 0.036 (safely below CHROMATIC_MIN_CHROMA = 0.045)
        const bgOklch = hexToOklch(bg)
        const sidebarOklch = hexToOklch(sidebar)
        expect(bgOklch.c, `${testCase.label} ${mode} bg chroma`).toBeLessThanOrEqual(0.018)
        expect(sidebarOklch.c, `${testCase.label} ${mode} sidebar chroma`).toBeLessThanOrEqual(0.036)
        if (testCase.label.startsWith("preset:") && testCase.label !== "preset:cobalt") {
          expect(bgOklch.c, `${testCase.label} ${mode} visible preset bg chroma`).toBeGreaterThanOrEqual(0.01)
          expect(sidebarOklch.c, `${testCase.label} ${mode} visible preset sidebar chroma`).toBeGreaterThanOrEqual(0.02)
        }
        const minSeparation = mode === "light" ? 0.02 : 0.03
        expect(
          Math.abs(bgOklch.l - sidebarOklch.l),
          `${testCase.label} ${mode} bg/sidebar L separation`,
        ).toBeGreaterThanOrEqual(minSeparation)

        // Technostalgia surface/frame/plastic & hardware keycap tokens + valid R G B neon triplet
        expect(tokens["--tn-paper"]).toMatch(/^#[0-9a-f]{6}$/)
        expect(tokens["--tn-paper-raised"]).toMatch(/^#[0-9a-f]{6}$/)
        expect(tokens["--popover"]).toMatch(/^#[0-9a-f]{6}$/)
        expect(tokens["--secondary"]).toBe(tokens["--tn-plastic"])
        expect(
          contrastRatioHex(fg, tokens["--popover"]!),
          `${testCase.label} ${mode} fg vs popover CR`,
        ).toBeGreaterThanOrEqual(4.5)
        expect(tokens["--tn-body"]).toMatch(/^#[0-9a-f]{6}$/)
        expect(tokens["--tn-plastic"]).toMatch(/^#[0-9a-f]{6}$/)
        expect(tokens["--app-frame"]).toBe(tokens["--tn-body"])
        expect(tokens["--border"]).toMatch(/^#[0-9a-f]{6}$/)
        expect(tokens["--tn-recessed-background"]).toMatch(/^linear-gradient\(/)
        expect(tokens["--tn-blue"]).toBe(primary)
        expect(tokens["--tn-blue-top"]).toMatch(/^#[0-9a-f]{6}$/)
        expect(tokens["--tn-blue-side"]).toMatch(/^#[0-9a-f]{6}$/)
        const rgbParts = neon.split(" ")
        expect(rgbParts).toHaveLength(3)
        for (const part of rgbParts) {
          const channel = Number(part)
          expect(Number.isInteger(channel)).toBe(true)
          expect(channel).toBeGreaterThanOrEqual(0)
          expect(channel).toBeLessThanOrEqual(255)
        }

        // Immutable tokens must never be emitted
        for (const immutableKey of IMMUTABLE_THEME_TOKENS) {
          expect(tokens[immutableKey]).toBeUndefined()
        }
      }
    }
  })

  it("holds WCAG AA and dark chroma floor across a full 360-degree hue sweep", () => {
    for (let hue = 0; hue < 360; hue += 15) {
      const seed = oklchToHex({ l: 0.62, c: 0.18, h: hue })
      for (const mode of ["light", "dark"] as const) {
        const tokens = derivePaletteTokens({ accent: seed, surfaceTint: seed, tintStrength: 75 }, mode)
        expect(contrastRatioHex(tokens["--primary"]!, tokens["--primary-foreground"]!)).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(tokens["--link"]!, tokens["--background"]!)).toBeGreaterThanOrEqual(4.5)
        if (mode === "dark") {
          expect(hexToOklch(tokens["--primary"]!).c).toBeGreaterThanOrEqual(0.075)
        }
      }
    }
  })
})
