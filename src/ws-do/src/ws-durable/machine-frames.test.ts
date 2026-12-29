import { BUSINESS_SCHEMA_VERSION, SDK_WS_SESSION_PREFIX, WS_EVENTS, type ProviderQuotaSnapshot } from "@alook/shared"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockCtx, createMockWebSocket } from "../__mocks__/cf"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import {
  cleanupHarness,
  createConnectedMachineDO,
  createDO,
  createMachineSocket,
  flushAsyncWork,
  makeMachineTransition,
  makeReadyFrame,
  mockD1Batch,
  mockFindCredentialByHash,
  mockGetBotBinding,
  mockGetFriendUserIds,
  mockGetMachineByIdForUser,
  mockGetProfile,
  mockListBotsForMachine,
  mockLogDebug,
  mockLogWarn,
  mockMarkMachineOffline,
  mockReconcileBotActivityFromRunningAgents,
  mockStubFetch,
  mockTouchMachineHeartbeat,
  mockUpdateProfile,
  mockUpsertMachineByMachineId,
  mockWithD1Retry,
  readSentFrames,
  readStubFetchBodies,
  readStubFetchCalls,
  resetHarness,
  sendWsJson,
} from "./test-harness"
import {
  ACTIVE_CLAUDE_BINDING,
  closeWs,
  deferred,
  enableZeroDelayD1Retry,
  flushMicrotasks,
  HANDLE_KEY,
  IDENTITY_KEY,
  IDLE_STATUS,
  interceptStoragePut,
  makeBotRecord,
  makeOfflineRow,
  mockGate,
  mockOnlineHeartbeat,
  NULL_STATUS,
  readStatusUpdates,
  sendAgentActivity,
} from "../__mocks__/ws-durable-fixtures"
import { RUNTIME_ERROR_KEY } from "./internal"
import { clearRuntimeErrorOverlay, markRuntimeErrorOverlayPresence } from "./machine-ready"
import { createOwnedBotRuntimeState, handleOwnedBotRuntimeRequest } from "./owned-bot-runtime"

function quotaSqlite(database: D1Database) {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec(`
    CREATE TABLE community_machine (id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL);
    CREATE TABLE community_machine_backend_quota (
      machine_id TEXT NOT NULL,
      agent_backend_id TEXT NOT NULL,
      source_epoch TEXT NOT NULL,
      status TEXT NOT NULL,
      plan_name TEXT,
      fresh_for_seconds INTEGER,
      limits TEXT,
      daily_history TEXT CHECK (daily_history IS NULL OR (json_valid(daily_history) AND json_type(daily_history) = 'array' AND json_array_length(daily_history) BETWEEN 1 AND 30)),
      error_code TEXT,
      retryable INTEGER,
      observed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (machine_id, agent_backend_id)
    );
    INSERT INTO community_machine (id, user_id) VALUES ('cm_1', 'u_1');
  `)
  database.prepare = (sql) => ({
    bind(...values: unknown[]) {
      const statement = {
        run() {
          if (this !== statement) throw new TypeError("Expected the original bound quota statement")
          const bindings = values.map((value) => {
            if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint") return value
            throw new TypeError("Unsupported SQLite quota binding")
          })
          const { changes } = sqlite.prepare(sql).run(...bindings)
          return { success: true, meta: { changes: Number(changes) } }
        },
      }
      return statement
    },
  }) as unknown as D1PreparedStatement
  mockD1Batch.mockImplementation(async (statements) => {
    sqlite.exec("BEGIN")
    try {
      const results = statements.map((statement) => {
        if (typeof statement !== "object" || statement === null || !("run" in statement) || typeof statement.run !== "function") {
          throw new TypeError("Expected a prepared quota statement")
        }
        return statement.run()
      })
      sqlite.exec("COMMIT")
      return results
    } catch (error) {
      sqlite.exec("ROLLBACK")
      throw error
    }
  })
  return sqlite
}

function quotaRows(sqlite: DatabaseSync) {
  return sqlite
    .prepare("SELECT * FROM community_machine_backend_quota WHERE machine_id = 'cm_1' ORDER BY agent_backend_id")
    .all()
    .map(({ limits, daily_history, ...row }) => ({
      ...row,
      limits: typeof limits === "string" ? JSON.parse(limits) : limits,
      daily_history: typeof daily_history === "string" ? JSON.parse(daily_history) : daily_history,
    }))
}

function availableQuota(agentBackendId: ProviderQuotaSnapshot["agentBackendId"], sourceEpoch: string, usedPercent: number) {
  return {
    agentBackendId,
    observation: {
      status: "available",
      sourceEpoch,
      planName: `${agentBackendId} plan`,
      freshForSeconds: 300 + usedPercent,
      limits: [{
        bucket: {
          limitId: `${agentBackendId}-limit`,
          product: { kind: "reported", id: agentBackendId, displayName: agentBackendId },
          model: { kind: "not_applicable" },
          window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hours" },
        },
        usedPercent,
      }],
    },
  } satisfies ProviderQuotaSnapshot
}

function expectedAvailableQuotaRow(quota: ReturnType<typeof availableQuota>) {
  const { agentBackendId, observation } = quota
  return {
    machine_id: "cm_1",
    agent_backend_id: agentBackendId,
    source_epoch: observation.sourceEpoch,
    status: "available",
    plan_name: observation.planName,
    fresh_for_seconds: observation.freshForSeconds,
    limits: observation.limits,
    daily_history: [{
      day: expect.any(String),
      observedAt: expect.any(String),
      planName: observation.planName,
      limits: observation.limits,
    }],
    error_code: null,
    retryable: null,
    observed_at: expect.any(String),
    updated_at: expect.any(String),
  }
}

async function withQuotaSqlite(
  transition: Parameters<typeof makeMachineTransition>[0],
  run: (ctx: ReturnType<typeof createConnectedMachineDO> & { sqlite: DatabaseSync }) => Promise<void>,
) {
  const machine = createConnectedMachineDO()
  const sqlite = quotaSqlite(machine.env.DB)
  mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition(transition))
  try {
    await run({ ...machine, sqlite })
  } finally {
    sqlite.close()
  }
}

function errorQuota(agentBackendId: string, sourceEpoch: string, code: string, retryable: boolean) {
  return { agentBackendId, observation: { status: "error", sourceEpoch, code, retryable } }
}

async function resetReadyPostMocks(storage: ReturnType<typeof createConnectedMachineDO>["storage"]) {
  await storage.deleteAlarm()
  storage.put.mockClear()
  storage.setAlarm.mockClear()
  mockReconcileBotActivityFromRunningAgents.mockClear()
  mockD1Batch.mockClear()
}

function expectReadyCompleted(
  storage: ReturnType<typeof createConnectedMachineDO>["storage"],
  ws: ReturnType<typeof createMachineSocket>,
) {
  expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
  expect(storage.put).toHaveBeenCalledWith(HANDLE_KEY, { userId: "u_1", machineId: "cm_1" })
  expect(storage.setAlarm).toHaveBeenCalled()
  expect(ws.close).not.toHaveBeenCalled()
}

function claudeReady(daemonVersion: string, extra: Record<string, unknown> = {}) {
  return makeReadyFrame({ runtimeReport: [{ id: "claude" }], daemonVersion, ...extra })
}

function claudeTransition(
  daemonVersion: string,
  priorStatus: "online" | "offline",
  extra: Record<string, unknown> = {},
) {
  return makeMachineTransition({
    machine: { daemonVersion, availableRuntimes: [{ id: "claude" }] },
    priorStatus,
    ...extra,
  })
}

function expectReadyWriteDropped() {
  expect(mockLogWarn).toHaveBeenCalledWith(
    "ws_frame_dropped",
    expect.objectContaining({
      category: "ws_frame_dropped",
      frame_type: "ready",
      phase: "write",
      machineId: "cm_1",
    }),
  )
}

function expectedReplaceBot(
  botId: string,
  state: "idle" | "working",
  overrides: Record<string, unknown> = {},
) {
  return {
    botId,
    online: true,
    state,
    preserveExistingClones: false,
    preserveExistingContextUsage: false,
    preserveOnlineState: false,
    ...overrides,
  }
}

async function mockFirstRetryBackoffGate(once = false) {
  const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  const entered = deferred()
  const release = deferred()
  let invocations = 0
  const impl = async <T>(fn: () => Promise<T>, opts?: { route?: string }): Promise<T> => {
    invocations += 1
    if (invocations === 1) {
      return withD1Retry(async () => {
        try {
          return await fn()
        } catch (err) {
          entered.resolve()
          await release.promise
          throw err
        }
      }, { ...opts, baseDelayMs: 0 })
    }
    return withD1Retry(fn, { ...opts, baseDelayMs: 0 })
  }
  if (once) mockWithD1Retry.mockImplementationOnce(impl)
  else mockWithD1Retry.mockImplementation(impl)
  return { entered: entered.promise, release: release.resolve }
}

type OwnedBotRuntimeContext = {
  ownedBotRuntime: ReturnType<typeof createOwnedBotRuntimeState>
} & Record<string, unknown>

async function withOwnedBotRuntimeStub(run: (userContext: OwnedBotRuntimeContext) => Promise<void>) {
  const userContext = {
    ctx: createMockCtx().ctx as unknown as DurableObjectState,
    env: { DB: {} } as unknown as Env,
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
    typingDedup: new Map(),
    typingFanoutChains: new Map(),
    typingDedupMs: 4_000,
    subrequestBatchSize: 40,
    channelAccessCache: { clear: vi.fn() } as any,
    scopeRoom: {} as any,
    ownedBotRuntime: createOwnedBotRuntimeState(),
  }
  mockStubFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init)
    if (new URL(req.url).pathname === "/owned-bot-runtime") {
      return handleOwnedBotRuntimeRequest(userContext as any, req)
    }
    return new Response("ok")
  })
  try {
    await run(userContext)
  } finally {
    mockStubFetch.mockReset().mockResolvedValue(new Response("ok"))
  }
}

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  describe("community-machine — session.error overlay + optimistic clear", () => {
    beforeEach(() => {
      mockFindCredentialByHash.mockReset()
      mockGetMachineByIdForUser.mockReset()
      mockStubFetch.mockClear()
    })

    it("stashes lastRuntimeError overlay + fans out on session.error{runtime_not_available}", async () => {
      // Prime cached identity as if accept already ran.
      const { durable, store, ws } = createConnectedMachineDO()
      mockGetMachineByIdForUser.mockResolvedValue({ id: "cm_1", hostname: "host", availableRuntimes: [{ id: "codex" }] })

      await sendWsJson(durable, ws, {
        type: "session.error",
        code: "runtime_not_available",
        agentId: "a1",
        payload: { requested: "unknown-runtime", available: ["codex"] },
      })

      const overlay = store.get("community-machine-runtime-error") as { requested: string; available: string[]; at: string } | undefined
      expect(overlay).toBeDefined()
      expect(overlay?.requested).toBe("unknown-runtime")
      expect(overlay?.available).toEqual(["codex"])

      // Fan-out went to the user DO with the overlay attached.
      expect(mockStubFetch).toHaveBeenCalled()
      const [body] = await readStubFetchBodies<{ type: string; machine: { lastRuntimeError?: { requested: string; available: string[] } } }>("/community-broadcast")
      expect(body!.type).toBe("community:machine.updated")
      expect(body!.machine.lastRuntimeError).toMatchObject({ requested: "unknown-runtime", available: ["codex"] })
    })
  })

  describe("community-machine — ready frame wire shape", () => {
    beforeEach(() => {
      mockUpsertMachineByMachineId.mockReset()
      mockStubFetch.mockClear()
    })

    // Regression guard: the daemon (WsControlChannel.reportReady) spreads
    // HostReady fields at the TOP LEVEL of the frame. If it ever regresses to
    // wrapping them under `ready:{...}`, the DO would silently drop every
    // ready and `last_seen_at` would never refresh. This test drives the exact
    // shape the daemon emits.
    it("accepts a flat daemon-shaped ready frame and calls upsertMachineByMachineId", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { availableRuntimes: [{ id: "claude" }], lastSeenAt: "2026-07-06T00:00:00.000Z" },
        priorLastSeenAt: "2026-07-05T00:00:00.000Z",
        priorAvailableRuntimes: [{ id: "claude" }],
        priorStatus: "offline",
      }))

      // The wire frame the daemon actually sends — see WsControlChannel.reportReady.
      await sendWsJson(durable, ws, makeReadyFrame({
        runtimeReport: [{
          id: "claude",
          version: "1.0.0",
          reasoning: { updateMode: "unsupported", models: [{ id: "opus", supportedReasoningEfforts: [] }] },
        }],
        hostname: "my-mac",
        platform: "darwin",
        arch: "arm64",
        osRelease: "23.0.0",
        daemonVersion: "0.1.0",
        timeZone: "Asia/Shanghai",
        deviceFingerprint: "f".repeat(64),
      }))

      expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(1)
      const [, userId, machineId, meta, credentialHash] = mockUpsertMachineByMachineId.mock.calls[0]
      expect(userId).toBe("u_1")
      expect(machineId).toBe("cm_1")
      expect(meta).toMatchObject({
        hostname: "my-mac",
        platform: "darwin",
        arch: "arm64",
        osRelease: "23.0.0",
        daemonVersion: "0.1.0",
        timeZone: "Asia/Shanghai",
        deviceFingerprint: "f".repeat(64),
        availableRuntimes: [{
          id: "claude",
          version: "1.0.0",
          reasoning: { updateMode: "unsupported", models: [{ id: "opus", supportedReasoningEfforts: [] }] },
        }],
      })
      expect(credentialHash).toBe("0".repeat(64))
    })

    it("replaces an older catalog with an honestly absent current snapshot", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { availableRuntimes: [{ id: "codex" }] },
        priorAvailableRuntimes: [{
          id: "codex",
          reasoning: { updateMode: "unsupported", models: [{ id: "old-model", supportedReasoningEfforts: [] }] },
        }],
      }))

      await sendWsJson(durable, ws, makeReadyFrame({ runtimeReport: [{ id: "codex", status: "healthy" }] }))

      expect(mockUpsertMachineByMachineId.mock.calls[0]?.[3]).toMatchObject({
        availableRuntimes: [{ id: "codex", status: "healthy" }],
      })
      expect(mockUpsertMachineByMachineId.mock.calls[0]?.[3].availableRuntimes[0].reasoning).toBeUndefined()
    })

    it("keeps same-runtime catalogs distinct in two machine persistence writes", async () => {
      const first = createConnectedMachineDO({ machineId: "machine-a", credentialHash: "a".repeat(64) })
      const second = createConnectedMachineDO({ machineId: "machine-b", credentialHash: "b".repeat(64) })
      mockUpsertMachineByMachineId
        .mockResolvedValueOnce({ machine: { id: "machine-a" }, priorStatus: "online" })
        .mockResolvedValueOnce({ machine: { id: "machine-b" }, priorStatus: "online" })

      const frame = (modelId: string) => makeReadyFrame({
        runtimeReport: [{
          id: "codex",
          reasoning: { updateMode: "unsupported", models: [{ id: modelId, supportedReasoningEfforts: [] }] },
        }],
      })

      await sendWsJson(first.durable, first.ws, frame("a-model"))
      await sendWsJson(second.durable, second.ws, frame("b-model"))

      expect(mockUpsertMachineByMachineId.mock.calls.map((call) => ({
        machineId: call[2],
        modelId: call[3].availableRuntimes[0].reasoning.models[0].id,
      }))).toEqual([
        { machineId: "machine-a", modelId: "a-model" },
        { machineId: "machine-b", modelId: "b-model" },
      ])
    })

    it("persists only valid quotas for backends present in the accepted runtime report", async () => {
      await withQuotaSqlite(
        { machine: { availableRuntimes: [{ id: "codex-cli" }] }, priorAvailableRuntimes: [{ id: "codex-cli" }] },
        async ({ durable, storage, ws, sqlite }) => {
          await sendWsJson(durable, ws, makeReadyFrame({
            runtimeReport: [{ id: "codex-cli" }],
            providerQuotas: [
              errorQuota("codex-cli", "Q".repeat(22), "network", true),
              availableQuota("cursor", "A".repeat(22), 40),
            ],
          }))

          expect(mockUpsertMachineByMachineId).toHaveBeenCalledOnce()
          expect(quotaRows(sqlite)).toEqual([{
            machine_id: "cm_1",
            agent_backend_id: "codex-cli",
            source_epoch: "Q".repeat(22),
            status: "error",
            plan_name: null,
            fresh_for_seconds: null,
            limits: null,
            daily_history: null,
            error_code: "network",
            retryable: 1,
            observed_at: expect.any(String),
            updated_at: expect.any(String),
          }])

          const before = quotaRows(sqlite)
          const bound = mockD1Batch.mock.lastCall?.[0][0]
          expect(bound).toBeTypeOf("object")
          await expect(mockD1Batch([{ ...(bound as object) }])).rejects.toThrow("Expected the original bound quota statement")
          expect(quotaRows(sqlite)).toEqual(before)

          await resetReadyPostMocks(storage)

          await sendWsJson(durable, ws, makeReadyFrame({
            runtimeReport: [{ id: "codex-cli" }],
            providerQuotas: [
              availableQuota("codex-cli", "B".repeat(22), 50),
              { agentBackendId: "cursor", observation: { status: "error" } },
            ],
          }, { allowInvalid: true }), { allowInvalid: true })

          expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(2)
          expect(mockD1Batch).not.toHaveBeenCalled()
          expect(quotaRows(sqlite)).toEqual(before)
          expectReadyCompleted(storage, ws)
        },
      )
    })

    it("persists all four backend quotas through ready into final rows", async () => {
      await withQuotaSqlite({ priorStatus: "offline" }, async ({ durable, storage, ws, sqlite }) => {
        const providerQuotas = [
          availableQuota("claude", "C".repeat(22), 10),
          availableQuota("codex-cli", "D".repeat(22), 20),
          availableQuota("grok", "G".repeat(22), 30),
          availableQuota("cursor", "A".repeat(22), 40),
        ]
        const expectedRows = structuredClone(providerQuotas)
          .sort((a, b) => a.agentBackendId.localeCompare(b.agentBackendId))
          .map(expectedAvailableQuotaRow)

        await sendWsJson(durable, ws, makeReadyFrame({
          runtimeReport: [{ id: "claude" }, { id: "codex-cli" }, { id: "grok" }, { id: "cursor" }],
          providerQuotas,
        }))

        expect(mockUpsertMachineByMachineId).toHaveBeenCalledOnce()
        expectReadyCompleted(storage, ws)
        expect(quotaRows(sqlite)).toEqual(expectedRows)
      })
    })

    it("persists agy quota while ignoring unsupported legacy antigravity and codex quotas without dropping valid peer quotas", async () => {
      await withQuotaSqlite({ priorStatus: "offline" }, async ({ durable, ws, sqlite }) => {
        const claudeQuota = availableQuota("claude", "C".repeat(22), 25)
        const agyQuota = availableQuota("agy", "D".repeat(22), 35)

        await sendWsJson(durable, ws, makeReadyFrame({
          runtimeReport: [{ id: "claude" }, { id: "agy" }, { id: "antigravity" }, { id: "codex" }],
          providerQuotas: [
            claudeQuota,
            agyQuota,
            errorQuota("antigravity", "A".repeat(22), "unavailable", false),
            errorQuota("codex", "B".repeat(22), "unavailable", false),
          ],
        }, { allowInvalid: true }), { allowInvalid: true })

        expect(quotaRows(sqlite)).toEqual([
          expectedAvailableQuotaRow(agyQuota),
          expectedAvailableQuotaRow(claudeQuota),
        ])
      })
    })

    it.each([
      ["missing", undefined],
      ["empty", []],
      ["null", null],
      ["duplicate backend", [availableQuota("codex-cli", "D".repeat(22), 50), availableQuota("codex-cli", "E".repeat(22), 60)]],
      ["unknown backend", [
        availableQuota("codex-cli", "D".repeat(22), 50),
        { agentBackendId: "unknown", observation: availableQuota("claude", "E".repeat(22), 60).observation },
      ]],
    ])("preserves saved quotas and completes core ready for a %s optional quota list", async (_name, providerQuotas) => {
      await withQuotaSqlite(
        { machine: { availableRuntimes: [{ id: "codex-cli" }] }, priorAvailableRuntimes: [{ id: "codex-cli" }] },
        async ({ durable, storage, ws, sqlite }) => {
          const baseReady = makeReadyFrame({ runtimeReport: [{ id: "codex-cli" }] })
          await sendWsJson(durable, ws, { ...baseReady, providerQuotas: [availableQuota("codex-cli", "C".repeat(22), 10)] })
          const before = quotaRows(sqlite)
          expect(before).toHaveLength(1)

          await resetReadyPostMocks(storage)

          const allowInvalid =
            providerQuotas !== undefined && !(Array.isArray(providerQuotas) && providerQuotas.length === 0)
          await sendWsJson(
            durable,
            ws,
            { ...baseReady, ...(providerQuotas === undefined ? {} : { providerQuotas }) },
            { allowInvalid },
          )

          expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(2)
          expect(mockD1Batch).not.toHaveBeenCalled()
          expect(quotaRows(sqlite)).toEqual(before)
          expectReadyCompleted(storage, ws)
        },
      )
    })

    it("continues core ready reconciliation when optional quota persistence fails", async () => {
      const { durable, storage, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { availableRuntimes: [{ id: "codex-cli" }] },
        priorAvailableRuntimes: [{ id: "codex-cli" }],
      }))
      mockD1Batch.mockRejectedValueOnce(new Error("quota D1 unavailable"))

      await sendWsJson(durable, ws, makeReadyFrame({
        runtimeReport: [{ id: "codex-cli" }],
        providerQuotas: [errorQuota("codex-cli", "Q".repeat(22), "network", true)],
      }))

      expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
      expect(storage.put).toHaveBeenCalled()
      expect(storage.setAlarm).toHaveBeenCalled()
      expect(mockLogWarn).toHaveBeenCalledWith("provider_quota_dropped", expect.objectContaining({ frame_type: "ready", machineId: "cm_1" }))
    })

    it.each([true, false])("retains the advertised machine Stop support=%s in the socket attachment", async (supported) => {
      const { durable, ws } = createConnectedMachineDO({ credentialHash: "epoch" })
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition())

      await sendWsJson(durable, ws, makeReadyFrame({
        capabilities: ["control-heartbeat-v1", ...(supported ? ["machine-stop-v1"] : [])],
      }))

      expect(ws._attachment).toMatchObject({ machineStop: supported })
    })

    it.each([
      ["legacy ready", undefined, false],
      ["heartbeat-capable ready", ["control-heartbeat-v1"], true],
    ] as const)("capability-gates the app heartbeat lease for %s", async (_name, capabilities, expected) => {
      vi.spyOn(Date, "now").mockReturnValue(9_000_000)
      const { durable, ws } = createConnectedMachineDO({ credentialHash: "hash" })
      if (expected) mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition())

      await sendWsJson(durable, ws, {
        type: "ready",
        runtimeReport: [],
        runningAgents: [],
        ...(capabilities ? { capabilities } : {}),
      })

      expect(ws._attachment).toMatchObject({ controlHeartbeat: expected })
      if (expected) {
        expect((ws._attachment as any).lastHeartbeatAckAt).toBe(9_000_000)
        expect(ws.close).not.toHaveBeenCalled()
      } else {
        expect((ws._attachment as any).lastHeartbeatAckAt).toBeUndefined()
        expect(ws.close).toHaveBeenCalledWith(1008, "Daemon upgrade required")
        expect(mockUpsertMachineByMachineId).not.toHaveBeenCalled()
      }
    })

    it("silently drops a wrapped `{ready:{...}}` frame (legacy shape — regression guard)", async () => {
      const { durable, ws } = createConnectedMachineDO()

      // The (broken) wrapped shape — schema rejects → DO drops → no DB write.
      await sendWsJson(durable, ws, {
        type: "ready",
        ready: { runtimeReport: [{ id: "claude" }], runningAgents: [], hostname: "my-mac" },
      }, { allowInvalid: true })

      expect(mockUpsertMachineByMachineId).not.toHaveBeenCalled()
    })
  })

  describe("community-machine — control-plane receipt scope", () => {
    it("consumes but does not accept a diagnostics receipt from a mismatched machine socket", async () => {
      const { durable, ws } = createConnectedMachineDO({ credentialHash: "hash" }, { machineId: "cm_other" })
      mockLogDebug.mockClear()

      await sendWsJson(durable, ws, { type: "diagnostics_ack", reportId: "dbr_0123456789abcdef" })

      expect(mockLogDebug).not.toHaveBeenCalledWith("diagnostics command receipted", expect.anything())
    })
  })

  describe("community-machine — ready frame reconciles bot activity", () => {
    beforeEach(() => {
      mockUpsertMachineByMachineId.mockReset()
      mockReconcileBotActivityFromRunningAgents.mockReset().mockResolvedValue([])
      mockStubFetch.mockClear()
    })

    it("a ready frame whose runningAgents disagrees with persisted state fans out community:status.update for each cleared bot", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition())
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([
        { botUserId: "bot_1", statusEmoji: "💤", statusText: "Idle" },
        { botUserId: "bot_2", statusEmoji: "💤", statusText: "Idle" },
      ])
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])

      await sendWsJson(durable, ws, makeReadyFrame())

      expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
      expect(await readStatusUpdates()).toEqual(expect.arrayContaining([
        {
          schemaVersion: BUSINESS_SCHEMA_VERSION,
          type: "community:status.update",
          userId: "bot_1",
          statusEmoji: "💤",
          statusText: "Idle",
          isBot: true,
        },
        {
          schemaVersion: BUSINESS_SCHEMA_VERSION,
          type: "community:status.update",
          userId: "bot_2",
          statusEmoji: "💤",
          statusText: "Idle",
          isBot: true,
        },
      ]))
    })

    it("emits no status.update fan-out when reconciliation finds no changes", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition())
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])

      await sendWsJson(durable, ws, makeReadyFrame())

      expect(await readStatusUpdates()).toEqual([])
    })

    it("syncs telemetryCache on ready activity reconciliation so an immediate agent_activity(running) writes and broadcasts", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true } as any)
      mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition())

      // 1. Prime telemetryCache with running status via agent_activity(running).
      mockD1Batch.mockClear()
      await sendWsJson(durable, ws, { type: "agent_activity", agentId: "bot_1", state: "running" })
      expect(mockD1Batch).toHaveBeenCalledTimes(1)

      // 2. Ready frame reconciles bot_1 back to Idle in D1 (must also update telemetryCache).
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([{ botUserId: "bot_1", statusEmoji: "💤", statusText: "Idle" }])
      mockD1Batch.mockClear()
      mockStubFetch.mockClear()
      await sendWsJson(durable, ws, makeReadyFrame())

      // 3. Immediate agent_activity(running) within the 30s cache TTL must see Idle (not stale running),
      //    update D1 back to running, and broadcast STATUS_UPDATE(running).
      mockD1Batch.mockClear()
      mockStubFetch.mockClear()
      await sendWsJson(durable, ws, { type: "agent_activity", agentId: "bot_1", state: "running" })

      const stmts = mockD1Batch.mock.calls[0]?.[0] as Array<{ sql: string; values: unknown[] }>
      expect(stmts).toEqual([
        expect.objectContaining({
          sql: expect.stringContaining("community_user_profile"),
          values: ["bot_1", "⚡", "Working on it", "bot_1", "cm_1", "cm_1"],
        }),
      ])
      expect(await readStatusUpdates()).toContainEqual({
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        type: "community:status.update",
        userId: "bot_1",
        statusEmoji: "⚡",
        statusText: "Working on it",
        isBot: true,
      })
    })
  })

  describe("C2c characterization — machine frames", () => {
    beforeEach(() => {
      mockGetMachineByIdForUser.mockReset().mockResolvedValue(null)
      mockUpsertMachineByMachineId.mockReset()
      mockReconcileBotActivityFromRunningAgents.mockReset().mockResolvedValue([])
      mockStubFetch.mockClear()
    })

    it("observes ok command acknowledgements without persistence", async () => {
      const { durable, storage, ws } = createConnectedMachineDO()

      await sendWsJson(durable, ws, { type: "agent_wake_ack", agentId: "bot_1", launchId: "l_1", status: "ok" })
      await sendWsJson(durable, ws, { type: "agent_stopped_ack", agentId: "bot_1", launchId: "l_1", status: "ok" })

      expect(mockLogDebug).toHaveBeenCalledTimes(2)
      expect(storage.put).not.toHaveBeenCalled()
      expect(storage.delete).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("does not evict pending attribution for stopped errors or malformed wake launch ids", async () => {
      const { durable, store, storage, ws } = createConnectedMachineDO()
      store.set("reset-pending:l_stopped", { kind: "session_reset", trigger: "single" })
      store.set("reset-pending:l_wake", { kind: "nap" })

      await sendWsJson(durable, ws, {
        type: "agent_stopped_ack",
        agentId: "bot_1",
        launchId: "l_stopped",
        status: "error",
        error: { code: "stop_failed", message: "boom" },
      })
      await sendWsJson(durable, ws, {
        type: "agent_wake_ack",
        agentId: "bot_1",
        launchId: 42,
        status: "error",
        error: { code: "spawn_failed", message: "boom" },
      }, { allowInvalid: true })

      expect(store.get("reset-pending:l_stopped")).toEqual({ kind: "session_reset", trigger: "single" })
      expect(store.get("reset-pending:l_wake")).toEqual({ kind: "nap" })
      expect(storage.delete).not.toHaveBeenCalled()
    })

    it("normalizes malformed session-error payload fields and drops non-string launchId frames", async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date("2026-08-08T00:00:00.000Z"))
      const { durable, store, storage, ws } = createConnectedMachineDO()
      store.set("reset-pending:l_keep", { kind: "nap" })

      // Non-string launchId is rejected by real SessionErrorFrameSchema before writing overlay or evicting.
      await sendWsJson(durable, ws, {
        type: "session.error",
        code: "runtime_not_available",
        launchId: 42,
        payload: { requested: 42, available: ["codex", 7, null] },
      }, { allowInvalid: true })
      expect(store.get("community-machine-runtime-error")).toBeUndefined()
      expect(store.get("reset-pending:l_keep")).toEqual({ kind: "nap" })
      expect(storage.delete).not.toHaveBeenCalled()

      // Empty launchId passes schema without evicting; malformed payload fields are normalized safely.
      await sendWsJson(durable, ws, {
        type: "session.error",
        code: "runtime_not_available",
        launchId: "",
        payload: { requested: 42, available: ["codex", 7, null] },
      })

      expect(store.get("community-machine-runtime-error")).toEqual({
        requested: "",
        available: ["codex"],
        at: "2026-08-08T00:00:00.000Z",
      })
      expect(store.get("reset-pending:l_keep")).toEqual({ kind: "nap" })
      expect(storage.delete).not.toHaveBeenCalled()
    })

    it("stops ready processing before reconciliation, handle storage, and alarm when the row is missing", async () => {
      const { durable, storage, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(null)

      await sendWsJson(durable, ws, makeReadyFrame())

      expect(mockReconcileBotActivityFromRunningAgents).not.toHaveBeenCalled()
      expect(storage.put).not.toHaveBeenCalled()
      expect(storage.setAlarm).not.toHaveBeenCalled()
    })

    it("classifies ready write failures while keeping the socket open", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockRejectedValue(new Error("D1 unavailable"))

      await sendWsJson(durable, ws, makeReadyFrame())

      expect(ws.close).not.toHaveBeenCalled()
      expect((ws._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).not.toBe(true)
      expectReadyWriteDropped()
    })

    it("closes initial ready with 1011 and leaves controlHeartbeat unset after transient D1 failure", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockRejectedValue(
        new Error("D1_ERROR: database is locked: SQLITE_BUSY (extended: SQLITE_BUSY_SNAPSHOT)"),
      )

      await sendWsJson(durable, ws, makeReadyFrame())

      expect((ws._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).not.toBe(true)
      expect(ws.close).toHaveBeenCalledWith(1011, "Temporary persistence error")
      expectReadyWriteDropped()
    })

    it("keeps steady-state socket open when a later ready refresh hits a transient D1 failure", async () => {
      const { durable, ws } = createConnectedMachineDO({}, { controlHeartbeat: true, lastHeartbeatAckAt: 1000 })
      mockUpsertMachineByMachineId.mockRejectedValue(
        new Error("D1_ERROR: database is locked: SQLITE_BUSY"),
      )

      await sendWsJson(durable, ws, makeReadyFrame())

      expect((ws._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
      expect(ws.close).not.toHaveBeenCalled()
      expectReadyWriteDropped()
    })

    it("retries transient SQLITE_BUSY_SNAPSHOT on ready and completes the online transition", async () => {
      await enableZeroDelayD1Retry()

      const { durable, storage, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId
        .mockRejectedValueOnce(new Error("D1_ERROR: database is locked: SQLITE_BUSY (extended: SQLITE_BUSY_SNAPSHOT)"))
        .mockResolvedValueOnce(makeMachineTransition({
          machine: { daemonVersion: "0.1.7", availableRuntimes: [{ id: "claude" }], lastSeenAt: "2026-11-02T00:00:00.000Z" },
          priorDaemonVersion: "",
          priorStatus: "offline",
        }))
      mockListBotsForMachine.mockResolvedValue([])

      await sendWsJson(durable, ws, makeReadyFrame({ runtimeReport: [{ id: "claude" }], daemonVersion: "0.1.7" }))

      expect(mockWithD1Retry).toHaveBeenCalledWith(expect.any(Function), {
        route: "ws-do:machine-ready",
        attempts: 5,
        baseDelayMs: 200,
      })
      expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(2)
      const bodies = await readStubFetchBodies<{ type: string; machine?: { id: string; status: string; daemonVersion: string } }>()
      expect(bodies).toContainEqual(expect.objectContaining({
        type: "community:machine.updated",
        machine: expect.objectContaining({ id: "cm_1", status: "online", daemonVersion: "0.1.7" }),
      }))
      expect(storage.setAlarm).toHaveBeenCalledTimes(1)
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockLogWarn).not.toHaveBeenCalledWith("ws_frame_dropped", expect.anything())
    })

    it("aborts superseded ready retry backoff and hands off in-flight online broadcast to ws2", async () => {
      const backoff = await mockFirstRetryBackoffGate(false)

      const { durable, env, store, getWebSockets, ws: ws1 } = createConnectedMachineDO()
      const dbBatchSpy = vi.spyOn(env.DB, "batch")
      const quotaPayload = [availableQuota("claude", "a".repeat(22), 10)]
      mockListBotsForMachine.mockResolvedValue([])
      mockUpsertMachineByMachineId
        .mockRejectedValueOnce(new Error("D1_ERROR: database is locked: SQLITE_BUSY"))
        .mockResolvedValueOnce(claudeTransition("0.1.7", "offline", { priorDaemonVersion: "" }))

      const ws1Ready = sendWsJson(durable, ws1, claudeReady("0.1.7", { providerQuotas: quotaPayload }))
      await backoff.entered

      const ws2 = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      getWebSockets.mockReturnValue([ws2])
      const ws2Ready = sendWsJson(durable, ws2, claudeReady("0.1.7"))
      backoff.release()
      await Promise.all([ws1Ready, ws2Ready])

      // ws1 exited during retry backoff without a 2nd D1 call, attachment write, close, or quota batch.
      expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(2)
      expect((ws1._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).not.toBe(true)
      expect(ws1.close).not.toHaveBeenCalled()
      expect((ws2._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
      expect(dbBatchSpy).not.toHaveBeenCalled()

      // Part 2: ws3's in-flight SQL flips offline->online right as offline + ws4 supersede ws3;
      // ws3 skips attachment/quotas and hands off pendingOnlinePresenceBroadcast so ws4 still broadcasts.
      mockUpsertMachineByMachineId.mockClear()
      mockStubFetch.mockClear()
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T03:00:00.000Z" }))
      const inFlightSql = mockGate<unknown>()
      const claudeSteadyMeta = {
        priorAvailableRuntimes: [{ id: "claude" }],
        priorDaemonVersion: "0.1.90",
      }
      const steadyWs4Transition = claudeTransition("0.1.90", "online", claudeSteadyMeta)
      mockUpsertMachineByMachineId
        .mockImplementationOnce(inFlightSql.enter)
        .mockResolvedValueOnce(steadyWs4Transition)

      const ws3 = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      getWebSockets.mockReturnValue([ws3])
      const ws3Ready = sendWsJson(durable, ws3, claudeReady("0.1.90", { providerQuotas: quotaPayload }))
      await inFlightSql.waitUntilCalled()

      getWebSockets.mockReturnValue([])
      const ws3Close = closeWs(durable, ws3)
      await flushMicrotasks()
      ws3.close.mockClear()

      const ws4 = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      store.set(IDENTITY_KEY, {
        userId: "u_1",
        machineId: "cm_1",
        credentialHash: "0".repeat(64),
      })
      getWebSockets.mockReturnValue([ws4])
      const ws4Ready = sendWsJson(durable, ws4, claudeReady("0.1.90"))
      inFlightSql.resolve(claudeTransition("0.1.90", "offline", claudeSteadyMeta))
      await Promise.all([ws3Ready, ws3Close, ws4Ready])

      expect((ws3._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).not.toBe(true)
      expect(ws3.close).not.toHaveBeenCalled()
      expect((ws4._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
      expect((ws4._attachment as { presenceRenewedAt?: number } | null)?.presenceRenewedAt).toEqual(
        expect.any(Number),
      )
      expect(dbBatchSpy).not.toHaveBeenCalled()
      const handoffBodies = await readStubFetchBodies<{ type: string; machine?: { id: string; status: string } }>()
      expect(handoffBodies).toContainEqual(expect.objectContaining({
        type: "community:machine.updated",
        machine: expect.objectContaining({ id: "cm_1", status: "online" }),
      }))

      // Follow-up steady-state ready on ws4 proves pendingOnlinePresenceBroadcast was cleared.
      mockStubFetch.mockClear()
      mockUpsertMachineByMachineId.mockResolvedValueOnce(steadyWs4Transition)
      await sendWsJson(durable, ws4, claudeReady("0.1.90"))
      const followUpBodies = await readStubFetchBodies<{ type?: string }>()
      expect(followUpBodies.filter((b) => b.type === "community:machine.updated")).toEqual([])
    })

    it("aborts retry backoff on latestOfflineSeq and skips 1011 close on superseded transient D1 error", async () => {
      const offlineBackoff = await mockFirstRetryBackoffGate(true)

      const { durable, env, store, getWebSockets, ws: wsOffline } = createConnectedMachineDO()
      const dbBatchSpy = vi.spyOn(env.DB, "batch")
      const quotaPayload = [availableQuota("claude", "b".repeat(22), 20)]
      mockListBotsForMachine.mockResolvedValue([])
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-28T03:05:00.000Z" }))
      mockUpsertMachineByMachineId.mockRejectedValueOnce(new Error("D1_ERROR: database is locked: SQLITE_BUSY"))

      const wsOfflineReady = sendWsJson(durable, wsOffline, claudeReady("0.1.90", { providerQuotas: quotaPayload }))
      await offlineBackoff.entered

      getWebSockets.mockReturnValue([])
      const wsOfflineClose = closeWs(durable, wsOffline)
      await flushMicrotasks()
      wsOffline.close.mockClear()
      offlineBackoff.release()
      await Promise.all([wsOfflineReady, wsOfflineClose])

      expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(1)
      expect((wsOffline._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).not.toBe(true)
      expect(wsOffline.close).not.toHaveBeenCalled()
      expect(dbBatchSpy).not.toHaveBeenCalled()

      // Part 2: superseded ready whose D1 call rejects with a transient error does not close with 1011.
      mockUpsertMachineByMachineId.mockClear()
      mockLogWarn.mockClear()
      store.set(IDENTITY_KEY, {
        userId: "u_1",
        machineId: "cm_1",
        credentialHash: "0".repeat(64),
      })
      const transientSql = mockGate<never>()
      mockUpsertMachineByMachineId
        .mockImplementationOnce(transientSql.enter)
        .mockResolvedValueOnce(claudeTransition("0.1.91", "offline", { priorDaemonVersion: "0.1.90" }))

      const wsStale = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      getWebSockets.mockReturnValue([wsStale])
      const wsStaleReady = sendWsJson(durable, wsStale, claudeReady("0.1.91"))
      await transientSql.waitUntilCalled()

      const wsFresh = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      getWebSockets.mockReturnValue([wsFresh])
      const wsFreshReady = sendWsJson(durable, wsFresh, claudeReady("0.1.91"))
      transientSql.reject(new Error("D1_ERROR: database is locked: SQLITE_BUSY"))
      await Promise.all([wsStaleReady, wsFreshReady])

      expect(wsStale.close).not.toHaveBeenCalled()
      expect((wsStale._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).not.toBe(true)
      expect((wsFresh._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
      expectReadyWriteDropped()
    })

    it.each([
      ["0.1.62", "0.1.63", false],
      ["0.1.63", "0.1.63", false],
      ["0.1.62", "0.1.63", true],
      ["0.1.63", "0.1.63", true],
    ] as const)("publishes one full online machine on ready %s to %s, owner failure=%s", async (priorDaemonVersion, daemonVersion, ownerFailure) => {
      const { durable, storage, getWebSockets, ws } = createConnectedMachineDO()
      const machine = { id: "cm_1", hostname: "host", daemonVersion, availableRuntimes: [], status: "online", lastSeenAt: "2026-11-02T00:00:00.000Z" }
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({ machine, priorDaemonVersion, priorStatus: "offline" }))
      mockListBotsForMachine.mockResolvedValue([{ id: "bot-1", name: "Bot", discriminator: "0001", description: "" }])
      mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
      if (ownerFailure) mockStubFetch.mockRejectedValueOnce(new Error("owner unavailable"))

      const frame = makeReadyFrame({ daemonVersion })
      await sendWsJson(durable, ws, frame)
      const bodies = await readStubFetchBodies<{ type?: string; op?: string; machine?: { id: string; status: string; daemonVersion: string }; userId?: string; online?: boolean }>()
      expect(bodies.filter((b) => b.type?.startsWith("community:machine."))).toEqual([
        expect.objectContaining({ type: "community:machine.updated", machine: expect.objectContaining({ id: "cm_1", status: "online", daemonVersion }) }),
      ])
      expect(bodies.filter((b) => b.type === "community:presence.update")).toEqual([expect.objectContaining({ userId: "bot-1", online: true })])
      expect(bodies.filter((b) => b.op === "replace_machine")).toEqual([expect.objectContaining({
        op: "replace_machine",
        machineId: "cm_1",
        bots: [expect.objectContaining({ botId: "bot-1", online: true, state: "idle" })],
      })])
      expect(mockListBotsForMachine).toHaveBeenCalledExactlyOnceWith({}, "cm_1")
      expect(storage.setAlarm).toHaveBeenCalledTimes(1)
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockLogWarn).not.toHaveBeenCalledWith("ws_frame_dropped", expect.anything())

      mockStubFetch.mockClear()
      mockListBotsForMachine.mockClear()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({ machine, priorDaemonVersion: daemonVersion, priorStatus: "online" }))
      const secondWs = createMachineSocket()
      getWebSockets.mockReturnValue([secondWs])
      await sendWsJson(durable, secondWs, frame)
      const steadyBodies = await readStubFetchBodies<{ type?: string; op?: string }>()
      expect(steadyBodies.filter((b) => b.type?.startsWith("community:machine."))).toEqual([])
      expect(steadyBodies.filter((b) => b.type === "community:presence.update")).toEqual([])
      expect(steadyBodies.filter((b) => b.op === "replace_machine")).toEqual([expect.objectContaining({ op: "replace_machine", machineId: "cm_1" })])
    })

    it("keeps the complete owner publication and heartbeat when bound-bot lookup fails", async () => {
      const { durable, storage, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.1.63", lastSeenAt: "2026-11-02T00:00:00.000Z" },
        priorDaemonVersion: "0.1.62",
        priorStatus: "offline",
      }))
      mockListBotsForMachine.mockRejectedValueOnce(new Error("D1 unavailable"))

      await sendWsJson(durable, ws, makeReadyFrame({ daemonVersion: "0.1.63" }))

      expect(mockStubFetch).toHaveBeenCalledTimes(1)
      const [body] = await readStubFetchBodies()
      expect(body).toMatchObject({ type: "community:machine.updated", machine: { id: "cm_1", status: "online", daemonVersion: "0.1.63" } })
      expect(mockListBotsForMachine).toHaveBeenCalledTimes(2)
      expect(storage.setAlarm).toHaveBeenCalledTimes(1)
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockLogWarn).not.toHaveBeenCalledWith("ws_frame_dropped", expect.anything())
    })

    it("replaces all bound machine bots in owned-bot-runtime on cold hibernated DO reconnect even when custom statuses leave activityChanges empty", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.1.63", lastSeenAt: "2026-11-02T00:00:00.000Z" },
        priorDaemonVersion: "0.1.63",
      }))
      // Custom-status bots are skipped by reconcileBotActivityFromRunningAgents -> activityChanges is []
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
      mockListBotsForMachine.mockResolvedValue([
        makeBotRecord("bot-custom-status", "CustomBot", "0001"),
        makeBotRecord("bot-running", "RunBot", "0002"),
      ])

      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-running"], daemonVersion: "0.1.63" }))

      expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([{
        op: "replace_machine",
        machineId: "cm_1",
        bots: [
          expectedReplaceBot("bot-custom-status", "idle"),
          expectedReplaceBot("bot-running", "working", {
            preserveExistingClones: true,
            preserveExistingContextUsage: true,
            preserveOnlineState: true,
          }),
        ],
      }])
    })

    it("aborts replace_machine without overwriting offline_machine when machine disconnects while listBotsForMachine is in flight", async () => {
      const { durable, store, getWebSockets, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.1.63", lastSeenAt: "2026-11-02T00:00:00.000Z" },
        priorDaemonVersion: "0.1.63",
        priorStatus: "offline",
      }))
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
      const botsGate = mockGate<Array<ReturnType<typeof makeBotRecord>>>()
      mockListBotsForMachine.mockImplementationOnce(botsGate.enter)

      const readyPromise = sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-1"], daemonVersion: "0.1.63" }))
      await botsGate.waitUntilCalled()

      // Machine disconnects mid-ready before listBotsForMachine resolves
      getWebSockets.mockReturnValue([])
      const closePromise = closeWs(durable, ws, 1006, "disconnect")
      await flushMicrotasks()
      botsGate.resolve([makeBotRecord("bot-1")])
      await Promise.all([readyPromise, closePromise])

      const runtimeOps = (await readStubFetchBodies<{ op?: string }>("/owned-bot-runtime")).map((b) => b.op)
      expect(runtimeOps).not.toContain("replace_machine")
      expect(store.has(HANDLE_KEY)).toBe(false)
    })

    it("emits machine.updated for status or lastError drift and emits nothing for steady metadata", async () => {
      const { durable, ws } = createConnectedMachineDO()
      const baseMachine = {
        id: "cm_1",
        hostname: "host",
        availableRuntimes: [{ id: "codex", version: "1", status: "unhealthy", lastError: "ENOENT" }],
        status: "online",
        lastSeenAt: "2026-08-08T00:00:00.000Z",
      }
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: baseMachine,
        priorAvailableRuntimes: [{ id: "codex", version: "1", status: "healthy" }],
        priorDaemonVersion: "",
      }))

      const driftFrame = makeReadyFrame({
        runtimeReport: [{ id: "codex", version: "1", status: "unhealthy", lastError: "ENOENT" }],
      })
      await sendWsJson(durable, ws, driftFrame)

      const driftBodies = await readStubFetchBodies<{ type?: string }>()
      expect(driftBodies.filter((body) => body.type === "community:machine.updated")).toHaveLength(1)
      expect(driftBodies.filter((body) => body.type === "community:machine.status")).toHaveLength(0)

      mockStubFetch.mockClear()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: baseMachine,
        priorLastSeenAt: "2026-08-08T00:00:00.000Z",
        priorAvailableRuntimes: baseMachine.availableRuntimes,
        priorDaemonVersion: "",
      }))

      await sendWsJson(durable, ws, driftFrame)

      expect(await readStubFetchCalls("/community-broadcast")).toHaveLength(0)
    })

    it("emits machine.updated when daemonVersion alone changes", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.1.7" },
        priorDaemonVersion: "0.1.6",
      }))

      await sendWsJson(durable, ws, makeReadyFrame({ daemonVersion: "0.1.7" }))

      const bodies = await readStubFetchBodies<{ type?: string; machine?: { daemonVersion?: string } }>()
      expect(bodies.filter((body) => body.type === "community:machine.updated")).toHaveLength(1)
      expect(bodies.find((body) => body.type === "community:machine.updated")?.machine?.daemonVersion).toBe("0.1.7")
    })

    it("rejects ready frames with a malformed deviceFingerprint", async () => {
      const { durable, ws } = createConnectedMachineDO()

      await sendWsJson(
        durable,
        ws,
        makeReadyFrame({ deviceFingerprint: "not-a-valid-sha256-hex" }, { allowInvalid: true }),
        { allowInvalid: true },
      )

      expect(mockUpsertMachineByMachineId).not.toHaveBeenCalled()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("prevents clearRuntimeErrorOverlay from overwriting mid-flight runtime error frames to absent", async () => {
      let resolveFirstGet!: (value: unknown) => void
      let getCalls = 0
      const deletedKeys: string[] = []
      const storageData = new Map<string, unknown>()
      const ctx = {
        storage: {
          get: vi.fn(async (key: string) => {
            if (key === RUNTIME_ERROR_KEY) {
              getCalls += 1
              if (getCalls === 1) return await new Promise((resolve) => { resolveFirstGet = resolve })
            }
            return storageData.get(key)
          }),
          delete: vi.fn(async (key: string) => {
            deletedKeys.push(key)
            return storageData.delete(key)
          }),
        },
      } as unknown as DurableObjectState
      const context = { ctx, env: {}, log: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() } } as any

      // Start clear while storage.get is paused in flight
      const firstClear = clearRuntimeErrorOverlay(context)
      // Mid-flight: handleSessionErrorFrame writes runtime error and bumps generation to "present"
      storageData.set(RUNTIME_ERROR_KEY, { code: "boom" })
      markRuntimeErrorOverlayPresence(ctx, "present")

      // Now the stale in-flight storage.get resolves undefined
      resolveFirstGet(undefined)
      await firstClear

      // A subsequent clearRuntimeErrorOverlay MUST NOT short-circuit on stale "absent" cache — it must delete the overlay!
      await clearRuntimeErrorOverlay(context)
      expect(deletedKeys).toEqual([RUNTIME_ERROR_KEY])
      expect(storageData.has(RUNTIME_ERROR_KEY)).toBe(false)
    })

    it("keeps an idle resident bot idle and a working bot working (with clones) across ready quota resends, including legacy daemons", async () => {
      const { INTERNAL_USER_TARGET_HEADER } = await import("../internal-user-broadcast")
      await withOwnedBotRuntimeStub(async (userContext) => {
        const { durable, ws } = createConnectedMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
          machine: { daemonVersion: "0.1.78", lastSeenAt: "2026-12-19T00:00:00.000Z" },
          priorDaemonVersion: "0.1.78",
          priorStatus: "online",
        }))
        mockListBotsForMachine.mockResolvedValue([
          makeBotRecord("bot-idle", "IdleBot", "0001"),
          makeBotRecord("bot-working", "WorkBot", "0002"),
        ])
        mockGetBotBinding.mockResolvedValue(ACTIVE_CLAUDE_BINDING)
        mockGetProfile.mockResolvedValue(IDLE_STATUS)
        mockGetFriendUserIds.mockResolvedValue([])

        const activeClone = {
          handle: "WorkBot#0002#1234",
          purpose: "Running task",
          status: "working" as const,
          createdAt: "2026-12-19T00:00:00.000Z",
          workingSince: "2026-12-19T00:00:05.000Z",
          model: "gpt-5.4",
        }
        const expectedSanitizedClone = expect.objectContaining({
          purpose: "Running task",
          status: "working",
          createdAt: "2026-12-19T00:00:00.000Z",
          workingSince: "2026-12-19T00:00:05.000Z",
          model: "gpt-5.4",
        })
        // 0. Initial ready transitions socket into steady-state (controlHeartbeat: true).
        await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [], daemonVersion: "0.1.78" }))
        // 1. Live activity sets bot-idle -> idle (with an idle clone) and bot-working -> working (with an active clone).
        const idleClone = {
          handle: "IdleBot#0001#9999",
          purpose: "Bound thread",
          status: "idle" as const,
          createdAt: "2026-12-19T00:00:00.000Z",
        }
        const expectedIdleBot = {
          online: true,
          state: "idle",
          clones: [expect.objectContaining({ purpose: "Bound thread" })],
        }
        const expectBot = (botId: string, expected: Record<string, unknown>) =>
          expect(userContext.ownedBotRuntime.byBotId.get(botId)).toMatchObject(expected)
        const expectedWorkingBot = { online: true, state: "working", clones: [expectedSanitizedClone] }
        const idleEmpty = { online: true, state: "idle", clones: [] }
        const workingEmpty = { online: true, state: "working", clones: [] }

        await sendAgentActivity(durable, ws, "bot-idle", "idle", { clones: [idleClone] })
        await sendAgentActivity(durable, ws, "bot-working", "running", { clones: [activeClone] })
        expectBot("bot-idle", expectedIdleBot)
        expectBot("bot-working", expectedWorkingBot)

        // 2. Old-daemon steady-state ready resend preserves idle bot's clone & keeps working bot working with clones.
        await sendWsJson(durable, ws, makeReadyFrame({
          runningAgents: ["bot-idle", "bot-working"],
          daemonVersion: "0.1.78",
        }))
        expectBot("bot-idle", expectedIdleBot)
        expectBot("bot-working", expectedWorkingBot)

        // 3. New-daemon steady-state ready resend keeps idle & working clones intact.
        await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-working"], daemonVersion: "0.1.79" }))
        expectBot("bot-idle", expectedIdleBot)
        expectBot("bot-working", expectedWorkingBot)

        // 3b. Fresh-socket reconnect preserves running bots' clones while clearing non-running bots' stale state.
        const freshWs = createMachineSocket({
          userId: "u_owner",
          machineId: "cm_1",
          credentialHash: "hash_1",
          authenticated: true,
        })
        await sendWsJson(durable, freshWs, makeReadyFrame({
          runningAgents: ["bot-working"],
          daemonVersion: "0.1.79",
        }))
        expectBot("bot-idle", idleEmpty)
        expectBot("bot-working", expectedWorkingBot)

        // 4. Cold reconnect after machine offline still restores bot-working to working and bot-idle to idle.
        const offlineResp = await handleOwnedBotRuntimeRequest(
          userContext as any,
          new Request("http://internal/owned-bot-runtime", {
            method: "POST",
            headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_owner" },
            body: JSON.stringify({ op: "offline_machine", machineId: "cm_1" }),
          }),
        )
        expect(offlineResp.status).toBe(200)
        expectBot("bot-working", { online: false, state: "offline", clones: [] })
        await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-working"], daemonVersion: "0.1.79" }))
        expectBot("bot-idle", idleEmpty)
        expectBot("bot-working", workingEmpty)
      })
    })

    it("forwards valid machine_update_status frames as standalone WS_EVENTS.MACHINE_UPDATE_STATUS and drops invalid or stale-epoch frames", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({ machine: { id: "cm_1" } }))

      await sendWsJson(durable, ws, {
        type: "machine_update_status",
        phase: "failed",
        code: "permission_denied",
      })

      const bodies = await readStubFetchBodies<{ type?: string; machineId?: string; phase?: string; code?: string; schemaVersion?: number }>()
      expect(bodies).toContainEqual({
        type: "community:machine.update_status",
        machineId: "cm_1",
        phase: "failed",
        code: "permission_denied",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })

      // Invalid/unlisted code or extra field is rejected strictly.
      mockStubFetch.mockClear()
      await sendWsJson(durable, ws, {
        type: "machine_update_status",
        phase: "failed",
        code: "raw_stderr_leak",
      }, { allowInvalid: true })
      await sendWsJson(durable, ws, {
        type: "machine_update_status",
        phase: "failed",
        code: "permission_denied",
        stderr: "/Users/secret",
      }, { allowInvalid: true })
      expect(mockStubFetch).not.toHaveBeenCalled()

      // Stale epoch drops frame without notifying owner.
      mockTouchMachineHeartbeat.mockResolvedValueOnce(null)
      await sendWsJson(durable, ws, {
        type: "machine_update_status",
        phase: "rolled_back",
        code: "rollback_ready",
      })
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("tracks accounts-v1 capability from ready frames and relays accounts_result frames to the owner User DO", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({ machine: { id: "cm_1" } }))
      await sendWsJson(durable, ws, makeReadyFrame({ capabilities: ["control-heartbeat-v1", "accounts-v1"] }))
      expect(ws.deserializeAttachment()).toMatchObject({ accounts: true })

      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({ machine: { id: "cm_1" } }))
      await sendWsJson(durable, ws, makeReadyFrame({ capabilities: ["control-heartbeat-v1"] }))
      expect(ws.deserializeAttachment()).toMatchObject({ accounts: false })

      mockStubFetch.mockClear()
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({ machine: { id: "cm_1" } }))
      const snapshot = {
        revision: 1,
        pools: [
          {
            poolId: "codex",
            activeAccountId: "acct_1",
            autoSwitchEnabled: false,
            switchThresholdPercent: 10,
            accounts: [{ id: "acct_1", label: "Main", isDefault: true, order: 0, status: "ready" }],
          },
        ],
      }
      await sendWsJson(durable, ws, { type: "accounts_result", snapshot })

      const bodies = await readStubFetchBodies<{ type?: string; machineId?: string; snapshot?: unknown; schemaVersion?: number }>()
      expect(bodies).toContainEqual({
        type: "community:machine_accounts",
        machineId: "cm_1",
        snapshot,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
    })

    it("serializes ready vs agent_activity on reconnect and steady-state so slow ready never wipes newer clones, contextUsage, or working state", async () => {
      const { durable, ws } = createConnectedMachineDO(
        { userId: "u_owner", machineId: "cm_1", credentialHash: "hash_sync" },
        { userId: "u_owner", machineId: "cm_1", credentialHash: "hash_sync", authenticated: true },
      )
      mockGetBotBinding.mockResolvedValue(ACTIVE_CLAUDE_BINDING)
      mockGetProfile.mockResolvedValue(NULL_STATUS)
      mockListBotsForMachine.mockResolvedValue([
        makeBotRecord("bot-1", "Bot1", "0001"),
        makeBotRecord("bot-2", "Bot2", "0002"),
      ])

      await withOwnedBotRuntimeStub(async (userContext) => {
        const readyResult = (priorStatus: "online" | "offline") => makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.1.95" },
          priorStatus,
        })
        const clone = {
          handle: "Bot1#0001#1234",
          purpose: "Active task",
          status: "working" as const,
          createdAt: "2026-12-27T00:00:00.000Z",
          channelId: "ch_side_1",
        }
        // 1. Reconnect race: slow cold ready followed immediately by agent_activity (clones + contextUsage + running)
        const coldGate = mockGate<unknown>()
        mockUpsertMachineByMachineId.mockImplementationOnce(coldGate.enter)
        const coldReadyP = sendWsJson(durable, ws, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.1.95",
        }))
        const activityP = sendAgentActivity(durable, ws, "bot-1", "running", {
          mainState: "running",
          clones: [clone],
          contextUsage: { used: 42_000, limit: 200_000 },
        })
        await coldGate.waitUntilCalled()
        coldGate.resolve(readyResult("offline"))
        await Promise.all([coldReadyP, activityP])

        expect(userContext.ownedBotRuntime.byBotId.get("bot-1")).toMatchObject({
          online: true,
          state: "working",
          clones: [expect.objectContaining({ id: "ch_side_1", purpose: "Active task", status: "working" })],
        })
        expect(userContext.ownedBotRuntime.contextUsageByBotId.get("bot-1")).toEqual({ used: 42_000, limit: 200_000 })

        // 2. Steady-state race: slow ready with runningMainAgents: [] arrives while bot-1 emits newer agent_activity -> no working->idle clobber
        mockReconcileBotActivityFromRunningAgents.mockClear()
        const steadyGate = mockGate<unknown>()
        mockUpsertMachineByMachineId.mockImplementationOnce(steadyGate.enter)
        const steadyReadyP = sendWsJson(durable, ws, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.1.95",
        }))
        const newerActivityP = sendAgentActivity(durable, ws, "bot-1", "running", {
          mainState: "running",
          clones: [clone],
          contextUsage: { used: 50_000, limit: 200_000 },
        })
        await steadyGate.waitUntilCalled()
        steadyGate.resolve(readyResult("online"))
        await Promise.all([steadyReadyP, newerActivityP])

        expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", ["bot-1"])
        expect(userContext.ownedBotRuntime.byBotId.get("bot-1")).toMatchObject({
          online: true,
          state: "working",
          clones: [expect.objectContaining({ id: "ch_side_1" })],
        })
        expect(userContext.ownedBotRuntime.contextUsageByBotId.get("bot-1")).toEqual({ used: 50_000, limit: 200_000 })

        // 3. Superseded ready #1 skips reconcile + replace_machine when ready #2 is already queued
        mockReconcileBotActivityFromRunningAgents.mockClear()
        const firstGate = mockGate<unknown>()
        mockUpsertMachineByMachineId
          .mockImplementationOnce(firstGate.enter)
          .mockResolvedValueOnce(readyResult("online"))
        const r1 = sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [], runningMainAgents: [] }))
        const r2 = sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-2"], runningMainAgents: ["bot-2"] }))
        await firstGate.waitUntilCalled()
        firstGate.resolve(readyResult("online"))
        await Promise.all([r1, r2])

        expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledTimes(1)
        expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", ["bot-2"])
        expect(userContext.ownedBotRuntime.byBotId.get("bot-2")).toMatchObject({ online: true, state: "working" })
      })
    })

    it("uses runningMainAgents to keep clone-only working bots idle on main while preserving D1 activity reconciliation", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", daemonVersion: "0.1.95" },
        priorStatus: "offline",
      }))
      mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
      mockListBotsForMachine.mockResolvedValueOnce([
        makeBotRecord("bot-main", "MainBot", "0001"),
        makeBotRecord("bot-clone-only", "CloneBot", "0002"),
      ])

      await sendWsJson(durable, ws, makeReadyFrame({
        runningAgents: ["bot-main", "bot-clone-only"],
        runningMainAgents: ["bot-main"],
        daemonVersion: "0.1.95",
      }))

      // D1 reconciliation still sees both in runningAgents so clone-only preset is not cleared
      expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(
        expect.anything(),
        "cm_1",
        ["bot-main", "bot-clone-only"],
      )
      // User DO replace_machine uses runningMainAgents so bot-clone-only stays main=idle
      expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([{
        op: "replace_machine",
        machineId: "cm_1",
        bots: [
          expectedReplaceBot("bot-main", "working"),
          expectedReplaceBot("bot-clone-only", "idle"),
        ],
      }])
    })

    it(
      "P1-2: preserves clones and contextUsage on same-machine reconnect ready while clearing on offline/new machine",
      async () => {
      const userDo = createDO()
      const browserWs = createMockWebSocket()
      browserWs.serializeAttachment({
        type: "user",
        authenticated: true,
        userId: "u_1",
        sessionId: "sess-browser",
        sessionValidUntil: Date.now() + 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
      const sdkWs = createMockWebSocket()
      sdkWs.serializeAttachment({
        type: "user",
        authenticated: true,
        userId: "u_1",
        sessionId: `${SDK_WS_SESSION_PREFIX}code_1`,
        sessionValidUntil: Date.now() + 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
      userDo.getWebSockets.mockReturnValue([browserWs, sdkWs])

      const workingClone = {
        id: "c_0123456789abcdef",
        purpose: "Sidechat task",
        status: "working" as const,
        createdAt: "2026-12-29T10:00:00.000Z",
        workingSince: "2026-12-29T10:01:00.000Z",
      }
      await userDo.durable.fetch(new Request("http://internal/owned-bot-runtime", {
        method: "POST",
        headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_1" },
        body: JSON.stringify({
          op: "upsert_bot",
          botId: "bot-clone-only",
          machineId: "cm_1",
          online: true,
          state: "idle",
          clones: [workingClone],
          contextUsage: { used: 42_000, limit: 200_000 },
        }),
      }))
      browserWs.send.mockClear()
      sdkWs.send.mockClear()

      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/owned-bot-runtime") {
          return userDo.durable.fetch(req)
        }
        return new Response("ok")
      })

      try {
        // 1. Same online machine reconnects on a fresh WS socket and sends ready before resyncActivities().
        const machineDo = createConnectedMachineDO()
        const reconnectWs = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
        machineDo.getWebSockets.mockReturnValue([reconnectWs])
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValueOnce([
          { id: "bot-clone-only", name: "CloneBot", discriminator: "0001", description: "" },
        ])

        await sendWsJson(machineDo.durable, reconnectWs, makeReadyFrame({
          runningAgents: ["bot-clone-only"],
          runningMainAgents: [],
          daemonVersion: "0.2.0",
        }))

        // Zero transient idle/empty-clones or null contextUsage broadcasts emitted to browser or SDK.
        expect(browserWs.send).not.toHaveBeenCalled()
        expect(sdkWs.send).not.toHaveBeenCalled()

        // Resync confirms both working clone and contextUsage survived intact.
        await sendWsJson(userDo.durable, browserWs, {
          type: "community:bot.runtime_resync",
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        })
        await flushAsyncWork()
        const browserFrames = readSentFrames(browserWs)
        expect(browserFrames).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_SNAPSHOT,
          bots: [expect.objectContaining({
            botId: "bot-clone-only",
            machineId: "cm_1",
            online: true,
            state: "idle",
            clones: [workingClone],
          })],
        }))
        expect(browserFrames).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_CONTEXT_USAGE,
          snapshot: true,
          bots: [{ botId: "bot-clone-only", contextUsage: { used: 42_000, limit: 200_000 } }],
        }))

        // 2. Same machine reconnecting after offline (priorStatus: "offline", e.g. missed offline_machine)
        //    clears stale pre-offline clones & contextUsage cleanly.
        browserWs.send.mockClear()
        sdkWs.send.mockClear()
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "offline",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValueOnce([
          { id: "bot-clone-only", name: "CloneBot", discriminator: "0001", description: "" },
        ])

        const offlineReconnectWs = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
        machineDo.getWebSockets.mockReturnValue([offlineReconnectWs])
        await sendWsJson(machineDo.durable, offlineReconnectWs, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.2.0",
        }))

        const offlineClearedBrowserFrames = readSentFrames(browserWs)
        expect(offlineClearedBrowserFrames).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({
            botId: "bot-clone-only",
            machineId: "cm_1",
            online: true,
            state: "idle",
            clones: [],
          })],
        }))
        expect(offlineClearedBrowserFrames).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_CONTEXT_USAGE,
          bots: [{ botId: "bot-clone-only", contextUsage: null }],
        }))
        expect(readSentFrames(sdkWs)).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({
            botId: "bot-clone-only",
            machineId: "cm_1",
            online: true,
            state: "idle",
            clones: [],
          })],
        }))

        // Re-seed working clone & contextUsage on cm_1 before verifying different-machine takeover.
        await userDo.durable.fetch(new Request("http://internal/owned-bot-runtime", {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_1" },
          body: JSON.stringify({
            op: "upsert_bot",
            botId: "bot-clone-only",
            machineId: "cm_1",
            online: true,
            state: "idle",
            clones: [workingClone],
            contextUsage: { used: 42_000, limit: 200_000 },
          }),
        }))

        // 3. Different machine (sameOnlineMachine === false) clears stale clones & contextUsage cleanly.
        browserWs.send.mockClear()
        sdkWs.send.mockClear()
        const newMachineDo = createConnectedMachineDO({ machineId: "cm_2" })
        const newMachineWs = createMachineSocket({ userId: "u_1", machineId: "cm_2", authenticated: true })
        newMachineDo.getWebSockets.mockReturnValue([newMachineWs])
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_2", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "offline",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValueOnce([
          { id: "bot-clone-only", name: "CloneBot", discriminator: "0001", description: "" },
        ])

        await sendWsJson(newMachineDo.durable, newMachineWs, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.2.0",
        }))

        const clearedBrowserFrames = readSentFrames(browserWs)
        expect(clearedBrowserFrames).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({
            botId: "bot-clone-only",
            machineId: "cm_2",
            online: true,
            state: "idle",
            clones: [],
          })],
        }))
        expect(clearedBrowserFrames).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_CONTEXT_USAGE,
          bots: [{ botId: "bot-clone-only", contextUsage: null }],
        }))
        expect(readSentFrames(sdkWs)).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({
            botId: "bot-clone-only",
            machineId: "cm_2",
            online: true,
            state: "idle",
            clones: [],
          })],
        }))
      } finally {
        mockStubFetch.mockReset().mockResolvedValue(new Response("ok"))
      }
    })

    it("fences stale in-flight agent_activity after webSocketClose so offline machines are never resurrected", async () => {
      const { durable, ws, getWebSockets } = createConnectedMachineDO()
      const bindingGate = mockGate<{ machineId: string; runtime: string; isActive?: boolean } | null>()
      mockGetBotBinding.mockImplementationOnce(bindingGate.enter)
      mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-27T00:00:00.000Z" }))
      mockListBotsForMachine.mockResolvedValueOnce([])

      const activityP = sendAgentActivity(durable, ws, "bot-1", "running")
      await bindingGate.waitUntilCalled()

      // Machine disconnects while agent_activity is suspended in D1 binding lookup
      getWebSockets.mockReturnValue([])
      const closePromise = closeWs(durable, ws, 1006, "dropped")
      await flushMicrotasks()
      mockStubFetch.mockClear()
      mockUpdateProfile.mockClear()

      // Even if a replacement socket ws2 reconnects before old ws1's D1 call resolves, old ws1 stays fenced!
      const ws2 = createMachineSocket()
      getWebSockets.mockReturnValue([ws2])
      bindingGate.resolve(ACTIVE_CLAUDE_BINDING)
      await Promise.all([activityP, closePromise])

      expect(mockUpdateProfile).not.toHaveBeenCalled()
      expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([])
    })

    it("fences stale ready across storage.put(HANDLE_KEY) close and does not let expired alarm fence a newly connected ws2", async () => {
      // 1. ws1 ready closes during storage.put(HANDLE_KEY) -> recovers cleanly without replace_machine or online publish
      {
        const { durable, ws, store, storage, getWebSockets } = createConnectedMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.1.95" },
          priorStatus: "offline",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValueOnce([makeBotRecord("bot-1")])
        mockMarkMachineOffline.mockResolvedValueOnce(makeOfflineRow({ lastSeenAt: "2026-12-27T00:00:00.000Z" }))
        const handlePutGate = interceptStoragePut(storage, store, HANDLE_KEY, false)

        const readyP = sendWsJson(durable, ws, makeReadyFrame({
          runningAgents: ["bot-1"],
          runningMainAgents: ["bot-1"],
        }))
        await handlePutGate.waitUntilHit()

        getWebSockets.mockReturnValue([])
        const closeP = closeWs(durable, ws, 1006, "dropped")
        await flushMicrotasks()
        mockStubFetch.mockClear()
        handlePutGate.release()
        await Promise.all([readyP, closeP])

        expect(store.has(HANDLE_KEY)).toBe(false)
        const runtimeOps = (await readStubFetchBodies<{ op?: string }>("/owned-bot-runtime")).map((b) => b.op)
        expect(runtimeOps).not.toContain("replace_machine")
        expect(runtimeOps).toContain("offline_machine")
        expect((await readStubFetchBodies<{ type?: string }>()).some(
          (b) => b.type === "community:machine.updated",
        )).toBe(false)
      }

      // 2. Expired ws1 alarm when ws2 is ALREADY live does NOT advance latestOfflineSeq past live ws2's activity
      {
        vi.spyOn(Date, "now").mockReturnValue(20_000_000)
        const { durable, ws: ws1, getWebSockets } = createConnectedMachineDO(
          { credentialHash: "hash" },
          { controlHeartbeat: true, lastHeartbeatAckAt: 19_800_000 },
        )
        const ws2 = createMachineSocket({ controlHeartbeat: true, lastHeartbeatAckAt: 20_000_000 })
        getWebSockets.mockReturnValue([ws1, ws2])
        mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition())
        mockGetBotBinding.mockResolvedValueOnce(ACTIVE_CLAUDE_BINDING)
        mockGetProfile.mockResolvedValueOnce(NULL_STATUS)

        await durable.alarm()
        mockStubFetch.mockClear()
        await sendAgentActivity(durable, ws2, "bot-1", "running")
        expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([expect.objectContaining({
          op: "upsert_bot",
          botId: "bot-1",
          online: true,
          state: "working",
        })])
      }
    })

    it("retries listBotsForMachine and recovers failed replace_machine on heartbeat alarm", async () => {
      await enableZeroDelayD1Retry()

      // 1. Transient D1 error in listBotsForMachine retries via withD1Retry and completes ready cleanly.
      {
        const { durable, ws } = createConnectedMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { daemonVersion: "0.1.95", lastSeenAt: "2026-12-28T14:50:00.000Z" },
          priorStatus: "offline",
          priorDaemonVersion: "0.1.95",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine
          .mockRejectedValueOnce(new Error("D1_ERROR: database is locked: SQLITE_BUSY"))
          .mockResolvedValueOnce([makeBotRecord("bot-1")])

        await sendWsJson(durable, ws, makeReadyFrame({ daemonVersion: "0.1.95" }))

        expect(mockListBotsForMachine).toHaveBeenCalledTimes(2)
        expect((ws._attachment as { presenceRenewedAt?: number } | null)?.presenceRenewedAt).toEqual(
          expect.any(Number),
        )
      }

      // 2. Transient 503 on replace_machine during ready logs warning, skips presenceRenewedAt,
      //    and marks pendingOwnedBotRuntimeSync so the next heartbeat alarm recovers owned-bot-runtime.
      {
        const { durable, ws } = createConnectedMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { daemonVersion: "0.1.95", lastSeenAt: "2026-12-28T14:51:00.000Z" },
          priorStatus: "offline",
          priorDaemonVersion: "0.1.95",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
        mockListBotsForMachine.mockResolvedValue([makeBotRecord("bot-1")])
        mockLogWarn.mockClear()
        let failRuntime = true
        mockStubFetch.mockImplementation(async (req: Request) => {
          if (failRuntime && new URL(req.url).pathname === "/owned-bot-runtime") {
            return new Response("unavailable", { status: 503 })
          }
          return new Response("ok")
        })

        await sendWsJson(durable, ws, makeReadyFrame({ daemonVersion: "0.1.95" }))

        expect(mockLogWarn).toHaveBeenCalledWith(
          "machine_ready_owned_bot_runtime_failed",
          expect.objectContaining({ machineId: "cm_1", userId: "u_1" }),
        )
        expect((ws._attachment as { presenceRenewedAt?: number } | null)?.presenceRenewedAt).toBeUndefined()

        // First alarm hits transient D1 errors on listBotsForMachine -> stays fail-open,
        // emits no owned-bot-runtime update, leaves presenceRenewedAt unset, and retries next alarm.
        failRuntime = false
        mockStubFetch.mockClear()
        mockListBotsForMachine
          .mockRejectedValueOnce(new Error("D1_TEMP"))
          .mockRejectedValueOnce(new Error("D1_TEMP"))
        mockOnlineHeartbeat("2026-12-28T14:51:20.000Z")
        await durable.alarm()
        expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([])
        expect((ws._attachment as { presenceRenewedAt?: number } | null)?.presenceRenewedAt).toBeUndefined()

        // Next heartbeat alarm retries replace_machine and stamps presenceRenewedAt once D1 + User DO recover.
        mockStubFetch.mockClear()
        mockOnlineHeartbeat("2026-12-28T14:51:30.000Z")
        await durable.alarm()
        const recoveredBodies = await readStubFetchBodies<{ op?: string; bots?: Array<{ botId: string }> }>(
          "/owned-bot-runtime",
        )
        expect(recoveredBodies).toContainEqual(expect.objectContaining({
          op: "replace_machine",
          bots: [expect.objectContaining({ botId: "bot-1", online: true, state: "idle" })],
        }))
        expect((ws._attachment as { presenceRenewedAt?: number } | null)?.presenceRenewedAt).toEqual(
          expect.any(Number),
        )
      }
    })

    it(
      "P1-2 & P2-2: clears ghost working clones, stale contextUsage, and wakeTyping on <60s reconnect & steady ready",
      async () => {
      const userDo = createDO()
      const browserWs = createMockWebSocket()
      browserWs.serializeAttachment({
        type: "user",
        authenticated: true,
        userId: "u_1",
        sessionId: "sess-browser",
        sessionValidUntil: Date.now() + 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
      const sdkWs = createMockWebSocket()
      sdkWs.serializeAttachment({
        type: "user",
        authenticated: true,
        userId: "u_1",
        sessionId: `${SDK_WS_SESSION_PREFIX}code_1`,
        sessionValidUntil: Date.now() + 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
      userDo.getWebSockets.mockReturnValue([browserWs, sdkWs])

      const workingClone = {
        id: "c_work_1",
        purpose: "Ghost working clone",
        status: "working" as const,
        createdAt: "2026-12-29T10:00:00.000Z",
        workingSince: "2026-12-29T10:01:00.000Z",
      }
      const idleClone = {
        id: "c_idle_1",
        purpose: "Live idle clone",
        status: "idle" as const,
        createdAt: "2026-12-29T10:00:00.000Z",
      }
      const seedBotRuntime = async (clones: Array<typeof workingClone | typeof idleClone>) => {
        await userDo.durable.fetch(new Request("http://internal/owned-bot-runtime", {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_1" },
          body: JSON.stringify({
            op: "upsert_bot",
            botId: "bot-ghost",
            machineId: "cm_1",
            online: true,
            state: "idle",
            clones,
            contextUsage: { used: 42_000, limit: 200_000 },
          }),
        }))
      }
      await seedBotRuntime([workingClone])

      const typingStops: Array<{ url: string; body: Record<string, unknown> }> = []
      mockStubFetch.mockImplementation(async (req: Request) => {
        const pathname = new URL(req.url).pathname
        if (pathname === "/owned-bot-runtime") return userDo.durable.fetch(req)
        if (pathname === "/room/typing") {
          typingStops.push({ url: req.url, body: (await req.json()) as Record<string, unknown> })
        }
        return new Response("ok")
      })

      try {
        // 1. <60s crash/restart reconnect: priorStatus stays "online", new socket (isSteadyStateReady=false)
        //    sends ready({ runningAgents: [], runningMainAgents: [] }) -> clears ghost clones & contextUsage
        //    AND reconciles wakeTyping with TYPING_STOP.
        const machineDo = createConnectedMachineDO()
        await machineDo.durable.fetch(new Request("http://internal/forward-agent-wake", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "agent:wake",
            agentId: "bot-ghost",
            launchId: "l_1",
            unreadNotice: { channelId: "ch_1", channel: "/s/c", latestSeq: 1 },
          }),
        }))
        typingStops.length = 0
        browserWs.send.mockClear()
        sdkWs.send.mockClear()

        const freshWs = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
        machineDo.getWebSockets.mockReturnValue([freshWs])
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValueOnce([
          { id: "bot-ghost", name: "Ghost", discriminator: "0001", description: "" },
        ])
        await sendWsJson(machineDo.durable, freshWs, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.2.0",
        }))

        expect(readSentFrames(browserWs)).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({ botId: "bot-ghost", online: true, state: "idle", clones: [] })],
        }))
        expect(readSentFrames(browserWs)).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_CONTEXT_USAGE,
          bots: [{ botId: "bot-ghost", contextUsage: null }],
        }))
        expect(readSentFrames(sdkWs)).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({ botId: "bot-ghost", online: true, state: "idle", clones: [] })],
        }))
        expect(typingStops).toContainEqual(expect.objectContaining({
          body: expect.objectContaining({
            event: expect.objectContaining({
              type: WS_EVENTS.TYPING_STOP,
              channelId: "ch_1",
              userId: "bot-ghost",
            }),
          }),
        }))

        // 2. Steady-state ready (isSteadyStateReady=true) with runningAgents: [] drops ghost working clones
        //    while preserving genuinely idle clones and contextUsage.
        await seedBotRuntime([workingClone, idleClone])
        browserWs.send.mockClear()
        sdkWs.send.mockClear()
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValueOnce([
          { id: "bot-ghost", name: "Ghost", discriminator: "0001", description: "" },
        ])
        await sendWsJson(machineDo.durable, freshWs, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.2.0",
        }))

        expect(readSentFrames(browserWs)).toEqual([expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({
            botId: "bot-ghost",
            online: true,
            state: "idle",
            clones: [idleClone],
          })],
        })])
        expect(readSentFrames(sdkWs)).toEqual([expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({ botId: "bot-ghost", online: true, state: "idle", clones: [] })],
        })])

        // 3. Ready with bot in runningAgents (clone working) but NOT in runningMainAgents stops main-only
        //    wakeTyping while keeping clone channel typing active.
        await machineDo.durable.fetch(new Request("http://internal/forward-agent-wake", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "agent:wake",
            agentId: "bot-ghost",
            launchId: "l_main_only",
            unreadNotice: { channelId: "ch_main", channel: "/s/main", latestSeq: 2 },
          }),
        }))
        mockGetBotBinding.mockResolvedValueOnce({ machineId: "cm_1", runtime: "claude", isActive: true })
        mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
        await sendWsJson(machineDo.durable, freshWs, {
          type: "agent_activity",
          agentId: "bot-ghost",
          state: "running",
          mainState: "running",
          clones: [{
            handle: "Ghost#0001#1111",
            purpose: "Clone",
            status: "working",
            createdAt: "2026-12-29T10:00:00.000Z",
            channelId: "ch_clone",
          }],
        })
        typingStops.length = 0
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValueOnce([
          { id: "bot-ghost", name: "Ghost", discriminator: "0001", description: "" },
        ])
        await sendWsJson(machineDo.durable, freshWs, makeReadyFrame({
          runningAgents: ["bot-ghost"],
          runningMainAgents: [],
          daemonVersion: "0.2.0",
        }))
        expect(typingStops).toContainEqual(expect.objectContaining({
          body: expect.objectContaining({
            event: expect.objectContaining({
              type: WS_EVENTS.TYPING_STOP,
              channelId: "ch_main",
              userId: "bot-ghost",
            }),
          }),
        }))

        // 4. WS-DO P2-A: main-channel ghost typing with state.mainWorking=false (wake arrived before any
        //    agent_activity) is unconditionally cleared when runningMainAgents excludes the bot.
        await machineDo.durable.fetch(new Request("http://internal/forward-agent-wake", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "agent:wake",
            agentId: "bot-ghost",
            launchId: "l_main_ghost_no_activity",
            unreadNotice: { channelId: "ch_main_unreported", channel: "/s/main2", latestSeq: 3 },
          }),
        }))
        typingStops.length = 0
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValueOnce([
          { id: "bot-ghost", name: "Ghost", discriminator: "0001", description: "" },
        ])
        await sendWsJson(machineDo.durable, freshWs, makeReadyFrame({
          runningAgents: ["bot-ghost"],
          runningMainAgents: [],
          daemonVersion: "0.2.0",
        }))
        expect(typingStops).toContainEqual(expect.objectContaining({
          body: expect.objectContaining({
            event: expect.objectContaining({
              type: WS_EVENTS.TYPING_STOP,
              channelId: "ch_main_unreported",
              userId: "bot-ghost",
            }),
          }),
        }))

        // 5. WS-DO P1-A: concurrent /forward-agent-wake arriving while ready awaits D1 has wakeSeq > readyWakeSeq
        //    and MUST NOT be cancelled by reconcileWakeTypingFromReady, while pre-ready wakeSeq <= readyWakeSeq IS stopped.
        await machineDo.durable.fetch(new Request("http://internal/forward-agent-wake", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "agent:wake",
            agentId: "bot-ghost",
            launchId: "l_pre_ready",
            unreadNotice: { channelId: "ch_stale_pre", channel: "/s/pre", latestSeq: 4 },
          }),
        }))
        typingStops.length = 0
        const readyGate = mockGate<ReturnType<typeof makeMachineTransition>>()
        mockUpsertMachineByMachineId.mockImplementationOnce(readyGate.enter)
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValueOnce([
          { id: "bot-ghost", name: "Ghost", discriminator: "0001", description: "" },
        ])
        const readyPromise = sendWsJson(machineDo.durable, freshWs, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.2.0",
        }))
        await readyGate.waitUntilCalled()
        await machineDo.durable.fetch(new Request("http://internal/forward-agent-wake", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "agent:wake",
            agentId: "bot-ghost",
            launchId: "l_post_ready",
            unreadNotice: { channelId: "ch_live_post", channel: "/s/post", latestSeq: 5 },
          }),
        }))
        readyGate.resolve(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        await readyPromise
        expect(typingStops).toContainEqual(expect.objectContaining({
          body: expect.objectContaining({
            event: expect.objectContaining({
              type: WS_EVENTS.TYPING_STOP,
              channelId: "ch_stale_pre",
              userId: "bot-ghost",
            }),
          }),
        }))
        expect(typingStops.some((entry) => {
          const ev = entry.body.event as { type?: string; channelId?: string } | undefined
          return ev?.type === WS_EVENTS.TYPING_STOP && ev.channelId === "ch_live_post"
        })).toBe(false)

        // 6. WS-DO P1-1 & P2-C: <60s fresh-socket replace_machine 503 persists per-bot pendingClearStaleBotIds
        //    (only non-running bots), handleActivityFrame clears a bot from pendingClearStaleBotIds even on
        //    hibernation cold-wake, and alarm retry clears ONLY stale bots while preserving running & active bots.
        await userDo.durable.fetch(new Request("http://internal/owned-bot-runtime", {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_1" },
          body: JSON.stringify({
            op: "upsert_bot",
            botId: "bot-ghost",
            machineId: "cm_1",
            online: true,
            state: "working",
            clones: [workingClone],
            contextUsage: { used: 42_000, limit: 200_000 },
          }),
        }))
        await userDo.durable.fetch(new Request("http://internal/owned-bot-runtime", {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_1" },
          body: JSON.stringify({
            op: "upsert_bot",
            botId: "bot-running",
            machineId: "cm_1",
            online: true,
            state: "working",
            clones: [{
              handle: "Running#0002#3333",
              purpose: "Active running clone",
              status: "working",
              createdAt: "2026-12-29T10:00:30.000Z",
            }],
            contextUsage: { used: 11_000, limit: 200_000 },
          }),
        }))
        browserWs.send.mockClear()
        const retryWs = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
        machineDo.getWebSockets.mockReturnValue([retryWs])
        const retryPayloads: Array<Record<string, unknown>> = []
        let failOwnedRuntimeOnce = true
        mockStubFetch.mockImplementation(async (req: Request) => {
          const pathname = new URL(req.url).pathname
          if (pathname === "/owned-bot-runtime") {
            if (failOwnedRuntimeOnce) {
              failOwnedRuntimeOnce = false
              return new Response("unavailable", { status: 503 })
            }
            const clone = req.clone()
            retryPayloads.push((await clone.json()) as Record<string, unknown>)
            return userDo.durable.fetch(req)
          }
          return new Response("ok")
        })
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot-ghost", name: "Ghost", discriminator: "0001", description: "" },
          { id: "bot-running", name: "Running", discriminator: "0002", description: "" },
          { id: "bot-live", name: "Live", discriminator: "0003", description: "" },
        ])
        await sendWsJson(machineDo.durable, retryWs, makeReadyFrame({
          runningAgents: ["bot-running"],
          runningMainAgents: ["bot-running"],
          daemonVersion: "0.2.0",
        }))
        expect(machineDo.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearByBotId: { "bot-ghost": "full", "bot-live": "full" },
        })
        // Simulate DO hibernation cold-wake (fresh DO instance -> empty in-memory latestActivitySeqByBotId).
        const coldDo = createConnectedMachineDO()
        coldDo.ws.serializeAttachment({
          ...(coldDo.ws.deserializeAttachment() as Record<string, unknown>),
          controlHeartbeat: true,
          lastHeartbeatAckAt: Date.now(),
        })
        coldDo.store.set("machine_pending_sync", structuredClone(machineDo.store.get("machine_pending_sync")))
        // Post-hibernation agent_activity for bot-live hydrates pending sync and clears bot-live from disk set.
        mockGetBotBinding.mockResolvedValueOnce({ machineId: "cm_1", runtime: "claude", isActive: true })
        mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
        await sendWsJson(coldDo.durable, coldDo.ws, {
          type: "agent_activity",
          agentId: "bot-live",
          state: "running",
          mainState: "running",
          clones: [{
            handle: "Live#0003#2222",
            purpose: "Live post-ready clone",
            status: "working",
            createdAt: "2026-12-29T10:01:30.000Z",
          }],
        })
        expect(coldDo.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearByBotId: { "bot-ghost": "full" },
        })
        // Second cold-wake (empty in-memory maps again) + alarm retry -> ONLY bot-ghost gets preserve=false;
        // bot-running (was running in ready) and bot-live (cleared by agent_activity) both get preserve=true!
        const coldAlarmDo = createConnectedMachineDO()
        coldAlarmDo.ws.serializeAttachment({
          ...(coldAlarmDo.ws.deserializeAttachment() as Record<string, unknown>),
          controlHeartbeat: true,
          lastHeartbeatAckAt: Date.now(),
        })
        coldAlarmDo.store.set("machine_pending_sync", structuredClone(coldDo.store.get("machine_pending_sync")))
        retryPayloads.length = 0
        browserWs.send.mockClear()
        mockOnlineHeartbeat("2026-12-29T10:02:00.000Z")
        await coldAlarmDo.durable.alarm()
        expect(retryPayloads).toContainEqual({
          op: "replace_machine",
          machineId: "cm_1",
          bots: [
            {
              botId: "bot-ghost",
              online: true,
              state: "idle",
              preserveExistingClones: false,
              preserveExistingContextUsage: false,
              preserveOnlineState: false,
            },
            {
              botId: "bot-running",
              online: true,
              state: "idle",
              preserveExistingClones: true,
              preserveExistingContextUsage: true,
              preserveOnlineState: true,
            },
            {
              botId: "bot-live",
              online: true,
              state: "idle",
              preserveExistingClones: true,
              preserveExistingContextUsage: true,
              preserveOnlineState: true,
            },
          ],
        })
        expect(readSentFrames(browserWs)).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({ botId: "bot-ghost", online: true, state: "idle", clones: [] })],
        }))
        expect(readSentFrames(browserWs)).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_CONTEXT_USAGE,
          bots: [{ botId: "bot-ghost", contextUsage: null }],
        }))
        expect(coldAlarmDo.store.has("machine_pending_sync")).toBe(false)

        // Same-socket steady-state Ready #2 arriving before alarm must ALSO clear pendingClearStaleBotIds
        // bots (preserve=false) instead of treating them as preserveIdleSteady.
        retryPayloads.length = 0
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        await sendWsJson(machineDo.durable, retryWs, makeReadyFrame({
          runningAgents: ["bot-running"],
          runningMainAgents: ["bot-running"],
          daemonVersion: "0.2.0",
        }))
        expect(retryPayloads).toContainEqual({
          op: "replace_machine",
          machineId: "cm_1",
          bots: [
            {
              botId: "bot-ghost",
              online: true,
              state: "idle",
              preserveExistingClones: false,
              preserveExistingContextUsage: false,
              preserveOnlineState: false,
            },
            {
              botId: "bot-running",
              online: true,
              state: "working",
              preserveExistingClones: true,
              preserveExistingContextUsage: true,
              preserveOnlineState: false,
            },
            {
              botId: "bot-live",
              online: true,
              state: "idle",
              preserveExistingClones: false,
              preserveExistingContextUsage: false,
              preserveOnlineState: false,
            },
          ],
        })
        expect(machineDo.store.has("machine_pending_sync")).toBe(false)

        // 7. Round 12 P1-1 Path A: steady-state ready + User DO 503 persists "idle_only", so alarm clears
        //    stale working state & ghost working clones while preserving genuinely idle clones & contextUsage.
        await userDo.durable.fetch(new Request("http://internal/owned-bot-runtime", {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_1" },
          body: JSON.stringify({
            op: "upsert_bot",
            botId: "bot-steady",
            machineId: "cm_1",
            online: true,
            state: "working",
            clones: [workingClone, idleClone],
            contextUsage: { used: 33_000, limit: 200_000 },
          }),
        }))
        failOwnedRuntimeOnce = true
        retryPayloads.length = 0
        browserWs.send.mockClear()
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot-steady", name: "Steady", discriminator: "0004", description: "" },
        ])
        await sendWsJson(machineDo.durable, retryWs, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.2.0",
        }))
        expect(machineDo.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearByBotId: { "bot-steady": "idle_only" },
        })
        mockOnlineHeartbeat("2026-12-29T10:03:00.000Z")
        await machineDo.durable.alarm()
        expect(retryPayloads).toContainEqual({
          op: "replace_machine",
          machineId: "cm_1",
          bots: [{
            botId: "bot-steady",
            online: true,
            state: "idle",
            preserveExistingClones: "idle_only",
            preserveExistingContextUsage: true,
            preserveOnlineState: false,
          }],
        })
        expect(readSentFrames(browserWs)).toContainEqual(expect.objectContaining({
          type: WS_EVENTS.BOT_RUNTIME_UPDATE,
          bots: [expect.objectContaining({
            botId: "bot-steady",
            online: true,
            state: "idle",
            clones: [idleClone],
          })],
        }))
        expect(readSentFrames(browserWs).some((f) =>
          f.type === WS_EVENTS.BOT_CONTEXT_USAGE
          && (f.bots as Array<{ botId: string }> | undefined)?.some((b) => b.botId === "bot-steady"),
        )).toBe(false)
        expect(machineDo.store.has("machine_pending_sync")).toBe(false)

        // 8. Round 12 P1-1 Path B: reconnect ready + listBotsForMachine D1 failure persists
        //    pendingClearAllStaleMode="full" + exempt running bots, survives DO hibernation cold-wakes,
        //    and exempts post-ready active bots via handleActivityFrame while clearing stale bots on alarm.
        const d1FailDo = createConnectedMachineDO()
        const d1FreshWs = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
        d1FailDo.getWebSockets.mockReturnValue([d1FreshWs])
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockRejectedValueOnce(new Error("D1 transient outage"))
        await sendWsJson(d1FailDo.durable, d1FreshWs, makeReadyFrame({
          runningAgents: ["bot-d1-run"],
          runningMainAgents: ["bot-d1-run"],
          daemonVersion: "0.2.0",
        }))
        expect(d1FailDo.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearDefault: "full",
          pendingStaleClearByBotId: { "bot-d1-run": "none" },
        })
        // Cold-wake DO #1 receives agent_activity for bot-d1-active -> adds "none" override on confirmed upsert_bot.
        const coldD1Act = createConnectedMachineDO()
        coldD1Act.ws.serializeAttachment({
          ...(coldD1Act.ws.deserializeAttachment() as Record<string, unknown>),
          controlHeartbeat: true,
          lastHeartbeatAckAt: Date.now(),
        })
        coldD1Act.store.set("machine_pending_sync", structuredClone(d1FailDo.store.get("machine_pending_sync")))
        mockGetBotBinding.mockResolvedValueOnce({ machineId: "cm_1", runtime: "claude", isActive: true })
        mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })
        await sendWsJson(coldD1Act.durable, coldD1Act.ws, {
          type: "agent_activity",
          agentId: "bot-d1-active",
          state: "running",
          mainState: "running",
        })
        expect(coldD1Act.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearDefault: "full",
          pendingStaleClearByBotId: { "bot-d1-run": "none", "bot-d1-active": "none" },
        })
        // Cold-wake DO #2 runs alarm retry -> bot-d1-stale gets false/false/false, exempt bots get true/true/true!
        const coldD1Alarm = createConnectedMachineDO()
        coldD1Alarm.ws.serializeAttachment({
          ...(coldD1Alarm.ws.deserializeAttachment() as Record<string, unknown>),
          controlHeartbeat: true,
          lastHeartbeatAckAt: Date.now(),
        })
        coldD1Alarm.store.set("machine_pending_sync", structuredClone(coldD1Act.store.get("machine_pending_sync")))
        retryPayloads.length = 0
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot-d1-stale", name: "Stale", discriminator: "0005", description: "" },
          { id: "bot-d1-run", name: "Run", discriminator: "0006", description: "" },
          { id: "bot-d1-active", name: "Active", discriminator: "0007", description: "" },
        ])
        mockOnlineHeartbeat("2026-12-29T10:04:00.000Z")
        await coldD1Alarm.durable.alarm()
        expect(retryPayloads).toContainEqual({
          op: "replace_machine",
          machineId: "cm_1",
          bots: [
            {
              botId: "bot-d1-stale",
              online: true,
              state: "idle",
              preserveExistingClones: false,
              preserveExistingContextUsage: false,
              preserveOnlineState: false,
            },
            {
              botId: "bot-d1-run",
              online: true,
              state: "idle",
              preserveExistingClones: true,
              preserveExistingContextUsage: true,
              preserveOnlineState: true,
            },
            {
              botId: "bot-d1-active",
              online: true,
              state: "idle",
              preserveExistingClones: true,
              preserveExistingContextUsage: true,
              preserveOnlineState: true,
            },
          ],
        })
        expect(coldD1Alarm.store.has("machine_pending_sync")).toBe(false)

        // 9. Round 12 R2 P1-A: agent_activity hitting User DO 503 after Ready #1 503 MUST NOT exempt
        //    stale working state (and an idle 503 on an exempt bot upgrades it to "idle_only").
        const act503Do = createConnectedMachineDO()
        const act503Ws = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
        act503Do.getWebSockets.mockReturnValue([act503Ws])
        let failAllOwnedRuntime = true
        mockStubFetch.mockImplementation(async (req: Request) => {
          const pathname = new URL(req.url).pathname
          if (pathname === "/owned-bot-runtime") {
            if (failAllOwnedRuntime) return new Response("unavailable", { status: 503 })
            retryPayloads.push((await req.clone().json()) as Record<string, unknown>)
            return userDo.durable.fetch(req)
          }
          return new Response("ok")
        })
        mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot-act-503", name: "Act503", discriminator: "0008", description: "" },
          { id: "bot-exempt-idle", name: "ExIdle", discriminator: "0009", description: "" },
        ])
        await sendWsJson(act503Do.durable, act503Ws, makeReadyFrame({
          runningAgents: ["bot-exempt-idle"],
          runningMainAgents: ["bot-exempt-idle"],
          daemonVersion: "0.2.0",
        }))
        // Both agent_activity frames hit 503 on upsert_bot:
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
        mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
        await sendWsJson(act503Do.durable, act503Ws, {
          type: "agent_activity",
          agentId: "bot-act-503",
          state: "running",
          mainState: "running",
        })
        await sendWsJson(act503Do.durable, act503Ws, {
          type: "agent_activity",
          agentId: "bot-exempt-idle",
          state: "idle",
          mainState: "idle",
        })
        expect(act503Do.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearByBotId: { "bot-act-503": "full", "bot-exempt-idle": "idle_only" },
        })
        failAllOwnedRuntime = false
        retryPayloads.length = 0
        mockOnlineHeartbeat("2026-12-29T10:05:00.000Z")
        await act503Do.durable.alarm()
        expect(retryPayloads).toContainEqual({
          op: "replace_machine",
          machineId: "cm_1",
          bots: [
            {
              botId: "bot-act-503",
              online: true,
              state: "idle",
              preserveExistingClones: false,
              preserveExistingContextUsage: false,
              preserveOnlineState: false,
            },
            {
              botId: "bot-exempt-idle",
              online: true,
              state: "idle",
              preserveExistingClones: "idle_only",
              preserveExistingContextUsage: true,
              preserveOnlineState: false,
            },
          ],
        })

        // 10. Round 12 R2 P1-B Trigger 1 & Trigger 2:
        //     (a) boundBots===undefined Ready #1 (running:[B1]) -> boundBots===undefined steady Ready #2 (running:[])
        //         upgrades B1 from "none" to "idle_only" (clearing stale working on alarm).
        const t1Do = createConnectedMachineDO()
        const t1Ws = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
        t1Do.getWebSockets.mockReturnValue([t1Ws])
        mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.2.0" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))
        mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
        mockListBotsForMachine.mockRejectedValueOnce(new Error("D1 fail #1"))
        await sendWsJson(t1Do.durable, t1Ws, makeReadyFrame({
          runningAgents: ["B1"], runningMainAgents: ["B1"], daemonVersion: "0.2.0",
        }))
        mockListBotsForMachine.mockRejectedValueOnce(new Error("D1 fail #2"))
        await sendWsJson(t1Do.durable, t1Ws, makeReadyFrame({
          runningAgents: [], runningMainAgents: [], daemonVersion: "0.2.0",
        }))
        expect(t1Do.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearDefault: "full",
          pendingStaleClearByBotId: { B1: "idle_only" },
        })
        //     (b) boundBots===undefined Ready #1 (running:[B_run]) -> steady Ready #2 503 (boundBots known, running:[])
        //         keeps B_run at "idle_only" (NOT inheriting default="full") while B_stale stays "full".
        const t2Do = createConnectedMachineDO()
        const t2Ws = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
        t2Do.getWebSockets.mockReturnValue([t2Ws])
        mockListBotsForMachine.mockRejectedValueOnce(new Error("D1 fail"))
        await sendWsJson(t2Do.durable, t2Ws, makeReadyFrame({
          runningAgents: ["B_run"], runningMainAgents: ["B_run"], daemonVersion: "0.2.0",
        }))
        failAllOwnedRuntime = true
        mockListBotsForMachine.mockResolvedValue([
          { id: "B_run", name: "Run", discriminator: "0010", description: "" },
          { id: "B_stale", name: "Stale", discriminator: "0011", description: "" },
        ])
        await sendWsJson(t2Do.durable, t2Ws, makeReadyFrame({
          runningAgents: [], runningMainAgents: [], daemonVersion: "0.2.0",
        }))
        expect(t2Do.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearDefault: "full",
          pendingStaleClearByBotId: { B_run: "idle_only" },
        })
        failAllOwnedRuntime = false
        retryPayloads.length = 0
        mockOnlineHeartbeat("2026-12-29T10:06:00.000Z")
        await t2Do.durable.alarm()
        expect(retryPayloads).toContainEqual({
          op: "replace_machine",
          machineId: "cm_1",
          bots: [
            {
              botId: "B_run",
              online: true,
              state: "idle",
              preserveExistingClones: "idle_only",
              preserveExistingContextUsage: true,
              preserveOnlineState: false,
            },
            {
              botId: "B_stale",
              online: true,
              state: "idle",
              preserveExistingClones: false,
              preserveExistingContextUsage: false,
              preserveOnlineState: false,
            },
          ],
        })

        // 11. Round 12 R3 P1-2 & P2-2: overlapping frameQueue stale-clear mutation during alarm's
        //     notifyUserOwnedBotRuntime preserves the newer obligation via pendingSyncMutationGen,
        //     and boundBots prunes deleted bot IDs from pendingStaleClearByBotId.
        const mutDo = createConnectedMachineDO()
        mutDo.ws.serializeAttachment({
          ...(mutDo.ws.deserializeAttachment() as Record<string, unknown>),
          controlHeartbeat: true,
          lastHeartbeatAckAt: Date.now(),
        })
        mutDo.store.set("machine_pending_sync", {
          ownedBotRuntime: true,
          pendingStaleClearByBotId: { "bot-a": "idle_only", "bot-deleted": "full" },
        })
        let releaseAlarmRuntime!: () => void
        let gatedFirstAlarm = true
        mockStubFetch.mockImplementation(async (req: Request) => {
          if (new URL(req.url).pathname === "/owned-bot-runtime") {
            if (gatedFirstAlarm) {
              gatedFirstAlarm = false
              await new Promise<void>((resolve) => { releaseAlarmRuntime = resolve })
              return new Response("ok")
            }
            return new Response("unavailable", { status: 503 })
          }
          return new Response("ok")
        })
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot-a", name: "A", discriminator: "0012", description: "" },
          { id: "bot-b", name: "B", discriminator: "0013", description: "" },
        ])
        mockOnlineHeartbeat("2026-12-29T10:07:00.000Z")
        const alarmP = mutDo.durable.alarm()
        await vi.waitFor(() => expect(releaseAlarmRuntime).toBeTypeOf("function"))
        // While alarm's replace_machine is in flight on rpcQueue, a newer steady ready hits D1
        // listBotsForMachine failure -> bumps pendingSyncMutationGen without waiting on rpcQueue.
        mockListBotsForMachine.mockRejectedValueOnce(new Error("D1 fail during alarm"))
        await sendWsJson(mutDo.durable, mutDo.ws, makeReadyFrame({
          runningAgents: ["bot-b"], runningMainAgents: ["bot-b"], daemonVersion: "0.2.0",
        }))
        releaseAlarmRuntime()
        await alarmP
        expect(mutDo.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearDefault: "idle_only",
          pendingStaleClearByBotId: { "bot-deleted": "full", "bot-b": "none" },
        })
        // Next steady ready with known boundBots [bot-a, bot-b] (503) prunes deleted "bot-deleted":
        await sendWsJson(mutDo.durable, mutDo.ws, makeReadyFrame({
          runningAgents: [], runningMainAgents: [], daemonVersion: "0.2.0",
        }))
        expect(mutDo.store.get("machine_pending_sync")).toEqual({
          ownedBotRuntime: true,
          pendingStaleClearDefault: "idle_only",
        })
      } finally {
        mockStubFetch.mockReset().mockResolvedValue(new Response("ok"))
      }
    })

    it(
      "Round 13 P1-1: steady-state idle/stopping User DO 503 retries via alarm without clearing working clones",
      async () => {
        const doObj = createConnectedMachineDO()
        doObj.ws.serializeAttachment({
          ...(doObj.ws.deserializeAttachment() as Record<string, unknown>),
          controlHeartbeat: true,
          lastHeartbeatAckAt: Date.now(),
        })
        const retryPayloads: Array<Record<string, unknown>> = []
        let failOwnedRuntime = true
        mockStubFetch.mockImplementation(async (req: Request) => {
          if (new URL(req.url).pathname === "/owned-bot-runtime") {
            if (failOwnedRuntime) return new Response("unavailable", { status: 503 })
            retryPayloads.push((await req.clone().json()) as Record<string, unknown>)
            return new Response("ok")
          }
          return new Response("ok")
        })
        try {
          mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
          mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
          doObj.storage.setAlarm.mockClear()

          // 1. Aggregate running with mainState=idle (clone still working!) OR inconsistent
          //    state=idle with a working clone hitting 503 MUST NOT schedule idle_only clear.
          await sendWsJson(doObj.durable, doObj.ws, {
            type: "agent_activity",
            agentId: "bot-clone-working",
            state: "running",
            mainState: "idle",
          })
          await sendWsJson(doObj.durable, doObj.ws, {
            type: "agent_activity",
            agentId: "bot-clone-working",
            state: "idle",
            mainState: "idle",
            clones: [{
              handle: "c_work",
              purpose: "Working clone",
              status: "working",
              createdAt: "2026-12-30T02:00:00.000Z",
            }],
          })
          expect(doObj.store.get("machine_pending_sync")).toBeUndefined()
          expect(doObj.storage.setAlarm).not.toHaveBeenCalled()

          // 2. Steady-state aggregate idle (pendingOwnedBotRuntimeSync was false) hitting 503
          //    MUST set ownedBotRuntime=true, upgrade bot-a to "idle_only", persist, and schedule alarm.
          await sendWsJson(doObj.durable, doObj.ws, {
            type: "agent_activity",
            agentId: "bot-a",
            state: "idle",
            mainState: "idle",
            clones: [],
          })
          expect(doObj.store.get("machine_pending_sync")).toEqual({
            ownedBotRuntime: true,
            pendingStaleClearByBotId: { "bot-a": "idle_only" },
          })
          expect(doObj.storage.setAlarm).toHaveBeenCalled()

          // 3. Aggregate stopping hitting 503 also schedules idle_only recovery for bot-stop.
          await sendWsJson(doObj.durable, doObj.ws, {
            type: "agent_activity",
            agentId: "bot-stop",
            state: "stopping",
            mainState: "stopping",
          })
          expect(doObj.store.get("machine_pending_sync")).toEqual({
            ownedBotRuntime: true,
            pendingStaleClearByBotId: { "bot-a": "idle_only", "bot-stop": "idle_only" },
          })

          // 4. Alarm retry clears stale working on bot-a & bot-stop while keeping bot-clone-working untouched.
          failOwnedRuntime = false
          mockListBotsForMachine.mockResolvedValue([
            { id: "bot-a", name: "A", discriminator: "0001", description: "" },
            { id: "bot-stop", name: "Stop", discriminator: "0002", description: "" },
            { id: "bot-clone-working", name: "CloneWorking", discriminator: "0003", description: "" },
          ])
          mockTouchMachineHeartbeat.mockResolvedValueOnce({
            type: "online",
            machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-30T02:00:00.000Z" },
            priorStatus: "online",
          })
          await doObj.durable.alarm()
          expect(retryPayloads).toContainEqual({
            op: "replace_machine",
            machineId: "cm_1",
            bots: [
              {
                botId: "bot-a",
                online: true,
                state: "idle",
                preserveExistingClones: "idle_only",
                preserveExistingContextUsage: true,
                preserveOnlineState: false,
              },
              {
                botId: "bot-stop",
                online: true,
                state: "idle",
                preserveExistingClones: "idle_only",
                preserveExistingContextUsage: true,
                preserveOnlineState: false,
              },
              {
                botId: "bot-clone-working",
                online: true,
                state: "idle",
                preserveExistingClones: true,
                preserveExistingContextUsage: true,
                preserveOnlineState: true,
              },
            ],
          })
          expect(doObj.store.has("machine_pending_sync")).toBe(false)

          // 5. Round 13 R2 P1-1: when wasPending===true and bot-a is ALREADY "idle_only"
          //    (upgraded===false), an in-flight agent_activity(idle) hitting 503 MUST STILL bump
          //    pendingSyncMutationGen so an overlapping alarm that saw hasNewerActivity=true and
          //    skipped bot-a does NOT clear machine_pending_sync!
          const raceDo = createConnectedMachineDO()
          raceDo.ws.serializeAttachment({
            ...(raceDo.ws.deserializeAttachment() as Record<string, unknown>),
            controlHeartbeat: true,
            lastHeartbeatAckAt: Date.now(),
          })
          raceDo.store.set("machine_pending_sync", {
            ownedBotRuntime: true,
            pendingStaleClearByBotId: { "bot-a": "idle_only" },
          })
          let releaseIdle503!: () => void
          const racePayloads: Array<Record<string, unknown>> = []
          mockStubFetch.mockImplementation(async (req: Request) => {
            if (new URL(req.url).pathname === "/owned-bot-runtime") {
              const body = (await req.clone().json()) as Record<string, unknown>
              if (body.op === "upsert_bot") {
                await new Promise<void>((resolve) => { releaseIdle503 = resolve })
                return new Response("unavailable", { status: 503 })
              }
              racePayloads.push(body)
              return new Response("ok")
            }
            return new Response("ok")
          })
          mockListBotsForMachine.mockResolvedValue([
            { id: "bot-a", name: "A", discriminator: "0001", description: "" },
          ])
          const idleP = sendWsJson(raceDo.durable, raceDo.ws, {
            type: "agent_activity",
            agentId: "bot-a",
            state: "idle",
            mainState: "idle",
            clones: [],
          })
          await vi.waitFor(() => expect(releaseIdle503).toBeTypeOf("function"))
          mockTouchMachineHeartbeat.mockResolvedValueOnce({
            type: "online",
            machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-30T02:05:00.000Z" },
            priorStatus: "online",
          })
          const alarmP = raceDo.durable.alarm()
          // Wait until alarm has called listBotsForMachine and queued replace_machine on rpcQueue
          // (snapshotting hasNewerActivity=true -> preserveOnlineState=true before upsert_bot resolves).
          await vi.waitFor(() => expect(mockListBotsForMachine).toHaveBeenCalled())
          await new Promise((r) => setTimeout(r, 10))
          releaseIdle503()
          await idleP
          await alarmP
          // Alarm's first replace_machine skipped bot-a (preserveOnlineState: true)...
          expect(racePayloads[0]).toEqual({
            op: "replace_machine",
            machineId: "cm_1",
            bots: [{
              botId: "bot-a",
              online: true,
              state: "idle",
              preserveExistingClones: true,
              preserveExistingContextUsage: true,
              preserveOnlineState: true,
            }],
          })
          // ...so machine_pending_sync MUST remain intact for the next alarm!
          expect(raceDo.store.get("machine_pending_sync")).toEqual({
            ownedBotRuntime: true,
            pendingStaleClearByBotId: { "bot-a": "idle_only" },
          })
        } finally {
          mockStubFetch.mockReset().mockResolvedValue(new Response("ok"))
        }
      },
    )
  })
})
