import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import {
  finishAnalyticsTimer,
  isPrimaryUnmodifiedPointerDown,
  peekAnalyticsTimerToken,
  startAnalyticsTimer,
  startPointerDownAnalyticsTimer,
} from "@/lib/analytics-foundation"
import {
  startChannelSwitchPointerDownTimer,
  startChannelSwitchTimer,
  startThreadOpenTimer,
} from "@/lib/community/navigation/channel-switch-telemetry"
import { threadWarmProps } from "@/lib/community/navigation/navigation-metadata"
import { createSuggestionBridge } from "@/lib/community/messages/suggestion-bridge"
import {
  startPageOpenPointerDownTimer,
  startPageOpenTimer,
} from "@/components/community/messages/media/open-artifact-lazy"
import { CommunityNavigationLink } from "@/components/community/shell/community-navigation-link"
import { useQueryClient } from "@tanstack/react-query"
import { useConversationTimeline } from "@/hooks/community/use-conversation-timeline"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import { useCommunityRuntime, type CommunityRuntime } from "@/stores/community/runtime"
import { useMessageOverlayIds } from "@/stores/community/message-stream"
import { renderCommunity } from "@/test/community-owner-harness"
import { messageResourceFixture } from "@/test/community-resource-fixtures"
import { InboxInlineReply } from "@/components/community/shell/inbox/inbox-inline-reply"
import { captureAnalyticsBeaconEvents, stubFakeRafQueue } from "@/test/analytics-test-helpers"
import { act, fireEvent, render } from "@/test/react-dom-harness"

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

    // Pointer releases, click claims after a 150ms slow main-thread stall (within 400ms fallback window).
    window.dispatchEvent(new Event("pointerup"))
    vi.advanceTimersByTime(150)
    const claimed = startAnalyticsTimer("nav", "channel.switch", {
      surface: "channel",
      target: "warm",
      matchId: "ch_1",
      preservePointerDown: true,
    })
    expect(claimed).toBe(token)

    // Fallback cancel timeout fires 400ms after pointerup — MUST NOT cancel the claimed timer.
    vi.advanceTimersByTime(300)
    expect(peekAnalyticsTimerToken("nav", "ch_1")).toBe(token)

    expect(finishAnalyticsTimer("nav", { afterPaint: true, matchId: "ch_1" })).toBe(true)
    raf.flushNext(14)
    raf.flushNext(18)

    const events = await analytics.flushAndRead()
    expect(events.map((e) => [e.name, e.surface, e.target])).toEqual([
      ["channel.switch", "channel", "warm"],
      ["ui.span.render", "channel.switch", "render"],
      ["ui.span.paint_gpu", "channel.switch", "paint_gpu"],
    ])
    // Total duration includes 65ms pointerdown->up + 150ms stall + 300ms + 32ms paint.
    expect(Number(events[0]?.durationMs)).toBeGreaterThanOrEqual(547)
    for (const evt of events) expect(parseAnalyticsEvent(evt)).not.toBeNull()
  })

  it("cancels unclaimed pointerdown on drag/cancel/blur/hide/timeout and supports keyboard fallback", async () => {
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

    // 2b. window blur & visibilitychange(hidden) cancel immediately
    startPointerDownAnalyticsTimer("nav", "channel.switch", { surface: "channel", matchId: "ch_blur" })
    window.dispatchEvent(new Event("blur"))
    expect(peekAnalyticsTimerToken("nav", "ch_blur")).toBe(0)

    startPointerDownAnalyticsTimer("nav", "channel.switch", { surface: "channel", matchId: "ch_hide" })
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(peekAnalyticsTimerToken("nav", "ch_hide")).toBe(0)
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" })

    // 3. pointerup without click cancels after 400ms fallback window (no leak)
    startPointerDownAnalyticsTimer("nav", "thread.open", { surface: "open", matchId: "th_abandoned" })
    window.dispatchEvent(new Event("pointerup"))
    vi.advanceTimersByTime(420)
    expect(peekAnalyticsTimerToken("nav", "th_abandoned")).toBe(0)

    // 3b. pointerup followed by pointercancel before fallback window clears pending timeout
    startPointerDownAnalyticsTimer("nav", "thread.open", { surface: "open", matchId: "th_up_cancel" })
    window.dispatchEvent(new Event("pointerup"))
    window.dispatchEvent(new Event("pointercancel"))
    expect(peekAnalyticsTimerToken("nav", "th_up_cancel")).toBe(0)
    vi.advanceTimersByTime(420)

    // 3b2. reset cancels any armed pointerup fallback timeout cleanly (no post-teardown throws)
    startPointerDownAnalyticsTimer("nav", "thread.open", { surface: "open", matchId: "th_reset" })
    window.dispatchEvent(new Event("pointerup"))
    analytics.restore()
    analytics = captureAnalyticsBeaconEvents()
    expect(() => vi.advanceTimersByTime(420)).not.toThrow()

    // 3c. inbox.jump preserves & re-labels a matching CommunityNavigationLink pointerdown timer
    const linkToken = startChannelSwitchPointerDownTimer(null, "channel", "ch_inbox_jump")
    vi.advanceTimersByTime(40)
    const jumpToken = startAnalyticsTimer("nav", "inbox.jump", {
      surface: "inbox",
      matchId: "ch_inbox_jump",
      preservePointerDown: true,
    })
    expect(jumpToken).toBe(linkToken)
    expect(finishAnalyticsTimer("nav", { matchId: "ch_inbox_jump" })).toBe(true)

    // 3d. startThreadOpenTimer shared helper covers pointerDown + preserve: "create"
    const thPd = startThreadOpenTimer("th_shared", { pointerDown: true })
    expect(startThreadOpenTimer("th_shared", { preserve: "create" })).toBe(thPd)
    expect(finishAnalyticsTimer("nav", { matchId: "th_shared" })).toBe(true)

    // 4. Keyboard activation (click without prior pointerdown) starts normally
    const kbToken = startThreadOpenTimer("th_kb")
    expect(kbToken).toBeGreaterThan(0)
    vi.advanceTimersByTime(20)
    expect(finishAnalyticsTimer("nav", { afterPaint: true, matchId: "th_kb" })).toBe(true)
    raf.flushNext(12)
    raf.flushNext(15)
    const events = await analytics.flushAndRead()
    expect(events.map((e) => [e.name, e.surface])).toEqual([
      ["inbox.jump", "inbox"],
      ["thread.open", "open"],
      ["thread.open", "open"],
      ["ui.span.render", "thread.open"],
      ["ui.span.paint_gpu", "thread.open"],
    ])
    expect(Number(events[0]?.durationMs)).toBeGreaterThanOrEqual(40)
    expect(Number(events[2]?.durationMs)).toBeGreaterThanOrEqual(47)
  })

  it("wires channel.switch, page.open, threadWarmProps, navigation link, and suggestion-bridge", async () => {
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

  it("measures InboxInlineReply (Todo inline reply) post-commit render + paint_gpu spans", async () => {
    const onSend = vi.fn(async () => undefined)
    const view = render(
      <InboxInlineReply
        draftKey="todo:m_1"
        placeholder="Reply"
        inputLabel="Reply to todo"
        inputTestId="todo-input"
        sendTestId="todo-send"
        onSend={onSend}
      />,
    )
    const input = view.getByTestId("todo-input")
    fireEvent.change(input, { target: { value: "Looks great" } })
    act(() => {
      fireEvent.keyDown(input, { key: "Enter" })
    })
    expect(onSend).toHaveBeenCalledTimes(1)
    raf.flushNext(12)
    raf.flushNext(17)
    const events = await analytics.flushAndRead()
    expect(events.map((e) => [e.name, e.surface, e.target])).toEqual([
      ["inbox.reply_optimistic", "inbox", "todo"],
      ["ui.span.render", "inbox.reply_optimistic", "render"],
      ["ui.span.paint_gpu", "inbox.reply_optimistic", "paint_gpu"],
    ])
    expect(events[0]?.value).toBe(17)
    for (const evt of events) expect(parseAnalyticsEvent(evt)).not.toBeNull()
    view.unmount()
  })

  it("finishes non-composer acceptMessageIntent post-commit with non-zero render + paint_gpu spans", async () => {
    let runtime!: CommunityRuntime
    const scope = { kind: "dm" as const, id: "dm_opt_1" }
    const emptyBase: never[] = []
    const emptyResources = new Map()
    let renderCostMs = 0

    function TimelineProbe() {
      const client = useQueryClient()
      const currentRuntime = useCommunityRuntime()
      runtime = currentRuntime
      const overlay = useMessageOverlayIds(scope)
      const messages = useConversationTimeline({
        client,
        channelId: scope.id,
        scope,
        tag: null,
        canRead: true,
        revoked: false,
        denied: false,
        canonicalBase: emptyBase,
        presentationResources: emptyResources,
        overlay,
      })
      if (renderCostMs > 0) {
        vi.advanceTimersByTime(renderCostMs)
        renderCostMs = 0
      }
      return <div data-testid="msg-count">{messages.length}</div>
    }

    const view = renderCommunity(<TimelineProbe />)
    try {
      expect(view.getByTestId("msg-count")).toHaveTextContent("0")
      renderCostMs = 23
      act(() => {
        const nonce = acceptMessageIntent(runtime, scope, {
          content: "Confirm rollout: Yes",
          author: { id: "u_1", name: "Alice", avatar: "A" },
        })
        expect(nonce).toBeTruthy()
      })
      expect(view.getByTestId("msg-count")).toHaveTextContent("1")
      raf.flushNext(12)
      raf.flushNext(17)
      const events = await analytics.flushAndRead()
      expect(events.map((e) => [e.name, e.surface, e.target, e.durationMs])).toEqual([
        ["message.send_optimistic", "dm", "text", 52],
        ["ui.span.render", "message.send_optimistic", "render", 23],
        ["ui.span.paint_gpu", "message.send_optimistic", "paint_gpu", 29],
      ])
      expect(events[0]?.value).toBe(17)
    } finally {
      view.unmount()
    }
  })

  it("detaches pointerdown listeners on TTL eviction before starting a newer timer", () => {
    const removeSpy = vi.spyOn(window, "removeEventListener")
    startPointerDownAnalyticsTimer("nav", "channel.switch", { surface: "channel", matchId: "ch_ttl" })
    vi.advanceTimersByTime(61_000)
    startAnalyticsTimer("other.key", "page.open", { surface: "doc" })
    expect(removeSpy).toHaveBeenCalledWith("pointercancel", expect.any(Function), true)
    expect(removeSpy).toHaveBeenCalledWith("blur", expect.any(Function))
    expect(peekAnalyticsTimerToken("nav", "ch_ttl")).toBe(0)
  })

  it("scopes message.send_optimistic to target channel so unrelated timelines cannot steal it", async () => {
    let runtime!: CommunityRuntime
    const ch1 = { kind: "channel" as const, id: "ch_bg_1", serverId: "srv_1" }
    const ch2 = { kind: "channel" as const, id: "ch_other_2", serverId: "srv_1" }
    const preExisting = [messageResourceFixture({
      id: "m_old",
      channelId: ch1.id,
      seq: 1,
      content: "old msg",
      authorId: "u_2",
      authorName: "Bob",
      authorAvatar: "B",
    })]
    const resources = new Map([[preExisting[0]!.id, preExisting[0]!]])

    function BackgroundTimeline({ tick }: { tick: number }) {
      const client = useQueryClient()
      const currentRuntime = useCommunityRuntime()
      runtime = currentRuntime
      const overlay = useMessageOverlayIds(ch1)
      const messages = useConversationTimeline({
        client,
        channelId: ch1.id,
        scope: ch1,
        tag: null,
        canRead: true,
        revoked: false,
        denied: false,
        canonicalBase: preExisting,
        presentationResources: resources,
        overlay,
      })
      return <div data-testid="bg-count" data-tick={tick}>{messages.length}</div>
    }

    const view = renderCommunity(<BackgroundTimeline tick={0} />)
    try {
      expect(view.getByTestId("bg-count")).toHaveTextContent("1")
      // Simulate send in ch_other_2 (e.g. TaskDetailSheet or split-view side pane)
      act(() => {
        acceptMessageIntent(runtime, ch2, {
          content: "reply in ch2",
          author: { id: "u_1", name: "Alice", avatar: "A" },
        })
      })
      expect(peekAnalyticsTimerToken("message.send_optimistic", ch2.id)).toBeGreaterThan(0)
      expect(peekAnalyticsTimerToken("message.send_optimistic", ch1.id)).toBe(0)

      // Unrelated re-render of ch_bg_1 with pre-existing tail MUST NOT steal ch_other_2's timer
      view.rerender(<BackgroundTimeline tick={1} />)
      raf.flushNext(16)
      raf.flushNext(16)
      expect(await analytics.flushAndRead()).toEqual([])
      expect(peekAnalyticsTimerToken("message.send_optimistic", ch2.id)).toBeGreaterThan(0)

      // Sending in ch_bg_1 binds matchId=ch_bg_1 and preserves Composer's earlier startedAt
      startAnalyticsTimer("message.send_optimistic", "message.send_optimistic", {
        surface: "channel",
        target: "text",
      })
      vi.advanceTimersByTime(15)
      act(() => {
        acceptMessageIntent(runtime, ch1, {
          content: "in ch1",
          author: { id: "u_1", name: "Alice", avatar: "A" },
        })
      })
      raf.flushNext(10)
      raf.flushNext(14)
      const events = await analytics.flushAndRead()
      expect(events[0]).toMatchObject({
        name: "message.send_optimistic",
        surface: "channel",
        target: "text",
        durationMs: 39,
      })
    } finally {
      view.unmount()
    }
  })
})
