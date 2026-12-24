import { describe, expect, it, vi, afterEach } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  type BotCloneSummaryWithSidechat,
} from "@alook/shared"
import {
  botSidechatItemFromLiveTask,
  createBotSidechat,
  mergeBotSidechats,
} from "./bot-sidechats"

const liveTask = (
  id: string,
  purpose: string,
  overrides: Partial<BotCloneSummaryWithSidechat> = {},
): BotCloneSummaryWithSidechat => ({
  id,
  purpose,
  status: "working",
  createdAt: "2026-12-25T01:00:00.000Z",
  ...overrides,
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("mergeBotSidechats", () => {
  it("deduplicates live tasks and persisted threads by channelId, preferring persisted thread name while preserving live status, model, and unread", () => {
    const merged = mergeBotSidechats({
      liveTasks: [
        liveTask("c_1", "Original purpose", {
          dmChannelId: "ch_sc_1",
          status: "working",
          backend: "claude",
          model: "claude-sonnet-4-5",
          workingSince: "2026-12-25T01:05:00.000Z",
        }),
        liveTask("c_2", "Unmaterialized background task", {
          dmChannelId: null,
          status: "idle",
          backend: "codex-cli",
          model: "gpt-5.4",
        }),
      ],
      persistedThreads: [
        {
          id: "ch_sc_1",
          name: "Renamed sidechat",
          archived: false,
          lastMessageAt: "2026-12-25T01:04:00.000Z",
          createdAt: "2026-12-25T01:00:00.000Z",
        },
        {
          id: "ch_sc_old",
          name: "Historical debugging",
          archived: false,
          lastMessageAt: "2026-12-24T22:00:00.000Z",
          createdAt: "2026-12-24T20:00:00.000Z",
        },
        {
          id: "ch_sc_newer_hist",
          name: "   ",
          archived: false,
          lastMessageAt: null,
          createdAt: "2026-12-25T00:30:00.000Z",
        },
        {
          id: "ch_sc_archived",
          name: "Archived sidechat",
          archived: true,
          lastMessageAt: "2026-12-25T02:00:00.000Z",
        },
      ],
      unreadChannelIds: new Set(["ch_sc_1", "ch_sc_old"]),
    })

    expect(merged).toEqual([
      {
        key: "ch_sc_1",
        rowId: "c_1",
        channelId: "ch_sc_1",
        cloneId: "c_1",
        title: "Renamed sidechat",
        status: "working",
        unread: true,
        backend: "claude",
        model: "claude-sonnet-4-5",
        activityAt: "2026-12-25T01:05:00.000Z",
      },
      {
        key: "c_2",
        rowId: "c_2",
        channelId: null,
        cloneId: "c_2",
        title: "Unmaterialized background task",
        status: "idle",
        unread: false,
        backend: "codex-cli",
        model: "gpt-5.4",
        activityAt: "2026-12-25T01:00:00.000Z",
      },
      {
        key: "ch_sc_newer_hist",
        rowId: "ch_sc_newer_hist",
        channelId: "ch_sc_newer_hist",
        cloneId: null,
        title: "Sidechat",
        status: "idle",
        unread: false,
        backend: null,
        model: null,
        activityAt: "2026-12-25T00:30:00.000Z",
      },
      {
        key: "ch_sc_old",
        rowId: "ch_sc_old",
        channelId: "ch_sc_old",
        cloneId: null,
        title: "Historical debugging",
        status: "idle",
        unread: true,
        backend: null,
        model: null,
        activityAt: "2026-12-24T22:00:00.000Z",
      },
    ])
  })

  it("deduplicates multiple live tasks pointing to the same dmChannelId, letting working beat idle", () => {
    const merged = mergeBotSidechats({
      liveTasks: [
        liveTask("c_idle", "Idle copy", { dmChannelId: "ch_dup", status: "idle" }),
        liveTask("c_working", "Working copy", { dmChannelId: "ch_dup", status: "working" }),
        liveTask("c_second_idle", "Second idle", { dmChannelId: "ch_dup", status: "idle" }),
      ],
      persistedThreads: [
        { id: "ch_dup", name: "  ", archived: false, lastMessageAt: null, createdAt: null },
        { id: "ch_dup", name: "Duplicate thread entry", archived: false },
      ],
    })

    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({
      key: "ch_dup",
      rowId: "c_working",
      channelId: "ch_dup",
      cloneId: "c_working",
      title: "Working copy",
      status: "working",
      unread: false,
    })
  })

  it("falls back to 'Sidechat' when both thread name and task purpose are blank, and tie-breaks equal timestamps by id descending", () => {
    const merged = mergeBotSidechats({
      liveTasks: [
        liveTask("c_blank_live", "   ", { dmChannelId: "ch_blank", createdAt: "" }),
        liveTask("c_blank_unmat", "   ", { dmChannelId: "   ", createdAt: "" }),
      ],
      persistedThreads: [
        { id: "ch_blank", name: "   ", archived: false, lastMessageAt: null, createdAt: null },
        { id: "ch_a", name: "Alpha", archived: false, lastMessageAt: "2026-12-25T01:00:00.000Z" },
        { id: "ch_b", name: "Beta", archived: false, lastMessageAt: "2026-12-25T01:00:00.000Z" },
        { id: "ch_empty_ts", name: "No time", archived: false, lastMessageAt: null, createdAt: null },
      ],
    })

    expect(merged.map((item) => [item.rowId, item.title])).toEqual([
      ["c_blank_live", "Sidechat"],
      ["c_blank_unmat", "Sidechat"],
      ["ch_b", "Beta"],
      ["ch_a", "Alpha"],
      ["ch_empty_ts", "No time"],
    ])
  })

  it("maps a single live task cleanly via botSidechatItemFromLiveTask", () => {
    const item = botSidechatItemFromLiveTask(
      liveTask("c_solo", "   ", {
        dmChannelId: "ch_solo",
        workingSince: null,
        createdAt: "",
      }),
      new Set(["ch_solo"]),
    )
    expect(item).toEqual({
      key: "ch_solo",
      rowId: "c_solo",
      channelId: "ch_solo",
      cloneId: "c_solo",
      title: "Sidechat",
      status: "working",
      unread: true,
      backend: null,
      model: null,
      activityAt: "",
    })
  })
})

describe("createBotSidechat", () => {
  it("POSTs to /api/community/bots/:botId/sidechats with encoded botId and JSON payload", async () => {
    const payload = {
      channelId: "ch_sc_1",
      channelRef: "/.dm/Alli#6011/#2",
      parentChannelId: "dm_1",
      parentMessageId: "msg_1",
      openerSeq: 2,
      name: "Sidechat",
      cloneId: "c_1",
      machineOnline: true,
    }
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(payload), {
        status: 201,
        headers: {
          "content-type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }),
    )
    vi.stubGlobal("fetch", fetchMock)
    const controller = new AbortController()

    const result = await createBotSidechat(
      "bot/1",
      { cloneId: "c_1", title: "Audit sidechat" },
      { signal: controller.signal },
    )

    expect(result).toEqual(payload)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("/api/community/bots/bot%2F1/sidechats")
    expect(init.method).toBe("POST")
    expect(init.body).toBe(JSON.stringify({ cloneId: "c_1", title: "Audit sidechat" }))
    expect(init.signal).toBe(controller.signal)
  })
})
