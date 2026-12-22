import { runInNewContext } from "node:vm"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { parseBusinessUpdateBudget, parseBusinessUpdateMarker } from "./service-worker/business-upgrade"
import { buildPreHydrationBootGuardScript } from "./web-build"

function mountBootGuard(options: {
  href: string
  ownBuild?: string
  ownSchema?: number
  onLine?: boolean
  visibilityState?: DocumentVisibilityState
  dark?: boolean
  storageThrows?: boolean
  initialStorage?: Record<string, string>
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>
}) {
  const ownBuild = options.ownBuild ?? "build-old"
  const ownSchema = options.ownSchema ?? BUSINESS_SCHEMA_VERSION
  const script = buildPreHydrationBootGuardScript(ownBuild, ownSchema)
  const replace = vi.fn()
  const windowEvents = new EventTarget()
  const docEvents = new EventTarget()
  const storageMap = new Map<string, string>(Object.entries(options.initialStorage ?? {}))
  const appendedNodes: Array<{
    id: string
    textContent: string
    attrs: Record<string, string>
    style: { cssText: string }
    setAttribute: (k: string, v: string) => void
  }> = []

  const doc = Object.assign(docEvents, {
    visibilityState: options.visibilityState ?? "visible",
    documentElement: {
      classList: { contains: (cls: string) => cls === "dark" && Boolean(options.dark) },
      getAttribute: (attr: string) => (attr === "data-tn-mode" && options.dark ? "dark" : null),
    },
    body: {
      appendChild: (node: (typeof appendedNodes)[number]) => { appendedNodes.push(node) },
    },
    getElementById: (id: string) => appendedNodes.find((n) => n.id === id) ?? null,
    createElement: (_tag: string) => {
      const el = {
        id: "",
        textContent: "",
        attrs: {} as Record<string, string>,
        style: { cssText: "" },
        children: [] as Array<{ textContent: string; style: { cssText: string } }>,
        setAttribute(k: string, v: string) { el.attrs[k] = v },
        appendChild(c: { textContent: string; style: { cssText: string } }) { el.children.push(c) },
      }
      return el
    },
  })

  const urlObj = new URL(options.href)
  const location = {
    href: options.href,
    origin: urlObj.origin,
    pathname: urlObj.pathname,
    replace,
  }
  const win = Object.assign(windowEvents, {
    __ALOOK_HYDRATED__: undefined as number | undefined,
    location,
  })
  const sessionStorage = options.storageThrows
    ? {
      getItem: () => { throw new DOMException("Denied", "SecurityError") },
      setItem: () => { throw new DOMException("Denied", "SecurityError") },
    }
    : {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v) },
    }

  const fetchSpy = vi.fn(options.fetchImpl)
  runInNewContext(script, {
    window: win,
    document: doc,
    location,
    navigator: { onLine: options.onLine ?? true },
    sessionStorage,
    fetch: fetchSpy,
    URL,
    AbortController,
    Date,
    Math,
    JSON,
    String,
    parseInt,
    setTimeout,
    clearTimeout,
  })

  return { script, win, doc, windowEvents, docEvents, replace, fetchSpy, storageMap, appendedNodes }
}

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  }))
}

describe("buildPreHydrationBootGuardScript (Layer-1 inline HTML boot guard)", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("stays compact (<= 2.5 KiB raw) and skips non-business and preview routes completely", async () => {
    vi.useFakeTimers()
    const script = buildPreHydrationBootGuardScript("0123456789abcdef0123456789abcdef01234567", BUSINESS_SCHEMA_VERSION)
    expect(Buffer.byteLength(script, "utf8")).toBeLessThanOrEqual(2_560)

    for (const href of ["https://alook.test/", "https://alook.test/pricing", "https://alook.test/c/preview/doc-1"]) {
      const h = mountBootGuard({
        href,
        fetchImpl: () => jsonResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-new" }),
      })
      await vi.advanceTimersByTimeAsync(15_000)
      expect(h.fetchSpy).not.toHaveBeenCalled()
      expect(h.replace).not.toHaveBeenCalled()
    }
  })

  it("recovers pre-hydration entry script 404 onto newer build with backward-compatible URL markers and themed inline Updating… shell", async () => {
    vi.useFakeTimers()
    const h = mountBootGuard({
      href: "https://alook.test/c/channels/s1/c1?tab=files#msg-9",
      dark: true,
      fetchImpl: () => jsonResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-new" }),
    })

    const errorEvt = new Event("error")
    Object.defineProperty(errorEvt, "target", {
      value: { tagName: "SCRIPT", src: "https://alook.test/_next/static/chunks/main-stale.js" },
    })
    h.windowEvents.dispatchEvent(errorEvt)
    await vi.advanceTimersByTimeAsync(0)

    expect(h.fetchSpy).toHaveBeenCalledOnce()
    expect(h.replace).toHaveBeenCalledOnce()
    const nextUrl = new URL(h.replace.mock.calls[0]![0] as string)
    expect(nextUrl.pathname).toBe("/c/channels/s1/c1")
    expect(nextUrl.searchParams.get("tab")).toBe("files")
    expect(nextUrl.hash).toBe("#msg-9")
    // Backward-compatible __alook_schema_update (NO dot!) + separate __alook_update_budget
    const rawMarker = nextUrl.searchParams.get("__alook_schema_update")
    expect(rawMarker).toBe(`${BUSINESS_SCHEMA_VERSION}:build-new`)
    expect(rawMarker).not.toContain(".")
    expect(parseBusinessUpdateMarker(rawMarker)).toEqual({
      marker: `${BUSINESS_SCHEMA_VERSION}:build-new`,
      attempt: 1,
    })
    expect(parseBusinessUpdateBudget(nextUrl.searchParams.get("__alook_update_budget"))).toBe(1)

    expect(h.appendedNodes).toHaveLength(1)
    expect(h.appendedNodes[0]!.attrs["data-alook-boot-guard"]).toBe("updating")
    expect(h.appendedNodes[0]!.attrs.role).toBe("status")
    expect(h.appendedNodes[0]!.textContent).toBe("Updating\u2026")
    expect(h.appendedNodes[0]!.style.cssText).toContain("#141210")
  })

  it("recovers on 8s pre-hydration stall on /c/invite/* and cancels immediately when __ALOOK_HYDRATED__ === 1", async () => {
    vi.useFakeTimers()
    const stalled = mountBootGuard({
      href: "https://alook.test/c/invite/tok123456",
      fetchImpl: () => jsonResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-invite-new" }),
    })
    await vi.advanceTimersByTimeAsync(7_999)
    expect(stalled.fetchSpy).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(stalled.replace).toHaveBeenCalledOnce()

    const hydrated = mountBootGuard({
      href: "https://alook.test/c/me",
      fetchImpl: () => jsonResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-new" }),
    })
    hydrated.win.__ALOOK_HYDRATED__ = 1
    await vi.advanceTimersByTimeAsync(15_000)
    expect(hydrated.fetchSpy).not.toHaveBeenCalled()
    expect(hydrated.replace).not.toHaveBeenCalled()
  })

  it("never loops when offline, on CDN 5xx, on same-build, or when cross-build budget (5) is exhausted (even if sessionStorage throws)", async () => {
    vi.useFakeTimers()

    // 1. Offline
    const offline = mountBootGuard({
      href: "https://alook.test/c/me",
      onLine: false,
      fetchImpl: () => jsonResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-new" }),
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(offline.fetchSpy).not.toHaveBeenCalled()
    expect(offline.replace).not.toHaveBeenCalled()

    // 2. CDN 503
    const cdn503 = mountBootGuard({
      href: "https://alook.test/c/me",
      fetchImpl: () => jsonResponse({ error: "down" }, 503),
    })
    await vi.advanceTimersByTimeAsync(8_000)
    expect(cdn503.fetchSpy).toHaveBeenCalledOnce()
    expect(cdn503.replace).not.toHaveBeenCalled()

    // 3. Same build
    const sameBuild = mountBootGuard({
      href: "https://alook.test/c/me",
      ownBuild: "build-same",
      fetchImpl: () => jsonResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-same" }),
    })
    await vi.advanceTimersByTimeAsync(8_000)
    expect(sameBuild.fetchSpy).toHaveBeenCalledOnce()
    expect(sameBuild.replace).not.toHaveBeenCalled()

    // 4. Server behind client schema (downgrade guard) even with a different buildId
    const olderSchema = mountBootGuard({
      href: "https://alook.test/c/me",
      ownBuild: "build-newer",
      fetchImpl: () => jsonResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION - 1, buildId: "build-older-schema" }),
    })
    await vi.advanceTimersByTimeAsync(8_000)
    expect(olderSchema.fetchSpy).toHaveBeenCalledOnce()
    expect(olderSchema.replace).not.toHaveBeenCalled()

    // 5. Exhausted cross-build budget via URL param when sessionStorage throws
    const exhausted = mountBootGuard({
      href: `https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}:build-other&__alook_update_budget=5`,
      storageThrows: true,
      fetchImpl: () => jsonResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-another" }),
    })
    await vi.advanceTimersByTimeAsync(8_000)
    expect(exhausted.fetchSpy).not.toHaveBeenCalled()
    expect(exhausted.replace).not.toHaveBeenCalled()
  })
})
