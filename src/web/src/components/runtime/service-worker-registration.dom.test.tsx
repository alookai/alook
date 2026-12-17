import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { BusinessSchemaUpdateOverlay } from "./business-schema-update-overlay"
import { ServiceWorkerRegistration } from "./service-worker-registration"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { businessDocumentVersionBootstrapScript, CURRENT_DOCUMENT_REQUEST, DOCUMENT_UPDATE_AVAILABLE, DOCUMENT_VERSION_PROBE, WORKER_VERSION_PROBE } from "@/lib/service-worker/business-upgrade"
import { WEB_BUILD_ID } from "@/lib/web-build"
import { businessSchemaLifecycle, registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe, registerBusinessSchemaOwner, requestBusinessSchemaUpdate } from "@/lib/business-schema-lifecycle"
import { hasNativeBackOwner, requestNativeBack } from "@/components/ui/native-back-layer"

beforeAll(async () => {
  await import("./business-schema-update-overlay")
})

beforeEach(() => {
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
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
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function mount() {
  await act(async () => {
    render(<><ServiceWorkerRegistration /><span>Online app content</span></>)
  })
}

it("keeps a compatible build visible without the full-screen update layer but retains schema and retry feedback", async () => {
  vi.stubEnv("NODE_ENV", "development")
  vi.stubGlobal("navigator", {})
  const base = window
  vi.stubGlobal("window", new Proxy(base, { get(target, key) {
    return key === "location" ? { href: "https://alook.test/c/me/dm-a?msg=target#context", replace: vi.fn() } : Reflect.get(target, key, target)
  } }))
  const view = render(<><ServiceWorkerRegistration /><span>Current conversation</span></>)
  try {
    await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION, expectedBuildId: "next-build", preparing: true })))
    expect(screen.getByText("Current conversation")).toBeVisible()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByText("Updating…")).not.toBeInTheDocument()
    expect(hasNativeBackOwner(document)).toBe(false)
    await act(async () => { requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION) })
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true")
    expect(screen.getByText("Updating…")).toBeVisible()
    await waitFor(() => expect(screen.getByTestId("business-schema-update").querySelector('[style*="width: 192px"]')).not.toBeNull())
    expect(hasNativeBackOwner(document)).toBe(true)
    expect(requestNativeBack(document)).toBe("blocked")
    await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION, expectedBuildId: "next-build", preparing: true })))
    expect(screen.getByRole("alert")).toBeVisible()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByText("Updating…")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible()
    expect(hasNativeBackOwner(document)).toBe(true)
    expect(requestNativeBack(document)).toBe("blocked")
    await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })))
    expect(hasNativeBackOwner(document)).toBe(false)
    expect(requestNativeBack(document)).toBe("none")
  } finally { view.unmount() }
})

it("renders the unified 192px BusinessSchemaUpdateOverlay in updating, >30s hint, ready, and failed states", async () => {
  vi.useFakeTimers()
  const onRetry = vi.fn()
  const onReload = vi.fn()
  const view = render(<BusinessSchemaUpdateOverlay phase="updating" onRetry={onRetry} onReload={onReload} />)
  try {
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true")
    expect(screen.getByText("Updating…")).toBeVisible()
    expect(view.container.querySelector('[style*="width: 192px"]')).not.toBeNull()
    const progressbar = screen.getByRole("progressbar", { name: "Update progress" })
    expect(progressbar).toHaveAttribute("aria-valuemin", "0")
    expect(progressbar).toHaveAttribute("aria-valuemax", "100")
    expect(Number(progressbar.getAttribute("aria-valuenow"))).toBe(6)
    expect(screen.queryByText(/Still rolling out a new version/i)).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    const midValue = Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))
    expect(midValue).toBeGreaterThan(20)
    expect(midValue).toBeLessThan(40)
    expect(screen.queryByText(/Still rolling out a new version/i)).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    const over30Value = Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))
    expect(over30Value).toBeGreaterThanOrEqual(45)
    expect(over30Value).toBeLessThan(90)
    expect(screen.getByText(/Still rolling out a new version/i)).toBeVisible()
    const reloadButton = screen.getByRole("button", { name: "Reload now" })
    expect(reloadButton).toBeVisible()
    fireEvent.click(reloadButton)
    expect(onReload).toHaveBeenCalledOnce()

    view.rerender(<BusinessSchemaUpdateOverlay phase="updating" ready onRetry={onRetry} onReload={onReload} />)
    expect(screen.getByRole("progressbar", { name: "Update progress" })).toHaveAttribute("aria-valuenow", "100")
    expect(screen.queryByText(/Still rolling out a new version/i)).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

    view.rerender(<BusinessSchemaUpdateOverlay phase="failed" onRetry={onRetry} onReload={onReload} />)
    expect(screen.getByRole("alert")).toBeVisible()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
    expect(screen.getByText("Couldn't update this page.")).toBeVisible()
    expect(screen.getByText(/Checking for the new version in the background/i)).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledOnce()
  } finally { view.unmount() }
})

it("passes lifecycle ready state into the lazy overlay so the progress bar fills to 100%", async () => {
  vi.stubEnv("NODE_ENV", "development")
  const base = window
  vi.stubGlobal("window", new Proxy(base, { get(target, key) {
    return key === "location" ? { href: "https://alook.test/c/me", replace: vi.fn() } : Reflect.get(target, key, target)
  } }))
  const view = render(<ServiceWorkerRegistration />)
  try {
    await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
    await waitFor(() => expect(screen.getByRole("progressbar", { name: "Update progress" })).toBeVisible())
    expect(Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))).toBeLessThan(90)

    await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1, ready: true })))
    await waitFor(() => expect(screen.getByRole("progressbar", { name: "Update progress" })).toHaveAttribute("aria-valuenow", "100"))
  } finally { view.unmount() }
})

it("degrades cleanly to inline reload and retry fallback when the lazy overlay chunk fails to load", async () => {
  vi.stubEnv("NODE_ENV", "development")
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  const replace = vi.fn()
  const base = window
  vi.stubGlobal("window", new Proxy(base, { get(target, key) {
    return key === "location" ? { href: "https://alook.test/c/me", replace } : Reflect.get(target, key, target)
  } }))
  vi.stubGlobal("navigator", {})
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
      await waitFor(() => expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible())
      expect(screen.getByText("Updating…")).toBeVisible()
      fireEvent.click(screen.getByRole("button", { name: "Reload now" }))
      await waitFor(() => expect(replace).toHaveBeenCalledOnce())

      await act(async () => isolatedLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
      expect(screen.getByRole("button", { name: "Retry" })).toBeVisible()
    } finally { view.unmount() }
  } finally {
    vi.doUnmock("./business-schema-update-overlay")
    vi.resetModules()
    errorSpy.mockRestore()
  }
})

it("hides Reload now when ready and guards same-schema lazy-overlay error fallback against unguarded unregister while keeping mandatory schema force reload", async () => {
  vi.stubEnv("NODE_ENV", "development")
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  vi.useFakeTimers()
  const replace = vi.fn()
  const reload = vi.fn()
  const base = window
  vi.stubGlobal("window", new Proxy(base, { get(target, key) {
    return key === "location" ? { href: "https://alook.test/c/me", origin: "https://alook.test", replace, reload } : Reflect.get(target, key, target)
  } }))
  const unregister = vi.fn(async () => true)
  const silentWorker = { postMessage: vi.fn() }
  const registration = Object.assign(new EventTarget(), {
    active: silentWorker,
    waiting: null,
    installing: null,
    update: vi.fn(async () => undefined),
    unregister,
  })
  vi.stubGlobal("navigator", {
    serviceWorker: Object.assign(new EventTarget(), {
      controller: silentWorker,
      getRegistration: vi.fn(async () => registration),
    }),
  })
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline") }))
  vi.resetModules()
  vi.doMock("./business-schema-update-overlay", () => {
    throw new Error("ChunkLoadError: Loading chunk failed (404)")
  })
  try {
    const [{ ServiceWorkerRegistration: IsolatedRegistration }, isolated] = await Promise.all([
      import("./service-worker-registration"),
      import("@/lib/business-schema-lifecycle"),
    ])
    const view = render(<IsolatedRegistration />)
    try {
      // Same-schema update with ready=true hides Reload now in the error fallback.
      await act(async () => {
        isolated.requestDocumentBuildUpdate("next-build", { explicitRetry: true })
        isolated.businessSchemaLifecycle.setState((cur) => ({ ...cur, preparing: undefined, ready: true }))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByText("Updating…")).toBeVisible()
      expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

      // Same-schema update with ready=false exposes Reload now, but routes through guarded reloadForLatestDocument (no unregister offline/silent).
      await act(async () => {
        isolated.businessSchemaLifecycle.setState((cur) => {
          const { ready: _ready, preparing: _prep, ...rest } = cur
          return rest
        })
        await vi.advanceTimersByTimeAsync(0)
      })
      fireEvent.click(screen.getByRole("button", { name: "Reload now" }))
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
      expect(unregister).not.toHaveBeenCalled()
      expect(replace).not.toHaveBeenCalled()

      // Mandatory schema change still uses forceReloadDocument (unregisters silent worker and calls location.replace).
      await act(async () => {
        isolated.requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
        await vi.advanceTimersByTimeAsync(0)
      })
      fireEvent.click(screen.getByRole("button", { name: "Reload now" }))
      await act(async () => { await vi.advanceTimersByTimeAsync(600) })
      expect(unregister).toHaveBeenCalledOnce()
      expect(replace).toHaveBeenCalledOnce()
    } finally {
      window.dispatchEvent(new Event("pagehide"))
      view.unmount()
    }
  } finally {
    vi.doUnmock("./business-schema-update-overlay")
    vi.resetModules()
    vi.useRealTimers()
    errorSpy.mockRestore()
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    const beforeHide = Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))
    expect(beforeHide).toBeGreaterThan(15)

    visibility = "hidden"
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))).toBe(beforeHide)
    expect(screen.queryByText(/Still rolling out a new version/i)).not.toBeInTheDocument()

    visibility = "visible"
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(screen.getByText(/Still rolling out a new version/i)).toBeVisible()

    view.rerender(<BusinessSchemaUpdateOverlay phase="failed" onRetry={onRetry} />)
    view.rerender(<BusinessSchemaUpdateOverlay phase="updating" onRetry={onRetry} />)
    expect(Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))).toBe(6)
    expect(screen.queryByText(/Still rolling out a new version/i)).not.toBeInTheDocument()
  } finally {
    view.unmount()
    if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
    else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
  }
})

it("registers and cleans up a direct Tauri Android back guard only while the update overlay is visible on Android mobile", async () => {
  vi.stubEnv("NODE_ENV", "development")
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36")
  const unregister = vi.fn(async () => undefined)
  const onBackButtonPress = vi.fn(async (_cb: () => void) => ({ unregister }))
  vi.stubGlobal("__TAURI__", { app: { onBackButtonPress } })
  const base = window
  vi.stubGlobal("window", new Proxy(base, { get(target, key) {
    return key === "location" ? { href: "https://alook.test/c/me", replace: vi.fn() } : Reflect.get(target, key, target)
  } }))
  const view = render(<ServiceWorkerRegistration />)
  try {
    expect(onBackButtonPress).not.toHaveBeenCalled()
    await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION })))
    await waitFor(() => expect(onBackButtonPress).toHaveBeenCalledTimes(1))
    expect(hasNativeBackOwner(document)).toBe(true)
    expect(requestNativeBack(document)).toBe("blocked")
    // Invoke registered Android back callback directly to verify it safely swallows Back without throwing.
    expect(() => onBackButtonPress.mock.calls[0]![0]()).not.toThrow()
    await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })))
    await waitFor(() => expect(unregister).toHaveBeenCalledTimes(1))
    expect(hasNativeBackOwner(document)).toBe(false)
  } finally { view.unmount() }
})

it("does not register a Tauri Android back guard on desktop", async () => {
  vi.stubEnv("NODE_ENV", "development")
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")
  const onBackButtonPress = vi.fn(async () => ({ unregister: vi.fn(async () => undefined) }))
  vi.stubGlobal("__TAURI__", { app: { onBackButtonPress } })
  const base = window
  vi.stubGlobal("window", new Proxy(base, { get(target, key) {
    return key === "location" ? { href: "https://alook.test/c/me", replace: vi.fn() } : Reflect.get(target, key, target)
  } }))
  const view = render(<ServiceWorkerRegistration />)
  try {
    await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION })))
    expect(screen.getByText("Updating…")).toBeVisible()
    expect(hasNativeBackOwner(document)).toBe(true)
    expect(onBackButtonPress).not.toHaveBeenCalled()
  } finally { view.unmount() }
})

describe("public asset service worker registration", () => {
  it.each(["/", "/blog", "/blog/article"])("keeps public resource updates on %s outside business retirement", async path => {
    vi.stubEnv("NODE_ENV", "production")
    const worker = { postMessage: vi.fn() }
    const registration = Object.assign(new EventTarget(), { active: worker, update: vi.fn(async () => {}) })
    const container = Object.assign(new EventTarget(), { controller: worker, register: vi.fn(async () => registration) })
    vi.stubGlobal("navigator", { serviceWorker: container })
    const base = window
    vi.stubGlobal("window", new Proxy(base, { get(target, key) {
      return key === "location" ? { href: `https://alook.test${path}`, replace: vi.fn() } : Reflect.get(target, key, target)
    } }))
    const retired = vi.fn(async () => {}), unregister = registerBusinessSchemaOwner(retired)
    try {
      await mount()
      expect(container.register).toHaveBeenCalledExactlyOnceWith("/sw.js", { scope: "/", updateViaCache: "none" })
      await act(async () => { window.dispatchEvent(new Event("focus")); container.dispatchEvent(new Event("controllerchange")) })
      await waitFor(() => expect(registration.update).toHaveBeenCalledOnce())
      expect(worker.postMessage).not.toHaveBeenCalled()
      expect(retired).not.toHaveBeenCalled()
      expect(businessSchemaLifecycle.get().phase).toBe("current")
      await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION })))
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByText("Online app content")).toBeVisible()
    } finally { unregister() }
  })

  it.each(["/", "/blog"])("rejects a held business identity after leaving for %s", async path => {
    vi.stubEnv("NODE_ENV", "production")
    let href = "https://alook.test/c/me", reply: MessagePort | undefined
    const requests: string[] = [], closed: Array<ReturnType<typeof vi.spyOn>> = []
    const NativeChannel = MessageChannel
    vi.stubGlobal("MessageChannel", class extends NativeChannel {
      constructor() { super(); closed.push(vi.spyOn(this.port1, "close"), vi.spyOn(this.port2, "close")) }
    })
    const worker = { postMessage: (message: { type: string }, ports: MessagePort[]) => { requests.push(message.type); reply = ports[0] } }
    const registration = Object.assign(new EventTarget(), { active: worker, update: vi.fn(async () => {}) })
    const container = Object.assign(new EventTarget(), { controller: worker, register: vi.fn(async () => registration) })
    vi.stubGlobal("navigator", { serviceWorker: container })
    const base = window
    vi.stubGlobal("window", new Proxy(base, { get(target, key) {
      return key === "location" ? { href, replace: vi.fn() } : Reflect.get(target, key, target)
    } }))
    const retired = vi.fn(async () => {}), unregister = registerBusinessSchemaOwner(retired)
    const view = render(<><ServiceWorkerRegistration /><span>Online app content</span></>)
    try {
      await waitFor(() => expect(reply).toBeDefined())
      expect(closed).toHaveLength(2)
      href = `https://alook.test${path}`
      await act(async () => reply!.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "new-main-build" }))
      await waitFor(() => expect(closed.every(close => close.mock.calls.length > 0)).toBe(true))
      expect(requests).toEqual([WORKER_VERSION_PROBE])
      expect(retired).not.toHaveBeenCalled()
      expect(businessSchemaLifecycle.get().phase).toBe("current")
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByText("Online app content")).toBeVisible()
      await act(async () => window.dispatchEvent(new Event("focus")))
      await waitFor(() => expect(registration.update).toHaveBeenCalledOnce())
      expect(requests).toEqual([WORKER_VERSION_PROBE])
    } finally { view.unmount(); unregister() }
  })

  it.each(["focus", "pageshow", "visibilitychange"] as const)("checks once on %s and defers same-schema build updates without mid-session reload", async trigger => {
    vi.stubEnv("NODE_ENV", "production")
    let buildId = WEB_BUILD_ID
    const requests: string[] = []
    const waitingRequests: string[] = []
    const waitingWorker = { postMessage: (message: { type: string }, ports?: MessagePort[]) => {
      waitingRequests.push(message.type)
      ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "next-build" })
    } }
    const worker = { postMessage: (message: { type: string }, ports?: MessagePort[]) => {
      requests.push(message.type)
      ports?.[0]?.postMessage(message.type === WORKER_VERSION_PROBE
        ? { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId } : { navigating: true })
    } }
    const registration = Object.assign(new EventTarget(), { active: worker, waiting: null as typeof waitingWorker | null, installing: null, update: vi.fn(async () => {}) })
    const container = Object.assign(new EventTarget(), { controller: worker, register: vi.fn(async () => registration),
      getRegistration: vi.fn(async () => registration), startMessages: vi.fn() })
    vi.stubGlobal("navigator", { serviceWorker: container })
    const base = window
    vi.stubGlobal("window", new Proxy(base, { get(target, key) {
      return key === "location" ? { href: "https://alook.test/c/me", replace: vi.fn() } : Reflect.get(target, key, target)
    } }))
    sessionStorage.clear()
    const view = render(<ServiceWorkerRegistration />)
    await waitFor(() => expect(requests).toEqual([WORKER_VERSION_PROBE]))
    registration.waiting = waitingWorker
    await act(async () => {
      if (trigger === "visibilitychange") document.dispatchEvent(new Event(trigger))
      else window.dispatchEvent(new Event(trigger))
    })
    await waitFor(() => expect(registration.update).toHaveBeenCalledOnce())
    await waitFor(() => expect(waitingRequests).toEqual([WORKER_VERSION_PROBE]))
    expect(waitingRequests).not.toContain("SKIP_WAITING")
    buildId = "next-build"
    await act(async () => container.dispatchEvent(new Event("controllerchange")))
    await waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(2))
    expect(requests.filter(type => type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    expect(businessSchemaLifecycle.get().phase).toBe("current")
    new Function("navigator", businessDocumentVersionBootstrapScript)(navigator)
    const reply = vi.fn()
    container.dispatchEvent(new MessageEvent("message", { data: { type: DOCUMENT_VERSION_PROBE }, ports: [{ postMessage: reply } as unknown as MessagePort] }))
    expect(reply).toHaveBeenCalledExactlyOnceWith({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    view.unmount()
    const count = requests.length
    await act(async () => { window.dispatchEvent(new Event("focus")); container.dispatchEvent(new Event("controllerchange")) })
    expect(requests).toHaveLength(count)
  })

  it("inspects an already-waiting cross-schema worker on mount and triggers SKIP_WAITING handoff", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const waitingMessages: string[] = []
    const activeMessages: string[] = []
    let activeSchema = BUSINESS_SCHEMA_VERSION
    const activeWorker = { postMessage: (message: { type: string }, ports?: MessagePort[]) => {
      activeMessages.push(message.type)
      ports?.[0]?.postMessage(message.type === WORKER_VERSION_PROBE
        ? { schemaVersion: activeSchema, buildId: activeSchema > BUSINESS_SCHEMA_VERSION ? "build-next" : WEB_BUILD_ID }
        : { navigating: true })
    } }
    const waitingWorker = { postMessage: (message: { type: string }, ports?: MessagePort[]) => {
      waitingMessages.push(message.type)
      if (message.type === WORKER_VERSION_PROBE) {
        ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-next" })
      } else if (message.type === "SKIP_WAITING") {
        activeSchema = BUSINESS_SCHEMA_VERSION + 1
        registration.waiting = null
        container.dispatchEvent(new Event("controllerchange"))
      }
    } }
    const registration = Object.assign(new EventTarget(), {
      active: activeWorker,
      waiting: waitingWorker as typeof waitingWorker | null,
      installing: null,
      update: vi.fn(async () => {}),
    })
    const container = Object.assign(new EventTarget(), {
      controller: activeWorker,
      register: vi.fn(async () => registration),
      getRegistration: vi.fn(async () => registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container })
    const base = window
    vi.stubGlobal("window", new Proxy(base, { get(target, key) {
      return key === "location" ? { href: "https://alook.test/c/me", replace: vi.fn() } : Reflect.get(target, key, target)
    } }))
    sessionStorage.clear()
    const view = render(<ServiceWorkerRegistration />)
    try {
      await waitFor(() => expect(waitingMessages).toContain("SKIP_WAITING"))
      await waitFor(() => expect(activeMessages).toContain(CURRENT_DOCUMENT_REQUEST))
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    } finally { view.unmount() }
  })

  it.each(["controllerchange", "document-update-available"] as const)("auto-recovers from failed phase on %s when an eligible worker arrives", async trigger => {
    vi.stubEnv("NODE_ENV", "production")
    let schemaVersion = BUSINESS_SCHEMA_VERSION
    let buildId = WEB_BUILD_ID
    const requests: string[] = []
    const worker = { postMessage: (message: { type: string }, ports?: MessagePort[]) => {
      requests.push(message.type)
      ports?.[0]?.postMessage(message.type === WORKER_VERSION_PROBE
        ? { schemaVersion, buildId }
        : { navigating: true })
    } }
    const registration = Object.assign(new EventTarget(), { active: worker, waiting: null, installing: null, update: vi.fn(async () => {}) })
    const container = Object.assign(new EventTarget(), { controller: worker, register: vi.fn(async () => registration), getRegistration: vi.fn(async () => registration) })
    vi.stubGlobal("navigator", { serviceWorker: container })
    const base = window
    vi.stubGlobal("window", new Proxy(base, { get(target, key) {
      return key === "location" ? { href: "https://alook.test/c/me", replace: vi.fn() } : Reflect.get(target, key, target)
    } }))
    sessionStorage.clear()
    const view = render(<ServiceWorkerRegistration />)
    try {
      await waitFor(() => expect(requests).toEqual([WORKER_VERSION_PROBE]))
      await act(async () => businessSchemaLifecycle.setState(() => ({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })))
      schemaVersion = BUSINESS_SCHEMA_VERSION + 1
      buildId = "build-recovered"
      await act(async () => {
        if (trigger === "controllerchange") container.dispatchEvent(new Event("controllerchange"))
        else container.dispatchEvent(new MessageEvent("message", { data: { type: DOCUMENT_UPDATE_AVAILABLE }, source: worker as unknown as MessageEventSource }))
      })
      await waitFor(() => expect(requests).toContain(CURRENT_DOCUMENT_REQUEST))
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    } finally { view.unmount() }
  })
  it("answers before React mounts and retains one document responder across component remounts", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const reply = vi.fn()
    const event = () => new MessageEvent("message", { data: { type: DOCUMENT_VERSION_PROBE }, ports: [{ postMessage: reply } as unknown as MessagePort] })
    const container = Object.assign(new EventTarget(), {
      register: vi.fn().mockResolvedValue({}),
      startMessages: vi.fn((): void => { container.dispatchEvent(event()) }),
    })
    const addListener = vi.spyOn(container, "addEventListener")
    vi.stubGlobal("navigator", { serviceWorker: container })
    new Function("navigator", businessDocumentVersionBootstrapScript)(navigator)
    const responder = addListener.mock.calls[0]![1]
    expect(reply).toHaveBeenCalledExactlyOnceWith({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    expect(container.startMessages).toHaveBeenCalledOnce()
    for (const count of [2, 3]) {
      const view = render(<ServiceWorkerRegistration />)
      view.unmount()
      container.dispatchEvent(event())
      expect(reply).toHaveBeenCalledTimes(count)
      expect(reply).toHaveBeenLastCalledWith({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    }
    expect(addListener.mock.calls.filter(([type, listener]) => type === "message" && listener === responder)).toHaveLength(1)
    expect(container.register).toHaveBeenCalledTimes(2)
  })

  it("ignores unrelated messages and safely receives a probe without a response port", () => {
    const container = Object.assign(new EventTarget(), { startMessages: vi.fn() })
    vi.stubGlobal("navigator", { serviceWorker: container })
    new Function("navigator", businessDocumentVersionBootstrapScript)(navigator)
    const reply = vi.fn()
    container.dispatchEvent(new MessageEvent("message", { data: { type: "unrelated" }, ports: [{ postMessage: reply } as unknown as MessagePort] }))
    expect(reply).not.toHaveBeenCalled()
    expect(() => container.dispatchEvent(new MessageEvent("message", { data: { type: DOCUMENT_VERSION_PROBE } }))).not.toThrow()
  })

  it.each(["unsupported", "security getter", "start failure"])("keeps the page usable when bootstrap meets %s", async failure => {
    vi.stubEnv("NODE_ENV", "production")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const value = failure === "unsupported" ? {} : failure === "security getter"
      ? Object.defineProperty({}, "serviceWorker", { get() { throw new Error("denied") } })
      : { serviceWorker: Object.assign(new EventTarget(), { startMessages() { throw new Error("unavailable") }, register: vi.fn().mockResolvedValue({}) }) }
    vi.stubGlobal("navigator", value)
    expect(() => new Function("navigator", businessDocumentVersionBootstrapScript)(navigator)).not.toThrow()
    await mount()
    expect(screen.getByText("Online app content")).toBeVisible()
  })

  it("registers the production script with root scope and no HTTP update cache", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const register = vi.fn().mockResolvedValue({})
    vi.stubGlobal("navigator", { serviceWorker: Object.assign(new EventTarget(), { register }) })
    await mount()
    expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
  })

  it("does not install a worker in development", async () => {
    vi.stubEnv("NODE_ENV", "development")
    const register = vi.fn()
    vi.stubGlobal("navigator", { serviceWorker: Object.assign(new EventTarget(), { register }) })
    await mount()
    expect(register).not.toHaveBeenCalled()
  })

  it("keeps rendering when service workers are unsupported", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubGlobal("navigator", {})
    await mount()
    expect(screen.getByText("Online app content")).toBeVisible()
  })

  it.each(["rejection", "security getter"])("keeps the online app after a %s failure", async failure => {
    vi.stubEnv("NODE_ENV", "production")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const navigator = failure === "rejection"
      ? { serviceWorker: Object.assign(new EventTarget(), { register: vi.fn().mockRejectedValue(new Error("unavailable")) }) }
      : Object.defineProperty({}, "serviceWorker", { get() { throw new Error("denied") } })
    vi.stubGlobal("navigator", navigator)
    await mount()
    expect(warn).toHaveBeenCalledWith("Public asset service worker registration unavailable")
    expect(screen.getByText("Online app content")).toBeVisible()
  })

  it("recovers from initial register() rejection on online reconnect without duplicate updatefound listeners", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const worker = { postMessage: (_message: { type: string }, ports?: MessagePort[]) => {
      ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    } }
    const addListener = vi.fn()
    const registration = Object.assign(new EventTarget(), {
      active: worker,
      waiting: null,
      installing: null,
      update: vi.fn(async () => {}),
    })
    const origAdd = registration.addEventListener.bind(registration)
    registration.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      addListener(type)
      return origAdd(type, listener, options)
    }
    const register = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(registration)
    const container = Object.assign(new EventTarget(), { controller: worker, register })
    vi.stubGlobal("navigator", { serviceWorker: container })
    const base = window
    vi.stubGlobal("window", new Proxy(base, { get(target, key) {
      return key === "location" ? { href: "https://alook.test/c/me", replace: vi.fn() } : Reflect.get(target, key, target)
    } }))

    const view = render(<ServiceWorkerRegistration />)
    try {
      await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
      await act(async () => {
        window.dispatchEvent(new Event("online"))
        window.dispatchEvent(new Event("focus"))
      })
      await waitFor(() => expect(register).toHaveBeenCalledTimes(2))
      expect(addListener.mock.calls.filter(([type]) => type === "updatefound")).toHaveLength(1)
    } finally {
      view.unmount()
    }
  })

  it("runs a visible-only 10-minute periodic update check and clears it when hidden or unmounted", async () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.useFakeTimers()
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
    const worker = { postMessage: (_message: { type: string }, ports?: MessagePort[]) => {
      ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    } }
    const update = vi.fn(async () => {})
    const registration = Object.assign(new EventTarget(), { active: worker, waiting: null, installing: null, update })
    const container = Object.assign(new EventTarget(), {
      controller: worker,
      register: vi.fn(async () => registration),
      getRegistration: vi.fn(async () => registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container })
    const base = window
    vi.stubGlobal("window", new Proxy(base, { get(target, key) {
      return key === "location" ? { href: "https://alook.test/c/me", replace: vi.fn() } : Reflect.get(target, key, target)
    } }))

    const view = render(<ServiceWorkerRegistration />)
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(update).not.toHaveBeenCalled()

      await act(async () => { await vi.advanceTimersByTimeAsync(600_000) })
      expect(update).toHaveBeenCalledTimes(1)

      visibility = "hidden"
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        await vi.advanceTimersByTimeAsync(1_200_000)
      })
      expect(update).toHaveBeenCalledTimes(1)

      view.unmount()
      visibility = "visible"
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_200_000)
      })
      expect(update).toHaveBeenCalledTimes(1)
    } finally {
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
      vi.useRealTimers()
    }
  })

  it("records same-schema availableBuildId with zero UI, auto-updates only when hidden and clean, and keeps dirty controllerchange deferred", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")
    let visibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })
    let dirty = true
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => dirty)
    const retired = vi.fn(async () => {})
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    const requests: string[] = []
    let activeBuild = WEB_BUILD_ID
    const waiting = { postMessage: (message: { type: string }, ports?: MessagePort[]) => {
      requests.push(`waiting:${message.type}`)
      if (message.type === WORKER_VERSION_PROBE) {
        ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "next-build" })
      } else if (message.type === "SKIP_WAITING") {
        activeBuild = "next-build"
        registration.waiting = null
        container.dispatchEvent(new Event("controllerchange"))
      }
    } }
    const active = { postMessage: (message: { type: string }, ports?: MessagePort[]) => {
      requests.push(`active:${message.type}`)
      ports?.[0]?.postMessage(message.type === WORKER_VERSION_PROBE
        ? { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: activeBuild }
        : { navigating: true })
    } }
    const registration = Object.assign(new EventTarget(), {
      active,
      waiting: waiting as typeof waiting | null,
      installing: null,
      update: vi.fn(async () => {}),
    })
    const container = Object.assign(new EventTarget(), {
      controller: active,
      register: vi.fn(async () => registration),
      getRegistration: vi.fn(async () => registration),
    })
    vi.stubGlobal("navigator", { serviceWorker: container })
    const base = window
    vi.stubGlobal("window", new Proxy(base, { get(target, key) {
      return key === "location" ? { href: "https://alook.test/c/me", replace: vi.fn() } : Reflect.get(target, key, target)
    } }))
    sessionStorage.clear()

    const view = render(<><ServiceWorkerRegistration /><span>Online app content</span></>)
    try {
      await waitFor(() => expect(businessSchemaLifecycle.get()).toMatchObject({
        phase: "current",
        availableBuildId: "next-build",
      }))
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(retired).not.toHaveBeenCalled()

      // Hidden while dirty: still deferred
      visibility = "hidden"
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
      expect(businessSchemaLifecycle.get().phase).toBe("current")
      expect(retired).not.toHaveBeenCalled()

      // Dirty tab receives controllerchange after another tab activates the worker: never forces retirement
      activeBuild = "next-build"
      await act(async () => { container.dispatchEvent(new Event("controllerchange")) })
      expect(retired).not.toHaveBeenCalled()
      expect(businessSchemaLifecycle.get().phase).toBe("current")

      // Clean and hidden: triggers passive hidden update; owners stay live until pagehide
      dirty = false
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
      await waitFor(() => expect(requests).toContain(`active:${CURRENT_DOCUMENT_REQUEST}`))
      expect(retired).not.toHaveBeenCalled()
      await act(async () => { window.dispatchEvent(new Event("pagehide")) })
      expect(retired).toHaveBeenCalledExactlyOnceWith(false)
    } finally {
      window.dispatchEvent(new Event("pagehide"))
      view.unmount()
      removeProbe()
      removeBlocker()
      unregisterOwner()
      if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
      else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    }
  })
})
