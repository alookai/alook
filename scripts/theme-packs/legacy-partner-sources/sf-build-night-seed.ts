import {
  buildAmbientSvg,
  buildMotifSvg,
  type LegacyPartnerSeed,
  type LegacySlotSvgs,
} from "./svg-helpers"

const LIGHT_TOKENS: Readonly<Record<string, string>> = {
  "--background": "#f5f6f1",
  "--app-bg": "#f5f6f1",
  "--app-frame": "#e3e6dc",
  "--foreground": "#141512",
  "--card": "#ffffff",
  "--card-foreground": "#141512",
  "--popover": "#ffffff",
  "--popover-foreground": "#141512",
  "--paper": "#eff1ea",
  "--settings-frame": "#ebede5",
  "--primary": "#1d7430",
  "--primary-foreground": "#ffffff",
  "--secondary": "#e7eae0",
  "--secondary-foreground": "#141512",
  "--muted": "#ebede5",
  "--muted-foreground": "#52574b",
  "--accent": "#dff2da",
  "--accent-foreground": "#141512",
  "--link": "#186629",
  "--running-bots-accent": "#1d7430",
  "--destructive": "oklch(0.55 0.21 25)",
  "--warning": "oklch(0.6 0.14 70)",
  "--approval-pass": "oklch(0.5 0.15 155)",
  "--status-online": "oklch(0.56 0.17 145)",
  "--status-offline": "#686d62",
  "--inbox-unread": "#1d7430",
  "--inbox-unread-foreground": "#ffffff",
  "--border": "rgba(20, 21, 18, 0.13)",
  "--input": "rgba(20, 21, 18, 0.19)",
  "--ring": "#1d7430",
  "--radius": "0.625rem",
  "--shell-radius": "0.625rem",
  "--shell-edge-width": "1px",
  "--shell-edge-color": "rgba(20, 21, 18, 0.13)",
  "--surface-base": "#f5f6f1",
  "--surface-raised": "#ffffff",
  "--surface-recessed": "#ecefe6",
  "--surface-recessed-shadow": "none",
  "--surface-hover": "#e2eedf",
  "--surface-selected": "rgba(29, 116, 48, 0.11)",
  "--surface-border": "rgba(20, 21, 18, 0.13)",
  "--message-date-divider": "rgba(20, 21, 18, 0.12)",
  "--e1": "0 1px 3px rgba(20, 21, 18, 0.08)",
  "--e2": "0 12px 24px -8px rgba(20, 21, 18, 0.14)",
  "--shimmer": "rgba(20, 21, 18, 0.06)",
  "--shimmer-peak": "rgba(29, 116, 48, 0.12)",
  "--bubble-glow": "rgba(29, 116, 48, 0.18)",
  "--sidebar": "#ebede5",
  "--sidebar-foreground": "#141512",
  "--sidebar-primary": "#1d7430",
  "--sidebar-primary-foreground": "#ffffff",
  "--sidebar-accent": "rgba(29, 116, 48, 0.11)",
  "--sidebar-accent-foreground": "#141512",
  "--sidebar-border": "rgba(20, 21, 18, 0.11)",
  "--sidebar-ring": "#1d7430",
  "--code-block-bg": "#ecefe6",
  "--code-block-fg": "#141512",
  "--code-block-border": "rgba(20, 21, 18, 0.13)",
  "--diagram-bg": "#eff1ea",
  "--diagram-surface": "#ffffff",
  "--diagram-border": "rgba(20, 21, 18, 0.14)",
  "--diagram-text": "#141512",
  "--diagram-line": "#1d7430",
  "--forum-tag-text-l": "0.4",
  "--forum-tag-text-c": "0.12",
  "--forum-tag-bg-l": "0.93",
  "--forum-tag-bg-c": "0.03",
  "--sfbn-ink": "#f5f6f1",
  "--sfbn-lime": "#1d7430",
  "--sfbn-lime-led": "#8ee87c",
  "--sfbn-frame": "#141311",
  "--sfbn-grid-line": "rgba(20, 21, 18, 0.09)",
  "--sfbn-mask-white": "#ffffff",
}

const DARK_TOKENS: Readonly<Record<string, string>> = {
  "--background": "#0e0f0f",
  "--app-bg": "#0e0f0f",
  "--app-frame": "#090a0a",
  "--foreground": "#f3f5f0",
  "--card": "#1b1d1c",
  "--card-foreground": "#f3f5f0",
  "--popover": "#202321",
  "--popover-foreground": "#f3f5f0",
  "--paper": "#131514",
  "--settings-frame": "#121413",
  "--primary": "#afff9f",
  "--primary-foreground": "#111311",
  "--secondary": "#1e211f",
  "--secondary-foreground": "#f3f5f0",
  "--muted": "#161817",
  "--muted-foreground": "#969d94",
  "--accent": "#222921",
  "--accent-foreground": "#f3f5f0",
  "--link": "#9ef08d",
  "--running-bots-accent": "#afff9f",
  "--destructive": "oklch(0.704 0.191 22.216)",
  "--warning": "oklch(0.76 0.1 75)",
  "--approval-pass": "oklch(0.8 0.14 155)",
  "--status-online": "oklch(0.75 0.18 145)",
  "--status-offline": "#737971",
  "--inbox-unread": "#afff9f",
  "--inbox-unread-foreground": "#111311",
  "--border": "rgba(243, 245, 240, 0.12)",
  "--input": "rgba(243, 245, 240, 0.18)",
  "--ring": "#afff9f",
  "--shell-edge-color": "rgba(243, 245, 240, 0.12)",
  "--surface-base": "#0e0f0f",
  "--surface-raised": "#1b1d1c",
  "--surface-recessed": "#121413",
  "--surface-recessed-shadow": "none",
  "--surface-hover": "#212621",
  "--surface-selected": "rgba(175, 255, 159, 0.14)",
  "--surface-border": "rgba(243, 245, 240, 0.12)",
  "--message-date-divider": "rgba(243, 245, 240, 0.12)",
  "--e1": "0 1px 3px rgba(0, 0, 0, 0.45)",
  "--e2": "0 14px 32px -10px rgba(0, 0, 0, 0.65)",
  "--shimmer": "rgba(243, 245, 240, 0.06)",
  "--shimmer-peak": "rgba(175, 255, 159, 0.16)",
  "--bubble-glow": "rgba(175, 255, 159, 0.22)",
  "--sidebar": "#151716",
  "--sidebar-foreground": "#f3f5f0",
  "--sidebar-primary": "#afff9f",
  "--sidebar-primary-foreground": "#111311",
  "--sidebar-accent": "rgba(175, 255, 159, 0.14)",
  "--sidebar-accent-foreground": "#f3f5f0",
  "--sidebar-border": "rgba(243, 245, 240, 0.1)",
  "--sidebar-ring": "#afff9f",
  "--code-block-bg": "#161817",
  "--code-block-fg": "#f3f5f0",
  "--code-block-border": "rgba(243, 245, 240, 0.12)",
  "--diagram-bg": "#151716",
  "--diagram-surface": "#1b1d1c",
  "--diagram-border": "rgba(243, 245, 240, 0.14)",
  "--diagram-text": "#f3f5f0",
  "--diagram-line": "#afff9f",
  "--forum-tag-text-l": "0.84",
  "--forum-tag-text-c": "0.12",
  "--forum-tag-bg-l": "0.22",
  "--forum-tag-bg-c": "0.03",
  "--sfbn-ink": "#0e0f0f",
  "--sfbn-lime": "#afff9f",
  "--sfbn-lime-led": "#afff9f",
  "--sfbn-frame": "#f3f5f0",
  "--sfbn-grid-line": "rgba(175, 255, 159, 0.09)",
  "--sfbn-mask-white": "#ffffff",
}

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
