import { describe, expect, it } from "vitest"
import {
  ALLOWED_PARTNER_THEME_TOKEN_KEYS,
  MAX_PARTNER_THEME_CONFIG_JSON_BYTES,
  MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES,
  PARTNER_THEME_PACK_STATUSES,
  canListPartnerThemePackInCatalog,
  canRenderServerThemePack,
  canSelectServerThemePack,
  checkPartnerThemeContrast,
  classifyThemePackKind,
  filterSelectablePartnerThemePacks,
  isPartnerThemePackStatus,
  parsePartnerThemeCatalogEntry,
  parsePartnerThemeEligibleServerIds,
  parsePartnerThemePackConfig,
  stripImmutableThemeTokens,
  validatePartnerThemePackConfig,
  verifyRasterAssetMagicBytes,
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
  it("preserves KNOWN_SERVER_THEME_PACK_IDS built-ins and aliases BUILTIN_SERVER_THEME_PACK_IDS", () => {
    expect(BUILTIN_SERVER_THEME_PACK_IDS).toBe(KNOWN_SERVER_THEME_PACK_IDS)
    expect(KNOWN_SERVER_THEME_PACK_IDS).toContain("technostalgia")
    expect(KNOWN_SERVER_THEME_PACK_IDS).toContain("studio")
    expect(KNOWN_SERVER_THEME_PACK_IDS).toContain("festive-lights")
    expect(KNOWN_SERVER_THEME_PACK_IDS).not.toContain("ai-builders")
    expect(KNOWN_SERVER_THEME_PACK_IDS).not.toContain("ai-agents-berlin")
    expect(KNOWN_SERVER_THEME_PACK_IDS).not.toContain("sf-build-night")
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

    const { decoration: _omitted, ...withoutDecoration } = buildValidConfig()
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
        validatePartnerThemePackConfig(lightBad).success,
        `light map must reject ${token}`,
      ).toBe(false)

      const darkBad = buildValidConfig()
      ;(darkBad.tokens.dark as Record<string, string>)[token] = "#00ff00"
      expect(
        validatePartnerThemePackConfig(darkBad).success,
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
        validatePartnerThemePackConfig(cfg).success,
        `must reject token payload: ${payload}`,
      ).toBe(false)
    }

    // Empty token maps must be rejected
    const baseCfg = buildValidConfig()
    const emptyLight = { ...baseCfg, tokens: { ...baseCfg.tokens, light: {} } }
    expect(validatePartnerThemePackConfig(emptyLight).success).toBe(false)

    // Invalid rgba channel out of bounds or invalid oklch
    const badRgba = buildValidConfig()
    badRgba.tokens.light["--border"] = "rgba(999, 0, 0, 0.5)"
    expect(validatePartnerThemePackConfig(badRgba).success).toBe(false)

    const badAlpha = buildValidConfig()
    badAlpha.tokens.light["--border"] = "rgba(10, 20, 30, 1.5)"
    expect(validatePartnerThemePackConfig(badAlpha).success).toBe(false)

    const badPercentAlpha = buildValidConfig()
    badPercentAlpha.tokens.light["--border"] = "rgb(10 20 30 / 150%)"
    expect(validatePartnerThemePackConfig(badPercentAlpha).success).toBe(false)

    const badOklch = buildValidConfig()
    badOklch.tokens.dark["--diagram-line"] = "oklch(0.7 0.9 265 / 50%)"
    expect(validatePartnerThemePackConfig(badOklch).success).toBe(false)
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
        validatePartnerThemePackConfig(badLight).success,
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
        validatePartnerThemePackConfig(badDark).success,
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
        maxWidthPx: 721,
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
      // unpaired or invalid ambientAssetKey and ambientOpacity out of bounds
      {
        type: "r2-image",
        assetKeyLight: "pack/0123456789abcdef.webp",
        assetKeyDark: "pack/0123456789abcdef.webp",
        ambientAssetKeyLight: "pack/0123456789abcdef.webp",
        anchor: "bottom-right",
        maxWidthPx: 220,
        opacityLight: 0.2,
        opacityDark: 0.2,
      },
      {
        type: "r2-image",
        assetKeyLight: "pack/0123456789abcdef.webp",
        assetKeyDark: "pack/0123456789abcdef.webp",
        ambientAssetKeyLight: "pack/0123456789abcdef.svg",
        ambientAssetKeyDark: "pack/0123456789abcdef.webp",
        anchor: "bottom-right",
        maxWidthPx: 220,
        opacityLight: 0.2,
        opacityDark: 0.2,
      },
      {
        type: "r2-image",
        assetKeyLight: "pack/0123456789abcdef.webp",
        assetKeyDark: "pack/0123456789abcdef.webp",
        ambientAssetKeyLight: "pack/0123456789abcdef.webp",
        ambientAssetKeyDark: "pack/0123456789abcdef.webp",
        ambientOpacityLight: 0.36,
        anchor: "bottom-right",
        maxWidthPx: 220,
        opacityLight: 0.2,
        opacityDark: 0.2,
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
      expect(validatePartnerThemePackConfig(cfg).success).toBe(false)
    }
  })

  it("rejects unknown keys strictly and blocks prototype pollution keys", () => {
    const unknownRoot = { ...buildValidConfig(), extraField: true }
    expect(validatePartnerThemePackConfig(unknownRoot).success).toBe(false)

    const unknownTokenKey = buildValidConfig()
    ;(unknownTokenKey.tokens.light as Record<string, string>)["--custom-evil"] = "#123456"
    expect(validatePartnerThemePackConfig(unknownTokenKey).success).toBe(false)

    const unknownSwatch = {
      ...buildValidConfig(),
      swatch: {
        ...buildValidConfig().swatch,
        light: { ...buildValidConfig().swatch.light, extra: "#000000" },
      },
    }
    expect(validatePartnerThemePackConfig(unknownSwatch).success).toBe(false)

    const unknownDecorationSlot = {
      ...buildValidConfig(),
      decoration: { footer: { type: "none" } },
    }
    expect(validatePartnerThemePackConfig(unknownDecorationSlot).success).toBe(false)

    const unknownNoneField = {
      ...buildValidConfig(),
      decoration: { sidebar: { type: "none", extra: 1 } },
    }
    expect(validatePartnerThemePackConfig(unknownNoneField).success).toBe(false)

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

  it("validates status, catalog entries, and eligible server ids with structured issues", () => {
    expect(PARTNER_THEME_PACK_STATUSES).toEqual(["draft", "active", "archived"])
    for (const status of PARTNER_THEME_PACK_STATUSES) {
      expect(isPartnerThemePackStatus(status)).toBe(true)
    }
    expect(isPartnerThemePackStatus("retired")).toBe(false)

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
    expect(parsePartnerThemeCatalogEntry(entry).success).toBe(true)
    expect(parsePartnerThemeCatalogEntry({ ...entry, extra: true }).success).toBe(false)
    const badEntry = parsePartnerThemeCatalogEntry({ ...entry, id: "BAD_ID" })
    expect(badEntry.success).toBe(false)
    if (!badEntry.success) {
      expect(badEntry.issues[0]?.path).toBe("id")
      expect(badEntry.issues[0]?.code).toBe("invalid_pack_id")
    }

    expect(parsePartnerThemeEligibleServerIds(null)).toEqual({ success: true, data: null })
    expect(parsePartnerThemeEligibleServerIds('["srv_1","srv_2"]')).toEqual({
      success: true,
      data: ["srv_1", "srv_2"],
    })
    expect(parsePartnerThemeEligibleServerIds('["srv_1","srv_1"]')).toEqual({
      success: false,
      error: expect.any(String),
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "duplicate_server_id" }),
      ]),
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

  it("checks WCAG AA contrast pairs cleanly across hex and oklch tokens", () => {
    const valid = buildValidConfig()
    expect(checkPartnerThemeContrast(valid)).toEqual({ ok: true, issues: [] })

    const lowContrast = buildValidConfig()
    lowContrast.tokens.light["--foreground"] = "#e8e7e3"
    lowContrast.tokens.dark["--primary-foreground"] = "oklch(0.6 0.14 265)"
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

  it("validates conversationTopStrip, ambient raster layers, and fill anchor cleanly", () => {
    const cfg = buildValidConfig({
      decoration: {
        conversationTopStrip: {
          type: "r2-image",
          assetKeyLight: "pack/0123456789abcdef.webp",
          assetKeyDark: "pack/fedcba9876543210.webp",
          heightPx: 32,
          opacityLight: 0.35,
          opacityDark: 0.35,
        },
        conversation: {
          type: "r2-image",
          assetKeyLight: "pack/1111111111111111.webp",
          assetKeyDark: "pack/2222222222222222.webp",
          ambientAssetKeyLight: "pack/3333333333333333.webp",
          ambientAssetKeyDark: "pack/4444444444444444.webp",
          ambientOpacityLight: 0.25,
          ambientOpacityDark: 0.3,
          anchor: "fill",
          fit: "cover",
          maxWidthPx: 680,
          opacityLight: 0.35,
          opacityDark: 0.35,
        },
      },
    })
    expect(parsePartnerThemePackConfig(JSON.stringify(cfg))).toEqual({
      success: true,
      data: cfg,
    })

    const badStrip = buildValidConfig({
      decoration: {
        conversationTopStrip: {
          type: "r2-image",
          assetKeyLight: "pack/0123456789abcdef.webp",
          assetKeyDark: "pack/fedcba9876543210.webp",
          heightPx: 96,
          opacityLight: 0.2,
          opacityDark: 0.2,
        },
      },
    })
    expect(validatePartnerThemePackConfig(badStrip).success).toBe(false)

    const noneStrip = buildValidConfig({
      decoration: { conversationTopStrip: { type: "none" } },
    })
    expect(validatePartnerThemePackConfig(noneStrip).success).toBe(true)

    const badNoneStrip = {
      ...buildValidConfig(),
      decoration: { conversationTopStrip: { type: "none", extra: 1 } },
    }
    expect(validatePartnerThemePackConfig(badNoneStrip).success).toBe(false)
  })

  it("reports structured validation issues for malformed nested containers and field bounds", () => {
    const base = buildValidConfig()
    const malformedConfigs: Array<{ payload: unknown; expectedPath: string }> = [
      { payload: { ...base, tokens: null }, expectedPath: "tokens" },
      { payload: { ...base, tokens: { light: null, dark: base.tokens.dark } }, expectedPath: "tokens.light" },
      { payload: { ...base, swatch: null }, expectedPath: "swatch" },
      { payload: { ...base, swatch: { light: null, dark: base.swatch.dark } }, expectedPath: "swatch.light" },
      {
        payload: {
          ...base,
          swatch: { light: { ...base.swatch.light, primary: "not-hex" }, dark: base.swatch.dark },
        },
        expectedPath: "swatch.light.primary",
      },
      { payload: { ...base, decoration: "invalid" }, expectedPath: "decoration" },
      {
        payload: { ...base, decoration: { conversationTopStrip: null } },
        expectedPath: "decoration.conversationTopStrip",
      },
      {
        payload: {
          ...base,
          decoration: { conversationTopStrip: { type: "diagonal-spectrum" } },
        },
        expectedPath: "decoration.conversationTopStrip.type",
      },
      { payload: { ...base, decoration: { conversation: null } }, expectedPath: "decoration.conversation" },
      {
        payload: {
          ...base,
          decoration: {
            conversation: {
              type: "diagonal-spectrum",
              angleDeg: 45,
              stopsLight: ["#000000", "not-hex"],
              stopsDark: ["#000000", "#ffffff"],
              opacityLight: 0.1,
              opacityDark: 0.5,
            },
          },
        },
        expectedPath: "decoration.conversation.stopsLight[1]",
      },
      {
        payload: {
          ...base,
          decoration: {
            conversation: {
              type: "r2-image",
              assetKeyLight: "pack/0123456789abcdef.webp",
              assetKeyDark: "pack/fedcba9876543210.webp",
              ambientAssetKeyLight: "pack/1111111111111111.webp",
              ambientAssetKeyDark: "pack/2222222222222222.svg",
              ambientOpacityDark: 0.5,
              anchor: "center",
              fit: "stretch",
              maxWidthPx: 220,
              opacityLight: 0.2,
              opacityDark: 0.5,
            },
          },
        },
        expectedPath: "decoration.conversation.ambientAssetKeyDark",
      },
    ]

    for (const { payload, expectedPath } of malformedConfigs) {
      const res = validatePartnerThemePackConfig(payload)
      expect(res.success, `expected failure for ${expectedPath}`).toBe(false)
      if (!res.success) {
        expect(res.issues.some((issue) => issue.path === expectedPath)).toBe(true)
      }
    }

    // Catalog entry non-object, forbidden key, and metadata field validation
    expect(parsePartnerThemeCatalogEntry(null).success).toBe(false)
    expect(parsePartnerThemeCatalogEntry(JSON.parse('{"__proto__":{"polluted":true}}')).success).toBe(false)
    const badMeta = parsePartnerThemeCatalogEntry({
      id: "partner-berlin",
      label: "   ",
      description: "x".repeat(201),
      status: "active",
      sortOrder: 10001,
      schemaVersion: 1,
      config: base,
      version: 0,
      updatedAt: "",
    })
    expect(badMeta.success).toBe(false)
    if (!badMeta.success) {
      const paths = badMeta.issues.map((issue) => issue.path)
      expect(paths).toEqual(
        expect.arrayContaining(["label", "description", "sortOrder", "version", "updatedAt"]),
      )
    }

    // Eligible server ID item validation
    expect(parsePartnerThemeEligibleServerIds('[""]').success).toBe(false)
    expect(parsePartnerThemeEligibleServerIds("[123]").success).toBe(false)

    // Contrast check skips translucent/non-solid tokens gracefully without crashing
    const translucentCfg = buildValidConfig()
    translucentCfg.tokens.light["--link"] = "rgba(10, 20, 30, 0.8)"
    translucentCfg.tokens.dark["--link"] = "oklch(0.7 0.1 250 / 80%)"
    expect(checkPartnerThemeContrast(translucentCfg)).toEqual({ ok: true, issues: [] })
  })

  it("verifies raster magic bytes and rejects SVG/HTML polyglots", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
    const avif = new Uint8Array([0, 0, 0, 0x10, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])
    const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")
    expect(verifyRasterAssetMagicBytes("png", png)).toBe(true)
    expect(verifyRasterAssetMagicBytes("webp", webp)).toBe(true)
    expect(verifyRasterAssetMagicBytes("avif", avif)).toBe(true)
    expect(verifyRasterAssetMagicBytes("webp", svg)).toBe(false)
    expect(verifyRasterAssetMagicBytes("png", svg)).toBe(false)
    expect(verifyRasterAssetMagicBytes("avif", svg)).toBe(false)
    expect(verifyRasterAssetMagicBytes("webp", new Uint8Array(4))).toBe(false)
  })

  it("enforces single-source-of-truth eligibility rules across base, seasonal, and dynamic packs", () => {
    expect(classifyThemePackKind("technostalgia")).toBe("base")
    expect(classifyThemePackKind("forest")).toBe("base")
    expect(classifyThemePackKind("festive-lights")).toBe("seasonal")
    expect(classifyThemePackKind("partner-tokyo")).toBe("dynamic")

    expect(
      canListPartnerThemePackInCatalog(
        { id: "p-active", status: "active", eligibleServerIds: null },
        {},
      ),
    ).toBe(true)
    expect(
      canListPartnerThemePackInCatalog(
        { id: "p-archived", status: "archived", eligibleServerIds: null },
        {},
      ),
    ).toBe(false)
    expect(
      canListPartnerThemePackInCatalog(
        { id: "p-archived", status: "archived", eligibleServerIds: null },
        { serverId: "srv_1", activePackId: "p-archived" },
      ),
    ).toBe(true)
    expect(
      canListPartnerThemePackInCatalog(
        { id: "p-scoped", status: "active", eligibleServerIds: ["srv_vip"] },
        { serverId: "srv_other" },
      ),
    ).toBe(false)
    expect(
      canListPartnerThemePackInCatalog(
        { id: "p-scoped", status: "active", eligibleServerIds: ["srv_vip"] },
        { serverId: "srv_vip" },
      ),
    ).toBe(true)

    expect(
      canSelectServerThemePack({ packId: null, serverId: "srv_1", currentServerPackId: null }),
    ).toEqual({ allowed: true, reason: "default" })
    expect(
      canSelectServerThemePack({ packId: "default", serverId: "srv_1", currentServerPackId: null }),
    ).toEqual({ allowed: true, reason: "default" })
    expect(
      canSelectServerThemePack({ packId: "BAD SLUG!", serverId: "srv_1", currentServerPackId: null }),
    ).toMatchObject({ allowed: false, code: "invalid_pack_id" })
    expect(
      canSelectServerThemePack({ packId: "forest", serverId: "srv_1", currentServerPackId: null }),
    ).toEqual({ allowed: true, reason: "builtin" })
    expect(
      canSelectServerThemePack({
        packId: "p-missing",
        serverId: "srv_1",
        currentServerPackId: null,
        dynamicPack: null,
      }),
    ).toMatchObject({ allowed: false, code: "pack_not_found" })
    expect(
      canSelectServerThemePack({
        packId: "p-active",
        serverId: "srv_1",
        currentServerPackId: null,
        dynamicPack: { id: "p-active", status: "active", eligibleServerIds: null },
      }),
    ).toEqual({ allowed: true, reason: "active" })
    expect(
      canSelectServerThemePack({
        packId: "p-draft",
        serverId: "srv_1",
        currentServerPackId: null,
        dynamicPack: { id: "p-draft", status: "draft", eligibleServerIds: null },
      }),
    ).toMatchObject({ allowed: false, code: "pack_draft" })
    expect(
      canSelectServerThemePack({
        packId: "p-arch",
        serverId: "srv_1",
        currentServerPackId: "p-arch",
        dynamicPack: { id: "p-arch", status: "archived", eligibleServerIds: null },
      }),
    ).toEqual({ allowed: true, reason: "retained-archived" })
    expect(
      canSelectServerThemePack({
        packId: "p-arch",
        serverId: "srv_1",
        currentServerPackId: "forest",
        dynamicPack: { id: "p-arch", status: "archived", eligibleServerIds: null },
      }),
    ).toMatchObject({ allowed: false, code: "pack_archived_not_current" })
    expect(
      canSelectServerThemePack({
        packId: "p-vip",
        serverId: "srv_other",
        currentServerPackId: null,
        dynamicPack: { id: "p-vip", status: "active", eligibleServerIds: ["srv_vip"] },
      }),
    ).toMatchObject({ allowed: false, code: "server_not_eligible" })

    expect(canRenderServerThemePack({ packId: "default" })).toBe(true)
    expect(canRenderServerThemePack({ packId: "forest" })).toBe(true)
    expect(
      canRenderServerThemePack({
        packId: "p-arch",
        dynamicPack: { id: "p-arch", status: "archived", eligibleServerIds: null },
      }),
    ).toBe(true)
    expect(
      canRenderServerThemePack({
        packId: "p-draft",
        dynamicPack: { id: "p-draft", status: "draft", eligibleServerIds: null },
      }),
    ).toBe(false)

    const filtered = filterSelectablePartnerThemePacks(
      [
        { id: "p1", status: "active" as const, eligibleServerIds: null },
        { id: "p2", status: "draft" as const, eligibleServerIds: null },
        { id: "p3", status: "archived" as const, eligibleServerIds: null },
      ],
      { serverId: "srv_1", activePackId: "p3" },
    )
    expect(filtered.map((p) => p.id)).toEqual(["p1", "p3"])

    expect(
      stripImmutableThemeTokens({ "--primary": "#112233", "--destructive": "#ff0000" }),
    ).toEqual({ "--primary": "#112233" })
  })

  it("supports additive bottom/right anchors and optional position/ambientPosition placement metadata", () => {
    const validPlacement = buildValidConfig({
      decoration: {
        sidebar: {
          type: "r2-image",
          assetKeyLight: "ai-builders/0123456789abcdef.webp",
          assetKeyDark: "ai-builders/fedcba9876543210.webp",
          ambientAssetKeyLight: "ai-builders/1111111111111111.webp",
          ambientAssetKeyDark: "ai-builders/2222222222222222.webp",
          ambientOpacityLight: 0.35,
          ambientOpacityDark: 0.35,
          anchor: "bottom",
          fit: "contain",
          position: "bottom",
          ambientPosition: "center",
          opacityLight: 0.35,
          opacityDark: 0.35,
        },
        conversation: {
          type: "r2-image",
          assetKeyLight: "ai-builders/3333333333333333.webp",
          assetKeyDark: "ai-builders/4444444444444444.webp",
          ambientAssetKeyLight: "ai-builders/5555555555555555.webp",
          ambientAssetKeyDark: "ai-builders/6666666666666666.webp",
          anchor: "right",
          fit: "contain",
          position: "right",
          ambientPosition: "right",
          maxWidthPx: 640,
          opacityLight: 0.35,
          opacityDark: 0.35,
        },
      },
    })
    const parsed = validatePartnerThemePackConfig(validPlacement)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.decoration?.sidebar).toMatchObject({
        anchor: "bottom",
        fit: "contain",
        position: "bottom",
        ambientPosition: "center",
      })
      expect(parsed.data.decoration?.conversation).toMatchObject({
        anchor: "right",
        fit: "contain",
        position: "right",
        ambientPosition: "right",
        maxWidthPx: 640,
      })
    }

    const badPos = buildValidConfig({
      decoration: {
        sidebar: {
          type: "r2-image",
          assetKeyLight: "pack/0123456789abcdef.webp",
          assetKeyDark: "pack/0123456789abcdef.webp",
          anchor: "bottom",
          fit: "contain",
          position: "diagonal-center" as never,
          opacityLight: 0.2,
          opacityDark: 0.2,
        },
      },
    })
    expect(validatePartnerThemePackConfig(badPos).success).toBe(false)

    const badAmbientPos = buildValidConfig({
      decoration: {
        sidebar: {
          type: "r2-image",
          assetKeyLight: "pack/0123456789abcdef.webp",
          assetKeyDark: "pack/0123456789abcdef.webp",
          anchor: "fill",
          fit: "cover",
          ambientPosition: "invalid-edge" as never,
          opacityLight: 0.2,
          opacityDark: 0.2,
        },
      },
    })
    expect(validatePartnerThemePackConfig(badAmbientPos).success).toBe(false)
  })
})
