import type { ReactNode } from "react"
import { setLocale } from "#paraglide/runtime"
import { common_action_reload } from "#paraglide/messages/common_action_reload"
import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import { errors_lazy_load_failed } from "#paraglide/messages/errors_lazy_load_failed"
import { errors_lazy_target_app } from "#paraglide/messages/errors_lazy_target_app"
import { errors_lazy_target_settings } from "#paraglide/messages/errors_lazy_target_settings"
import { errors_lazy_this_view } from "#paraglide/messages/errors_lazy_this_view"
import { home_preview_inbox } from "#paraglide/messages/home_preview_inbox"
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
import {
  computeClientErrorFingerprint,
  normalizeClientErrorEvent,
  resetClientErrorTelemetryForTests,
} from "@alook/shared/client-errors"
import { LazyFeedback, LazyRenderBoundary } from "@/lib/lazy-feedback"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { ViewRecovery } from "@/lib/view-recovery"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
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
      <LazyRenderBoundary control={{ active: true, scope: "s1" }} stage="settings panel">
        <Thrower error={new Error("lazy render crash")} />
      </LazyRenderBoundary>,
    )
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    v7.unmount()

    const retryLazy = vi.fn()
    const v8 = render(
      <LazyFeedback
        control={{}}
        phase="failed"
        retry={retryLazy}
        stage="inbox"
        displayLabel={home_preview_inbox}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(retryLazy).toHaveBeenCalledOnce()
    v8.unmount()

    const LazyBroken = createPreloadableLazy(
      () => Promise.reject(
        Object.assign(
          new Error("Loading chunk https://alook.ai/_next/static/chunks/lazy-99.js failed"),
          { name: "ChunkLoadError" },
        ),
      ),
      undefined,
      { stage: "settings", displayLabel: errors_lazy_target_settings },
    ).Component
    const vLazy = render(<LazyBroken />)
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load settings."))
    vLazy.unmount()

    const v9 = render(
      <ErrorContent error={Object.assign(new Error("Loading chunk 9 failed"), { name: "ChunkLoadError", digest: "NEXT_DIGEST_CHUNK" })} reset={reset} boundary="root_error" />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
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
    // Distinct digest preserved even when Try again sets action code
    expect(events.some((e) => e.boundary === "root_error" && e.kind === "ui_retry" && e.code === "try_again" && (e.state as { digest?: string })?.digest === "NEXT_DIGEST_ROOT")).toBe(true)
    expect(events.some((e) => e.boundary === "global_error" && e.kind === "ui_retry" && e.code === "try_again" && (e.state as { digest?: string })?.digest === "NEXT_DIGEST_GLOBAL")).toBe(true)
    expect(events.some((e) => e.boundary === "root_error" && e.kind === "ui_retry" && e.code === "try_again" && (e.state as { digest?: string })?.digest === "NEXT_DIGEST_CHUNK")).toBe(true)
    // Class boundaries capture React componentStack
    const chunkBoundaryCrash = events.find((e) => e.boundary === "community_chunk_boundary" && e.kind === "react_boundary")
    expect(Array.isArray(chunkBoundaryCrash?.componentStack)).toBe(true)
    expect((chunkBoundaryCrash?.componentStack as string[]).length).toBeGreaterThan(0)
    const lazyBoundaryCrash = events.find((e) => e.boundary === "lazy_render_boundary" && e.kind === "react_boundary")
    expect(Array.isArray(lazyBoundaryCrash?.componentStack)).toBe(true)
    expect((lazyBoundaryCrash?.componentStack as string[]).length).toBeGreaterThan(0)
    expect((lazyBoundaryCrash?.state as { stallStage?: string })?.stallStage).toBe("lazy:settings_panel")
    expect(events.some((e) =>
      e.boundary === "lazy_feedback"
      && e.kind === "ui_retry"
      && e.code === "try_again"
      && (e.state as { stallStage?: string })?.stallStage === "lazy:settings_panel",
    )).toBe(true)
    // Retries emit kind="ui_retry" and synthetic string fallbacks emit stack: []
    expect(events.some((e) => e.boundary === "community_chunk_boundary" && e.kind === "ui_retry" && e.code === "try_again")).toBe(true)
    expect(events.some((e) => e.boundary === "lazy_feedback" && e.kind === "ui_retry" && e.code === "try_again" && Array.isArray(e.stack) && e.stack.length === 0)).toBe(true)
    // preloadable-lazy threads real caught import() error + assetPath + stallStage/elapsedMs/recoveryAttempt to LazyFeedback
    expect(events.some((e) =>
      e.boundary === "lazy_feedback"
      && e.kind === "chunk_load"
      && (e.state as { assetPath?: string })?.assetPath === "/_next/static/chunks/lazy-99.js"
      && (e.state as { stallStage?: string })?.stallStage === "lazy:settings"
      && typeof (e.state as { elapsedMs?: number })?.elapsedMs === "number"
      && (e.state as { recoveryAttempt?: number })?.recoveryAttempt === 0,
    )).toBe(true)
  })

  it("keeps lazy telemetry ASCII English while localizing UI alerts under non-English locales", async () => {
    setLocale("zh-CN", { reload: false })
    try {
      const vNamed = render(
        <LazyFeedback
          control={{ reload: vi.fn() }}
          phase="failed"
          retry={vi.fn()}
          stage="the app"
          displayLabel={errors_lazy_target_app}
        />,
      )
      const alertMessage = screen.getByRole("alert").querySelector("p")?.textContent ?? ""
      expect(alertMessage).toBe(errors_lazy_load_failed({ label: errors_lazy_target_app() }))
      expect(alertMessage).not.toContain("the app")
      fireEvent.click(screen.getByRole("button", { name: common_action_try_again() }))
      fireEvent.click(screen.getByRole("button", { name: common_action_reload() }))
      vNamed.unmount()

      const vDefault = render(
        <LazyFeedback
          control={{ reload: vi.fn() }}
          phase="failed"
          retry={vi.fn()}
        />,
      )
      expect(screen.getByRole("alert")).toHaveTextContent(
        errors_lazy_load_failed({ label: errors_lazy_this_view() }),
      )
      fireEvent.click(screen.getByRole("button", { name: common_action_try_again() }))
      fireEvent.click(screen.getByRole("button", { name: common_action_reload() }))
      vDefault.unmount()

      const events = await decodeBeacons(sendBeaconMock)
      const findEvent = (code: string, stallStage: string) => events.find(
        (e) =>
          e.boundary === "lazy_feedback"
          && e.kind === "ui_retry"
          && e.code === code
          && (e.state as { stallStage?: string })?.stallStage === stallStage,
      )
      expect(findEvent("try_again", "lazy:the_app")?.message).toBe("Lazy fallback retry: the app")
      expect(findEvent("reload", "lazy:the_app")?.message).toBe("Lazy fallback reload: the app")
      expect(findEvent("try_again", "lazy:view")?.message).toBe("Lazy fallback retry: view")
      expect(findEvent("reload", "lazy:view")?.message).toBe("Lazy fallback reload: view")
    } finally {
      setLocale("en", { reload: false })
    }
  })

  it("enriches preloadable-lazy 15s timeouts with label, stallStage, elapsedMs, bounded retry dedupe bypass, stable fingerprint, and never guesses DOM script assetPath", async () => {
    vi.useFakeTimers()
    const decoyScript = document.createElement("script")
    decoyScript.src = "https://alook.ai/_next/static/chunks/unrelated-decoy.js"
    document.head.appendChild(decoyScript)
    try {
      const lazy = createPreloadableLazy(
        () => new Promise<() => ReactNode>(() => {}),
        undefined,
        { stage: "the app", displayLabel: errors_lazy_target_app },
      )
      const view = render(<lazy.Component />)
      try {
        // Attempt 0..4: attempts 0, 1, 2, 3 report; attempt 4 is deduped again
        for (let attempt = 0; attempt <= 4; attempt += 1) {
          await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
          expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load the app.")
          if (attempt < 4) {
            fireEvent.click(screen.getByRole("button", { name: "Try again" }))
          }
        }
      } finally {
        view.unmount()
      }

      const events = await decodeBeacons(sendBeaconMock)
      const chunkEvents = events.filter((e) => e.boundary === "lazy_feedback" && e.kind === "chunk_load")
      const retryEvents = events.filter((e) => e.boundary === "lazy_feedback" && e.kind === "ui_retry")
      expect(chunkEvents).toHaveLength(4)
      expect(retryEvents).toHaveLength(4)

      const expectedFingerprint = computeClientErrorFingerprint({
        kind: "chunk_load",
        boundary: "lazy_feedback",
        name: "Error",
        code: "chunk_load",
        surface: "/c/channel",
        message: "",
      })
      for (const [idx, ev] of chunkEvents.entries()) {
        expect(ev.message).toBe("Lazy resource load (the app) timed out after 15s")
        expect(ev.fingerprint).toBe(expectedFingerprint)
        const state = ev.state as Record<string, unknown>
        expect(state.stallStage).toBe("lazy:the_app")
        expect(state.recoveryAttempt).toBe(idx)
        expect(typeof state.elapsedMs).toBe("number")
        expect(state.elapsedMs as number).toBeGreaterThanOrEqual(15_000)
        expect(state.assetPath).toBeUndefined()
        const normalized = normalizeClientErrorEvent(ev as never)
        expect(normalized.state?.stallStage).toBe("lazy:the_app")
        expect(normalized.state?.recoveryAttempt).toBe(idx)
        expect(normalized.state?.elapsedMs).toBe(state.elapsedMs)
      }
      expect(retryEvents.map((e) => (e.state as { recoveryAttempt?: number })?.recoveryAttempt)).toEqual([0, 1, 2, 3])
      expect(retryEvents.every((e) => (e.state as { stallStage?: string })?.stallStage === "lazy:the_app")).toBe(true)
    } finally {
      decoyScript.remove()
    }
  })

  it("propagates label, timeout error, elapsedMs, recoveryAttempt, and single ui_retry through custom ViewRecovery hydration failures", async () => {
    vi.useFakeTimers()
    function ReadyView() {
      return <div>Server View</div>
    }
    const server = createPreloadableLazy(
      async () => ReadyView,
      undefined,
      { view: ViewRecovery, stage: "server settings" },
    )
    await server.preload()
    const host = document.createElement("div")
    host.innerHTML = renderToString(<server.Component />)
    document.body.appendChild(host)

    let attempt = 0
    const gates: Array<PromiseWithResolvers<typeof ReadyView>> = []
    const loader = vi.fn(() => {
      attempt += 1
      const gate = Promise.withResolvers<typeof ReadyView>()
      gates.push(gate)
      return gate.promise
    })
    const client = createPreloadableLazy(
      loader,
      undefined,
      { view: ViewRecovery, stage: "server settings" },
    )
    let root!: ReturnType<typeof hydrateRoot>
    try {
      await act(async () => { root = hydrateRoot(host, <client.Component />) })
      // Hydration timeout (recoveryAttempt = 0)
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load this view")

      // Click Try again on ViewRecovery -> emits single ui_retry (0 double-count) and retries as attempt 1
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
      expect(attempt).toBe(2)

      const events = await decodeBeacons(sendBeaconMock)
      const chunkEvents = events.filter((e) => e.boundary === "lazy_feedback" && e.kind === "chunk_load")
      const retryEvents = events.filter((e) => e.boundary === "lazy_feedback" && e.kind === "ui_retry")
      expect(chunkEvents).toHaveLength(2)
      expect(retryEvents).toHaveLength(1)

      expect(chunkEvents[0]).toMatchObject({
        message: "Lazy resource load (server settings) timed out after 15s",
        state: expect.objectContaining({
          stallStage: "lazy:server_settings",
          recoveryAttempt: 0,
        }),
      })
      expect((chunkEvents[0]?.state as { elapsedMs?: number })?.elapsedMs).toBeGreaterThanOrEqual(15_000)
      expect(chunkEvents[1]).toMatchObject({
        message: "Lazy resource load (server settings) timed out after 15s",
        state: expect.objectContaining({
          stallStage: "lazy:server_settings",
          recoveryAttempt: 1,
        }),
      })
      expect((chunkEvents[1]?.state as { elapsedMs?: number })?.elapsedMs).toBeGreaterThanOrEqual(15_000)
      expect(retryEvents[0]).toMatchObject({
        code: "try_again",
        state: expect.objectContaining({
          stallStage: "lazy:server_settings",
          recoveryAttempt: 0,
        }),
      })
    } finally {
      await act(async () => {
        for (const gate of gates) gate.resolve(ReadyView)
        root.unmount()
      })
      host.remove()
    }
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
