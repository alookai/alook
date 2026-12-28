import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createElement, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook, waitFor } from "@/test/react-dom-harness"
import { ApiError } from "@/lib/errors"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { applySoftDeletedMessageToDb } from "@/lib/community-db/sync-ws-project"
import {
  retireBotChannelDirectories,
  retireBotDirectoryScopes,
  retireBotServerDirectories,
} from "@/lib/community/bots/bot-directory-lifecycle"
import { communityKeys } from "@/lib/query-keys"
import { useBotMarks } from "./use-bot-marks"

const apiFetch = vi.fn()
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetch(...args),
}))

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
}

function renderBotMarks(botId: string | null, queryClient = createQueryClient()) {
  const wrapper = ({ children }: PropsWithChildren) => createElement(
    QueryClientProvider,
    { client: queryClient },
    children,
  )
  return {
    ...renderHook(() => useBotMarks(botId), { wrapper }),
    queryClient,
  }
}

describe("useBotMarks", () => {
  beforeEach(() => {
    apiFetch.mockReset()
  })

  it("fetches the owned bot's mark queue and stays disabled without a bot id", async () => {
    apiFetch.mockResolvedValueOnce({
      marked: [{ id: "mark_1", m: { id: "message_1", content: "Ship it" } }],
    })
    const rendered = renderBotMarks("bot_1")
    await waitFor(() => expect(rendered.result.current.marks).toHaveLength(1))

    expect(apiFetch).toHaveBeenCalledWith("/api/community/bots/bot_1/marks", expect.objectContaining({ signal: expect.any(AbortSignal), assertActive: expect.any(Function), authenticationAccount: "viewer", onUnauthorized: expect.any(Function) }))
    renderBotMarks(null)
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it("reports owner-gate 404s without retrying", async () => {
    apiFetch.mockRejectedValueOnce(new ApiError("not found", 404))
    const rendered = renderBotMarks("bot_1")
    await waitFor(() => expect(rendered.result.current.isNotFound).toBe(true))

    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it("refetches the authoritative queue whenever the profile remounts", async () => {
    apiFetch.mockResolvedValue({ marked: [] })
    const queryClient = createQueryClient()
    const first = renderBotMarks("bot_1", queryClient)
    await waitFor(() => {
      expect(apiFetch).toHaveBeenCalledOnce()
      expect(first.result.current.isLoading).toBe(false)
    })

    first.unmount()
    renderBotMarks("bot_1", queryClient)
    await waitFor(() => expect(apiFetch).toHaveBeenCalledTimes(2))
    expect(apiFetch).toHaveBeenNthCalledWith(2, "/api/community/bots/bot_1/marks", expect.objectContaining({ signal: expect.any(AbortSignal), assertActive: expect.any(Function), authenticationAccount: "viewer", onUnauthorized: expect.any(Function) }))
  })

  it(
    "R2-P1-13 & R2-P1-14: prunes deleted message/channel/server marks without forcing AbortError",
    async () => {
      const initialMarks = [
        { id: "mk_msg", serverId: "srv_keep", channelId: "ch_keep", m: { id: "msg_del", content: "Delete me" } },
        { id: "mk_ch", serverId: "srv_keep", channelId: "ch_del", m: { id: "msg_ch", content: "Channel mark" } },
        { id: "mk_srv", serverId: "srv_del", channelId: "ch_srv", m: { id: "msg_srv", content: "Server mark" } },
        { id: "mk_keep", serverId: "srv_keep", channelId: "ch_keep", m: { id: "msg_keep", content: "Keep me" } },
      ]
      let currentMarks = initialMarks
      apiFetch.mockImplementation(async () => ({ marked: currentMarks }))

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      })
      queryClient.setQueryData(communityKeys.inboxMarked(), {
        marked: [
          { id: "im_1", serverId: "srv_keep", channelId: "ch_keep", m: { id: "msg_del" } },
          { id: "im_2", serverId: "srv_keep", channelId: "ch_keep", m: { id: "msg_keep" } },
        ],
      })
      const rendered = renderBotMarks("bot_1", queryClient)
      await waitFor(() => expect(rendered.result.current.marks).toHaveLength(4))
      const registry = getCommunityDbRegistry(queryClient)!

      // Deleting a marked message prunes inboxMarked() and botMarks() cleanly with zero AbortError.
      currentMarks = initialMarks.slice(1)
      applySoftDeletedMessageToDb(registry, {
        channelId: "ch_keep",
        messageId: "msg_del",
        deletedAt: "2026-12-28T00:00:00.000Z",
      })
      const prunedInbox = queryClient.getQueryData<{ marked: Array<{ m: { id: string } }> }>(
        communityKeys.inboxMarked(),
      )
      expect(prunedInbox?.marked.map((r) => r.m.id)).toEqual(["msg_keep"])
      const readIds = () => rendered.result.current.marks.map((m) => m.id)
      await waitFor(() => expect(readIds()).toEqual(["mk_ch", "mk_srv", "mk_keep"]))
      expect(rendered.result.current.isError).toBe(false)

      // Deleting a channel with marks prunes immediately and refetches cleanly without AbortError.
      currentMarks = initialMarks.slice(2)
      await retireBotChannelDirectories(registry, "ch_del")
      await waitFor(() => expect(readIds()).toEqual(["mk_srv", "mk_keep"]))
      expect(rendered.result.current.isError).toBe(false)

      // Deleting a server with marks prunes immediately and refetches cleanly without AbortError.
      currentMarks = initialMarks.slice(3)
      await retireBotServerDirectories(registry, "srv_del")
      await waitFor(() => expect(readIds()).toEqual(["mk_keep"]))
      expect(rendered.result.current.isError).toBe(false)

      // Deleting the bot itself still retires the query cleanly.
      await retireBotDirectoryScopes(registry, [{ kind: "bot", id: "bot_1" }])
      await waitFor(() => expect(rendered.result.current.isError).toBe(true))
      rendered.unmount()
      queryClient.clear()
    },
  )
})
