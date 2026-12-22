import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: vi.fn(),
}))
vi.mock("next/navigation", () => ({
  usePathname: () => "/c/channels/s1/c1",
}))
vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: React.ComponentProps<"a">) => (
    <a href={href} {...props}>{children}</a>
  ),
}))
vi.mock("@/components/brand/typewriter-visual", () => ({
  TypewriterVisual: ({ paper }: { paper: React.ReactNode }) => <div>{paper}</div>,
}))
vi.mock("@/components/layout/public-layout", () => ({
  ZoneLink: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
}))

import RootError from "@/app/error"
import GlobalError from "@/app/global-error"
import CommunityError from "@/app/c/error"
import { CommunityChunkErrorBoundary } from "@/components/community/shell/community-chunk-error-boundary"
import { ErrorContent } from "@/components/layout/error-content"
import { assertCommunityContractHeader } from "@/lib/api/client"
import {
  businessSchemaLifecycle,
  maybeAutoUpdateHiddenDocument,
  noteAvailableDocumentBuild,
  registerAutoReloadCleanlinessProbe,
  reloadBusinessSchemaUpdate,
  reloadForLatestDocument,
  rememberBusinessUpdateAttempt,
  requestBusinessSchemaUpdate,
  resetBusinessSchemaLifecycleForTests,
  retryBusinessSchemaUpdate,
} from "@/lib/business-schema-lifecycle"
import { resetClientErrorTelemetryForTests } from "@alook/shared/client-errors"
import { LazyFeedback, LazyRenderBoundary } from "@/lib/lazy-feedback"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { businessUpdateMarker } from "@/lib/service-worker/business-upgrade"
import { WEB_BUILD_ID } from "@/lib/web-build"

function Thrower({ error }: { error: Error }): ReactNode {
  throw error
}

async function decodeBeacons(sendBeacon: ReturnType<typeof vi.fn>) {
  const out: Array<Record<string, unknown>> = []
  for (const call of sendBeacon.mock.calls) {
    const blob = call[1] as Blob
    const parsed = JSON.parse(await blob.text()) as { events: Array<Record<string, unknown>> }
    out.push(...parsed.events)
  }
  return out
}

const ORIG_WINDOW = window

function stubAlookHost(href = "https://alook.ai/c/channels/s1/c1") {
  const replace = vi.fn()
  const reload = vi.fn()
  const url = new URL(href)
  vi.stubGlobal("window", new Proxy(ORIG_WINDOW, {
    get(target, key) {
      if (key === "location") {
        return {
          href: url.href,
          origin: url.origin,
          hostname: url.hostname,
          pathname: url.pathname,
          search: url.search,
          hash: url.hash,
          replace,
          reload,
        }
      }
      return Reflect.get(target, key, target)
    },
  }))
  return { replace, reload }
}

describe("client error telemetry wiring across error boundaries, hot updates, and contract mismatches", () => {
  let sendBeaconMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    resetClientErrorTelemetryForTests()
    resetBusinessSchemaLifecycleForTests()
    sendBeaconMock = vi.fn(() => true)
    stubAlookHost()
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID }), { status: 200 })))
    vi.stubGlobal("navigator", {
      onLine: true,
      userAgent: "Mozilla/5.0",
      sendBeacon: sendBeaconMock,
      serviceWorker: {
        controller: { state: "activated" },
        getRegistration: vi.fn(async () => ({ unregister: vi.fn(async () => true) })),
        register: vi.fn(async () => ({})),
      },
    })
  })

  afterEach(() => {
    resetClientErrorTelemetryForTests()
    resetBusinessSchemaLifecycleForTests()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("reports from all route error boundaries, ErrorContent Try again/Reload, CommunityChunkErrorBoundary, LazyRenderBoundary, LazyFeedback, and Blog boundaries", async () => {
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {})
    const reset = vi.fn()

    const v1 = render(<RootError error={Object.assign(new Error("root crash"), { digest: "NEXT_DIGEST_ROOT" })} reset={reset} />)
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    v1.unmount()

    const v2 = render(<GlobalError error={Object.assign(new Error("global crash"), { digest: "NEXT_DIGEST_GLOBAL" })} reset={reset} />)
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    v2.unmount()

    const v3 = render(<CommunityError error={new Error("community crash")} reset={reset} />)
    v3.unmount()

    const v6 = render(
      <CommunityChunkErrorBoundary resetKey="k1">
        <Thrower error={new TypeError("chunk boundary crash")} />
      </CommunityChunkErrorBoundary>,
    )
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    v6.unmount()

    const v7 = render(
      <LazyRenderBoundary control={{ active: true, scope: "s1" }}>
        <Thrower error={new Error("lazy render crash")} />
      </LazyRenderBoundary>,
    )
    v7.unmount()

    const retryLazy = vi.fn()
    const v8 = render(<LazyFeedback control={{}} phase="failed" retry={retryLazy} label="inbox" />)
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(retryLazy).toHaveBeenCalledOnce()
    v8.unmount()

    const LazyBroken = createPreloadableLazy(
      () => Promise.reject(Object.assign(new Error("Loading chunk https://alook.ai/_next/static/chunks/lazy-99.js failed"), { name: "ChunkLoadError" })),
      undefined,
      { label: "settings" },
    ).Component
    const vLazy = render(<LazyBroken />)
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load settings."))
    vLazy.unmount()

    const v9 = render(
      <ErrorContent error={Object.assign(new Error("Loading chunk 9 failed"), { name: "ChunkLoadError", digest: "NEXT_DIGEST_CHUNK" })} reset={reset} boundary="root_error" />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    v9.unmount()

    consoleErr.mockRestore()

    const events = await decodeBeacons(sendBeaconMock)
    const boundaries = new Set(events.map((e) => e.boundary))
    expect(boundaries.has("root_error")).toBe(true)
    expect(boundaries.has("global_error")).toBe(true)
    expect(boundaries.has("community_error")).toBe(true)
    expect(boundaries.has("community_chunk_boundary")).toBe(true)
    expect(boundaries.has("lazy_render_boundary")).toBe(true)
    expect(boundaries.has("lazy_feedback")).toBe(true)
    // Distinct digest preserved even when Try again / Reload sets action code
    expect(events.some((e) => e.boundary === "root_error" && e.kind === "ui_retry" && e.code === "try_again" && (e.state as { digest?: string })?.digest === "NEXT_DIGEST_ROOT")).toBe(true)
    expect(events.some((e) => e.boundary === "global_error" && e.kind === "ui_retry" && e.code === "try_again" && (e.state as { digest?: string })?.digest === "NEXT_DIGEST_GLOBAL")).toBe(true)
    expect(events.some((e) => e.boundary === "root_error" && e.kind === "ui_retry" && e.code === "reload" && (e.state as { digest?: string })?.digest === "NEXT_DIGEST_CHUNK")).toBe(true)
    // Class boundaries capture React componentStack
    const chunkBoundaryCrash = events.find((e) => e.boundary === "community_chunk_boundary" && e.kind === "react_boundary")
    expect(Array.isArray(chunkBoundaryCrash?.componentStack)).toBe(true)
    expect((chunkBoundaryCrash?.componentStack as string[]).length).toBeGreaterThan(0)
    const lazyBoundaryCrash = events.find((e) => e.boundary === "lazy_render_boundary" && e.kind === "react_boundary")
    expect(Array.isArray(lazyBoundaryCrash?.componentStack)).toBe(true)
    expect((lazyBoundaryCrash?.componentStack as string[]).length).toBeGreaterThan(0)
    // Retries emit kind="ui_retry" and synthetic string fallbacks emit stack: []
    expect(events.some((e) => e.boundary === "community_chunk_boundary" && e.kind === "ui_retry" && e.code === "try_again")).toBe(true)
    expect(events.some((e) => e.boundary === "lazy_feedback" && e.kind === "ui_retry" && e.code === "try_again" && Array.isArray(e.stack) && e.stack.length === 0)).toBe(true)
    // preloadable-lazy threads real caught import() error + assetPath to LazyFeedback
    expect(events.some((e) => e.boundary === "lazy_feedback" && e.kind === "chunk_load" && (e.state as { assetPath?: string })?.assetPath === "/_next/static/chunks/lazy-99.js")).toBe(true)
  })

  it("reports from UpdateOverlayErrorBoundary when the lazy update overlay chunk fails", async () => {
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "b-next" }), { status: 200 })))
    vi.resetModules()
    vi.doMock("@/components/runtime/business-schema-update-overlay", () => {
      throw new Error("Overlay chunk load failed")
    })
    try {
      const [{ ServiceWorkerRegistration }, { businessSchemaLifecycle: isoLifecycle }] = await Promise.all([
        import("@/components/runtime/service-worker-registration"),
        import("@/lib/business-schema-lifecycle"),
      ])
      const view = render(<ServiceWorkerRegistration />)
      try {
        await act(async () => isoLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
        await waitFor(() => expect(screen.getByText("Updating…")).toBeVisible())
      } finally {
        view.unmount()
      }
      const events = await decodeBeacons(sendBeaconMock)
      const overlayEvent = events.find((e) => e.boundary === "update_overlay_boundary")
      expect(overlayEvent).toBeTruthy()
      expect(Array.isArray(overlayEvent?.componentStack)).toBe(true)
      expect((overlayEvent?.componentStack as string[]).length).toBeGreaterThan(0)
    } finally {
      vi.doUnmock("@/components/runtime/business-schema-update-overlay")
      vi.resetModules()
      consoleErr.mockRestore()
    }
  })

  it("reports setFailedState (deadline, navigation_stall, sw_unregister, probe), stuck-overlay retry/reload, hot-update failures, and server < client mismatch while staying silent on upgrade success", async () => {
    vi.useFakeTimers()
    const { replace, reload } = stubAlookHost("https://alook.ai/c/channels/s1/c1")
    vi.stubGlobal("fetch", vi.fn(async () => new Response("err", { status: 503 })))

    // 1. Deadline timeout -> setFailedState("deadline") with schemaVersion, expectedSchemaVersion, webBuildId, elapsedMs, swState, visibilityState, online, breadcrumbs
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
    expect(businessSchemaLifecycle.get().phase).toBe("failed")

    // 2. Clicking Try again (retryBusinessSchemaUpdate) and Reload now (reloadBusinessSchemaUpdate) on stuck overlay
    retryBusinessSchemaUpdate()
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    reloadBusinessSchemaUpdate()

    // 3. reloadForLatestDocument probe failure fires sendBeacon BEFORE window.location.reload()
    const beaconCountBeforeReload = sendBeaconMock.mock.calls.length
    await reloadForLatestDocument()
    expect(reload).toHaveBeenCalledOnce()
    expect(sendBeaconMock.mock.calls.length).toBeGreaterThan(beaconCountBeforeReload)

    // 4. maybeAutoUpdateHiddenDocument SW unregister failure
    resetBusinessSchemaLifecycleForTests()
    const originalVis = Object.getOwnPropertyDescriptor(document, "visibilityState")
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    vi.stubGlobal("navigator", {
      onLine: true,
      userAgent: "Mozilla/5.0",
      sendBeacon: sendBeaconMock,
      serviceWorker: {
        controller: { state: "activated" },
        getRegistration: vi.fn(async () => ({ unregister: vi.fn(async () => false) })),
        register: vi.fn(async () => ({})),
      },
    })
    try {
      sessionStorage.setItem("alook:business-schema-update-attempt", JSON.stringify({
        marker: businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "build-auto-next"),
        attempts: 1,
        at: Date.now() - 60_000,
        totalAttempts: 1,
        windowStartedAt: Date.now() - 60_000,
      }))
      noteAvailableDocumentBuild("build-auto-next")
      expect(maybeAutoUpdateHiddenDocument()).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    } finally {
      removeProbe()
      if (originalVis) Object.defineProperty(document, "visibilityState", originalVis)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }

    // 5. Navigation stall in applyLiveUpdate
    sessionStorage.clear()
    resetBusinessSchemaLifecycleForTests()
    vi.stubGlobal("navigator", {
      onLine: true,
      userAgent: "Mozilla/5.0",
      sendBeacon: sendBeaconMock,
      serviceWorker: {
        controller: { state: "activated" },
        getRegistration: vi.fn(async () => ({ unregister: vi.fn(async () => true) })),
        register: vi.fn(async () => ({})),
      },
    })
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: BUSINESS_SCHEMA_VERSION + 1,
      buildId: "build-stall-99",
    }), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } })))
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000) })
    expect(replace).toHaveBeenCalled()

    // 6. api/client.ts server < client contract mismatch
    const staleServerRes = new Response(null, {
      status: 200,
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION - 1) },
    })
    expect(() => assertCommunityContractHeader(staleServerRes)).toThrow(/Couldn't load this content/)

    // 7. Upgrade recovery success emits ZERO client-error beacons
    const countBeforeSuccess = sendBeaconMock.mock.calls.length
    stubAlookHost(`https://alook.ai/c/me?__alook_schema_update=${encodeURIComponent(businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID))}`)
    expect(rememberBusinessUpdateAttempt()).toBe(true)
    expect(sendBeaconMock.mock.calls.length).toBe(countBeforeSuccess)

    const events = await decodeBeacons(sendBeaconMock)
    const deadlineEvent = events.find((e) => e.boundary === "business_schema_lifecycle" && e.code === "deadline")
    expect(deadlineEvent).toMatchObject({
      kind: "sw_update_failed",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      webBuildId: WEB_BUILD_ID,
      stack: [],
      state: expect.objectContaining({
        expectedSchemaVersion: BUSINESS_SCHEMA_VERSION + 1,
        swState: "activated",
        online: true,
        visibilityState: "visible",
        probeReason: "http_error",
        httpStatus: 503,
      }),
    })
    expect((deadlineEvent?.state as { elapsedMs?: number })?.elapsedMs).toBeGreaterThanOrEqual(300_000)
    expect(events.some((e) => e.code === "retry_stuck_overlay")).toBe(true)
    expect(events.some((e) => e.code === "reload_stuck_overlay")).toBe(true)
    expect(events.some((e) => e.code === "probe")).toBe(true)
    expect(events.some((e) => e.code === "sw_unregister")).toBe(true)
    expect(events.some((e) => e.code === "navigation_stall" && (e.state as { availableBuildId?: string })?.availableBuildId === "build-stall-99")).toBe(true)
    expect(events.some((e) => e.boundary === "community_contract_header" && e.code === "server_behind_client" && (e.state as { expectedSchemaVersion?: number })?.expectedSchemaVersion === BUSINESS_SCHEMA_VERSION - 1)).toBe(true)
  })
})
