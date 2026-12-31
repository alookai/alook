import {
  buildAmbientSvg,
  buildLegacyPartnerTokens,
  buildMotifSvg,
  type LegacyPartnerSeed,
  type LegacySlotSvgs,
} from "./svg-helpers"

const LIGHT_TOKENS = buildLegacyPartnerTokens("light", {
  background: "#f4f3ef",
  appFrame: "#e3e1da",
  foreground: "#0b0f2a",
  card: "#ffffff",
  paper: "#efeee9",
  primary: "#2d2de6",
  primaryForeground: "#ffffff",
  secondary: "#e6e5de",
  muted: "#eae8e2",
  mutedForeground: "#505570",
  accent: "#e4e3f6",
  link: "#2626cc",
  statusOffline: "#686d84",
  border: "rgba(11, 15, 42, 0.12)",
  input: "rgba(11, 15, 42, 0.18)",
  radius: "0.625rem",
  surfaceRecessed: "#ecebe5",
  recessedShadow: "none",
  surfaceHover: "#e4e3f2",
  surfaceSelected: "rgba(45, 45, 230, 0.11)",
  e1: "0 1px 3px rgba(11, 15, 42, 0.08)",
  e2: "0 12px 24px -8px rgba(11, 15, 42, 0.14)",
  shimmer: "rgba(11, 15, 42, 0.06)",
  shimmerPeak: "rgba(45, 45, 230, 0.11)",
  bubbleGlow: "rgba(45, 45, 230, 0.18)",
  sidebar: "#eae8e2",
  sidebarBorder: "rgba(11, 15, 42, 0.1)",
  codeBlockBg: "#ecebe5",
  diagramBorder: "rgba(11, 15, 42, 0.14)",
  forumTagTextL: "0.4",
  forumTagTextC: "0.14",
  extra: {
    "--aab-ink": "#f4f3ef",
    "--aab-spec-1": "#0000ff",
    "--aab-spec-2": "#7c01fc",
    "--aab-spec-3": "#fa07ff",
    "--aab-spec-4": "#57a8f5",
    "--aab-spec-5": "#24fffc",
    "--aab-cobalt": "#2d2de6",
    "--aab-magenta": "#a80fb3",
    "--aab-teal": "#00727f",
    "--aab-hairline": "rgba(11, 15, 42, 0.11)",
    "--aab-ribbon-fill": "#0b0f2a",
    "--aab-mask-white": "#ffffff",
  },
})

const DARK_TOKENS = buildLegacyPartnerTokens("dark", {
  background: "#090b12",
  appFrame: "#06080e",
  foreground: "#f4f5fb",
  card: "#14182b",
  popover: "#171c32",
  paper: "#0d101b",
  settingsFrame: "#0c0f1b",
  primary: "#6372ff",
  primaryForeground: "#080a14",
  secondary: "#171c32",
  muted: "#111526",
  mutedForeground: "#9aa0be",
  accent: "#1c2240",
  link: "#7b8cff",
  statusOffline: "#787e99",
  border: "rgba(244, 245, 251, 0.12)",
  input: "rgba(244, 245, 251, 0.18)",
  surfaceRecessed: "#0c0f1a",
  recessedShadow: "none",
  surfaceHover: "#1b213d",
  surfaceSelected: "rgba(99, 114, 255, 0.2)",
  e1: "0 1px 3px rgba(0, 0, 0, 0.45)",
  e2: "0 14px 32px -10px rgba(0, 0, 0, 0.65)",
  shimmer: "rgba(244, 245, 251, 0.06)",
  shimmerPeak: "rgba(99, 114, 255, 0.18)",
  bubbleGlow: "rgba(99, 114, 255, 0.26)",
  sidebar: "#101322",
  sidebarBorder: "rgba(244, 245, 251, 0.1)",
  codeBlockBg: "#101426",
  diagramBg: "#0f1324",
  diagramBorder: "rgba(244, 245, 251, 0.14)",
  forumTagTextL: "0.8",
  forumTagTextC: "0.13",
  forumTagBgL: "0.23",
  forumTagBgC: "0.04",
  extra: {
    "--aab-ink": "#090b12",
    "--aab-spec-1": "#0000ff",
    "--aab-spec-2": "#7c01fc",
    "--aab-spec-3": "#fa07ff",
    "--aab-spec-4": "#57a8f5",
    "--aab-spec-5": "#24fffc",
    "--aab-cobalt": "#5b6bff",
    "--aab-magenta": "#e122fe",
    "--aab-teal": "#24e1eb",
    "--aab-hairline": "rgba(154, 160, 190, 0.16)",
    "--aab-ribbon-fill": "#f4f5fb",
    "--aab-mask-white": "#ffffff",
  },
})

function bauhausStops(opacity: number): string {
  return [
    `<stop offset="0%" stop-color="var(--aab-spec-1)" stop-opacity="${opacity}"/>`,
    `<stop offset="38%" stop-color="var(--aab-spec-2)" stop-opacity="${opacity}"/>`,
    `<stop offset="50%" stop-color="var(--aab-spec-3)" stop-opacity="${opacity}"/>`,
    `<stop offset="71%" stop-color="var(--aab-spec-4)" stop-opacity="${opacity}"/>`,
    `<stop offset="100%" stop-color="var(--aab-spec-5)" stop-opacity="${opacity}"/>`,
  ].join("")
}

function buildSidebarSlot(): LegacySlotSvgs {
  const ambient = buildAmbientSvg({
    idPrefix: "aab-sb",
    viewBox: "0 0 260 640",
    preserveAspectRatio: "xMidYMax slice",
    gridSize: 26,
    gridStroke: "var(--aab-hairline)",
    gridStrokeWidth: "0.75",
    mask: {
      kind: "linear",
      colorVar: "var(--aab-mask-white)",
      stops: [
        { offset: "0%", opacity: 0.1 },
        { offset: "55%", opacity: 0.45 },
        { offset: "100%", opacity: 0.92 },
      ],
    },
  })

  const motif = buildMotifSvg(
    "0 0 260 640",
    "xMidYMax slice",
    [
      "<defs>",
      `<linearGradient id="aab-sb-spec" x1="0%" y1="100%" x2="100%" y2="0%">${bauhausStops(0.28)}</linearGradient>`,
      "</defs>",
      '<polygon points="-24,640 168,448 214,448 22,640" fill="url(#aab-sb-spec)"/>',
      '<polygon points="36,640 198,478 206,478 44,640" fill="var(--aab-cobalt)" fill-opacity="0.14"/>',
      '<polygon points="16,582 98,582 88,600 6,600" fill="var(--aab-ribbon-fill)" fill-opacity="0.06"',
      ' stroke="var(--aab-magenta)" stroke-opacity="0.22" stroke-width="0.85"/>',
      '<g stroke="var(--aab-cobalt)" stroke-opacity="0.24" stroke-width="0.85">',
      '<path d="M16 544 H28 M22 538 V550"/>',
      '<line x1="16" y1="616" x2="112" y2="616" stroke-opacity="0.18"/>',
      "</g>",
    ].join(""),
  )
  return { ambient, motif }
}

function buildConversationSlot(): LegacySlotSvgs {
  const ambient = buildAmbientSvg({
    idPrefix: "aab-cv",
    viewBox: "0 0 680 700",
    preserveAspectRatio: "xMaxYMid slice",
    gridSize: 44,
    gridStroke: "var(--aab-hairline)",
    gridStrokeWidth: "0.75",
    mask: {
      kind: "radial",
      colorVar: "var(--aab-mask-white)",
      cx: "72%",
      cy: "48%",
      r: "54%",
      stops: [
        { offset: "0%", opacity: 0.88 },
        { offset: "68%", opacity: 0.22 },
        { offset: "100%", opacity: 0 },
      ],
    },
    extraDefs: [
      '<radialGradient id="aab-cv-glow" cx="78%" cy="46%" r="48%">',
      '<stop offset="0%" stop-color="var(--aab-cobalt)" stop-opacity="0.06"/>',
      '<stop offset="55%" stop-color="var(--aab-magenta)" stop-opacity="0.03"/>',
      '<stop offset="100%" stop-color="var(--aab-ink)" stop-opacity="0"/>',
      "</radialGradient>",
    ].join(""),
    beforeGrid: '<rect x="0" y="0" width="680" height="700" fill="url(#aab-cv-glow)"/>',
  })

  const vTicks = [96, 184, 272, 360, 448, 536, 624]
    .map((y) => `<line x1="630" y1="${y}" x2="642" y2="${y}"/>`)
    .join("")
  const motif = buildMotifSvg(
    "0 0 680 700",
    "xMaxYMid slice",
    [
      "<defs>",
      `<linearGradient id="aab-cv-spec" x1="0%" y1="100%" x2="100%" y2="0%">${bauhausStops(0.14)}</linearGradient>`,
      "</defs>",
      '<polygon points="348,700 680,368 680,452 432,700" fill="url(#aab-cv-spec)"/>',
      '<line x1="316" y1="700" x2="680" y2="336" stroke="var(--aab-cobalt)"',
      ' stroke-opacity="0.16" stroke-width="1"/>',
      '<g transform="translate(364 256) rotate(-12)">',
      '<polygon points="16,0 248,0 232,46 0,46" fill="var(--aab-ribbon-fill)" fill-opacity="0.035"',
      ' stroke="var(--aab-cobalt)" stroke-opacity="0.18" stroke-width="0.9"/>',
      '<polygon points="44,58 228,58 214,96 30,96" fill="url(#aab-cv-spec)"',
      ' stroke="var(--aab-magenta)" stroke-opacity="0.2" stroke-width="0.9"/>',
      '<polygon points="10,108 210,108 196,144 -4,144" fill="none"',
      ' stroke="var(--aab-teal)" stroke-opacity="0.18" stroke-width="0.85" stroke-dasharray="4 4"/>',
      '<text x="26" y="29" fill="var(--aab-ribbon-fill)" fill-opacity="0.14"',
      ' font-family="var(--font-mono), ui-monospace, monospace" font-size="12"',
      ' font-weight="700" letter-spacing="0.22em">AI AGENTS</text>',
      '<text x="54" y="82" fill="var(--aab-cobalt)" fill-opacity="0.24"',
      ' font-family="var(--font-mono), ui-monospace, monospace" font-size="12"',
      ' font-weight="700" letter-spacing="0.26em">BERLIN</text>',
      "</g>",
      '<g stroke="var(--aab-hairline)" stroke-width="0.85">',
      '<line x1="636" y1="56" x2="636" y2="644"/>',
      vTicks,
      '<path d="M604 56 H616 M610 50 V62 M604 644 H616 M610 638 V650"',
      ' stroke="var(--aab-cobalt)" stroke-opacity="0.22"/>',
      "</g>",
    ].join(""),
  )
  return { ambient, motif }
}

function buildInviteSlot(): LegacySlotSvgs {
  const ambient = buildAmbientSvg({
    idPrefix: "aab-inv",
    viewBox: "0 0 1440 900",
    preserveAspectRatio: "xMidYMid slice",
    gridSize: 48,
    gridStroke: "var(--aab-hairline)",
    gridStrokeWidth: "0.9",
    mask: {
      kind: "radial",
      colorVar: "var(--aab-mask-white)",
      cx: "50%",
      cy: "48%",
      r: "58%",
      stops: [
        { offset: "0%", opacity: 0.86 },
        { offset: "72%", opacity: 0.24 },
        { offset: "100%", opacity: 0 },
      ],
    },
  })

  const corners =
    "M24 32 H40 M32 24 V40 M1400 32 H1416 M1408 24 V40 "
    + "M24 868 H40 M32 860 V876 M1400 868 H1416 M1408 860 V876"
  const motif = buildMotifSvg(
    "0 0 1440 900",
    "xMidYMid slice",
    [
      "<defs>",
      `<linearGradient id="aab-inv-spec" x1="0%" y1="100%" x2="100%" y2="0%">${bauhausStops(0.22)}</linearGradient>`,
      '<linearGradient id="aab-inv-spec-bold" x1="0%" y1="100%" x2="100%" y2="0%">',
      bauhausStops(0.34),
      "</linearGradient>",
      "</defs>",
      '<polygon points="-80,900 820,0 950,0 50,900" fill="url(#aab-inv-spec)"/>',
      '<polygon points="860,900 1440,320 1440,446 986,900" fill="url(#aab-inv-spec-bold)"/>',
      '<g transform="translate(88 140) rotate(-12)">',
      '<polygon points="18,0 286,0 268,54 0,54" fill="var(--aab-ribbon-fill)" fill-opacity="0.06"',
      ' stroke="var(--aab-cobalt)" stroke-opacity="0.28" stroke-width="1.1"/>',
      '<polygon points="48,68 256,68 240,108 32,108" fill="url(#aab-inv-spec-bold)"/>',
      "</g>",
      '<g transform="translate(1040 618) rotate(-12)">',
      '<polygon points="18,0 280,0 262,50 0,50" fill="var(--aab-ribbon-fill)" fill-opacity="0.06"',
      ' stroke="var(--aab-magenta)" stroke-opacity="0.28" stroke-width="1.1"/>',
      '<polygon points="44,62 240,62 224,96 28,96" fill="none"',
      ' stroke="var(--aab-teal)" stroke-opacity="0.34" stroke-width="1"/>',
      "</g>",
      '<g stroke="var(--aab-cobalt)" stroke-opacity="0.22" stroke-width="1">',
      '<rect x="32" y="32" width="1376" height="836" stroke-opacity="0.1"/>',
      `<path d="${corners}"/>`,
      "</g>",
    ].join(""),
  )
  return { ambient, motif }
}

export const AI_AGENTS_BERLIN_SEED: LegacyPartnerSeed = {
  tokens: { light: LIGHT_TOKENS, dark: DARK_TOKENS },
  slots: {
    sidebar: buildSidebarSlot,
    conversation: buildConversationSlot,
    invite: buildInviteSlot,
  },
}
