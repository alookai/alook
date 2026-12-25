import {
  IMMUTABLE_THEME_TOKENS,
  THEME_PALETTE_PRESET_IDS,
  THEME_PALETTE_PRESETS,
  contrastRatioHex,
  derivePaletteTokens,
  hexToOklch,
  oklchToHex,
  type DerivePaletteInput,
  type DerivedPaletteTokens,
  type ImmutableThemeToken,
  type ThemeOklchColor,
  type PaletteColorMode,
  type ThemePalettePreset,
  type ThemePalettePresetId,
} from "./theme-engine"

export {
  IMMUTABLE_THEME_TOKENS,
  THEME_PALETTE_PRESET_IDS,
  THEME_PALETTE_PRESETS,
  contrastRatioHex,
  derivePaletteTokens,
  hexToOklch,
  oklchToHex,
  type DerivePaletteInput,
  type DerivedPaletteTokens,
  type ImmutableThemeToken,
  type ThemeOklchColor,
  type PaletteColorMode,
  type ThemePalettePreset,
  type ThemePalettePresetId,
}

export const MAX_SERVER_THEME_JSON_BYTES = 2048

export const KNOWN_SERVER_THEME_PACK_IDS = [
  "technostalgia",
  "clean-warm",
  "shipmas",
  "ai-builders",
] as const

export type KnownServerThemePackId = (typeof KNOWN_SERVER_THEME_PACK_IDS)[number]

export const SERVER_THEME_MODES = ["inherit", "light", "dark"] as const
export type ServerThemeMode = (typeof SERVER_THEME_MODES)[number]

export const SERVER_THEME_RADIUS_SCALES = ["sharp", "default", "round"] as const
export type ServerThemeRadiusScale = (typeof SERVER_THEME_RADIUS_SCALES)[number]

export const SERVER_THEME_FONT_PRESETS = ["default", "serif", "mono"] as const
export type ServerThemeFontPreset = (typeof SERVER_THEME_FONT_PRESETS)[number]

export const SERVER_THEME_TEXTURES = ["pack-default", "none", "paper", "grid"] as const
export type ServerThemeTexture = (typeof SERVER_THEME_TEXTURES)[number]

export const SERVER_THEME_PACK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SERVER_THEME_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

const MODE_SET: ReadonlySet<string> = new Set(SERVER_THEME_MODES)
const PRESET_SET: ReadonlySet<string> = new Set(THEME_PALETTE_PRESET_IDS)
const RADIUS_SCALE_SET: ReadonlySet<string> = new Set(SERVER_THEME_RADIUS_SCALES)
const FONT_PRESET_SET: ReadonlySet<string> = new Set(SERVER_THEME_FONT_PRESETS)
const TEXTURE_SET: ReadonlySet<string> = new Set(SERVER_THEME_TEXTURES)
const CHANNEL_PANEL_POSITION_SET: ReadonlySet<string> = new Set(["left", "right", "top"])
const CHANNEL_PANEL_BEHAVIOR_SET: ReadonlySet<string> = new Set(["pinned", "hover", "collapsible"])
const MESSAGE_FLOW_WIDTH_SET: ReadonlySet<string> = new Set(["full", "reading"])
const MESSAGE_FLOW_DENSITY_SET: ReadonlySet<string> = new Set(["comfortable", "compact"])

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])
const SURFACE_KEYS: ReadonlySet<string> = new Set(["radiusScale", "fontPreset", "texture"])
const CUSTOM_PALETTE_KEYS: ReadonlySet<string> = new Set(["accent", "surfaceTint", "tintStrength"])
const TOKEN_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  "accent",
  "surfaceTint",
  "radiusScale",
  "fontPreset",
  "surfaceTexture",
])
const TOKENS_CONTAINER_KEYS: ReadonlySet<string> = new Set(["light", "dark"])
const CHANNEL_PANEL_KEYS: ReadonlySet<string> = new Set(["position", "behavior", "defaultWidth"])
const MESSAGE_FLOW_KEYS: ReadonlySet<string> = new Set(["width", "density"])
const LAYOUT_KEYS: ReadonlySet<string> = new Set(["channelPanel", "messageFlow"])
const CONFIG_KEYS: ReadonlySet<string> = new Set([
  "v",
  "pack",
  "mode",
  "preset",
  "surface",
  "customPalette",
  "tokens",
  "layout",
])

export interface ServerThemeSurfaceConfig {
  radiusScale?: ServerThemeRadiusScale
  fontPreset?: ServerThemeFontPreset
  texture?: ServerThemeTexture
}

export interface ServerThemeCustomPalette {
  accent: string
  surfaceTint?: string
  tintStrength?: number
}

export interface ServerThemeTokenOverrides {
  accent?: string
  surfaceTint?: string
  radiusScale?: ServerThemeRadiusScale
  fontPreset?: ServerThemeFontPreset
  surfaceTexture?: ServerThemeTexture
}

export interface ServerThemeLayoutConfig {
  channelPanel?: {
    position: "left" | "right" | "top"
    behavior: "pinned" | "hover" | "collapsible"
    defaultWidth?: number
  }
  messageFlow?: {
    width: "full" | "reading"
    density: "comfortable" | "compact"
  }
}

export interface ServerThemeConfig {
  v: 1
  pack: string
  mode: ServerThemeMode
  preset?: ThemePalettePresetId
  surface?: ServerThemeSurfaceConfig
  customPalette?: ServerThemeCustomPalette
  tokens?: {
    light?: ServerThemeTokenOverrides
    dark?: ServerThemeTokenOverrides
  }
  layout?: ServerThemeLayoutConfig
}

export type ServerThemeParseResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly error: { readonly message: string } }

export interface ServerThemeValidator<T> {
  safeParse(input: unknown): ServerThemeParseResult<T>
  parse(input: unknown): T
}

const textEncoder = new TextEncoder()

function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).length
}

function ok<T>(data: T): ServerThemeParseResult<T> {
  return { success: true, data }
}

function fail<T>(message: string): ServerThemeParseResult<T> {
  return { success: false, error: { message } }
}

function makeValidator<T>(
  safeParse: (input: unknown) => ServerThemeParseResult<T>,
): ServerThemeValidator<T> {
  return {
    safeParse,
    parse(input: unknown): T {
      const result = safeParse(input)
      if (!result.success) {
        throw new Error(result.error.message)
      }
      return result.data
    },
  }
}

function validateStrictPlainObject(
  input: unknown,
  allowedKeys: ReadonlySet<string>,
  label: string,
): ServerThemeParseResult<Record<string, unknown>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return fail(`${label} must be a plain object`)
  }
  const proto = Object.getPrototypeOf(input)
  if (proto !== Object.prototype && proto !== null) {
    return fail(`${label} must be a plain object`)
  }
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || !allowedKeys.has(key)) {
      return fail(`Unexpected key "${key}" in ${label}`)
    }
  }
  return ok(record)
}

function isValidHexColor(value: unknown): value is string {
  return typeof value === "string" && SERVER_THEME_HEX_COLOR_RE.test(value)
}

function parseMode(input: unknown): ServerThemeParseResult<ServerThemeMode> {
  if (typeof input !== "string" || !MODE_SET.has(input)) {
    return fail("Invalid theme mode")
  }
  return ok(input as ServerThemeMode)
}

function parseSurfaceConfig(input: unknown): ServerThemeParseResult<ServerThemeSurfaceConfig> {
  const obj = validateStrictPlainObject(input, SURFACE_KEYS, "surface")
  if (!obj.success) return obj
  const raw = obj.data
  const out: ServerThemeSurfaceConfig = {}

  if (raw.radiusScale !== undefined) {
    if (typeof raw.radiusScale !== "string" || !RADIUS_SCALE_SET.has(raw.radiusScale)) {
      return fail("Invalid surface.radiusScale")
    }
    out.radiusScale = raw.radiusScale as ServerThemeRadiusScale
  }
  if (raw.fontPreset !== undefined) {
    if (typeof raw.fontPreset !== "string" || !FONT_PRESET_SET.has(raw.fontPreset)) {
      return fail("Invalid surface.fontPreset")
    }
    out.fontPreset = raw.fontPreset as ServerThemeFontPreset
  }
  if (raw.texture !== undefined) {
    if (typeof raw.texture !== "string" || !TEXTURE_SET.has(raw.texture)) {
      return fail("Invalid surface.texture")
    }
    out.texture = raw.texture as ServerThemeTexture
  }

  return ok(out)
}

function parseCustomPalette(input: unknown): ServerThemeParseResult<ServerThemeCustomPalette> {
  const obj = validateStrictPlainObject(input, CUSTOM_PALETTE_KEYS, "customPalette")
  if (!obj.success) return obj
  const raw = obj.data

  if (!isValidHexColor(raw.accent)) {
    return fail("customPalette.accent must be a 6-digit hex color")
  }
  const out: ServerThemeCustomPalette = { accent: raw.accent }

  if (raw.surfaceTint !== undefined) {
    if (!isValidHexColor(raw.surfaceTint)) {
      return fail("customPalette.surfaceTint must be a 6-digit hex color")
    }
    out.surfaceTint = raw.surfaceTint
  }
  if (raw.tintStrength !== undefined) {
    if (
      typeof raw.tintStrength !== "number"
      || !Number.isFinite(raw.tintStrength)
      || raw.tintStrength < 0
      || raw.tintStrength > 100
    ) {
      return fail("customPalette.tintStrength must be a finite number between 0 and 100")
    }
    out.tintStrength = raw.tintStrength
  }

  return ok(out)
}

function parseTokenOverrides(input: unknown): ServerThemeParseResult<ServerThemeTokenOverrides> {
  const obj = validateStrictPlainObject(input, TOKEN_OVERRIDE_KEYS, "tokens override")
  if (!obj.success) return obj
  const raw = obj.data
  const out: ServerThemeTokenOverrides = {}

  if (raw.accent !== undefined) {
    if (!isValidHexColor(raw.accent)) return fail("Use a 6-digit hex color")
    out.accent = raw.accent
  }
  if (raw.surfaceTint !== undefined) {
    if (!isValidHexColor(raw.surfaceTint)) return fail("Use a 6-digit hex color")
    out.surfaceTint = raw.surfaceTint
  }
  if (raw.radiusScale !== undefined) {
    if (typeof raw.radiusScale !== "string" || !RADIUS_SCALE_SET.has(raw.radiusScale)) {
      return fail("Invalid radiusScale")
    }
    out.radiusScale = raw.radiusScale as ServerThemeRadiusScale
  }
  if (raw.fontPreset !== undefined) {
    if (typeof raw.fontPreset !== "string" || !FONT_PRESET_SET.has(raw.fontPreset)) {
      return fail("Invalid fontPreset")
    }
    out.fontPreset = raw.fontPreset as ServerThemeFontPreset
  }
  if (raw.surfaceTexture !== undefined) {
    if (typeof raw.surfaceTexture !== "string" || !TEXTURE_SET.has(raw.surfaceTexture)) {
      return fail("Invalid surfaceTexture")
    }
    out.surfaceTexture = raw.surfaceTexture as ServerThemeTexture
  }

  return ok(out)
}

function parseLayoutConfig(input: unknown): ServerThemeParseResult<ServerThemeLayoutConfig> {
  const obj = validateStrictPlainObject(input, LAYOUT_KEYS, "layout")
  if (!obj.success) return obj
  const raw = obj.data
  const out: ServerThemeLayoutConfig = {}

  if (raw.channelPanel !== undefined) {
    const panelObj = validateStrictPlainObject(raw.channelPanel, CHANNEL_PANEL_KEYS, "layout.channelPanel")
    if (!panelObj.success) return panelObj
    const panel = panelObj.data
    const position = panel.position === undefined ? "left" : panel.position
    if (typeof position !== "string" || !CHANNEL_PANEL_POSITION_SET.has(position)) {
      return fail("Invalid layout.channelPanel.position")
    }
    const behavior = panel.behavior === undefined ? "pinned" : panel.behavior
    if (typeof behavior !== "string" || !CHANNEL_PANEL_BEHAVIOR_SET.has(behavior)) {
      return fail("Invalid layout.channelPanel.behavior")
    }
    const parsedPanel: NonNullable<ServerThemeLayoutConfig["channelPanel"]> = {
      position: position as "left" | "right" | "top",
      behavior: behavior as "pinned" | "hover" | "collapsible",
    }
    if (panel.defaultWidth !== undefined) {
      if (
        typeof panel.defaultWidth !== "number"
        || !Number.isInteger(panel.defaultWidth)
        || panel.defaultWidth < 180
        || panel.defaultWidth > 340
      ) {
        return fail("layout.channelPanel.defaultWidth must be an integer between 180 and 340")
      }
      parsedPanel.defaultWidth = panel.defaultWidth
    }
    out.channelPanel = parsedPanel
  }

  if (raw.messageFlow !== undefined) {
    const flowObj = validateStrictPlainObject(raw.messageFlow, MESSAGE_FLOW_KEYS, "layout.messageFlow")
    if (!flowObj.success) return flowObj
    const flow = flowObj.data
    const width = flow.width === undefined ? "full" : flow.width
    if (typeof width !== "string" || !MESSAGE_FLOW_WIDTH_SET.has(width)) {
      return fail("Invalid layout.messageFlow.width")
    }
    const density = flow.density === undefined ? "comfortable" : flow.density
    if (typeof density !== "string" || !MESSAGE_FLOW_DENSITY_SET.has(density)) {
      return fail("Invalid layout.messageFlow.density")
    }
    out.messageFlow = {
      width: width as "full" | "reading",
      density: density as "comfortable" | "compact",
    }
  }

  return ok(out)
}

function parseConfigObject(input: unknown): ServerThemeParseResult<ServerThemeConfig> {
  const obj = validateStrictPlainObject(input, CONFIG_KEYS, "server theme config")
  if (!obj.success) return obj
  const raw = obj.data

  if (raw.v !== 1) {
    return fail("Server theme config version v must be 1")
  }
  if (typeof raw.pack !== "string") {
    return fail("Invalid theme pack id")
  }
  const trimmedPack = raw.pack.trim()
  if (trimmedPack !== raw.pack || !SERVER_THEME_PACK_ID_RE.test(trimmedPack)) {
    return fail("Invalid theme pack id")
  }

  const modeResult = raw.mode === undefined ? ok<ServerThemeMode>("inherit") : parseMode(raw.mode)
  if (!modeResult.success) return modeResult

  const out: ServerThemeConfig = {
    v: 1,
    pack: trimmedPack,
    mode: modeResult.data,
  }

  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !PRESET_SET.has(raw.preset)) {
      return fail("Invalid theme preset")
    }
    out.preset = raw.preset as ThemePalettePresetId
  }

  if (raw.surface !== undefined) {
    const surfaceResult = parseSurfaceConfig(raw.surface)
    if (!surfaceResult.success) return surfaceResult
    out.surface = surfaceResult.data
  }

  if (raw.customPalette !== undefined) {
    const paletteResult = parseCustomPalette(raw.customPalette)
    if (!paletteResult.success) return paletteResult
    out.customPalette = paletteResult.data
  }

  if (raw.tokens !== undefined) {
    const tokensObj = validateStrictPlainObject(raw.tokens, TOKENS_CONTAINER_KEYS, "tokens")
    if (!tokensObj.success) return tokensObj
    const tokensRaw = tokensObj.data
    const parsedTokens: NonNullable<ServerThemeConfig["tokens"]> = {}
    if (tokensRaw.light !== undefined) {
      const lightResult = parseTokenOverrides(tokensRaw.light)
      if (!lightResult.success) return lightResult
      parsedTokens.light = lightResult.data
    }
    if (tokensRaw.dark !== undefined) {
      const darkResult = parseTokenOverrides(tokensRaw.dark)
      if (!darkResult.success) return darkResult
      parsedTokens.dark = darkResult.data
    }
    out.tokens = parsedTokens
  }

  if (raw.layout !== undefined) {
    const layoutResult = parseLayoutConfig(raw.layout)
    if (!layoutResult.success) return layoutResult
    out.layout = layoutResult.data
  }

  return ok(out)
}

export const ServerThemeModeSchema = makeValidator(parseMode)
export const ServerThemeSurfaceSchema = makeValidator(parseSurfaceConfig)
export const ServerThemeCustomPaletteSchema = makeValidator(parseCustomPalette)
export const ServerThemeTokenOverridesSchema = makeValidator(parseTokenOverrides)
export const ServerThemeLayoutSchema = makeValidator(parseLayoutConfig)
export const ServerThemeConfigSchema = makeValidator(parseConfigObject)

export function parseServerThemeConfig(raw: string | null | undefined): ServerThemeConfig | null {
  if (typeof raw !== "string") return null
  if (utf8ByteLength(raw) > MAX_SERVER_THEME_JSON_BYTES) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!trimmed.startsWith("{")) {
    const bare = ServerThemeConfigSchema.safeParse({ v: 1, pack: trimmed, mode: "inherit" })
    return bare.success ? bare.data : null
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown
    const result = ServerThemeConfigSchema.safeParse(parsed)
    return result.success ? result.data : null
  } catch {
    return null
  }
}

export function serializeServerThemeConfig(config: ServerThemeConfig | null | undefined): string | null {
  if (!config) return null
  const parsed = ServerThemeConfigSchema.parse(config)
  const serialized = JSON.stringify(parsed)
  if (utf8ByteLength(serialized) > MAX_SERVER_THEME_JSON_BYTES) {
    throw new RangeError(`Server theme config exceeds ${MAX_SERVER_THEME_JSON_BYTES} UTF-8 bytes`)
  }
  return serialized
}

export function resolveServerThemePaletteInput(
  config: ServerThemeConfig | null | undefined,
  mode: PaletteColorMode = "light",
): DerivePaletteInput | null {
  if (!config) return null
  if (config.customPalette) {
    return {
      accent: config.customPalette.accent,
      ...(config.customPalette.surfaceTint !== undefined
        ? { surfaceTint: config.customPalette.surfaceTint }
        : {}),
      ...(config.customPalette.tintStrength !== undefined
        ? { tintStrength: config.customPalette.tintStrength }
        : {}),
    }
  }
  if (config.preset) {
    const preset = THEME_PALETTE_PRESETS[config.preset]
    return {
      accent: preset.accent,
      surfaceTint: preset.surfaceTint,
      tintStrength: preset.tintStrength,
    }
  }
  const legacy = config.tokens?.[mode] ?? config.tokens?.light ?? config.tokens?.dark
  if (legacy?.accent) {
    return {
      accent: legacy.accent,
      ...(legacy.surfaceTint !== undefined ? { surfaceTint: legacy.surfaceTint } : {}),
    }
  }
  return null
}
