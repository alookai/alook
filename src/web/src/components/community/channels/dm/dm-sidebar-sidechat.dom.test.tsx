import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity, renderCommunityHook } from "@/test/community-owner-harness"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { dmListRowFixture } from "@/test/community-resource-fixtures"
import {
  COMMUNITY_RESOURCE_CONTRACT_VERSION, CommunityChannelResourceSchema, CommunityThreadsReadSchema, type BotCloneSummary,
} from "@alook/shared"
import {
  captureCommunityLiveSnapshotToken, ingestDms, projectCommunityWsEventToDb, publishCommunityForumFeed,
} from "@/lib/community-db/sync"
import { handleChannelEvent } from "@/lib/community/ws/structure-tree-events"
import { communityKeys } from "@/lib/query-keys"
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
const makeBotDm = (o: Partial<DM> = {}): DM => ({
  id: "dm-alli", userId: "bot-alli", peerKind: "bot", kind: "dm", name: "Alli",
  discriminator: "6011", avatar: "A", avatarVersion: 1, status: "online", preview: "Ready", ...o,
})
const makeTask = (o: Partial<BotCloneSummary> = {}): BotCloneSummary => ({
  id: "ch-live-1", purpose: "Fix OAuth callback", status: "working",
  createdAt: NOW, workingSince: NOW, backend: "codex-cli", model: "gpt-5.4", ...o,
})
const makeChannelRow = (id: string, name: string | null, parentChannelId = "dm-alli", extra: Record<string, unknown> = {}) => ({
  id, serverId: null, categoryId: null, name, type: "thread" as const, topic: "", position: 0, parentChannelId,
  parentMessageId: null, creatorId: "viewer", messageCount: 2, archived: false, muted: false, lastMessageAt: NOW,
  createdAt: NOW, tags: [], pending: false, ...extra,
})
const makeThreadsRead = (dmId: string, threads: Array<{ id: string; name: string | null }>) => CommunityThreadsReadSchema.parse({
  contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION, channelId: dmId,
  channel: CommunityChannelResourceSchema.parse(makeChannelRow(dmId, null, null as unknown as string, { type: "dm" })),
  threads: threads.map((t) => CommunityChannelResourceSchema.parse(makeChannelRow(t.id, t.name, dmId))),
  included: { messages: [], profiles: [], members: [], tags: [], participantCounts: [] }, page: { nextCursor: null, hasMore: false },
})
const seedBotProfile = (r: NonNullable<ReturnType<typeof useOptionalCommunityDbRegistry>>) => r.collections.profiles.utils.writeInsert({
  id: "bot-alli", name: "Alli", discriminator: "6011", avatar: "A", avatarVersion: 1,
  kind: "bot", ownerUserId: "viewer", presence: "online",
})
const makeScope = (id: string, parentChannelId: string, lastUnreadSeq: number) => ({
  scopeId: id, serverId: null, channelId: id, parentChannelId, ordinaryUnread: true, passiveUnread: false,
  attentionCount: 0, unreadCount: 1, lastUnreadSeq, lastAttentionSeq: 0,
})

afterEach(() => { apiFetchMock.mockReset(); vi.mocked(toast.error).mockClear() })

describe("DM sidebar pure-reuse sidechats", () => {
  it("renders default-visible + on owned bots, hides empty chevron, creates via POST /channels, and handles errors", async () => {
    const onPickDm = vi.fn()
    const dm = makeBotDm()
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const view = renderCommunity(<DmSidebar dms={[dm]} activeDm={null} onPickDm={onPickDm} onShowFriends={vi.fn()} />)
    await act(async () => { await seedBotProfile(registry) })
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
    const threads = [{ id: "ch-live-1", name: "New chat" }, { id: "ch-hist-1", name: "Older topic" }]
    apiFetchMock.mockResolvedValue(makeThreadsRead("dm-alli", threads))
    const groupDm: DM = {
      id: "gdm-1", userId: "gdm-1", kind: "group_dm", name: "Crew",
      discriminator: "0000", avatar: "C", avatarVersion: 1, status: "online", preview: "Hi",
    }
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const client = registry.queryClient
    const bar = (dms: DM[], activeDm: string | null) =>
      <DmSidebar dms={dms} activeDm={activeDm} onPickDm={onPickDm} onShowFriends={vi.fn()} />
    const view = renderCommunity(bar([dm, groupDm], "dm-alli"))
    await act(async () => {
      await seedBotProfile(registry)
      ingestDms(registry, { conversations: [dmListRowFixture({
        id: "dm-alli", userId: "bot-alli", name: "Alli", discriminator: "6011", avatar: "A", status: "online", preview: "",
      })] })
      await registry.collections.channels.utils.writeInsert([
        makeChannelRow("ch-ghost-1", "Deleted ghost"), makeChannelRow("ch-hist-1", "Older topic"),
      ])
      await registry.collections.attentionScopes.utils.writeInsert([
        makeScope("ch-hist-1", "dm-alli", 3), makeScope("th-gdm-1", "gdm-1", 2),
      ])
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([{
        botId: "bot-alli", machineId: "m1", online: true, state: "working", clones: [
          makeTask({ id: "ch-live-1", purpose: "Fix OAuth callback" }),
          makeTask({ id: "c_0123456789abcdef", purpose: "Offline task", status: "idle", model: null }),
        ],
      }], [])
    })
    const unreadDot = (dmId: string) => screen.getByTestId(tid.dmRow(dmId)).querySelector('[data-slot="dm-sidebar-unread-indicator"]')
    const taskRow = (id: string) => screen.getByTestId(tid.dmBotTasksRow(id))

    // Collapsed owned bot shows aggregated child unread dot; active Group DM suppresses it (P1 #9)
    expect(unreadDot("dm-alli")).not.toBeNull()
    view.rerender(bar([dm, groupDm], "gdm-1"))
    expect(unreadDot("gdm-1")).toBeNull()
    view.rerender(bar([dm, groupDm], "dm-alli"))

    // Expand chevron -> fetches GET /threads, merges live + historical, prunes ghost row, preserves live purpose (P1 #10)
    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    await waitFor(() => expect(screen.queryByTestId(tid.dmBotTasksRow("ch-ghost-1"))).toBeNull())
    expect(screen.getByRole("region", { name: "Chats" })).toBeInTheDocument()
    expect(taskRow("ch-live-1").tagName).toBe("BUTTON")
    expect(taskRow("ch-live-1")).toHaveTextContent("Fix OAuth callback")
    expect(taskRow("c_0123456789abcdef").tagName).toBe("DIV")
    for (const [id, ok] of [["ch-live-1", true], ["c_0123456789abcdef", false], ["", false], ["   ", false]] as const) {
      expect(isNavigableSidechatId(id)).toBe(ok)
    }

    // Historical row shows unread dot + font-medium, idle offline row uses font-normal (P1 #8)
    const histRow = taskRow("ch-hist-1")
    expect(histRow.querySelector('[data-slot="dm-bot-tasks-purpose"]')?.className).toContain("font-medium")
    expect(taskRow("c_0123456789abcdef").querySelector('[data-slot="dm-bot-tasks-purpose"]')?.className).toContain("font-normal")
    expect(histRow.querySelector('[data-slot="dm-bot-sidechat-unread"]')).not.toBeNull()
    expect(histRow.querySelector('[data-slot="dm-bot-task-meta"]')).toBeNull()
    expect(unreadDot("dm-alli")).toBeNull()
    fireEvent.click(histRow)
    expect(onPickDm).toHaveBeenCalledWith("ch-hist-1")

    // Active sidechat auto-expands, sets aria-current="page", hides unread dot, and allows explicit collapse
    view.rerender(bar([dm], "ch-hist-1"))
    expect(taskRow("ch-hist-1")).toHaveAttribute("aria-current", "page")
    expect(taskRow("ch-hist-1").querySelector('[data-slot="dm-bot-sidechat-unread"]')).toBeNull()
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

    // R8: community:channel.delete removes DM child threads live and clears hasSidechatsIds + chevron when last thread deleted
    const delEvt = (channelId: string) => ({
      type: "community:channel.delete" as const, serverId: null, channelId, parentChannelId: "dm-alli",
    })
    const proj = { invalidate: vi.fn(), fence: vi.fn(), project: (fn: () => void) => fn() } as never
    client.setQueryData(communityKeys.dms(), { ids: ["dm-alli"], hasSidechatsIds: ["dm-alli"] })
    await act(async () => {
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([
        { botId: "bot-alli", machineId: "m1", online: true, state: "idle", clones: [] },
      ], [])
      for (const id of ["ch-hist-1", "ch-live-1"]) {
        projectCommunityWsEventToDb(client, delEvt(id))
        handleChannelEvent(delEvt(id), { queryClient: client, projection: proj })
      }
    })
    expect(registry.collections.channels.get("ch-live-1")).toBeUndefined()
    expect(client.getQueryData(communityKeys.dms())).toEqual({ ids: ["dm-alli"] })
    view.rerender(bar([makeBotDm()], "dm-alli"))
    expect(screen.queryByTestId(tid.dmBotTasksToggle("bot-alli"))).toBeNull()
  })

  it("renders ChannelHeader secondaryTopic with Bot Name, Untitled placeholder, and non-empty topic rename dialog", async () => {
    const onRename = vi.fn(async () => {})
    const view = renderCommunity(<ChannelHeader
      channel="Alli" kind="thread" rightPanel={null} onToggle={vi.fn()} secondaryTopic={{ value: "", placeholder: "Untitled" }}
      allowFreeformRename renameValue="" renameTitle="Rename chat" onRename={onRename}
    />)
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
    renderCommunity(<Probe k="a" />).rerender(<Probe k="b" />)
    expect((v as { measure: ReturnType<typeof vi.fn> }).measure).toHaveBeenCalledOnce()
    expect((v as { measureElement: ReturnType<typeof vi.fn> }).measureElement).toHaveBeenCalledWith(el)
    el.remove()
  })
})
