import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { act, render } from "@/test/react-dom-harness"
import {
  businessSchemaLifecycle,
  resetBusinessSchemaLifecycleForTests,
} from "@/lib/business-schema-lifecycle"
import { resetClientErrorTelemetryForTests } from "@alook/shared/client-errors"
import {
  COMMUNITY_BOOT_STALL_MS,
  resetCommunityBootStallForTests,
  useCommunityBootStageSignal,
  useCommunityBootStallMonitor,
} from "./use-community-boot-stall"

const ORIG_WINDOW = window

function stubAlookHost(href = "https://alook.ai/c") {
  const url = new URL(href)
  vi.stubGlobal("window", new Proxy(ORIG_WINDOW, {
    get(target, key) {
      if (key === "location") return url
      const value = Reflect.get(target, key, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  }))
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

function BootHarness({
  stage = "profile_bootstrap",
  hasError = false,
  ready = false,
  suppressed = false,
}: {
  stage?: string
  hasError?: boolean
  ready?: boolean
  suppressed?: boolean
}) {
  useCommunityBootStallMonitor("hydration", suppressed)
  useCommunityBootStageSignal(stage, hasError, ready)
  return null
}

describe("useCommunityBootStallMonitor (>10s foreground-visible boot_stall)", () => {
  let sendBeaconMock: ReturnType<typeof vi.fn>
  let visibility: DocumentVisibilityState
  let online: boolean
  let originalVisDesc: PropertyDescriptor | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    resetClientErrorTelemetryForTests()
    resetBusinessSchemaLifecycleForTests()
    resetCommunityBootStallForTests()
    sendBeaconMock = vi.fn(() => true)
    visibility = "visible"
    online = true
    originalVisDesc = Object.getOwnPropertyDescriptor(document, "visibilityState")
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    })
    stubAlookHost("https://alook.ai/c")
    vi.stubGlobal("navigator", {
      get onLine() { return online },
      userAgent: "Mozilla/5.0",
      sendBeacon: sendBeaconMock,
      serviceWorker: { controller: { state: "activated" } },
    })
  })

  afterEach(() => {
    resetCommunityBootStallForTests()
    resetBusinessSchemaLifecycleForTests()
    resetClientErrorTelemetryForTests()
    if (originalVisDesc) Object.defineProperty(document, "visibilityState", originalVisDesc)
    else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("fires once after 10s continuous foreground visibility with stallStage, swState, and breadcrumbs", async () => {
    const view = render(<BootHarness stage="profile_bootstrap" />)
    await act(async () => { await vi.advanceTimersByTimeAsync(COMMUNITY_BOOT_STALL_MS - 1) })
    expect(sendBeaconMock).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)

    // Never fires a second time during the same boot
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)

    const [event] = await decodeBeacons(sendBeaconMock)
    expect(event).toMatchObject({
      platform: "web",
      kind: "boot_stall",
      surface: "/c",
      boundary: "community_boot_stall",
      code: "boot_stall",
      stack: [],
      state: {
        stallStage: "profile_bootstrap",
        swState: "activated",
        visibilityState: "visible",
        online: true,
        elapsedMs: COMMUNITY_BOOT_STALL_MS,
      },
    })
    expect(event?.breadcrumbs).toEqual(expect.arrayContaining([
      "boot:hydration",
      "boot:profile_bootstrap",
      "boot:stall:profile_bootstrap",
    ]))
    view.unmount()
  })

  it("clears timer on fast shell ready and on /sign-in redirect (unmount or ready signal)", async () => {
    const view1 = render(<BootHarness stage="session_check" />)
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    view1.rerender(<BootHarness stage="profile_bootstrap" ready />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(sendBeaconMock).not.toHaveBeenCalled()
    view1.unmount()

    // Unmount (e.g. /sign-in redirect) clears timer cleanly
    const view2 = render(<BootHarness stage="session_check" />)
    await act(async () => { await vi.advanceTimersByTimeAsync(7_000) })
    view2.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(sendBeaconMock).not.toHaveBeenCalled()
  })

  it("pauses and resets when tab goes hidden and requires a fresh continuous 10s foreground window", async () => {
    const view = render(<BootHarness stage="entry_chunk" />)
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
    visibility = "hidden"
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
      await vi.advanceTimersByTimeAsync(25_000)
    })
    expect(sendBeaconMock).not.toHaveBeenCalled()

    visibility = "visible"
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"))
      await vi.advanceTimersByTimeAsync(9_999)
    })
    expect(sendBeaconMock).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    const [event] = await decodeBeacons(sendBeaconMock)
    expect((event?.state as { stallStage?: string })?.stallStage).toBe("entry_chunk")
    view.unmount()
  })

  it("suppresses while offline, in an error state, or during an updating/failed schema overlay", async () => {
    // 1. Offline suppresses
    online = false
    const view = render(<BootHarness stage="session_check" />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(sendBeaconMock).not.toHaveBeenCalled()

    // 2. Back online, but error state suppresses
    online = true
    view.rerender(<BootHarness stage="session_check" hasError />)
    await act(async () => {
      window.dispatchEvent(new Event("online"))
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(sendBeaconMock).not.toHaveBeenCalled()

    // 3. Error clears, but updating overlay suppresses
    act(() => {
      businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion: BUSINESS_SCHEMA_VERSION + 1 }))
    })
    view.rerender(<BootHarness stage="profile_bootstrap" hasError={false} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(sendBeaconMock).not.toHaveBeenCalled()

    // 4. Overlay clears back to current -> requires fresh 10s continuous foreground before firing
    act(() => {
      businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(9_999) })
    expect(sendBeaconMock).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(sendBeaconMock).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("suppresses boot_stall in /brand-visual and Storybook preview mode", async () => {
    stubAlookHost("https://alook.ai/brand-visual/community")
    const brandView = render(<BootHarness stage="profile_bootstrap" />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(sendBeaconMock).not.toHaveBeenCalled()
    brandView.unmount()

    resetCommunityBootStallForTests()
    stubAlookHost("https://alook.ai/c")
    const surface = document.createElement("div")
    surface.setAttribute("data-storybook-product-surface", "true")
    document.body.appendChild(surface)
    try {
      const sbView = render(<BootHarness stage="profile_bootstrap" />)
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(sendBeaconMock).not.toHaveBeenCalled()
      sbView.unmount()
    } finally {
      surface.remove()
    }
  })

  it("suppresses boot_stall when a lazy-load failure or error boundary surface is active", async () => {
    const lazyFail = document.createElement("div")
    lazyFail.setAttribute("data-slot", "lazy-feedback-error")
    document.body.appendChild(lazyFail)
    try {
      const view1 = render(<BootHarness stage="entry_chunk" />)
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(sendBeaconMock).not.toHaveBeenCalled()
      view1.unmount()
    } finally {
      lazyFail.remove()
    }

    resetCommunityBootStallForTests()
    const chunkFail = document.createElement("div")
    chunkFail.setAttribute("data-slot", "community-chunk-load-error")
    document.body.appendChild(chunkFail)
    try {
      const view2 = render(<BootHarness stage="entry_chunk" />)
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(sendBeaconMock).not.toHaveBeenCalled()
      view2.unmount()
    } finally {
      chunkFail.remove()
    }

    resetCommunityBootStallForTests()
    const desktopBoot = document.createElement("div")
    desktopBoot.setAttribute("data-testid", "desktop-runtime-boot")
    document.body.appendChild(desktopBoot)
    try {
      const view3 = render(<BootHarness stage="profile_bootstrap" />)
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
      expect(sendBeaconMock).not.toHaveBeenCalled()
      view3.unmount()
    } finally {
      desktopBoot.remove()
    }
  })
})
