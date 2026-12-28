export interface ThemeOklchColor {
  readonly l: number
  readonly c: number
  readonly h: number
}

export type PaletteColorMode = "light" | "dark"

export const THEME_PALETTE_PRESET_IDS = [
  "cobalt",
  "terracotta",
  "matcha",
  "amber",
  "slate",
  "plum",
] as const

export type ThemePalettePresetId = (typeof THEME_PALETTE_PRESET_IDS)[number]

export interface ThemePalettePreset {
  readonly id: ThemePalettePresetId
  readonly label: string
  readonly accent: string
  readonly surfaceTint: string
  readonly tintStrength: number
}

export const THEME_PALETTE_PRESETS: Readonly<Record<ThemePalettePresetId, ThemePalettePreset>> = {
  cobalt: {
    id: "cobalt",
    label: "Cobalt",
    accent: "#3d67a8",
    surfaceTint: "#faf6ee",
    tintStrength: 35,
  },
  terracotta: {
    id: "terracotta",
    label: "Terracotta",
    accent: "#b85a3a",
    surfaceTint: "#f8f1eb",
    tintStrength: 35,
  },
  matcha: {
    id: "matcha",
    label: "Matcha",
    accent: "#4c7a57",
    surfaceTint: "#f2f5ef",
    tintStrength: 35,
  },
  amber: {
    id: "amber",
    label: "Amber",
    accent: "#b57526",
    surfaceTint: "#faf4e8",
    tintStrength: 35,
  },
  slate: {
    id: "slate",
    label: "Slate",
    accent: "#50647a",
    surfaceTint: "#f2f4f7",
    tintStrength: 35,
  },
  plum: {
    id: "plum",
    label: "Plum",
    accent: "#7c4d7a",
    surfaceTint: "#f6f1f6",
    tintStrength: 35,
  },
}

export const IMMUTABLE_THEME_TOKENS = [
  "--destructive",
  "--destructive-foreground",
  "--warning",
  "--approval-pass",
  "--status-online",
  "--status-offline",
  "--apple-signin",
  "--apple-signin-foreground",
  "--inbox-unread",
] as const

export type ImmutableThemeToken = (typeof IMMUTABLE_THEME_TOKENS)[number]

const IMMUTABLE_THEME_TOKEN_SET: ReadonlySet<string> = new Set(IMMUTABLE_THEME_TOKENS)

export interface DerivePaletteInput {
  readonly accent: string
  readonly surfaceTint?: string
  readonly tintStrength?: number
}

export type DerivedPaletteTokens = Record<string, string>

const HEX_COLOR_RE = /^#([0-9a-fA-F]{6})$/
const DEFAULT_ACHROMATIC_HUE = 250
const DEFAULT_WARM_PAPER_HUE = 80
const LIGHT_INK_HEX = "#fffdf8"
const DARK_INK_HEX = "#171310"
const LIGHT_FOREGROUND_HEX = "#1f1a15"
const LIGHT_MUTED_INK_HUE = 42
const LIGHT_MUTED_INK_CHROMA = 0.024
const DARK_FOREGROUND_HEX = "#ededed"
const WCAG_AA_CONTRAST = 4.5
const WCAG_AA_TARGET = 4.55

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function normalizeHue(hue: number): number {
  const mod = hue % 360
  return mod < 0 ? mod + 360 : mod
}

function srgbChannelToLinear(channel: number): number {
  const c = clamp(channel, 0, 1)
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function linearChannelToSrgb(channel: number): number {
  const c = clamp(channel, 0, 1)
  return c <= 0.0031308 ? 12.92 * c : 1.055 * (c ** (1 / 2.4)) - 0.055
}

function parseHexToRgb(hex: string): { r: number; g: number; b: number } {
  const match = HEX_COLOR_RE.exec(hex.trim())
  if (!match) {
    throw new RangeError(`Expected 6-digit hex color, received "${hex}"`)
  }
  const digits = match[1]!
  return {
    r: Number.parseInt(digits.slice(0, 2), 16),
    g: Number.parseInt(digits.slice(2, 4), 16),
    b: Number.parseInt(digits.slice(4, 6), 16),
  }
}

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (value: number) => clamp(Math.round(value), 0, 255).toString(16).padStart(2, "0")
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

export function hexToOklch(hex: string): ThemeOklchColor {
  const { r, g, b } = parseHexToRgb(hex)
  const lr = srgbChannelToLinear(r / 255)
  const lg = srgbChannelToLinear(g / 255)
  const lb = srgbChannelToLinear(b / 255)

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)

  const okL = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
  const okA = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
  const okB = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
  const okC = Math.hypot(okA, okB)
  const okH = okC < 1e-7 ? 0 : normalizeHue((Math.atan2(okB, okA) * 180) / Math.PI)

  return { l: okL, c: okC, h: okH }
}

function oklchToLinearRgb(l: number, c: number, h: number): { lr: number; lg: number; lb: number } {
  const rad = (normalizeHue(h) * Math.PI) / 180
  const a = c * Math.cos(rad)
  const b = c * Math.sin(rad)

  const l_ = l + 0.3963377774 * a + 0.2158037573 * b
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b
  const s_ = l - 0.0894841775 * a - 1.2914855480 * b

  const l3 = l_ * l_ * l_
  const m3 = m_ * m_ * m_
  const s3 = s_ * s_ * s_

  return {
    lr: 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    lg: -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    lb: -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3,
  }
}

function isInSrgbGamut(lr: number, lg: number, lb: number): boolean {
  const eps = 1e-6
  return lr >= -eps && lr <= 1 + eps && lg >= -eps && lg <= 1 + eps && lb >= -eps && lb <= 1 + eps
}

export function oklchToHex(color: ThemeOklchColor): string {
  const l = clamp(color.l, 0, 1)
  const targetC = Math.max(0, color.c)
  const h = normalizeHue(color.h)

  let linear = oklchToLinearRgb(l, targetC, h)
  if (!isInSrgbGamut(linear.lr, linear.lg, linear.lb) && targetC > 0) {
    let lo = 0
    let hi = targetC
    for (let i = 0; i < 24; i += 1) {
      const mid = (lo + hi) / 2
      const candidate = oklchToLinearRgb(l, mid, h)
      if (isInSrgbGamut(candidate.lr, candidate.lg, candidate.lb)) {
        lo = mid
      } else {
        hi = mid
      }
    }
    linear = oklchToLinearRgb(l, lo, h)
  }

  return rgbToHex(
    linearChannelToSrgb(linear.lr) * 255,
    linearChannelToSrgb(linear.lg) * 255,
    linearChannelToSrgb(linear.lb) * 255,
  )
}

function relativeLuminanceHex(hex: string): number {
  const { r, g, b } = parseHexToRgb(hex)
  const lr = srgbChannelToLinear(r / 255)
  const lg = srgbChannelToLinear(g / 255)
  const lb = srgbChannelToLinear(b / 255)
  return 0.2126 * lr + 0.7152 * lg + 0.0722 * lb
}

export function contrastRatioHex(hexA: string, hexB: string): number {
  const lumA = relativeLuminanceHex(hexA)
  const lumB = relativeLuminanceHex(hexB)
  const lighter = Math.max(lumA, lumB)
  const darker = Math.min(lumA, lumB)
  return (lighter + 0.05) / (darker + 0.05)
}

function pickPrimaryInk(primaryHex: string): { hex: string; contrast: number } {
  const lightCr = contrastRatioHex(primaryHex, LIGHT_INK_HEX)
  const darkCr = contrastRatioHex(primaryHex, DARK_INK_HEX)
  if (lightCr >= darkCr) {
    return { hex: LIGHT_INK_HEX, contrast: lightCr }
  }
  return { hex: DARK_INK_HEX, contrast: darkCr }
}

function ensureContrastAgainstSurfaces(
  startL: number,
  c: number,
  h: number,
  surfaces: readonly string[],
  direction: "darken" | "lighten",
  limitL: number,
  minContrast = WCAG_AA_TARGET,
): string {
  const minCr = (hex: string) => {
    let worst = Number.POSITIVE_INFINITY
    for (const surface of surfaces) {
      const cr = contrastRatioHex(hex, surface)
      if (cr < worst) worst = cr
    }
    return worst
  }

  const initialHex = oklchToHex({ l: startL, c, h })
  if (minCr(initialHex) >= WCAG_AA_CONTRAST) {
    return initialHex
  }

  let lo = direction === "darken" ? limitL : startL
  let hi = direction === "darken" ? startL : limitL
  let bestHex = oklchToHex({ l: limitL, c, h })

  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2
    const candidateHex = oklchToHex({ l: mid, c, h })
    const cr = minCr(candidateHex)
    if (cr >= minContrast) {
      bestHex = candidateHex
      if (direction === "darken") {
        lo = mid
      } else {
        hi = mid
      }
    } else if (direction === "darken") {
      hi = mid
    } else {
      lo = mid
    }
  }

  return bestHex
}

function derivePrimaryPair(
  rawAccent: ThemeOklchColor,
  mode: PaletteColorMode,
): { primaryHex: string; primaryForegroundHex: string; hue: number } {
  const hue = rawAccent.c < 1e-4 ? DEFAULT_ACHROMATIC_HUE : rawAccent.h
  const baseL = mode === "light"
    ? clamp(rawAccent.l, 0.38, 0.54)
    : clamp(rawAccent.l, 0.64, 0.78)
  const baseC = mode === "light"
    ? clamp(rawAccent.c * 0.85, 0.064, 0.16)
    : clamp(rawAccent.c * 0.90, 0.08, 0.19)

  let primaryHex = oklchToHex({ l: baseL, c: baseC, h: hue })
  let ink = pickPrimaryInk(primaryHex)

  if (ink.contrast < WCAG_AA_CONTRAST) {
    if (mode === "light") {
      primaryHex = ensureContrastAgainstSurfaces(baseL, baseC, hue, [LIGHT_INK_HEX], "darken", 0.25)
    } else {
      primaryHex = ensureContrastAgainstSurfaces(baseL, baseC, hue, [DARK_INK_HEX], "lighten", 0.88)
    }
    ink = pickPrimaryInk(primaryHex)
  }

  return {
    primaryHex,
    primaryForegroundHex: ink.hex,
    hue,
  }
}

export function derivePaletteTokens(
  input: DerivePaletteInput,
  mode: PaletteColorMode,
): DerivedPaletteTokens {
  const rawAccent = hexToOklch(input.accent)
  const { primaryHex, primaryForegroundHex, hue } = derivePrimaryPair(rawAccent, mode)
  const primaryOklch = hexToOklch(primaryHex)
  const primaryRgb = parseHexToRgb(primaryHex)

  const strengthRatio = clamp(
    typeof input.tintStrength === "number" && Number.isFinite(input.tintStrength)
      ? input.tintStrength
      : 35,
    0,
    100,
  ) / 100

  let surfaceHue = mode === "light" ? DEFAULT_WARM_PAPER_HUE : hue
  let canvasChroma = 0.008
  let sidebarChroma = 0.014
  if (input.surfaceTint) {
    const rawTint = hexToOklch(input.surfaceTint)
    const isAchromaticTint = rawTint.c < 1e-4
    surfaceHue = isAchromaticTint ? DEFAULT_WARM_PAPER_HUE : rawTint.h
    const tintCurve = strengthRatio === 0 ? 0 : Math.pow(strengthRatio, 0.55)
    const chromaFactor = isAchromaticTint ? 0.35 : 1
    // Keep canvas <= 0.018 and sidebar/rail/muted <= 0.036 (< 0.045 chromatic collapse floor)
    // while giving every curated preset an unmistakably distinct, calm page atmosphere.
    canvasChroma = clamp(tintCurve * 0.025 * chromaFactor, 0, 0.0165)
    sidebarChroma = clamp(tintCurve * 0.046 * chromaFactor, 0, 0.033)
  }

  const backgroundHex = mode === "light"
    ? oklchToHex({ l: 0.972, c: canvasChroma, h: surfaceHue })
    : oklchToHex({ l: 0.132, c: Math.min(0.016, canvasChroma * 1.05), h: surfaceHue })
  const sidebarHex = mode === "light"
    ? oklchToHex({ l: 0.936, c: sidebarChroma, h: surfaceHue })
    : oklchToHex({ l: 0.172, c: Math.min(0.034, sidebarChroma * 0.96), h: surfaceHue })
  const cardHex = mode === "light"
    ? oklchToHex({ l: 0.988, c: Math.min(0.011, canvasChroma * 0.7), h: surfaceHue })
    : oklchToHex({ l: 0.178, c: Math.min(0.030, sidebarChroma * 0.88), h: surfaceHue })
  const popoverHex = mode === "light"
    ? oklchToHex({ l: 0.992, c: Math.min(0.010, canvasChroma * 0.6), h: surfaceHue })
    : oklchToHex({ l: 0.205, c: Math.min(0.032, sidebarChroma * 0.95), h: surfaceHue })
  const mutedHex = mode === "light"
    ? oklchToHex({ l: 0.916, c: Math.min(0.035, sidebarChroma * 1.05), h: surfaceHue })
    : oklchToHex({ l: 0.214, c: Math.min(0.034, sidebarChroma * 1.02), h: surfaceHue })

  const tnBodyTopHex = mode === "light"
    ? oklchToHex({ l: 0.918, c: Math.min(0.035, sidebarChroma * 1.1), h: surfaceHue })
    : oklchToHex({ l: 0.146, c: Math.min(0.032, sidebarChroma * 0.95), h: surfaceHue })
  const tnBodyHex = mode === "light"
    ? oklchToHex({ l: 0.892, c: Math.min(0.035, sidebarChroma * 1.15), h: surfaceHue })
    : oklchToHex({ l: 0.104, c: Math.min(0.028, sidebarChroma * 0.88), h: surfaceHue })
  const tnPlasticTopHex = mode === "light"
    ? oklchToHex({ l: 0.905, c: Math.min(0.034, sidebarChroma * 1.08), h: surfaceHue })
    : oklchToHex({ l: 0.236, c: Math.min(0.034, sidebarChroma * 1.04), h: surfaceHue })
  const tnPlasticHex = mode === "light"
    ? oklchToHex({ l: 0.858, c: Math.min(0.035, sidebarChroma * 1.18), h: surfaceHue })
    : oklchToHex({ l: 0.200, c: Math.min(0.032, sidebarChroma), h: surfaceHue })
  const tnPlasticSideHex = mode === "light"
    ? oklchToHex({ l: 0.775, c: Math.min(0.035, sidebarChroma * 1.18), h: surfaceHue })
    : oklchToHex({ l: 0.114, c: Math.min(0.026, sidebarChroma * 0.82), h: surfaceHue })
  const borderHex = mode === "light"
    ? oklchToHex({ l: 0.845, c: Math.min(0.033, sidebarChroma * 1.02), h: surfaceHue })
    : oklchToHex({ l: 0.275, c: Math.min(0.032, sidebarChroma * 1.02), h: surfaceHue })
  const hairHex = mode === "light"
    ? oklchToHex({ l: 0.868, c: Math.min(0.032, sidebarChroma), h: surfaceHue })
    : oklchToHex({ l: 0.242, c: Math.min(0.028, sidebarChroma * 0.92), h: surfaceHue })
  const recessedBg = mode === "light"
    ? `linear-gradient(180deg, ${mutedHex}, ${sidebarHex})`
    : `linear-gradient(180deg, ${tnBodyHex}, ${mutedHex})`

  const surfaces = [backgroundHex, sidebarHex] as const
  const foregroundHex = mode === "light" ? LIGHT_FOREGROUND_HEX : DARK_FOREGROUND_HEX
  const mutedForegroundHex = mode === "light"
    ? ensureContrastAgainstSurfaces(0.45, LIGHT_MUTED_INK_CHROMA, LIGHT_MUTED_INK_HUE, surfaces, "darken", 0.24)
    : ensureContrastAgainstSurfaces(0.71, 0.004, surfaceHue, surfaces, "lighten", 0.88)

  const linkHex = mode === "light"
    ? ensureContrastAgainstSurfaces(
      clamp(primaryOklch.l - 0.04, 0.30, 0.50),
      primaryOklch.c,
      hue,
      surfaces,
      "darken",
      0.22,
    )
    : ensureContrastAgainstSurfaces(
      clamp(primaryOklch.l + 0.04, 0.66, 0.82),
      primaryOklch.c,
      hue,
      surfaces,
      "lighten",
      0.90,
    )

  const accentTint = mode === "light"
    ? oklchToHex({ l: 0.90, c: clamp(primaryOklch.c * 0.45, 0.048, 0.062), h: hue })
    : `rgb(${primaryRgb.r} ${primaryRgb.g} ${primaryRgb.b} / 18%)`

  const tnBlueTop = oklchToHex({
    l: clamp(primaryOklch.l + (mode === "light" ? 0.16 : 0.09), 0.2, 0.92),
    c: primaryOklch.c * 0.9,
    h: hue,
  })
  const tnBlueSide = oklchToHex({
    l: clamp(primaryOklch.l - (mode === "light" ? 0.07 : 0.22), 0.18, 0.85),
    c: primaryOklch.c,
    h: hue,
  })

  const rawTokens: DerivedPaletteTokens = {
    "--primary": primaryHex,
    "--primary-foreground": primaryForegroundHex,
    "--ring": primaryHex,
    "--link": linkHex,
    "--accent": accentTint,
    "--sidebar-accent": accentTint,
    "--surface-selected": accentTint,
    "--tn-blue": primaryHex,
    "--tn-blue-top": tnBlueTop,
    "--tn-blue-side": tnBlueSide,
    "--tn-blue-tint": accentTint,
    "--tn-neon": `${primaryRgb.r} ${primaryRgb.g} ${primaryRgb.b}`,
    "--background": backgroundHex,
    "--sidebar": sidebarHex,
    "--card": cardHex,
    "--popover": popoverHex,
    "--secondary": tnPlasticHex,
    "--muted": mutedHex,
    "--border": borderHex,
    "--input": borderHex,
    "--app-frame": tnBodyHex,
    "--settings-frame": sidebarHex,
    "--surface-base": sidebarHex,
    "--surface-raised": backgroundHex,
    "--surface-recessed": recessedBg,
    "--tn-paper": mode === "light" ? sidebarHex : backgroundHex,
    "--tn-paper-raised": mode === "light" ? backgroundHex : sidebarHex,
    "--tn-body-top": tnBodyTopHex,
    "--tn-body": tnBodyHex,
    "--tn-plastic-top": tnPlasticTopHex,
    "--tn-plastic": tnPlasticHex,
    "--tn-plastic-side": tnPlasticSideHex,
    "--tn-recessed-background": recessedBg,
    "--tn-line": borderHex,
    "--tn-hair": hairHex,
    "--foreground": foregroundHex,
    "--muted-foreground": mutedForegroundHex,
  }

  const sanitized: DerivedPaletteTokens = {}
  for (const [key, value] of Object.entries(rawTokens)) {
    if (!IMMUTABLE_THEME_TOKEN_SET.has(key)) {
      sanitized[key] = value
    }
  }
  return sanitized
}
