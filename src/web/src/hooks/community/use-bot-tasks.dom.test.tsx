// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, render, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { BotTasksShellSubscription } from "@/hooks/community/focused-tab-subscriptions"
import { pruneBotTasksForRemovedBots } from "@/lib/community/bots/bot-cache-lifecycle"
import {
  useBotTasks,
  useChannelBotTasksMap,
} from "@/hooks/community/use-bot-tasks"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import type { BotTask } from "@/lib/community/models/bot-task"
import { communityKeys } from "@/lib/query-keys"
import { CommunityRuntimeProvider } from "@/stores/community/runtime"

const apiFetchMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client")
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  }
})

function makeTask(overrides: Partial<BotTask> = {}): BotTask {
  return {
    id: overrides.id ?? "msg_1",
    messageId: overrides.messageId ?? overrides.id ?? "msg_1",
    channelId: overrides.channelId ?? "ch_live",
    serverId: overrides.serverId ?? "srv_1",
    serverName: overrides.serverName ?? "Server",
    channelName: overrides.channelName ?? "general",
    title: overrides.title ?? "Task title",
    status: overrides.status ?? "running",
    participants: overrides.participants ?? [],
    createdAt: overrides.createdAt ?? "2026-12-28T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-12-28T00:00:00.000Z",
    ...overrides,
  }
}

function makeWrapper(client: QueryClient, registry: ReturnType<typeof createCommunityDbRegistry>) {
  return function Wrapper({ children }: { children?: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <CommunityRuntimeProvider value={{ runtime: registry.runtime }}>
            <CurrentUserProvider initialUser={{ id: "viewer-1", email: "viewer@alook.ai" }}>
              {children}
            </CurrentUserProvider>
          </CommunityRuntimeProvider>
        </CommunityDbProvider>
      </QueryClientProvider>
    )
  }
}

beforeEach(() => {
  apiFetchMock.mockReset()
})

describe("useBotTasks & BotTasksShellSubscription (R2-P1-11 & R2-P1-12)", () => {
  it(
    "clears ghost tasks without active bots, cancels in-flight fetch, prunes removedBotIds, and keeps shell sub live",
    async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const registry = createCommunityDbRegistry(client, "viewer-1")
      const unregister = registerCommunityDbRegistry(registry)
      const wrapper = makeWrapper(client, registry)
      const activeBot = { id: "bot-a", name: "Alli", isActive: true }
      const soloTask = makeTask({
        id: "m_solo",
        channelId: "ch_live",
        participants: [{
          botId: "bot-a",
          botName: "Alli",
          status: "running",
          updatedAt: "2026-12-28T00:00:00.000Z",
          createdAt: "2026-12-28T00:00:00.000Z",
        }],
      })
      const sharedTask = makeTask({
        id: "m_shared",
        channelId: "ch_live",
        participants: [
          {
            botId: "bot-a",
            botName: "Alli",
            status: "running",
            updatedAt: "2026-12-28T00:00:00.000Z",
            createdAt: "2026-12-28T00:00:00.000Z",
          },
          {
            botId: "bot-b",
            botName: "Maia",
            status: "running",
            updatedAt: "2026-12-28T00:00:00.000Z",
            createdAt: "2026-12-28T00:00:00.000Z",
          },
        ],
      })
      let listTasksCalls = 0
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === "/api/community/bots") return { bots: [] }
        if (path === "/api/community/bots/tasks") {
          listTasksCalls += 1
          return { tasks: [soloTask, sharedTask] }
        }
        return {}
      })

      try {
        // 0. Edge guards for pruneBotTasksForRemovedBots: empty IDs / empty cache / non-matching ID.
        expect(pruneBotTasksForRemovedBots(client, [])).toBe(false)
        expect(pruneBotTasksForRemovedBots(client, ["bot-a"])).toBe(false)

        // 1. R2-P1-12: Viewer with 0 owned active bots triggers 0 /bots/tasks boot fetches via shell subscription.
        client.setQueryData(communityKeys.bots(), { bots: [] })
        registry.runtime.ws.actions.applyBotRuntimeSnapshot([])
        registry.runtime.ws.actions.setHasBotTasks(true)
        const shellSub = render(<BotTasksShellSubscription />, { wrapper })
        const channelProbe = renderHook(() => useChannelBotTasksMap("ch_live"), { wrapper })
        await Promise.resolve()
        expect(listTasksCalls).toBe(0)
        expect(channelProbe.result.current).toBeUndefined()

        // 2. R2-P1-12: With an owned active bot and NO RailStatusDock mounted (Focused Tab / hidden icon),
        // BotTasksShellSubscription fetches tasks and feeds useChannelBotTasksMap for MessageTaskPill.
        act(() => {
          client.setQueryData(communityKeys.bots(), { bots: [activeBot] })
        })
        await waitFor(() => expect(listTasksCalls).toBe(1))
        await waitFor(() => expect(channelProbe.result.current?.size).toBe(2))

        // 3. R2-P1-11: pruneBotTasksForRemovedBots ignores unrelated bot IDs, removes sole-participant task,
        // and prunes shared participant.
        expect(pruneBotTasksForRemovedBots(client, ["bot-unrelated"])).toBe(false)
        act(() => {
          expect(pruneBotTasksForRemovedBots(client, ["bot-a"])).toBe(true)
        })
        expect(channelProbe.result.current?.has("m_solo")).toBe(false)
        expect(channelProbe.result.current?.get("m_shared")?.participants.map((p) => p.botId)).toEqual(["bot-b"])

        // 4. R2-P1-11: Disabling the last active bot clears cached botTasks() and returns [] (zero ghost tasks).
        const hookProbe = renderHook(() => useBotTasks({ enabled: true }), { wrapper })
        expect(hookProbe.result.current.tasks).toHaveLength(1)
        act(() => {
          client.setQueryData(communityKeys.bots(), { bots: [{ ...activeBot, isActive: false }] })
        })
        await waitFor(() => {
          expect(hookProbe.result.current.tasks).toEqual([])
          expect(channelProbe.result.current).toBeUndefined()
        })
        expect(client.getQueryData<{ tasks: unknown[] }>(communityKeys.botTasks())?.tasks).toEqual([])

        // 5. Cancels an in-flight /bots/tasks fetch when the last active bot is disabled mid-request.
        let capturedSignal: AbortSignal | undefined
        apiFetchMock.mockImplementation((path: string, init?: { signal?: AbortSignal }) => {
          if (path === "/api/community/bots/tasks") {
            listTasksCalls += 1
            capturedSignal = init?.signal
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
            })
          }
          return Promise.resolve({ bots: [] })
        })
        act(() => {
          client.setQueryData(communityKeys.bots(), { bots: [activeBot] })
          void client.invalidateQueries({ queryKey: communityKeys.botTasks(), exact: true, refetchType: "active" })
        })
        await waitFor(() => expect(capturedSignal).toBeDefined())
        expect(capturedSignal?.aborted).toBe(false)
        act(() => {
          client.setQueryData(communityKeys.bots(), { bots: [{ ...activeBot, isActive: false }] })
        })
        await waitFor(() => expect(capturedSignal?.aborted).toBe(true))
        expect(hookProbe.result.current.tasks).toEqual([])

        hookProbe.unmount()
        channelProbe.unmount()
        shellSub.unmount()
      } finally {
        unregister()
        client.clear()
      }
    },
  )

  it("fetches /bots/tasks eagerly when explicitly opened before WS runtime hydration", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "viewer-1")
    const unregister = registerCommunityDbRegistry(registry)
    const wrapper = makeWrapper(client, registry)
    const activeBot = { id: "bot_1", name: "Alli", isActive: true }
    let listTasksCalls = 0
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/api/community/bots") return Promise.resolve({ bots: [activeBot] })
      if (path === "/api/community/bots/tasks") {
        listTasksCalls += 1
        return Promise.resolve({
          tasks: [makeTask({ id: "t_eager", channelId: "ch_1" })],
        })
      }
      return Promise.resolve({})
    })
    try {
      client.setQueryData(communityKeys.bots(), { bots: [activeBot] })
      const probe = renderHook(() => useBotTasks({ enabled: true, eager: true }), { wrapper })
      await waitFor(() => expect(probe.result.current.tasks).toHaveLength(1))
      expect(listTasksCalls).toBe(1)
      probe.unmount()
    } finally {
      unregister()
      client.clear()
    }
  })
})
