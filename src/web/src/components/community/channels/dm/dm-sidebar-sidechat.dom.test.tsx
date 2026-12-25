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
const makeDm = (o: Partial<DM> = {}): DM => ({
  id: "dm-alli", userId: "bot-alli", peerKind: "bot", kind: "dm", name: "Alli",
  discriminator: "6011", avatar: "A", avatarVersion: 1, status: "online", preview: "Ready", ...o,
})
const makeTask = (o: Partial<BotCloneSummary> = {}): BotCloneSummary => ({
  id: "ch-live-1", purpose: "Fix OAuth callback", status: "working",
  createdAt: NOW, workingSince: NOW, backend: "codex-cli", model: "gpt-5.4", ...o,
})
const makeChannelRow = (id: string, name: string | null, parentChannelId: string | null = "dm-alli", type: "thread" | "dm" = "thread") => ({
  id, serverId: null, categoryId: null, name, type, topic: "", position: 0, parentChannelId,
  parentMessageId: null, creatorId: "viewer", messageCount: 2, archived: false, muted: false,
  lastMessageAt: NOW, createdAt: NOW, tags: [], pending: false,
})
const makeThreadsRead = (dmId: string, threads: Array<{ id: string; name: string | null }>) =>
  CommunityThreadsReadSchema.parse({
    contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION, channelId: dmId,
    channel: CommunityChannelResourceSchema.parse(makeChannelRow(dmId, null, null, "dm")),
    threads: threads.map((t) => CommunityChannelResourceSchema.parse(makeChannelRow(t.id, t.name, dmId))),
    included: { messages: [], profiles: [], members: [], tags: [], participantCounts: [] },
    page: { nextCursor: null, hasMore: false },
  })
const seedProfiles = (r: NonNullable<ReturnType<typeof useOptionalCommunityDbRegistry>>, extra: Array<Record<string, unknown>> = []) =>
  r.collections.profiles.utils.writeInsert([
    { id: "bot-alli", name: "Alli", kind: "bot", ownerUserId: "viewer" }, ...extra,
  ].map((p, i) => ({ discriminator: String(6011 + i), avatar: "A", avatarVersion: 1, presence: "online", ...p }) as never))

const makeScope = (id: string, parentChannelId: string, lastUnreadSeq: number) => ({
  scopeId: id, serverId: null, channelId: id, parentChannelId, ordinaryUnread: true, passiveUnread: false,
  attentionCount: 0, unreadCount: 1, lastUnreadSeq, lastAttentionSeq: 0,
})

const groupDm = makeDm({ id: "gdm-1", userId: "gdm-1", peerKind: undefined, kind: "group_dm", name: "Crew" })
const setClones = (r: NonNullable<ReturnType<typeof useOptionalCommunityDbRegistry>>, clones: BotCloneSummary[]) =>
  r.runtime.ws.actions.applyBotRuntimeSnapshot([
    { botId: "bot-alli", machineId: "m1", online: true, state: clones.length ? "working" : "idle", clones },
  ], [])

afterEach(() => { apiFetchMock.mockReset(); vi.mocked(toast.error).mockClear() })

describe("DM sidebar pure-reuse sidechats", () => {
  it("omits permanent +, opens New chat via ContextMenu, and stays fail-closed for non-owned/hidden/human/group", async () => {
    const onPickDm = vi.fn()
    const dms = [
      makeDm(), makeDm({ id: "dm-other", userId: "bot-other", name: "Other Bot" }),
      makeDm({ id: "dm-hidden", userId: "bot-hidden", name: "Hidden Bot" }),
      makeDm({ id: "dm-human", userId: "u-human", peerKind: "human", name: "Alice" }), groupDm,
    ]
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const view = renderCommunity(
      <DmSidebar dms={dms} activeDm={null} onPickDm={onPickDm} onTogglePinDm={vi.fn()} onShowFriends={vi.fn()} />,
    )
    await act(async () => {
      await seedProfiles(registry, [
        { id: "bot-other", name: "Other Bot", kind: "bot", ownerUserId: "someone-else" },
        { id: "bot-hidden", name: "Hidden Bot", kind: "human" },
      ])
    })
    expect(screen.queryByTestId(tid.dmBotSidechatNew("bot-alli"))).toBeNull()
    expect(screen.queryByTestId(tid.dmBotTasksToggle("bot-alli"))).toBeNull()
    expect(view.container.textContent?.toLowerCase()).not.toMatch(/clone|daemon|sidechat/)
    const openMenu = (dmId: string) => {
      const row = screen.getByTestId(tid.dmRow(dmId))
      fireEvent.pointerEnter(row); fireEvent.contextMenu(row)
    }
    for (const dmId of ["dm-other", "dm-hidden", "dm-human", "gdm-1"]) {
      openMenu(dmId)
      expect(await screen.findByText("Pin to top")).toBeInTheDocument()
      expect(screen.queryByText("New chat")).toBeNull()
      fireEvent.keyDown(document.body, { key: "Escape" })
    }
    apiFetchMock.mockResolvedValueOnce(CommunityChannelResourceSchema.parse(makeChannelRow("ch-new-1", "New chat")))
    openMenu("dm-alli")
    fireEvent.click(await screen.findByTestId(tid.dmBotSidechatNew("bot-alli")))
    await waitFor(() => expect(onPickDm).toHaveBeenCalledWith("ch-new-1"))
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/channels", expect.objectContaining({
      method: "POST", body: JSON.stringify({ type: "thread", parentChannelId: "dm-alli", name: "New chat" }),
    }))
    apiFetchMock.mockRejectedValueOnce({})
    openMenu("dm-alli")
    fireEvent.click(await screen.findByTestId(tid.dmBotSidechatNew("bot-alli")))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to create chat"))
  })

  it("merges live + historical sidechats, distinguishes navigable vs offline c_<16hex>, prunes ghosts, and isolates unread", async () => {
    const onPickDm = vi.fn()
    const dm = makeDm({ hasSidechats: true })
    apiFetchMock.mockResolvedValue(makeThreadsRead("dm-alli", [
      { id: "ch-live-1", name: "New chat" }, { id: "ch-hist-1", name: "Older topic" },
    ]))
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const client = registry.queryClient
    const bar = (dms: DM[], activeDm: string | null) =>
      <DmSidebar dms={dms} activeDm={activeDm} onPickDm={onPickDm} onShowFriends={vi.fn()} />
    const view = renderCommunity(bar([dm, groupDm], "dm-alli"))
    await act(async () => {
      await seedProfiles(registry)
      ingestDms(registry, { conversations: [dmListRowFixture({
        id: "dm-alli", userId: "bot-alli", name: "Alli", discriminator: "6011", avatar: "A", status: "online", preview: "",
      })] })
      await registry.collections.channels.utils.writeInsert([
        makeChannelRow("ch-ghost-1", "Deleted ghost"), makeChannelRow("ch-hist-1", "Older topic"),
      ])
      await registry.collections.attentionScopes.utils.writeInsert([
        makeScope("ch-hist-1", "dm-alli", 3), makeScope("th-gdm-1", "gdm-1", 2),
      ])
      setClones(registry, [
        makeTask(), makeTask({ id: "c_0123456789abcdef", purpose: "Offline task", status: "idle", model: null }),
      ])
    })
    const unreadDot = (dmId: string) => screen.getByTestId(tid.dmRow(dmId)).querySelector('[data-slot="dm-sidebar-unread-indicator"]')
    const taskRow = (id: string) => screen.getByTestId(tid.dmBotTasksRow(id))
    expect(unreadDot("dm-alli")).not.toBeNull()
    view.rerender(bar([dm, groupDm], "gdm-1"))
    expect(unreadDot("gdm-1")).toBeNull()
    view.rerender(bar([dm, groupDm], "dm-alli"))
    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    await waitFor(() => expect(screen.queryByTestId(tid.dmBotTasksRow("ch-ghost-1"))).toBeNull())
    expect(screen.getByRole("region", { name: "Chats" })).toBeInTheDocument()
    expect(taskRow("ch-live-1").tagName).toBe("BUTTON")
    expect(taskRow("ch-live-1")).toHaveTextContent("Fix OAuth callback")
    expect(taskRow("c_0123456789abcdef").tagName).toBe("DIV")
    expect(["ch-live-1", "c_0123456789abcdef", "", "   "].map(isNavigableSidechatId)).toEqual([true, false, false, false])
    const histRow = taskRow("ch-hist-1")
    expect(histRow.querySelector('[data-slot="dm-bot-tasks-purpose"]')?.className).toContain("font-medium")
    expect(taskRow("c_0123456789abcdef").querySelector('[data-slot="dm-bot-tasks-purpose"]')?.className).toContain("font-normal")
    expect(histRow.querySelector('[data-slot="dm-bot-sidechat-unread"]')).not.toBeNull()
    expect(histRow.querySelector('[data-slot="dm-bot-task-meta"]')).toBeNull()
    expect(unreadDot("dm-alli")).toBeNull()
    fireEvent.click(histRow)
    expect(onPickDm).toHaveBeenCalledWith("ch-hist-1")
    view.rerender(bar([dm], "ch-hist-1"))
    expect(taskRow("ch-hist-1")).toHaveAttribute("aria-current", "page")
    expect(taskRow("ch-hist-1").querySelector('[data-slot="dm-bot-sidechat-unread"]')).toBeNull()
    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    expect(screen.queryByTestId(tid.dmBotTasksFolder("bot-alli"))).toBeNull()
    const token = captureCommunityLiveSnapshotToken(client)
    const pruned = makeThreadsRead("dm-alli", [{ id: "ch-live-1", name: "Kept" }])
    await act(async () => {
      publishCommunityForumFeed(client, "dm-alli", { ...pruned, included: { ...pruned.included, previews: [] } }, { token })
    })
    expect(registry.collections.channels.get("ch-hist-1")).toBeUndefined()
    expect(registry.collections.channels.get("ch-live-1")?.name).toBe("Kept")

    const delEvt = (channelId: string) =>
      ({ type: "community:channel.delete" as const, serverId: null, channelId, parentChannelId: "dm-alli" })
    const proj = { invalidate: vi.fn(), fence: vi.fn(), project: (fn: () => void) => fn() } as never
    client.setQueryData(communityKeys.dms(), { ids: ["dm-alli"], hasSidechatsIds: ["dm-alli"] })
    await act(async () => {
      setClones(registry, [])
      for (const id of ["ch-hist-1", "ch-live-1"]) {
        projectCommunityWsEventToDb(client, delEvt(id))
        handleChannelEvent(delEvt(id), { queryClient: client, projection: proj })
      }
    })
    expect(registry.collections.channels.get("ch-live-1")).toBeUndefined()
    expect(client.getQueryData(communityKeys.dms())).toEqual({ ids: ["dm-alli"] })
    view.rerender(bar([makeDm()], "dm-alli"))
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
    fireEvent.change(await screen.findByLabelText("Chat topic"), { target: { value: "Fix OAuth" } })
    fireEvent.keyDown(screen.getByLabelText("Chat topic"), { key: "Enter" })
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
