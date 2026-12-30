import { useCallback, useState, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@/test/react-dom-harness"
import { EMPTY_CHANNEL_REF_STATE } from "@/lib/community/messages/channel-ref-extension"
import { EMPTY_MENTION_STATE } from "@/lib/community/messages/mention-extension"
import type { ImagePreview } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { useChannelTree } from "../channels/sidebar/use-channel-tree"

afterEach(() => {
  vi.useRealTimers()
  vi.doUnmock("./media/markdown-block-sheets-bundle")
  vi.doUnmock("./message-rich-blocks-bundle")
  vi.doUnmock("../shell/shell-overlays-bundle")
  vi.doUnmock("../shell/media-overlays-bundle")
  vi.doUnmock("../settings/user-settings")
  vi.doUnmock("../settings/server-settings")
  vi.doUnmock("../shell/quick-switcher-dialog")
  vi.doUnmock("./emoji-picker-interactive")
  vi.doUnmock("../social/profile-card")
  vi.doUnmock("../shell/rail/active-sessions-popover-content")
  vi.doUnmock("./composer/memes-popover-content")
  vi.doUnmock("next/navigation")
  vi.doUnmock("@/hooks/community/use-server-members")
  vi.doUnmock("@/hooks/community/use-server-panels")
  vi.doUnmock("@/components/community/channels/sidebar/channel-sidebar-tree-owner")
  vi.doUnmock("@/lib/api/client")
  vi.doUnmock("sonner")
  vi.doUnmock("../shell/community-me-routes-bundle")
  vi.resetModules()
})

async function dismissFailure() {
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load")
  expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
}

describe("Community lazy chunk transient rejection recovery", () => {
  it.each(["loads", "fails"])("reopens a failed lightbox after a sibling overlay %s", async (sibling) => {
    const error = vi.fn()
    vi.doMock("sonner", () => ({ toast: { error } }))
    vi.doMock("../shell/quick-switcher-dialog", () => ({ QuickSwitcherDialog: () => null }))
    let attempts = 0
    vi.doMock("../shell/media-overlays-bundle", () => {
      attempts += 1
      if (attempts === 1 || (attempts === 2 && sibling === "fails")) {
        return Promise.reject(new Error("transient overlay chunk failure"))
      }
      return Promise.resolve({
        AttachmentPreviewSheet: () => <div>Attachment loaded</div>,
        ForwardedMessagesSheet: () => null,
        ImageLightbox: ({ image, onClose }: { image: ImagePreview | null; onClose: () => void }) =>
          <button type="button" onClick={onClose}>{image?.name ?? "Closed preview"}</button>,
      })
    })
    const { ShellFrameOverlays } = await import("../shell/shell-frame-overlays")
    const photo = { key: "a:0", originalUrl: "/photo", name: "photo.png" }
    const siblingAttachment = { id: "att-1", kind: "file" as const, name: "notes.txt", url: "/notes.txt" }
    const siblingClose = vi.fn()
    function Host() {
      const [preview, setPreview] = useState<ImagePreview | null>(null)
      const [attachmentPreview, setAttachmentPreview] = useState<typeof siblingAttachment | null>(null)
      const closePreview = useCallback(() => setPreview(null), [])
      const onAttachmentPreviewOpenChange = useCallback((next: boolean) => {
        if (!next) {
          siblingClose(false)
          setAttachmentPreview(null)
        }
      }, [])
      const controller = {
        currentUser: { id: "self" },
        preview,
        closePreview,
        attachmentPreview,
        onAttachmentPreviewOpenChange,
        editingProfile: false,
      }
      return <>
        <button type="button" disabled={!!preview} onClick={() => setPreview(photo)}>Open photo</button>
        <button type="button" onClick={() => setAttachmentPreview(siblingAttachment)}>Open attachment</button>
        <ShellFrameOverlays controller={controller as never} breakpoint="desktop" />
      </>
    }

    const view = render(<Host />)
    const open = view.getByRole("button", { name: "Open photo" })
    fireEvent.click(open)
    await waitFor(() => {
      expect(error).toHaveBeenCalledOnce()
      expect(open).toBeEnabled()
    })
    expect(attempts).toBe(1)
    fireEvent.click(view.getByRole("button", { name: "Open attachment" }))
    if (sibling === "loads") await waitFor(() => expect(view.getByText("Attachment loaded")).toBeVisible())
    else {
      await dismissFailure()
      expect(siblingClose).toHaveBeenCalledWith(false)
    }
    expect(attempts).toBe(2)
    expect(view.queryByText("Closed preview")).toBeNull()
    expect(view.queryByText("photo.png")).toBeNull()

    fireEvent.click(open)
    await waitFor(() => expect(view.getByRole("button", { name: "photo.png" })).toBeVisible())
    fireEvent.click(view.getByRole("button", { name: "photo.png" }))
    expect(view.getByText("Closed preview")).toBeVisible()
    expect(open).toBeEnabled()
    expect(error).toHaveBeenCalledOnce()
  })

  it("closes LazyMessageContextSheet cleanly on transient chunk rejection, retries on next open, and retains mount for close animation once loaded", async () => {
    let attempts = 0
    vi.doMock("../shell/shell-overlays-bundle", () => {
      attempts += 1
      if (attempts === 1) {
        return Promise.reject(new Error("transient overlay chunk failure"))
      }
      return Promise.resolve({
        MessageContextSheet: ({ open }: { open: boolean }) => (
          <div data-testid="mock-context-sheet" data-open={String(open)} />
        ),
      })
    })

    const { LazyMessageContextSheet } = await import("./message-context-sheet-lazy")

    function Host() {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>Open context</button>
          <button type="button" onClick={() => setOpen(false)}>Close context</button>
          <span data-testid="host-open">{String(open)}</span>
          <LazyMessageContextSheet
            open={open}
            onOpenChange={setOpen}
            channelId="c1"
            targetSeq={1}
            onOpenProfile={vi.fn()}
          />
        </div>
      )
    }

    const view = render(<Host />)
    expect(attempts).toBe(0)

    fireEvent.click(view.getByRole("button", { name: "Open context" }))
    await dismissFailure()
    await waitFor(() => {
      expect(attempts).toBe(1)
      expect(view.getByTestId("host-open")).toHaveTextContent("false")
    })
    expect(view.queryByTestId("mock-context-sheet")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: "Open context" }))
    await waitFor(() => {
      expect(view.getByTestId("mock-context-sheet")).toHaveAttribute("data-open", "true")
    })
    expect(attempts).toBe(2)

    fireEvent.click(view.getByRole("button", { name: "Close context" }))
    expect(view.getByTestId("mock-context-sheet")).toHaveAttribute("data-open", "false")
  })

  it("recovers LazyCodeBlockSheet and LazyTableBlockSheet on next open after transient chunk rejection", async () => {
    let attempts = 0
    vi.doMock("./media/markdown-block-sheets-bundle", () => {
      attempts += 1
      if (attempts <= 2) {
        return Promise.reject(new Error("transient sheet failure"))
      }
      return Promise.resolve({
        CodeBlockSheet: ({ open }: { open: boolean }) => (
          <div data-testid="mock-code-sheet" data-open={String(open)} />
        ),
        TableBlockSheet: ({ open }: { open: boolean }) => (
          <div data-testid="mock-table-sheet" data-open={String(open)} />
        ),
      })
    })

    const { LazyCodeBlockSheet, LazyTableBlockSheet } = await import("./media/markdown-block-sheets-lazy")

    function Host() {
      const [codeOpen, setCodeOpen] = useState(false)
      const [tableOpen, setTableOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setCodeOpen(true)}>Open code</button>
          <button type="button" onClick={() => setTableOpen(true)}>Open table</button>
          <span data-testid="code-open">{String(codeOpen)}</span>
          <span data-testid="table-open">{String(tableOpen)}</span>
          <LazyCodeBlockSheet open={codeOpen} onOpenChange={setCodeOpen} code="const x = 1" />
          <LazyTableBlockSheet open={tableOpen} onOpenChange={setTableOpen}>
            <tbody><tr><td>Cell</td></tr></tbody>
          </LazyTableBlockSheet>
        </div>
      )
    }

    const view = render(<Host />)
    fireEvent.click(view.getByRole("button", { name: "Open code" }))
    await dismissFailure()
    await waitFor(() => {
      expect(view.getByTestId("code-open")).toHaveTextContent("false")
    })
    fireEvent.click(view.getByRole("button", { name: "Open table" }))
    await dismissFailure()
    await waitFor(() => {
      expect(view.getByTestId("table-open")).toHaveTextContent("false")
    })
    expect(view.queryByTestId("mock-code-sheet")).toBeNull()
    expect(view.queryByTestId("mock-table-sheet")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: "Open code" }))
    await waitFor(() => {
      expect(view.getByTestId("mock-code-sheet")).toHaveAttribute("data-open", "true")
    })
    fireEvent.click(view.getByRole("button", { name: "Open table" }))
    await waitFor(() => {
      expect(view.getByTestId("mock-table-sheet")).toHaveAttribute("data-open", "true")
    })
  })

  it("recovers ChannelSidebar InviteDialog and CreateChannelDialog after transient chunk rejections", async () => {
    let attempts = 0
    vi.doMock("../shell/community-me-routes-bundle", () => ({}))
    vi.doMock("../shell/shell-overlays-bundle", () => {
      attempts += 1
      if (attempts <= 2) {
        return Promise.reject(new Error("transient sidebar dialog failure"))
      }
      return Promise.resolve({
        InviteDialog: ({ open }: { open: boolean }) => (
          <div data-testid="mock-invite-dialog" data-open={String(open)} />
        ),
        CreateChannelDialog: () => (
          <div data-testid="mock-create-channel-dialog" />
        ),
      })
    })

    const { ChannelSidebar } = await import("../channels/sidebar/channel-sidebar")

    function Host() {
      const [inviteOpen, setInviteOpen] = useState(false)
      const tree = useChannelTree([
        { id: "cat_1", name: "Group", channels: [{ id: "ch_1", name: "general", active: true, unread: false, type: "text" }] },
      ])
      return (
        <div>
          <span data-testid="invite-open">{String(inviteOpen)}</span>
          <ChannelSidebar
            tree={tree}
            serverId="srv_1"
            serverName="Studio"
            activeChannel="ch_1"
            setActiveChannel={vi.fn()}
            isAdmin
            canInvite
            invitePopoverOpen={inviteOpen}
            onInvitePopoverOpenChange={setInviteOpen}
            onCreateChannel={async () => "ch_new"}
          />
        </div>
      )
    }

    const view = render(<Host />)
    fireEvent.click(view.getByRole("button", { name: "Invite to server" }))
    await dismissFailure()
    await waitFor(() => {
      expect(attempts).toBe(1)
      expect(view.getByTestId("invite-open")).toHaveTextContent("false")
    })
    expect(view.queryByTestId("mock-invite-dialog")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: "Create channel in Group" }))
    await dismissFailure()
    await waitFor(() => {
      expect(attempts).toBe(2)
    })
    expect(view.queryByTestId("mock-create-channel-dialog")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: "Invite to server" }))
    await waitFor(() => {
      expect(view.getByTestId("mock-invite-dialog")).toHaveAttribute("data-open", "true")
    })

    fireEvent.click(view.getByRole("button", { name: "Create channel in Group" }))
    await waitFor(() => {
      expect(view.getByTestId("mock-create-channel-dialog")).toBeInTheDocument()
    })
  })

  it("renders inline retry UI for LazyEmailSendApprovalCard and LazyBotTriggerRequestCard on transient rejection and recovers on retry", async () => {
    let attempts = 0
    vi.doMock("./message-rich-blocks-bundle", () => {
      attempts += 1
      if (attempts <= 2) {
        return Promise.reject(new Error("transient rich block failure"))
      }
      return Promise.resolve({
        LiveEmailSendApprovalCard: ({ messageId }: { messageId: string }) => (
          <div data-testid="mock-email-approval">{messageId}</div>
        ),
        BotTriggerRequestCard: ({ messageId }: { messageId: string }) => (
          <div data-testid="mock-trigger-card">{messageId}</div>
        ),
      })
    })

    const { LazyEmailSendApprovalCard, LazyBotTriggerRequestCard } = await import("./message-rich-blocks-lazy")

    const emailView = render(
      <LazyEmailSendApprovalCard
        embed={{ approvalId: "appr_1" } as never}
        messageId="msg_email"
        botName="Helper"
        canDecide
      />,
    )
    const emailScope = within(emailView.container)
    await waitFor(() => {
      expect(emailScope.getByRole("alert")).toHaveTextContent("Couldn't load email approval.")
    })

    const triggerView = render(
      <LazyBotTriggerRequestCard
        request={{ requestId: "req_1" } as never}
        messageId="msg_trigger"
      />,
    )
    const triggerScope = within(triggerView.container)
    await waitFor(() => {
      expect(triggerScope.getByRole("alert")).toHaveTextContent("Couldn't load trigger request.")
    })

    fireEvent.click(emailScope.getByRole("button", { name: "Try again" }))
    await waitFor(() => {
      expect(emailScope.getByTestId("mock-email-approval")).toHaveTextContent("msg_email")
    })

    fireEvent.click(triggerScope.getByRole("button", { name: "Try again" }))
    await waitFor(() => {
      expect(triggerScope.getByTestId("mock-trigger-card")).toHaveTextContent("msg_trigger")
    })
  })

  it("swallows preload helper rejections without leaking unhandled promise rejections", async () => {
    vi.doMock("../shell/shell-overlays-bundle", () => Promise.reject(new Error("offline")))
    vi.doMock("./media/markdown-block-sheets-bundle", () => Promise.reject(new Error("offline")))
    vi.doMock("./message-rich-blocks-bundle", () => Promise.reject(new Error("offline")))

    const { preloadMarkdownBlockSheets } = await import("./media/markdown-block-sheets-lazy")
    const { preloadMessageContextSheet } = await import("./message-context-sheet-lazy")
    const { preloadMessageRichBlocks } = await import("./message-rich-blocks-lazy")

    await expect(preloadMarkdownBlockSheets()).resolves.toBeUndefined()
    await expect(preloadMessageContextSheet()).resolves.toBeUndefined()
    await expect(preloadMessageRichBlocks()).resolves.toBeUndefined()
  })

  it("suppresses Loading and Dismiss overlays during cold chunk load for direct dismiss consumers (EmojiPickerPopover and LazyProfileCard)", async () => {
    vi.useFakeTimers()
    const emojiPending = Promise.withResolvers<{ default: () => ReactNode }>()
    const profilePending = Promise.withResolvers<{ ProfileCard: () => ReactNode }>()
    vi.doMock("./emoji-picker-interactive", () => emojiPending.promise)
    vi.doMock("../social/profile-card", () => profilePending.promise)

    const { EmojiPickerPopover } = await import("./emoji-picker")
    const { LazyProfileCard } = await import("../social/profile-card-lazy")
    const closeEmoji = vi.fn()
    const closeProfile = vi.fn()

    const profileView = render(
      <LazyProfileCard
        loadControl={{ dismiss: closeProfile }}
        data={{ userId: "u1", name: "Alice" } as never}
        x={0}
        y={0}
        bp="desktop"
        onClose={closeProfile}
      />,
    )
    expect(profileView.container).toBeEmptyDOMElement()
    expect(screen.queryByText("Loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(profileView.container).toBeEmptyDOMElement()
    expect(screen.queryByText("Still loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

    await act(async () => {
      profilePending.reject(new Error("profile chunk failed"))
      await Promise.resolve()
    })
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load")
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(closeProfile).toHaveBeenCalledOnce()
    profileView.unmount()

    const emojiView = render(
      <EmojiPickerPopover open onOpenChange={closeEmoji} onPick={vi.fn()}>
        <button type="button">Open emoji</button>
      </EmojiPickerPopover>,
    )
    expect(screen.getByRole("status", { name: "Loading emoji…" })).toBeInTheDocument()
    expect(screen.queryByText("Loading…")).toBeNull()
    expect(screen.queryByText("Still loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(screen.getByRole("status", { name: "Loading emoji…" })).toBeInTheDocument()
    expect(screen.queryByText("Still loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()

    await act(async () => {
      emojiPending.reject(new Error("emoji chunk failed"))
      await Promise.resolve()
    })
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load emoji.")
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(closeEmoji).toHaveBeenCalledWith(false)
    emojiView.unmount()
  })

  async function expectColdSkeletonOnly(findSkeleton: () => Element | null) {
    expect(findSkeleton()).toBeInTheDocument()
    expect(screen.queryByText("Loading…")).toBeNull()
    expect(screen.queryByText("Still loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(findSkeleton()).toBeInTheDocument()
    expect(screen.queryByText("Still loading…")).toBeNull()
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()
  }

  async function expectFailureDismiss(reject: (err: Error) => void, message: string) {
    await act(async () => {
      reject(new Error("chunk failed"))
      await Promise.resolve()
    })
    expect(screen.getByRole("alert")).toHaveTextContent(message)
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
  }

  it("renders closable cold-open Skeleton fallback with error recovery for UserSettings", async () => {
    vi.useFakeTimers()
    const pending = Promise.withResolvers<{ UserSettings: () => ReactNode }>()
    vi.doMock("../shell/quick-switcher-dialog", () => ({ QuickSwitcherDialog: () => null }))
    vi.doMock("../settings/user-settings", () => pending.promise)

    const { ShellFrameOverlays } = await import("../shell/shell-frame-overlays")
    function UserSettingsHost() {
      const [editingProfile, setEditingProfile] = useState(true)
      const controller = {
        currentUser: { id: "self" },
        editingProfile,
        onUserSettingsOpenChange: setEditingProfile,
        userSettingsProps: { onClose: () => setEditingProfile(false), userId: "self", userName: "Self" },
      }
      return (
        <>
          <button type="button" onClick={() => setEditingProfile(true)}>Open user settings</button>
          <ShellFrameOverlays controller={controller as never} breakpoint="desktop" />
        </>
      )
    }

    const userView = render(<UserSettingsHost />)
    const findSkeleton = () => screen.getByRole("dialog", { name: "User settings" }).querySelector('[data-slot="skeleton"]')
    await expectColdSkeletonOnly(findSkeleton)

    fireEvent.click(screen.getByTestId(tid.settingsClose))
    expect(screen.queryByRole("dialog", { name: "User settings" })).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Open user settings" }))
    expect(findSkeleton()).toBeInTheDocument()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByRole("dialog", { name: "User settings" })).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Open user settings" }))
    await expectFailureDismiss(pending.reject, "Couldn't load settings.")
    expect(screen.queryByRole("dialog", { name: "User settings" })).toBeNull()
    userView.unmount()
  })

  it("renders closable cold-open Skeleton fallback with error recovery for ServerSettings", async () => {
    const pending = Promise.withResolvers<{ ServerSettings: () => ReactNode }>()
    vi.doMock("../settings/server-settings", () => pending.promise)
    vi.doMock("next/navigation", () => ({
      useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
      usePathname: () => "/c/channels/target",
      useSearchParams: () => new URLSearchParams(),
    }))
    vi.doMock("@/hooks/community/use-server-members", () => ({ useServerMembers: () => ({ members: [] }) }))
    vi.doMock("@/hooks/community/use-server-panels", () => ({ usePresence: vi.fn() }))
    vi.doMock("@/components/community/channels/sidebar/channel-sidebar-tree-owner", () => ({
      ChannelSidebarRevealBoundary: ({ onOpenSettings }: { onOpenSettings?: () => void }) => (
        <button type="button" onClick={onOpenSettings}>Open server settings</button>
      ),
    }))
    const apiFetch = vi.fn().mockImplementation(() => new Promise(() => {}))
    vi.doMock("@/lib/api/client", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/lib/api/client")>()),
      apiFetch,
    }))

    const [
      { IsRestoringProvider },
      { CurrentUserProvider },
      { CommunityRouteContext },
      { CommunityTestProvider },
      { createCommunityQueryOwner },
      { serverDirectoryFixture, serverRailResponseFixture },
      { captureCommunityLiveSnapshotToken, publishCommunityLiveSnapshot },
      { createOwnerServerDeleteRouteToken },
      { normalizeCommunityHref },
      { communityKeys },
      { serversProjectedQueryFn },
      { ServerSidebarSlot },
    ] = await Promise.all([
      import("@tanstack/react-query"),
      import("@/contexts/community/current-user"),
      import("@/contexts/community/route-frame"),
      import("@/test/community-owner-fixture"),
      import("@/test/community-query-owner"),
      import("@/test/community-resource-fixtures"),
      import("@/lib/community-db/sync"),
      import("@/lib/community/channels/eject-server"),
      import("@/lib/community/navigation/community-route"),
      import("@/lib/query-keys"),
      import("@/hooks/community/use-servers"),
      import("../shell/server-sidebar-slot"),
    ])

    const { client, registry } = await createCommunityQueryOwner()
    const server = { id: "target", name: "Target server", discriminator: "0001", description: "", icon: null, ownerId: "viewer" }
    apiFetch.mockResolvedValueOnce(serverRailResponseFixture({ servers: [{ ...server, role: "owner", isOwner: true, memberId: "membership" }] }, "viewer"))
    await client.query({ queryKey: communityKeys.servers(), queryFn: serversProjectedQueryFn(client), staleTime: 0 })
    await publishCommunityLiveSnapshot(client, {
      snapshot: { kind: "server-detail", data: serverDirectoryFixture({ ...server, categories: [] }) },
      proof: { kind: "structural" as const, token: captureCommunityLiveSnapshotToken(client), signal: undefined },
    })
    const token = createOwnerServerDeleteRouteToken(client)

    vi.useFakeTimers()
    const serverView = render(
      <CommunityTestProvider client={client} registry={registry}>
        <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}>
          <IsRestoringProvider value>
            <CommunityRouteContext value={{
              frame: { ...normalizeCommunityHref("/c/channels/target"), revision: 1 },
              navigation: { captureIntent: () => () => true, navigationPending: false, pendingHref: null, cancelPendingNavigation: vi.fn() },
              ownerDeleteRouteScope: { serverId: server.id, token },
            } as never}>
              <ServerSidebarSlot serverId={server.id} />
            </CommunityRouteContext>
          </IsRestoringProvider>
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    const findSkeleton = () => document.querySelector('[data-alook="settings-dialog"] [data-slot="skeleton"]')
    fireEvent.click(screen.getByRole("button", { name: "Open server settings" }))
    await expectColdSkeletonOnly(findSkeleton)

    fireEvent.click(screen.getByTestId(tid.settingsClose))
    expect(document.querySelector('[data-alook="settings-dialog"]')).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Open server settings" }))
    expect(findSkeleton()).toBeInTheDocument()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(document.querySelector('[data-alook="settings-dialog"]')).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Open server settings" }))
    await expectFailureDismiss(pending.reject, "Couldn't load settings.")
    expect(document.querySelector('[data-alook="settings-dialog"]')).toBeNull()
    serverView.unmount()
  })

  it("renders closable cold-open Skeleton fallbacks with error recovery for ActiveSessions and MemesPopover", async () => {
    vi.useFakeTimers()
    const sessionsPending = Promise.withResolvers<{ ActiveSessionsPopoverBody: () => ReactNode }>()
    const memesPending = Promise.withResolvers<{ MemesPopoverContent: () => ReactNode }>()
    vi.doMock("../shell/rail/active-sessions-popover-content", () => sessionsPending.promise)
    vi.doMock("./composer/memes-popover-content", () => memesPending.promise)

    const { ActiveSessionsRailCounterView } = await import("../shell/rail/active-sessions-rail-counter")
    const { ComposerView } = await import("./composer/composer-view")

    const sessionsView = render(
      <ActiveSessionsRailCounterView
        snapshot={{
          total: 1,
          tier: "warm",
          botGroups: [{ botId: "b1", name: "Bot", avatar: "B", isWorking: true, tasks: [] }],
        }}
      />,
    )
    fireEvent.click(screen.getByTestId(tid.serverRailActiveSessions))
    await expectColdSkeletonOnly(() => screen.getByTestId(tid.serverRailActiveSessionsPopover).querySelector('[data-slot="skeleton"]'))

    fireEvent.click(screen.getByTestId(tid.serverRailActiveSessions))
    expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    fireEvent.click(screen.getByTestId(tid.serverRailActiveSessions))
    await expectFailureDismiss(sessionsPending.reject, "Couldn't load active sessions.")
    expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    sessionsView.unmount()

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const composerView = render(
      <QueryClientProvider client={queryClient}>
        <ComposerView
          isForumThreadBody={false} dragging={false}
          onDragEnter={vi.fn()} onDragLeave={vi.fn()} onDragOver={vi.fn()} onDrop={vi.fn()}
          mentionPopup={EMPTY_MENTION_STATE} mentionPresentation={{ status: "ready" }}
          channelRefPopup={EMPTY_CHANNEL_REF_STATE} pendingFiles={[]} removePendingFile={vi.fn()}
          fileInputRef={{ current: null }} onFileSelect={vi.fn()} editor={null}
          hideAttach={false} showSend sendDisabled memesTriggerVisible
          onSend={vi.fn()} onUploadFile={vi.fn()} onSelectMeme={vi.fn()}
        />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByTestId(tid.composerMemesTrigger))
    await expectColdSkeletonOnly(() => document.querySelector('[data-alook-memes-popover] [data-slot="skeleton"]'))

    fireEvent.keyDown(document, { key: "Escape" })
    expect(document.querySelector('[data-alook-memes-popover]')).toBeNull()

    fireEvent.click(screen.getByTestId(tid.composerMemesTrigger))
    await expectFailureDismiss(memesPending.reject, "Couldn't load memes.")
    expect(document.querySelector('[data-alook-memes-popover]')).toBeNull()
    composerView.unmount()
    queryClient.clear()
  })

  it("preserves dirty-doc LazyEmailSendApprovalCard and LazyBotTriggerRequestCard without scattered Reload prompts, and auto-updates once clean", async () => {
    const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared")
    const {
      businessSchemaLifecycle,
      notifyAutoReloadBlockerChanged,
      registerAutoReloadBlocker,
      registerAutoReloadCleanlinessProbe,
    } = await import("@/lib/business-schema-lifecycle")
    const replace = vi.fn()
    const baseWindow = window
    vi.stubGlobal("window", new Proxy(baseWindow, {
      get(target, key) {
        if (key === "location") return { href: "https://alook.test/c/me", origin: "https://alook.test", replace, reload: vi.fn() }
        return Reflect.get(target, key, target)
      },
    }))
    vi.stubGlobal("navigator", { onLine: true })
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      buildId: "build-rich-blocks-next",
    }), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } })))
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    let dirty = true
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => dirty)

    try {
      vi.doMock("./message-rich-blocks-bundle", () => Promise.reject(
        Object.assign(new Error("Loading chunk rich-blocks failed"), { name: "ChunkLoadError" }),
      ))
      const { LazyEmailSendApprovalCard, LazyBotTriggerRequestCard } = await import("./message-rich-blocks-lazy")

      const view = render(
        <>
          <LazyEmailSendApprovalCard embed={{ approvalId: "appr_stale" } as never} messageId="msg_email_stale" botName="Helper" canDecide />
          <LazyBotTriggerRequestCard request={{ requestId: "req_stale" } as never} messageId="msg_trigger_stale" />
        </>,
      )

      const retryButtons = await screen.findAllByRole("button", { name: "Try again" })
      expect(retryButtons).toHaveLength(2)
      expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()
      expect(replace).not.toHaveBeenCalled()

      // Once unsaved draft clears, clicking Try again re-triggers forced chunk recovery cleanly
      dirty = false
      notifyAutoReloadBlockerChanged()
      fireEvent.click(retryButtons[0]!)
      await waitFor(() => expect(replace).toHaveBeenCalledOnce())
      expect(new URL(replace.mock.calls[0]![0] as string).searchParams.get("__alook_schema_update"))
        .toBe(`${BUSINESS_SCHEMA_VERSION}:build-rich-blocks-next`)
      view.unmount()
    } finally {
      removeBlocker()
      removeProbe()
      businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
      vi.unstubAllGlobals()
    }
  })

  it("closes ImageLightbox on chunk error without scattered Reload prompts and keeps ErrorContent ChunkLoadError auto-discovering with Try again", async () => {
    const {
      businessSchemaLifecycle,
      noteAvailableDocumentBuild,
      registerAutoReloadBlocker,
      registerAutoReloadCleanlinessProbe,
    } = await import("@/lib/business-schema-lifecycle")
    const { BUSINESS_SCHEMA_VERSION } = await import("@alook/shared/business-schema-version")
    const replace = vi.fn()
    const baseWindow = window
    vi.stubGlobal("window", new Proxy(baseWindow, {
      get(target, key) {
        if (key === "location") return { href: "https://alook.test/c/channels/s1/c1", origin: "https://alook.test", replace, reload: vi.fn() }
        const value = Reflect.get(target, key, target)
        return typeof value === "function" ? value.bind(target) : value
      },
    }))
    vi.stubGlobal("navigator", { onLine: true })
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      buildId: "build-lightbox-err-next",
    }), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } })))
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => true)
    vi.doMock("../shell/quick-switcher-dialog", () => ({ QuickSwitcherDialog: () => null }))
    vi.doMock("../shell/media-overlays-bundle", () => Promise.reject(
      Object.assign(new Error("Loading chunk lightbox failed"), { name: "ChunkLoadError" }),
    ))
    try {
      const [{ ShellFrameOverlays }, { ErrorContent }] = await Promise.all([
        import("../shell/shell-frame-overlays"),
        import("@/components/layout/error-content"),
      ])
      noteAvailableDocumentBuild("build-lightbox-err-next")
      const closePreview = vi.fn()
      const photo = { key: "stale:0", originalUrl: "/photo", name: "photo.png" }
      const controller = { currentUser: { id: "self" }, preview: photo, closePreview, editingProfile: false }
      const overlayView = render(<ShellFrameOverlays controller={controller as never} breakpoint="desktop" />)
      await waitFor(() => expect(closePreview).toHaveBeenCalledOnce())
      expect(screen.queryByRole("button", { name: "Reload" })).toBeNull()
      overlayView.unmount()

      replace.mockClear()
      const reset = vi.fn()
      const errView = render(
        <ErrorContent
          error={Object.assign(new Error("Loading chunk route failed"), { name: "ChunkLoadError" })}
          reset={reset}
          hardHomeNavigation
          homeHref="/c/me"
        />,
      )
      expect(errView.queryByRole("button", { name: "Reload" })).toBeNull()
      fireEvent.click(errView.getByRole("button", { name: "Try again" }))
      expect(reset).toHaveBeenCalledOnce()
      errView.unmount()
    } finally {
      removeBlocker()
      removeProbe()
      businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
      vi.unstubAllGlobals()
    }
  })
})
