import {
  ALLOWED_PARTNER_THEME_TOKEN_KEYS,
  MAX_PARTNER_THEME_DECORATION_OPACITY,
  type PartnerThemeCatalogEntry,
  type PartnerThemeDecorationAnchor,
  type PartnerThemeDecorationFit,
  type PartnerThemeDecorationR2Image,
  type PartnerThemeObjectPosition,
  type PartnerThemeSwatch,
  type PartnerThemeTokenKey,
} from "../../../src/shared/src/community/partner-theme-pack"
import { AI_AGENTS_BERLIN_SEED } from "./ai-agents-berlin-seed"
import { AI_BUILDERS_SEED } from "./ai-builders-seed"
import { SF_BUILD_NIGHT_SEED } from "./sf-build-night-seed"
import type { LegacyPartnerSeed } from "./svg-helpers"

const ALLOWED_TOKEN_SET: ReadonlySet<string> = new Set(ALLOWED_PARTNER_THEME_TOKEN_KEYS)

export const LEGACY_PARTNER_PACK_IDS = [
  "ai-builders",
  "ai-agents-berlin",
  "sf-build-night",
] as const
export type LegacyPartnerPackId = (typeof LEGACY_PARTNER_PACK_IDS)[number]

export type LegacySlotName = "sidebar" | "conversation" | "invite"

export interface LegacyPackMeta {
  readonly id: LegacyPartnerPackId
  readonly label: string
  readonly description: string
  readonly sortOrder: number
  readonly swatch: PartnerThemeSwatch
}

export interface LegacySlotPlacement {
  readonly anchor: PartnerThemeDecorationAnchor
  readonly fit: PartnerThemeDecorationFit
  readonly position: PartnerThemeObjectPosition
  readonly ambientPosition: PartnerThemeObjectPosition
  readonly maxWidthPx?: number
}

export const LEGACY_PACK_META: Readonly<Record<LegacyPartnerPackId, LegacyPackMeta>> = {
  "ai-builders": {
    id: "ai-builders",
    label: "AI Builders",
    description: "Architectural canvas with geometric AI and Singapore Marina Bay backdrops.",
    sortOrder: 20,
    swatch: {
      light: {
        background: "#f7faff",
        sidebar: "#eef3fb",
        primary: "#132238",
        accent: "#2563eb",
        foreground: "#0c1424",
      },
      dark: {
        background: "#07090e",
        sidebar: "#030508",
        primary: "#4a9eff",
        accent: "#93c5fd",
        foreground: "#e8e8e6",
      },
    },
  },
  "ai-agents-berlin": {
    id: "ai-agents-berlin",
    label: "AI Agents Berlin",
    description: "Berlin Bauhaus exhibition poster palette with kinetic diagonal spectrum.",
    sortOrder: 30,
    swatch: {
      light: {
        background: "#f4f3ef",
        sidebar: "#eae8e2",
        primary: "#2d2de6",
        accent: "#a80fb3",
        foreground: "#0b0f2a",
      },
      dark: {
        background: "#090b12",
        sidebar: "#101322",
        primary: "#6372ff",
        accent: "#e122fe",
        foreground: "#f4f5fb",
      },
    },
  },
  "sf-build-night": {
    id: "sf-build-night",
    label: "SF Build Night",
    description: "Runware modular GPU studio and brutalist Founder Social Club aesthetic.",
    sortOrder: 40,
    swatch: {
      light: {
        background: "#f5f6f1",
        sidebar: "#ebede5",
        primary: "#1d7430",
        accent: "#8be07a",
        foreground: "#141512",
      },
      dark: {
        background: "#0e0f0f",
        sidebar: "#151716",
        primary: "#afff9f",
        accent: "#5ec454",
        foreground: "#f3f5f0",
      },
    },
  },
}

export const LEGACY_SLOT_PLACEMENTS: Readonly<
  Record<LegacyPartnerPackId, Readonly<Record<LegacySlotName, LegacySlotPlacement>>>
> = {
  "ai-builders": {
    sidebar: {
      anchor: "bottom",
      fit: "contain",
      position: "bottom",
      ambientPosition: "center",
    },
    conversation: {
      anchor: "right",
      fit: "contain",
      position: "right",
      ambientPosition: "center",
      maxWidthPx: 640,
    },
    invite: {
      anchor: "fill",
      fit: "cover",
      position: "center",
      ambientPosition: "center",
    },
  },
  "ai-agents-berlin": {
    sidebar: {
      anchor: "bottom",
      fit: "contain",
      position: "bottom-left",
      ambientPosition: "bottom",
    },
    conversation: {
      anchor: "fill",
      fit: "cover",
      position: "right",
      ambientPosition: "right",
    },
    invite: {
      anchor: "fill",
      fit: "cover",
      position: "center",
      ambientPosition: "center",
    },
  },
  "sf-build-night": {
    sidebar: {
      anchor: "bottom",
      fit: "contain",
      position: "bottom-left",
      ambientPosition: "bottom",
    },
    conversation: {
      anchor: "fill",
      fit: "cover",
      position: "right",
      ambientPosition: "right",
    },
    invite: {
      anchor: "fill",
      fit: "cover",
      position: "center",
      ambientPosition: "center",
    },
  },
}

export const LEGACY_PARTNER_SEEDS: Readonly<Record<LegacyPartnerPackId, LegacyPartnerSeed>> = {
  "ai-builders": AI_BUILDERS_SEED,
  "ai-agents-berlin": AI_AGENTS_BERLIN_SEED,
  "sf-build-night": SF_BUILD_NIGHT_SEED,
}

export interface LegacySlotAssetKeys {
  readonly motifLight: string
  readonly motifDark: string
  readonly ambientLight: string
  readonly ambientDark: string
}

function makeSlotKeys(packId: LegacyPartnerPackId, offset: number): LegacySlotAssetKeys {
  const hex = (n: number) => `${packId}/${n.toString(16).padStart(16, "0")}.webp`
  return {
    motifLight: hex(offset + 1),
    motifDark: hex(offset + 2),
    ambientLight: hex(offset + 3),
    ambientDark: hex(offset + 4),
  }
}

export const LEGACY_STORYBOOK_ASSET_KEYS: Readonly<
  Record<LegacyPartnerPackId, Readonly<Record<LegacySlotName, LegacySlotAssetKeys>>>
> = {
  "ai-builders": {
    sidebar: makeSlotKeys("ai-builders", 0x10),
    conversation: makeSlotKeys("ai-builders", 0x20),
    invite: makeSlotKeys("ai-builders", 0x30),
  },
  "ai-agents-berlin": {
    sidebar: makeSlotKeys("ai-agents-berlin", 0x10),
    conversation: makeSlotKeys("ai-agents-berlin", 0x20),
    invite: makeSlotKeys("ai-agents-berlin", 0x30),
  },
  "sf-build-night": {
    sidebar: makeSlotKeys("sf-build-night", 0x10),
    conversation: makeSlotKeys("sf-build-night", 0x20),
    invite: makeSlotKeys("sf-build-night", 0x30),
  },
}

export function extractLegacyPackTokens(packId: LegacyPartnerPackId): {
  readonly lightAll: Record<string, string>
  readonly darkAll: Record<string, string>
  readonly lightAllowed: Partial<Record<PartnerThemeTokenKey, string>>
  readonly darkAllowed: Partial<Record<PartnerThemeTokenKey, string>>
} {
  const seed = LEGACY_PARTNER_SEEDS[packId]
  const lightAll: Record<string, string> = { ...seed.tokens.light }
  const darkAll: Record<string, string> = { ...seed.tokens.light, ...seed.tokens.dark }
  const pickAllowed = (all: Record<string, string>) => {
    const out: Partial<Record<PartnerThemeTokenKey, string>> = {}
    for (const [k, v] of Object.entries(all)) {
      if (ALLOWED_TOKEN_SET.has(k)) out[k as PartnerThemeTokenKey] = v
    }
    return out
  }
  return {
    lightAll,
    darkAll,
    lightAllowed: pickAllowed(lightAll),
    darkAllowed: pickAllowed(darkAll),
  }
}

export function buildLegacySlotDecoration(
  packId: LegacyPartnerPackId,
  slot: LegacySlotName,
  keys: LegacySlotAssetKeys,
): PartnerThemeDecorationR2Image {
  const placement = LEGACY_SLOT_PLACEMENTS[packId][slot]
  const opacity = MAX_PARTNER_THEME_DECORATION_OPACITY
  return {
    type: "r2-image",
    assetKeyLight: keys.motifLight,
    assetKeyDark: keys.motifDark,
    ambientAssetKeyLight: keys.ambientLight,
    ambientAssetKeyDark: keys.ambientDark,
    ambientOpacityLight: opacity,
    ambientOpacityDark: opacity,
    anchor: placement.anchor,
    fit: placement.fit,
    position: placement.position,
    ambientPosition: placement.ambientPosition,
    ...(placement.maxWidthPx !== undefined ? { maxWidthPx: placement.maxWidthPx } : {}),
    opacityLight: opacity,
    opacityDark: opacity,
  }
}

export function buildLegacyPartnerStorybookEntry(
  packId: LegacyPartnerPackId,
  updatedAt = "2026-12-30T00:00:00.000Z",
): PartnerThemeCatalogEntry {
  const meta = LEGACY_PACK_META[packId]
  const tokens = extractLegacyPackTokens(packId)
  const keys = LEGACY_STORYBOOK_ASSET_KEYS[packId]
  return {
    id: meta.id,
    label: meta.label,
    description: meta.description,
    status: "active",
    sortOrder: meta.sortOrder,
    schemaVersion: 1,
    version: 1,
    updatedAt,
    config: {
      schemaVersion: 1,
      tokens: { light: tokens.lightAllowed, dark: tokens.darkAllowed },
      swatch: meta.swatch,
      decoration: {
        sidebar: buildLegacySlotDecoration(packId, "sidebar", keys.sidebar),
        conversation: buildLegacySlotDecoration(packId, "conversation", keys.conversation),
        invite: buildLegacySlotDecoration(packId, "invite", keys.invite),
      },
    },
  }
}
