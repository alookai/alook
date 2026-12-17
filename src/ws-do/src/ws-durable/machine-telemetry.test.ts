import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { calendarDayKeyDaysAgo, dayKeyInTimeZone } from "@alook/shared"
import { createMockWebSocket } from "../__mocks__/cf"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import { CLONE_FINGERPRINT_TTL_MS } from "./telemetry-cache"
import {
  CFResponse,
  cleanupHarness,
  createDO,
  flushAsyncWork,
  mockCreateMessage,
  mockCreateOrGetDM,
  mockD1Batch,
  mockGetBotBinding,
  mockGetBotBindingWithOwner,
  mockGetChannelForMember,
  mockGetChannelType,
  mockGetDMPeer,
  mockGetResourceProfiles,
  mockIsBlocked,
  mockAreFriends,
  mockGetFriendUserIds,
  mockGetProfile,
  mockInsertBotActivityEventAndPrune,
  mockInsertBotAuditNap,
  mockListChannelMemberUserIds,
  mockLogWarn,
  mockRateLimitFetch,
  mockReconcileBotActivityFromRunningAgents,
  mockRecordBotModelObservation,
  mockStubFetch,
  mockTouchBotRefreshContext,
  mockTouchBotRefreshContextForAuditEventStatement,
  mockUpdateProfile,
  mockUpsertMachineByMachineId,
  resetHarness,
  createMachineDO,
  createMachineSocket,
} from "./test-harness"

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  describe("community-machine — agent_activity frame", () => {
      beforeEach(() => {
        mockGetBotBinding.mockReset()
        mockUpdateProfile.mockReset().mockResolvedValue({})
        mockGetProfile.mockReset().mockResolvedValue(null)
        mockStubFetch.mockClear()
      })

      it("writes the translated statusEmoji/statusText via updateProfile and fans out community:status.update when the frame's machine owns the bot", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockGetFriendUserIds.mockResolvedValue(["viewer-1"])

        const ws = createMachineSocket()

        const frame = JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" })
        await durable.webSocketMessage(ws as any, frame)

        // The (stubbed) `pickBotActivityPreset` returns a fixed pair for
        // "running" in this test — the assertion pins that exact pair.
        expect(mockUpdateProfile).toHaveBeenCalledWith(expect.anything(), "bot_1", {
          statusEmoji: "⚡",
          statusText: "Working on it",
        })
        const call = mockStubFetch.mock.calls.find((c: any[]) => (c[0] as Request).url.endsWith("/community-broadcast"))
        expect(call).toBeDefined()
        const body = JSON.parse(await (call![0] as Request).clone().text()) as {
          type: string
          userId: string
          statusEmoji: string
          statusText: string
        }
        expect(body).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION,
          type: "community:status.update",
          userId: "bot_1",
          statusEmoji: "⚡",
          statusText: "Working on it",
        })
      })

      it("drops a frame naming a bot bound to a different machine — no DB write, no fan-out", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_OTHER", runtime: "codex-cli" })

        const ws = createMachineSocket()

        const frame = JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockUpdateProfile).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
      })

      it("drops a frame for an unbound (unknown) bot — no DB write, no fan-out", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue(null)

        const ws = createMachineSocket()

        const frame = JSON.stringify({ type: "agent_activity", agentId: "ghost_bot", state: "idle" })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockUpdateProfile).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
      })

      it("regression #3 — an owner-set custom status is NOT overwritten by a running frame (write-path guard); no DB write, no fan-out", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        // Prior status is a custom (non-preset) pair the owner set.
        mockGetProfile.mockResolvedValue({ statusEmoji: "🎨", statusText: "Painting" })

        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })

        const frame = JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" })
        await durable.webSocketMessage(ws as any, frame)

        // Guard skips the write entirely — custom status survives, even though the
        // bot is working. This is what stops T6's heartbeat re-stomp every 5s.
        expect(mockUpdateProfile).not.toHaveBeenCalled()
        expect(
          mockStubFetch.mock.calls.filter(([req]) => req instanceof Request && new URL(req.url).pathname === "/community-broadcast"),
        ).toHaveLength(0)
      })

      it("regression #3b — a BRAND-NEW bot (profile row exists but status unset: emoji=null, text=\"\") still gets its status written", async () => {
        // `status_text` defaults to "" in the schema, so an unset status reads
        // back as (null, "") not (null, null). The custom-status guard must treat
        // that as "no status" (writable), NOT mistake "" for a custom status —
        // otherwise new bots never get a pill (the reported regression).
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
        mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: "" })

        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })

        const frame = JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockUpdateProfile).toHaveBeenCalledWith(expect.anything(), "bot_1", {
          statusEmoji: "⚡",
          statusText: "Working on it",
        })
      })

      it("regression #4 — a known idle preset still flips to running (guard didn't over-reach)", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
        // Prior is the idle PRESET (pipeline-owned) — must remain writable.
        mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })

        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })

        const frame = JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockUpdateProfile).toHaveBeenCalledWith(expect.anything(), "bot_1", {
          statusEmoji: "⚡",
          statusText: "Working on it",
        })
      })

      it("regression #4 — a known running preset still flips back to idle (guard didn't over-reach)", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
        // Prior is a running PRESET — an idle frame must be allowed to overwrite it.
        mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Working on it" })

        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })

        const frame = JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "idle" })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockUpdateProfile).toHaveBeenCalledWith(expect.anything(), "bot_1", {
          statusEmoji: "💤",
          statusText: "Idle",
        })
      })

      it("drops the frame with phase='binding_check' when getBotBinding throws — socket stays open, no write", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockRejectedValue(new Error("D1 down"))

        const ws = createMachineSocket()

        const frame = JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockUpdateProfile).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
        // Socket didn't close — the DO doesn't touch ws.close() on any per-frame D1 error.
        expect(ws.close as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
      })

      it("persists an idle bot's usage and matching backend quota in one D1 batch", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })

        const usageTimeZone = "Asia/Shanghai"
        const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "idle",
          usageTimeZone,
          usageDay,
          dailyUsage: [{
            botId: "bot_1",
            day: usageDay,
            metrics: {
              input: 12,
              output: 7,
              cache: null,
            },
          }],
          quota: {
            agentBackendId: "codex-cli",
            observation: {
              status: "available",
              sourceEpoch: "A".repeat(22),
              freshForSeconds: 300,
              limits: [{
                bucket: {
                  limitId: "primary",
                  product: { kind: "reported", id: "codex", displayName: "Codex" },
                  model: { kind: "not_applicable" },
                  window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hours" },
                },
                usedPercent: 25,
              }],
            },
          },
        }))

        expect(mockD1Batch).toHaveBeenCalledOnce()
        const statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
        expect(statements.map((statement) => statement.sql)).toEqual([
          expect.stringContaining("community_user_profile"),
          expect.stringContaining("time_zone"),
          expect.stringContaining("community_bot_daily_token_usage"),
          expect.stringContaining("DELETE FROM community_bot_daily_token_usage"),
          expect.stringContaining("community_machine_backend_quota"),
        ])
        expect(statements[1]!.values).toMatchObject({ 0: usageTimeZone, 1: "cm_1", 2: "u_1" })
        expect(statements[2]!.values).toMatchObject({ 0: "bot_1", 2: 12, 3: 7, 4: null, 5: null })
      })

      it("persists backend and model token usage breakdowns when reported by the daemon", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
        mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
        const usageTimeZone = "Asia/Shanghai"
        const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)
        const breakdowns = [
          { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 10, output: 5, cache: 2, activeMs: 45_000 } },
          { backendId: "codex-cli", model: null, metrics: { input: 2, output: 2, cache: null, activeMs: 15_000 } },
        ]

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "idle",
          usageTimeZone,
          usageDay,
          dailyUsage: [{
            botId: "bot_1",
            day: usageDay,
            metrics: { input: 12, output: 7, cache: null, activeMs: 60_000 },
            breakdowns,
          }],
        }))

        expect(mockD1Batch).toHaveBeenCalledOnce()
        const statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
        const upsert = statements.find((statement) => statement.sql.includes("INSERT INTO community_bot_daily_token_usage"))
        expect(upsert?.values).toMatchObject({
          0: "bot_1",
          1: usageDay,
          2: 12,
          3: 7,
          4: null,
          5: 60_000,
          6: JSON.stringify(breakdowns),
        })
      })

      it("accepts all 30 unique machine-local usage days", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
        const usageTimeZone = "Asia/Shanghai"
        const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "idle",
          usageTimeZone,
          usageDay,
          dailyUsage: Array.from({ length: 30 }, (_, offset) => ({
            botId: "bot_1",
            day: calendarDayKeyDaysAgo(usageDay, offset),
            metrics: { input: offset, output: 1, cache: 2 },
          })),
        }))

        expect(mockD1Batch).toHaveBeenCalledOnce()
        const statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string }>
        expect(statements.filter((statement) => (
          statement.sql.includes("INSERT INTO community_bot_daily_token_usage")
        ))).toHaveLength(30)
      })

      it("advances the computer-local usage day without creating an empty usage row", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
        const usageTimeZone = "Asia/Shanghai"
        const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "idle",
          usageTimeZone,
          usageDay,
        }))

        expect(mockD1Batch).toHaveBeenCalledOnce()
        const statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
        expect(statements.map((statement) => statement.sql)).toEqual([
          expect.stringContaining("time_zone"),
          expect.stringContaining("DELETE FROM community_bot_daily_token_usage"),
        ])
        expect(statements.some((statement) => statement.sql.includes("INSERT INTO community_bot_daily_token_usage"))).toBe(false)
      })

      it.each(["Pacific/Kiritimati", "Etc/GMT+12"])(
        "accepts the legal calendar envelope for edge timezone %s",
        async (usageTimeZone) => {
          const { durable, store } = createMachineDO()
          mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
          mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
          const ws = createMockWebSocket()
          ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
          const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "agent_activity",
            agentId: "bot_1",
            state: "idle",
            usageTimeZone,
            usageDay,
            dailyUsage: [{
              botId: "bot_1",
              day: usageDay,
              metrics: { input: 3, output: 1, cache: 2 },
            }],
          }))

          expect(mockD1Batch).toHaveBeenCalledOnce()
          const statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
          expect(statements[0]!.values).toMatchObject({ 0: usageTimeZone, 1: "cm_1", 2: "u_1" })
          expect(statements.some((statement) => statement.sql.includes("INSERT INTO community_bot_daily_token_usage"))).toBe(true)
        },
      )

      it("retains the exact UTC+14 to UTC-12 recovery boundary in D1", async () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date("2026-08-29T10:30:00Z"))
        try {
          const { durable, store } = createMachineDO()
          mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
          mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
          const ws = createMockWebSocket()
          ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })

          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "agent_activity",
            agentId: "bot_1",
            state: "idle",
            usageTimeZone: "Pacific/Kiritimati",
            usageDay: "2026-08-30",
            dailyUsage: [],
          }))

          expect(mockD1Batch).toHaveBeenCalledOnce()
          const statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
          const prune = statements.find((statement) => statement.sql.includes("DELETE FROM community_bot_daily_token_usage"))
          expect(prune?.values).toMatchObject({
            0: "bot_1",
            1: "2026-07-30",
            2: "bot_1",
            3: "cm_1",
          })
        } finally {
          vi.useRealTimers()
        }
      })

      it.each([
        ["Pacific/Kiritimati", "2026-08-31"],
        ["Etc/GMT+12", "2026-08-28"],
      ])("rejects impossible server-envelope day %s / %s", async (usageTimeZone, usageDay) => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date("2026-08-29T12:00:00Z"))
        try {
          const { durable, store } = createMachineDO()
          mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
          mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
          const ws = createMockWebSocket()
          ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })

          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "agent_activity",
            agentId: "bot_1",
            state: "idle",
            usageTimeZone,
            usageDay,
            dailyUsage: [{
              botId: "bot_1",
              day: usageDay,
              metrics: { input: 3, output: 1, cache: 2 },
            }],
          }))

          expect(mockD1Batch).not.toHaveBeenCalled()
        } finally {
          vi.useRealTimers()
        }
      })

      it.each([
        ["duplicate days", (day: string) => [
          { botId: "bot_1", day, metrics: { input: 3, output: 1, cache: 2 } },
          { botId: "bot_1", day, metrics: { input: 4, output: 1, cache: 2 } },
        ]],
        ["an out-of-window day", (day: string) => [{
          botId: "bot_1",
          day: calendarDayKeyDaysAgo(day, 30),
          metrics: { input: 3, output: 1, cache: 2 },
        }]],
        ["a different bot id", (day: string) => [{
          botId: "another_bot",
          day,
          metrics: { input: 3, output: 1, cache: 2 },
        }]],
        ["an invalid metric", (day: string) => [{
          botId: "bot_1",
          day,
          metrics: { input: -1, output: 1, cache: 2 },
        }]],
      ])("rejects %s without discarding valid calendar metadata", async (_label, snapshots) => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
        const usageTimeZone = "Asia/Shanghai"
        const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "idle",
          usageTimeZone,
          usageDay,
          dailyUsage: snapshots(usageDay),
        }))

        expect(mockD1Batch).toHaveBeenCalledOnce()
        const statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string }>
        expect(statements.some((statement) => statement.sql.includes("time_zone"))).toBe(true)
        expect(statements.some((statement) => statement.sql.includes("INSERT INTO community_bot_daily_token_usage"))).toBe(false)
      })

      it("accepts usage calendar metadata and >25h activeMs on a running frame and skips redundant D1 writes on identical re-sends", async () => {
        const { durable } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
        mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Working on it" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
        const usageTimeZone = "Asia/Shanghai"
        const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)
        const thirtySixHoursMs = 36 * 60 * 60 * 1000
        const frame = JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "running",
          usageTimeZone,
          usageDay,
          dailyUsage: [{
            botId: "bot_1",
            day: usageDay,
            metrics: { input: 3, output: 1, cache: 2, activeMs: thirtySixHoursMs },
          }],
        })

        await durable.webSocketMessage(ws as any, frame)

        expect(mockD1Batch).toHaveBeenCalledOnce()
        const statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
        const upsert = statements.find((statement) => statement.sql.includes("INSERT INTO community_bot_daily_token_usage"))
        expect(upsert?.values).toMatchObject({
          0: "bot_1",
          1: usageDay,
          2: 3,
          3: 1,
          4: 2,
          5: thirtySixHoursMs,
        })
        expect(statements.some((statement) => statement.sql.includes("community_user_profile"))).toBe(false)

        // Identical re-send hits telemetryCache.shouldSkipUsage -> 0 additional D1 writes
        mockD1Batch.mockClear()
        await durable.webSocketMessage(ws as any, frame)
        expect(mockD1Batch).not.toHaveBeenCalled()
      })

      it("rejects mismatched computer-timezone metadata without treating its snapshots as legacy UTC", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "idle",
          usageTimeZone: "not/a-time-zone",
          usageDay: new Date().toISOString().slice(0, 10),
          dailyUsage: [{
            botId: "bot_1",
            day: new Date().toISOString().slice(0, 10),
            metrics: { input: 3, output: 1, cache: 2 },
          }],
        }))

        expect(mockD1Batch).not.toHaveBeenCalled()
      })

      it("persists each valid telemetry section when the sibling section is malformed", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli" })
        mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
        const day = new Date().toISOString().slice(0, 10)

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "idle",
          dailyUsage: [{
            botId: "bot_1",
            day,
            metrics: {
              input: 3,
              output: null,
              cache: null,
            },
          }],
          quota: { agentBackendId: "codex-cli", observation: { status: "error" } },
        }))
        let statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string }>
        expect(statements.some((statement) => statement.sql.includes("community_bot_daily_token_usage"))).toBe(true)
        expect(statements.some((statement) => statement.sql.includes("community_machine_backend_quota"))).toBe(false)

        mockD1Batch.mockClear()
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "idle",
          dailyUsage: [{ botId: "another_bot", day, metrics: {} }],
          quota: {
            agentBackendId: "codex-cli",
            observation: {
              status: "error",
              sourceEpoch: "B".repeat(22),
              code: "network",
              retryable: true,
            },
          },
        }))
        statements = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string }>
        expect(statements.some((statement) => statement.sql.includes("community_bot_daily_token_usage"))).toBe(false)
        expect(statements.some((statement) => statement.sql.includes("community_machine_backend_quota"))).toBe(true)
      })

      it("coalesces identical multi-bot quota writes within TTL, bypasses on change or expiry, and never caches failed batches", async () => {
        vi.useFakeTimers()
        try {
          vi.setSystemTime(new Date("2026-12-07T04:00:00.000Z"))
          const { durable, getWebSockets } = createMachineDO()
          mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
          mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Thinking" })
          mockUpsertMachineByMachineId.mockResolvedValue({
            machine: {
              id: "cm_1",
              userId: "u_1",
              status: "online",
              timeZone: null,
              availableRuntimes: [{ id: "codex-cli" }],
              daemonVersion: "0.1.80",
              lastSeenAt: "2026-12-07T04:00:00.000Z",
            },
            priorLastSeenAt: null,
            priorAvailableRuntimes: [{ id: "codex-cli" }],
            priorDaemonVersion: "0.1.80",
            priorStatus: "online",
          })

          const ws = createMachineSocket()
          getWebSockets.mockReturnValue([ws])

          const makeQuota = (usedPercent: number, freshForSeconds = 90) => ({
            agentBackendId: "codex-cli",
            observation: {
              status: "available",
              sourceEpoch: "A".repeat(22),
              planName: "Plus",
              freshForSeconds,
              limits: [{
                bucket: {
                  limitId: "primary",
                  product: { kind: "reported", id: "codex", displayName: "Codex" },
                  model: { kind: "not_applicable" },
                  window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hours" },
                },
                usedPercent,
              }],
            },
          })

          // Failed DB.batch must NOT populate cache; next identical frame retries.
          mockD1Batch.mockRejectedValueOnce(new Error("transient D1 failure"))
          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "agent_activity",
            agentId: "bot_1",
            state: "running",
            quota: makeQuota(20, 90),
          }))
          expect(mockD1Batch).toHaveBeenCalledTimes(1)

          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "agent_activity",
            agentId: "bot_2",
            state: "running",
            quota: makeQuota(20, 90),
          }))
          expect(mockD1Batch).toHaveBeenCalledTimes(2)

          // Identical report from another bot within floor(90*1000/3) = 30s skips DB.batch entirely.
          vi.advanceTimersByTime(10_000)
          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "agent_activity",
            agentId: "bot_3",
            state: "running",
            quota: makeQuota(20, 90),
          }))
          expect(mockD1Batch).toHaveBeenCalledTimes(2)

          // Changed payload bypasses cache immediately.
          vi.advanceTimersByTime(5_000)
          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "agent_activity",
            agentId: "bot_1",
            state: "running",
            quota: makeQuota(25, 90),
          }))
          expect(mockD1Batch).toHaveBeenCalledTimes(3)

          // After 30s TTL expires (freshForSeconds=90 -> 30s < 60s), same payload persists again.
          vi.advanceTimersByTime(30_000)
          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "agent_activity",
            agentId: "bot_2",
            state: "running",
            quota: makeQuota(25, 90),
          }))
          expect(mockD1Batch).toHaveBeenCalledTimes(4)
        } finally {
          vi.useRealTimers()
        }
      })

      it("primes the DO quota cache from ready frames so immediate duplicate activity frames are coalesced", async () => {
        vi.useFakeTimers()
        try {
          vi.setSystemTime(new Date("2026-12-07T04:00:00.000Z"))
          const { durable, getWebSockets } = createMachineDO()
          mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
          mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Thinking" })
          mockUpsertMachineByMachineId.mockResolvedValue({
            machine: {
              id: "cm_1",
              userId: "u_1",
              status: "online",
              timeZone: null,
              availableRuntimes: [{ id: "codex-cli" }],
              daemonVersion: "0.1.80",
              lastSeenAt: "2026-12-07T04:00:00.000Z",
            },
            priorLastSeenAt: null,
            priorAvailableRuntimes: [{ id: "codex-cli" }],
            priorDaemonVersion: "0.1.80",
            priorStatus: "online",
          })

          const ws = createMachineSocket()
          getWebSockets.mockReturnValue([ws])

          const quotaSnapshot = {
            agentBackendId: "codex-cli",
            observation: {
              status: "available",
              sourceEpoch: "A".repeat(22),
              planName: "Plus",
              freshForSeconds: 300,
              limits: [{
                bucket: {
                  limitId: "primary",
                  product: { kind: "reported", id: "codex", displayName: "Codex" },
                  model: { kind: "not_applicable" },
                  window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hours" },
                },
                usedPercent: 40,
              }],
            },
          }

          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "ready",
            hostname: "host-1",
            platform: "darwin",
            arch: "arm64",
            daemonVersion: "0.1.80",
            runtimeReport: [{ id: "codex-cli" }],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
            providerQuotas: [quotaSnapshot],
          }))
          expect(mockD1Batch).toHaveBeenCalledTimes(1)

          // Immediate activity frame with the same quota is coalesced.
          vi.advanceTimersByTime(15_000)
          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "agent_activity",
            agentId: "bot_1",
            state: "running",
            quota: quotaSnapshot,
          }))
          expect(mockD1Batch).toHaveBeenCalledTimes(1)

          // A second ready frame always persists immediately on reconnect.
          await durable.webSocketMessage(ws as any, JSON.stringify({
            type: "ready",
            hostname: "host-1",
            platform: "darwin",
            arch: "arm64",
            daemonVersion: "0.1.80",
            runtimeReport: [{ id: "codex-cli" }],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
            providerQuotas: [quotaSnapshot],
          }))
          expect(mockD1Batch).toHaveBeenCalledTimes(2)
        } finally {
          vi.useRealTimers()
        }
      })

      it("notifies only the owner when the stored model changes, without sending model or session data", async () => {
        const { durable, env } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
        mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Thinking" })
        mockRecordBotModelObservation.mockReset().mockResolvedValueOnce(false).mockResolvedValue(true)
        mockStubFetch.mockClear()
        const ws = createMachineSocket()
        const send = (model: string, seconds: number) => durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity", agentId: "bot_1", state: "running",
          modelObservation: {
            agentId: "bot_1", backendId: "codex-cli", runtimeConfigRevision: 2, sessionInstanceId: "private",
            model, source: "response", observedAt: new Date(1_700_000_000_000 + seconds * 1000).toISOString(),
          },
        }))
        const modelBroadcastCalls = async () => {
          const out: Array<Record<string, unknown>> = []
          for (const [req] of mockStubFetch.mock.calls) {
            if (req instanceof Request && new URL(req.url).pathname === "/community-broadcast") {
              const payload = await req.clone().json() as Record<string, unknown>
              if (payload.type === "community:bot.model_changed") out.push(payload)
            }
          }
          return out
        }
        await send("rejected", 3)
        expect(await modelBroadcastCalls()).toHaveLength(0)
        await send("confirmed", 1)
        await send("confirmed", 2)
        const modelBroadcasts = await modelBroadcastCalls()
        expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:u_1")
        expect(modelBroadcasts).toHaveLength(1)
        expect(modelBroadcasts[0]).toEqual({
          type: "community:bot.model_changed", botId: "bot_1", runtimeConfigRevision: 2, schemaVersion: BUSINESS_SCHEMA_VERSION,
        })
        await send("different", 3)
        expect(await modelBroadcastCalls()).toHaveLength(2)
      })

      it("syncs /owned-bot-activity on active bot state transitions (including custom status) and deduplicates unchanged heartbeats", async () => {
        const { durable, getWebSockets } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
        mockGetProfile.mockResolvedValue({ statusEmoji: "🎨", statusText: "Painting" })
        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])
        const activityPosts = async () => {
          const out: Array<Record<string, unknown>> = []
          for (const [req] of mockStubFetch.mock.calls) {
            if (req instanceof Request && new URL(req.url).pathname === "/owned-bot-activity") {
              out.push(await req.clone().json() as Record<string, unknown>)
            }
          }
          return out
        }

        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }))
        expect(mockUpdateProfile).not.toHaveBeenCalled()
        expect(await activityPosts()).toEqual([{ botId: "bot_1", state: "running" }])

        mockStubFetch.mockClear()
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }))
        expect(await activityPosts()).toEqual([])

        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "idle" }))
        expect(await activityPosts()).toEqual([{ botId: "bot_1", state: "idle" }])

        // P1-4(b): cold cache miss must NOT suppress null clear for an inactive bot; 2nd identical frame IS deduplicated
        mockStubFetch.mockClear()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: false })
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "agent_activity", agentId: "bot_inactive", state: "running" }))
        expect(await activityPosts()).toEqual([{ botId: "bot_inactive", state: null }])
        mockStubFetch.mockClear()
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "agent_activity", agentId: "bot_inactive", state: "running" }))
        expect(await activityPosts()).toEqual([])

        // P1-4(a): reconnect ready reconciles non-running cached bots by clearing stale owned-bot-activity
        mockStubFetch.mockClear()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
        await durable.webSocketMessage(ws as any, JSON.stringify({ type: "agent_activity", agentId: "bot_stopped", state: "running" }))
        mockStubFetch.mockClear()
        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: { id: "cm_1", userId: "u_owner", status: "online", availableRuntimes: [{ id: "codex-cli" }], daemonVersion: "0.1.80" },
          priorStatus: "online",
          priorAvailableRuntimes: [{ id: "codex-cli" }],
          priorDaemonVersion: "0.1.80",
        })
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "ready", hostname: "host-1", platform: "darwin", arch: "arm64", daemonVersion: "0.1.80",
          runtimeReport: [{ id: "codex-cli" }], capabilities: ["control-heartbeat-v1"], runningAgents: ["bot_1"],
        }))
        expect(await activityPosts()).toContainEqual({ botIds: ["bot_inactive", "bot_stopped"], state: null })

        // Cold Machine DO (empty telemetryCache) + custom-status bot (activityChanges=[]): nonRunningBotIds clears stale User DO activity
        const cold = createMachineDO()
        const coldWs = createMachineSocket()
        cold.getWebSockets.mockReturnValue([coldWs])
        mockStubFetch.mockClear()
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce(
          Object.assign([], { nonRunningBotIds: ["bot_custom_cold"] }),
        )
        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: { id: "cm_1", userId: "u_1", status: "online", availableRuntimes: [{ id: "codex-cli" }], daemonVersion: "0.1.80" },
          priorStatus: "online",
          priorAvailableRuntimes: [{ id: "codex-cli" }],
          priorDaemonVersion: "0.1.80",
        })
        await cold.durable.webSocketMessage(coldWs as any, JSON.stringify({
          type: "ready", hostname: "host-1", platform: "darwin", arch: "arm64", daemonVersion: "0.1.80",
          runtimeReport: [{ id: "codex-cli" }], capabilities: ["control-heartbeat-v1"], runningAgents: [],
        }))
        expect(await activityPosts()).toContainEqual({ botIds: ["bot_custom_cold"], state: null })
      })

      it("deduplicates model_observation writes in DO memory, retries after error, and invalidates on bot:updated", async () => {
        mockRecordBotModelObservation.mockReset().mockResolvedValue(true)
        const { durable, store } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
        mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Thinking" })

        const ws = createMachineSocket()

        const report = (observedAt: string, model = "gpt-5.4") => ({
          agentId: "bot_1",
          backendId: "codex-cli",
          runtimeConfigRevision: 1,
          sessionInstanceId: "sess_1",
          model,
          source: "response" as const,
          observedAt,
        })
        const nowIso = new Date().toISOString()
        const olderIso = new Date(Date.now() - 10_000).toISOString()
        const newerIso = new Date(Date.now() + 1_000).toISOString()

        // Failure must NOT cache; retry writes.
        mockRecordBotModelObservation.mockRejectedValueOnce(new Error("transient D1 error"))
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "running",
          modelObservation: report(nowIso),
        }))
        expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(1)

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "running",
          modelObservation: report(nowIso),
        }))
        expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(2)

        // Equal or older observedAt is skipped in DO memory.
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "running",
          modelObservation: report(nowIso),
        }))
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "running",
          modelObservation: report(olderIso),
        }))
        expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(2)

        // Newer observedAt writes through.
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "running",
          modelObservation: report(newerIso, "gpt-5.4-pro"),
        }))
        expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(3)

        // Push bot:updated invalidates cache immediately so equal observedAt writes again.
        await durable.fetch(new Request("https://do/push", {
          method: "POST",
          body: JSON.stringify({ type: "bot:updated", agentId: "bot_1" }),
        }))
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "agent_activity",
          agentId: "bot_1",
          state: "running",
          modelObservation: report(newerIso, "gpt-5.4-pro"),
        }))
        expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(4)
      })

      it("coalesces unchanged usage, usage prune, and time_zone writes and caches bot_binding/profile for 30s", async () => {
        vi.useFakeTimers()
        try {
          vi.setSystemTime(new Date("2026-12-07T04:00:00.000Z"))
          const { durable, store } = createMachineDO()
          mockGetBotBinding.mockResolvedValue({
            machineId: "cm_1",
            runtime: "codex-cli",
            machineTimeZone: "UTC",
            isActive: true,
          })
          mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })

          const ws = createMachineSocket()

          const idleFrame = (inputTokens: number, timeZone = "Asia/Shanghai") => JSON.stringify({
            type: "agent_activity",
            agentId: "bot_1",
            state: "idle",
            usageTimeZone: timeZone,
            usageDay: "2026-12-07",
            dailyUsage: [{
              botId: "bot_1",
              day: "2026-12-07",
              metrics: { input: inputTokens, output: 5, cache: 0 },
            }],
          })

          // First frame persists time_zone + usage + prune and caches binding/profile.
          await durable.webSocketMessage(ws as any, idleFrame(100))
          expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
          expect(mockGetProfile).toHaveBeenCalledTimes(1)
          expect(mockD1Batch).toHaveBeenCalledTimes(1)
          const firstStmts = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string }>
          expect(firstStmts.some((s) => s.sql.includes("time_zone"))).toBe(true)
          expect(firstStmts.some((s) => s.sql.includes("community_bot_daily_token_usage"))).toBe(true)
          expect(firstStmts.some((s) => s.sql.includes("DELETE FROM community_bot_daily_token_usage"))).toBe(true)

          // Identical second frame within 30s hits binding/profile cache and skips DB.batch completely.
          vi.advanceTimersByTime(10_000)
          await durable.webSocketMessage(ws as any, idleFrame(100))
          expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
          expect(mockGetProfile).toHaveBeenCalledTimes(1)
          expect(mockD1Batch).toHaveBeenCalledTimes(1)

          // Changed token usage writes ONLY the changed usage row (time_zone & prune stay skipped).
          vi.advanceTimersByTime(5_000)
          await durable.webSocketMessage(ws as any, idleFrame(150))
          expect(mockD1Batch).toHaveBeenCalledTimes(2)
          const secondStmts = mockD1Batch.mock.calls[1]![0] as Array<{ sql: string }>
          expect(secondStmts.map((s) => s.sql)).toEqual([
            expect.stringContaining("INSERT INTO community_bot_daily_token_usage"),
          ])

          // After 30s TTL expires, binding and profile re-read from D1.
          vi.advanceTimersByTime(31_000)
          await durable.webSocketMessage(ws as any, idleFrame(150))
          expect(mockGetBotBinding).toHaveBeenCalledTimes(2)
          expect(mockGetProfile).toHaveBeenCalledTimes(2)
        } finally {
          vi.useRealTimers()
        }
      })
    })

  describe("community-machine — bot_audit_event frame", () => {
      beforeEach(() => {
        mockGetBotBindingWithOwner.mockReset()
        mockInsertBotActivityEventAndPrune.mockReset()
        mockTouchBotRefreshContext.mockReset().mockResolvedValue(undefined)
        mockTouchBotRefreshContextForAuditEventStatement.mockReset().mockReturnValue({ __stmt: "touch-awake" })
        mockStubFetch.mockClear()
      })

      it("persists completed text and notifies only the bound bot owner", async () => {
        const { durable, store, env } = createDO()
        store.set("community-machine-identity", { userId: "u_1", machineId: "cm_1", credentialHash: "0".repeat(64) })
        mockGetBotBindingWithOwner.mockResolvedValue({ machineId: "cm_1", ownerUserId: "owner_1", runtime: "agy", name: "Bot", discriminator: "0007" })
        mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "bae_text", createdAt: "2026-10-14T05:00:00.000Z" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
        const payload = { text: "😀".repeat(256), truncated: true, chars: 300 }
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "bot_audit_event", agentId: "bot_1", sessionId: "native", launchId: "launch",
          event: { kind: "text", payload },
        }))
        expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
          botId: "bot_1", sessionId: "native", launchId: "launch", kind: "text", payload: JSON.stringify(payload),
        }), [])
        expect(env.WS_DO.idFromName).toHaveBeenCalledExactlyOnceWith("user:owner_1")
        const notified = mockStubFetch.mock.calls.map((call: any[]) => call[0] as Request).filter((request) => request.url.endsWith("/community-broadcast"))
        expect(notified).toHaveLength(1)
        expect(await notified[0]!.clone().json()).toMatchObject({ schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:bot.audit_event", botId: "bot_1", kind: "text", payload })
      })

      it("persists a daemon-accepted turn interrupt", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBindingWithOwner.mockResolvedValue({
          machineId: "cm_1",
          ownerUserId: "owner_1",
          runtime: "codex-cli",
          name: "Bot",
          discriminator: "0007",
        })
        mockInsertBotActivityEventAndPrune.mockResolvedValue({
          id: "bae_stop",
          createdAt: "2026-09-01T15:00:00.000Z",
        })
        const ws = createMachineSocket()

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "bot_audit_event",
          agentId: "bot_1",
          sessionId: "s_1",
          launchId: "l_1",
          event: { kind: "turn_interrupt", payload: { status: "accepted" } },
        }))

        expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            botId: "bot_1",
            kind: "turn_interrupt",
            payload: JSON.stringify({ status: "accepted" }),
          }),
          [],
        )
      })

      it("preserves the durable completion time when a reset is replayed two hours late", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBindingWithOwner.mockResolvedValue({
          machineId: "cm_1",
          runtime: "codex-cli",
          ownerUserId: "owner_1",
          name: "Bot",
          discriminator: "0007",
        })
        mockInsertBotActivityEventAndPrune.mockImplementation(async (_db, data) => ({
          id: data.id,
          createdAt: data.createdAt,
        }))
        const ws = createMachineSocket()
        const occurredAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "bot_audit_event",
            eventId: "bae_idle_reset",
            occurredAt,
            agentId: "bot_1",
            sessionId: null,
            launchId: null,
            event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
          }),
        )

        const [, insertData, extraStatements] = mockInsertBotActivityEventAndPrune.mock.calls[0]!
        expect(insertData).toEqual({
          id: "bae_idle_reset",
          botId: "bot_1",
          sessionId: null,
          launchId: null,
          kind: "session_reset",
          payload: JSON.stringify({ trigger: "idle_timeout" }),
          createdAt: occurredAt,
        })
        expect(mockTouchBotRefreshContextForAuditEventStatement).toHaveBeenCalledWith(
          expect.anything(),
          "bot_1",
          "bae_idle_reset",
          insertData.createdAt,
        )
        expect(extraStatements).toEqual([{ __stmt: "touch-awake" }])
        const call = mockStubFetch.mock.calls.find((c: any[]) =>
          (c[0] as Request).url.endsWith("/community-broadcast"),
        )
        expect(call).toBeDefined()
        expect(JSON.parse(await (call![0] as Request).clone().text())).toMatchObject({ schemaVersion: BUSINESS_SCHEMA_VERSION,
          type: "community:bot.audit_event",
          botId: "bot_1",
          id: "bae_idle_reset",
          kind: "session_reset",
          payload: { trigger: "idle_timeout" },
          createdAt: insertData.createdAt,
        })
        expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
          type: "bot_audit_event_ack",
          eventId: "bae_idle_reset",
        }))
      })

      it("rejects an idle-reset completion timestamp beyond the future-skew bound", async () => {
        const { durable, store } = createMachineDO()
        const ws = createMachineSocket()

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "bot_audit_event",
          eventId: "bae_future_reset",
          occurredAt: new Date(Date.now() + 6 * 60 * 1000).toISOString(),
          agentId: "bot_1",
          event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
        }))

        expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
        expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
        expect(ws.send).not.toHaveBeenCalled()
      })

      it("inserts + prunes atomically and notifies the OWNER only when the machine owns the bot", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBindingWithOwner.mockResolvedValue({
          machineId: "cm_1",
          runtime: "codex-cli",
          ownerUserId: "owner_1",
          name: "Bot",
          discriminator: "0007",
        })
        mockInsertBotActivityEventAndPrune.mockResolvedValue({
          id: "bae_abc",
          createdAt: "2025-01-01T00:00:00.000Z",
        })
        expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()

        const ws = createMachineSocket()

        const frame = JSON.stringify({
          type: "bot_audit_event",
          agentId: "bot_1",
          sessionId: "s_1",
          launchId: "l_1",
          event: { kind: "tool_call", payload: { name: "Read" } },
        })
        await durable.webSocketMessage(ws as any, frame)

        // Insert was called with server-derived payload (not trust-the-daemon).
        expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            botId: "bot_1",
            sessionId: "s_1",
            launchId: "l_1",
            kind: "tool_call",
            payload: JSON.stringify({ name: "Read" }),
          }),
          [],
        )
        // Owner is notified via notifyUserDO — request goes to `user:owner_1`
        // and the payload carries the full audit event including createdAt
        // stamped server-side.
        const call = mockStubFetch.mock.calls.find((c: any[]) => (c[0] as Request).url.endsWith("/community-broadcast"))
        expect(call).toBeDefined()
        const body = JSON.parse(await (call![0] as Request).clone().text()) as {
          type: string
          botId: string
          id: string
          kind: string
          payload: unknown
          createdAt: string
        }
        expect(body).toEqual({ schemaVersion: BUSINESS_SCHEMA_VERSION,
          type: "community:bot.audit_event",
          botId: "bot_1",
          id: "bae_abc",
          kind: "tool_call",
          payload: { name: "Read" },
          sessionId: "s_1",
          launchId: "l_1",
          createdAt: "2025-01-01T00:00:00.000Z",
        })
      })

      it("drops a frame naming a bot bound to a different machine — no insert, no fan-out", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBindingWithOwner.mockResolvedValue({
          machineId: "cm_OTHER",
          runtime: "codex-cli",
          ownerUserId: "owner_1",
          name: "Bot",
          discriminator: "0007",
        })

        const ws = createMachineSocket()

        const frame = JSON.stringify({
          type: "bot_audit_event",
          agentId: "bot_1",
          event: { kind: "cli_invocation", payload: { subcommand: "send" } },
        })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
        expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
      })

      it("drops a frame for a soft-deleted/unknown bot — no insert, no fan-out", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBindingWithOwner.mockResolvedValue(null)

        const ws = createMachineSocket()

        const frame = JSON.stringify({
          type: "bot_audit_event",
          agentId: "ghost_bot",
          event: { kind: "thinking", payload: { text: "hmm", truncated: false, chars: 3 } },
        })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
      })

      it("does not fan out when the INSERT returns null (empty batch result)", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBindingWithOwner.mockResolvedValue({
          machineId: "cm_1",
          runtime: "codex-cli",
          ownerUserId: "owner_1",
          name: "Bot",
          discriminator: "0007",
        })
        // Simulate the D1 batch returning no rows for the primary statement.
        mockInsertBotActivityEventAndPrune.mockResolvedValue(null)

        const ws = createMachineSocket()

        const frame = JSON.stringify({
          type: "bot_audit_event",
          agentId: "bot_1",
          event: { kind: "tool_call", payload: { name: "Read" } },
        })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
      })

      it("acks an idempotent idle-reset retry without a second Awake write or broadcast", async () => {
        const { durable, store } = createMachineDO()
        mockGetBotBindingWithOwner.mockResolvedValue({
          machineId: "cm_1",
          runtime: "codex-cli",
          ownerUserId: "owner_1",
          name: "Bot",
          discriminator: "0007",
        })
        mockInsertBotActivityEventAndPrune.mockResolvedValue(null)
        const ws = createMachineSocket()

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "bot_audit_event",
          eventId: "bae_idle_reset",
          occurredAt: new Date().toISOString(),
          agentId: "bot_1",
          event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
        }))

        expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledOnce()
        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
          type: "bot_audit_event_ack",
          eventId: "bae_idle_reset",
        }))
      })

      it("keeps a failed atomic idle-reset batch unacked with no fan-out", async () => {
        // This is the ws_frame_dropped_write category — the audit-loss SLO
        // signal. The DO must NOT close the socket, and no owner fan-out
        // should be emitted (the row was never persisted).
        const { durable, store } = createMachineDO()
        mockGetBotBindingWithOwner.mockResolvedValue({
          machineId: "cm_1",
          runtime: "codex-cli",
          ownerUserId: "owner_1",
          name: "Bot",
          discriminator: "0007",
        })
        mockInsertBotActivityEventAndPrune.mockRejectedValue(new Error("D1 insert failed"))

        const ws = createMachineSocket()

        const frame = JSON.stringify({
          type: "bot_audit_event",
          eventId: "bae_idle_reset",
          occurredAt: new Date().toISOString(),
          agentId: "bot_1",
          event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
        })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockStubFetch).not.toHaveBeenCalled()
        expect(ws.send).not.toHaveBeenCalled()
        expect(ws.close as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
      })
    })

  describe("C2c characterization — machine telemetry", () => {
      beforeEach(() => {
        mockGetBotBinding.mockReset()
        mockGetBotBindingWithOwner.mockReset()
        mockGetChannelForMember.mockReset()
        mockGetProfile.mockReset().mockResolvedValue(null)
        mockUpdateProfile.mockReset().mockResolvedValue({})
        mockInsertBotAuditNap.mockReset()
        mockInsertBotActivityEventAndPrune.mockReset()
        mockTouchBotRefreshContext.mockReset().mockResolvedValue(undefined)
        mockStubFetch.mockClear()
      })

      function setup() {
        const result = createDO()
        result.store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "0".repeat(64),
        })
        const ws = createMachineSocket()
        return { ...result, ws }
      }

      const binding = {
        machineId: "cm_1",
        runtime: "codex-cli",
        ownerUserId: "owner_1",
        name: "Bot",
        discriminator: "0007",
      }

      it("does not rewrite or fan out an unchanged running activity preset", async () => {
        const { durable, ws } = setup()
        mockGetBotBinding.mockResolvedValue(binding)
        mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Working on it" })

        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }),
        )

        expect(mockUpdateProfile).not.toHaveBeenCalled()
        expect(
          mockStubFetch.mock.calls.filter(([req]) => req instanceof Request && new URL(req.url).pathname === "/community-broadcast"),
        ).toHaveLength(0)
      })

      it("does not project an activity status from an inactive bot", async () => {
        const { durable, ws } = setup()
        mockGetBotBinding.mockResolvedValue({ ...binding, isActive: false })

        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }),
        )

        expect(mockUpdateProfile).not.toHaveBeenCalled()
        expect(
          mockStubFetch.mock.calls.filter(([req]) => req instanceof Request && new URL(req.url).pathname === "/community-broadcast"),
        ).toHaveLength(0)
      })

      it("classifies activity write failures as plain write drops", async () => {
        const { durable, ws } = setup()
        mockGetBotBinding.mockResolvedValue(binding)
        mockGetProfile.mockRejectedValue(new Error("D1 unavailable"))

        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }),
        )

        expect(mockLogWarn).toHaveBeenCalledWith(
          "ws_frame_dropped",
          expect.objectContaining({
            category: "ws_frame_dropped",
            frame_type: "agent_activity",
            phase: "write",
          }),
        )
      })

      it("keeps audit binding failures outside the audit-write SLO category", async () => {
        const { durable, ws } = setup()
        mockGetBotBindingWithOwner.mockRejectedValue(new Error("D1 unavailable"))

        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "bot_audit_event",
            agentId: "bot_1",
            event: { kind: "tool_call", payload: { name: "Read" } },
          }),
        )

        expect(mockLogWarn).toHaveBeenCalledWith(
          "ws_frame_dropped",
          expect.objectContaining({
            category: "ws_frame_dropped",
            frame_type: "bot_audit_event",
            phase: "binding_check",
          }),
        )
      })

      it("preserves an in-flight audit completion after the bot becomes inactive", async () => {
        const { durable, ws } = setup()
        mockGetBotBindingWithOwner.mockResolvedValue({ ...binding, isActive: false })
        mockInsertBotActivityEventAndPrune.mockResolvedValue({
          id: "audit_1",
          createdAt: "2026-09-09T06:00:00.000Z",
        })

        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "bot_audit_event",
            agentId: "bot_1",
            event: { kind: "tool_call", payload: { name: "Read" } },
          }),
        )

        expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledOnce()
      })

      it("skips awake and owner notification when an agent-session audit insert returns null", async () => {
        const { durable, store, ws } = setup()
        store.set("reset-pending:l_nap", { kind: "nap" })
        mockGetBotBindingWithOwner.mockResolvedValue(binding)
        mockInsertBotAuditNap.mockResolvedValue(null)

        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "agent_session", agentId: "bot_1", sessionId: "s_1", launchId: "l_nap" }),
        )

        expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
      })
    })

  describe("bot_error DM alert cards", () => {
    const binding = {
      machineId: "cm_1",
      runtime: "codex-cli",
      ownerUserId: "owner_1",
      name: "HelperBot",
      discriminator: "0042",
    }

    function setup() {
      const result = createDO()
      result.store.set("community-machine-identity", {
        userId: "owner_1",
        machineId: "cm_1",
        credentialHash: "0".repeat(64),
      })
      const ws = createMachineSocket({ userId: "owner_1" })
      return { ...result, ws }
    }

    it("emits a bot_error DM card to owner only (never wakes bot) and sends ack on kind: error audit events", async () => {
      const { durable, env, ws } = setup()
      mockGetBotBindingWithOwner.mockResolvedValue(binding)
      mockInsertBotActivityEventAndPrune.mockResolvedValue({
        id: "audit_err_1",
        createdAt: "2026-09-09T06:00:00.000Z",
      })
      mockGetResourceProfiles.mockResolvedValue([{
        id: "bot_1",
        name: "HelperBot",
        discriminator: "0042",
        avatar: "https://cdn.example/bot.png",
        avatarVersion: 2,
      }])

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "bot_audit_event",
          eventId: "ev_err_1",
          agentId: "bot_1",
          sessionId: "sess_1",
          launchId: "launch_1",
          event: {
            kind: "error",
            payload: {
              scope: "runtime",
              code: "model_not_found",
              message: "The model `claude-opus-99` does not exist.",
              model: "claude-opus-99",
            },
          },
        }),
      )

      expect(mockCreateOrGetDM).toHaveBeenCalledWith(expect.anything(), {
        userId1: "owner_1",
        userId2: "bot_1",
      })
      expect(mockCreateMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          authorId: "bot_1",
          authorKind: "bot",
          channelId: "dm_alert_1",
          content: "[model_not_found] The model `claude-opus-99` does not exist.",
          skipAuthorWatermark: true,
        }),
      )
      const insertedEmbeds = JSON.parse(mockCreateMessage.mock.calls[0]![1].embeds)
      expect(insertedEmbeds).toEqual([
        {
          kind: "bot_error",
          version: 1,
          botId: "bot_1",
          eventId: "audit_err_1",
          scope: "runtime",
          code: "model_not_found",
          message: "The model `claude-opus-99` does not exist.",
          model: "claude-opus-99",
          occurredAt: "2026-09-09T06:00:00.000Z",
        },
      ])

      const idFromNameMock = env.WS_DO.idFromName as ReturnType<typeof vi.fn>
      const targetedDoNames = idFromNameMock.mock.calls.map((c) => c[0])
      expect(targetedDoNames).toEqual(["user:owner_1", "user:owner_1", "user:owner_1"])
      expect(targetedDoNames).not.toContain("user:bot_1")

      const payloads = await Promise.all(
        mockStubFetch.mock.calls.map(async (c: any[]) => JSON.parse(await (c[0] as Request).clone().text())),
      )
      expect(payloads.map((p) => p.type)).toEqual([
        "community:bot.audit_event",
        "community:message.create",
        "community:unread.bump",
      ])
      expect(payloads[1]).toMatchObject({
        type: "community:message.create",
        channelId: "dm_alert_1",
        message: {
          id: "msg_alert_1",
          channelId: "dm_alert_1",
          seq: 1,
          authorId: "bot_1",
          authorName: "HelperBot",
          authorAvatar: "https://cdn.example/bot.png",
          authorAvatarVersion: 2,
          type: "chat",
          embeds: insertedEmbeds,
        },
      })
      expect(payloads[2]).toMatchObject({
        type: "community:unread.bump",
        userId: "owner_1",
        channelId: "dm_alert_1",
        isMention: false,
      })

      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
        type: "bot_audit_event_ack",
        eventId: "ev_err_1",
      }))
    })

    it("collapses 30s multi-code cascades, deduplicates repeat signatures for 6h, resets on healthy activity, and enforces RATE_LIMIT_DO 5m storm cap", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-09-09T06:00:00.000Z"))
      const { durable, ws } = setup()
      mockGetBotBindingWithOwner.mockResolvedValue(binding)
      let seq = 0
      mockInsertBotActivityEventAndPrune.mockImplementation(async () => ({
        id: `audit_${++seq}`,
        createdAt: new Date().toISOString(),
      }))

      const sendError = (code: string, message = `failed ${code}`, scope: "runtime" | "spawn" = "runtime") =>
        durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "bot_audit_event",
            agentId: "bot_1",
            event: {
              kind: "error",
              payload: { scope, code, message, model: null },
            },
          }),
        )

      const sendToolCall = () =>
        durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "bot_audit_event",
            agentId: "bot_1",
            event: {
              kind: "tool_call",
              payload: { name: "Read" },
            },
          }),
        )

      // 1st code_a checks per-(botId, code) then per-botId storm bucket and emits.
      await sendError("code_a")
      expect(mockRateLimitFetch).toHaveBeenCalledTimes(2)
      expect(mockRateLimitFetch.mock.calls[0]![0]).toBe("bot-error-alert-code:bot_1:code_a")
      expect(await mockRateLimitFetch.mock.calls[0]![1].clone().json()).toEqual({ windowMs: 60_000, max: 1 })
      expect(mockRateLimitFetch.mock.calls[1]![0]).toBe("bot-error-alert-storm:bot_1")
      expect(await mockRateLimitFetch.mock.calls[1]![1].clone().json()).toEqual({ windowMs: 300_000, max: 5 })
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)

      // Distinct code within 30s cascade window is collapsed without burning RATE_LIMIT_DO.
      await sendError("code_b")
      expect(mockRateLimitFetch).toHaveBeenCalledTimes(2)
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)

      // Duplicate signature after 30s (even with different scope) stays suppressed within 6h cooldown.
      vi.advanceTimersByTime(31_000)
      await sendError("code_a", "failed code_a", "spawn")
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)

      // Distinct codes spaced >= 30s apart emit up to the 5-per-5m storm cap.
      await sendError("code_b")
      vi.advanceTimersByTime(31_000)
      await sendError("code_c")
      vi.advanceTimersByTime(31_000)
      await sendError("code_d")
      vi.advanceTimersByTime(31_000)
      await sendError("code_e")
      expect(mockCreateMessage).toHaveBeenCalledTimes(5)

      // 6th distinct code within 5m is suppressed by the per-bot storm cap.
      vi.advanceTimersByTime(31_000)
      await sendError("code_f")
      expect(mockCreateMessage).toHaveBeenCalledTimes(5)

      // Advancing past the 5m storm window allows emitting a new code, while code_a is still in 6h repeat cooldown.
      vi.advanceTimersByTime(5 * 60_000)
      await sendError("code_a")
      expect(mockCreateMessage).toHaveBeenCalledTimes(5)

      // Healthy tool_call clears the 6h repeat cooldown so a later recurrence alerts again.
      await sendToolCall()
      await sendError("code_a")
      expect(mockCreateMessage).toHaveBeenCalledTimes(6)
    })

    it("suppresses internal protocol races and escalates transient errors only after consecutive failures without healthy activity", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-09-09T06:00:00.000Z"))
      const { durable, ws } = setup()
      mockGetBotBindingWithOwner.mockResolvedValue(binding)
      let seq = 0
      mockInsertBotActivityEventAndPrune.mockImplementation(async () => ({
        id: `audit_filter_${++seq}`,
        createdAt: new Date().toISOString(),
      }))

      // Internal protocol/dedup races persist audit rows and ack, but never emit DM cards.
      for (const code of ["turn_completed_before_command_acceptance", "duplicate_conflict", "session_closed", "runtime_exit"]) {
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "bot_audit_event",
            eventId: `ev_${code}`,
            agentId: "bot_1",
            event: {
              kind: "error",
              payload: { scope: "runtime", code, message: code, model: null },
            },
          }),
        )
        expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
          type: "bot_audit_event_ack",
          eventId: `ev_${code}`,
        }))
      }
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(4)
      expect(mockCreateMessage).not.toHaveBeenCalled()

      const sendTransient404 = () =>
        durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "bot_audit_event",
            agentId: "bot_1",
            event: {
              kind: "error",
              payload: {
                scope: "runtime",
                code: "agy.prompt_failed",
                message: "execution error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.",
                model: "gemini-4-neon-high",
              },
            },
          }),
        )

      // 1st isolated transient HTTP 404 stays in audit log only.
      await sendTransient404()
      expect(mockCreateMessage).not.toHaveBeenCalled()

      // Warning text alone does not count as healthy recovery.
      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "bot_audit_event",
          agentId: "bot_1",
          event: {
            kind: "text",
            payload: { text: "⚠ NOT_FOUND (code 404)", truncated: false, chars: 22 },
          },
        }),
      )

      // Healthy cli_invocation resets the transient streak, so the next isolated 404 still does not alert.
      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "bot_audit_event",
          agentId: "bot_1",
          event: {
            kind: "cli_invocation",
            payload: { subcommand: "send" },
          },
        }),
      )
      await sendTransient404()
      expect(mockCreateMessage).not.toHaveBeenCalled()

      // 2nd consecutive transient failure within 10m escalates and emits a DM error card.
      vi.advanceTimersByTime(60_000)
      await sendTransient404()
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
    })

    it("isolates DM and RATE_LIMIT_DO failures so audit persistence and bot_audit_event_ack still succeed without locking 6h cooldown", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-09-09T06:00:00.000Z"))
      const { durable, ws } = setup()
      mockGetBotBindingWithOwner.mockResolvedValue(binding)
      mockInsertBotActivityEventAndPrune.mockResolvedValue({
        id: "audit_err_fail",
        createdAt: "2026-09-09T06:00:00.000Z",
      })
      mockCreateMessage.mockRejectedValueOnce(new Error("D1 DM write failed"))

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "bot_audit_event",
          eventId: "ev_err_fail",
          agentId: "bot_1",
          event: {
            kind: "error",
            payload: { scope: "exit", code: "exit_1", message: "Process exited", model: null },
          },
        }),
      )

      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledOnce()
      expect(mockLogWarn).toHaveBeenCalledWith(
        "bot_error_dm_alert_failed",
        expect.objectContaining({
          botId: "bot_1",
          ownerUserId: "owner_1",
          code: "exit_1",
        }),
      )
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
        type: "bot_audit_event_ack",
        eventId: "ev_err_fail",
      }))

      // Because createMessage failed, exit_1 must not be locked in 6h cooldown once the 60s RATE_LIMIT_DO window passes.
      vi.advanceTimersByTime(61_000)
      mockInsertBotActivityEventAndPrune.mockResolvedValue({
        id: "audit_err_retry",
        createdAt: "2026-09-09T06:01:01.000Z",
      })
      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "bot_audit_event",
          eventId: "ev_err_retry",
          agentId: "bot_1",
          event: {
            kind: "error",
            payload: { scope: "exit", code: "exit_1", message: "Process exited", model: null },
          },
        }),
      )
      expect(mockCreateMessage).toHaveBeenCalledTimes(2)

      // RATE_LIMIT_DO failure is also isolated from audit write and ack.
      mockRateLimitFetch.mockRejectedValueOnce(new Error("RATE_LIMIT_DO unavailable"))
      mockInsertBotActivityEventAndPrune.mockResolvedValue({
        id: "audit_err_rl_fail",
        createdAt: "2026-09-09T06:01:02.000Z",
      })
      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "bot_audit_event",
          eventId: "ev_err_rl_fail",
          agentId: "bot_2",
          event: {
            kind: "error",
            payload: { scope: "exit", code: "exit_2", message: "Process exited", model: null },
          },
        }),
      )
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
        type: "bot_audit_event_ack",
        eventId: "ev_err_rl_fail",
      }))
    })

    it("deduplicates concurrent identical-code frames via RATE_LIMIT_DO before awaiting D1", async () => {
      const { durable, ws } = setup()
      mockGetBotBindingWithOwner.mockResolvedValue(binding)
      let auditSeq = 0
      mockInsertBotActivityEventAndPrune.mockImplementation(async () => ({
        id: `audit_race_${++auditSeq}`,
        createdAt: "2026-09-09T06:00:00.000Z",
      }))
      let releaseDm!: (value: { id: string }) => void
      mockCreateOrGetDM.mockImplementationOnce(() => new Promise((resolve) => {
        releaseDm = resolve
      }))

      const frame = JSON.stringify({
        type: "bot_audit_event",
        agentId: "bot_1",
        event: {
          kind: "error",
          payload: { scope: "runtime", code: "concurrent_code", message: "boom", model: null },
        },
      })

      const first = durable.webSocketMessage(ws as any, frame)
      const second = durable.webSocketMessage(ws as any, frame)
      await flushAsyncWork()
      releaseDm({ id: "dm_alert_1" })
      await Promise.all([first, second])

      expect(mockCreateOrGetDM).toHaveBeenCalledTimes(1)
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
    })

    it("does not emit a DM card for non-error audit events", async () => {
      const { durable, ws } = setup()
      mockGetBotBindingWithOwner.mockResolvedValue(binding)
      mockInsertBotActivityEventAndPrune.mockResolvedValue({
        id: "audit_tool_1",
        createdAt: "2026-09-09T06:00:00.000Z",
      })

      await durable.webSocketMessage(
        ws as any,
        JSON.stringify({
          type: "bot_audit_event",
          agentId: "bot_1",
          event: { kind: "tool_call", payload: { name: "Read" } },
        }),
      )

      expect(mockCreateOrGetDM).not.toHaveBeenCalled()
      expect(mockCreateMessage).not.toHaveBeenCalled()
    })
  })

  describe("community-machine — owner-only bot clone status routing", () => {
    beforeEach(() => {
      mockGetBotBinding.mockReset()
      mockGetBotBindingWithOwner.mockReset()
      mockUpdateProfile.mockReset().mockResolvedValue({})
      mockGetProfile.mockReset().mockResolvedValue(null)
      mockGetFriendUserIds.mockReset().mockResolvedValue([])
      mockStubFetch.mockClear()
    })

    const extractCommunityBroadcasts = async () => {
      const results: Array<{ targetUserId: string | null; body: Record<string, unknown> }> = []
      for (const [req] of mockStubFetch.mock.calls) {
        const request = req as Request
        if (!request.url.endsWith("/community-broadcast")) continue
        results.push({
          targetUserId: request.headers.get(INTERNAL_USER_TARGET_HEADER),
          body: JSON.parse(await request.clone().text()) as Record<string, unknown>,
        })
      }
      return results
    }

    it("routes sanitized BOT_CLONES_UPDATE exclusively to the bot owner without a second D1 binding read while keeping STATUS_UPDATE clone-free", async () => {
      const { durable } = createMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
      mockGetFriendUserIds.mockResolvedValue(["u_other"])

      const ws = createMachineSocket()
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [
          {
            handle: "Evan You#6524#2147",
            purpose: "Audit avatar pulse",
            status: "working",
            createdAt: "2026-12-13T10:00:00.000Z",
            workingSince: "2026-12-13T10:01:00.000Z",
            model: "gpt-5.4",
          },
        ],
      }))

      // Reuses the already-resolved binding + authenticated machine owner with zero second D1 lookup
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()

      const broadcasts = await extractCommunityBroadcasts()
      const cloneUpdates = broadcasts.filter((b) => b.body.type === "community:bot.clones_update")
      const statusUpdates = broadcasts.filter((b) => b.body.type === "community:status.update")

      // Owner-only delivery with sanitized opaque id and zero raw handles
      expect(cloneUpdates).toHaveLength(1)
      expect(cloneUpdates[0]!.targetUserId).toBe("u_1")
      const clones = cloneUpdates[0]!.body.clones as Array<Record<string, unknown>>
      expect(clones).toHaveLength(1)
      expect(clones[0]!.id).toMatch(/^c_[0-9a-f]{16}$/)
      expect(clones[0]!.handle).toBeUndefined()
      expect(JSON.stringify(cloneUpdates[0]!.body)).not.toContain("2147")
      expect(clones[0]).toMatchObject({
        purpose: "Audit avatar pulse",
        status: "working",
        createdAt: "2026-12-13T10:00:00.000Z",
        workingSince: "2026-12-13T10:01:00.000Z",
        model: "gpt-5.4",
      })

      // Non-owner receives STATUS_UPDATE with ZERO clone fields
      const nonOwnerBroadcasts = broadcasts.filter((b) => b.targetUserId === "u_other")
      expect(nonOwnerBroadcasts.every((b) => b.body.type !== "community:bot.clones_update")).toBe(true)
      expect(statusUpdates.length).toBeGreaterThan(0)
      for (const status of statusUpdates) {
        expect(status.body.clones).toBeUndefined()
        expect(JSON.stringify(status.body)).not.toContain("Audit avatar pulse")
      }
    })

    it("forwards clone updates even when profile status stays unchanged (running -> running)", async () => {
      const { durable } = createMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
      // Profile already shows a running preset -> profileChanged === false
      mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Working on it" })

      const ws = createMachineSocket({ userId: "u_owner" })
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [
          {
            handle: "Evan You#6524#2147",
            purpose: "Task 1",
            status: "working",
            createdAt: "2026-12-13T10:00:00.000Z",
          },
          {
            handle: "Evan You#6524#3082",
            purpose: "Task 2",
            status: "idle",
            createdAt: "2026-12-13T10:02:00.000Z",
          },
        ],
      }))

      const broadcasts = await extractCommunityBroadcasts()
      const cloneUpdates = broadcasts.filter((b) => b.body.type === "community:bot.clones_update")
      expect(cloneUpdates).toHaveLength(1)
      expect((cloneUpdates[0]!.body.clones as unknown[]).length).toBe(2)
      expect(mockUpdateProfile).not.toHaveBeenCalled()
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
    })

    it("sends empty clones when bot binding is inactive and skips owner notify when legacy daemon omits clones", async () => {
      const { durable } = createMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
      const ws = createMachineSocket({ userId: "u_owner" })

      // Legacy daemon frame omitting clones
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
      }))
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      expect((await extractCommunityBroadcasts()).some((b) => b.body.type === "community:bot.clones_update")).toBe(false)

      // Deactivated bot with clones -> cleared to []
      mockStubFetch.mockClear()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: false })
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_2",
        state: "running",
        clones: [{
          handle: "Bot#0001#1111",
          purpose: "Inactive bot clone",
          status: "working",
          createdAt: "2026-12-13T10:00:00.000Z",
        }],
      }))
      const broadcasts = await extractCommunityBroadcasts()
      const cleared = broadcasts.find((b) => b.body.type === "community:bot.clones_update")
      expect(cleared?.targetUserId).toBe("u_1")
      expect(cleared?.body.clones).toEqual([])
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
    })

    it("skips User DO notifies when clones are omitted or unchanged across heartbeats, while forwarding cold explicit clears once", async () => {
      const { durable } = createMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Working on it" })

      const ws = createMachineSocket({ userId: "u_owner" })

      // 1a. Omitted clones field -> 1 getBotBinding read, 0 getBotBindingWithOwner, 0 BOT_CLONES_UPDATE RPC
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
      }))
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(0)

      // 1b. Cold explicit empty clear (e.g. after Machine DO hibernation wake) -> forwards 1 clear RPC, then skips duplicates
      mockStubFetch.mockClear()
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [],
      }))
      const coldClears = (await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")
      expect(coldClears).toHaveLength(1)
      expect(coldClears[0]!.body.clones).toEqual([])

      mockStubFetch.mockClear()
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [],
      }))
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(0)

      // 2. First non-empty clones snapshot -> 0 additional D1 binding lookups (cached) + 1 BOT_CLONES_UPDATE
      mockStubFetch.mockClear()
      const cloneFrame = JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [{
          handle: "Evan You#6524#2147",
          purpose: "Perf hardening",
          status: "working",
          createdAt: "2026-12-13T10:00:00.000Z",
          workingSince: "2026-12-13T10:01:00.000Z",
        }],
      })
      await durable.webSocketMessage(ws as any, cloneFrame)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(1)

      // 3. Identical heartbeat resend -> 0 additional D1 binding lookups, 0 additional User DO RPCs
      mockStubFetch.mockClear()
      await durable.webSocketMessage(ws as any, cloneFrame)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(0)

      // 4. Transition back to empty -> 1 clear RPC (0 extra D1 reads), subsequent empty skipped
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [],
      }))
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      const clears = (await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")
      expect(clears).toHaveLength(1)
      expect(clears[0]!.body.clones).toEqual([])

      mockStubFetch.mockClear()
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [],
      }))
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(0)
    })

    it("does not poison cloneFingerprints when notifyUserDO fails with 503 or throws, retrying on next identical frame", async () => {
      const { durable } = createMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Working on it" })
      const ws = createMachineSocket({ userId: "u_owner" })
      const cloneFrame = JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [{
          handle: "Evan You#6524#4202",
          purpose: "Retry after failed delivery",
          status: "working",
          createdAt: "2026-12-15T01:00:00.000Z",
          workingSince: "2026-12-15T01:01:00.000Z",
        }],
      })

      mockStubFetch.mockResolvedValueOnce(new CFResponse(JSON.stringify({ error: "unavailable" }), { status: 503 }))
      await durable.webSocketMessage(ws as any, cloneFrame)
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(1)

      mockStubFetch.mockClear()
      mockStubFetch.mockRejectedValueOnce(new Error("DO unreachable"))
      await durable.webSocketMessage(ws as any, cloneFrame)
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(1)

      mockStubFetch.mockClear()
      await durable.webSocketMessage(ws as any, cloneFrame)
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(1)

      mockStubFetch.mockClear()
      await durable.webSocketMessage(ws as any, cloneFrame)
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(0)
    })

    it("re-forwards identical non-empty clones after CLONE_FINGERPRINT_TTL_MS elapses without re-sending confirmed empty clears", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-15T02:00:00.000Z"))
      const { durable } = createMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: "⚡", statusText: "Working on it" })
      const ws = createMachineSocket({ userId: "u_owner" })
      const cloneFrame = JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [{
          handle: "Evan You#6524#4202",
          purpose: "Self-heal after TTL",
          status: "working",
          createdAt: "2026-12-15T01:00:00.000Z",
        }],
      })

      await durable.webSocketMessage(ws as any, cloneFrame)
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(1)

      mockStubFetch.mockClear()
      vi.advanceTimersByTime(CLONE_FINGERPRINT_TTL_MS - 1_000)
      await durable.webSocketMessage(ws as any, cloneFrame)
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(0)

      vi.advanceTimersByTime(1_000)
      await durable.webSocketMessage(ws as any, cloneFrame)
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(1)

      mockStubFetch.mockClear()
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [],
      }))
      const clears = (await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")
      expect(clears).toHaveLength(1)
      expect(clears[0]!.body.clones).toEqual([])

      mockStubFetch.mockClear()
      vi.advanceTimersByTime(CLONE_FINGERPRINT_TTL_MS + 30_000)
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "running",
        clones: [],
      }))
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(0)
    })

    it("forwards one-shot clones: [] after 90s TTL expiry on an idle clone and after cold Machine DO wake without creating ghost clones", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-15T03:00:00.000Z"))
      const { durable } = createMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "codex-cli", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
      const ws = createMachineSocket({ userId: "u_owner" })

      // 1. Idle clone reported once, then no activityReassert for > CLONE_FINGERPRINT_TTL_MS (e.g. 15m)
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "idle",
        clones: [{
          handle: "Evan You#6524#4202",
          purpose: "Idle clone deleted later",
          status: "idle",
          createdAt: "2026-12-15T02:45:00.000Z",
        }],
      }))
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(1)

      // 2. After 15 minutes (past 90s TTL), clone is deleted -> daemon sends one-shot clones: [] -> MUST be forwarded
      mockStubFetch.mockClear()
      vi.advanceTimersByTime(15 * 60_000)
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "idle",
        clones: [],
      }))
      const expiredClears = (await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")
      expect(expiredClears).toHaveLength(1)
      expect(expiredClears[0]!.body.clones).toEqual([])

      // Duplicate empty clear is suppressed after confirmed delivery
      mockStubFetch.mockClear()
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "idle",
        clones: [],
      }))
      expect((await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")).toHaveLength(0)

      // 3. Cold Machine DO instance waking from hibernation with empty cache receives one-shot clones: [] -> MUST be forwarded
      mockStubFetch.mockClear()
      const { durable: coldMachineDurable } = createMachineDO()
      const coldWs = createMachineSocket({ userId: "u_owner" })
      await coldMachineDurable.webSocketMessage(coldWs as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "idle",
        clones: [],
      }))
      const coldWakeClears = (await extractCommunityBroadcasts()).filter((b) => b.body.type === "community:bot.clones_update")
      expect(coldWakeClears).toHaveLength(1)
      expect(coldWakeClears[0]!.body.clones).toEqual([])
    })
  })

  describe("Work Threads daily token usage telemetry", () => {
    it("persists workThreadUsage + 30-day prune in the same D1 batch on agent_activity and preserves rows when omitted", async () => {
      const { durable } = createMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
      const usageTimeZone = "Asia/Shanghai"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

      // Older daemon omitting workThreadUsage MUST NOT emit any work_thread_daily_token_usage upsert or prune
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "idle",
        usageTimeZone,
        usageDay,
        dailyUsage: [{ botId: "bot_1", day: usageDay, metrics: { input: 10, output: 5, cache: 0 } }],
      }))
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      const legacyStmts = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
      expect(legacyStmts.some((s) => s.sql.includes("work_thread_daily_token_usage"))).toBe(false)

      mockD1Batch.mockClear()
      // Newer daemon piggybacking workThreadUsage persists both Bot and Work Threads usage in ONE D1 batch
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "agent_activity",
        agentId: "bot_1",
        state: "idle",
        usageTimeZone,
        usageDay,
        dailyUsage: [{ botId: "bot_1", day: usageDay, metrics: { input: 20, output: 10, cache: 2 } }],
        workThreadUsage: [{
          day: usageDay,
          metrics: { input: 500, output: 120, cache: 30, activeMs: 9_000 },
          breakdowns: [
            { backendId: "claude", model: "claude-sonnet-4-6", metrics: { input: 500, output: 120, cache: 30, activeMs: 9_000 } },
          ],
        }],
      }))
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      const combinedStmts = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
      expect(combinedStmts.some((s) => s.sql.includes("INSERT INTO community_bot_daily_token_usage"))).toBe(true)
      expect(combinedStmts.some((s) => s.sql.includes("INSERT INTO work_thread_daily_token_usage"))).toBe(true)
      expect(combinedStmts.some((s) => s.sql.includes("DELETE FROM work_thread_daily_token_usage"))).toBe(true)

      const wtUpsert = combinedStmts.find((s) => s.sql.includes("INSERT INTO work_thread_daily_token_usage"))!
      // owner_user_id and machine_id come strictly from authenticated machine identity (cm_1, u_1)
      expect(wtUpsert.values[0]).toBe(usageDay)
      expect(wtUpsert.values[1]).toBe(500)
      expect(wtUpsert.values[2]).toBe(120)
      expect(wtUpsert.values[3]).toBe(30)
      expect(wtUpsert.values[4]).toBe(9_000)
      expect(wtUpsert.values[7]).toBe("cm_1")
      expect(wtUpsert.values[8]).toBe("u_1")
    })

    it("handles standalone machine_telemetry frames for botless machines and skips cached unchanged snapshots", async () => {
      const { durable } = createMachineDO()
      const ws = createMockWebSocket()
      ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
      const usageTimeZone = "UTC"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

      // Omitted workThreadUsage -> zero D1 calls (backward-compatible no-op)
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "machine_telemetry",
        usageTimeZone,
        usageDay,
      }))
      expect(mockD1Batch).not.toHaveBeenCalled()

      // First valid workThreadUsage persists upsert + 30-day prune in one batch
      const payload = JSON.stringify({
        type: "machine_telemetry",
        usageTimeZone,
        usageDay,
        workThreadUsage: [{
          day: usageDay,
          metrics: { input: 800, output: 200, cache: 50, activeMs: 12_000 },
        }],
      })
      await durable.webSocketMessage(ws as any, payload)
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      const stmts = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
      expect(stmts.some((s) => s.sql.includes("INSERT INTO work_thread_daily_token_usage"))).toBe(true)
      expect(stmts.some((s) => s.sql.includes("DELETE FROM work_thread_daily_token_usage"))).toBe(true)

      // Identical replay hits MachineTelemetryCache -> ZERO D1 calls
      mockD1Batch.mockClear()
      await durable.webSocketMessage(ws as any, payload)
      expect(mockD1Batch).not.toHaveBeenCalled()

      // P2-2: 2nd turn with updated usage and the SAME usageTimeZone skips redundant UPDATE community_machine SET time_zone
      mockD1Batch.mockClear()
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "machine_telemetry",
        usageTimeZone,
        usageDay,
        workThreadUsage: [{
          day: usageDay,
          metrics: { input: 1_200, output: 300, cache: 70, activeMs: 18_000 },
        }],
      }))
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      const secondTurnStmts = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
      expect(secondTurnStmts.some((s) => s.sql.includes("UPDATE community_machine"))).toBe(false)
      expect(secondTurnStmts.some((s) => s.sql.includes("DELETE FROM work_thread_daily_token_usage"))).toBe(false)
      expect(secondTurnStmts.some((s) => s.sql.includes("INSERT INTO work_thread_daily_token_usage"))).toBe(true)

      // Changing usageTimeZone triggers UPDATE community_machine once
      mockD1Batch.mockClear()
      const nextTimeZone = "Asia/Shanghai"
      const nextUsageDay = dayKeyInTimeZone(new Date(), nextTimeZone)
      await durable.webSocketMessage(ws as any, JSON.stringify({
        type: "machine_telemetry",
        usageTimeZone: nextTimeZone,
        usageDay: nextUsageDay,
        workThreadUsage: [{
          day: nextUsageDay,
          metrics: { input: 1_500, output: 400, cache: 90, activeMs: 22_000 },
        }],
      }))
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      const tzChangeStmts = mockD1Batch.mock.calls[0]![0] as Array<{ sql: string; values: unknown[] }>
      expect(tzChangeStmts.some((s) => s.sql.includes("UPDATE community_machine"))).toBe(true)
    })
  })
})
