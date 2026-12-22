import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { apiFetch } from "./api/client"
import { businessSchemaLifecycle, retryBusinessSchemaUpdate } from "./business-schema-lifecycle"
import { CommunityResourceError } from "./errors"

beforeEach(() => {
  vi.useFakeTimers()
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
})

afterEach(() => {
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function install(headerVersion: number, liveVersion: { schemaVersion: number; buildId: string } | "offline") {
  let live = liveVersion
  const storage = new Map<string, string>()
  const replace = vi.fn()
  const windowEvents = new EventTarget()
  vi.stubGlobal("window", Object.assign(windowEvents, {
    location: { href: "https://alook.test/c/me", origin: "https://alook.test", replace },
  }))
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }))
  vi.stubGlobal("navigator", { onLine: true })
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value) },
    removeItem: (key: string) => { storage.delete(key) },
  })
  const fetchMock = vi.fn(async (input: string) => {
    if (String(input).endsWith("/version.json")) {
      if (live === "offline") throw new TypeError("offline")
      return new Response(JSON.stringify(live), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      })
    }
    return Response.json({ contractVersion: headerVersion }, {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(headerVersion) },
    })
  })
  vi.stubGlobal("fetch", fetchMock)
  return {
    replace,
    fetchMock,
    windowEvents,
    setLive: (next: typeof live) => { live = next },
  }
}

describe("actual confirmation rejection and /version.json lifecycle", () => {
  it("treats a lower backend contract header as a retryable CommunityResourceError after bounded safe-read retries with best-effort version discovery and without triggering schema update", async () => {
    const h = install(BUSINESS_SCHEMA_VERSION - 1, { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "current" })
    const pending = apiFetch("/api/community/channels/channel").catch(err => err)
    await vi.advanceTimersByTimeAsync(1_600)
    const error = await pending
    expect(error).toBeInstanceOf(CommunityResourceError)
    expect(businessSchemaLifecycle.get()).toMatchObject({
      phase: "current",
      expectedVersion: BUSINESS_SCHEMA_VERSION,
    })
    expect(h.replace).not.toHaveBeenCalled()
    expect(h.fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      "/api/community/channels/channel",
      "/api/community/channels/channel",
      "/api/community/channels/channel",
      "/api/community/channels/channel",
      "https://alook.test/version.json",
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("triggers updating on a higher backend contract header, fails finitely when /version.json is unreachable, and recovers via Try again", async () => {
    const expected = BUSINESS_SCHEMA_VERSION + 1
    const h = install(expected, "offline")
    await expect(apiFetch("/api/community/channels/channel")).rejects.toMatchObject({
      name: "BusinessSchemaMismatch",
      expectedVersion: expected,
    })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: expected })
    expect(h.replace).not.toHaveBeenCalled()

    h.setLive({ schemaVersion: expected, buildId: "build-v2" })
    retryBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.replace).toHaveBeenCalledOnce()
    expect(new URL(h.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
      .toBe(`${expected}:build-v2`)
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  })
})
