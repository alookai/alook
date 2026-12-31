export interface LegacyPackSeedTokens {
  readonly light: Readonly<Record<string, string>>
  readonly dark: Readonly<Record<string, string>>
}

export interface PartnerCoreTokenSpec {
  readonly background: string
  readonly appFrame: string
  readonly foreground: string
  readonly card: string
  readonly popover?: string
  readonly paper: string
  readonly settingsFrame?: string
  readonly primary: string
  readonly primaryForeground: string
  readonly brandAccent?: string
  readonly brandAccentForeground?: string
  readonly secondary: string
  readonly muted: string
  readonly mutedForeground: string
  readonly accent: string
  readonly link: string
  readonly border: string
  readonly input: string
  readonly radius?: string
  readonly surfaceRaised?: string
  readonly surfaceRecessed: string
  readonly surfaceHover: string
  readonly surfaceSelected: string
  readonly messageDateDivider?: string
  readonly sidebar: string
  readonly sidebarAccent?: string
  readonly sidebarAccentForeground?: string
  readonly sidebarBorder: string
  readonly codeBlockBg: string
  readonly codeBlockFg?: string
  readonly codeBlockBorder?: string
  readonly diagramBg?: string
  readonly diagramSurface?: string
  readonly diagramBorder: string
}

export function buildPartnerCoreTokens(spec: PartnerCoreTokenSpec): Record<string, string> {
  const brand = spec.brandAccent ?? spec.primary
  const brandFg = spec.brandAccentForeground ?? spec.primaryForeground
  const raised = spec.surfaceRaised ?? spec.card
  return {
    "--background": spec.background,
    "--app-bg": spec.background,
    "--app-frame": spec.appFrame,
    "--foreground": spec.foreground,
    "--card": spec.card,
    "--card-foreground": spec.foreground,
    "--popover": spec.popover ?? spec.card,
    "--popover-foreground": spec.foreground,
    "--paper": spec.paper,
    "--settings-frame": spec.settingsFrame ?? spec.sidebar,
    "--primary": spec.primary,
    "--primary-foreground": spec.primaryForeground,
    "--secondary": spec.secondary,
    "--secondary-foreground": spec.foreground,
    "--muted": spec.muted,
    "--muted-foreground": spec.mutedForeground,
    "--accent": spec.accent,
    "--accent-foreground": spec.foreground,
    "--link": spec.link,
    "--running-bots-accent": brand,
    "--border": spec.border,
    "--input": spec.input,
    "--ring": brand,
    ...(spec.radius
      ? {
          "--radius": spec.radius,
          "--shell-radius": spec.radius,
          "--shell-edge-width": "1px",
        }
      : {}),
    "--shell-edge-color": spec.border,
    "--surface-base": spec.background,
    "--surface-raised": raised,
    "--surface-recessed": spec.surfaceRecessed,
    "--surface-hover": spec.surfaceHover,
    "--surface-selected": spec.surfaceSelected,
    "--surface-border": spec.border,
    "--message-date-divider": spec.messageDateDivider ?? spec.border,
    "--sidebar": spec.sidebar,
    "--sidebar-foreground": spec.foreground,
    "--sidebar-primary": brand,
    "--sidebar-primary-foreground": brandFg,
    "--sidebar-accent": spec.sidebarAccent ?? spec.surfaceSelected,
    "--sidebar-accent-foreground": spec.sidebarAccentForeground ?? spec.foreground,
    "--sidebar-border": spec.sidebarBorder,
    "--sidebar-ring": brand,
    "--code-block-bg": spec.codeBlockBg,
    "--code-block-fg": spec.codeBlockFg ?? spec.foreground,
    "--code-block-border": spec.codeBlockBorder ?? spec.border,
    "--diagram-bg": spec.diagramBg ?? spec.paper,
    "--diagram-surface": spec.diagramSurface ?? raised,
    "--diagram-border": spec.diagramBorder,
    "--diagram-text": spec.foreground,
    "--diagram-line": brand,
  }
}

export interface LegacyPartnerTokenSpec extends PartnerCoreTokenSpec {
  readonly statusOffline: string
  readonly e1: string
  readonly e2: string
  readonly shimmer: string
  readonly shimmerPeak: string
  readonly bubbleGlow: string
  readonly forumTagTextL: string
  readonly forumTagTextC: string
  readonly forumTagBgL?: string
  readonly forumTagBgC?: string
  readonly recessedShadow?: string
  readonly extra: Readonly<Record<string, string>>
}

const LEGACY_STATUS_TOKENS = {
  light: {
    "--destructive": "oklch(0.55 0.21 25)",
    "--warning": "oklch(0.6 0.14 70)",
    "--approval-pass": "oklch(0.5 0.15 155)",
    "--status-online": "oklch(0.56 0.17 145)",
  },
  dark: {
    "--destructive": "oklch(0.704 0.191 22.216)",
    "--warning": "oklch(0.76 0.1 75)",
    "--approval-pass": "oklch(0.8 0.14 155)",
    "--status-online": "oklch(0.75 0.18 145)",
  },
} as const

export function buildLegacyPartnerTokens(
  mode: "light" | "dark",
  spec: LegacyPartnerTokenSpec,
): Readonly<Record<string, string>> {
  const brand = spec.brandAccent ?? spec.primary
  const brandFg = spec.brandAccentForeground ?? spec.primaryForeground
  return {
    ...buildPartnerCoreTokens(spec),
    ...LEGACY_STATUS_TOKENS[mode],
    "--status-offline": spec.statusOffline,
    "--inbox-unread": brand,
    "--inbox-unread-foreground": brandFg,
    ...(spec.recessedShadow !== undefined
      ? { "--surface-recessed-shadow": spec.recessedShadow }
      : {}),
    "--e1": spec.e1,
    "--e2": spec.e2,
    "--shimmer": spec.shimmer,
    "--shimmer-peak": spec.shimmerPeak,
    "--bubble-glow": spec.bubbleGlow,
    "--forum-tag-text-l": spec.forumTagTextL,
    "--forum-tag-text-c": spec.forumTagTextC,
    "--forum-tag-bg-l": spec.forumTagBgL ?? "0.93",
    "--forum-tag-bg-c": spec.forumTagBgC ?? "0.03",
    ...spec.extra,
  }
}

export interface LegacySlotSvgs {
  readonly ambient: string
  readonly motif: string
}

export interface LegacyPartnerSeed {
  readonly tokens: LegacyPackSeedTokens
  readonly slots: {
    readonly sidebar: () => LegacySlotSvgs
    readonly conversation: () => LegacySlotSvgs
    readonly invite: () => LegacySlotSvgs
  }
}

type MaskStop = { readonly offset: string; readonly opacity: number }

type AmbientMaskSpec =
  | {
      readonly kind: "linear"
      readonly colorVar: string
      readonly stops: readonly MaskStop[]
      readonly coords?: {
        readonly x1: string
        readonly y1: string
        readonly x2: string
        readonly y2: string
        readonly gradientUnits: "userSpaceOnUse"
      }
    }
  | {
      readonly kind: "radial"
      readonly colorVar: string
      readonly stops: readonly MaskStop[]
      readonly cx: string
      readonly cy: string
      readonly r: string
    }

export interface AmbientSvgOptions {
  readonly idPrefix: string
  readonly viewBox: string
  readonly preserveAspectRatio: string
  readonly gridSize: number
  readonly gridStroke: string
  readonly gridStrokeWidth: string
  readonly gridRect?: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
  readonly mask: AmbientMaskSpec
  readonly extraDefs?: string
  readonly beforeGrid?: string
  readonly afterGrid?: string
}

function renderStops(colorVar: string, stops: readonly MaskStop[]): string {
  return stops
    .map(
      (s) =>
        `<stop offset="${s.offset}" stop-color="${colorVar}" stop-opacity="${s.opacity}"/>`,
    )
    .join("")
}

export function buildAmbientSvg(opts: AmbientSvgOptions): string {
  const parts = opts.viewBox.split(" ").map(Number)
  const rect = opts.gridRect ?? { x: 0, y: 0, width: parts[2]!, height: parts[3]! }
  const gridId = `${opts.idPrefix}-grid`
  const maskGradId = `${opts.idPrefix}-mask-grad`
  const maskId = `${opts.idPrefix}-mask`

  const maskGrad =
    opts.mask.kind === "linear"
      ? opts.mask.coords
        ? [
            `<linearGradient id="${maskGradId}" x1="${opts.mask.coords.x1}"`,
            ` y1="${opts.mask.coords.y1}" x2="${opts.mask.coords.x2}"`,
            ` y2="${opts.mask.coords.y2}"`,
            ` gradientUnits="${opts.mask.coords.gradientUnits}">`,
            renderStops(opts.mask.colorVar, opts.mask.stops),
            "</linearGradient>",
          ].join("")
        : [
            `<linearGradient id="${maskGradId}" x1="0" y1="0" x2="0" y2="1">`,
            renderStops(opts.mask.colorVar, opts.mask.stops),
            "</linearGradient>",
          ].join("")
      : [
          `<radialGradient id="${maskGradId}" cx="${opts.mask.cx}"`,
          ` cy="${opts.mask.cy}" r="${opts.mask.r}">`,
          renderStops(opts.mask.colorVar, opts.mask.stops),
          "</radialGradient>",
        ].join("")

  return [
    `<svg viewBox="${opts.viewBox}"`,
    ` preserveAspectRatio="${opts.preserveAspectRatio}" fill="none">`,
    "<defs>",
    opts.extraDefs ?? "",
    `<pattern id="${gridId}" width="${opts.gridSize}"`,
    ` height="${opts.gridSize}" patternUnits="userSpaceOnUse">`,
    `<path d="M${opts.gridSize} 0H0V${opts.gridSize}"`,
    ` stroke="${opts.gridStroke}" stroke-width="${opts.gridStrokeWidth}"/>`,
    "</pattern>",
    maskGrad,
    `<mask id="${maskId}">`,
    `<rect x="${rect.x}" y="${rect.y}" width="${rect.width}"`,
    ` height="${rect.height}" fill="url(#${maskGradId})"/>`,
    "</mask>",
    "</defs>",
    opts.beforeGrid ?? "",
    `<rect x="${rect.x}" y="${rect.y}" width="${rect.width}"`,
    ` height="${rect.height}" fill="url(#${gridId})" mask="url(#${maskId})"/>`,
    opts.afterGrid ?? "",
    "</svg>",
  ].join("")
}

export function buildMotifSvg(
  viewBox: string,
  preserveAspectRatio: string,
  body: string,
): string {
  return [
    `<svg viewBox="${viewBox}"`,
    ` preserveAspectRatio="${preserveAspectRatio}" fill="none">`,
    body,
    "</svg>",
  ].join("")
}
