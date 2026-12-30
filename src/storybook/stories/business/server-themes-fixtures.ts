import type { PartnerThemeCatalogEntry } from "@alook/shared/partner-theme-pack"
import {
  LEGACY_PARTNER_PACK_IDS,
  buildLegacyPartnerStorybookEntry,
} from "../../../../scripts/theme-packs/legacy-partner-sources/preview-entries"
import {
  NERDCONF_STORYBOOK_ASSET_KEYS,
  buildNerdconfCatalogEntry,
} from "../../../../scripts/theme-packs/nerdconf-pack"
import { DEMO_MESSAGES } from "@/components/home/landing-interactive-shell-data"
import type { Msg, RenderMsg } from "@/lib/community/models/message"
import type { Category } from "@/lib/community/models/navigation"

export const SAMPLE_DB_PARTNER_PACK: PartnerThemeCatalogEntry = {
  id: "tokyo-ai-lab",
  label: "Tokyo AI Lab",
  description: "DB-driven partner theme with vermilion-indigo spectrum safe-zone backdrop.",
  status: "active",
  sortOrder: 50,
  schemaVersion: 1,
  version: 1,
  updatedAt: "2026-12-30T00:00:00.000Z",
  config: {
    schemaVersion: 1,
    tokens: {
      light: {
        "--background": "#faf8f5",
        "--app-bg": "#f2efe9",
        "--app-frame": "#ebe7df",
        "--foreground": "#17161a",
        "--card": "#ffffff",
        "--card-foreground": "#17161a",
        "--popover": "#ffffff",
        "--popover-foreground": "#17161a",
        "--primary": "#b83227",
        "--primary-foreground": "#ffffff",
        "--secondary": "#ede8df",
        "--secondary-foreground": "#17161a",
        "--muted": "#ede8df",
        "--muted-foreground": "#595560",
        "--accent": "#f3e6e2",
        "--accent-foreground": "#17161a",
        "--link": "#a62b21",
        "--border": "#ddd6cb",
        "--input": "#ddd6cb",
        "--ring": "#b83227",
        "--sidebar": "#f3efe7",
        "--sidebar-foreground": "#17161a",
        "--sidebar-primary": "#b83227",
        "--sidebar-primary-foreground": "#ffffff",
        "--sidebar-accent": "#ebe3d7",
        "--sidebar-accent-foreground": "#17161a",
        "--sidebar-border": "#ddd6cb",
        "--surface-base": "#f3efe7",
        "--surface-raised": "#ffffff",
        "--surface-recessed": "#ebe6dc",
        "--surface-hover": "#ebe3d7",
        "--surface-selected": "#f2dfda",
      },
      dark: {
        "--background": "#111115",
        "--app-bg": "#0b0b0e",
        "--app-frame": "#0b0b0e",
        "--foreground": "#f4f1ec",
        "--card": "#18181e",
        "--card-foreground": "#f4f1ec",
        "--popover": "#18181e",
        "--popover-foreground": "#f4f1ec",
        "--primary": "#ff6b57",
        "--primary-foreground": "#111115",
        "--secondary": "#22222a",
        "--secondary-foreground": "#f4f1ec",
        "--muted": "#22222a",
        "--muted-foreground": "#a6a2ad",
        "--accent": "#292124",
        "--accent-foreground": "#f4f1ec",
        "--link": "#ff8473",
        "--border": "#2c2c35",
        "--input": "#2c2c35",
        "--ring": "#ff6b57",
        "--sidebar": "#0d0d11",
        "--sidebar-foreground": "#f4f1ec",
        "--sidebar-primary": "#ff6b57",
        "--sidebar-primary-foreground": "#111115",
        "--sidebar-accent": "#1d1d24",
        "--sidebar-accent-foreground": "#f4f1ec",
        "--sidebar-border": "#26262f",
        "--surface-base": "#0d0d11",
        "--surface-raised": "#18181e",
        "--surface-recessed": "#15151a",
        "--surface-hover": "#1f1f27",
        "--surface-selected": "#2e1f22",
      },
    },
    swatch: {
      light: {
        background: "#faf8f5",
        sidebar: "#f3efe7",
        primary: "#b83227",
        accent: "#3b82f6",
        foreground: "#17161a",
      },
      dark: {
        background: "#111115",
        sidebar: "#0d0d11",
        primary: "#ff6b57",
        accent: "#60a5fa",
        foreground: "#f4f1ec",
      },
    },
    decoration: {
      sidebar: {
        type: "diagonal-spectrum",
        angleDeg: 135,
        stopsLight: ["#b83227", "#d97706", "#2563eb"],
        stopsDark: ["#ff6b57", "#f59e0b", "#60a5fa"],
        opacityLight: 0.22,
        opacityDark: 0.26,
        bandWidthPx: 88,
        anchor: "bottom-left",
      },
      conversation: {
        type: "diagonal-spectrum",
        angleDeg: 135,
        stopsLight: ["#b83227", "#e05a47", "#3b82f6"],
        stopsDark: ["#ff6b57", "#f97316", "#60a5fa"],
        opacityLight: 0.22,
        opacityDark: 0.26,
        bandWidthPx: 112,
        anchor: "bottom-right",
      },
      invite: {
        type: "diagonal-spectrum",
        angleDeg: 135,
        stopsLight: ["#b83227", "#e05a47", "#2563eb"],
        stopsDark: ["#ff6b57", "#f59e0b", "#60a5fa"],
        opacityLight: 0.22,
        opacityDark: 0.28,
        bandWidthPx: 120,
        anchor: "bottom-right",
      },
    },
  },
}

export const SAFE_ZONE_DEMO_MESSAGES: readonly RenderMsg[] = (
  DEMO_MESSAGES["demo-general"] ?? []
)
  .slice(0, 4)
  .map((msg) => ({ ...msg, grouped: false }))

export const SAFE_ZONE_PINNED_MESSAGES: readonly Msg[] = [
  {
    id: "pin-demo-1",
    seq: 1,
    type: "chat",
    authorId: "demo-gus",
    content: "Demo showcase starts at 18:00 — drop your repo links and live previews in #demo-stage.",
    createdAt: "2026-12-30T02:15:00.000Z",
    reactions: [],
  },
]

export const TOKYO_AI_CATEGORIES: Category[] = [
  {
    id: "tokyo-main",
    name: "Tokyo AI Lab",
    channels: [
      { id: "demo-general", name: "general", type: "text", active: true, unread: false },
      { id: "tokyo-demos", name: "demo-stage", type: "forum", active: false, unread: true, unarchivedPostCount: 7 },
      { id: "tokyo-releases", name: "releases", type: "text", active: false, unread: false },
    ],
  },
  {
    id: "tokyo-research",
    name: "Research",
    channels: [
      { id: "tokyo-evals", name: "agent-evals", type: "text", active: false, unread: true },
      { id: "tokyo-infra", name: "inference-ops", type: "text", active: false, unread: false },
    ],
  },
]

export const NERDCONF_DB_PARTNER_PACK: PartnerThemeCatalogEntry = buildNerdconfCatalogEntry(
  NERDCONF_STORYBOOK_ASSET_KEYS,
)

export const LEGACY_DB_PARTNER_PACKS: readonly PartnerThemeCatalogEntry[] =
  LEGACY_PARTNER_PACK_IDS.map((packId) => buildLegacyPartnerStorybookEntry(packId))

export const AI_BUILDERS_CATEGORIES: Category[] = [
  {
    id: "ab-main",
    name: "AI Builders",
    channels: [
      { id: "demo-general", name: "general", type: "text", active: true, unread: false },
      { id: "ab-demos", name: "ship-demos", type: "forum", active: false, unread: true, unarchivedPostCount: 14 },
      { id: "ab-singapore", name: "singapore-hub", type: "text", active: false, unread: false },
    ],
  },
  {
    id: "ab-engineering",
    name: "Engineering",
    channels: [
      { id: "ab-agents", name: "agent-patterns", type: "text", active: false, unread: true },
      { id: "ab-infra", name: "evals-and-infra", type: "text", active: false, unread: false },
    ],
  },
]

export const BERLIN_CATEGORIES: Category[] = [
  {
    id: "aab-main",
    name: "Hackathon",
    channels: [
      { id: "demo-general", name: "general", type: "text", active: true, unread: false },
      { id: "aab-demos", name: "demo-stage", type: "forum", active: false, unread: true, unarchivedPostCount: 11 },
      { id: "aab-announcements", name: "announcements", type: "text", active: false, unread: false },
    ],
  },
  {
    id: "aab-tracks",
    name: "Tracks",
    channels: [
      { id: "aab-voice", name: "voice-agents", type: "text", active: false, unread: true },
      { id: "aab-tools", name: "tool-calling", type: "text", active: false, unread: false },
    ],
  },
]

export const SF_BUILD_NIGHT_CATEGORIES: Category[] = [
  {
    id: "sfbn-main",
    name: "Build Night",
    channels: [
      { id: "demo-general", name: "general", type: "text", active: true, unread: false },
      {
        id: "sfbn-media",
        name: "runware-media-track",
        type: "forum",
        active: false,
        unread: true,
        unarchivedPostCount: 9,
      },
      { id: "sfbn-shipping", name: "ship-log", type: "text", active: false, unread: false },
    ],
  },
  {
    id: "sfbn-labs",
    name: "GPU Studio",
    channels: [
      { id: "sfbn-pipelines", name: "realtime-pipelines", type: "text", active: false, unread: true },
      { id: "sfbn-founders", name: "founder-demos", type: "text", active: false, unread: false },
    ],
  },
]

export const NERDCONF_CATEGORIES: Category[] = [
  {
    id: "nerdconf-main",
    name: "NERDCONF",
    channels: [
      { id: "demo-general", name: "general", type: "text", active: true, unread: false },
      { id: "nerdconf-builds", name: "ship-builds", type: "forum", active: false, unread: true, unarchivedPostCount: 14 },
      { id: "nerdconf-stage", name: "demo-stage", type: "text", active: false, unread: false },
    ],
  },
  {
    id: "nerdconf-tracks",
    name: "Hackathon",
    channels: [
      { id: "nerdconf-sponsors", name: "sponsor-challenges", type: "text", active: false, unread: true },
      { id: "nerdconf-office", name: "office-hours", type: "text", active: false, unread: false },
    ],
  },
]

export const FESTIVE_LIGHTS_CATEGORIES: Category[] = [
  {
    id: "festive-main",
    name: "Festive Studio",
    channels: [
      { id: "demo-general", name: "general", type: "text", active: true, unread: false },
      { id: "festive-launches", name: "launches", type: "forum", active: false, unread: true, unarchivedPostCount: 12 },
      { id: "festive-changelog", name: "changelog", type: "text", active: false, unread: false },
    ],
  },
  {
    id: "festive-workshop",
    name: "Workshop",
    channels: [
      { id: "festive-demos", name: "demo-stage", type: "text", active: false, unread: true },
      { id: "festive-ops", name: "deploy-ops", type: "text", active: false, unread: false },
    ],
  },
]
