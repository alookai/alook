import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import type { Member } from "@/lib/community/models/people"
import { ApiError } from "@/lib/errors"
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

  it("renders admin Bot permissions dropdown in header, switches permissions without duplicate calls, and switches icon to BotOff on none", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const onSetBotDefaultPermission = vi.fn()
    const onAddMember = vi.fn()
    const roster: Member[] = [
      { id: "m-owner", userId: "u-owner", name: "Alice", discriminator: "0001", avatar: "A", avatarVersion: 1, role: "owner", status: "online", sub: "" },
      { id: "m-bot", userId: "b-1", name: "OpsBot", discriminator: "0002", avatar: "O", avatarVersion: 1, role: "member", status: "online", sub: "", kind: "bot" },
    ]

    const renderView = (opts: {
      botDefaultPermission?: "write" | "read" | "none"
      botDefaultPermissionPending?: boolean
      actionsEnabled?: boolean
      withAddMember?: boolean
    }) =>
      render(
        <CommunityTestProvider client={client} registry={registry} retainOwner>
          <CurrentUserProvider initialUser={VIEWER_USER}>
            <MemberList
              scopeId="bot-perm-admin"
              members={roster}
              myRole="admin"
              currentUserId="u-owner"
              actionsEnabled={opts.actionsEnabled ?? true}
              onSearch={vi.fn()}
              onAddMember={opts.withAddMember ? onAddMember : undefined}
              readOnlyPosters={{
                allowedUserIds: new Set(),
                canManage: true,
                isReadOnlyChannel: false,
                botDefaultPermission: opts.botDefaultPermission ?? "write",
                readOnlyUserIds: opts.botDefaultPermission === "read" ? new Set(["b-1"]) : new Set(),
                noAccessUserIds: opts.botDefaultPermission === "none" ? new Set(["b-1"]) : new Set(),
                overridesByUserId: new Map(),
                onSetBotDefaultPermission,
                botDefaultPermissionPending: opts.botDefaultPermissionPending ?? false,
              }}
            />
          </CurrentUserProvider>
        </CommunityTestProvider>,
      )

    const view = renderView({ botDefaultPermission: "write", withAddMember: true })
    const trigger = view.getByTestId(tid.memberListBotPermissionsTrigger)
    expect(trigger).toHaveAttribute("aria-label", "Bot permissions")
    expect(trigger).toHaveAttribute("data-bot-permission", "write")
    expect(trigger).toBeEnabled()
    expect(view.getByRole("button", { name: "Add members" })).toBeInTheDocument()

    // Open dropdown menu and inspect shared CreateChannelDialog options.
    fireEvent.click(trigger)
    const writeOpt = await view.findByTestId(tid.memberListBotPermissionOption("write"))
    const readOpt = await view.findByTestId(tid.memberListBotPermissionOption("read"))
    const noneOpt = await view.findByTestId(tid.memberListBotPermissionOption("none"))
    expect(writeOpt).toHaveTextContent("Can read & write")
    expect(writeOpt).toHaveTextContent("Server bots can read and post here")
    expect(readOpt).toHaveTextContent("Read-only")
    expect(readOpt).toHaveTextContent("Server bots can read and react here")
    expect(noneOpt).toHaveTextContent("No access")
    expect(noneOpt).toHaveTextContent("Hidden from bots unless granted access")

    // Clicking the already-selected option does not invoke the mutation.
    fireEvent.click(writeOpt)
    expect(onSetBotDefaultPermission).not.toHaveBeenCalled()

    // Reopen and pick No access -> fires onSetBotDefaultPermission("none").
    fireEvent.click(trigger)
    fireEvent.click(await view.findByTestId(tid.memberListBotPermissionOption("none")))
    expect(onSetBotDefaultPermission).toHaveBeenCalledTimes(1)
    expect(onSetBotDefaultPermission).toHaveBeenCalledWith("none")
    view.unmount()

    // Re-render with botDefaultPermission="none" -> reflects BotOff state and No access tab.
    const noneView = renderView({ botDefaultPermission: "none" })
    const noneTrigger = noneView.getByTestId(tid.memberListBotPermissionsTrigger)
    expect(noneTrigger).toHaveAttribute("data-bot-permission", "none")
    expect(noneView.getByTestId(tid.memberListTabNoAccess)).toHaveTextContent("No access1")
    noneView.unmount()

    // Pending mutation or disabled actions disables the trigger.
    const pendingView = renderView({ botDefaultPermission: "read", botDefaultPermissionPending: true })
    expect(pendingView.getByTestId(tid.memberListBotPermissionsTrigger)).toBeDisabled()
    pendingView.unmount()

    const disabledActionsView = renderView({ botDefaultPermission: "write", actionsEnabled: false })
    expect(disabledActionsView.getByTestId(tid.memberListBotPermissionsTrigger)).toBeDisabled()
    disabledActionsView.unmount()
  })

  it("hides Bot permissions dropdown for non-admins, threads without handler, and DMs/Group DMs", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const roster: Member[] = [
      { id: "m-1", userId: "u-1", name: "Alice", discriminator: "0001", avatar: "A", avatarVersion: 1, role: "owner", status: "online", sub: "" },
    ]

    // Non-admin viewer (even if a callback is accidentally passed).
    const nonAdminView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="bot-perm-non-admin"
            members={roster}
            myRole="member"
            currentUserId="u-2"
            onSearch={vi.fn()}
            readOnlyPosters={{
              allowedUserIds: new Set(),
              canManage: false,
              botDefaultPermission: "write",
              onSetBotDefaultPermission: vi.fn(),
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(nonAdminView.queryByTestId(tid.memberListBotPermissionsTrigger)).toBeNull()
    nonAdminView.unmount()

    // Thread/child channel (canManage true for per-member context menu, but no channel-level handler).
    const threadView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="bot-perm-thread"
            members={roster}
            myRole="admin"
            currentUserId="u-1"
            onSearch={vi.fn()}
            readOnlyPosters={{
              allowedUserIds: new Set(),
              canManage: true,
              botDefaultPermission: "write",
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(threadView.queryByTestId(tid.memberListBotPermissionsTrigger)).toBeNull()
    threadView.unmount()

    // DM / Group DM (no readOnlyPosters at all).
    const dmView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="bot-perm-dm"
            members={roster}
            onSearch={vi.fn()}
            onAddMember={vi.fn()}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(dmView.queryByTestId(tid.memberListBotPermissionsTrigger)).toBeNull()
    dmView.unmount()
  })

  it("renders matching toolbar skeleton slots and scroll-fade viewport while loading", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const loadingView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="loading-toolbar"
            members={[]}
            loading
            onSearch={vi.fn()}
            onAddMember={vi.fn()}
            readOnlyPosters={{
              allowedUserIds: new Set(),
              canManage: true,
              botDefaultPermission: "write",
              onSetBotDefaultPermission: vi.fn(),
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    const aside = loadingView.container.querySelector("aside")
    expect(aside).not.toBeNull()
    const toolbar = aside?.firstElementChild
    expect(toolbar?.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3)
    const viewport = loadingView.container.querySelector('[data-slot="scroll-area-viewport"]')
    expect(viewport).toHaveClass("scroll-fade-y", "scroll-fade-4")
    loadingView.unmount()
  })

  it("renders top-heavy spacing on subsequent group headings with member-list-group-header", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const roster: Member[] = [
      {
        id: "m-owner",
        userId: "u-owner",
        name: "Owner",
        discriminator: "0001",
        avatar: "O",
        avatarVersion: 1,
        role: "owner",
        status: "online",
        sub: "",
      },
      {
        id: "m-online",
        userId: "u-online",
        name: "Alice",
        discriminator: "0002",
        avatar: "A",
        avatarVersion: 1,
        role: "member",
        status: "online",
        sub: "",
      },
      {
        id: "m-offline",
        userId: "u-offline",
        name: "Bob",
        discriminator: "0003",
        avatar: "B",
        avatarVersion: 1,
        role: "member",
        status: "offline",
        sub: "",
      },
    ]

    const view = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList scopeId="heading-proximity" members={roster} />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    const headers = [...view.container.querySelectorAll('[data-slot="member-list-group-header"]')]
    expect(headers).toHaveLength(3)
    expect(headers[0]!.className).toContain("pb-0.5")
    expect(headers[0]!.className).not.toContain("pt-4")
    expect(headers[0]!.className).not.toContain("mb-2")
    expect(headers[1]!.className).toContain("pt-4")
    expect(headers[1]!.className).toContain("pb-0.5")
    expect(headers[2]!.className).toContain("pt-4")
    expect(headers[2]!.className).toContain("pb-0.5")

    view.rerender(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="heading-proximity"
            members={roster}
            failed
            error={new ApiError("Couldn't connect. Try another network.", 403, undefined, "/api/community/members", {
              kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false,
            })}
            onRetry={vi.fn()}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(view.getByRole("alert")).toHaveTextContent("Couldn't connect. Try another network.")

    view.rerender(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="heading-proximity"
            members={roster}
            known
            failed
            error={new Error("raw member refresh failure")}
            onRetry={vi.fn()}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(view.getByRole("alert")).toHaveTextContent("Couldn't refresh members.")

    view.rerender(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="heading-proximity"
            members={[]}
            known={false}
            failed
            error={new Error("raw member load failure")}
            onRetry={vi.fn()}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(view.getByRole("alert")).toHaveTextContent("Couldn't load members.")
    view.unmount()
  })

  it("uses scrollable TabsList without grid-cols-3 collision or stacked header border-b dividers", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const roster: Member[] = [
      {
        id: "m-1",
        userId: "u-1",
        name: "Alice",
        discriminator: "0001",
        avatar: "A",
        avatarVersion: 1,
        role: "owner",
        status: "online",
        sub: "",
      },
    ]
    const view = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="scrollable-tabs-check"
            members={roster}
            myRole="admin"
            currentUserId="u-1"
            onSearch={vi.fn()}
            readOnlyPosters={{
              allowedUserIds: new Set(),
              canManage: true,
              botDefaultPermission: "write",
              onSetBotDefaultPermission: vi.fn(),
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    const tablist = view.getByRole("tablist")
    expect(tablist).not.toHaveClass("min-w-full")
    expect(tablist).not.toHaveClass("grid-cols-3")
    expect(tablist.closest('[data-slot="tabs-list-scroll"]')).not.toBeNull()
    expect(view.container.querySelectorAll(".border-b")).toHaveLength(0)
    view.unmount()
  })

  it.each([
    ["group", "Leave Launch Crew?"],
    ["thread", 'Leave "Launch Crew"?'],
    ["channel", "Leave /Launch Crew?"],
  ] as const)("formats self-leave confirmation title for %s manageContext", async (unitKind, expectedTitle) => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const roster: Member[] = [
      {
        id: "m-1",
        userId: "u-1",
        name: "Alice",
        discriminator: "0001",
        avatar: "A",
        avatarVersion: 1,
        role: "member",
        status: "online",
        sub: "",
      },
    ]
    const view = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId={`leave-title-${unitKind}`}
            members={roster}
            currentUserId="u-1"
            manageContext={{
              viewerUserId: "u-1",
              viewerIsCreator: false,
              unitLabel: "Launch Crew",
              unitKind,
              onLeave: vi.fn(),
              onRemove: vi.fn(),
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    const row = view.getByTestId(tid.memberRow("u-1"))
    fireEvent.contextMenu(row)
    const leaveItem = await waitFor(() => screen.getByRole("menuitem", { name: "Leave" }))
    fireEvent.click(leaveItem)
    expect(await waitFor(() => screen.getByText(expectedTitle))).toBeVisible()
    view.unmount()
  })

  it("renders Owner badge for creators and Loading more members status while paginating", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const roster: Member[] = [
      {
        id: "m-creator",
        userId: "u-creator",
        name: "Founder",
        discriminator: "0001",
        avatar: "F",
        avatarVersion: 1,
        role: "owner",
        isCreator: true,
        status: "online",
        sub: "",
      },
    ]
    const view = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="creator-loading-more"
            members={roster}
            hasMore
            loadingMore
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(view.getByText("Owner")).toBeVisible()
    const status = view.getByRole("status", { name: "Loading more members" })
    expect(status).toHaveTextContent("Loading…")
    view.unmount()
  })

  it("renders localized remove-member confirmation copy and empty permission tab messages", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
    })
    const roster: Member[] = [
      {
        id: "m-1",
        userId: "u-1",
        name: "Alice",
        discriminator: "0001",
        avatar: "A",
        avatarVersion: 1,
        role: "owner",
        status: "online",
        sub: "",
      },
      {
        id: "m-2",
        userId: "u-2",
        name: "Bob",
        discriminator: "0002",
        avatar: "B",
        avatarVersion: 1,
        role: "member",
        status: "online",
        sub: "",
      },
    ]
    for (const unitKind of ["thread", "channel"] as const) {
      let resolveRemove!: () => void
      const onRemove = vi.fn(() => new Promise<void>((resolve) => { resolveRemove = resolve }))
      const view = render(
        <CommunityTestProvider client={client} registry={registry} retainOwner>
          <CurrentUserProvider initialUser={VIEWER_USER}>
            <MemberList
              scopeId={`remove-confirm-${unitKind}`}
              members={roster}
              currentUserId="u-1"
              manageContext={{
                viewerUserId: "u-1",
                viewerIsCreator: true,
                unitLabel: "Launch Crew",
                unitKind,
                onLeave: vi.fn(),
                onRemove,
              }}
            />
          </CurrentUserProvider>
        </CommunityTestProvider>,
      )
      fireEvent.contextMenu(view.getByTestId(tid.memberRow("u-2")))
      fireEvent.click(await waitFor(() => screen.getByRole("menuitem", { name: "Remove Bob" })))
      expect(await waitFor(() => screen.getByText("Remove Bob?"))).toBeVisible()
      expect(screen.getByText(
        unitKind === "thread"
          ? "They'll stop getting notified about new replies, but can still read this thread."
          : "They'll lose access until they're added back.",
      )).toBeVisible()
      fireEvent.click(screen.getByRole("button", { name: "Remove" }))
      await waitFor(() => expect(screen.getByRole("button", { name: "Removing…" })).toBeDisabled())
      await act(async () => {
        resolveRemove()
        await Promise.resolve()
      })
      view.unmount()
    }

    const emptyTabsView = render(
      <CommunityTestProvider client={client} registry={registry} retainOwner>
        <CurrentUserProvider initialUser={VIEWER_USER}>
          <MemberList
            scopeId="empty-permission-tabs"
            members={[]}
            myRole="admin"
            currentUserId="u-1"
            readOnlyPosters={{
              allowedUserIds: new Set(),
              canManage: true,
              botDefaultPermission: "none",
              onSetBotDefaultPermission: vi.fn(),
            }}
          />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    expect(emptyTabsView.getByText("No members can post")).toBeVisible()
    fireEvent.click(emptyTabsView.getByTestId(tid.memberListTabReadOnly))
    expect(emptyTabsView.getByText("Everyone here can post")).toBeVisible()
    fireEvent.click(emptyTabsView.getByTestId(tid.memberListTabNoAccess))
    expect(emptyTabsView.getByText("Everyone here has access.")).toBeVisible()
    emptyTabsView.unmount()
  })
})
