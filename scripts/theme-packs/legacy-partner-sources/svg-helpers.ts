export interface LegacyPackSeedTokens {
  readonly light: Readonly<Record<string, string>>
  readonly dark: Readonly<Record<string, string>>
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
