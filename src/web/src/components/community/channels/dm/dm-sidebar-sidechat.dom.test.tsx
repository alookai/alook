import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  type BotCloneSummaryWithSidechat,
} from "@alook/shared"
import { act, fireEvent, render as renderDom, waitFor } from "@/test/react-dom-harness"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider, useDmProjection } from "@/lib/community-db/projections"
import { commitConfirmedAttentionScopeRead } from "@/lib/community-db/sync"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"
import type { DM } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import type { Virtualizer } from "@tanstack/react-virtual"
import { useVirtualizerOrderMeasure } from "@/hooks/community/virtualizer-react-options"
import { Avatar } from "../../community-avatar"
import { ChannelHeader } from "../channel-header"
import { DmSidebar } from "./dm-sidebar"

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  toastError: vi.fn(),
  startAnalyticsTimer: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: Object.assign(
    (...args: unknown[]) => mocks.toast(...args),
    { error: (...args: unknown[]) => mocks.toastError(...args) },
  ),
}))

vi.mock("@/lib/analytics-foundation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics-foundation")>()),
  startAnalyticsTimer: (...args: unknown[]) => mocks.startAnalyticsTimer(...args),
}))

function createOwnedBotRegistry(options: {
  botId?: string
  dmId?: string
  dmUnread?: boolean
  clones?: BotCloneSummaryWithSidechat[]
  persistedThreads?: Array<{
    id: string
    name: string
    archived?: boolean
    lastMessageAt?: string
    unread?: boolean
  }>
} = {}) {
  const botId = options.botId ?? "bot_alli"
  const dmId = options.dmId ?? "dm_alli"
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(queryClient, "u_owner")

  writeCommunityCollectionChanges(registry, "profiles", [{
    id: botId,
    name: "Alli",
    discriminator: "6011",
    avatar: null,
    avatarVersion: 1,
    statusEmoji: null,
    statusText: null,
    kind: "bot",
    ownerUserId: "u_owner",
    botRuntime: "agy",
    presence: "online",
  }])

  writeCommunityCollectionChanges(registry, "channels", [
    {
      id: dmId,
      type: "dm",
      serverId: null,
      categoryId: null,
      name: null,
      topic: "",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      position: 0,
      archived: false,
      createdAt: "2026-12-25T00:00:00.000Z",
      lastMessageAt: "2026-12-25T01:00:00.000Z",
      messageCount: 1,
      muted: false,
      tags: [],
      pending: false,
    },
    ...(options.persistedThreads ?? []).map((thread) => ({
      id: thread.id,
      type: "thread" as const,
      serverId: null,
      categoryId: null,
      name: thread.name,
      topic: "",
      parentChannelId: dmId,
      parentMessageId: `op_${thread.id}`,
      creatorId: "u_owner",
      position: 0,
      archived: thread.archived ?? false,
      createdAt: "2026-12-25T00:10:00.000Z",
      lastMessageAt: thread.lastMessageAt ?? "2026-12-25T01:00:00.000Z",
      messageCount: 2,
      muted: false,
      tags: [],
      pending: false,
    })),
  ])

  writeCommunityCollectionChanges(registry, "channelMemberships", [
    { id: `${dmId}:u_owner:access`, channelId: dmId, userId: "u_owner", relation: "access", source: "explicit" },
    { id: `${dmId}:${botId}:access`, channelId: dmId, userId: botId, relation: "access", source: "explicit" },
  ])

  const unreadScopes = [
    ...(options.dmUnread
      ? [{
          scopeId: dmId,
          channelId: dmId,
          serverId: null,
          parentChannelId: null,
          lastUnreadSeq: 2,
          ordinaryUnread: true,
          attentionCount: 0,
          lastAttentionSeq: null,
        }]
      : []),
    ...(options.persistedThreads ?? [])
      .filter((t) => t.unread)
      .map((thread) => ({
        scopeId: thread.id,
        channelId: thread.id,
        serverId: null,
        parentChannelId: dmId,
        lastUnreadSeq: 3,
        ordinaryUnread: true,
        attentionCount: 0,
        lastAttentionSeq: null,
      })),
  ]
  if (unreadScopes.length > 0) {
    writeCommunityCollectionChanges(registry, "attentionScopes", unreadScopes)
  }

  if (options.clones) {
    registry.runtime.ws.actions.applyBotRuntimeUpdate([{
      botId,
      machineId: "m_1",
      online: true,
      state: options.clones.some((c) => c.status === "working") ? "working" : "idle",
      clones: options.clones,
    }])
  }

  return { registry, queryClient }
}

const botDmRow: DM = {
  id: "dm_alli",
  userId: "bot_alli",
  peerKind: "bot",
  name: "Alli",
  discriminator: "6011",
  avatar: "A",
  avatarVersion: 1,
  status: "online",
  preview: "Ready when you are",
}

function contractJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    },
  })
}

function emptyThreadsResponse() {
  return contractJsonResponse({
    contractVersion: BUSINESS_SCHEMA_VERSION,
    channelId: "dm_alli",
    channel: {
      id: "dm_alli",
      serverId: null,
      categoryId: null,
      name: null,
      type: "dm",
      topic: "",
      position: 0,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      messageCount: 1,
      archived: false,
      lastMessageAt: "2026-12-25T01:00:00.000Z",
      createdAt: "2026-12-25T00:00:00.000Z",
    },
    threads: [],
    page: { hasMore: false },
    included: { messages: [], profiles: [], tags: [], members: [], participantCounts: [] },
  })
}

function renderSidebar(
  registry: ReturnType<typeof createCommunityDbRegistry>,
  queryClient: QueryClient,
  props: { activeDm?: string | null; onPickDm?: (id: string) => void } = {},
) {
  return renderDom(
    <QueryClientProvider client={queryClient}>
      <CommunityDbProvider registry={registry}>
        <DmSidebar
          dms={[botDmRow]}
          activeDm={props.activeDm ?? null}
          onPickDm={props.onPickDm ?? vi.fn()}
          onShowFriends={vi.fn()}
        />
      </CommunityDbProvider>
    </QueryClientProvider>,
  )
}

function assertZeroCloneTerminology(container: HTMLElement) {
  expect(container.textContent?.toLowerCase()).not.toContain("clone")
  expect(container.textContent?.toLowerCase()).not.toContain("daemon")
  for (const el of container.querySelectorAll("[aria-label], [title]")) {
    const aria = el.getAttribute("aria-label")?.toLowerCase() ?? ""
    const title = el.getAttribute("title")?.toLowerCase() ?? ""
    expect(aria).not.toContain("clone")
    expect(aria).not.toContain("daemon")
    expect(title).not.toContain("clone")
    expect(title).not.toContain("daemon")
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("DmSidebar bot row + creation, empty chevron hiding, and lazy materialization", () => {
  it("shows + directly on a 0-sidechat owned bot row without an empty expand chevron, creates a new sidechat via POST, shows neutral offline toast, and navigates", async () => {
    const { registry, queryClient } = createOwnedBotRegistry({ clones: [], persistedThreads: [] })
    const onPickDm = vi.fn()
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith("/sidechats")) {
        return contractJsonResponse({
          channelId: "ch_new_1",
          channelRef: "/.dm/Alli#6011/#2",
          parentChannelId: "dm_alli",
          parentMessageId: "msg_op_2",
          openerSeq: 2,
          name: "Sidechat",
          cloneId: null,
          machineOnline: false,
        }, 201)
      }
      return emptyThreadsResponse()
    })
    vi.stubGlobal("fetch", fetchMock)

    const view = renderSidebar(registry, queryClient, { onPickDm })

    // 0 sidechats & 0 tasks -> + is visible on the bot row, expand chevron is hidden
    const newButton = view.getByTestId(tid.dmBotSidechatNew("bot_alli"))
    expect(newButton).toBeInTheDocument()
    expect(view.queryByTestId(tid.dmBotTasksToggle("bot_alli"))).toBeNull()
    expect(view.queryByTestId(tid.dmBotTasksFolder("bot_alli"))).toBeNull()
    assertZeroCloneTerminology(view.container)

    fireEvent.click(newButton)

    await waitFor(() => {
      expect(onPickDm).toHaveBeenCalledExactlyOnceWith("ch_new_1")
    })
    const postCalls = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST")
    expect(postCalls).toHaveLength(1)
    const [url, init] = postCalls[0] as unknown as [string, RequestInit]
    expect(url).toBe("/api/community/bots/bot_alli/sidechats")
    expect(init.method).toBe("POST")
    expect(init.body).toBe(JSON.stringify({}))
    expect(mocks.startAnalyticsTimer).toHaveBeenCalledWith(
      "nav",
      "thread.open",
      expect.objectContaining({ matchId: "ch_new_1" }),
    )
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
      "Sidechat created — your bot will reply once it comes online.",
    )
    expect(String(mocks.toast.mock.calls[0]?.[0]).toLowerCase()).not.toContain("clone")
    expect(String(mocks.toast.mock.calls[0]?.[0]).toLowerCase()).not.toContain("daemon")
    assertZeroCloneTerminology(view.container)
  })

  it("shows expand chevron when >= 1 persisted or live sidechat exists, omits + New sidechat inside folder, lazily materializes unmaterialized tasks, and navigates directly for materialized rows", async () => {
    const { registry, queryClient } = createOwnedBotRegistry({
      clones: [
        {
          id: "c_unmat",
          purpose: "Investigate deploy flake",
          status: "working",
          createdAt: "2026-12-25T01:05:00.000Z",
          dmChannelId: null,
        },
        {
          id: "c_mat",
          purpose: "Original title",
          status: "idle",
          createdAt: "2026-12-25T01:00:00.000Z",
          dmChannelId: "ch_mat_1",
        },
      ],
      persistedThreads: [
        { id: "ch_mat_1", name: "Renamed live topic", unread: true },
        { id: "ch_hist_1", name: "Earlier PR notes", unread: false },
      ],
    })
    const onPickDm = vi.fn()
    let resolvePost!: (res: Response) => void
    const fetchMock = vi.fn(
      (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST" && String(input).endsWith("/sidechats")) {
          return new Promise<Response>((resolve) => { resolvePost = resolve })
        }
        return Promise.resolve(emptyThreadsResponse())
      },
    )
    vi.stubGlobal("fetch", fetchMock)

    const view = renderSidebar(registry, queryClient, { onPickDm })

    fireEvent.click(view.getByTestId(tid.dmBotTasksToggle("bot_alli")))
    const folder = view.getByTestId(tid.dmBotTasksFolder("bot_alli"))
    // + button lives on the bot row, NOT inside the expanded folder
    expect(folder.querySelector('[data-slot="dm-bot-sidechat-new"]')).toBeNull()
    expect(view.getByTestId(tid.dmBotSidechatNew("bot_alli"))).toBeInTheDocument()
    assertZeroCloneTerminology(view.container)

    const postCalls = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST")

    // 1. Already-materialized sidechat navigates directly with ZERO POST
    const matRow = view.getByTestId(tid.dmBotTasksRow("c_mat"))
    expect(matRow).toHaveTextContent("Renamed live topic")
    expect(matRow.querySelector('[data-slot="dm-bot-sidechat-unread"]')).not.toBeNull()
    fireEvent.click(matRow)
    expect(onPickDm).toHaveBeenCalledExactlyOnceWith("ch_mat_1")
    expect(postCalls()).toHaveLength(0)

    // 2. Historical persisted sidechat navigates directly with ZERO POST
    const histRow = view.getByTestId(tid.dmBotTasksRow("ch_hist_1"))
    expect(histRow).toHaveTextContent("Earlier PR notes")
    fireEvent.click(histRow)
    expect(onPickDm).toHaveBeenCalledWith("ch_hist_1")
    expect(postCalls()).toHaveLength(0)

    // 3. Unmaterialized live task POSTs { cloneId, title } and prevents double-submit
    const unmatRow = view.getByTestId(tid.dmBotTasksRow("c_unmat"))
    fireEvent.click(unmatRow)
    fireEvent.click(unmatRow)
    expect(postCalls()).toHaveLength(1)
    expect(unmatRow).toBeDisabled()
    const [url, init] = postCalls()[0] as unknown as [string, RequestInit]
    expect(url).toBe("/api/community/bots/bot_alli/sidechats")
    expect(init.body).toBe(JSON.stringify({ cloneId: "c_unmat", title: "Investigate deploy flake" }))

    await act(async () => {
      resolvePost(contractJsonResponse({
        channelId: "ch_mat_new",
        channelRef: "/.dm/Alli#6011/#3",
        parentChannelId: "dm_alli",
        parentMessageId: "msg_op_3",
        openerSeq: 3,
        name: "Investigate deploy flake",
        cloneId: "c_unmat",
        machineOnline: true,
      }, 201))
    })

    await waitFor(() => {
      expect(onPickDm).toHaveBeenCalledWith("ch_mat_new")
    })
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it("aggregates child unread onto collapsed bot row, isolates parent DM unread when expanded, and clears sidechat unread without touching parent DM unread", async () => {
    const { registry, queryClient } = createOwnedBotRegistry({
      dmUnread: false,
      clones: [],
      persistedThreads: [
        { id: "ch_unread_sc", name: "Unread sidechat", unread: true },
        { id: "ch_read_sc", name: "Read sidechat", unread: false },
      ],
    })

    function LiveProjectedSidebar({ activeDm }: { activeDm: string | null }) {
      const dms = useDmProjection() ?? []
      return (
        <DmSidebar
          dms={dms}
          activeDm={activeDm}
          onPickDm={vi.fn()}
          onShowFriends={vi.fn()}
        />
      )
    }

    const view = renderDom(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <LiveProjectedSidebar activeDm={null} />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    // 1. Collapsed bot row shows aggregated unread dot even though parent DM itself is read
    const parentRow = view.getByTestId(tid.dmRow("dm_alli"))
    expect(parentRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')).not.toBeNull()

    // 2. Expand -> parent DM row has NO false unread dot; unread dot moves onto the unread sidechat row
    fireEvent.click(view.getByTestId(tid.dmBotTasksToggle("bot_alli")))
    expect(parentRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')).toBeNull()
    expect(view.getByTestId(tid.dmBotTasksRow("ch_unread_sc")).querySelector('[data-slot="dm-bot-sidechat-unread"]')).not.toBeNull()
    expect(view.getByTestId(tid.dmBotTasksRow("ch_read_sc")).querySelector('[data-slot="dm-bot-sidechat-unread"]')).toBeNull()

    // 3. Parent DM gets its own unread -> BOTH parent DM and sidechat show independent dots
    act(() => {
      writeCommunityCollectionChanges(registry, "attentionScopes", [{
        scopeId: "dm_alli",
        channelId: "dm_alli",
        serverId: null,
        parentChannelId: null,
        lastUnreadSeq: 5,
        ordinaryUnread: true,
        attentionCount: 0,
        lastAttentionSeq: null,
      }])
    })
    expect(parentRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')).not.toBeNull()
    expect(view.getByTestId(tid.dmBotTasksRow("ch_unread_sc")).querySelector('[data-slot="dm-bot-sidechat-unread"]')).not.toBeNull()

    // 4. Clearing sidechat unread (markRead) clears ONLY the sidechat dot; parent main DM dot stays intact
    await act(async () => {
      await Promise.all([
        registry.collections.attentionScopes.preload(),
        registry.collections.attentionItems.preload(),
      ])
      commitConfirmedAttentionScopeRead(registry, "ch_unread_sc", 3)
    })
    await waitFor(() => {
      expect(view.getByTestId(tid.dmBotTasksRow("ch_unread_sc")).querySelector('[data-slot="dm-bot-sidechat-unread"]')).toBeNull()
    })
    expect(parentRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')).not.toBeNull()

    assertZeroCloneTerminology(view.container)
  })

  it("auto-expands the bot folder and highlights the active sidechat row with aria-current='page'", () => {
    const { registry, queryClient } = createOwnedBotRegistry({
      clones: [],
      persistedThreads: [
        { id: "ch_active", name: "Active sidechat", unread: true },
        { id: "ch_other", name: "Other sidechat", unread: true },
      ],
    })

    const view = renderSidebar(registry, queryClient, { activeDm: "ch_active" })

    const folder = view.getByTestId(tid.dmBotTasksFolder("bot_alli"))
    expect(folder).toBeInTheDocument()

    const activeRow = view.getByTestId(tid.dmBotTasksRow("ch_active"))
    expect(activeRow).toHaveAttribute("aria-current", "page")
    expect(activeRow).toHaveAttribute("data-active", "true")
    expect(activeRow.querySelector('[data-slot="dm-bot-sidechat-unread"]')).toBeNull()

    const otherRow = view.getByTestId(tid.dmBotTasksRow("ch_other"))
    expect(otherRow).not.toHaveAttribute("aria-current")
    expect(otherRow.querySelector('[data-slot="dm-bot-sidechat-unread"]')).not.toBeNull()

    const toggle = view.getByTestId(tid.dmBotTasksToggle("bot_alli"))
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    fireEvent.click(toggle)
    expect(view.queryByTestId(tid.dmBotTasksFolder("bot_alli"))).toBeNull()

    assertZeroCloneTerminology(view.container)
  })
})

describe("DM sidechat ChannelHeader uses Bot Avatar + Bot Name and editable secondary topic", () => {
  it("renders Bot Avatar + Bot Name with no # icon and editable secondary topic", () => {
    const onRename = vi.fn()
    const view = renderDom(
      <ChannelHeader
        channel="Alli"
        kind="thread"
        leadingIcon={<Avatar label="A" seed="bot_alli" size={24} presence="online" />}
        secondaryTopic={{ value: "Fix OAuth callback race", placeholder: "Untitled" }}
        allowFreeformRename
        allowEmptyRename={false}
        renameValue="Fix OAuth callback race"
        renameTitle="Rename sidechat"
        renamePlaceholder="Topic name"
        renameAriaLabel="Sidechat topic"
        rightPanel={null}
        onToggle={vi.fn()}
        tools={{ threads: false, pinned: false, members: false }}
        onRename={onRename}
        showLeave={false}
      />,
    )

    expect(view.container.querySelector('[data-channel-header-icon]')).toBeNull()
    expect(view.container.querySelector('[data-slot="channel-header-title"]')).toHaveTextContent("Alli")
    const topicButton = view.container.querySelector<HTMLButtonElement>('[data-slot="channel-header-topic"]')!
    expect(topicButton).toHaveTextContent("Fix OAuth callback race")
    expect(view.container.textContent).not.toContain("#")
    assertZeroCloneTerminology(view.container)

    fireEvent.click(topicButton)
    const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Sidechat topic"]')!
    expect(input).toBeTruthy()
    expect(input.value).toBe("Fix OAuth callback race")
  })
})

describe("DmSidebar virtualizer re-measures expanded rows after order changes", () => {
  it("re-measures connected row elements immediately after virtualizer.measure() so expanded bot folders never overlap subsequent rows", () => {
    const callOrder: string[] = []
    const connectedRow = document.createElement("div")
    document.body.appendChild(connectedRow)
    const detachedRow = document.createElement("div")
    try {
      const measure = vi.fn(() => { callOrder.push("measure") })
      const measureElement = vi.fn((node: Element | null) => {
        if (node === connectedRow) callOrder.push("measureElement:connected")
        if (node === detachedRow) callOrder.push("measureElement:detached")
      })
      const virtualizer = {
        measure,
        measureElement,
        elementsCache: new Map<string | number, Element>([
          ["dm_alli", connectedRow],
          ["dm_detached", detachedRow],
        ]),
      } as unknown as Virtualizer<HTMLDivElement, Element>

      function Harness({ orderKey }: { orderKey: string }) {
        useVirtualizerOrderMeasure(virtualizer, orderKey)
        return null
      }

      const view = renderDom(<Harness orderKey="dm_alli:0,dm_nova:0" />)
      expect(measure).not.toHaveBeenCalled()
      expect(measureElement).not.toHaveBeenCalled()

      view.rerender(<Harness orderKey="dm_alli:0,dm_nova:0,dm_evan:0" />)
      expect(callOrder).toEqual(["measure", "measureElement:connected"])
    } finally {
      connectedRow.remove()
    }
  })
})

describe("PR #2699 R2 P1 regressions (cold-load chevron, active-DM unread, ghost pruning, concurrent/aborted open)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("renders the expand chevron on cold load when dm.hasSidechats is true with 0 live clones and 0 cached child threads (P1 #13)", async () => {
    const { registry, queryClient } = createOwnedBotRegistry({
      clones: [],
      persistedThreads: [],
    })
    const fetchMock = vi.spyOn(globalThis, "fetch")
    fetchMock.mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input)
      if (url.includes("/api/community/channels/dm_alli/threads")) {
        return contractJsonResponse({
          contractVersion: BUSINESS_SCHEMA_VERSION,
          channelId: "dm_alli",
          channel: {
            id: "dm_alli",
            type: "dm",
            serverId: null,
            categoryId: null,
            name: null,
            topic: "",
            parentChannelId: null,
            parentMessageId: null,
            creatorId: null,
            position: 0,
            archived: false,
            createdAt: "2026-12-25T00:00:00.000Z",
            lastMessageAt: "2026-12-25T01:00:00.000Z",
            messageCount: 1,
          },
          threads: [{
            id: "ch_cold_hist",
            type: "thread",
            serverId: null,
            categoryId: null,
            name: "Yesterday's cold sidechat",
            topic: "",
            parentChannelId: "dm_alli",
            parentMessageId: "msg_op_cold",
            creatorId: "u_owner",
            position: 0,
            archived: false,
            createdAt: "2026-12-24T10:00:00.000Z",
            lastMessageAt: "2026-12-24T12:00:00.000Z",
            messageCount: 3,
          }],
          page: { hasMore: false, nextCursor: null },
          included: { messages: [], profiles: [], members: [], tags: [], participantCounts: [] },
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const view = renderDom(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <DmSidebar
            dms={[{ ...botDmRow, hasSidechats: true }]}
            activeDm={null}
            onPickDm={vi.fn()}
            onShowFriends={vi.fn()}
          />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    const toggle = view.getByTestId(tid.dmBotTasksToggle("bot_alli"))
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(view.getByTestId(tid.dmBotTasksRow("ch_cold_hist"))).toHaveTextContent("Yesterday's cold sidechat")
    })
    assertZeroCloneTerminology(view.container)
  })

  it("keeps the collapsed bot row unread dot visible even while viewing the bot's main DM (P1 #14)", () => {
    const { registry, queryClient } = createOwnedBotRegistry({
      clones: [],
      persistedThreads: [{ id: "ch_unread_sc", name: "Unread sidechat", unread: true }],
    })

    const view = renderDom(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <DmSidebar
            dms={[{ ...botDmRow, unread: false }]}
            activeDm="dm_alli"
            onPickDm={vi.fn()}
            onShowFriends={vi.fn()}
          />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    const parentRow = view.getByTestId(tid.dmRow("dm_alli"))
    expect(parentRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')).not.toBeNull()

    fireEvent.click(view.getByTestId(tid.dmBotTasksToggle("bot_alli")))
    expect(parentRow.querySelector('[data-slot="dm-sidebar-unread-indicator"]')).toBeNull()
    expect(view.getByTestId(tid.dmBotTasksRow("ch_unread_sc")).querySelector('[data-slot="dm-bot-sidechat-unread"]')).not.toBeNull()
  })

  it("prunes deleted or archived ghost sidechats when GET /threads returns hasMore: false (P1 #17)", async () => {
    const { registry, queryClient } = createOwnedBotRegistry({
      clones: [],
      persistedThreads: [
        { id: "ch_alive", name: "Still active" },
        { id: "ch_deleted_ghost", name: "Deleted elsewhere" },
      ],
    })
    const fetchMock = vi.spyOn(globalThis, "fetch")
    fetchMock.mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input)
      if (url.includes("/api/community/channels/dm_alli/threads")) {
        return contractJsonResponse({
          contractVersion: BUSINESS_SCHEMA_VERSION,
          channelId: "dm_alli",
          channel: {
            id: "dm_alli",
            type: "dm",
            serverId: null,
            categoryId: null,
            name: null,
            topic: "",
            parentChannelId: null,
            parentMessageId: null,
            creatorId: null,
            position: 0,
            archived: false,
            createdAt: "2026-12-25T00:00:00.000Z",
            lastMessageAt: "2026-12-25T01:00:00.000Z",
            messageCount: 1,
          },
          threads: [{
            id: "ch_alive",
            type: "thread",
            serverId: null,
            categoryId: null,
            name: "Still active",
            topic: "",
            parentChannelId: "dm_alli",
            parentMessageId: "msg_op_alive",
            creatorId: "u_owner",
            position: 0,
            archived: false,
            createdAt: "2026-12-25T00:00:00.000Z",
            lastMessageAt: "2026-12-25T01:00:00.000Z",
            messageCount: 1,
          }],
          page: { hasMore: false, nextCursor: null },
          included: { messages: [], profiles: [], members: [], tags: [], participantCounts: [] },
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const view = renderDom(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <DmSidebar
            dms={[botDmRow]}
            activeDm={null}
            onPickDm={vi.fn()}
            onShowFriends={vi.fn()}
          />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    fireEvent.click(view.getByTestId(tid.dmBotTasksToggle("bot_alli")))
    await waitFor(() => {
      expect(view.queryByTestId(tid.dmBotTasksRow("ch_deleted_ghost"))).toBeNull()
    })
    expect(view.getByTestId(tid.dmBotTasksRow("ch_alive"))).toBeInTheDocument()
  })

  it("tracks concurrent pending sidechat keys independently and cancels navigation when unmounting or switching route mid-POST (P1 #18)", async () => {
    const taskA: BotCloneSummaryWithSidechat = {
      id: "c_task_a",
      purpose: "Task A",
      status: "idle",
      createdAt: "2026-12-25T01:00:00.000Z",
      dmChannelId: null,
    }
    const taskB: BotCloneSummaryWithSidechat = {
      id: "c_task_b",
      purpose: "Task B",
      status: "idle",
      createdAt: "2026-12-25T01:01:00.000Z",
      dmChannelId: null,
    }
    const { registry, queryClient } = createOwnedBotRegistry({ clones: [taskA, taskB] })
    const resolvers: Array<{ signal?: AbortSignal | null; resolve: (res: Response) => void }> = []
    const fetchMock = vi.spyOn(globalThis, "fetch")
    fetchMock.mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input)
      if (url.includes("/api/community/bots/bot_alli/sidechats")) {
        return new Promise<Response>((resolve) => {
          resolvers.push({ signal: init?.signal, resolve })
        })
      }
      return Promise.resolve(contractJsonResponse({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        channelId: "dm_alli",
        channel: {
          id: "dm_alli",
          type: "dm",
          serverId: null,
          categoryId: null,
          name: null,
          topic: "",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: null,
          position: 0,
          archived: false,
          createdAt: "2026-12-25T00:00:00.000Z",
          lastMessageAt: "2026-12-25T01:00:00.000Z",
          messageCount: 1,
        },
        threads: [],
        page: { hasMore: false, nextCursor: null },
        included: { messages: [], profiles: [], members: [], tags: [], participantCounts: [] },
      }))
    })

    const onPickDm = vi.fn()
    const view = renderDom(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <DmSidebar
            dms={[botDmRow]}
            activeDm="dm_alli"
            onPickDm={onPickDm}
            onShowFriends={vi.fn()}
          />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    fireEvent.click(view.getByTestId(tid.dmBotTasksToggle("bot_alli")))
    const btnA = view.getByTestId(tid.dmBotTasksRow("c_task_a")) as HTMLButtonElement
    const btnB = view.getByTestId(tid.dmBotTasksRow("c_task_b")) as HTMLButtonElement
    fireEvent.click(btnA)
    fireEvent.click(btnB)

    await waitFor(() => {
      expect(resolvers).toHaveLength(2)
      expect(btnA).toBeDisabled()
      expect(btnB).toBeDisabled()
    })

    // Switching activeDm mid-flight aborts in-flight POSTs and prevents navigation hijack.
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <DmSidebar
            dms={[botDmRow]}
            activeDm="dm_other"
            onPickDm={onPickDm}
            onShowFriends={vi.fn()}
          />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )
    expect(resolvers[0]!.signal?.aborted).toBe(true)
    expect(resolvers[1]!.signal?.aborted).toBe(true)

    await act(async () => {
      resolvers[0]!.resolve(contractJsonResponse({
        channelId: "ch_sc_a",
        channelRef: "/.dm/Alli#6011/#10",
        parentChannelId: "dm_alli",
        parentMessageId: "msg_op_a",
        openerSeq: 10,
        name: "Task A",
        cloneId: "c_task_a",
        machineOnline: true,
      }))
      resolvers[1]!.resolve(contractJsonResponse({
        channelId: "ch_sc_b",
        channelRef: "/.dm/Alli#6011/#11",
        parentChannelId: "dm_alli",
        parentMessageId: "msg_op_b",
        openerSeq: 11,
        name: "Task B",
        cloneId: "c_task_b",
        machineOnline: true,
      }))
    })
    expect(onPickDm).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("surfaces toast errors when opening an unbound live sidechat or creating a new sidechat fails", async () => {
    const failTask: BotCloneSummaryWithSidechat = {
      id: "c_fail_open",
      purpose: "Failing Task",
      status: "working",
      createdAt: "2026-12-25T01:00:00.000Z",
      dmChannelId: null,
    }
    const { registry, queryClient } = createOwnedBotRegistry({ clones: [failTask] })
    const fetchMock = vi.spyOn(globalThis, "fetch")

    fetchMock.mockImplementation((input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input)
      if (url.includes("/api/community/bots/bot_alli/sidechats")) {
        return Promise.resolve(contractJsonResponse({ error: "boom" }, 500))
      }
      return Promise.resolve(contractJsonResponse({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        channelId: "dm_alli",
        channel: {
          id: "dm_alli",
          type: "dm",
          serverId: null,
          categoryId: null,
          name: null,
          topic: "",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: null,
          position: 0,
          archived: false,
          createdAt: "2026-12-25T00:00:00.000Z",
          lastMessageAt: "2026-12-25T01:00:00.000Z",
          messageCount: 1,
        },
        threads: [],
        page: { hasMore: false, nextCursor: null },
        included: { messages: [], profiles: [], members: [], tags: [], participantCounts: [] },
      }))
    })

    const onPickDm = vi.fn()
    const view = renderDom(
      <QueryClientProvider client={queryClient}>
        <CommunityDbProvider registry={registry}>
          <DmSidebar
            dms={[botDmRow]}
            activeDm="dm_alli"
            onPickDm={onPickDm}
            onShowFriends={vi.fn()}
          />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )

    fireEvent.click(view.getByTestId(tid.dmBotTasksToggle("bot_alli")))
    fireEvent.click(view.getByTestId(tid.dmBotTasksRow("c_fail_open")))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalled()
    })

    mocks.toastError.mockClear()
    fireEvent.click(view.getByLabelText("New sidechat"))
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalled()
    })
    expect(onPickDm).not.toHaveBeenCalled()
  })
})
