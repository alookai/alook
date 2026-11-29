import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { dmConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { messageResourceFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { installMessageScrollFixture, restoreMessageScrollFixture, resize } from "@/test/message-scroll-fixture"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { READ_COORDINATOR_DEBOUNCE_MS } from "@/hooks/community/read-coordinator"
import { DmView } from "./dm-view"

const apiFetchMock = vi.hoisted(() => vi.fn())
const currentUser = vi.hoisted(() => ({ id: "viewer", name: "Viewer", avatar: "V" }))

vi.mock("@/lib/api/client", async (original) => ({
  ...(await original<typeof import("@/lib/api/client")>()),
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => currentUser,
}))
vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsSubscribe: vi.fn(),
  communityWsUnsubscribe: vi.fn(),
  communityWsSendTyping: vi.fn(),
  communityWsEndTyping: vi.fn(),
}))
vi.mock("@/hooks/community/community-ws/read-state-reconciliation", () => ({
  reconcileAccountReadState: vi.fn(() => Promise.resolve()),
}))
vi.mock("@/hooks/community/use-account-attention", () => ({
  reconcileAccountAttention: vi.fn(() => Promise.resolve()),
}))
vi.mock("@/hooks/community/use-native-system-notifications", () => ({
  useNativeSystemNotificationConversationDismissal: vi.fn(),
}))
vi.mock("./use-dm-seq-context", () => ({
  useDmSeqContext: vi.fn(),
}))
vi.mock("@/components/community/messages/composer", () => ({
  Composer: () => null,
  ComposerSkeleton: () => null,
}))
vi.mock("@/components/community/messages/message-context-sheet", () => ({
  MessageContextSheet: () => null,
}))

type TrackedIntersectionObserver = {
  callback: IntersectionObserverCallback
  observed: Set<Element>
  disconnected: boolean
}

let intersectionObservers: TrackedIntersectionObserver[] = []

class TrackingIntersectionObserver {
  private readonly record: TrackedIntersectionObserver

  constructor(callback: IntersectionObserverCallback) {
    this.record = { callback, observed: new Set(), disconnected: false }
    intersectionObservers.push(this.record)
  }

  observe(element: Element) { this.record.observed.add(element) }
  unobserve(element: Element) { this.record.observed.delete(element) }
  takeRecords() { return [] }
  disconnect() {
    this.record.disconnected = true
    this.record.observed.clear()
  }
}

function activeObserversFor(element: Element) {
  return intersectionObservers.filter((observer) => !observer.disconnected && observer.observed.has(element))
}

function intersect(element: Element, ratio = 1) {
  const active = activeObserversFor(element)
  expect(active.length).toBeGreaterThan(0)
  for (const observer of active) {
    observer.callback(
      [{ target: element, isIntersecting: true, intersectionRatio: ratio, time: performance.now() } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    )
  }
}

beforeEach(() => {
  installMessageScrollFixture()
  intersectionObservers = []
  vi.stubGlobal("IntersectionObserver", TrackingIntersectionObserver)
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  apiFetchMock.mockReset()
  localStorage.clear()
})

afterEach(() => {
  restoreMessageScrollFixture()
})

describe("DmView real read observer gating", () => {
  it("does not observe or mark DM messages read while uncommitted or inactive, then marks read once active and committed", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const entry = dmConversationEntryFixture()
    entry.viewerId = "viewer"
    entry.channelId = "dm-1"
    entry.channel = { ...entry.channel, id: "dm-1" }
    entry.access = { ...entry.access, channelId: "dm-1" }
    entry.surfaceReceipt = { channelId: "dm-1", surfaceKind: "dm" }
    entry.readState = { channelId: "dm-1", lastReadMessageId: "m-1", lastReadAt: "2026-10-01T00:00:01.000Z", lastReadSeq: 1 }
    entry.readStateRevision = 5
    entry.messages = [
      messageResourceFixture({ id: "m-1", channelId: "dm-1", authorId: "peer", seq: 1, content: "Already read", createdAt: "2026-10-01T00:00:01.000Z" }),
      messageResourceFixture({ id: "m-2", channelId: "dm-1", authorId: "peer", seq: 2, content: "Unread DM", createdAt: "2026-10-01T00:00:02.000Z" }),
    ]
    entry.profiles = [
      profileResourceFixture({ id: "peer", name: "Peer" }),
      profileResourceFixture({ id: "viewer", name: "Viewer" }),
    ]
    entry.page = { ...entry.page, latestSeq: 2, olderCursor: null, hasMoreOlder: false }
    await seedConversationEntry(owner.client, entry)

    const readCalls: Array<{ url: string; body: unknown }> = []
    apiFetchMock.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url.includes("/messages?entry=1")) return Promise.resolve(entry)
      if (url === "/api/community/channels/dm-1/read" && init?.method === "PUT") {
        readCalls.push({ url, body: init.body ? JSON.parse(init.body) : undefined })
        return Promise.resolve({ changed: true, revision: 6, targetSeq: 2 })
      }
      if (url === "/api/community/dms") {
        return Promise.resolve({ dms: [{ id: "dm-1", userId: "peer", name: "Peer", avatar: "P" }] })
      }
      return Promise.resolve({ channel: {}, members: [] })
    })

    const renderDm = (routeCommitted: boolean, active: boolean) => (
      <CommunityTestProvider {...owner}>
        <ConversationActivityContext value={active}>
          <DmView dmId="dm-1" routeCommitted={routeCommitted} />
        </ConversationActivityContext>
      </CommunityTestProvider>
    )

    const view = render(renderDm(false, true))
    try {
      await act(async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve()
        await vi.advanceTimersByTimeAsync(0)
      })
      resize()

      const msg = view.container.querySelector<HTMLElement>('[data-msg-id="m-2"]')
      expect(msg).not.toBeNull()
      expect(activeObserversFor(msg!)).toHaveLength(0)
      expect(readCalls).toEqual([])

      view.rerender(renderDm(true, false))
      await act(async () => {
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(0)
      })
      resize()
      expect(activeObserversFor(msg!)).toHaveLength(0)
      expect(readCalls).toEqual([])

      view.rerender(renderDm(true, true))
      await act(async () => {
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(0)
      })
      resize()
      expect(activeObserversFor(msg!).length).toBeGreaterThan(0)

      await act(async () => {
        intersect(msg!)
        await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS + 50)
      })
      expect(readCalls).toEqual([
        { url: "/api/community/channels/dm-1/read", body: { lastReadMessageId: "m-2" } },
      ])
    } finally {
      view.unmount()
      owner.client.clear()
    }
  })
})
