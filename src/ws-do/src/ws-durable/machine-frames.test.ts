import { BUSINESS_SCHEMA_VERSION, type ProviderQuotaSnapshot } from "@alook/shared"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockWebSocket } from "../__mocks__/cf"
import {
  cleanupHarness,
  createDO,
  mockD1Batch,
  mockFindCredentialByHash,
  mockGetBotBinding,
  mockGetFriendUserIds,
  mockGetMachineByIdForUser,
  mockGetProfile,
  mockListBotsForMachine,
  mockLogDebug,
  mockLogWarn,
  mockReconcileBotActivityFromRunningAgents,
  mockStubFetch,
  mockUpdateProfile,
  mockUpsertMachineByMachineId,
  mockWithD1Retry,
  resetHarness,
  createMachineDO,
  createMachineSocket,
} from "./test-harness"
import { RUNTIME_ERROR_KEY } from "./internal"
import {
  clearRuntimeErrorOverlay,
  markRuntimeErrorOverlayPresence,
} from "./machine-ready"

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
          const bindings = values.map(value => {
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
        if (typeof statement !== "object" || statement === null
          || !("run" in statement) || typeof statement.run !== "function") {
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
  return sqlite.prepare("SELECT * FROM community_machine_backend_quota WHERE machine_id = 'cm_1' ORDER BY agent_backend_id")
    .all().map(({ limits, daily_history, ...row }) => ({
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
        const { durable, store } = createDO()
        // Prime cached identity as if accept already ran.
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "0".repeat(64),
        })
        mockGetMachineByIdForUser.mockResolvedValue({
          id: "cm_1",
          hostname: "host",
          availableRuntimes: [{ id: "codex" }],
        })

        const ws = createMachineSocket()

        const frame = JSON.stringify({
          type: "session.error",
          code: "runtime_not_available",
          agentId: "a1",
          payload: { requested: "unknown-runtime", available: ["codex"] },
        })
        await durable.webSocketMessage(ws as any, frame)

        const overlay = store.get("community-machine-runtime-error") as
          | { requested: string; available: string[]; at: string }
          | undefined
        expect(overlay).toBeDefined()
        expect(overlay?.requested).toBe("unknown-runtime")
        expect(overlay?.available).toEqual(["codex"])

        // Fan-out went to the user DO with the overlay attached.
        expect(mockStubFetch).toHaveBeenCalled()
        const call = mockStubFetch.mock.calls.find((c: any[]) =>
          (c[0] as Request).url.endsWith("/community-broadcast")
        )
        const body = JSON.parse(await (call![0] as Request).clone().text()) as {
          type: string
          machine: { lastRuntimeError?: { requested: string; available: string[] } }
        }
        expect(body.type).toBe("community:machine.updated")
        expect(body.machine.lastRuntimeError).toMatchObject({
          requested: "unknown-runtime",
          available: ["codex"],
        })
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
        const { durable, getWebSockets } = createMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValue({
          machine: {
            id: "cm_1",
            hostname: "host",
            availableRuntimes: [{ id: "claude" }],
            status: "online",
            lastSeenAt: "2026-07-06T00:00:00.000Z",
          },
          priorLastSeenAt: "2026-07-05T00:00:00.000Z",
          priorAvailableRuntimes: [{ id: "claude" }],
          priorStatus: "offline",
        })

        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])

        // The wire frame the daemon actually sends — see WsControlChannel.reportReady.
        const frame = JSON.stringify({
          type: "ready",
          runtimeReport: [{
            id: "claude",
            version: "1.0.0",
            reasoning: {
              updateMode: "unsupported",
              models: [{ id: "opus", supportedReasoningEfforts: [] }],
            },
          }],
          capabilities: ["control-heartbeat-v1"],
          runningAgents: [],
          hostname: "my-mac",
          platform: "darwin",
          arch: "arm64",
          osRelease: "23.0.0",
          daemonVersion: "0.1.0",
          timeZone: "Asia/Shanghai",
          deviceFingerprint: "f".repeat(64),
        })
        await durable.webSocketMessage(ws as any, frame)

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
            reasoning: {
              updateMode: "unsupported",
              models: [{ id: "opus", supportedReasoningEfforts: [] }],
            },
          }],
        })
        expect(credentialHash).toBe("0".repeat(64))
      })

      it("replaces an older catalog with an honestly absent current snapshot", async () => {
        const { durable, getWebSockets } = createMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValue({
          machine: { id: "cm_1", availableRuntimes: [{ id: "codex" }], status: "online" },
          priorAvailableRuntimes: [{
            id: "codex",
            reasoning: {
              updateMode: "unsupported",
              models: [{ id: "old-model", supportedReasoningEfforts: [] }],
            },
          }],
          priorStatus: "online",
        })
        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "ready",
          runtimeReport: [{ id: "codex", status: "healthy" }],
          capabilities: ["control-heartbeat-v1"],
          runningAgents: [],
        }))

        expect(mockUpsertMachineByMachineId.mock.calls[0]?.[3]).toMatchObject({
          availableRuntimes: [{ id: "codex", status: "healthy" }],
        })
        expect(mockUpsertMachineByMachineId.mock.calls[0]?.[3].availableRuntimes[0].reasoning)
          .toBeUndefined()
      })

      it("keeps same-runtime catalogs distinct in two machine persistence writes", async () => {
        const first = createDO()
        const second = createDO()
        first.store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "machine-a",
          credentialHash: "a".repeat(64),
        })
        second.store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "machine-b",
          credentialHash: "b".repeat(64),
        })
        mockUpsertMachineByMachineId
          .mockResolvedValueOnce({ machine: { id: "machine-a" }, priorStatus: "online" })
          .mockResolvedValueOnce({ machine: { id: "machine-b" }, priorStatus: "online" })
        const socketA = createMockWebSocket()
        const socketB = createMockWebSocket()
        socketA.serializeAttachment({
          type: "community-machine",
          machineId: "machine-a",
          userId: "u_1",
          authenticated: true,
        })
        socketB.serializeAttachment({
          type: "community-machine",
          machineId: "machine-b",
          userId: "u_1",
          authenticated: true,
        })
        first.getWebSockets.mockReturnValue([socketA])
        second.getWebSockets.mockReturnValue([socketB])
        const frame = (modelId: string) => JSON.stringify({
          type: "ready",
          capabilities: ["control-heartbeat-v1"],
          runtimeReport: [{
            id: "codex",
            reasoning: {
              updateMode: "unsupported",
              models: [{ id: modelId, supportedReasoningEfforts: [] }],
            },
          }],
          runningAgents: [],
        })

        await first.durable.webSocketMessage(socketA as any, frame("a-model"))
        await second.durable.webSocketMessage(socketB as any, frame("b-model"))

        expect(mockUpsertMachineByMachineId.mock.calls.map((call) => ({
          machineId: call[2],
          modelId: call[3].availableRuntimes[0].reasoning.models[0].id,
        }))).toEqual([
          { machineId: "machine-a", modelId: "a-model" },
          { machineId: "machine-b", modelId: "b-model" },
        ])
      })

      it("persists only valid quotas for backends present in the accepted runtime report", async () => {
        const { durable, store, storage, env, getWebSockets } = createDO()
        const sqlite = quotaSqlite(env.DB)
        try {
          store.set("community-machine-identity", {
            userId: "u_1", machineId: "cm_1", credentialHash: "0".repeat(64),
          })
          mockUpsertMachineByMachineId.mockResolvedValue({
            machine: { id: "cm_1", availableRuntimes: [{ id: "codex-cli" }], status: "online" },
            priorAvailableRuntimes: [{ id: "codex-cli" }], priorStatus: "online",
          })
          const ws = createMockWebSocket()
          ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
          getWebSockets.mockReturnValue([ws])

          await durable.webSocketMessage(ws as WebSocket, JSON.stringify({
            type: "ready",
            runtimeReport: [{ id: "codex-cli" }],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
            providerQuotas: [{
              agentBackendId: "codex-cli",
              observation: { status: "error", sourceEpoch: "Q".repeat(22), code: "network", retryable: true },
            }, availableQuota("cursor", "A".repeat(22), 40)],
          }))

          expect(mockUpsertMachineByMachineId).toHaveBeenCalledOnce()
          expect(quotaRows(sqlite)).toEqual([{
            machine_id: "cm_1", agent_backend_id: "codex-cli", source_epoch: "Q".repeat(22),
            status: "error", plan_name: null, fresh_for_seconds: null, limits: null,
            daily_history: null,
            error_code: "network", retryable: 1, observed_at: expect.any(String), updated_at: expect.any(String),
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
          await durable.webSocketMessage(ws as WebSocket, JSON.stringify({
            type: "ready",
            runtimeReport: [{ id: "codex-cli" }],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
            providerQuotas: [availableQuota("codex-cli", "B".repeat(22), 50), {
              agentBackendId: "cursor", observation: { status: "error" },
            }],
          }))
          expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(2)
          expect(mockD1Batch).not.toHaveBeenCalled()
          expect(quotaRows(sqlite)).toEqual(before)
          expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
          expect(storage.put).toHaveBeenCalledWith("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
          expect(storage.setAlarm).toHaveBeenCalled()
          expect(ws.close).not.toHaveBeenCalled()
        } finally {
          sqlite.close()
        }
      })

      it("persists all four backend quotas through ready into final rows", async () => {
        const { durable, store, storage, env, getWebSockets } = createDO()
        const sqlite = quotaSqlite(env.DB)
        try {
          store.set("community-machine-identity", {
            userId: "u_1", machineId: "cm_1", credentialHash: "0".repeat(64),
          })
          mockUpsertMachineByMachineId.mockResolvedValue({
            machine: { id: "cm_1", status: "online" },
            priorAvailableRuntimes: [], priorStatus: "offline",
          })
          const ws = createMockWebSocket()
          ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
          getWebSockets.mockReturnValue([ws])
          const providerQuotas = [
            availableQuota("claude", "C".repeat(22), 10),
            availableQuota("codex-cli", "D".repeat(22), 20),
            availableQuota("grok", "G".repeat(22), 30),
            availableQuota("cursor", "A".repeat(22), 40),
          ]
          const expectedRows = structuredClone(providerQuotas).toSorted((a, b) => a.agentBackendId.localeCompare(b.agentBackendId))
            .map(({ agentBackendId, observation }) => ({
              machine_id: "cm_1", agent_backend_id: agentBackendId, source_epoch: observation.sourceEpoch,
              status: "available", plan_name: observation.planName, fresh_for_seconds: observation.freshForSeconds,
              limits: observation.limits,
              daily_history: [{
                day: expect.any(String),
                observedAt: expect.any(String),
                planName: observation.planName,
                limits: observation.limits,
              }],
              error_code: null, retryable: null,
              observed_at: expect.any(String), updated_at: expect.any(String),
            }))

          await durable.webSocketMessage(ws as WebSocket, JSON.stringify({
            type: "ready",
            runtimeReport: [{ id: "claude" }, { id: "codex-cli" }, { id: "grok" }, { id: "cursor" }],
            capabilities: ["control-heartbeat-v1"], runningAgents: [], providerQuotas,
          }))

          expect(mockUpsertMachineByMachineId).toHaveBeenCalledOnce()
          expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
          expect(storage.put).toHaveBeenCalledWith("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
          expect(storage.setAlarm).toHaveBeenCalled()
          expect(ws.close).not.toHaveBeenCalled()
          expect(quotaRows(sqlite)).toEqual(expectedRows)
        } finally {
          sqlite.close()
        }
      })

      it("persists agy quota while ignoring unsupported legacy antigravity and codex quotas without dropping valid peer quotas", async () => {
        const { durable, store, env, getWebSockets } = createDO()
        const sqlite = quotaSqlite(env.DB)
        try {
          store.set("community-machine-identity", {
            userId: "u_1", machineId: "cm_1", credentialHash: "0".repeat(64),
          })
          mockUpsertMachineByMachineId.mockResolvedValue({
            machine: { id: "cm_1", status: "online" },
            priorAvailableRuntimes: [], priorStatus: "offline",
          })
          const ws = createMockWebSocket()
          ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
          getWebSockets.mockReturnValue([ws])
          const claudeQuota = availableQuota("claude", "C".repeat(22), 25)
          const agyQuota = availableQuota("agy", "D".repeat(22), 35)
          await durable.webSocketMessage(ws as WebSocket, JSON.stringify({
            type: "ready",
            runtimeReport: [{ id: "claude" }, { id: "agy" }, { id: "antigravity" }, { id: "codex" }],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
            providerQuotas: [
              claudeQuota,
              agyQuota,
              { agentBackendId: "antigravity", observation: { status: "error", sourceEpoch: "A".repeat(22), code: "unavailable", retryable: false } },
              { agentBackendId: "codex", observation: { status: "error", sourceEpoch: "B".repeat(22), code: "unavailable", retryable: false } },
            ],
          }))
          expect(quotaRows(sqlite)).toEqual([
            {
              machine_id: "cm_1",
              agent_backend_id: "agy",
              source_epoch: agyQuota.observation.sourceEpoch,
              status: "available",
              plan_name: agyQuota.observation.planName,
              fresh_for_seconds: agyQuota.observation.freshForSeconds,
              limits: agyQuota.observation.limits,
              daily_history: [{
                day: expect.any(String),
                observedAt: expect.any(String),
                planName: agyQuota.observation.planName,
                limits: agyQuota.observation.limits,
              }],
              error_code: null,
              retryable: null,
              observed_at: expect.any(String),
              updated_at: expect.any(String),
            },
            {
              machine_id: "cm_1",
              agent_backend_id: "claude",
              source_epoch: claudeQuota.observation.sourceEpoch,
              status: "available",
              plan_name: claudeQuota.observation.planName,
              fresh_for_seconds: claudeQuota.observation.freshForSeconds,
              limits: claudeQuota.observation.limits,
              daily_history: [{
                day: expect.any(String),
                observedAt: expect.any(String),
                planName: claudeQuota.observation.planName,
                limits: claudeQuota.observation.limits,
              }],
              error_code: null,
              retryable: null,
              observed_at: expect.any(String),
              updated_at: expect.any(String),
            },
          ])
        } finally {
          sqlite.close()
        }
      })

      it.each([
        ["missing", undefined],
        ["empty", []],
        ["null", null],
        ["duplicate backend", [availableQuota("codex-cli", "D".repeat(22), 50), availableQuota("codex-cli", "E".repeat(22), 60)]],
        ["unknown backend", [availableQuota("codex-cli", "D".repeat(22), 50), {
          agentBackendId: "unknown", observation: availableQuota("claude", "E".repeat(22), 60).observation,
        }]],
      ])("preserves saved quotas and completes core ready for a %s optional quota list", async (_name, providerQuotas) => {
        const { durable, store, storage, env, getWebSockets } = createDO()
        const sqlite = quotaSqlite(env.DB)
        try {
          store.set("community-machine-identity", {
            userId: "u_1", machineId: "cm_1", credentialHash: "0".repeat(64),
          })
          mockUpsertMachineByMachineId.mockResolvedValue({
            machine: { id: "cm_1", availableRuntimes: [{ id: "codex-cli" }], status: "online" },
            priorAvailableRuntimes: [{ id: "codex-cli" }], priorStatus: "online",
          })
          const ws = createMockWebSocket()
          ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
          getWebSockets.mockReturnValue([ws])
          const ready = { type: "ready", runtimeReport: [{ id: "codex-cli" }], capabilities: ["control-heartbeat-v1"], runningAgents: [] }
          await durable.webSocketMessage(ws as WebSocket, JSON.stringify({
            ...ready, providerQuotas: [availableQuota("codex-cli", "C".repeat(22), 10)],
          }))
          const before = quotaRows(sqlite)
          expect(before).toHaveLength(1)
          await storage.deleteAlarm()
          storage.put.mockClear()
          storage.setAlarm.mockClear()
          mockReconcileBotActivityFromRunningAgents.mockClear()
          mockD1Batch.mockClear()

          await durable.webSocketMessage(ws as WebSocket, JSON.stringify({
            ...ready, ...(providerQuotas === undefined ? {} : { providerQuotas }),
          }))

          expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(2)
          expect(mockD1Batch).not.toHaveBeenCalled()
          expect(quotaRows(sqlite)).toEqual(before)
          expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
          expect(storage.put).toHaveBeenCalledWith("community-machine-handle", { userId: "u_1", machineId: "cm_1" })
          expect(storage.setAlarm).toHaveBeenCalled()
          expect(ws.close).not.toHaveBeenCalled()
        } finally {
          sqlite.close()
        }
      })

      it("continues core ready reconciliation when optional quota persistence fails", async () => {
        const { durable, storage, getWebSockets } = createMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValue({
          machine: {
            id: "cm_1",
            hostname: "host",
            availableRuntimes: [{ id: "codex-cli" }],
            status: "online",
            lastSeenAt: "2026-08-08T00:00:00.000Z",
          },
          priorLastSeenAt: "2026-08-07T00:00:00.000Z",
          priorAvailableRuntimes: [{ id: "codex-cli" }],
          priorDaemonVersion: "0.1.0",
          priorStatus: "online",
        })
        mockD1Batch.mockRejectedValueOnce(new Error("quota D1 unavailable"))
        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "ready",
          runtimeReport: [{ id: "codex-cli" }],
          capabilities: ["control-heartbeat-v1"],
          runningAgents: [],
          providerQuotas: [{
            agentBackendId: "codex-cli",
            observation: {
              status: "error",
              sourceEpoch: "Q".repeat(22),
              code: "network",
              retryable: true,
            },
          }],
        }))

        expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(
          expect.anything(),
          "cm_1",
          [],
        )
        expect(storage.put).toHaveBeenCalled()
        expect(storage.setAlarm).toHaveBeenCalled()
        expect(mockLogWarn).toHaveBeenCalledWith(
          "provider_quota_dropped",
          expect.objectContaining({ frame_type: "ready", machineId: "cm_1" }),
        )
      })

      it.each([true, false])("retains the advertised machine Stop support=%s in the socket attachment", async (supported) => {
        const { durable, store, getWebSockets } = createDO()
        store.set("community-machine-identity", { userId: "u_1", machineId: "cm_1", credentialHash: "epoch" })
        const ws = createMockWebSocket()
        ws.serializeAttachment({ type: "community-machine", machineId: "cm_1", userId: "u_1", authenticated: true })
        getWebSockets.mockReturnValue([ws])
        mockUpsertMachineByMachineId.mockResolvedValueOnce({
          machine: { id: "cm_1", hostname: "host", availableRuntimes: [], status: "online", lastSeenAt: "now" },
          priorLastSeenAt: "before", priorAvailableRuntimes: [], priorDaemonVersion: "0.1.0", priorStatus: "online",
        })
        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "ready", runtimeReport: [], runningAgents: [],
          capabilities: ["control-heartbeat-v1", ...(supported ? ["machine-stop-v1"] : [])],
        }))
        expect(ws._attachment).toMatchObject({ machineStop: supported })
      })

      it.each([
        ["legacy ready", undefined, false],
        ["heartbeat-capable ready", ["control-heartbeat-v1"], true],
      ] as const)("capability-gates the app heartbeat lease for %s", async (_name, capabilities, expected) => {
        vi.spyOn(Date, "now").mockReturnValue(9_000_000)
        const { durable, getWebSockets } = createMachineDO({ credentialHash: "hash" })
        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])
        if (expected) {
          mockUpsertMachineByMachineId.mockResolvedValueOnce({
            machine: {
              id: "cm_1",
              hostname: "host",
              availableRuntimes: [],
              status: "online",
              lastSeenAt: "now",
            },
            priorLastSeenAt: "before",
            priorAvailableRuntimes: [],
            priorDaemonVersion: "0.1.0",
            priorStatus: "online",
          })
        }

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "ready",
          runtimeReport: [],
          runningAgents: [],
          ...(capabilities ? { capabilities } : {}),
        }))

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
        const { durable, store } = createMachineDO()

        const ws = createMachineSocket()

        // The (broken) wrapped shape — schema rejects → DO drops → no DB write.
        const frame = JSON.stringify({
          type: "ready",
          ready: {
            runtimeReport: [{ id: "claude" }],
            runningAgents: [],
            hostname: "my-mac",
          },
        })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockUpsertMachineByMachineId).not.toHaveBeenCalled()
      })
    })

  describe("community-machine — control-plane receipt scope", () => {
      it("consumes but does not accept a diagnostics receipt from a mismatched machine socket", async () => {
        const { durable, store } = createMachineDO({ credentialHash: "hash" })
        const ws = createMachineSocket({ machineId: "cm_other" })
        mockLogDebug.mockClear()

        await durable.webSocketMessage(ws as any, JSON.stringify({
          type: "diagnostics_ack",
          reportId: "dbr_0123456789abcdef",
        }))

        expect(mockLogDebug).not.toHaveBeenCalledWith(
          "diagnostics command receipted",
          expect.anything(),
        )
      })
    })

  describe("community-machine — ready frame reconciles bot activity", () => {
      beforeEach(() => {
        mockUpsertMachineByMachineId.mockReset()
        mockReconcileBotActivityFromRunningAgents.mockReset().mockResolvedValue([])
        mockStubFetch.mockClear()
      })

      it("a ready frame whose runningAgents disagrees with persisted state fans out community:status.update for each cleared bot", async () => {
        const { durable, getWebSockets } = createMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValue({
          machine: {
            id: "cm_1",
            hostname: "host",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: "2026-07-13T00:00:00.000Z",
          },
          priorLastSeenAt: "2026-07-12T00:00:00.000Z",
          priorAvailableRuntimes: [],
          priorStatus: "online",
        })
        mockReconcileBotActivityFromRunningAgents.mockResolvedValue([
          { botUserId: "bot_1", statusEmoji: "💤", statusText: "Idle" },
          { botUserId: "bot_2", statusEmoji: "💤", statusText: "Idle" },
        ])
        mockGetFriendUserIds.mockResolvedValue(["viewer-1"])

        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])

        const frame = JSON.stringify({
          type: "ready",
          runtimeReport: [],
          capabilities: ["control-heartbeat-v1"],
          runningAgents: [],
        })
        await durable.webSocketMessage(ws as any, frame)

        expect(mockReconcileBotActivityFromRunningAgents).toHaveBeenCalledWith(expect.anything(), "cm_1", [])
        const activityCalls = mockStubFetch.mock.calls.filter((c: any[]) => (c[0] as Request).url.endsWith("/community-broadcast"))
        const bodies = await Promise.all(activityCalls.map((c: any[]) => (c[0] as Request).clone().text()))
        const parsed = bodies.map((b) => JSON.parse(b)).filter((b) => b.type === "community:status.update")
        expect(parsed).toEqual(
          expect.arrayContaining([
            { schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:status.update", userId: "bot_1", statusEmoji: "💤", statusText: "Idle" },
            { schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:status.update", userId: "bot_2", statusEmoji: "💤", statusText: "Idle" },
          ])
        )
      })

      it("emits no status.update fan-out when reconciliation finds no changes", async () => {
        const { durable, getWebSockets } = createMachineDO()
        mockUpsertMachineByMachineId.mockResolvedValue({
          machine: {
            id: "cm_1",
            hostname: "host",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: "2026-07-13T00:00:00.000Z",
          },
          priorLastSeenAt: "2026-07-12T00:00:00.000Z",
          priorAvailableRuntimes: [],
          priorStatus: "online",
        })
        mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])

        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])

        const frame = JSON.stringify({
          type: "ready",
          runtimeReport: [],
          capabilities: ["control-heartbeat-v1"],
          runningAgents: [],
        })
        await durable.webSocketMessage(ws as any, frame)

        const activityCalls = mockStubFetch.mock.calls.filter((c: any[]) => (c[0] as Request).url.endsWith("/community-broadcast"))
        const bodies = await Promise.all(activityCalls.map((c: any[]) => (c[0] as Request).clone().text()))
        const parsed = bodies.map((b) => JSON.parse(b)).filter((b) => b.type === "community:status.update")
        expect(parsed).toEqual([])
      })

      it("syncs telemetryCache on ready activity reconciliation so an immediate agent_activity(running) writes and broadcasts", async () => {
        const { durable, getWebSockets } = createMachineDO()
        mockGetBotBinding.mockResolvedValue({ machineId: "cm_1", runtime: "claude", isActive: true } as any)
        mockGetProfile.mockResolvedValue({ statusEmoji: "💤", statusText: "Idle" })
        mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
        mockUpsertMachineByMachineId.mockResolvedValue({
          machine: {
            id: "cm_1",
            hostname: "host",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: "2026-07-13T00:00:00.000Z",
          },
          priorLastSeenAt: "2026-07-12T00:00:00.000Z",
          priorAvailableRuntimes: [],
          priorStatus: "online",
        })

        const ws = createMachineSocket()
        getWebSockets.mockReturnValue([ws])

        // 1. Prime telemetryCache with running status via agent_activity(running).
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }),
        )
        expect(mockUpdateProfile).toHaveBeenCalledTimes(1)

        // 2. Ready frame reconciles bot_1 back to Idle in D1 (must also update telemetryCache).
        mockReconcileBotActivityFromRunningAgents.mockResolvedValue([
          { botUserId: "bot_1", statusEmoji: "💤", statusText: "Idle" },
        ])
        mockUpdateProfile.mockClear()
        mockStubFetch.mockClear()
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "ready",
            runtimeReport: [],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
          }),
        )

        // 3. Immediate agent_activity(running) within the 30s cache TTL must see Idle (not stale running),
        //    update D1 back to running, and broadcast STATUS_UPDATE(running).
        mockUpdateProfile.mockClear()
        mockStubFetch.mockClear()
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({ type: "agent_activity", agentId: "bot_1", state: "running" }),
        )

        expect(mockUpdateProfile).toHaveBeenCalledWith(
          expect.anything(),
          "bot_1",
          { statusEmoji: "⚡", statusText: "Working on it" },
        )
        const activityCalls = mockStubFetch.mock.calls.filter((c: any[]) => (c[0] as Request).url.endsWith("/community-broadcast"))
        const bodies = await Promise.all(activityCalls.map((c: any[]) => (c[0] as Request).clone().text()))
        const parsed = bodies.map((b) => JSON.parse(b)).filter((b) => b.type === "community:status.update")
        expect(parsed).toContainEqual({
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

      function machineWs() {
        const ws = createMachineSocket()
        return ws
      }

      function seedIdentity(store: Map<string, unknown>) {
        store.set("community-machine-identity", {
          userId: "u_1",
          machineId: "cm_1",
          credentialHash: "0".repeat(64),
        })
      }

      it("observes ok command acknowledgements without persistence", async () => {
        const { durable, store, storage } = createDO()
        seedIdentity(store)

        await durable.webSocketMessage(
          machineWs() as any,
          JSON.stringify({ type: "agent_wake_ack", agentId: "bot_1", launchId: "l_1", status: "ok" }),
        )
        await durable.webSocketMessage(
          machineWs() as any,
          JSON.stringify({ type: "agent_stopped_ack", agentId: "bot_1", launchId: "l_1", status: "ok" }),
        )

        expect(mockLogDebug).toHaveBeenCalledTimes(2)
        expect(storage.put).not.toHaveBeenCalled()
        expect(storage.delete).not.toHaveBeenCalled()
        expect(mockStubFetch).not.toHaveBeenCalled()
      })

      it("does not evict pending attribution for stopped errors or malformed wake launch ids", async () => {
        const { durable, store, storage } = createDO()
        seedIdentity(store)
        store.set("reset-pending:l_stopped", { kind: "session_reset", trigger: "single" })
        store.set("reset-pending:l_wake", { kind: "nap" })

        await durable.webSocketMessage(
          machineWs() as any,
          JSON.stringify({
            type: "agent_stopped_ack",
            agentId: "bot_1",
            launchId: "l_stopped",
            status: "error",
            error: { code: "stop_failed", message: "boom" },
          }),
        )
        await durable.webSocketMessage(
          machineWs() as any,
          JSON.stringify({
            type: "agent_wake_ack",
            agentId: "bot_1",
            launchId: 42,
            status: "error",
            error: { code: "spawn_failed", message: "boom" },
          }),
        )

        expect(store.get("reset-pending:l_stopped")).toEqual({ kind: "session_reset", trigger: "single" })
        expect(store.get("reset-pending:l_wake")).toEqual({ kind: "nap" })
        expect(storage.delete).not.toHaveBeenCalled()
      })

      it("normalizes malformed session-error payload fields without evicting a bogus launch", async () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date("2026-08-08T00:00:00.000Z"))
        const { durable, store, storage } = createDO()
        seedIdentity(store)
        store.set("reset-pending:l_keep", { kind: "nap" })

        await durable.webSocketMessage(
          machineWs() as any,
          JSON.stringify({
            type: "session.error",
            code: "runtime_not_available",
            launchId: 42,
            payload: { requested: 42, available: ["codex", 7, null] },
          }),
        )

        expect(store.get("community-machine-runtime-error")).toEqual({
          requested: "",
          available: ["codex"],
          at: "2026-08-08T00:00:00.000Z",
        })
        expect(store.get("reset-pending:l_keep")).toEqual({ kind: "nap" })
        expect(storage.delete).not.toHaveBeenCalled()
      })

      it("stops ready processing before reconciliation, handle storage, and alarm when the row is missing", async () => {
        const { durable, store, storage } = createDO()
        seedIdentity(store)
        mockUpsertMachineByMachineId.mockResolvedValue(null)

        await durable.webSocketMessage(
          machineWs() as any,
          JSON.stringify({
            type: "ready",
            runtimeReport: [],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
          }),
        )

        expect(mockReconcileBotActivityFromRunningAgents).not.toHaveBeenCalled()
        expect(storage.put).not.toHaveBeenCalled()
        expect(storage.setAlarm).not.toHaveBeenCalled()
      })

      it("classifies ready write failures while keeping the socket open", async () => {
        const { durable, store } = createDO()
        seedIdentity(store)
        mockUpsertMachineByMachineId.mockRejectedValue(new Error("D1 unavailable"))
        const ws = machineWs()

        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "ready",
            runtimeReport: [],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
          }),
        )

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

        const { durable, store, storage, getWebSockets } = createDO()
        seedIdentity(store)
        const machine = {
          id: "cm_1",
          hostname: "host",
          daemonVersion: "0.1.7",
          availableRuntimes: [{ id: "claude" }],
          status: "online",
          lastSeenAt: "2026-11-02T00:00:00.000Z",
        }
        mockUpsertMachineByMachineId
          .mockRejectedValueOnce(new Error("D1_ERROR: database is locked: SQLITE_BUSY (extended: SQLITE_BUSY_SNAPSHOT)"))
          .mockResolvedValueOnce({
            machine,
            priorAvailableRuntimes: [],
            priorDaemonVersion: "",
            priorStatus: "offline",
          })
        mockListBotsForMachine.mockResolvedValue([])

        const ws = machineWs()
        getWebSockets.mockReturnValue([ws])
        await durable.webSocketMessage(
          ws as WebSocket,
          JSON.stringify({
            type: "ready",
            runtimeReport: [{ id: "claude" }],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
            daemonVersion: "0.1.7",
          }),
        )

        expect(mockWithD1Retry).toHaveBeenCalledWith(expect.any(Function), { route: "ws-do:machine-ready" })
        expect(mockUpsertMachineByMachineId).toHaveBeenCalledTimes(2)
        const bodies = await Promise.all(
          mockStubFetch.mock.calls.map(async ([request]) => await (request as Request).clone().json() as {
            type: string
            machine?: { id: string; status: string; daemonVersion: string }
          }),
        )
        expect(bodies).toContainEqual(expect.objectContaining({
          type: "community:machine.updated",
          machine: expect.objectContaining({ id: "cm_1", status: "online", daemonVersion: "0.1.7" }),
        }))
        expect(storage.setAlarm).toHaveBeenCalledTimes(1)
        expect(ws.close).not.toHaveBeenCalled()
        expect(mockLogWarn).not.toHaveBeenCalledWith("ws_frame_dropped", expect.anything())
      })

      it.each([
        ["0.1.62", "0.1.63", false],
        ["0.1.63", "0.1.63", false],
        ["0.1.62", "0.1.63", true],
        ["0.1.63", "0.1.63", true],
      ] as const)("publishes one full online machine on ready %s to %s, owner failure=%s", async (priorDaemonVersion, daemonVersion, ownerFailure) => {
        const { durable, store, storage, getWebSockets } = createDO()
        seedIdentity(store)
        const machine = { id: "cm_1", hostname: "host", daemonVersion, availableRuntimes: [], status: "online", lastSeenAt: "2026-11-02T00:00:00.000Z" }
        mockUpsertMachineByMachineId.mockResolvedValue({ machine, priorAvailableRuntimes: [], priorDaemonVersion, priorStatus: "offline" })
        mockListBotsForMachine.mockResolvedValue([{ id: "bot-1", name: "Bot", discriminator: "0001", description: "" }])
        mockGetFriendUserIds.mockResolvedValue(["viewer-1"])
        if (ownerFailure) mockStubFetch.mockRejectedValueOnce(new Error("owner unavailable"))

        const frame = JSON.stringify({ type: "ready", runtimeReport: [], capabilities: ["control-heartbeat-v1"], runningAgents: [], daemonVersion })
        const ws = machineWs()
        getWebSockets.mockReturnValue([ws])
        await durable.webSocketMessage(ws as WebSocket, frame)
        const bodies = await Promise.all(mockStubFetch.mock.calls.map(async ([request]) => await (request as Request).clone().json() as { type?: string; op?: string; machine?: { id: string; status: string; daemonVersion: string }; userId?: string; online?: boolean }))
        const machineEvents = bodies.filter(body => body.type?.startsWith("community:machine."))
        expect(machineEvents).toEqual([expect.objectContaining({ type: "community:machine.updated", machine: expect.objectContaining({ id: "cm_1", status: "online", daemonVersion }) })])
        expect(bodies.filter(body => body.type === "community:presence.update")).toEqual([expect.objectContaining({ userId: "bot-1", online: true })])
        expect(bodies.filter(body => body.op === "replace_machine")).toEqual([expect.objectContaining({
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
        mockUpsertMachineByMachineId.mockResolvedValue({ machine, priorAvailableRuntimes: [], priorDaemonVersion: daemonVersion, priorStatus: "online" })
        const secondWs = machineWs()
        getWebSockets.mockReturnValue([secondWs])
        await durable.webSocketMessage(secondWs as WebSocket, frame)
        const steadyBodies = await Promise.all(mockStubFetch.mock.calls.map(async ([request]) => await (request as Request).clone().json() as { type?: string; op?: string }))
        expect(steadyBodies.filter(body => body.type?.startsWith("community:machine."))).toEqual([])
        expect(steadyBodies.filter(body => body.type === "community:presence.update")).toEqual([])
        expect(steadyBodies.filter(body => body.op === "replace_machine")).toEqual([expect.objectContaining({
          op: "replace_machine",
          machineId: "cm_1",
        })])
      })

      it("keeps the complete owner publication and heartbeat when bound-bot lookup fails", async () => {
        const { durable, store, storage, getWebSockets } = createDO()
        seedIdentity(store)
        const machine = { id: "cm_1", hostname: "host", daemonVersion: "0.1.63", availableRuntimes: [], status: "online", lastSeenAt: "2026-11-02T00:00:00.000Z" }
        mockUpsertMachineByMachineId.mockResolvedValue({ machine, priorAvailableRuntimes: [], priorDaemonVersion: "0.1.62", priorStatus: "offline" })
        mockListBotsForMachine.mockRejectedValueOnce(new Error("D1 unavailable"))
        const ws = machineWs()
        getWebSockets.mockReturnValue([ws])

        await durable.webSocketMessage(ws as WebSocket, JSON.stringify({
          type: "ready", runtimeReport: [], capabilities: ["control-heartbeat-v1"], runningAgents: [], daemonVersion: "0.1.63",
        }))

        expect(mockStubFetch).toHaveBeenCalledTimes(1)
        const body = await (mockStubFetch.mock.calls[0]![0] as Request).clone().json()
        expect(body).toMatchObject({ type: "community:machine.updated", machine: { id: "cm_1", status: "online", daemonVersion: "0.1.63" } })
        expect(mockListBotsForMachine).toHaveBeenCalledTimes(2)
        expect(storage.setAlarm).toHaveBeenCalledTimes(1)
        expect(ws.close).not.toHaveBeenCalled()
        expect(mockLogWarn).not.toHaveBeenCalledWith("ws_frame_dropped", expect.anything())
      })

      it("replaces all bound machine bots in owned-bot-runtime on cold hibernated DO reconnect even when custom statuses leave activityChanges empty", async () => {
        const { durable, store, getWebSockets } = createDO()
        seedIdentity(store)
        const machine = { id: "cm_1", hostname: "host", daemonVersion: "0.1.63", availableRuntimes: [], status: "online", lastSeenAt: "2026-11-02T00:00:00.000Z" }
        mockUpsertMachineByMachineId.mockResolvedValue({ machine, priorAvailableRuntimes: [], priorDaemonVersion: "0.1.63", priorStatus: "online" })
        // Custom-status bots are skipped by reconcileBotActivityFromRunningAgents -> activityChanges is []
        mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
        mockListBotsForMachine.mockResolvedValue([
          { id: "bot-custom-status", name: "CustomBot", discriminator: "0001", description: "" },
          { id: "bot-running", name: "RunBot", discriminator: "0002", description: "" },
        ])

        const ws = machineWs()
        getWebSockets.mockReturnValue([ws])
        await durable.webSocketMessage(ws as WebSocket, JSON.stringify({
          type: "ready",
          runtimeReport: [],
          capabilities: ["control-heartbeat-v1"],
          runningAgents: ["bot-running"],
          daemonVersion: "0.1.63",
        }))

        const runtimeCalls = await Promise.all(
          mockStubFetch.mock.calls
            .filter(([req]) => (req as Request).url.endsWith("/owned-bot-runtime"))
            .map(async ([req]) => (await (req as Request).clone().json()) as Record<string, unknown>),
        )
        expect(runtimeCalls).toEqual([{
          op: "replace_machine",
          machineId: "cm_1",
          bots: [
            { botId: "bot-custom-status", online: true, state: "idle", preserveExistingClones: false },
            { botId: "bot-running", online: true, state: "working", preserveExistingClones: true },
          ],
        }])
      })

      it("aborts replace_machine without overwriting offline_machine when machine disconnects while listBotsForMachine is in flight", async () => {
        const { durable, store, getWebSockets } = createDO()
        seedIdentity(store)
        const machine = { id: "cm_1", hostname: "host", daemonVersion: "0.1.63", availableRuntimes: [], status: "online", lastSeenAt: "2026-11-02T00:00:00.000Z" }
        mockUpsertMachineByMachineId.mockResolvedValue({ machine, priorAvailableRuntimes: [], priorDaemonVersion: "0.1.63", priorStatus: "offline" })
        mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
        let resolveBots!: (bots: Array<{ id: string; name: string; discriminator: string; description: string }>) => void
        const botsDeferred = new Promise<Array<{ id: string; name: string; discriminator: string; description: string }>>((resolve) => { resolveBots = resolve })
        mockListBotsForMachine.mockReturnValueOnce(botsDeferred)

        const ws = machineWs()
        getWebSockets.mockReturnValue([ws])
        const readyPromise = durable.webSocketMessage(ws as WebSocket, JSON.stringify({
          type: "ready", runtimeReport: [], capabilities: ["control-heartbeat-v1"], runningAgents: ["bot-1"], daemonVersion: "0.1.63",
        }))
        await vi.waitFor(() => expect(mockListBotsForMachine).toHaveBeenCalledTimes(1))

        // Machine disconnects mid-ready before listBotsForMachine resolves
        getWebSockets.mockReturnValue([])
        await durable.webSocketClose(ws as WebSocket, 1006, "disconnect", false)
        resolveBots([{ id: "bot-1", name: "Bot", discriminator: "0001", description: "" }])
        await readyPromise

        const runtimeOps = await Promise.all(
          mockStubFetch.mock.calls
            .filter(([req]) => (req as Request).url.endsWith("/owned-bot-runtime"))
            .map(async ([req]) => ((await (req as Request).clone().json()) as { op?: string }).op),
        )
        expect(runtimeOps).not.toContain("replace_machine")
        expect(store.has("community-machine-handle")).toBe(false)
      })

      it("emits machine.updated for status or lastError drift and emits nothing for steady metadata", async () => {
        const { durable, store, getWebSockets } = createDO()
        seedIdentity(store)
        const baseMachine = {
          id: "cm_1",
          hostname: "host",
          availableRuntimes: [{ id: "codex", version: "1", status: "unhealthy", lastError: "ENOENT" }],
          status: "online",
          lastSeenAt: "2026-08-08T00:00:00.000Z",
        }
        mockUpsertMachineByMachineId.mockResolvedValue({
          machine: baseMachine,
          priorLastSeenAt: "2026-08-07T00:00:00.000Z",
          priorAvailableRuntimes: [{ id: "codex", version: "1", status: "healthy" }],
          priorDaemonVersion: "",
          priorStatus: "online",
        })

        const driftFrame = JSON.stringify({
          type: "ready",
          runtimeReport: [{ id: "codex", version: "1", status: "unhealthy", lastError: "ENOENT" }],
          capabilities: ["control-heartbeat-v1"],
          runningAgents: [],
        })
        const ws = machineWs()
        getWebSockets.mockReturnValue([ws])
        await durable.webSocketMessage(ws as any, driftFrame)

        const driftBodies = await Promise.all(
          mockStubFetch.mock.calls.map((call: any[]) => (call[0] as Request).clone().json() as Promise<any>),
        )
        expect(driftBodies.filter((body) => body.type === "community:machine.updated")).toHaveLength(1)
        expect(driftBodies.filter((body) => body.type === "community:machine.status")).toHaveLength(0)

        mockStubFetch.mockClear()
        mockUpsertMachineByMachineId.mockResolvedValue({
          machine: baseMachine,
          priorLastSeenAt: "2026-08-08T00:00:00.000Z",
          priorAvailableRuntimes: baseMachine.availableRuntimes,
          priorDaemonVersion: "",
          priorStatus: "online",
        })

        await durable.webSocketMessage(ws as any, driftFrame)

        const steadyBroadcasts = mockStubFetch.mock.calls.filter(([req]) => (req as Request).url.endsWith("/community-broadcast"))
        expect(steadyBroadcasts).toHaveLength(0)
      })

      it("emits machine.updated when daemonVersion alone changes", async () => {
        const { durable, store, getWebSockets } = createDO()
        seedIdentity(store)
        mockUpsertMachineByMachineId.mockResolvedValue({
          machine: {
            id: "cm_1",
            hostname: "host",
            daemonVersion: "0.1.7",
            availableRuntimes: [],
            status: "online",
            lastSeenAt: "2026-08-08T00:00:00.000Z",
          },
          priorLastSeenAt: "2026-08-07T00:00:00.000Z",
          priorAvailableRuntimes: [],
          priorDaemonVersion: "0.1.6",
          priorStatus: "online",
        })

        const ws = machineWs()
        getWebSockets.mockReturnValue([ws])
        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "ready",
            runtimeReport: [],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
            daemonVersion: "0.1.7",
          }),
        )

        const bodies = await Promise.all(
          mockStubFetch.mock.calls.map((call: any[]) => (call[0] as Request).clone().json() as Promise<any>),
        )
        expect(bodies.filter((body) => body.type === "community:machine.updated")).toHaveLength(1)
        expect(bodies.find((body) => body.type === "community:machine.updated")?.machine.daemonVersion).toBe("0.1.7")
      })

      it("rejects ready frames with a malformed deviceFingerprint", async () => {
        const { durable, store, getWebSockets } = createDO()
        seedIdentity(store)
        const ws = machineWs()
        getWebSockets.mockReturnValue([ws])

        await durable.webSocketMessage(
          ws as any,
          JSON.stringify({
            type: "ready",
            runtimeReport: [],
            capabilities: ["control-heartbeat-v1"],
            runningAgents: [],
            deviceFingerprint: "not-a-valid-sha256-hex",
          }),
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
                if (getCalls === 1) {
                  return await new Promise((resolve) => { resolveFirstGet = resolve })
                }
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
    })
})
