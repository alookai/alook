import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { BusinessSchemaUpdateOverlay } from "./business-schema-update-overlay"

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: vi.fn(),
}))
import { ServiceWorkerRegistration } from "./service-worker-registration"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { WEB_BUILD_ID } from "@/lib/web-build"
import {
  businessSchemaLifecycle,
  registerAutoReloadBlocker,
  registerAutoReloadCleanlinessProbe,
  registerBusinessSchemaOwner,
  requestBusinessSchemaUpdate,
  resetBusinessSchemaLifecycleForTests,
} from "@/lib/business-schema-lifecycle"
import { hasNativeBackOwner, requestNativeBack } from "@/components/ui/native-back-layer"

beforeAll(async () => {
  await import("./business-schema-update-overlay")
})

beforeEach(() => {
  resetBusinessSchemaLifecycleForTests()
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => true,
  }))
})

afterEach(() => {
  resetBusinessSchemaLifecycleForTests()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubLocation(href: string, replace = vi.fn()) {
  const base = window
  vi.stubGlobal("window", new Proxy(base, {
    get(target, key) {
      return key === "location" ? { href, origin: new URL(href).origin, replace } : Reflect.get(target, key, target)
    },
  }))
  return replace
}

function versionJsonResponse(schemaVersion: number, buildId: string) {
  return new Response(JSON.stringify({ schemaVersion, buildId }), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  })
}

function stubVisibility(initial: DocumentVisibilityState) {
  const original = Object.getOwnPropertyDescriptor(document, "visibilityState")
  let current = initial
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => current })
  return {
    set(next: DocumentVisibilityState) { current = next },
    restore() {
      if (original) Object.defineProperty(document, "visibilityState", original)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    },
  }
}

function makeFakeWorker(initialState: ServiceWorkerState, identity?: { schemaVersion?: number; buildId?: string } | null) {
  const worker = Object.assign(new EventTarget(), {
    state: initialState,
    postMessage: vi.fn((message: unknown, transfer?: Transferable[]) => {
      if (identity && typeof message === "object" && message !== null && (message as { type?: unknown }).type === "alook:worker-version") {
        const port = transfer?.[0] as MessagePort | undefined
        port?.postMessage({
          schemaVersion: identity.schemaVersion ?? BUSINESS_SCHEMA_VERSION,
          ...(identity.buildId !== undefined ? { buildId: identity.buildId } : {}),
        })
      }
    }),
  })
  return worker
}

function makeFakeRegistration(opts: {
  installing?: ReturnType<typeof makeFakeWorker> | null
  waiting?: ReturnType<typeof makeFakeWorker> | null
  active?: ReturnType<typeof makeFakeWorker> | null
  update?: ReturnType<typeof vi.fn>
  unregister?: ReturnType<typeof vi.fn>
} = {}) {
  return Object.assign(new EventTarget(), {
    installing: opts.installing ?? null,
    waiting: opts.waiting ?? null,
    active: opts.active ?? makeFakeWorker("activated"),
    update: opts.update ?? vi.fn(async () => undefined),
    unregister: opts.unregister ?? vi.fn(async () => true),
  })
}

function stubSwNavigator(
  reg: ReturnType<typeof makeFakeRegistration>,
  opts: {
    controller?: ReturnType<typeof makeFakeWorker>
    getRegistration?: ReturnType<typeof vi.fn>
    register?: ReturnType<typeof vi.fn>
    onLine?: boolean | (() => boolean)
  } = {},
) {
  const swEvents = new EventTarget()
  const nav: Record<string, unknown> = {
    serviceWorker: Object.assign(swEvents, {
      ...(opts.controller ? { controller: opts.controller } : {}),
      getRegistration: opts.getRegistration ?? vi.fn(async () => reg),
      register: opts.register ?? vi.fn(async () => reg),
    }),
  }
  if (typeof opts.onLine === "function") {
    const getOnLine = opts.onLine
    Object.defineProperty(nav, "onLine", { configurable: true, get: () => getOnLine() })
  } else {
    nav.onLine = opts.onLine ?? true
  }
  vi.stubGlobal("navigator", nav)
  return swEvents
}

async function advance(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

async function mount() {
  await act(async () => {
    render(<><ServiceWorkerRegistration /><span>Online app content</span></>)
  })
}

describe("BusinessSchemaUpdateOverlay UI & ARIA", () => {
  it("renders unified button-free Updating… for <25s (including edgeReady), reveals single converged fallback at >=25s or budgetExhausted, and hides it on ready/failed", async () => {
    vi.useFakeTimers()
    const onRetry = vi.fn()
    const onReload = vi.fn()
    const view = render(<BusinessSchemaUpdateOverlay phase="updating" onRetry={onRetry} onReload={onReload} />)
    try {
      expect(screen.getAllByRole("status")).toHaveLength(1)
      expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true")
      expect(screen.getByText("Updating…")).toBeVisible()
      const progressbar = screen.getByRole("progressbar", { name: "Update progress" })
      expect(progressbar).toHaveAttribute("aria-valuemin", "0")
      expect(progressbar).toHaveAttribute("aria-valuemax", "100")
      expect(Number(progressbar.getAttribute("aria-valuenow"))).toBe(6)
      expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

      // edgeReady before 25s lifts progress bar but MUST NOT prematurely reveal Reload now
      view.rerender(<BusinessSchemaUpdateOverlay phase="updating" edgeReady onRetry={onRetry} onReload={onReload} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(24_000) })
      expect(Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(86)
      expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

      // >=25s timeout fallback: reveals single converged Reload now button
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
      expect(screen.getByText(/taking longer than expected/i)).toBeVisible()
      expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible()
      fireEvent.click(screen.getByRole("button", { name: "Reload now" }))
      expect(onReload).toHaveBeenCalledOnce()

      // budgetExhausted immediately reveals single converged Reload now fallback
      view.rerender(<BusinessSchemaUpdateOverlay phase="updating" budgetExhausted onRetry={onRetry} onReload={onReload} />)
      expect(screen.getByText(/Automatic retries paused/i)).toBeVisible()
      expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible()

      // ready: fills to 100%, shows Refreshing…, hides Reload now
      view.rerender(<BusinessSchemaUpdateOverlay phase="updating" edgeReady ready onRetry={onRetry} onReload={onReload} />)
      expect(screen.getAllByRole("status")).toHaveLength(1)
      expect(screen.getByRole("progressbar", { name: "Update progress" })).toHaveAttribute("aria-valuenow", "100")
      expect(screen.getByText("Refreshing…")).toBeVisible()
      expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

      // failed: role=alert, zero role=status, Try again button
      view.rerender(<BusinessSchemaUpdateOverlay phase="failed" onRetry={onRetry} onReload={onReload} />)
      expect(screen.getByRole("alert")).toBeVisible()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
      expect(screen.getByText("Couldn't finish updating")).toBeVisible()
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      expect(onRetry).toHaveBeenCalledOnce()
    } finally {
      view.unmount()
    }
  })

  it("pauses overlay progress while hidden and resets cleanly on failed -> updating retry", async () => {
    vi.useFakeTimers()
    const onRetry = vi.fn()
    const vis = stubVisibility("visible")
    const view = render(<BusinessSchemaUpdateOverlay phase="updating" onRetry={onRetry} />)
    try {
      await advance(10_000)
      const beforeHide = Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))
      expect(beforeHide).toBeGreaterThan(15)

      vis.set("hidden")
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))).toBe(beforeHide)

      view.rerender(<BusinessSchemaUpdateOverlay phase="failed" onRetry={onRetry} />)
      view.rerender(<BusinessSchemaUpdateOverlay phase="updating" onRetry={onRetry} />)
      expect(Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))).toBe(6)
    } finally {
      view.unmount()
      vis.restore()
    }
  })
})

describe("ServiceWorkerRegistration overlay & /version.json discovery", () => {
  it("drives Reload now from real requestBusinessSchemaUpdate + /version.json flip with single role=status", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.useFakeTimers()
    const replace = stubLocation("https://alook.test/c/me")
    vi.stubGlobal("navigator", { onLine: true })
    sessionStorage.clear()

    let liveSchema = BUSINESS_SCHEMA_VERSION
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(liveSchema, liveSchema > BUSINESS_SCHEMA_VERSION ? "build-new" : WEB_BUILD_ID)))

    let releaseOwner!: () => void
    const ownerHold = new Promise<void>(resolve => { releaseOwner = resolve })
    const unregisterOwner = registerBusinessSchemaOwner(() => ownerHold)
    const view = render(<><ServiceWorkerRegistration /><span>Current conversation</span></>)
    try {
      await act(async () => {
        requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getAllByRole("status")).toHaveLength(1)
      expect(screen.getByText("Updating…")).toBeVisible()
      expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()
      expect(hasNativeBackOwner(document)).toBe(true)
      expect(requestNativeBack(document)).toBe("blocked")

      // Flip /version.json -> edgeReady lifts progress while staying button-free for <25s; >=25s reveals Reload now
      liveSchema = BUSINESS_SCHEMA_VERSION + 1
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(screen.getAllByRole("status")).toHaveLength(1)
      expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()
      await act(async () => { await vi.advanceTimersByTimeAsync(21_000) })
      expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible()

      // Release owner -> progresses to ready=true & replaces location
      releaseOwner()
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(replace).toHaveBeenCalledOnce()
      expect(screen.getByRole("progressbar", { name: "Update progress" })).toHaveAttribute("aria-valuenow", "100")

      // Failed state has zero role=status and shows Try again
      await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
      expect(screen.getByRole("alert")).toBeVisible()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()
    } finally {
      releaseOwner()
      unregisterOwner()
      view.unmount()
    }
  })

  it("degrades cleanly to inline fallback when the lazy overlay chunk fails to load", async () => {
    vi.stubEnv("NODE_ENV", "development")
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const replace = stubLocation("https://alook.test/c/me")
    vi.stubGlobal("navigator", { onLine: true })
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION + 1, "build-fallback")))
    vi.resetModules()
    vi.doMock("./business-schema-update-overlay", () => {
      throw new Error("ChunkLoadError: Loading chunk failed (404)")
    })
    try {
      const [{ ServiceWorkerRegistration: IsolatedRegistration }, { businessSchemaLifecycle: isolatedLifecycle }] = await Promise.all([
        import("./service-worker-registration"),
        import("@/lib/business-schema-lifecycle"),
      ])
      const view = render(<IsolatedRegistration />)
      try {
        await act(async () => isolatedLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
        await waitFor(() => expect(screen.getByText("Updating…")).toBeVisible())
        expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

        await act(async () => isolatedLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1, budgetExhausted: true })))
        expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible()
        fireEvent.click(screen.getByRole("button", { name: "Reload now" }))
        await waitFor(() => expect(replace).toHaveBeenCalledOnce())

        await act(async () => isolatedLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
        expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()
      } finally {
        view.unmount()
      }
    } finally {
      vi.doUnmock("./business-schema-update-overlay")
      vi.resetModules()
      errorSpy.mockRestore()
    }
  })

  it("registers Android Tauri back guard only while overlay is visible on Android mobile", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36")
    const unregister = vi.fn(async () => undefined)
    const onBackButtonPress = vi.fn(async (_cb: () => void) => ({ unregister }))
    vi.stubGlobal("__TAURI__", { app: { onBackButtonPress } })
    stubLocation("https://alook.test/c/me")
    const view = render(<ServiceWorkerRegistration />)
    try {
      expect(onBackButtonPress).not.toHaveBeenCalled()
      await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
      await waitFor(() => expect(onBackButtonPress).toHaveBeenCalledTimes(1))
      expect(() => onBackButtonPress.mock.calls[0]![0]()).not.toThrow()
      await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })))
      await waitFor(() => expect(unregister).toHaveBeenCalledTimes(1))
    } finally {
      view.unmount()
    }

    // Desktop UA does NOT register Android back handler, and development mode does NOT register /sw.js
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")
    const desktopRegister = vi.fn()
    vi.stubGlobal("navigator", { serviceWorker: { register: desktopRegister } })
    onBackButtonPress.mockClear()
    const desktopView = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
      expect(onBackButtonPress).not.toHaveBeenCalled()
      expect(desktopRegister).not.toHaveBeenCalled()
    } finally {
      desktopView.unmount()
    }
  })

  it("registers /sw.js in production, keeps public routes out of overlay, and degrades on SW failure/unsupported", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const register = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({})
    vi.stubGlobal("navigator", { serviceWorker: Object.assign(new EventTarget(), { register }) })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    stubLocation("https://alook.test/pricing")
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    const view = render(<><ServiceWorkerRegistration /><span>Online app content</span></>)
    try {
      await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
      expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
      expect(warn).toHaveBeenCalledWith("Public asset service worker registration unavailable")
      expect(fetchMock).not.toHaveBeenCalled()

      await act(async () => { window.dispatchEvent(new Event("online")) })
      await waitFor(() => expect(register).toHaveBeenCalledTimes(2))

      await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByText("Online app content")).toBeVisible()
    } finally {
      view.unmount()
    }

    // SecurityError getter & unsupported navigator keep rendering cleanly
    const denied = Object.defineProperty({}, "serviceWorker", { get() { throw new Error("denied") } })
    vi.stubGlobal("navigator", denied)
    await mount()
    expect(screen.getByText("Online app content")).toBeVisible()
  })

  it("registers /sw.js on hidden business-route mount without polling /version.json and self-heals via getRegistration after SW unregister", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const vis = stubVisibility("hidden")
    stubLocation("https://alook.test/c/me")
    let activeRegistration: object | undefined
    const getRegistration = vi.fn(async () => activeRegistration)
    const register = vi.fn(async () => {
      activeRegistration = { scope: "https://alook.test/" }
      return activeRegistration
    })
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })
    const fetchMock = vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID))
    vi.stubGlobal("fetch", fetchMock)

    const view = render(<ServiceWorkerRegistration />)
    try {
      // Hidden mount registers /sw.js immediately without polling /version.json
      await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
      expect(getRegistration).toHaveBeenCalledWith("/")
      expect(fetchMock).not.toHaveBeenCalled()

      // Visible focus with existing registration does not re-register, but does check /version.json
      vis.set("visible")
      await act(async () => { window.dispatchEvent(new Event("focus")) })
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      expect(register).toHaveBeenCalledTimes(1)

      // Sibling tab unregisters SW -> next focus self-heals by re-registering /sw.js
      activeRegistration = undefined
      await act(async () => { window.dispatchEvent(new Event("focus")) })
      await waitFor(() => expect(register).toHaveBeenCalledTimes(2))
    } finally {
      view.unmount()
      vis.restore()
    }
  })

  it("falls through to container.register when existing.update() rejects on an uninstalling registration, while keeping cooldown and hidden early returns", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const vis = stubVisibility("hidden")
    stubLocation("https://alook.test/c/me")
    const update = vi.fn().mockRejectedValueOnce(new TypeError("Failed to update a ServiceWorker: registration is uninstalling"))
    const existing = { scope: "https://alook.test/", update }
    const getRegistration = vi.fn(async () => existing)
    const register = vi.fn(async () => existing)
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)))

    const view = render(<ServiceWorkerRegistration />)
    try {
      // Hidden mount with existing registration returns early without calling update() or register()
      await advance()
      expect(getRegistration).toHaveBeenCalledWith("/")
      expect(update).not.toHaveBeenCalled()
      expect(register).not.toHaveBeenCalled()

      // Visible focus calls existing.update(); W3C uninstalling rejection falls through to register()
      vis.set("visible")
      await act(async () => {
        window.dispatchEvent(new Event("focus"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(update).toHaveBeenCalledTimes(1)
      expect(register).toHaveBeenCalledTimes(1)
      expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })

      // Subsequent focus within cooldown returns early without calling update() or register() again
      await act(async () => {
        window.dispatchEvent(new Event("focus"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(update).toHaveBeenCalledTimes(1)
      expect(register).toHaveBeenCalledTimes(1)
    } finally {
      view.unmount()
      vis.restore()
    }
  })

  it("forces container.register(/sw.js) and registration.update() directly on upgrade-marker reload even when hidden or a prior registration lingers", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const vis = stubVisibility("hidden")
    try {
      const upgradeUrl = `https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}%3A${WEB_BUILD_ID}`
      stubLocation(upgradeUrl)
      const update = vi.fn(async () => undefined)
      const existing = { scope: "https://alook.test/", update }
      const getRegistration = vi.fn(async () => existing)
      const register = vi.fn(async () => existing)
      vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })
      vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)))

      const hiddenView = render(<ServiceWorkerRegistration />)
      try {
        await advance()
        expect(getRegistration).not.toHaveBeenCalled()
        expect(register).toHaveBeenCalledTimes(1)
        expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
        expect(update).toHaveBeenCalledTimes(1)
      } finally {
        hiddenView.unmount()
      }

      vis.set("visible")
      stubLocation(`https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}%3A${WEB_BUILD_ID}`)
      const visibleView = render(<ServiceWorkerRegistration />)
      try {
        await advance()
        expect(getRegistration).not.toHaveBeenCalled()
        expect(register).toHaveBeenCalledTimes(2)
        expect(update).toHaveBeenCalledTimes(2)
      } finally {
        visibleView.unmount()
      }
    } finally {
      vis.restore()
    }
  })

  it("discovers /version.json on mount, focus, 10m visible interval, and auto-updates only when hidden and clean", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const vis = stubVisibility("visible")
    let dirty = true
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => dirty)
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    const replace = stubLocation("https://alook.test/c/me")
    const register = vi.fn(async () => ({}))
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { register } })
    let liveBuild = WEB_BUILD_ID
    const fetchMock = vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, liveBuild))
    vi.stubGlobal("fetch", fetchMock)
    sessionStorage.clear()

    const view = render(<ServiceWorkerRegistration />)
    try {
      await advance()
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // Visible 10m periodic check discovers new same-schema build: renders null (rail handles UI), no forced replace
      liveBuild = "build-same-schema-next"
      await advance(600_000)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "build-same-schema-next" })
      expect(screen.queryByTestId("business-schema-update")).not.toBeInTheDocument()
      expect(screen.queryByTestId("document-update-pill")).not.toBeInTheDocument()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(replace).not.toHaveBeenCalled()

      // Hidden while dirty: pauses 10m interval and stays deferred
      vis.set("hidden")
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        await vi.advanceTimersByTimeAsync(1_200_000)
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(replace).not.toHaveBeenCalled()

      // Clean and hidden: triggers location.replace, retires owners only on pagehide
      dirty = false
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(replace).toHaveBeenCalledOnce()
      expect(retired).not.toHaveBeenCalled()
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })
      expect(retired).toHaveBeenCalledExactlyOnceWith(false)
    } finally {
      view.unmount()
      removeProbe()
      removeBlocker()
      unregisterOwner()
      vis.restore()
    }
  })

  it("does NOT force-refresh a visible unfocused Desktop window after 60s blur (protects split-screen reading) while still catching global ChunkLoadError", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    let focused = true
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockImplementation(() => focused)
    let dirty = false
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => dirty)
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    const replace = stubLocation("https://alook.test/c/me")
    const register = vi.fn(async () => ({}))
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { register } })
    let liveBuild = WEB_BUILD_ID
    const fetchMock = vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, liveBuild))
    vi.stubGlobal("fetch", fetchMock)
    sessionStorage.clear()

    const view = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect((window as Window & { __ALOOK_HYDRATED__?: number }).__ALOOK_HYDRATED__).toBe(1)

      // 1. Discover new same-schema build while focused -> stays put
      liveBuild = "build-desktop-next"
      await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
      expect(replace).not.toHaveBeenCalled()

      // 2. Blur >= 60s (and across 10m poll) while visible -> stays put (never interrupts split-screen reading)
      focused = false
      await act(async () => {
        window.dispatchEvent(new Event("blur"))
        await vi.advanceTimersByTimeAsync(660_000)
      })
      expect(replace).not.toHaveBeenCalled()
      expect(retired).not.toHaveBeenCalled()

      // 3. Global window error & unhandledrejection ChunkLoadError on focused clean window -> reloads immediately; non-chunk error ignored
      replace.mockClear()
      sessionStorage.clear()
      const globalErrRetired = vi.fn(async () => undefined)
      const unsubGlobalErrOwner = registerBusinessSchemaOwner(globalErrRetired)
      try {
        focused = true
        await act(async () => { window.dispatchEvent(new Event("focus")) })
        liveBuild = "build-global-err"
        await act(async () => {
          window.dispatchEvent(new ErrorEvent("error", { error: new TypeError("unrelated") }))
          await vi.advanceTimersByTimeAsync(0)
        })
        expect(replace).not.toHaveBeenCalled()

        await act(async () => {
          window.dispatchEvent(new ErrorEvent("error", {
            error: Object.assign(new Error("Loading chunk 12 failed"), { name: "ChunkLoadError" }),
          }))
          await vi.advanceTimersByTimeAsync(0)
        })
        expect(replace).toHaveBeenCalledOnce()
        await act(async () => { window.dispatchEvent(new Event("pagehide")) })
        expect(globalErrRetired).toHaveBeenCalledExactlyOnceWith(false)
      } finally {
        unsubGlobalErrOwner()
      }

      // Unhandledrejection ChunkLoadError also triggers clean foreground reload (and respects dirty blocker)
      replace.mockClear()
      sessionStorage.clear()
      dirty = true
      liveBuild = "build-global-rej"
      const rejEvent = Object.assign(new Event("unhandledrejection"), {
        reason: Object.assign(new Error("Failed to fetch dynamically imported module"), { name: "ChunkLoadError" }),
      })
      await act(async () => {
        window.dispatchEvent(rejEvent)
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(replace).not.toHaveBeenCalled()
      dirty = false
      await act(async () => {
        window.dispatchEvent(rejEvent)
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(replace).toHaveBeenCalledOnce()
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })

      // Script ErrorEvent with error === null and ChunkLoadError message also triggers clean foreground reload
      replace.mockClear()
      sessionStorage.clear()
      liveBuild = "build-global-null-error"
      await act(async () => {
        window.dispatchEvent(new ErrorEvent("error", { error: null, message: "Loading chunk 19 failed" }))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(replace).toHaveBeenCalledOnce()
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })
    } finally {
      hasFocusSpy.mockRestore()
      view.unmount()
      removeProbe()
      removeBlocker()
      unregisterOwner()
    }
  })

  it("handles Page Lifecycle freeze/resume without navigating while frozen and updates cleanly on reopen when uninteracted", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    const visibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const replace = stubLocation("https://alook.test/c/me")
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { register: vi.fn(async () => ({})) } })
    let liveBuild = WEB_BUILD_ID
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, liveBuild)))
    sessionStorage.clear()

    const view = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })

      // 1. Freeze prevents navigation even when a newer build is announced
      liveBuild = "build-after-freeze"
      await act(async () => {
        document.dispatchEvent(new Event("freeze"))
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(replace).not.toHaveBeenCalled()

      // 2. Resume clears freeze and checks /version.json -> auto-updates cleanly while uninteracted
      await act(async () => {
        document.dispatchEvent(new Event("resume"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(replace).toHaveBeenCalledOnce()
      expect(new URL(replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:build-after-freeze`)
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })
    } finally {
      view.unmount()
      removeProbe()
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })

  it("debounces existing.update(), does not navigate on native suspended, arms push lock on native resume, reacts to controllerchange while hidden, and checks /version.json on /sign-in -> /c/me SPA transition", async () => {
    vi.useFakeTimers()
    vi.stubEnv("NODE_ENV", "production")
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
    let currentPath = "/sign-in"
    let currentHref = "https://alook.test/sign-in"
    let suspendedHandler: (() => void) | undefined
    let resumedHandler: (() => void) | undefined
    const replace = vi.fn()
    const baseWindow = window
    vi.stubGlobal("window", new Proxy(baseWindow, {
      get(target, key) {
        if (key === "location") return { get href() { return currentHref }, origin: "https://alook.test", replace, reload: vi.fn() }
        const value = Reflect.get(target, key, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    }))
    const swEvents = new EventTarget()
    const update = vi.fn(async () => undefined)
    const unregister = vi.fn(async () => true)
    const existingReg = { update, unregister }
    vi.stubGlobal("navigator", {
      onLine: true,
      serviceWorker: Object.assign(swEvents, {
        getRegistration: vi.fn(async () => existingReg),
        register: vi.fn(async () => existingReg),
      }),
    })
    let liveBuild = WEB_BUILD_ID
    const fetchMock = vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, liveBuild))
    vi.stubGlobal("fetch", fetchMock)
    sessionStorage.clear()
    vi.resetModules()
    vi.doMock("next/navigation", () => ({ usePathname: () => currentPath }))
    vi.doMock("@/lib/native-window-lifecycle", () => ({
      listenNativeWindowLifecycle: (handlers: { resumed: () => void; suspended: () => void }) => {
        suspendedHandler = handlers.suspended
        resumedHandler = handlers.resumed
        return () => {}
      },
    }))

    try {
      const [{ ServiceWorkerRegistration: IsolatedRegistration }, isolatedLifecycle, isolatedGuard] = await Promise.all([
        import("./service-worker-registration"),
        import("@/lib/business-schema-lifecycle"),
        import("@/lib/service-worker/auto-reload-guard"),
      ])
      let clean = false
      const removeProbe = isolatedLifecycle.registerAutoReloadCleanlinessProbe(() => clean)
      const view = render(<IsolatedRegistration />)
      try {
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        // 1. Existing SW registration gets update() called once and debounced within 60s
        expect(update).toHaveBeenCalledTimes(1)
        await act(async () => { window.dispatchEvent(new Event("online")); await vi.advanceTimersByTimeAsync(0) })
        expect(update).toHaveBeenCalledTimes(1)

        // 2. SPA navigation from /sign-in -> /c/me triggers /version.json check
        const fetchesBeforeNav = fetchMock.mock.calls.length
        liveBuild = "build-spa-entry"
        currentPath = "/c/me"
        currentHref = "https://alook.test/c/me"
        view.rerender(<IsolatedRegistration />)
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        expect(fetchMock.mock.calls.length).toBe(fetchesBeforeNav + 1)
        expect(isolatedLifecycle.businessSchemaLifecycle.get().availableBuildId).toBe("build-spa-entry")
        expect(replace).not.toHaveBeenCalled()

        // 3. Native suspended callback MUST NOT navigate even when clean while OS is freezing the WebView
        clean = true
        await act(async () => { suspendedHandler?.(); await vi.advanceTimersByTimeAsync(0) })
        expect(replace).not.toHaveBeenCalled()

        // 4. Native resumed arms push activation lock before checking /version.json; releasing lock allows clean resume update
        await act(async () => { resumedHandler?.(); await vi.advanceTimersByTimeAsync(0) })
        expect(replace).not.toHaveBeenCalled()
        await act(async () => { isolatedGuard.releasePushActivationLock(); await vi.advanceTimersByTimeAsync(0) })
        expect(replace).toHaveBeenCalledOnce()
        await act(async () => { window.dispatchEvent(new Event("pagehide")) })

        // 5. Hidden clean tab reacts to SW controllerchange and auto-updates immediately
        replace.mockClear()
        sessionStorage.clear()
        visibility = "hidden"
        liveBuild = "build-controllerchange"
        await act(async () => {
          swEvents.dispatchEvent(new Event("controllerchange"))
          await vi.advanceTimersByTimeAsync(0)
        })
        expect(replace).toHaveBeenCalledOnce()
        expect(new URL(replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
          .toBe(`${BUSINESS_SCHEMA_VERSION}:build-controllerchange`)
        await act(async () => { window.dispatchEvent(new Event("pagehide")) })
      } finally {
        view.unmount()
        removeProbe()
      }
    } finally {
      vi.doUnmock("next/navigation")
      vi.doUnmock("@/lib/native-window-lifecycle")
      vi.resetModules()
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })

  it("renders null on same-schema availableBuildId when dirty, and auto-updates immediately on cold open when clean", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const replace = stubLocation("https://alook.test/c/me")
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { register: vi.fn(async () => ({})) } })
    let liveBuild = WEB_BUILD_ID
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, liveBuild)))
    sessionStorage.clear()

    // 1. Dirty visible window: renders null both when up-to-date and when a newer same-schema build is discovered
    const removeProbe = registerAutoReloadCleanlinessProbe(() => false)
    const view = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(view.container.firstChild).toBeNull()

      liveBuild = "build-same-schema-dirty"
      await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "build-same-schema-dirty" })
      expect(view.container.firstChild).toBeNull()
      expect(screen.queryByTestId("document-update-pill")).not.toBeInTheDocument()
      expect(replace).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      removeProbe()
    }

    // 2. Cold open on Build A when /version.json returns Build B within 5s and user hasn't interacted -> switches immediately
    replace.mockClear()
    sessionStorage.clear()
    resetBusinessSchemaLifecycleForTests()
    liveBuild = "build-cold-immediate"
    const removeCleanProbe = registerAutoReloadCleanlinessProbe(() => true)
    const coldView = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(replace).toHaveBeenCalledOnce()
      expect(new URL(replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:build-cold-immediate`)
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })
    } finally {
      coldView.unmount()
      removeCleanProbe()
    }
  })

  it("re-opens the resume window on online after >5s offline wake when uninteracted, but stays put if user already interacted", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const replace = stubLocation("https://alook.test/c/me")
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { register: vi.fn(async () => ({})) } })
    let offline = true
    let liveBuild = "build-after-wifi-reconnect"
    vi.stubGlobal("fetch", vi.fn(async () => {
      if (offline) throw new TypeError("Failed to fetch")
      return versionJsonResponse(BUSINESS_SCHEMA_VERSION, liveBuild)
    }))
    sessionStorage.clear()
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)

    // (a) Cold-open / wake offline >5s (+10s) with zero user interaction -> online -> immediately auto-reloads to N+1
    const viewA = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(replace).not.toHaveBeenCalled()

      offline = false
      await act(async () => {
        window.dispatchEvent(new Event("online"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(replace).toHaveBeenCalledOnce()
      expect(new URL(replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:build-after-wifi-reconnect`)
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })
    } finally {
      viewA.unmount()
    }

    // (b) Wake -> user interacts -> offline >5s (+10s) -> online -> discovers build but does NOT auto-reload
    replace.mockClear()
    sessionStorage.clear()
    resetBusinessSchemaLifecycleForTests()
    offline = true
    liveBuild = "build-after-interaction-wifi"
    const viewB = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => {
        window.dispatchEvent(new Event("pointerdown"))
        await vi.advanceTimersByTimeAsync(10_000)
      })
      offline = false
      await act(async () => {
        window.dispatchEvent(new Event("online"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(businessSchemaLifecycle.get().availableBuildId).toBe("build-after-interaction-wifi")
      expect(replace).not.toHaveBeenCalled()
    } finally {
      viewB.unmount()
      removeProbe()
    }
  })

  it("notifies auto-reload listeners AFTER unregistering when useAutoReloadBlocker deactivates or unmounts", async () => {
    const [{ useAutoReloadBlocker }, { isDocumentCleanForAutoUpdate, registerAutoReloadCleanlinessProbe, subscribeAutoReloadBlockerChanges }] = await Promise.all([
      import("@/hooks/use-auto-reload-blocker"),
      import("@/lib/service-worker/auto-reload-guard"),
    ])
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const observedCleanStates: boolean[] = []
    const unsub = subscribeAutoReloadBlockerChanges(() => {
      observedCleanStates.push(isDocumentCleanForAutoUpdate())
    })
    function Blocker({ active, dirty }: { active: boolean; dirty: boolean }) {
      useAutoReloadBlocker(() => dirty, active)
      return null
    }
    const view = render(<Blocker active dirty />)
    try {
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      observedCleanStates.length = 0
      view.rerender(<Blocker active={false} dirty />)
      expect(observedCleanStates).toEqual([true])

      view.rerender(<Blocker active dirty />)
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      observedCleanStates.length = 0
      view.unmount()
      expect(observedCleanStates).toEqual([true])
    } finally {
      unsub()
      removeProbe()
    }
  })

  it("keeps public routes free of BroadcastChannel and capture interaction listeners", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    stubLocation("https://alook.test/")
    const register = vi.fn(async () => ({}))
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { register } })
    const broadcastCtor = vi.fn()
    vi.stubGlobal("BroadcastChannel", broadcastCtor)
    const addListenerSpy = vi.spyOn(window, "addEventListener")
    const originalReadyState = Object.getOwnPropertyDescriptor(document, "readyState")
    Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" })

    const view = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(broadcastCtor).not.toHaveBeenCalled()
      const registeredTypes = addListenerSpy.mock.calls.map(([type]) => type)
      expect(registeredTypes).not.toContain("pointerdown")
      expect(registeredTypes).not.toContain("keydown")
      expect(registeredTypes).not.toContain("wheel")
      expect(register).not.toHaveBeenCalled()

      await act(async () => {
        window.dispatchEvent(new Event("load"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(register).toHaveBeenCalledOnce()

      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        await vi.advanceTimersByTimeAsync(0)
      })
    } finally {
      view.unmount()
      if (originalReadyState) Object.defineProperty(document, "readyState", originalReadyState)
      else delete (document as { readyState?: DocumentReadyState }).readyState
    }
  })

  it("latches arrivedFromUpgrade force-register across effect re-runs before register completes", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const originalReadyState = Object.getOwnPropertyDescriptor(document, "readyState")
    Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" })
    const marker = `${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}`
    let currentPath = "/"
    let currentHref = `https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(marker)}`
    const replace = vi.fn()
    const baseWindow = window
    vi.stubGlobal("window", new Proxy(baseWindow, {
      get(target, key) {
        if (key === "location") {
          const parsed = new URL(currentHref)
          return { href: currentHref, origin: parsed.origin, pathname: parsed.pathname, search: parsed.search, replace }
        }
        const value = Reflect.get(target, key, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    }))
    const update = vi.fn(async () => undefined)
    const getRegistration = vi.fn(async () => ({ update }))
    const register = vi.fn(async () => ({}))
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)))
    vi.resetModules()
    vi.doMock("next/navigation", () => ({ usePathname: () => currentPath }))

    try {
      const { ServiceWorkerRegistration: IsolatedRegistration } = await import("./service-worker-registration")
      const view = render(<IsolatedRegistration />)
      try {
        // First effect sees isBusinessRoute=false (pathname="/") while location is /c/me?__alook_schema_update=...:
        // rememberBusinessUpdateAttempt() strips the query param and latches pendingForceRegisterRef before waiting for load.
        expect(register).not.toHaveBeenCalled()
        // Effect re-runs when transitioning onto isBusinessRoute=true before window load fires.
        currentPath = "/c/me"
        currentHref = "https://alook.test/c/me"
        view.rerender(<IsolatedRegistration />)
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        expect(register).toHaveBeenCalledExactlyOnceWith("/sw.js", { scope: "/", updateViaCache: "none" })
        expect(getRegistration).not.toHaveBeenCalled()
        expect(update).not.toHaveBeenCalled()
      } finally {
        view.unmount()
      }
    } finally {
      vi.doUnmock("next/navigation")
      vi.resetModules()
      if (originalReadyState) Object.defineProperty(document, "readyState", originalReadyState)
      else delete (document as { readyState?: DocumentReadyState }).readyState
    }
  })

  it("forces registration.update() after force-register when resurrected registration has no installing worker (including stale waiting), and handles rejection", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const marker = `${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}`
    const upgradeUrl = `https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(marker)}`
    const fetchMock = vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID))
    vi.stubGlobal("fetch", fetchMock)

    const mountWithRegistration = async (
      url: string,
      reg: { installing?: object | null; waiting?: object | null; active?: object | null; update: ReturnType<typeof vi.fn> },
    ) => {
      resetBusinessSchemaLifecycleForTests()
      sessionStorage.clear()
      stubLocation(url)
      const getRegistration = vi.fn(async () => undefined)
      const register = vi.fn(async () => reg)
      vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })
      const view = render(<ServiceWorkerRegistration />)
      try {
        await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
        await act(async () => { await Promise.resolve() })
      } finally {
        view.unmount()
      }
      return { getRegistration, register }
    }

    // (a) shouldForceRegister + already-active registration (installing=null, waiting=null) -> calls registration.update()
    const activeUpdate = vi.fn(async () => undefined)
    const activeCall = await mountWithRegistration(upgradeUrl, {
      installing: null,
      waiting: null,
      active: { state: "activated" },
      update: activeUpdate,
    })
    expect(activeCall.getRegistration).not.toHaveBeenCalled()
    expect(activeUpdate).toHaveBeenCalledTimes(1)

    // (b) shouldForceRegister + installing worker already present -> does NOT redundantly call update()
    const installingUpdate = vi.fn(async () => undefined)
    await mountWithRegistration(upgradeUrl, {
      installing: { state: "installing" },
      waiting: null,
      active: { state: "activated" },
      update: installingUpdate,
    })
    expect(installingUpdate).not.toHaveBeenCalled()

    // (b2) shouldForceRegister + stale waiting worker present -> STILL invokes update() so newer /sw.js can supersede it
    const waitingUpdate = vi.fn(async () => undefined)
    await mountWithRegistration(upgradeUrl, {
      installing: null,
      waiting: { state: "installed" },
      active: { state: "activated" },
      update: waitingUpdate,
    })
    expect(waitingUpdate).toHaveBeenCalledTimes(1)

    // (c) Normal registration (shouldForceRegister === false) -> does NOT redundantly call registration.update()
    const normalUpdate = vi.fn(async () => undefined)
    const normalCall = await mountWithRegistration("https://alook.test/c/me", {
      installing: null,
      waiting: null,
      active: { state: "activated" },
      update: normalUpdate,
    })
    expect(normalCall.getRegistration).toHaveBeenCalledWith("/")
    expect(normalUpdate).not.toHaveBeenCalled()

    // (d) Rejecting registration.update() is swallowed cleanly without unhandled rejection or unavailable warning
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on("unhandledRejection", onUnhandled)
    try {
      const failingUpdate = vi.fn(async () => { throw new Error("update transient failure") })
      await mountWithRegistration(upgradeUrl, {
        installing: null,
        waiting: null,
        active: { state: "activated" },
        update: failingUpdate,
      })
      expect(failingUpdate).toHaveBeenCalledTimes(1)
      expect(unhandled).toEqual([])
      expect(warn).not.toHaveBeenCalledWith("Public asset service worker registration unavailable")
    } finally {
      process.off("unhandledRejection", onUnhandled)
      warn.mockRestore()
    }
  })

  it("pokes SKIP_WAITING on waiting and installing->installed workers, emits sw_waiting_stuck once after 15s, and cleans up on activation, controllerchange, or unmount", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)))
    sessionStorage.clear()

    const reportClientErrorSpy = vi.fn()
    vi.resetModules()
    vi.doMock("@alook/shared/client-errors/collector", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@alook/shared/client-errors/collector")>()),
      reportClientError: (...args: unknown[]) => reportClientErrorSpy(...args),
    }))

    try {
      const { ServiceWorkerRegistration: IsolatedRegistration } = await import("./service-worker-registration")

      // 1. Waiting worker present on existing registration -> pokes SKIP_WAITING immediately; clears timer on activation (0 telemetry)
      stubLocation("https://alook.test/c/me")
      const waiting1 = makeFakeWorker("installed")
      stubSwNavigator(makeFakeRegistration({ waiting: waiting1 }))
      const view1 = render(<IsolatedRegistration />)
      await advance()
      expect(waiting1.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
      waiting1.state = "activated"
      waiting1.dispatchEvent(new Event("statechange"))
      await advance(20_000)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()
      view1.unmount()

      // 2. Installing worker transitions via updatefound + statechange -> pokes SKIP_WAITING; controllerchange cancels timer (0 telemetry)
      const reg2 = makeFakeRegistration()
      const swEvents2 = stubSwNavigator(reg2)
      const view2 = render(<IsolatedRegistration />)
      await advance()
      const installing2 = makeFakeWorker("installing")
      reg2.installing = installing2
      reg2.dispatchEvent(new Event("updatefound"))
      expect(installing2.postMessage).not.toHaveBeenCalled()
      installing2.state = "installed"
      reg2.waiting = installing2
      reg2.installing = null
      installing2.dispatchEvent(new Event("statechange"))
      expect(installing2.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
      swEvents2.dispatchEvent(new Event("controllerchange"))
      await advance(20_000)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()
      view2.unmount()

      // 3. Unmount before 15s cleans up timer (0 telemetry)
      const waiting3 = makeFakeWorker("installed")
      stubSwNavigator(makeFakeRegistration({ waiting: waiting3 }))
      const view3 = render(<IsolatedRegistration />)
      await advance()
      expect(waiting3.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
      view3.unmount()
      await advance(20_000)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()

      // 4. Waiting worker stays "installed" for >=15s on force-register -> emits sw_waiting_stuck ONCE per session
      stubLocation(`https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(`${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}`)}`)
      const waiting4 = makeFakeWorker("installed")
      stubSwNavigator(makeFakeRegistration({ waiting: waiting4 }))
      const view4 = render(<IsolatedRegistration />)
      await advance()
      expect(waiting4.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
      await advance(14_999)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()
      await advance(1)
      expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
      expect(reportClientErrorSpy).toHaveBeenCalledWith(
        "Service worker waiting activation timed out",
        expect.objectContaining({
          kind: "sw_update_failed",
          boundary: "service_worker_registration",
          code: "sw_waiting_stuck",
          noStack: true,
          state: expect.objectContaining({
            elapsedMs: 15_000,
            stallStage: "sw_waiting",
          }),
          force: true,
        }),
      )
      view4.unmount()

      // Second stuck worker in the same session MUST NOT emit a duplicate sw_waiting_stuck report
      const waiting5 = makeFakeWorker("installed")
      stubSwNavigator(makeFakeRegistration({ waiting: waiting5 }))
      const view5 = render(<IsolatedRegistration />)
      await advance(20_000)
      expect(waiting5.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
      expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
      view5.unmount()
    } finally {
      vi.doUnmock("@alook/shared/client-errors/collector")
      vi.resetModules()
    }
  })

  it("emits sw_register_failed once per session on non-SecurityError register rejections and skips expected SecurityError", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)))
    sessionStorage.clear()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const reportClientErrorSpy = vi.fn()
    vi.resetModules()
    vi.doMock("@alook/shared/client-errors/collector", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@alook/shared/client-errors/collector")>()),
      reportClientError: (...args: unknown[]) => reportClientErrorSpy(...args),
    }))
    try {
      const { ServiceWorkerRegistration: IsolatedRegistration } = await import("./service-worker-registration")
      stubLocation("https://alook.test/c/me")

      // 1. Expected SecurityError (private mode / restricted storage) is skipped
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: {
          getRegistration: vi.fn(async () => undefined),
          register: vi.fn(async () => { throw new DOMException("Storage blocked", "SecurityError") }),
        },
      })
      const viewSec = render(<IsolatedRegistration />)
      await advance()
      expect(reportClientErrorSpy).not.toHaveBeenCalled()
      viewSec.unmount()

      // 2. Real TypeError / network failure emits sw_register_failed once per session
      const registerErr = new TypeError("Failed to register a ServiceWorker: script evaluation failed")
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: {
          getRegistration: vi.fn(async () => undefined),
          register: vi.fn(async () => { throw registerErr }),
        },
      })
      const viewFail1 = render(<IsolatedRegistration />)
      await advance()
      expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
      expect(reportClientErrorSpy).toHaveBeenCalledWith(
        registerErr,
        expect.objectContaining({
          kind: "sw_update_failed",
          boundary: "service_worker_registration",
          code: "sw_register_failed",
          force: true,
        }),
      )
      viewFail1.unmount()

      // 3. Subsequent register failure in same session is deduplicated
      const viewFail2 = render(<IsolatedRegistration />)
      await advance()
      expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
      viewFail2.unmount()
    } finally {
      warn.mockRestore()
      vi.doUnmock("@alook/shared/client-errors/collector")
      vi.resetModules()
    }
  })

  it("emits updating_timeout once at 25s on BusinessSchemaUpdateOverlay, skips when budgetExhausted, and resets on a new attempt", async () => {
    vi.useFakeTimers()
    const reportClientErrorSpy = vi.fn()
    vi.resetModules()
    vi.doMock("@alook/shared/client-errors/collector", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@alook/shared/client-errors/collector")>()),
      reportClientError: (...args: unknown[]) => reportClientErrorSpy(...args),
    }))
    try {
      const [{ BusinessSchemaUpdateOverlay: IsolatedOverlay }, { businessSchemaLifecycle: isolatedLifecycle }] = await Promise.all([
        import("./business-schema-update-overlay"),
        import("@/lib/business-schema-lifecycle"),
      ])
      isolatedLifecycle.setState(() => ({
        phase: "updating",
        expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
        availableBuildId: "build-timeout-diag",
      }))
      const origNativeRuntime = (window as Window & { __ALOOK_NATIVE_RUNTIME__?: unknown }).__ALOOK_NATIVE_RUNTIME__
      ;(window as Window & { __ALOOK_NATIVE_RUNTIME__?: unknown }).__ALOOK_NATIVE_RUNTIME__ = { appVersion: "0.2.5" }
      const onRetry = vi.fn()
      const onReload = vi.fn()

      try {
        // 1. budgetExhausted skips updating_timeout (already reported via budget_exhausted)
        const exhaustedView = render(
          <IsolatedOverlay phase="updating" budgetExhausted onRetry={onRetry} onReload={onReload} />,
        )
        await advance(30_000)
        expect(reportClientErrorSpy).not.toHaveBeenCalled()
        exhaustedView.unmount()

        // 2. Normal updating emits updating_timeout strictly once at 25s with enriched state + shellVersion
        const view = render(<IsolatedOverlay phase="updating" onRetry={onRetry} onReload={onReload} />)
        await advance(24_500)
        expect(reportClientErrorSpy).not.toHaveBeenCalled()
        await advance(1_000)
        expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
        expect(reportClientErrorSpy).toHaveBeenCalledWith(
          "Business schema update updating_timeout",
          expect.objectContaining({
            kind: "sw_update_failed",
            boundary: "business_schema_update_overlay",
            code: "updating_timeout",
            noStack: true,
            state: expect.objectContaining({
              stallStage: "updating_timeout",
              expectedSchemaVersion: BUSINESS_SCHEMA_VERSION + 1,
              availableBuildId: "build-timeout-diag",
              recoveryAttempt: 0,
              shellVersion: "0.2.5",
            }),
            force: true,
          }),
        )
        const firstCallOptions = reportClientErrorSpy.mock.calls[0]?.[1] as { state?: { elapsedMs?: number } } | undefined
        expect(firstCallOptions?.state?.elapsedMs).toBeGreaterThanOrEqual(25_000)
        await advance(30_000)
        expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)

        // 3. New attempt (failed -> updating) resets and can report once again
        view.rerender(<IsolatedOverlay phase="failed" onRetry={onRetry} onReload={onReload} />)
        view.rerender(<IsolatedOverlay phase="updating" onRetry={onRetry} onReload={onReload} />)
        await advance(25_500)
        expect(reportClientErrorSpy).toHaveBeenCalledTimes(2)
        view.unmount()
      } finally {
        if (origNativeRuntime === undefined) {
          delete (window as Window & { __ALOOK_NATIVE_RUNTIME__?: unknown }).__ALOOK_NATIVE_RUNTIME__
        } else {
          ;(window as Window & { __ALOOK_NATIVE_RUNTIME__?: unknown }).__ALOOK_NATIVE_RUNTIME__ = origNativeRuntime
        }
      }
    } finally {
      vi.doUnmock("@alook/shared/client-errors/collector")
      vi.resetModules()
    }
  })

  it("clears waiting-stuck timers across hidden/freeze/native-suspended, restarts a fresh 15s foreground window on resume, guards against swapped/late background callbacks, and reports genuinely stuck waiting B alongside active controller A", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)))
    sessionStorage.clear()
    const vis = stubVisibility("visible")

    const loadIsolated = async () => {
      const reportClientErrorSpy = vi.fn()
      let nativeHandlers: { resumed: () => void; suspended: () => void } | undefined
      vi.resetModules()
      vi.doMock("@alook/shared/client-errors/collector", async (importOriginal) => ({
        ...(await importOriginal<typeof import("@alook/shared/client-errors/collector")>()),
        reportClientError: (...args: unknown[]) => reportClientErrorSpy(...args),
      }))
      vi.doMock("@/lib/native-window-lifecycle", () => ({
        listenNativeWindowLifecycle: (handlers: { resumed: () => void; suspended: () => void }) => {
          nativeHandlers = handlers
          return () => { nativeHandlers = undefined }
        },
      }))
      const mod = await import("./service-worker-registration")
      return {
        IsolatedRegistration: mod.ServiceWorkerRegistration,
        reportClientErrorSpy,
        getNativeHandlers: () => nativeHandlers,
      }
    }

    try {
      // (a) Background >15s (hidden, freeze, native suspended) then immediate activation -> 0 sw_waiting_stuck
      {
        const { IsolatedRegistration, reportClientErrorSpy, getNativeHandlers } = await loadIsolated()
        stubLocation("https://alook.test/c/me")
        const controllerA = makeFakeWorker("activated")
        const waitingB = makeFakeWorker("installed")
        const reg = makeFakeRegistration({ active: controllerA, waiting: waitingB })
        stubSwNavigator(reg, { controller: controllerA })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(10_000)
          // Hide before 15s and remain hidden > 15s
          vis.set("hidden")
          await act(async () => {
            document.dispatchEvent(new Event("visibilitychange"))
            await vi.advanceTimersByTimeAsync(25_000)
          })
          expect(reportClientErrorSpy).not.toHaveBeenCalled()

          // Freeze + native suspended while waiting -> still 0 reports
          await act(async () => {
            document.dispatchEvent(new Event("freeze"))
            getNativeHandlers()?.suspended()
            await vi.advanceTimersByTimeAsync(25_000)
          })
          expect(reportClientErrorSpy).not.toHaveBeenCalled()

          // Immediate activation right as foreground resumes -> 0 sw_waiting_stuck
          vis.set("visible")
          reg.waiting = null
          waitingB.state = "activated"
          await act(async () => {
            document.dispatchEvent(new Event("resume"))
            getNativeHandlers()?.resumed()
            document.dispatchEvent(new Event("visibilitychange"))
            waitingB.dispatchEvent(new Event("statechange"))
            await vi.advanceTimersByTimeAsync(20_000)
          })
          expect(reportClientErrorSpy).not.toHaveBeenCalled()
        } finally {
          view.unmount()
        }
      }

      // (b) Background >15s then foreground resume with still-stuck waiting worker -> fires only after a fresh continuous 15s foreground window
      {
        const { IsolatedRegistration, reportClientErrorSpy, getNativeHandlers } = await loadIsolated()
        vis.set("visible")
        stubLocation("https://alook.test/c/me")
        const controllerA = makeFakeWorker("activated")
        const reg = makeFakeRegistration({ active: controllerA, waiting: makeFakeWorker("installed") })
        stubSwNavigator(reg, { controller: controllerA })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(12_000)
          expect(reportClientErrorSpy).not.toHaveBeenCalled()

          // Background via native suspended for 30s
          await act(async () => {
            getNativeHandlers()?.suspended()
            await vi.advanceTimersByTimeAsync(30_000)
          })
          expect(reportClientErrorSpy).not.toHaveBeenCalled()

          // Resume foreground -> must require a fresh continuous 15s window (NOT leftover 3s)
          await act(async () => {
            getNativeHandlers()?.resumed()
            await vi.advanceTimersByTimeAsync(14_999)
          })
          expect(reportClientErrorSpy).not.toHaveBeenCalled()

          await advance(1)
          expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
          expect(reportClientErrorSpy).toHaveBeenCalledWith(
            "Service worker waiting activation timed out",
            expect.objectContaining({
              kind: "sw_update_failed",
              boundary: "service_worker_registration",
              code: "sw_waiting_stuck",
              noStack: true,
              force: true,
            }),
          )
        } finally {
          view.unmount()
        }
      }

      // (c) Controller A active + waiting B genuinely stuck in foreground -> emits sw_waiting_stuck at 15s
      {
        const { IsolatedRegistration, reportClientErrorSpy } = await loadIsolated()
        vis.set("visible")
        stubLocation("https://alook.test/c/me")
        const controllerA = makeFakeWorker("activated")
        stubSwNavigator(makeFakeRegistration({ active: controllerA, waiting: makeFakeWorker("installed") }), { controller: controllerA })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(14_999)
          expect(reportClientErrorSpy).not.toHaveBeenCalled()
          await advance(1)
          expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
        } finally {
          view.unmount()
        }
      }

      // (d) Late async callback in background does not arm & swapped waiting worker resets/verifies current object
      {
        const { IsolatedRegistration, reportClientErrorSpy } = await loadIsolated()
        vis.set("visible")
        stubLocation("https://alook.test/c/me")
        const regLate = makeFakeRegistration({ waiting: makeFakeWorker("installed") })
        let resolveReg!: (reg: typeof regLate) => void
        stubSwNavigator(regLate, {
          getRegistration: vi.fn(() => new Promise<typeof regLate>(resolve => { resolveReg = resolve })),
        })
        const view = render(<IsolatedRegistration />)
        try {
          // Document hides before getRegistration resolves
          vis.set("hidden")
          await act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
          // Late getRegistration and installing->installed fire while hidden -> MUST NOT arm timer
          const installingBg = makeFakeWorker("installing")
          regLate.installing = installingBg
          await act(async () => {
            resolveReg(regLate)
            await Promise.resolve()
            installingBg.state = "installed"
            regLate.waiting = installingBg
            regLate.installing = null
            installingBg.dispatchEvent(new Event("statechange"))
            await vi.advanceTimersByTimeAsync(30_000)
          })
          expect(reportClientErrorSpy).not.toHaveBeenCalled()

          // Return to foreground with waiting worker, then swap waiting worker at 10s
          vis.set("visible")
          await act(async () => {
            document.dispatchEvent(new Event("visibilitychange"))
            await vi.advanceTimersByTimeAsync(10_000)
          })
          expect(reportClientErrorSpy).not.toHaveBeenCalled()

          // Swap registration.waiting to a new worker without triggering old worker's report at 15s
          regLate.waiting = makeFakeWorker("installed")
          await advance(10_000)
          expect(reportClientErrorSpy).not.toHaveBeenCalled()
        } finally {
          view.unmount()
        }
      }
    } finally {
      vi.doUnmock("@alook/shared/client-errors/collector")
      vi.doUnmock("@/lib/native-window-lifecycle")
      vi.resetModules()
      vis.restore()
    }
  })

  it("releases hung register()/update() after 5s deadline and avoids poisoning 60s cooldown when update() rejects or times out", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)))
    sessionStorage.clear()

    // 1. Hung container.register() unblocks registrationPromise at 5,000ms so subsequent online event retries and succeeds
    stubLocation("https://alook.test/c/me")
    const regAfterHang = makeFakeRegistration()
    const registerHungOnce = vi.fn()
      .mockImplementationOnce(() => new Promise<typeof regAfterHang>(() => {}))
      .mockResolvedValueOnce(regAfterHang)
    stubSwNavigator(regAfterHang, {
      getRegistration: vi.fn(async () => undefined),
      register: registerHungOnce,
    })
    const view1 = render(<ServiceWorkerRegistration />)
    try {
      await advance(4_999)
      expect(registerHungOnce).toHaveBeenCalledTimes(1)
      await act(async () => {
        window.dispatchEvent(new Event("online"))
        await vi.advanceTimersByTimeAsync(0)
      })
      // Still locked before 5,000ms deadline
      expect(registerHungOnce).toHaveBeenCalledTimes(1)

      await advance(1)
      await act(async () => {
        window.dispatchEvent(new Event("online"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(registerHungOnce).toHaveBeenCalledTimes(2)
    } finally {
      view1.unmount()
    }

    // 2. Hung existing.update() releases at 5,000ms and does NOT stamp 60s cooldown
    const hungUpdate = vi.fn()
      .mockImplementationOnce(() => new Promise<void>(() => {}))
      .mockResolvedValueOnce(undefined)
    const reg2 = makeFakeRegistration({ update: hungUpdate })
    stubSwNavigator(reg2)
    const view2 = render(<ServiceWorkerRegistration />)
    try {
      await advance(5_000)
      expect(hungUpdate).toHaveBeenCalledTimes(1)
      await act(async () => {
        window.dispatchEvent(new Event("pageshow"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(hungUpdate).toHaveBeenCalledTimes(2)
    } finally {
      view2.unmount()
    }

    // 3. Rejected registration.update() after force-register does NOT poison 60s cooldown so immediate pageshow/online retries
    const marker = `${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}`
    stubLocation(`https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(marker)}`)
    const failThenOkUpdate = vi.fn()
      .mockRejectedValueOnce(new Error("transient update failure"))
      .mockResolvedValueOnce(undefined)
    const reg3 = makeFakeRegistration({ update: failThenOkUpdate })
    stubSwNavigator(reg3)
    const view3 = render(<ServiceWorkerRegistration />)
    try {
      await advance()
      expect(failThenOkUpdate).toHaveBeenCalledTimes(1)
      await act(async () => {
        window.dispatchEvent(new Event("pageshow"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(failThenOkUpdate).toHaveBeenCalledTimes(2)
    } finally {
      view3.unmount()
    }
  })

  it("retries stale-controller SW updates at 1.5s and 3s (Signature 2) and escalates once to clean unregister+replace only when clean and storage works", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)))
    sessionStorage.clear()
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)

    try {
      // (a) Stale controller with !installing && !waiting -> retries update() at 1.5s and +3s, then unregisters & clean-replaces
      const marker = `${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}`
      const replace1 = stubLocation(`https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(marker)}&__alook_update_budget=1`)
      const staleController = makeFakeWorker("activated", { buildId: "prev-stale-build" })
      const reg1 = makeFakeRegistration({ active: staleController })
      stubSwNavigator(reg1, { controller: staleController })
      const view1 = render(<ServiceWorkerRegistration />)
      try {
        await advance(0)
        // Initial force-register called update() once
        expect(reg1.update).toHaveBeenCalledTimes(1)
        expect(reg1.unregister).not.toHaveBeenCalled()

        await advance(1_499)
        expect(reg1.update).toHaveBeenCalledTimes(1)
        await advance(1)
        expect(reg1.update).toHaveBeenCalledTimes(2)
        expect(reg1.unregister).not.toHaveBeenCalled()

        await advance(2_999)
        expect(reg1.update).toHaveBeenCalledTimes(2)
        await advance(1)
        expect(reg1.update).toHaveBeenCalledTimes(3)
        expect(reg1.unregister).toHaveBeenCalledTimes(1)
        expect(replace1).toHaveBeenCalledExactlyOnceWith("https://alook.test/c/me")
      } finally {
        view1.unmount()
      }

      // (b) Same WEB_BUILD_ID already recorded in sessionStorage -> retries update() but MUST NOT loop unregister/replace
      const replace2 = stubLocation("https://alook.test/c/me")
      const reg2 = makeFakeRegistration({ active: staleController })
      stubSwNavigator(reg2, { controller: staleController })
      const view2 = render(<ServiceWorkerRegistration />)
      try {
        await advance(10_000)
        expect(reg2.update).toHaveBeenCalledTimes(3)
        expect(reg2.unregister).not.toHaveBeenCalled()
        expect(replace2).not.toHaveBeenCalled()
      } finally {
        view2.unmount()
      }

      // (c) sessionStorage throwing skips escalation completely (zero reload loop risk)
      sessionStorage.clear()
      const replace3 = stubLocation("https://alook.test/c/me")
      const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Storage disabled", "SecurityError")
      })
      const reg3 = makeFakeRegistration({ active: staleController })
      stubSwNavigator(reg3, { controller: staleController })
      const view3 = render(<ServiceWorkerRegistration />)
      try {
        await advance(10_000)
        expect(reg3.unregister).not.toHaveBeenCalled()
        expect(replace3).not.toHaveBeenCalled()
      } finally {
        view3.unmount()
        setItemSpy.mockRestore()
      }

      // (d) Matching controller buildId === WEB_BUILD_ID -> never retries or escalates
      sessionStorage.clear()
      const replace4 = stubLocation("https://alook.test/c/me")
      const currentController = makeFakeWorker("activated", { buildId: WEB_BUILD_ID })
      const reg4 = makeFakeRegistration({ active: currentController })
      stubSwNavigator(reg4, { controller: currentController })
      const view4 = render(<ServiceWorkerRegistration />)
      try {
        await advance(10_000)
        expect(reg4.update).toHaveBeenCalledTimes(1)
        expect(reg4.unregister).not.toHaveBeenCalled()
        expect(replace4).not.toHaveBeenCalled()
      } finally {
        view4.unmount()
      }
    } finally {
      removeProbe()
    }
  })

  it("recovers stuck waiting worker (Signature 1) at 6s only when controller is stale and page is clean/active, re-registers if state flips mid-unregister, and preserves 15s sw_waiting_stuck telemetry", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)))
    const vis = stubVisibility("visible")

    const loadIsolated = async () => {
      const reportClientErrorSpy = vi.fn()
      let nativeHandlers: { resumed: () => void; suspended: () => void } | undefined
      vi.resetModules()
      vi.doMock("@alook/shared/client-errors/collector", async (importOriginal) => ({
        ...(await importOriginal<typeof import("@alook/shared/client-errors/collector")>()),
        reportClientError: (...args: unknown[]) => reportClientErrorSpy(...args),
      }))
      vi.doMock("@/lib/native-window-lifecycle", () => ({
        listenNativeWindowLifecycle: (handlers: { resumed: () => void; suspended: () => void }) => {
          nativeHandlers = handlers
          return () => { nativeHandlers = undefined }
        },
      }))
      const [mod, guard] = await Promise.all([
        import("./service-worker-registration"),
        import("@/lib/service-worker/auto-reload-guard"),
      ])
      return {
        IsolatedRegistration: mod.ServiceWorkerRegistration,
        registerCleanProbe: guard.registerAutoReloadCleanlinessProbe,
        registerBlocker: guard.registerAutoReloadBlocker,
        reportClientErrorSpy,
        getNativeHandlers: () => nativeHandlers,
      }
    }

    try {
      // (a) Clean visible online page with stale controller & waiting stuck 6s -> unregisters once + clean location.replace
      {
        sessionStorage.clear()
        const { IsolatedRegistration, registerCleanProbe } = await loadIsolated()
        const removeProbe = registerCleanProbe(() => true)
        const replace = stubLocation(`https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(`${BUSINESS_SCHEMA_VERSION}:${WEB_BUILD_ID}`)}`)
        const staleController = makeFakeWorker("activated", { buildId: "prev-release-build" })
        const waitingWorker = makeFakeWorker("installed")
        const reg = makeFakeRegistration({ active: staleController, waiting: waitingWorker })
        stubSwNavigator(reg, { controller: staleController })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(5_999)
          expect(reg.unregister).not.toHaveBeenCalled()
          expect(replace).not.toHaveBeenCalled()
          await advance(1)
          expect(reg.unregister).toHaveBeenCalledTimes(1)
          expect(replace).toHaveBeenCalledExactlyOnceWith("https://alook.test/c/me")
        } finally {
          view.unmount()
          removeProbe()
        }
      }

      // (b) Dirty page with stale controller -> NEVER unregisters or reloads, and 15s sw_waiting_stuck still fires
      {
        sessionStorage.clear()
        const { IsolatedRegistration, registerCleanProbe, registerBlocker, reportClientErrorSpy } = await loadIsolated()
        const removeProbe = registerCleanProbe(() => true)
        const removeBlocker = registerBlocker(() => true)
        const replace = stubLocation("https://alook.test/c/me")
        const staleController = makeFakeWorker("activated", { buildId: "prev-release-build" })
        const reg = makeFakeRegistration({ active: staleController, waiting: makeFakeWorker("installed") })
        stubSwNavigator(reg, { controller: staleController })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(14_999)
          expect(reg.unregister).not.toHaveBeenCalled()
          expect(replace).not.toHaveBeenCalled()
          expect(reportClientErrorSpy).not.toHaveBeenCalled()
          await advance(1)
          expect(reg.unregister).not.toHaveBeenCalled()
          expect(replace).not.toHaveBeenCalled()
          expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
          expect(reportClientErrorSpy).toHaveBeenCalledWith(
            "Service worker waiting activation timed out",
            expect.objectContaining({ code: "sw_waiting_stuck" }),
          )
        } finally {
          view.unmount()
          removeBlocker()
          removeProbe()
        }
      }

      // (c) Offline / hidden / frozen / native-suspended page -> NEVER unregisters or reloads
      for (const mode of ["offline", "hidden", "frozen", "suspended"] as const) {
        sessionStorage.clear()
        vis.set("visible")
        const { IsolatedRegistration, registerCleanProbe, getNativeHandlers } = await loadIsolated()
        const removeProbe = registerCleanProbe(() => true)
        const replace = stubLocation("https://alook.test/c/me")
        const staleController = makeFakeWorker("activated", { buildId: "prev-release-build" })
        const reg = makeFakeRegistration({ active: staleController, waiting: makeFakeWorker("installed") })
        let online = true
        stubSwNavigator(reg, { controller: staleController, onLine: () => online })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(1_000)
          if (mode === "offline") {
            online = false
            await act(async () => { window.dispatchEvent(new Event("offline")) })
          } else if (mode === "hidden") {
            vis.set("hidden")
            await act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
          } else if (mode === "frozen") {
            await act(async () => { document.dispatchEvent(new Event("freeze")) })
          } else {
            await act(async () => { getNativeHandlers()?.suspended() })
          }
          await advance(10_000)
          expect(reg.unregister, mode).not.toHaveBeenCalled()
          expect(replace, mode).not.toHaveBeenCalled()
        } finally {
          view.unmount()
          removeProbe()
        }
      }

      // (d) Page flips dirty OR hidden DURING await registration.unregister() -> MUST NOT reload and MUST re-register /sw.js!
      for (const flip of ["dirty", "hidden"] as const) {
        sessionStorage.clear()
        vis.set("visible")
        const { IsolatedRegistration, registerCleanProbe, registerBlocker } = await loadIsolated()
        let dirty = false
        const removeProbe = registerCleanProbe(() => true)
        const removeBlocker = registerBlocker(() => dirty)
        const replace = stubLocation("https://alook.test/c/me")
        const staleController = makeFakeWorker("activated", { buildId: "prev-release-build" })
        let resolveUnregister!: (value: boolean) => void
        const unregister = vi.fn(() => new Promise<boolean>(resolve => { resolveUnregister = resolve }))
        const reg = makeFakeRegistration({ active: staleController, waiting: makeFakeWorker("installed"), unregister })
        const registerSpy = vi.fn(async () => reg)
        stubSwNavigator(reg, { controller: staleController, register: registerSpy })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(6_000)
          expect(unregister).toHaveBeenCalledTimes(1)
          const registerCallsBeforeFlip = registerSpy.mock.calls.length
          if (flip === "dirty") {
            dirty = true
          } else {
            vis.set("hidden")
            await act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
          }
          await act(async () => {
            resolveUnregister(true)
            await vi.advanceTimersByTimeAsync(0)
          })
          expect(replace, flip).not.toHaveBeenCalled()
          expect(registerSpy.mock.calls.length, flip).toBe(registerCallsBeforeFlip + 1)
          expect(registerSpy).toHaveBeenLastCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
        } finally {
          view.unmount()
          removeBlocker()
          removeProbe()
        }
      }

      // (e) unregister() resolving false skips reload (does not downgrade N+1 back to N)
      {
        sessionStorage.clear()
        vis.set("visible")
        const { IsolatedRegistration, registerCleanProbe } = await loadIsolated()
        const removeProbe = registerCleanProbe(() => true)
        const replace = stubLocation("https://alook.test/c/me")
        const staleController = makeFakeWorker("activated", { buildId: "prev-release-build" })
        const unregister = vi.fn(async () => false)
        const reg = makeFakeRegistration({ active: staleController, waiting: makeFakeWorker("installed"), unregister })
        const registerSpy = vi.fn(async () => reg)
        stubSwNavigator(reg, { controller: staleController, register: registerSpy })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(6_000)
          expect(unregister).toHaveBeenCalledTimes(1)
          expect(replace).not.toHaveBeenCalled()
        } finally {
          view.unmount()
          removeProbe()
        }
      }

      // (f) unregister() timing out (>5s) skips reload AND immediately re-registers /sw.js
      {
        sessionStorage.clear()
        vis.set("visible")
        const { IsolatedRegistration, registerCleanProbe } = await loadIsolated()
        const removeProbe = registerCleanProbe(() => true)
        const replace = stubLocation("https://alook.test/c/me")
        const staleController = makeFakeWorker("activated", { buildId: "prev-release-build" })
        const unregister = vi.fn(() => new Promise<boolean>(() => {}))
        const reg = makeFakeRegistration({ active: staleController, waiting: makeFakeWorker("installed"), unregister })
        const registerSpy = vi.fn(async () => reg)
        stubSwNavigator(reg, { controller: staleController, register: registerSpy })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(6_000)
          expect(unregister).toHaveBeenCalledTimes(1)
          const registerCallsBeforeTimeout = registerSpy.mock.calls.length
          await advance(5_001)
          expect(replace).not.toHaveBeenCalled()
          expect(registerSpy.mock.calls.length).toBe(registerCallsBeforeTimeout + 1)
          expect(registerSpy).toHaveBeenLastCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
        } finally {
          view.unmount()
          removeProbe()
        }
      }

      // (g) Matching controller buildId === WEB_BUILD_ID -> never unregisters/reloads at 6s, and 15s sw_waiting_stuck still fires
      {
        sessionStorage.clear()
        vis.set("visible")
        const { IsolatedRegistration, registerCleanProbe, reportClientErrorSpy } = await loadIsolated()
        const removeProbe = registerCleanProbe(() => true)
        const replace = stubLocation("https://alook.test/c/me")
        const currentController = makeFakeWorker("activated", { buildId: WEB_BUILD_ID })
        const reg = makeFakeRegistration({ active: currentController, waiting: makeFakeWorker("installed") })
        stubSwNavigator(reg, { controller: currentController })
        const view = render(<IsolatedRegistration />)
        try {
          await advance(14_999)
          expect(reg.unregister).not.toHaveBeenCalled()
          expect(replace).not.toHaveBeenCalled()
          expect(reportClientErrorSpy).not.toHaveBeenCalled()
          await advance(1)
          expect(reg.unregister).not.toHaveBeenCalled()
          expect(replace).not.toHaveBeenCalled()
          expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
          expect(reportClientErrorSpy).toHaveBeenCalledWith(
            "Service worker waiting activation timed out",
            expect.objectContaining({ code: "sw_waiting_stuck" }),
          )
        } finally {
          view.unmount()
          removeProbe()
        }
      }
    } finally {
      vi.doUnmock("@alook/shared/client-errors/collector")
      vi.doUnmock("@/lib/native-window-lifecycle")
      vi.resetModules()
      vis.restore()
    }
  })
})
