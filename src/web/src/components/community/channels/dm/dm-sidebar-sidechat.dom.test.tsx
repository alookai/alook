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
import { DmSidebarBotTasksFolder, isNavigableSidechatId } from "./dm-sidebar-bot-tasks"
import { ChannelHeader } from "../channel-header"
import { DesktopSlotContext, DesktopTabsActionsContext } from "@/contexts/community/desktop-tabs"
import { consumeVoluntaryGroupDmExit } from "@/hooks/community/use-group-dm-mutations"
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
  ])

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

  it("deletes sidebar bot chats via ContextMenu + ConfirmDialog, excludes c_<16hex>, and rolls back exit flag on error", async () => {
    const onPickDm = vi.fn()
    const dm = makeDm({ hasSidechats: true })
    let failDelete = false
    apiFetchMock.mockImplementation((_url: unknown, init?: { method?: string }) => {
      if (init?.method === "DELETE") return failDelete ? Promise.reject(new Error("")) : Promise.resolve(undefined)
      return Promise.resolve(makeThreadsRead("dm-alli", [
        { id: "ch-live-1", name: "Fix OAuth callback" },
        { id: "ch-hist-1", name: "Older topic" },
      ]))
    })
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    renderCommunity(<DmSidebar dms={[dm]} activeDm="dm-alli" onPickDm={onPickDm} onShowFriends={vi.fn()} />)
    await act(async () => {
      await seedProfiles(registry)
      await registry.collections.channels.utils.writeInsert([
        makeChannelRow("ch-live-1", "Fix OAuth callback"),
        makeChannelRow("ch-hist-1", "Older topic"),
      ])
      setClones(registry, [
        makeTask(),
        makeTask({ id: "c_0123456789abcdef", purpose: "Offline task", status: "idle", model: null }),
      ])
    })

    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    await waitFor(() => expect(screen.getByTestId(tid.dmBotTasksRow("ch-hist-1"))).toBeInTheDocument())
    expect(screen.queryByTestId(tid.dmBotSidechatDelete("ch-hist-1"))).toBeNull()

    // Synthetic c_<16hex> row is non-navigable and has no Delete chat context menu.
    const synthRow = screen.getByTestId(tid.dmBotTasksRow("c_0123456789abcdef"))
    fireEvent.pointerEnter(synthRow)
    fireEvent.contextMenu(synthRow)
    expect(screen.queryByText("Delete chat")).toBeNull()

    // Open ContextMenu on persisted row -> Cancel closes dialog without DELETE.
    const histRow = screen.getByTestId(tid.dmBotTasksRow("ch-hist-1"))
    fireEvent.pointerEnter(histRow)
    fireEvent.contextMenu(histRow)
    fireEvent.click(await screen.findByTestId(tid.dmBotSidechatDelete("ch-hist-1")))
    expect(await screen.findByText("Delete chat?")).toBeVisible()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByText("Delete chat?")).toBeNull())
    expect(apiFetchMock).not.toHaveBeenCalledWith("/api/community/channels/ch-hist-1", expect.objectContaining({ method: "DELETE" }))

    // Failed DELETE rolls back voluntary exit flag, surfaces toast, and keeps dialog open for retry.
    failDelete = true
    fireEvent.pointerEnter(histRow)
    fireEvent.contextMenu(histRow)
    fireEvent.click(await screen.findByTestId(tid.dmBotSidechatDelete("ch-hist-1")))
    fireEvent.click(await screen.findByRole("button", { name: "Delete chat" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to delete chat"))
    expect(consumeVoluntaryGroupDmExit("ch-hist-1")).toBe(false)
    expect(screen.getByText("Delete chat?")).toBeVisible()

    // Retry succeeds: DELETE called, inactive chat does NOT leak into voluntaryGroupDmExits, dialog closes.
    failDelete = false
    fireEvent.click(screen.getByRole("button", { name: "Delete chat" }))
    await waitFor(() => expect(screen.queryByText("Delete chat?")).toBeNull())
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/ch-hist-1",
      expect.objectContaining({ method: "DELETE" }),
    )
    expect(consumeVoluntaryGroupDmExit("ch-hist-1")).toBe(false)
  })

  it("keeps ConfirmDialog mounted while deleting the sole sub-chat and handles failure without unmounting", async () => {
    let resolveDelete!: () => void
    let rejectDelete!: (err: unknown) => void
    let pendingDelete = new Promise<void>((res, rej) => {
      resolveDelete = res
      rejectDelete = rej
    })
    const dm = makeDm({ hasSidechats: false })
    apiFetchMock.mockImplementation((_url: unknown, init?: { method?: string }) =>
      init?.method === "DELETE"
        ? pendingDelete
        : Promise.resolve(makeThreadsRead("dm-alli", [{ id: "ch-sole-1", name: "Only chat" }])),
    )
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    renderCommunity(<DmSidebar dms={[dm]} activeDm="dm-alli" onPickDm={vi.fn()} onShowFriends={vi.fn()} />)
    await act(async () => {
      await seedProfiles(registry)
      ingestDms(registry, { conversations: [dmListRowFixture({
        id: "dm-alli", userId: "bot-alli", name: "Alli", discriminator: "6011", avatar: "A", status: "online", preview: "",
      })] })
      await registry.collections.channels.utils.writeInsert([makeChannelRow("ch-sole-1", "Only chat")])
    })

    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    const soleRow = await screen.findByTestId(tid.dmBotTasksRow("ch-sole-1"))
    fireEvent.pointerEnter(soleRow)
    fireEvent.contextMenu(soleRow)
    fireEvent.click(await screen.findByTestId(tid.dmBotSidechatDelete("ch-sole-1")))
    const dialogEl = await screen.findByRole("alertdialog")
    fireEvent.click(screen.getByRole("button", { name: "Delete chat" }))

    // Optimistic delete removes the sole row, yet ConfirmDialog keeps the exact same DOM node with Deleting… state.
    await waitFor(() => expect(screen.queryByTestId(tid.dmBotTasksRow("ch-sole-1"))).toBeNull())
    expect(screen.getByRole("alertdialog")).toBe(dialogEl)
    expect(screen.getByRole("button", { name: "Deleting…" })).toBeDisabled()

    // Rejecting rolls back the row and re-enables confirm cleanly without unmounting/remounting the dialog.
    await act(async () => { rejectDelete(new Error("")) })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to delete chat"))
    expect(screen.getByRole("alertdialog")).toBe(dialogEl)
    expect(screen.getByRole("button", { name: "Delete chat" })).toBeEnabled()
    expect(screen.getByTestId(tid.dmBotTasksRow("ch-sole-1"))).toBeInTheDocument()

    // Retry succeeds and closes dialog cleanly.
    pendingDelete = new Promise<void>((res) => { resolveDelete = res })
    fireEvent.click(screen.getByRole("button", { name: "Delete chat" }))
    await act(async () => { resolveDelete() })
    await waitFor(() => expect(screen.queryByText("Delete chat?")).toBeNull())
  })

  it("skips duplicate tab close or parent navigation when WS/DmRoute already exited the active chat mid-delete", async () => {
    const onPickDm = vi.fn()
    const closeTab = vi.fn()
    const closeActiveTab = vi.fn()
    const openInTab = vi.fn(() => true)
    let tabOwned = true
    const ownsTab = vi.fn(() => tabOwned)
    let resolveDelete: (() => void) | undefined
    const dm = makeDm({ hasSidechats: true })
    apiFetchMock.mockImplementation((_url: unknown, init?: { method?: string }) =>
      init?.method === "DELETE"
        ? new Promise<void>((res) => { resolveDelete = res })
        : Promise.resolve(makeThreadsRead("dm-alli", [
            { id: "ch-race-1", name: "Race chat 1" },
            { id: "ch-race-2", name: "Race chat 2" },
          ])),
    )
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const bridge = { openInTab, closeTab, closeActiveTab, ownsTab } as never
    const view = renderCommunity(
      <DesktopTabsActionsContext.Provider value={bridge}>
        <DesktopSlotContext.Provider value='["viewer","tab-1"]'>
          <DmSidebar dms={[dm]} activeDm="ch-race-1" onPickDm={onPickDm} onShowFriends={vi.fn()} />
        </DesktopSlotContext.Provider>
      </DesktopTabsActionsContext.Provider>,
    )
    await act(async () => {
      await seedProfiles(registry)
      ingestDms(registry, { conversations: [dmListRowFixture({
        id: "dm-alli", userId: "bot-alli", name: "Alli", discriminator: "6011", avatar: "A", status: "online", preview: "",
      })] })
      await registry.collections.channels.utils.writeInsert([
        makeChannelRow("ch-race-1", "Race chat 1"),
        makeChannelRow("ch-race-2", "Race chat 2"),
      ])
    })

    const row1 = await screen.findByTestId(tid.dmBotTasksRow("ch-race-1"))
    fireEvent.pointerEnter(row1)
    fireEvent.contextMenu(row1)
    fireEvent.click(await screen.findByTestId(tid.dmBotSidechatDelete("ch-race-1")))
    fireEvent.click(await screen.findByRole("button", { name: "Delete chat" }))
    await waitFor(() => expect(resolveDelete).toBeTypeOf("function"))

    // Simulate DmRoute already closing tab-1 before DELETE resolves.
    tabOwned = false
    await act(async () => { resolveDelete?.() })
    await waitFor(() => expect(screen.queryByText("Delete chat?")).toBeNull())
    expect(closeTab).not.toHaveBeenCalled()
    expect(closeActiveTab).not.toHaveBeenCalled()
    expect(onPickDm).not.toHaveBeenCalled()
    expect(consumeVoluntaryGroupDmExit("ch-race-1")).toBe(true)

    // Non-tab mode: activeDm already moved back to parent DM mid-flight -> no duplicate onPickDm.
    resolveDelete = undefined
    view.rerender(<DmSidebar dms={[dm]} activeDm="ch-race-2" onPickDm={onPickDm} onShowFriends={vi.fn()} />)
    const row2 = await screen.findByTestId(tid.dmBotTasksRow("ch-race-2"))
    fireEvent.pointerEnter(row2)
    fireEvent.contextMenu(row2)
    fireEvent.click(await screen.findByTestId(tid.dmBotSidechatDelete("ch-race-2")))
    fireEvent.click(await screen.findByRole("button", { name: "Delete chat" }))
    await waitFor(() => expect(resolveDelete).toBeTypeOf("function"))
    view.rerender(<DmSidebar dms={[dm]} activeDm="dm-alli" onPickDm={onPickDm} onShowFriends={vi.fn()} />)
    await act(async () => { resolveDelete?.() })
    await waitFor(() => expect(screen.queryByText("Delete chat?")).toBeNull())
    expect(onPickDm).not.toHaveBeenCalled()
    expect(consumeVoluntaryGroupDmExit("ch-race-2")).toBe(true)
  })

  it("navigates back to parent DM or closes focused tab on active chat delete and hides deleted live chat across heartbeats", async () => {
    const onPickDm = vi.fn()
    const closeActiveTab = vi.fn()
    const openInTab = vi.fn(() => true)
    const dm = makeDm({ hasSidechats: true })
    apiFetchMock.mockImplementation((_url: unknown, init?: { method?: string }) =>
      init?.method === "DELETE"
        ? Promise.resolve(undefined)
        : Promise.resolve(makeThreadsRead("dm-alli", [{ id: "ch-live-1", name: "Fix OAuth callback" }])),
    )
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const view = renderCommunity(<DmSidebar dms={[dm]} activeDm="ch-live-1" onPickDm={onPickDm} onShowFriends={vi.fn()} />)
    await act(async () => {
      await seedProfiles(registry)
      ingestDms(registry, { conversations: [dmListRowFixture({
        id: "dm-alli", userId: "bot-alli", name: "Alli", discriminator: "6011", avatar: "A", status: "online", preview: "",
      })] })
      await registry.collections.channels.utils.writeInsert([makeChannelRow("ch-live-1", "Fix OAuth callback")])
      setClones(registry, [makeTask()])
    })

    const liveRow = await screen.findByTestId(tid.dmBotTasksRow("ch-live-1"))
    fireEvent.touchStart(liveRow)
    fireEvent.contextMenu(liveRow)
    fireEvent.click(await screen.findByTestId(tid.dmBotSidechatDelete("ch-live-1")))
    fireEvent.click(await screen.findByRole("button", { name: "Delete chat" }))
    await waitFor(() => expect(onPickDm).toHaveBeenCalledWith("dm-alli"))
    expect(consumeVoluntaryGroupDmExit("ch-live-1")).toBe(true)
    expect(registry.runtime.ws.state.channelAccessScopes.get("ch-live-1")?.revoked).toBe(true)

    // Subsequent agent_status heartbeat still reporting ch-live-1 must keep it hidden.
    await act(async () => {
      setClones(registry, [makeTask({ purpose: "Still working heartbeat" })])
    })
    view.rerender(<DmSidebar dms={[makeDm()]} activeDm="dm-alli" onPickDm={onPickDm} onShowFriends={vi.fn()} />)
    expect(screen.queryByTestId(tid.dmBotTasksRow("ch-live-1"))).toBeNull()
    expect(screen.queryByTestId(tid.dmBotTasksToggle("bot-alli"))).toBeNull()

    // Focused desktop tab: right-click includes Open in new tab, and deleting active chat closes the tab.
    await act(async () => {
      await registry.collections.channels.utils.writeInsert([makeChannelRow("ch-live-2", "Second task")])
      setClones(registry, [makeTask({ id: "ch-live-2", purpose: "Second task" })])
    })
    view.rerender(
      <DesktopTabsActionsContext.Provider value={{ openInTab, closeActiveTab } as never}>
        <DesktopSlotContext.Provider value='["viewer","tab-1"]'>
          <DmSidebar dms={[dm]} activeDm="ch-live-2" onPickDm={onPickDm} onShowFriends={vi.fn()} />
        </DesktopSlotContext.Provider>
      </DesktopTabsActionsContext.Provider>,
    )
    const row2 = await screen.findByTestId(tid.dmBotTasksRow("ch-live-2"))
    fireEvent.pointerEnter(row2)
    fireEvent.contextMenu(row2)
    expect(await screen.findByText("Open in new tab")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId(tid.dmBotSidechatDelete("ch-live-2")))
    fireEvent.click(await screen.findByRole("button", { name: "Delete chat" }))
    await waitFor(() => expect(closeActiveTab).toHaveBeenCalledWith({ force: true }))
    expect(consumeVoluntaryGroupDmExit("ch-live-2")).toBe(true)
  })

  it("renders standalone DmSidebarBotTasksFolder cleanly without menu actions", () => {
    const onOpenSidechat = vi.fn()
    renderCommunity(
      <DmSidebarBotTasksFolder
        botId="bot-alli"
        tasks={[makeTask()]}
        expanded
        onOpenSidechat={onOpenSidechat}
      />,
    )
    const row = screen.getByTestId(tid.dmBotTasksRow("ch-live-1"))
    fireEvent.contextMenu(row)
    expect(screen.queryByText("Delete chat")).toBeNull()
    fireEvent.click(row)
    expect(onOpenSidechat).toHaveBeenCalledWith("ch-live-1")
  })

  it("prefetches minimal DM threads on hover, focus, and touch without retries and reuses the 30s cache", async () => {
    const dmHover = makeDm({ hasSidechats: true })
    const dmFocus = makeDm({ id: "dm-focus", userId: "bot-focus", name: "Focus Bot", hasSidechats: true })
    const dmTouch = makeDm({ id: "dm-touch", userId: "bot-touch", name: "Touch Bot", hasSidechats: true })
    const humanDm = makeDm({ id: "dm-human", userId: "u-human", peerKind: "human", name: "Alice" })
    apiFetchMock.mockImplementation((url: unknown) => {
      const path = String(url)
      if (path.includes("/dm-touch/")) return Promise.reject(new Error("transient network error"))
      if (path.includes("/dm-focus/")) return Promise.resolve(makeThreadsRead("dm-focus", [{ id: "ch-focus-1", name: "Focus topic" }]))
      return Promise.resolve(makeThreadsRead("dm-alli", [{ id: "ch-warm-1", name: "Warm topic" }]))
    })
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    renderCommunity(
      <DmSidebar
        dms={[dmHover, dmFocus, dmTouch, humanDm]}
        activeDm={null}
        onPickDm={vi.fn()}
        onShowFriends={vi.fn()}
      />,
    )
    await act(async () => {
      await seedProfiles(registry, [
        { id: "bot-focus", name: "Focus Bot", kind: "bot", ownerUserId: "viewer" },
        { id: "bot-touch", name: "Touch Bot", kind: "bot", ownerUserId: "viewer" },
        { id: "u-human", name: "Alice", kind: "human" },
      ])
    })

    // Non-expandable human DM row never prefetches threads.
    fireEvent.pointerEnter(screen.getByTestId(tid.dmRow("dm-human")))
    expect(apiFetchMock).not.toHaveBeenCalled()

    // Hovering owned bot DM row prefetches minimal threads (no Forum include params).
    fireEvent.pointerEnter(screen.getByTestId(tid.dmRow("dm-alli")))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/dm-alli/threads?archived=false",
      expect.objectContaining({ authenticationAccount: "viewer" }),
    ))
    await waitFor(() => expect(registry.collections.channels.get("ch-warm-1")?.name).toBe("Warm topic"))

    // Expanding immediately renders the prefetched row with zero additional network requests
    // and suppresses further hover prefetches while already expanded.
    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    expect(screen.getByTestId(tid.dmBotTasksRow("ch-warm-1"))).toHaveTextContent("Warm topic")
    fireEvent.pointerEnter(screen.getByTestId(tid.dmRow("dm-alli")))
    expect(apiFetchMock.mock.calls.filter(([url]) => String(url).includes("/dm-alli/"))).toHaveLength(1)

    // Focus warms a second bot DM row.
    fireEvent.focus(screen.getByTestId(tid.dmRow("dm-focus")))
    await waitFor(() => expect(registry.collections.channels.get("ch-focus-1")?.name).toBe("Focus topic"))

    // Touch warms a third row; rejected prefetch does not retry (retry: false).
    fireEvent.touchStart(screen.getByTestId(tid.dmRow("dm-touch")))
    await waitFor(() => expect(
      apiFetchMock.mock.calls.filter(([url]) => String(url).includes("/dm-touch/")),
    ).toHaveLength(1))
    await act(async () => { await Promise.resolve() })
    expect(apiFetchMock.mock.calls.filter(([url]) => String(url).includes("/dm-touch/"))).toHaveLength(1)

    // Cache entry past 30s staleTime triggers a fresh fetch on expand.
    registry.queryClient.setQueryData(
      communityKeys.threads("dm-focus"),
      registry.queryClient.getQueryData(communityKeys.threads("dm-focus")),
      { updatedAt: Date.now() - 31_000 },
    )
    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-focus")))
    await waitFor(() => expect(
      apiFetchMock.mock.calls.filter(([url]) => String(url).includes("/dm-focus/")),
    ).toHaveLength(2))
  })

  it("shows accessible cold-expand skeleton, clears stale hasSidechats on empty response, and resets expand", async () => {
    let resolveThreads!: (value: ReturnType<typeof makeThreadsRead>) => void
    apiFetchMock.mockImplementation(() => new Promise((res) => { resolveThreads = res }))
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const client = registry.queryClient
    client.setQueryData(communityKeys.dms(), { ids: ["dm-alli"], hasSidechatsIds: ["dm-alli"] })
    const renderSidebar = (hasSidechats: boolean) => (
      <DmSidebar dms={[makeDm({ hasSidechats })]} activeDm={null} onPickDm={vi.fn()} onShowFriends={vi.fn()} />
    )
    const view = renderCommunity(renderSidebar(true))
    await act(async () => { await seedProfiles(registry) })

    // Cold click with empty cache shows valid ARIA status sibling + aria-hidden skeleton rows inside <ul>.
    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Loading chats"))
    const folder = screen.getByTestId(tid.dmBotTasksFolder("bot-alli"))
    const list = folder.querySelector("ul")!
    expect(list).toHaveAttribute("aria-busy", "true")
    expect(list.querySelector('[role="status"]')).toBeNull()
    expect(list.querySelectorAll('li[aria-hidden="true"]')).toHaveLength(2)
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/dm-alli/threads?archived=false",
      expect.objectContaining({ authenticationAccount: "viewer" }),
    )

    // Authoritative empty threads response clears hasSidechatsIds and hides skeleton cleanly.
    await act(async () => { resolveThreads(makeThreadsRead("dm-alli", [])) })
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull())
    expect(client.getQueryData(communityKeys.dms())).toEqual({ ids: ["dm-alli"] })

    // Parent drops hasSidechats -> toggle disappears and internal expanded state resets to collapsed.
    view.rerender(renderSidebar(false))
    expect(screen.queryByTestId(tid.dmBotTasksToggle("bot-alli"))).toBeNull()

    // When a new chat arrives later, row stays collapsed rather than unexpectedly popping open.
    view.rerender(renderSidebar(true))
    expect(screen.getByTestId(tid.dmBotTasksToggle("bot-alli"))).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId(tid.dmBotTasksFolder("bot-alli"))).toBeNull()
  })

  it("preserves tall expanded DM row measured height across dmOrderKey reorder without collapsing to 48px", () => {
    const dmTall = makeDm({ id: "dm-tall", userId: "bot-tall", name: "Alli", hasSidechats: true })
    const dmSecond = makeDm({
      id: "dm-second",
      userId: "user-2",
      name: "Bob",
      peerKind: "human",
      hasSidechats: false,
    })
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute("data-index")) {
          return this.querySelector(`[data-testid="${tid.dmRow("dm-tall")}"]`) !== null ? 120 : 48
        }
        return origOffsetHeight?.get ? origOffsetHeight.get.call(this) : 0
      },
    })
    try {
      const view = renderCommunity(
        <DmSidebar dms={[dmTall, dmSecond]} activeDm="dm-tall" onPickDm={vi.fn()} onShowFriends={vi.fn()} />,
      )
      const secondWrapperBefore = screen
        .getByTestId(tid.dmRow("dm-second"))
        .closest<HTMLElement>("[data-index]")!
      expect(secondWrapperBefore.style.transform).toMatch(/^translate(?:Y\(|3d\(0,\s*)120px/)

      // Trigger dmOrderKey change (pinning dm-tall) while preserving stable item keys
      view.rerender(
        <DmSidebar
          dms={[{ ...dmTall, pinnedAt: "2026-12-31T00:00:00Z" }, dmSecond]}
          activeDm="dm-tall"
          onPickDm={vi.fn()}
          onShowFriends={vi.fn()}
        />,
      )
      const secondWrapperAfter = screen
        .getByTestId(tid.dmRow("dm-second"))
        .closest<HTMLElement>("[data-index]")!
      expect(secondWrapperAfter.style.transform).toMatch(/^translate(?:Y\(|3d\(0,\s*)120px/)
    } finally {
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetHeight)
    }
  })

  it("sets inset hairline attributes on non-last DM rows, hides around active collapsed rows, and keeps divider below expanded bot chats", async () => {
    const dms = [
      makeDm({ id: "dm-alli", userId: "bot-alli", name: "Alli", hasSidechats: true }),
      makeDm({ id: "dm-other", userId: "bot-other", name: "Other Bot" }),
      makeDm({ id: "dm-human", userId: "u-human", peerKind: "human", name: "Alice" }),
      groupDm,
    ]
    apiFetchMock.mockResolvedValue(makeThreadsRead("dm-alli", [{ id: "ch-live-1", name: "Fix OAuth" }]))
    const registry = renderCommunityHook(() => useOptionalCommunityDbRegistry()).result.current!
    const itemOf = (dmId: string) =>
      screen.getByTestId(tid.dmRow(dmId)).closest<HTMLElement>('[data-slot="dm-sidebar-item"]')!

    const renderWithMenu = (activeDm: string | null) => (
      <DmSidebar dms={dms} activeDm={activeDm} onPickDm={vi.fn()} onTogglePinDm={vi.fn()} onShowFriends={vi.fn()} />
    )
    const view = renderCommunity(renderWithMenu("dm-human"))
    await act(async () => {
      await seedProfiles(registry)
      setClones(registry, [makeTask()])
    })

    // Non-last rows get data-inset-divider="true"; last row omits both divider attributes.
    expect(itemOf("dm-alli")).toHaveAttribute("data-inset-divider", "true")
    expect(itemOf("dm-alli")).not.toHaveAttribute("data-hide-divider")
    expect(itemOf("dm-other")).toHaveAttribute("data-inset-divider", "true")
    expect(itemOf("dm-other")).toHaveAttribute("data-hide-divider", "true")
    expect(itemOf("dm-human")).toHaveAttribute("data-inset-divider", "true")
    expect(itemOf("dm-human")).toHaveAttribute("data-hide-divider", "true")
    expect(itemOf("gdm-1")).not.toHaveAttribute("data-inset-divider")
    expect(itemOf("gdm-1")).not.toHaveAttribute("data-hide-divider")

    // Active collapsed bot row hides its divider; expanding its sidechats keeps outer divider below tasksFolder.
    view.rerender(renderWithMenu("dm-alli"))
    expect(itemOf("dm-alli")).toHaveAttribute("data-hide-divider", "true")
    expect(itemOf("dm-other")).not.toHaveAttribute("data-hide-divider")
    expect(itemOf("dm-human")).not.toHaveAttribute("data-hide-divider")

    fireEvent.click(screen.getByTestId(tid.dmBotTasksToggle("bot-alli")))
    await waitFor(() => expect(screen.getByTestId(tid.dmBotTasksFolder("bot-alli"))).toBeInTheDocument())
    expect(itemOf("dm-alli")).toHaveAttribute("data-inset-divider", "true")
    expect(itemOf("dm-alli")).not.toHaveAttribute("data-hide-divider")
    expect(itemOf("dm-alli")).toContainElement(screen.getByTestId(tid.dmBotTasksFolder("bot-alli")))
    expect(screen.getByTestId(tid.dmBotTasksRow("ch-live-1"))).not.toHaveAttribute("data-inset-divider")

    // Plain branch without ContextMenu actions (no onTogglePinDm, no owned bot, no desktop tabs) keeps identical attrs.
    const plainDms = [
      makeDm({ id: "dm-h1", userId: "u-1", peerKind: "human", name: "Maya" }),
      makeDm({ id: "dm-h2", userId: "u-2", peerKind: "human", name: "Noah" }),
    ]
    view.rerender(<DmSidebar dms={plainDms} activeDm={null} onPickDm={vi.fn()} onShowFriends={vi.fn()} />)
    expect(itemOf("dm-h1")).toHaveAttribute("data-inset-divider", "true")
    expect(itemOf("dm-h1")).not.toHaveAttribute("data-hide-divider")
    expect(itemOf("dm-h2")).not.toHaveAttribute("data-inset-divider")
  })
})
