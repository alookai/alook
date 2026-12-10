import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CurrentUserProvider } from "@/contexts/community/current-user"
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

  it("switches between Can post and Read-only tabs and puts Allow posting / Set to read-only in the member context menu for admins", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const onTogglePoster = vi.fn()
    const roster: Member[] = [
      { id: "m-owner", userId: "u-owner", name: "Alice", discriminator: "0001", avatar: "A", avatarVersion: 1, role: "owner", status: "online", sub: "" },
      { id: "m-admin", userId: "u-admin", name: "Carol", discriminator: "0003", avatar: "C", avatarVersion: 1, role: "admin", status: "online", sub: "" },
      { id: "m-allowed", userId: "u-bob", name: "Bob", discriminator: "0002", avatar: "B", avatarVersion: 1, role: "member", status: "online", sub: "" },
      { id: "m-readonly", userId: "u-dan", name: "Dan", discriminator: "0004", avatar: "D", avatarVersion: 1, role: "member", status: "offline", sub: "", kind: "bot" },
    ]

    const adminView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="readonly-admin"
            members={roster}
            myRole="owner"
            currentUserId="u-owner"
            readOnlyPosters={{
              allowedUserIds: new Set(["u-bob"]),
              canManage: true,
              onTogglePoster,
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    expect(adminView.getByTestId(tid.memberListTabCanPost)).toHaveTextContent("Can post3")
    expect(adminView.getByTestId(tid.memberListTabReadOnly)).toHaveTextContent("Read-only1")
    expect(adminView.getByTestId(tid.memberRow("u-owner"))).toBeInTheDocument()
    expect(adminView.getByTestId(tid.memberRow("u-admin"))).toBeInTheDocument()
    expect(adminView.getByTestId(tid.memberRow("u-bob"))).toBeInTheDocument()
    expect(adminView.queryByTestId(tid.memberRow("u-dan"))).toBeNull()

    // Right-click Bob in Can post -> Set to read-only
    fireEvent.contextMenu(adminView.getByTestId(tid.memberRow("u-bob")))
    const revokeItem = await adminView.findByTestId(tid.memberPosterToggleMenuItem("u-bob"))
    expect(revokeItem).toHaveTextContent("Set to read-only")
    fireEvent.click(revokeItem)
    expect(onTogglePoster).toHaveBeenCalledWith(roster[2], false)

    // Switch to Read-only tab -> Dan is listed -> right-click -> Allow posting
    fireEvent.click(adminView.getByTestId(tid.memberListTabReadOnly))
    expect(adminView.getByTestId(tid.memberRow("u-dan"))).toBeInTheDocument()
    expect(adminView.queryByTestId(tid.memberRow("u-bob"))).toBeNull()
    fireEvent.contextMenu(adminView.getByTestId(tid.memberRow("u-dan")))
    const allowItem = await adminView.findByTestId(tid.memberPosterToggleMenuItem("u-dan"))
    expect(allowItem).toHaveTextContent("Allow posting")
    fireEvent.click(allowItem)
    expect(onTogglePoster).toHaveBeenCalledWith(roster[3], true)
    adminView.unmount()

    // Non-admin sees the same tabs without context menu toggle items.
    const viewerView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="readonly-member"
            members={roster}
            myRole="member"
            currentUserId="u-bob"
            readOnlyPosters={{
              allowedUserIds: new Set(["u-bob"]),
              canManage: false,
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(viewerView.getByTestId(tid.memberListTabCanPost)).toHaveTextContent("Can post3")
    expect(viewerView.getByTestId(tid.memberListTabReadOnly)).toHaveTextContent("Read-only1")
    fireEvent.contextMenu(viewerView.getByTestId(tid.memberRow("u-bob")))
    expect(viewerView.queryByTestId(tid.memberPosterToggleMenuItem("u-bob"))).toBeNull()
    viewerView.unmount()
  })

  it("hides no-access bots from regular members and lets admins manage 3-tier permissions via tabs and context menu without public add/remove buttons", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const onSetPermission = vi.fn()
    const onResetPermission = vi.fn()
    const roster: Member[] = [
      { id: "m-owner", userId: "u-owner", name: "Owner", discriminator: "0001", avatar: "O", avatarVersion: 1, role: "owner", status: "online", sub: "" },
      { id: "m-bob", userId: "u-bob", name: "Bob", discriminator: "0002", avatar: "B", avatarVersion: 1, role: "member", status: "online", sub: "" },
      { id: "m-b-admin", userId: "b-admin", name: "AdminBot", discriminator: "0003", avatar: "A", avatarVersion: 1, role: "member", status: "online", sub: "", kind: "bot" },
      { id: "m-b-read", userId: "b-read", name: "ReaderBot", discriminator: "0004", avatar: "R", avatarVersion: 1, role: "member", status: "online", sub: "", kind: "bot" },
      { id: "m-b-none", userId: "b-none", name: "HiddenBot", discriminator: "0005", avatar: "H", avatarVersion: 1, role: "member", status: "offline", sub: "", kind: "bot" },
    ]

    // Regular member: hidden bot is excluded, no "No access" tab, no Add member button on public channel.
    const memberView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="unified-member"
            members={roster}
            myRole="member"
            currentUserId="u-bob"
            readOnlyPosters={{
              allowedUserIds: new Set(["b-admin"]),
              canManage: false,
              isReadOnlyChannel: false,
              botDefaultPermission: "none",
              readOnlyUserIds: new Set(["b-read"]),
              noAccessUserIds: new Set(["b-none"]),
              overridesByUserId: new Map([["b-admin", "write"], ["b-read", "read"]]),
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(memberView.getByTestId(tid.memberListTabCanPost)).toHaveTextContent("Can post3")
    expect(memberView.getByTestId(tid.memberListTabReadOnly)).toHaveTextContent("Read-only1")
    expect(memberView.queryByTestId(tid.memberListTabNoAccess)).toBeNull()
    expect(memberView.queryByTestId(tid.memberRow("b-none"))).toBeNull()
    expect(memberView.queryByRole("button", { name: /add members/i })).toBeNull()
    memberView.unmount()

    // Admin: sees all 3 tabs including No access, can promote HiddenBot to Can write and reset overrides.
    const adminView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="unified-admin"
            members={roster}
            myRole="admin"
            currentUserId="u-owner"
            readOnlyPosters={{
              allowedUserIds: new Set(["b-admin"]),
              canManage: true,
              isReadOnlyChannel: false,
              botDefaultPermission: "none",
              readOnlyUserIds: new Set(["b-read"]),
              noAccessUserIds: new Set(["b-none"]),
              overridesByUserId: new Map([["b-admin", "write"], ["b-read", "read"]]),
              onSetPermission,
              onResetPermission,
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(adminView.getByTestId(tid.memberListTabCanPost)).toHaveTextContent("Can post3")
    expect(adminView.getByTestId(tid.memberListTabReadOnly)).toHaveTextContent("Read-only1")
    expect(adminView.getByTestId(tid.memberListTabNoAccess)).toHaveTextContent("No access1")
    fireEvent.click(adminView.getByTestId(tid.memberListTabNoAccess))
    expect(adminView.getByTestId(tid.memberRow("b-none"))).toBeInTheDocument()
    fireEvent.contextMenu(adminView.getByTestId(tid.memberRow("b-none")))
    expect(await adminView.findByTestId(tid.memberPermissionMenuTrigger("b-none"))).toBeInTheDocument()
    adminView.unmount()
  })
})
