import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { CURRENT_DOCUMENT_REQUEST, WORKER_VERSION_PROBE, businessUpdateMarker } from "./service-worker/business-upgrade"
import { WEB_BUILD_ID } from "./web-build"
import { businessSchemaLifecycle, discoverDocumentUpdate, isChunkLoadError, recoverBusinessSchemaUpdate, registerBusinessSchemaOwner, reloadBusinessSchemaUpdate, reloadForLatestDocument, rememberBusinessUpdateAttempt, requestBusinessSchemaUpdate, requestDocumentBuildUpdate, retryBusinessSchemaUpdate } from "./business-schema-lifecycle"

beforeEach(() => businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })))
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe("business protocol retirement", () => {
  it("preserves owners and stops after an already attempted document fails again", async () => {
    const replace = vi.fn()
    vi.stubGlobal("window", { location: { href: `https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}`, replace } })
    vi.stubGlobal("navigator", {})
    const retire = vi.fn().mockResolvedValue(undefined)
    const unregister = registerBusinessSchemaOwner(retire)
    try {
      expect(requestBusinessSchemaUpdate().name).toBe("BusinessSchemaMismatch")
      await vi.waitFor(() => expect(businessSchemaLifecycle.get().phase).toBe("failed"))
      requestBusinessSchemaUpdate()
      expect(retire).not.toHaveBeenCalled()
      expect(replace).not.toHaveBeenCalled()
    } finally { unregister() }
  })

  it("bounds an unavailable worker and only retries on an explicit action", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("window", { location: { href: "https://alook.test/c/me" } })
    const getRegistration = vi.fn(() => new Promise<ServiceWorkerRegistration>(() => {}))
    vi.stubGlobal("navigator", { serviceWorker: { getRegistration } })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    requestBusinessSchemaUpdate()
    expect(getRegistration).toHaveBeenCalledTimes(1)
    retryBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(getRegistration).toHaveBeenCalledTimes(2)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
  })
  it("checks the new controller when it changes during the old version probe", async () => {
    vi.useFakeTimers()
    class FakeChannel {
      port1 = { onmessage: null as ((event: { data: unknown }) => void) | null, close: vi.fn() }
      port2 = { postMessage: (data: unknown) => this.port1.onmessage?.({ data }), close: vi.fn() }
    }
    vi.stubGlobal("MessageChannel", FakeChannel)
    vi.stubGlobal("window", { location: { href: "https://alook.test/c/me" } })
    let oldReply: { postMessage(data: unknown): void } | undefined
    const old = { postMessage: vi.fn((_message: unknown, ports: Array<{ postMessage(data: unknown): void }>) => { oldReply = ports[0] }) }
    const next = { postMessage: vi.fn((message: { type: string }, ports: Array<{ postMessage(data: unknown): void }>) => {
      if (message.type === WORKER_VERSION_PROBE) ports[0].postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1 })
      if (message.type === CURRENT_DOCUMENT_REQUEST) ports[0].postMessage({ navigating: true })
    }) }
    const serviceWorker = Object.assign(new EventTarget(), { controller: old as typeof old | typeof next,
      getRegistration: vi.fn(async () => registration) })
    const registration = Object.assign(new EventTarget(), { update: vi.fn(async () => undefined), active: old, installing: null, waiting: null })
    vi.stubGlobal("navigator", { serviceWorker })
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(oldReply).toBeDefined()
    serviceWorker.controller = next
    serviceWorker.dispatchEvent(new Event("controllerchange"))
    oldReply!.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION })
    await vi.advanceTimersByTimeAsync(0)
    expect(next.postMessage.mock.calls.map(call => call[0].type)).toEqual([WORKER_VERSION_PROBE, CURRENT_DOCUMENT_REQUEST])
    expect(vi.getTimerCount()).toBe(1)
  })

})

it.each(["normal", "storage-denied", "public-path"])("bounds the no-worker document fallback: %s", async mode => {
  const replace = vi.fn()
  vi.stubGlobal("window", { location: { href: mode === "public-path" ? "https://alook.test/blog" : "https://alook.test/c/me", replace } })
  vi.stubGlobal("navigator", {})
  const stored = new Map<string, string>()
  vi.stubGlobal("sessionStorage", { getItem: (key: string) => { if (mode === "storage-denied") throw new Error("denied"); return stored.get(key) ?? null }, setItem: (key: string, value: string) => { if (mode === "storage-denied") throw new Error("denied"); stored.set(key, value) } })
  requestBusinessSchemaUpdate()
  if (mode === "public-path") expect(businessSchemaLifecycle.get().phase).toBe("current")
  else await vi.waitFor(() => expect(replace).toHaveBeenCalledWith(`https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}`))
  if (mode === "normal") expect(stored.get("alook:business-schema-update-attempt")).toBe(String(BUSINESS_SCHEMA_VERSION))
  if (mode === "public-path") expect(replace).not.toHaveBeenCalled()
})

it("unregisters a broken worker and falls back to location.replace when navigation is refused, closing both reply ports", async () => {
  vi.useFakeTimers()
  const closed: ReturnType<typeof vi.fn>[] = []
  class Channel {
    port1 = { onmessage: null as ((event: { data: unknown }) => void) | null, close: vi.fn() }
    port2 = { postMessage: (data: unknown) => this.port1.onmessage?.({ data }), close: vi.fn() }
    constructor() { closed.push(this.port1.close, this.port2.close) }
  }
  const worker = { postMessage: (message: { type: string }, ports: Array<{ postMessage(data: unknown): void }>) => ports[0]!.postMessage(message.type === WORKER_VERSION_PROBE ? { schemaVersion: BUSINESS_SCHEMA_VERSION + 1 } : { navigating: false }) }
  const replace = vi.fn()
  const unregister = vi.fn(async () => true)
  const windowEvents = new EventTarget()
  vi.stubGlobal("MessageChannel", Channel)
  vi.stubGlobal("window", Object.assign(windowEvents, { location: { href: "https://alook.test/c/me", replace } }))
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: vi.fn() })
  const registration = Object.assign(new EventTarget(), { update: vi.fn(async () => {}), unregister, active: worker, waiting: null, installing: null })
  vi.stubGlobal("navigator", { serviceWorker: Object.assign(new EventTarget(), { controller: worker, getRegistration: vi.fn(async () => registration) }) })
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
  await vi.advanceTimersByTimeAsync(0)
  expect(unregister).toHaveBeenCalledOnce()
  expect(replace).toHaveBeenCalledExactlyOnceWith(`https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}`)
  expect(closed.length).toBeGreaterThan(0)
  expect(closed.every(close => close.mock.calls.length > 0)).toBe(true)
  expect(vi.getTimerCount()).toBe(1)
  windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("scrubs satisfied __alook_schema_update markers from window.location while keeping session loop memory", () => {
  const replaceState = vi.fn()
  const stored = new Map<string, string>()
  const currentMarker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
  vi.stubGlobal("window", {
    location: { href: `https://alook.test/c/me/dm-1?keep=1&__alook_schema_update=${encodeURIComponent(currentMarker)}#msg-9` },
    history: { state: { preserved: true }, replaceState },
  })
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value) },
  })
  rememberBusinessUpdateAttempt()
  expect(stored.get("alook:business-schema-update-attempt")).toBe(currentMarker)
  expect(replaceState).toHaveBeenCalledExactlyOnceWith({ preserved: true }, "", "/c/me/dm-1?keep=1#msg-9")

  replaceState.mockClear()
  const futureMarker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION + 1, "future-build")
  vi.stubGlobal("window", {
    location: { href: `https://alook.test/c/me?__alook_schema_update=${encodeURIComponent(futureMarker)}` },
    history: { state: null, replaceState },
  })
  rememberBusinessUpdateAttempt()
  expect(stored.get("alook:business-schema-update-attempt")).toBe(futureMarker)
  expect(replaceState).not.toHaveBeenCalled()
})

function workerFixture(version = BUSINESS_SCHEMA_VERSION as number, buildId?: string) {
  const ports: Array<ReturnType<typeof vi.fn>> = []
  class Channel {
    port1 = { onmessage: null as ((event: { data: unknown }) => void) | null, close: vi.fn() }
    port2 = { postMessage: (data: unknown) => this.port1.onmessage?.({ data }), close: vi.fn() }
    constructor() { ports.push(this.port1.close, this.port2.close) }
  }
  const messages: Array<{ type: string; schemaVersion?: number; buildId?: string }> = []
  const worker = { postMessage: (message: { type: string; schemaVersion?: number }, transfer: Array<{ postMessage(data: unknown): void }>) => {
    messages.push(message)
    if (message.type === WORKER_VERSION_PROBE) transfer[0].postMessage({ schemaVersion: version, ...(buildId ? { buildId } : {}) })
    if (message.type === CURRENT_DOCUMENT_REQUEST) transfer[0].postMessage({ navigating: true })
  } }
  const registration = Object.assign(new EventTarget(), { update: vi.fn(async () => {}), active: worker, waiting: null, installing: null })
  const serviceWorker = Object.assign(new EventTarget(), { controller: worker,
    getRegistration: vi.fn(async (): Promise<typeof registration | undefined> => registration),
    register: vi.fn(async () => registration) })
  const windowEvents = new EventTarget()
  vi.useFakeTimers()
  vi.stubGlobal("MessageChannel", Channel)
  vi.stubGlobal("window", Object.assign(windowEvents, { location: { href: "https://alook.test/c/me", replace: vi.fn() } }))
  vi.stubGlobal("navigator", { serviceWorker })
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: vi.fn() })
  return { registration, serviceWorker, messages, ports, windowEvents, setVersion: (value: number) => { version = value }, setBuild: (value: string) => { buildId = value } }
}

it("keeps existing and late owners active before a verified build is ready", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "next-build")
  let release!: () => void
  const update = new Promise<void>(resolve => { release = resolve })
  h.registration.update.mockImplementation(() => update)
  const order: string[] = []
  const existing = vi.fn(async () => { order.push("existing") })
  const late = vi.fn(async () => { order.push("late") })
  const unregister = registerBusinessSchemaOwner(existing)
  let unregisterLate = () => {}
  const post = h.serviceWorker.controller.postMessage
  vi.spyOn(h.serviceWorker.controller, "postMessage").mockImplementation((message, ports) => {
    if (message.type === CURRENT_DOCUMENT_REQUEST) order.push("navigate")
    post(message, ports)
  })
  try {
    requestDocumentBuildUpdate("next-build")
    await vi.advanceTimersByTimeAsync(0)
    unregisterLate = registerBusinessSchemaOwner(late)
    expect(existing).not.toHaveBeenCalled()
    expect(late).not.toHaveBeenCalled()
    expect(h.messages).toEqual([])
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(existing).toHaveBeenCalledExactlyOnceWith(false)
    expect(late).toHaveBeenCalledExactlyOnceWith(false)
    expect(order.at(-1)).toBe("navigate")
    expect(new Set(order.slice(0, -1))).toEqual(new Set(["existing", "late"]))
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { release(); await vi.advanceTimersByTimeAsync(0); unregisterLate(); unregister() }
})

it.each([BUSINESS_SCHEMA_VERSION, BUSINESS_SCHEMA_VERSION + 1])("escalates to schema retirement and shows overlay immediately while deferring destructive retire until worker verifies: %i", async version => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "next-build")
  let release!: () => void
  h.registration.update.mockImplementation(() => new Promise<void>(resolve => { release = resolve }))
  const retire = vi.fn(async () => {}), unregister = registerBusinessSchemaOwner(retire)
  const late = vi.fn(async () => {})
  let unregisterLate = () => {}
  try {
    requestDocumentBuildUpdate("next-build")
    await vi.advanceTimersByTimeAsync(0)
    expect(retire).not.toHaveBeenCalled()
    requestBusinessSchemaUpdate(version)
    expect(businessSchemaLifecycle.get().preparing).toBeUndefined()
    unregisterLate = registerBusinessSchemaOwner(late)
    expect(retire).not.toHaveBeenCalled()
    expect(late).not.toHaveBeenCalled()
    h.setVersion(version)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(retire).toHaveBeenCalledExactlyOnceWith(true)
    expect(late).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: version, buildId: "next-build", explicitRetry: false },
    ])
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { release(); await vi.advanceTimersByTimeAsync(0); unregisterLate(); unregister() }
})

it("preserves owners after failed compatible preparation until explicit retry qualifies a worker", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "next-build")
  h.registration.update.mockRejectedValueOnce(new Error("offline"))
  const retire = vi.fn(async () => {}), unregister = registerBusinessSchemaOwner(retire)
  const late = vi.fn(async () => {})
  let unregisterLate = () => {}
  try {
    requestDocumentBuildUpdate("next-build")
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    unregisterLate = registerBusinessSchemaOwner(late)
    expect(retire).not.toHaveBeenCalled()
    expect(late).not.toHaveBeenCalled()
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    retryBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(retire).toHaveBeenCalledExactlyOnceWith(false)
    expect(late).toHaveBeenCalledExactlyOnceWith(false)
    expect(h.registration.update).toHaveBeenCalledTimes(2)
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toHaveLength(1)
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { unregisterLate(); unregister() }
})

it("retires a compatible no-worker fallback before preserving its deep URL", async () => {
  vi.useFakeTimers()
  const order: string[] = []
  const replace = vi.fn(() => { order.push("navigate") })
  const windowEvents = new EventTarget()
  vi.stubGlobal("navigator", {})
  vi.stubGlobal("window", Object.assign(windowEvents, { location: { href: "https://alook.test/c/me/dm-a?msg=target#context", replace } }))
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: vi.fn() })
  const retire = vi.fn(async () => { order.push("retire") }), unregister = registerBusinessSchemaOwner(retire)
  try {
    requestDocumentBuildUpdate("next-build")
    await vi.advanceTimersByTimeAsync(0)
    expect(retire).toHaveBeenCalledExactlyOnceWith(false)
    expect(replace).toHaveBeenCalledExactlyOnceWith(`https://alook.test/c/me/dm-a?msg=target&__alook_schema_update=${BUSINESS_SCHEMA_VERSION}%3Anext-build#context`)
    expect(order).toEqual(["retire", "navigate"])
    windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { unregister() }
})

it("retires a compatible build without schema invalidation and admits its verified current controller", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "next-build")
  const retire = vi.fn(async () => {}), unregister = registerBusinessSchemaOwner(retire)
  try {
    requestDocumentBuildUpdate("next-build")
    requestDocumentBuildUpdate("next-build")
    await vi.advanceTimersByTimeAsync(0)
    expect(retire).toHaveBeenCalledExactlyOnceWith(false)
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "next-build", explicitRetry: false },
    ])
    expect(h.registration.update).toHaveBeenCalledOnce()
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { unregister() }
})

it("keeps a failed build bounded and retries a later distinct target without lexical ordering", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "z-build")
  h.registration.update.mockRejectedValueOnce(new Error("Unavailable"))
  requestDocumentBuildUpdate("z-build")
  await vi.advanceTimersByTimeAsync(0)
  expect(businessSchemaLifecycle.get().phase).toBe("failed")
  requestDocumentBuildUpdate("a-build")
  expect(h.registration.update).toHaveBeenCalledOnce()
  h.setBuild("a-build")
  retryBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
    { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "a-build", explicitRetry: true },
  ])
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("performs schema retirement if protocol requirements escalate during a build-only retirement", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "next-build")
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const retire = vi.fn((invalidate: boolean) => invalidate ? Promise.resolve() : held)
  const unregister = registerBusinessSchemaOwner(retire)
  try {
    requestDocumentBuildUpdate("next-build")
    await vi.advanceTimersByTimeAsync(0)
    expect(retire).toHaveBeenCalledWith(false)
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    h.setVersion(BUSINESS_SCHEMA_VERSION + 1)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(retire.mock.calls).toEqual([[false], [true]])
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toHaveLength(1)
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { release(); unregister() }
})

it("rejects a worker without build authority for a requested same-protocol build", async () => {
  const h = workerFixture()
  requestDocumentBuildUpdate("next-build")
  await vi.advanceTimersByTimeAsync(299_000)
  expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", expectedBuildId: "next-build" })
  await vi.advanceTimersByTimeAsync(1_000)
  expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "failed", expectedBuildId: "next-build" })
  expect(h.messages.some(message => message.type === CURRENT_DOCUMENT_REQUEST)).toBe(false)
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("waits for required retirement past the old three-second cutoff before requesting navigation", async () => {
  const h = workerFixture()
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const retire = vi.fn(() => held), unregister = registerBusinessSchemaOwner(retire)
  try {
    requestBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    expect(h.serviceWorker.getRegistration).toHaveBeenCalledOnce()
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION, explicitRetry: false },
    ])
    expect(retire).toHaveBeenCalledOnce()
    expect(h.ports.length).toBe(4)
    expect(h.ports.every(close => close.mock.calls.length > 0)).toBe(true)
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { release(); unregister() }
})

it("stops on failed retirement and retries it without repeating successful or still-pending owners", async () => {
  const h = workerFixture()
  const complete = vi.fn(async () => {})
  const failed = vi.fn().mockRejectedValueOnce(new Error("IDB transaction failed")).mockResolvedValue(undefined)
  let release!: () => void, failHeld!: (error: Error) => void
  const held = new Promise<void>((resolve, reject) => { release = resolve; failHeld = reject })
  const pending = vi.fn(() => Promise.resolve()).mockImplementationOnce(() => held)
  const unregisters = [complete, failed, pending].map(registerBusinessSchemaOwner)
  try {
    requestBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    unregisters[0]()
    unregisters[2]()
    retryBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    expect(complete).toHaveBeenCalledOnce()
    expect(failed).toHaveBeenCalledTimes(2)
    expect(pending).toHaveBeenCalledOnce()
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    unregisters[1]()
    failHeld(new Error("Detached disk retirement failed"))
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    retryBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(complete).toHaveBeenCalledOnce()
    expect(failed).toHaveBeenCalledTimes(2)
    expect(pending).toHaveBeenCalledTimes(2)
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toHaveLength(1)
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { release(); unregisters.forEach(unregister => unregister()) }
})

it("includes a newly registered owner before the final document request", async () => {
  const h = workerFixture()
  let releaseUpdate!: () => void, releaseOwner!: () => void
  const update = new Promise<void>(resolve => { releaseUpdate = resolve })
  const held = new Promise<void>(resolve => { releaseOwner = resolve })
  h.registration.update.mockImplementation(() => update)
  requestBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(h.registration.update).toHaveBeenCalledOnce()
  const retire = vi.fn(() => held), unregister = registerBusinessSchemaOwner(retire)
  try {
    releaseUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(retire).toHaveBeenCalledOnce()
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    releaseOwner()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toHaveLength(1)
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { releaseUpdate(); releaseOwner(); unregister() }
})

it("records a later target without automatic retry and uses that target on explicit Retry", async () => {
  const h = workerFixture()
  h.registration.update.mockRejectedValueOnce(new Error("Update unavailable"))
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
  await vi.advanceTimersByTimeAsync(0)
  expect(businessSchemaLifecycle.get().phase).toBe("failed")
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 2)
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION)
  expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 2 })
  expect(h.registration.update).toHaveBeenCalledOnce()
  h.setVersion(BUSINESS_SCHEMA_VERSION + 2)
  retryBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
    { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION + 2, explicitRetry: true },
  ])
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("uses the newer worker's actual protocol rather than waiting for an obsolete exact target", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION + 2)
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
  await vi.advanceTimersByTimeAsync(0)
  expect(businessSchemaLifecycle.get().expectedVersion).toBe(BUSINESS_SCHEMA_VERSION + 2)
  expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
    { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION + 2, explicitRetry: false },
  ])
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it.each(["available", "registration-fails"] as const)("creates a missing registration and preserves explicit recovery: %s", async mode => {
  const h = workerFixture()
  h.serviceWorker.getRegistration.mockResolvedValue(undefined)
  if (mode === "registration-fails") h.serviceWorker.register.mockRejectedValueOnce(new Error("Registration unavailable"))
  requestBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(h.serviceWorker.register).toHaveBeenCalledExactlyOnceWith("/sw.js", { scope: "/", updateViaCache: "none" })
  if (mode === "registration-fails") {
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(h.messages).toEqual([])
    retryBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.serviceWorker.register).toHaveBeenCalledTimes(2)
  }
  expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toHaveLength(1)
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("allows explicit no-worker Retry with an existing URL marker while retaining automatic loop protection", async () => {
  vi.useFakeTimers()
  const replace = vi.fn()
  const windowEvents = new EventTarget()
  vi.stubGlobal("navigator", {})
  vi.stubGlobal("window", Object.assign(windowEvents, { location: { href: "https://alook.test/c/me?keep=1&__alook_schema_update=" + BUSINESS_SCHEMA_VERSION + "#marked", replace } }))
  vi.stubGlobal("sessionStorage", { getItem: () => String(BUSINESS_SCHEMA_VERSION), setItem: vi.fn() })
  requestBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(businessSchemaLifecycle.get().phase).toBe("failed")
  expect(replace).not.toHaveBeenCalled()
  retryBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(replace).toHaveBeenCalledExactlyOnceWith("https://alook.test/c/me?keep=1&__alook_schema_update=" + BUSINESS_SCHEMA_VERSION + "#marked")
  windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("requalifies a controller replaced while a late owner's retirement is still pending", async () => {
  const h = workerFixture()
  let releaseUpdate!: () => void, releaseOwner!: () => void
  const update = new Promise<void>(resolve => { releaseUpdate = resolve })
  const held = new Promise<void>(resolve => { releaseOwner = resolve })
  h.registration.update.mockImplementation(() => update)
  requestBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  const unregister = registerBusinessSchemaOwner(() => held)
  try {
    releaseUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.messages.map(message => message.type)).toEqual([WORKER_VERSION_PROBE])
    const nextMessages: Array<{ type: string; schemaVersion?: number }> = []
    h.serviceWorker.controller = { postMessage: (message, ports) => {
      nextMessages.push(message)
      ports[0].postMessage(message.type === WORKER_VERSION_PROBE
        ? { schemaVersion: BUSINESS_SCHEMA_VERSION + 1 } : { navigating: true })
    } }
    h.serviceWorker.dispatchEvent(new Event("controllerchange"))
    releaseOwner()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    expect(nextMessages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION + 1, explicitRetry: false },
    ])
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { releaseUpdate(); releaseOwner(); unregister() }
})

it.each(["updating", "failed"])("retains an unmounted build owner for authoritative schema escalation after %s", async phase => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "next-build")
  if (phase === "failed") {
    const post = h.serviceWorker.controller.postMessage
    vi.spyOn(h.serviceWorker.controller, "postMessage").mockImplementation((message, ports) => {
      if (message.type === CURRENT_DOCUMENT_REQUEST) {
        h.messages.push(message)
        ports[0].postMessage({ navigating: false })
      } else post(message, ports)
    })
    vi.mocked(window.location.replace).mockImplementationOnce(() => {
      throw new Error("Navigation blocked")
    })
  }
  const retire = vi.fn(async () => {}), unregister = registerBusinessSchemaOwner(retire)
  requestDocumentBuildUpdate("next-build")
  await vi.advanceTimersByTimeAsync(0)
  expect(businessSchemaLifecycle.get().phase).toBe(phase)
  unregister()
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
  await vi.advanceTimersByTimeAsync(0)
  expect(retire.mock.calls).toEqual([[false], [true]])
  requestDocumentBuildUpdate("another-build")
  await vi.advanceTimersByTimeAsync(0)
  expect(retire.mock.calls).toEqual([[false], [true]])
})

it.each(["/", "/blog", "/blog/article"])("rejects business lifecycle entry on public %s before state or owners", async path => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "new-main-build")
  window.location.href = `https://alook.test${path}`
  const retired = vi.fn(async () => {}), unregister = registerBusinessSchemaOwner(retired)
  try {
    requestDocumentBuildUpdate("new-main-build")
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    retryBusinessSchemaUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })
    expect(retired).not.toHaveBeenCalled()
    expect(h.registration.update).not.toHaveBeenCalled()
    expect(h.messages).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  } finally { unregister() }
})

it.each(["update", "probe"])("requalifies a public route after the held %s returns and preserves its new owner", async stage => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "new-main-build")
  let release!: () => void, reply: { postMessage(value: unknown): void } | undefined
  if (stage === "update") h.registration.update.mockImplementation(() => new Promise<void>(resolve => { release = resolve }))
  else vi.spyOn(h.serviceWorker.controller, "postMessage").mockImplementation((message, ports) => {
    h.messages.push(message)
    reply = ports[0]
  })
  const oldRetired = vi.fn(async () => {}), unregisterOld = registerBusinessSchemaOwner(oldRetired)
  requestDocumentBuildUpdate("new-main-build")
  await vi.advanceTimersByTimeAsync(0)
  expect(oldRetired).not.toHaveBeenCalled()
  if (stage === "update") expect(release).toBeTypeOf("function")
  else expect(reply).toBeDefined()
  window.location.href = "https://alook.test/blog"
  const publicRetired = vi.fn(async () => {}), unregisterPublic = registerBusinessSchemaOwner(publicRetired)
  try {
    if (stage === "update") release()
    else reply!.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "new-main-build" })
    await vi.advanceTimersByTimeAsync(0)
    expect(oldRetired).not.toHaveBeenCalled()
    expect(publicRetired).not.toHaveBeenCalled()
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  } finally { unregisterPublic(); unregisterOld() }
})

it("falls back directly to location.replace without unregister when navigating=true stalls past the 4.5s watchdog", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION + 1, "next-build")
  const unregister = vi.fn(async () => true)
  Object.assign(h.registration, { unregister })
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
  await vi.advanceTimersByTimeAsync(0)
  expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toHaveLength(1)
  expect(window.location.replace).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(4_500)
  expect(unregister).not.toHaveBeenCalled()
  expect(window.location.replace).toHaveBeenCalledExactlyOnceWith(
    `https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}%3Anext-build`,
  )
  expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", ready: true })
  await vi.advanceTimersByTimeAsync(4_500)
  expect(businessSchemaLifecycle.get()).toEqual({
    phase: "failed",
    expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
    expectedBuildId: "next-build",
  })
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("unregisters and falls back to location.replace when CURRENT_DOCUMENT_REQUEST reply times out", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION + 1, "next-build")
  const unregister = vi.fn(async () => true)
  Object.assign(h.registration, { unregister })
  const originalPost = h.serviceWorker.controller.postMessage
  vi.spyOn(h.serviceWorker.controller, "postMessage").mockImplementation((message, ports) => {
    if (message.type === CURRENT_DOCUMENT_REQUEST) {
      h.messages.push(message)
      return
    }
    originalPost(message, ports)
  })
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(unregister).toHaveBeenCalledOnce()
  expect(window.location.replace).toHaveBeenCalledExactlyOnceWith(
    `https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}%3Anext-build`,
  )
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("preserves owners across a 5m deploy-skew timeout and auto-recovers cleanly when an eligible worker arrives", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
  const retire = vi.fn(async () => {})
  const unregister = registerBusinessSchemaOwner(retire)
  try {
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(299_000)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    expect(retire).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    expect(retire).not.toHaveBeenCalled()

    expect(recoverBusinessSchemaUpdate({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "stale-build" })).toBe(false)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")

    h.setVersion(BUSINESS_SCHEMA_VERSION + 1)
    h.setBuild("build-vnext")
    expect(recoverBusinessSchemaUpdate({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-vnext" })).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get()).toEqual({
      phase: "updating",
      expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
      expectedBuildId: "build-vnext",
      ready: true,
    })
    expect(retire).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-vnext", explicitRetry: false },
    ])
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { unregister() }
})

it("polls registration.update every 5s while visible across a ~3m rollout with zero flicker and sets ready on handoff", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
  const docEvents = new EventTarget()
  const doc = Object.assign(docEvents, { visibilityState: "visible" as DocumentVisibilityState })
  vi.stubGlobal("document", doc)
  const phases: string[] = []
  const subscription = businessSchemaLifecycle.subscribe(() => {
    phases.push(`${businessSchemaLifecycle.get().phase}:${Boolean(businessSchemaLifecycle.get().ready)}`)
  })
  const retire = vi.fn(async () => {})
  const unregister = registerBusinessSchemaOwner(retire)
  try {
    h.registration.update.mockResolvedValueOnce(undefined)
    h.registration.update.mockRejectedValueOnce(new Error("transient 502"))
    h.registration.update.mockResolvedValue(undefined)

    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(h.registration.update).toHaveBeenCalledTimes(1)

    // 5s: transient poll rejection does not flicker to failed
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.registration.update).toHaveBeenCalledTimes(2)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")

    // Advance through 3 minutes (180s total) with continuous 5s polling
    await vi.advanceTimersByTimeAsync(170_000)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    expect(retire).not.toHaveBeenCalled()
    expect(phases.every(entry => !entry.startsWith("failed:"))).toBe(true)

    // Deploy lands on the next 5s poll at 180s
    h.setVersion(BUSINESS_SCHEMA_VERSION + 1)
    h.setBuild("build-landed")
    await vi.advanceTimersByTimeAsync(5_000)
    expect(businessSchemaLifecycle.get()).toEqual({
      phase: "updating",
      expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
      expectedBuildId: "build-landed",
      ready: true,
    })
    expect(retire).toHaveBeenCalledExactlyOnceWith(true)
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-landed", explicitRetry: false },
    ])
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    subscription.unsubscribe()
    unregister()
  }
})

it("pauses updating polling and 5m budget while hidden and deduplicates visibilitychange + focus return rechecks", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
  const docEvents = new EventTarget()
  const doc = Object.assign(docEvents, { visibilityState: "visible" as DocumentVisibilityState })
  vi.stubGlobal("document", doc)

  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
  await vi.advanceTimersByTimeAsync(0)
  expect(h.registration.update).toHaveBeenCalledTimes(1)

  // Spend 100s visible (200s remaining), then hide for 400s (beyond 5m wall clock)
  await vi.advanceTimersByTimeAsync(100_000)
  const callsBeforeHide = h.registration.update.mock.calls.length
  expect(callsBeforeHide).toBe(21)

  doc.visibilityState = "hidden"
  docEvents.dispatchEvent(new Event("visibilitychange"))
  expect(vi.getTimerCount()).toBe(0)

  await vi.advanceTimersByTimeAsync(400_000)
  expect(h.registration.update).toHaveBeenCalledTimes(callsBeforeHide)
  expect(businessSchemaLifecycle.get().phase).toBe("updating")

  // Return to visible + simultaneous focus burst triggers exactly one update() call
  doc.visibilityState = "visible"
  docEvents.dispatchEvent(new Event("visibilitychange"))
  h.windowEvents.dispatchEvent(new Event("focus"))
  await vi.advanceTimersByTimeAsync(0)
  expect(h.registration.update).toHaveBeenCalledTimes(callsBeforeHide + 1)

  // Remaining visible budget is 200s -> still updating at 199s, fails at 200s
  await vi.advanceTimersByTimeAsync(199_000)
  expect(businessSchemaLifecycle.get().phase).toBe("updating")
  await vi.advanceTimersByTimeAsync(1_000)
  expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("silently polls every 15s while visible in failed phase, pauses while hidden, and auto-recovers once /sw.js lands", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
  const docEvents = new EventTarget()
  const doc = Object.assign(docEvents, { visibilityState: "visible" as DocumentVisibilityState })
  vi.stubGlobal("document", doc)
  const retire = vi.fn(async () => {})
  const unregister = registerBusinessSchemaOwner(retire)
  const phases: string[] = []
  const subscription = businessSchemaLifecycle.subscribe(() => {
    phases.push(businessSchemaLifecycle.get().phase)
  })
  try {
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    phases.length = 0
    const callsAtFailure = h.registration.update.mock.calls.length

    // 14s: not yet polled
    await vi.advanceTimersByTimeAsync(14_000)
    expect(h.registration.update).toHaveBeenCalledTimes(callsAtFailure)

    // 15s: silent poll misses with zero flicker out of failed
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.registration.update).toHaveBeenCalledTimes(callsAtFailure + 1)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(phases).toEqual([])

    // Hide tab: silent polling pauses completely
    doc.visibilityState = "hidden"
    docEvents.dispatchEvent(new Event("visibilitychange"))
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.registration.update).toHaveBeenCalledTimes(callsAtFailure + 1)

    // New waiting worker lands while hidden; returning to visible + focus deduplicates and auto-recovers
    const waitingWorker = {
      postMessage: vi.fn((message: { type: string }, ports?: Array<{ postMessage(data: unknown): void }>) => {
        if (message.type === WORKER_VERSION_PROBE) {
          ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-late-land" })
        } else if (message.type === "SKIP_WAITING") {
          h.setVersion(BUSINESS_SCHEMA_VERSION + 1)
          h.setBuild("build-late-land")
          ;(h.registration as { waiting: unknown }).waiting = null
          h.serviceWorker.dispatchEvent(new Event("controllerchange"))
        }
      }),
    }
    ;(h.registration as { waiting: unknown }).waiting = waitingWorker

    doc.visibilityState = "visible"
    docEvents.dispatchEvent(new Event("visibilitychange"))
    h.windowEvents.dispatchEvent(new Event("focus"))
    await vi.advanceTimersByTimeAsync(0)

    expect(retire).toHaveBeenCalledExactlyOnceWith(true)
    expect(businessSchemaLifecycle.get()).toEqual({
      phase: "updating",
      expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
      expectedBuildId: "build-late-land",
      ready: true,
    })
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-late-land", explicitRetry: false },
    ])
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    subscription.unsubscribe()
    unregister()
  }
})

it("does not flicker out of failed on 15s silent poll when the same already-failed build marker is still active, but auto-recovers on a newer build", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION + 1, "broken-build")
  const docEvents = new EventTarget()
  const doc = Object.assign(docEvents, { visibilityState: "visible" as DocumentVisibilityState })
  vi.stubGlobal("document", doc)
  const retire = vi.fn().mockRejectedValueOnce(new Error("IDB failure")).mockResolvedValue(undefined)
  const unregister = registerBusinessSchemaOwner(retire)
  const phases: string[] = []
  const subscription = businessSchemaLifecycle.subscribe(() => {
    phases.push(businessSchemaLifecycle.get().phase)
  })
  try {
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(0)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    phases.length = 0

    // 15s poll sees the same broken-build marker -> stays silently in failed with zero flicker
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get().phase).toBe("failed")
    expect(phases).toEqual([])
    expect(retire).toHaveBeenCalledTimes(1)

    // Newer build lands -> next 15s poll auto-recovers
    h.setBuild("fixed-build")
    await vi.advanceTimersByTimeAsync(15_000)
    expect(businessSchemaLifecycle.get()).toEqual({
      phase: "updating",
      expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
      expectedBuildId: "fixed-build",
      ready: true,
    })
    expect(retire).toHaveBeenCalledTimes(2)
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    subscription.unsubscribe()
    unregister()
  }
})

it("bounds hung owner retirement at 30s so a stalled IDB transaction cannot hang Updating forever", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION + 1, "next-build")
  const retire = vi.fn(() => new Promise<void>(() => {}))
  const unregister = registerBusinessSchemaOwner(retire)
  try {
    requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(businessSchemaLifecycle.get().phase).toBe("updating")
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  } finally { unregister() }
})

it("pauses failed recovery polling on persisted pagehide and auto-recovers on pageshow", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
  const docEvents = new EventTarget()
  const doc = Object.assign(docEvents, { visibilityState: "visible" as DocumentVisibilityState })
  vi.stubGlobal("document", doc)
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(businessSchemaLifecycle.get().phase).toBe("failed")
  const callsAtFailure = h.registration.update.mock.calls.length

  const persistedHide = Object.assign(new Event("pagehide"), { persisted: true })
  h.windowEvents.dispatchEvent(persistedHide)
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(h.registration.update).toHaveBeenCalledTimes(callsAtFailure)

  h.setVersion(BUSINESS_SCHEMA_VERSION + 1)
  h.setBuild("build-after-bfcache")
  h.windowEvents.dispatchEvent(new Event("pageshow"))
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(0)
  expect(businessSchemaLifecycle.get()).toEqual({
    phase: "updating",
    expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
    expectedBuildId: "build-after-bfcache",
    ready: true,
  })
  expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toHaveLength(1)
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("reloadBusinessSchemaUpdate unregisters a stale worker, forces fresh navigation, and fails if replace stalls", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
  const unregister = vi.fn(async () => true)
  Object.assign(h.registration, { unregister })
  window.location.href = `https://alook.test/c/me/dm-1?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}#tail`
  requestBusinessSchemaUpdate(BUSINESS_SCHEMA_VERSION + 1)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(businessSchemaLifecycle.get().phase).toBe("updating")

  reloadBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(unregister).toHaveBeenCalledOnce()
  expect(window.location.replace).toHaveBeenCalledExactlyOnceWith(
    `https://alook.test/c/me/dm-1?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}#tail`,
  )
  expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", ready: true })

  await vi.advanceTimersByTimeAsync(4_500)
  expect(businessSchemaLifecycle.get()).toEqual({ phase: "failed", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("reloadBusinessSchemaUpdate keeps an already-current worker registered when forcing reload", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION + 1, "build-ready")
  const unregister = vi.fn(async () => true)
  Object.assign(h.registration, { unregister })
  businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 }))

  reloadBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(unregister).not.toHaveBeenCalled()
  expect(window.location.replace).toHaveBeenCalledExactlyOnceWith(
    `https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION + 1}`,
  )
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("reloadBusinessSchemaUpdate unregisters a worker with a mismatched buildId on a same-schema update", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
  const unregister = vi.fn(async () => true)
  Object.assign(h.registration, { unregister })
  businessSchemaLifecycle.setState(() => ({
    phase: "updating",
    expectedVersion: BUSINESS_SCHEMA_VERSION,
    expectedBuildId: "next-build",
  }))

  reloadBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(unregister).toHaveBeenCalledOnce()
  expect(window.location.replace).toHaveBeenCalledExactlyOnceWith(
    `https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}%3Anext-build`,
  )
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("reloadBusinessSchemaUpdate unregisters a worker missing buildId when expectedBuildId is set", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, undefined)
  const unregister = vi.fn(async () => true)
  Object.assign(h.registration, { unregister })
  businessSchemaLifecycle.setState(() => ({
    phase: "updating",
    expectedVersion: BUSINESS_SCHEMA_VERSION,
    expectedBuildId: "next-build",
  }))

  reloadBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(unregister).toHaveBeenCalledOnce()
  expect(window.location.replace).toHaveBeenCalledExactlyOnceWith(
    `https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}%3Anext-build`,
  )
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

it("reloadBusinessSchemaUpdate keeps a worker registered when schemaVersion and expectedBuildId both match", async () => {
  const h = workerFixture(BUSINESS_SCHEMA_VERSION, "next-build")
  const unregister = vi.fn(async () => true)
  Object.assign(h.registration, { unregister })
  businessSchemaLifecycle.setState(() => ({
    phase: "updating",
    expectedVersion: BUSINESS_SCHEMA_VERSION,
    expectedBuildId: "next-build",
  }))

  reloadBusinessSchemaUpdate()
  await vi.advanceTimersByTimeAsync(0)
  expect(unregister).not.toHaveBeenCalled()
  expect(window.location.replace).toHaveBeenCalledExactlyOnceWith(
    `https://alook.test/c/me?__alook_schema_update=${BUSINESS_SCHEMA_VERSION}%3Anext-build`,
  )
  h.windowEvents.dispatchEvent(new Event("pagehide"))
  expect(vi.getTimerCount()).toBe(0)
})

describe("chunk load stale-build recovery and SW-aware reload", () => {
  it("classifies chunk/dynamic-import errors and rejects ordinary runtime errors", () => {
    const namedChunk = new Error("something failed")
    namedChunk.name = "ChunkLoadError"
    expect(isChunkLoadError(namedChunk)).toBe(true)
    expect(isChunkLoadError(new Error("ChunkLoadError: Failed to load chunk /_next/static/chunks/1qm0vhunugxtv.js from module 533567"))).toBe(true)
    expect(isChunkLoadError(new Error("Loading chunk 42 failed."))).toBe(true)
    expect(isChunkLoadError(new Error("Loading CSS chunk 12 failed."))).toBe(true)
    expect(isChunkLoadError(new Error("Unable to preload CSS for /_next/static/css/app.css"))).toBe(true)
    expect(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://alook.test/_next/static/chunks/a.js"))).toBe(true)
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true)
    expect(isChunkLoadError(new Error("Module evaluation failed", { cause: new Error("ChunkLoadError: Failed to load chunk x.js") }))).toBe(true)
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'days')"))).toBe(false)
    expect(isChunkLoadError(new RangeError("invalid calendar day key"))).toBe(false)
    expect(isChunkLoadError("ChunkLoadError")).toBe(false)
    expect(isChunkLoadError(null)).toBe(false)
  })

  it("records a waiting same-schema SW on chunk load error without auto-activating or retiring owners", async () => {
    const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    const waitingMessages: string[] = []
    const waitingWorker = {
      postMessage: (message: { type: string }, ports?: Array<{ postMessage(data: unknown): void }>) => {
        waitingMessages.push(message.type)
        if (message.type === WORKER_VERSION_PROBE) {
          ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "next-build" })
        }
      },
    }
    ;(h.registration as { waiting: unknown }).waiting = waitingWorker
    const retire = vi.fn(async () => {})
    const unregister = registerBusinessSchemaOwner(retire)
    try {
      await discoverDocumentUpdate()
      await vi.advanceTimersByTimeAsync(0)
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "next-build" })
      expect(waitingMessages).not.toContain("SKIP_WAITING")
      expect(retire).not.toHaveBeenCalled()
      expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      unregister()
    }
  })

  it("prevents auto-activation when the target build was already attempted, while explicit Reload still forces activation", async () => {
    const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    const stored = new Map<string, string>([
      ["alook:business-schema-update-attempt", businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "next-build")],
    ])
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value) },
      removeItem: (key: string) => { stored.delete(key) },
    })
    const reload = vi.fn()
    Object.assign(window.location, { reload })
    const waitingMessages: string[] = []
    const waitingWorker = {
      postMessage: (message: { type: string }, ports?: Array<{ postMessage(data: unknown): void }>) => {
        waitingMessages.push(message.type)
        if (message.type === WORKER_VERSION_PROBE) {
          ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "next-build" })
        } else if (message.type === "SKIP_WAITING") {
          h.setBuild("next-build")
          ;(h.registration as { waiting: unknown }).waiting = null
          h.serviceWorker.dispatchEvent(new Event("controllerchange"))
        }
      },
    }
    ;(h.registration as { waiting: unknown }).waiting = waitingWorker

    await discoverDocumentUpdate()
    expect(waitingMessages).not.toContain("SKIP_WAITING")
    expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "current", availableBuildId: "next-build" })

    await reloadForLatestDocument()
    await vi.advanceTimersByTimeAsync(0)
    expect(waitingMessages).toContain("SKIP_WAITING")
    expect(h.messages.filter(message => message.type === CURRENT_DOCUMENT_REQUEST)).toEqual([
      { type: CURRENT_DOCUMENT_REQUEST, schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "next-build", explicitRetry: true },
    ])
    expect(reload).not.toHaveBeenCalled()
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  })

  it("falls back to location.reload when canonical /c confirms current build or outside business documents", async () => {
    const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    const reload = vi.fn()
    Object.assign(window.location, { reload, origin: "https://alook.test" })
    vi.stubGlobal("location", window.location)
    vi.stubGlobal("fetch", vi.fn(async () => new Response(`<head><meta name="alook-web-build" content="${WEB_BUILD_ID}"></head>`, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    })))

    await reloadForLatestDocument()
    expect(h.registration.update).toHaveBeenCalledOnce()
    expect(reload).toHaveBeenCalledOnce()

    reload.mockClear()
    window.location.href = "https://alook.test/blog"
    await reloadForLatestDocument()
    expect(reload).toHaveBeenCalledOnce()
  })

  it("watches an installing worker discovered by registration.update and upgrades cross-schema builds on chunk error", async () => {
    const h = workerFixture(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    const installing = Object.assign(new EventTarget(), { state: "installing" })
    const waitingWorker = {
      postMessage: (message: { type: string }, ports?: Array<{ postMessage(data: unknown): void }>) => {
        if (message.type === WORKER_VERSION_PROBE) {
          ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "next-schema-build" })
        } else if (message.type === "SKIP_WAITING") {
          h.setVersion(BUSINESS_SCHEMA_VERSION + 1)
          h.setBuild("next-schema-build")
          ;(h.registration as { waiting: unknown }).waiting = null
          h.serviceWorker.dispatchEvent(new Event("controllerchange"))
        }
      },
    }
    h.registration.update.mockImplementationOnce(async () => {
      ;(h.registration as { installing: unknown }).installing = installing
      setTimeout(() => {
        installing.state = "installed"
        ;(h.registration as { installing: unknown; waiting: unknown }).installing = null
        ;(h.registration as { waiting: unknown }).waiting = waitingWorker
        installing.dispatchEvent(new Event("statechange"))
      }, 50)
    })

    const discovery = discoverDocumentUpdate()
    await vi.advanceTimersByTimeAsync(100)
    await discovery
    expect(businessSchemaLifecycle.get()).toMatchObject({
      phase: "updating",
      expectedVersion: BUSINESS_SCHEMA_VERSION + 1,
    })
    h.windowEvents.dispatchEvent(new Event("pagehide"))
    expect(vi.getTimerCount()).toBe(0)
  })
})
