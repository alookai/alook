import { describe, expect, it } from "vitest"
import {
  buildSpotlightAssetPublicUrl,
  collectSpotlightMediaAssetKeys,
  FEATURE_SPOTLIGHT_ID_RE,
  isFeatureSpotlightDismissAction,
  isFeatureSpotlightStatus,
  isIsoTimestampString,
  isValidSpotlightInternalPath,
  MAX_FEATURE_SPOTLIGHT_PAYLOAD_BYTES,
  parseFeatureSpotlightPayload,
  selectEligibleFeatureSpotlight,
  SPOTLIGHT_DIALOG_IDS,
  SPOTLIGHT_INTERNAL_PATHS,
  SPOTLIGHT_PANEL_IDS,
  SPOTLIGHT_SERVER_SETTINGS_TABS,
  SPOTLIGHT_USER_SETTINGS_TABS,
  validateFeatureSpotlightPayload,
  type FeatureSpotlightCatalogEntry,
  type FeatureSpotlightEligibilityContext,
  type FeatureSpotlightPayloadV1,
} from "./feature-spotlight"

const SAMPLE_PAYLOAD: FeatureSpotlightPayloadV1 = {
  schemaVersion: 1,
  platforms: ["web", "desktop"],
  minAccountAgeHours: 24,
  allowIfSentMessage: true,
  slides: [
    {
      headline: { en: "Server Themes", "zh-CN": "服务器主题" }, // cjk-fixture
      summary: { en: "Switch workspaces into curated palettes." },
      visual: { kind: "scene", sceneId: "partner-themes" },
      cta: {
        type: "open_server_settings",
        tab: "appearance",
        fallbackTab: "appearance",
        label: { en: "Try themes", "zh-CN": "试试主题" }, // cjk-fixture
      },
    },
    {
      headline: { en: "Silent Launch" },
      summary: { en: "Start quietly in the menu bar." },
      visual: {
        kind: "media",
        format: "webp",
        assetKeyLight: "rel-2612/0123456789abcdef.webp",
        assetKeyDark: "rel-2612/fedcba9876543210.webp",
        alt: { en: "Menu bar launch preview" },
      },
      cta: { type: "open_settings", tab: "startup", label: { en: "Enable at login" } },
    },
    {
      headline: { en: "Quick Jump" },
      summary: { en: "Jump across workspaces fast." },
      visual: { kind: "scene", sceneId: "desktop-silent-launch" },
      cta: { type: "open_dialog", dialogId: "quick-switcher", label: { en: "Open switcher" } },
    },
    {
      headline: { en: "Mobile Widgets" },
      summary: { en: "Track live updates from home screen." },
      visual: { kind: "scene", sceneId: "mobile-widgets" },
      cta: { type: "navigate_internal", path: "/download", label: { en: "Get mobile" } },
    },
  ],
}

function makeEntry(
  overrides: Partial<FeatureSpotlightCatalogEntry> = {},
): FeatureSpotlightCatalogEntry {
  return {
    id: "rel-2612",
    releaseVersion: "26.12",
    status: "active",
    priority: 100,
    schemaVersion: 1,
    publishedAt: "2026-12-30T00:00:00.000Z",
    expiresAt: "2027-01-15T00:00:00.000Z",
    version: 1,
    updatedAt: "2026-12-30T00:00:00.000Z",
    payload: SAMPLE_PAYLOAD,
    ...overrides,
  }
}

function makeContext(
  overrides: Partial<FeatureSpotlightEligibilityContext> = {},
): FeatureSpotlightEligibilityContext {
  return {
    nowMs: Date.parse("2026-12-31T12:00:00.000Z"),
    platform: "web",
    accountAgeMs: 48 * 3_600_000,
    hasSentMessage: false,
    dismissedIds: new Set<string>(),
    isOnboardingOpen: false,
    isComposerFocused: false,
    hasOpenDialogOrSheet: false,
    hasPendingInviteModal: false,
    isDocumentVisible: true,
    ...overrides,
  }
}

describe("feature spotlight pure-TS contract", () => {
  it("validates payloads, all 4 CTA primitives, localized text, media keys, and helper guards", () => {
    const parsed = parseFeatureSpotlightPayload(JSON.stringify(SAMPLE_PAYLOAD), "rel-2612")
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.slides).toHaveLength(4)
      expect(collectSpotlightMediaAssetKeys(parsed.data)).toEqual([
        "rel-2612/0123456789abcdef.webp",
        "rel-2612/fedcba9876543210.webp",
      ])
    }

    const withNone = validateFeatureSpotlightPayload({
      schemaVersion: 1,
      platforms: ["web", "web"],
      slides: [{
        headline: { en: "Clean Release" },
        summary: { en: "Simple update." },
        visual: { kind: "scene", sceneId: "mobile-widgets" },
        cta: { type: "none" },
      }],
    })
    expect(withNone.success).toBe(true)
    if (withNone.success) {
      expect(withNone.data.platforms).toEqual(["web"])
      expect(withNone.data.minAccountAgeHours).toBe(24)
      expect(withNone.data.allowIfSentMessage).toBe(true)
    }

    expect(FEATURE_SPOTLIGHT_ID_RE.test("rel-2612")).toBe(true)
    expect(FEATURE_SPOTLIGHT_ID_RE.test("2612")).toBe(false)
    expect(FEATURE_SPOTLIGHT_ID_RE.test("-bad")).toBe(false)
    expect(isFeatureSpotlightStatus("active")).toBe(true)
    expect(isFeatureSpotlightStatus("published")).toBe(false)
    expect(isFeatureSpotlightDismissAction("cta_clicked")).toBe(true)
    expect(isFeatureSpotlightDismissAction("snoozed")).toBe(false)
    expect(isIsoTimestampString("2026-12-30T00:00:00.000Z")).toBe(true)
    expect(isIsoTimestampString("not-a-date-at-all-12345")).toBe(false)
    expect(buildSpotlightAssetPublicUrl("rel-2612/0123456789abcdef.webp")).toBe(
      "/api/public/spotlights/assets/rel-2612/0123456789abcdef.webp",
    )
    expect(buildSpotlightAssetPublicUrl("invalid-no-slash")).toBe("")
  })

  it("strictly enforces closed CTA allowlists and rejects redirect/XSS/protocol bypasses", () => {
    for (const path of SPOTLIGHT_INTERNAL_PATHS) {
      expect(isValidSpotlightInternalPath(path)).toBe(true)
    }
    const rejectedPaths = [
      "//evil.example/c/me",
      "https://alook.ai/c/me",
      "http://alook.ai/c/me",
      "javascript:alert(1)",
      "data:text/html,hi",
      "/c/me?next=//evil.example",
      "/c/me#hash",
      "/c/me/../admin",
      "/c/me\\evil",
      "/c/me\n/download",
      "/c/unknown-route",
      "c/me",
      123,
    ]
    for (const bad of rejectedPaths) {
      expect(isValidSpotlightInternalPath(bad)).toBe(false)
    }

    expect(SPOTLIGHT_USER_SETTINGS_TABS).toContain("language")
    expect(SPOTLIGHT_USER_SETTINGS_TABS).toContain("computer_use")
    expect(SPOTLIGHT_SERVER_SETTINGS_TABS).toContain("appearance")
    expect(SPOTLIGHT_DIALOG_IDS).toContain("quick-switcher")
    expect(SPOTLIGHT_PANEL_IDS).toEqual(["tasks"])

    const panelCta = validateFeatureSpotlightPayload({
      schemaVersion: 1,
      platforms: ["web"],
      slides: [{
        headline: { en: "Tasks Panel" },
        summary: { en: "Review active tasks in one place." },
        visual: { kind: "scene", sceneId: "desktop-silent-launch" },
        cta: { type: "open_panel", panelId: "tasks", label: { en: "Open tasks" } },
      }],
    })
    expect(panelCta.success).toBe(true)

    const badCtas: unknown[] = [
      null,
      { type: "toString" },
      { type: "valueOf" },
      { type: "hasOwnProperty" },
      { type: "open_external", url: "https://example.com" },
      { type: "none", extra: true },
      { type: "open_settings", tab: "unknown-tab", label: { en: "Go" } },
      { type: "open_server_settings", tab: "bad", fallbackTab: "bad", label: { en: "Go" } },
      { type: "open_dialog", dialogId: "feature-x-custom", label: { en: "Go" } },
      { type: "open_panel", panelId: "unknown-panel", label: { en: "Go" } },
      { type: "open_panel", panelId: 99, label: { en: "Go" } },
      { type: "navigate_internal", path: "//evil.example", label: { en: "Go" } },
      { type: "navigate_internal", path: "/download", label: { en: "x".repeat(29) } },
    ]
    for (const cta of badCtas) {
      const res = validateFeatureSpotlightPayload({
        schemaVersion: 1,
        platforms: ["web"],
        slides: [{
          headline: { en: "Title" },
          summary: { en: "Summary" },
          visual: { kind: "scene", sceneId: "partner-themes" },
          cta,
        }],
      })
      expect(res.success).toBe(false)
    }
  })

  it("rejects malformed JSON, forbidden keys, oversized payloads, bad visuals, and unknown fields", () => {
    expect(parseFeatureSpotlightPayload("{bad").success).toBe(false)
    expect(parseFeatureSpotlightPayload("{").success).toBe(false)
    expect(parseFeatureSpotlightPayload("a".repeat(MAX_FEATURE_SPOTLIGHT_PAYLOAD_BYTES + 1)).success).toBe(false)
    expect(parseFeatureSpotlightPayload('{"__proto__":{"polluted":true}}').success).toBe(false)
    expect(validateFeatureSpotlightPayload(null).success).toBe(false)
    expect(validateFeatureSpotlightPayload({
      schemaVersion: 2,
      platforms: [],
      minAccountAgeHours: 999,
      allowIfSentMessage: "yes",
      slides: [],
      extraField: 1,
    }).success).toBe(false)
    expect(validateFeatureSpotlightPayload({
      schemaVersion: 1,
      platforms: ["toaster"],
      slides: [null],
    }).success).toBe(false)

    // Media validation failures: owner mismatch, format mismatch, bad visual kind, control chars
    const mediaCases: unknown[] = [
      { kind: "video", src: "https://evil.example/a.mp4" },
      { kind: "scene", sceneId: "unknown-scene" },
      { kind: "media", format: "svg", assetKeyLight: "rel-2612/0123456789abcdef.svg", alt: { en: "x" } },
      { kind: "media", format: "png", assetKeyLight: "rel-2612/0123456789abcdef.webp", alt: { en: "x" } },
      { kind: "media", format: "webp", assetKeyLight: "other-id/0123456789abcdef.webp", alt: { en: "x" } },
      { kind: "media", format: "webp", assetKeyLight: "https://evil.example/a.webp", alt: { en: "x" } },
      {
        kind: "media",
        format: "webp",
        assetKeyLight: "rel-2612/0123456789abcdef.webp",
        assetKeyDark: "bad-key",
        alt: { en: "ok", "zh-CN": "bad\u0007text" },
      },
      null,
    ]
    for (const visual of mediaCases) {
      const res = validateFeatureSpotlightPayload({
        schemaVersion: 1,
        platforms: ["web"],
        slides: [{
          headline: { en: "Title" },
          summary: { en: "Summary" },
          visual,
          cta: { type: "none" },
        }],
      }, "rel-2612")
      expect(res.success).toBe(false)
    }

    expect(validateFeatureSpotlightPayload({
      schemaVersion: 1,
      platforms: ["web"],
      slides: [{
        headline: "not-localized",
        summary: { en: "   " },
        visual: { kind: "scene", sceneId: "partner-themes" },
        cta: { type: "none" },
      }],
    }).success).toBe(false)
  })

  it("enforces deterministic Top-1 eligibility, returning-user rule, platform, expiry, and safe-moment guards", () => {
    const olderHigh = makeEntry({ id: "rel-high", priority: 200, publishedAt: "2026-12-29T00:00:00.000Z" })
    const newerTieA = makeEntry({ id: "rel-tie-a", priority: 200, publishedAt: "2026-12-30T00:00:00.000Z" })
    const newerTieB = makeEntry({ id: "rel-tie-b", priority: 200, publishedAt: "2026-12-30T00:00:00.000Z" })
    const future = makeEntry({ id: "rel-future", priority: 999, publishedAt: "2027-01-01T00:00:00.000Z" })
    const expired = makeEntry({
      id: "rel-expired",
      priority: 999,
      publishedAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2026-12-31T00:00:00.000Z",
    })
    const draft = makeEntry({ id: "rel-draft", status: "draft", priority: 999 })
    const badDates = makeEntry({ id: "rel-bad-date", publishedAt: "bad", expiresAt: "bad", priority: 999 })

    const selected = selectEligibleFeatureSpotlight(
      [olderHigh, newerTieB, newerTieA, future, expired, draft, badDates],
      makeContext(),
    )
    expect(selected?.id).toBe("rel-tie-a")

    // New user (< 24h, no sent message) is never interrupted
    expect(
      selectEligibleFeatureSpotlight([newerTieA], makeContext({ accountAgeMs: 2 * 3_600_000, hasSentMessage: false })),
    ).toBeNull()

    // New user (< 24h) who has already sent a message IS eligible when allowIfSentMessage is true
    expect(
      selectEligibleFeatureSpotlight([newerTieA], makeContext({ accountAgeMs: 60_000, hasSentMessage: true }))?.id,
    ).toBe("rel-tie-a")

    // Mixed-precision ISO timestamps sort numerically (2026-12-30T00:00:00.500Z > 2026-12-30T00:00:00Z)
    const wholeSec = makeEntry({ id: "rel-whole", priority: 200, publishedAt: "2026-12-30T00:00:00Z" })
    const halfSec = makeEntry({ id: "rel-half", priority: 200, publishedAt: "2026-12-30T00:00:00.500Z" })
    expect(selectEligibleFeatureSpotlight([wholeSec, halfSec], makeContext())?.id).toBe("rel-half")

    // Dismissed or wrong platform -> null
    expect(
      selectEligibleFeatureSpotlight([newerTieA], makeContext({ dismissedIds: new Set(["rel-tie-a"]) })),
    ).toBeNull()
    expect(selectEligibleFeatureSpotlight([newerTieA], makeContext({ platform: "ios" }))).toBeNull()

    // Safe-moment guards block display
    expect(selectEligibleFeatureSpotlight([newerTieA], makeContext({ isOnboardingOpen: true }))).toBeNull()
    expect(selectEligibleFeatureSpotlight([newerTieA], makeContext({ isComposerFocused: true }))).toBeNull()
    expect(selectEligibleFeatureSpotlight([newerTieA], makeContext({ hasOpenDialogOrSheet: true }))).toBeNull()
    expect(selectEligibleFeatureSpotlight([newerTieA], makeContext({ hasPendingInviteModal: true }))).toBeNull()
    expect(selectEligibleFeatureSpotlight([newerTieA], makeContext({ isDocumentVisible: false }))).toBeNull()
  })
})
