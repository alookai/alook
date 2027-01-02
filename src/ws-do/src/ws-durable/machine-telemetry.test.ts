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
const CLAUDE_ACTIVE_BINDING = { ...ACTIVE_BOT_BINDING, runtime: "claude" }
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
const EMPTY_PROFILE = { statusEmoji: null, statusText: null }
const IDLE_PROFILE = { statusEmoji: "💤", statusText: "Idle" }
const WORKING_PROFILE = { statusEmoji: "⚡", statusText: "Working on it" }
const THINKING_PROFILE = { statusEmoji: "⚡", statusText: "Thinking" }
const TOOL_READ_EVENT = { kind: "tool_call", payload: { name: "Read" } }
const USAGE_INSERT_SQL = "INSERT INTO community_bot_daily_token_usage"
const USAGE_DELETE_SQL = "DELETE FROM community_bot_daily_token_usage"
const IDLE_EMPTY_CLONES = { state: "idle", clones: [] }
const CLONES_EMPTY = { clones: [] }

type ConnectedCtx = ReturnType<typeof createConnectedMachineDO>
type Durable = ConnectedCtx["durable"]
type ProfileStatus = { statusEmoji: string | null; statusText: string | null }
type Obj = Record<string, unknown>

const freezeTime = (iso: string) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(iso))
}
const makeUsageCalendar = (usageTimeZone = "Asia/Shanghai") =>
  ({ usageTimeZone, usageDay: dayKeyInTimeZone(new Date(), usageTimeZone) })
const makeDailyUsage = (day: string, metrics: Obj = { input: 3, output: 1, cache: 2 }, overrides: Obj = {}) =>
  ({ botId: "bot_1", day, metrics, ...overrides })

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

const getD1BatchStatements = (callIndex = 0) =>
  mockD1Batch.mock.calls[callIndex]![0] as Array<{ sql: string; values: unknown[] }>
const hasBatchSql = (fragment: string, callIndex = 0) =>
  getD1BatchStatements(callIndex).some((s) => s.sql.includes(fragment))
const findBatchSql = (fragment: string, callIndex = 0) =>
  getD1BatchStatements(callIndex).find((s) => s.sql.includes(fragment))

function expectProfileUpsert(botId: string, profile: ProfileStatus, machineId = "cm_1") {
  expect(mockD1Batch).toHaveBeenCalled()
  const statements = getD1BatchStatements(mockD1Batch.mock.calls.length - 1)
  expect(statements).toContainEqual(expect.objectContaining({
    sql: expect.stringContaining("is_active = 1"),
    values: [botId, profile.statusEmoji, profile.statusText ?? "", botId, machineId, machineId],
  }))
}

async function expectStatusBroadcast(botId: string, profile: ProfileStatus) {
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

function setupActivity(
  opts: { binding?: Obj | null; profile?: ProfileStatus | null; friends?: string[]; socketOverrides?: Obj } = {},
) {
  const ctx = createConnectedMachineDO({}, opts.socketOverrides)
  mockGetBotBinding.mockResolvedValue(("binding" in opts ? opts.binding : BOT_BINDING) as any)
  if ("profile" in opts) mockGetProfile.mockResolvedValue(opts.profile!)
  if (opts.friends) mockGetFriendUserIds.mockResolvedValue(opts.friends)
  return ctx
}

function setupAudit(
  opts: { binding?: Obj | null; inserted?: { id: string; createdAt: string } | null; userId?: string } = {},
) {
  mockGetBotBindingWithOwner.mockResolvedValue(("binding" in opts ? opts.binding : OWNER_BINDING) as any)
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

const makeModelObservation = (overrides: Obj = {}) => ({
  agentId: "bot_1",
  backendId: "codex-cli",
  runtimeConfigRevision: 1,
  sessionInstanceId: "sess_1",
  model: "gpt-5.4",
  source: "response" as const,
  ...overrides,
})

const sendActivity = (durable: Durable, ws: MockWebSocket, overrides: Obj = {}, options?: { allowInvalid?: boolean }) =>
  sendWsJson(durable, ws, { type: "agent_activity", agentId: "bot_1", state: "running", ...overrides }, options)

async function sendAndReadRuntimeCalls(
  durable: Durable,
  ws: MockWebSocket,
  overrides: Obj = {},
  opts?: { clear?: boolean; allowInvalid?: boolean },
) {
  if (opts?.clear !== false) mockStubFetch.mockClear()
  await sendActivity(durable, ws, overrides, opts?.allowInvalid ? { allowInvalid: true } : undefined)
  return readStubFetchCalls("/owned-bot-runtime")
}

const sendAudit = (durable: Durable, ws: MockWebSocket, event: Obj, extra: Obj = {}) =>
  sendWsJson(durable, ws, { type: "bot_audit_event", agentId: "bot_1", event, ...extra })
const sendErrorAudit = (durable: Durable, ws: MockWebSocket, payload: Obj, extra: Obj = {}) =>
  sendAudit(durable, ws, { kind: "error", payload }, extra)
const sendMemoryAudit = (durable: Durable, ws: MockWebSocket, payload: Obj, extra: Obj = {}) =>
  sendAudit(durable, ws, { kind: "memory_updated", payload }, extra)
const sendIdleResetAudit = (durable: Durable, ws: MockWebSocket, extra: Obj = {}) =>
  sendAudit(durable, ws, { kind: "session_reset", payload: { trigger: "idle_timeout" } }, extra)
const pushToDo = (durable: Durable, body: Obj, url = "https://do/push") =>
  durable.fetch(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }))
const targetedDoNames = (env: ConnectedCtx["env"]) =>
  (env.WS_DO.idFromName as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0])

async function expectAuditBroadcast(expected: Obj, exact = false) {
  const bodies = await readStubFetchBodies("/community-broadcast")
  expect(bodies).toHaveLength(1)
  const full = {
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    type: "community:bot.audit_event",
    botId: "bot_1",
    ...expected,
  }
  if (exact) expect(bodies[0]).toEqual(full)
  else expect(bodies[0]).toMatchObject(full)
}

function expectNoAuditInsertOrBroadcast() {
  expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
  expect(mockStubFetch).not.toHaveBeenCalled()
}

const expectWsFrameDropped = (frameType: string, phase: string) =>
  expect(mockLogWarn).toHaveBeenCalledWith(
    "ws_frame_dropped",
    expect.objectContaining({ category: "ws_frame_dropped", frame_type: frameType, phase }),
  )

const expectDmMessageCreated = (fields: Obj) =>
  expect(mockCreateMessage).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      authorId: "bot_1",
      authorKind: "bot",
      channelId: "dm_alert_1",
      skipAuthorWatermark: true,
      ...fields,
    }),
  )

async function expectOwnerDmBroadcasts(
  env: ConnectedCtx["env"],
  expectedTypes: string[],
  expectedMsgType?: "chat" | "system",
) {
  expect(targetedDoNames(env)).toEqual(expectedTypes.map(() => "user:owner_1"))
  const payloads = await readStubFetchBodies<{ type: string; message?: { type?: string } }>()
  expect(payloads.map((p) => p.type)).toEqual(expectedTypes)
  if (expectedMsgType) {
    expect(payloads.find((p) => p.type === "community:message.create")?.message?.type).toBe(expectedMsgType)
  }
  return payloads
}

function sendIdleUsage(
  durable: Durable,
  ws: MockWebSocket,
  opts: {
    usageTimeZone?: string
    usageDay?: string
    dailyUsage?: unknown[] | ((day: string) => unknown[])
    extra?: Obj
    allowInvalid?: boolean
  } = {},
) {
  const usageTimeZone = opts.usageTimeZone ?? "Asia/Shanghai"
  const usageDay = opts.usageDay ?? dayKeyInTimeZone(new Date(), usageTimeZone)
  const dailyUsage = typeof opts.dailyUsage === "function" ? opts.dailyUsage(usageDay) : opts.dailyUsage
  return sendActivity(
    durable,
    ws,
    { state: "idle", usageTimeZone, usageDay, ...(dailyUsage !== undefined ? { dailyUsage } : {}), ...opts.extra },
    opts.allowInvalid ? { allowInvalid: true } : undefined,
  )
}

const expectAuditInsert = (fields: Obj) =>
  expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ botId: "bot_1", ...fields }),
    [],
  )

function expectNoWriteOrStubFetch() {
  expect(mockD1Batch).not.toHaveBeenCalled()
  expect(mockStubFetch).not.toHaveBeenCalled()
}

const auditAck = (eventId: string) => JSON.stringify({ type: "bot_audit_event_ack", eventId })
const makeCodexReady = (providerQuotas: ReturnType<typeof makeCodexQuota>[]) =>
  makeReadyFrame({
    hostname: "host-1",
    platform: "darwin",
    arch: "arm64",
    daemonVersion: "0.1.80",
    runtimeReport: [{ id: "codex-cli" }],
    providerQuotas,
  })

function setupCodexQuotaTest() {
  freezeTime("2026-12-07T04:00:00.000Z")
  const ctx = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: THINKING_PROFILE })
  mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
    machine: {
      userId: "u_1",
      timeZone: null,
      availableRuntimes: [{ id: "codex-cli" }],
      daemonVersion: "0.1.80",
      lastSeenAt: "2026-12-07T04:00:00.000Z",
    },
    priorLastSeenAt: null,
    priorAvailableRuntimes: [{ id: "codex-cli" }],
    priorDaemonVersion: "0.1.80",
  }))
  return ctx
}

const makeCloneEntry = (overrides: Obj = {}) => ({
  handle: "Evan You#6524#2147",
  purpose: "Task",
  status: "working",
  createdAt: "2026-12-13T10:00:00.000Z",
  ...overrides,
})
const clonesPayload = (...entries: Obj[]) => ({ clones: entries.map(makeCloneEntry) })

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
      const { durable, ws } = setupActivity({ binding: CLAUDE_ACTIVE_BINDING, profile: IDLE_PROFILE })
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

    it("coalesces multi-bot quota writes ignoring ticking freshForSeconds and retries failed batches", async () => {
      const { durable, ws } = setupCodexQuotaTest()
      const sendQuota = async (
        agentId: string,
        usedPercent: number,
        expectedCalls: number,
        freshForSeconds = 90,
      ) => {
        await sendActivity(durable, ws, { agentId, quota: makeCodexQuota(usedPercent, freshForSeconds, "Plus") })
        expect(mockD1Batch).toHaveBeenCalledTimes(expectedCalls)
      }

      mockD1Batch.mockRejectedValueOnce(new Error("transient D1 failure"))
      await sendQuota("bot_1", 20, 1)
      await sendQuota("bot_2", 20, 2)

      vi.advanceTimersByTime(10_000)
      // Ticking freshForSeconds (90 -> 80) must NOT break the quota dedupe fingerprint.
      await sendQuota("bot_3", 20, 2, 80)

      vi.advanceTimersByTime(5_000)
      await sendQuota("bot_1", 25, 3, 90)

      // 30s < floor(90 * 600) = 54s -> still coalesced!
      vi.advanceTimersByTime(30_000)
      await sendQuota("bot_2", 25, 3, 60)

      // Crossing 54s threshold -> expires and writes to D1.
      vi.advanceTimersByTime(24_000)
      await sendQuota("bot_2", 25, 4, 90)
    })

    it("primes DO quota cache from ready frames and batch-writes only quotasChanged on later ready", async () => {
      const { durable, ws } = setupCodexQuotaTest()
      const quotaSnapshot = makeCodexQuota(40, 300, "Plus")
      const ready = makeCodexReady([quotaSnapshot])

      await sendWsJson(durable, ws, ready)
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(15_000)
      await sendActivity(durable, ws, { quota: makeCodexQuota(40, 285, "Plus") })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      // Semantically unchanged ready frame within TTL skips DB.batch completely.
      await sendWsJson(durable, ws, makeCodexReady([makeCodexQuota(40, 280, "Plus")]))
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      // Changed quota in ready writes only the changed backend.
      await sendWsJson(durable, ws, makeCodexReady([makeCodexQuota(55, 300, "Plus")]))
      expect(mockD1Batch).toHaveBeenCalledTimes(2)
    })

    it("notifies only the owner with community:machine.quota_updated when quota changes in activity or ready frames", async () => {
      const { durable, env, ws } = setupCodexQuotaTest()
      mockStubFetch.mockClear()
      const initialQuota = makeCodexQuota(96, 300, "Plus")
      const ready = makeCodexReady([initialQuota])
      const readQuotaBroadcasts = async () =>
        (await readStubFetchBodies("/community-broadcast")).filter(
          (b) => (b as { type?: string }).type === "community:machine.quota_updated",
        )

      await sendWsJson(durable, ws, ready)
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:u_1")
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
      expect(quotaBroadcasts[1]).toEqual(
        expect.objectContaining({ type: "community:machine.quota_updated", machineId: "cm_1", quota: lowerQuota }),
      )
    })

    it("notifies only the owner when the stored model changes, without sending model or session data", async () => {
      const { durable, env, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: THINKING_PROFILE })
      mockRecordBotModelObservation.mockReset().mockResolvedValueOnce("rejected").mockResolvedValue("written")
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
      mockRecordBotModelObservation.mockReset().mockResolvedValue("written")
      const { durable, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, profile: THINKING_PROFILE })
      const sendObs = async (observedAt: string, expectedCalls: number, model = "gpt-5.4") => {
        await sendActivity(durable, ws, { modelObservation: makeModelObservation({ model, observedAt }) })
        expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(expectedCalls)
      }
      const nowIso = new Date().toISOString()
      const olderIso = new Date(Date.now() - 10_000).toISOString()
      const newerIso = new Date(Date.now() + 1_000).toISOString()

      mockRecordBotModelObservation.mockRejectedValueOnce(new Error("transient D1 error"))
      await sendObs(nowIso, 1)
      await sendObs(nowIso, 2)
      await sendObs(nowIso, 2)
      await sendObs(olderIso, 2)
      await sendObs(newerIso, 3, "gpt-5.4-pro")

      await pushToDo(durable, { type: "bot:updated", agentId: "bot_1" })
      await sendObs(newerIso, 4, "gpt-5.4-pro")
    })

    it("coalesces unchanged usage, usage prune, and time_zone writes and caches bot_binding/profile for 30s", async () => {
      freezeTime("2026-12-07T04:00:00.000Z")
      const { durable, ws } = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, machineTimeZone: "UTC" },
        profile: EMPTY_PROFILE,
      })
      const sendIdle = (input: number, usageTimeZone = "Asia/Shanghai") => sendIdleUsage(durable, ws, {
        usageTimeZone,
        usageDay: "2026-12-07",
        dailyUsage: [makeDailyUsage("2026-12-07", { input, output: 5, cache: 0 })],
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
        profile: EMPTY_PROFILE,
      })
      const day = "2026-12-07"
      const baseMetrics = { input: null, output: null, cache: null, activeMs: 45_000 }
      const sendTurnEnds = (reasons: Record<string, number>, metrics: Obj = baseMetrics, allowInvalid?: boolean) =>
        sendIdleUsage(durable, ws, {
          usageDay: day,
          dailyUsage: [makeDailyUsage(day, metrics)],
          extra: { dailyTurnEnds: [{ botId: "bot_1", day, reasons }] },
          allowInvalid,
        })

      await sendTurnEnds({ completed_no_usage: 1 })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      const firstBatch = getD1BatchStatements(0)
      expect(firstBatch.filter((s) => s.sql.includes(USAGE_INSERT_SQL))).toHaveLength(1)
      expect(firstBatch.some((s) => s.values.includes(JSON.stringify({ completed_no_usage: 1 })))).toBe(true)

      await sendTurnEnds({ completed_no_usage: 1 })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      await sendTurnEnds({ completed_no_usage: 1, day_split: 1 })
      expect(mockD1Batch).toHaveBeenCalledTimes(2)
      const secondBatch = getD1BatchStatements(1)
      expect(secondBatch).toHaveLength(1)
      expect(secondBatch[0]!.sql).toContain(USAGE_INSERT_SQL)
      expect(secondBatch[0]!.values).toContain(JSON.stringify({ completed_no_usage: 1, day_split: 1 }))

      await sendTurnEnds({ leaked_secret_reason: 1 }, { input: 200, output: 50, cache: 0, activeMs: 60_000 }, true)
      expect(mockD1Batch).toHaveBeenCalledTimes(3)
      const thirdBatch = getD1BatchStatements(2)
      expect(thirdBatch).toHaveLength(1)
      expect(thirdBatch[0]!.values).toContain(200)
      expect(thirdBatch[0]!.values).not.toContain(JSON.stringify({ leaked_secret_reason: 1 }))

      const nMinusOneBase = AgentActivityMessageSchema.omit({
        usageTimeZone: true, usageDay: true, dailyUsage: true, dailyTurnEnds: true,
        quota: true, modelObservation: true, clones: true, contextUsage: true,
      }).loose()
      expect(nMinusOneBase.safeParse({
        type: "agent_activity",
        agentId: "bot_1",
        state: "idle",
        usageTimeZone: "Asia/Shanghai",
        usageDay: day,
        dailyUsage: [makeDailyUsage(day, { input: 200, output: 50, cache: 0 })],
        dailyTurnEnds: [{ botId: "bot_1", day, reasons: { completed: 2 } }],
      }).success).toBe(true)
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
      await expectAuditBroadcast({ kind: "text", payload })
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
      await expectAuditBroadcast({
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
      await expectAuditBroadcast({
        id: "bae_abc",
        kind: "tool_call",
        payload: { name: "Read" },
        sessionId: "s_1",
        launchId: "l_1",
        createdAt: "2025-01-01T00:00:00.000Z",
      }, true)
    })

    it("drops a frame naming a bot bound to a different machine — no insert, no fan-out", async () => {
      const { durable, ws } = setupAudit({ binding: { ...OWNER_BINDING, machineId: "cm_OTHER" } })

      await sendAudit(durable, ws, { kind: "cli_invocation", payload: { subcommand: "send" } })

      expectNoAuditInsertOrBroadcast()
      expect(mockTouchBotRefreshContext).not.toHaveBeenCalled()
    })

    it("drops a frame for a soft-deleted/unknown bot — no insert, no fan-out", async () => {
      const { durable, ws } = setupAudit({ binding: null })

      await sendAudit(
        durable,
        ws,
        { kind: "thinking", payload: { text: "hmm", truncated: false, chars: 3 } },
        { agentId: "ghost_bot" },
      )

      expectNoAuditInsertOrBroadcast()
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

    it("coalesces bursty tool_call and cli_invocation writes within 60s while preserving ack, healthy signal, and non-tool events", async () => {
      freezeTime("2027-01-02T10:00:00.000Z")
      const { durable, ws } = setupAudit({ inserted: { id: "bae_1", createdAt: "2027-01-02T10:00:00.000Z" } })

      // 1st tool_call("bash") persists; 2nd tool_call("Bash") within 60s is coalesced (0 extra D1 inserts)
      // while still sending bot_audit_event_ack and clearing error cooldown via recordBotHealthyActivity.
      await sendAudit(
        durable,
        ws,
        { kind: "tool_call", payload: { name: "bash", target: "git status" } },
        { eventId: "ev_1" },
      )
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(1)
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_1"))

      vi.advanceTimersByTime(10_000)
      await sendAudit(
        durable,
        ws,
        { kind: "tool_call", payload: { name: "Bash", target: "git diff" } },
        { eventId: "ev_2" },
      )
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(1)
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_2"))

      // Distinct tool name or cli_invocation subcommand persists immediately.
      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "read_file" } })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(2)
      await sendAudit(durable, ws, { kind: "cli_invocation", payload: { subcommand: "send" } })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(3)
      await sendAudit(durable, ws, { kind: "cli_invocation", payload: { subcommand: "send" } })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(3)
      await sendAudit(durable, ws, {
        kind: "cli_invocation",
        payload: { subcommand: "messagePropertySet", propertyType: "mark" },
      })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(4)
      await sendAudit(durable, ws, {
        kind: "cli_invocation",
        payload: { subcommand: "messagePropertySet", propertyType: "emoji" },
      })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(5)

      // text and error events are NEVER coalesced even back-to-back with identical payloads.
      const textEv = { kind: "text" as const, payload: { text: "Standing by.", truncated: false, chars: 12 } }
      await sendAudit(durable, ws, textEv)
      await sendAudit(durable, ws, textEv)
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(7)

      // Once 60s elapses, tool_call("bash") persists again.
      vi.advanceTimersByTime(51_000)
      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "bash", target: "pnpm test" } })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(8)

      // Agent invalidation clears in-memory audit cooldowns so the next tool_call persists immediately.
      await pushToDo(durable, { type: "bot:updated", agentId: "bot_1" })
      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "bash", target: "git log" } })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(9)
    })

    it("does not record audit coalesce cooldown when D1 insert rejects so retries still persist", async () => {
      freezeTime("2027-01-02T10:00:00.000Z")
      const { durable, ws } = setupAudit()
      mockInsertBotActivityEventAndPrune.mockRejectedValueOnce(new Error("D1 transient"))
      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "bash" } })
      mockInsertBotActivityEventAndPrune.mockResolvedValueOnce({ id: "bae_ok", createdAt: "2027-01-02T10:00:01.000Z" })
      await sendAudit(durable, ws, { kind: "tool_call", payload: { name: "bash" } })
      expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(2)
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

      expectWsFrameDropped("agent_activity", "write")
    })

    it("keeps audit binding failures outside the audit-write SLO category", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBindingWithOwner.mockRejectedValue(new Error("D1 unavailable"))

      await sendAudit(durable, ws, TOOL_READ_EVENT)

      expectWsFrameDropped("bot_audit_event", "binding_check")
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

    it("emits a bot_error DM card to owner only (never wakes bot) and sends ack on kind: error audit events", async () => {
      const { durable, env, ws } = setup({ id: "audit_err_1", createdAt: "2026-09-09T06:00:00.000Z" })
      mockGetResourceProfiles.mockResolvedValue([HELPER_BOT_RESOURCE_PROFILE])
      const errPayload = {
        scope: "runtime",
        code: "model_not_found",
        message: "The model `claude-opus-99` does not exist.",
        model: "claude-opus-99",
      }
      await sendErrorAudit(durable, ws, errPayload, { eventId: "ev_err_1", sessionId: "sess_1", launchId: "launch_1" })

      expect(mockCreateOrGetDM).toHaveBeenCalledWith(expect.anything(), { userId1: "owner_1", userId2: "bot_1" })
      expectDmMessageCreated({ content: `Model not found: ${errPayload.message}` })
      const insertedEmbeds = JSON.parse(mockCreateMessage.mock.calls[0]![1].embeds)
      expect(insertedEmbeds).toEqual([{
        kind: "bot_error",
        version: 1,
        botId: "bot_1",
        eventId: "audit_err_1",
        occurredAt: "2026-09-09T06:00:00.000Z",
        ...errPayload,
      }])

      expect(targetedDoNames(env)).not.toContain("user:bot_1")
      const payloads = await expectOwnerDmBroadcasts(
        env,
        ["community:bot.audit_event", "community:message.create", "community:unread.bump"],
        "chat",
      )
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
        const errPayload = { scope: "runtime", code, message: code, model: null }
        await sendErrorAudit(durable, ws, errPayload, { eventId: `ev_${code}` })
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
      const sendStall = async (eventId: string, inserts: number, messages: number, checkAck = true) => {
        await sendErrorAudit(durable, ws, stallPayload, { eventId })
        expect(mockInsertBotActivityEventAndPrune).toHaveBeenCalledTimes(inserts)
        expect(mockCreateMessage).toHaveBeenCalledTimes(messages)
        if (checkAck) expect(ws.send).toHaveBeenCalledWith(auditAck(eventId))
      }

      await sendStall("ev_stall_1", 1, 1)
      expect(mockCreateMessage.mock.calls[0]![1]).toMatchObject({
        content: `Response timed out: ${stallPayload.message}`,
      })

      vi.advanceTimersByTime(6 * 60_000)
      await sendStall("ev_stall_2", 2, 1)

      await sendAudit(durable, ws, TOOL_READ_EVENT)
      vi.advanceTimersByTime(61_000)
      await sendStall("ev_stall_3", 4, 2, false)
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
    const setup = () => {
      const ctx = setupAudit({ binding: HELPER_BOT_BINDING, userId: "owner_1" })
      const sendMem = (eventId: string, overrides: Obj = {}, occurredAt?: string | null) =>
        sendMemoryAudit(
          ctx.durable,
          ctx.ws,
          { memoryChanged: true, addedLines: 1, removedLines: 0, ...overrides },
          {
            eventId,
            ...(occurredAt === null ? {} : { occurredAt: occurredAt ?? "2026-12-19T08:30:00.000Z" }),
          },
        )
      return { ...ctx, sendMem }
    }

    it("single-writes a chat DM message with clientNonce + UNREAD_BUMP to owner only (0 audit dual-write) and sends ack", async () => {
      const { env, ws, sendMem } = setup()
      mockGetResourceProfiles.mockResolvedValue([HELPER_BOT_RESOURCE_PROFILE])
      const payload = {
        memoryChanged: true,
        addedLines: 2,
        removedLines: 1,
        sections: [{ section: "Red Lines", changes: [{ op: "added", text: "- Show screenshots first." }] }],
        experiences: [{ path: "experiences/ci.md", op: "modified" }],
      }
      await sendMem("ev_mem_1", payload)

      expect(mockInsertBotActivityEventAndPrune).not.toHaveBeenCalled()
      expect(mockCreateOrGetDM).toHaveBeenCalledWith(expect.anything(), { userId1: "owner_1", userId2: "bot_1" })
      expectDmMessageCreated({ content: "Updated memory (3 lines, 1 note)", clientNonce: "srv:bot-memory:ev_mem_1" })
      expect(JSON.parse(mockCreateMessage.mock.calls[0]![1].embeds)).toEqual([{
        kind: "bot_memory_updated",
        version: 1,
        botId: "bot_1",
        eventId: "ev_mem_1",
        occurredAt: "2026-12-19T08:30:00.000Z",
        ...payload,
      }])
      await expectOwnerDmBroadcasts(env, ["community:message.create", "community:unread.bump"], "chat")
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_1"))
    })

    it("acks duplicate clientNonce replays without re-broadcasting and withholds ack on transient D1 write errors", async () => {
      const { env, ws, sendMem } = setup()
      mockCreateMessage.mockRejectedValueOnce(new Error("D1 write timeout"))
      await sendMem("ev_mem_fail", { piiFiltered: true }, null)
      expect(ws.send).not.toHaveBeenCalledWith(auditAck("ev_mem_fail"))

      mockCreateMessage.mockRejectedValueOnce(
        new Error("UNIQUE constraint failed: community_message.author_id, community_message.client_nonce"),
      )
      mockGetMessageByAuthorAndNonce.mockResolvedValueOnce({ id: "msg_existing", seq: 9 })
      await sendMem("ev_mem_dup", { piiFiltered: true }, null)
      expect(mockGetMessageByAuthorAndNonce).toHaveBeenCalledWith(expect.anything(), "bot_1", "srv:bot-memory:ev_mem_dup")
      expect(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_dup"))
    })

    it("accepts rolling older-daemon 500-char lines and stores them truncated to <= 300 chars in D1", async () => {
      const { ws, sendMem } = setup()
      const legacyLongLine = `- ${"z".repeat(498)}`
      expect(legacyLongLine.length).toBe(500)

      await sendMem("ev_mem_legacy_500", {
        sections: [{ section: "Rules", changes: [{ op: "added", text: legacyLongLine }] }],
      })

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
      const { env, ws, sendMem } = setup()
      await sendMem(
        "ev_mem_exp_only",
        { memoryChanged: false, addedLines: 0, experiences: [{ path: "experiences/ci.md", op: "modified" }] },
        "2026-12-20T02:00:00.000Z",
      )
      expect(mockCreateOrGetDM).not.toHaveBeenCalled()
      expect(mockCreateMessage).not.toHaveBeenCalled()
      expect(env.WS_DO.idFromName as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_exp_only"))
    })

    it("delivers muted memory updates as silent system messages without UNREAD_BUMP while preserving ack", async () => {
      const { env, ws, sendMem } = setup()
      mockGetNotifyBotMemoryUpdates.mockResolvedValueOnce(false)
      mockGetResourceProfiles.mockResolvedValue([HELPER_BOT_RESOURCE_PROFILE])

      await sendMem(
        "ev_mem_muted",
        { sections: [{ section: "Facts", changes: [{ op: "added", text: "- Quiet update." }] }] },
        "2026-12-29T10:00:00.000Z",
      )

      expect(mockGetNotifyBotMemoryUpdates).toHaveBeenCalledWith(expect.anything(), "owner_1")
      expectDmMessageCreated({ type: "system", clientNonce: "srv:bot-memory:ev_mem_muted" })
      await expectOwnerDmBroadcasts(env, ["community:message.create"], "system")
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_muted"))
    })

    it("fails open to unread chat delivery when the notification preference lookup errors", async () => {
      const { env, ws, sendMem } = setup()
      mockGetNotifyBotMemoryUpdates.mockRejectedValueOnce(new Error("D1 read timeout"))

      await sendMem("ev_mem_pref_err", {}, "2026-12-29T10:05:00.000Z")

      expect(mockCreateMessage.mock.calls[0]![1].type).toBeUndefined()
      await expectOwnerDmBroadcasts(env, ["community:message.create", "community:unread.bump"], "chat")
      expect(ws.send).toHaveBeenCalledWith(auditAck("ev_mem_pref_err"))
    })

    it("keeps bot error DM alerts unread even when owner muted bot memory updates", async () => {
      const { durable, env, ws } = setup()
      mockGetNotifyBotMemoryUpdates.mockResolvedValue(false)
      mockInsertBotActivityEventAndPrune.mockResolvedValueOnce({
        id: "audit_err_muted_mem",
        createdAt: "2026-12-29T10:10:00.000Z",
      })

      await sendErrorAudit(
        durable,
        ws,
        { scope: "runtime", code: "runtime_crash", message: "Crashed", model: "gpt-5.4" },
        { eventId: "ev_err_with_mem_muted" },
      )

      expect(mockGetNotifyBotMemoryUpdates).not.toHaveBeenCalled()
      expect(mockCreateMessage).toHaveBeenCalledOnce()
      expect(mockCreateMessage.mock.calls[0]![1].type).toBeUndefined()
      await expectOwnerDmBroadcasts(
        env,
        ["community:bot.audit_event", "community:message.create", "community:unread.bump"],
        "chat",
      )
    })
  })

  describe("community-machine — owner-only bot clone status routing", () => {
    const readBroadcasts = () => readStubFetchCalls("/community-broadcast")
    const readRuntimeMutations = () => readStubFetchCalls("/owned-bot-runtime")

    const bindRuntimeHelpers = (durable: Durable, ws: MockWebSocket) => {
      const expectCount = async (overrides: Obj, count: number, clear = true) => {
        const calls = await sendAndReadRuntimeCalls(durable, ws, overrides, { clear })
        expect(calls).toHaveLength(count)
        return calls
      }
      const expectClear = async (payload: Obj) => {
        const clears = await expectCount(payload, 1)
        expect(clears[0]!.body.clones).toEqual([])
        await expectCount(payload, 0)
      }
      return { durable, ws, expectCount, expectClear }
    }
    const setupCloneRouting = (profile: ProfileStatus | null = WORKING_PROFILE) => {
      const { durable, ws } = setupActivity({
        binding: ACTIVE_BOT_BINDING,
        ...(profile !== null ? { profile } : {}),
        socketOverrides: { userId: "u_owner" },
      })
      return bindRuntimeHelpers(durable, ws)
    }
    const clone4202 = (purpose: string, extra: Obj = {}) =>
      clonesPayload({ handle: "Evan You#6524#4202", purpose, createdAt: "2026-12-15T01:00:00.000Z", ...extra })

    it("routes sanitized owned-bot-runtime upsert exclusively to the bot owner without a second D1 binding read while keeping STATUS_UPDATE clone-free", async () => {
      const { durable, ws } = setupActivity({ binding: ACTIVE_BOT_BINDING, friends: ["u_other"] })
      await sendActivity(durable, ws, clonesPayload({
        purpose: "Audit avatar pulse",
        workingSince: "2026-12-13T10:01:00.000Z",
        backend: "claude",
        model: "gpt-5.4",
      }))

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
      const clones = runtimeMutations[0]!.body.clones as Obj[]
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
      const { expectCount } = setupCloneRouting()
      const legacyClone = makeCloneEntry({
        handle: "Bot#1001#2147",
        purpose: "Legacy daemon clone",
        model: "claude-sonnet-4-5-20250929",
      })

      const firstCalls = await expectCount({ clones: [legacyClone] }, 1, false)
      const firstClone = (firstCalls[0]!.body.clones as Obj[])[0]!
      expect(firstClone).not.toHaveProperty("backend")
      expect(firstClone.model).toBe("claude-sonnet-4-5-20250929")

      const secondCalls = await expectCount({ clones: [{ ...legacyClone, backend: "claude" }] }, 1)
      expect((secondCalls[0]!.body.clones as Obj[])[0]).toMatchObject({
        backend: "claude",
        model: "claude-sonnet-4-5-20250929",
      })
    })

    it("forwards runtime updates even when profile status stays unchanged (running -> running)", async () => {
      const { expectCount } = setupCloneRouting()
      const payload = clonesPayload(
        { purpose: "Task 1" },
        { handle: "Evan You#6524#3082", purpose: "Task 2", status: "idle", createdAt: "2026-12-13T10:02:00.000Z" },
      )
      const runtimeMutations = await expectCount(payload, 1, false)
      expect((runtimeMutations[0]!.body.clones as unknown[]).length).toBe(2)
      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
    })

    it("omits clones on legacy activity and skips owned-bot-runtime upsert for inactive bots", async () => {
      const { durable, expectCount } = setupCloneRouting(null)
      const legacyMutations = await expectCount({}, 1, false)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
      expect(legacyMutations[0]!.body).toEqual({
        op: "upsert_bot",
        botId: "bot_1",
        machineId: "cm_1",
        online: true,
        state: "working",
      })
      expect(legacyMutations[0]!.body).not.toHaveProperty("clones")

      const removeRes = await pushToDo(durable, { type: "bot:removed", botId: "bot_2" }, "http://internal/push")
      expect(removeRes.status).toBe(200)
      mockStubFetch.mockClear()

      mockGetBotBinding.mockResolvedValue({ ...BOT_BINDING, isActive: false })
      const inactive = clonesPayload({ handle: "Bot#0001#1111", purpose: "Inactive bot clone" })
      await expectCount({ agentId: "bot_2", ...inactive }, 0)
      expect(mockGetBotBindingWithOwner).not.toHaveBeenCalled()
    })

    it("dedupes unchanged runtime heartbeats while never swallowing cold-start idle or explicit clones: [] clears", async () => {
      const { expectCount, expectClear } = setupCloneRouting()
      await expectCount({}, 1, false)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      await expectClear(CLONES_EMPTY)

      const payload = clonesPayload({ purpose: "Perf hardening", workingSince: "2026-12-13T10:01:00.000Z" })
      await expectCount(payload, 1)
      expect(mockGetBotBinding).toHaveBeenCalledTimes(1)
      await expectCount(payload, 0)
      await expectClear(CLONES_EMPTY)
    })

    it("does not poison botRuntimeFingerprints when notifyUserOwnedBotRuntime fails with 503 or throws, retrying on next identical frame", async () => {
      const { expectCount } = setupCloneRouting()
      const clonePayload = clone4202("Retry after failed delivery", { workingSince: "2026-12-15T01:01:00.000Z" })

      mockStubFetch.mockResolvedValueOnce(new CFResponse(JSON.stringify({ error: "unavailable" }), { status: 503 }))
      await expectCount(clonePayload, 1, false)

      mockStubFetch.mockClear()
      mockStubFetch.mockRejectedValueOnce(new Error("DO unreachable"))
      await expectCount(clonePayload, 1, false)

      await expectCount(clonePayload, 1)
      await expectCount(clonePayload, 0)
    })

    it("re-forwards identical working runtime after CLONE_FINGERPRINT_TTL_MS elapses without re-sending confirmed idle empty clears", async () => {
      freezeTime("2026-12-15T02:00:00.000Z")
      const { expectCount } = setupCloneRouting()
      const clonePayload = clone4202("Self-heal after TTL")

      await expectCount(clonePayload, 1, false)
      vi.advanceTimersByTime(CLONE_FINGERPRINT_TTL_MS - 1_000)
      await expectCount(clonePayload, 0)
      vi.advanceTimersByTime(1_000)
      await expectCount(clonePayload, 1)

      const clears = await expectCount(IDLE_EMPTY_CLONES, 1)
      expect(clears[0]!.body).toMatchObject(IDLE_EMPTY_CLONES)
      vi.advanceTimersByTime(CLONE_FINGERPRINT_TTL_MS + 30_000)
      await expectCount(IDLE_EMPTY_CLONES, 0)
    })

    it("forwards one-shot idle + clones: [] after 90s TTL expiry and after cold Machine DO wake without swallowing clears", async () => {
      freezeTime("2026-12-15T03:00:00.000Z")
      const { expectCount, expectClear } = setupCloneRouting(IDLE_PROFILE)
      const idleClone = clone4202("Idle clone deleted later", { status: "idle", createdAt: "2026-12-15T02:45:00.000Z" })
      await expectCount({ state: "idle", ...idleClone }, 1, false)
      vi.advanceTimersByTime(15 * 60_000)
      await expectClear(IDLE_EMPTY_CLONES)

      const { durable: coldMachineDurable, ws: coldWs } = createConnectedMachineDO({}, { userId: "u_owner" })
      const coldWakeClears = await bindRuntimeHelpers(coldMachineDurable, coldWs).expectCount(IDLE_EMPTY_CLONES, 1)
      expect(coldWakeClears[0]!.body).toMatchObject(IDLE_EMPTY_CLONES)
    })

    it("uses mainState for OwnedBotRuntimeEntry.state so clone-only work avoids double-counting main bot", async () => {
      const { durable, ws } = setupCloneRouting(null)
      const clone = makeCloneEntry({ purpose: "Clone job", status: "working" })
      const sendLast = async (overrides: Obj, clear = true) =>
        (await sendAndReadRuntimeCalls(durable, ws, overrides, { clear })).at(-1)?.body

      const first = await sendLast({ state: "running", mainState: "idle", clones: [clone] }, false)
      expect(first).toMatchObject({ op: "upsert_bot", state: "idle" })
      expect((first?.clones as Array<{ status: string }>)?.map((c) => c.status)).toEqual(["working"])
      expect((await readBroadcasts()).some((b) => b.body.type === "community:status.update")).toBe(true)

      const second = await sendLast({ state: "running", mainState: "running", clones: [clone] })
      expect(second).toMatchObject({ op: "upsert_bot", state: "working" })
      expect((await readBroadcasts()).some((b) => b.body.type === "community:status.update")).toBe(false)

      expect(await sendLast(IDLE_EMPTY_CLONES)).toMatchObject({ op: "upsert_bot", ...IDLE_EMPTY_CLONES })
    })
  })

  describe("Legacy workThreadUsage rolling-deploy compatibility", () => {
    it("ignores incoming workThreadUsage on agent_activity while still persisting bot daily usage", async () => {
      const { durable, ws } = setupActivity({ binding: CLAUDE_ACTIVE_BINDING, profile: IDLE_PROFILE })
      const { usageDay } = makeUsageCalendar()
      const metrics = { input: 500, output: 120, cache: 30, activeMs: 9_000 }

      await sendIdleUsage(durable, ws, {
        usageDay,
        dailyUsage: [makeDailyUsage(usageDay, { input: 20, output: 10, cache: 2 })],
        extra: {
          workThreadUsage: [{
            day: usageDay,
            metrics,
            breakdowns: [{ backendId: "claude", model: "claude-sonnet-4-6", metrics }],
          }],
        },
        allowInvalid: true,
      })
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
        binding: CLAUDE_ACTIVE_BINDING,
        profile: EMPTY_PROFILE,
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
        profile: EMPTY_PROFILE,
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
      await expect(sendMemoryAudit(
        mem.durable,
        mem.ws,
        {
          memoryChanged: true,
          addedLines: 1,
          removedLines: 0,
          sections: [{ section: "Rules", changes: [{ op: "added", text: "- Keep safe sends." }] }],
          experiences: [],
        },
        { eventId: "ev_mem_closed", occurredAt: "2026-12-29T10:00:00.000Z" },
      )).resolves.toBeUndefined()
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

    it("persists dedupe fingerprints in one DO KV key across hibernation and clears on removal", async () => {
      freezeTime("2027-01-02T10:00:00.000Z")
      const first = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      mockRecordBotModelObservation.mockReset().mockResolvedValue("written")

      const usage = [
        makeDailyUsage("2027-01-01", { input: 100, output: 20, cache: 5, activeMs: 10_000 }),
        makeDailyUsage("2027-01-02", { input: 50, output: 10, cache: 0, activeMs: 5_000 }),
      ]
      const turnEnds = [{ botId: "bot_1", day: "2027-01-02", reasons: { completed: 1 } }]
      const quota1 = makeCodexQuota(30, 300, "Plus")
      const model1 = makeModelObservation({
        backendId: "codex-cli",
        model: "gpt-5.4",
        observedAt: "2027-01-02T10:00:00.000Z",
      })

      await sendActivity(first.durable, first.ws, {
        usageTimeZone: "UTC",
        usageDay: "2027-01-02",
        dailyUsage: usage,
        dailyTurnEnds: turnEnds,
        quota: quota1,
        modelObservation: model1,
      })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(1)
      expect(first.store.has("telemetry_dedupe_v1")).toBe(true)

      // Simulate DO hibernation restart: brand-new DO instance sharing the exact same DO KV backing store.
      const resumed = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      resumed.store.set("telemetry_dedupe_v1", structuredClone(first.store.get("telemetry_dedupe_v1")))
      resumed.storage.get.mockClear()
      resumed.storage.put.mockClear()
      mockD1Batch.mockClear()
      mockRecordBotModelObservation.mockClear()

      vi.advanceTimersByTime(30_000)
      await sendActivity(resumed.durable, resumed.ws, {
        usageTimeZone: "UTC",
        usageDay: "2027-01-02",
        dailyUsage: usage,
        dailyTurnEnds: turnEnds,
        quota: makeCodexQuota(30, 270, "Plus"),
        modelObservation: { ...model1, observedAt: "2027-01-02T10:00:30.000Z" },
      })
      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockRecordBotModelObservation).not.toHaveBeenCalled()
      expect(
        resumed.storage.get.mock.calls.filter(([k]) => k === "telemetry_dedupe_v1"),
      ).toHaveLength(1)
      expect(
        resumed.storage.put.mock.calls.filter(([k]) => k === "telemetry_dedupe_v1"),
      ).toHaveLength(0)

      // Second steady-state hit after wake performs 0 additional DO storage reads or writes.
      resumed.storage.get.mockClear()
      resumed.storage.put.mockClear()
      await sendActivity(resumed.durable, resumed.ws, {
        usageTimeZone: "UTC",
        usageDay: "2027-01-02",
        dailyUsage: usage,
        dailyTurnEnds: turnEnds,
        quota: makeCodexQuota(30, 250, "Plus"),
        modelObservation: { ...model1, observedAt: "2027-01-02T10:00:50.000Z" },
      })
      expect(mockD1Batch).not.toHaveBeenCalled()
      expect(mockRecordBotModelObservation).not.toHaveBeenCalled()
      expect(resumed.storage.get.mock.calls.filter(([k]) => k === "telemetry_dedupe_v1")).toHaveLength(0)
      expect(resumed.storage.put.mock.calls.filter(([k]) => k === "telemetry_dedupe_v1")).toHaveLength(0)

      // bot:removed prunes bot_1 from DO KV while preserving machine quota entry.
      await pushToDo(resumed.durable, { type: "bot:removed", agentId: "bot_1" })
      const afterBotRemove = resumed.store.get("telemetry_dedupe_v1") as Record<string, unknown>
      expect(afterBotRemove?.m).toBeUndefined()
      expect(afterBotRemove?.u).toBeUndefined()
      expect(afterBotRemove?.q).toBeDefined()

      // force-close deletes the single DO KV key completely.
      await resumed.durable.fetch(new Request("http://internal/force-close", { method: "POST" }))
      expect(resumed.store.has("telemetry_dedupe_v1")).toBe(false)

      // Cold bot:removed with only bot_1 persisted deletes telemetry_dedupe_v1 cleanly; storage errors fail open.
      const botOnly = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      botOnly.store.set("telemetry_dedupe_v1", {
        v: 1,
        m: { bot_1: JSON.stringify(["cm_1", "codex-cli", 0, "gpt-5.4", "response", null, 0]) },
      })
      await pushToDo(botOnly.durable, { type: "bot:removed", agentId: "bot_1" })
      expect(botOnly.store.has("telemetry_dedupe_v1")).toBe(false)

      // Cold /push without agentId clears telemetry entries; storage errors fail open without throwing.
      const errDo = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      const origGet = errDo.storage.get.getMockImplementation()!
      errDo.storage.get.mockImplementation(async (key: string) => {
        if (key === "telemetry_dedupe_v1") throw new Error("kv_get_boom")
        return origGet(key)
      })
      errDo.storage.put.mockRejectedValueOnce(new Error("kv_put_boom"))
      await sendActivity(errDo.durable, errDo.ws, {
        usageTimeZone: "UTC",
        usageDay: "2027-01-02",
        dailyUsage: usage,
      })
      errDo.storage.get.mockImplementation(origGet)
      await pushToDo(errDo.durable, { type: "bot:updated" })
      const origDel = errDo.storage.delete.getMockImplementation()!
      errDo.storage.delete.mockImplementation(async (key: string | string[]) => {
        if (key === "telemetry_dedupe_v1") throw new Error("kv_del_boom")
        return origDel(key)
      })
      await errDo.durable.fetch(new Request("http://internal/force-close", { method: "POST" }))
    })

    it("backfills model_observation only on unchanged/written, resists stale rejection & concurrent push", async () => {
      freezeTime("2027-01-02T10:00:00.000Z")
      const { durable, ws, store } = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex", runtimeConfigRevision: 2 },
        profile: THINKING_PROFILE,
      })
      mockRecordBotModelObservation.mockReset().mockResolvedValue("unchanged")
      mockStubFetch.mockClear()

      const obs1 = makeModelObservation({
        backendId: "codex",
        runtimeConfigRevision: 2,
        model: "gpt-5.4",
        observedAt: "2027-01-02T10:00:00.000Z",
      })
      await sendActivity(durable, ws, { modelObservation: obs1 })
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(1)
      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
      expect(store.has("telemetry_dedupe_v1")).toBe(true)

      // Next frame with newer observedAt and identical semantic fields skips D1 completely.
      await sendActivity(durable, ws, {
        modelObservation: { ...obs1, observedAt: "2027-01-02T10:01:00.000Z" },
      })
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(1)

      // "rejected" (stale T1 <= T2 or soft-deleted bot) must NEVER poison the dedupe cache.
      const rej = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex", runtimeConfigRevision: 2 },
        profile: THINKING_PROFILE,
      })
      mockRecordBotModelObservation.mockReset().mockResolvedValue("rejected")
      await sendActivity(rej.durable, rej.ws, { modelObservation: obs1 })
      await sendActivity(rej.durable, rej.ws, {
        modelObservation: { ...obs1, observedAt: "2027-01-02T10:02:00.000Z" },
      })
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(2)
      expect(rej.store.has("telemetry_dedupe_v1")).toBe(false)

      // Concurrent bot:updated while recordBotModelObservation is in-flight must fence cache backfill & broadcast.
      const raced = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex", runtimeConfigRevision: 2 },
        profile: THINKING_PROFILE,
      })
      mockStubFetch.mockClear()
      let releaseWrite!: (v: "written") => void
      mockRecordBotModelObservation.mockReset().mockImplementationOnce(
        () => new Promise<"written">((resolve) => { releaseWrite = resolve }),
      )
      const inFlight = sendActivity(raced.durable, raced.ws, { modelObservation: obs1 })
      await vi.waitFor(() => expect(releaseWrite).toBeDefined())
      await pushToDo(raced.durable, { type: "bot:updated", agentId: "bot_1" })
      releaseWrite("written")
      await inFlight
      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
      mockRecordBotModelObservation.mockResolvedValue("written")
      await sendActivity(raced.durable, raced.ws, {
        modelObservation: { ...obs1, observedAt: "2027-01-02T10:03:00.000Z" },
      })
      expect(mockRecordBotModelObservation).toHaveBeenCalledTimes(2)
    })

    it("refreshes quota on fresh poll after decay (t=0 300s -> t=250 50s -> t=300 300s)", async () => {
      freezeTime("2027-01-02T10:00:00.000Z")
      const { durable, ws } = setupCodexQuotaTest()

      await sendWsJson(durable, ws, makeCodexReady([makeCodexQuota(25, 300, "Plus")]))
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      // t=250s: aged snapshot with freshForSeconds=50 exceeds coalesce TTL (180s) -> writes with expiresAt=t+300s.
      vi.advanceTimersByTime(250_000)
      await sendWsJson(durable, ws, makeCodexReady([makeCodexQuota(25, 50, "Plus")]))
      expect(mockD1Batch).toHaveBeenCalledTimes(2)

      // t=300s: fresh poll extends expiry from t+300s to t+600s (+300s > 60s) -> MUST write to D1!
      vi.advanceTimersByTime(50_000)
      await sendWsJson(durable, ws, makeCodexReady([makeCodexQuota(25, 300, "Plus")]))
      expect(mockD1Batch).toHaveBeenCalledTimes(3)
    })

    it("never resurrects DO KV dedupe when force-close or bot:removed races an in-flight storage.put", async () => {
      freezeTime("2027-01-02T10:00:00.000Z")
      const usage = [makeDailyUsage("2027-01-02", { input: 50, output: 10, cache: 0 })]

      // (a) force-close while first-ever storage.put is suspended -> key is deleted after put settles.
      const fc = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      const origFcPut = fc.storage.put.getMockImplementation()!
      let releaseFcPut!: () => void
      fc.storage.put.mockImplementation(async (key: string | Record<string, unknown>, val?: unknown) => {
        if (key === "telemetry_dedupe_v1") {
          await new Promise<void>((resolve) => { releaseFcPut = resolve })
        }
        return origFcPut(key, val)
      })
      const fcActivity = sendActivity(fc.durable, fc.ws, {
        usageTimeZone: "UTC",
        usageDay: "2027-01-02",
        dailyUsage: usage,
      })
      await vi.waitFor(() => expect(releaseFcPut).toBeDefined())
      const fcClose = fc.durable.fetch(new Request("http://internal/force-close", { method: "POST" }))
      releaseFcPut()
      await Promise.all([fcActivity, fcClose])
      expect(fc.store.has("telemetry_dedupe_v1")).toBe(false)

      // (b) bot:removed while first-ever storage.put is suspended -> queued prune removes bot_1 from DO KV.
      const br = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      const origBrPut = br.storage.put.getMockImplementation()!
      let releaseBrPut!: () => void
      let brIntercepted = false
      br.storage.put.mockImplementation(async (key: string | Record<string, unknown>, val?: unknown) => {
        if (key === "telemetry_dedupe_v1" && !brIntercepted) {
          brIntercepted = true
          await new Promise<void>((resolve) => { releaseBrPut = resolve })
        }
        return origBrPut(key, val)
      })
      const brActivity = sendActivity(br.durable, br.ws, {
        usageTimeZone: "UTC",
        usageDay: "2027-01-02",
        dailyUsage: usage,
      })
      await vi.waitFor(() => expect(releaseBrPut).toBeDefined())
      const brRemove = pushToDo(br.durable, { type: "bot:removed", agentId: "bot_1" })
      releaseBrPut()
      await Promise.all([brActivity, brRemove])
      expect(br.store.has("telemetry_dedupe_v1")).toBe(false)

      // (c) P1-1: concurrent cold-wake clears must not skip storage.delete when clearGen advances mid-queue.
      const dbl = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      dbl.store.set("telemetry_dedupe_v1", { v: 1, m: { bot_1: "stale" } })
      const origDblDel = dbl.storage.delete.getMockImplementation()!
      let releaseFirstDel!: () => void
      let firstDelIntercepted = false
      dbl.storage.delete.mockImplementation(async (key: string | string[]) => {
        if (key === "telemetry_dedupe_v1" && !firstDelIntercepted) {
          firstDelIntercepted = true
          await new Promise<void>((resolve) => { releaseFirstDel = resolve })
        }
        return origDblDel(key)
      })
      const close1 = dbl.durable.fetch(new Request("http://internal/force-close", { method: "POST" }))
      await vi.waitFor(() => expect(releaseFirstDel).toBeDefined())
      const close2 = dbl.durable.fetch(new Request("http://internal/force-close", { method: "POST" }))
      releaseFirstDel()
      await Promise.all([close1, close2])
      expect(dbl.store.has("telemetry_dedupe_v1")).toBe(false)

      // (d) P1-1: transient cold-wake storage.delete error keeps state.persisted=true so a retry deletes it.
      const retryDel = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      retryDel.store.set("telemetry_dedupe_v1", { v: 1, m: { bot_1: "stale" } })
      const origRetryDel = retryDel.storage.delete.getMockImplementation()!
      let failedOnce = false
      retryDel.storage.delete.mockImplementation(async (key: string | string[]) => {
        if (key === "telemetry_dedupe_v1" && !failedOnce) {
          failedOnce = true
          throw new Error("transient_delete_error")
        }
        return origRetryDel(key)
      })
      await retryDel.durable.fetch(new Request("http://internal/force-close", { method: "POST" }))
      expect(retryDel.store.has("telemetry_dedupe_v1")).toBe(true)
      await retryDel.durable.fetch(new Request("http://internal/force-close", { method: "POST" }))
      expect(retryDel.store.has("telemetry_dedupe_v1")).toBe(false)
    })

    it("caps persisted telemetry_dedupe_v1 payload under 48 KiB across all buckets in O(N)", async () => {
      freezeTime("2027-01-02T10:00:00.000Z")
      const { durable, ws, store } = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      const bigBreakdowns = Array.from({ length: 24 }, (_, idx) => ({
        backendId: "codex-cli",
        model: `model-${idx}-${"x".repeat(120)}`,
        metrics: { input: 10 + idx, output: 5, cache: 0 },
      }))
      const days = Array.from({ length: 20 }, (_, i) => ({
        botId: "bot_1",
        day: `2026-12-${String(13 + i).padStart(2, "0")}`,
        metrics: { input: 100 + i, output: 20, cache: 0 },
        breakdowns: bigBreakdowns,
      }))
      await sendActivity(durable, ws, {
        usageTimeZone: "UTC",
        usageDay: "2027-01-02",
        dailyUsage: days,
        quota: makeCodexQuota(25, 300, "Plus"),
      })
      const persisted = store.get("telemetry_dedupe_v1") as Record<string, unknown>
      expect(persisted).toBeDefined()
      expect(persisted.q).toBeDefined()
      expect(JSON.stringify(persisted).length).toBeLessThanOrEqual(48_000)
    })

    it("ready frame with 2 backends writes only the 1 changed quota in DB.batch and skips empty batches", async () => {
      freezeTime("2027-01-02T10:00:00.000Z")
      const { durable, ws } = setupCodexQuotaTest()
      const claudeQuota = (usedPercent: number, freshForSeconds = 300) => ({
        agentBackendId: "claude" as const,
        observation: {
          status: "available" as const,
          sourceEpoch: "C".repeat(22),
          planName: "Max",
          freshForSeconds,
          limits: [{
            bucket: {
              limitId: "primary",
              product: { kind: "reported" as const, id: "claude", displayName: "Claude" },
              model: { kind: "not_applicable" as const },
              window: { kind: "rolling" as const, durationSeconds: 18_000, displayName: "5 hours" },
            },
            usedPercent,
          }],
        },
      })
      const makeDualReady = (codexPct: number, codexFresh: number, claudePct: number, claudeFresh: number) => ({
        ...makeCodexReady([makeCodexQuota(codexPct, codexFresh, "Plus"), claudeQuota(claudePct, claudeFresh)]),
        runtimeReport: [
          { id: "codex-cli", status: "healthy" },
          { id: "claude", status: "healthy" },
        ],
      })

      await sendWsJson(durable, ws, makeDualReady(20, 300, 10, 300))
      expect(mockD1Batch).toHaveBeenCalledTimes(1)
      expect(mockD1Batch.mock.calls[0]![0]).toHaveLength(2)

      vi.advanceTimersByTime(15_000)
      await sendWsJson(durable, ws, makeDualReady(20, 285, 10, 285))
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(15_000)
      await sendWsJson(durable, ws, makeDualReady(35, 300, 10, 270))
      expect(mockD1Batch).toHaveBeenCalledTimes(2)
      expect(mockD1Batch.mock.calls[1]![0]).toHaveLength(1)
    })

    it("aborts telemetry_dedupe_v1 snapshot write when storage hydration fails instead of overwriting persisted KV", async () => {
      freezeTime("2027-01-02T10:00:00.000Z")
      const { durable, ws, storage, store } = setupActivity({
        binding: { ...ACTIVE_BOT_BINDING, runtime: "codex-cli", machineTimeZone: "UTC" },
        profile: THINKING_PROFILE,
      })
      const existingSnapshot = { v: 1, m: { bot_other: "prior-fingerprint" } }
      store.set("telemetry_dedupe_v1", existingSnapshot)
      const origGet = storage.get.getMockImplementation()!
      storage.get.mockImplementation(async (key: string) => {
        if (key === "telemetry_dedupe_v1") throw new Error("transient_kv_read_error")
        return origGet(key)
      })
      storage.put.mockClear()
      storage.delete.mockClear()

      await sendActivity(durable, ws, {
        usageTimeZone: "UTC",
        usageDay: "2027-01-02",
        quota: makeCodexQuota(25, 300, "Plus"),
      })

      expect(
        storage.put.mock.calls.some(([key]) => key === "telemetry_dedupe_v1"),
      ).toBe(false)
      expect(
        storage.delete.mock.calls.some(([key]) => key === "telemetry_dedupe_v1"),
      ).toBe(false)
      expect(store.get("telemetry_dedupe_v1")).toEqual(existingSnapshot)
    })
  })
})
