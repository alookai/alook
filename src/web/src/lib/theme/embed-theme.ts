import { HTML_PREVIEW_THEME_VARIABLES } from "@alook/shared/html-preview-rules"
import { DEFAULT_THEME_PACK_ID, THEME_PACK_ATTR, resolveThemePackId, type ThemeMode, type ThemePackId } from "./registry"

export const EMBED_THEME_VARIABLES = HTML_PREVIEW_THEME_VARIABLES

export interface ComputedEmbedTheme {
  themeId: ThemePackId
  scheme: ThemeMode
  dark: boolean
  variables: Record<string, string>
}

function readActiveThemePackId(host: Element): ThemePackId {
  const scopedAttr = typeof host.closest === "function"
    ? host.closest(`[${THEME_PACK_ATTR}]`)?.getAttribute(THEME_PACK_ATTR)
    : host.getAttribute?.(THEME_PACK_ATTR)
  const ownerDoc = host.ownerDocument ?? document
  return resolveThemePackId(
    scopedAttr ?? ownerDoc.documentElement.getAttribute(THEME_PACK_ATTR) ?? DEFAULT_THEME_PACK_ID,
  )
}

export function readComputedEmbedTheme(
  host: Element,
  dark: boolean,
  keys: readonly string[] = EMBED_THEME_VARIABLES,
  readStyle: typeof getComputedStyle = getComputedStyle,
): ComputedEmbedTheme {
  const style = readStyle(host)
  const variables: Record<string, string> = {}
  for (const key of keys) {
    const raw = style.getPropertyValue(`--${key}`).trim()
    if (raw) variables[`--${key}`] = raw
  }
  const resolvedSans = style.getPropertyValue("--font-sans").trim() || style.getPropertyValue("--font-dm-sans").trim() || style.fontFamily
  const resolvedMono = style.getPropertyValue("--font-mono").trim() || style.getPropertyValue("--font-dm-mono").trim() || "ui-monospace, monospace"
  if (keys.includes("font-sans") && resolvedSans) variables["--font-sans"] = resolvedSans
  if (keys.includes("font-mono") && resolvedMono) variables["--font-mono"] = resolvedMono

  return {
    themeId: readActiveThemePackId(host),
    scheme: dark ? "dark" : "light",
    dark,
    variables,
  }
}
