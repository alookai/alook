import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { canonicalChannelRow } from "@/lib/community-db/schema"
import { upsertRows } from "@/lib/community-db/sync-internal"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { useMessageListController } from "./message-list-controller"
import { renderMessageListView } from "./message-list-view"
import type { ResolvedMessageListProps } from "./message-list-types"
import type { Msg } from "@/lib/community/models/message"

vi.mock("../composer/composer-accessory-rail", () => ({
  ComposerAccessoryRail: () => null,
  MessageSelectionFooter: () => null,
}))
vi.mock("../message-share-dialog", () => ({ MessageShareDialog: () => null }))
vi.mock("../forward-message-dialog", () => ({ ForwardMessageDialog: () => null }))

function makeMsg(overrides: Partial<Msg> = {}): Msg {
  return {
    id: "m1",
    type: "chat",
    authorId: "u1",
    authorName: "Alice",
    content: "Hello",
    createdAt: "2026-08-24T01:00:00.000Z",
    seq: 1,
    ...overrides,
  }
}

function Harness({
  messages,
  channelId = "ch_text",
  onDelete,
  onReady,
}: {
  messages: Msg[]
  channelId?: string
  onDelete: (id: string) => Promise<void>
  onReady: (api: { requestDeleteMessage: (id: string) => void }) => void
}) {
  const listProps: ResolvedMessageListProps = {
    channel: "general",
    channelId,
    messages,
    loading: false,
    variant: "channel",
    initialScrollReady: true,
    hoverCapable: true,
    onOpenThread: vi.fn(),
    onDelete,
  }
  const controller = useMessageListController(listProps)
  onReady({ requestDeleteMessage: controller.requestDeleteMessage })
  return renderMessageListView(listProps, controller, () => <div data-testid="rows" />)
}

describe("MessageList delete confirmation dialog", () => {
  const clients: QueryClient[] = []

  beforeAll(() => {
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver
    }
  })

  afterEach(() => {
    for (const qc of clients.splice(0)) {
      qc.clear()
    }
  })

  it("shows thread-deletion warning popup for messages with m.thread; Cancel aborts and Confirm deletes", async () => {
    const qc = new QueryClient()
    clients.push(qc)
    const onDelete = vi.fn(async () => undefined)
    let api!: { requestDeleteMessage: (id: string) => void }

    const view = render(
      <QueryClientProvider client={qc}>
        <Harness
          messages={[
            makeMsg({
              id: "m_threaded",
              thread: { id: "th_1", name: "Side thread", messageCount: 2 },
            }),
          ]}
          onDelete={onDelete}
          onReady={(next) => { api = next }}
        />
      </QueryClientProvider>,
    )

    act(() => api.requestDeleteMessage("m_threaded"))

    const dialog = view.getByRole("alertdialog", { name: "Delete message and thread?" })
    expect(dialog.textContent).toContain("permanently deletes this message and all replies in its thread")

    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(view.queryByRole("alertdialog")).toBeNull())
    expect(onDelete).not.toHaveBeenCalled()

    act(() => api.requestDeleteMessage("m_threaded"))
    fireEvent.click(view.getByRole("button", { name: "Delete message & thread" }))
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith("m_threaded"))
    await waitFor(() => expect(view.queryByRole("alertdialog")).toBeNull())
  })

  it("shows thread-deletion warning popup when an empty side thread exists only in canonical channel store", async () => {
    const qc = new QueryClient()
    clients.push(qc)
    const registry = createCommunityDbRegistry(qc, "u1")
    upsertRows(registry, "channels", [
      canonicalChannelRow(channelResourceFixture({
        id: "th_empty",
        serverId: "s1",
        type: "thread",
        name: "Empty thread",
        parentChannelId: "ch_text",
        parentMessageId: "m_empty_thread",
        messageCount: 0,
      })),
    ])

    const onDelete = vi.fn(async () => undefined)
    let api!: { requestDeleteMessage: (id: string) => void }

    const view = render(
      <QueryClientProvider client={qc}>
        <Harness
          messages={[makeMsg({ id: "m_empty_thread" })]}
          onDelete={onDelete}
          onReady={(next) => { api = next }}
        />
      </QueryClientProvider>,
    )

    act(() => api.requestDeleteMessage("m_empty_thread"))

    const dialog = view.getByRole("alertdialog", { name: "Delete message and thread?" })
    expect(dialog.textContent).toContain("all replies in its thread")
    expect(view.getByRole("button", { name: "Delete message & thread" })).toBeTruthy()
  })

  it("preserves exact existing confirmation copy for normal messages without a thread", async () => {
    const qc = new QueryClient()
    clients.push(qc)
    const onDelete = vi.fn(async () => undefined)
    let api!: { requestDeleteMessage: (id: string) => void }

    const view = render(
      <QueryClientProvider client={qc}>
        <Harness
          messages={[makeMsg({ id: "m_plain" })]}
          onDelete={onDelete}
          onReady={(next) => { api = next }}
        />
      </QueryClientProvider>,
    )

    act(() => api.requestDeleteMessage("m_plain"))

    const dialog = view.getByRole("alertdialog", { name: "Delete message?" })
    expect(dialog.textContent).toContain("This permanently deletes the message for everyone in this conversation.")
    fireEvent.click(view.getByRole("button", { name: "Delete message" }))
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith("m_plain"))
  })
})
