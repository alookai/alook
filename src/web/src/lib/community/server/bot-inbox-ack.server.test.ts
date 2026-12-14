import { beforeEach, describe, expect, it, vi } from "vitest"

const mockBumpReadCursor = vi.fn()
const mockRequireMessageSurfaceAccess = vi.fn()
const mockResolveTargetForMember = vi.fn()
const mockRequireChannelMember = vi.fn()
const mockRequireDMAccess = vi.fn()

vi.mock("@alook/shared/db", () => ({
  queries: {
    communityReadState: {
      bumpReadCursor: (...args: unknown[]) => mockBumpReadCursor(...args),
    },
  },
  withD1Retry: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
}))

vi.mock("./permissions.server", () => ({
  requireMessageSurfaceAccess: (...args: unknown[]) => mockRequireMessageSurfaceAccess(...args),
  requireChannelMember: (...args: unknown[]) => mockRequireChannelMember(...args),
  requireDMAccess: (...args: unknown[]) => mockRequireDMAccess(...args),
}))

vi.mock("./resolve-ref.server", () => ({
  resolveTargetForMember: (...args: unknown[]) => mockResolveTargetForMember(...args),
}))

const mockIsDmTarget = vi.fn(() => false)

vi.mock("./message-handler.server", () => ({
  isDmTarget: (...args: unknown[]) => mockIsDmTarget(...args),
}))

import { applyBotAckCursors, mergeAckCursorResults } from "./bot-inbox-ack.server"

describe("applyBotAckCursors — D1 transient error isolation contract", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireMessageSurfaceAccess.mockResolvedValue({ ok: true })
  })

  it("isolates per-channel D1 bump errors into failed[transient_error] when isolateTransientErrors is true", async () => {
    mockBumpReadCursor.mockImplementation(async (_db: unknown, _botId: unknown, scope: { channelId: string }) => {
      if (scope.channelId === "ch_b") throw new Error("D1_ERROR: SQLITE_BUSY")
      return true
    })

    const result = await applyBotAckCursors(
      {} as never,
      "bot_1",
      [
        { channel: "/Demo#1234/alpha", channelId: "ch_a", seq: 4 },
        { channel: "/Demo#1234/beta", channelId: "ch_b", seq: 9 },
      ],
      { isolateTransientErrors: true },
    )

    expect(result).toEqual({
      ok: false,
      applied: [{ channel: "/Demo#1234/alpha", channelId: "ch_a", seq: 4 }],
      failed: [{ channel: "/Demo#1234/beta", channelId: "ch_b", seq: 9, code: "transient_error", error: "D1_ERROR: SQLITE_BUSY" }],
    })
  })

  it("isolates per-channel auth D1 errors into failed[transient_error] when isolateTransientErrors is true", async () => {
    mockRequireMessageSurfaceAccess.mockImplementation(async (_db: unknown, channelId: string) => {
      if (channelId === "ch_b") throw new Error("D1_ERROR: auth query failed")
      return { ok: true }
    })
    mockBumpReadCursor.mockResolvedValue(true)

    const result = await applyBotAckCursors(
      {} as never,
      "bot_1",
      [
        { channel: "/Demo#1234/alpha", channelId: "ch_a", seq: 4 },
        { channel: "/Demo#1234/beta", channelId: "ch_b", seq: 9 },
      ],
      { isolateTransientErrors: true },
    )

    expect(result).toEqual({
      ok: false,
      applied: [{ channel: "/Demo#1234/alpha", channelId: "ch_a", seq: 4 }],
      failed: [{ channel: "/Demo#1234/beta", channelId: "ch_b", seq: 9, code: "transient_error", error: "D1_ERROR: auth query failed" }],
    })
  })

  it("preserves default throwing behavior when isolateTransientErrors is omitted (POST /inbox/ack 500 contract)", async () => {
    mockBumpReadCursor.mockRejectedValueOnce(new Error("D1_ERROR: fatal"))

    await expect(
      applyBotAckCursors({} as never, "bot_1", [{ channel: "/Demo#1234/alpha", channelId: "ch_a", seq: 4 }]),
    ).rejects.toThrow("D1_ERROR: fatal")
  })

  it("deduplicates ref-only cursors differing only in channel casing before resolving targets", async () => {
    mockResolveTargetForMember.mockResolvedValue({ kind: "channel", channelId: "ch_case" })
    mockRequireChannelMember.mockResolvedValue({ ok: true })
    mockBumpReadCursor.mockResolvedValue(true)

    const result = await applyBotAckCursors(
      {} as never,
      "bot_1",
      [
        { channel: "/Demo#1234/General", seq: 3 },
        { channel: "/demo#1234/general", seq: 5 },
      ],
      { isolateTransientErrors: true },
    )

    expect(result.ok).toBe(true)
    expect(mockResolveTargetForMember).toHaveBeenCalledTimes(1)
  })

  it("mergeAckCursorResults drops stale preAck failures superseded by a later applied seq for the same channel", () => {
    const merged = mergeAckCursorResults(
      {
        ok: false,
        applied: [],
        failed: [{ channel: "/Demo#1234/General", seq: 5, code: "transient_error", error: "D1_ERROR: busy" }],
      },
      {
        ok: true,
        applied: [{ channel: "/demo#1234/general", seq: 6 }],
        failed: [],
      },
    )

    expect(merged).toEqual({
      ok: true,
      applied: [{ channel: "/demo#1234/general", seq: 6 }],
      failed: [],
    })
  })

  it("mergeAckCursorResults deduplicates identical (channel, seq, code) failures case-insensitively", () => {
    const merged = mergeAckCursorResults(
      {
        ok: false,
        applied: [],
        failed: [{ channel: "/Demo#1234/General", seq: 5, code: "transient_error", error: "busy 1" }],
      },
      {
        ok: false,
        applied: [],
        failed: [{ channel: "/demo#1234/general", seq: 5, code: "transient_error", error: "busy 2" }],
      },
    )

    expect(merged.ok).toBe(false)
    expect(merged.failed).toHaveLength(1)
    expect(merged.failed[0]).toMatchObject({ channel: "/Demo#1234/General", seq: 5, code: "transient_error" })
  })

  it("maps no_such_seq, 404 unresolvable vs 403 forbidden, and routes isDmTarget through requireDMAccess", async () => {
    mockRequireMessageSurfaceAccess
      .mockResolvedValueOnce({ ok: false, status: 404, error: "not found" })
      .mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden" })
      .mockResolvedValueOnce({ ok: true })
    mockBumpReadCursor.mockResolvedValueOnce(false)

    const result = await applyBotAckCursors(
      {} as never,
      "bot_1",
      [
        { channel: "/Demo#1234/gone", channelId: "ch_gone", seq: 2 },
        { channel: "/Demo#1234/priv", channelId: "ch_priv", seq: 3 },
        { channel: "/Demo#1234/badseq", channelId: "ch_badseq", seq: 999 },
      ],
      { isolateTransientErrors: true },
    )
    expect(result).toEqual({
      ok: false,
      applied: [],
      failed: [
        { channel: "/Demo#1234/gone", channelId: "ch_gone", seq: 2, code: "unresolvable", error: "not found" },
        { channel: "/Demo#1234/priv", channelId: "ch_priv", seq: 3, code: "forbidden", error: "forbidden" },
        { channel: "/Demo#1234/badseq", channelId: "ch_badseq", seq: 999, code: "no_such_seq", error: "no message with seq #999 in /Demo#1234/badseq" },
      ],
    })

    // Ref-only DM target MUST route through requireDMAccess (never requireChannelMember).
    mockIsDmTarget.mockReturnValueOnce(true)
    mockResolveTargetForMember.mockResolvedValueOnce({ kind: "dm", channelId: "ch_dm_1", peerId: "user_2" })
    mockRequireDMAccess.mockResolvedValueOnce({ ok: true })
    mockBumpReadCursor.mockResolvedValueOnce(true)
    const dmRes = await applyBotAckCursors(
      {} as never,
      "bot_1",
      [{ channel: "/.dm/alice#0001", seq: 4 }],
      { isolateTransientErrors: true },
    )
    expect(dmRes).toEqual({ ok: true, applied: [{ channel: "/.dm/alice#0001", channelId: "ch_dm_1", seq: 4 }], failed: [] })
    expect(mockRequireDMAccess).toHaveBeenCalledTimes(1)
    expect(mockRequireChannelMember).not.toHaveBeenCalled()
  })

  it("mergeAckCursorResults never lets a channelId-resolved applied cursor suppress ref-only or terminal failures sharing the same channel label", () => {
    const merged = mergeAckCursorResults(
      {
        ok: true,
        applied: [{ channel: "/Demo#1234/general", channelId: "ch_new", seq: 10 }],
        failed: [],
      },
      {
        ok: false,
        applied: [],
        failed: [
          { channel: "/Demo#1234/general", seq: 5, code: "forbidden", error: "stale ref forbidden" },
          { channel: "/Demo#1234/general", seq: 6, code: "transient_error", error: "unrelated ref-only D1 error" },
          { channel: "/Demo#1234/general", channelId: "ch_new", seq: 10, code: "forbidden", error: "terminal forbidden" },
        ],
      },
    )

    expect(merged.ok).toBe(false)
    expect(merged.failed).toEqual([
      { channel: "/Demo#1234/general", seq: 5, code: "forbidden", error: "stale ref forbidden" },
      { channel: "/Demo#1234/general", seq: 6, code: "transient_error", error: "unrelated ref-only D1 error" },
      { channel: "/Demo#1234/general", channelId: "ch_new", seq: 10, code: "forbidden", error: "terminal forbidden" },
    ])
  })
})
