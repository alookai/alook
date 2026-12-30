import type {
  PartnerThemeCatalogEntry,
  PartnerThemeDecorationR2Image,
  PartnerThemePackConfigV1,
  PartnerThemeSwatch,
  PartnerThemeTokenMap,
} from "../../src/shared/src/community/partner-theme-pack"

export const NERDCONF_PACK_ID = "nerdconf" as const

export const NERDCONF_PACK_META = {
  id: NERDCONF_PACK_ID,
  label: "NERDCONF",
  description: "Obsidian and electric neon-green hackathon stage beams with architectural lockup.",
  sortOrder: 50,
} as const

export const NERDCONF_SWATCH: PartnerThemeSwatch = {
  light: {
    background: "#f4faf4",
    sidebar: "#e9f3e9",
    primary: "#0b6e1e",
    accent: "#22c55e",
    foreground: "#0c140d",
  },
  dark: {
    background: "#0d0e0d",
    sidebar: "#090b09",
    primary: "#18f02a",
    accent: "#12a820",
    foreground: "#f5f7f5",
  },
}

export const NERDCONF_TOKENS: {
  readonly light: PartnerThemeTokenMap
  readonly dark: PartnerThemeTokenMap
} = {
  light: {
    "--background": "#f4faf4",
    "--app-bg": "#f4faf4",
    "--app-frame": "#e2efe2",
    "--foreground": "#0c140d",
    "--card": "#ffffff",
    "--card-foreground": "#0c140d",
    "--popover": "#ffffff",
    "--popover-foreground": "#0c140d",
    "--paper": "#eef6ee",
    "--settings-frame": "#e9f3e9",
    "--primary": "#0b6e1e",
    "--primary-foreground": "#ffffff",
    "--secondary": "#e4f0e4",
    "--secondary-foreground": "#0c140d",
    "--muted": "#e0ece0",
    "--muted-foreground": "#435745",
    "--accent": "#d9f0dc",
    "--accent-foreground": "#0c140d",
    "--link": "#09631a",
    "--running-bots-accent": "#0b6e1e",
    "--border": "rgba(12, 20, 13, 0.13)",
    "--input": "rgba(12, 20, 13, 0.19)",
    "--ring": "#0b6e1e",
    "--radius": "0.625rem",
    "--shell-radius": "0.625rem",
    "--shell-edge-width": "1px",
    "--shell-edge-color": "rgba(12, 20, 13, 0.13)",
    "--surface-base": "#f4faf4",
    "--surface-raised": "#ffffff",
    "--surface-recessed": "#eaf3ea",
    "--surface-hover": "#dcefdc",
    "--surface-selected": "rgba(11, 110, 30, 0.12)",
    "--surface-border": "rgba(12, 20, 13, 0.13)",
    "--message-date-divider": "rgba(12, 20, 13, 0.12)",
    "--sidebar": "#e9f3e9",
    "--sidebar-foreground": "#0c140d",
    "--sidebar-primary": "#0b6e1e",
    "--sidebar-primary-foreground": "#ffffff",
    "--sidebar-accent": "#d8edd9",
    "--sidebar-accent-foreground": "#0c140d",
    "--sidebar-border": "rgba(12, 20, 13, 0.11)",
    "--sidebar-ring": "#0b6e1e",
    "--code-block-bg": "#eaf3ea",
    "--code-block-fg": "#0c140d",
    "--code-block-border": "rgba(11, 110, 30, 0.18)",
    "--diagram-bg": "#eef6ee",
    "--diagram-surface": "#ffffff",
    "--diagram-border": "rgba(11, 110, 30, 0.2)",
    "--diagram-text": "#0c140d",
    "--diagram-line": "#0b6e1e",
  },
  dark: {
    "--background": "#0d0e0d",
    "--app-bg": "#0d0e0d",
    "--app-frame": "#070907",
    "--foreground": "#f5f7f5",
    "--card": "#131713",
    "--card-foreground": "#f5f7f5",
    "--popover": "#161b16",
    "--popover-foreground": "#f5f7f5",
    "--paper": "#0f120f",
    "--settings-frame": "#0b0d0b",
    "--primary": "#18f02a",
    "--primary-foreground": "#080b08",
    "--secondary": "#1a211a",
    "--secondary-foreground": "#f5f7f5",
    "--muted": "#191f19",
    "--muted-foreground": "#95a695",
    "--accent": "#142616",
    "--accent-foreground": "#f5f7f5",
    "--link": "#38f54a",
    "--running-bots-accent": "#18f02a",
    "--border": "rgba(245, 247, 245, 0.12)",
    "--input": "rgba(245, 247, 245, 0.18)",
    "--ring": "#18f02a",
    "--radius": "0.625rem",
    "--shell-radius": "0.625rem",
    "--shell-edge-width": "1px",
    "--shell-edge-color": "rgba(245, 247, 245, 0.12)",
    "--surface-base": "#0d0e0d",
    "--surface-raised": "#141914",
    "--surface-recessed": "#090b09",
    "--surface-hover": "#162417",
    "--surface-selected": "rgba(24, 240, 42, 0.14)",
    "--surface-border": "rgba(245, 247, 245, 0.12)",
    "--message-date-divider": "rgba(245, 247, 245, 0.12)",
    "--sidebar": "#090b09",
    "--sidebar-foreground": "#f5f7f5",
    "--sidebar-primary": "#18f02a",
    "--sidebar-primary-foreground": "#080b08",
    "--sidebar-accent": "#142416",
    "--sidebar-accent-foreground": "#f5f7f5",
    "--sidebar-border": "rgba(245, 247, 245, 0.1)",
    "--sidebar-ring": "#18f02a",
    "--code-block-bg": "#101410",
    "--code-block-fg": "#f0f5f0",
    "--code-block-border": "rgba(24, 240, 42, 0.18)",
    "--diagram-bg": "#0f130f",
    "--diagram-surface": "#141914",
    "--diagram-border": "rgba(24, 240, 42, 0.22)",
    "--diagram-text": "#f5f7f5",
    "--diagram-line": "#18f02a",
  },
}

export interface NerdconfSlotAssetKeys {
  readonly conversationMotifLight: string
  readonly conversationMotifDark: string
  readonly conversationAmbientLight: string
  readonly conversationAmbientDark: string
  readonly sidebarMotifLight: string
  readonly sidebarMotifDark: string
  readonly sidebarAmbientLight: string
  readonly sidebarAmbientDark: string
  readonly inviteMotifLight: string
  readonly inviteMotifDark: string
  readonly inviteAmbientLight: string
  readonly inviteAmbientDark: string
}

export const NERDCONF_STORYBOOK_ASSET_KEYS: NerdconfSlotAssetKeys = {
  conversationMotifLight: "nerdconf/0000000000000001.webp",
  conversationMotifDark: "nerdconf/0000000000000002.webp",
  conversationAmbientLight: "nerdconf/0000000000000003.webp",
  conversationAmbientDark: "nerdconf/0000000000000004.webp",
  sidebarMotifLight: "nerdconf/0000000000000005.webp",
  sidebarMotifDark: "nerdconf/0000000000000006.webp",
  sidebarAmbientLight: "nerdconf/0000000000000007.webp",
  sidebarAmbientDark: "nerdconf/0000000000000008.webp",
  inviteMotifLight: "nerdconf/0000000000000009.webp",
  inviteMotifDark: "nerdconf/000000000000000a.webp",
  inviteAmbientLight: "nerdconf/000000000000000b.webp",
  inviteAmbientDark: "nerdconf/000000000000000c.webp",
}

export function buildNerdconfConfig(keys: NerdconfSlotAssetKeys): PartnerThemePackConfigV1 {
  const sidebar: PartnerThemeDecorationR2Image = {
    type: "r2-image",
    assetKeyLight: keys.sidebarMotifLight,
    assetKeyDark: keys.sidebarMotifDark,
    ambientAssetKeyLight: keys.sidebarAmbientLight,
    ambientAssetKeyDark: keys.sidebarAmbientDark,
    ambientOpacityLight: 0.22,
    ambientOpacityDark: 0.32,
    anchor: "bottom-left",
    fit: "contain",
    maxWidthPx: 220,
    opacityLight: 0.26,
    opacityDark: 0.32,
  }
  const conversation: PartnerThemeDecorationR2Image = {
    type: "r2-image",
    assetKeyLight: keys.conversationMotifLight,
    assetKeyDark: keys.conversationMotifDark,
    ambientAssetKeyLight: keys.conversationAmbientLight,
    ambientAssetKeyDark: keys.conversationAmbientDark,
    ambientOpacityLight: 0.22,
    ambientOpacityDark: 0.33,
    anchor: "bottom-right",
    fit: "contain",
    maxWidthPx: 340,
    opacityLight: 0.3,
    opacityDark: 0.34,
  }
  const invite: PartnerThemeDecorationR2Image = {
    type: "r2-image",
    assetKeyLight: keys.inviteMotifLight,
    assetKeyDark: keys.inviteMotifDark,
    ambientAssetKeyLight: keys.inviteAmbientLight,
    ambientAssetKeyDark: keys.inviteAmbientDark,
    ambientOpacityLight: 0.26,
    ambientOpacityDark: 0.35,
    anchor: "bottom-right",
    fit: "contain",
    maxWidthPx: 420,
    opacityLight: 0.32,
    opacityDark: 0.35,
  }
  return {
    schemaVersion: 1,
    tokens: NERDCONF_TOKENS,
    swatch: NERDCONF_SWATCH,
    decoration: { sidebar, conversation, invite },
  }
}

export function buildNerdconfCatalogEntry(
  keys: NerdconfSlotAssetKeys,
  updatedAt = "2026-12-30T00:00:00.000Z",
): PartnerThemeCatalogEntry {
  return {
    id: NERDCONF_PACK_META.id,
    label: NERDCONF_PACK_META.label,
    description: NERDCONF_PACK_META.description,
    status: "active",
    sortOrder: NERDCONF_PACK_META.sortOrder,
    schemaVersion: 1,
    version: 1,
    updatedAt,
    config: buildNerdconfConfig(keys),
  }
}

interface ModePalette {
  readonly beamBright: string
  readonly beamMid: string
  readonly ink: string
  readonly accent: string
  readonly hairline: string
  readonly beamCoreAlpha: number
  readonly beamSideAlpha: number
  readonly gridAlpha: number
}

const MODE_PALETTE: Record<"light" | "dark", ModePalette> = {
  light: {
    beamBright: "#15b83b",
    beamMid: "#0b6e1e",
    ink: "#0b6e1e",
    accent: "#095718",
    hairline: "#0b6e1e",
    beamCoreAlpha: 0.44,
    beamSideAlpha: 0.26,
    gridAlpha: 0.22,
  },
  dark: {
    beamBright: "#18f02a",
    beamMid: "#0db822",
    ink: "#eafeea",
    accent: "#18f02a",
    hairline: "#18f02a",
    beamCoreAlpha: 0.84,
    beamSideAlpha: 0.5,
    gridAlpha: 0.24,
  },
}

function buildSparklePath(cx: number, cy: number, r: number): string {
  const inner = r * 0.24
  return [
    `M ${cx} ${cy - r}`,
    `Q ${cx} ${cy - inner} ${cx + r} ${cy}`,
    `Q ${cx} ${cy + inner} ${cx} ${cy + r}`,
    `Q ${cx} ${cy + inner} ${cx - r} ${cy}`,
    `Q ${cx} ${cy - inner} ${cx} ${cy - r} Z`,
  ].join(" ")
}

function buildHeaderLockupSvgGroup(p: ModePalette): string {
  return [
    /* Tiny minimalist line-art UFO matching nerdconf.com header proportion */
    '<g data-part="mini-ufo">',
    `  <path d="M -32 13 C -31 5.5 -17 5.5 -16 13" stroke="${p.ink}" stroke-width="1.5"`,
    '    stroke-opacity="0.72" fill="none"/>',
    `  <ellipse cx="-24" cy="14.2" rx="17" ry="3.1" stroke="${p.ink}" stroke-width="1.5"`,
    '    stroke-opacity="0.78" fill="none"/>',
    `  <path d="M -33.5 16.4 Q -24 21.5 -14.5 16.4" stroke="${p.ink}" stroke-width="1.35"`,
    '    stroke-opacity="0.65" fill="none"/>',
    `  <circle cx="-28.8" cy="17.2" r="1.15" fill="${p.accent}" fill-opacity="0.82"/>`,
    `  <circle cx="-24" cy="18.1" r="1.2" fill="${p.accent}" fill-opacity="0.82"/>`,
    `  <circle cx="-19.2" cy="17.2" r="1.15" fill="${p.accent}" fill-opacity="0.82"/>`,
    `  <path d="${buildSparklePath(-38, 6.2, 2.7)}" fill="${p.accent}" fill-opacity="0.78"/>`,
    `  <path d="${buildSparklePath(-10.5, 20.5, 2.2)}" fill="${p.accent}" fill-opacity="0.72"/>`,
    "</g>",
    /* Deterministic bold geometric NERD letterforms (zero system-font variance) */
    `<g fill="${p.ink}" fill-opacity="0.62">`,
    '  <path d="M 0 0 H 7.2 L 17.4 17.8 V 0 H 23.8 V 28 H 16.6 L 6.4 10.2 V 28 H 0 Z"/>',
    '  <path d="M 28.5 0 H 49 V 5.8 H 34.8 V 11 H 46.8 V 16.4 H 34.8 V 22.2 H 49 V 28 H 28.5 Z"/>',
    '  <path fill-rule="evenodd" d="M 53.5 0 H 68 C 73.6 0 76.2 3.2 76.2 8.4 C 76.2 12.6 74.1 15.2 70.3 16.4',
    '    L 76.6 28 H 69.4 L 63.8 17.4 H 59.8 V 28 H 53.5 Z M 59.8 5.6 V 12.1 H 67.3',
    '    C 69.2 12.1 70 10.9 70 8.8 C 70 6.8 69.2 5.6 67.3 5.6 Z"/>',
    '  <path fill-rule="evenodd" d="M 80.5 0 H 93.6 C 100.6 0 104.2 5 104.2 14 C 104.2 23 100.6 28 93.6 28',
    '    H 80.5 Z M 86.8 5.8 V 22.2 H 93.1 C 96.3 22.2 97.7 19.6 97.7 14 C 97.7 8.4 96.3 5.8 93.1 5.8 Z"/>',
    "</g>",
    /* Double-ruled geometric CONF lockup matching nerdconf.com header */
    `<g stroke="${p.ink}" stroke-opacity="0.62" fill="none" stroke-linecap="round" stroke-linejoin="round">`,
    `  <line x1="112" y1="1.6" x2="216" y2="1.6" stroke="${p.accent}" stroke-opacity="0.68" stroke-width="1.6"/>`,
    `  <line x1="112" y1="26.4" x2="216" y2="26.4" stroke="${p.accent}" stroke-opacity="0.68" stroke-width="1.6"/>`,
    '  <path d="M 134.5 10.4 C 132.5 7.9 129.2 7.1 124.8 7.1 C 118.4 7.1 115 10.1 115 14',
    '    C 115 17.9 118.4 20.9 124.8 20.9 C 129.2 20.9 132.5 20.1 134.5 17.6" stroke-width="2.6"/>',
    '  <rect x="141" y="7.1" width="21.5" height="13.8" rx="6.9" stroke-width="2.6"/>',
    '  <path d="M 169 20.9 V 7.1 L 188.5 20.9 V 7.1" stroke-width="2.6"/>',
    '  <path d="M 213.5 7.1 H 196 V 20.9 M 196 14 H 210.5" stroke-width="2.6"/>',
    "</g>",
  ].join("\n")
}

function buildSidebarMotifSvg(mode: "light" | "dark"): string {
  const p = MODE_PALETTE[mode]
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="260" height="420" viewBox="0 0 260 420" fill="none">',
    "<defs>",
    '  <linearGradient id="sbSlash" x1="0" y1="1" x2="1" y2="0">',
    `    <stop offset="0%" stop-color="${p.beamBright}" stop-opacity="0.46"/>`,
    `    <stop offset="55%" stop-color="${p.beamMid}" stop-opacity="0.16"/>`,
    `    <stop offset="100%" stop-color="${p.beamMid}" stop-opacity="0"/>`,
    "  </linearGradient>",
    "</defs>",
    '<polygon points="-16,420 156,248 188,248 16,420" fill="url(#sbSlash)"/>',
    `<line x1="20" y1="420" x2="196" y2="244" stroke="${p.hairline}" stroke-opacity="0.34" stroke-width="1"/>`,
    `<g stroke="${p.hairline}" stroke-opacity="0.32" stroke-width="0.9">`,
    '  <path d="M 18 332 H 30 M 24 326 V 338"/>',
    '  <line x1="18" y1="388" x2="118" y2="388"/>',
    '  <line x1="18" y1="396" x2="72" y2="396" stroke-opacity="0.22"/>',
    "</g>",
    "</svg>",
  ].join("\n")
}

function buildCornerWatermarkSvg(
  mode: "light" | "dark",
  variant: "conversation" | "invite",
): string {
  const p = MODE_PALETTE[mode]
  const w = variant === "invite" ? 520 : 440
  const h = variant === "invite" ? 280 : 240
  const lockupX = variant === "invite" ? 236 : 186
  const lockupY = variant === "invite" ? 182 : 156
  const lockupScale = variant === "invite" ? 1.12 : 0.96
  const railX = w - 26

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none">`,
    "<defs>",
    '  <linearGradient id="cornerSlash" x1="0" y1="1" x2="1" y2="0">',
    `    <stop offset="0%" stop-color="${p.beamBright}" stop-opacity="0.32"/>`,
    `    <stop offset="56%" stop-color="${p.beamMid}" stop-opacity="0.1"/>`,
    `    <stop offset="100%" stop-color="${p.beamMid}" stop-opacity="0"/>`,
    "  </linearGradient>",
    "</defs>",
    /* Architectural diagonal stage beam hairline & framing */
    `<polygon points="${w - 252},${h} ${w},${h - 216} ${w},${h - 156} ${w - 192},${h}" fill="url(#cornerSlash)"/>`,
    `<line x1="${w - 282}" y1="${h}" x2="${w}" y2="${h - 238}" stroke="${p.hairline}"`,
    '  stroke-opacity="0.3" stroke-width="1"/>',
    `<g stroke="${p.hairline}" stroke-opacity="0.28" stroke-width="0.9">`,
    `  <line x1="${railX}" y1="24" x2="${railX}" y2="${h - 24}"/>`,
    `  <line x1="${railX - 5}" y1="52" x2="${railX + 5}" y2="52"/>`,
    `  <line x1="${railX - 5}" y1="108" x2="${railX + 5}" y2="108"/>`,
    `  <line x1="${railX - 5}" y1="164" x2="${railX + 5}" y2="164"/>`,
    `  <path d="M ${railX - 24} 24 H ${railX - 14} M ${railX - 19} 19 V 29"/>`,
    `  <line x1="${lockupX - 44}" y1="${lockupY + 42}" x2="${railX - 12}" y2="${lockupY + 42}"`,
    '    stroke-opacity="0.22"/>',
    "</g>",
    `<g transform="translate(${lockupX} ${lockupY}) scale(${lockupScale})">`,
    buildHeaderLockupSvgGroup(p),
    "</g>",
    "</svg>",
  ].join("\n")
}

function buildAuroraAmbientSvg(mode: "light" | "dark", variant: "conversation" | "sidebar" | "invite"): string {
  const p = MODE_PALETTE[mode]
  if (variant === "sidebar") {
    return [
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="760" viewBox="0 0 320 760" fill="none">',
      "<defs>",
      '  <pattern id="sbGrid" width="28" height="28" patternUnits="userSpaceOnUse">',
      `    <path d="M 28 0 H 0 V 28" stroke="${p.hairline}" stroke-opacity="${p.gridAlpha}" stroke-width="0.75"/>`,
      "  </pattern>",
      '  <linearGradient id="sbGridMask" x1="0" y1="0" x2="0" y2="1">',
      '    <stop offset="0%" stop-color="#ffffff" stop-opacity="0.06"/>',
      '    <stop offset="55%" stop-color="#ffffff" stop-opacity="0.34"/>',
      '    <stop offset="100%" stop-color="#ffffff" stop-opacity="0.78"/>',
      "  </linearGradient>",
      '  <mask id="sbMask"><rect width="320" height="760" fill="url(#sbGridMask)"/></mask>',
      '  <radialGradient id="sbBeam" cx="50%" cy="50%" r="50%">',
      `    <stop offset="0%" stop-color="${p.beamBright}" stop-opacity="${p.beamCoreAlpha}"/>`,
      `    <stop offset="50%" stop-color="${p.beamMid}" stop-opacity="${(p.beamSideAlpha * 0.72).toFixed(2)}"/>`,
      `    <stop offset="100%" stop-color="${p.beamMid}" stop-opacity="0"/>`,
      "  </radialGradient>",
      "</defs>",
      '<rect width="320" height="760" fill="url(#sbGrid)" mask="url(#sbMask)"/>',
      '<ellipse cx="148" cy="430" rx="146" ry="430" transform="rotate(14 148 430)" fill="url(#sbBeam)"/>',
      '<ellipse cx="42" cy="650" rx="164" ry="145" fill="url(#sbBeam)" opacity="0.68"/>',
      "</svg>",
    ].join("\n")
  }

  const boost = variant === "invite" ? 1.08 : 1
  const mainAlpha = Math.min(1, p.beamCoreAlpha * boost).toFixed(2)
  const midAlpha = Math.min(1, p.beamSideAlpha * 0.72 * boost).toFixed(2)
  const sideAlpha = Math.min(1, p.beamSideAlpha * boost).toFixed(2)
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800" fill="none">',
    "<defs>",
    '  <pattern id="cvGrid" width="44" height="44" patternUnits="userSpaceOnUse">',
    `    <path d="M 44 0 H 0 V 44" stroke="${p.hairline}" stroke-opacity="${p.gridAlpha}" stroke-width="0.75"/>`,
    "  </pattern>",
    '  <radialGradient id="cvGridFade" cx="76%" cy="72%" r="54%">',
    '    <stop offset="0%" stop-color="#ffffff" stop-opacity="0.72"/>',
    '    <stop offset="65%" stop-color="#ffffff" stop-opacity="0.18"/>',
    '    <stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>',
    "  </radialGradient>",
    '  <mask id="cvMask"><rect width="1200" height="800" fill="url(#cvGridFade)"/></mask>',
    '  <radialGradient id="heroBeam" cx="50%" cy="50%" r="50%">',
    `    <stop offset="0%" stop-color="${p.beamBright}" stop-opacity="${mainAlpha}"/>`,
    `    <stop offset="48%" stop-color="${p.beamMid}" stop-opacity="${midAlpha}"/>`,
    `    <stop offset="100%" stop-color="${p.beamMid}" stop-opacity="0"/>`,
    "  </radialGradient>",
    '  <radialGradient id="cornerGlow" cx="50%" cy="50%" r="50%">',
    `    <stop offset="0%" stop-color="${p.beamBright}" stop-opacity="${sideAlpha}"/>`,
    `    <stop offset="56%" stop-color="${p.beamMid}" stop-opacity="${(Number(sideAlpha) * 0.35).toFixed(2)}"/>`,
    `    <stop offset="100%" stop-color="${p.beamMid}" stop-opacity="0"/>`,
    "  </radialGradient>",
    "</defs>",
    '<rect width="1200" height="800" fill="url(#cvGrid)" mask="url(#cvMask)"/>',
    '<ellipse cx="660" cy="440" rx="250" ry="590" transform="rotate(22 660 440)" fill="url(#heroBeam)"/>',
    '<ellipse cx="56" cy="110" rx="260" ry="220" fill="url(#cornerGlow)"/>',
    '<ellipse cx="1080" cy="700" rx="320" ry="250" fill="url(#cornerGlow)"/>',
    "</svg>",
  ].join("\n")
}

export interface NerdconfRenderedSlotSvgs {
  readonly key: keyof NerdconfSlotAssetKeys
  readonly fileName: string
  readonly svg: string
}

export function buildNerdconfSlotSvgs(): readonly NerdconfRenderedSlotSvgs[] {
  return [
    {
      key: "conversationMotifLight",
      fileName: "conversation-motif-light",
      svg: buildCornerWatermarkSvg("light", "conversation"),
    },
    {
      key: "conversationMotifDark",
      fileName: "conversation-motif-dark",
      svg: buildCornerWatermarkSvg("dark", "conversation"),
    },
    {
      key: "conversationAmbientLight",
      fileName: "conversation-ambient-light",
      svg: buildAuroraAmbientSvg("light", "conversation"),
    },
    {
      key: "conversationAmbientDark",
      fileName: "conversation-ambient-dark",
      svg: buildAuroraAmbientSvg("dark", "conversation"),
    },
    {
      key: "sidebarMotifLight",
      fileName: "sidebar-motif-light",
      svg: buildSidebarMotifSvg("light"),
    },
    {
      key: "sidebarMotifDark",
      fileName: "sidebar-motif-dark",
      svg: buildSidebarMotifSvg("dark"),
    },
    {
      key: "sidebarAmbientLight",
      fileName: "sidebar-ambient-light",
      svg: buildAuroraAmbientSvg("light", "sidebar"),
    },
    {
      key: "sidebarAmbientDark",
      fileName: "sidebar-ambient-dark",
      svg: buildAuroraAmbientSvg("dark", "sidebar"),
    },
    {
      key: "inviteMotifLight",
      fileName: "invite-motif-light",
      svg: buildCornerWatermarkSvg("light", "invite"),
    },
    {
      key: "inviteMotifDark",
      fileName: "invite-motif-dark",
      svg: buildCornerWatermarkSvg("dark", "invite"),
    },
    {
      key: "inviteAmbientLight",
      fileName: "invite-ambient-light",
      svg: buildAuroraAmbientSvg("light", "invite"),
    },
    {
      key: "inviteAmbientDark",
      fileName: "invite-ambient-dark",
      svg: buildAuroraAmbientSvg("dark", "invite"),
    },
  ]
}
