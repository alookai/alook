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
import {
  armPushActivationLock,
  notifyAutoReloadBlockerChanged,
  releasePushActivationLock,
} from "@/lib/service-worker/auto-reload-guard"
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

const cleanups: Array<() => void> = []
function onTestCleanup(fn: () => void) {
  cleanups.push(fn)
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
  resetBusinessSchemaLifecycleForTests()
  Reflect.deleteProperty(window, "__ALOOK_SW_DEBUG__")
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const APP_URL = "https://alook.test/c/me"

function upgradeUrl(
  schemaVersion: number = BUSINESS_SCHEMA_VERSION,
  buildId: string = WEB_BUILD_ID,
  extra = "",
) {
  return `${APP_URL}?__alook_schema_update=${encodeURIComponent(`${schemaVersion}:${buildId}`)}${extra}`
}

function stubLocation(hrefOrGetter: string | (() => string), replace = vi.fn()) {
  const getHref = typeof hrefOrGetter === "function" ? hrefOrGetter : () => hrefOrGetter
  const base = window
  vi.stubGlobal("window", new Proxy(base, {
    get(target, key) {
      if (key === "location") {
        const parsed = new URL(getHref())
        return {
          get href() { return getHref() },
          origin: parsed.origin,
          pathname: parsed.pathname,
          search: parsed.search,
          replace,
          reload: vi.fn(),
        }
      }
      const value = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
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

function stubDocumentProp<K extends "visibilityState" | "readyState">(key: K, getter: () => Document[K]) {
  const original = Object.getOwnPropertyDescriptor(document, key)
  Object.defineProperty(document, key, { configurable: true, get: getter })
  onTestCleanup(() => {
    if (original) Object.defineProperty(document, key, original)
    else delete (document as Partial<Record<K, Document[K]>>)[key]
  })
}

function stubVisibility(initial: DocumentVisibilityState) {
  let current = initial
  stubDocumentProp("visibilityState", () => current)
  return { set(next: DocumentVisibilityState) { current = next } }
}

function stubReadyState(value: DocumentReadyState) {
  stubDocumentProp("readyState", () => value)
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
  reg: ReturnType<typeof makeFakeRegistration> = makeFakeRegistration(),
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

function setupProdEnv(opts: {
  fakeTimers?: boolean
  href?: string | (() => string)
  buildId?: string | (() => string)
  fetch?: ReturnType<typeof vi.fn>
  sw?: boolean
} = {}) {
  vi.stubEnv("NODE_ENV", "production")
  if (opts.fakeTimers !== false) vi.useFakeTimers()
  sessionStorage.clear()
  const buildOpt = opts.buildId
  const getBuild = typeof buildOpt === "function" ? buildOpt : () => buildOpt ?? WEB_BUILD_ID
  const fetchMock = opts.fetch ?? vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION, getBuild()))
  vi.stubGlobal("fetch", fetchMock)
  const replace = opts.href !== undefined ? stubLocation(opts.href) : undefined
  if (opts.sw) stubSwNavigator()
  return { fetchMock, replace }
}

async function advance(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

async function runInAct(fn: () => void, advanceMs?: number) {
  await act(async () => {
    fn()
    if (advanceMs !== undefined) await vi.advanceTimersByTimeAsync(advanceMs)
  })
}

async function dispatch(target: EventTarget, event: string | Event, advanceMs?: number) {
  await runInAct(() => target.dispatchEvent(typeof event === "string" ? new Event(event) : event), advanceMs)
}

function mountView(element: Parameters<typeof render>[0]) {
  const view = render(element)
  onTestCleanup(() => view.unmount())
  return view
}

async function withMounted<T = void>(
  element: Parameters<typeof render>[0],
  run: (view: ReturnType<typeof render>) => Promise<T> | T,
): Promise<T> {
  const view = render(element)
  try {
    return await run(view)
  } finally {
    view.unmount()
  }
}

type LifecycleStore = typeof businessSchemaLifecycle
type LifecycleState = ReturnType<LifecycleStore["get"]>

async function setLifecyclePhase(
  state: LifecycleState,
  lifecycle: LifecycleStore = businessSchemaLifecycle,
) {
  await act(async () => lifecycle.setState(() => state))
}

function mockClientErrorCollector() {
  const spy = vi.fn()
  vi.doMock("@alook/shared/client-errors/collector", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@alook/shared/client-errors/collector")>()),
    reportClientError: (...args: unknown[]) => spy(...args),
  }))
  onTestCleanup(() => vi.doUnmock("@alook/shared/client-errors/collector"))
  return spy
}

type NativeLifecycleHandlers = { resumed: () => void; suspended: () => void }

function mockNativeLifecycle() {
  let handlers: NativeLifecycleHandlers | undefined
  vi.doMock("@/lib/native-window-lifecycle", () => ({
    listenNativeWindowLifecycle: (next: NativeLifecycleHandlers) => {
      handlers = next
      return () => { handlers = undefined }
    },
  }))
  onTestCleanup(() => vi.doUnmock("@/lib/native-window-lifecycle"))
  return () => handlers
}

async function loadIsolatedSw(opts: {
  collector?: boolean
  nativeLifecycle?: boolean
  getPathname?: () => string
} = {}) {
  vi.resetModules()
  onTestCleanup(() => vi.resetModules())
  const reportClientErrorSpy = opts.collector ? mockClientErrorCollector() : vi.fn()
  const getNativeHandlers = opts.nativeLifecycle ? mockNativeLifecycle() : () => undefined
  if (opts.getPathname) {
    const getPath = opts.getPathname
    vi.doMock("next/navigation", () => ({ usePathname: () => getPath() }))
    onTestCleanup(() => vi.doUnmock("next/navigation"))
  }
  const [swMod, lifecycleMod, guardMod] = await Promise.all([
    import("./service-worker-registration"),
    import("@/lib/business-schema-lifecycle"),
    import("@/lib/service-worker/auto-reload-guard"),
  ])
  return {
    IsolatedRegistration: swMod.ServiceWorkerRegistration,
    isolatedLifecycle: lifecycleMod,
    isolatedGuard: guardMod,
    reportClientErrorSpy,
    getNativeHandlers,
  }
}

function swTelemetryMatcher(code: string, extra: Record<string, unknown> = {}) {
  return expect.objectContaining({
    kind: "sw_update_failed",
    boundary: "service_worker_registration",
    code,
    force: true,
    ...extra,
  })
}

function replacedUpdateParam(replace: ReturnType<typeof vi.fn>) {
  return new URL(replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update")
}

type WaitingSwCaseContext = Awaited<ReturnType<typeof loadIsolatedSw>> & {
  reg: ReturnType<typeof makeFakeRegistration>
  waiting: ReturnType<typeof makeFakeWorker>
  replace: ReturnType<typeof vi.fn>
  registerSpy: ReturnType<typeof vi.fn>
}

async function runWaitingSwCase(
  vis: ReturnType<typeof stubVisibility>,
  opts: {
    url?: string
    controllerBuildId?: string
    withController?: boolean
    cleanProbe?: boolean
    dirty?: () => boolean
    unregister?: ReturnType<typeof vi.fn>
    getRegistration?: ReturnType<typeof vi.fn>
    onLine?: () => boolean
  },
  run: (ctx: WaitingSwCaseContext) => Promise<void>,
) {
  sessionStorage.clear()
  vis.set("visible")
  const isolated = await loadIsolatedSw({ collector: true, nativeLifecycle: true })
  const removeProbe = opts.cleanProbe
    ? isolated.isolatedGuard.registerAutoReloadCleanlinessProbe(() => true)
    : undefined
  const removeBlocker = opts.dirty ? isolated.isolatedGuard.registerAutoReloadBlocker(opts.dirty) : undefined
  const replace = stubLocation(opts.url ?? APP_URL)
  const controller = opts.withController === false
    ? undefined
    : makeFakeWorker("activated", opts.controllerBuildId ? { buildId: opts.controllerBuildId } : undefined)
  const waiting = makeFakeWorker("installed")
  const reg = makeFakeRegistration({
    ...(controller ? { active: controller } : {}),
    waiting,
    unregister: opts.unregister,
  })
  const registerSpy = vi.fn(async () => reg)
  stubSwNavigator(reg, {
    controller,
    register: registerSpy,
    getRegistration: opts.getRegistration,
    onLine: opts.onLine,
  })
  try {
    await withMounted(<isolated.IsolatedRegistration />, () =>
      run({ ...isolated, reg, waiting, replace, registerSpy }),
    )
  } finally {
    removeBlocker?.()
    removeProbe?.()
  }
}

const useCleanProbe = (fn: () => boolean) => onTestCleanup(registerAutoReloadCleanlinessProbe(fn))
const useBlocker = (fn: () => boolean) => onTestCleanup(registerAutoReloadBlocker(fn))
const useSchemaOwner = (retire: (invalidate: boolean) => Promise<void>) =>
  onTestCleanup(registerBusinessSchemaOwner(retire))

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
    const view = mountView(<BusinessSchemaUpdateOverlay phase="updating" onRetry={onRetry} onReload={onReload} />)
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
    await advance(24_000)
    const lifted = Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))
    expect(lifted).toBeGreaterThanOrEqual(86)
    expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

    // >=25s timeout fallback: reveals single converged Reload now button
    await advance(1_500)
    expect(screen.getByText(/taking longer than expected/i)).toBeVisible()
    expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Reload now" }))
    expect(onReload).toHaveBeenCalledOnce()

    // budgetExhausted immediately reveals single converged Reload now fallback
    view.rerender(
      <BusinessSchemaUpdateOverlay phase="updating" budgetExhausted onRetry={onRetry} onReload={onReload} />,
    )
    expect(screen.getByText(/Automatic retries paused/i)).toBeVisible()
    expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible()

    // ready: fills to 100%, shows Refreshing…, hides Reload now
    view.rerender(
      <BusinessSchemaUpdateOverlay phase="updating" edgeReady ready onRetry={onRetry} onReload={onReload} />,
    )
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
  })

  it("pauses overlay progress while hidden and resets cleanly on failed -> updating retry", async () => {
    vi.useFakeTimers()
    const onRetry = vi.fn()
    const vis = stubVisibility("visible")
    const getProgress = () =>
      Number(screen.getByRole("progressbar", { name: "Update progress" }).getAttribute("aria-valuenow"))
    const view = mountView(<BusinessSchemaUpdateOverlay phase="updating" onRetry={onRetry} />)
    await advance(10_000)
    const beforeHide = getProgress()
    expect(beforeHide).toBeGreaterThan(15)

    vis.set("hidden")
    await dispatch(document, "visibilitychange", 60_000)
    expect(getProgress()).toBe(beforeHide)

    view.rerender(<BusinessSchemaUpdateOverlay phase="failed" onRetry={onRetry} />)
    view.rerender(<BusinessSchemaUpdateOverlay phase="updating" onRetry={onRetry} />)
    expect(getProgress()).toBe(6)
  })
})

describe("ServiceWorkerRegistration overlay & /version.json discovery", () => {
  it("drives Reload now from real requestBusinessSchemaUpdate + /version.json flip with single role=status", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.useFakeTimers()
    const replace = stubLocation(APP_URL)
    vi.stubGlobal("navigator", { onLine: true })
    sessionStorage.clear()

    let liveSchema = BUSINESS_SCHEMA_VERSION
    vi.stubGlobal("fetch", vi.fn(async () =>
      versionJsonResponse(liveSchema, liveSchema > BUSINESS_SCHEMA_VERSION ? "build-new" : WEB_BUILD_ID),
    ))

    let releaseOwner!: () => void
    const ownerHold = new Promise<void>(resolve => { releaseOwner = resolve })
    useSchemaOwner(() => ownerHold)
    onTestCleanup(() => releaseOwner())
    mountView(<><ServiceWorkerRegistration /><span>Current conversation</span></>)
    await runInAct(() => requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1), 0)
    expect(screen.getAllByRole("status")).toHaveLength(1)
    expect(screen.getByText("Updating…")).toBeVisible()
    expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()
    expect(hasNativeBackOwner(document)).toBe(true)
    expect(requestNativeBack(document)).toBe("blocked")

    // Flip /version.json -> edgeReady lifts progress while staying button-free for <25s; >=25s reveals Reload now
    liveSchema = BUSINESS_SCHEMA_VERSION + 1
    await advance(5_000)
    expect(screen.getAllByRole("status")).toHaveLength(1)
    expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()
    await advance(21_000)
    expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible()

    // Release owner -> progresses to ready=true & replaces location
    releaseOwner()
    await advance()
    expect(replace).toHaveBeenCalledOnce()
    expect(screen.getByRole("progressbar", { name: "Update progress" })).toHaveAttribute("aria-valuenow", "100")

    // Failed state has zero role=status and shows Try again
    await setLifecyclePhase({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    expect(screen.getByRole("alert")).toBeVisible()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()
  })

  it("degrades cleanly to inline fallback when the lazy overlay chunk fails to load", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.spyOn(console, "error").mockImplementation(() => {})
    const replace = stubLocation(APP_URL)
    vi.stubGlobal("navigator", { onLine: true })
    vi.stubGlobal("fetch", vi.fn(async () => versionJsonResponse(BUSINESS_SCHEMA_VERSION + 1, "build-fallback")))
    vi.resetModules()
    vi.doMock("./business-schema-update-overlay", () => {
      throw new Error("ChunkLoadError: Loading chunk failed (404)")
    })
    onTestCleanup(() => {
      vi.doUnmock("./business-schema-update-overlay")
      vi.resetModules()
    })
    const [
      { ServiceWorkerRegistration: IsolatedRegistration },
      { businessSchemaLifecycle: isolatedLifecycle },
    ] = await Promise.all([
      import("./service-worker-registration"),
      import("@/lib/business-schema-lifecycle"),
    ])
    mountView(<IsolatedRegistration />)
    const nextVer = BUSINESS_SCHEMA_VERSION + 1
    await setLifecyclePhase({ phase: "updating", expectedVersion: nextVer }, isolatedLifecycle)
    await waitFor(() => expect(screen.getByText("Updating…")).toBeVisible())
    expect(screen.queryByRole("button", { name: "Reload now" })).not.toBeInTheDocument()

    await setLifecyclePhase(
      { phase: "updating", expectedVersion: nextVer, budgetExhausted: true },
      isolatedLifecycle,
    )
    expect(screen.getByRole("button", { name: "Reload now" })).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Reload now" }))
    await waitFor(() => expect(replace).toHaveBeenCalledOnce())

    await setLifecyclePhase({ phase: "failed", expectedVersion: nextVer }, isolatedLifecycle)
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()
  })

  it("registers Android Tauri back guard only while overlay is visible on Android mobile", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36")
    const unregister = vi.fn(async () => undefined)
    const onBackButtonPress = vi.fn(async (_cb: () => void) => ({ unregister }))
    vi.stubGlobal("__TAURI__", { app: { onBackButtonPress } })
    stubLocation(APP_URL)
    await withMounted(<ServiceWorkerRegistration />, async () => {
      expect(onBackButtonPress).not.toHaveBeenCalled()
      await setLifecyclePhase({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      await waitFor(() => expect(onBackButtonPress).toHaveBeenCalledTimes(1))
      expect(() => onBackButtonPress.mock.calls[0]![0]()).not.toThrow()
      await setLifecyclePhase({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })
      await waitFor(() => expect(unregister).toHaveBeenCalledTimes(1))
    })

    // Desktop UA does NOT register Android back handler, and development mode does NOT register /sw.js
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")
    const desktopRegister = vi.fn()
    vi.stubGlobal("navigator", { serviceWorker: { register: desktopRegister } })
    onBackButtonPress.mockClear()
    mountView(<ServiceWorkerRegistration />)
    await setLifecyclePhase({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    expect(onBackButtonPress).not.toHaveBeenCalled()
    expect(desktopRegister).not.toHaveBeenCalled()
  })

  it("registers /sw.js in production, keeps public routes out of overlay, and degrades on SW failure/unsupported", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const register = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({})
    vi.stubGlobal("navigator", { serviceWorker: Object.assign(new EventTarget(), { register }) })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    stubLocation("https://alook.test/pricing")
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    await withMounted(<><ServiceWorkerRegistration /><span>Online app content</span></>, async () => {
      await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
      expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
      expect(warn).toHaveBeenCalledWith("Public asset service worker registration unavailable")
      expect(fetchMock).not.toHaveBeenCalled()

      await dispatch(window, "online")
      await waitFor(() => expect(register).toHaveBeenCalledTimes(2))

      await setLifecyclePhase({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(screen.getByText("Online app content")).toBeVisible()
    })

    // SecurityError getter & unsupported navigator keep rendering cleanly
    const denied = Object.defineProperty({}, "serviceWorker", { get() { throw new Error("denied") } })
    vi.stubGlobal("navigator", denied)
    await mount()
    expect(screen.getByText("Online app content")).toBeVisible()
  })

  it("registers /sw.js on hidden business-route mount without polling /version.json and self-heals via getRegistration after SW unregister", async () => {
    const { fetchMock } = setupProdEnv({ fakeTimers: false, href: APP_URL })
    const vis = stubVisibility("hidden")
    let activeRegistration: object | undefined
    const getRegistration = vi.fn(async () => activeRegistration)
    const register = vi.fn(async () => {
      activeRegistration = { scope: "https://alook.test/" }
      return activeRegistration
    })
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })

    mountView(<ServiceWorkerRegistration />)
    // Hidden mount registers /sw.js immediately without polling /version.json
    await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
    expect(getRegistration).toHaveBeenCalledWith("/")
    expect(fetchMock).not.toHaveBeenCalled()

    // Visible focus with existing registration does not re-register, but does check /version.json
    vis.set("visible")
    await dispatch(window, "focus")
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(register).toHaveBeenCalledTimes(1)

    // Sibling tab unregisters SW -> next focus self-heals by re-registering /sw.js
    activeRegistration = undefined
    await dispatch(window, "focus")
    await waitFor(() => expect(register).toHaveBeenCalledTimes(2))
  })

  it("falls through to container.register when existing.update() rejects on an uninstalling registration, while keeping cooldown and hidden early returns", async () => {
    setupProdEnv({ href: APP_URL })
    const vis = stubVisibility("hidden")
    const update = vi.fn().mockRejectedValueOnce(
      new TypeError("Failed to update a ServiceWorker: registration is uninstalling"),
    )
    const existing = { scope: "https://alook.test/", update }
    const getRegistration = vi.fn(async () => existing)
    const register = vi.fn(async () => existing)
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })

    mountView(<ServiceWorkerRegistration />)
    // Hidden mount with existing registration returns early without calling update() or register()
    await advance()
    expect(getRegistration).toHaveBeenCalledWith("/")
    expect(update).not.toHaveBeenCalled()
    expect(register).not.toHaveBeenCalled()

    // Visible focus calls existing.update(); W3C uninstalling rejection falls through to register()
    vis.set("visible")
    await dispatch(window, "focus", 0)
    expect(update).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })

    // Subsequent focus within cooldown returns early without calling update() or register() again
    await dispatch(window, "focus", 0)
    expect(update).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledTimes(1)
  })

  it("forces container.register(/sw.js) and registration.update() directly on upgrade-marker reload even when hidden or a prior registration lingers", async () => {
    setupProdEnv({ href: upgradeUrl() })
    const vis = stubVisibility("hidden")
    const update = vi.fn(async () => undefined)
    const existing = { scope: "https://alook.test/", update }
    const getRegistration = vi.fn(async () => existing)
    const register = vi.fn(async () => existing)
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })

    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance()
      expect(getRegistration).not.toHaveBeenCalled()
      expect(register).toHaveBeenCalledTimes(1)
      expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
      expect(update).toHaveBeenCalledTimes(1)
    })

    vis.set("visible")
    stubLocation(upgradeUrl(BUSINESS_SCHEMA_VERSION + 1))
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance()
      expect(getRegistration).not.toHaveBeenCalled()
      expect(register).toHaveBeenCalledTimes(2)
      expect(update).toHaveBeenCalledTimes(2)
    })
  })

  it("discovers /version.json on mount, focus, 10m visible interval, and auto-updates only when hidden and clean", async () => {
    let liveBuild = WEB_BUILD_ID
    const { fetchMock, replace } = setupProdEnv({ href: APP_URL, buildId: () => liveBuild, sw: true })
    const vis = stubVisibility("visible")
    let dirty = true
    useCleanProbe(() => true)
    useBlocker(() => dirty)
    const retired = vi.fn(async () => undefined)
    useSchemaOwner(retired)

    mountView(<ServiceWorkerRegistration />)
    await advance()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Visible 10m periodic check discovers new same-schema build: renders null (rail handles UI), no forced replace
    liveBuild = "build-same-schema-next"
    await advance(600_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(businessSchemaLifecycle.get()).toMatchObject({
      phase: "current",
      availableBuildId: "build-same-schema-next",
    })
    expect(screen.queryByTestId("business-schema-update")).not.toBeInTheDocument()
    expect(screen.queryByTestId("document-update-pill")).not.toBeInTheDocument()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(replace).not.toHaveBeenCalled()

    // Hidden while dirty: pauses 10m interval and stays deferred
    vis.set("hidden")
    await dispatch(document, "visibilitychange", 1_200_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(replace).not.toHaveBeenCalled()

    // Clean and hidden: triggers location.replace, retires owners only on pagehide
    dirty = false
    await dispatch(document, "visibilitychange", 0)
    expect(replace).toHaveBeenCalledOnce()
    expect(retired).not.toHaveBeenCalled()
    await dispatch(window, "pagehide")
    expect(retired).toHaveBeenCalledExactlyOnceWith(false)
  })

  it(
    "does NOT force-refresh a visible unfocused Desktop window after 60s blur (protects split-screen reading) " +
      "while still catching global ChunkLoadError",
    async () => {
    let liveBuild = WEB_BUILD_ID
    const { replace } = setupProdEnv({ href: APP_URL, buildId: () => liveBuild, sw: true })
    let focused = true
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused)
    let dirty = false
    useCleanProbe(() => true)
    useBlocker(() => dirty)
    const retired = vi.fn(async () => undefined)
    useSchemaOwner(retired)
    const resetReload = () => {
      replace!.mockClear()
      sessionStorage.clear()
    }

    mountView(<ServiceWorkerRegistration />)
    await advance()
    expect((window as Window & { __ALOOK_HYDRATED__?: number }).__ALOOK_HYDRATED__).toBe(1)

    // 1. Discover new same-schema build while focused -> stays put
    liveBuild = "build-desktop-next"
    await advance(600_000)
    expect(replace).not.toHaveBeenCalled()

    // 2. Blur >= 60s (and across 10m poll) while visible -> stays put (never interrupts split-screen reading)
    focused = false
    await dispatch(window, "blur", 660_000)
    expect(replace).not.toHaveBeenCalled()
    expect(retired).not.toHaveBeenCalled()

    // 3. Global window error & unhandledrejection ChunkLoadError reload when clean; non-chunk error ignored
    resetReload()
    const globalErrRetired = vi.fn(async () => undefined)
    const unsubGlobalErrOwner = registerBusinessSchemaOwner(globalErrRetired)
    try {
      focused = true
      await dispatch(window, "focus")
      liveBuild = "build-global-err"
      await dispatch(window, new ErrorEvent("error", { error: new TypeError("unrelated") }), 0)
      expect(replace).not.toHaveBeenCalled()

      await dispatch(window, new ErrorEvent("error", {
        error: Object.assign(new Error("Loading chunk 12 failed"), { name: "ChunkLoadError" }),
      }), 0)
      expect(replace).toHaveBeenCalledOnce()
      await dispatch(window, "pagehide")
      expect(globalErrRetired).toHaveBeenCalledExactlyOnceWith(false)
    } finally {
      unsubGlobalErrOwner()
    }

    // Unhandledrejection ChunkLoadError also triggers clean foreground reload (and respects dirty blocker)
    resetReload()
    dirty = true
    liveBuild = "build-global-rej"
    const rejEvent = Object.assign(new Event("unhandledrejection"), {
      reason: Object.assign(new Error("Failed to fetch dynamically imported module"), { name: "ChunkLoadError" }),
    })
    await dispatch(window, rejEvent, 0)
    expect(replace).not.toHaveBeenCalled()
    dirty = false
    await dispatch(window, rejEvent, 0)
    expect(replace).toHaveBeenCalledOnce()
    await dispatch(window, "pagehide")

    // Script ErrorEvent with error === null and ChunkLoadError message also triggers clean foreground reload
    resetReload()
    liveBuild = "build-global-null-error"
    await dispatch(window, new ErrorEvent("error", { error: null, message: "Loading chunk 19 failed" }), 0)
    expect(replace).toHaveBeenCalledOnce()
    await dispatch(window, "pagehide")
  })

  it(
    "handles Page Lifecycle freeze/resume without navigating while frozen and updates cleanly on reopen " +
      "when uninteracted",
    async () => {
    let liveBuild = WEB_BUILD_ID
    const { replace } = setupProdEnv({ href: APP_URL, buildId: () => liveBuild, sw: true })
    stubVisibility("visible")
    useCleanProbe(() => true)

    mountView(<ServiceWorkerRegistration />)
    await advance()

    // 1. Freeze prevents navigation even when a newer build is announced
    liveBuild = "build-after-freeze"
    await dispatch(document, "freeze", 60_000)
    expect(replace).not.toHaveBeenCalled()

    // 2. Resume clears freeze and checks /version.json -> auto-updates cleanly while uninteracted
    await dispatch(document, "resume", 0)
    expect(replace).toHaveBeenCalledOnce()
    expect(replacedUpdateParam(replace!)).toBe(`${BUSINESS_SCHEMA_VERSION}:build-after-freeze`)
    await dispatch(window, "pagehide")
  })

  it(
    "debounces existing.update(), does not navigate on native suspended, arms push lock on native resume, " +
      "reacts to controllerchange while hidden, and checks /version.json on /sign-in -> /c/me SPA transition",
    async () => {
    let liveBuild = WEB_BUILD_ID
    let currentPath = "/sign-in"
    let currentHref = "https://alook.test/sign-in"
    const { fetchMock, replace } = setupProdEnv({ href: () => currentHref, buildId: () => liveBuild })
    const vis = stubVisibility("visible")
    const update = vi.fn(async () => undefined)
    const swEvents = stubSwNavigator(makeFakeRegistration({ update }))

    const {
      IsolatedRegistration,
      isolatedLifecycle,
      isolatedGuard,
      getNativeHandlers,
    } = await loadIsolatedSw({ nativeLifecycle: true, getPathname: () => currentPath })
    let clean = false
    onTestCleanup(isolatedLifecycle.registerAutoReloadCleanlinessProbe(() => clean))
    const view = mountView(<IsolatedRegistration />)
    await advance()
    // 1. Existing SW registration gets update() called once and debounced within 60s
    expect(update).toHaveBeenCalledTimes(1)
    await dispatch(window, "online", 0)
    expect(update).toHaveBeenCalledTimes(1)

    // 2. SPA navigation from /sign-in -> /c/me triggers /version.json check
    const fetchesBeforeNav = fetchMock.mock.calls.length
    liveBuild = "build-spa-entry"
    currentPath = "/c/me"
    currentHref = APP_URL
    view.rerender(<IsolatedRegistration />)
    await advance()
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeNav + 1)
    expect(isolatedLifecycle.businessSchemaLifecycle.get().availableBuildId).toBe("build-spa-entry")
    expect(replace).not.toHaveBeenCalled()

    // 3. Native suspended callback MUST NOT navigate even when clean while OS is freezing the WebView
    clean = true
    await runInAct(() => getNativeHandlers()?.suspended(), 0)
    expect(replace).not.toHaveBeenCalled()

    // 4. Native resumed arms push lock before checking /version.json; releasing lock allows clean resume update
    await runInAct(() => getNativeHandlers()?.resumed(), 0)
    expect(replace).not.toHaveBeenCalled()
    await runInAct(() => isolatedGuard.releasePushActivationLock(), 0)
    expect(replace).toHaveBeenCalledOnce()
    await dispatch(window, "pagehide")

    // 5. Hidden clean tab reacts to SW controllerchange and auto-updates immediately
    replace!.mockClear()
    sessionStorage.clear()
    vis.set("hidden")
    liveBuild = "build-controllerchange"
    await dispatch(swEvents, "controllerchange", 0)
    expect(replace).toHaveBeenCalledOnce()
    expect(replacedUpdateParam(replace!)).toBe(`${BUSINESS_SCHEMA_VERSION}:build-controllerchange`)
    await dispatch(window, "pagehide")
  })

  it(
    "renders null on same-schema availableBuildId when dirty, and auto-updates immediately on cold open when clean",
    async () => {
      let liveBuild = WEB_BUILD_ID
      const { replace } = setupProdEnv({ href: APP_URL, buildId: () => liveBuild, sw: true })

    // 1. Dirty visible window: renders null both when up-to-date and when a newer same-schema build is discovered
    const removeProbe = registerAutoReloadCleanlinessProbe(() => false)
    try {
      await withMounted(<ServiceWorkerRegistration />, async (view) => {
        await advance()
        expect(view.container.firstChild).toBeNull()

        liveBuild = "build-same-schema-dirty"
        await advance(600_000)
        expect(businessSchemaLifecycle.get()).toMatchObject({
          phase: "current",
          availableBuildId: "build-same-schema-dirty",
        })
        expect(view.container.firstChild).toBeNull()
        expect(screen.queryByTestId("document-update-pill")).not.toBeInTheDocument()
        expect(replace).not.toHaveBeenCalled()
      })
    } finally {
      removeProbe()
    }

    // 2. Cold open on Build A when /version.json returns Build B within 5s & uninteracted -> switches immediately
    replace!.mockClear()
    sessionStorage.clear()
    resetBusinessSchemaLifecycleForTests()
    liveBuild = "build-cold-immediate"
    useCleanProbe(() => true)
    mountView(<ServiceWorkerRegistration />)
    await advance()
    expect(replace).toHaveBeenCalledOnce()
    expect(replacedUpdateParam(replace!)).toBe(`${BUSINESS_SCHEMA_VERSION}:build-cold-immediate`)
    await dispatch(window, "pagehide")
  },
  )

  it(
    "re-opens the resume window on online after >5s offline wake when uninteracted, " +
      "but stays put if user already interacted",
    async () => {
    let offline = true
    let liveBuild = "build-after-wifi-reconnect"
    const { replace } = setupProdEnv({
      href: APP_URL,
      sw: true,
      fetch: vi.fn(async () => {
        if (offline) throw new TypeError("Failed to fetch")
        return versionJsonResponse(BUSINESS_SCHEMA_VERSION, liveBuild)
      }),
    })
    useCleanProbe(() => true)

    // (a) Cold-open / wake offline >5s (+10s) with zero user interaction -> online -> immediately auto-reloads to N+1
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance(10_000)
      expect(replace).not.toHaveBeenCalled()

      offline = false
      await dispatch(window, "online", 0)
      expect(replace).toHaveBeenCalledOnce()
      expect(replacedUpdateParam(replace!)).toBe(`${BUSINESS_SCHEMA_VERSION}:build-after-wifi-reconnect`)
      await dispatch(window, "pagehide")
    })

    // (b) Wake -> user interacts -> offline >5s (+10s) -> online -> discovers build but does NOT auto-reload
    replace!.mockClear()
    sessionStorage.clear()
    resetBusinessSchemaLifecycleForTests()
    offline = true
    liveBuild = "build-after-interaction-wifi"
    mountView(<ServiceWorkerRegistration />)
    await dispatch(window, "pointerdown", 10_000)
    offline = false
    await dispatch(window, "online", 0)
    expect(businessSchemaLifecycle.get().availableBuildId).toBe("build-after-interaction-wifi")
    expect(replace).not.toHaveBeenCalled()
  })

  it("notifies auto-reload listeners AFTER unregistering when useAutoReloadBlocker deactivates or unmounts", async () => {
    const [
      { useAutoReloadBlocker },
      {
        isDocumentCleanForAutoUpdate,
        registerAutoReloadCleanlinessProbe: registerCleanProbe,
        subscribeAutoReloadBlockerChanges,
      },
    ] = await Promise.all([
      import("@/hooks/use-auto-reload-blocker"),
      import("@/lib/service-worker/auto-reload-guard"),
    ])
    onTestCleanup(registerCleanProbe(() => true))
    const observedCleanStates: boolean[] = []
    onTestCleanup(subscribeAutoReloadBlockerChanges(() => {
      observedCleanStates.push(isDocumentCleanForAutoUpdate())
    }))
    function Blocker({ active, dirty }: { active: boolean; dirty: boolean }) {
      useAutoReloadBlocker(() => dirty, active)
      return null
    }
    const view = mountView(<Blocker active dirty />)
    expect(isDocumentCleanForAutoUpdate()).toBe(false)
    observedCleanStates.length = 0
    view.rerender(<Blocker active={false} dirty />)
    expect(observedCleanStates).toEqual([true])

    view.rerender(<Blocker active dirty />)
    expect(isDocumentCleanForAutoUpdate()).toBe(false)
    observedCleanStates.length = 0
    view.unmount()
    expect(observedCleanStates).toEqual([true])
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
    stubReadyState("loading")

    mountView(<ServiceWorkerRegistration />)
    await advance()
    expect(broadcastCtor).not.toHaveBeenCalled()
    const registeredTypes = addListenerSpy.mock.calls.map(([type]) => type)
    expect(registeredTypes).not.toContain("pointerdown")
    expect(registeredTypes).not.toContain("keydown")
    expect(registeredTypes).not.toContain("wheel")
    expect(register).not.toHaveBeenCalled()

    await dispatch(window, "load", 0)
    expect(register).toHaveBeenCalledOnce()
    await dispatch(document, "visibilitychange", 0)
  })

  it("latches arrivedFromUpgrade force-register across effect re-runs before register completes", async () => {
    let currentPath = "/"
    let currentHref = upgradeUrl()
    setupProdEnv({ href: () => currentHref })
    stubReadyState("loading")
    const update = vi.fn(async () => undefined)
    const getRegistration = vi.fn(async () => ({ update }))
    const register = vi.fn(async () => ({}))
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })

    const { IsolatedRegistration } = await loadIsolatedSw({ getPathname: () => currentPath })
    const view = mountView(<IsolatedRegistration />)
    // First effect sees isBusinessRoute=false (pathname="/") while location has __alook_schema_update:
    // rememberBusinessUpdateAttempt() strips query param and latches pendingForceRegisterRef before load.
    expect(register).not.toHaveBeenCalled()
    // Effect re-runs when transitioning onto isBusinessRoute=true before window load fires.
    currentPath = "/c/me"
    currentHref = APP_URL
    view.rerender(<IsolatedRegistration />)
    await advance()
    expect(register).toHaveBeenCalledExactlyOnceWith("/sw.js", { scope: "/", updateViaCache: "none" })
    expect(getRegistration).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it("forces registration.update() after force-register when resurrected registration has no installing worker (including stale waiting), and handles rejection", async () => {
    setupProdEnv({ fakeTimers: false })
    const markerUrl = upgradeUrl()

    const mountWithRegistration = async (
      url: string,
      regOverrides: {
        installing?: object | null
        waiting?: object | null
        active?: object | null
        update: ReturnType<typeof vi.fn>
      },
    ) => {
      resetBusinessSchemaLifecycleForTests()
      sessionStorage.clear()
      stubLocation(url)
      const reg = { installing: null, waiting: null, active: { state: "activated" }, ...regOverrides }
      const getRegistration = vi.fn(async () => undefined)
      const register = vi.fn(async () => reg)
      vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration, register } })
      await withMounted(<ServiceWorkerRegistration />, async () => {
        await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
        await act(async () => { await Promise.resolve() })
      })
      return { getRegistration, register }
    }

    // (a) shouldForceRegister + already-active registration (installing=null, waiting=null) -> calls registration.update()
    const activeUpdate = vi.fn(async () => undefined)
    const activeCall = await mountWithRegistration(markerUrl, { update: activeUpdate })
    expect(activeCall.getRegistration).not.toHaveBeenCalled()
    expect(activeUpdate).toHaveBeenCalledTimes(1)

    // (b) shouldForceRegister + installing worker already present -> does NOT redundantly call update()
    const installingUpdate = vi.fn(async () => undefined)
    await mountWithRegistration(markerUrl, { installing: { state: "installing" }, update: installingUpdate })
    expect(installingUpdate).not.toHaveBeenCalled()

    // (b2) shouldForceRegister + stale waiting worker present -> STILL invokes update() so newer /sw.js can supersede it
    const waitingUpdate = vi.fn(async () => undefined)
    await mountWithRegistration(markerUrl, { waiting: { state: "installed" }, update: waitingUpdate })
    expect(waitingUpdate).toHaveBeenCalledTimes(1)

    // (c) Normal registration (shouldForceRegister === false) -> does NOT redundantly call registration.update()
    const normalUpdate = vi.fn(async () => undefined)
    const normalCall = await mountWithRegistration(APP_URL, { update: normalUpdate })
    expect(normalCall.getRegistration).toHaveBeenCalledWith("/")
    expect(normalUpdate).not.toHaveBeenCalled()

    // (d) Rejecting registration.update() is swallowed cleanly without unhandled rejection or unavailable warning
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on("unhandledRejection", onUnhandled)
    try {
      const failingUpdate = vi.fn(async () => { throw new Error("update transient failure") })
      await mountWithRegistration(markerUrl, { update: failingUpdate })
      expect(failingUpdate).toHaveBeenCalledTimes(1)
      expect(unhandled).toEqual([])
      expect(warn).not.toHaveBeenCalledWith("Public asset service worker registration unavailable")
    } finally {
      process.off("unhandledRejection", onUnhandled)
      warn.mockRestore()
    }
  })

  it("pokes SKIP_WAITING on waiting and installing->installed workers, emits sw_waiting_stuck once after 15s, and cleans up on activation, controllerchange, or unmount", async () => {
    setupProdEnv()
    const { IsolatedRegistration, reportClientErrorSpy } = await loadIsolatedSw({ collector: true })
    const runWaiting = async (
      run: (waiting: ReturnType<typeof makeFakeWorker>) => Promise<void>,
      url?: string,
    ) => {
      if (url) stubLocation(url)
      const waiting = makeFakeWorker("installed")
      stubSwNavigator(makeFakeRegistration({ waiting }))
      await withMounted(<IsolatedRegistration />, () => run(waiting))
    }

    // 1. Waiting worker on existing registration -> pokes SKIP_WAITING; clears timer on activation (0 telemetry)
    await runWaiting(async (waiting1) => {
      await advance()
      expect(waiting1.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
      waiting1.state = "activated"
      waiting1.dispatchEvent(new Event("statechange"))
      await advance(20_000)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()
    }, APP_URL)

    // 2. Installing worker via updatefound+statechange -> pokes SKIP_WAITING; controllerchange cancels timer
    const reg2 = makeFakeRegistration()
    const swEvents2 = stubSwNavigator(reg2)
    await withMounted(<IsolatedRegistration />, async () => {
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
    })

    // 3. Unmount before 15s cleans up timer (0 telemetry)
    await runWaiting(async (waiting3) => {
      await advance()
      expect(waiting3.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
    })
    await advance(20_000)
    expect(reportClientErrorSpy).not.toHaveBeenCalled()

    // 4. Waiting worker stays "installed" for >=15s on force-register -> emits sw_waiting_stuck ONCE per session
    await runWaiting(async (waiting4) => {
      await advance()
      expect(waiting4.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
      await advance(14_999)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()
      await advance(1)
      expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
      expect(reportClientErrorSpy).toHaveBeenCalledWith(
        "Service worker waiting activation timed out",
        swTelemetryMatcher("sw_waiting_stuck", {
          noStack: true,
          state: expect.objectContaining({ elapsedMs: 15_000, stallStage: "sw_waiting" }),
        }),
      )
    }, upgradeUrl())

    // Second stuck worker in the same session MUST NOT emit a duplicate sw_waiting_stuck report
    await runWaiting(async (waiting5) => {
      await advance(20_000)
      expect(waiting5.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" })
      expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
    })
  })

  it("emits sw_register_failed once per session on non-SecurityError register rejections and skips expected SecurityError", async () => {
    setupProdEnv({ href: APP_URL })
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const { IsolatedRegistration, reportClientErrorSpy } = await loadIsolatedSw({ collector: true })
    const stubFailingRegister = (err: Error) => {
      vi.stubGlobal("navigator", {
        onLine: true,
        serviceWorker: {
          getRegistration: vi.fn(async () => undefined),
          register: vi.fn(async () => { throw err }),
        },
      })
    }

    // 1. Expected SecurityError (private mode / restricted storage) is skipped
    stubFailingRegister(new DOMException("Storage blocked", "SecurityError"))
    await withMounted(<IsolatedRegistration />, async () => {
      await advance()
      expect(reportClientErrorSpy).not.toHaveBeenCalled()
    })

    // 2. Real TypeError / network failure emits sw_register_failed once per session
    const registerErr = new TypeError("Failed to register a ServiceWorker: script evaluation failed")
    stubFailingRegister(registerErr)
    await withMounted(<IsolatedRegistration />, async () => {
      await advance()
      expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
      expect(reportClientErrorSpy).toHaveBeenCalledWith(registerErr, swTelemetryMatcher("sw_register_failed"))
    })

    // 3. Subsequent register failure in same session is deduplicated
    mountView(<IsolatedRegistration />)
    await advance()
    expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
  })

  it("emits updating_timeout once at 25s on BusinessSchemaUpdateOverlay, skips when budgetExhausted, and resets on a new attempt", async () => {
    vi.useFakeTimers()
    vi.resetModules()
    onTestCleanup(() => vi.resetModules())
    const reportClientErrorSpy = mockClientErrorCollector()
    const [
      { BusinessSchemaUpdateOverlay: IsolatedOverlay },
      { businessSchemaLifecycle: isolatedLifecycle },
    ] = await Promise.all([
      import("./business-schema-update-overlay"),
      import("@/lib/business-schema-lifecycle"),
    ])
    isolatedLifecycle.setState(() => ({
      phase: "updating",
      expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
      availableBuildId: "build-timeout-diag",
    }))
    vi.stubGlobal("__ALOOK_NATIVE_RUNTIME__", { appVersion: "0.2.5" })
    const onRetry = vi.fn()
    const onReload = vi.fn()

    // 1. budgetExhausted skips updating_timeout (already reported via budget_exhausted)
    await withMounted(
      <IsolatedOverlay phase="updating" budgetExhausted onRetry={onRetry} onReload={onReload} />,
      async () => {
        await advance(30_000)
        expect(reportClientErrorSpy).not.toHaveBeenCalled()
      },
    )

    // 2. Normal updating emits updating_timeout strictly once at 25s with enriched state + shellVersion
    const view = mountView(<IsolatedOverlay phase="updating" onRetry={onRetry} onReload={onReload} />)
    await advance(24_500)
    expect(reportClientErrorSpy).not.toHaveBeenCalled()
    await advance(1_000)
    expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
    expect(reportClientErrorSpy).toHaveBeenCalledWith(
      "Business schema update updating_timeout",
      swTelemetryMatcher("updating_timeout", {
        boundary: "business_schema_update_overlay",
        noStack: true,
        state: expect.objectContaining({
          stallStage: "updating_timeout",
          expectedSchemaVersion: BUSINESS_SCHEMA_VERSION + 1,
          availableBuildId: "build-timeout-diag",
          recoveryAttempt: 0,
          shellVersion: "0.2.5",
        }),
      }),
    )
    const firstCallOptions = reportClientErrorSpy.mock.calls[0]?.[1] as
      | { state?: { elapsedMs?: number } }
      | undefined
    expect(firstCallOptions?.state?.elapsedMs).toBeGreaterThanOrEqual(25_000)
    await advance(30_000)
    expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)

    // 3. New attempt (failed -> updating) resets and can report once again
    view.rerender(<IsolatedOverlay phase="failed" onRetry={onRetry} onReload={onReload} />)
    view.rerender(<IsolatedOverlay phase="updating" onRetry={onRetry} onReload={onReload} />)
    await advance(25_500)
    expect(reportClientErrorSpy).toHaveBeenCalledTimes(2)
  })

  it("clears waiting-stuck timers across hidden/freeze/native-suspended, restarts a fresh 15s foreground window on resume, guards against swapped/late background callbacks, and reports genuinely stuck waiting B alongside active controller A", async () => {
    setupProdEnv()
    const vis = stubVisibility("visible")

    // (a) Background >15s (hidden, freeze, native suspended) then immediate activation -> 0 sw_waiting_stuck
    await runWaitingSwCase(vis, {}, async ({ reg, waiting, reportClientErrorSpy, getNativeHandlers }) => {
      await advance(10_000)
      // Hide before 15s and remain hidden > 15s
      vis.set("hidden")
      await dispatch(document, "visibilitychange", 25_000)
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
      waiting.state = "activated"
      await act(async () => {
        document.dispatchEvent(new Event("resume"))
        getNativeHandlers()?.resumed()
        document.dispatchEvent(new Event("visibilitychange"))
        waiting.dispatchEvent(new Event("statechange"))
        await vi.advanceTimersByTimeAsync(20_000)
      })
      expect(reportClientErrorSpy).not.toHaveBeenCalled()
    })

    // (b) Background >15s then foreground resume with stuck waiting worker -> requires fresh 15s window
    await runWaitingSwCase(vis, {}, async ({ reportClientErrorSpy, getNativeHandlers }) => {
      await advance(12_000)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()

      // Background via native suspended for 30s
      await runInAct(() => getNativeHandlers()?.suspended(), 30_000)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()

      // Resume foreground -> must require a fresh continuous 15s window (NOT leftover 3s)
      await runInAct(() => getNativeHandlers()?.resumed(), 14_999)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()

      await advance(1)
      expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
      expect(reportClientErrorSpy).toHaveBeenCalledWith(
        "Service worker waiting activation timed out",
        swTelemetryMatcher("sw_waiting_stuck", { noStack: true }),
      )
    })

    // (c) Controller A active + waiting B genuinely stuck in foreground -> emits sw_waiting_stuck at 15s
    await runWaitingSwCase(vis, {}, async ({ reportClientErrorSpy }) => {
      await advance(14_999)
      expect(reportClientErrorSpy).not.toHaveBeenCalled()
      await advance(1)
      expect(reportClientErrorSpy).toHaveBeenCalledTimes(1)
    })

    // (d) Late async callback in background does not arm & swapped waiting worker resets/verifies current object
    let resolveReg!: (reg: ReturnType<typeof makeFakeRegistration>) => void
    const deferredGetReg = vi.fn(() =>
      new Promise<ReturnType<typeof makeFakeRegistration>>(resolve => { resolveReg = resolve }),
    )
    await runWaitingSwCase(
      vis,
      { withController: false, getRegistration: deferredGetReg },
      async ({ reg, reportClientErrorSpy }) => {
        // Document hides before getRegistration resolves
        vis.set("hidden")
        await dispatch(document, "visibilitychange")
        // Late getRegistration and installing->installed fire while hidden -> MUST NOT arm timer
        const installingBg = makeFakeWorker("installing")
        reg.installing = installingBg
        await act(async () => {
          resolveReg(reg)
          await Promise.resolve()
          installingBg.state = "installed"
          reg.waiting = installingBg
          reg.installing = null
          installingBg.dispatchEvent(new Event("statechange"))
          await vi.advanceTimersByTimeAsync(30_000)
        })
        expect(reportClientErrorSpy).not.toHaveBeenCalled()

        // Return to foreground with waiting worker, then swap waiting worker at 10s
        vis.set("visible")
        await dispatch(document, "visibilitychange", 10_000)
        expect(reportClientErrorSpy).not.toHaveBeenCalled()

        // Swap registration.waiting to a new worker without triggering old worker's report at 15s
        reg.waiting = makeFakeWorker("installed")
        await advance(10_000)
        expect(reportClientErrorSpy).not.toHaveBeenCalled()
      },
    )
  })

  it("releases hung register()/update() after 5s deadline and avoids poisoning 60s cooldown when update() rejects or times out", async () => {
    setupProdEnv({ href: APP_URL })

    // 1. Hung container.register() unblocks registrationPromise at 5,000ms so subsequent online event retries and succeeds
    const regAfterHang = makeFakeRegistration()
    const registerHungOnce = vi.fn()
      .mockImplementationOnce(() => new Promise<typeof regAfterHang>(() => {}))
      .mockResolvedValueOnce(regAfterHang)
    stubSwNavigator(regAfterHang, {
      getRegistration: vi.fn(async () => undefined),
      register: registerHungOnce,
    })
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance(4_999)
      expect(registerHungOnce).toHaveBeenCalledTimes(1)
      await dispatch(window, "online", 0)
      // Still locked before 5,000ms deadline
      expect(registerHungOnce).toHaveBeenCalledTimes(1)

      await advance(1)
      await dispatch(window, "online", 0)
      expect(registerHungOnce).toHaveBeenCalledTimes(2)
    })

    // 2. Hung existing.update() releases at 5,000ms and does NOT stamp 60s cooldown
    const hungUpdate = vi.fn()
      .mockImplementationOnce(() => new Promise<void>(() => {}))
      .mockResolvedValueOnce(undefined)
    stubSwNavigator(makeFakeRegistration({ update: hungUpdate }))
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance(5_000)
      expect(hungUpdate).toHaveBeenCalledTimes(1)
      await dispatch(window, "pageshow", 0)
      expect(hungUpdate).toHaveBeenCalledTimes(2)
    })

    // 3. Rejected registration.update() after force-register does NOT poison 60s cooldown so immediate pageshow/online retries
    stubLocation(upgradeUrl())
    const failThenOkUpdate = vi.fn()
      .mockRejectedValueOnce(new Error("transient update failure"))
      .mockResolvedValueOnce(undefined)
    stubSwNavigator(makeFakeRegistration({ update: failThenOkUpdate }))
    mountView(<ServiceWorkerRegistration />)
    await advance()
    expect(failThenOkUpdate).toHaveBeenCalledTimes(1)
    await dispatch(window, "pageshow", 0)
    expect(failThenOkUpdate).toHaveBeenCalledTimes(2)
  })

  it("retries stale-controller SW updates at 1.5s and 3s (Signature 2) and escalates once to clean unregister+replace only when clean and storage works", async () => {
    setupProdEnv()
    useCleanProbe(() => true)
    const staleController = makeFakeWorker("activated", { buildId: "prev-stale-build" })

    const runControllerCase = async (
      opts: { url?: string; controller?: ReturnType<typeof makeFakeWorker>; clearStorage?: boolean },
      run: (ctx: { reg: ReturnType<typeof makeFakeRegistration>; replace: ReturnType<typeof vi.fn> }) => Promise<void>,
    ) => {
      if (opts.clearStorage) sessionStorage.clear()
      const controller = opts.controller ?? staleController
      const replace = stubLocation(opts.url ?? APP_URL)
      const reg = makeFakeRegistration({ active: controller })
      stubSwNavigator(reg, { controller })
      await withMounted(<ServiceWorkerRegistration />, () => run({ reg, replace }))
    }

    // (a) Stale controller with !installing && !waiting -> retries at 1.5s/+3s, then unregisters & replaces
    await runControllerCase(
      { url: upgradeUrl(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID, "&__alook_update_budget=1") },
      async ({ reg, replace }) => {
        await advance(0)
        // Initial force-register called update() once
        expect(reg.update).toHaveBeenCalledTimes(1)
        expect(reg.unregister).not.toHaveBeenCalled()

        await advance(1_499)
        expect(reg.update).toHaveBeenCalledTimes(1)
        await advance(1)
        expect(reg.update).toHaveBeenCalledTimes(2)
        expect(reg.unregister).not.toHaveBeenCalled()

        await advance(2_999)
        expect(reg.update).toHaveBeenCalledTimes(2)
        await advance(1)
        expect(reg.update).toHaveBeenCalledTimes(3)
        expect(reg.unregister).toHaveBeenCalledTimes(1)
        expect(replace).toHaveBeenCalledExactlyOnceWith(APP_URL)
      },
    )

    // (b) Same WEB_BUILD_ID already recorded in sessionStorage -> retries update() but MUST NOT loop unregister/replace
    await runControllerCase({}, async ({ reg, replace }) => {
      await advance(10_000)
      expect(reg.update).toHaveBeenCalledTimes(3)
      expect(reg.unregister).not.toHaveBeenCalled()
      expect(replace).not.toHaveBeenCalled()
    })

    // (c) sessionStorage throwing skips escalation completely (zero reload loop risk)
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError")
    })
    try {
      await runControllerCase({ clearStorage: true }, async ({ reg, replace }) => {
        await advance(10_000)
        expect(reg.unregister).not.toHaveBeenCalled()
        expect(replace).not.toHaveBeenCalled()
      })
    } finally {
      setItemSpy.mockRestore()
    }

    // (d) Matching controller buildId === WEB_BUILD_ID -> never retries or escalates
    await runControllerCase(
      { clearStorage: true, controller: makeFakeWorker("activated", { buildId: WEB_BUILD_ID }) },
      async ({ reg, replace }) => {
        await advance(10_000)
        expect(reg.update).toHaveBeenCalledTimes(1)
        expect(reg.unregister).not.toHaveBeenCalled()
        expect(replace).not.toHaveBeenCalled()
      },
    )
  })

  it("recovers stuck waiting worker (Signature 1) at 6s only when controller is stale and page is clean/active, re-registers if state flips mid-unregister, and preserves 15s sw_waiting_stuck telemetry", async () => {
    setupProdEnv()
    const vis = stubVisibility("visible")
    const runStuck = (
      opts: Omit<Parameters<typeof runWaitingSwCase>[1], "cleanProbe">,
      run: Parameters<typeof runWaitingSwCase>[2],
    ) => runWaitingSwCase(vis, { cleanProbe: true, controllerBuildId: "prev-release-build", ...opts }, run)

    // (a) Clean visible online page with stale controller & waiting stuck 6s -> unregisters + clean replace
    await runStuck({ url: upgradeUrl() }, async ({ reg, replace }) => {
      await advance(5_999)
      expect(reg.unregister).not.toHaveBeenCalled()
      expect(replace).not.toHaveBeenCalled()
      await advance(1)
      expect(reg.unregister).toHaveBeenCalledTimes(1)
      expect(replace).toHaveBeenCalledExactlyOnceWith(APP_URL)
    })

    // (b) Dirty page with stale controller -> NEVER unregisters or reloads, and 15s sw_waiting_stuck still fires
    await runStuck({ dirty: () => true }, async ({ reg, replace, reportClientErrorSpy }) => {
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
    })

    // (c) Offline / hidden / frozen / native-suspended page -> NEVER unregisters or reloads
    for (const mode of ["offline", "hidden", "frozen", "suspended"] as const) {
      let online = true
      await runStuck({ onLine: () => online }, async ({ reg, replace, getNativeHandlers }) => {
        await advance(1_000)
        if (mode === "offline") {
          online = false
          await dispatch(window, "offline")
        } else if (mode === "hidden") {
          vis.set("hidden")
          await dispatch(document, "visibilitychange")
        } else if (mode === "frozen") {
          await dispatch(document, "freeze")
        } else {
          await act(async () => { getNativeHandlers()?.suspended() })
        }
        await advance(10_000)
        expect(reg.unregister, mode).not.toHaveBeenCalled()
        expect(replace, mode).not.toHaveBeenCalled()
      })
    }

    // (d) Page flips dirty/hidden DURING unregister() -> MUST NOT reload and MUST re-register /sw.js!
    for (const flip of ["dirty", "hidden"] as const) {
      let dirty = false
      let resolveUnregister!: (value: boolean) => void
      const unregister = vi.fn(() => new Promise<boolean>(resolve => { resolveUnregister = resolve }))
      await runStuck({ dirty: () => dirty, unregister }, async ({ replace, registerSpy }) => {
        await advance(6_000)
        expect(unregister).toHaveBeenCalledTimes(1)
        const registerCallsBeforeFlip = registerSpy.mock.calls.length
        if (flip === "dirty") {
          dirty = true
        } else {
          vis.set("hidden")
          await dispatch(document, "visibilitychange")
        }
        await runInAct(() => resolveUnregister(true), 0)
        expect(replace, flip).not.toHaveBeenCalled()
        expect(registerSpy.mock.calls.length, flip).toBe(registerCallsBeforeFlip + 1)
        expect(registerSpy).toHaveBeenLastCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
      })
    }

    // (e) unregister() resolving false skips reload (does not downgrade N+1 back to N)
    const falseUnregister = vi.fn(async () => false)
    await runStuck({ unregister: falseUnregister }, async ({ replace }) => {
      await advance(6_000)
      expect(falseUnregister).toHaveBeenCalledTimes(1)
      expect(replace).not.toHaveBeenCalled()
    })

    // (f) unregister() timing out (>5s) skips reload AND immediately re-registers /sw.js
    const hangingUnregister = vi.fn(() => new Promise<boolean>(() => {}))
    await runStuck({ unregister: hangingUnregister }, async ({ replace, registerSpy }) => {
      await advance(6_000)
      expect(hangingUnregister).toHaveBeenCalledTimes(1)
      const registerCallsBeforeTimeout = registerSpy.mock.calls.length
      await advance(5_001)
      expect(replace).not.toHaveBeenCalled()
      expect(registerSpy.mock.calls.length).toBe(registerCallsBeforeTimeout + 1)
      expect(registerSpy).toHaveBeenLastCalledWith("/sw.js", { scope: "/", updateViaCache: "none" })
    })

    // (g) Matching controller buildId === WEB_BUILD_ID -> never reloads at 6s; 15s telemetry still fires
    await runStuck({ controllerBuildId: WEB_BUILD_ID }, async ({ reg, replace, reportClientErrorSpy }) => {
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
    })
  })

  it("retries hung getRegistration()/register() with bounded 1.5s/3s backoff on active foreground business routes and never loops infinitely", async () => {
    setupProdEnv({ href: APP_URL })
    const vis = stubVisibility("visible")

    // (a) Hung getRegistration("/") times out at 5s -> retries automatically at +1.5s and recovers
    const recoveredReg = makeFakeRegistration()
    const getRegHangThenOk = vi.fn()
      .mockImplementationOnce(() => new Promise<typeof recoveredReg | undefined>(() => {}))
      .mockResolvedValueOnce(recoveredReg)
    stubSwNavigator(recoveredReg, { getRegistration: getRegHangThenOk })
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance(5_000)
      expect(getRegHangThenOk).toHaveBeenCalledTimes(1)
      await advance(1_499)
      expect(getRegHangThenOk).toHaveBeenCalledTimes(1)
      await advance(1)
      expect(getRegHangThenOk).toHaveBeenCalledTimes(2)
      expect(recoveredReg.update).toHaveBeenCalledTimes(1)
      const swDebug = (
        window as Window & {
          __ALOOK_SW_DEBUG__?: {
            timeouts: number
            retriesScheduled: number
            lastStage: string
          }
        }
      ).__ALOOK_SW_DEBUG__
      expect(swDebug?.timeouts).toBeGreaterThanOrEqual(1)
      expect(swDebug?.retriesScheduled).toBe(1)
      expect(swDebug?.lastStage).toBe("updated")
      expect(Object.isFrozen(swDebug)).toBe(true)
    })

    // (b) Hung register("/sw.js") retries only twice (1.5s, 3s) and stops cleanly if all attempts hang
    const alwaysHangRegister = vi.fn(() => new Promise<ReturnType<typeof makeFakeRegistration>>(() => {}))
    stubSwNavigator(makeFakeRegistration(), {
      getRegistration: vi.fn(async () => undefined),
      register: alwaysHangRegister,
    })
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance(5_000)
      expect(alwaysHangRegister).toHaveBeenCalledTimes(1)
      await advance(1_500)
      expect(alwaysHangRegister).toHaveBeenCalledTimes(2)
      await advance(5_000 + 3_000)
      expect(alwaysHangRegister).toHaveBeenCalledTimes(3)
      // Bounded: no 4th attempt even after another 20s
      await advance(20_000)
      expect(alwaysHangRegister).toHaveBeenCalledTimes(3)
    })

    // (b2) Uninstalling existing registration whose update() rejects + hanging register("/sw.js")
    //      still caps at strictly 2 retries (3 register calls total) without resetting attempt counter
    const uninstallingReg = makeFakeRegistration({
      update: vi.fn(async () => {
        throw new Error("uninstalling registration")
      }),
    })
    const hangAfterFallback = vi.fn(() => new Promise<ReturnType<typeof makeFakeRegistration>>(() => {}))
    stubSwNavigator(uninstallingReg, {
      getRegistration: vi.fn(async () => uninstallingReg),
      register: hangAfterFallback,
    })
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance(5_000)
      expect(hangAfterFallback).toHaveBeenCalledTimes(1)
      await advance(1_500)
      expect(hangAfterFallback).toHaveBeenCalledTimes(2)
      await advance(5_000 + 3_000)
      expect(hangAfterFallback).toHaveBeenCalledTimes(3)
      await advance(20_000)
      expect(hangAfterFallback).toHaveBeenCalledTimes(3)
    })

    // (c) Going hidden cancels pending timeout retry timer
    const hangOnceForHidden = vi.fn(() => new Promise<ReturnType<typeof makeFakeRegistration>>(() => {}))
    stubSwNavigator(makeFakeRegistration(), {
      getRegistration: vi.fn(async () => undefined),
      register: hangOnceForHidden,
    })
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance(5_000)
      expect(hangOnceForHidden).toHaveBeenCalledTimes(1)
      vis.set("hidden")
      await dispatch(document, "visibilitychange")
      await advance(10_000)
      expect(hangOnceForHidden).toHaveBeenCalledTimes(1)
    })
  })

  it("defers stale-controller handover during armPushActivationLock() and completes once the lock clears, while cleaning up on dirty/hidden/controllerchange/unmount", async () => {
    setupProdEnv()
    const vis = stubVisibility("visible")

    // (a) Push activation lock (1.5s) active when 3s stale-controller retry exhausts -> defers, then escalates once lock releases
    sessionStorage.clear()
    useCleanProbe(() => true)
    const staleController = makeFakeWorker("activated", { buildId: "prev-stale-build" })
    const replace = stubLocation(APP_URL)
    const reg = makeFakeRegistration({ active: staleController })
    stubSwNavigator(reg, { controller: staleController })
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance(4_000)
      armPushActivationLock(1_500)
      // 1.5s + 3.0s = 4.5s total -> escalation triggers at t=4.5s while push lock still holds until t=5.5s
      await advance(500)
      expect(reg.update).toHaveBeenCalledTimes(3)
      expect(reg.unregister).not.toHaveBeenCalled()
      expect(replace).not.toHaveBeenCalled()
      const readSwDebug = () => (
        window as Window & {
          __ALOOK_SW_DEBUG__?: {
            handoverDeferred: number
            handoverEscalated: number
          }
        }
      ).__ALOOK_SW_DEBUG__
      expect(readSwDebug()?.handoverDeferred).toBe(1)

      await advance(999)
      expect(reg.unregister).not.toHaveBeenCalled()
      await advance(1)
      expect(reg.unregister).toHaveBeenCalledTimes(1)
      expect(replace).toHaveBeenCalledExactlyOnceWith(APP_URL)
      expect(readSwDebug()?.handoverEscalated).toBe(1)
    })
    expect((window as Window & { __ALOOK_SW_DEBUG__?: unknown }).__ALOOK_SW_DEBUG__).toBeUndefined()

    // (b) Dirty draft, hidden, controllerchange, updatefound, and unmount cancel deferred handover
    for (const guardMode of [
      "dirty-ttl",
      "hidden",
      "controllerchange",
      "updatefound",
      "unmount",
    ] as const) {
      sessionStorage.clear()
      releasePushActivationLock()
      let dirty = false
      const unsubClean = registerAutoReloadCleanlinessProbe(() => !dirty)
      onTestCleanup(unsubClean)
      const replaceCase = stubLocation(APP_URL)
      const controllerCase = makeFakeWorker("activated", { buildId: "prev-stale-build" })
      const regCase = makeFakeRegistration({ active: controllerCase })
      const container = stubSwNavigator(regCase, { controller: controllerCase })
      const view = mountView(<ServiceWorkerRegistration />)
      try {
        await advance(4_000)
        armPushActivationLock(1_500)
        await advance(500)
        expect(regCase.unregister, guardMode).not.toHaveBeenCalled()

        if (guardMode === "dirty-ttl") {
          dirty = true
          // Stay dirty past the 3s deferral TTL; cleaning up later must NOT reload active user
          await advance(3_100)
          dirty = false
          notifyAutoReloadBlockerChanged()
        } else if (guardMode === "hidden") {
          vis.set("hidden")
          await dispatch(document, "visibilitychange")
        } else if (guardMode === "controllerchange") {
          await dispatch(container, "controllerchange")
        } else if (guardMode === "updatefound") {
          regCase.installing = makeFakeWorker("installing")
          await dispatch(regCase, "updatefound")
        } else {
          view.unmount()
        }

        await advance(2_000)
        expect(regCase.unregister, guardMode).not.toHaveBeenCalled()
        expect(replaceCase, guardMode).not.toHaveBeenCalled()
      } finally {
        releasePushActivationLock()
        vis.set("visible")
        if (guardMode !== "unmount") view.unmount()
      }
    }

    // (c) Non-stale controller does NOT defer handover even while dirty/locked
    sessionStorage.clear()
    const unsubNonStaleDirty = registerAutoReloadCleanlinessProbe(() => false)
    try {
      const freshController = makeFakeWorker("activated", { buildId: WEB_BUILD_ID })
      const waitingWorker = makeFakeWorker("installed")
      const freshReg = makeFakeRegistration({ active: freshController, waiting: waitingWorker })
      stubSwNavigator(freshReg, { controller: freshController })
      await withMounted(<ServiceWorkerRegistration />, async () => {
        await advance(6_500)
        const debug = (
          window as Window & { __ALOOK_SW_DEBUG__?: { handoverDeferred: number } }
        ).__ALOOK_SW_DEBUG__
        expect(debug?.handoverDeferred).toBe(0)
        expect(freshReg.unregister).not.toHaveBeenCalled()
      })
    } finally {
      unsubNonStaleDirty()
    }

    // (d) Rejected force-register update() records update_rejected without bumping timeouts
    sessionStorage.clear()
    useCleanProbe(() => true)
    const rejectedReg = makeFakeRegistration({
      update: vi.fn(async () => {
        throw new Error("network rejected")
      }),
    })
    stubLocation(upgradeUrl())
    stubSwNavigator(rejectedReg)
    await withMounted(<ServiceWorkerRegistration />, async () => {
      await advance(100)
      const debug = (
        window as Window & { __ALOOK_SW_DEBUG__?: { lastStage: string; timeouts: number } }
      ).__ALOOK_SW_DEBUG__
      expect(debug?.lastStage).toBe("update_rejected")
      expect(debug?.timeouts).toBe(0)
    })

    // (e) Waiting-recovery deferral survives benign focus on the same waiting worker,
    //     but cancels when a newer waiting worker supersedes it
    for (const replaceWaiting of [false, true]) {
      sessionStorage.clear()
      releasePushActivationLock()
      useCleanProbe(() => true)
      const replaceWait = stubLocation(APP_URL)
      const staleCtrl = makeFakeWorker("activated", { buildId: "prev-stale-build" })
      const stuckWaiting = makeFakeWorker("installed")
      const waitReg = makeFakeRegistration({ active: staleCtrl, waiting: stuckWaiting })
      stubSwNavigator(waitReg, { controller: staleCtrl })
      await withMounted(<ServiceWorkerRegistration />, async () => {
        await advance(5_500)
        armPushActivationLock(1_500)
        await advance(500)
        expect(waitReg.unregister).not.toHaveBeenCalled()

        if (replaceWaiting) {
          waitReg.waiting = makeFakeWorker("installed")
        }
        await dispatch(window, "focus")
        await advance(1_500)

        if (replaceWaiting) {
          expect(waitReg.unregister).not.toHaveBeenCalled()
          expect(replaceWait).not.toHaveBeenCalled()
        } else {
          expect(waitReg.unregister).toHaveBeenCalledTimes(1)
          expect(replaceWait).toHaveBeenCalledExactlyOnceWith(APP_URL)
        }
      })
    }
  })
})
