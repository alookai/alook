import { AgentActivityMessageSchema, BUSINESS_SCHEMA_VERSION, calendarDayKeyDaysAgo, dayKeyInTimeZone } from "@alook/shared"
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
  mockGetNotifyBotMemoryUpdates,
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
const HELPER_BOT_BINDING = { ...OWNER_BINDING, name: "HelperBot", discriminator: "0042" }
const HELPER_BOT_RESOURCE_PROFILE = {
  id: "bot_1",
  name: "HelperBot",
  discriminator: "0042",
  avatar: "https://cdn.example/bot.png",
  avatarVersion: 2,
}
const IDLE_PROFILE = { statusEmoji: "💤", statusText: "Idle" }
const WORKING_PROFILE = { statusEmoji: "⚡", statusText: "Working on it" }
const THINKING_PROFILE = { statusEmoji: "⚡", statusText: "Thinking" }
const TOOL_READ_EVENT = { kind: "tool_call", payload: { name: "Read" } }
const USAGE_INSERT_SQL = "INSERT INTO community_bot_daily_token_usage"
const USAGE_DELETE_SQL = "DELETE FROM community_bot_daily_token_usage"
const IDLE_EMPTY_CLONES = { state: "idle", clones: [] }
const CLONES_EMPTY = { clones: [] }

type Durable = ReturnType<typeof createConnectedMachineDO>["durable"]

function freezeTime(iso: string) {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(iso))
}

function makeUsageCalendar(usageTimeZone = "Asia/Shanghai") {
  return { usageTimeZone, usageDay: dayKeyInTimeZone(new Date(), usageTimeZone) }
}

function makeDailyUsage(
  day: string,
  metrics: Record<string, unknown> = { input: 3, output: 1, cache: 2 },
  overrides: Record<string, unknown> = {},
) {
  return { botId: "bot_1", day, metrics, ...overrides }
}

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

function hasBatchSql(fragment: string, callIndex = 0) {
  return getD1BatchStatements(callIndex).some((s) => s.sql.includes(fragment))
}

function findBatchSql(fragment: string, callIndex = 0) {
  return getD1BatchStatements(callIndex).find((s) => s.sql.includes(fragment))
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

async function expectStatusBroadcast(
  botId: string,
  profile: { statusEmoji: string | null; statusText: string | null },
) {
  const [body] = await readStubFetchBodies("/community-broadcast")
  expect(body).toEqual({
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    type: "community:status.update",
    userId: botId,
    isBot: true,
    ...profile,
  })
}

async function expectNoActivityWriteOrBroadcast() {
  expect(mockD1Batch).not.toHaveBeenCalled()
  expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
}

function setupActivity(opts: {
  binding?: Record<string, unknown> | null
  profile?: { statusEmoji: string | null; statusText: string | null } | null
  friends?: string[]
  socketOverrides?: Record<string, unknown>
} = {}) {
  const ctx = createConnectedMachineDO({}, opts.socketOverrides)
  if ("binding" in opts) mockGetBotBinding.mockResolvedValue(opts.binding as any)
  else mockGetBotBinding.mockResolvedValue(BOT_BINDING)
  if ("profile" in opts) mockGetProfile.mockResolvedValue(opts.profile!)
  if (opts.friends) mockGetFriendUserIds.mockResolvedValue(opts.friends)
  return ctx
}

function setupAudit(opts: {
  binding?: Record<string, unknown> | null
  inserted?: { id: string; createdAt: string } | null
  userId?: string
} = {}) {
  if ("binding" in opts) mockGetBotBindingWithOwner.mockResolvedValue(opts.binding as any)
  else mockGetBotBindingWithOwner.mockResolvedValue(OWNER_BINDING)
  if ("inserted" in opts) mockInsertBotActivityEventAndPrune.mockResolvedValue(opts.inserted!)
  return createConnectedMachineDO(opts.userId ? { userId: opts.userId } : {})
}

function mockSequentialAuditInserts(prefix = "audit", fixedCreatedAt?: string) {
  let seq = 0
  mockInsertBotActivityEventAndPrune.mockImplementation(async () => ({
    id: `${prefix}_${++seq}`,
    createdAt: fixedCreatedAt ?? new Date().toISOString(),
  }))
}

function makeModelObservation(overrides: Record<string, unknown> = {}) {
  return {
    agentId: "bot_1",
    backendId: "codex-cli",
    runtimeConfigRevision: 1,
    sessionInstanceId: "sess_1",
    model: "gpt-5.4",
    source: "response" as const,
    ...overrides,
  }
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

async function sendAndReadRuntimeCalls(
  durable: Durable,
  ws: MockWebSocket,
  overrides: Record<string, unknown> = {},
  opts?: { clear?: boolean; allowInvalid?: boolean },
) {
  if (opts?.clear !== false) mockStubFetch.mockClear()
  await sendActivity(durable, ws, overrides, opts?.allowInvalid ? { allowInvalid: true } : undefined)
  return readStubFetchCalls("/owned-bot-runtime")
}

function sendAudit(
  durable: Durable,
  ws: MockWebSocket,
  event: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return sendWsJson(durable, ws, { type: "bot_audit_event", agentId: "bot_1", event, ...extra })
}

function sendIdleResetAudit(durable: Durable, ws: MockWebSocket, extra: Record<string, unknown> = {}) {
  return sendAudit(durable, ws, { kind: "session_reset", payload: { trigger: "idle_timeout" } }, extra)
}

function sendIdleUsage(
  durable: Durable,
  ws: MockWebSocket,
  opts: {
    usageTimeZone?: string
    usageDay?: string
    dailyUsage?: unknown[] | ((day: string) => unknown[])
    extra?: Record<string, unknown>
    allowInvalid?: boolean
  } = {},
) {
  const usageTimeZone = opts.usageTimeZone ?? "Asia/Shanghai"
  const usageDay = opts.usageDay ?? dayKeyInTimeZone(new Date(), usageTimeZone)
  const dailyUsage = typeof opts.dailyUsage === "function" ? opts.dailyUsage(usageDay) : opts.dailyUsage
  return sendActivity(
    durable,
    ws,
    {
      state: "idle",
      usageTimeZone,
      usageDay,
      ...(dailyUsage !== undefined ? { dailyUsage } : {}),
      ...opts.extra,
    },
    opts.allowInvalid ? { allowInvalid: true } : undefined,
  )
}

function expectAuditInsert(fields: Record<string, unknown>) {
  expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ botId: "bot_1", ...fields }),
    [],
  )
}

function expectNoWriteOrStubFetch() {
  expect(mockD1Batch).not.toHaveBeenCalled()
  expect(mockStubFetch).not.toHaveBeenCalled()
}

async function expectRuntimeCount(
  durable: Durable,
  ws: MockWebSocket,
  overrides: Record<string, unknown>,
  count: number,
  opts?: { clear?: boolean; allowInvalid?: boolean },
) {
  const calls = await sendAndReadRuntimeCalls(durable, ws, overrides, opts)
  expect(calls).toHaveLength(count)
  return calls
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

function setupCodexQuotaTest() {
  freezeTime("2026-12-07T04:00:00.000Z")
  const ctx = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: THINKING_PROFILE })
  stubCodexMachineTransition()
  return ctx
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

async function expectOneShotCloneClear(durable: Durable, ws: MockWebSocket, payload: Record<string, unknown>) {
  const clears = await expectRuntimeCount(durable, ws, payload, 1)
  expect(clears[0]!.body.clones).toEqual([])
  await expectRuntimeCount(durable, ws, payload, 0)
  return clears[0]!
}

describe("WebSocketDurableObject", () => {
  beforeEach(() => {
    resetHarness()
    mockGetBotBinding.mockReset().mockResolvedValue(null)
    mockGetBotBindingWithOwner.mockReset().mockResolvedValue(null)
    mockUpdateProfile.mockReset().mockResolvedValue({})
    mockGetProfile.mockReset().mockResolvedValue(null)
    mockInsertBotAuditNap.mockReset().mockResolvedValue(null)
    mockInsertBotActivityEventAndPrune.mockReset().mockResolvedValue(null)
    mockTouchBotRefreshContext.mockReset().mockResolvedValue(undefined)
    mockTouchBotRefreshContextForAuditEventStatement.mockReset().mockReturnValue({ __stmt: "touch-awake" })
    mockStubFetch.mockClear()
  })
  afterEach(() => cleanupHarness())

  describe("community-machine — agent_activity frame", () => {
    it("writes the translated statusEmoji/statusText via updateProfile and fans out community:status.update when the frame's machine owns the bot", async () => {
      const { durable, ws } = setupActivity({ friends: ["viewer-1"] })

      await sendActivity(durable, ws)

      expectProfileUpsert("bot_1", WORKING_PROFILE)
      await expectStatusBroadcast("bot_1", WORKING_PROFILE)
    })

    it("drops a frame naming a bot bound to a different machine — no DB write, no fan-out", async () => {
      const { durable, ws } = setupActivity({ binding: { machineId: "cm_OTHER", runtime: "codex-cli" } })
      await sendActivity(durable, ws)
      expectNoWriteOrStubFetch()
    })

    it("drops a frame for an unbound (unknown) bot — no DB write, no fan-out", async () => {
      const { durable, ws } = setupActivity({ binding: null })
      await sendActivity(durable, ws, { agentId: "ghost_bot", state: "idle" })
      expectNoWriteOrStubFetch()
    })

    it("regression #3 — an owner-set custom status is NOT overwritten by a running frame (write-path guard); no DB write, no fan-out", async () => {
      const { durable, ws } = setupActivity({ profile: { statusEmoji: "🎨", statusText: "Painting" } })
      await sendActivity(durable, ws)
      await expectNoActivityWriteOrBroadcast()
    })

    it("regression #3b — a BRAND-NEW bot (profile row exists but status unset: emoji=null, text=\"\") still gets its status written", async () => {
      const { durable, ws } = setupActivity({
        friends: ["viewer-1"],
        profile: { statusEmoji: null, statusText: "" },
      })
      await sendActivity(durable, ws)
      expectProfileUpsert("bot_1", WORKING_PROFILE)
    })

    it("regression #4 — a known idle preset still flips to running (guard didn't over-reach)", async () => {
      const { durable, ws } = setupActivity({ friends: ["viewer-1"], profile: IDLE_PROFILE })
      await sendActivity(durable, ws)
      expectProfileUpsert("bot_1", WORKING_PROFILE)
    })

    it("regression #4 — a known running preset still flips back to idle (guard didn't over-reach)", async () => {
      const { durable, ws } = setupActivity({ friends: ["viewer-1"], profile: WORKING_PROFILE })
      await sendActivity(durable, ws, { state: "idle" })
      expectProfileUpsert("bot_1", IDLE_PROFILE)
    })

    it("drops the frame with phase='binding_check' when getBotBinding throws — socket stays open, no write", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockRejectedValue(new Error("D1 down"))

      await sendActivity(durable, ws)

      expectNoWriteOrStubFetch()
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
      await expectStatusBroadcast("bot_1", WORKING_PROFILE)
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockLogWarn).not.toHaveBeenCalledWith("ws_frame_dropped", expect.anything())
    })

    it("persists an idle bot's usage and matching backend quota in one D1 batch", async () => {
      const { durable, ws } = setupActivity()

      await sendIdleUsage(durable, ws, {
        dailyUsage: (day) => [makeDailyUsage(day, { input: 12, output: 7, cache: null })],
        extra: { quota: makeCodexQuota(25, 300) },
      })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      const statements = getD1BatchStatements()
      expect(statements.map((s) => s.sql)).toEqual([
        expect.stringContaining("community_user_profile"),
        expect.stringContaining("time_zone"),
        expect.stringContaining("community_bot_daily_token_usage"),
        expect.stringContaining(USAGE_DELETE_SQL),
        expect.stringContaining("community_machine_backend_quota"),
      ])
      expect(statements[1]!.values).toMatchObject({ 0: "Asia/Shanghai", 1: "cm_1", 2: "u_1" })
      expect(statements[2]!.values).toMatchObject({ 0: "bot_1", 2: 12, 3: 7, 4: null, 5: null })
    })

    it("persists backend and model token usage breakdowns when reported by the daemon", async () => {
      const { durable, ws } = setupActivity({
        binding: { machineId: "cm_1", runtime: "claude", isActive: true },
        profile: IDLE_PROFILE,
      })
      const { usageDay } = makeUsageCalendar()
      const breakdowns = [
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 10, output: 5, cache: 2, activeMs: 45_000 } },
        { backendId: "codex-cli", model: null, metrics: { input: 2, output: 2, cache: null, activeMs: 15_000 } },
      ]

      await sendIdleUsage(durable, ws, {
        usageDay,
        dailyUsage: [makeDailyUsage(usageDay, { input: 12, output: 7, cache: null, activeMs: 60_000 }, { breakdowns })],
      })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      expect(findBatchSql(USAGE_INSERT_SQL)?.values).toMatchObject({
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

      await sendIdleUsage(durable, ws, {
        dailyUsage: (day) => Array.from({ length: 30 }, (_, offset) =>
          makeDailyUsage(calendarDayKeyDaysAgo(day, offset), { input: offset, output: 1, cache: 2 }),
        ),
      })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      expect(getD1BatchStatements().filter((s) => s.sql.includes(USAGE_INSERT_SQL))).toHaveLength(30)
    })

    it("advances the computer-local usage day without creating an empty usage row", async () => {
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })

      await sendIdleUsage(durable, ws)

      expect(mockD1Batch).toHaveBeenCalledOnce()
      expect(getD1BatchStatements().map((s) => s.sql)).toEqual([
        expect.stringContaining("time_zone"),
        expect.stringContaining(USAGE_DELETE_SQL),
      ])
      expect(hasBatchSql(USAGE_INSERT_SQL)).toBe(false)
    })

    it.each(["Pacific/Kiritimati", "Etc/GMT+12"])(
      "accepts the legal calendar envelope for edge timezone %s",
      async (usageTimeZone) => {
        const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })

        await sendIdleUsage(durable, ws, { usageTimeZone, dailyUsage: (day) => [makeDailyUsage(day)] })

        expect(mockD1Batch).toHaveBeenCalledOnce()
        expect(getD1BatchStatements()[0]!.values).toMatchObject({ 0: usageTimeZone, 1: "cm_1", 2: "u_1" })
        expect(hasBatchSql(USAGE_INSERT_SQL)).toBe(true)
      },
    )

    it("retains the exact UTC+14 to UTC-12 recovery boundary in D1", async () => {
      freezeTime("2026-08-29T10:30:00Z")
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })

      await sendIdleUsage(durable, ws, {
        usageTimeZone: "Pacific/Kiritimati",
        usageDay: "2026-08-30",
        dailyUsage: [],
      })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      expect(findBatchSql(USAGE_DELETE_SQL)?.values).toMatchObject({
        0: "bot_1",
        1: "2026-07-30",
        2: "bot_1",
        3: "cm_1",
      })
    })

    it.each([
      ["Pacific/Kiritimati", "2026-08-31"],
      ["Etc/GMT+12", "2026-08-28"],
    ])("rejects impossible server-envelope day %s / %s", async (usageTimeZone, usageDay) => {
      freezeTime("2026-08-29T12:00:00Z")
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })

      await sendIdleUsage(durable, ws, { usageTimeZone, usageDay, dailyUsage: [makeDailyUsage(usageDay)] })

      expect(mockD1Batch).not.toHaveBeenCalled()
    })

    it.each([
      ["duplicate days", (day: string) => [
        makeDailyUsage(day),
        makeDailyUsage(day, { input: 4, output: 1, cache: 2 }),
      ]],
      ["an out-of-window day", (day: string) => [makeDailyUsage(calendarDayKeyDaysAgo(day, 30))]],
      ["a different bot id", (day: string) => [makeDailyUsage(day, undefined, { botId: "another_bot" })]],
      ["an invalid metric", (day: string) => [makeDailyUsage(day, { input: -1, output: 1, cache: 2 })]],
    ])("rejects %s without discarding valid calendar metadata", async (_label, snapshots) => {
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })

      await sendIdleUsage(durable, ws, { dailyUsage: snapshots, allowInvalid: true })

      expect(mockD1Batch).toHaveBeenCalledOnce()
      expect(hasBatchSql("time_zone")).toBe(true)
      expect(hasBatchSql(USAGE_INSERT_SQL)).toBe(false)
    })

    it("accepts usage calendar metadata and >25h activeMs on a running frame and skips redundant D1 writes on identical re-sends", async () => {
      const { durable, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: WORKING_PROFILE })
      const { usageTimeZone, usageDay } = makeUsageCalendar()
      const thirtySixHoursMs = 36 * 60 * 60 * 1000
      const frame = {
        usageTimeZone,
        usageDay,
        dailyUsage: [makeDailyUsage(usageDay, { input: 3, output: 1, cache: 2, activeMs: thirtySixHoursMs })],
      }

      await sendActivity(durable, ws, frame)

      expect(mockD1Batch).toHaveBeenCalledOnce()
      expect(findBatchSql(USAGE_INSERT_SQL)?.values).toMatchObject({
        0: "bot_1",
        1: usageDay,
        2: 3,
        3: 1,
        4: 2,
        5: thirtySixHoursMs,
      })
      expect(hasBatchSql("community_user_profile")).toBe(false)

      mockD1Batch.mockClear()
      await sendActivity(durable, ws, frame)
      expect(mockD1Batch).not.toHaveBeenCalled()
    })

    it("rejects mismatched computer-timezone metadata without treating its snapshots as legacy UTC", async () => {
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })
      const today = new Date().toISOString().slice(0, 10)

      await sendIdleUsage(durable, ws, {
        usageTimeZone: "not/a-time-zone",
        usageDay: today,
        dailyUsage: [makeDailyUsage(today)],
      })

      expect(mockD1Batch).not.toHaveBeenCalled()
    })

    it("persists each valid telemetry section when the sibling section is malformed", async () => {
      const { durable, ws } = setupActivity({ profile: IDLE_PROFILE })
      const day = new Date().toISOString().slice(0, 10)

      await sendActivity(durable, ws, {
        state: "idle",
        dailyUsage: [makeDailyUsage(day, { input: 3, output: null, cache: null })],
        quota: { agentBackendId: "codex-cli", observation: { status: "error" } },
      }, { allowInvalid: true })
      expect(hasBatchSql("community_bot_daily_token_usage")).toBe(true)
      expect(hasBatchSql("community_machine_backend_quota")).toBe(false)

      mockD1Batch.mockClear()
      await sendActivity(durable, ws, {
        state: "idle",
        dailyUsage: [{ botId: "another_bot", day, metrics: {} }],
        quota: {
          agentBackendId: "codex-cli",
          observation: { status: "error", sourceEpoch: "B".repeat(22), code: "network", retryable: true },
        },
      }, { allowInvalid: true })
      expect(hasBatchSql("community_bot_daily_token_usage")).toBe(false)
      expect(hasBatchSql("community_machine_backend_quota")).toBe(true)
    })

    it("coalesces identical multi-bot quota writes within TTL, bypasses on change or expiry, and never caches failed batches", async () => {
      const { durable, ws } = setupCodexQuotaTest()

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
      const { durable, ws } = setupCodexQuotaTest()

      const quotaSnapshot = makeCodexQuota(40, 300, "Plus")
      const ready = makeCodexReady([quotaSnapshot])

      await sendWsJson(durable, ws, ready)
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(15_000)
      await sendActivity(durable, ws, { quota: quotaSnapshot })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      // A second ready frame always persists immediately on reconnect.
      await sendWsJson(durable, ws, ready)
      expect(mockD1Batch).toHaveBeenCalledTimes(2)
    })

    it("notifies only the owner with community:machine.quota_updated when quota changes in activity or ready frames", async () => {
      const { durable, env, ws } = setupCodexQuotaTest()
      mockStubFetch.mockClear()

      const initialQuota = makeCodexQuota(96, 300, "Plus")
      const ready = makeCodexReady([initialQuota])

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

      vi.advanceTimersByTime(15_000)
      await sendActivity(durable, ws, { quota: initialQuota })
      await sendWsJson(durable, ws, ready)
      expect(await readQuotaBroadcasts()).toHaveLength(1)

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
        modelObservation: makeModelObservation({
          runtimeConfigRevision: 2,
          sessionInstanceId: "private",
          model,
          observedAt: new Date(1_700_000_000_000 + seconds * 1000).toISOString(),
        }),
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
        modelObservation: makeModelObservation({ model, observedAt }),
      })
      const nowIso = new Date().toISOString()
      const olderIso = new Date(Date.now() - 10_000).toISOString()
      const newerIso = new Date(Date.now() + 1_000).toISOString()

      mockRecordBotModelObservation.mockRejectedValueOnce(new Error("transient D1 error"))
      await sendObservation(nowIso)
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(1)

      await sendObservation(nowIso)
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(2)

      await sendObservation(nowIso)
      await sendObservation(olderIso)
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(2)

      await sendObservation(newerIso, "gpt-5.4-pro")
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(3)

      await durable.fetch(new Request("https://do/push", {
        method: "POST",
        body: JSON.stringify({ type: "bot:updated", agentId: "bot_1" }),
      }))
      await sendObservation(newerIso, "gpt-5.4-pro")
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(4)
    })

    it("coalesces unchanged usage, usage prune, and time_zone writes and caches bot_binding/profile for 30s", async () => {
      freezeTime("2026-12-07T04:00:00.000Z")
      const { durable, ws } = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, machineTimeZone: "UTC" },
        profile: { statusEmoji: null, statusText: null },
      })

      const sendIdle = (inputTokens: number, timeZone = "Asia/Shanghai") => sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone: timeZone,
        usageDay: "2026-12-07",
        dailyUsage: [makeDailyUsage("2026-12-07", { input: inputTokens, output: 5, cache: 0 })],
      })

      await sendIdle(100)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetProfile).toHaveBeenCalledTimes(1)
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      expect(hasBatchSql("time_zone")).toBe(true)
      expect(hasBatchSql("community_bot_daily_token_usage")).toBe(true)
      expect(hasBatchSql(USAGE_DELETE_SQL)).toBe(true)

      vi.advanceTimersByTime(10_000)
      await sendIdle(100)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetProfile).toHaveBeenCalledTimes(1)
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(5_000)
      await sendIdle(150)
      expect(mockD1Batch).toHaveBeenCalledTimes(2)
      expect(getD1BatchStatements(1).map((s) => s.sql)).toEqual([expect.stringContaining(USAGE_INSERT_SQL)])

      vi.advanceTimersByTime(31_000)
      await sendIdle(150)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(2)
      expect(mockGetProfile).toHaveBeenCalledTimes(2)
    })

    it("persists and caches dailyTurnEnds, folds into usage upsert, and isolates malformed dailyTurnEnds without dropping dailyUsage", async () => {
      freezeTime("2026-12-07T04:00:00.000Z")
      const { durable, ws } = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, machineTimeZone: "Asia/Shanghai" },
        profile: { statusEmoji: null, statusText: null },
      })

      // 1. Overlapping day: folded into the single USAGE_UPSERT_SQL statement (no extra SQL).
      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone: "Asia/Shanghai",
        usageDay: "2026-12-07",
        dailyUsage: [makeDailyUsage("2026-12-07", { input: null, output: null, cache: null, activeMs: 45_000 })],
        dailyTurnEnds: [{ botId: "bot_1", day: "2026-12-07", reasons: { completed_no_usage: 1 } }],
      })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      const firstBatch = getD1BatchStatements(0)
      expect(firstBatch.filter((s) => s.sql.includes(USAGE_INSERT_SQL))).toHaveLength(1)
      expect(firstBatch.some((s) => s.values.includes(JSON.stringify({ completed_no_usage: 1 })))).toBe(true)

      // 2. Identical replay is deduplicated in MachineTelemetryCache (0 new D1 batches).
      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone: "Asia/Shanghai",
        usageDay: "2026-12-07",
        dailyUsage: [makeDailyUsage("2026-12-07", { input: null, output: null, cache: null, activeMs: 45_000 })],
        dailyTurnEnds: [{ botId: "bot_1", day: "2026-12-07", reasons: { completed_no_usage: 1 } }],
      })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      // 3. Only dailyTurnEnds changes (usage unchanged) -> runs standalone TURN_END_REASONS_UPSERT_SQL.
      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone: "Asia/Shanghai",
        usageDay: "2026-12-07",
        dailyUsage: [makeDailyUsage("2026-12-07", { input: null, output: null, cache: null, activeMs: 45_000 })],
        dailyTurnEnds: [{ botId: "bot_1", day: "2026-12-07", reasons: { completed_no_usage: 1, day_split: 1 } }],
      })
      expect(mockD1Batch).toHaveBeenCalledTimes(2)
      const secondBatch = getD1BatchStatements(1)
      expect(secondBatch).toHaveLength(1)
      expect(secondBatch[0]!.sql).toContain(USAGE_INSERT_SQL)
      expect(secondBatch[0]!.values).toContain(JSON.stringify({ completed_no_usage: 1, day_split: 1 }))

      // 4. Malformed dailyTurnEnds (PII/unknown reason) is ignored WITHOUT dropping dailyUsage!
      await sendWsJson(durable, ws, {
        type: "agent_activity",
        agentId: "bot_1",
        state: "idle",
        usageTimeZone: "Asia/Shanghai",
        usageDay: "2026-12-07",
        dailyUsage: [makeDailyUsage("2026-12-07", { input: 200, output: 50, cache: 0, activeMs: 60_000 })],
        dailyTurnEnds: [{ botId: "bot_1", day: "2026-12-07", reasons: { leaked_secret_reason: 1 } }],
      }, { allowInvalid: true })
      expect(mockD1Batch).toHaveBeenCalledTimes(3)
      const thirdBatch = getD1BatchStatements(2)
      expect(thirdBatch).toHaveLength(1)
      expect(thirdBatch[0]!.values).toContain(200)
      expect(thirdBatch[0]!.values).not.toContain(JSON.stringify({ leaked_secret_reason: 1 }))

      // 5. Simulated N-1 WS-DO (AgentActivityBaseSchema.loose() without dailyTurnEnds) still parses N+1 frame cleanly.
      const nMinusOneBase = AgentActivityMessageSchema.omit({
        usageTimeZone: true,
        usageDay: true,
        dailyUsage: true,
        dailyTurnEnds: true,
        quota: true,
        modelObservation: true,
        clones: true,
        contextUsage: true,
      }).loose()
      const nPlusOneWireFrame = {
        type: "agent_activity",
        agentId: "bot_1",
        state: "idle",
        usageTimeZone: "Asia/Shanghai",
        usageDay: "2026-12-07",
        dailyUsage: [makeDailyUsage("2026-12-07", { input: 200, output: 50, cache: 0 })],
        dailyTurnEnds: [{ botId: "bot_1", day: "2026-12-07", reasons: { completed: 2 } }],
      }
      expect(nMinusOneBase.safeParse(nPlusOneWireFrame).success).toBe(true)
    })
  })

  describe("community-machine — bot_audit_event frame", () => {
    it("persists completed text and notifies only the bound bot owner", async () => {
      const { durable, env, ws } = setupAudit({
        binding: { ...OWNER_BINDING, runtime: "agy" },
        inserted: { id: "bae_text", createdAt: "2026-10-14T05:00:00.000Z" },
      })

      const payload = { text: "😀".repeat(256), truncated: true, chars: 300 }
      await sendAudit(durable, ws, { kind: "text", payload }, { sessionId: "native", launchId: "launch" })

      expectAuditInsert({ sessionId: "native", launchId: "launch", kind: "text", payload: JSON.stringify(payload) })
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
      const { durable, ws } = setupAudit({ inserted: { id: "bae_stop", createdAt: "2026-09-01T15:00:00.000Z" } })

      await sendAudit(
        durable,
        ws,
        { kind: "turn_interrupt", payload: { status: "accepted" } },
        { sessionId: "s_1", launchId: "l_1" },
      )

      expectAuditInsert({ kind: "turn_interrupt", payload: JSON.stringify({ status: "accepted" }) })
    })

    it("preserves the durable completion time when a reset is replayed two hours late", async () => {
      const { durable, ws } = setupAudit()
      mockInsertBotActivityEventAndPrune.mockImplementation(async (_db, data) => ({
        id: data.id,
        createdAt: data.createdAt,
      }))
      const occurredAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()

      await sendIdleResetAudit(durable, ws, {
        eventId: "bae_idle_reset",
        occurredAt,
        sessionId: null,
        launchId: null,
      })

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

      await sendIdleResetAudit(durable, ws, {
        eventId: "bae_future_reset",
        occurredAt: new Date(Date.now() + 6 * 60 * 1000).toISOString(),
      })

      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
    })

    it("inserts + prunes atomically and notifies the OWNER only when the machine owns the bot", async () => {
      const { durable, ws } = setupAudit({ inserted: { id: "bae_abc", createdAt: "2025-01-01T00:00:00.000Z" } })
      expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()

      await sendAudit(durable, ws, TOOL_READ_EVENT, { sessionId: "s_1", launchId: "l_1" })

      expectAuditInsert({
        sessionId: "s_1",
        launchId: "l_1",
        kind: "tool_call",
        payload: JSON.stringify({ name: "Read" }),
      })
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
      const { durable, ws } = setupAudit({ binding: { ...OWNER_BINDING, machineId: "cm_OTHER" } })

      await sendAudit(durable, ws, { kind: "cli_invocation", payload: { subcommand: "send" } })

      expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
      expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("drops a frame for a soft-deleted/unknown bot — no insert, no fan-out", async () => {
      const { durable, ws } = setupAudit({ binding: null })

      await sendAudit(
        durable,
        ws,
        { kind: "thinking", payload: { text: "hmm", truncated: false, chars: 3 } },
        { agentId: "ghost_bot" },
      )

      expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("does not fan out when the INSERT returns null (empty batch result)", async () => {
      const { durable, ws } = setupAudit({ inserted: null })
      await sendAudit(durable, ws, TOOL_READ_EVENT)
      expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("acks an idempotent idle-reset retry without a second Awake write or broadcast", async () => {
      const { durable, ws } = setupAudit({ inserted: null })

      await sendIdleResetAudit(durable, ws, { eventId: "bae_idle_reset", occurredAt: new Date().toISOString() })

      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledOnce()
      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(ws.send).toHaveBeenCalledExactlyOnceWith(auditAck("bae_idle_reset"))
    })

    it("keeps a failed atomic idle-reset batch unacked with no fan-out", async () => {
      const { durable, ws } = setupAudit()
      mockInsertBotActivityEventAndPrune.mockRejectedValue(new Error("D1 insert failed"))

      await sendIdleResetAudit(durable, ws, { eventId: "bae_idle_reset", occurredAt: new Date().toISOString() })

      expect(mockStubFetch).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()
      expect(ws.close).not.toHaveBeenCalled()
    })
  })

  describe("C2c characterization — machine telemetry", () => {
    it("does not rewrite or fan out an unchanged running activity preset", async () => {
      const { durable, ws } = setupActivity({ binding: OWNER_BINDING, profile: WORKING_PROFILE })
      await sendActivity(durable, ws)
      await expectNoActivityWriteOrBroadcast()
    })

    it("does not project an activity status from an inactive bot", async () => {
      const { durable, ws } = setupActivity({ binding: { ...OWNER_BINDING, isActive: false } })
      await sendActivity(durable, ws)
      await expectNoActivityWriteOrBroadcast()
    })

    it("classifies activity write failures as plain write drops", async () => {
      const { durable, ws } = setupActivity({ binding: OWNER_BINDING })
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

      await sendAudit(durable, ws, TOOL_READ_EVENT)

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
      const { durable, ws } = setupAudit({
        binding: { ...OWNER_BINDING, isActive: false },
        inserted: { id: "audit_1", createdAt: "2026-09-09T06:00:00.000Z" },
      })

      await sendAudit(durable, ws, TOOL_READ_EVENT)

      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledOnce()
    })

    it("skips awake and owner notification when an agent-session audit insert returns null", async () => {
      const { durable, store, ws } = setupAudit()
      store.set("reset-pending:l_nap", { kind: "nap" })
      mockInsertBotAuditNap.mockResolvedValue(null)

      await sendWsJson(durable, ws, { type: "agent_session", agentId: "bot_1", sessionId: "s_1", launchId: "l_nap" })

      expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })
  })

  describe("bot_error DM alert cards", () => {
    const setup = (inserted?: { id: string; createdAt: string }) =>
      setupAudit({ binding: HELPER_BOT_BINDING, userId: "owner_1", ...(inserted ? { inserted } : {}) })
    const sendErrorAudit = (
      durable: Durable,
      ws: MockWebSocket,
      payload: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => sendAudit(durable, ws, { kind: "error", payload }, extra)

    it("emits a bot_error DM card to owner only (never wakes bot) and sends ack on kind: error audit events", async () => {
      const { durable, env, ws } = setup({ id: "audit_err_1", createdAt: "2026-09-09T06:00:00.000Z" })
      mockGetResourceProfiles.mockResolvedValue([HELPER_BOT_RESOURCE_PROFILE])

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
      freezeTime("2026-09-09T06:00:00.000Z")
      const { durable, ws } = setup()
      mockSequentialAuditInserts("audit")

      const sendError = (code: string, message = `failed ${code}`, scope: "runtime" | "spawn" = "runtime") =>
        sendErrorAudit(durable, ws, { scope, code, message, model: null })

      await sendError("code_a")
      expect(mockRateLimitFetch).toHaveBeenCalledTimes(2)
      expect(mockRateLimitFetch.mock.calls[0]![0]).toBe("bot-error-alert-code:bot_1:code_a")
      expect(await mockRateLimitFetch.mock.calls[0]![1].clone().json()).toEqual({ windowMs: 60_000, max: 1 })
      expect(mockRateLimitFetch.mock.calls[1]![0]).toBe("bot-error-alert-storm:bot_1")
      expect(await mockRateLimitFetch.mock.calls[1]![1].clone().json()).toEqual({ windowMs: 300_000, max: 5 })
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)

      await sendError("code_b")
      expect(mockRateLimitFetch).toHaveBeenCalledTimes(2)
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(31_000)
      await sendError("code_a", "failed code_a", "spawn")
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)

      await sendError("code_b")
      for (const code of ["code_c", "code_d", "code_e"]) {
        vi.advanceTimersByTime(31_000)
        await sendError(code)
      }
      expect(mockCreateMessage).toHaveBeenCalledTimes(5)

      vi.advanceTimersByTime(31_000)
      await sendError("code_f")
      expect(mockCreateMessage).toHaveBeenCalledTimes(5)

      vi.advanceTimersByTime(5 * 60_000)
      await sendError("code_a")
      expect(mockCreateMessage).toHaveBeenCalledTimes(5)

      await sendAudit(durable, ws, TOOL_READ_EVENT)
      await sendError("code_a")
      expect(mockCreateMessage).toHaveBeenCalledTimes(6)
    })

    it("suppresses internal protocol races and escalates transient errors only after consecutive failures without healthy activity", async () => {
      freezeTime("2026-09-09T06:00:00.000Z")
      const { durable, ws } = setup()
      mockSequentialAuditInserts("audit_filter")

      for (const code of [
        "turn_completed_before_command_acceptance",
        "duplicate_conflict",
        "session_closed",
        "runtime_exit",
      ]) {
        await sendErrorAudit(
          durable,
          ws,
          { scope: "runtime", code, message: code, model: null },
          { eventId: `ev_${code}` },
        )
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

      await sendTransient404()
      expect(mockCreateMessage).not.toHaveBeenCalled()

      await sendAudit(durable, ws, {
        kind: "text",
        payload: { text: "⚠ NOT_FOUND (code 404)", truncated: false, chars: 22 },
      })

      await sendAudit(durable, ws, { kind: "cli_invocation", payload: { subcommand: "send" } })
      await sendTransient404()
      expect(mockCreateMessage).not.toHaveBeenCalled()

      vi.advanceTimersByTime(60_000)
      await sendTransient404()
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
    })

    it("delivers stall_timeout DM card immediately on first stall and dedupes fenced retry within 6h cooldown", async () => {
      freezeTime("2026-12-27T04:00:00.000Z")
      const { durable, ws } = setup()
      mockSequentialAuditInserts("audit_stall")

      const stallPayload = {
        scope: "runtime" as const,
        code: "stall_timeout",
        message: "No response before timeout. Check your AI agent sign-in or network connection, then try again.",
        model: "claude-sonnet-4-6",
      }

      await sendErrorAudit(durable, ws, stallPayload, { eventId: "ev_stall_1" })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(1)
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
      expect(mockCreateMessage.mock.calls[0]![1]).toMatchObject({
        content: `Response timed out: ${stallPayload.message}`,
      })
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_stall_1"))

      vi.advanceTimersByTime(6 * 60_000)
      await sendErrorAudit(durable, ws, stallPayload, { eventId: "ev_stall_2" })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(2)
      expect(mockCreateMessage).toHaveBeenCalledTimes(1)
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_stall_2"))

      await sendAudit(durable, ws, TOOL_READ_EVENT)
      vi.advanceTimersByTime(61_000)
      await sendErrorAudit(durable, ws, stallPayload, { eventId: "ev_stall_3" })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(4)
      expect(mockCreateMessage).toHaveBeenCalledTimes(2)
    })

    it("isolates DM and RATE_LIMIT_DO failures so audit persistence and bot_audit_event_ack still succeed without locking 6h cooldown", async () => {
      freezeTime("2026-09-09T06:00:00.000Z")
      const { durable, ws } = setup({ id: "audit_err_fail", createdAt: "2026-09-09T06:00:00.000Z" })
      const exitPayload = (code: string) => ({ scope: "exit", code, message: "Process exited", model: null })
      mockCreateMessage.mockRejectedValueOnce(new Error("D1 DM write failed"))

      await sendErrorAudit(durable, ws, exitPayload("exit_1"), { eventId: "ev_err_fail" })

      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledOnce()
      expect(mockLogWarn).toHaveBeenCalledWith(
        "bot_error_dm_alert_failed",
        expect.objectContaining({ botId: "bot_1", ownerUserId: "owner_1", code: "exit_1" }),
      )
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_err_fail"))

      vi.advanceTimersByTime(61_000)
      mockInsertBotActivityEventAndPrune.mockResolvedValue({
        id: "audit_err_retry",
        createdAt: "2026-09-09T06:01:01.000Z",
      })
      await sendErrorAudit(durable, ws, exitPayload("exit_1"), { eventId: "ev_err_retry" })
      expect(mockCreateMessage).toHaveBeenCalledTimes(2)

      mockRateLimitFetch.mockRejectedValueOnce(new Error("RATE_LIMIT_DO unavailable"))
      mockInsertBotActivityEventAndPrune.mockResolvedValue({
        id: "audit_err_rl_fail",
        createdAt: "2026-09-09T06:01:02.000Z",
      })
      await sendErrorAudit(durable, ws, exitPayload("exit_2"), { eventId: "ev_err_rl_fail", agentId: "bot_2" })
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_err_rl_fail"))
    })

    it("deduplicates concurrent identical-code frames via RATE_LIMIT_DO before awaiting D1", async () => {
      const { durable, ws } = setup()
      mockSequentialAuditInserts("audit_race", "2026-09-09T06:00:00.000Z")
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
      const { durable, ws } = setup({ id: "audit_tool_1", createdAt: "2026-09-09T06:00:00.000Z" })

      await sendAudit(durable, ws, TOOL_READ_EVENT)

      expect(mockCreateOrGetDM).not.toHaveBeenCalled()
      expect(mockCreateMessage).not.toHaveBeenCalled()
    })
  })

  describe("bot_memory_updated DM messages", () => {
    const setup = () => setupAudit({ binding: HELPER_BOT_BINDING, userId: "owner_1" })
    const sendMemoryAudit = (
      durable: Durable,
      ws: MockWebSocket,
      payload: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => sendAudit(durable, ws, { kind: "memory_updated", payload }, extra)

    it("single-writes a chat DM message with clientNonce + UNREAD_BUMP to owner only (0 audit dual-write) and sends ack", async () => {
      const { durable, env, ws } = setup()
      mockGetResourceProfiles.mockResolvedValue([HELPER_BOT_RESOURCE_PROFILE])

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
      const memPayload = { memoryChanged: true, addedLines: 1, removedLines: 0, piiFiltered: true }
      mockCreateMessage.mockRejectedValueOnce(new Error("D1 write timeout"))
      await sendMemoryAudit(durable, ws, memPayload, { eventId: "ev_mem_fail" })
      expect(ws.send).not.toHaveBeenCalledWith(auditAck("ev_mem_fail"))

      mockCreateMessage.mockRejectedValueOnce(
        new Error("UNIQUE constraint failed: community_message.author_id, community_message.client_nonce"),
      )
      mockGetMessageByAuthorAndNonce.mockResolvedValueOnce({ id: "msg_existing", seq: 9 })
      await sendMemoryAudit(durable, ws, memPayload, { eventId: "ev_mem_dup" })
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

    it("delivers muted memory updates as silent system messages without UNREAD_BUMP while preserving ack", async () => {
      const { durable, env, ws } = setup()
      mockGetNotifyBotMemoryUpdates.mockResolvedValueOnce(false)
      mockGetResourceProfiles.mockResolvedValue([HELPER_BOT_RESOURCE_PROFILE])

      await sendMemoryAudit(
        durable,
        ws,
        {
          memoryChanged: true,
          addedLines: 1,
          removedLines: 0,
          sections: [{ section: "Facts", changes: [{ op: "added", text: "- Quiet update." }] }],
        },
        { eventId: "ev_mem_muted", occurredAt: "2026-12-29T10:00:00.000Z" },
      )

      expect(mockGetNotifyBotMemoryUpdates).toHaveBeenCalledWith(expect.anything(), "owner_1")
      expect(mockCreateMessage).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          authorId: "bot_1",
          authorKind: "bot",
          channelId: "dm_alert_1",
          type: "system",
          clientNonce: "srv:bot-memory:ev_mem_muted",
          skipAuthorWatermark: true,
        }),
      )

      const targetedDoNames = (env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
      expect(targetedDoNames).toEqual(["user:owner_1"])
      const payloads = await readStubFetchBodies<{ type: string; message?: { type?: string } }>()
      expect(payloads.map((p) => p.type)).toEqual(["community:message.create"])
      expect(payloads[0]?.message?.type).toBe("system")
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_muted"))
    })

    it("fails open to unread chat delivery when the notification preference lookup errors", async () => {
      const { durable, env, ws } = setup()
      mockGetNotifyBotMemoryUpdates.mockRejectedValueOnce(new Error("D1 read timeout"))

      await sendMemoryAudit(
        durable,
        ws,
        { memoryChanged: true, addedLines: 1, removedLines: 0 },
        { eventId: "ev_mem_pref_err", occurredAt: "2026-12-29T10:05:00.000Z" },
      )

      expect(mockCreateMessage.mock.calls[0]![1].type).toBeUndefined()
      const targetedDoNames = (env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])
      expect(targetedDoNames).toEqual(["user:owner_1", "user:owner_1"])
      const payloads = await readStubFetchBodies<{ type: string; message?: { type?: string } }>()
      expect(payloads.map((p) => p.type)).toEqual(["community:message.create", "community:unread.bump"])
      expect(payloads[0]?.message?.type).toBe("chat")
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_pref_err"))
    })

    it("keeps bot error DM alerts unread even when owner muted bot memory updates", async () => {
      const { durable, env, ws } = setup()
      mockGetNotifyBotMemoryUpdates.mockResolvedValue(false)
      mockInsertBotActivityEventAndPrune.mockResolvedValueOnce({
        id: "audit_err_muted_mem",
        createdAt: "2026-12-29T10:10:00.000Z",
      })

      await sendAudit(
        durable,
        ws,
        {
          kind: "error",
          payload: { scope: "runtime", code: "runtime_crash", message: "Crashed", model: "gpt-5.4" },
        },
        { eventId: "ev_err_with_mem_muted" },
      )

      expect(mockGetNotifyBotMemoryUpdates).not.toHaveBeenCalled()
      expect(mockCreateMessage).toHaveBeenCalledOnce()
      expect(mockCreateMessage.mock.calls[0]![1].type).toBeUndefined()
      const payloads = await readStubFetchBodies<{ type: string; message?: { type?: string } }>()
      expect(payloads.map((p) => p.type)).toEqual([
        "community:bot.audit_event",
        "community:message.create",
        "community:unread.bump",
      ])
      expect(payloads[1]?.message?.type).toBe("chat")
      expect((env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])).toEqual([
        "user:owner_1",
        "user:owner_1",
        "user:owner_1",
      ])
    })
  })

  describe("community-machine — owner-only bot clone status routing", () => {
    const readBroadcasts = () => readStubFetchCalls("/community-broadcast")
    const readRuntimeMutations = () => readStubFetchCalls("/owned-bot-runtime")

    function setupCloneRouting(
      profile: { statusEmoji: string | null; statusText: string | null } | null = WORKING_PROFILE,
    ) {
      return setupActivity({
        binding: ACTIVE_BOT_BINDING,
        ...(profile !== null ? { profile } : {}),
        socketOverrides: { userId: "u_owner" },
      })
    }

    it("routes sanitized owned-bot-runtime upsert exclusively to the bot owner without a second D1 binding read while keeping STATUS_UPDATE clone-free", async () => {
      const { durable, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, friends: ["u_other"] })

      await sendActivity(durable, ws, {
        clones: [makeCloneEntry({
          purpose: "Audit avatar pulse",
          workingSince: "2026-12-13T10:01:00.000Z",
          backend: "claude",
          model: "gpt-5.4",
        })],
      })

      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()

      const broadcasts = await readBroadcasts()
      const runtimeMutations = await readRuntimeMutations()
      const statusUpdates = broadcasts.filter((b) => b.body.type === "community:status.update")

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

      const firstMutations = await expectRuntimeCount(durable, ws, { clones: [legacyClone] }, 1, { clear: false })
      const firstClone = (firstMutations[0]!.body.clones as Array<Record<string, unknown>>)[0]!
      expect(firstClone).not.toHaveProperty("backend")
      expect(firstClone.model).toBe("claude-sonnet-4-5-20250929")

      const secondMutations = await expectRuntimeCount(durable, ws, {
        clones: [{ ...legacyClone, backend: "claude" }],
      }, 1)
      expect((secondMutations[0]!.body.clones as Array<Record<string, unknown>>)[0]).toMatchObject({
        backend: "claude",
        model: "claude-sonnet-4-5-20250929",
      })
    })

    it("forwards runtime updates even when profile status stays unchanged (running -> running)", async () => {
      const { durable, ws } = setupCloneRouting()

      const runtimeMutations = await expectRuntimeCount(durable, ws, {
        clones: [
          makeCloneEntry({ purpose: "Task 1" }),
          makeCloneEntry({
            handle: "Evan You#6524#3082",
            purpose: "Task 2",
            status: "idle",
            createdAt: "2026-12-13T10:02:00.000Z",
          }),
        ],
      }, 1, { clear: false })

      expect((runtimeMutations[0]!.body.clones as unknown[]).length).toBe(2)
      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
    })

    it("omits clones on legacy activity and skips owned-bot-runtime upsert for inactive bots", async () => {
      const { durable, ws } = setupCloneRouting(null)

      const legacyMutations = await expectRuntimeCount(durable, ws, {}, 1, { clear: false })
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      expect(legacyMutations[0]!.body).toEqual({
        op: "upsert_bot",
        botId: "bot_1",
        machineId: "cm_1",
        online: true,
        state: "working",
      })
      expect(legacyMutations[0]!.body).not.toHaveProperty("clones")

      // Deactivating bot_2 pushes bot:removed (which removes bot_2 from UserDO owned-bot-runtime);
      // an in-flight agent_activity frame arriving right after MUST NOT re-write an offline ghost entry.
      const removeRes = await durable.fetch(new Request("http://internal/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "bot:removed", botId: "bot_2" }),
      }))
      expect(removeRes.status).toBe(200)
      mockStubFetch.mockClear()

      mockGetBotBinding.mockResolvedValue({ ...BOT_BINDING, isActive: false })
      await expectRuntimeCount(durable, ws, {
        agentId: "bot_2",
        clones: [makeCloneEntry({ handle: "Bot#0001#1111", purpose: "Inactive bot clone" })],
      }, 0)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
    })

    it("dedupes unchanged runtime heartbeats while never swallowing cold-start idle or explicit clones: [] clears", async () => {
      const { durable, ws } = setupCloneRouting()

      await expectRuntimeCount(durable, ws, {}, 1, { clear: false })
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)

      await expectOneShotCloneClear(durable, ws, CLONES_EMPTY)

      const clonesPayload = {
        clones: [makeCloneEntry({ purpose: "Perf hardening", workingSince: "2026-12-13T10:01:00.000Z" })],
      }
      await expectRuntimeCount(durable, ws, clonesPayload, 1)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      await expectRuntimeCount(durable, ws, clonesPayload, 0)

      await expectOneShotCloneClear(durable, ws, CLONES_EMPTY)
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
      await expectRuntimeCount(durable, ws, clonePayload, 1, { clear: false })

      mockStubFetch.mockClear()
      mockStubFetch.mockRejectedValueOnce(new Error("DO unreachable"))
      await expectRuntimeCount(durable, ws, clonePayload, 1, { clear: false })

      await expectRuntimeCount(durable, ws, clonePayload, 1)
      await expectRuntimeCount(durable, ws, clonePayload, 0)
    })

    it("re-forwards identical working runtime after CLONE_FINGERPRINT_TTL_MS elapses without re-sending confirmed idle empty clears", async () => {
      freezeTime("2026-12-15T02:00:00.000Z")
      const { durable, ws } = setupCloneRouting()
      const clonePayload = {
        clones: [makeCloneEntry({
          handle: "Evan You#6524#4202",
          purpose: "Self-heal after TTL",
          createdAt: "2026-12-15T01:00:00.000Z",
        })],
      }

      await expectRuntimeCount(durable, ws, clonePayload, 1, { clear: false })

      vi.advanceTimersByTime(CLONE_FINGERPRINT_TTL_MS - 1_000)
      await expectRuntimeCount(durable, ws, clonePayload, 0)

      vi.advanceTimersByTime(1_000)
      await expectRuntimeCount(durable, ws, clonePayload, 1)

      const clears = await expectRuntimeCount(durable, ws, IDLE_EMPTY_CLONES, 1)
      expect(clears[0]!.body).toMatchObject(IDLE_EMPTY_CLONES)

      vi.advanceTimersByTime(CLONE_FINGERPRINT_TTL_MS + 30_000)
      await expectRuntimeCount(durable, ws, IDLE_EMPTY_CLONES, 0)
    })

    it("forwards one-shot idle + clones: [] after 90s TTL expiry and after cold Machine DO wake without swallowing clears", async () => {
      freezeTime("2026-12-15T03:00:00.000Z")
      const { durable, ws } = setupCloneRouting(IDLE_PROFILE)

      await expectRuntimeCount(durable, ws, {
        state: "idle",
        clones: [makeCloneEntry({
          handle: "Evan You#6524#4202",
          purpose: "Idle clone deleted later",
          status: "idle",
          createdAt: "2026-12-15T02:45:00.000Z",
        })],
      }, 1, { clear: false })

      vi.advanceTimersByTime(15 * 60_000)
      await expectOneShotCloneClear(durable, ws, IDLE_EMPTY_CLONES)

      const { durable: coldMachineDurable, ws: coldWs } = createConnectedMachineDO({}, { userId: "u_owner" })
      const coldWakeClears = await expectRuntimeCount(coldMachineDurable, coldWs, IDLE_EMPTY_CLONES, 1)
      expect(coldWakeClears[0]!.body).toMatchObject(IDLE_EMPTY_CLONES)
    })

    it("uses mainState for OwnedBotRuntimeEntry.state so clone-only work avoids double-counting main bot", async () => {
      const { durable, ws } = setupCloneRouting(null)
      const clone = makeCloneEntry({ purpose: "Clone job", status: "working" })

      const first = (await sendAndReadRuntimeCalls(
        durable,
        ws,
        { state: "running", mainState: "idle", clones: [clone] },
        { clear: false },
      )).at(-1)?.body
      expect(first).toMatchObject({ op: "upsert_bot", state: "idle" })
      expect((first?.clones as Array<{ status: string }>)?.map((c) => c.status)).toEqual(["working"])
      expect((await readBroadcasts()).some((b) => b.body.type === "community:status.update")).toBe(true)

      const second = (await sendAndReadRuntimeCalls(
        durable,
        ws,
        { state: "running", mainState: "running", clones: [clone] },
      )).at(-1)?.body
      expect(second).toMatchObject({ op: "upsert_bot", state: "working" })
      expect((await readBroadcasts()).some((b) => b.body.type === "community:status.update")).toBe(false)

      const third = (await sendAndReadRuntimeCalls(durable, ws, IDLE_EMPTY_CLONES)).at(-1)?.body
      expect(third).toMatchObject({ op: "upsert_bot", ...IDLE_EMPTY_CLONES })
    })
  })

  describe("Legacy workThreadUsage rolling-deploy compatibility", () => {
    it("ignores incoming workThreadUsage on agent_activity while still persisting bot daily usage", async () => {
      const { durable, ws } = setupActivity({
        binding: { machineId: "cm_1", runtime: "claude", isActive: true },
        profile: IDLE_PROFILE,
      })
      const { usageTimeZone, usageDay } = makeUsageCalendar()

      await sendActivity(durable, ws, {
        state: "idle",
        usageTimeZone,
        usageDay,
        dailyUsage: [makeDailyUsage(usageDay, { input: 20, output: 10, cache: 2 })],
        workThreadUsage: [{
          day: usageDay,
          metrics: { input: 500, output: 120, cache: 30, activeMs: 9_000 },
          breakdowns: [{
            backendId: "claude",
            model: "claude-sonnet-4-6",
            metrics: { input: 500, output: 120, cache: 30, activeMs: 9_000 },
          }],
        }],
      }, { allowInvalid: true })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      expect(hasBatchSql(USAGE_INSERT_SQL)).toBe(true)
      expect(hasBatchSql("work_thread_daily_token_usage")).toBe(false)
    })

    it("accepts standalone machine_telemetry frames carrying legacy workThreadUsage with zero D1 writes", async () => {
      const { durable, ws } = createConnectedMachineDO()
      const { usageTimeZone, usageDay } = makeUsageCalendar("UTC")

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
      const { durable, ws } = setupActivity({
        binding: { machineId: "cm_1", runtime: "claude", isActive: true },
        profile: { statusEmoji: null, statusText: null },
        friends: [],
      })
      const sendAndReadLast = async (state: string, clones: unknown[], allowInvalid?: boolean) =>
        (await sendAndReadRuntimeCalls(durable, ws, { agentId: "bot-1", state, clones }, { allowInvalid }))
          .at(-1)?.body as { op?: string; clones?: Array<{ id: string; purpose: string }> } | undefined

      const t0 = "2026-12-25T00:00:00.000Z"
      const last = await sendAndReadLast("running", [
        makeCloneEntry({ handle: "Bot#0001#1111", purpose: "DM thread", createdAt: t0, channelId: "  ch_dm_42  " }),
        makeCloneEntry({
          handle: "Bot#0001#2222",
          purpose: "Local only",
          status: "idle",
          createdAt: "2026-12-25T00:00:01.000Z",
        }),
      ])
      expect(last?.op).toBe("upsert_bot")
      expect(last?.clones?.[0]).toMatchObject({ id: "ch_dm_42", purpose: "DM thread" })
      expect(last?.clones?.[1]?.id).toMatch(/^c_[0-9a-f]{16}$/)

      for (const channelId of [123, { id: "x" }, "   ", "x".repeat(129)]) {
        const res = await sendAndReadLast("idle", [
          makeCloneEntry({
            handle: "Bot#0001#3333",
            purpose: "Bad cid",
            status: "idle",
            createdAt: "2026-12-25T00:00:02.000Z",
            channelId,
          }),
        ], true)
        expect(res?.clones).toBeUndefined()
      }
    })

    it("forwards valid contextUsage and null clears through telemetryCache while ignoring malformed values", async () => {
      const { durable, ws } = setupActivity({
        binding: { ...BOT_BINDING, runtime: "codex" },
        profile: { statusEmoji: null, statusText: null },
        friends: [],
      })
      const sendCtx = async (extra: Record<string, unknown> = {}, allowInvalid?: boolean) =>
        (await sendAndReadRuntimeCalls(durable, ws, { agentId: "bot-ctx", ...extra }, { allowInvalid }))
          .map((call) => call.body)
      const expectCtx = async (extra: Record<string, unknown>, expected: Record<string, unknown>) =>
        expect(await sendCtx(extra)).toEqual([expect.objectContaining({ op: "upsert_bot", ...expected })])

      await expectCtx(
        { contextUsage: { used: 42_000, limit: 272_000 } },
        { botId: "bot-ctx", contextUsage: { used: 42_000, limit: 272_000 } },
      )
      expect(await sendCtx({ contextUsage: { used: 42_000, limit: 272_000 } })).toEqual([])
      await expectCtx(
        { contextUsage: { used: 84_000, limit: 272_000 } },
        { contextUsage: { used: 84_000, limit: 272_000 } },
      )
      await expectCtx({ contextUsage: null }, { contextUsage: null })
      expect(await sendCtx({ contextUsage: null })).toEqual([])

      const malformed = await sendCtx({ state: "idle", contextUsage: { used: -5 } }, true)
      expect(malformed).toHaveLength(1)
      expect(malformed[0]).not.toHaveProperty("contextUsage")
    })

    it("swallows closed-socket send failures on bot_audit_event_ack for both memory_updated and standard audit frames", async () => {
      // 1. memory_updated path: socket throws TypeError after DM delivery completes.
      const mem = setupAudit({ binding: HELPER_BOT_BINDING, userId: "owner_1" })
      mockGetResourceProfiles.mockResolvedValue([HELPER_BOT_RESOURCE_PROFILE])
      mockCreateMessage.mockImplementationOnce(async () => {
        mem.ws.send.mockImplementation(() => {
          throw new TypeError("Can't call WebSocket send() after close().")
        })
        return { id: "msg_mem_1", seq: 1 } as any
      })
      await expect(
        sendAudit(
          mem.durable,
          mem.ws,
          {
            kind: "memory_updated",
            payload: {
              memoryChanged: true,
              addedLines: 1,
              removedLines: 0,
              sections: [{ section: "Rules", changes: [{ op: "added", text: "- Keep safe sends." }] }],
              experiences: [],
            },
          },
          { eventId: "ev_mem_closed", occurredAt: "2026-12-29T10:00:00.000Z" },
        ),
      ).resolves.toBeUndefined()
      expect(mem.ws.send).toHaveBeenCalledTimes(1)

      // 2. Standard audit path: socket transitions to CLOSED mid-insert -> skips ack cleanly with zero throw.
      const std = setupAudit({ binding: OWNER_BINDING, userId: "owner_1" })
      mockInsertBotActivityEventAndPrune.mockImplementationOnce(async () => {
        std.ws.readyState = WebSocket.CLOSED
        return { id: "ev_std_closed", createdAt: "2026-12-29T10:00:01.000Z" }
      })
      await expect(
        sendAudit(std.durable, std.ws, TOOL_READ_EVENT, { eventId: "ev_std_closed" }),
      ).resolves.toBeUndefined()
      expect(std.ws.send).not.toHaveBeenCalled()
    })
  })
})
