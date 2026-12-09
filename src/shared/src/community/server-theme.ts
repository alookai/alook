import { z } from "zod"

const SERVER_THEME_PACK_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
const SERVER_THEME_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

export const ServerThemeModeSchema = z.enum(["inherit", "light", "dark"])

export const ServerThemeTokenOverridesSchema = z.strictObject({
  accent: z.string().regex(SERVER_THEME_HEX_COLOR_RE, "Use a 6-digit hex color").optional(),
  surfaceTint: z.string().regex(SERVER_THEME_HEX_COLOR_RE, "Use a 6-digit hex color").optional(),
  radiusScale: z.enum(["sharp", "default", "round"]).optional(),
  fontPreset: z.enum(["default", "serif", "mono"]).optional(),
  surfaceTexture: z.enum(["pack-default", "none", "paper", "grid"]).optional(),
})

export const ServerThemeLayoutSchema = z.strictObject({
  channelPanel: z.strictObject({
    position: z.enum(["left", "right", "top"]).default("left"),
    behavior: z.enum(["pinned", "hover", "collapsible"]).default("pinned"),
    defaultWidth: z.number().int().min(180).max(340).optional(),
  }).optional(),
  messageFlow: z.strictObject({
    width: z.enum(["full", "reading"]).default("full"),
    density: z.enum(["comfortable", "compact"]).default("comfortable"),
  }).optional(),
})

export const ServerThemeConfigSchema = z.strictObject({
  v: z.literal(1),
  pack: z.string().trim().regex(SERVER_THEME_PACK_ID_RE, "Invalid theme pack id"),
  mode: ServerThemeModeSchema.default("inherit"),
  tokens: z.strictObject({
    light: ServerThemeTokenOverridesSchema.optional(),
    dark: ServerThemeTokenOverridesSchema.optional(),
  }).optional(),
  layout: ServerThemeLayoutSchema.optional(),
})

export type ServerThemeMode = z.infer<typeof ServerThemeModeSchema>
export type ServerThemeTokenOverrides = z.infer<typeof ServerThemeTokenOverridesSchema>
export type ServerThemeLayoutConfig = z.infer<typeof ServerThemeLayoutSchema>
export type ServerThemeConfig = z.infer<typeof ServerThemeConfigSchema>

export function parseServerThemeConfig(raw: string | null | undefined): ServerThemeConfig | null {
  if (typeof raw !== "string") return null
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
  return JSON.stringify(parsed)
}
