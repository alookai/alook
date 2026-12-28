import { BUSINESS_SCHEMA_VERSION, type ProviderQuotaSnapshot } from "@alook/shared"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockCtx } from "../__mocks__/cf"
import {
  cleanupHarness,
  createConnectedMachineDO,
  createMachineSocket,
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
  readStubFetchBodies,
  readStubFetchCalls,
  resetHarness,
  sendWsJson,
} from "./test-harness"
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

async function readStatusUpdates() {
  const singleBodies = await readStubFetchBodies<{ type?: string }>("/community-broadcast")
  const batchBodies = await readStubFetchBodies<{ events?: Array<{ type?: string }> }>("/community-broadcast-batch")
  const allEvents = [
    ...singleBodies,
    ...batchBodies.flatMap((batch) => batch.events ?? []),
  ]
  return allEvents.filter((b) => b.type === "community:status.update")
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
              { agentBackendId: "codex-cli", observation: { status: "error", sourceEpoch: "Q".repeat(22), code: "network", retryable: true } },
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

          await storage.deleteAlarm()
          storage.put.mockClear()
          storage.setAlarm.mockClear()
          mockReconcileBotActivityFromRunningAgents.mockClear()
          mockD1Batch.mockClear()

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
          expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
          expect(storage.put).toHaveBeenCalledWith("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
          expect(storage.setAlarm).toHaveBeenCalled()
          expect(ws.close).not.toHaveBeenCalled()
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
        expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
        expect(storage.put).toHaveBeenCalledWith("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
        expect(storage.setAlarm).toHaveBeenCalled()
        expect(ws.close).not.toHaveBeenCalled()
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
            { agentBackendId: "antigravity", observation: { status: "error", sourceEpoch: "A".repeat(22), code: "unavailable", retryable: false } },
            { agentBackendId: "codex", observation: { status: "error", sourceEpoch: "B".repeat(22), code: "unavailable", retryable: false } },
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

          await storage.deleteAlarm()
          storage.put.mockClear()
          storage.setAlarm.mockClear()
          mockReconcileBotActivityFromRunningAgents.mockClear()
          mockD1Batch.mockClear()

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
          expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
          expect(storage.put).toHaveBeenCalledWith("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
          expect(storage.setAlarm).toHaveBeenCalled()
          expect(ws.close).not.toHaveBeenCalled()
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
        providerQuotas: [{
          agentBackendId: "codex-cli",
          observation: { status: "error", sourceEpoch: "Q".repeat(22), code: "network", retryable: true },
        }],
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
        { schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:status.update", userId: "bot_1", statusEmoji: "💤", statusText: "Idle" },
        { schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:status.update", userId: "bot_2", statusEmoji: "💤", statusText: "Idle" },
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
      expect(mockLogWarn).toHaveBeenCalledWith(
        "ws_frame_dropped",
        expect.objectContaining({
          category: "ws_frame_dropped",
          frame_type: "ready",
          phase: "write",
          machineId: "cm_1",
        }),
      )
    })

    it("closes initial ready with 1011 and leaves controlHeartbeat unset after transient D1 failure", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockRejectedValue(
        new Error("D1_ERROR: database is locked: SQLITE_BUSY (extended: SQLITE_BUSY_SNAPSHOT)"),
      )

      await sendWsJson(durable, ws, makeReadyFrame())

      expect((ws._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).not.toBe(true)
      expect(ws.close).toHaveBeenCalledWith(1011, "Temporary persistence error")
      expect(mockLogWarn).toHaveBeenCalledWith(
        "ws_frame_dropped",
        expect.objectContaining({
          category: "ws_frame_dropped",
          frame_type: "ready",
          phase: "write",
          machineId: "cm_1",
        }),
      )
    })

    it("keeps steady-state socket open when a later ready refresh hits a transient D1 failure", async () => {
      const { durable, ws } = createConnectedMachineDO({}, { controlHeartbeat: true, lastHeartbeatAckAt: 1000 })
      mockUpsertMachineByMachineId.mockRejectedValue(
        new Error("D1_ERROR: database is locked: SQLITE_BUSY"),
      )

      await sendWsJson(durable, ws, makeReadyFrame())

      expect((ws._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
      expect(ws.close).not.toHaveBeenCalled()
      expect(mockLogWarn).toHaveBeenCalledWith(
        "ws_frame_dropped",
        expect.objectContaining({
          category: "ws_frame_dropped",
          frame_type: "ready",
          phase: "write",
          machineId: "cm_1",
        }),
      )
    })

    it("retries transient SQLITE_BUSY_SNAPSHOT on ready and completes the online transition", async () => {
      const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
      mockWithD1Retry.mockImplementation(async <T>(fn: () => Promise<T>, opts?: { route?: string }): Promise<T> =>
        withD1Retry(fn, { ...opts, baseDelayMs: 0 }))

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
      const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
      let markBackoffEntered!: () => void
      const enteredBackoff = new Promise<void>((resolve) => { markBackoffEntered = resolve })
      let releaseBackoff!: () => void
      const backoffGate = new Promise<void>((resolve) => { releaseBackoff = resolve })
      let retryInvocation = 0
      mockWithD1Retry.mockImplementation(async <T>(fn: () => Promise<T>, opts?: { route?: string }): Promise<T> => {
        retryInvocation += 1
        if (retryInvocation === 1) {
          return withD1Retry(async () => {
            try {
              return await fn()
            } catch (err) {
              markBackoffEntered()
              await backoffGate
              throw err
            }
          }, { ...opts, baseDelayMs: 0 })
        }
        return withD1Retry(fn, { ...opts, baseDelayMs: 0 })
      })

      const { durable, env, store, getWebSockets, ws: ws1 } = createConnectedMachineDO()
      const dbBatchSpy = vi.spyOn(env.DB, "batch")
      const quotaPayload = [availableQuota("claude", "a".repeat(22), 10)]
      mockListBotsForMachine.mockResolvedValue([])
      mockUpsertMachineByMachineId
        .mockRejectedValueOnce(new Error("D1_ERROR: database is locked: SQLITE_BUSY"))
        .mockResolvedValueOnce(makeMachineTransition({
          machine: { daemonVersion: "0.1.7", availableRuntimes: [{ id: "claude" }] },
          priorDaemonVersion: "",
          priorStatus: "offline",
        }))

      const ws1Ready = sendWsJson(durable, ws1, makeReadyFrame({
        runtimeReport: [{ id: "claude" }],
        daemonVersion: "0.1.7",
        providerQuotas: quotaPayload,
      }))
      await enteredBackoff

      const ws2 = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      getWebSockets.mockReturnValue([ws2])
      const ws2Ready = sendWsJson(durable, ws2, makeReadyFrame({
        runtimeReport: [{ id: "claude" }],
        daemonVersion: "0.1.7",
      }))
      releaseBackoff()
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
      mockMarkMachineOffline.mockResolvedValueOnce({
        id: "cm_1",
        status: "offline",
        lastSeenAt: "2026-12-28T03:00:00.000Z",
      })
      let markInFlightEntered!: () => void
      const enteredInFlightSql = new Promise<void>((resolve) => { markInFlightEntered = resolve })
      let resolveInFlightSql!: (value: unknown) => void
      const inFlightSql = new Promise((resolve) => { resolveInFlightSql = resolve })
      const steadyWs4Transition = makeMachineTransition({
        machine: { daemonVersion: "0.1.90", availableRuntimes: [{ id: "claude" }] },
        priorAvailableRuntimes: [{ id: "claude" }],
        priorDaemonVersion: "0.1.90",
        priorStatus: "online",
      })
      mockUpsertMachineByMachineId
        .mockImplementationOnce(() => {
          markInFlightEntered()
          return inFlightSql
        })
        .mockResolvedValueOnce(steadyWs4Transition)

      const ws3 = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      getWebSockets.mockReturnValue([ws3])
      const ws3Ready = sendWsJson(durable, ws3, makeReadyFrame({
        runtimeReport: [{ id: "claude" }],
        daemonVersion: "0.1.90",
        providerQuotas: quotaPayload,
      }))
      await enteredInFlightSql

      getWebSockets.mockReturnValue([])
      const ws3Close = durable.webSocketClose(ws3 as unknown as WebSocket, 1006, "drop", false)
      await Promise.resolve()
      await Promise.resolve()
      ws3.close.mockClear()

      const ws4 = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      store.set("community-machine-identity", {
        userId: "u_1",
        machineId: "cm_1",
        credentialHash: "0".repeat(64),
      })
      getWebSockets.mockReturnValue([ws4])
      const ws4Ready = sendWsJson(durable, ws4, makeReadyFrame({
        runtimeReport: [{ id: "claude" }],
        daemonVersion: "0.1.90",
      }))
      resolveInFlightSql(makeMachineTransition({
        machine: { daemonVersion: "0.1.90", availableRuntimes: [{ id: "claude" }] },
        priorAvailableRuntimes: [{ id: "claude" }],
        priorDaemonVersion: "0.1.90",
        priorStatus: "offline",
      }))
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
      await sendWsJson(durable, ws4, makeReadyFrame({
        runtimeReport: [{ id: "claude" }],
        daemonVersion: "0.1.90",
      }))
      const followUpBodies = await readStubFetchBodies<{ type?: string }>()
      expect(followUpBodies.filter((b) => b.type === "community:machine.updated")).toEqual([])
    })

    it("aborts retry backoff on latestOfflineSeq and skips 1011 close on superseded transient D1 error", async () => {
      const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
      let markOfflineBackoffEntered!: () => void
      const enteredOfflineBackoff = new Promise<void>((resolve) => { markOfflineBackoffEntered = resolve })
      let releaseOfflineBackoff!: () => void
      const offlineBackoffGate = new Promise<void>((resolve) => { releaseOfflineBackoff = resolve })
      mockWithD1Retry.mockImplementationOnce(async <T>(fn: () => Promise<T>, opts?: { route?: string }): Promise<T> =>
        withD1Retry(async () => {
          try {
            return await fn()
          } catch (err) {
            markOfflineBackoffEntered()
            await offlineBackoffGate
            throw err
          }
        }, { ...opts, baseDelayMs: 0 }))

      const { durable, env, store, getWebSockets, ws: wsOffline } = createConnectedMachineDO()
      const dbBatchSpy = vi.spyOn(env.DB, "batch")
      const quotaPayload = [availableQuota("claude", "b".repeat(22), 20)]
      mockListBotsForMachine.mockResolvedValue([])
      mockMarkMachineOffline.mockResolvedValueOnce({
        id: "cm_1",
        status: "offline",
        lastSeenAt: "2026-12-28T03:05:00.000Z",
      })
      mockUpsertMachineByMachineId.mockRejectedValueOnce(new Error("D1_ERROR: database is locked: SQLITE_BUSY"))

      const wsOfflineReady = sendWsJson(durable, wsOffline, makeReadyFrame({
        runtimeReport: [{ id: "claude" }],
        daemonVersion: "0.1.90",
        providerQuotas: quotaPayload,
      }))
      await enteredOfflineBackoff

      getWebSockets.mockReturnValue([])
      const wsOfflineClose = durable.webSocketClose(wsOffline as unknown as WebSocket, 1006, "drop", false)
      await Promise.resolve()
      await Promise.resolve()
      wsOffline.close.mockClear()
      releaseOfflineBackoff()
      await Promise.all([wsOfflineReady, wsOfflineClose])

      expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(1)
      expect((wsOffline._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).not.toBe(true)
      expect(wsOffline.close).not.toHaveBeenCalled()
      expect(dbBatchSpy).not.toHaveBeenCalled()

      // Part 2: superseded ready whose D1 call rejects with a transient error does not close with 1011.
      mockUpsertMachineByMachineId.mockClear()
      mockLogWarn.mockClear()
      store.set("community-machine-identity", {
        userId: "u_1",
        machineId: "cm_1",
        credentialHash: "0".repeat(64),
      })
      let markTransientEntered!: () => void
      const enteredTransientErr = new Promise<void>((resolve) => { markTransientEntered = resolve })
      let rejectTransient!: (err: Error) => void
      const transientSql = new Promise<never>((_resolve, reject) => { rejectTransient = reject })
      mockUpsertMachineByMachineId
        .mockImplementationOnce(() => {
          markTransientEntered()
          return transientSql
        })
        .mockResolvedValueOnce(makeMachineTransition({
          machine: { daemonVersion: "0.1.91", availableRuntimes: [{ id: "claude" }] },
          priorDaemonVersion: "0.1.90",
          priorStatus: "offline",
        }))

      const wsStale = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      getWebSockets.mockReturnValue([wsStale])
      const wsStaleReady = sendWsJson(durable, wsStale, makeReadyFrame({
        runtimeReport: [{ id: "claude" }],
        daemonVersion: "0.1.91",
      }))
      await enteredTransientErr

      const wsFresh = createMachineSocket({ userId: "u_1", machineId: "cm_1" })
      getWebSockets.mockReturnValue([wsFresh])
      const wsFreshReady = sendWsJson(durable, wsFresh, makeReadyFrame({
        runtimeReport: [{ id: "claude" }],
        daemonVersion: "0.1.91",
      }))
      rejectTransient(new Error("D1_ERROR: database is locked: SQLITE_BUSY"))
      await Promise.all([wsStaleReady, wsFreshReady])

      expect(wsStale.close).not.toHaveBeenCalled()
      expect((wsStale._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).not.toBe(true)
      expect((wsFresh._attachment as { controlHeartbeat?: boolean } | null)?.controlHeartbeat).toBe(true)
      expect(mockLogWarn).toHaveBeenCalledWith(
        "ws_frame_dropped",
        expect.objectContaining({
          category: "ws_frame_dropped",
          frame_type: "ready",
          phase: "write",
          machineId: "cm_1",
        }),
      )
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
        { id: "bot-custom-status", name: "CustomBot", discriminator: "0001", description: "" },
        { id: "bot-running", name: "RunBot", discriminator: "0002", description: "" },
      ])

      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-running"], daemonVersion: "0.1.63" }))

      expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([{
        op: "replace_machine",
        machineId: "cm_1",
        bots: [
          {
            botId: "bot-custom-status",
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
            preserveExistingClones: false,
            preserveExistingContextUsage: false,
            preserveOnlineState: true,
          },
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
      let resolveBots!: (bots: Array<{ id: string; name: string; discriminator: string; description: string }>) => void
      mockListBotsForMachine.mockReturnValueOnce(new Promise((resolve) => { resolveBots = resolve }))

      const readyPromise = sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-1"], daemonVersion: "0.1.63" }))
      await vi.waitFor(() => expect(mockListBotsForMachine).toHaveBeenCalledTimes(1))

      // Machine disconnects mid-ready before listBotsForMachine resolves
      getWebSockets.mockReturnValue([])
      const closePromise = durable.webSocketClose(ws as unknown as WebSocket, 1006, "disconnect", false)
      await Promise.resolve()
      await Promise.resolve()
      resolveBots([{ id: "bot-1", name: "Bot", discriminator: "0001", description: "" }])
      await Promise.all([readyPromise, closePromise])

      const runtimeOps = (await readStubFetchBodies<{ op?: string }>("/owned-bot-runtime")).map((b) => b.op)
      expect(runtimeOps).not.toContain("replace_machine")
      expect(store.has("community-machine-handle")).toBe(false)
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
      const { handleOwnedBotRuntimeRequest, createOwnedBotRuntimeState } = await import("./owned-bot-runtime")
      const { INTERNAL_USER_TARGET_HEADER } = await import("../internal-user-broadcast")
      const userStorage = new Map<string, unknown>()
      const userCtx = {
        storage: {
          get: vi.fn(async (key: string) => userStorage.get(key)),
          put: vi.fn(async (key: string, value: unknown) => { userStorage.set(key, value) }),
          delete: vi.fn(async (key: string) => { userStorage.delete(key) }),
        },
        getWebSockets: () => [],
      } as unknown as DurableObjectState
      const userContext = {
        ctx: userCtx,
        env: {},
        log: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
        ownedBotRuntime: createOwnedBotRuntimeState(),
      } as any
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/owned-bot-runtime") {
          return handleOwnedBotRuntimeRequest(userContext, req)
        }
        return new Response("ok")
      })

      try {
        const { durable, ws } = createConnectedMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
          machine: { daemonVersion: "0.1.78", lastSeenAt: "2026-12-19T00:00:00.000Z" },
          priorDaemonVersion: "0.1.78",
          priorStatus: "online",
        }))
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot-idle", name: "IdleBot", discriminator: "0001", description: "" },
          { id: "bot-working", name: "WorkBot", discriminator: "0002", description: "" },
        ])
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true } as any)
        mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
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
        await sendWsJson(durable, ws, { type: "agent_activity", agentId: "bot-idle", state: "idle", clones: [idleClone] })
        await sendWsJson(durable, ws, { type: "agent_activity", agentId: "bot-working", state: "running", clones: [activeClone] })
        expect(userContext.ownedBotRuntime.byBotId.get("bot-idle")).toMatchObject(expectedIdleBot)
        expect(userContext.ownedBotRuntime.byBotId.get("bot-working")).toMatchObject({ online: true, state: "working", clones: [expectedSanitizedClone] })

        // 2. Old-daemon steady-state ready resend preserves idle bot's clone & keeps working bot working with clones.
        await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-idle", "bot-working"], daemonVersion: "0.1.78" }))
        expect(userContext.ownedBotRuntime.byBotId.get("bot-idle")).toMatchObject(expectedIdleBot)
        expect(userContext.ownedBotRuntime.byBotId.get("bot-working")).toMatchObject({ online: true, state: "working", clones: [expectedSanitizedClone] })

        // 3. New-daemon steady-state ready resend keeps idle & working clones intact.
        await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-working"], daemonVersion: "0.1.79" }))
        expect(userContext.ownedBotRuntime.byBotId.get("bot-idle")).toMatchObject(expectedIdleBot)
        expect(userContext.ownedBotRuntime.byBotId.get("bot-working")).toMatchObject({ online: true, state: "working", clones: [expectedSanitizedClone] })

        // 3b. Overlapping reconnect on a fresh socket (controlHeartbeat not yet true) clears stale clones immediately.
        const freshWs = createMachineSocket({ userId: "u_owner", machineId: "cm_1", credentialHash: "hash_1", authenticated: true })
        await sendWsJson(durable, freshWs, makeReadyFrame({ runningAgents: ["bot-working"], daemonVersion: "0.1.79" }))
        expect(userContext.ownedBotRuntime.byBotId.get("bot-idle")).toMatchObject({ online: true, state: "idle", clones: [] })
        expect(userContext.ownedBotRuntime.byBotId.get("bot-working")).toMatchObject({ online: true, state: "working", clones: [] })

        // 4. Cold reconnect after machine offline still restores bot-working to working and bot-idle to idle.
        const offlineResp = await handleOwnedBotRuntimeRequest(userContext, new Request("http://internal/owned-bot-runtime", {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "u_owner" },
          body: JSON.stringify({ op: "offline_machine", machineId: "cm_1" }),
        }))
        expect(offlineResp.status).toBe(200)
        expect(userContext.ownedBotRuntime.byBotId.get("bot-working")).toMatchObject({ online: false, state: "offline", clones: [] })
        await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-working"], daemonVersion: "0.1.79" }))
        expect(userContext.ownedBotRuntime.byBotId.get("bot-idle")).toMatchObject({ online: true, state: "idle", clones: [] })
        expect(userContext.ownedBotRuntime.byBotId.get("bot-working")).toMatchObject({ online: true, state: "working", clones: [] })
      } finally {
        mockStubFetch.mockReset().mockResolvedValue(new Response("ok"))
      }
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
          return handleOwnedBotRuntimeRequest(userContext, req)
        }
        return new Response("ok")
      })
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true } as any)
      mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-1", name: "Bot1", discriminator: "0001", description: "" },
        { id: "bot-2", name: "Bot2", discriminator: "0002", description: "" },
      ])

      try {
        // 1. Reconnect race: slow cold ready followed immediately by agent_activity (clones + contextUsage + running)
        let resolveColdReady!: (v: unknown) => void
        mockUpsertMachineByMachineId.mockImplementationOnce(() => new Promise((r) => { resolveColdReady = r }))
        const coldReadyP = sendWsJson(durable, ws, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.1.95",
        }))
        const clone = {
          handle: "Bot1#0001#1234",
          purpose: "Active task",
          status: "working" as const,
          createdAt: "2026-12-27T00:00:00.000Z",
          channelId: "ch_side_1",
        }
        const activityP = sendWsJson(durable, ws, {
          type: "agent_activity",
          agentId: "bot-1",
          state: "running",
          mainState: "running",
          clones: [clone],
          contextUsage: { used: 42_000, limit: 200_000 },
        })
        await vi.waitFor(() => expect(resolveColdReady).toBeTypeOf("function"))
        resolveColdReady(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.1.95" },
          priorStatus: "offline",
        }))
        await Promise.all([coldReadyP, activityP])

        expect(userContext.ownedBotRuntime.byBotId.get("bot-1")).toMatchObject({
          online: true,
          state: "working",
          clones: [expect.objectContaining({ id: "ch_side_1", purpose: "Active task", status: "working" })],
        })
        expect(userContext.ownedBotRuntime.contextUsageByBotId.get("bot-1")).toEqual({ used: 42_000, limit: 200_000 })

        // 2. Steady-state race: slow ready with runningMainAgents: [] arrives while bot-1 emits newer agent_activity -> no working->idle clobber
        mockReconcileBotActivityFromRunningAgents.mockClear()
        let resolveSteadyReady!: (v: unknown) => void
        mockUpsertMachineByMachineId.mockImplementationOnce(() => new Promise((r) => { resolveSteadyReady = r }))
        const steadyReadyP = sendWsJson(durable, ws, makeReadyFrame({
          runningAgents: [],
          runningMainAgents: [],
          daemonVersion: "0.1.95",
        }))
        const newerActivityP = sendWsJson(durable, ws, {
          type: "agent_activity",
          agentId: "bot-1",
          state: "running",
          mainState: "running",
          clones: [clone],
          contextUsage: { used: 50_000, limit: 200_000 },
        })
        await vi.waitFor(() => expect(resolveSteadyReady).toBeTypeOf("function"))
        resolveSteadyReady(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.1.95" },
          priorStatus: "online",
        }))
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
        let resolveFirstReady!: (v: unknown) => void
        mockUpsertMachineByMachineId
          .mockImplementationOnce(() => new Promise((r) => { resolveFirstReady = r }))
          .mockResolvedValueOnce(makeMachineTransition({
            machine: { id: "cm_1", status: "online", daemonVersion: "0.1.95" },
            priorStatus: "online",
          }))
        const r1 = sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [], runningMainAgents: [] }))
        const r2 = sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-2"], runningMainAgents: ["bot-2"] }))
        await vi.waitFor(() => expect(resolveFirstReady).toBeTypeOf("function"))
        resolveFirstReady(makeMachineTransition({
          machine: { id: "cm_1", status: "online", daemonVersion: "0.1.95" },
          priorStatus: "online",
        }))
        await Promise.all([r1, r2])

        expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledTimes(1)
        expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", ["bot-2"])
        expect(userContext.ownedBotRuntime.byBotId.get("bot-2")).toMatchObject({ online: true, state: "working" })
      } finally {
        mockStubFetch.mockReset().mockResolvedValue(new Response("ok"))
      }
    })

    it("uses runningMainAgents to keep clone-only working bots idle on main while preserving D1 activity reconciliation", async () => {
      const { durable, ws } = createConnectedMachineDO()
      mockUpsertMachineByMachineId.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", daemonVersion: "0.1.95" },
        priorStatus: "offline",
      }))
      mockReconcileBotActivityFromRunningAgents.mockResolvedValueOnce([])
      mockListBotsForMachine.mockResolvedValueOnce([
        { id: "bot-main", name: "MainBot", discriminator: "0001", description: "" },
        { id: "bot-clone-only", name: "CloneBot", discriminator: "0002", description: "" },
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
          {
            botId: "bot-main",
            online: true,
            state: "working",
            preserveExistingClones: false,
            preserveExistingContextUsage: false,
            preserveOnlineState: false,
          },
          {
            botId: "bot-clone-only",
            online: true,
            state: "idle",
            preserveExistingClones: false,
            preserveExistingContextUsage: false,
            preserveOnlineState: false,
          },
        ],
      }])
    })

    it("fences stale in-flight agent_activity after webSocketClose so offline machines are never resurrected", async () => {
      const { durable, ws, getWebSockets } = createConnectedMachineDO()
      let resolveBinding!: (v: { machineId: string; runtime: string; isActive?: boolean } | null) => void
      mockGetBotBinding.mockImplementationOnce(() => new Promise((r) => { resolveBinding = r }))
      mockMarkMachineOffline.mockResolvedValueOnce({
        id: "cm_1",
        userId: "u_1",
        status: "offline",
        lastSeenAt: "2026-12-27T00:00:00.000Z",
      })
      mockListBotsForMachine.mockResolvedValueOnce([])

      const activityP = sendWsJson(durable, ws, {
        type: "agent_activity",
        agentId: "bot-1",
        state: "running",
      })
      await vi.waitFor(() => expect(resolveBinding).toBeTypeOf("function"))

      // Machine disconnects while agent_activity is suspended in D1 binding lookup
      getWebSockets.mockReturnValue([])
      const closePromise = durable.webSocketClose(ws as unknown as WebSocket, 1006, "dropped", false)
      await Promise.resolve()
      await Promise.resolve()
      mockStubFetch.mockClear()
      mockUpdateProfile.mockClear()

      // Even if a replacement socket ws2 reconnects before old ws1's D1 call resolves, old ws1 stays fenced!
      const ws2 = createMachineSocket()
      getWebSockets.mockReturnValue([ws2])
      resolveBinding({ machineId: "cm_1", runtime: "claude", isActive: true })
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
        mockListBotsForMachine.mockResolvedValueOnce([
          { id: "bot-1", name: "Bot", discriminator: "0001", description: "" },
        ])
        mockMarkMachineOffline.mockResolvedValueOnce({
          id: "cm_1",
          userId: "u_1",
          status: "offline",
          lastSeenAt: "2026-12-27T00:00:00.000Z",
        })
        let resolveHandlePut!: () => void
        const origPut = storage.put.getMockImplementation()!
        storage.put.mockImplementation(async (keyOrEntries: string | Record<string, unknown>, val?: unknown) => {
          if (keyOrEntries === "community-machine-handle") {
            await new Promise<void>((r) => { resolveHandlePut = r })
          }
          return origPut(keyOrEntries, val)
        })

        const readyP = sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-1"], runningMainAgents: ["bot-1"] }))
        await vi.waitFor(() => expect(resolveHandlePut).toBeTypeOf("function"))

        getWebSockets.mockReturnValue([])
        const closeP = durable.webSocketClose(ws as unknown as WebSocket, 1006, "dropped", false)
        await Promise.resolve()
        await Promise.resolve()
        mockStubFetch.mockClear()
        resolveHandlePut()
        await Promise.all([readyP, closeP])

        expect(store.has("community-machine-handle")).toBe(false)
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
        mockGetBotBinding.mockResolvedValueOnce({ machineId: "cm_1", runtime: "claude", isActive: true })
        mockGetProfile.mockResolvedValueOnce({ statusEmoji: null, statusText: null })

        await durable.alarm()
        mockStubFetch.mockClear()
        await sendWsJson(durable, ws2, { type: "agent_activity", agentId: "bot-1", state: "running" })
        expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([expect.objectContaining({
          op: "upsert_bot",
          botId: "bot-1",
          online: true,
          state: "working",
        })])
      }
    })

    it("retries listBotsForMachine and recovers failed replace_machine on heartbeat alarm", async () => {
      const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
      mockWithD1Retry.mockImplementation(
        async <T>(fn: () => Promise<T>, opts?: { route?: string }): Promise<T> =>
          withD1Retry(fn, { ...opts, baseDelayMs: 0 }),
      )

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
          .mockResolvedValueOnce([{ id: "bot-1", name: "Bot", discriminator: "0001", description: "" }])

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
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot-1", name: "Bot", discriminator: "0001", description: "" },
        ])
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
        mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T14:51:20.000Z" },
          priorStatus: "online",
        }))
        await durable.alarm()
        expect(await readStubFetchBodies("/owned-bot-runtime")).toEqual([])
        expect((ws._attachment as { presenceRenewedAt?: number } | null)?.presenceRenewedAt).toBeUndefined()

        // Next heartbeat alarm retries replace_machine and stamps presenceRenewedAt once D1 + User DO recover.
        mockStubFetch.mockClear()
        mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
          machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T14:51:30.000Z" },
          priorStatus: "online",
        }))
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

    it("wipes ghost clones/context on back-to-back ready#2 when ready#1 never ran replace_machine", async () => {
      const { durable, ws: ws1, getWebSockets } = createConnectedMachineDO()
      const ws2 = createMachineSocket({ userId: "u_1", machineId: "cm_1", authenticated: true })
      const runtimeBodies: Array<{
        op?: string
        bots?: Array<{
          botId: string
          preserveExistingClones?: boolean
          preserveExistingContextUsage?: boolean
        }>
      }> = []
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/owned-bot-runtime") {
          runtimeBodies.push(await req.clone().json() as (typeof runtimeBodies)[number])
        }
        return new Response("ok")
      })
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-1", name: "Bot", discriminator: "0001", description: "" },
      ])
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])

      // ws2 sends ready#1 while ws1 is still open. Before ready#1 finishes D1, ws2 sends ready#2.
      // ready#1 commits D1 and stamps controlHeartbeat: true on ws2, then bails at isSuperseded()
      // BEFORE calling replace_machine (so runtimeSynced is NOT stamped!).
      let resolveD1Ready1!: (v: unknown) => void
      mockUpsertMachineByMachineId.mockReset()
      mockUpsertMachineByMachineId
        .mockImplementationOnce(() => new Promise((resolve) => { resolveD1Ready1 = resolve }))
        .mockResolvedValue(makeMachineTransition({
          machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T17:00:00.000Z" },
          priorStatus: "online",
          priorDaemonVersion: "0.2.0",
        }))

      getWebSockets.mockReturnValue([ws1, ws2])
      const p1 = sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      await vi.waitFor(() => expect(resolveD1Ready1).toBeTypeOf("function"))

      // Queue back-to-back ready#2 on ws2 while ready#1 is in D1!
      const p2 = sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      resolveD1Ready1(makeMachineTransition({
        machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T17:00:00.000Z" },
        priorStatus: "online",
        priorDaemonVersion: "0.2.0",
      }))
      await Promise.all([p1, p2])

      // ready#2 MUST NOT treat controlHeartbeat: true as steady-state runtime sync:
      // preserveExistingClones and preserveExistingContextUsage MUST be false to wipe ghost state!
      expect(runtimeBodies).toHaveLength(1)
      expect(runtimeBodies[0]).toEqual(expect.objectContaining({
        op: "replace_machine",
        bots: [expect.objectContaining({
          botId: "bot-1",
          preserveExistingClones: false,
          preserveExistingContextUsage: false,
        })],
      }))
      expect((ws2._attachment as { runtimeSynced?: boolean } | null)?.runtimeSynced).toBe(true)

      // Subsequent steady-state ready#3 on ws2 (after runtimeSynced: true) preserves clones & context.
      runtimeBodies.length = 0
      await sendWsJson(durable, ws2, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]).toEqual(expect.objectContaining({
        op: "replace_machine",
        bots: [expect.objectContaining({
          botId: "bot-1",
          preserveExistingClones: true,
          preserveExistingContextUsage: true,
        })],
      }))
    })

    it(
      "preserves live activity after transient replace_machine failure and stamps runtimeSynced on alarm recovery",
      async () => {
      vi.useFakeTimers()
      const startMs = Date.UTC(2026, 11, 28, 18, 0, 0)
      vi.setSystemTime(startMs)
      const { durable, ws, getWebSockets } = createConnectedMachineDO()
      getWebSockets.mockReturnValue([ws])
      const runtimeBodies: Array<{
        op?: string
        bots?: Array<{
          botId: string
          preserveExistingClones?: boolean
          preserveExistingContextUsage?: boolean
        }>
      }> = []
      let failRuntime = true
      mockStubFetch.mockImplementation(async (req: Request) => {
        if (new URL(req.url).pathname === "/owned-bot-runtime") {
          runtimeBodies.push(await req.clone().json() as (typeof runtimeBodies)[number])
          if (failRuntime) return new Response("unavailable", { status: 503 })
        }
        return new Response("ok")
      })
      mockListBotsForMachine.mockResolvedValue([
        { id: "bot-active", name: "Active", discriminator: "0001", description: "" },
        { id: "bot-idle", name: "Idle", discriminator: "0002", description: "" },
      ])
      mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T18:00:00.000Z" },
        priorStatus: "offline",
        priorDaemonVersion: "0.2.0",
      }))

      // 1. ready#1 fails replace_machine -> runtimeSynced stays false, firstReadySeq stays out of attachment.
      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect((ws._attachment as { runtimeSynced?: boolean; firstReadySeq?: number } | null)).toMatchObject({
        runtimeSynced: false,
      })
      expect((ws._attachment as { firstReadySeq?: number } | null)?.firstReadySeq).toBeUndefined()

      // 2. Live agent_activity arrives for bot-active before the 30s alarm.
      mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true })
      mockGetProfile.mockResolvedValue({ statusEmoji: null, statusText: null })
      await sendWsJson(durable, ws, {
        type: "agent_activity",
        agentId: "bot-active",
        state: "running",
      })

      // 3. Quota ready#2 arrives before alarm while replace_machine still fails:
      //    bot-active MUST preserve clones/context via firstReadySeq, while bot-idle stays false.
      runtimeBodies.length = 0
      mockUpsertMachineByMachineId.mockResolvedValue(makeMachineTransition({
        machine: { daemonVersion: "0.2.0", lastSeenAt: "2026-12-28T18:00:05.000Z" },
        priorStatus: "online",
        priorDaemonVersion: "0.2.0",
      }))
      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: ["bot-active"], daemonVersion: "0.2.0" }))
      const activeBot = runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-active")
      const idleBot = runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-idle")
      expect(activeBot).toMatchObject({ preserveExistingClones: true, preserveExistingContextUsage: true })
      expect(idleBot).toMatchObject({ preserveExistingClones: false, preserveExistingContextUsage: false })

      // 4. Alarm recovers pendingOwnedBotRuntimeSync -> stamps runtimeSynced: true on live ws.
      failRuntime = false
      mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
        machine: { id: "cm_1", status: "online", lastSeenAt: "2026-12-28T18:00:30.000Z" },
        priorStatus: "online",
      }))
      await durable.alarm()
      expect((ws._attachment as { runtimeSynced?: boolean } | null)?.runtimeSynced).toBe(true)

      // 5. Subsequent quota ready#3 preserves clones/context for ALL bots (even bot-idle).
      runtimeBodies.length = 0
      await sendWsJson(durable, ws, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots).toEqual([
        expect.objectContaining({
          botId: "bot-active",
          preserveExistingClones: true,
          preserveExistingContextUsage: true,
        }),
        expect.objectContaining({
          botId: "bot-idle",
          preserveExistingClones: true,
          preserveExistingContextUsage: true,
        }),
      ])

      // 6. N-1 socket (controlHeartbeat: true, runtimeSynced: undefined) keeps steady-state preservation.
      const legacyWs = createMachineSocket({
        userId: "u_1",
        machineId: "cm_1",
        authenticated: true,
        controlHeartbeat: true,
      })
      getWebSockets.mockReturnValue([legacyWs])
      runtimeBodies.length = 0
      await sendWsJson(durable, legacyWs, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots?.every((b) => b.preserveExistingClones && b.preserveExistingContextUsage))
        .toBe(true)
      expect((legacyWs._attachment as { runtimeSynced?: boolean } | null)?.runtimeSynced).toBe(true)

      // 7. Post-hibernation fresh isolate with { controlHeartbeat: true, runtimeSynced: false }:
      //    post-wake agent_activity (seq 1) preserves clones/context on quota ready (seq 2), while untouched bots wipe.
      const { durable: wokenDo, getWebSockets: wokenGetWs } = createConnectedMachineDO()
      const wokenWs = createMachineSocket({
        userId: "u_1",
        machineId: "cm_1",
        authenticated: true,
        controlHeartbeat: true,
        runtimeSynced: false,
      })
      wokenGetWs.mockReturnValue([wokenWs])
      await sendWsJson(wokenDo, wokenWs, {
        type: "agent_activity",
        agentId: "bot-active",
        state: "idle",
      })
      runtimeBodies.length = 0
      await sendWsJson(wokenDo, wokenWs, makeReadyFrame({ runningAgents: [], daemonVersion: "0.2.0" }))
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-active")).toMatchObject({
        preserveExistingClones: true,
        preserveExistingContextUsage: true,
      })
      expect(runtimeBodies[0]?.bots?.find((b) => b.botId === "bot-idle")).toMatchObject({
        preserveExistingClones: false,
        preserveExistingContextUsage: false,
      })
    })
  })
})
