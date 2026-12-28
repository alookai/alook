import { BUSINESS_SCHEMA_VERSION, calendarDayKeyDaysAgo, dayKeyInTimeZone } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MockWebSocket } from "../__mocks__/cf"
import {
  CFResponse,
  cleanupHarness,
  createConnectedMachineDO,
  flushAsyncWork,
  makeMachineTransition,
  makeReadyFrame,
  mockCreateMessage,
  mockCreateOrGetDM,
  mockD1Batch,
  mockGetBotBinding,
  mockGetBotBindingWithOwner,
  mockGetFriendUserIds,
  mockGetMessageByAuthorAndNonce,
  mockGetProfile,
  mockGetResourceProfiles,
  mockInsertBotActivityEventAndPrune,
  mockInsertBotAuditNap,
  mockLogWarn,
  mockRateLimitFetch,
  mockRecordBotModelObservation,
  mockStubFetch,
  mockTouchBotRefreshContext,
  mockTouchBotRefreshContextForAuditEventStatement,
  mockUpdateProfile,
  mockUpsertMachineByMachineId,
  mockWithD1Retry,
  readStubFetchBodies,
  readStubFetchCalls,
  resetHarness,
  sendWsJson,
} from "./test-harness"
import { CLONE_FINGERPRINT_TTL_MS } from "./telemetry-cache"

const BOT_BINDING = { machineId: "cm_1", runtime: "codex-cli" }
const ACTIVE_BOT_BINDING = { ...BOT_BINDING, isActive: true }
const OWNER_BINDING = {
  machineId: "cm_1",
  runtime: "codex-cli",
  ownerUserId: "owner_1",
  name: "Bot",
  discriminator: "0007",
}
const IDLE_PROFILE = { statusEmoji: "💤", statusText: "Idle" }
const WORKING_PROFILE = { statusEmoji: "⚡", statusText: "Working on it" }
const THINKING_PROFILE = { statusEmoji: "⚡", statusText: "Thinking" }

type Durable = ReturnType<typeof createConnectedMachineDO>["durable"]

function makeCodexQuota(usedPercent: number, freshForSeconds = 300, planName?: string) {
  return {
    agentBackendId: "codex-cli",
    observation: {
      status: "available",
      sourceEpoch: "A".repeat(22),
      ...(planName ? { planName } : {}),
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
  }
}

function getD1BatchStatements(callIndex = 0) {
  return mockD1Batch.mock.calls[callIndex]![0] as Array<{ sql: string; values: unknown[] }>
}

function expectProfileUpsert(
  botId: string,
  profile: { statusEmoji: string | null; statusText: string | null },
  machineId = "cm_1",
) {
  expect(mockD1Batch).toHaveBeenCalled()
  const statements = getD1BatchStatements(mockD1Batch.mock.calls.length - 1)
  expect(statements).toContainEqual(expect.objectContaining({
    sql: expect.stringContaining("is_active = 1"),
    values: [botId, profile.statusEmoji, profile.statusText ?? "", botId, machineId, machineId],
  }))
}

function sendActivity(
  durable: Durable,
  ws: MockWebSocket,
  overrides: Record<string, unknown> = {},
  options?: { allowInvalid?: boolean },
) {
  return sendWsJson(
    durable,
    ws,
    { type: "agent_activity", agentId: "bot_1", state: "running", ...overrides },
    options,
  )
}

function sendAudit(
  durable: Durable,
  ws: MockWebSocket,
  event: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return sendWsJson(durable, ws, { type: "bot_audit_event", agentId: "bot_1", event, ...extra })
}

const auditAck = (eventId: string) => JSON.stringify({ type: "bot_audit_event_ack", eventId })

function stubCodexMachineTransition(lastSeenAt = "2026-12-07T04:00:00.000Z") {
  mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
    machine: {
      userId: "u_1",
      timeZone: null,
      availableRuntimes: [{ id: "codex-cli" }],
      daemonVersion: "0.1.80",
      lastSeenAt,
    },
    priorLastSeenAt: null,
    priorAvailableRuntimes: [{ id: "codex-cli" }],
    priorDaemonVersion: "0.1.80",
  }))
}

function makeCodexReady(providerQuotas: ReturnType<typeof makeCodexQuota>[]) {
  return makeReadyFrame({
    hostname: "host-1",
    platform: "darwin",
    arch: "arm64",
    daemonVersion: "0.1.80",
    runtimeReport: [{ id: "codex-cli" }],
    providerQuotas,
  })
}

function makeCloneEntry(overrides: Record<string, unknown> = {}) {
  return {
    handle: "Evan You#6524#2147",
    purpose: "Task",
    status: "working",
    createdAt: "2026-12-13T10:00:00.000Z",
    ...overrides,
  }
}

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

    function setupActivity(opts: {
      binding?: Record<string, unknown> | null
      profile?: { statusEmoji: string | null; statusText: string | null } | null
      friends?: string[]
    } = {}) {
      const ctx = createConnectedMachineDO()
      if ("binding" in opts) mockGetBotBinding.mockResolvedValue(opts.binding as any)
      else mockGetBotBinding.mockResolvedValue(BOT_BINDING)
      if ("profile" in opts) mockGetProfile.mockResolvedValue(opts.profile!)
      if (opts.friends) mockGetFriendUserIds.mockResolvedValue(opts.friends)
      return ctx
    }

    it("writes the translated statusEmoji/statusText via updateProfile and fans out community:status.update when the frame's machine owns the bot", async () => {
      const { durable, ws } = setupActivity({ friends: ["viewer-1"] })

      await sendActivity(durable, ws)

      // The (stubbed) `pickBotActivityPreset` returns a fixed pair for
      // "running" in this test — the assertion pins that exact pair.
      expectProfileUpsert("bot_1", WORKING_PROFILE)
      const [body] = await readStubFetchBodies("/community-broadcast")
      expect(body).toEqual({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:status.update",
        userId: "bot_1",
        ...WORKING_PROFILE,
      })
    })

    it("drops a frame naming a bot bound to a different machine — no DB write, no fan-out", async () => {
      const { durable, ws } = setupActivity({ binding: { machineId: "cm_OTHER", runtime: "codex-cli" } })

      await sendActivity(durable, ws)

      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("drops a frame for an unbound (unknown) bot — no DB write, no fan-out", async () => {
      const { durable, ws } = setupActivity({ binding: null })

      await sendActivity(durable, ws, { agentId: "ghost_bot", state: "idle" })

      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("regression #3 — an owner-set custom status is NOT overwritten by a running frame (write-path guard); no DB write, no fan-out", async () => {
      // Prior status is a custom (non-preset) pair the owner set.
      const { durable, ws } = setupActivity({ profile: { statusEmoji: "🎨", statusText: "Painting" } })

      await sendActivity(durable, ws)

      // Guard skips the profile write and public STATUS_UPDATE fan-out — custom status survives
      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
    })

    it("regression #3b — a BRAND-NEW bot (profile row exists but status unset: emoji=null, text=\"\") still gets its status written", async () => {
      // `status_text` defaults to "" in the schema, so an unset status reads
      // back as (null, "") not (null, null). The custom-status guard must treat
      // that as "no status" (writable), NOT mistake "" for a custom status —
      // otherwise new bots never get a pill (the reported regression).
      const { durable, ws } = setupActivity({
        friends: ["viewer-1"],
        profile: { statusEmoji: null, statusText: "" },
      })

      await sendActivity(durable, ws)

      expectProfileUpsert("bot_1", WORKING_PROFILE)
    })

    it("regression #4 — a known idle preset still flips to running (guard didn't over-reach)", async () => {
      // Prior is the idle PRESET (pipeline-owned) — must remain writable.
      const { durable, ws } = setupActivity({ friends: ["viewer-1"], profile: IDLE_PROFILE })

      await sendActivity(durable, ws)

      expectProfileUpsert("bot_1", WORKING_PROFILE)
    })

    it("regression #4 — a known running preset still flips back to idle (guard didn't over-reach)", async () => {
      // Prior is a running PRESET — an idle frame must be allowed to overwrite it.
      const { durable, ws } = setupActivity({ friends: ["viewer-1"], profile: WORKING_PROFILE })

      await sendActivity(durable, ws, { state: "idle" })

      expectProfileUpsert("bot_1", IDLE_PROFILE)
    })

    it("drops the frame with phase='binding_check' when getBotBinding throws — socket stays open, no write", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockRejectedValue(new Error("D1 down"))

      await sendActivity(durable, ws)

      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
      // Socket didn't close — the DO doesn't touch ws.close() on any per-frame D1 error.
      expect(ws.close).not.toHaveBeenCalled()
    })

    it("retries transient SQLITE_BUSY_SNAPSHOT on getBotBinding and persists and broadcasts status", async () => {
      const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
      mockWithD1Retry.mockImplementation(async <T>(fn: () => Promise<T>, opts?: { route?: string }): Promise<T> =>
        withD1Retry(fn, { ...opts, baseDelayMs: 0 }))

      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding
        .mockRejectedValueOnce(new Error("D1_ERROR: database is locked: SQLITE_BUSY (extended: SQLITE_BUSY_SNAPSHOT)"))
        .mockResolvedValueOnce(ACTIVE_BOT_BINDING)
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])

      await sendActivity(durable, ws)

      expect(mockWithD1Retry).toHaveBeenCalledWith(expect.any(Function), { route: "ws-do:agent-activity-binding" })
      expect(mockGetBotBinding).toHaveBeenCalledTimes(2)
      expectProfileUpsert("bot_1", WORKING_PROFILE)
      const [body] = await readStubFetchBodies("/community-broadcast")
      expect(body).toEqual({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:status.update",
        userId: "bot_1",
        ...WORKING_PROFILE,
      })
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockLogWarn).not.toHaveBeenCalledWith("ws_frame_dropped", expect.anything())
    })

    it("persists an idle bot's usage and matching backend quota in one D1 batch", async () => {
      const { durable, ws } = setupActivity()
      const usageTimeZone = "Asia/Shanghai"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone,
        usageDay,
        dailyUsage: [{ botId: "bot_1", day: usageDay, metrics: { input: 12, output: 7, cache: null } }],
        quota: makeCodexQuota(25, 300),
      })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      const statements = getD1BatchStatements()
      expect(statements.map((s) => s.sql)).toEqual([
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
      const { durable, ws } = setupActivity({
        binding: { machineId: "cm_1", runtime: "claude", isActive: true },
        profile: IDLE_PROFILE,
      })
      const usageTimeZone = "Asia/Shanghai"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)
      const breakdowns = [
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 10, output: 5, cache: 2, activeMs: 45_000 } },
        { backendId: "codex-cli", model: null, metrics: { input: 2, output: 2, cache: null, activeMs: 15_000 } },
      ]

      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone,
        usageDay,
        dailyUsage: [{
          botId: "bot_1",
          day: usageDay,
          metrics: { input: 12, output: 7, cache: null, activeMs: 60_000 },
          breakdowns,
        }],
      })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      const upsert = getD1BatchStatements().find((s) => s.sql.includes("INSERT INTO community_bot_daily_token_usage"))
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
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })
      const usageTimeZone = "Asia/Shanghai"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone,
        usageDay,
        dailyUsage: Array.from({ length: 30 }, (_, offset) => ({
          botId: "bot_1",
          day: calendarDayKeyDaysAgo(usageDay, offset),
          metrics: { input: offset, output: 1, cache: 2 },
        })),
      })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      expect(getD1BatchStatements().filter((s) => s.sql.includes("INSERT INTO community_bot_daily_token_usage"))).toHaveLength(30)
    })

    it("advances the computer-local usage day without creating an empty usage row", async () => {
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })
      const usageTimeZone = "Asia/Shanghai"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

      await sendActivity(durable, ws, { state: "idle", usageTimeZone, usageDay })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      const statements = getD1BatchStatements()
      expect(statements.map((s) => s.sql)).toEqual([
        expect.stringContaining("time_zone"),
        expect.stringContaining("DELETE FROM community_bot_daily_token_usage"),
      ])
      expect(statements.some((s) => s.sql.includes("INSERT INTO community_bot_daily_token_usage"))).toBe(false)
    })

    it.each(["Pacific/Kiritimati", "Etc/GMT+12"])(
      "accepts the legal calendar envelope for edge timezone %s",
      async (usageTimeZone) => {
        const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })
        const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

        await sendActivity(durable, ws, {
          state: "idle",
          usageTimeZone,
          usageDay,
          dailyUsage: [{ botId: "bot_1", day: usageDay, metrics: { input: 3, output: 1, cache: 2 } }],
        })

        expect(mockD1Batch).toHaveBeenCalledOnce()
        const statements = getD1BatchStatements()
        expect(statements[0]!.values).toMatchObject({ 0: usageTimeZone, 1: "cm_1", 2: "u_1" })
        expect(statements.some((s) => s.sql.includes("INSERT INTO community_bot_daily_token_usage"))).toBe(true)
      },
    )

    it("retains the exact UTC+14 to UTC-12 recovery boundary in D1", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-08-29T10:30:00Z"))
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })

      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone: "Pacific/Kiritimati",
        usageDay: "2026-08-30",
        dailyUsage: [],
      })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      const prune = getD1BatchStatements().find((s) => s.sql.includes("DELETE FROM community_bot_daily_token_usage"))
      expect(prune?.values).toMatchObject({ 0: "bot_1", 1: "2026-07-30", 2: "bot_1", 3: "cm_1" })
    })

    it.each([
      ["Pacific/Kiritimati", "2026-08-31"],
      ["Etc/GMT+12", "2026-08-28"],
    ])("rejects impossible server-envelope day %s / %s", async (usageTimeZone, usageDay) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-08-29T12:00:00Z"))
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })

      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone,
        usageDay,
        dailyUsage: [{ botId: "bot_1", day: usageDay, metrics: { input: 3, output: 1, cache: 2 } }],
      })

      expect(mockD1Batch).not.toHaveBeenCalled()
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
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })
      const usageTimeZone = "Asia/Shanghai"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

      await sendActivity(
        durable,
        ws,
        { state: "idle", usageTimeZone, usageDay, dailyUsage: snapshots(usageDay) },
        { allowInvalid: true },
      )

      expect(mockD1Batch).toHaveBeenCalledOnce()
      const statements = getD1BatchStatements()
      expect(statements.some((s) => s.sql.includes("time_zone"))).toBe(true)
      expect(statements.some((s) => s.sql.includes("INSERT INTO community_bot_daily_token_usage"))).toBe(false)
    })

    it("accepts usage calendar metadata and >25h activeMs on a running frame and skips redundant D1 writes on identical re-sends", async () => {
      const { durable, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: WORKING_PROFILE })
      const usageTimeZone = "Asia/Shanghai"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)
      const thirtySixHoursMs = 36 * 60 * 60 * 1000
      const frame = {
        usageTimeZone,
        usageDay,
        dailyUsage: [{
          botId: "bot_1",
          day: usageDay,
          metrics: { input: 3, output: 1, cache: 2, activeMs: thirtySixHoursMs },
        }],
      }

      await sendActivity(durable, ws, frame)

      expect(mockD1Batch).toHaveBeenCalledOnce()
      const statements = getD1BatchStatements()
      const upsert = statements.find((s) => s.sql.includes("INSERT INTO community_bot_daily_token_usage"))
      expect(upsert?.values).toMatchObject({ 0: "bot_1", 1: usageDay, 2: 3, 3: 1, 4: 2, 5: thirtySixHoursMs })
      expect(statements.some((s) => s.sql.includes("community_user_profile"))).toBe(false)

      // Identical re-send hits telemetryCache.shouldSkipUsage -> 0 additional D1 writes
      mockD1Batch.mockClear()
      await sendActivity(durable, ws, frame)
      expect(mockD1Batch).not.toHaveBeenCalled()
    })

    it("rejects mismatched computer-timezone metadata without treating its snapshots as legacy UTC", async () => {
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })
      const today = new Date().toISOString().slice(0, 10)

      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone: "not/a-time-zone",
        usageDay: today,
        dailyUsage: [{ botId: "bot_1", day: today, metrics: { input: 3, output: 1, cache: 2 } }],
      })

      expect(mockD1Batch).not.toHaveBeenCalled()
    })

    it("persists each valid telemetry section when the sibling section is malformed", async () => {
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })
      const day = new Date().toISOString().slice(0, 10)

      await sendActivity(durable, ws, {
        state: "idle",
        dailyUsage: [{ botId: "bot_1", day, metrics: { input: 3, output: null, cache: null } }],
        quota: { agentBackendId: "codex-cli", observation: { status: "error" } },
      }, { allowInvalid: true })
      let statements = getD1BatchStatements()
      expect(statements.some((s) => s.sql.includes("community_bot_daily_token_usage"))).toBe(true)
      expect(statements.some((s) => s.sql.includes("community_machine_backend_quota"))).toBe(false)

      mockD1Batch.mockClear()
      await sendActivity(durable, ws, {
        state: "idle",
        dailyUsage: [{ botId: "another_bot", day, metrics: {} }],
        quota: {
          agentBackendId: "codex-cli",
          observation: { status: "error", sourceEpoch: "B".repeat(22), code: "network", retryable: true },
        },
      }, { allowInvalid: true })
      statements = getD1BatchStatements()
      expect(statements.some((s) => s.sql.includes("community_bot_daily_token_usage"))).toBe(false)
      expect(statements.some((s) => s.sql.includes("community_machine_backend_quota"))).toBe(true)
    })

    it("coalesces identical multi-bot quota writes within TTL, bypasses on change or expiry, and never caches failed batches", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-07T04:00:00.000Z"))
      const { durable, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: THINKING_PROFILE })
      stubCodexMachineTransition()

      // Failed DB.batch must NOT populate cache; next identical frame retries.
      mockD1Batch.mockRejectedValueOnce(new Error("transient D1 failure"))
      await sendActivity(durable, ws, { agentId: "bot_1", quota: makeCodexQuota(20, 90, "Plus") })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      await sendActivity(durable, ws, { agentId: "bot_2", quota: makeCodexQuota(20, 90, "Plus") })
      expect(mockD1Batch).toHaveBeenCalledTimes(2)

      // Identical report from another bot within floor(90*1000/3) = 30s skips DB.batch entirely.
      vi.advanceTimersByTime(10_000)
      await sendActivity(durable, ws, { agentId: "bot_3", quota: makeCodexQuota(20, 90, "Plus") })
      expect(mockD1Batch).toHaveBeenCalledTimes(2)

      // Changed payload bypasses cache immediately.
      vi.advanceTimersByTime(5_000)
      await sendActivity(durable, ws, { agentId: "bot_1", quota: makeCodexQuota(25, 90, "Plus") })
      expect(mockD1Batch).toHaveBeenCalledTimes(3)

      // After 30s TTL expires (freshForSeconds=90 -> 30s < 60s), same payload persists again.
      vi.advanceTimersByTime(30_000)
      await sendActivity(durable, ws, { agentId: "bot_2", quota: makeCodexQuota(25, 90, "Plus") })
      expect(mockD1Batch).toHaveBeenCalledTimes(4)
    })

    it("primes the DO quota cache from ready frames so immediate duplicate activity frames are coalesced", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-07T04:00:00.000Z"))
      const { durable, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: THINKING_PROFILE })
      stubCodexMachineTransition()

      const quotaSnapshot = makeCodexQuota(40, 300, "Plus")
      const ready = makeCodexReady([quotaSnapshot])

      await sendWsJson(durable, ws, ready)
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      // Immediate activity frame with the same quota is coalesced.
      vi.advanceTimersByTime(15_000)
      await sendActivity(durable, ws, { quota: quotaSnapshot })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      // A second ready frame always persists immediately on reconnect.
      await sendWsJson(durable, ws, ready)
      expect(mockD1Batch).toHaveBeenCalledTimes(2)
    })

    it("notifies only the owner with community:machine.quota_updated when quota changes in activity or ready frames", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-07T04:00:00.000Z"))
      const { durable, env, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: THINKING_PROFILE })
      stubCodexMachineTransition()
      mockStubFetch.mockClear()

      const initialQuota = makeCodexQuota(96, 300, "Plus")
      const ready = makeCodexReady([initialQuota])

      // First ready frame persists and emits MACHINE_QUOTA_UPDATED to owner.
      await sendWsJson(durable, ws, ready)
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:u_1")
      const readQuotaBroadcasts = async () => (await readStubFetchBodies("/community-broadcast"))
        .filter((b) => (b as { type?: string }).type === "community:machine.quota_updated")
      expect(await readQuotaBroadcasts()).toEqual([
        expect.objectContaining({
          type: "community:machine.quota_updated",
          machineId: "cm_1",
          quota: initialQuota,
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      ])

      // Unchanged activity frame and unchanged ready reconnect are coalesced (no duplicate push).
      vi.advanceTimersByTime(15_000)
      await sendActivity(durable, ws, { quota: initialQuota })
      await sendWsJson(durable, ws, ready)
      expect(await readQuotaBroadcasts()).toHaveLength(1)

      // Changed quota in activity frame pushes immediately to owner.
      const lowerQuota = makeCodexQuota(98, 300, "Plus")
      await sendActivity(durable, ws, { quota: lowerQuota })
      const quotaBroadcasts = await readQuotaBroadcasts()
      expect(quotaBroadcasts).toHaveLength(2)
      expect(quotaBroadcasts[1]).toEqual(expect.objectContaining({
        type: "community:machine.quota_updated",
        machineId: "cm_1",
        quota: lowerQuota,
      }))
    })

    it("notifies only the owner when the stored model changes, without sending model or session data", async () => {
      const { durable, env, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: THINKING_PROFILE })
      mockRecordBotModelObservation.mockReset().mockResolvedValueOnce(false).mockResolvedValue(true)
      mockStubFetch.mockClear()

      const send = (model: string, seconds: number) => sendActivity(durable, ws, {
        modelObservation: {
          agentId: "bot_1",
          backendId: "codex-cli",
          runtimeConfigRevision: 2,
          sessionInstanceId: "private",
          model,
          source: "response",
          observedAt: new Date(1_700_000_000_000 + seconds * 1000).toISOString(),
        },
      })

      await send("rejected", 3)
      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)

      await send("confirmed", 1)
      await send("confirmed", 2)
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:u_1")
      const broadcasts = await readStubFetchBodies("/community-broadcast")
      expect(broadcasts).toHaveLength(1)
      expect(broadcasts[0]).toEqual({
        type: "community:bot.model_changed",
        botId: "bot_1",
        runtimeConfigRevision: 2,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })

      await send("different", 3)
      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(2)
    })

    it("deduplicates model_observation writes in DO memory, retries after error, and invalidates on bot:updated", async () => {
      mockRecordBotModelObservation.mockReset().mockResolvedValue(true)
      const { durable, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: THINKING_PROFILE })

      const sendObservation = (observedAt: string, model = "gpt-5.4") => sendActivity(durable, ws, {
        modelObservation: {
          agentId: "bot_1",
          backendId: "codex-cli",
          runtimeConfigRevision: 1,
          sessionInstanceId: "sess_1",
          model,
          source: "response" as const,
          observedAt,
        },
      })
      const nowIso = new Date().toISOString()
      const olderIso = new Date(Date.now() - 10_000).toISOString()
      const newerIso = new Date(Date.now() + 1_000).toISOString()

      // Failure must NOT cache; retry writes.
      mockRecordBotModelObservation.mockRejectedValueOnce(new Error("transient D1 error"))
      await sendObservation(nowIso)
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(1)

      await sendObservation(nowIso)
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(2)

      // Equal or older observedAt is skipped in DO memory.
      await sendObservation(nowIso)
      await sendObservation(olderIso)
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(2)

      // Newer observedAt writes through.
      await sendObservation(newerIso, "gpt-5.4-pro")
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(3)

      // Push bot:updated invalidates cache immediately so equal observedAt writes again.
      await durable.fetch(new Request("https://do/push", {
        method: "POST",
        body: JSON.stringify({ type: "bot:updated", agentId: "bot_1" }),
      }))
      await sendObservation(newerIso, "gpt-5.4-pro")
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(4)
    })

    it("coalesces unchanged usage, usage prune, and time_zone writes and caches bot_binding/profile for 30s", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-07T04:00:00.000Z"))
      const { durable, ws } = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, machineTimeZone: "UTC" },
        profile: { statusEmoji: null, statusText: null },
      })

      const sendIdle = (inputTokens: number, timeZone = "Asia/Shanghai") => sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone: timeZone,
        usageDay: "2026-12-07",
        dailyUsage: [{ botId: "bot_1", day: "2026-12-07", metrics: { input: inputTokens, output: 5, cache: 0 } }],
      })

      // First frame persists time_zone + usage + prune and caches binding/profile.
      await sendIdle(100)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetProfile).toHaveBeenCalledTimes(1)
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      const firstStmts = getD1BatchStatements(0)
      expect(firstStmts.some((s) => s.sql.includes("time_zone"))).toBe(true)
      expect(firstStmts.some((s) => s.sql.includes("community_bot_daily_token_usage"))).toBe(true)
      expect(firstStmts.some((s) => s.sql.includes("DELETE FROM community_bot_daily_token_usage"))).toBe(true)

      // Identical second frame within 30s hits binding/profile cache and skips DB.batch completely.
      vi.advanceTimersByTime(10_000)
      await sendIdle(100)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetProfile).toHaveBeenCalledTimes(1)
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      // Changed token usage writes ONLY the changed usage row (time_zone & prune stay skipped).
      vi.advanceTimersByTime(5_000)
      await sendIdle(150)
      expect(mockD1Batch).toHaveBeenCalledTimes(2)
      expect(getD1BatchStatements(1).map((s) => s.sql)).toEqual([
        expect.stringContaining("INSERT INTO community_bot_daily_token_usage"),
      ])

      // After 30s TTL expires, binding and profile re-read from D1.
      vi.advanceTimersByTime(31_000)
      await sendIdle(150)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(2)
      expect(mockGetProfile).toHaveBeenCalledTimes(2)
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
      const { durable, env, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue({ ...OWNER_BINDING, runtime: "agy" })
      mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "bae_text", createdAt: "2026-10-14T05:00:00.000Z" })

      const payload = { text: "😀".repeat(256), truncated: true, chars: 300 }
      await sendAudit(durable, ws, { kind: "text", payload }, { sessionId: "native", launchId: "launch" })

      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        botId: "bot_1", sessionId: "native", launchId: "launch", kind: "text", payload: JSON.stringify(payload),
      }), [])
      expect(env.WS_DO.idFromName).toHaveBeenCalledExactlyOnceWith("user:owner_1")
      const notified = await readStubFetchBodies("/community-broadcast")
      expect(notified).toHaveLength(1)
      expect(notified[0]).toMatchObject({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:bot.audit_event",
        botId: "bot_1",
        kind: "text",
        payload,
      })
    })

    it("persists a daemon-accepted turn interrupt", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue(OWNER_BINDING)
      mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "bae_stop", createdAt: "2026-09-01T15:00:00.000Z" })

      await sendAudit(durable, ws, { kind: "turn_interrupt", payload: { status: "accepted" } }, { sessionId: "s_1", launchId: "l_1" })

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
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue(OWNER_BINDING)
      mockInsertBotActivityEventAndPrune.mockImplementation(async (_db, data) => ({
        id: data.id,
        createdAt: data.createdAt,
      }))
      const occurredAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

      await sendAudit(
        durable,
        ws,
        { kind: "session_reset", payload: { trigger: "idle_timeout" } },
        { eventId: "bae_idle_reset", occurredAt, sessionId: null, launchId: null },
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
      const [body] = await readStubFetchBodies("/community-broadcast")
      expect(body).toMatchObject({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:bot.audit_event",
        botId: "bot_1",
        id: "bae_idle_reset",
        kind: "session_reset",
        payload: { trigger: "idle_timeout" },
        createdAt: insertData.createdAt,
      })
      expect(ws.send).toHaveBeenCalledWith(auditAck("bae_idle_reset"))
    })

    it("rejects an idle-reset completion timestamp beyond the future-skew bound", async () => {
      const { durable, ws } = createConnectedMachineDO()

      await sendAudit(
        durable,
        ws,
        { kind: "session_reset", payload: { trigger: "idle_timeout" } },
        { eventId: "bae_future_reset", occurredAt: new Date(Date.now() + 6 * 60 * 1000).toISOString() },
      )

      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
    })

    it("inserts + prunes atomically and notifies the OWNER only when the machine owns the bot", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue(OWNER_BINDING)
      mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "bae_abc", createdAt: "2025-01-01T00:00:00.000Z" })
      expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()

      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "Read" } }, { sessionId: "s_1", launchId: "l_1" })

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
      const [body] = await readStubFetchBodies("/community-broadcast")
      expect(body).toEqual({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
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
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue({ ...OWNER_BINDING, machineId: "cm_OTHER" })

      await sendAudit(durable, ws, { kind: "cli_invocation", payload: { subcommand: "send" } })

      expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
      expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("drops a frame for a soft-deleted/unknown bot — no insert, no fan-out", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue(null)

      await sendAudit(durable, ws, { kind: "thinking", payload: { text: "hmm", truncated: false, chars: 3 } }, { agentId: "ghost_bot" })

      expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("does not fan out when the INSERT returns null (empty batch result)", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue(OWNER_BINDING)
      // Simulate the D1 batch returning no rows for the primary statement.
      mockInsertBotActivityEventAndPrune.mockResolvedValue(null)

      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "Read" } })

      expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("acks an idempotent idle-reset retry without a second Awake write or broadcast", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue(OWNER_BINDING)
      mockInsertBotActivityEventAndPrune.mockResolvedValue(null)

      await sendAudit(
        durable,
        ws,
        { kind: "session_reset", payload: { trigger: "idle_timeout" } },
        { eventId: "bae_idle_reset", occurredAt: new Date().toISOString() },
      )

      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledOnce()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(ws.send).toHaveBeenCalledExactlyOnceWith(auditAck("bae_idle_reset"))
    })

    it("keeps a failed atomic idle-reset batch unacked with no fan-out", async () => {
      // This is the ws_frame_dropped_write category — the audit-loss SLO
      // signal. The DO must NOT close the socket, and no owner fan-out
      // should be emitted (the row was never persisted).
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue(OWNER_BINDING)
      mockInsertBotActivityEventAndPrune.mockRejectedValue(new Error("D1 insert failed"))

      await sendAudit(
        durable,
        ws,
        { kind: "session_reset", payload: { trigger: "idle_timeout" } },
        { eventId: "bae_idle_reset", occurredAt: new Date().toISOString() },
      )

      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()
    })
  })

  describe("C2c characterization — machine telemetry", () => {
    beforeEach(() => {
      mockGetBotBinding.mockReset()
      mockGetBotBindingWithOwner.mockReset()
      mockGetProfile.mockReset().mockResolvedValue(null)
      mockUpdateProfile.mockReset().mockResolvedValue({})
      mockInsertBotAuditNap.mockReset()
      mockInsertBotActivityEventAndPrune.mockReset()
      mockTouchBotRefreshContext.mockReset().mockResolvedValue(undefined)
      mockStubFetch.mockClear()
    })

    it("does not rewrite or fan out an unchanged running activity preset", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValue(OWNER_BINDING)
      mockGetProfile.mockResolvedValue(WORKING_PROFILE)

      await sendActivity(durable, ws)

      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
    })

    it("does not project an activity status from an inactive bot", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValue({ ...OWNER_BINDING, isActive: false })

      await sendActivity(durable, ws)

      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
    })

    it("classifies activity write failures as plain write drops", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValue(OWNER_BINDING)
      mockGetProfile.mockRejectedValue(new Error("D1 unavailable"))

      await sendActivity(durable, ws)

      expect(mockLogWarn).toHaveBeenCalledWith(
        "ws_frame_dropped",
        expect.objectContaining({ category: "ws_frame_dropped", frame_type: "agent_activity", phase: "write" }),
      )
    })

    it("keeps audit binding failures outside the audit-write SLO category", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockRejectedValue(new Error("D1 unavailable"))

      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "Read" } })

      expect(mockLogWarn).toHaveBeenCalledWith(
        "ws_frame_dropped",
        expect.objectContaining({ category: "ws_frame_dropped", frame_type: "bot_audit_event", phase: "binding_check" }),
      )
    })

    it("preserves an in-flight audit completion after the bot becomes inactive", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockResolvedValue({ ...OWNER_BINDING, isActive: false })
      mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "audit_1", createdAt: "2026-09-09T06:00:00.000Z" })

      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "Read" } })

      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledOnce()
    })

    it("skips awake and owner notification when an agent-session audit insert returns null", async () => {
      const { durable, store, ws } = createConnectedMachineDO()
      store.set("reset-pending:l_nap", { kind: "nap" })
      mockGetBotBindingWithOwner.mockResolvedValue(OWNER_BINDING)
      mockInsertBotAuditNap.mockResolvedValue(null)

      await sendWsJson(durable, ws, { type: "agent_session", agentId: "bot_1", sessionId: "s_1", launchId: "l_nap" })

      expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })
  })

  describe("bot_error DM alert cards", () => {
    const binding = { ...OWNER_BINDING, name: "HelperBot", discriminator: "0042" }
    const setup = () => {
      mockGetBotBindingWithOwner.mockResolvedValue(binding)
      return createConnectedMachineDO({ userId: "owner_1" })
    }
    const sendErrorAudit = (
      durable: Durable,
      ws: MockWebSocket,
      payload: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => sendAudit(durable, ws, { kind: "error", payload }, extra)

    it("emits a bot_error DM card to owner only (never wakes bot) and sends ack on kind: error audit events", async () => {
      const { durable, env, ws } = setup()
      mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "audit_err_1", createdAt: "2026-09-09T06:00:00.000Z" })
      mockGetResourceProfiles.mockResolvedValue([{
        id: "bot_1",
        name: "HelperBot",
        discriminator: "0042",
        avatar: "https://cdn.example/bot.png",
        avatarVersion: 2,
      }])

      await sendErrorAudit(
        durable,
        ws,
        {
          scope: "runtime",
          code: "model_not_found",
          message: "The model `claude-opus-99` does not exist.",
          model: "claude-opus-99",
        },
        { eventId: "ev_err_1", sessionId: "sess_1", launchId: "launch_1" },
      )

      expect(mockCreateOrGetDM).toHaveBeenCalledWith(expect.anything(), { userId1: "owner_1", userId2: "bot_1" })
      expect(mockCreateMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          authorId: "bot_1",
          authorKind: "bot",
          channelId: "dm_alert_1",
          content: "Model not found: The model `claude-opus-99` does not exist.",
          skipAuthorWatermark: true,
        }),
      )
      const insertedEmbeds = JSON.parse(mockCreateMessage.mock.calls[0]![1].embeds)
      expect(insertedEmbeds).toEqual([{
        kind: "bot_error",
        version: 1,
        botId: "bot_1",
        eventId: "audit_err_1",
        scope: "runtime",
        code: "model_not_found",
        message: "The model `claude-opus-99` does not exist.",
        model: "claude-opus-99",
        occurredAt: "2026-09-09T06:00:00.000Z",
      }])

      const targetedDoNames = (env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
      expect(targetedDoNames).toEqual(["user:owner_1", "user:owner_1", "user:owner_1"])
      expect(targetedDoNames).not.toContain("user:bot_1")

      const payloads = await readStubFetchBodies<{ type: string }>()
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
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_err_1"))
    })

    it("collapses 30s multi-code cascades, deduplicates repeat signatures for 6h, resets on healthy activity, and enforces RATE_LIMIT_DO 5m storm cap", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-09-09T06:00:00.000Z"))
      const { durable, ws } = setup()
      let seq = 0
      mockInsertBotActivityEventAndPrune.mockImplementation(async () => ({
        id: `audit_${++seq}`,
        createdAt: new Date().toISOString(),
      }))

      const sendError = (code: string, message = `failed ${code}`, scope: "runtime" | "spawn" = "runtime") =>
        sendErrorAudit(durable, ws, { scope, code, message, model: null })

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
      for (const code of ["code_c", "code_d", "code_e"]) {
        vi.advanceTimersByTime(31_000)
        await sendError(code)
      }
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
      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "Read" } })
      await sendError("code_a")
      expect(mockCreateMessage).toHaveBeenCalledTimes(6)
    })

    it("suppresses internal protocol races and escalates transient errors only after consecutive failures without healthy activity", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-09-09T06:00:00.000Z"))
      const { durable, ws } = setup()
      let seq = 0
      mockInsertBotActivityEventAndPrune.mockImplementation(async () => ({
        id: `audit_filter_${++seq}`,
        createdAt: new Date().toISOString(),
      }))

      // Internal protocol/dedup races persist audit rows and ack, but never emit DM cards.
      for (const code of ["turn_completed_before_command_acceptance", "duplicate_conflict", "session_closed", "runtime_exit"]) {
        await sendErrorAudit(durable, ws, { scope: "runtime", code, message: code, model: null }, { eventId: `ev_${code}` })
        expect(ws.send).toHaveBeenCalledWith(auditAck(`ev_${code}`))
      }
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(4)
      expect(mockCreateMessage).not.toHaveBeenCalled()

      const sendTransient404 = () => sendErrorAudit(durable, ws, {
        scope: "runtime",
        code: "agy.prompt_failed",
        message: "execution error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.",
        model: "gemini-4-neon-high",
      })

      // 1st isolated transient HTTP 404 stays in audit log only.
      await sendTransient404()
      expect(mockCreateMessage).not.toHaveBeenCalled()

      // Warning text alone does not count as healthy recovery.
      await sendAudit(durable, ws, { kind: "text", payload: { text: "⚠ NOT_FOUND (code 404)", truncated: false, chars: 22 } })

      // Healthy cli_invocation resets the transient streak, so the next isolated 404 still does not alert.
      await sendAudit(durable, ws, { kind: "cli_invocation", payload: { subcommand: "send" } })
      await sendTransient404()
      expect(mockCreateMessage).not.toHaveBeenCalled()

      // 2nd consecutive transient failure within 10m escalates and emits a DM error card.
      vi.advanceTimersByTime(60_000)
      await sendTransient404()
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
    })

    it("delivers stall_timeout DM card immediately on first stall and dedupes fenced retry within 6h cooldown", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-27T04:00:00.000Z"))
      const { durable, ws } = setup()
      let seq = 0
      mockInsertBotActivityEventAndPrune.mockImplementation(async () => ({
        id: `audit_stall_${++seq}`,
        createdAt: new Date().toISOString(),
      }))

      const stallPayload = {
        scope: "runtime" as const,
        code: "stall_timeout",
        message: "No response before timeout. Check your AI agent sign-in or network connection, then try again.",
        model: "claude-sonnet-4-6",
      }

      // 1st stall delivers the DM BotErrorCard immediately (not suppressed as transient).
      await sendErrorAudit(durable, ws, stallPayload, { eventId: "ev_stall_1" })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(1)
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
      expect(mockCreateMessage.mock.calls[0]![1]).toMatchObject({
        content: `Response timed out: ${stallPayload.message}`,
      })
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_stall_1"))

      // 2nd stall after retry/fence (6m later) still logs in audit table but dedupes DM card via 6h cooldown.
      vi.advanceTimersByTime(6 * 60_000)
      await sendErrorAudit(durable, ws, stallPayload, { eventId: "ev_stall_2" })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(2)
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_stall_2"))

      // Healthy activity clears cooldown so a later stall alerts again.
      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "Read" } })
      vi.advanceTimersByTime(61_000)
      await sendErrorAudit(durable, ws, stallPayload, { eventId: "ev_stall_3" })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(4)
      expect(mockCreateMessage).toHaveBeenCalledTimes(2)
    })

    it("isolates DM and RATE_LIMIT_DO failures so audit persistence and bot_audit_event_ack still succeed without locking 6h cooldown", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-09-09T06:00:00.000Z"))
      const { durable, ws } = setup()
      mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "audit_err_fail", createdAt: "2026-09-09T06:00:00.000Z" })
      mockCreateMessage.mockRejectedValueOnce(new Error("D1 DM write failed"))

      await sendErrorAudit(durable, ws, { scope: "exit", code: "exit_1", message: "Process exited", model: null }, { eventId: "ev_err_fail" })

      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledOnce()
      expect(mockLogWarn).toHaveBeenCalledWith(
        "bot_error_dm_alert_failed",
        expect.objectContaining({ botId: "bot_1", ownerUserId: "owner_1", code: "exit_1" }),
      )
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_err_fail"))

      // Because createMessage failed, exit_1 must not be locked in 6h cooldown once the 60s RATE_LIMIT_DO window passes.
      vi.advanceTimersByTime(61_000)
      mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "audit_err_retry", createdAt: "2026-09-09T06:01:01.000Z" })
      await sendErrorAudit(durable, ws, { scope: "exit", code: "exit_1", message: "Process exited", model: null }, { eventId: "ev_err_retry" })
      expect(mockCreateMessage).toHaveBeenCalledTimes(2)

      // RATE_LIMIT_DO failure is also isolated from audit write and ack.
      mockRateLimitFetch.mockRejectedValueOnce(new Error("RATE_LIMIT_DO unavailable"))
      mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "audit_err_rl_fail", createdAt: "2026-09-09T06:01:02.000Z" })
      await sendErrorAudit(
        durable,
        ws,
        { scope: "exit", code: "exit_2", message: "Process exited", model: null },
        { eventId: "ev_err_rl_fail", agentId: "bot_2" },
      )
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_err_rl_fail"))
    })

    it("deduplicates concurrent identical-code frames via RATE_LIMIT_DO before awaiting D1", async () => {
      const { durable, ws } = setup()
      let auditSeq = 0
      mockInsertBotActivityEventAndPrune.mockImplementation(async () => ({
        id: `audit_race_${++auditSeq}`,
        createdAt: "2026-09-09T06:00:00.000Z",
      }))
      let releaseDm!: (value: { id: string }) => void
      mockCreateOrGetDM.mockImplementationOnce(() => new Promise((resolve) => { releaseDm = resolve }))

      const payload = { scope: "runtime", code: "concurrent_code", message: "boom", model: null }
      const first = sendErrorAudit(durable, ws, payload)
      const second = sendErrorAudit(durable, ws, payload)
      await flushAsyncWork()
      releaseDm({ id: "dm_alert_1" })
      await Promise.all([first, second])

      expect(mockCreateOrGetDM).toHaveBeenCalledTimes(1)
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
    })

    it("does not emit a DM card for non-error audit events", async () => {
      const { durable, ws } = setup()
      mockInsertBotActivityEventAndPrune.mockResolvedValue({ id: "audit_tool_1", createdAt: "2026-09-09T06:00:00.000Z" })

      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "Read" } })

      expect(mockCreateOrGetDM).not.toHaveBeenCalled()
      expect(mockCreateMessage).not.toHaveBeenCalled()
    })
  })

  describe("bot_memory_updated DM messages", () => {
    const binding = { ...OWNER_BINDING, name: "HelperBot", discriminator: "0042" }
    const setup = () => {
      mockGetBotBindingWithOwner.mockResolvedValue(binding)
      return createConnectedMachineDO({ userId: "owner_1" })
    }
    const sendMemoryAudit = (
      durable: Durable,
      ws: MockWebSocket,
      payload: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => sendAudit(durable, ws, { kind: "memory_updated", payload }, extra)

    it("single-writes a chat DM message with clientNonce + UNREAD_BUMP to owner only (0 audit dual-write) and sends ack", async () => {
      const { durable, env, ws } = setup()
      mockGetResourceProfiles.mockResolvedValue([{
        id: "bot_1",
        name: "HelperBot",
        discriminator: "0042",
        avatar: "https://cdn.example/bot.png",
        avatarVersion: 2,
      }])

      await sendMemoryAudit(
        durable,
        ws,
        {
          memoryChanged: true,
          addedLines: 2,
          removedLines: 1,
          sections: [{ section: "Red Lines", changes: [{ op: "added", text: "- Show screenshots first." }] }],
          experiences: [{ path: "experiences/ci.md", op: "modified" }],
        },
        { eventId: "ev_mem_1", occurredAt: "2026-12-19T08:30:00.000Z" },
      )

      expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
      expect(mockCreateOrGetDM).toHaveBeenCalledWith(expect.anything(), { userId1: "owner_1", userId2: "bot_1" })
      expect(mockCreateMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          authorId: "bot_1",
          authorKind: "bot",
          channelId: "dm_alert_1",
          content: "Updated memory (3 lines, 1 note)",
          clientNonce: "srv:bot-memory:ev_mem_1",
          skipAuthorWatermark: true,
        }),
      )
      expect(JSON.parse(mockCreateMessage.mock.calls[0]![1].embeds)).toEqual([{
        kind: "bot_memory_updated",
        version: 1,
        botId: "bot_1",
        eventId: "ev_mem_1",
        occurredAt: "2026-12-19T08:30:00.000Z",
        memoryChanged: true,
        addedLines: 2,
        removedLines: 1,
        sections: [{ section: "Red Lines", changes: [{ op: "added", text: "- Show screenshots first." }] }],
        experiences: [{ path: "experiences/ci.md", op: "modified" }],
      }])

      const targetedDoNames = (env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
      expect(targetedDoNames).toEqual(["user:owner_1", "user:owner_1"])
      const payloads = await readStubFetchBodies<{ type: string; message?: { type?: string } }>()
      expect(payloads.map((p) => p.type)).toEqual(["community:message.create", "community:unread.bump"])
      expect(payloads[0]?.message?.type).toBe("chat")
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_1"))
    })

    it("acks duplicate clientNonce replays without re-broadcasting and withholds ack on transient D1 write errors", async () => {
      const { durable, env, ws } = setup()
      mockCreateMessage.mockRejectedValueOnce(new Error("D1 write timeout"))
      await sendMemoryAudit(
        durable,
        ws,
        { memoryChanged: true, addedLines: 1, removedLines: 0, piiFiltered: true },
        { eventId: "ev_mem_fail" },
      )
      expect(ws.send).not.toHaveBeenCalledWith(auditAck("ev_mem_fail"))

      mockCreateMessage.mockRejectedValueOnce(new Error("UNIQUE constraint failed: community_message.author_id, community_message.client_nonce"))
      mockGetMessageByAuthorAndNonce.mockResolvedValueOnce({ id: "msg_existing", seq: 9 })
      await sendMemoryAudit(
        durable,
        ws,
        { memoryChanged: true, addedLines: 1, removedLines: 0, piiFiltered: true },
        { eventId: "ev_mem_dup" },
      )
      expect(mockGetMessageByAuthorAndNonce).toHaveBeenCalledWith(expect.anything(), "bot_1", "srv:bot-memory:ev_mem_dup")
      expect((env.WS_DO.idFromName as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled()
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_dup"))
    })

    it("accepts rolling older-daemon 500-char lines and stores them truncated to <= 300 chars in D1", async () => {
      const { durable, ws } = setup()
      const legacyLongLine = `- ${"z".repeat(498)}`
      expect(legacyLongLine.length).toBe(500)

      await sendMemoryAudit(
        durable,
        ws,
        {
          memoryChanged: true,
          addedLines: 1,
          removedLines: 0,
          sections: [{ section: "Rules", changes: [{ op: "added", text: legacyLongLine }] }],
        },
        { eventId: "ev_mem_legacy_500", occurredAt: "2026-12-19T08:30:00.000Z" },
      )

      expect(mockCreateMessage).toHaveBeenCalledOnce()
      const storedEmbeds = JSON.parse(mockCreateMessage.mock.calls[0]![1].embeds) as Array<{
        sections?: Array<{ changes: Array<{ text: string }> }>
      }>
      const storedText = storedEmbeds[0]?.sections?.[0]?.changes[0]?.text
      expect(storedText).toBe(`${legacyLongLine.slice(0, 299)}…`)
      expect(storedText?.length).toBe(300)
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_legacy_500"))
    })

    it("skips DM creation and broadcasts for older-daemon memoryChanged: false frames while still sending ack", async () => {
      const { durable, env, ws } = setup()

      await sendMemoryAudit(
        durable,
        ws,
        {
          memoryChanged: false,
          addedLines: 0,
          removedLines: 0,
          experiences: [{ path: "experiences/ci.md", op: "modified" }],
        },
        { eventId: "ev_mem_exp_only", occurredAt: "2026-12-20T02:00:00.000Z" },
      )

      expect(mockCreateOrGetDM).not.toHaveBeenCalled()
      expect(mockCreateMessage).not.toHaveBeenCalled()
      expect(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_exp_only"))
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

    const readBroadcasts = () => readStubFetchCalls("/community-broadcast")
    const readRuntimeMutations = () => readStubFetchCalls("/owned-bot-runtime")

    function setupCloneRouting(profile: { statusEmoji: string | null; statusText: string | null } | null = WORKING_PROFILE) {
      mockGetBotBinding.mockResolvedValue(ACTIVE_BOT_BINDING)
      if (profile !== null) mockGetProfile.mockResolvedValue(profile)
      return createConnectedMachineDO({}, { userId: "u_owner" })
    }

    it("routes sanitized owned-bot-runtime upsert exclusively to the bot owner without a second D1 binding read while keeping STATUS_UPDATE clone-free", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValue(ACTIVE_BOT_BINDING)
      mockGetFriendUserIds.mockResolvedValue(["u_other"])

      await sendActivity(durable, ws, {
        clones: [makeCloneEntry({
          purpose: "Audit avatar pulse",
          workingSince: "2026-12-13T10:01:00.000Z",
          backend: "claude",
          model: "gpt-5.4",
        })],
      })

      // Reuses the already-resolved binding + authenticated machine owner with zero second D1 lookup
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()

      const broadcasts = await readBroadcasts()
      const runtimeMutations = await readRuntimeMutations()
      const statusUpdates = broadcasts.filter((b) => b.body.type === "community:status.update")

      // Owner-only delivery with sanitized opaque id and zero raw handles
      expect(runtimeMutations).toHaveLength(1)
      expect(runtimeMutations[0]!.targetUserId).toBe("u_1")
      expect(runtimeMutations[0]!.body).toMatchObject({
        op: "upsert_bot",
        botId: "bot_1",
        machineId: "cm_1",
        online: true,
        state: "working",
      })
      const clones = runtimeMutations[0]!.body.clones as Array<Record<string, unknown>>
      expect(clones).toHaveLength(1)
      expect(clones[0]!.id).toMatch(/^c_[0-9a-f]{16}$/)
      expect(clones[0]!.handle).toBeUndefined()
      expect(JSON.stringify(runtimeMutations[0]!.body)).not.toContain("2147")
      expect(clones[0]).toMatchObject({
        purpose: "Audit avatar pulse",
        status: "working",
        createdAt: "2026-12-13T10:00:00.000Z",
        workingSince: "2026-12-13T10:01:00.000Z",
        backend: "claude",
        model: "gpt-5.4",
      })

      // Non-owner receives STATUS_UPDATE with ZERO clone fields
      const nonOwnerBroadcasts = broadcasts.filter((b) => b.targetUserId === "u_other")
      expect(nonOwnerBroadcasts.every((b) => b.body.type !== "community:bot.runtime_update")).toBe(true)
      expect(statusUpdates.length).toBeGreaterThan(0)
      for (const status of statusUpdates) {
        expect(status.body.clones).toBeUndefined()
        expect(JSON.stringify(status.body)).not.toContain("Audit avatar pulse")
      }
    })

    it("omits backend on legacy daemon clone snapshots and forwards updates when only clone.backend changes", async () => {
      const { durable, ws } = setupCloneRouting()
      const legacyClone = makeCloneEntry({
        handle: "Bot#1001#2147",
        purpose: "Legacy daemon clone",
        model: "claude-sonnet-4-5-20250929",
      })

      await sendActivity(durable, ws, { clones: [legacyClone] })
      const firstMutations = await readRuntimeMutations()
      expect(firstMutations).toHaveLength(1)
      const firstClone = (firstMutations[0]!.body.clones as Array<Record<string, unknown>>)[0]!
      expect(firstClone).not.toHaveProperty("backend")
      expect(firstClone.model).toBe("claude-sonnet-4-5-20250929")

      // Updating only clone.backend bypasses the telemetry dedup cache and forwards the new backend
      mockStubFetch.mockClear()
      await sendActivity(durable, ws, { clones: [{ ...legacyClone, backend: "claude" }] })
      const secondMutations = await readRuntimeMutations()
      expect(secondMutations).toHaveLength(1)
      expect((secondMutations[0]!.body.clones as Array<Record<string, unknown>>)[0]).toMatchObject({
        backend: "claude",
        model: "claude-sonnet-4-5-20250929",
      })
    })

    it("forwards runtime updates even when profile status stays unchanged (running -> running)", async () => {
      const { durable, ws } = setupCloneRouting()

      await sendActivity(durable, ws, {
        clones: [
          makeCloneEntry({ purpose: "Task 1" }),
          makeCloneEntry({ handle: "Evan You#6524#3082", purpose: "Task 2", status: "idle", createdAt: "2026-12-13T10:02:00.000Z" }),
        ],
      })

      const runtimeMutations = await readRuntimeMutations()
      expect(runtimeMutations).toHaveLength(1)
      expect((runtimeMutations[0]!.body.clones as unknown[]).length).toBe(2)
      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
    })

    it("omits clones on legacy daemon activity without clearing existing clones, and marks inactive bots offline with empty clones", async () => {
      const { durable, ws } = setupCloneRouting(null)

      // Legacy daemon frame omitting clones forwards state update with clones omitted
      await sendActivity(durable, ws)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      const legacyMutations = await readRuntimeMutations()
      expect(legacyMutations).toHaveLength(1)
      expect(legacyMutations[0]!.body).toEqual({
        op: "upsert_bot",
        botId: "bot_1",
        machineId: "cm_1",
        online: true,
        state: "working",
      })
      expect(legacyMutations[0]!.body).not.toHaveProperty("clones")

      // Deactivated bot with clones -> forced offline with clones: []
      mockStubFetch.mockClear()
      mockGetBotBinding.mockResolvedValue({ ...BOT_BINDING, isActive: false })
      await sendActivity(durable, ws, {
        agentId: "bot_2",
        clones: [makeCloneEntry({ handle: "Bot#0001#1111", purpose: "Inactive bot clone" })],
      })
      const inactiveMutations = await readRuntimeMutations()
      expect(inactiveMutations).toHaveLength(1)
      expect(inactiveMutations[0]!.targetUserId).toBe("u_1")
      expect(inactiveMutations[0]!.body).toEqual({
        op: "upsert_bot",
        botId: "bot_2",
        machineId: "cm_1",
        online: false,
        state: "offline",
        clones: [],
      })
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
    })

    it("dedupes unchanged runtime heartbeats while never swallowing cold-start idle or explicit clones: [] clears", async () => {
      const { durable, ws } = setupCloneRouting()

      // 1a. Initial running frame without clones -> forwards 1 upsert_bot (clones omitted)
      await sendActivity(durable, ws)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(await readRuntimeMutations()).toHaveLength(1)

      // 1b. Explicit clones: [] after clones-omitted frame -> MUST forward 1 clear RPC, then skip duplicate
      mockStubFetch.mockClear()
      await sendActivity(durable, ws, { clones: [] })
      const coldClears = await readRuntimeMutations()
      expect(coldClears).toHaveLength(1)
      expect(coldClears[0]!.body.clones).toEqual([])

      mockStubFetch.mockClear()
      await sendActivity(durable, ws, { clones: [] })
      expect(await readRuntimeMutations()).toHaveLength(0)

      // 2. First non-empty clones snapshot -> 0 additional D1 binding lookups (cached) + 1 upsert_bot
      mockStubFetch.mockClear()
      const clonesPayload = {
        clones: [makeCloneEntry({ purpose: "Perf hardening", workingSince: "2026-12-13T10:01:00.000Z" })],
      }
      await sendActivity(durable, ws, clonesPayload)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(await readRuntimeMutations()).toHaveLength(1)

      // 3. Identical heartbeat resend -> 0 additional User DO RPCs
      mockStubFetch.mockClear()
      await sendActivity(durable, ws, clonesPayload)
      expect(await readRuntimeMutations()).toHaveLength(0)

      // 4. Transition back to empty -> 1 clear RPC, subsequent empty skipped
      await sendActivity(durable, ws, { clones: [] })
      const clears = await readRuntimeMutations()
      expect(clears).toHaveLength(1)
      expect(clears[0]!.body.clones).toEqual([])

      mockStubFetch.mockClear()
      await sendActivity(durable, ws, { clones: [] })
      expect(await readRuntimeMutations()).toHaveLength(0)
    })

    it("does not poison botRuntimeFingerprints when notifyUserOwnedBotRuntime fails with 503 or throws, retrying on next identical frame", async () => {
      const { durable, ws } = setupCloneRouting()
      const clonePayload = {
        clones: [makeCloneEntry({
          handle: "Evan You#6524#4202",
          purpose: "Retry after failed delivery",
          createdAt: "2026-12-15T01:00:00.000Z",
          workingSince: "2026-12-15T01:01:00.000Z",
        })],
      }

      mockStubFetch.mockResolvedValueOnce(new CFResponse(JSON.stringify({ error: "unavailable" }), { status: 503 }))
      await sendActivity(durable, ws, clonePayload)
      expect(await readRuntimeMutations()).toHaveLength(1)

      mockStubFetch.mockClear()
      mockStubFetch.mockRejectedValueOnce(new Error("DO unreachable"))
      await sendActivity(durable, ws, clonePayload)
      expect(await readRuntimeMutations()).toHaveLength(1)

      mockStubFetch.mockClear()
      await sendActivity(durable, ws, clonePayload)
      expect(await readRuntimeMutations()).toHaveLength(1)

      mockStubFetch.mockClear()
      await sendActivity(durable, ws, clonePayload)
      expect(await readRuntimeMutations()).toHaveLength(0)
    })

    it("re-forwards identical working runtime after CLONE_FINGERPRINT_TTL_MS elapses without re-sending confirmed idle empty clears", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-15T02:00:00.000Z"))
      const { durable, ws } = setupCloneRouting()
      const clonePayload = {
        clones: [makeCloneEntry({
          handle: "Evan You#6524#4202",
          purpose: "Self-heal after TTL",
          createdAt: "2026-12-15T01:00:00.000Z",
        })],
      }

      await sendActivity(durable, ws, clonePayload)
      expect(await readRuntimeMutations()).toHaveLength(1)

      mockStubFetch.mockClear()
      vi.advanceTimersByTime(CLONE_FINGERPRINT_TTL_MS - 1_000)
      await sendActivity(durable, ws, clonePayload)
      expect(await readRuntimeMutations()).toHaveLength(0)

      vi.advanceTimersByTime(1_000)
      await sendActivity(durable, ws, clonePayload)
      expect(await readRuntimeMutations()).toHaveLength(1)

      mockStubFetch.mockClear()
      await sendActivity(durable, ws, { state: "idle", clones: [] })
      const clears = await readRuntimeMutations()
      expect(clears).toHaveLength(1)
      expect(clears[0]!.body).toMatchObject({ state: "idle", clones: [] })

      mockStubFetch.mockClear()
      vi.advanceTimersByTime(CLONE_FINGERPRINT_TTL_MS + 30_000)
      await sendActivity(durable, ws, { state: "idle", clones: [] })
      expect(await readRuntimeMutations()).toHaveLength(0)
    })

    it("forwards one-shot idle + clones: [] after 90s TTL expiry and after cold Machine DO wake without swallowing clears", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-12-15T03:00:00.000Z"))
      const { durable, ws } = setupCloneRouting(IDLE_PROFILE)

      // 1. Idle clone reported once, then > CLONE_FINGERPRINT_TTL_MS elapses
      await sendActivity(durable, ws, {
        state: "idle",
        clones: [makeCloneEntry({
          handle: "Evan You#6524#4202",
          purpose: "Idle clone deleted later",
          status: "idle",
          createdAt: "2026-12-15T02:45:00.000Z",
        })],
      })
      expect(await readRuntimeMutations()).toHaveLength(1)

      // 2. After 15 minutes, clone is deleted -> daemon sends one-shot clones: [] -> MUST be forwarded
      mockStubFetch.mockClear()
      vi.advanceTimersByTime(15 * 60_000)
      await sendActivity(durable, ws, { state: "idle", clones: [] })
      const expiredClears = await readRuntimeMutations()
      expect(expiredClears).toHaveLength(1)
      expect(expiredClears[0]!.body.clones).toEqual([])

      // Duplicate empty clear is suppressed after confirmed delivery
      mockStubFetch.mockClear()
      await sendActivity(durable, ws, { state: "idle", clones: [] })
      expect(await readRuntimeMutations()).toHaveLength(0)

      // 3. Cold Machine DO instance waking from hibernation with empty cache receives idle + clones: [] -> MUST be forwarded
      mockStubFetch.mockClear()
      const { durable: coldMachineDurable, ws: coldWs } = createConnectedMachineDO({}, { userId: "u_owner" })
      await sendActivity(coldMachineDurable, coldWs, { state: "idle", clones: [] })
      const coldWakeClears = await readRuntimeMutations()
      expect(coldWakeClears).toHaveLength(1)
      expect(coldWakeClears[0]!.body).toMatchObject({ state: "idle", clones: [] })
    })

    it("uses mainState for OwnedBotRuntimeEntry.state so clone-only work avoids double-counting main bot", async () => {
      const { durable, ws } = setupCloneRouting(null)
      const clone = makeCloneEntry({ purpose: "Clone job", status: "working" })

      await sendActivity(durable, ws, { state: "running", mainState: "idle", clones: [clone] })
      const first = (await readRuntimeMutations()).at(-1)?.body
      expect(first).toMatchObject({ op: "upsert_bot", state: "idle" })
      expect((first?.clones as Array<{ status: string }>)?.map((c) => c.status)).toEqual(["working"])
      expect((await readBroadcasts()).some((b) => b.body.type === "community:status.update")).toBe(true)

      // Main bot wakes while clone stays working -> updates runtime state to working without re-broadcasting profile pill
      mockStubFetch.mockClear()
      await sendActivity(durable, ws, { state: "running", mainState: "running", clones: [clone] })
      expect((await readRuntimeMutations()).at(-1)?.body).toMatchObject({ op: "upsert_bot", state: "working" })
      expect((await readBroadcasts()).some((b) => b.body.type === "community:status.update")).toBe(false)

      // Legacy daemon omitting mainState falls back to aggregate state
      mockStubFetch.mockClear()
      await sendActivity(durable, ws, { state: "idle", clones: [] })
      expect((await readRuntimeMutations()).at(-1)?.body).toMatchObject({ op: "upsert_bot", state: "idle", clones: [] })
    })
  })

  describe("Legacy workThreadUsage rolling-deploy compatibility", () => {
    it("ignores incoming workThreadUsage on agent_activity while still persisting bot daily usage", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
      mockGetProfile.mockResolvedValue(IDLE_PROFILE)
      const usageTimeZone = "Asia/Shanghai"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

      await sendActivity(durable, ws, {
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
      }, { allowInvalid: true })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      const combinedStmts = getD1BatchStatements()
      expect(combinedStmts.some((s) => s.sql.includes("INSERT INTO community_bot_daily_token_usage"))).toBe(true)
      expect(combinedStmts.some((s) => s.sql.includes("work_thread_daily_token_usage"))).toBe(false)
    })

    it("accepts standalone machine_telemetry frames carrying legacy workThreadUsage with zero D1 writes", async () => {
      const { durable, ws } = createConnectedMachineDO()
      const usageTimeZone = "UTC"
      const usageDay = dayKeyInTimeZone(new Date(), usageTimeZone)

      await sendWsJson(durable, ws, { type: "machine_telemetry", usageTimeZone, usageDay })
      await sendWsJson(durable, ws, {
        type: "machine_telemetry",
        usageTimeZone,
        usageDay,
        workThreadUsage: [{ day: usageDay, metrics: { input: 800, output: 200, cache: 50, activeMs: 12_000 } }],
      }, { allowInvalid: true })
      expect(mockD1Batch).not.toHaveBeenCalled()
    })

    it("uses clone channelId as BotCloneSummary.id, falls back to opaqueCloneId, and rejects non-string/overlong channelId", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true } as any)
      mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
      mockGetFriendUserIds.mockResolvedValue([])
      const sendAct = (state: string, clones: unknown[], options?: { allowInvalid?: boolean }) =>
        sendWsJson(durable, ws, { type: "agent_activity", agentId: "bot-1", state, clones }, options)
      const readLast = async () =>
        (await readStubFetchBodies<{ op?: string; clones?: Array<{ id: string; purpose: string }> }>("/owned-bot-runtime")).at(-1)

      const t0 = "2026-12-25T00:00:00.000Z"
      await sendAct("running", [
        { handle: "Bot#0001#1111", purpose: "DM thread", status: "working", createdAt: t0, channelId: "  ch_dm_42  " },
        { handle: "Bot#0001#2222", purpose: "Local only", status: "idle", createdAt: "2026-12-25T00:00:01.000Z" },
      ])
      const last = await readLast()
      expect(last?.op).toBe("upsert_bot")
      expect(last?.clones?.[0]).toMatchObject({ id: "ch_dm_42", purpose: "DM thread" })
      expect(last?.clones?.[1]?.id).toMatch(/^c_[0-9a-f]{16}$/)

      // P1-1: non-string, blank, or >128-char channelId is rejected cleanly without throwing
      for (const channelId of [123, { id: "x" }, "   ", "x".repeat(129)]) {
        mockStubFetch.mockClear()
        await sendAct("idle", [{
          handle: "Bot#0001#3333", purpose: "Bad cid", status: "idle", createdAt: "2026-12-25T00:00:02.000Z", channelId,
        }], { allowInvalid: true })
        expect((await readLast())?.clones).toBeUndefined()
      }
    })

    it("forwards valid contextUsage and null clears through telemetryCache while ignoring malformed values", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValue({ ...BOT_BINDING, runtime: "codex" })
      mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
      mockGetFriendUserIds.mockResolvedValue([])
      const sendAct = (extra: Record<string, unknown> = {}, options?: { allowInvalid?: boolean }) =>
        sendWsJson(durable, ws, { type: "agent_activity", agentId: "bot-ctx", state: "running", ...extra }, options)
      const readAll = () =>
        readStubFetchBodies<{ op?: string; botId?: string; contextUsage?: unknown }>("/owned-bot-runtime")

      await sendAct({ contextUsage: { used: 42_000, limit: 272_000 } })
      expect(await readAll()).toEqual([expect.objectContaining({
        op: "upsert_bot",
        botId: "bot-ctx",
        contextUsage: { used: 42_000, limit: 272_000 },
      })])

      // Identical heartbeat is deduped
      mockStubFetch.mockClear()
      await sendAct({ contextUsage: { used: 42_000, limit: 272_000 } })
      expect(await readAll()).toEqual([])

      // Changed contextUsage passes cache
      mockStubFetch.mockClear()
      await sendAct({ contextUsage: { used: 84_000, limit: 272_000 } })
      expect(await readAll()).toEqual([expect.objectContaining({
        op: "upsert_bot",
        contextUsage: { used: 84_000, limit: 272_000 },
      })])

      // Explicit null clear passes cache, then duplicate null is deduped
      mockStubFetch.mockClear()
      await sendAct({ contextUsage: null })
      expect(await readAll()).toEqual([expect.objectContaining({ op: "upsert_bot", contextUsage: null })])
      mockStubFetch.mockClear()
      await sendAct({ contextUsage: null })
      expect(await readAll()).toEqual([])

      // Malformed contextUsage is ignored without breaking agent_activity
      mockStubFetch.mockClear()
      await sendAct({ state: "idle", contextUsage: { used: -5 } }, { allowInvalid: true })
      const malformed = await readAll()
      expect(malformed).toHaveLength(1)
      expect(malformed[0]).not.toHaveProperty("contextUsage")
    })
  })
})
