import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { TooltipProvider } from "@/components/ui/tooltip"
import { resetHoverTooltipWarmupForTests } from "@/hooks/use-hover-tooltip-delay"
import { tid } from "@/lib/community/testids"
import type { Member } from "@/lib/community/models/people"
import { MemberList } from "./member-list"

function stubHoverCapable(matches: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("hover: hover") ? matches : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
}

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
    resetHoverTooltipWarmupForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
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

  it("reuses the header + icon button for restricted public channels without a separate banner and supports owner/admin bot removal", async () => {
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
          <TooltipProvider delay={0}>
            <MemberList
              scopeId="srv-bot-access"
              members={members}
              onSearch={vi.fn()}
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
          </TooltipProvider>
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    try {
      expect(view.container.textContent).not.toContain("Bots (2)")

      const addBotBtn = view.container.querySelector(`[data-testid="${tid.channelMembersAddBotButton}"]`) as HTMLButtonElement
      expect(addBotBtn).not.toBeNull()
      expect(addBotBtn.disabled).toBe(false)
      expect(addBotBtn.getAttribute("aria-label")).toBe("Add your bots")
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

  it("shows enabled Add bots for admins, disabled hover-tooltip button for members in admins_only, and no + button on all channels", async () => {
    stubHoverCapable(true)
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const onAddBot = vi.fn()
    const onRemoveBot = vi.fn().mockResolvedValue(undefined)
    const members = makeMembers(2)

    const adminView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <TooltipProvider delay={0}>
            <MemberList
              scopeId="srv-bot-admin"
              members={members}
              onSearch={vi.fn()}
              myRole="admin"
              currentUserId="viewer"
              botAccess={{
                policy: "admins_only",
                actionable: true,
                unitLabel: "ops",
                canAddBot: true,
                viewerIsAdmin: true,
                onAddBot,
                onRemoveBot,
              }}
            />
          </TooltipProvider>
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    try {
      const adminAddBtn = adminView.container.querySelector(`[data-testid="${tid.channelMembersAddBotButton}"]`) as HTMLButtonElement
      expect(adminAddBtn).not.toBeNull()
      expect(adminAddBtn.disabled).toBe(false)
      expect(adminAddBtn.getAttribute("aria-label")).toBe("Add bots")
      await act(async () => {
        adminAddBtn.click()
      })
      expect(onAddBot).toHaveBeenCalledTimes(1)
    } finally {
      adminView.unmount()
    }

    const memberView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <TooltipProvider delay={0}>
            <MemberList
              scopeId="srv-bot-member-blocked"
              members={members}
              onSearch={vi.fn()}
              myRole="member"
              currentUserId="viewer"
              botAccess={{
                policy: "admins_only",
                actionable: true,
                unitLabel: "ops",
                canAddBot: false,
                viewerIsAdmin: false,
                onAddBot: undefined,
                onRemoveBot,
              }}
            />
          </TooltipProvider>
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    try {
      const memberAddBtn = memberView.container.querySelector(`[data-testid="${tid.channelMembersAddBotButton}"]`) as HTMLButtonElement
      expect(memberAddBtn).not.toBeNull()
      expect(memberAddBtn.disabled).toBe(true)
      expect(memberAddBtn.getAttribute("aria-label")).toBe("Only server admins can add bots to this channel")

      const disabledTrigger = memberView.container.querySelector<HTMLElement>('[data-slot="icon-button-disabled-trigger"]')
      expect(disabledTrigger).not.toBeNull()
      fireEvent.focus(disabledTrigger!)
      await waitFor(() => {
        expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toContain(
          "Only server admins can add bots to this channel",
        )
      })
    } finally {
      memberView.unmount()
    }

    const allView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="srv-bot-all"
            members={members}
            onSearch={vi.fn()}
            myRole="member"
            currentUserId="viewer"
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    try {
      expect(allView.container.querySelector(`[data-testid="${tid.channelMembersAddBotButton}"]`)).toBeNull()
    } finally {
      allView.unmount()
    }
  })
})
