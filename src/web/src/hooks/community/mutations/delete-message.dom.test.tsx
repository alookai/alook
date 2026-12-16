import { createElement, memo, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import {
  channelResourceFixture,
  messageSeedFixture,
  serverDirectoryFixture,
} from "@/test/community-resource-fixtures"
import {
  captureCommunityLiveSnapshotToken,
  ingestMessages,
  ingestServerDetail,
  publishCommunityCreatedChannel,
  retireCommunityChannelReading,
} from "@/lib/community-db/sync"
import { applyChildThreadDeleteClientEffects } from "@/lib/community/ws/channel-scope-projection"
import { useMessageChannelController } from "@/components/community/messages/list/message-channel-controller-state"
import type { MessageChannelControllerProps } from "@/components/community/messages/list/message-channel-controller-types"
import { useDeleteMessage } from "./messages"
import { useToggleMark } from "./message-memberships"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/c/channels/srv-1/ch-public",
  useSearchParams: () => new URLSearchParams(),
}))

const api = vi.fn()
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => api(...args) }))

beforeEach(() => {
  api.mockReset()
})

async function createDeleteOwner() {
  const state = await createCommunityQueryOwner()
  ingestServerDetail(
    state.registry,
    serverDirectoryFixture({
      id: "srv-1",
      name: "Test Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: state.registry.accountId ?? "viewer",
      categories: [
        {
          id: "cat-1",
          name: "General",
          channels: [
            {
              id: "ch-public",
              name: "public-delete",
              active: false,
              unread: false,
              type: "text",
            },
          ],
        },
      ],
    }),
  )
  publishCommunityCreatedChannel(
    state.client,
    channelResourceFixture({
      id: "thr-child",
      serverId: "srv-1",
      name: "Side thread",
      type: "thread",
      parentChannelId: "ch-public",
      parentMessageId: "msg-threaded",
    }),
    { token: captureCommunityLiveSnapshotToken(state.client) },
  )
  ingestMessages(
    state.registry,
    "ch-public",
    messageSeedFixture("ch-public", [
      {
        id: "msg-threaded",
        type: "chat",
        seq: 1,
        content: "Threaded parent",
        thread: {
          id: "thr-child",
          name: "Side thread",
          messageCount: 1,
          lastMessageAt: "2026-10-22T09:00:00Z",
          archived: false,
        },
      },
    ]),
  )
  function Wrapper({ children }: PropsWithChildren) {
    return createElement(CommunityTestProvider, { ...state, retainOwner: true }, children)
  }
  const view = renderHook(useDeleteMessage, { wrapper: Wrapper })
  return { ...state, view }
}

describe("useDeleteMessage channel-scoped snapshot token", () => {
  it("completes cleanly when cascading child-thread CHANNEL_DELETE fences the child thread mid-request", async () => {
    const state = await createDeleteOwner()
    let resolveDelete!: () => void
    api.mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          resolveDelete = done
        }),
    )

    let pending!: Promise<void>
    act(() => {
      pending = state.view.result.current.mutateAsync({
        channelId: "ch-public",
        messageId: "msg-threaded",
      })
    })
    await waitFor(() => expect(api).toHaveBeenCalledOnce())

    // Simulate WS community:channel.delete for the cascaded child thread arriving
    // before the DELETE HTTP 204 resolves.
    act(() => {
      applyChildThreadDeleteClientEffects(state.client, {
        channelId: "thr-child",
        parentChannelId: "ch-public",
        serverId: "srv-1",
      })
    })

    await act(async () => {
      resolveDelete()
      await pending
    })

    expect(state.registry.collections.channels.has("thr-child")).toBe(false)
    expect(state.registry.collections.messages.get("msg-threaded")).toMatchObject({
      content: "",
      deletedAt: expect.any(String),
      thread: undefined,
    })
  })

  it("still aborts when the target channel's own access scope is fenced mid-request", async () => {
    const state = await createDeleteOwner()
    let resolveDelete!: () => void
    api.mockImplementationOnce(
      () =>
        new Promise<void>((done) => {
          resolveDelete = done
        }),
    )

    let pending!: Promise<unknown>
    act(() => {
      pending = state.view.result.current
        .mutateAsync({
          channelId: "ch-public",
          messageId: "msg-threaded",
        })
        .catch((error: unknown) => error)
    })
    await waitFor(() => expect(api).toHaveBeenCalledOnce())

    act(() => {
      retireCommunityChannelReading(state.registry, "ch-public", {
        reason: "resource-deleted",
        serverId: "srv-1",
      })
    })

    await act(async () => {
      resolveDelete()
      expect(await pending).toMatchObject({ name: "AbortError" })
    })
  })

  it("keeps useToggleMark, useDeleteMessage, and messageActions referentially stable so memo rows skip off-screen tail appends", async () => {
    const state = await createDeleteOwner()
    function Wrapper({ children }: PropsWithChildren) {
      return createElement(CommunityTestProvider, { ...state, retainOwner: true }, children)
    }

    const hookView = renderHook(() => ({
      toggleMark: useToggleMark(),
      deleteMutation: useDeleteMessage(),
    }), { wrapper: Wrapper })
    const firstToggleMark = hookView.result.current.toggleMark
    const firstDeleteMutation = hookView.result.current.deleteMutation
    const firstDeleteMutate = firstDeleteMutation.mutate
    const firstDeleteMutateAsync = firstDeleteMutation.mutateAsync
    hookView.rerender()
    expect(hookView.result.current.toggleMark).toBe(firstToggleMark)
    expect(hookView.result.current.deleteMutation).toBe(firstDeleteMutation)
    expect(hookView.result.current.deleteMutation.mutate).toBe(firstDeleteMutate)
    expect(hookView.result.current.deleteMutation.mutateAsync).toBe(firstDeleteMutateAsync)
    hookView.unmount()

    let memoRowRenders = 0
    const MemoRow = memo(function MemoRow(props: {
      messageId: string
      onMark: (id: string) => void
      onDelete: (id: string) => void
      onReply: (id: string) => void
    }) {
      memoRowRenders += 1
      return createElement("div", { "data-row-id": props.messageId })
    })

    const observedActions: Array<ReturnType<typeof useMessageChannelController>["messageActions"]> = []
    const onOpenThread = vi.fn()
    const onOpenPinned = vi.fn()
    const resolveUserName = (id: string) => id
    const uiHandlers = {}
    const viewer = { id: state.registry.accountId ?? "viewer", name: "Viewer", avatar: "V" }
    const pinned: MessageChannelControllerProps["feed"]["pinned"] = []

    function Harness({ feed }: { feed: MessageChannelControllerProps["feed"] }) {
      const controller = useMessageChannelController({
        channelId: "ch-public",
        serverId: "srv-1",
        serverParam: "srv-1",
        channelName: "public",
        viewer,
        feed,
        uiHandlers,
        onOpenThread,
        onOpenPinned,
        resolveUserName,
      })
      observedActions.push(controller.messageActions)
      return createElement(MemoRow, {
        messageId: "msg-threaded",
        onMark: controller.messageActions.onMark,
        onDelete: controller.messageActions.onDelete,
        onReply: controller.messageActions.onReply,
      })
    }

    const baseMessages = [
      { id: "msg-threaded", seq: 1, type: "chat" as const, authorName: "Alice", content: "first" },
    ]
    const initialFeed = {
      messages: baseMessages,
      pinned,
      isError: false,
      navigationBlocked: false,
    } as MessageChannelControllerProps["feed"]

    const view = render(createElement(Harness, { feed: initialFeed }), { wrapper: Wrapper })
    expect(memoRowRenders).toBe(1)

    const appendedFeed = {
      ...initialFeed,
      messages: [
        ...baseMessages,
        { id: "msg-tail-2", seq: 2, type: "chat" as const, authorName: "Bob", content: "off-screen tail" },
      ],
    } as MessageChannelControllerProps["feed"]
    view.rerender(createElement(Harness, { feed: appendedFeed }))

    expect(observedActions.length).toBeGreaterThanOrEqual(2)
    expect(observedActions.at(-1)).toBe(observedActions[0])
    expect(memoRowRenders).toBe(1)
    view.unmount()
  })
})
