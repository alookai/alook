import { IMMUTABLE_THEME_TOKENS, SERVER_THEME_PACK_ID_RE } from "./server-theme"
import { contrastRatioHex, oklchToHex, type PaletteColorMode } from "./theme-engine"
export {
  BASE_SERVER_THEME_PACK_IDS,
  SEASONAL_SERVER_THEME_PACK_IDS,
  THEME_PACK_KINDS,
  canListPartnerThemePackInCatalog,
  canRenderServerThemePack,
  canSelectServerThemePack,
  classifyThemePackKind,
  filterSelectablePartnerThemePacks,
  isBuiltinServerThemePackId,
  type DynamicThemePackPolicySubject,
  type ThemePackKind,
  type ThemePackLifecycleStatus,
  type ThemePackSelectionDecision,
  type ThemePackSelectionDenialCode,
} from "./theme-pack-policy"

export const MAX_PARTNER_THEME_CONFIG_JSON_BYTES = 8192
export const MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES = 4096
export const MAX_PARTNER_THEME_ELIGIBLE_SERVERS = 64
export const MAX_PARTNER_THEME_ASSET_BYTES = 128 * 1024
export const MAX_PARTNER_THEME_DECORATION_OPACITY = 0.35
export const MIN_PARTNER_THEME_R2_MAX_WIDTH_PX = 64
export const MAX_PARTNER_THEME_R2_MAX_WIDTH_PX = 720
export const MIN_PARTNER_THEME_TOP_STRIP_HEIGHT_PX = 16
export const MAX_PARTNER_THEME_TOP_STRIP_HEIGHT_PX = 72
const MAX_PARTNER_THEME_TOKEN_VALUE_LENGTH = 128
const WCAG_AA_MIN_CONTRAST = 4.5

export const PARTNER_THEME_PACK_STATUSES = ["draft", "active", "archived"] as const
export type PartnerThemePackStatus = (typeof PARTNER_THEME_PACK_STATUSES)[number]

export const PARTNER_THEME_RASTER_EXTENSIONS = ["webp", "png", "avif"] as const
export type PartnerThemeRasterExtension = (typeof PARTNER_THEME_RASTER_EXTENSIONS)[number]

export const PARTNER_THEME_DECORATION_ANCHORS = [
  "top-right",
  "bottom-right",
  "bottom-left",
  "bottom",
  "right",
  "fill",
] as const
export type PartnerThemeDecorationAnchor = (typeof PARTNER_THEME_DECORATION_ANCHORS)[number]

export const PARTNER_THEME_DECORATION_FITS = ["contain", "cover"] as const
export type PartnerThemeDecorationFit = (typeof PARTNER_THEME_DECORATION_FITS)[number]

const PARTNER_THEME_OBJECT_POSITIONS = [
  "center",
  "top",
  "bottom",
  "left",
  "right",
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
] as const
export type PartnerThemeObjectPosition = (typeof PARTNER_THEME_OBJECT_POSITIONS)[number]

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
export type PartnerThemeTokenMap = Partial<Record<PartnerThemeTokenKey, string>>

export interface PartnerThemeSwatchMode {
  readonly background: string
  readonly sidebar: string
  readonly primary: string
  readonly accent: string
  readonly foreground: string
}

export interface PartnerThemeSwatch {
  readonly light: PartnerThemeSwatchMode
  readonly dark: PartnerThemeSwatchMode
}

export interface PartnerThemeDecorationNone {
  readonly type: "none"
}

export interface PartnerThemeDecorationDiagonalSpectrum {
  readonly type: "diagonal-spectrum"
  readonly angleDeg: number
  readonly stopsLight: string[]
  readonly stopsDark: string[]
  readonly opacityLight: number
  readonly opacityDark: number
  readonly bandWidthPx?: number
  readonly anchor?: "top-right" | "bottom-right" | "bottom-left"
}

export interface PartnerThemeDecorationR2Image {
  readonly type: "r2-image"
  readonly assetKeyLight: string
  readonly assetKeyDark: string
  readonly ambientAssetKeyLight?: string
  readonly ambientAssetKeyDark?: string
  readonly ambientOpacityLight?: number
  readonly ambientOpacityDark?: number
  readonly anchor: PartnerThemeDecorationAnchor
  readonly fit?: PartnerThemeDecorationFit
  readonly position?: PartnerThemeObjectPosition
  readonly ambientPosition?: PartnerThemeObjectPosition
  readonly maxWidthPx?: number
  readonly opacityLight: number
  readonly opacityDark: number
}

export interface PartnerThemeTopStripR2Image {
  readonly type: "r2-image"
  readonly assetKeyLight: string
  readonly assetKeyDark: string
  readonly heightPx?: number
  readonly opacityLight: number
  readonly opacityDark: number
}

export type PartnerThemeTopStripDecoration =
  | PartnerThemeDecorationNone
  | PartnerThemeTopStripR2Image

export type PartnerThemeDecoration =
  | PartnerThemeDecorationNone
  | PartnerThemeDecorationDiagonalSpectrum
  | PartnerThemeDecorationR2Image

export interface PartnerThemeDecorations {
  readonly conversationTopStrip?: PartnerThemeTopStripDecoration
  readonly sidebar?: PartnerThemeDecoration
  readonly conversation?: PartnerThemeDecoration
  readonly invite?: PartnerThemeDecoration
}

export interface PartnerThemePackConfigV1 {
  readonly schemaVersion: 1
  readonly tokens: {
    readonly light: PartnerThemeTokenMap
    readonly dark: PartnerThemeTokenMap
  }
  readonly swatch: PartnerThemeSwatch
  readonly decoration?: PartnerThemeDecorations
}

export interface PartnerThemeCatalogEntry {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly status: PartnerThemePackStatus
  readonly sortOrder: number
  readonly schemaVersion: 1
  readonly config: PartnerThemePackConfigV1
  readonly version: number
  readonly updatedAt: string
}

export interface ThemePackValidationIssue {
  readonly path: string
  readonly code: string
  readonly message: string
}

export type PartnerThemeValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | {
      readonly success: false
      readonly error: string
      readonly issues: readonly ThemePackValidationIssue[]
    }

export type PartnerThemePackConfigParseResult =
  PartnerThemeValidationResult<PartnerThemePackConfigV1>
export type PartnerThemeEligibleServerIdsParseResult =
  PartnerThemeValidationResult<string[] | null>

export const R2_RASTER_ASSET_KEY_RE =
  /^[a-z0-9][a-z0-9_-]{0,63}\/[a-f0-9]{16}\.(?:webp|png|avif)$/

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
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

const ALLOWED_TOKEN_KEY_SET: ReadonlySet<string> = new Set(ALLOWED_PARTNER_THEME_TOKEN_KEYS)
const IMMUTABLE_TOKEN_SET: ReadonlySet<string> = new Set(IMMUTABLE_THEME_TOKENS)
const STATUS_SET: ReadonlySet<string> = new Set(PARTNER_THEME_PACK_STATUSES)
const SPECTRUM_ANCHOR_SET: ReadonlySet<string> = new Set(["top-right", "bottom-right", "bottom-left"])
const R2_ANCHOR_SET: ReadonlySet<string> = new Set(PARTNER_THEME_DECORATION_ANCHORS)
const FIT_SET: ReadonlySet<string> = new Set(PARTNER_THEME_DECORATION_FITS)
const OBJECT_POSITION_SET: ReadonlySet<string> = new Set(PARTNER_THEME_OBJECT_POSITIONS)
const OPTIONAL_MAX_WIDTH_ANCHORS: ReadonlySet<string> = new Set(["fill", "bottom", "right"])
const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])

const CONFIG_KEYS = new Set(["schemaVersion", "tokens", "swatch", "decoration"])
const PAIR_KEYS = new Set(["light", "dark"])
const SWATCH_KEYS = new Set(["background", "sidebar", "primary", "accent", "foreground"])
const SLOT_KEYS = new Set(["conversationTopStrip", "sidebar", "conversation", "invite"])
const DECO_NONE_KEYS = new Set(["type"])
const DECO_SPECTRUM_KEYS = new Set([
  "type", "angleDeg", "stopsLight", "stopsDark",
  "opacityLight", "opacityDark", "bandWidthPx", "anchor",
])
const DECO_R2_KEYS = new Set([
  "type", "assetKeyLight", "assetKeyDark",
  "ambientAssetKeyLight", "ambientAssetKeyDark", "ambientOpacityLight", "ambientOpacityDark",
  "anchor", "fit", "position", "ambientPosition", "maxWidthPx", "opacityLight", "opacityDark",
])
const DECO_TOP_STRIP_KEYS = new Set([
  "type", "assetKeyLight", "assetKeyDark", "heightPx", "opacityLight", "opacityDark",
])
const ENTRY_KEYS = new Set([
  "id", "label", "description", "status", "sortOrder",
  "schemaVersion", "config", "version", "updatedAt",
])

const textEncoder = new TextEncoder()
const utf8Bytes = (value: string) => textEncoder.encode(value).length
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const isIntInRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max
const isOpacity = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_PARTNER_THEME_DECORATION_OPACITY

function addIssue(
  issues: ThemePackValidationIssue[],
  path: string,
  code: string,
  message: string,
): void {
  issues.push({ path, code, message })
}

function fail<T>(issues: ThemePackValidationIssue[]): PartnerThemeValidationResult<T> {
  return { success: false, error: issues[0]?.message ?? "Invalid partner theme pack", issues }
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

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: ThemePackValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      addIssue(issues, prefix ? `${prefix}.${key}` : key, "unknown_key", `Unexpected key "${key}"`)
    }
  }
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

function isValidCssColor(value: string): boolean {
  if (HEX_COLOR_RE.test(value)) return true
  const rgb = RGB_COMMA_RE.exec(value) ?? RGB_SPACE_RE.exec(value)
  if (rgb) {
    return (
      isIntInRange(Number(rgb[1]), 0, 255)
      && isIntInRange(Number(rgb[2]), 0, 255)
      && isIntInRange(Number(rgb[3]), 0, 255)
      && isValidAlphaToken(rgb[4])
    )
  }
  const oklch = OKLCH_RE.exec(value)
  return oklch
    ? Number(oklch[2]) <= 0.5 && Number(oklch[3]) <= 360 && isValidAlphaToken(oklch[4])
    : false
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
  if (value === "none" || CSS_NUMBER_OR_LENGTH_RE.test(value) || isValidCssColor(value)) return true
  const shadow = BOX_SHADOW_RE.exec(value)
  return shadow ? isValidCssColor(shadow[5]!) : false
}

export function isPartnerThemePackStatus(value: unknown): value is PartnerThemePackStatus {
  return typeof value === "string" && STATUS_SET.has(value)
}

export function stripImmutableThemeTokens<T extends Record<string, string>>(tokens: T): Partial<T> {
  const cleaned: Record<string, string> = {}
  for (const [key, value] of Object.entries(tokens)) {
    if (!IMMUTABLE_TOKEN_SET.has(key)) cleaned[key] = value
  }
  return cleaned as Partial<T>
}

export function verifyRasterAssetMagicBytes(
  ext: PartnerThemeRasterExtension,
  bytes: Uint8Array,
): boolean {
  if (ext === "png") {
    return (
      bytes.byteLength >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    )
  }
  if (ext === "webp") {
    return (
      bytes.byteLength >= 12
      && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    )
  }
  if (bytes.byteLength < 12) return false
  const ftyp = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!)
  const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!)
  return ftyp === "ftyp" && (brand === "avif" || brand === "avis" || brand === "mif1")
}

function validateTokenMap(
  raw: unknown,
  path: string,
  issues: ThemePackValidationIssue[],
): PartnerThemeTokenMap | null {
  if (!isPlainObject(raw)) {
    addIssue(issues, path, "invalid_type", `${path} must be an object`)
    return null
  }
  const before = issues.length
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (IMMUTABLE_TOKEN_SET.has(key)) {
      addIssue(issues, `${path}.${key}`, "immutable_token", `Immutable token "${key}" forbidden`)
    } else if (!ALLOWED_TOKEN_KEY_SET.has(key)) {
      addIssue(issues, `${path}.${key}`, "unknown_token", `Unsupported theme token "${key}"`)
    } else if (typeof value !== "string" || !isSafePartnerThemeTokenValue(value)) {
      addIssue(issues, `${path}.${key}`, "invalid_token_value", `Unsafe CSS value for "${key}"`)
    } else {
      out[key] = value
      count += 1
    }
  }
  if (count === 0 && issues.length === before) {
    addIssue(issues, path, "empty_token_map", "Token map must define at least one token")
    return null
  }
  return issues.length === before ? (out as PartnerThemeTokenMap) : null
}

function validateSwatchMode(
  raw: unknown,
  path: string,
  issues: ThemePackValidationIssue[],
): PartnerThemeSwatchMode | null {
  if (!isPlainObject(raw)) {
    addIssue(issues, path, "invalid_type", `${path} must be an object`)
    return null
  }
  const before = issues.length
  checkUnknownKeys(raw, SWATCH_KEYS, path, issues)
  for (const f of ["background", "sidebar", "primary", "accent", "foreground"] as const) {
    if (typeof raw[f] !== "string" || !HEX_COLOR_RE.test(raw[f])) {
      addIssue(issues, `${path}.${f}`, "invalid_hex_color", `Expected 6-digit hex at ${path}.${f}`)
    }
  }
  return issues.length === before ? (raw as unknown as PartnerThemeSwatchMode) : null
}

function validateHexStops(
  raw: unknown,
  path: string,
  issues: ThemePackValidationIssue[],
): string[] | null {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 6) {
    addIssue(issues, path, "invalid_stops", `${path} must contain 2..6 hex colors`)
    return null
  }
  for (let i = 0; i < raw.length; i += 1) {
    if (typeof raw[i] !== "string" || !HEX_COLOR_RE.test(raw[i] as string)) {
      addIssue(issues, `${path}[${i}]`, "invalid_hex_color", `Invalid hex at ${path}[${i}]`)
      return null
    }
  }
  return raw as string[]
}

function validateAssetKey(raw: unknown, path: string, issues: ThemePackValidationIssue[]): string | null {
  if (typeof raw !== "string" || !R2_RASTER_ASSET_KEY_RE.test(raw)) {
    addIssue(issues, path, "invalid_asset_key", "Expected <pack>/<16-hex>.webp|png|avif")
    return null
  }
  return raw
}

function validateOpacityPair(
  raw: Record<string, unknown>,
  path: string,
  lightKey: string,
  darkKey: string,
  optional: boolean,
  issues: ThemePackValidationIssue[],
): void {
  if ((!optional || raw[lightKey] !== undefined) && !isOpacity(raw[lightKey])) {
    addIssue(issues, `${path}.${lightKey}`, "out_of_range", `${lightKey} must be 0..0.35`)
  }
  if ((!optional || raw[darkKey] !== undefined) && !isOpacity(raw[darkKey])) {
    addIssue(issues, `${path}.${darkKey}`, "out_of_range", `${darkKey} must be 0..0.35`)
  }
}

function validateTopStripDecoration(
  raw: unknown,
  path: string,
  issues: ThemePackValidationIssue[],
): PartnerThemeTopStripDecoration | null {
  if (!isPlainObject(raw) || typeof raw.type !== "string") {
    addIssue(issues, path, "invalid_type", `${path} must be a decoration object`)
    return null
  }
  const before = issues.length
  if (raw.type === "none") {
    checkUnknownKeys(raw, DECO_NONE_KEYS, path, issues)
    return issues.length === before ? { type: "none" } : null
  }
  if (raw.type !== "r2-image") {
    addIssue(issues, `${path}.type`, "invalid_decoration_type", "Expected 'none' or 'r2-image'")
    return null
  }
  checkUnknownKeys(raw, DECO_TOP_STRIP_KEYS, path, issues)
  const assetKeyLight = validateAssetKey(raw.assetKeyLight, `${path}.assetKeyLight`, issues)
  const assetKeyDark = validateAssetKey(raw.assetKeyDark, `${path}.assetKeyDark`, issues)
  if (
    raw.heightPx !== undefined
    && !isIntInRange(raw.heightPx, MIN_PARTNER_THEME_TOP_STRIP_HEIGHT_PX, MAX_PARTNER_THEME_TOP_STRIP_HEIGHT_PX)
  ) {
    addIssue(issues, `${path}.heightPx`, "out_of_range", "heightPx must be 16..72")
  }
  validateOpacityPair(raw, path, "opacityLight", "opacityDark", false, issues)
  if (issues.length > before || !assetKeyLight || !assetKeyDark) return null
  return {
    type: "r2-image",
    assetKeyLight,
    assetKeyDark,
    ...(raw.heightPx !== undefined ? { heightPx: raw.heightPx as number } : {}),
    opacityLight: raw.opacityLight as number,
    opacityDark: raw.opacityDark as number,
  }
}

function validateSlotDecoration(
  raw: unknown,
  path: string,
  issues: ThemePackValidationIssue[],
): PartnerThemeDecoration | null {
  if (!isPlainObject(raw) || typeof raw.type !== "string") {
    addIssue(issues, path, "invalid_type", `${path} must be a decoration object`)
    return null
  }
  const before = issues.length
  if (raw.type === "none") {
    checkUnknownKeys(raw, DECO_NONE_KEYS, path, issues)
    return issues.length === before ? { type: "none" } : null
  }
  if (raw.type === "diagonal-spectrum") {
    checkUnknownKeys(raw, DECO_SPECTRUM_KEYS, path, issues)
    if (!isIntInRange(raw.angleDeg, -180, 180)) {
      addIssue(issues, `${path}.angleDeg`, "out_of_range", "angleDeg must be -180..180")
    }
    const stopsLight = validateHexStops(raw.stopsLight, `${path}.stopsLight`, issues)
    const stopsDark = validateHexStops(raw.stopsDark, `${path}.stopsDark`, issues)
    validateOpacityPair(raw, path, "opacityLight", "opacityDark", false, issues)
    if (raw.bandWidthPx !== undefined && !isIntInRange(raw.bandWidthPx, 24, 140)) {
      addIssue(issues, `${path}.bandWidthPx`, "out_of_range", "bandWidthPx must be 24..140")
    }
    if (raw.anchor !== undefined && (typeof raw.anchor !== "string" || !SPECTRUM_ANCHOR_SET.has(raw.anchor))) {
      addIssue(issues, `${path}.anchor`, "invalid_anchor", "Invalid spectrum anchor")
    }
    if (issues.length > before || !stopsLight || !stopsDark) return null
    return {
      type: "diagonal-spectrum",
      angleDeg: raw.angleDeg as number,
      stopsLight,
      stopsDark,
      opacityLight: raw.opacityLight as number,
      opacityDark: raw.opacityDark as number,
      ...(raw.bandWidthPx !== undefined ? { bandWidthPx: raw.bandWidthPx as number } : {}),
      ...(raw.anchor !== undefined
        ? { anchor: raw.anchor as "top-right" | "bottom-right" | "bottom-left" }
        : {}),
    }
  }
  if (raw.type === "r2-image") {
    checkUnknownKeys(raw, DECO_R2_KEYS, path, issues)
    const assetKeyLight = validateAssetKey(raw.assetKeyLight, `${path}.assetKeyLight`, issues)
    const assetKeyDark = validateAssetKey(raw.assetKeyDark, `${path}.assetKeyDark`, issues)
    const hasAmbL = raw.ambientAssetKeyLight !== undefined
    const hasAmbD = raw.ambientAssetKeyDark !== undefined
    let ambientAssetKeyLight: string | undefined
    let ambientAssetKeyDark: string | undefined
    if (hasAmbL !== hasAmbD) {
      addIssue(issues, `${path}.ambientAssetKeyLight`, "unpaired_ambient_asset", "Ambient keys must be paired")
    } else if (hasAmbL && hasAmbD) {
      ambientAssetKeyLight =
        validateAssetKey(raw.ambientAssetKeyLight, `${path}.ambientAssetKeyLight`, issues)
        ?? undefined
      ambientAssetKeyDark =
        validateAssetKey(raw.ambientAssetKeyDark, `${path}.ambientAssetKeyDark`, issues)
        ?? undefined
    }
    validateOpacityPair(raw, path, "ambientOpacityLight", "ambientOpacityDark", true, issues)
    if (typeof raw.anchor !== "string" || !R2_ANCHOR_SET.has(raw.anchor)) {
      addIssue(issues, `${path}.anchor`, "invalid_anchor", "Invalid r2-image anchor")
    }
    if (raw.fit !== undefined && (typeof raw.fit !== "string" || !FIT_SET.has(raw.fit))) {
      addIssue(issues, `${path}.fit`, "invalid_fit", "fit must be 'contain' or 'cover'")
    }
    if (
      raw.position !== undefined
      && (typeof raw.position !== "string" || !OBJECT_POSITION_SET.has(raw.position))
    ) {
      addIssue(issues, `${path}.position`, "invalid_position", "Invalid r2-image position")
    }
    if (
      raw.ambientPosition !== undefined
      && (typeof raw.ambientPosition !== "string" || !OBJECT_POSITION_SET.has(raw.ambientPosition))
    ) {
      addIssue(
        issues,
        `${path}.ambientPosition`,
        "invalid_ambient_position",
        "Invalid r2-image ambientPosition",
      )
    }
    const maxWidthOptional =
      typeof raw.anchor === "string" && OPTIONAL_MAX_WIDTH_ANCHORS.has(raw.anchor)
    if (
      (!maxWidthOptional || raw.maxWidthPx !== undefined)
      && !isIntInRange(raw.maxWidthPx, MIN_PARTNER_THEME_R2_MAX_WIDTH_PX, MAX_PARTNER_THEME_R2_MAX_WIDTH_PX)
    ) {
      addIssue(issues, `${path}.maxWidthPx`, "out_of_range", "maxWidthPx must be 64..720")
    }
    validateOpacityPair(raw, path, "opacityLight", "opacityDark", false, issues)
    if (issues.length > before || !assetKeyLight || !assetKeyDark) return null
    return {
      type: "r2-image",
      assetKeyLight,
      assetKeyDark,
      ...(ambientAssetKeyLight ? { ambientAssetKeyLight } : {}),
      ...(ambientAssetKeyDark ? { ambientAssetKeyDark } : {}),
      ...(raw.ambientOpacityLight !== undefined ? { ambientOpacityLight: raw.ambientOpacityLight as number } : {}),
      ...(raw.ambientOpacityDark !== undefined ? { ambientOpacityDark: raw.ambientOpacityDark as number } : {}),
      anchor: raw.anchor as PartnerThemeDecorationAnchor,
      ...(raw.fit !== undefined ? { fit: raw.fit as PartnerThemeDecorationFit } : {}),
      ...(raw.position !== undefined ? { position: raw.position as PartnerThemeObjectPosition } : {}),
      ...(raw.ambientPosition !== undefined
        ? { ambientPosition: raw.ambientPosition as PartnerThemeObjectPosition }
        : {}),
      ...(raw.maxWidthPx !== undefined ? { maxWidthPx: raw.maxWidthPx as number } : {}),
      opacityLight: raw.opacityLight as number,
      opacityDark: raw.opacityDark as number,
    }
  }
  addIssue(issues, `${path}.type`, "invalid_decoration_type", `Unsupported decoration type "${raw.type}"`)
  return null
}

function validateConfigInto(
  raw: unknown,
  prefix: string,
  issues: ThemePackValidationIssue[],
): PartnerThemePackConfigV1 | null {
  const p = (f: string) => (prefix ? `${prefix}.${f}` : f)
  if (!isPlainObject(raw)) {
    addIssue(issues, prefix || "config", "invalid_type", "Config must be an object")
    return null
  }
  const before = issues.length
  checkUnknownKeys(raw, CONFIG_KEYS, prefix, issues)
  if (raw.schemaVersion !== 1) addIssue(issues, p("schemaVersion"), "invalid_schema_version", "schemaVersion must be 1")
  let lightTokens: PartnerThemeTokenMap | null = null
  let darkTokens: PartnerThemeTokenMap | null = null
  if (!isPlainObject(raw.tokens)) {
    addIssue(issues, p("tokens"), "invalid_type", "tokens must be an object")
  } else {
    checkUnknownKeys(raw.tokens, PAIR_KEYS, p("tokens"), issues)
    lightTokens = validateTokenMap(raw.tokens.light, p("tokens.light"), issues)
    darkTokens = validateTokenMap(raw.tokens.dark, p("tokens.dark"), issues)
  }
  let lightSwatch: PartnerThemeSwatchMode | null = null
  let darkSwatch: PartnerThemeSwatchMode | null = null
  if (!isPlainObject(raw.swatch)) {
    addIssue(issues, p("swatch"), "invalid_type", "swatch must be an object")
  } else {
    checkUnknownKeys(raw.swatch, PAIR_KEYS, p("swatch"), issues)
    lightSwatch = validateSwatchMode(raw.swatch.light, p("swatch.light"), issues)
    darkSwatch = validateSwatchMode(raw.swatch.dark, p("swatch.dark"), issues)
  }
  let decoration: PartnerThemeDecorations | undefined
  if (raw.decoration !== undefined) {
    if (!isPlainObject(raw.decoration)) {
      addIssue(issues, p("decoration"), "invalid_type", "decoration must be an object")
    } else {
      checkUnknownKeys(raw.decoration, SLOT_KEYS, p("decoration"), issues)
      const slots: {
        conversationTopStrip?: PartnerThemeTopStripDecoration
        sidebar?: PartnerThemeDecoration
        conversation?: PartnerThemeDecoration
        invite?: PartnerThemeDecoration
      } = {}
      if (raw.decoration.conversationTopStrip !== undefined) {
        const parsed = validateTopStripDecoration(
          raw.decoration.conversationTopStrip,
          p("decoration.conversationTopStrip"),
          issues,
        )
        if (parsed) slots.conversationTopStrip = parsed
      }
      for (const slot of ["sidebar", "conversation", "invite"] as const) {
        if (raw.decoration[slot] !== undefined) {
          const parsed = validateSlotDecoration(raw.decoration[slot], p(`decoration.${slot}`), issues)
          if (parsed) slots[slot] = parsed
        }
      }
      decoration = slots
    }
  }
  if (issues.length > before || !lightTokens || !darkTokens || !lightSwatch || !darkSwatch) return null
  return {
    schemaVersion: 1,
    tokens: { light: lightTokens, dark: darkTokens },
    swatch: { light: lightSwatch, dark: darkSwatch },
    ...(decoration !== undefined ? { decoration } : {}),
  }
}

export function validatePartnerThemePackConfig(value: unknown): PartnerThemePackConfigParseResult {
  if (hasForbiddenOwnKey(value)) {
    return fail([{ path: "config", code: "forbidden_key", message: "Config contains forbidden object key" }])
  }
  const issues: ThemePackValidationIssue[] = []
  const data = validateConfigInto(value, "", issues)
  return data ? { success: true, data } : fail(issues)
}

export function parsePartnerThemePackConfig(rawJson: string): PartnerThemePackConfigParseResult {
  const bytes = utf8Bytes(rawJson)
  if (bytes < 2 || bytes > MAX_PARTNER_THEME_CONFIG_JSON_BYTES) {
    return fail([{
      path: "config",
      code: "config_size_out_of_range",
      message: `Partner theme config must be 2..${MAX_PARTNER_THEME_CONFIG_JSON_BYTES} UTF-8 bytes`,
    }])
  }
  try {
    return validatePartnerThemePackConfig(JSON.parse(rawJson) as unknown)
  } catch {
    return fail([{ path: "config", code: "invalid_json", message: "Partner theme config is not valid JSON" }])
  }
}

export function parsePartnerThemeCatalogEntry(
  raw: unknown,
): PartnerThemeValidationResult<PartnerThemeCatalogEntry> {
  if (hasForbiddenOwnKey(raw)) {
    return fail([{ path: "", code: "forbidden_key", message: "Catalog entry contains forbidden object key" }])
  }
  if (!isPlainObject(raw)) {
    return fail([{ path: "", code: "invalid_type", message: "Catalog entry must be an object" }])
  }
  const issues: ThemePackValidationIssue[] = []
  checkUnknownKeys(raw, ENTRY_KEYS, "", issues)
  if (typeof raw.id !== "string" || !SERVER_THEME_PACK_ID_RE.test(raw.id)) {
    addIssue(issues, "id", "invalid_pack_id", "Invalid partner theme pack id")
  }
  const label = typeof raw.label === "string" ? raw.label.trim() : ""
  if (label.length < 1 || label.length > 64) {
    addIssue(issues, "label", "invalid_label", "label must be 1..64 non-blank characters")
  }
  if (typeof raw.description !== "string" || raw.description.length > 200) {
    addIssue(issues, "description", "invalid_description", "description must be <= 200 chars")
  }
  if (!isPartnerThemePackStatus(raw.status)) addIssue(issues, "status", "invalid_status", "Invalid status")
  if (!isIntInRange(raw.sortOrder, 0, 10000)) {
    addIssue(issues, "sortOrder", "out_of_range", "sortOrder must be 0..10000")
  }
  if (raw.schemaVersion !== 1) addIssue(issues, "schemaVersion", "invalid_schema_version", "schemaVersion must be 1")
  if (typeof raw.version !== "number" || !Number.isInteger(raw.version) || raw.version < 1) {
    addIssue(issues, "version", "invalid_version", "version must be >= 1")
  }
  if (typeof raw.updatedAt !== "string" || raw.updatedAt.length < 1 || raw.updatedAt.length > 64) {
    addIssue(issues, "updatedAt", "invalid_updated_at", "updatedAt must be 1..64 chars")
  }
  const config = validateConfigInto(raw.config, "config", issues)
  if (issues.length > 0 || !config) return fail(issues)
  return {
    success: true,
    data: {
      id: raw.id as string,
      label,
      description: raw.description as string,
      status: raw.status as PartnerThemePackStatus,
      sortOrder: raw.sortOrder as number,
      schemaVersion: 1,
      config,
      version: raw.version as number,
      updatedAt: raw.updatedAt as string,
    },
  }
}

export function parsePartnerThemeEligibleServerIds(
  rawJson: string | null,
): PartnerThemeEligibleServerIdsParseResult {
  if (rawJson === null) return { success: true, data: null }
  const bytes = utf8Bytes(rawJson)
  if (bytes < 2 || bytes > MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES) {
    return fail([{
      path: "eligibleServerIds",
      code: "size_out_of_range",
      message: `Eligible server IDs JSON must be 2..${MAX_PARTNER_THEME_ELIGIBLE_SERVER_IDS_JSON_BYTES} UTF-8 bytes`,
    }])
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson) as unknown
  } catch {
    return fail([{ path: "eligibleServerIds", code: "invalid_json", message: "Eligible server IDs is not valid JSON" }])
  }
  if (!Array.isArray(parsed)) {
    return fail([{ path: "eligibleServerIds", code: "invalid_type", message: "Eligible server IDs must be an array" }])
  }
  if (parsed.length > MAX_PARTNER_THEME_ELIGIBLE_SERVERS) {
    return fail([{
      path: "eligibleServerIds",
      code: "too_many_servers",
      message: `Eligible server IDs cannot exceed ${MAX_PARTNER_THEME_ELIGIBLE_SERVERS} entries`,
    }])
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (let i = 0; i < parsed.length; i += 1) {
    const trimmed = typeof parsed[i] === "string" ? (parsed[i] as string).trim() : ""
    if (trimmed.length < 1 || trimmed.length > 64) {
      return fail([
        { path: `eligibleServerIds[${i}]`, code: "invalid_server_id", message: "Server id must be 1..64 chars" },
      ])
    }
    if (seen.has(trimmed)) {
      return fail([
        { path: `eligibleServerIds[${i}]`, code: "duplicate_server_id", message: "Duplicate server id" },
      ])
    }
    seen.add(trimmed)
    out.push(trimmed)
  }
  return { success: true, data: out }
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

function resolveSolidHexForContrast(value: string | undefined): string | null {
  if (!value) return null
  if (HEX_COLOR_RE.test(value)) return value
  const oklch = OKLCH_RE.exec(value)
  if (oklch && oklch[4] === undefined) {
    return oklchToHex({ l: Number(oklch[1]), c: Number(oklch[2]), h: Number(oklch[3]) })
  }
  return null
}

export function checkPartnerThemeContrast(config: PartnerThemePackConfigV1): PartnerThemeContrastResult {
  const issues: PartnerThemeContrastIssue[] = []
  for (const mode of ["light", "dark"] as const) {
    const tokens = config.tokens[mode]
    for (const [foregroundToken, backgroundToken] of CONTRAST_PAIRS) {
      const fg = resolveSolidHexForContrast(tokens[foregroundToken])
      const bg = resolveSolidHexForContrast(tokens[backgroundToken])
      if (!fg || !bg) continue
      const ratio = contrastRatioHex(fg, bg)
      if (ratio < WCAG_AA_MIN_CONTRAST) {
        issues.push({ mode, foregroundToken, backgroundToken, ratio, minimum: WCAG_AA_MIN_CONTRAST })
      }
    }
  }
  return { ok: issues.length === 0, issues }
}
