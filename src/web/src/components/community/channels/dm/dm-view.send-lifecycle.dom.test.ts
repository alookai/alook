import { messageProfilesFixture } from "@/test/community-resource-fixtures"
import { messageResourceFixture } from "@/test/community-resource-fixtures"
import React, { type PropsWithChildren } from "react"
import { renderToString } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { DmView } from "./dm-view"
import { dmConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { communityRowData } from "@/lib/community-db/write"
import { profileSchema } from "@/lib/community-db/schema"
import { cancelAnalyticsTimer, peekAnalyticsTimerToken } from "@/lib/analytics-foundation"

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  list: vi.fn(),
  positionEntry: null as object | null,
  failed: true,
  breakpoint: "mobile",
  identity: true,
  identityName: "Peer",
  identityError: false,
  identitySettled: false,
  friend: false,
  blocked: false,
  windowBlocked: false,
  dmsLoading: false,
  messagesLoading: false,
  canRead: true,
  initialDisplayReady: true,
  seqContext: vi.fn(),
  composer: vi.fn(),
}))
vi.mock("@/lib/api/client", () => ({ apiFetch: mocks.api, toastApiError: vi.fn() }))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => mocks.breakpoint }))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "u_me", name: "Me", avatar: "M" }),
  useOptionalCurrentUserId: () => "u_me",
}))
vi.mock("@/hooks/community/use-dms", () => ({ useDms: () => ({ dms: mocks.identity ? ["dm_1", "dm_2"].map(id => ({ id, userId: "peer", name: mocks.identityName, avatar: "P" })) : [], isLoading: mocks.dmsLoading, isFetching: mocks.dmsLoading, isError: mocks.identityError, isSuccess: mocks.identitySettled, refetch: vi.fn() }) }))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({
    friends: mocks.friend ? [{ id: "peer", userId: "peer", name: "Peer" }] : [],
    blocked: mocks.blocked ? [{ id: "peer", userId: "peer", name: "Peer" }] : [],
  }),
}))
vi.mock("@/hooks/community/use-messages", () => ({
  useDmMessages: () => ({
    messages: mocks.failed
      ? [{
          id: "failed",
          seq: 7,
          clientNonce: "retry_nonce",
          authorId: "u_me",
          authorName: "Me",
          type: "chat",
          content: "retry",
        }]
      : [],
    positionEntry: mocks.positionEntry,
    initialDisplayReady: mocks.initialDisplayReady,
    readSnapshotFetching: mocks.windowBlocked,
    positionDataState: mocks.windowBlocked ? "pending" : "ready",
    isLoading: mocks.messagesLoading,
    isPending: mocks.messagesLoading,
    isError: false,
    latestSeq: 0,
    navigationBlocked: mocks.windowBlocked,
  }),
}))
vi.mock("@/hooks/community/use-channel-metadata", () => ({ useChannelMetadata: () => ({ canRead: mocks.canRead, status: mocks.canRead ? "readable" : "pending", denied: false, revoked: false }) }))
vi.mock("@/hooks/community/use-channel-following-bots", async importOriginal => ({
  ...await importOriginal<typeof import("@/hooks/community/use-channel-following-bots")>(),
  useChannelFollowingBots: () => ({ bots: [], runningCount: 0, isPending: false, isError: false, data: { bots: [] }, refetch: vi.fn() }),
}))
vi.mock("@/hooks/community/use-dm-watermark", () => ({ useDmWatermark: vi.fn() }))
vi.mock("@/hooks/community/use-channel-ref-directory", () => ({
  useChannelRefDirectory: () => ({ directory: [], isResolved: true }),
  useCrossServerChannelRefCandidates: () => ({
    channelRefCandidates: [],
    channelRefCandidateSource: { loading: false, failed: false },
    onChannelRefIntent: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-native-system-notifications", () => ({ useNativeSystemNotificationConversationDismissal: vi.fn() }))
vi.mock("./use-dm-seq-context", () => ({
  useDmSeqContext: (input: unknown) => mocks.seqContext(input),
}))
vi.mock("@/lib/community/navigation/last-community-route", () => ({ commitCommunityChannelRoute: vi.fn() }))
vi.mock("@/hooks/community/use-notification-settings", () => ({ useNotificationSettings: () => ({ channel: {} }) }))
vi.mock("@/hooks/community/use-community-ws", () => ({ communityWsSubscribe: vi.fn(), communityWsUnsubscribe: vi.fn(), communityWsSendTyping: vi.fn(), communityWsEndTyping: vi.fn() }))
vi.mock("@/hooks/community/mutations", async importOriginal => ({ ...await importOriginal<typeof import("@/hooks/community/mutations")>(), useAddReactionApi: () => vi.fn(), useToggleReactionApi: () => vi.fn(), useToggleMark: () => vi.fn(), useSetChannelNotif: () => ({ mutate: vi.fn() }) }))
vi.mock("./dm-header", () => ({
  DmHeaderSkeleton: () => React.createElement("header", { "data-testid": "pending-peer" }),
  DmHeader: ({ onBack, dm, titleState = "ready" }: {
    onBack?: () => void
    dm: { name: string; peerKind?: string }
    titleState?: "ready" | "pending" | "unavailable"
  }) => React.createElement("header", { "data-peer-kind": dm.peerKind ?? "" },
    titleState === "ready" ? React.createElement("span", { "data-testid": "resolved-peer-title" }, dm.name)
      : React.createElement("div", { "data-testid": "pending-peer-title", "data-title-state": titleState }),
    onBack ? React.createElement("button", { onClick: onBack, "aria-label": "Back" }) : null),
}))
vi.mock("@/components/community/community-avatar", () => ({ Avatar: () => null }))
vi.mock("@/components/community/messages/message-context-sheet", () => ({ MessageContextSheet: () => null }))
vi.mock("@/components/community/messages/composer/conversation-footer-shell", () => ({ ConversationFooterSlotProvider: ({ children }: PropsWithChildren) => children, ConversationFooterShell: ({ children }: PropsWithChildren) => children }))
vi.mock("@/components/community/messages/composer/composer", () => ({
  ComposerSkeleton: () => React.createElement("div", { "data-testid": "composer-pending" }),
  Composer: (props: {
    onAcceptSend: (text: string, a?: unknown, m?: unknown, meta?: { inferredReplyToId?: string }) => boolean
    replyingTo?: { id?: string; seq?: number } | null
  }) => {
    mocks.composer(props)
    return React.createElement("button", { onClick: () => props.onAcceptSend("hello") }, "Send")
  },
}))
vi.mock("@/components/community/messages/list/message-list", () => ({ MessageList: (props: { onRetry?: (id: string) => void }) => {
  mocks.list(props)
  return React.createElement("button", { onClick: () => props.onRetry?.("failed") }, "Retry")
} }))

beforeEach(() => {
  mocks.api.mockReset()
  mocks.list.mockReset()
  mocks.seqContext.mockReset()
  mocks.composer.mockReset()
  mocks.positionEntry = null
  mocks.failed = true
  mocks.breakpoint = "mobile"
  mocks.identity = true
  mocks.identityName = "Peer"
  mocks.identityError = false
  mocks.identitySettled = false
  mocks.friend = false
  mocks.blocked = false
  mocks.windowBlocked = false
  mocks.dmsLoading = false
  mocks.messagesLoading = false
  mocks.canRead = true
  mocks.initialDisplayReady = true
})

function posted(body: { content: string; nonce: string }) {
  return { profiles: messageProfilesFixture([messageResourceFixture({ id: "confirmed", channelId: "dm_1", authorId: "u_me", authorName: "Me", authorAvatarVersion: 0, seq: 9, content: body.content, clientNonce: body.nonce, createdAt: "2026-10-09T00:00:00Z", embeds: [] })]), deduped: false, message: messageResourceFixture({ id: "confirmed", channelId: "dm_1", authorId: "u_me", authorName: "Me", authorAvatarVersion: 0, seq: 9, content: body.content, clientNonce: body.nonce, createdAt: "2026-10-09T00:00:00Z", embeds: [] }) }
}

async function createDmOwner() {
  const owner = await createCommunityQueryOwner("u_me")
  for (const id of ["dm_1", "dm_2"]) {
    const value = dmConversationEntryFixture()
    value.viewerId = "u_me"
    value.channelId = id
    value.channel = { ...value.channel, id }
    value.access = { ...value.access, channelId: id }
    value.readState = { ...value.readState, channelId: id }
    value.surfaceReceipt = { channelId: id, surfaceKind: "dm" }
    value.messages = []
    value.selection = { reason: "tail", anchorMessageId: null }
    value.readState = { ...value.readState, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
    value.newBoundary = { afterSeq: 0, target: null }
    value.page = { ...value.page, olderCursor: null, hasMoreOlder: false, latestSeq: 0 }
    await seedConversationEntry(owner.client, value)
  }
  return owner
}

describe("real DmView accepted send UI lifecycle", () => {
  it.each(["error", "missing"] as const)("keeps a settled %s identity distinct from a pending name and recovers from canonical data", async outcome => {
    const owner = await createDmOwner()
    const profile = profileSchema.parse(communityRowData(owner.registry.collections.profiles.get("peer")))
    mocks.identity = false
    mocks.identityError = outcome === "error"
    mocks.identitySettled = outcome === "missing"
    await act(async () => owner.registry.collections.profiles.utils.writeDelete("peer"))
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    const retained = screen.getByRole("button", { name: "Retry" })
    expect(screen.getByTestId("pending-peer-title")).toHaveAttribute("data-title-state", "unavailable")
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument()
    await act(async () => owner.registry.collections.profiles.utils.writeUpsert({ ...profile, name: "Direct message" }))
    await waitFor(() => expect(screen.getByTestId("resolved-peer-title")).toHaveTextContent("Direct message"))
    expect(screen.getByRole("button", { name: "Retry" })).toBe(retained)
    expect(mocks.api).not.toHaveBeenCalled()
    view.unmount()
  })

  it.each(["Recovered peer", "Direct message"])("retains qualified messages while the known peer waits for canonical name %s", async name => {
    const owner = await createDmOwner()
    const profile = profileSchema.parse(communityRowData(owner.registry.collections.profiles.get("peer")))
    mocks.identity = false
    await act(async () => owner.registry.collections.profiles.utils.writeDelete("peer"))
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    const retained = screen.getByRole("button", { name: "Retry" })
    expect(screen.getByTestId("pending-peer-title")).toBeInTheDocument()
    expect(screen.queryByTestId("resolved-peer-title")).toBeNull()
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument()
    await act(async () => owner.registry.collections.profiles.utils.writeUpsert({ ...profile, name }))
    await waitFor(() => expect(screen.getByTestId("resolved-peer-title")).toHaveTextContent(name))
    expect(screen.queryByTestId("pending-peer-title")).toBeNull()
    expect(screen.getByRole("button", { name: "Retry" })).toBe(retained)
    expect(mocks.api).not.toHaveBeenCalled()
    view.unmount()
  })

  it.each(["Peer", "Direct message"])("uses the matching directory name %s while its canonical profile is absent", async name => {
    const owner = await createDmOwner()
    mocks.identityName = name
    mocks.identityError = true
    await act(async () => owner.registry.collections.profiles.utils.writeDelete("peer"))
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    expect(screen.queryByTestId("pending-peer-title")).toBeNull()
    expect(screen.getByTestId("resolved-peer-title")).toHaveTextContent(name)
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument()
    expect(mocks.api).not.toHaveBeenCalled()
    view.unmount()
  })

  it("keeps the known peer header and composer skeleton until its owned window is ready", async () => {
    const owner = await createDmOwner()
    mocks.windowBlocked = true
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    expect(view.container.querySelector("header")).not.toBeNull()
    expect(screen.getByTestId("composer-pending")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull()
    expect(mocks.list.mock.lastCall?.[0].onRetry).toBeUndefined()
    expect(mocks.list.mock.lastCall?.[0]).toMatchObject({ initialScrollReady: true, positionDataState: "pending" })
    expect(mocks.api).not.toHaveBeenCalled()
    mocks.windowBlocked = false
    view.rerender(React.createElement(DmView, { dmId: "dm_1" }))
    expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument()
    expect(screen.queryByTestId("composer-pending")).toBeNull()
    view.unmount()
  })

  it("keeps qualified messages when peer identity is absent and restricts sends until the peer relationship is known", async () => {
    const owner = await createDmOwner()
    mocks.identity = false
    await act(async () => {
      owner.registry.collections.profiles.utils.writeDelete("peer")
      owner.registry.collections.channelMemberships.utils.writeDelete("dm_1:peer:access")
    })
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    const retained = screen.getByRole("button", { name: "Retry" })
    expect(screen.getByTestId("pending-peer")).toBeInTheDocument()
    expect(mocks.list.mock.lastCall?.[0].messages).toHaveLength(1)
    expect(mocks.list.mock.lastCall?.[0].onRetry).toBeUndefined()
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull()
    await act(async () => owner.registry.collections.channelMemberships.utils.writeUpsert({ id: "dm_1:peer:access", channelId: "dm_1", userId: "peer", relation: "access", source: "added" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument())
    expect(mocks.list.mock.lastCall?.[0].channel).toBe("Direct message")
    expect(screen.getByRole("button", { name: "Retry" })).toBe(retained)
    expect(mocks.api).not.toHaveBeenCalled()
    view.unmount()
  })

  it("keeps cached DM messages mounted on ConversationSurface when peer identity is absent while navigation is blocked", async () => {
    const owner = await createDmOwner()
    mocks.identity = false
    mocks.windowBlocked = true
    await act(async () => {
      owner.registry.collections.profiles.utils.writeDelete("peer")
      owner.registry.collections.channelMemberships.utils.writeDelete("dm_1:peer:access")
    })
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    const retained = screen.getByRole("button", { name: "Retry" })
    expect(screen.getByTestId("pending-peer")).toBeInTheDocument()
    expect(screen.getByTestId("composer-pending")).toBeInTheDocument()
    expect(mocks.list.mock.lastCall?.[0].messages).toHaveLength(1)
    mocks.windowBlocked = false
    await act(async () => owner.registry.collections.channelMemberships.utils.writeUpsert({ id: "dm_1:peer:access", channelId: "dm_1", userId: "peer", relation: "access", source: "added" }))
    view.rerender(React.createElement(DmView, { dmId: "dm_1" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument())
    expect(screen.getByRole("button", { name: "Retry" })).toBe(retained)
    view.unmount()
  })

  it("keeps a known blocked peer hidden even when its presentation profile is missing", async () => {
    const owner = await createDmOwner()
    mocks.identity = false
    mocks.blocked = true
    await act(async () => owner.registry.collections.profiles.utils.writeDelete("peer"))
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    expect(mocks.list).not.toHaveBeenCalled()
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull()
    expect(screen.getByText("You blocked this user.")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Unblock" })).toBeInTheDocument()
    expect(mocks.api).not.toHaveBeenCalled()
    view.unmount()
  })

  it("passes a fresh same-DM position attempt and route activity to the retained message list", async () => {
    const owner = await createDmOwner()
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    mocks.positionEntry = {}
    const first = mocks.positionEntry
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    expect(mocks.list.mock.lastCall?.[0]).toMatchObject({ positionEntry: first, active: true, positioningActive: true, positionDataState: "ready" })
    view.rerender(React.createElement(DmView, { dmId: "dm_1", routeCommitted: false }))
    expect(mocks.list.mock.lastCall?.[0]).toMatchObject({ positionEntry: first, active: false, positioningActive: true })
    view.rerender(React.createElement(DmView, { dmId: "dm_1", routeCommitted: true }))
    expect(mocks.list.mock.lastCall?.[0]).toMatchObject({ active: true, positioningActive: true })
    expect(mocks.list.mock.lastCall?.[0].positionEntry).toBe(first)
    mocks.positionEntry = {}
    view.rerender(React.createElement(DmView, { dmId: "dm_1" }))
    expect(mocks.list.mock.lastCall?.[0].positionEntry).toBe(mocks.positionEntry)
    expect(mocks.list.mock.lastCall?.[0].positionEntry).not.toBe(first)
    view.unmount()
  })
  it.each(["send", "retry"] as const)("continues %s after target view retires and keeps publication in its original channel", async action => {
    const owner = await createDmOwner()
    owner.runtime.messageStream.actions.accept({ kind: "dm", id: "dm_1" }, { nonce: "retry_nonce", tempId: "temp_retry", message: { type: "chat", authorId: "u_me", content: "retry" }, localUploads: [] })
    owner.runtime.messageStream.actions.dispatch({ kind: "dm", id: "dm_1" }, { type: "postFail", nonce: "retry_nonce" })
    let finish!: (value: unknown) => void
    mocks.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    await act(async () => screen.getByRole("button", { name: action === "send" ? "Send" : "Retry" }).click())
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce())
    const [, options] = mocks.api.mock.calls[0]
    const body = JSON.parse(options.body)
    expect(mocks.api.mock.calls[0][0]).toBe("/api/community/channels/dm_1/messages")
    view.rerender(React.createElement(DmView, { dmId: "dm_2" }))
    expect(options.signal.aborted).toBe(false)
    await act(async () => finish(posted(body)))
    await waitFor(() => expect(owner.registry.collections.messages.get("confirmed")?.channelId).toBe("dm_1"))
    expect(mocks.api).toHaveBeenCalledOnce()
    view.unmount()
  })
  it.each(["send", "retry"] as const)("allows a current %s callback after real confirmation", async action => {
    const owner = await createDmOwner()
    owner.runtime.messageStream.actions.accept({ kind: "dm", id: "dm_1" }, { nonce: "retry_nonce", tempId: "temp_retry", message: { type: "chat", authorId: "u_me", content: "retry" }, localUploads: [] })
    owner.runtime.messageStream.actions.dispatch({ kind: "dm", id: "dm_1" }, { type: "postFail", nonce: "retry_nonce" })
    mocks.api.mockImplementationOnce((_path: string, options: { body: string }) => Promise.resolve(posted(JSON.parse(options.body))))
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    await act(async () => screen.getByRole("button", { name: action === "send" ? "Send" : "Retry" }).click())
    await waitFor(() => expect(owner.registry.collections.messages.get("confirmed")?.channelId).toBe("dm_1"))
    expect(mocks.api).toHaveBeenCalledOnce()
    view.unmount()
  })

  it("submits DM decision card replies optimistically before POST settles", async () => {
    const owner = await createDmOwner()
    let finish!: (value: unknown) => void
    mocks.api.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    const listProps = mocks.list.mock.lastCall?.[0] as {
      onSubmitDecisionCard?: (messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null; queued?: boolean }>
    }
    expect(listProps.onSubmitDecisionCard).toBeTypeOf("function")

    let receipt: { replyToId: string | null; queued?: boolean } | undefined
    await act(async () => {
      receipt = await listProps.onSubmitDecisionCard!("q_dm_1", "Confirm rollout: Yes", "dm-dc-nonce")
    })
    expect(receipt).toEqual({ replyToId: "q_dm_1", queued: true })
    expect(
      owner.runtime.messageStream.actions.getRetryPayload({ kind: "dm", id: "dm_1" }, "dm-dc-nonce")?.message,
    ).toMatchObject({ content: "Confirm rollout: Yes", replyTo: { id: "q_dm_1" } })

    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce())
    const [, options] = mocks.api.mock.calls[0]
    const body = JSON.parse(options.body)
    expect(body).toMatchObject({ content: "Confirm rollout: Yes", replyToId: "q_dm_1", nonce: "dm-dc-nonce" })

    await act(async () => finish(posted(body)))
    await waitFor(() => expect(owner.registry.collections.messages.get("confirmed")?.channelId).toBe("dm_1"))
    view.unmount()
  })

  it("emits decision_card.respond (surface dm) on queued DM decision card error and retry without firing message.send, while ordinary DM sends emit message.send", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const analytics = captureAnalyticsBeaconEvents()
    const owner = await createDmOwner()
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    try {
      const listProps = mocks.list.mock.lastCall?.[0] as {
        onSubmitDecisionCard?: (messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null; queued?: boolean }>
      }
      mocks.api
        .mockRejectedValueOnce(Object.assign(new Error("unavailable"), { status: 503 }))
        .mockImplementationOnce((_path: string, options: { body: string }) => Promise.resolve(posted(JSON.parse(options.body))))
        .mockImplementationOnce((_path: string, options: { body: string }) => Promise.resolve(posted(JSON.parse(options.body))))

      await act(async () => {
        const receipt = await listProps.onSubmitDecisionCard!("q_dm_1", "Confirm rollout: Yes", "retry_nonce")
        expect(receipt).toEqual({ replyToId: "q_dm_1", queued: true })
      })
      await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(1))
      await waitFor(() => {
        expect(
          owner.runtime.messageStream.actions.getRetryPayload({ kind: "dm", id: "dm_1" }, "retry_nonce")
            ?.analyticsOperation,
        ).toBe("decision_card.respond")
      })
      // useDmMessages is mocked here, so acceptMessageIntent arms message.send_optimistic without finishing prematurely.
      expect(peekAnalyticsTimerToken("message.send_optimistic", "dm_1")).toBeGreaterThan(0)
      cancelAnalyticsTimer("message.send_optimistic")
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "decision_card.respond", "dm", "error", "http_503"],
      ])

      await act(async () => screen.getByRole("button", { name: "Retry" }).click())
      await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(owner.registry.collections.messages.get("confirmed")?.channelId).toBe("dm_1"))
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "decision_card.respond", "dm", "ok", ""],
      ])

      await act(async () => screen.getByRole("button", { name: "Send" }).click())
      await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(3))
      expect(peekAnalyticsTimerToken("message.send_optimistic", "dm_1")).toBeGreaterThan(0)
      cancelAnalyticsTimer("message.send_optimistic")
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "message.send", "dm", "ok", ""],
      ])
    } finally {
      cancelAnalyticsTimer("message.send_optimistic")
      view.unmount()
      analytics.restore()
    }
  })

  it("keeps MessageList callback references stable across DmView rerenders", async () => {
    const owner = await createDmOwner()
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    const firstProps = mocks.list.mock.lastCall?.[0] as {
      onOpenProfile?: unknown
      onOpenThread?: unknown
      onOpenContextId?: unknown
    }
    view.rerender(React.createElement(DmView, { dmId: "dm_1" }))
    const secondProps = mocks.list.mock.lastCall?.[0] as {
      onOpenProfile?: unknown
      onOpenThread?: unknown
      onOpenContextId?: unknown
    }
    expect(secondProps.onOpenProfile).toBe(firstProps.onOpenProfile)
    expect(secondProps.onOpenThread).toBe(firstProps.onOpenThread)
    expect(secondProps.onOpenContextId).toBe(firstProps.onOpenContextId)
    view.unmount()
  })

  it("preserves replyTo.seq on explicit reply and inferred quote reply in DmView", async () => {
    const owner = await createDmOwner()
    mocks.api.mockImplementation((_path: string, options: { body: string }) =>
      Promise.resolve(posted(JSON.parse(options.body))),
    )
    const wrapper = ({ children }: PropsWithChildren) =>
      React.createElement(
        CommunityTestProvider,
        { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true },
        children,
      )
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    const composerProps = mocks.composer.mock.lastCall?.[0] as {
      onAcceptSend: (text: string, a?: unknown, m?: unknown, meta?: { inferredReplyToId?: string }) => boolean
    }
    await act(async () => {
      const ok = composerProps.onAcceptSend("inferred quote", undefined, undefined, {
        inferredReplyToId: "failed",
      })
      expect(ok).toBe(true)
    })
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce())
    const sentBody = JSON.parse(mocks.api.mock.calls[0][1].body)
    expect(sentBody).toMatchObject({ content: "inferred quote", replyToId: "failed" })

    const listProps = mocks.list.mock.lastCall?.[0] as { onReply?: (id: string) => void }
    act(() => listProps.onReply?.("failed"))
    expect(mocks.composer.mock.lastCall?.[0]?.replyingTo).toMatchObject({ id: "failed", seq: 7 })
    view.unmount()
  })
})

describe("DM initial responsive Back admission", () => {
  it("includes the mobile Back control in server markup before breakpoint effects", async () => {
    mocks.breakpoint = "unknown"
    const owner = await createDmOwner()
    const markup = renderToString(React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true },
      React.createElement(DmView, { dmId: "dm_1" })))
    expect(markup).toContain('aria-label="Back"')
  })
  it.each(["unknown", "mobile", "desktop"])("leaves Back display to its native responsive component while breakpoint is %s", async breakpoint => {
    mocks.breakpoint = breakpoint
    const owner = await createDmOwner()
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument()
    view.unmount()
  })
})

describe("DM unified loading ownership", () => {
  it("keeps ConversationSurface in loading skeleton during dmIdentityPending without flashing error or composer", async () => {
    const owner = await createDmOwner()
    mocks.identity = false
    mocks.failed = false
    mocks.initialDisplayReady = false
    mocks.windowBlocked = true
    mocks.canRead = false
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_unknown" }), { wrapper })
    try {
      const surface = view.container.querySelector('[data-slot="community-conversation-surface"]')
      expect(surface).not.toBeNull()
      expect(surface).toHaveAttribute("aria-busy", "true")
      expect(screen.getByTestId("pending-peer")).toBeInTheDocument()
      expect(screen.getByTestId("composer-pending")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull()
      expect(mocks.list.mock.lastCall?.[0]).toMatchObject({ loading: true })
    } finally {
      view.unmount()
    }
  })

  it("keeps ConversationSurface in loading skeleton during dmFullFramePending while dms are loading", async () => {
    const owner = await createDmOwner()
    mocks.identity = false
    mocks.dmsLoading = true
    mocks.failed = false
    mocks.initialDisplayReady = false
    mocks.windowBlocked = false
    mocks.canRead = false
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_unknown" }), { wrapper })
    try {
      const surface = view.container.querySelector('[data-slot="community-conversation-surface"]')
      expect(surface).not.toBeNull()
      expect(surface).toHaveAttribute("aria-busy", "true")
      expect(screen.getByTestId("pending-peer")).toBeInTheDocument()
      expect(screen.getByTestId("composer-pending")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull()
      expect(mocks.list.mock.lastCall?.[0]).toMatchObject({ loading: true })
    } finally {
      view.unmount()
    }
  })

  it("keeps MessageList in loading state across !historyAllowed and messageBodyLoading on the same ConversationSurface", async () => {
    const owner = await createDmOwner()
    mocks.identity = true
    mocks.failed = false
    mocks.initialDisplayReady = false
    mocks.canRead = false
    mocks.messagesLoading = true
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true }, children)
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    try {
      const surface = view.container.querySelector('[data-slot="community-conversation-surface"]')!
      expect(surface).toHaveAttribute("aria-busy", "true")
      expect(screen.getByTestId("resolved-peer-title")).toHaveTextContent("Peer")
      expect(screen.getByTestId("composer-pending")).toBeInTheDocument()
      expect(mocks.list.mock.lastCall?.[0]).toMatchObject({ loading: true })

      mocks.canRead = true
      view.rerender(React.createElement(DmView, { dmId: "dm_1" }))
      expect(view.container.querySelector('[data-slot="community-conversation-surface"]')).toBe(surface)
      expect(surface).toHaveAttribute("aria-busy", "true")
      expect(mocks.list.mock.lastCall?.[0]).toMatchObject({ loading: true })

      mocks.messagesLoading = false
      mocks.initialDisplayReady = true
      view.rerender(React.createElement(DmView, { dmId: "dm_1" }))
      expect(view.container.querySelector('[data-slot="community-conversation-surface"]')).toBe(surface)
      expect(surface).not.toHaveAttribute("aria-busy")
      expect(mocks.list.mock.lastCall?.[0]).toMatchObject({ loading: false })
      expect(screen.getByRole("button", { name: "Send" })).toBeInTheDocument()
    } finally {
      view.unmount()
    }
  })

  it(
    "R6-R2 P2-1: cold deep-link DmView derives peerKind fail-closed across own, friend, non-friend, and blocked bots",
    async () => {
    const owner = await createDmOwner()
    const baseProfile = profileSchema.parse(communityRowData(owner.registry.collections.profiles.get("peer")))
    mocks.identity = false
    mocks.failed = false
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(
      CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true },
      children,
    )

    // 1. Non-friend external bot -> human.
    await act(async () => owner.registry.collections.profiles.utils.writeUpsert({
      ...baseProfile, kind: "bot", ownerUserId: "u_other",
    }))
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    try {
      await waitFor(() => expect(view.container.querySelector("header")).toHaveAttribute("data-peer-kind", "human"))

      // 2. Accepted unblocked friend bot -> bot.
      mocks.friend = true
      view.rerender(React.createElement(DmView, { dmId: "dm_1" }))
      await waitFor(() => expect(view.container.querySelector("header")).toHaveAttribute("data-peer-kind", "bot"))

      // 3. Blocked bot (even if still present in stale friends list) -> human.
      mocks.blocked = true
      view.rerender(React.createElement(DmView, { dmId: "dm_1" }))
      await waitFor(() => expect(view.container.querySelector("header")).toHaveAttribute("data-peer-kind", "human"))

      // 4. Viewer-owned bot -> bot.
      mocks.friend = false
      mocks.blocked = false
      await act(async () => owner.registry.collections.profiles.utils.writeUpsert({
        ...baseProfile, kind: "bot", ownerUserId: "u_me",
      }))
      view.rerender(React.createElement(DmView, { dmId: "dm_1" }))
      await waitFor(() => expect(view.container.querySelector("header")).toHaveAttribute("data-peer-kind", "bot"))
    } finally {
      view.unmount()
    }
  })

  it("starts anchor.jump analytics timer when jumping to a DM message seq", async () => {
    cancelAnalyticsTimer("anchor.jump")
    const owner = await createDmOwner()
    const wrapper = ({ children }: PropsWithChildren) => React.createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, userId: "u_me", retainOwner: true },
      children,
    )
    const view = render(React.createElement(DmView, { dmId: "dm_1" }), { wrapper })
    try {
      const arg = mocks.seqContext.mock.lastCall?.[0] as { setContextSeq: (seq: number | null) => void }
      act(() => arg.setContextSeq(42))
      expect(peekAnalyticsTimerToken("anchor.jump")).toBeGreaterThan(0)
      cancelAnalyticsTimer("anchor.jump")
    } finally {
      view.unmount()
    }
  })
})
