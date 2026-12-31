import {
  buildAmbientSvg,
  buildLegacyPartnerTokens,
  buildMotifSvg,
  type LegacyPartnerSeed,
  type LegacySlotSvgs,
} from "./svg-helpers"

const LIGHT_TOKENS = buildLegacyPartnerTokens("light", {
  background: "#f5f6f1",
  appFrame: "#e3e6dc",
  foreground: "#141512",
  card: "#ffffff",
  paper: "#eff1ea",
  primary: "#1d7430",
  primaryForeground: "#ffffff",
  secondary: "#e7eae0",
  muted: "#ebede5",
  mutedForeground: "#52574b",
  accent: "#dff2da",
  link: "#186629",
  statusOffline: "#686d62",
  border: "rgba(20, 21, 18, 0.13)",
  input: "rgba(20, 21, 18, 0.19)",
  radius: "0.625rem",
  surfaceRecessed: "#ecefe6",
  recessedShadow: "none",
  surfaceHover: "#e2eedf",
  surfaceSelected: "rgba(29, 116, 48, 0.11)",
  messageDateDivider: "rgba(20, 21, 18, 0.12)",
  e1: "0 1px 3px rgba(20, 21, 18, 0.08)",
  e2: "0 12px 24px -8px rgba(20, 21, 18, 0.14)",
  shimmer: "rgba(20, 21, 18, 0.06)",
  shimmerPeak: "rgba(29, 116, 48, 0.12)",
  bubbleGlow: "rgba(29, 116, 48, 0.18)",
  sidebar: "#ebede5",
  sidebarBorder: "rgba(20, 21, 18, 0.11)",
  codeBlockBg: "#ecefe6",
  diagramBorder: "rgba(20, 21, 18, 0.14)",
  forumTagTextL: "0.4",
  forumTagTextC: "0.12",
  extra: {
    "--sfbn-ink": "#f5f6f1",
    "--sfbn-lime": "#1d7430",
    "--sfbn-lime-led": "#8ee87c",
    "--sfbn-frame": "#141311",
    "--sfbn-grid-line": "rgba(20, 21, 18, 0.09)",
    "--sfbn-mask-white": "#ffffff",
  },
})

const DARK_TOKENS = buildLegacyPartnerTokens("dark", {
  background: "#0e0f0f",
  appFrame: "#090a0a",
  foreground: "#f3f5f0",
  card: "#1b1d1c",
  popover: "#202321",
  paper: "#131514",
  settingsFrame: "#121413",
  primary: "#afff9f",
  primaryForeground: "#111311",
  secondary: "#1e211f",
  muted: "#161817",
  mutedForeground: "#969d94",
  accent: "#222921",
  link: "#9ef08d",
  statusOffline: "#737971",
  border: "rgba(243, 245, 240, 0.12)",
  input: "rgba(243, 245, 240, 0.18)",
  surfaceRecessed: "#121413",
  recessedShadow: "none",
  surfaceHover: "#212621",
  surfaceSelected: "rgba(175, 255, 159, 0.14)",
  e1: "0 1px 3px rgba(0, 0, 0, 0.45)",
  e2: "0 14px 32px -10px rgba(0, 0, 0, 0.65)",
  shimmer: "rgba(243, 245, 240, 0.06)",
  shimmerPeak: "rgba(175, 255, 159, 0.16)",
  bubbleGlow: "rgba(175, 255, 159, 0.22)",
  sidebar: "#151716",
  sidebarBorder: "rgba(243, 245, 240, 0.1)",
  codeBlockBg: "#161817",
  diagramBg: "#151716",
  diagramBorder: "rgba(243, 245, 240, 0.14)",
  forumTagTextL: "0.84",
  forumTagTextC: "0.12",
  forumTagBgL: "0.22",
  forumTagBgC: "0.03",
  extra: {
    "--sfbn-ink": "#0e0f0f",
    "--sfbn-lime": "#afff9f",
    "--sfbn-lime-led": "#afff9f",
    "--sfbn-frame": "#f3f5f0",
    "--sfbn-grid-line": "rgba(175, 255, 159, 0.09)",
    "--sfbn-mask-white": "#ffffff",
  },
})

const RUNWARE_TILE_PATHS = [
  "M312.1,430h97.3c2.8,0,4.5-2.9,3.2-5.4l-49.2-92.7c-.6-1.2-1.9-1.9-3.2-1.9"
    + "h-97.1c-2.8,0-4.6,3-3.3,5.5l49.2,92.6c.6,1.2,1.8,1.9,3.1,1.9Z",
  "M79.4,215.5l49.2,92.6c.6,1.2,1.9,1.9,3.2,1.9h97.1c2.8,0,4.6-3,3.3-5.5"
    + "l-49.2-92.6c-.6-1.2-1.8-1.9-3.1-1.9h-97.1c-2.8,0-4.6,3-3.3,5.5Z",
  "M363.3,308.1l49.2-92.7c1.3-2.4-.5-5.4-3.2-5.4h-97.2c-1.3,0-2.6.7-3.2,1.9"
    + "l-49.2,92.7c-1.3,2.4.5,5.4,3.2,5.4h97.2c1.3,0,2.6-.7,3.2-1.9Z",
  "M412.3,184.5l-48.5-92.6c-.6-1.2-1.9-1.9-3.2-1.9h-218.2c-2.7,0-4.4,3-3.1,5.5"
    + "l48.5,92.6c.6,1.2,1.9,1.9,3.2,1.9h218.2c2.7,0,4.4-3,3.1-5.5Z",
] as const

function renderRunwareFourTileMark(
  transform: string,
  fillOpacity: number,
  strokeOpacity: number,
  strokeWidth: number,
): string {
  const paths = RUNWARE_TILE_PATHS.map((d) => `<path d="${d}"/>`).join("")
  return [
    `<g transform="${transform}" fill="var(--sfbn-lime)" fill-opacity="${fillOpacity}"`,
    ` stroke="var(--sfbn-lime)" stroke-opacity="${strokeOpacity}"`,
    ` stroke-width="${strokeWidth}" stroke-linejoin="round">`,
    paths,
    "</g>",
  ].join("")
}

function renderFscDoubleFrameStamp(transform: string, strokeOpacity: number): string {
  return [
    `<g transform="${transform}">`,
    '<rect x="0" y="0" width="88" height="88" fill="var(--sfbn-frame)" fill-opacity="0.04"',
    ` stroke="var(--sfbn-frame)" stroke-opacity="${strokeOpacity}" stroke-width="1.4"/>`,
    '<rect x="7" y="7" width="74" height="74" fill="none" stroke="var(--sfbn-frame)"',
    ` stroke-opacity="${strokeOpacity * 0.72}" stroke-width="0.9"/>`,
    '<text x="44" y="50" text-anchor="middle" fill="var(--sfbn-frame)"',
    ` fill-opacity="${strokeOpacity * 1.1}"`,
    ' font-family="var(--font-mono), ui-monospace, monospace" font-size="20"',
    ' font-weight="800" letter-spacing="0.14em">FSC</text>',
    "</g>",
  ].join("")
}

function buildSidebarSlot(): LegacySlotSvgs {
  const ambient = buildAmbientSvg({
    idPrefix: "sfbn-sb",
    viewBox: "0 0 260 640",
    preserveAspectRatio: "xMidYMax slice",
    gridSize: 24,
    gridStroke: "var(--sfbn-grid-line)",
    gridStrokeWidth: "0.75",
    mask: {
      kind: "linear",
      colorVar: "var(--sfbn-mask-white)",
      stops: [
        { offset: "0%", opacity: 0.12 },
        { offset: "56%", opacity: 0.46 },
        { offset: "100%", opacity: 0.92 },
      ],
    },
  })

  const motif = buildMotifSvg(
    "0 0 260 640",
    "xMidYMax slice",
    [
      "<defs>",
      '<linearGradient id="sfbn-sb-led" x1="0" y1="0" x2="0" y2="1">',
      '<stop offset="0%" stop-color="var(--sfbn-lime-led)" stop-opacity="0"/>',
      '<stop offset="55%" stop-color="var(--sfbn-lime-led)" stop-opacity="0.55"/>',
      '<stop offset="100%" stop-color="var(--sfbn-lime-led)" stop-opacity="0.12"/>',
      "</linearGradient>",
      "</defs>",
      '<rect x="0" y="340" width="3" height="260" fill="url(#sfbn-sb-led)"/>',
      renderRunwareFourTileMark("translate(12 468) scale(0.32)", 0.09, 0.28, 7),
      '<g stroke="var(--sfbn-frame)" stroke-opacity="0.2" stroke-width="0.85">',
      '<path d="M226 604 H242 M234 596 V612"/>',
      "</g>",
    ].join(""),
  )
  return { ambient, motif }
}

function buildConversationSlot(): LegacySlotSvgs {
  const ambient = buildAmbientSvg({
    idPrefix: "sfbn-cv",
    viewBox: "0 0 680 700",
    preserveAspectRatio: "xMaxYMid slice",
    gridSize: 36,
    gridStroke: "var(--sfbn-grid-line)",
    gridStrokeWidth: "0.75",
    mask: {
      kind: "radial",
      colorVar: "var(--sfbn-mask-white)",
      cx: "74%",
      cy: "48%",
      r: "54%",
      stops: [
        { offset: "0%", opacity: 0.88 },
        { offset: "70%", opacity: 0.22 },
        { offset: "100%", opacity: 0 },
      ],
    },
    extraDefs: [
      '<radialGradient id="sfbn-cv-glow" cx="76%" cy="46%" r="48%">',
      '<stop offset="0%" stop-color="var(--sfbn-lime)" stop-opacity="0.065"/>',
      '<stop offset="65%" stop-color="var(--sfbn-lime)" stop-opacity="0.02"/>',
      '<stop offset="100%" stop-color="var(--sfbn-ink)" stop-opacity="0"/>',
      "</radialGradient>",
    ].join(""),
    beforeGrid: '<rect x="0" y="0" width="680" height="700" fill="url(#sfbn-cv-glow)"/>',
  })

  const motif = buildMotifSvg(
    "0 0 680 700",
    "xMaxYMid slice",
    [
      renderRunwareFourTileMark("translate(332 178) scale(0.56)", 0.06, 0.22, 5.5),
      '<g stroke="var(--sfbn-frame)" stroke-opacity="0.16" stroke-width="0.85">',
      '<path d="M336 168 H350 M343 161 V175 M612 468 H626 M619 461 V475"/>',
      '<line x1="392" y1="507" x2="620" y2="507" stroke-opacity="0.14"/>',
      "</g>",
      '<rect x="340" y="505" width="44" height="3.5" fill="var(--sfbn-lime-led)" fill-opacity="0.52"/>',
      '<text x="340" y="525" fill="var(--sfbn-frame)" fill-opacity="0.28"',
      ' font-family="var(--font-mono), ui-monospace, monospace" font-size="8.5"',
      ' letter-spacing="0.14em">SF BUILD NIGHT · GPU STUDIO</text>',
    ].join(""),
  )
  return { ambient, motif }
}

function buildInviteSlot(): LegacySlotSvgs {
  const ambient = buildAmbientSvg({
    idPrefix: "sfbn-inv",
    viewBox: "0 0 1440 900",
    preserveAspectRatio: "xMidYMid slice",
    gridSize: 44,
    gridStroke: "var(--sfbn-grid-line)",
    gridStrokeWidth: "0.9",
    mask: {
      kind: "radial",
      colorVar: "var(--sfbn-mask-white)",
      cx: "50%",
      cy: "46%",
      r: "58%",
      stops: [
        { offset: "0%", opacity: 0.88 },
        { offset: "70%", opacity: 0.24 },
        { offset: "100%", opacity: 0 },
      ],
    },
    extraDefs: [
      '<radialGradient id="sfbn-inv-glow" cx="50%" cy="44%" r="52%">',
      '<stop offset="0%" stop-color="var(--sfbn-lime)" stop-opacity="0.14"/>',
      '<stop offset="56%" stop-color="var(--sfbn-lime)" stop-opacity="0.04"/>',
      '<stop offset="100%" stop-color="var(--sfbn-ink)" stop-opacity="0"/>',
      "</radialGradient>",
    ].join(""),
    beforeGrid: '<rect x="0" y="0" width="1440" height="900" fill="url(#sfbn-inv-glow)"/>',
  })

  const motif = buildMotifSvg(
    "0 0 1440 900",
    "xMidYMid slice",
    [
      '<g stroke="var(--sfbn-frame)" stroke-opacity="0.16" stroke-width="1.2">',
      '<rect x="28" y="28" width="1384" height="844"/>',
      '<rect x="38" y="38" width="1364" height="824" stroke-opacity="0.1"/>',
      "</g>",
      '<rect x="28" y="240" width="4" height="420" fill="var(--sfbn-lime-led)" fill-opacity="0.65"/>',
      '<rect x="1408" y="240" width="4" height="420" fill="var(--sfbn-lime-led)" fill-opacity="0.65"/>',
      renderFscDoubleFrameStamp("translate(86 84)", 0.3),
      renderRunwareFourTileMark("translate(1036 112) scale(0.58)", 0.11, 0.34, 5.5),
      renderRunwareFourTileMark("translate(84 534) scale(0.5)", 0.08, 0.26, 6),
      renderFscDoubleFrameStamp("translate(1266 728)", 0.24),
    ].join(""),
  )
  return { ambient, motif }
}

export const SF_BUILD_NIGHT_SEED: LegacyPartnerSeed = {
  tokens: { light: LIGHT_TOKENS, dark: DARK_TOKENS },
  slots: {
    sidebar: buildSidebarSlot,
    conversation: buildConversationSlot,
    invite: buildInviteSlot,
  },
}
