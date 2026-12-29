import { WS_EVENTS } from "@alook/shared"
import { expect, vi } from "vitest"
import type { MockWebSocket } from "./cf"
import {
  createMachineDO,
  createMachineSocket,
  makeMachineTransition,
  mockStubFetch,
  mockTouchMachineHeartbeat,
  mockWithD1Retry,
  readStubFetchBodies,
  sendWsJson,
  type WebSocketDurableObject,
} from "../ws-durable/test-harness"

export const HANDLE_KEY = "community-machine-handle"
export const IDENTITY_KEY = "community-machine-identity"
export const PENDING_SYNC_KEY = "machine_pending_sync"

export const IDLE_STATUS = { statusEmoji: "💤", statusText: "Idle" } as const
export const WORKING_STATUS = { statusEmoji: "⚡", statusText: "Working on it" } as const
export const NULL_STATUS = { statusEmoji: null, statusText: null } as const
export const ACTIVE_CLAUDE_BINDING = { machineId: "cm_1", runtime: "claude", isActive: true }

type MachineDurable = InstanceType<typeof WebSocketDurableObject>
type StatusUpdateBody = {
  type?: string
  userId?: string
  statusEmoji?: string | null
  statusText?: string | null
  isBot?: boolean
}

export function makeOfflineRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "cm_1",
    userId: "u_1",
    status: "offline",
    lastSeenAt: "2026-07-06T00:00:00.000Z",
    ...overrides,
  }
}

export function makeOnlineRow(lastSeenAt: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "cm_1",
    userId: "u_1",
    status: "online",
    lastSeenAt,
    availableRuntimes: [],
    ...overrides,
  }
}

export function makeBotRecord(id: string, name = "Bot", discriminator = "0001") {
  return { id, name, discriminator, description: "" }
}

export function makeCredentialRecord(credentialHash: string, overrides: Record<string, unknown> = {}) {
  return {
    credentialId: "cred_1",
    machineId: "cm_1",
    userId: "u_1",
    credentialHash,
    doName: "do_1",
    ...overrides,
  }
}

export function setupReadyRace(credentialHash: string, handle = true) {
  const result = createMachineDO({ credentialHash }, { handle })
  const ws = createMachineSocket()
  let liveSockets: MockWebSocket[] = [ws]
  result.getWebSockets.mockImplementation(() => liveSockets)
  return {
    ...result,
    ws,
    setLiveSockets: (next: MockWebSocket[]) => {
      liveSockets = next
    },
  }
}

export function attachHeartbeat(
  ws: MockWebSocket,
  lastHeartbeatAckAt: number,
  extra: Record<string, unknown> = {},
) {
  ws.serializeAttachment({
    ...(ws.deserializeAttachment() as Record<string, unknown>),
    controlHeartbeat: true,
    lastHeartbeatAckAt,
    ...extra,
  })
}

export function setupHeartbeatRace(credentialHash: string, lastHeartbeatAckAt: number, handle = true) {
  const race = setupReadyRace(credentialHash, handle)
  attachHeartbeat(race.ws, lastHeartbeatAckAt)
  race.setLiveSockets([race.ws])
  return race
}

export function closeWs(
  durable: MachineDurable,
  ws: MockWebSocket,
  code = 1006,
  reason = "drop",
  wasClean = false,
) {
  return durable.webSocketClose(ws as unknown as WebSocket, code, reason, wasClean)
}

export function sendAgentActivity(
  durable: MachineDurable,
  ws: MockWebSocket,
  agentId: string,
  state: string,
  extra: Record<string, unknown> = {},
) {
  return sendWsJson(durable, ws, { type: "agent_activity", agentId, state, ...extra })
}

export function postInternalJson(
  durable: MachineDurable,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return durable.fetch(new Request(`http://internal${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }))
}

export function postForceClose(durable: MachineDurable) {
  return postInternalJson(durable, "/force-close", {})
}

export function postPushEvent(durable: MachineDurable, body: Record<string, unknown>) {
  return postInternalJson(durable, "/push", body)
}

export async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function mockGate<T = void>() {
  let called = false
  const gate = deferred<T>()
  return {
    ...gate,
    enter: () => {
      called = true
      return gate.promise
    },
    waitUntilCalled: () => vi.waitFor(() => expect(called).toBe(true)),
  }
}

export async function enableZeroDelayD1Retry() {
  const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  mockWithD1Retry.mockImplementation(
    async <T>(fn: () => Promise<T>, opts?: { route?: string }): Promise<T> =>
      withD1Retry(fn, { ...opts, baseDelayMs: 0 }),
  )
  return withD1Retry
}

function isBroadcastPath(pathname: string) {
  return pathname === "/room/server-broadcast"
    || pathname === "/community-broadcast"
    || pathname === "/community-broadcast-batch"
}

export function okJsonResponse(body: Record<string, unknown> = { sent: 1, ok: true }) {
  return new Response(JSON.stringify(body), { status: 200 })
}

export function mockBroadcastStatus503(holdFirst?: () => Promise<void>) {
  let intercepted = false
  mockStubFetch.mockImplementation(async (req: Request) => {
    if (isBroadcastPath(new URL(req.url).pathname)) {
      if (holdFirst && !intercepted) {
        intercepted = true
        await holdFirst()
      }
      return new Response("room down", { status: 503 })
    }
    return okJsonResponse()
  })
}

export function mockOnlineHeartbeat(
  lastSeenAt: string,
  priorStatus: "online" | "offline" = "online",
  extra: Record<string, unknown> = {},
) {
  mockTouchMachineHeartbeat.mockResolvedValueOnce(makeMachineTransition({
    machine: { id: "cm_1", status: "online", lastSeenAt },
    priorStatus,
    ...extra,
  }))
}

export function interceptStoragePut(
  storage: ReturnType<typeof createMachineDO>["storage"],
  store: Map<string, unknown>,
  targetKey: string,
  writeBeforeAwait = false,
) {
  let release!: () => void
  const origPut = storage.put.getMockImplementation()
  storage.put.mockImplementation(async (keyOrEntries: string | Record<string, unknown>, val?: unknown) => {
    if (keyOrEntries === targetKey) {
      if (writeBeforeAwait) store.set(keyOrEntries, val)
      await new Promise<void>((resolve) => {
        release = resolve
      })
      if (writeBeforeAwait) return
    }
    if (origPut) await origPut(keyOrEntries, val)
  })
  return {
    waitUntilHit: () => vi.waitFor(() => expect(release).toBeTypeOf("function")),
    release: () => release(),
  }
}

export async function readStatusUpdates(userId?: string): Promise<StatusUpdateBody[]> {
  const bodies = await readStubFetchBodies<StatusUpdateBody & { events?: StatusUpdateBody[] }>()
  const events = bodies.flatMap((body) => (Array.isArray(body.events) ? body.events : [body]))
  return events.filter((event) =>
    event.type === WS_EVENTS.STATUS_UPDATE && (userId === undefined || event.userId === userId),
  )
}

export function expectStatusUpdate(
  updates: StatusUpdateBody[],
  userId: string,
  status: { statusEmoji: string | null; statusText: string | null },
  extra: Record<string, unknown> = {},
) {
  expect(updates).toContainEqual(expect.objectContaining({
    type: WS_EVENTS.STATUS_UPDATE,
    userId,
    ...status,
    ...extra,
  }))
}

export function expectNoMachineKeys(store: Map<string, unknown>, includePendingSync = true) {
  expect(store.has(IDENTITY_KEY)).toBe(false)
  expect(store.has(HANDLE_KEY)).toBe(false)
  if (includePendingSync) expect(store.has(PENDING_SYNC_KEY)).toBe(false)
}
