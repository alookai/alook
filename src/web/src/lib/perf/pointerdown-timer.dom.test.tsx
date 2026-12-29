import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import {
  finishAnalyticsTimer,
  peekAnalyticsTimerToken,
  startAnalyticsTimer,
} from "@/lib/analytics-foundation"
import {
  startChannelSwitchPointerDownTimer,
  startChannelSwitchTimer,
} from "@/lib/community/navigation/channel-switch-telemetry"
import { threadWarmProps } from "@/lib/community/navigation/navigation-metadata"
import { createSuggestionBridge } from "@/lib/community/messages/suggestion-bridge"
import {
  startPageOpenPointerDownTimer,
  startPageOpenTimer,
} from "@/components/community/messages/media/open-artifact-lazy"
import { CommunityNavigationLink } from "@/components/community/shell/community-navigation-link"
import { captureAnalyticsBeaconEvents, stubFakeRafQueue } from "@/test/analytics-test-helpers"
import { fireEvent, render } from "@/test/react-dom-harness"
import {
  isPrimaryUnmodifiedPointerDown,
  startPointerDownAnalyticsTimer,
} from "./pointerdown-timer"

describe("pointerdown-timer", () => {
  let analytics: ReturnType<typeof captureAnalyticsBeaconEvents>
  let raf: ReturnType<typeof stubFakeRafQueue>

  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    })
    analytics = captureAnalyticsBeaconEvents()
    raf = stubFakeRafQueue()
  })

  afterEach(() => {
    analytics.restore()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("filters out non-primary, modified, and default-prevented pointerdown events", () => {
    expect(isPrimaryUnmodifiedPointerDown({
      button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false,
    })).toBe(true)
    expect(isPrimaryUnmodifiedPointerDown({
      button: 1, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false,
    })).toBe(false)
    expect(isPrimaryUnmodifiedPointerDown({
      button: 0, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false,
    })).toBe(false)
    expect(isPrimaryUnmodifiedPointerDown({
      button: 0, metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, defaultPrevented: false,
    })).toBe(false)
    expect(isPrimaryUnmodifiedPointerDown({
      button: 0, metaKey: false, ctrlKey: false, shiftKey: true, altKey: false, defaultPrevented: false,
    })).toBe(false)
    expect(isPrimaryUnmodifiedPointerDown({
      button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: true, defaultPrevented: false,
    })).toBe(false)
    expect(isPrimaryUnmodifiedPointerDown({
      button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: true,
    })).toBe(false)
  })

  it("preserves pointerdown startedAt when claimed by click and survives pointerup fallback timeout", async () => {
    const token = startPointerDownAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "warm",
      matchId: "ch_1",
    })
    expect(token).toBeGreaterThan(0)
    vi.advanceTimersByTime(65)

    // Pointer releases, click claims the pointerdown timer immediately after.
    window.dispatchEvent(new Event("pointerup"))
    const claimed = startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "warm",
      matchId: "ch_1",
      preservePointerDown: true,
    })
    expect(claimed).toBe(token)

    // Fallback cancel timeout fires 80ms after pointerup — MUST NOT cancel the claimed timer.
    vi.advanceTimersByTime(100)
    expect(peekAnalyticsTimerToken("nav", "ch_1")).toBe(token)

    expect(finishAnalyticsTimer("nav", { afterPaint: true, matchId: "ch_1" })).toBe(true)
    raf.flushNext(14)
    raf.flushNext(18)

    const events = await analytics.flushAndRead()
    expect(events.map((e) => [e.name, e.surface, e.target])).toEqual([
      ["channel.switch", "channel", "warm"],
      ["ui.span.render", "channel.switch", "render"],
      ["ui.span.paint_gpu", "channel.switch", "paint_gpu"],
      ["ui.span.ui_paint", "channel.switch", "ui_paint"],
    ])
    // Total duration includes the 65ms pointerdown->click interval + 100ms + 32ms paint.
    expect(Number(events[0]?.durationMs)).toBeGreaterThanOrEqual(197)
    for (const evt of events) expect(parseAnalyticsEvent(evt)).not.toBeNull()
  })

  it("cancels unclaimed pointerdown timer on dragstart, pointercancel, or pointerup without click, and supports keyboard click fallback", async () => {
    // 1. dragstart cancels immediately
    startPointerDownAnalyticsTimer("nav", "channel.switch", { surface: "channel", matchId: "ch_drag" })
    expect(peekAnalyticsTimerToken("nav", "ch_drag")).toBeGreaterThan(0)
    window.dispatchEvent(new Event("dragstart"))
    expect(peekAnalyticsTimerToken("nav", "ch_drag")).toBe(0)

    // 2. pointercancel cancels immediately
    startPointerDownAnalyticsTimer("page.open", "page.open", { surface: "docs", matchId: "pg_cancel" })
    expect(peekAnalyticsTimerToken("page.open", "pg_cancel")).toBeGreaterThan(0)
    window.dispatchEvent(new Event("pointercancel"))
    expect(peekAnalyticsTimerToken("page.open", "pg_cancel")).toBe(0)

    // 3. pointerup without click cancels after fallback window (no leak)
    startPointerDownAnalyticsTimer("nav", "thread.open", { surface: "open", matchId: "th_abandoned" })
    window.dispatchEvent(new Event("pointerup"))
    vi.advanceTimersByTime(100)
    expect(peekAnalyticsTimerToken("nav", "th_abandoned")).toBe(0)

    // 3b. pointerup followed by pointercancel before fallback window clears pending timeout
    startPointerDownAnalyticsTimer("nav", "thread.open", { surface: "open", matchId: "th_up_cancel" })
    window.dispatchEvent(new Event("pointerup"))
    window.dispatchEvent(new Event("pointercancel"))
    expect(peekAnalyticsTimerToken("nav", "th_up_cancel")).toBe(0)
    vi.advanceTimersByTime(100)

    // 4. Keyboard activation (click without prior pointerdown) starts normally
    const kbToken = startAnalyticsTimer("nav", "thread.open", {
      surface: "open",
      matchId: "th_kb",
      preservePointerDown: true,
    })
    expect(kbToken).toBeGreaterThan(0)
    vi.advanceTimersByTime(20)
    expect(finishAnalyticsTimer("nav", { afterPaint: true, matchId: "th_kb" })).toBe(true)
    raf.flushNext(12)
    raf.flushNext(15)
    const events = await analytics.flushAndRead()
    expect(events[0]).toMatchObject({ name: "thread.open", surface: "open", outcome: "ok" })
    expect(Number(events[0]?.durationMs)).toBeGreaterThanOrEqual(47)
  })

  it("wires channel.switch, page.open, threadWarmProps, CommunityNavigationLink pointerdown, and suggestion-bridge autocomplete.open", async () => {
    // 1. startChannelSwitchPointerDownTimer -> startChannelSwitchTimer preserves pointerdown start
    const chToken = startChannelSwitchPointerDownTimer(null, "channel", "ch_pd")
    expect(chToken).toBeGreaterThan(0)
    vi.advanceTimersByTime(35)
    startChannelSwitchTimer(null, "channel", "ch_pd")
    expect(peekAnalyticsTimerToken("nav", "ch_pd")).toBe(chToken)
    expect(finishAnalyticsTimer("nav", { matchId: "ch_pd" })).toBe(true)

    // 2. startPageOpenPointerDownTimer -> startPageOpenTimer preserves pointerdown start
    const pgToken = startPageOpenPointerDownTimer({ id: "pg_pd", type: "docs" })
    expect(pgToken).toBeGreaterThan(0)
    vi.advanceTimersByTime(25)
    startPageOpenTimer({ id: "pg_pd", type: "docs" })
    expect(peekAnalyticsTimerToken("page.open", "pg_pd")).toBe(pgToken)
    expect(finishAnalyticsTimer("page.open", { matchId: "pg_pd" })).toBe(true)

    // 3. threadWarmProps primary pointerdown starts thread.open
    const warm = threadWarmProps(null, "th_warm")
    warm.onPointerDown({ pointerType: "mouse", button: 0 })
    expect(peekAnalyticsTimerToken("nav", "th_warm")).toBeGreaterThan(0)
    expect(finishAnalyticsTimer("nav", { matchId: "th_warm" })).toBe(true)

    // 4. CommunityNavigationLink primary pointerdown starts timers for channel, DM, and server-root links
    const onActivate = vi.fn()
    const view = render(
      <>
        <CommunityNavigationLink href="/c/channels/srv_1/ch_link" onActivate={onActivate}>Ch</CommunityNavigationLink>
        <CommunityNavigationLink href="/c/me/dm_link" onActivate={onActivate}>Dm</CommunityNavigationLink>
        <CommunityNavigationLink href="/c/channels/srv_1" onActivate={onActivate}>Srv</CommunityNavigationLink>
      </>,
    )
    fireEvent.pointerDown(view.getByText("Ch"), { button: 0, pointerType: "mouse" })
    expect(peekAnalyticsTimerToken("nav", "ch_link")).toBeGreaterThan(0)
    expect(finishAnalyticsTimer("nav", { matchId: "ch_link" })).toBe(true)

    fireEvent.pointerDown(view.getByText("Dm"), { button: 0, pointerType: "mouse" })
    expect(peekAnalyticsTimerToken("nav", "dm_link")).toBeGreaterThan(0)
    expect(finishAnalyticsTimer("nav", { matchId: "dm_link" })).toBe(true)

    fireEvent.pointerDown(view.getByText("Srv"), { button: 0, pointerType: "mouse" })
    expect(peekAnalyticsTimerToken("nav")).toBeGreaterThan(0)
    expect(finishAnalyticsTimer("nav")).toBe(true)
    view.unmount()

    // 5. createSuggestionBridge starts autocomplete.open on onStart and cancels on onExit/Escape
    const fakeEditor = { view: { composing: false } } as never
    const popupRef = {
      current: {
        items: [] as string[],
        selectedIndex: 0,
        command: null as ((v: string) => void) | null,
        getRect: null,
      },
    }
    const bridge = createSuggestionBridge({
      editorRef: { current: fakeEditor },
      eligible: () => true,
      popupRef,
      setPopup: (next) => {
        popupRef.current = typeof next === "function" ? next(popupRef.current) : next
      },
      emptyState: { items: [], selectedIndex: 0, command: null, getRect: null },
      mapSelectedItem: (item: string) => item,
      invokeCommand: () => {},
      analyticsSurface: "mention",
    })()
    bridge.onStart({ editor: fakeEditor, items: ["alice"], query: "a", command: () => {} })
    expect(peekAnalyticsTimerToken("autocomplete.open")).toBeGreaterThan(0)
    expect(finishAnalyticsTimer("autocomplete.open")).toBe(true)
    bridge.onStart({ editor: fakeEditor, items: ["alice"], query: "a", command: () => {} })
    expect(peekAnalyticsTimerToken("autocomplete.open")).toBeGreaterThan(0)
    bridge.onExit({ editor: fakeEditor })
    expect(peekAnalyticsTimerToken("autocomplete.open")).toBe(0)

    const events = await analytics.flushAndRead()
    expect(events.map((e) => e.name)).toEqual([
      "channel.switch",
      "page.open",
      "thread.open",
      "channel.switch",
      "channel.switch",
      "channel.switch",
      "autocomplete.open",
    ])
    for (const evt of events) expect(parseAnalyticsEvent(evt)).not.toBeNull()
  })
})
