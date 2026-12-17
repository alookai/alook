import { useRef } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { useInboxArrivalMotion } from "@/hooks/community/use-inbox-arrival-motion"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import type { Msg } from "@/lib/community/models/message"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { installMessageScrollFixture, resize, restoreMessageScrollFixture, scrollFixture } from "@/test/message-scroll-fixture"
import { act, render } from "@/test/react-dom-harness"
import { MessageList } from "./message-list"
import { useMessageArrivalMotion } from "./message-update-motion"

const originalAnimate = Object.getOwnPropertyDescriptor(Element.prototype, "animate")
const effects: Array<{ target: Element; frames: Keyframe[]; options?: KeyframeAnimationOptions | number }> = []

beforeEach(() => {
  effects.length = 0
  installMessageScrollFixture()
  scrollFixture.height = 1000
  Object.defineProperty(Element.prototype, "animate", { configurable: true, value: function(this: Element, frames: Keyframe[], options?: KeyframeAnimationOptions | number) {
    effects.push({ target: this, frames, options })
    return { cancel: vi.fn(), finished: Promise.resolve() }
  } })
})

afterEach(() => {
  if (originalAnimate) Object.defineProperty(Element.prototype, "animate", originalAnimate)
  else Reflect.deleteProperty(Element.prototype, "animate")
  restoreMessageScrollFixture()
})

function message(id: string, seq: number | undefined, content: string, owner = "peer"): Msg {
  return { id, seq, content, type: "chat", authorId: owner, createdAt: new Date((seq ?? 4) * 600_000).toISOString() }
}

it("animates arrivals and changed reactions without replaying history or a confirmed send", async () => {
  const owner = await createCommunityQueryOwner("viewer")
  const existing = {
    ...message("existing", 2, "Keep this message."),
    reactions: [{ emoji: "👀", count: 1, me: false, userIds: ["peer"] }],
  }
  const old = message("older", 1, "Older history.")
  const peer = message("new", 3, "New message.")
  const local = { ...message("sending", undefined, "My message.", "viewer"), clientNonce: "outbox-nonce" }
  const entry = {}
  const scene = (messages: Msg[]) => (
    <CommunityTestProvider {...owner}>
      <CommunityPreviewNavigation value={true}>
        <MessageList channel="general" positionEntry={entry} viewerUserId="viewer" messages={messages} onOpenThread={() => {}} />
      </CommunityPreviewNavigation>
    </CommunityTestProvider>
  )
  const matchMedia = window.matchMedia.bind(window)
  const preference = vi.spyOn(window, "matchMedia").mockImplementation(query => {
    const result = matchMedia(query)
    return query === "(prefers-reduced-motion: reduce)" ? { ...result, matches: false } : result
  })
  const view = render(scene([existing]))
  const body = (id: string) => view.container.querySelector(`[data-msg-id="${id}"] [data-community-message-body]`)
  const chips = () => [...view.container.querySelectorAll(`[data-msg-id="${existing.id}"] [data-message-reaction]`)]
  const chip = (emoji: string) => chips().find(element => element.getAttribute("data-message-reaction") === emoji)
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    resize()
    const originalBody = body(existing.id)
    expect(originalBody).toHaveTextContent("Keep this message.")
    const unchanged = chip("👀")
    expect(chips().map(element => element.getAttribute("data-message-reaction"))).toEqual(["👀"])
    expect(effects).toEqual([])

    view.rerender(scene([old, existing]))
    resize()
    expect(body(old.id)).toHaveTextContent("Older history.")
    expect(effects).toEqual([])

    view.rerender(scene([old, existing, peer]))
    resize()
    expect(body(peer.id)).toHaveTextContent("New message.")
    expect(effects.map(effect => effect.target.closest("[data-msg-id]")?.getAttribute("data-msg-id"))).toEqual([peer.id])
    expect(effects[0].frames[0]).toMatchObject({ opacity: 0, transform: "translate3d(0, 10px, 0)" })
    expect(effects[0].options).toMatchObject({ duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "backwards" })
    effects.length = 0

    const newReaction = { emoji: "🎉", count: 1, me: true, userIds: ["viewer"] }
    const reacted = { ...existing, reactions: [...existing.reactions, newReaction] }
    view.rerender(scene([old, reacted, peer]))
    expect(body(existing.id)).toBe(originalBody)
    expect(chip("👀")).toBe(unchanged)
    expect(chip("🎉")).toHaveAttribute("aria-pressed", "true")
    expect(effects.map(effect => effect.target)).toEqual([chip("🎉")])
    effects.length = 0

    const reactionChip = chip("🎉")
    const counted = { ...reacted, reactions: [...existing.reactions, { ...newReaction, count: 2, userIds: ["viewer", "peer"] }] }
    view.rerender(scene([old, counted, peer]))
    expect(chip("🎉")).toBe(reactionChip)
    expect(chip("🎉")).toHaveAccessibleName(/2 reactions/)
    const tickerEffects = effects.filter(effect => effect.target.closest('[data-slot="number-ticker"]'))
    const nonTickerEffects = effects.filter(effect => !effect.target.closest('[data-slot="number-ticker"]'))
    expect(nonTickerEffects.map(effect => effect.target)).toEqual([reactionChip])
    expect(tickerEffects.length).toBeGreaterThan(0)
    expect(tickerEffects.every(effect => reactionChip?.contains(effect.target))).toBe(true)
    effects.length = 0

    view.rerender(scene([old, counted, peer, local]))
    resize()
    const pending = body(local.id)
    expect(pending).toHaveTextContent("My message.")
    expect(effects.map(effect => effect.target.closest("[data-msg-id]")?.getAttribute("data-msg-id"))).toEqual([local.id])
    effects.length = 0

    view.rerender(scene([old, counted, peer, { ...local, id: "confirmed", seq: 4 }]))
    resize()
    expect(body("confirmed")).toBe(pending)
    expect(body(peer.id)).toBeInTheDocument()
    expect(effects).toEqual([])
  } finally {
    view.unmount()
    preference.mockRestore()
    owner.client.clear()
  }
})

it("animates a newly arrived message even when its virtualized row mounts on a subsequent pass", () => {
  const entry = {}
  const item = (id: string, seq: number): FlatItem => ({
    kind: "message",
    key: `msg:id:${id}`,
    m: { ...message(id, seq, `Body ${id}`), grouped: false },
  })
  function DelayedVirtualMountHarness({ items, mountedKeys }: { items: readonly FlatItem[]; mountedKeys: readonly string[] }) {
    const scrollRef = useRef<HTMLDivElement | null>(null)
    const notifyRowMounted = useMessageArrivalMotion(items, scrollRef, {
      active: true,
      channel: "general",
      entry,
      tailAttached: true,
      viewerId: "viewer",
    })
    return (
      <div ref={scrollRef}>
        {items.map(entryItem => {
          if (entryItem.kind !== "message" || !mountedKeys.includes(entryItem.key)) return null
          return (
            <div
              key={entryItem.key}
              data-message-row-key={entryItem.key}
              ref={node => notifyRowMounted(entryItem.key, node)}
            >
              <div data-msg-id={entryItem.m.id}>
                <div data-message-renderer="current">{entryItem.m.content}</div>
              </div>
            </div>
          )
        })}
      </div>
    )
  }
  const matchMedia = window.matchMedia.bind(window)
  const preference = vi.spyOn(window, "matchMedia").mockImplementation(query => {
    const result = matchMedia(query)
    return query === "(prefers-reduced-motion: reduce)" ? { ...result, matches: false } : result
  })
  const first = item("m1", 1)
  const arrived = item("m2", 2)
  const view = render(<DelayedVirtualMountHarness items={[first]} mountedKeys={[first.key]} />)
  try {
    expect(effects).toEqual([])
    // Pass 1: items grows with m2, but virtualizer has not mounted m2 yet.
    view.rerender(<DelayedVirtualMountHarness items={[first, arrived]} mountedKeys={[first.key]} />)
    expect(effects).toEqual([])
    // Pass 2: virtualizer mounts m2 on a subsequent pass; pending arrival animates once.
    view.rerender(<DelayedVirtualMountHarness items={[first, arrived]} mountedKeys={[first.key, arrived.key]} />)
    expect(effects.map(effect => effect.target.closest("[data-msg-id]")?.getAttribute("data-msg-id"))).toEqual(["m2"])
    expect(effects[0].frames[0]).toMatchObject({ opacity: 0, transform: "translate3d(0, 10px, 0)" })
    effects.length = 0
    // Re-rendering without new arrivals does not replay.
    view.rerender(<DelayedVirtualMountHarness items={[first, arrived]} mountedKeys={[first.key, arrived.key]} />)
    expect(effects).toEqual([])
  } finally {
    view.unmount()
    preference.mockRestore()
  }
})

it("animates newly arriving live messages in an open Inbox card without replaying initial items", () => {
  function InboxHarness({ channelId, keys }: { channelId: string; keys: readonly string[] }) {
    const ref = useRef<HTMLDivElement | null>(null)
    useInboxArrivalMotion(channelId, keys, ref)
    return (
      <div ref={ref}>
        {keys.map(key => (
          <div key={key} data-inbox-message-key={key}>
            <div data-message-renderer="current">{key}</div>
          </div>
        ))}
      </div>
    )
  }
  const matchMedia = window.matchMedia.bind(window)
  const preference = vi.spyOn(window, "matchMedia").mockImplementation(query => {
    const result = matchMedia(query)
    return query === "(prefers-reduced-motion: reduce)" ? { ...result, matches: false } : result
  })
  const view = render(<InboxHarness channelId="ch1" keys={["m1"]} />)
  try {
    expect(effects).toEqual([])
    view.rerender(<InboxHarness channelId="ch1" keys={["m1", "m2"]} />)
    expect(effects.map(effect => effect.target.textContent)).toEqual(["m2"])
    expect(effects[0].frames[0]).toMatchObject({ opacity: 0, transform: "translate3d(0, 10px, 0)" })
    effects.length = 0
    // Switching cards does not replay initial messages of the next card.
    view.rerender(<InboxHarness channelId="ch2" keys={["m9", "m10"]} />)
    expect(effects).toEqual([])
  } finally {
    view.unmount()
    preference.mockRestore()
  }
})
