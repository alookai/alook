import { useState } from "react"
import { setLocale } from "#paraglide/runtime"
import { errors_lazy_load_failed } from "#paraglide/messages/errors_lazy_load_failed"
import { errors_lazy_target_app } from "#paraglide/messages/errors_lazy_target_app"
import { errors_lazy_target_settings } from "#paraglide/messages/errors_lazy_target_settings"
import { errors_lazy_this_view } from "#paraglide/messages/errors_lazy_this_view"
import { home_preview_inbox } from "#paraglide/messages/home_preview_inbox"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { createPreloadableLazy } from "./preloadable-lazy"
import { overlayLoad } from "./overlay-load"
import { ViewRecovery } from "@/lib/view-recovery"
import {
  businessSchemaLifecycle,
  registerAutoReloadBlocker,
  registerAutoReloadCleanlinessProbe,
  registerBusinessSchemaOwner,
} from "./business-schema-lifecycle"
import { businessUpdateMarker } from "./service-worker/business-upgrade"
import { WEB_BUILD_ID } from "./web-build"

describe("createPreloadableLazy", () => {
  it("recovers both mounted consumers when one retries a shared rejected load", async () => {
    const loader = vi.fn(async () => {
      return function RetryPanel({ label }: { label: string }) {
        return <div>{label}</div>
      }
    }).mockRejectedValueOnce(new Error("offline"))
    const lazy = createPreloadableLazy(loader)
    render(<><lazy.Component label="First" /><lazy.Component label="Second" /></>)

    await waitFor(() => expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(2))
    expect(loader).toHaveBeenCalledOnce()
    fireEvent.click(screen.getAllByRole("button", { name: "Try again" })[0]!)
    await waitFor(() => {
      expect(screen.getByText("First")).toBeVisible()
      expect(screen.getByText("Second")).toBeVisible()
    })
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull()
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it("renders synchronously on the first frame after preload resolves", async () => {
    const loader = vi.fn(async () => {
      return function PreloadedPanel({ label }: { label: string }) {
        return <div data-testid="preloaded-panel">{label}</div>
      }
    })
    const lazy = createPreloadableLazy(loader, () => <div data-testid="loading">Loading…</div>)

    await lazy.preload()
    render(<lazy.Component label="Instant" />)

    expect(screen.getByTestId("preloaded-panel").textContent).toBe("Instant")
    expect(screen.queryByTestId("loading")).toBeNull()
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it("renders fallback until cold load resolves, and clears pending promise after rejection", async () => {
    let resolveSecond!: (value: React.ComponentType<{ label: string }>) => void
    const loader = vi.fn<() => Promise<React.ComponentType<{ label: string }>>>()
      .mockRejectedValueOnce(new Error("transient chunk error"))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveSecond = resolve
      }))

    const lazy = createPreloadableLazy(loader, () => <div data-testid="fallback">Opening…</div>)

    await expect(lazy.preload()).rejects.toThrow("transient chunk error")

    render(<lazy.Component label="Recovered" />)
    expect(screen.getByTestId("fallback").textContent).toBe("Opening…")

    await act(async () => {
      resolveSecond(function RecoveredPanel({ label }: { label: string }) {
        return <div data-testid="recovered-panel">{label}</div>
      })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(screen.getByTestId("recovered-panel").textContent).toBe("Recovered")
    })
    expect(loader).toHaveBeenCalledTimes(2)
  })
})

function LoadedPanel({ label }: { label: string }) {
  return <div>{label}</div>
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

describe("foreground loading deadlines", () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it("bounds hydration without removing server content or showing slow status text before the deadline", async () => {
    const server = createPreloadableLazy(async () => LoadedPanel, undefined, { view: ViewRecovery })
    await server.preload()
    const node = document.createElement("div")
    node.innerHTML = renderToString(<server.Component label="Server" />)
    document.body.appendChild(node)
    const original = screen.getByText("Server")
    const gate = Promise.withResolvers<typeof LoadedPanel>()
    const loader = vi.fn(async () => LoadedPanel).mockReturnValueOnce(gate.promise)
    const client = createPreloadableLazy(loader, undefined, { view: ViewRecovery })
    const onSlow = vi.fn()
    let root!: ReturnType<typeof hydrateRoot>
    try {
      await act(async () => { root = hydrateRoot(node, <client.Component label="Server" loadControl={{ onSlow }} />) })
      await advance(3_000)
      expect(onSlow).toHaveBeenCalledOnce()
      expect(screen.queryByRole("status")).toBeNull()
      expect(screen.queryByText("Still loading…")).toBeNull()
      expect(screen.getByText("Server")).toBe(original)
      await advance(12_000)
      expect(screen.getByRole("alert")).toBeVisible()
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      await advance(0)
      expect(screen.getByText("Server")).toBeVisible()
      expect(loader).toHaveBeenCalledTimes(2)
    } finally {
      await act(async () => { gate.resolve(LoadedPanel); root.unmount() })
      node.remove()
    }
  })

  it("starts the clock on open, shares a preload, notifies onSlow, and keeps a later consumer alive past the first deadline", async () => {
    const pending = Promise.withResolvers<typeof LoadedPanel>()
    const loader = vi.fn(() => pending.promise)
    const lazy = createPreloadableLazy(loader)
    const firstSlow = vi.fn()
    const secondSlow = vi.fn()
    void lazy.preload()
    const panels = (first: boolean, second: boolean) => <>
      <lazy.Component label="First" loadControl={{ active: first, onSlow: firstSlow }} />
      <lazy.Component label="Second" loadControl={{ active: second, onSlow: secondSlow }} />
    </>
    const view = render(panels(false, false))
    await advance(20_000)
    expect(view.container).toBeEmptyDOMElement()
    view.rerender(panels(true, false))
    await advance(2_999)
    expect(firstSlow).not.toHaveBeenCalled()
    expect(view.container).toBeEmptyDOMElement()
    await advance(1)
    expect(firstSlow).toHaveBeenCalledOnce()
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.queryByText("Still loading…")).toBeNull()
    await advance(7_000)
    view.rerender(panels(true, true))
    await advance(5_000)
    expect(screen.getAllByRole("alert")).toHaveLength(1)
    expect(secondSlow).toHaveBeenCalledOnce()
    expect(screen.queryByRole("status")).toBeNull()
    await advance(1_000)
    await act(async () => pending.resolve(LoadedPanel))
    expect(screen.getByText("Second")).toBeVisible()
    expect(loader).toHaveBeenCalledOnce()
    expect(screen.queryByRole("alert")).toBeNull()
    view.unmount()
  })

  it.each(["resolve", "reject"] as const)("ignores late %s after a timed-out attempt is replaced", async outcome => {
    const first = Promise.withResolvers<typeof LoadedPanel>()
    const next = Promise.withResolvers<typeof LoadedPanel>()
    const loader = vi.fn(() => next.promise).mockReturnValueOnce(first.promise)
    const lazy = createPreloadableLazy(loader)
    const failed = vi.fn()
    const view = render(<lazy.Component label="Ready" loadControl={{ onFailure: failed }} />)
    await advance(14_999)
    expect(screen.queryByRole("alert")).toBeNull()
    await advance(1)
    expect(failed).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(loader).toHaveBeenCalledTimes(2)
    await act(async () => {
      if (outcome === "resolve") first.resolve(LoadedPanel)
      else first.reject(new Error("old request"))
    })
    expect(screen.queryByText("Ready")).toBeNull()
    expect(lazy.isLoaded()).toBe(false)
    expect(failed).toHaveBeenCalledOnce()
    await act(async () => next.resolve(LoadedPanel))
    expect(screen.getByText("Ready")).toBeVisible()
    view.unmount()
  })

  it("detaches only the closed consumer, then retries a failed sibling without reopening it", async () => {
    const pending = Promise.withResolvers<typeof LoadedPanel>()
    const lazy = createPreloadableLazy(vi.fn(async () => LoadedPanel).mockReturnValueOnce(pending.promise))
    const failed = vi.fn()
    function Host() {
      const [open, setOpen] = useState(true)
      return <>
        <button type="button" onClick={() => setOpen(false)}>Close host</button>
        <lazy.Component label="Closed" loadControl={{ active: open, dismiss: () => setOpen(false), onFailure: failed }} />
        <lazy.Component label="Sibling" />
      </>
    }
    const view = render(<Host />)
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Close host" }))
    await act(async () => pending.reject(new Error("offline")))
    expect(screen.getAllByRole("alert")).toHaveLength(1)
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await advance(15_000)
    expect(screen.getByText("Sibling")).toBeVisible()
    expect(screen.queryByText("Closed")).toBeNull()
    expect(failed).not.toHaveBeenCalled()
    view.unmount()
  })

  it("does not cache a late completion or deliver a stale error after close and reopen", async () => {
    const old = Promise.withResolvers<typeof LoadedPanel>()
    const current = Promise.withResolvers<typeof LoadedPanel>()
    const loader = vi.fn(() => current.promise).mockReturnValueOnce(old.promise)
    const lazy = createPreloadableLazy(loader)
    const failed = vi.fn()
    const panel = (active: boolean) => <lazy.Component label="Content" loadControl={{ active, onFailure: failed }} />
    const view = render(panel(true))
    view.rerender(panel(false))
    await advance(16_000)
    expect(failed).not.toHaveBeenCalled()
    view.rerender(panel(true))
    await act(async () => old.resolve(LoadedPanel))
    expect(screen.queryByText("Content")).toBeNull()
    expect(loader).toHaveBeenCalledTimes(2)
    view.rerender(panel(false))
    await act(async () => current.reject(new Error("closed")))
    expect(failed).not.toHaveBeenCalled()
    expect(view.container).toBeEmptyDOMElement()
    view.unmount()
  })

  it("renders nothing during loading and slow phases for direct dismiss callers without fallback, while keeping failure and render-error recovery", async () => {
    let crashRender = true
    const first = Promise.withResolvers<typeof LoadedPanel>()
    const loader = vi.fn(async () => function FlakyPanel({ label }: { label: string }) {
      if (crashRender) throw new Error("render boom")
      return <div>{label}</div>
    }).mockReturnValueOnce(first.promise)
    const lazy = createPreloadableLazy(loader, undefined, { stage: "popover", displayLabel: () => "popover" })
    const dismiss = vi.fn()
    const onSlow = vi.fn()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    const view = render(<lazy.Component label="Ready" loadControl={{ dismiss, onSlow }} />)
    try {
      expect(view.container).toBeEmptyDOMElement()
      expect(screen.queryByText("Loading…")).toBeNull()
      expect(screen.queryByText("Still loading…")).toBeNull()
      expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

      await advance(3_000)
      expect(onSlow).toHaveBeenCalledOnce()
      expect(view.container).toBeEmptyDOMElement()
      expect(screen.queryByText("Still loading…")).toBeNull()
      expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

      await act(async () => first.reject(new Error("chunk failed")))
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load popover.")
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
      expect(dismiss).toHaveBeenCalledTimes(1)

      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      await advance(0)
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t display this content.")
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
      expect(dismiss).toHaveBeenCalledTimes(2)

      crashRender = false
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      expect(screen.getByText("Ready")).toBeVisible()
    } finally {
      consoleError.mockRestore()
      view.unmount()
    }
  })

  it("keeps fallback clean during loading and slow phases without stamping Still loading or Dismiss over it", async () => {
    const pending = Promise.withResolvers<typeof LoadedPanel>()
    const lazy = createPreloadableLazy(vi.fn(() => pending.promise), () => <div data-testid="skeleton">Skeleton</div>)
    const dismiss = vi.fn()
    const onSlow = vi.fn()
    const view = render(<lazy.Component label="WithFallback" loadControl={{ dismiss, onSlow }} />)

    expect(screen.getByTestId("skeleton")).toBeVisible()
    expect(screen.queryByText("Loading…")).toBeNull()
    expect(screen.queryByText("Still loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

    await advance(3_000)
    expect(onSlow).toHaveBeenCalledOnce()
    expect(screen.getByTestId("skeleton")).toBeVisible()
    expect(screen.queryByText("Still loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

    await act(async () => pending.reject(new Error("chunk failed")))
    expect(screen.queryByTestId("skeleton")).toBeNull()
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load this view.")
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(dismiss).toHaveBeenCalledOnce()
    view.unmount()
  })

  it("overlayLoad suppresses the loading dialog during loading and slow phases, while keeping failure recovery", async () => {
    const pending = Promise.withResolvers<typeof LoadedPanel>()
    const loader = vi.fn(() => pending.promise)
    const lazy = createPreloadableLazy(loader)
    const dismiss = vi.fn()
    const view = render(<lazy.Component label="Overlay" loadControl={overlayLoad(dismiss)} />)

    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.queryByText("Loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

    await advance(3_000)
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()
    expect(screen.queryByText("Still loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

    await act(async () => pending.reject(new Error("chunk failed")))
    expect(screen.getByRole("dialog", { name: "Couldn't load" })).toBeVisible()
    expect(screen.queryByText("Opening")).toBeNull()
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load")
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(dismiss).toHaveBeenCalledOnce()
    view.unmount()
  })
})

describe("stale-chunk same-schema rollout recovery (black-box)", () => {
  function setupBusinessWindow(initialVersion: { schemaVersion: number; buildId: string } | "offline") {
    const replace = vi.fn()
    const reload = vi.fn()
    const unregister = vi.fn(async () => true)
    const register = vi.fn(async () => ({ unregister }))
    const baseWindow = window
    vi.stubGlobal("window", new Proxy(baseWindow, {
      get(target, key) {
        if (key === "location") return { href: "https://alook.test/c/me", origin: "https://alook.test", replace, reload }
        return Reflect.get(target, key, target)
      },
    }))
    vi.stubGlobal("navigator", { onLine: true, serviceWorker: { getRegistration: vi.fn(async () => ({ unregister })), register } })
    let version = initialVersion
    const fetchMock = vi.fn(async () => {
      if (version === "offline") throw new TypeError("offline")
      return new Response(JSON.stringify(version), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      })
    })
    vi.stubGlobal("fetch", fetchMock)
    sessionStorage.clear()
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    return { replace, reload, unregister, fetchMock, setVersion: (next: typeof version) => { version = next } }
  }

  afterEach(() => {
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    sessionStorage.clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("auto-reloads a clean visible window with retireOwners(false) when a lazy chunk hits 404 ChunkLoadError on a newer same-schema build", async () => {
    const env = setupBusinessWindow({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next-clean" })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    try {
      const lazy = createPreloadableLazy(
        () => Promise.reject(Object.assign(new Error("Loading chunk 42 failed"), { name: "ChunkLoadError" })),
        () => <div data-testid="inbox-skeleton">Skeleton</div>,
        { stage: "Inbox", displayLabel: home_preview_inbox },
      )
      const view = render(<lazy.Component loadControl={{ dismiss: vi.fn() }} />)
      await waitFor(() => expect(env.replace).toHaveBeenCalledOnce())
      expect(new URL(env.replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:build-next-clean`)
      expect(retired).not.toHaveBeenCalled()
      window.dispatchEvent(new Event("pagehide"))
      expect(retired).toHaveBeenCalledExactlyOnceWith(false)
      view.unmount()
    } finally {
      removeProbe()
      unregisterOwner()
    }
  })

  it("preserves unsaved drafts when auto-reload is blocked and never renders scattered Reload prompts", async () => {
    const env = setupBusinessWindow({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-next-dirty" })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => true)
    try {
      const lazy = createPreloadableLazy(
        () => Promise.reject(Object.assign(new Error("Loading chunk 99 failed"), { name: "ChunkLoadError" })),
        undefined,
        { stage: "settings", displayLabel: errors_lazy_target_settings },
      )
      const dismiss = vi.fn()
      const view = render(<lazy.Component loadControl={{ dismiss }} />)

      const retryButton = await screen.findByRole("button", { name: "Try again" })
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load settings.")
      expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()
      expect(env.replace).not.toHaveBeenCalled()
      expect(retryButton).toBeVisible()
      view.unmount()
    } finally {
      removeBlocker()
      removeProbe()
    }
  })

  it("stops auto-reload looping when loop guard already tripped without scattered Reload prompts", async () => {
    const env = setupBusinessWindow({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-loop-guard" })
    sessionStorage.setItem("alook:business-schema-update-attempt", businessUpdateMarker(BUSINESS_SCHEMA_VERSION, "build-loop-guard"))
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      const lazy = createPreloadableLazy(
        () => Promise.reject(Object.assign(new Error("Failed to fetch dynamically imported module"), { name: "ChunkLoadError" })),
        undefined,
        { stage: "Inbox", displayLabel: home_preview_inbox },
      )
      const view = render(<lazy.Component loadControl={{ dismiss: vi.fn() }} />)
      expect(await screen.findByRole("button", { name: "Try again" })).toBeVisible()
      expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()
      expect(env.replace).not.toHaveBeenCalled()
      view.unmount()
    } finally {
      removeProbe()
    }
  })

  it("never reloads on ordinary network errors when /version.json has the same buildId or is offline, and keeps Try again working", async () => {
    const env = setupBusinessWindow({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      let attempt = 0
      const loader = vi.fn(async () => {
        attempt += 1
        if (attempt <= 2) throw Object.assign(new Error("Loading chunk 7 failed"), { name: "ChunkLoadError" })
        return LoadedPanel
      })
      const lazy = createPreloadableLazy(loader, undefined, { stage: "Inbox", displayLabel: home_preview_inbox })
      const view = render(<lazy.Component label="Inbox Ready" loadControl={{ dismiss: vi.fn() }} />)

      await waitFor(() => expect(env.fetchMock).toHaveBeenCalledTimes(1))
      expect(env.replace).not.toHaveBeenCalled()
      expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()
      expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()

      env.setVersion("offline")
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      await waitFor(() => expect(env.fetchMock).toHaveBeenCalledTimes(2))
      expect(env.replace).not.toHaveBeenCalled()
      expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()

      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      await waitFor(() => expect(screen.getByText("Inbox Ready")).toBeVisible())
      expect(env.replace).not.toHaveBeenCalled()
      view.unmount()
    } finally {
      removeProbe()
    }
  })

  it("escalates cross-schema ChunkLoadError to schema-update flow (retireOwners(true)), not same-schema reload", async () => {
    const env = setupBusinessWindow({ schemaVersion: BUSINESS_SCHEMA_VERSION + 1, buildId: "build-schema-vNext" })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const retired = vi.fn(async () => undefined)
    const unregisterOwner = registerBusinessSchemaOwner(retired)
    try {
      const lazy = createPreloadableLazy(
        () => Promise.reject(Object.assign(new Error("Loading chunk 88 failed"), { name: "ChunkLoadError" })),
        undefined,
        { stage: "Inbox", displayLabel: home_preview_inbox },
      )
      const view = render(<lazy.Component loadControl={{ dismiss: vi.fn() }} />)
      await waitFor(() => expect(env.replace).toHaveBeenCalledOnce())
      expect(businessSchemaLifecycle.get()).toMatchObject({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 })
      expect(retired).toHaveBeenCalledExactlyOnceWith(true)
      view.unmount()
    } finally {
      removeProbe()
      unregisterOwner()
    }
  })

  it("discovers availableBuildId passively on preload() ChunkLoadError without reloading a visible focused window", async () => {
    const env = setupBusinessWindow({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-preloaded-next" })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      const lazy = createPreloadableLazy(
        () => Promise.reject(Object.assign(new Error("Loading chunk 55 failed"), { name: "ChunkLoadError" })),
      )
      await expect(lazy.preload()).rejects.toThrow("Loading chunk 55 failed")
      await waitFor(() => expect(businessSchemaLifecycle.get().availableBuildId).toBe("build-preloaded-next"))
      expect(env.replace).not.toHaveBeenCalled()
    } finally {
      removeProbe()
    }
  })

  it("keeps explicit control.reload working on cold-entry failure without rendering A newer version is available copy", async () => {
    const env = setupBusinessWindow({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-cold-entry-next" })
    const rawReload = vi.fn()
    const lazy = createPreloadableLazy(
      () => Promise.reject(Object.assign(new Error("Loading chunk entry failed"), { name: "ChunkLoadError" })),
      undefined,
      { stage: "the app", displayLabel: errors_lazy_target_app },
    )
    const view = render(<lazy.Component loadControl={{ reload: rawReload }} />)
    expect(await screen.findByRole("button", { name: "Try again" })).toBeVisible()
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load the app.")
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    expect(rawReload).toHaveBeenCalledOnce()
    expect(env.replace).not.toHaveBeenCalled()
    view.unmount()
  })

  it("keeps ViewRecovery centered on Try again without scattered Reload prompts, respects compact mode, resets LazyRenderBoundary across Dismiss/scope, catches sync loader throws, and avoids reopen error flash", async () => {
    const env = setupBusinessWindow({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-view-next" })
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => true)
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      // 1. ViewRecovery compact renders <div> landmark with Try again and zero Reload prompt
      const compactView = createPreloadableLazy(
        () => Promise.reject(Object.assign(new Error("Loading chunk view failed"), { name: "ChunkLoadError" })),
        undefined,
        { view: ViewRecovery, compact: true },
      )
      const view1 = render(<compactView.Component />)
      await waitFor(() => expect(screen.getByText("Couldn't load this view")).toBeVisible())
      expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()
      expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()
      expect(view1.container.querySelector("main")).toBeNull()
      expect(env.replace).not.toHaveBeenCalled()
      view1.unmount()

      // 2. Sync throw from loader() fails locally instead of crashing React tree
      const syncLazy = createPreloadableLazy(
        () => { throw new Error("sync boom") },
        undefined,
        { stage: "widget" },
      )
      const view2 = render(<syncLazy.Component />)
      await waitFor(() => expect(screen.getByRole("alert")).toBeVisible())
      view2.unmount()

      // 3. LazyRenderBoundary resets failed state on Dismiss -> reopen and on scope change
      let shouldThrow = true
      const Flaky = ({ label }: { label: string }) => {
        if (shouldThrow) throw new Error("render crash")
        return <div>Recovered {label}</div>
      }
      const flakyLazy = createPreloadableLazy(async () => Flaky)
      const view3 = render(<flakyLazy.Component loadControl={{ active: true, scope: "s1" }} label="A" />)
      await waitFor(() => expect(screen.getByText("Couldn’t display this content.")).toBeVisible())
      shouldThrow = false
      // Dismiss (active: false) then reopen (active: true) -> must recover without staying latched
      view3.rerender(<flakyLazy.Component loadControl={{ active: false, scope: "s1" }} label="A" />)
      view3.rerender(<flakyLazy.Component loadControl={{ active: true, scope: "s1" }} label="A" />)
      await waitFor(() => expect(screen.getByText("Recovered A")).toBeVisible())
      // Scope change also resets render failure
      shouldThrow = true
      view3.rerender(<flakyLazy.Component loadControl={{ active: true, scope: "s2" }} label="B" />)
      await waitFor(() => expect(screen.getByText("Couldn’t display this content.")).toBeVisible())
      shouldThrow = false
      view3.rerender(<flakyLazy.Component loadControl={{ active: true, scope: "s3" }} label="C" />)
      await waitFor(() => expect(screen.getByText("Recovered C")).toBeVisible())
      view3.unmount()
    } finally {
      consoleErr.mockRestore()
      removeBlocker()
      removeProbe()
    }
  })

  it(
    "evaluates displayLabel dynamically at render time across zh-CN, ja, and ko without leaking English stage names",
    async () => {
    const lazyApp = createPreloadableLazy(
      () => Promise.reject(new Error("offline")),
      undefined,
      { stage: "the app", displayLabel: errors_lazy_target_app },
    )
    const lazyDefault = createPreloadableLazy(() => Promise.reject(new Error("offline")))
    try {
      for (const locale of ["zh-CN", "ja", "ko"] as const) {
        setLocale(locale, { reload: false })
        const appView = render(<lazyApp.Component />)
        const appAlert = await screen.findByRole("alert")
        expect(appAlert.textContent).toBe(errors_lazy_load_failed({ label: errors_lazy_target_app() }))
        expect(appAlert.textContent).not.toContain("the app")
        appView.unmount()

        const defaultView = render(<lazyDefault.Component />)
        const defaultAlert = await screen.findByRole("alert")
        expect(defaultAlert.textContent).toBe(errors_lazy_load_failed({ label: errors_lazy_this_view() }))
        defaultView.unmount()
      }
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
