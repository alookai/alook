import React from "react"
import { renderToString } from "react-dom/server"
import { setLocale } from "#paraglide/runtime"
import { QueryClient, useMutation } from "@tanstack/react-query"
import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { act, fireEvent, render, waitFor, within } from "@/test/react-dom-harness"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { FriendsPage } from "./friends-page"
import { tid } from "@/lib/community/testids"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { useFriendshipRows } from "@/lib/community-db/projections"
import { publishCommunityFriendships, publishCommunityFriendDecision, captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"

const mocks = vi.hoisted(() => ({ tabs: vi.fn(), toastError: vi.fn() }))
vi.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => mocks.toastError(...args) } }))

vi.mock("@/components/ui/tabs", () => {
  const TabsContext = React.createContext<{ value?: unknown; onValueChange?: (value: string) => void }>({})
  return {
    Tabs: ({ children, value, onValueChange, ...props }: React.PropsWithChildren<Record<string, unknown>>) => {
      if (props["data-slot"] !== "friends-presence-filter") mocks.tabs({ value, onValueChange, ...props })
      return React.createElement(
        TabsContext.Provider,
        { value: { value, onValueChange: onValueChange as ((v: string) => void) | undefined } },
        React.createElement("tabs-root", { "data-slot": props["data-slot"] }, children),
      )
    },
    TabsList: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => React.createElement("div", { role: "tablist", ...props }, children),
    TabsTrigger: ({ children, value, ...props }: React.PropsWithChildren<{ value?: string } & Record<string, unknown>>) => {
      const ctx = React.useContext(TabsContext)
      return React.createElement("button", {
        type: "button",
        role: "tab",
        "aria-selected": ctx.value === value,
        onClick: () => { if (typeof value === "string") ctx.onValueChange?.(value) },
        ...props,
      }, children)
    },
    TabsCount: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => React.createElement("span", props, children),
    TabsContent: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => React.createElement("tabs-content", props, children),
  }
})

const pending = [
  { id: "fr_1", userId: "u1", name: "Ada", avatar: "A", avatarVersion: 1, kind: "incoming" as const, needsOwnerApproval: null },
  { id: "fr_gated", userId: "u2", name: "Bot", avatar: "B", avatarVersion: 1, kind: "incoming" as const, needsOwnerApproval: "owner" },
  { id: "fr_out", userId: "u3", name: "Grace", avatar: "G", avatarVersion: 1, kind: "outgoing" as const, needsOwnerApproval: null },
]

let pageClient: QueryClient
beforeEach(async () => { mocks.tabs.mockClear(); pageClient = (await createCommunityQueryOwner()).client })

function renderPage(page: React.ReactElement) {
  return render(
    <QueryClientProvider client={pageClient}>{page}</QueryClientProvider>,
  )
}

describe("FriendsPage actionable requests", () => {
  it("keeps the pending and ready Back slots on the same viewport CSS and width", () => {
    const props = { friends: [], pending: [], blocked: [], onBack: vi.fn() }
    const html = renderToString(<QueryClientProvider client={pageClient}><FriendsPage {...props} loading /></QueryClientProvider>)
    const template = document.createElement("template")
    template.innerHTML = html
    const pendingSlot = template.content.querySelector('[data-slot="loading-back-placeholder"]')!
    expect(pendingSlot.classList.contains("size-7")).toBe(true)
    expect(pendingSlot.classList.contains("sm:hidden")).toBe(true)
    const view = renderPage(<FriendsPage {...props} />)
    expect(view.getByRole("button", { name: "Back" })).toHaveClass("sm:hidden")
    expect(view.getByRole("button", { name: "Back" })).toHaveClass("size-7")
  })

  it("keeps the real Back control during a warm-data refresh", () => {
    const renderer = renderPage(<FriendsPage
      friends={[{
        id: "friend_1",
        userId: "user_1",
        name: "Alice",
        discriminator: "0001",
        avatar: "A",
        avatarVersion: 0,
        status: "online",
        sub: "",
      }]}
      pending={[]}
      blocked={[]}
      loading
      onBack={vi.fn()}
    />)

    expect(renderer.getByRole("button", { name: "Back" })).toBeInTheDocument()
  })

  it("uses the URL-owned tab and counts only actionable incoming rows", () => {
    const onActiveTabChange = vi.fn()
    const renderer = renderPage(<FriendsPage
      friends={[]}
      pending={pending}
      blocked={[]}
      activeTab="new"
      onActiveTabChange={onActiveTabChange}
    />)

    expect(mocks.tabs).toHaveBeenLastCalledWith(expect.objectContaining({ value: "new" }))
    const tabsProps = mocks.tabs.mock.calls.at(-1)?.[0] as { onValueChange: (value: string) => void }
    tabsProps.onValueChange("all")
    expect(onActiveTabChange).toHaveBeenCalledWith("all")
    expect(renderer.getByTestId(tid.friendsNewBadge)).toHaveTextContent("1")
    expect(renderer.getByText("Incoming — 1")).toBeInTheDocument()
  })

  it("renders All and New header tab labels in en and zh-CN", () => {
    const enView = renderPage(<FriendsPage friends={[]} pending={[]} blocked={[]} activeTab="all" />)
    const enHeader = within(enView.container.querySelector("header")!)
    expect(enHeader.getByRole("tab", { name: "All" })).toBeInTheDocument()
    expect(enHeader.getByRole("tab", { name: "New" })).toBeInTheDocument()
    expect(enHeader.queryByRole("tab", { name: "Friends" })).toBeNull()
    expect(enHeader.queryByRole("tab", { name: "Requests" })).toBeNull()
    enView.unmount()

    setLocale("zh-CN", { reload: false })
    try {
      const zhView = renderPage(<FriendsPage friends={[]} pending={[]} blocked={[]} activeTab="all" />)
      const zhHeader = within(zhView.container.querySelector("header")!)
      expect(zhHeader.getByRole("tab", { name: "\u5168\u90e8" })).toBeInTheDocument()
      expect(zhHeader.getByRole("tab", { name: "\u65b0\u670b\u53cb" })).toBeInTheDocument()
      zhView.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })

  it("keeps navigation and actions as siblings, and an action never navigates", async () => {
    let resolve!: () => void
    const onAccept = vi.fn((_id: string) => new Promise<void>((next) => { resolve = next }))
    const onOpenProfile = vi.fn()
    const { client, registry } = await createCommunityQueryOwner()
    await publishCommunityFriendships(client, pending.map(({ id, userId, kind, needsOwnerApproval }) => ({ id, userId, kind, needsOwnerApproval })), { token: captureCommunityLiveSnapshotToken(client), signal: undefined })
    function NativeRequests() {
      const rows = useFriendshipRows()
      const command = useMutation({ mutationKey: ["community", "friend-request", "accept"], mutationFn: async ({ friendshipId }: { friendshipId: string }) => {
        const token = captureCommunityLiveSnapshotToken(client)
        await onAccept(friendshipId)
        publishCommunityFriendDecision(client, friendshipId, "accept", { token, signal: undefined })
      } })
      return <FriendsPage friends={[]} pending={pending.filter((request) => rows.some((row) => row.id === request.id && row.kind === request.kind))} blocked={[]} activeTab="new" onAccept={(friendshipId) => command.mutateAsync({ friendshipId })} onOpenProfile={onOpenProfile} />
    }
    const renderer = render(<QueryClientProvider client={client} registry={registry} retainOwner><NativeRequests /></QueryClientProvider>)
    const open = renderer.getByText("Ada").closest("button")!
    const accept = renderer.getByRole("button", { name: "Accept Ada's friend request" })
    expect(open.contains(accept)).toBe(false)
    fireEvent.click(open)
    expect(onOpenProfile).toHaveBeenCalledWith("Ada", expect.anything(), undefined, "u1")
    onOpenProfile.mockClear()

    fireEvent.click(accept)
    await waitFor(() => expect(onAccept).toHaveBeenCalledWith("fr_1"))
    expect(onOpenProfile).not.toHaveBeenCalled()
    await waitFor(() => expect(accept).toBeDisabled())
    expect(open.closest("[aria-busy='true']")).not.toBeNull()

    resolve()
    await waitFor(() => expect(renderer.queryByRole(
      "button",
      { name: "Accept Ada's friend request" },
    )).toBeNull())
  })
})

describe("FriendsPage search owner", () => {
  it.each(["cold", "warm", "newer"])("keeps a null search avatar canonical with mode=%s", async mode => {
    const { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } = await import("@alook/shared")
    const { writeCommunityProfilePatches } = await import("@/lib/community/social/profile-seed")
    const { client, registry } = await createCommunityQueryOwner()
    if (mode !== "cold") writeCommunityProfilePatches([{ id: "alice", identityAbout: { name: "Alice", discriminator: "0042", aboutMe: "Keep complete", bannerColor: "#123456" }, avatar: { avatar: "old-image", avatarVersion: 2 }, status: { statusText: "Keep status", statusEmoji: "🙂" } }], registry)
    let release!: () => void
    const pending = new Promise<void>(done => { release = done })
    const fetch = vi.fn(async () => { await pending; return new Response(JSON.stringify({ users: [{ id: "alice", name: "Alice", discriminator: "0042", image: null, avatarVersion: 2 }] }), { headers: { "Content-Type": "application/json", [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) } }) })
    vi.stubGlobal("fetch", fetch)
    const view = render(<QueryClientProvider client={client} registry={registry} retainOwner><FriendsPage friends={[]} pending={[]} blocked={[]} activeTab="new" /></QueryClientProvider>)
    try {
      fireEvent.change(view.getByPlaceholderText("Search by username"), { target: { value: "alice" } })
      await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
      if (mode === "newer") writeCommunityProfilePatches([{ id: "alice", identityAbout: { name: "Newer Alice" }, avatar: { avatar: "newer-image", avatarVersion: 3 }, status: { statusText: "Newer status" } }], registry, { command: true })
      await act(async () => release())
      await waitFor(() => expect(client.getQueryData(["community", "user-search", "alice"])).toEqual({ ids: ["alice"], observed: true }))
      expect(registry.collections.profiles.get("alice")).toMatchObject({ avatar: mode === "newer" ? "newer-image" : null, avatarVersion: mode === "newer" ? 3 : 2, name: mode === "newer" ? "Newer Alice" : "Alice", discriminator: "0042", ...(mode !== "cold" ? { aboutMe: "Keep complete", bannerColor: "#123456", statusText: mode === "newer" ? "Newer status" : "Keep status" } : {}) })
    } finally { view.unmount(); vi.unstubAllGlobals() }
  })

  it.each([false, true])("held search failure after retirement=%s only shows a current error", async (retired) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    const registry = createCommunityDbRegistry(queryClient, "viewer")
    let release!: (response: Response) => void
    const fetchMock = vi.fn(() => new Promise<Response>((done) => { release = done }))
    mocks.toastError.mockReset()
    vi.stubGlobal("fetch", fetchMock)
    const rendered = render(<QueryClientProvider client={queryClient}><FriendsPage friends={[]} pending={[]} blocked={[]} activeTab="new" /></QueryClientProvider>)
    try {
      fireEvent.change(rendered.getByPlaceholderText("Search by username"), { target: { value: "alice" } })
      await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
      if (retired) registerCommunityDbRegistry(registry)()
      await act(async () => {
        release(new Response(JSON.stringify({ error: "Search unavailable" }), { status: 503 }))
      })
      await waitFor(() => expect(queryClient.getQueryState(["community", "user-search", "alice"])?.fetchStatus).toBe("idle"))
      if (retired) {
        expect(queryClient.getQueryState(["community", "user-search", "alice"])?.error).toMatchObject({ name: "AbortError" })
        expect(mocks.toastError).not.toHaveBeenCalled()
      } else {
        await waitFor(() => {
          expect(mocks.toastError).toHaveBeenCalledWith("Something went wrong.")
        })
      }
      expect(rendered.queryByText("alice#0001")).toBeNull()
    } finally { rendered.unmount(); vi.unstubAllGlobals() }
  })
})

describe("FriendsPage add-friend feedback (QA #8)", () => {
  async function searchFor(users: Array<{ id: string; name: string; discriminator: string }>, onSendRequest?: (target: { userId: string; username: string }) => Promise<boolean | void>) {
    const { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } = await import("@alook/shared")
    const { client, registry } = await createCommunityQueryOwner()
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ users: users.map((user) => ({ ...user, image: null, avatarVersion: 1 })) }), { headers: { "Content-Type": "application/json", [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) } })))
    const view = render(<QueryClientProvider client={client} registry={registry} retainOwner><FriendsPage friends={[]} pending={[]} blocked={[]} activeTab="new" onSendRequest={onSendRequest} /></QueryClientProvider>)
    const field = view.getByPlaceholderText("Search by username")
    fireEvent.change(field, { target: { value: "nobody-here" } })
    return { view, field }
  }

  it("says inline that nobody has the handle, with no browser tooltip", async () => {
    const { view, field } = await searchFor([])
    try {
      await waitFor(
        () => expect(view.getByTestId("friends-add-status")).toHaveTextContent('No one goes by "nobody-here"'),
        { timeout: 3000 },
      )
      expect(field).toHaveAttribute("aria-invalid", "true")
    } finally { view.unmount(); vi.unstubAllGlobals() }
  })

  it("Enter sends to the single match and shows pending, then sent or failed", async () => {
    let finish!: (ok: boolean) => void
    const onSendRequest = vi.fn(() => new Promise<boolean>((done) => { finish = done }))
    const { view, field } = await searchFor([{ id: "alice", name: "Alice", discriminator: "0042" }], onSendRequest)
    try {
      await waitFor(() => expect(view.getByText("Alice")).toBeInTheDocument(), { timeout: 3000 })
      fireEvent.keyDown(field, { key: "Enter" })
      expect(onSendRequest).toHaveBeenCalledWith({ userId: "alice", username: "Alice#0042" })
      expect(view.getByTestId("friends-add-status")).toHaveTextContent("Sending a request to Alice#0042")
      await act(async () => finish(false))
      expect(view.getByTestId("friends-add-status")).toHaveTextContent("Couldn't send a request to Alice#0042")
    } finally { view.unmount(); vi.unstubAllGlobals() }
  })

  async function mountImeAddFriend(onSendRequest: (target: { userId: string; username: string }) => Promise<boolean | void>) {
    const { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } = await import("@alook/shared")
    const { client, registry } = await createCommunityQueryOwner()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const users = String(input).includes("q=bob")
        ? [{ id: "bob", name: "Bob", discriminator: "0099", image: null, avatarVersion: 1 }]
        : [{ id: "alice", name: "Alice", discriminator: "0042", image: null, avatarVersion: 1 }]
      return new Response(JSON.stringify({ users }), {
        headers: { "Content-Type": "application/json", [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) },
      })
    })
    vi.stubGlobal("fetch", fetchMock)
    const view = render(
      <QueryClientProvider client={client} registry={registry} retainOwner>
        <FriendsPage friends={[]} pending={[]} blocked={[]} activeTab="new" onSendRequest={onSendRequest} />
      </QueryClientProvider>,
    )
    const field = view.getByPlaceholderText("Search by username") as HTMLInputElement
    field.focus()
    fireEvent.compositionStart(field)
    fireEvent.change(field, { target: { value: "alice" } })
    const resultBtn = await waitFor(() => view.getByText("Alice").closest("button")!, { timeout: 3000 })
    return { view, field, resultBtn, fetchMock }
  }

  it("handles desktop IME double-input, 0-change commit, failed-send hint, mouse drag-out, and dropped compositionend on Enter", async () => {
    let finish!: (ok: boolean) => void
    const onSendRequest = vi.fn(() => new Promise<boolean>((done) => { finish = done }))
    const { view, field, resultBtn, fetchMock } = await mountImeAddFriend(onSendRequest)
    const addListenerSpy = vi.spyOn(window, "addEventListener")
    try {
      expect(resultBtn).toHaveAttribute("type", "button")
      expect(fetchMock).toHaveBeenCalledTimes(1)

      act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true })) })
      expect(onSendRequest).not.toHaveBeenCalled()
      addListenerSpy.mockClear()
      fireEvent.pointerDown(resultBtn, { pointerType: "mouse", pointerId: 1, button: 0 })
      expect(addListenerSpy).not.toHaveBeenCalledWith("pointerup", expect.anything(), expect.anything())
      expect(addListenerSpy).not.toHaveBeenCalledWith("pointercancel", expect.anything(), expect.anything())
      const mouseDownEvent = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })
      act(() => { resultBtn.dispatchEvent(mouseDownEvent) })
      expect(mouseDownEvent.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(field)
      fireEvent.change(field, { target: { value: "alice " } })
      expect(field).toHaveValue("alice ")

      fireEvent.click(resultBtn)
      expect(onSendRequest).toHaveBeenCalledExactlyOnceWith({ userId: "alice", username: "Alice#0042" })
      expect(document.activeElement).not.toBe(field)
      expect(field).toHaveValue("")
      await act(async () => finish(false))
      fireEvent.change(field, { target: { value: "alice-committed" } })
      fireEvent.compositionEnd(field, { data: "alice-committed" })
      fireEvent.change(field, { target: { value: "alice-committed" } })
      expect(field).toHaveValue("")
      expect(view.getByTestId("friends-add-status")).toHaveTextContent("Couldn't send a request to Alice#0042")
      expect(view.getByTestId("friends-add-status")).not.toHaveTextContent("Searching…")

      fireEvent.focus(field)
      fireEvent.compositionStart(field)
      fireEvent.change(field, { target: { value: "bob" } })
      const bobBtn = await waitFor(() => view.getByText("Bob").closest("button")!, { timeout: 3000 })
      fireEvent.click(bobBtn)
      await act(async () => finish(true))
      fireEvent.compositionEnd(field, { data: "bob" })
      fireEvent.focus(field)
      fireEvent.change(field, { target: { value: "alice" } })
      const aliceBtn = await waitFor(() => view.getByText("Alice").closest("button")!, { timeout: 3000 })
      fireEvent.click(aliceBtn)
      await act(async () => finish(true))
      fireEvent.change(field, { target: { value: "bob" } })
      expect(field).toHaveValue("bob")

      await waitFor(() => expect(view.getByText("Bob")).toBeInTheDocument(), { timeout: 3000 })
      fireEvent.compositionStart(field)
      act(() => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: false, bubbles: true, cancelable: true })) })
      expect(onSendRequest).toHaveBeenLastCalledWith({ userId: "bob", username: "Bob#0099" })
      await act(async () => finish(true))
    } finally { addListenerSpy.mockRestore(); view.unmount(); vi.unstubAllGlobals() }
  })

  it("sends on tap #1 when touch IME blur-commit fires before click, preserves IME text on pointerCancel, and clears on drag-away", async () => {
    const onSendRequest = vi.fn(async () => true)
    const { view, field, resultBtn, fetchMock } = await mountImeAddFriend(onSendRequest)
    try {
      expect(fetchMock).toHaveBeenCalledTimes(1)

      fireEvent.pointerDown(resultBtn, { pointerType: "touch", pointerId: 1 })
      fireEvent.pointerUp(resultBtn, { pointerType: "touch", pointerId: 1 })
      fireEvent.blur(field)
      fireEvent.compositionEnd(field, { data: "alice-committed" })
      fireEvent.change(field, { target: { value: "alice-committed" } })
      expect(view.getByText("Alice")).toBeInTheDocument()
      expect(view.getByTestId("friends-add-status")).not.toHaveTextContent("Searching…")

      fireEvent.click(resultBtn)
      expect(onSendRequest).toHaveBeenCalledExactlyOnceWith({ userId: "alice", username: "Alice#0042" })
      expect(field).toHaveValue("")
      await waitFor(() => expect(view.getByTestId("friends-add-status")).toHaveTextContent("Request sent to Alice#0042."))
      expect(fetchMock).toHaveBeenCalledTimes(1)

      fireEvent.focus(field)
      fireEvent.change(field, { target: { value: "alice" } })
      const cancelBtn = await waitFor(() => view.getByText("Alice").closest("button")!, { timeout: 3000 })
      fireEvent.pointerDown(cancelBtn, { pointerType: "touch", pointerId: 2 })
      fireEvent.change(field, { target: { value: "alice-committed" } })
      fireEvent.pointerCancel(cancelBtn, { pointerType: "touch", pointerId: 2 })
      expect(field).toHaveValue("alice-committed")

      fireEvent.change(field, { target: { value: "alice" } })
      const dragBtn = await waitFor(() => view.getByText("Alice").closest("button")!, { timeout: 3000 })
      fireEvent.pointerDown(dragBtn, { pointerType: "touch", pointerId: 3 })
      fireEvent.pointerUp(document.body, { pointerType: "touch", pointerId: 3 })
      fireEvent.change(field, { target: { value: "charlie" } })
      expect(field).toHaveValue("charlie")
      expect(view.getByTestId("friends-add-status")).toHaveTextContent("Searching…")
    } finally { view.unmount(); vi.unstubAllGlobals() }
  })
})

describe("FriendsPage large list virtualization and hoisted menu", () => {
  it("virtualizes 500 friends with a single hoisted context menu and debounced search filtering", () => {
    vi.useFakeTimers()
    try {
      const manyFriends = Array.from({ length: 500 }, (_, index) => ({
        id: `fr-${index}`,
        userId: `u-${index}`,
        name: index === 499 ? "ZeldaTarget" : `Friend ${index}`,
        discriminator: String(index).padStart(4, "0"),
        avatar: "F",
        avatarVersion: 0,
        status: "online" as const,
        sub: "",
      }))
      const view = renderPage(<FriendsPage friends={manyFriends} pending={[]} blocked={[]} activeTab="all" />)
      expect(view.container.querySelectorAll('[data-slot="context-menu-trigger"]')).toHaveLength(1)
      const initialRows = view.container.querySelectorAll('[data-slot="context-menu-trigger"] [data-index]')
      expect(initialRows.length).toBeGreaterThan(0)
      expect(initialRows.length).toBeLessThan(40)

      const input = view.getByPlaceholderText("Search friends")
      fireEvent.change(input, { target: { value: "ZeldaTarget" } })
      expect(view.getByText("All friends — 500")).toBeInTheDocument()

      act(() => { vi.advanceTimersByTime(150) })
      expect(view.getByText("All friends — 1")).toBeInTheDocument()
      expect(view.getByText("ZeldaTarget")).toBeInTheDocument()

      fireEvent.change(input, { target: { value: "" } })
      expect(view.getByText("All friends — 500")).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("FriendsPage explicit friend removal with confirmation", () => {
  it("renders an explicit actions menu for external friends (not self-bots), isolates it from DM navigation, and requires AlertDialog confirmation with double-click protection", async () => {
    let finishRemove!: () => void
    const onDm = vi.fn()
    const onRemoveFriend = vi.fn(() => new Promise<void>((resolve) => { finishRemove = resolve }))
    const friendsList = [
      {
        id: "fr_ext_1",
        userId: "u_alice",
        name: "Alice",
        discriminator: "0042",
        avatar: "A",
        avatarVersion: 0,
        status: "online" as const,
        sub: "",
      },
      {
        id: "self-bot:bot_own",
        userId: "bot_own",
        name: "MyBot",
        discriminator: "1001",
        avatar: "M",
        avatarVersion: 0,
        status: "online" as const,
        sub: "",
      },
    ]

    const view = renderPage(
      <FriendsPage
        friends={friendsList}
        pending={[]}
        blocked={[]}
        activeTab="all"
        onDm={onDm}
        onRemoveFriend={onRemoveFriend}
      />,
    )

    // External friend has explicit menu button; self-bot does not
    const menuTrigger = view.getByTestId(tid.friendActionsMenu("fr_ext_1"))
    expect(menuTrigger).toBeInTheDocument()
    expect(view.queryByTestId(tid.friendActionsMenu("self-bot:bot_own"))).toBeNull()

    // Sibling separation: menu trigger is NOT inside the DM button, and clicking it never calls onDm
    const dmButton = view.getByText("Alice").closest("button")!
    expect(dmButton.contains(menuTrigger)).toBe(false)
    fireEvent.click(menuTrigger)
    expect(onDm).not.toHaveBeenCalled()

    // Clicking Remove friend opens confirmation dialog without firing onRemoveFriend yet
    const removeItem = await waitFor(() => view.getByTestId(tid.friendRemoveMenuItem("fr_ext_1")))
    fireEvent.click(removeItem)
    expect(onRemoveFriend).not.toHaveBeenCalled()
    expect(onDm).not.toHaveBeenCalled()

    const confirmBtn = await waitFor(() => view.getByTestId(tid.friendRemoveConfirm))
    expect(view.getByText("Remove Alice from friends?")).toBeInTheDocument()

    // Rapid double-click on confirm triggers onRemoveFriend only once
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)
    expect(onRemoveFriend).toHaveBeenCalledTimes(1)
    expect(onRemoveFriend).toHaveBeenCalledWith("fr_ext_1")

    await act(async () => { finishRemove() })
    await waitFor(() => expect(view.queryByTestId(tid.friendRemoveConfirm)).toBeNull())
  })

  it("captures the target friend on touchstart so touch long-press opens the delegated context menu", async () => {
    vi.useFakeTimers()
    try {
      const onBlock = vi.fn()
      const friendsList = [
        {
          id: "fr_touch_1",
          userId: "u_bob",
          name: "Bob",
          discriminator: "0099",
          avatar: "B",
          avatarVersion: 0,
          status: "online" as const,
          sub: "",
        },
        {
          id: "self-bot:bot_own",
          userId: "bot_own",
          name: "MyBot",
          discriminator: "1001",
          avatar: "M",
          avatarVersion: 0,
          status: "online" as const,
          sub: "",
        },
      ]

      const view = renderPage(
        <FriendsPage
          friends={friendsList}
          pending={[]}
          blocked={[]}
          activeTab="all"
          onBlock={onBlock}
        />,
      )

      const bobButton = view.getByText("Bob").closest("button")!
      fireEvent.touchStart(bobButton, {
        touches: [{ clientX: 60, clientY: 80 }],
      })
      await act(async () => {
        vi.advanceTimersByTime(550)
      })
      fireEvent.touchEnd(bobButton, { touches: [] })

      const blockItem = document.querySelector('[data-slot="context-menu-content"] [data-slot="context-menu-item"]:last-child')
      expect(blockItem).not.toBeNull()
      expect(blockItem?.textContent).toContain("Block")
      fireEvent.click(blockItem!)
      expect(onBlock).not.toHaveBeenCalled()
      const blockDialog = view.getByRole("alertdialog", { name: "Block Bob?" })
      fireEvent.click(within(blockDialog).getByRole("button", { name: "Block" }))
      await act(async () => { await Promise.resolve() })
      expect(onBlock).toHaveBeenCalledWith("u_bob")

      // Touching a self-bot row must clear the previous target and NOT open a context menu.
      const selfBotButton = view.getByText("MyBot").closest("button")!
      fireEvent.touchStart(selfBotButton, {
        touches: [{ clientX: 60, clientY: 130 }],
      })
      await act(async () => {
        vi.advanceTimersByTime(550)
      })
      fireEvent.touchEnd(selfBotButton, { touches: [] })
      expect(document.querySelector('[data-slot="context-menu-content"]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("renders in-place empty actions for zero friends, online filter, and unmatched search", async () => {
    const onActiveTabChange = vi.fn()
    const emptyView = renderPage(
      <FriendsPage
        friends={[]}
        pending={[]}
        blocked={[]}
        activeTab="all"
        onActiveTabChange={onActiveTabChange}
      />,
    )

    expect(emptyView.getByText("No friends yet")).toBeVisible()
    expect(emptyView.getByText("Add people by username to message them directly or invite them to servers.")).toBeVisible()
    fireEvent.click(emptyView.getByTestId(tid.friendsEmptyAdd))
    expect(onActiveTabChange).toHaveBeenCalledExactlyOnceWith("new")
    emptyView.unmount()

    const offlineFriend = [{
      id: "friend_off",
      userId: "u_off",
      name: "Bob",
      discriminator: "0002",
      avatar: "B",
      avatarVersion: 0,
      status: "offline" as const,
      sub: "",
    }]
    const populatedView = renderPage(
      <FriendsPage
        friends={offlineFriend}
        pending={[]}
        blocked={[]}
        activeTab="all"
        onActiveTabChange={onActiveTabChange}
      />,
    )

    fireEvent.click(populatedView.getByRole("tab", { name: /^Online/ }))
    expect(populatedView.getByText("No friends are online right now.")).toBeVisible()
    fireEvent.click(populatedView.getByRole("button", { name: "Show all friends" }))
    expect(populatedView.getByText("Bob")).toBeVisible()

    const searchInput = populatedView.getByPlaceholderText("Search friends")
    fireEvent.change(searchInput, { target: { value: "zzzz" } })
    await waitFor(() => expect(populatedView.getByText("No friends match that search.")).toBeVisible())
    fireEvent.click(populatedView.getByRole("button", { name: "Clear search" }))
    expect(searchInput).toHaveValue("")
    await waitFor(() => expect(populatedView.getByText("Bob")).toBeVisible())
  })

  it("handles unblocking users and context-menu friend removal", async () => {
    const onUnblock = vi.fn()
    const onRemoveFriend = vi.fn().mockResolvedValue(undefined)

    const view = renderPage(
      <FriendsPage
        friends={[
          {
            id: "f-alice",
            userId: "u-alice",
            name: "Alice",
            discriminator: "1001",
            avatar: "A",
            avatarVersion: 1,
            status: "online",
            sub: "",
          },
        ]}
        pending={[]}
        blocked={[{ id: "b-1", userId: "u-blocked", name: "Evan", avatar: "E", avatarVersion: 1 }]}
        activeTab="all"
        onUnblock={onUnblock}
        onRemoveFriend={onRemoveFriend}
      />,
    )

    fireEvent.click(view.getByRole("button", { name: "Unblock" }))
    expect(onUnblock).toHaveBeenCalledWith("u-blocked")

    const friendButton = view.getByRole("button", { name: /^Alice/ })
    fireEvent.contextMenu(friendButton.parentElement!)
    fireEvent.click(await view.findByRole("menuitem", { name: "Remove friend" }))
    expect(view.getByText("Remove Alice from friends?")).toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.friendRemoveConfirm))
    await waitFor(() => expect(onRemoveFriend).toHaveBeenCalledWith("f-alice"))
  })

  it("cancels outgoing requests and retries failed incoming friend accepts", async () => {
    const onCancelRequest = vi.fn()
    const onAccept = vi.fn()
      .mockRejectedValueOnce(new Error("Temporary error"))
      .mockResolvedValueOnce(undefined)

    function RequestsHarness() {
      const acceptMutation = useMutation({
        mutationKey: ["community", "friend-request", "accept"],
        gcTime: Infinity,
        mutationFn: async ({ friendshipId }: { friendshipId: string }) => {
          await onAccept(friendshipId)
        },
      })
      return (
        <FriendsPage
          friends={[]}
          pending={[
            { id: "p-in", userId: "u-in", name: "Casey", avatar: "C", avatarVersion: 1, kind: "incoming" },
            { id: "p-out", userId: "u-out", name: "Drew", avatar: "D", avatarVersion: 1, kind: "outgoing" },
          ]}
          blocked={[]}
          activeTab="new"
          onCancelRequest={onCancelRequest}
          onAccept={(friendshipId) => acceptMutation.mutateAsync({ friendshipId })}
        />
      )
    }
    const requestsView = renderPage(<RequestsHarness />)

    fireEvent.click(requestsView.getByRole("button", { name: "Cancel" }))
    expect(onCancelRequest).toHaveBeenCalledWith({ id: "p-out" })

    fireEvent.click(requestsView.getByRole("button", { name: "Accept Casey's friend request" }))
    const retryBtn = await requestsView.findByRole("button", { name: "Retry" })
    fireEvent.click(retryBtn)
    await waitFor(() => expect(onAccept).toHaveBeenCalledTimes(2))
  })

  it("displays localized friend, pending, and blocked relationship labels in search results", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    const { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } = await import("@alook/shared")
    setLocale("zh-CN", { reload: false })
    const { client, registry } = await createCommunityQueryOwner()
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      users: [
        { id: "u-friend", name: "Alpha", discriminator: "0001", image: null, avatarVersion: 1 },
        { id: "u-pending", name: "Beta", discriminator: "0002", image: null, avatarVersion: 1 },
        { id: "u-blocked", name: "Gamma", discriminator: "0003", image: null, avatarVersion: 1 },
      ],
    }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
      },
    }))
    vi.stubGlobal("fetch", fetchMock)
    try {
      const view = render(
        <QueryClientProvider client={client} registry={registry} retainOwner>
          <FriendsPage
            friends={[{
              id: "f-1",
              userId: "u-friend",
              name: "Alpha",
              discriminator: "0001",
              avatar: "A",
              avatarVersion: 1,
              status: "online",
              sub: "",
            }]}
            pending={[{
              id: "p-1",
              userId: "u-pending",
              name: "Beta",
              avatar: "B",
              avatarVersion: 1,
              kind: "outgoing",
            }]}
            blocked={[{
              id: "b-1",
              userId: "u-blocked",
              name: "Gamma",
              avatar: "G",
              avatarVersion: 1,
            }]}
            activeTab="new"
          />
        </QueryClientProvider>,
      )
      const input = view.getByPlaceholderText(m.community_social_friends_username_placeholder())
      fireEvent.change(input, { target: { value: "alp" } })
      await waitFor(
        () => expect(view.getByText(m.community_social_friends_rel_blocked())).toBeInTheDocument(),
        { timeout: 3000 },
      )
      expect(view.getAllByText(m.community_social_friends_tab()).length).toBeGreaterThanOrEqual(1)
      expect(view.getByText(m.community_social_friends_rel_pending())).toBeInTheDocument()
      view.unmount()
    } finally {
      vi.unstubAllGlobals()
      setLocale("en", { reload: false })
    }
  })
})
