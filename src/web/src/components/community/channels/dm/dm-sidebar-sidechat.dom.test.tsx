import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity, renderCommunityHook } from "@/test/community-owner-harness"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { dmListRowFixture } from "@/test/community-resource-fixtures"
import {
  COMMUNITY_RESOURCE_CONTRACT_VERSION, CommunityChannelResourceSchema, CommunityThreadsReadSchema, type BotCloneSummary,
} from "@alook/shared"
import { captureCommunityLiveSnapshotToken, ingestDms, publishCommunityForumFeed } from "@/lib/community-db/sync"
import type { DM } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { DmSidebar } from "./dm-sidebar"
import { isNavigableSidechatId } from "./dm-sidebar-bot-tasks"
import { ChannelHeader } from "../channel-header"
import { toast } from "sonner"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/client")>()),
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

const NOW = "2026-12-25T02:00:00.000Z"
const makeBotDm = (overrides: Partial<DM> = {}): DM => ({
  id: "dm-alli", userId: "bot-alli", peerKind: "bot", kind: "dm", name: "Alli",
  discriminator: "6011", avatar: "A", avatarVersion: 1, status: "online", preview: "Ready",
  ...overrides,
})
const makeTask = (overrides: Partial<BotCloneSummary> = {}): BotCloneSummary => ({
  id: "ch-live-1", purpose: "Fix OAuth callback", status: "working",
  createdAt: NOW, workingSince: NOW, backend: "codex-cli", model: "gpt-5.4",
  ...overrides,
})
const makeChannelRow = (id: string, name: string | null, parentChannelId = "dm-alli", extra: Record<string, unknown> = {}) => ({
  id, serverId: null, categoryId: null, name, type: "thread" as const, topic: "", position: 0,
  parentChannelId, parentMessageId: null, creatorId: "viewer", messageCount: 2,
  archived: false, muted: false, lastMessageAt: NOW, createdAt: NOW, tags: [], pending: false,
  ...extra,
})
const makeThreadsRead = (dmId: string, threads: Array<{ id: string; name: string | null }>) => CommunityThreadsReadSchema.parse({
  contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
  channelId: dmId,
  channel: CommunityChannelResourceSchema.parse(makeChannelRow(dmId, null, null as unknown as string, { type: "dm" })),
  threads: threads.map((t) => CommunityChannelResourceSchema.parse(makeChannelRow(t.id, t.name, dmId))),
  included: { messages: [], profiles: [], members: [], tags: [], participantCounts: [] },
  page: { nextCursor: null, hasMore: false },
})

afterEach(() => { apiFetchMock.mockReset(); vi.mocked(toast.error).mockClear() })

describe("DM sidebar pure-reuse sidechats", () => {
  it("renders default-visible + on owned bots, hides empty chevron, creates via POST /channels, and handles errors", async () => {
    const onPickDm = vi.fn()
    const dm = makeBotDm()
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const view = renderCommunity(
      <DmSidebar dms={[dm]} activeDm={null} onPickDm={onPickDm} onShowFriends={vi.fn()} />,
    )
    await act(async () => {
      await registry.collections.profiles.utils.writeInsert({
        id: "bot-alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 1,
        kind: "bot", ownerUserId: "viewer", presence: "online",
      })
    })
    const addBtn = screen.getByTestId(tid.dmBotSidechatNew("bot-alli"))
    expect(screen.queryByTestId(tid.dmBotTasksToggle("bot-alli"))).toBeNull()
    expect(view.container.textContent?.toLowerCase()).not.toMatch(/clone|daemon/)

    apiFetchMock.mockResolvedValueOnce(CommunityChannelResourceSchema.parse(makeChannelRow("ch-new-1", "New chat", "dm-alli")))
    fireEvent.click(addBtn)
    await waitFor(() => expect(onPickDm).toHaveBeenCalledWith("ch-new-1"))
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/channels", expect.objectContaining({
      method: "POST", body: JSON.stringify({ type: "thread", parentChannelId: "dm-alli", name: "New chat" }),
    }))

    apiFetchMock.mockRejectedValueOnce(new Error("boom"))
    fireEvent.click(addBtn)
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
  })

  it("merges live + historical sidechats, distinguishes navigable vs offline c_<16hex>, prunes ghosts, and isolates unread", async () => {
    const onPickDm = vi.fn()
    const dm = makeBotDm({ hasSidechats: true })
    apiFetchMock.mockResolvedValue(makeThreadsRead("dm-alli", [
      { id: "ch-live-1", name: "New chat" },
      { id: "ch-hist-1", name: "Older topic" },
    ]))
    const groupDm: DM = {
      id: "gdm-1", userId: "gdm-1", kind: "group_dm", name: "Crew",
      discriminator: "0000", avatar: "C", avatarVersion: 1, status: "online", preview: "Hi",
    }
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const client = registry.queryClient
    const view = renderCommunity(
      <DmSidebar dms={[dm, groupDm]} activeDm="dm-alli" onPickDm={onPickDm} onShowFriends={vi.fn()} />,
    )
    await act(async () => {
      await registry.collections.profiles.utils.writeInsert({
        id: "bot-alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 1,
        kind: "bot", ownerUserId: "viewer", presence: "online",
      })
      ingestDms(registry, {
        conversations: [dmListRowFixture({
          id: "dm-alli", userId: "bot-alli", name: "Alli", discriminator: "6011",
          avatar: "A", status: "online", preview: "",
        })],
      })
      await registry.collections.channels.utils.writeInsert([
        makeChannelRow("ch-ghost-1", "Deleted ghost"),
        makeChannelRow("ch-hist-1", "Older topic"),
      ])
      await registry.collections.attentionScopes.utils.writeInsert([
        {
          scopeId: "ch-hist-1", serverId: null, channelId: "ch-hist-1",
          parentChannelId: "dm-alli", ordinaryUnread: true, passiveUnread: false,
          attentionCount: 0, unreadCount: 1, lastUnreadSeq: 3, lastAttentionSeq: 0,
        },
        {
          scopeId: "th-gdm-1", serverId: null, channelId: "th-gdm-1",
          parentChannelId: "gdm-1", ordinaryUnread: true, passiveUnread: false,
          attentionCount: 0, unreadCount: 1, lastUnreadSeq: 2, lastAttentionSeq: 0,
        },
      ])
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([{
        botId: "bot-alli", machineId: "m1", online: true, state: "working",
        clones: [
          makeTask({ id: "ch-live-1", purpose: "Fix OAuth callback" }),
          makeTask({ id: "c_0123456789abcdef", purpose: "Offline task", status: "idle", model: null }),
        ],
      }], [])
    })

    // Collapsed owned bot shows aggregated child unread dot even while parent DM is active
    expect(screen.getByTestId(tid.dmRow("dm-alli")).querySelector('[data-slot="dm-sidebar-unread-indicator"]')).not.toBeNull()
    // Active Group DM row with unread child thread must NOT suppress active or show unread dot (P1 #9)
    view.rerender(<DmSidebar dms={[dm, groupDm]} activeDm="gdm-1" onPickDm={onPickDm} onShowFriends={vi.fn()} />)
    expect(screen.getByTestId(tid.dmRow("gdm-1")).querySelector('[data-slot="dm-sidebar-unread-indicator"]')).toBeNull()
    view.rerender(<DmSidebar dms={[dm, groupDm]} activeDm="dm-alli" onPickDm={onPickDm} onShowFriends={vi.fn()} />)

    // Expand chevron -> fetches GET /threads, merges live + historical, prunes ghost row!
    // Default persisted "New chat" placeholder does NOT clobber live task.purpose (P1 #10)!
    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    await waitFor(() => expect(screen.queryByTestId(tid.dmBotTasksRow("ch-ghost-1"))).toBeNull())
    expect(screen.getByRole("region", { name: "Chats" })).toBeInTheDocument()
    expect(screen.getByTestId(tid.dmBotTasksRow("ch-live-1")).tagName).toBe("BUTTON")
    expect(screen.getByTestId(tid.dmBotTasksRow("ch-live-1"))).toHaveTextContent("Fix OAuth callback")
    expect(screen.getByTestId(tid.dmBotTasksRow("c_0123456789abcdef")).tagName).toBe("DIV")
    expect(isNavigableSidechatId("ch-live-1")).toBe(true)
    expect(isNavigableSidechatId("c_0123456789abcdef")).toBe(false)
    expect(isNavigableSidechatId("")).toBe(false)
    expect(isNavigableSidechatId("   ")).toBe(false)

    // Historical row shows unread dot + font-medium, idle offline row uses font-normal (P1 #8)
    const histRow = screen.getByTestId(tid.dmBotTasksRow("ch-hist-1"))
    expect(histRow.querySelector('[data-slot="dm-bot-tasks-purpose"]')?.className).toContain("font-medium")
    const offlinePurpose = screen
      .getByTestId(tid.dmBotTasksRow("c_0123456789abcdef"))
      .querySelector('[data-slot="dm-bot-tasks-purpose"]')
    expect(offlinePurpose?.className).toContain("font-normal")
    expect(histRow.querySelector('[data-slot="dm-bot-sidechat-unread"]')).not.toBeNull()
    expect(histRow.querySelector('[data-slot="dm-bot-task-meta"]')).toBeNull()
    expect(screen.getByTestId(tid.dmRow("dm-alli")).querySelector('[data-slot="dm-sidebar-unread-indicator"]')).toBeNull()
    fireEvent.click(histRow)
    expect(onPickDm).toHaveBeenCalledWith("ch-hist-1")

    // Active sidechat auto-expands, sets aria-current="page", and hides unread dot on active row
    view.rerender(<DmSidebar dms={[dm]} activeDm="ch-hist-1" onPickDm={onPickDm} onShowFriends={vi.fn()} />)
    expect(screen.getByTestId(tid.dmBotTasksRow("ch-hist-1"))).toHaveAttribute("aria-current", "page")
    expect(screen.getByTestId(tid.dmBotTasksRow("ch-hist-1")).querySelector('[data-slot="dm-bot-sidechat-unread"]')).toBeNull()
    // Explicit collapse while active works
    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    expect(screen.queryByTestId(tid.dmBotTasksFolder("bot-alli"))).toBeNull()

    // Direct publishCommunityForumFeed pruning check when hasMore: false
    const token = captureCommunityLiveSnapshotToken(client)
    const pruned = makeThreadsRead("dm-alli", [{ id: "ch-live-1", name: "Kept" }])
    await act(async () => {
      publishCommunityForumFeed(client, "dm-alli", { ...pruned, included: { ...pruned.included, previews: [] } }, { token })
    })
    expect(registry.collections.channels.get("ch-hist-1")).toBeUndefined()
    expect(registry.collections.channels.get("ch-live-1")?.name).toBe("Kept")
  })

  it("renders ChannelHeader secondaryTopic with Bot Name, Untitled placeholder, and non-empty topic rename dialog", async () => {
    const onRename = vi.fn(async () => {})
    const view = renderCommunity(
      <ChannelHeader
        channel="Alli" kind="thread" rightPanel={null} onToggle={vi.fn()}
        secondaryTopic={{ value: "", placeholder: "Untitled" }}
        allowFreeformRename renameValue="" renameTitle="Rename chat" onRename={onRename}
      />,
    )
    expect(view.container.querySelector('[data-slot="channel-header-title"]')?.textContent).toBe("Alli")
    const topicBtn = view.container.querySelector<HTMLButtonElement>('[data-slot="channel-header-topic"]')!
    expect(topicBtn.textContent).toBe("Untitled")
    expect(topicBtn).toHaveAttribute("aria-label", "Edit topic: Untitled")
    fireEvent.click(topicBtn)
    const input = await screen.findByLabelText("Chat topic")
    fireEvent.change(input, { target: { value: "Fix OAuth" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(onRename).toHaveBeenCalledWith("Fix OAuth"))
  })

  it("re-measures connected virtualizer rows when orderKey changes", async () => {
    const { useVirtualizerOrderMeasure } = await import("@/hooks/community/virtualizer-react-options")
    const el = document.createElement("div")
    document.body.appendChild(el)
    const v = { measure: vi.fn(), measureElement: vi.fn(), elementsCache: new Map([["r1", el]]) } as never
    function Probe({ k }: { k: string }) { useVirtualizerOrderMeasure(v, k); return null }
    const view = renderCommunity(<Probe k="a" />)
    view.rerender(<Probe k="b" />)
    expect((v as { measure: ReturnType<typeof vi.fn> }).measure).toHaveBeenCalledOnce()
    expect((v as { measureElement: ReturnType<typeof vi.fn> }).measureElement).toHaveBeenCalledWith(el)
    el.remove()
  })
})
