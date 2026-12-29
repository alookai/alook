import { z } from "zod"
import { SERVER_THEME_PACK_ID_RE } from "./server-theme"
import { contrastRatioHex, type PaletteColorMode } from "./theme-engine"

export const MAX_PARTNER_THEME_CONFIG_JSON_BYTES = 8192
export const MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES = 4096
export const MAX_PARTNER_THEME_ELIGIBLE_SERVERS = 64
const MAX_PARTNER_THEME_TOKEN_VALUE_LENGTH = 128
const WCAG_AA_MIN_CONTRAST = 4.5

export const PARTNER_THEME_PACK_STATUSES = ["draft", "active", "archived"] as const
export type PartnerThemePackStatus = (typeof PARTNER_THEME_PACK_STATUSES)[number]
export const PartnerThemePackStatusSchema = z.enum(PARTNER_THEME_PACK_STATUSES)

// Explicitly excludes all 9 IMMUTABLE_THEME_TOKENS so partner themes cannot
// override destructive, warning, approval, presence, Apple sign-in, or unread semantics.
export const ALLOWED_PARTNER_THEME_TOKEN_KEYS = [
  "--background",
  "--app-bg",
  "--app-frame",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--paper",
  "--settings-frame",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--link",
  "--running-bots-accent",
  "--border",
  "--input",
  "--ring",
  "--radius",
  "--shell-radius",
  "--shell-edge-width",
  "--shell-edge-color",
  "--surface-base",
  "--surface-raised",
  "--surface-recessed",
  "--surface-recessed-shadow",
  "--surface-hover",
  "--surface-selected",
  "--surface-border",
  "--message-date-divider",
  "--e1",
  "--e2",
  "--shimmer",
  "--shimmer-peak",
  "--bubble-glow",
  "--sidebar",
  "--sidebar-foreground",
  "--sidebar-primary",
  "--sidebar-primary-foreground",
  "--sidebar-accent",
  "--sidebar-accent-foreground",
  "--sidebar-border",
  "--sidebar-ring",
  "--code-block-bg",
  "--code-block-fg",
  "--code-block-border",
  "--diagram-bg",
  "--diagram-surface",
  "--diagram-border",
  "--diagram-text",
  "--diagram-line",
  "--forum-tag-text-l",
  "--forum-tag-text-c",
  "--forum-tag-bg-l",
  "--forum-tag-bg-c",
] as const

export type PartnerThemeTokenKey = (typeof ALLOWED_PARTNER_THEME_TOKEN_KEYS)[number]

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const R2_RASTER_ASSET_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}\/[a-f0-9]{16}\.(?:webp|png|avif)$/
const FORBIDDEN_CSS_TOKEN_RE = new RegExp(
  [
    String.raw`[\u0000-\u001f\u007f;{}@\\<>"']`,
    String.raw`\/\*|\*\/`,
    String.raw`\b(?:url|expression|var)\s*\(`,
    String.raw`\b(?:javascript|data)\s*:`,
    String.raw`-moz-binding|behavior\s*:`,
  ].join("|"),
  "i",
)
const CSS_NUMBER_OR_LENGTH_RE = /^-?\d+(?:\.\d+)?(?:px|rem|em|%)?$/
const RGB_COMMA_RE =
  /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+|1\.0+))?\s*\)$/
const RGB_SPACE_RE =
  /^rgba?\(\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})(?:\s*\/\s*(\d{1,3}(?:\.\d+)?%|0|1|0?\.\d+|1\.0+))?\s*\)$/
const OKLCH_RE =
  /^oklch\(\s*(0|1|0?\.\d+)\s+(0|0?\.\d+)\s+(\d{1,3}(?:\.\d+)?)(?:\s*\/\s*(\d{1,3}(?:\.\d+)?%|0|1|0?\.\d+))?\s*\)$/
const SHADOW_LEN = String.raw`-?\d+(?:\.\d+)?(?:px|rem)?`
const SHADOW_BLUR = String.raw`\d+(?:\.\d+)?(?:px|rem)?`
const BOX_SHADOW_RE = new RegExp(
  `^(${SHADOW_LEN})\\s+(${SHADOW_LEN})\\s+(${SHADOW_BLUR})(?:\\s+(${SHADOW_LEN}))?\\s+(.+)$`,
)
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"])

const textEncoder = new TextEncoder()

function utf8Bytes(value: string): number {
  return textEncoder.encode(value).length
}

function isValidAlphaToken(raw: string | undefined): boolean {
  if (raw === undefined) return true
  if (raw.endsWith("%")) {
    const pct = Number(raw.slice(0, -1))
    return Number.isFinite(pct) && pct >= 0 && pct <= 100
  }
  const num = Number(raw)
  return Number.isFinite(num) && num >= 0 && num <= 1
}

function isValidRgbChannel(raw: string): boolean {
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 && value <= 255
}

function isValidCssColor(value: string): boolean {
  if (HEX_COLOR_RE.test(value)) return true
  const rgbMatch = RGB_COMMA_RE.exec(value) ?? RGB_SPACE_RE.exec(value)
  if (rgbMatch) {
    return (
      isValidRgbChannel(rgbMatch[1]!)
      && isValidRgbChannel(rgbMatch[2]!)
      && isValidRgbChannel(rgbMatch[3]!)
      && isValidAlphaToken(rgbMatch[4])
    )
  }
  const oklchMatch = OKLCH_RE.exec(value)
  if (oklchMatch) {
    const hue = Number(oklchMatch[3])
    const chroma = Number(oklchMatch[2])
    return chroma <= 0.5 && hue <= 360 && isValidAlphaToken(oklchMatch[4])
  }
  return false
}

function isSafePartnerThemeTokenValue(value: string): boolean {
  if (
    value.length === 0
    || value.length > MAX_PARTNER_THEME_TOKEN_VALUE_LENGTH
    || value !== value.trim()
    || FORBIDDEN_CSS_TOKEN_RE.test(value)
  ) {
    return false
  }
  if (value === "none" || CSS_NUMBER_OR_LENGTH_RE.test(value) || isValidCssColor(value)) {
    return true
  }
  const shadowMatch = BOX_SHADOW_RE.exec(value)
  return shadowMatch ? isValidCssColor(shadowMatch[5]!) : false
}

function hasForbiddenOwnKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  if (Array.isArray(value)) return value.some(hasForbiddenOwnKey)
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) return true
    if (hasForbiddenOwnKey((value as Record<string, unknown>)[key])) return true
  }
  return false
}

const HexColorSchema = z.string().regex(HEX_COLOR_RE, "Expected 6-digit hex color")
const R2RasterAssetKeySchema = z
  .string()
  .regex(R2_RASTER_ASSET_KEY_RE, "Expected raster R2 asset key (<pack>/<16-hex>.webp|png|avif)")
const PartnerThemeTokenValueSchema = z
  .string()
  .refine(isSafePartnerThemeTokenValue, "Invalid or unsafe CSS token value")

const tokenShape = Object.fromEntries(
  ALLOWED_PARTNER_THEME_TOKEN_KEYS.map((key) => [key, PartnerThemeTokenValueSchema.optional()]),
) as { readonly [K in PartnerThemeTokenKey]: z.ZodOptional<typeof PartnerThemeTokenValueSchema> }

export const PartnerThemeTokenMapSchema = z
  .strictObject(tokenShape)
  .refine((tokens) => Object.keys(tokens).length > 0, "Token map must define at least one token")

export type PartnerThemeTokenMap = z.infer<typeof PartnerThemeTokenMapSchema>

const PartnerThemeSwatchModeSchema = z.strictObject({
  background: HexColorSchema,
  sidebar: HexColorSchema,
  primary: HexColorSchema,
  accent: HexColorSchema,
  foreground: HexColorSchema,
})

const PartnerThemeSwatchSchema = z.strictObject({
  light: PartnerThemeSwatchModeSchema,
  dark: PartnerThemeSwatchModeSchema,
})

const PartnerThemeDecorationAnchorSchema = z.enum(["top-right", "bottom-right", "bottom-left"])
export type PartnerThemeDecorationAnchor = z.infer<typeof PartnerThemeDecorationAnchorSchema>

const PartnerThemeDecorationNoneSchema = z.strictObject({
  type: z.literal("none"),
})

const PartnerThemeDecorationDiagonalSpectrumSchema = z.strictObject({
  type: z.literal("diagonal-spectrum"),
  angleDeg: z.number().int().min(-180).max(180),
  stopsLight: z.array(HexColorSchema).min(2).max(6),
  stopsDark: z.array(HexColorSchema).min(2).max(6),
  opacityLight: z.number().min(0).max(0.35),
  opacityDark: z.number().min(0).max(0.35),
  bandWidthPx: z.number().int().min(24).max(140).optional(),
  anchor: PartnerThemeDecorationAnchorSchema.optional(),
})

const PartnerThemeDecorationR2ImageSchema = z.strictObject({
  type: z.literal("r2-image"),
  assetKeyLight: R2RasterAssetKeySchema,
  assetKeyDark: R2RasterAssetKeySchema,
  anchor: PartnerThemeDecorationAnchorSchema,
  maxWidthPx: z.number().int().min(64).max(280),
  opacityLight: z.number().min(0).max(0.35),
  opacityDark: z.number().min(0).max(0.35),
})

export const PartnerThemeDecorationSchema = z.discriminatedUnion("type", [
  PartnerThemeDecorationNoneSchema,
  PartnerThemeDecorationDiagonalSpectrumSchema,
  PartnerThemeDecorationR2ImageSchema,
])
export type PartnerThemeDecoration = z.infer<typeof PartnerThemeDecorationSchema>

const PartnerThemeDecorationsSchema = z.strictObject({
  sidebar: PartnerThemeDecorationSchema.optional(),
  conversation: PartnerThemeDecorationSchema.optional(),
  invite: PartnerThemeDecorationSchema.optional(),
})

export const PartnerThemePackConfigV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  tokens: z.strictObject({
    light: PartnerThemeTokenMapSchema,
    dark: PartnerThemeTokenMapSchema,
  }),
  swatch: PartnerThemeSwatchSchema,
  decoration: PartnerThemeDecorationsSchema.optional(),
})

export type PartnerThemePackConfigV1 = z.infer<typeof PartnerThemePackConfigV1Schema>

export const PartnerThemeCatalogEntrySchema = z.strictObject({
  id: z.string().regex(SERVER_THEME_PACK_ID_RE, "Invalid partner theme pack id"),
  label: z.string().trim().min(1).max(64),
  description: z.string().max(200),
  status: PartnerThemePackStatusSchema,
  sortOrder: z.number().int().min(0).max(10000),
  schemaVersion: z.literal(1),
  config: PartnerThemePackConfigV1Schema,
  version: z.number().int().min(1),
  updatedAt: z.string().min(1).max(64),
})

export type PartnerThemeCatalogEntry = z.infer<typeof PartnerThemeCatalogEntrySchema>

export type PartnerThemePackConfigParseResult =
  | { readonly success: true; readonly data: PartnerThemePackConfigV1 }
  | { readonly success: false; readonly error: string }

export function parsePartnerThemePackConfig(rawJson: string): PartnerThemePackConfigParseResult {
  const bytes = utf8Bytes(rawJson)
  if (bytes < 2 || bytes > MAX_PARTNER_THEME_CONFIG_JSON_BYTES) {
    return {
      success: false,
      error: `Partner theme config must be between 2 and ${MAX_PARTNER_THEME_CONFIG_JSON_BYTES} UTF-8 bytes`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson) as unknown
  } catch {
    return { success: false, error: "Partner theme config is not valid JSON" }
  }
  if (hasForbiddenOwnKey(parsed)) {
    return { success: false, error: "Partner theme config contains forbidden object key" }
  }
  const result = PartnerThemePackConfigV1Schema.safeParse(parsed)
  if (!result.success) {
    return {
      success: false,
      error: result.error.issues[0]?.message ?? "Invalid partner theme config",
    }
  }
  return { success: true, data: result.data }
}

const EligibleServerIdsSchema = z
  .array(z.string().trim().min(1).max(64))
  .max(MAX_PARTNER_THEME_ELIGIBLE_SERVERS)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate server id in allowlist")

export type PartnerThemeEligibleServerIdsParseResult =
  | { readonly success: true; readonly data: string[] | null }
  | { readonly success: false; readonly error: string }

export function parsePartnerThemeEligibleServerIds(
  rawJson: string | null,
): PartnerThemeEligibleServerIdsParseResult {
  if (rawJson === null) return { success: true, data: null }
  const bytes = utf8Bytes(rawJson)
  if (bytes < 2 || bytes > MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES) {
    return {
      success: false,
      error: `Eligible server IDs JSON must be 2..${MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES} UTF-8 bytes`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson) as unknown
  } catch {
    return { success: false, error: "Eligible server IDs is not valid JSON" }
  }
  const result = EligibleServerIdsSchema.safeParse(parsed)
  if (!result.success) {
    return {
      success: false,
      error: result.error.issues[0]?.message ?? "Invalid eligible server IDs",
    }
  }
  return { success: true, data: result.data }
}

export interface PartnerThemeContrastIssue {
  readonly mode: PaletteColorMode
  readonly foregroundToken: PartnerThemeTokenKey
  readonly backgroundToken: PartnerThemeTokenKey
  readonly ratio: number
  readonly minimum: number
}

export interface PartnerThemeContrastResult {
  readonly ok: boolean
  readonly issues: PartnerThemeContrastIssue[]
}

const CONTRAST_PAIRS: ReadonlyArray<readonly [PartnerThemeTokenKey, PartnerThemeTokenKey]> = [
  ["--foreground", "--background"],
  ["--primary-foreground", "--primary"],
  ["--muted-foreground", "--background"],
  ["--link", "--background"],
]

export function checkPartnerThemeContrast(
  config: PartnerThemePackConfigV1,
): PartnerThemeContrastResult {
  const issues: PartnerThemeContrastIssue[] = []
  for (const mode of ["light", "dark"] as const) {
    const tokens = config.tokens[mode]
    for (const [foregroundToken, backgroundToken] of CONTRAST_PAIRS) {
      const fg = tokens[foregroundToken]
      const bg = tokens[backgroundToken]
      if (!fg || !bg || !HEX_COLOR_RE.test(fg) || !HEX_COLOR_RE.test(bg)) continue
      const ratio = contrastRatioHex(fg, bg)
      if (ratio < WCAG_AA_MIN_CONTRAST) {
        issues.push({
          mode,
          foregroundToken,
          backgroundToken,
          ratio,
          minimum: WCAG_AA_MIN_CONTRAST,
        })
      }
    }
  }
  return { ok: issues.length === 0, issues }
}
