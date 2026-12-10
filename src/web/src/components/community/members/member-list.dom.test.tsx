import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { tid } from "@/lib/community/testids"
import type { Member } from "@/lib/community/models/people"
import { MemberList } from "./member-list"

const VIEWER_USER = {
  id: "viewer",
  email: "viewer@example.com",
  name: "Viewer",
  discriminator: "0001",
  avatar: "V",
  avatarVersion: 1,
}

function makeMembers(count: number): Member[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `mem-${i}`,
    userId: `u-${i}`,
    name: `Member${i}`,
    discriminator: String(i).padStart(4, "0"),
    avatar: "M",
    avatarVersion: 1,
    role: i === 0 ? "owner" : "member",
    status: "online",
    sub: "",
  }))
}

describe("MemberList deferred scroll-element attachment", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("paints visible rows immediately from initialRect before rAF and attaches ResizeObserver on the next frame", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })

    const rafCallbacks = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++
      rafCallbacks.set(id, cb)
      return id
    })
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafCallbacks.delete(id)
    })

    const observedElements: Element[] = []
    const OriginalResizeObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class TrackingResizeObserver {
      observe(el: Element) {
        observedElements.push(el)
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver

    let view: ReturnType<typeof render> | null = null
    try {
      view = render(
        <CommunityTestProvider client={client} registry={registry} retainOwner>
          <CurrentUserProvider initialUser={VIEWER_USER}>
            <MemberList scopeId="srv-defer" members={makeMembers(30)} />
          </CurrentUserProvider>
        </CommunityTestProvider>,
      )

      // Frame 1: rows are already painted from MEMBER_LIST_INITIAL_RECT with zero blank flash
      const initialRows = view.container.querySelectorAll('[data-testid^="community-member-row-"]')
      expect(initialRows.length).toBeGreaterThan(10)

      const viewport = view.container.querySelector('[data-slot="scroll-area-viewport"]')
      expect(viewport).not.toBeNull()
      // Before rAF fires, MemberList's virtualizer has not attached scrollElement / ResizeObserver
      const observedViewportBeforeRaf = observedElements.filter((el) => el === viewport).length

      // Flush rAF to attach the scroll element after initial Sheet layout
      await act(async () => {
        const queued = [...rafCallbacks.values()]
        rafCallbacks.clear()
        for (const cb of queued) cb(performance.now())
      })

      const observedViewportAfterRaf = observedElements.filter((el) => el === viewport).length
      expect(observedViewportAfterRaf).toBeGreaterThan(observedViewportBeforeRaf)
      expect(view.container.querySelectorAll('[data-testid^="community-member-row-"]').length).toBeGreaterThan(10)

      // Unmount while a fresh instance has a pending rAF cancels it cleanly
      view.unmount()
      view = render(
        <CommunityTestProvider client={client} registry={registry} retainOwner>
          <CurrentUserProvider initialUser={VIEWER_USER}>
            <MemberList scopeId="srv-cancel" members={makeMembers(5)} />
          </CurrentUserProvider>
        </CommunityTestProvider>,
      )
      view.unmount()
      view = null
      expect(cancelRafSpy).toHaveBeenCalled()
    } finally {
      view?.unmount()
      globalThis.ResizeObserver = OriginalResizeObserver
    }
  })

  it("renders restricted public channel bot access summary, Add bot action, and owner/admin Remove bot controls", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const onAddBot = vi.fn()
    const onRemoveBot = vi.fn().mockResolvedValue(undefined)
    const members: Member[] = [
      {
        id: "u-owner",
        userId: "u-owner",
        name: "Owner",
        discriminator: "0001",
        avatar: "O",
        avatarVersion: 1,
        role: "owner",
        status: "online",
        sub: "",
        source: "admin",
      },
      {
        id: "b-own",
        userId: "b-own",
        name: "MyBot",
        discriminator: "1001",
        avatar: "M",
        avatarVersion: 1,
        role: "member",
        status: "online",
        sub: "",
        kind: "bot",
        source: "explicit",
        ownedByViewer: true,
      },
      {
        id: "b-other",
        userId: "b-other",
        name: "OtherBot",
        discriminator: "1002",
        avatar: "B",
        avatarVersion: 1,
        role: "member",
        status: "online",
        sub: "",
        kind: "bot",
        source: "explicit",
      },
    ]

    const view = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="srv-bot-access"
            members={members}
            myRole="member"
            currentUserId="viewer"
            botAccess={{
              policy: "members_can_add",
              actionable: true,
              unitLabel: "alerts",
              canAddBot: true,
              viewerIsAdmin: false,
              onAddBot,
              onRemoveBot,
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    try {
      const summary = view.container.querySelector(`[data-testid="${tid.channelMembersBotAccessSummary}"]`)
      expect(summary?.textContent).toContain("Bots (2)")
      expect(summary?.textContent).toContain("Members can add their own bots.")

      const addBotBtn = view.container.querySelector(`[data-testid="${tid.channelMembersAddBotButton}"]`) as HTMLButtonElement
      expect(addBotBtn).not.toBeNull()
      await act(async () => {
        addBotBtn.click()
      })
      expect(onAddBot).toHaveBeenCalledTimes(1)

      // Regular member sees remove button only for their own bot, not another user's bot.
      const removeOwnBtn = view.container.querySelector(`[data-testid="${tid.channelMembersRemoveBotButton("b-own")}"]`) as HTMLButtonElement
      const removeOtherBtn = view.container.querySelector(`[data-testid="${tid.channelMembersRemoveBotButton("b-other")}"]`)
      expect(removeOwnBtn).not.toBeNull()
      expect(removeOtherBtn).toBeNull()

      await act(async () => {
        removeOwnBtn.click()
      })
      const confirmBtn = Array.from(document.body.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Remove",
      ) as HTMLButtonElement | undefined
      expect(confirmBtn).toBeDefined()
      await act(async () => {
        confirmBtn!.click()
      })
      expect(onRemoveBot).toHaveBeenCalledWith("b-own", expect.anything())
    } finally {
      view.unmount()
    }
  })
})
