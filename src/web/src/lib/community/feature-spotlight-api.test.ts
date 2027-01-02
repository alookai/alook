import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { FeatureSpotlightCatalogEntry } from "@alook/shared/feature-spotlight"

const transportMock = vi.hoisted(() => ({
  getFeatureSpotlightState: vi.fn(),
  dismissFeatureSpotlight: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
}))

vi.mock("@/lib/alook-sdk", () => ({
  webInternalTransport: transportMock,
}))
vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (...args: unknown[]) => transportMock.trackAnalyticsEvent(...args),
}))

import {
  FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY,
  PUBLIC_FEATURE_SPOTLIGHTS_ENDPOINT,
  featureSpotlightStateQueryKey,
  fetchFeatureSpotlightCatalog,
  fetchFeatureSpotlightUserState,
  parseFeatureSpotlightCatalogResponse,
  parseFeatureSpotlightUserState,
  postFeatureSpotlightDismiss,
} from "./feature-spotlight-api"
import { fetchSpotlightSceneBundle } from "./feature-spotlight-scene-api"

const VALID_ENTRY: FeatureSpotlightCatalogEntry = {
  id: "rel-26-12",
  releaseVersion: "26.12",
  status: "active",
  priority: 100,
  schemaVersion: 1,
  publishedAt: "2026-12-01T00:00:00.000Z",
  expiresAt: "2027-01-31T00:00:00.000Z",
  version: 1,
  updatedAt: "2026-12-01T00:00:00.000Z",
  payload: {
    schemaVersion: 1,
    platforms: ["web", "desktop", "mobile"],
    minAccountAgeHours: 24,
    allowIfSentMessage: true,
    slides: [
      {
        headline: { en: "Server themes are here" },
        summary: { en: "Pick a custom atmosphere per server." },
        visual: {
          kind: "scene_bundle",
          assetKey: "rel-26-12/1111111111111111.html",
          alt: { en: "Server themes preview" },
        },
        cta: {
          type: "open_server_settings",
          tab: "appearance",
          fallbackTab: "appearance",
          label: { en: "Try themes" },
        },
      },
    ],
  },
}

describe("feature-spotlight-api", () => {
  beforeEach(() => {
    transportMock.getFeatureSpotlightState.mockReset()
    transportMock.dismissFeatureSpotlight.mockReset()
    transportMock.trackAnalyticsEvent.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("builds stable query keys", () => {
    expect(FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY).toEqual(["community", "spotlights", "catalog"])
    expect(featureSpotlightStateQueryKey("u_1")).toEqual(["community", "spotlights", "state", "u_1"])
  })

  it("parses valid catalog payloads and drops malformed or draft entries", () => {
    const parsed = parseFeatureSpotlightCatalogResponse({
      schemaVersion: 1,
      activeSpotlights: [
        VALID_ENTRY,
        { ...VALID_ENTRY, id: "rel-draft", status: "draft" },
        { ...VALID_ENTRY, id: "INVALID ID" },
        { ...VALID_ENTRY, releaseVersion: "bad" },
        { ...VALID_ENTRY, priority: 1.5 },
        { ...VALID_ENTRY, schemaVersion: 2 },
        { ...VALID_ENTRY, publishedAt: "not-a-date" },
        { ...VALID_ENTRY, version: 0 },
        { ...VALID_ENTRY, updatedAt: "bad" },
        { ...VALID_ENTRY, payload: { bad: true } },
        null,
      ],
      latestSpotlight: VALID_ENTRY,
    })
    expect(parsed.activeSpotlights).toEqual([VALID_ENTRY])
    expect(parsed.latestSpotlight).toEqual(VALID_ENTRY)

    expect(parseFeatureSpotlightCatalogResponse(null)).toEqual({
      schemaVersion: 1,
      activeSpotlights: [],
      latestSpotlight: null,
    })
    expect(parseFeatureSpotlightCatalogResponse({
      schemaVersion: 1,
      activeSpotlights: [],
      latestSpotlight: null,
    }).latestSpotlight).toBeNull()
  })

  it("parses user spotlight state defensively", () => {
    expect(parseFeatureSpotlightUserState({
      dismissedIds: ["rel-26-12", "BAD ID", 123],
      accountCreatedAt: "2026-10-01T00:00:00.000Z",
      hasSentMessage: true,
    })).toEqual({
      dismissedIds: ["rel-26-12"],
      accountCreatedAt: "2026-10-01T00:00:00.000Z",
      hasSentMessage: true,
    })

    expect(parseFeatureSpotlightUserState("corrupt")).toEqual({
      dismissedIds: [],
      accountCreatedAt: null,
      hasSentMessage: false,
    })
    expect(parseFeatureSpotlightUserState({
      dismissedIds: "nope",
      accountCreatedAt: "bad-date",
      hasSentMessage: "yes",
    })).toEqual({
      dismissedIds: [],
      accountCreatedAt: null,
      hasSentMessage: false,
    })
  })

  it("fetches public catalog via fetch and falls back cleanly on non-OK HTTP", async () => {
    const controller = new AbortController()
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        schemaVersion: 1,
        activeSpotlights: [VALID_ENTRY],
        latestSpotlight: VALID_ENTRY,
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response("boom", { status: 503 }))

    const ok = await fetchFeatureSpotlightCatalog(controller.signal)
    expect(fetchSpy).toHaveBeenCalledWith(PUBLIC_FEATURE_SPOTLIGHTS_ENDPOINT, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    })
    expect(ok.activeSpotlights).toHaveLength(1)

    const fallback = await fetchFeatureSpotlightCatalog()
    expect(fallback).toEqual({ schemaVersion: 1, activeSpotlights: [], latestSpotlight: null })
  })

  it("returns an empty catalog cleanly on aborted fetches while rethrowing non-abort errors", async () => {
    const aborted = new AbortController()
    aborted.abort()
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    const preAborted = await fetchFeatureSpotlightCatalog(aborted.signal)
    expect(preAborted).toEqual({ schemaVersion: 1, activeSpotlights: [], latestSpotlight: null })
    expect(fetchSpy).not.toHaveBeenCalled()

    const abortErr = new DOMException("The operation was aborted.", "AbortError")
    fetchSpy.mockRejectedValueOnce(abortErr)
    const inflightAbort = await fetchFeatureSpotlightCatalog(new AbortController().signal)
    expect(inflightAbort).toEqual({ schemaVersion: 1, activeSpotlights: [], latestSpotlight: null })

    fetchSpy.mockRejectedValueOnce(new TypeError("network down"))
    await expect(fetchFeatureSpotlightCatalog()).rejects.toThrow("network down")
  })

  it("delegates authenticated user state and dismiss calls to webInternalTransport", async () => {
    const controller = new AbortController()
    transportMock.getFeatureSpotlightState.mockResolvedValueOnce({
      dismissedIds: ["rel-26-12"],
      accountCreatedAt: "2026-01-01T00:00:00.000Z",
      hasSentMessage: false,
    })
    const state = await fetchFeatureSpotlightUserState(controller.signal)
    expect(transportMock.getFeatureSpotlightState).toHaveBeenCalledWith({ signal: controller.signal })
    expect(state.dismissedIds).toEqual(["rel-26-12"])

    transportMock.getFeatureSpotlightState.mockResolvedValueOnce({
      dismissedIds: [],
      accountCreatedAt: null,
      hasSentMessage: true,
    })
    await fetchFeatureSpotlightUserState()
    expect(transportMock.getFeatureSpotlightState).toHaveBeenLastCalledWith(undefined)

    transportMock.dismissFeatureSpotlight.mockResolvedValueOnce({
      spotlightId: "rel-26-12",
      action: "cta_clicked",
      dismissedAt: "2026-12-31T00:00:00.000Z",
    })
    const res = await postFeatureSpotlightDismiss("rel-26-12", "cta_clicked")
    expect(transportMock.dismissFeatureSpotlight).toHaveBeenCalledWith("rel-26-12", {
      action: "cta_clicked",
    })
    expect(res.action).toBe("cta_clicked")
  })

  it("fetches and validates spotlight scene bundles fail-closed with 0-PII telemetry", async () => {
    const validHtml = '<style>.stage{opacity:1}</style><div class="stage"></div>'
    const abortErr = new DOMException("The operation was aborted.", "AbortError")
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(validHtml, { status: 200 }))
      .mockResolvedValueOnce(new Response("<script>alert(1)</script>", { status: 200 }))
      .mockResolvedValueOnce(new Response("not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("upstream error", { status: 503 }))
      .mockResolvedValueOnce(new Response("forbidden", { status: 403 }))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockRejectedValueOnce(abortErr)

    const controller = new AbortController()
    const sceneUrl = "/api/public/spotlights/assets/rel-26-12/1111111111111111.html"
    await expect(fetchSpotlightSceneBundle(sceneUrl, controller.signal))
      .resolves.toBe(validHtml)
    expect(fetchSpy).toHaveBeenCalledWith(
      sceneUrl,
      { method: "GET", headers: { Accept: "text/plain" }, signal: controller.signal },
    )

    await expect(fetchSpotlightSceneBundle("/api/public/spotlights/assets/rel-26-12/2222222222222222.html"))
      .resolves.toBeNull()
    await expect(fetchSpotlightSceneBundle("/api/public/spotlights/assets/rel-26-12/3333333333333333.html"))
      .resolves.toBeNull()
    await expect(fetchSpotlightSceneBundle("/api/public/spotlights/assets/rel-26-12/5555555555555555.html"))
      .resolves.toBeNull()
    await expect(fetchSpotlightSceneBundle("/api/public/spotlights/assets/rel-26-12/6666666666666666.html"))
      .resolves.toBeNull()
    await expect(fetchSpotlightSceneBundle("/api/public/spotlights/assets/rel-26-12/4444444444444444.html"))
      .resolves.toBeNull()
    await expect(fetchSpotlightSceneBundle("/api/public/spotlights/assets/rel-26-12/7777777777777777.html"))
      .resolves.toBeNull()

    const aborted = new AbortController()
    aborted.abort()
    await expect(fetchSpotlightSceneBundle(sceneUrl, aborted.signal))
      .resolves.toBeNull()
    await expect(fetchSpotlightSceneBundle("")).resolves.toBeNull()

    const events = transportMock.trackAnalyticsEvent.mock.calls.map(
      (call) => call[0] as Record<string, unknown>,
    )
    expect(events).toHaveLength(6)
    for (const ev of events) {
      expect(parseAnalyticsEvent(ev)).not.toBeNull()
      expect(ev.kind).toBe("operation")
      expect(ev.name).toBe("spotlight.scene_load")
      expect(ev.surface).toBe("spotlight")
      expect(ev.target).toBe("scene_bundle")
      expect(typeof ev.durationMs).toBe("number")
    }
    expect(events[0]).toMatchObject({ outcome: "ok" })
    expect(events[0]!.errorCode).toBeUndefined()
    expect(events[1]).toMatchObject({ outcome: "error", errorCode: "invalid_scene_bundle" })
    expect(events[2]).toMatchObject({ outcome: "error", errorCode: "http_404" })
    expect(events[3]).toMatchObject({ outcome: "error", errorCode: "http_5xx" })
    expect(events[4]).toMatchObject({ outcome: "error", errorCode: "http_error" })
    expect(events[5]).toMatchObject({ outcome: "error", errorCode: "network_error" })
  })
})
