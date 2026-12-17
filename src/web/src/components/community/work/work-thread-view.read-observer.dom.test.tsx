import { QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { useTimelineReadObserver } from "@/hooks/community/use-read-observer"

const submitReadIntentMock = vi.hoisted(() => vi.fn(() => 1))
const registerReadSurfaceMock = vi.hoisted(() => vi.fn(() => ({ id: "lease-1" })))
const confirmReadSurfaceMock = vi.hoisted(() => vi.fn())
const releaseReadSurfaceMock = vi.hoisted(() => vi.fn())
const resumeReadCoordinatorMock = vi.hoisted(() => vi.fn())

vi.mock("@/hooks/community/read-coordinator", () => ({
  submitReadIntentGeneration: submitReadIntentMock,
  registerReadSurface: registerReadSurfaceMock,
  confirmReadSurface: confirmReadSurfaceMock,
  releaseReadSurface: releaseReadSurfaceMock,
  resumeReadCoordinator: resumeReadCoordinatorMock,
}))

let observerCallback: IntersectionObserverCallback | null = null
const observedNodes = new Set<Element>()

class MockIntersectionObserver implements IntersectionObserver {
  readonly root: Element | Document | null = null
  readonly rootMargin = "0px"
  readonly scrollMargin = "0px"
  readonly thresholds = [0.2]
  constructor(cb: IntersectionObserverCallback) {
    observerCallback = cb
  }
  observe(target: Element) {
    observedNodes.add(target)
  }
  unobserve(target: Element) {
    observedNodes.delete(target)
  }
  disconnect() {
    observedNodes.clear()
  }
  takeRecords(): IntersectionObserverEntry[] {
    return []
  }
}

beforeEach(() => {
  observerCallback = null
  observedNodes.clear()
  submitReadIntentMock.mockClear()
  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver)
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("WorkThreadView timeline read observer", () => {
  it("submits read intent for viewer-authored work_turn assistant messages while skipping viewer prompts", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")

    const userPrompt = {
      id: "msg-user-1",
      channelId: "wt-1",
      authorId: "viewer",
      authorName: "Gus",
      content: "Run tests",
      type: "chat" as const,
      seq: 1,
      replyToId: null,
      clientNonce: null,
      attachments: [],
      createdAt: "2026-12-14T10:00:00.000Z",
    }
    const workTurnReply = {
      id: "msg-turn-2",
      channelId: "wt-1",
      authorId: "viewer",
      authorName: "Gus",
      content: "All tests pass.",
      type: "chat" as const,
      seq: 2,
      replyToId: null,
      clientNonce: "srv:work-turn:turn-2",
      attachments: [],
      createdAt: "2026-12-14T10:01:00.000Z",
      embeds: [
        {
          kind: "work_turn" as const,
          turnId: "turn-2",
          runtime: "claude",
          status: "completed" as const,
          blocks: [{ kind: "text" as const, text: "All tests pass." }],
        },
      ],
    }

    registry.collections.messages.utils.writeInsert(userPrompt)
    registry.collections.messages.utils.writeInsert(workTurnReply)

    const scrollRoot = document.createElement("div")
    const promptEl = document.createElement("div")
    promptEl.dataset.msgId = "msg-user-1"
    const turnEl = document.createElement("div")
    turnEl.dataset.msgId = "msg-turn-2"
    scrollRoot.appendChild(promptEl)
    scrollRoot.appendChild(turnEl)
    document.body.appendChild(scrollRoot)

    function Harness() {
      useTimelineReadObserver({
        channelId: "wt-1",
        messages: [userPrompt, workTurnReply],
        scrollRootEl: scrollRoot,
        snapshotStatus: "ready",
        feedStatus: "ready",
        tailAttached: true,
        confirmedSeq: 1,
        catchUp: async () => undefined,
        includeOwnWorkTurns: true,
      })
      return null
    }

    render(
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <CurrentUserProvider
            initialUser={{
              id: "viewer",
              email: "gus@example.com",
              name: "Gus",
              discriminator: "1813",
              avatar: "G",
            }}
          >
            <Harness />
          </CurrentUserProvider>
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(observerCallback).not.toBeNull()
      expect(observedNodes.has(turnEl)).toBe(true)
    })

    observerCallback!(
      [
        {
          target: promptEl,
          isIntersecting: true,
          intersectionRatio: 1,
          boundingClientRect: new DOMRect(0, 0, 300, 40),
          intersectionRect: new DOMRect(0, 0, 300, 40),
          rootBounds: new DOMRect(0, 0, 300, 600),
          time: 100,
        },
        {
          target: turnEl,
          isIntersecting: true,
          intersectionRatio: 1,
          boundingClientRect: new DOMRect(0, 50, 300, 80),
          intersectionRect: new DOMRect(0, 50, 300, 80),
          rootBounds: new DOMRect(0, 0, 300, 600),
          time: 100,
        },
      ],
      {} as IntersectionObserver,
    )

    expect(submitReadIntentMock).toHaveBeenCalledTimes(1)
    expect(submitReadIntentMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "timeline",
        channelId: "wt-1",
        messageId: "msg-turn-2",
        seq: 2,
      }),
    )

    scrollRoot.remove()
  })

  it("submits read intent for viewer-authored Work Agent approval cards when includeOwnWorkTurns is enabled", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")

    const approvalCard = {
      id: "msg-approval-3",
      channelId: "wt-1",
      authorId: "viewer",
      authorName: "Gus",
      content: "Request to create 1 bot",
      type: "chat" as const,
      seq: 3,
      replyToId: null,
      clientNonce: "bot-creation:req-1",
      attachments: [],
      createdAt: "2026-12-14T10:02:00.000Z",
      botCreation: {
        requestId: "req-1",
        requesterId: "viewer",
        ownerUserId: "viewer",
        status: "pending" as const,
        createdAt: "2026-12-14T10:02:00.000Z",
        resolvedAt: null,
        bots: [
          {
            itemId: "item-1",
            name: "Helper",
            description: "Helps with audits",
            model: "claude-sonnet-4-6",
            reasoningEffort: "medium",
            backendId: "claude",
            reason: "Requested by work agent",
            machineId: "m-1",
            machineName: "MacBook",
            createdBot: null,
          },
        ],
      },
    }

    registry.collections.messages.utils.writeInsert(approvalCard)

    const scrollRoot = document.createElement("div")
    const approvalEl = document.createElement("div")
    approvalEl.dataset.msgId = "msg-approval-3"
    scrollRoot.appendChild(approvalEl)
    document.body.appendChild(scrollRoot)

    function Harness() {
      useTimelineReadObserver({
        channelId: "wt-1",
        messages: [approvalCard],
        scrollRootEl: scrollRoot,
        snapshotStatus: "ready",
        feedStatus: "ready",
        tailAttached: true,
        confirmedSeq: 2,
        catchUp: async () => undefined,
        includeOwnWorkTurns: true,
      })
      return null
    }

    render(
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <CurrentUserProvider
            initialUser={{
              id: "viewer",
              email: "gus@example.com",
              name: "Gus",
              discriminator: "1813",
              avatar: "G",
            }}
          >
            <Harness />
          </CurrentUserProvider>
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(observerCallback).not.toBeNull()
      expect(observedNodes.has(approvalEl)).toBe(true)
    })

    observerCallback!(
      [
        {
          target: approvalEl,
          isIntersecting: true,
          intersectionRatio: 1,
          boundingClientRect: new DOMRect(0, 0, 300, 120),
          intersectionRect: new DOMRect(0, 0, 300, 120),
          rootBounds: new DOMRect(0, 0, 300, 600),
          time: 100,
        },
      ],
      {} as IntersectionObserver,
    )

    expect(submitReadIntentMock).toHaveBeenCalledTimes(1)
    expect(submitReadIntentMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: "timeline",
        channelId: "wt-1",
        messageId: "msg-approval-3",
        seq: 3,
      }),
    )

    scrollRoot.remove()
  })
})
