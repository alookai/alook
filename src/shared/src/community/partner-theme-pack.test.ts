import { describe, expect, it } from "vitest"
import {
  ALLOWED_PARTNER_THEME_TOKEN_KEYS,
  MAX_PARTNER_THEME_CONFIG_JSON_BYTES,
  MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES,
  PARTNER_THEME_PACK_STATUSES,
  PartnerThemeCatalogEntrySchema,
  PartnerThemePackConfigV1Schema,
  PartnerThemePackStatusSchema,
  checkPartnerThemeContrast,
  parsePartnerThemeEligibleServerIds,
  parsePartnerThemePackConfig,
  type PartnerThemePackConfigV1,
} from "./partner-theme-pack"
import {
  BUILTIN_SERVER_THEME_PACK_IDS,
  IMMUTABLE_THEME_TOKENS,
  KNOWN_SERVER_THEME_PACK_IDS,
} from "./server-theme"

function buildValidConfig(
  overrides: Partial<PartnerThemePackConfigV1> = {},
): PartnerThemePackConfigV1 {
  return {
    schemaVersion: 1,
    tokens: {
      light: {
        "--background": "#f4f3ef",
        "--foreground": "#0b0f2a",
        "--primary": "#2d2de6",
        "--primary-foreground": "#ffffff",
        "--muted-foreground": "#505570",
        "--link": "#2626cc",
        "--sidebar": "#eae8e2",
        "--border": "rgba(11, 15, 42, 0.12)",
        "--radius": "0.625rem",
        "--shell-edge-width": "1px",
        "--surface-recessed-shadow": "none",
        "--e1": "0 1px 3px rgba(11, 15, 42, 0.08)",
        "--e2": "0 12px 24px -8px rgba(11, 15, 42, 0.14)",
        "--forum-tag-text-l": "0.4",
      },
      dark: {
        "--background": "#090b12",
        "--foreground": "#f4f5fb",
        "--primary": "#6372ff",
        "--primary-foreground": "#080a14",
        "--muted-foreground": "#9aa0be",
        "--link": "#7b8cff",
        "--sidebar": "#101322",
        "--border": "rgba(244, 245, 251, 0.12)",
        "--accent": "rgb(99 114 255 / 18%)",
        "--diagram-line": "oklch(0.72 0.18 265)",
      },
    },
    swatch: {
      light: {
        background: "#f4f3ef",
        sidebar: "#eae8e2",
        primary: "#2d2de6",
        accent: "#e4e3f6",
        foreground: "#0b0f2a",
      },
      dark: {
        background: "#090b12",
        sidebar: "#101322",
        primary: "#6372ff",
        accent: "#1c2240",
        foreground: "#f4f5fb",
      },
    },
    decoration: {
      sidebar: { type: "none" },
      conversation: {
        type: "diagonal-spectrum",
        angleDeg: -32,
        stopsLight: ["#0000ff", "#7c01fc", "#fa07ff"],
        stopsDark: ["#0000ff", "#7c01fc", "#24fffc"],
        opacityLight: 0.12,
        opacityDark: 0.18,
        bandWidthPx: 64,
        anchor: "bottom-right",
      },
      invite: {
        type: "r2-image",
        assetKeyLight: "partner-berlin/0123456789abcdef.webp",
        assetKeyDark: "partner-berlin/fedcba9876543210.avif",
        anchor: "top-right",
        maxWidthPx: 220,
        opacityLight: 0.14,
        opacityDark: 0.2,
      },
    },
    ...overrides,
  }
}

describe("partner theme pack schema and safe decorative template contract", () => {
  it("preserves KNOWN_SERVER_THEME_PACK_IDS intact and aliases BUILTIN_SERVER_THEME_PACK_IDS", () => {
    expect(BUILTIN_SERVER_THEME_PACK_IDS).toBe(KNOWN_SERVER_THEME_PACK_IDS)
    expect(KNOWN_SERVER_THEME_PACK_IDS).toContain("technostalgia")
    expect(KNOWN_SERVER_THEME_PACK_IDS).toContain("ai-agents-berlin")
    expect(KNOWN_SERVER_THEME_PACK_IDS).toContain("sf-build-night")
  })

  it("never includes any IMMUTABLE_THEME_TOKENS in ALLOWED_PARTNER_THEME_TOKEN_KEYS", () => {
    const allowed = new Set<string>(ALLOWED_PARTNER_THEME_TOKEN_KEYS)
    for (const immutable of IMMUTABLE_THEME_TOKENS) {
      expect(allowed.has(immutable), `${immutable} must be excluded`).toBe(false)
    }
  })

  it("parses valid configs including none, diagonal-spectrum, and raster r2-image (webp/png/avif)", () => {
    for (const ext of ["webp", "png", "avif"] as const) {
      const config = buildValidConfig({
        decoration: {
          sidebar: { type: "none" },
          conversation: {
            type: "diagonal-spectrum",
            angleDeg: 180,
            stopsLight: ["#112233", "#445566"],
            stopsDark: ["#abcdef", "#123456", "#654321", "#fedcba", "#00ffaa", "#ff00aa"],
            opacityLight: 0,
            opacityDark: 0.35,
          },
          invite: {
            type: "r2-image",
            assetKeyLight: `partner_01/0123456789abcdef.${ext}`,
            assetKeyDark: `partner-02/abcdef0123456789.${ext}`,
            anchor: "bottom-left",
            maxWidthPx: 280,
            opacityLight: 0,
            opacityDark: 0.35,
          },
        },
      })
      const raw = JSON.stringify(config)
      const parsed = parsePartnerThemePackConfig(raw)
      expect(parsed).toEqual({ success: true, data: config })
    }

    const withoutDecoration = buildValidConfig()
    delete withoutDecoration.decoration
    expect(parsePartnerThemePackConfig(JSON.stringify(withoutDecoration))).toEqual({
      success: true,
      data: withoutDecoration,
    })
  })

  it("enforces MAX_PARTNER_THEME_CONFIG_JSON_BYTES (8192 UTF-8 bytes) strictly", () => {
    const base = JSON.stringify(buildValidConfig())
    const exactFit = `${base}${" ".repeat(MAX_PARTNER_THEME_CONFIG_JSON_BYTES - base.length)}`
    expect(new TextEncoder().encode(exactFit).length).toBe(MAX_PARTNER_THEME_CONFIG_JSON_BYTES)
    expect(parsePartnerThemePackConfig(exactFit).success).toBe(true)

    const overByOneAscii = `${exactFit} `
    expect(new TextEncoder().encode(overByOneAscii).length).toBe(
      MAX_PARTNER_THEME_CONFIG_JSON_BYTES + 1,
    )
    expect(parsePartnerThemePackConfig(overByOneAscii).success).toBe(false)

    // Multibyte UTF-8 characters pushing byte length past 8192 while JS string length stays <= 8192
    const multibytePad = "😀".repeat(2100)
    const multibyteJson = JSON.stringify({ ...buildValidConfig(), extra: multibytePad })
    expect(multibyteJson.length).toBeLessThan(MAX_PARTNER_THEME_CONFIG_JSON_BYTES)
    expect(new TextEncoder().encode(multibyteJson).length).toBeGreaterThan(
      MAX_PARTNER_THEME_CONFIG_JSON_BYTES,
    )
    expect(parsePartnerThemePackConfig(multibyteJson).success).toBe(false)
    expect(parsePartnerThemePackConfig("").success).toBe(false)
    expect(parsePartnerThemePackConfig("{").success).toBe(false)
    expect(parsePartnerThemePackConfig("{not-json").success).toBe(false)
    expect(parsePartnerThemePackConfig("[]").success).toBe(false)
  })

  it("rejects every single one of the 9 IMMUTABLE_THEME_TOKENS in light and dark maps", () => {
    expect(IMMUTABLE_THEME_TOKENS).toHaveLength(9)
    for (const token of IMMUTABLE_THEME_TOKENS) {
      const lightBad = buildValidConfig()
      ;(lightBad.tokens.light as Record<string, string>)[token] = "#ff0000"
      expect(
        PartnerThemePackConfigV1Schema.safeParse(lightBad).success,
        `light map must reject ${token}`,
      ).toBe(false)

      const darkBad = buildValidConfig()
      ;(darkBad.tokens.dark as Record<string, string>)[token] = "#00ff00"
      expect(
        PartnerThemePackConfigV1Schema.safeParse(darkBad).success,
        `dark map must reject ${token}`,
      ).toBe(false)
    }
  })

  it("rejects CSS injection payloads and invalid token values", () => {
    const injections = [
      "url(https://evil.example/a.png)",
      "URL('https://evil.example/a.png')",
      "expression(alert(1))",
      "var(--background)",
      "#ffffff; background: red",
      "#ffffff} body { display: none",
      "@import url(x)",
      "#ffffff\\003b",
      "<script>alert(1)</script>",
      "javascript:alert(1)",
      "data:image/svg+xml,<svg/>",
      "/* comment */ #ffffff",
      '"#ffffff"',
      "'#ffffff'",
      "#fff",
      "red",
      "0 1px 2px #000, 0 2px 4px #111",
      "",
      "   ",
      "#ffffff\n",
      `rgba(${"1".repeat(130)})`,
    ]

    for (const payload of injections) {
      const cfg = buildValidConfig()
      cfg.tokens.light["--background"] = payload
      expect(
        PartnerThemePackConfigV1Schema.safeParse(cfg).success,
        `must reject token payload: ${payload}`,
      ).toBe(false)
    }

    // Empty token maps must be rejected
    const emptyLight = buildValidConfig()
    emptyLight.tokens.light = {}
    expect(PartnerThemePackConfigV1Schema.safeParse(emptyLight).success).toBe(false)

    // Invalid rgba channel out of bounds or invalid oklch
    const badRgba = buildValidConfig()
    badRgba.tokens.light["--border"] = "rgba(999, 0, 0, 0.5)"
    expect(PartnerThemePackConfigV1Schema.safeParse(badRgba).success).toBe(false)

    const badAlpha = buildValidConfig()
    badAlpha.tokens.light["--border"] = "rgba(10, 20, 30, 1.5)"
    expect(PartnerThemePackConfigV1Schema.safeParse(badAlpha).success).toBe(false)

    const badPercentAlpha = buildValidConfig()
    badPercentAlpha.tokens.light["--border"] = "rgb(10 20 30 / 150%)"
    expect(PartnerThemePackConfigV1Schema.safeParse(badPercentAlpha).success).toBe(false)

    const badOklch = buildValidConfig()
    badOklch.tokens.dark["--diagram-line"] = "oklch(0.7 0.9 265 / 50%)"
    expect(PartnerThemePackConfigV1Schema.safeParse(badOklch).success).toBe(false)
  })

  it("rejects .svg, external URLs, data:, javascript:, traversal, and HTML in r2-image", () => {
    const invalidAssetKeys = [
      "partner-a/0123456789abcdef.svg",
      "partner-a/0123456789abcdef.svgz",
      "https://evil.example/0123456789abcdef.webp",
      "http://evil.example/0123456789abcdef.png",
      "data:image/png;base64,iVBORw0KGgo=",
      "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
      "javascript:alert(1)",
      "../secret/0123456789abcdef.webp",
      "partner-a/../0123456789abcdef.webp",
      "partner-a/sub/0123456789abcdef.webp",
      "PARTNER/0123456789abcdef.webp",
      "-partner/0123456789abcdef.webp",
      "partner-a/0123456789abcde.webp",
      "partner-a/0123456789abcdef0.webp",
      "partner-a/0123456789ABCDEF.webp",
      "partner-a/0123456789abcdef.jpg",
      "<svg onload=alert(1)></svg>",
      "<img src=x onerror=alert(1)>",
    ]

    for (const badKey of invalidAssetKeys) {
      const badLight = buildValidConfig({
        decoration: {
          invite: {
            type: "r2-image",
            assetKeyLight: badKey,
            assetKeyDark: "partner-a/0123456789abcdef.webp",
            anchor: "top-right",
            maxWidthPx: 180,
            opacityLight: 0.1,
            opacityDark: 0.15,
          },
        },
      })
      expect(
        PartnerThemePackConfigV1Schema.safeParse(badLight).success,
        `must reject assetKeyLight: ${badKey}`,
      ).toBe(false)

      const badDark = buildValidConfig({
        decoration: {
          invite: {
            type: "r2-image",
            assetKeyLight: "partner-a/0123456789abcdef.png",
            assetKeyDark: badKey,
            anchor: "bottom-right",
            maxWidthPx: 180,
            opacityLight: 0.1,
            opacityDark: 0.15,
          },
        },
      })
      expect(
        PartnerThemePackConfigV1Schema.safeParse(badDark).success,
        `must reject assetKeyDark: ${badKey}`,
      ).toBe(false)
    }
  })

  it("enforces bounds on diagonal-spectrum and r2-image decoration parameters", () => {
    const badDecorations: unknown[] = [
      // diagonal-spectrum angle out of range
      {
        type: "diagonal-spectrum",
        angleDeg: -181,
        stopsLight: ["#000000", "#ffffff"],
        stopsDark: ["#000000", "#ffffff"],
        opacityLight: 0.1,
        opacityDark: 0.1,
      },
      {
        type: "diagonal-spectrum",
        angleDeg: 181,
        stopsLight: ["#000000", "#ffffff"],
        stopsDark: ["#000000", "#ffffff"],
        opacityLight: 0.1,
        opacityDark: 0.1,
      },
      // too few / too many stops
      {
        type: "diagonal-spectrum",
        angleDeg: 45,
        stopsLight: ["#000000"],
        stopsDark: ["#000000", "#ffffff"],
        opacityLight: 0.1,
        opacityDark: 0.1,
      },
      {
        type: "diagonal-spectrum",
        angleDeg: 45,
        stopsLight: ["#111111", "#222222"],
        stopsDark: ["#111111", "#222222", "#333333", "#444444", "#555555", "#666666", "#777777"],
        opacityLight: 0.1,
        opacityDark: 0.1,
      },
      // opacity out of bounds
      {
        type: "diagonal-spectrum",
        angleDeg: 45,
        stopsLight: ["#000000", "#ffffff"],
        stopsDark: ["#000000", "#ffffff"],
        opacityLight: 0.36,
        opacityDark: 0.1,
      },
      {
        type: "diagonal-spectrum",
        angleDeg: 45,
        stopsLight: ["#000000", "#ffffff"],
        stopsDark: ["#000000", "#ffffff"],
        opacityLight: -0.01,
        opacityDark: 0.1,
      },
      // bandWidthPx out of bounds
      {
        type: "diagonal-spectrum",
        angleDeg: 45,
        stopsLight: ["#000000", "#ffffff"],
        stopsDark: ["#000000", "#ffffff"],
        opacityLight: 0.1,
        opacityDark: 0.1,
        bandWidthPx: 23,
      },
      {
        type: "diagonal-spectrum",
        angleDeg: 45,
        stopsLight: ["#000000", "#ffffff"],
        stopsDark: ["#000000", "#ffffff"],
        opacityLight: 0.1,
        opacityDark: 0.1,
        bandWidthPx: 141,
      },
      // invalid anchor
      {
        type: "diagonal-spectrum",
        angleDeg: 45,
        stopsLight: ["#000000", "#ffffff"],
        stopsDark: ["#000000", "#ffffff"],
        opacityLight: 0.1,
        opacityDark: 0.1,
        anchor: "top-left",
      },
      // r2-image maxWidthPx & opacity bounds
      {
        type: "r2-image",
        assetKeyLight: "pack/0123456789abcdef.webp",
        assetKeyDark: "pack/0123456789abcdef.webp",
        anchor: "top-right",
        maxWidthPx: 63,
        opacityLight: 0.1,
        opacityDark: 0.1,
      },
      {
        type: "r2-image",
        assetKeyLight: "pack/0123456789abcdef.webp",
        assetKeyDark: "pack/0123456789abcdef.webp",
        anchor: "top-right",
        maxWidthPx: 281,
        opacityLight: 0.1,
        opacityDark: 0.1,
      },
      {
        type: "r2-image",
        assetKeyLight: "pack/0123456789abcdef.webp",
        assetKeyDark: "pack/0123456789abcdef.webp",
        anchor: "top-right",
        maxWidthPx: 120,
        opacityLight: 0.4,
        opacityDark: 0.1,
      },
      // unsupported template type
      {
        type: "raw-svg",
        markup: "<svg/>",
      },
    ]

    for (const bad of badDecorations) {
      const cfg = {
        ...buildValidConfig(),
        decoration: { conversation: bad },
      }
      expect(PartnerThemePackConfigV1Schema.safeParse(cfg).success).toBe(false)
    }
  })

  it("rejects unknown keys via z.strictObject and blocks prototype pollution keys", () => {
    const unknownRoot = { ...buildValidConfig(), extraField: true }
    expect(PartnerThemePackConfigV1Schema.safeParse(unknownRoot).success).toBe(false)

    const unknownTokenKey = buildValidConfig()
    ;(unknownTokenKey.tokens.light as Record<string, string>)["--custom-evil"] = "#123456"
    expect(PartnerThemePackConfigV1Schema.safeParse(unknownTokenKey).success).toBe(false)

    const unknownSwatch = {
      ...buildValidConfig(),
      swatch: {
        ...buildValidConfig().swatch,
        light: { ...buildValidConfig().swatch.light, extra: "#000000" },
      },
    }
    expect(PartnerThemePackConfigV1Schema.safeParse(unknownSwatch).success).toBe(false)

    const unknownDecorationSlot = {
      ...buildValidConfig(),
      decoration: { footer: { type: "none" } },
    }
    expect(PartnerThemePackConfigV1Schema.safeParse(unknownDecorationSlot).success).toBe(false)

    const unknownNoneField = {
      ...buildValidConfig(),
      decoration: { sidebar: { type: "none", extra: 1 } },
    }
    expect(PartnerThemePackConfigV1Schema.safeParse(unknownNoneField).success).toBe(false)

    // Prototype pollution JSON keys (root and nested)
    const protoPayload = `{"__proto__":{"polluted":true},${JSON.stringify(buildValidConfig()).slice(1)}`
    expect(parsePartnerThemePackConfig(protoPayload).success).toBe(false)
    const nestedConstructor = buildValidConfig()
    const nestedJson = JSON.stringify(nestedConstructor).replace(
      '"--background":',
      '"constructor":{"polluted":true},"--background":',
    )
    expect(parsePartnerThemePackConfig(nestedJson).success).toBe(false)
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
  })

  it("validates PartnerThemePackStatusSchema, PartnerThemeCatalogEntrySchema, and eligible server ids", () => {
    expect(PARTNER_THEME_PACK_STATUSES).toEqual(["draft", "active", "archived"])
    for (const status of PARTNER_THEME_PACK_STATUSES) {
      expect(PartnerThemePackStatusSchema.safeParse(status).success).toBe(true)
    }
    expect(PartnerThemePackStatusSchema.safeParse("retired").success).toBe(false)

    const entry = {
      id: "partner-berlin-2026",
      label: "Berlin Partner",
      description: "Official Berlin partner theme",
      status: "active" as const,
      sortOrder: 50,
      schemaVersion: 1 as const,
      config: buildValidConfig(),
      version: 2,
      updatedAt: "2026-12-30T00:00:00.000Z",
    }
    expect(PartnerThemeCatalogEntrySchema.safeParse(entry).success).toBe(true)
    expect(PartnerThemeCatalogEntrySchema.safeParse({ ...entry, extra: true }).success).toBe(false)
    expect(PartnerThemeCatalogEntrySchema.safeParse({ ...entry, id: "BAD_ID" }).success).toBe(false)

    expect(parsePartnerThemeEligibleServerIds(null)).toEqual({ success: true, data: null })
    expect(parsePartnerThemeEligibleServerIds('["srv_1","srv_2"]')).toEqual({
      success: true,
      data: ["srv_1", "srv_2"],
    })
    expect(parsePartnerThemeEligibleServerIds('["srv_1","srv_1"]')).toEqual({
      success: false,
      error: expect.any(String),
    })
    expect(parsePartnerThemeEligibleServerIds("not-json").success).toBe(false)
    expect(parsePartnerThemeEligibleServerIds('""').success).toBe(false)
    expect(
      parsePartnerThemeEligibleServerIds(
        JSON.stringify(Array.from({ length: 65 }, (_, i) => `srv_${i}`)),
      ).success,
    ).toBe(false)

    const hugeEligible = JSON.stringify([`srv_${"a".repeat(MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES)}`])
    expect(parsePartnerThemeEligibleServerIds(hugeEligible).success).toBe(false)
  })

  it("checks WCAG AA contrast pairs cleanly across light and dark token maps", () => {
    const valid = buildValidConfig()
    expect(checkPartnerThemeContrast(valid)).toEqual({ ok: true, issues: [] })

    const lowContrast = buildValidConfig()
    lowContrast.tokens.light["--foreground"] = "#e8e7e3"
    lowContrast.tokens.dark["--primary-foreground"] = "#5560e0"
    const result = checkPartnerThemeContrast(lowContrast)
    expect(result.ok).toBe(false)
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          mode: "light",
          foregroundToken: "--foreground",
          backgroundToken: "--background",
        }),
        expect.objectContaining({
          mode: "dark",
          foregroundToken: "--primary-foreground",
          backgroundToken: "--primary",
        }),
      ]),
    )
  })
})
