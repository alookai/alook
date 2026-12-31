// @vitest-environment jsdom
import { createElement } from "react"
import { render, waitFor } from "@/test/react-dom-harness"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { WARM_COMMUNITY_ENTRY_ASSETS, WORKER_VERSION_PROBE } from "@/lib/service-worker/business-upgrade"
import { WEB_BUILD_ID } from "@/lib/web-build"
import { useServiceWorkerEntryWarm } from "./use-service-worker-entry-warm"

function Harness() {
  useServiceWorkerEntryWarm()
  return null
}

function createFakeWorker(buildId: string, state: ServiceWorkerState = "installed") {
  const messages: unknown[] = []
  const target = new EventTarget()
  const worker = Object.assign(target, {
    state,
    postMessage: vi.fn((message: { type: string; buildId?: string }, ports?: MessagePort[]) => {
      messages.push(message)
      if (message.type === WORKER_VERSION_PROBE) {
        ports?.[0]?.postMessage({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId })
      }
    }),
  })
  return { worker: worker as unknown as ServiceWorker, messages }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("useServiceWorkerEntryWarm", () => {
  it("suppresses Wave 2 warming when navigator.connection.saveData is true", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const waiting = createFakeWorker("build-next")
    const getRegistration = vi.fn(async () => ({ waiting: waiting.worker, active: null, installing: null }))
    vi.stubGlobal("navigator", {
      connection: { saveData: true },
      serviceWorker: { getRegistration },
    })

    const view = render(createElement(Harness))
    try {
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(getRegistration).not.toHaveBeenCalled()
      expect(waiting.messages).toEqual([])
    } finally {
      view.unmount()
    }
  })

  it("warms waiting and newly installed workers on idle using each worker's probed buildId", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const idleCallbacks: Array<() => void> = []
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
      idleCallbacks.push(cb)
      return idleCallbacks.length
    })
    vi.stubGlobal("cancelIdleCallback", vi.fn())

    const waiting = createFakeWorker("build-waiting", "installed")
    const installing = createFakeWorker("build-installed-later", "installing")
    const registration = Object.assign(new EventTarget(), {
      waiting: waiting.worker,
      active: null as ServiceWorker | null,
      installing: null as ServiceWorker | null,
    })
    const getRegistration = vi.fn(async () => registration)
    vi.stubGlobal("navigator", {
      connection: { saveData: false },
      serviceWorker: { getRegistration },
    })

    const view = render(createElement(Harness))
    try {
      await waitFor(() => expect(idleCallbacks).toHaveLength(1))
      expect(waiting.messages).toEqual([])
      idleCallbacks[0]!()

      await waitFor(() =>
        expect(waiting.messages).toContainEqual({
          type: WARM_COMMUNITY_ENTRY_ASSETS,
          buildId: "build-waiting",
        }),
      )

      registration.installing = installing.worker
      registration.dispatchEvent(new Event("updatefound"))
      expect(idleCallbacks).toHaveLength(1)

      Object.defineProperty(installing.worker, "state", { value: "installed", configurable: true })
      installing.worker.dispatchEvent(new Event("statechange"))
      await waitFor(() => expect(idleCallbacks).toHaveLength(2))
      idleCallbacks[1]!()

      await waitFor(() =>
        expect(installing.messages).toContainEqual({
          type: WARM_COMMUNITY_ENTRY_ASSETS,
          buildId: "build-installed-later",
        }),
      )
    } finally {
      view.unmount()
    }
  })

  it("cancels scheduled idle warming on unmount without posting messages", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const cancelIdleCallback = vi.fn()
    vi.stubGlobal("requestIdleCallback", vi.fn(() => 42))
    vi.stubGlobal("cancelIdleCallback", cancelIdleCallback)

    const waiting = createFakeWorker("build-cancelled", "installed")
    const registration = Object.assign(new EventTarget(), {
      waiting: waiting.worker,
      active: null,
      installing: null,
    })
    vi.stubGlobal("navigator", {
      serviceWorker: { getRegistration: vi.fn(async () => registration) },
    })

    const view = render(createElement(Harness))
    await waitFor(() => expect(window.requestIdleCallback).toHaveBeenCalledTimes(1))
    view.unmount()
    expect(cancelIdleCallback).toHaveBeenCalledWith(42)
    expect(waiting.messages).toEqual([])
  })

  it("still warms the same worker after StrictMode or early unmount before the idle callback fires", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const idleCallbacks = new Map<number, () => void>()
    let nextId = 1
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
      const id = nextId++
      idleCallbacks.set(id, cb)
      return id
    })
    vi.stubGlobal("cancelIdleCallback", (id: number) => {
      idleCallbacks.delete(id)
    })

    const waiting = createFakeWorker("build-strict-mode", "installed")
    const registration = Object.assign(new EventTarget(), {
      waiting: waiting.worker,
      active: null,
      installing: null,
    })
    vi.stubGlobal("navigator", {
      serviceWorker: { getRegistration: vi.fn(async () => registration) },
    })

    const first = render(createElement(Harness))
    await waitFor(() => expect(idleCallbacks.size).toBe(1))
    first.unmount()
    expect(idleCallbacks.size).toBe(0)
    expect(waiting.messages).toEqual([])

    const second = render(createElement(Harness))
    try {
      await waitFor(() => expect(idleCallbacks.size).toBe(1))
      const [cb] = idleCallbacks.values()
      cb!()
      await waitFor(() =>
        expect(waiting.messages).toContainEqual({
          type: WARM_COMMUNITY_ENTRY_ASSETS,
          buildId: "build-strict-mode",
        }),
      )
    } finally {
      second.unmount()
    }
  })

  it("skips warming an obsolete active worker whose buildId mismatches WEB_BUILD_ID and warms a matching active worker normally", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const idleCallbacks: Array<() => void> = []
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
      idleCallbacks.push(cb)
      return idleCallbacks.length
    })
    vi.stubGlobal("cancelIdleCallback", vi.fn())

    // (a) Active SW build mismatch skips warming completely
    const obsoleteActive = createFakeWorker("build-obsolete", "activated")
    const regObsolete = Object.assign(new EventTarget(), {
      waiting: null,
      active: obsoleteActive.worker,
      installing: null,
    })
    vi.stubGlobal("navigator", {
      connection: { saveData: false },
      serviceWorker: { getRegistration: vi.fn(async () => regObsolete) },
    })

    const viewObsolete = render(createElement(Harness))
    try {
      await waitFor(() => expect(idleCallbacks).toHaveLength(1))
      idleCallbacks.shift()!()
      await waitFor(() => expect(obsoleteActive.messages).toContainEqual({ type: WORKER_VERSION_PROBE }))
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(obsoleteActive.messages).not.toContainEqual(
        expect.objectContaining({ type: WARM_COMMUNITY_ENTRY_ASSETS }),
      )
    } finally {
      viewObsolete.unmount()
    }

    // (b) Active SW matching WEB_BUILD_ID warms normally
    const matchingActive = createFakeWorker(WEB_BUILD_ID, "activated")
    const regMatching = Object.assign(new EventTarget(), {
      waiting: null,
      active: matchingActive.worker,
      installing: null,
    })
    vi.stubGlobal("navigator", {
      connection: { saveData: false },
      serviceWorker: { getRegistration: vi.fn(async () => regMatching) },
    })

    const viewMatching = render(createElement(Harness))
    try {
      await waitFor(() => expect(idleCallbacks).toHaveLength(1))
      idleCallbacks.shift()!()
      await waitFor(() =>
        expect(matchingActive.messages).toContainEqual({
          type: WARM_COMMUNITY_ENTRY_ASSETS,
          buildId: WEB_BUILD_ID,
        }),
      )
    } finally {
      viewMatching.unmount()
    }
  })

  it("includes the active non-en locale in WARM_COMMUNITY_ENTRY_ASSETS messages", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const idleCallbacks: Array<() => void> = []
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
      idleCallbacks.push(cb)
      return idleCallbacks.length
    })
    vi.stubGlobal("cancelIdleCallback", vi.fn())

    const globalLocale = globalThis as { __ALOOK_LOCALE__?: string }
    globalLocale.__ALOOK_LOCALE__ = "zh-CN"

    const waiting = createFakeWorker("build-zh-next", "installed")
    const registration = Object.assign(new EventTarget(), {
      waiting: waiting.worker,
      active: null,
      installing: null,
    })
    vi.stubGlobal("navigator", {
      connection: { saveData: false },
      serviceWorker: { getRegistration: vi.fn(async () => registration) },
    })

    const view = render(createElement(Harness))
    try {
      await waitFor(() => expect(idleCallbacks).toHaveLength(1))
      idleCallbacks[0]!()
      await waitFor(() =>
        expect(waiting.messages).toContainEqual({
          type: WARM_COMMUNITY_ENTRY_ASSETS,
          buildId: "build-zh-next",
          locale: "zh-CN",
        }),
      )
    } finally {
      delete globalLocale.__ALOOK_LOCALE__
      view.unmount()
    }
  })
})
