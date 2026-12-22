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

async function mount() {
  await act(async () => {
    render(<><ServiceWorkerRegistration /><span>Online app content</span></>)
  })
}

describe("BusinessSchemaUpdateOverlay UI & ARIA", () => {
  it("renders all states (updating, rollout >=30s, edgeReady, ready, failed) with a single role=status on updating and none on failed", async () => {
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

      // >=30s rollout wait: shows calm rollout copy and Reload now escape hatch
      await act(async () => { await vi.advanceTimersByTimeAsync(35_000) })
      expect(screen.getByText(/A new version is rolling out/i)).toBeVisible()
      expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible()

      // edgeReady: progress lifts to >=86 and Reload now button appears
      view.rerender(<BusinessSchemaUpdateOverlay phase="updating" edgeReady onRetry={onRetry} onReload={onReload} />)
      expect(screen.getAllByRole("status")).toHaveLength(1)
      expect(Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(86)
      expect(screen.getByText(/The new version is ready/i)).toBeVisible()
      fireEvent.click(screen.getByRole("button", { name: "Reload now" }))
      expect(onReload).toHaveBeenCalledOnce()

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
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
    const view = render(<BusinessSchemaUpdateOverlay phase="updating" onRetry={onRetry} />)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      const beforeHide = Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))
      expect(beforeHide).toBeGreaterThan(15)

      visibility = "hidden"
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
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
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

      // Flip /version.json -> edgeReady shows Reload now while owner retirement is pending
      liveSchema = BUSINESS_SCHEMA_VERSION + 1
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(screen.getAllByRole("status")).toHaveLength(1)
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
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "hidden"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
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
      visibility = "visible"
      await act(async () => { window.dispatchEvent(new Event("focus")) })
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      expect(register).toHaveBeenCalledTimes(1)

      // Sibling tab unregisters SW -> next focus self-heals by re-registering /sw.js
      activeRegistration = undefined
      await act(async () => { window.dispatchEvent(new Event("focus")) })
      await waitFor(() => expect(register).toHaveBeenCalledTimes(2))
    } finally {
      view.unmount()
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })

  it("falls through to container.register when existing.update() rejects on an uninstalling registration, while keeping cooldown and hidden early returns", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "hidden"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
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
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(getRegistration).toHaveBeenCalledWith("/")
      expect(update).not.toHaveBeenCalled()
      expect(register).not.toHaveBeenCalled()

      // Visible focus calls existing.update(); W3C uninstalling rejection falls through to register()
      visibility = "visible"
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
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })

  it("forces container.register(/sw.js) and registration.update() directly on upgrade-marker reload even when hidden or a prior registration lingers", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "hidden"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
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
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        expect(getRegistration).not.toHaveBeenCalled()
        expect(register).toHaveBeenCalledTimes(1)
        expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
        expect(update).toHaveBeenCalledTimes(1)
      } finally {
        hiddenView.unmount()
      }

      visibility = "visible"
      stubLocation(`https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}%3A${WEB_BUILD_ID}`)
      const visibleView = render(<ServiceWorkerRegistration />)
      try {
        await act(async () => { await vi.advanceTimersByTimeAsync(0) })
        expect(getRegistration).not.toHaveBeenCalled()
        expect(register).toHaveBeenCalledTimes(2)
        expect(update).toHaveBeenCalledTimes(2)
      } finally {
        visibleView.unmount()
      }
    } finally {
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })

  it("discovers /version.json on mount, focus, 10m visible interval, and auto-updates only when hidden and clean", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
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
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // Visible 10m periodic check discovers new same-schema build: renders null (rail handles UI), no forced replace
      liveBuild = "build-same-schema-next"
      await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "build-same-schema-next" })
      expect(screen.queryByTestId("business-schema-update")).not.toBeInTheDocument()
      expect(screen.queryByTestId("document-update-pill")).not.toBeInTheDocument()
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(replace).not.toHaveBeenCalled()

      // Hidden while dirty: pauses 10m interval and stays deferred
      visibility = "hidden"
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
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })

  it("proactively auto-updates a clean unfocused Desktop window after 60s blur (and on 10m poll while already blurred), while canceling on early focus and catching global ChunkLoadError", async () => {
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

      // 1. Discover new same-schema build while focused -> stays put
      liveBuild = "build-desktop-next"
      await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
      expect(replace).not.toHaveBeenCalled()

      // 2. Blur briefly (<60s) then focus -> cancels timer cleanly (no disruption during quick Cmd+Tab)
      focused = false
      await act(async () => {
        window.dispatchEvent(new Event("blur"))
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(replace).not.toHaveBeenCalled()
      focused = true
      await act(async () => {
        window.dispatchEvent(new Event("focus"))
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(replace).not.toHaveBeenCalled()

      // 3. Blur >= 60s while clean -> auto-updates via location.replace and retires owners with invalidatePersisted=false on pagehide
      focused = false
      await act(async () => {
        window.dispatchEvent(new Event("blur"))
        await vi.advanceTimersByTimeAsync(60_000)
      })
      expect(replace).toHaveBeenCalledOnce()
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })
      expect(retired).toHaveBeenCalledExactlyOnceWith(false)

      // 4. Overnight case: already blurred > 60s when 10m poll discovers build-overnight -> updates immediately while unfocused
      replace.mockClear()
      sessionStorage.clear()
      const overnightRetired = vi.fn(async () => undefined)
      const unsubOvernightOwner = registerBusinessSchemaOwner(overnightRetired)
      try {
        liveBuild = "build-overnight"
        await act(async () => { await vi.advanceTimersByTimeAsync(450_000) })
        expect(replace).toHaveBeenCalledOnce()
        await act(async () => { window.dispatchEvent(new Event("pagehide")) })
        expect(overnightRetired).toHaveBeenCalledExactlyOnceWith(false)
      } finally {
        unsubOvernightOwner()
      }

      // 5. Global window error & unhandledrejection ChunkLoadError on focused clean window -> reloads immediately; non-chunk error ignored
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

  it("auto-updates a Desktop window mounted already unfocused (2nd overnight deploy) and after hidden -> visible wake while unfocused", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockImplementation(() => false)
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const replace = stubLocation("https://alook.test/c/me")
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { register: vi.fn(async () => ({})) } })
    let liveBuild = WEB_BUILD_ID
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, liveBuild)))
    sessionStorage.clear()

    const view = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })

      // 1. Mounted already unfocused -> 10m poll discovers build-v2 without any blur event -> auto-updates immediately
      liveBuild = "build-mounted-unfocused"
      await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
      expect(replace).toHaveBeenCalledOnce()
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })

      // 2. hidden -> visible wake while still unfocused with interaction -> re-arms 60s timer and auto-updates cleanly
      replace.mockClear()
      sessionStorage.clear()
      liveBuild = WEB_BUILD_ID
      await act(async () => {
        businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
      })
      visibility = "hidden"
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        await vi.advanceTimersByTimeAsync(15_000)
      })
      liveBuild = "build-wake-unfocused"
      visibility = "visible"
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        window.dispatchEvent(new Event("pointerdown"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(replace).not.toHaveBeenCalled()
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(replace).toHaveBeenCalledOnce()
      expect(new URL(replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:build-wake-unfocused`)
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })
    } finally {
      hasFocusSpy.mockRestore()
      view.unmount()
      removeProbe()
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })

  it("debounces existing.update(), reacts to controllerchange while hidden, updates on native suspended while visible, and checks /version.json on /sign-in -> /c/me SPA transition", async () => {
    vi.useFakeTimers()
    vi.stubEnv("NODE_ENV", "production")
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
    let currentPath = "/sign-in"
    let currentHref = "https://alook.test/sign-in"
    let suspendedHandler: (() => void) | undefined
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
        return () => {}
      },
    }))

    try {
      const [{ ServiceWorkerRegistration: IsolatedRegistration }, isolatedLifecycle] = await Promise.all([
        import("./service-worker-registration"),
        import("@/lib/business-schema-lifecycle"),
      ])
      const removeProbe = isolatedLifecycle.registerAutoReloadCleanlinessProbe(() => true)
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

        // 3. Native suspended callback auto-updates even while visibilityState is still "visible"
        await act(async () => { suspendedHandler?.(); await vi.advanceTimersByTimeAsync(0) })
        expect(replace).toHaveBeenCalledOnce()
        await act(async () => { window.dispatchEvent(new Event("pagehide")) })

        // 4. Hidden clean tab reacts to SW controllerchange and auto-updates immediately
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

  it("forces registration.update() after force-register only when resurrected registration has no installing/waiting worker, and handles rejection", async () => {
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

    // (b) shouldForceRegister + installing or waiting worker already present -> does NOT redundantly call update()
    const installingUpdate = vi.fn(async () => undefined)
    await mountWithRegistration(upgradeUrl, {
      installing: { state: "installing" },
      waiting: null,
      active: { state: "activated" },
      update: installingUpdate,
    })
    expect(installingUpdate).not.toHaveBeenCalled()

    const waitingUpdate = vi.fn(async () => undefined)
    await mountWithRegistration(upgradeUrl, {
      installing: null,
      waiting: { state: "installed" },
      active: { state: "activated" },
      update: waitingUpdate,
    })
    expect(waitingUpdate).not.toHaveBeenCalled()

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
})
