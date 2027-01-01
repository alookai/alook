import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  SDK_WS_SESSION_PREFIX,
  WS_EVENTS,
  WS_UPGRADE_AUTH_HEADER,
  decodeCommunityBrowserEventBatch,
  deriveCommunityDeliveryOperationId,
  prepareCommunityDeliveryEvents,
  signSdkWsTicket,
  signWsUpgradeAuth,
  utf8ByteLength,
} from "@alook/shared"
import { makeD1Error } from "@alook/shared/db/resilience-testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMockWebSocket, type MockWebSocket } from "../__mocks__/cf"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import {
  CFResponse,
  WebSocketDurableObject,
  cleanupHarness,
  createAuthUserSocket,
  createDO,
  createUserSocket,
  flushAsyncWork,
  mockCreateDb,
  mockEncodeCommunityBrowserEventBatchForContract,
  mockGetChannelForMember,
  mockGetCoMemberUserIds,
  mockGetFriendUserIds,
  mockGetValidSession,
  mockGetValidSessionByIdForUser,
  mockGetValidSessionWithIdentity,
  mockGetActiveSdkAccessCode,
  mockListReadableChannelsForUser,
  mockHasOwnerBotTasks,
  mockLogWarn,
  mockStubFetch,
  mockUpdateProfile,
  mockWithD1Retry,
  postCommunityBroadcast,
  readSentFrames,
  resetHarness,
  sendWsJson,
} from "./test-harness"
import { handleUpgrade } from "../routes/upgrade"
import { MAX_OWNED_BOT_RUNTIME_ENTRIES } from "./internal"
import { BOT_RUNTIME_RESYNC_COOLDOWN_MS, OWNED_BOT_RUNTIME_KEY } from "./owned-bot-runtime"

type Durable = InstanceType<typeof WebSocketDurableObject>

const ANA_IDENTITY = { userId: "user-42", name: "Ana", discriminator: "0012" }
const OWNER_IDENTITY = { userId: "u_owner", name: "gus", discriminator: "1813" }
const ATTACKER_IDENTITY = { userId: "attacker", name: "Attacker", discriminator: "0066" }

const setupAuthUserDO = (userId = "user-42", count = 1, overrides: Record<string, unknown> = {}) => {
  const sockets = Array.from({ length: count }, () => createAuthUserSocket(userId, overrides))
  return { ...setupDOWithSockets(sockets), ws: sockets[0]!, sockets }
}
const setupDOWithSockets = (sockets: MockWebSocket[], internalSecret?: string) => {
  const result = createDO()
  if (internalSecret) result.env.ALOOK_INTERNAL_TOKEN = internalSecret
  result.getWebSockets.mockReturnValue(sockets)
  return result
}
const createUnauthSocket = (targetUserId?: string, extra: Record<string, unknown> = {}) =>
  createUserSocket({
    userId: "",
    authenticated: false,
    ...(targetUserId !== undefined ? { targetUserId } : {}),
    ...extra,
  })
const setupUnauthDO = (targetUserId?: string) => {
  const ws = createUnauthSocket(targetUserId)
  return { ...setupDOWithSockets([ws]), ws }
}
const setupDirectDO = (ws = createTargetSocket()) => ({ ...createDO(), ws })
const setupAnaUnauthDO = () => {
  mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
  return setupUnauthDO("user-42")
}
const createTargetSocket = (userId = "user-42", extra: Record<string, unknown> = {}) =>
  createAuthUserSocket(userId, { targetUserId: userId, ...extra })

const sendAuth = (
  durable: Durable,
  ws: MockWebSocket,
  extra: Record<string, unknown> = {},
  options?: { allowInvalid?: boolean },
) => sendWsJson(
  durable,
  ws,
  { type: "auth", token: "valid-token", communityContract: BUSINESS_SCHEMA_VERSION, ...extra },
  options,
)
const sendAuthAndFlush = async (
  durable: Durable,
  ws: MockWebSocket,
  extra: Record<string, unknown> = {},
  options?: { allowInvalid?: boolean },
) => {
  await sendAuth(durable, ws, extra, options)
  await flushAsyncWork()
}
const closeSocket = async (durable: Durable, ws: MockWebSocket, reason = "test complete") => {
  await durable.webSocketClose(ws as unknown as WebSocket, 1000, reason, true)
  await flushAsyncWork()
}
const sendPing = (durable: Durable, ws: MockWebSocket, nonce: string) =>
  sendWsJson(durable, ws, { type: "connection.ping", nonce })
const sendClientActivity = (durable: Durable, ws: MockWebSocket, active: boolean) =>
  sendWsJson(durable, ws, { type: "client.activity", active })
const sendRuntimeResync = (durable: Durable, ws: MockWebSocket) =>
  sendWsJson(durable, ws, { type: "community:bot.runtime_resync", schemaVersion: BUSINESS_SCHEMA_VERSION })

const makeDeferred = <T = void>() => {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
const flushMicrotasks = async (rounds = 6) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}
const patchAttachment = (ws: MockWebSocket, patch: Record<string, unknown>) =>
  ws.serializeAttachment({ ...(ws.deserializeAttachment() as Record<string, unknown>), ...patch })
const makeUpgradeRequest = (userId: string, ipKey?: string) => {
  const headers: Record<string, string> = { Upgrade: "websocket" }
  if (ipKey !== undefined) headers["X-Alook-Client-Ip-Key"] = ipKey
  return new Request(`http://internal/ws?userId=${encodeURIComponent(userId)}`, { headers })
}

function createLiveSocketDO(initialSockets: MockWebSocket[] = [], internalSecret?: string) {
  const result = createDO()
  if (internalSecret) result.env.ALOOK_INTERNAL_TOKEN = internalSecret
  const liveSockets: MockWebSocket[] = [...initialSockets]
  result.getWebSockets.mockImplementation(() => liveSockets)
  result.acceptWebSocket.mockImplementation((ws: MockWebSocket) => {
    ws.close.mockImplementation(() => {
      const idx = liveSockets.indexOf(ws)
      if (idx >= 0) liveSockets.splice(idx, 1)
    })
    liveSockets.push(ws)
  })
  return { ...result, liveSockets }
}

async function createBundleRequest(
  inputEvents: readonly unknown[],
  overrides: {
    targetUserId?: string
    operationId?: string
    operationDigest?: string
    contract?: typeof BUSINESS_SCHEMA_VERSION
  } = {},
): Promise<Request> {
  const contract = overrides.contract ?? BUSINESS_SCHEMA_VERSION
  const prepared = await prepareCommunityDeliveryEvents(inputEvents, contract)
  if (!prepared.ok) throw new Error(`invalid fixture: ${prepared.reason}`)
  return new Request("http://internal/community-broadcast-bundle", {
    method: "POST",
    headers: {
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(overrides.targetUserId ?? "user-42"),
    },
    body: JSON.stringify({
      operationId: overrides.operationId ?? await deriveCommunityDeliveryOperationId("m-1"),
      operationDigest: overrides.operationDigest ?? prepared.prepared.digest,
      events: prepared.prepared.envelopes,
      communityContract: contract,
    }),
  })
}

const postRevokeSession = (durable: Durable, body: { userId: string; sessionId?: string }) =>
  durable.fetch(new Request("http://internal/revoke-session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }))
const checkUserOnline = (durable: Durable, userId: string) =>
  durable.fetch(new Request(`http://internal/check-user-online?userId=${userId}`))
const makeStatusUpdate = (statusText: string, userId = "user-42") =>
  ({ type: "community:status.update", userId, statusEmoji: null, statusText })
const makeBotClone = (overrides: Record<string, unknown> = {}) => ({
  id: "c_0123456789abcdef",
  purpose: "Active clone",
  status: "working" as const,
  createdAt: "2026-12-13T10:00:00.000Z",
  workingSince: "2026-12-13T10:01:00.000Z",
  model: "gpt-5.4",
  ...overrides,
})

const postOwnedBotRuntime = (
  durable: Durable,
  body?: Record<string, unknown>,
  targetUserId: string | null = "u_owner",
) =>
  durable.fetch(new Request("http://internal/owned-bot-runtime", {
    method: "POST",
    headers: targetUserId ? { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: targetUserId } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
const postRuntimeJson = (durable: Durable, body?: Record<string, unknown>, targetUserId: string | null = "u_owner") =>
  postOwnedBotRuntime(durable, body, targetUserId).then((r) => r.json())
const upsertBotRuntime = (
  durable: Durable,
  botId: string,
  extra: Record<string, unknown> = {},
  targetUserId: string | null = "u_owner",
) =>
  postOwnedBotRuntime(
    durable,
    { op: "upsert_bot", botId, machineId: "m_1", online: true, state: "working", ...extra },
    targetUserId,
  )
const offlineMachine = (durable: Durable, machineId = "m_1") =>
  postOwnedBotRuntime(durable, { op: "offline_machine", machineId })
const replaceMachine = (durable: Durable, bots: unknown[], machineId = "m_1") =>
  postOwnedBotRuntime(durable, { op: "replace_machine", machineId, bots })

const expectStatus = async (resPromise: Promise<Response>, status: number) => {
  const res = await resPromise
  expect(res.status).toBe(status)
  return res
}
const expectResponseJson = async (resPromise: Promise<Response>, status: number, expected: unknown) => {
  await expect((await expectStatus(resPromise, status)).json()).resolves.toEqual(expected)
}
const expectResponseMatch = async (
  resPromise: Promise<Response>,
  status: number,
  expected: Record<string, unknown>,
) => {
  await expect((await expectStatus(resPromise, status)).json()).resolves.toMatchObject(expected)
}
const expectDesktopActive = (durable: Durable, active: boolean, userId = "user-42") =>
  expectResponseJson(
    durable.fetch(new Request(`http://internal/check-desktop-active?userId=${userId}`)),
    200,
    { active },
  )
const expectBroadcastSent = (durable: Durable, userId: string, event: Record<string, unknown>, sent: number) =>
  expectResponseJson(postCommunityBroadcast(durable, userId, event), 200, { sent })
const expectRevokedClose = (ws: MockWebSocket) =>
  expect(ws.close).toHaveBeenCalledWith(1008, "Session expired or revoked")
const useFakeClock = (iso = "2026-05-01T12:00:00Z") => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(iso))
}
const desktopActiveUntil = (ws: MockWebSocket) =>
  (ws.deserializeAttachment() as { desktopActiveUntil?: number }).desktopActiveUntil
const expectNotCalled = (...fns: unknown[]) => {
  for (const fn of fns) expect(fn).not.toHaveBeenCalled()
}
const expectSilent = (ws: MockWebSocket) => expectNotCalled(ws.send, ws.close)
const expectClosedSilent = (ws: MockWebSocket, code: number, reason: string) => {
  expect(ws.close).toHaveBeenCalledWith(code, reason)
  expect(ws.send).not.toHaveBeenCalled()
}
const expectAttachment = (ws: MockWebSocket, expected: Record<string, unknown>) =>
  expect(ws.deserializeAttachment()).toMatchObject(expected)
const expectAuthOk = (ws: MockWebSocket) =>
  expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION }))
const expectUnsupportedContractError = (ws: MockWebSocket) => {
  expect(ws.send).toHaveBeenCalledWith(JSON.stringify({
    type: "auth.error",
    error: "Unsupported community contract",
    communityContract: BUSINESS_SCHEMA_VERSION,
  }))
  expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")
}
const expectOfflinePresenceSent = async (userId: string) => {
  const [request] = mockStubFetch.mock.calls[0] as [Request]
  expect(await request.clone().json()).toEqual({
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    type: "community:presence.update",
    userId,
    online: false,
  })
}
const authNewSocket = async (
  durable: Durable,
  getWebSockets: ReturnType<typeof vi.fn>,
  identity: typeof ANA_IDENTITY,
) => {
  mockGetValidSessionWithIdentity.mockResolvedValue(identity)
  const ws = createUnauthSocket(identity.userId)
  getWebSockets.mockReturnValue([ws])
  await sendAuthAndFlush(durable, ws)
  return ws
}
const makeSessionIdentity = (identity: typeof ANA_IDENTITY, sessionId: string, expiresInMs = 3_600_000) =>
  ({ ...identity, sessionId, expiresAt: new Date(Date.now() + expiresInMs).toISOString() })
const makeD1CommitError = () => {
  const cause = new Error("D1_ERROR: Failed to get session commit token")
  return { cause, error: new Error("Failed query", { cause }) }
}
const runtimeBot = (botId: string, state: "working" | "idle" | "offline", extra: Record<string, unknown> = {}) =>
  ({ botId, machineId: "m_1", online: state !== "offline", state, clones: [], ...extra })
const runtimeFrame = (
  type: "community:bot.runtime_update" | "community:bot.runtime_snapshot",
  body: Record<string, unknown>,
) => ({ type, ...body, schemaVersion: BUSINESS_SCHEMA_VERSION })

async function enableRealD1Retry() {
  const { withD1Retry } = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  mockWithD1Retry.mockImplementation(async <T>(fn: () => Promise<T>): Promise<T> =>
    withD1Retry(fn, { baseDelayMs: 0 }))
}

function makeNonMatchingSocket(kind: "none" | "unauthenticated" | "other-user" | "daemon") {
  const ws = createMockWebSocket()
  ws.serializeAttachment({
    communityContract: kind === "daemon" ? undefined : BUSINESS_SCHEMA_VERSION,
    type: kind === "daemon" ? "daemon" : "user",
    userId: kind === "other-user" ? "other" : "user-42",
    authenticated: kind !== "unauthenticated",
  })
  return ws
}

describe("WebSocketDurableObject", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("delivers preview output to current owner sockets without DO storage or replay progress", async () => {
    const owner = createAuthUserSocket("owner")
    const other = createAuthUserSocket("other")
    const ownerState = owner.deserializeAttachment()
    const { durable, storage, store } = setupDOWithSockets([owner, other])

    const event = {
      type: "community:bot.pii",
      machineId: "machine",
      botId: "bot",
      requestId: "preview",
      result: { status: "complete", snapshot: { revision: 1, plugins: [] }, output: "private-output-fixture" },
    }
    await expectBroadcastSent(durable, "owner", event, 1)
    expect(owner.send).toHaveBeenCalledWith(JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }))
    expectNotCalled(other.send, storage.put)
    expect(owner.deserializeAttachment()).toEqual(ownerState)
    expect(JSON.stringify([...store])).not.toContain(event.result.output)
  })

  describe("fetch — strict community broadcast", () => {
    const event = makeStatusUpdate("ready")

    it("delivers a validated self-event to the authenticated target socket", async () => {
      const { durable, ws } = setupAuthUserDO()
      await expectBroadcastSent(durable, "user-42", event, 1)
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION }))
    })

    it("rejects removed-version, invalid, and oversized frames before socket delivery", async () => {
      const { durable, ws } = setupAuthUserDO()
      for (const payload of [
        JSON.stringify({ ...event, contractVersion: 1 }),
        JSON.stringify({ ...event, extra: true }),
        "x".repeat(65_537),
      ]) {
        await expectStatus(postCommunityBroadcast(durable, "user-42", payload), 400)
      }
      expect(ws.send).not.toHaveBeenCalled()
    })
  })

  it("gates single content, preserves removal controls, and reports transient D1 failure", async () => {
    const { durable, ws: socket } = setupAuthUserDO()
    const typing = { type: "community:typing.start", channelId: "private", userId: "author" }

    mockListReadableChannelsForUser.mockResolvedValueOnce([])
    await expectBroadcastSent(durable, "user-42", typing, 0)
    expect(socket.send).not.toHaveBeenCalled()

    const { cause, error } = makeD1CommitError()
    mockListReadableChannelsForUser.mockRejectedValueOnce(error)
    await expectStatus(postCommunityBroadcast(durable, "user-42", typing), 503)
    expect(mockLogWarn).toHaveBeenCalledWith("community_content_access_failed", {
      targetUserId: "user-42", error: String(error), cause: cause.message,
    })
    expect(socket.send).not.toHaveBeenCalled()

    const control = {
      type: "community:channel.membership.change",
      channelId: "private",
      serverId: "server",
      userId: "user-42",
      relation: "access",
      present: false,
    }
    await expectStatus(postCommunityBroadcast(durable, "user-42", control), 200)
    expect(socket.send).toHaveBeenCalledOnce()
  })

  it.each(["none", "unauthenticated", "other-user", "daemon"] as const)(
    "skips single-content D1 checks for %s sockets after strict validation",
    async (kind) => {
      const ws = makeNonMatchingSocket(kind)
      const { durable } = setupDOWithSockets(kind === "none" ? [] : [ws])
      const event = { type: "community:typing.start", channelId: "private", userId: "author" }
      mockListReadableChannelsForUser.mockRejectedValue(new Error("offline D1 must not run"))

      await expectStatus(postCommunityBroadcast(durable, "user-42", { ...event, extra: true }), 400)
      await expectBroadcastSent(durable, "user-42", event, 0)
      expectNotCalled(mockCreateDb, mockListReadableChannelsForUser, ws.send)
    },
  )

  describe("fetch — strict community ordered bundle", () => {
    const events = [
      {
        type: "community:message.create",
        profiles: [{ id: "author", name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0 }],
        channelId: "ch-1",
        message: {
          id: "m-1",
          channelId: "ch-1",
          replyToId: null,
          clientNonce: null,
          attachments: [],
          seq: 1,
          authorId: "author",
          authorName: "Alice",
          authorAvatarVersion: 0,
          content: "hello",
          type: "chat",
          createdAt: "2026-08-18T00:00:00.000Z",
        },
      },
      { type: "community:unread.bump", userId: "user-42", channelId: "ch-1", isMention: false },
      { type: "community:mention.create", userId: "user-42", messageId: "m-1", channelId: "ch-1", authorName: "Alice" },
    ]

    const requestFor = (
      inputEvents: readonly unknown[] = events,
      overrides: Parameters<typeof createBundleRequest>[1] = {},
    ) => createBundleRequest(inputEvents, overrides)

    const expectIncomplete = (durable: Durable, req: Request, matched: number, enqueued: number, failed: number) =>
      expectResponseMatch(durable.fetch(req), 503, { status: "incomplete", matched, enqueued, failed })

    it.each([
      ["recover", 2, 200, 1],
      ["revoked", 2, 200, 0],
      ["exhausted", 4, 503, 0],
      ["permanent", 1, 503, 0],
      ["healthy", 1, 200, 1],
    ] as const)("uses real D1 retries for %s access checks on both routes", async (mode, calls, status, sent) => {
      await enableRealD1Retry()
      for (const bundle of [false, true]) {
        const { durable, ws } = setupAuthUserDO()
        mockListReadableChannelsForUser.mockReset()
        const failure = makeD1Error(mode === "permanent" ? "sqlite_constraint" : "internal_error")
        if (mode !== "permanent" && failure.cause instanceof Error) {
          failure.cause.message = "D1_ERROR: Failed to get session commit token: internal error; reference = fixture"
        }
        if (mode === "exhausted" || mode === "permanent") {
          mockListReadableChannelsForUser.mockRejectedValue(failure)
        } else {
          mockListReadableChannelsForUser.mockResolvedValue(mode === "revoked" ? [] : [{ id: "ch-1" }])
          if (mode !== "healthy") mockListReadableChannelsForUser.mockRejectedValueOnce(failure)
        }
        const response = bundle
          ? await durable.fetch(await requestFor([events[0]]))
          : await postCommunityBroadcast(durable, "user-42", events[0]!)
        expect(response.status).toBe(status)
        expect(mockListReadableChannelsForUser).toHaveBeenCalledTimes(calls)
        expect(ws.send).toHaveBeenCalledTimes(sent)
        if (mode === "revoked") {
          expect(await response.json()).toMatchObject(bundle ? { status: "cancelled", reason: "access-revoked" } : { sent: 0 })
        }
      }
    })

    it("cancels revoked content without changing progress, and retries transient failures", async () => {
      const { durable, ws } = setupAuthUserDO()
      const request = await requestFor()
      const original = ws.deserializeAttachment()
      const body = await request.clone().json() as { operationId: string; operationDigest: string; events: unknown[] }

      mockListReadableChannelsForUser.mockResolvedValueOnce([])
      await expectResponseJson(durable.fetch(request.clone()), 200, {
        status: "cancelled",
        reason: "access-revoked",
        targetUserId: "user-42",
        operationId: body.operationId,
        operationDigest: body.operationDigest,
        eventCount: body.events.length,
      })
      expectSilent(ws)
      expect(ws.deserializeAttachment()).toEqual(original)

      const { cause, error } = makeD1CommitError()
      mockListReadableChannelsForUser.mockRejectedValueOnce(error)
      expect((await durable.fetch(request.clone())).status).toBe(503)
      expect(mockLogWarn).toHaveBeenCalledWith("community_delivery_access_failed", {
        targetUserId: "user-42", error: String(error), cause: cause.message,
      })
      expectSilent(ws)

      expect((await durable.fetch(request.clone())).status).toBe(200)
      expect(ws.send).toHaveBeenCalledTimes(1)

      await postCommunityBroadcast(durable, "user-42", {
        type: "community:channel.membership.change",
        serverId: null,
        channelId: "ch-1",
        userId: "user-42",
        relation: "access",
        present: false,
      })
      mockListReadableChannelsForUser.mockResolvedValueOnce([])
      expect(((await (await durable.fetch(request.clone())).json()) as { status?: string }).status).toBe("cancelled")
      expect((await durable.fetch(request.clone())).status).toBe(200)
      expect(ws.send).toHaveBeenCalledTimes(3)
    })

    it("closes only the throwing socket with 4000 when ws.send throws while keeping healthy sibling sockets open", async () => {
      const broken = createAuthUserSocket()
      const healthy = createAuthUserSocket()
      broken.send.mockImplementation(() => {
        throw new Error("socket send failed")
      })
      const { durable } = setupDOWithSockets([broken, healthy])

      await expectIncomplete(durable, await requestFor(), 2, 1, 1)
      expect(broken.close).toHaveBeenCalledExactlyOnceWith(4000, "Delivery failed")
      expect(healthy.send).toHaveBeenCalledTimes(1)
      expect(healthy.close).not.toHaveBeenCalled()
    })

    it("reads current sockets only after concurrent authorization awaits", async () => {
      const { durable, getWebSockets, ws: old } = setupAuthUserDO()
      const releases: Array<(rows: Array<{ id: string }>) => void> = []
      mockListReadableChannelsForUser.mockImplementation(() => new Promise((resolve) => releases.push(resolve)))

      const request = await requestFor()
      const first = durable.fetch(request.clone())
      await vi.waitFor(() => expect(releases).toHaveLength(1))
      const second = durable.fetch(request.clone())
      await vi.waitFor(() => expect(releases).toHaveLength(2))

      const current = createAuthUserSocket()
      getWebSockets.mockReturnValue([current])
      releases[1]!([{ id: "ch-1" }])
      await second
      releases[0]!([{ id: "ch-1" }])
      await first

      expect(old.send).not.toHaveBeenCalled()
      expect(current.send).toHaveBeenCalledTimes(2)
    })

    it("rejects an invalid internal target before decoding the bundle", async () => {
      const { durable } = createDO()
      const req = new Request("http://internal/community-broadcast-bundle", {
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
        method: "POST",
        body: "{}",
      })
      await expectResponseMatch(durable.fetch(req), 400, {
        status: "invalid",
        operationId: null,
        code: "invalid_request",
      })
    })

    it("sends one batch frame to every authenticated tab", async () => {
      const { durable, sockets: [first, second] } = setupAuthUserDO("user-42", 2)

      await expectResponseMatch(durable.fetch(await requestFor()), 200, {
        status: "complete",
        eventCount: 3,
        matched: 2,
        enqueued: 2,
        failed: 0,
      })
      for (const tab of [first!, second!]) {
        expect(tab.send).toHaveBeenCalledTimes(1)
        expect(readSentFrames(tab)[0]).toMatchObject({
          type: `community:events.batch.v${BUSINESS_SCHEMA_VERSION}`,
          events: expect.any(Array),
        })
      }
    })

    it("retires old authenticated business sockets and delivers only the current tab", async () => {
      const old = [undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1].map((version) => {
        const ws = createMockWebSocket()
        ws.serializeAttachment({
          type: "user",
          userId: "user-42",
          authenticated: true,
          sessionId: "test-session",
          sessionValidUntil: Date.now() + 60_000,
          ...(version === undefined ? {} : { communityContract: version }),
        })
        return ws
      })
      const current = createAuthUserSocket()
      const { durable } = setupDOWithSockets([...old, current])
      const change = {
        type: "community:channel.membership.change",
        channelId: "thread",
        serverId: "server",
        userId: "user-42",
        relation: "notify",
        present: true,
      }

      await expectStatus(durable.fetch(await requestFor([change])), 200)
      for (const ws of old) {
        expectUnsupportedContractError(ws)
        expectAttachment(ws, { authenticated: false })
      }
      const frame = readSentFrames(current)[0]!
      expect(frame.type).toBe(`community:events.batch.v${BUSINESS_SCHEMA_VERSION}`)
      expect(await decodeCommunityBrowserEventBatch(frame)).toMatchObject({ ok: true, events: [change] })
    })

    const resourceEvents = [
      {
        ...events[0],
        message: {
          ...events[0]!.message,
          channelId: "ch-1",
          authorAvatar: null,
          replyToId: null,
          clientNonce: null,
          attachments: [
            { id: "att-b", name: "é 😀.bin", url: "/b", thumbnailUrl: null, contentType: null, sizeBytes: null, width: null, height: null },
            { id: "att-a", name: "photo.png", url: "/a", thumbnailUrl: "/thumb", contentType: "image/png", sizeBytes: 1024, width: 640, height: 480 },
          ],
          embeds: [null, { unknown: "raw" }, { title: "é 😀", fields: [{ name: "key", value: "value", inline: true }] }],
        },
      },
      ...events.slice(1),
    ]

    it("delivers exact current resources with edge SHA-256 operationDigest to three tabs", async () => {
      const { durable, sockets } = setupAuthUserDO("user-42", 3)
      const request = await requestFor(resourceEvents)
      const source = await request.clone().json() as { operationId: string; operationDigest: string; events: unknown[] }

      await expectStatus(durable.fetch(request.clone()), 200)
      for (const ws of sockets) {
        const frame = ws.send.mock.calls[0]![0] as string
        const parsed = JSON.parse(frame)
        expect(await decodeCommunityBrowserEventBatch(parsed)).toMatchObject({ ok: true, events: resourceEvents })
        expect(utf8ByteLength(frame)).toBe(new TextEncoder().encode(frame).byteLength)
        expect(parsed.events).toEqual(source.events)
        expect(parsed.operationDigest).toBe(source.operationDigest)
        expect(parsed.type).toBe(`community:events.batch.v${BUSINESS_SCHEMA_VERSION}`)
      }
    })

    it("rejects missing, old and future internal contracts and weak current resource bytes before delivery", async () => {
      const { durable, ws } = setupAuthUserDO()
      const request = await requestFor()
      const body = await request.clone().json() as {
        communityContract?: number
        events: Array<{ message?: Record<string, unknown> }>
      }
      const postMutated = (payload: unknown, headers = request.headers) =>
        durable.fetch(new Request(request.url, { method: "POST", headers, body: JSON.stringify(payload) }))

      for (const version of [undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1]) {
        await expectStatus(postMutated({ ...body, communityContract: version }), 400)
      }
      for (const version of [null, String(BUSINESS_SCHEMA_VERSION - 1)]) {
        const headers = new Headers(request.headers)
        if (version === null) headers.delete(COMMUNITY_CONTRACT_HEADER)
        else headers.set(COMMUNITY_CONTRACT_HEADER, version)
        await expectStatus(postMutated(body, headers), 400)
      }
      const weak = structuredClone(body)
      delete weak.events[0]!.message!.channelId
      await expectStatus(postMutated(weak), 400)
      expect(ws.send).not.toHaveBeenCalled()

      await expectStatus(durable.fetch(request), 200)
      expect(ws.send).toHaveBeenCalledOnce()
    })

    it("sends zero frames when any event is invalid", async () => {
      const { durable, ws } = setupAuthUserDO()
      const validReq = await requestFor()
      const body = await validReq.json() as { events: unknown[] }
      body.events.push({ schemaVersion: BUSINESS_SCHEMA_VERSION, type: "community:unknown" })

      await expectStatus(
        durable.fetch(new Request(validReq.url, {
          method: "POST",
          headers: validReq.headers,
          body: JSON.stringify(body),
        })),
        400,
      )
      expect(ws.send).not.toHaveBeenCalled()
    })

    it("reports 503 incomplete when a sibling tab send fails", async () => {
      const { durable, sockets: [first, second] } = setupAuthUserDO("user-42", 2)
      second!.send.mockImplementationOnce(() => { throw new Error("send failed") })

      await expectIncomplete(durable, await requestFor(), 2, 1, 1)
      expect(first!.send).toHaveBeenCalledTimes(1)
    })

    it("treats a batch encoder invariant fault as all-socket zero-send", async () => {
      const { durable, sockets: [first, second] } = setupAuthUserDO("user-42", 2)
      mockEncodeCommunityBrowserEventBatchForContract.mockReturnValueOnce({
        ok: false,
        reason: "batch-invariant-oversized",
        byteLength: 328_705,
      })

      await expectIncomplete(durable, await requestFor(), 2, 0, 2)
      expectNotCalled(first!.send, second!.send)
    })

    it.each(["none", "unauthenticated", "other-user", "daemon"] as const)(
      "returns an exact zero-matched completion without D1 for %s sockets",
      async (kind) => {
        const ws = makeNonMatchingSocket(kind)
        const { durable } = setupDOWithSockets(kind === "none" ? [] : [ws])
        mockListReadableChannelsForUser.mockRejectedValue(new Error("offline D1 must not run"))

        const request = await requestFor()
        const body = await request.clone().json() as { operationId: string; operationDigest: string; events: unknown[] }
        const invalid = await requestFor(events, { operationDigest: "0".repeat(64) })
        expect((await durable.fetch(invalid)).status).toBe(400)

        await expectResponseMatch(durable.fetch(request), 200, {
          status: "complete",
          operationId: body.operationId,
          operationDigest: body.operationDigest,
          eventCount: body.events.length,
          matched: 0,
          enqueued: 0,
          failed: 0,
        })
        expectNotCalled(
          mockCreateDb,
          mockListReadableChannelsForUser,
          mockEncodeCommunityBrowserEventBatchForContract,
          ws.send,
        )
      },
    )

    it("checks current access when a target connects after zero-match completion", async () => {
      const { durable, getWebSockets } = setupDOWithSockets([])
      const request = await requestFor()

      await expectResponseMatch(durable.fetch(request.clone()), 200, { matched: 0, enqueued: 0 })
      expect(mockCreateDb).not.toHaveBeenCalled()

      const ws = createAuthUserSocket()
      getWebSockets.mockReturnValue([ws])
      mockListReadableChannelsForUser.mockResolvedValueOnce([])
      await expectResponseMatch(durable.fetch(request.clone()), 200, { status: "cancelled", targetUserId: "user-42" })
      expect(ws.send).not.toHaveBeenCalled()

      await expectResponseMatch(durable.fetch(request.clone()), 200, { matched: 1, enqueued: 1 })
      expect(mockListReadableChannelsForUser).toHaveBeenCalledTimes(2)
      expect(ws.send).toHaveBeenCalledOnce()
    })

    it("returns zero matches when the last target closes during its access query", async () => {
      const { durable, getWebSockets, ws } = setupAuthUserDO()
      const gate = makeDeferred<Array<{ id: string }>>()
      mockListReadableChannelsForUser.mockImplementation(() => gate.promise)

      const pending = durable.fetch(await requestFor())
      await vi.waitFor(() => expect(mockListReadableChannelsForUser).toHaveBeenCalledOnce())
      getWebSockets.mockReturnValue([])
      gate.resolve([{ id: "ch-1" }])

      await expectResponseMatch(pending, 200, { matched: 0, enqueued: 0 })
      expectNotCalled(mockEncodeCommunityBrowserEventBatchForContract, ws.send)
      expectAttachment(ws, {
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "user-42",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: expect.any(Number),
      })
    })
  })

  describe("fetch — WebSocket upgrade", () => {
    it("returns 101 for valid WebSocket upgrade", async () => {
      const { durable } = createDO()
      const res = await expectStatus(durable.fetch(makeUpgradeRequest("u1")), 101)
      expect((res as unknown as CFResponse).webSocket).toBeDefined()
    })

    it("returns 426 for non-WebSocket request", async () => {
      const { durable } = createDO()
      await expectStatus(durable.fetch(new Request("http://internal/")), 426)
    })

    it("attaches an unauthenticated ConnectionState on upgrade", async () => {
      const { durable, ctx } = createDO()
      await durable.fetch(makeUpgradeRequest("u1"))
      const serverWs = (ctx.acceptWebSocket as ReturnType<typeof vi.fn>).mock.calls[0][0]
      expectAttachment(serverWs, { type: "user", userId: "", targetUserId: "u1", authenticated: false })
    })
  })

  describe("webSocketMessage — auth flow", () => {
    it("echoes an exact connection nonce only for an authenticated user", async () => {
      const { durable, ws } = setupDirectDO()
      await sendPing(durable, ws, "resume_123")
      expect(ws.send).toHaveBeenCalledOnce()
      expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "connection.pong", nonce: "resume_123" }))
      expect(ws.close).not.toHaveBeenCalled()
    })

    it("closes a pre-authenticated connection validation request", async () => {
      const { durable, ws } = setupDirectDO(createUnauthSocket("user-42"))
      await sendPing(durable, ws, "resume_123")
      expectClosedSilent(ws, 1008, "Not authenticated")
    })

    it.each([
      { type: "connection.ping", nonce: "" },
      { type: "connection.ping", nonce: "resume_123", extra: true },
      { type: "connection.ping", nonce: "a".repeat(65) },
      { type: "connection.pong", nonce: "resume_123" },
    ])("consumes invalid or client-response control frame %#", async (frame) => {
      const { durable, ws } = setupDirectDO()
      await sendWsJson(durable, ws, frame, { allowInvalid: true })
      expectSilent(ws)
      expect(mockGetChannelForMember).not.toHaveBeenCalled()
    })

    it.each([[], {}, { type: 4 }, null, "text", 4])("ignores malformed control frames %j", async (frame) => {
      const { durable, ws } = setupDirectDO()
      await sendWsJson(durable, ws, frame, { allowInvalid: true })
      expectSilent(ws)
      expect(mockGetChannelForMember).not.toHaveBeenCalled()
    })

    it("consumes connection validation frames from authenticated non-user sockets", async () => {
      const { durable, ws } = setupDirectDO(createMockWebSocket())
      ws.serializeAttachment({ type: "daemon", daemonId: "daemon-1", userId: "user-42", authenticated: true })
      await sendPing(durable, ws, "resume_123")
      expectSilent(ws)
    })

    it("authenticates with valid token and sends auth.ok", async () => {
      const { durable, ws } = setupAnaUnauthDO()
      await sendAuth(durable, ws)
      expect(mockGetValidSessionWithIdentity).toHaveBeenCalledWith({}, "valid-token")
      expectAuthOk(ws)
      expectAttachment(ws, {
        type: "user",
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: expect.any(Number),
        communityContract: BUSINESS_SCHEMA_VERSION,
        name: "Ana",
        discriminator: "0012",
      })
    })

    it.each([1, 2, 3, BUSINESS_SCHEMA_VERSION - 1])("refuses reauthentication from an obsolete business socket %s", async (version) => {
      const { durable, ws } = setupDirectDO(createTargetSocket("user-42", { communityContract: version }))
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      await sendAuth(durable, ws)
      expectUnsupportedContractError(ws)
      expect(readSentFrames(ws).every((frame) => frame.type !== "auth.ok")).toBe(true)
    })

    it.each([undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1])(
      "rejects requested contract %s before storing current authentication",
      async (version) => {
        const { durable, ws } = setupAnaUnauthDO()
        await sendWsJson(durable, ws, {
          type: "auth",
          token: "valid-token",
          ...(version === undefined ? {} : { communityContract: version }),
        }, { allowInvalid: true })
        expectAttachment(ws, { authenticated: false })
        expectUnsupportedContractError(ws)
      },
    )

    it("confirms the explicit current contract on first authentication", async () => {
      const { durable, ws } = setupAnaUnauthDO()
      await sendAuth(durable, ws)
      expectAttachment(ws, { authenticated: true, communityContract: BUSINESS_SCHEMA_VERSION })
      expectAuthOk(ws)
    })

    it("retries a transient session lookup before authenticating", async () => {
      const { durable, ws } = setupUnauthDO("user-42")
      mockGetValidSessionWithIdentity
        .mockRejectedValueOnce(new Error("SQLITE_BUSY"))
        .mockResolvedValueOnce(ANA_IDENTITY)
      mockWithD1Retry.mockImplementation(async (fn) => {
        try { return await fn() } catch { return fn() }
      })
      await sendAuth(durable, ws)
      expect(mockWithD1Retry).toHaveBeenCalledWith(expect.any(Function), { route: "ws-do:user-auth-session" })
      expect(mockGetValidSessionWithIdentity).toHaveBeenCalledTimes(2)
      expectAuthOk(ws)
      expect(ws.close).not.toHaveBeenCalled()
    })

    it("first authenticated user connection broadcasts online presence and starts a snapshot", async () => {
      const { durable } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockImplementation(async (request: Request) =>
        new CFResponse(
          request.url.includes("/check-user-online")
            ? JSON.stringify({ online: false })
            : JSON.stringify({ sent: 1 }),
        ),
      )

      await sendAuthAndFlush(durable, createUnauthSocket("user-42"))

      const requests = mockStubFetch.mock.calls.map(([request]) => request as Request)
      expect(requests.some((r) => r.method === "POST" && r.url.endsWith("/community-broadcast"))).toBe(true)
      expect(requests.some((r) => r.method === "GET" && r.url.includes("/check-user-online"))).toBe(true)
    })

    it("second authenticated user connection does not duplicate the online presence transition", async () => {
      const { durable } = setupAuthUserDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ online: false })))

      await sendAuthAndFlush(durable, createUnauthSocket("user-42"))

      const requests = mockStubFetch.mock.calls.map(([request]) => request as Request)
      expect(requests.some((r) => r.method === "POST" && r.url.endsWith("/broadcast"))).toBe(false)
      expect(requests.some((r) => r.method === "GET" && r.url.includes("/check-user-online"))).toBe(true)
    })

    it("closes an attacker token before auth.ok across router and victim-target DO", async () => {
      const { durable, ctx, env } = createDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(ATTACKER_IDENTITY)
      ;(env.WS_DO.get as ReturnType<typeof vi.fn>).mockReturnValue({
        fetch: (request: Request) => durable.fetch(request),
      })
      const request = new Request("http://localhost/?userId=victim", { headers: { Upgrade: "websocket" } })
      const requestLog = { info: vi.fn() }

      await handleUpgrade({
        request,
        env,
        url: new URL(request.url),
        traceId: "trace-pr0",
        log: { child: vi.fn(() => requestLog) } as any,
      })
      const accepted = (ctx.acceptWebSocket as ReturnType<typeof vi.fn>).mock.calls[0][0]

      await sendAuthAndFlush(durable, accepted, { token: "attacker-session-token" })

      expectClosedSilent(accepted, 1008, "Unauthorized")
      expectNotCalled(mockGetCoMemberUserIds, mockStubFetch)
      expect(env.WS_DO.idFromName).toHaveBeenCalledWith("user:victim")
      expect(mockLogWarn).toHaveBeenCalledWith("user websocket target mismatch", {
        source: "auth",
        targetUserId: "victim",
        authenticatedUserId: "attacker",
      })
      expect(JSON.stringify(mockLogWarn.mock.calls)).not.toContain("attacker-session-token")
    })

    it("invalidates a historical authenticated mismatch before re-auth close", async () => {
      const { durable, ws } = setupAuthUserDO("attacker")
      mockGetValidSessionWithIdentity.mockResolvedValue(ATTACKER_IDENTITY)

      await sendAuth(durable, ws, { token: "attacker-session-token" })

      expectAttachment(ws, { type: "user", userId: "attacker", authenticated: false })
      expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")

      await closeSocket(durable, ws)
      expectNotCalled(mockGetCoMemberUserIds, mockStubFetch)
    })

    it("keeps a correctly bound socket authenticated until mismatch close handling", async () => {
      const { durable, ws } = setupAuthUserDO("victim", 1, { targetUserId: "victim" })
      mockGetValidSessionWithIdentity.mockResolvedValue(ATTACKER_IDENTITY)
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ sent: 1 })))

      await sendAuth(durable, ws, { token: "attacker-session-token" })

      expectAttachment(ws, {
        communityContract: BUSINESS_SCHEMA_VERSION,
        type: "user",
        userId: "victim",
        targetUserId: "victim",
        authenticated: true,
        sessionId: "test-session",
        sessionValidUntil: expect.any(Number),
      })

      await closeSocket(durable, ws)
      await expectOfflinePresenceSent("victim")
    })

    it("closes with 1008 on invalid token", async () => {
      const { durable, ws } = setupUnauthDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(null)
      await sendAuth(durable, ws, { token: "bad" })
      expectClosedSilent(ws, 1008, "Unauthorized")
      expect(mockGetValidSessionWithIdentity).toHaveBeenCalledTimes(1)
    })

    it("closes with 1008 when auth message has no token", async () => {
      const { durable, ws } = setupUnauthDO()
      await sendWsJson(
        durable,
        ws,
        { type: "auth", communityContract: BUSINESS_SCHEMA_VERSION },
        { allowInvalid: true },
      )
      expectClosedSilent(ws, 1008, "Unauthorized")
      expect(mockGetValidSession).not.toHaveBeenCalled()
    })

    it("closes with 1008 when auth message has empty string token", async () => {
      const { durable, ws } = setupUnauthDO()
      await sendAuth(durable, ws, { token: "" }, { allowInvalid: true })
      expectClosedSilent(ws, 1008, "Unauthorized")
      expect(mockGetValidSession).not.toHaveBeenCalled()
    })

    it("closes unauthenticated connection sending non-auth message", async () => {
      const { durable, ws } = setupUnauthDO()
      await sendWsJson(durable, ws, { type: "some-event" }, { allowInvalid: true })
      expect(ws.close).toHaveBeenCalledWith(1008, "Not authenticated")
    })

    it("closes with 1008 when session token is expired (getValidSession returns null)", async () => {
      const { durable, ws } = setupUnauthDO()
      mockGetValidSessionWithIdentity.mockResolvedValue(null)
      await sendAuth(durable, ws, { token: "expired-token" })
      expectClosedSilent(ws, 1008, "Unauthorized")
      expectAttachment(ws, { type: "user", userId: "", authenticated: false })
    })

    it("closes on invalid JSON", async () => {
      const { durable, ws } = setupDirectDO(createMockWebSocket())
      await durable.webSocketMessage(ws as any, "not-json")
      expect(ws.close).toHaveBeenCalledWith(1008, "Invalid JSON")
    })

    it("ignores binary messages on authenticated user sockets and closes unauthenticated binary/malformed/oversized frames (RedTeam P1-4)", async () => {
      const { durable, ws: authWs } = setupDirectDO()
      await durable.webSocketMessage(authWs as any, new ArrayBuffer(4))
      expectSilent(authWs)

      await sendWsJson(durable, authWs, { type: "noop", pad: "x".repeat(70_000) }, { allowInvalid: true })
      expect(authWs.close).toHaveBeenCalledWith(1009, "Message too big")

      const unauthBinary = createUnauthSocket("user-42")
      await durable.webSocketMessage(unauthBinary as any, new ArrayBuffer(4))
      expect(unauthBinary.close).toHaveBeenCalledWith(1008, "Not authenticated")

      const unauthBig = createUnauthSocket("user-42")
      await sendWsJson(durable, unauthBig, { type: "auth", token: "a".repeat(5_000) }, { allowInvalid: true })
      expect(unauthBig.close).toHaveBeenCalledWith(1009, "Message too big")

      for (const frame of [{}, [], { type: 123 }, null, "hello", 42]) {
        const ws = createUnauthSocket("user-42")
        await sendWsJson(durable, ws, frame, { allowInvalid: true })
        expect(ws.close, `unauth frame ${JSON.stringify(frame)}`).toHaveBeenCalledWith(1008, "Not authenticated")
      }
    })

    it("enforces per-IP cap (429) without harming authenticated sockets and closes timed-out sockets on alarm (RedTeam P1-4)", async () => {
      vi.useFakeTimers()
      const authWs = createTargetSocket("u1")
      const unauthSockets = Array.from({ length: 4 }, (_, idx) =>
        createUnauthSocket("u1", { authDeadlineMs: 1_000 + idx * 100, clientIpKey: "ip-a" }),
      )
      const { durable, getWebSockets, storage } = setupDOWithSockets([authWs, ...unauthSockets])

      const rejected = await expectStatus(durable.fetch(makeUpgradeRequest("u1", "ip-a")), 429)
      expect(rejected.headers.get("Retry-After")).toBe("5")
      expect(authWs.close).not.toHaveBeenCalled()

      // Below cap: accepts socket, stamps authDeadlineMs, schedules alarm, and closes on timeout.
      const now = Date.now()
      const expiredWs = createUnauthSocket("u1", { authDeadlineMs: now + 10_000 })
      const freshWs = createUnauthSocket("u1", { authDeadlineMs: now + 15_000 })
      getWebSockets.mockReturnValue([authWs, expiredWs, freshWs])
      await expectStatus(durable.fetch(makeUpgradeRequest("u1")), 101)
      await flushMicrotasks()
      expect(storage.setAlarm).toHaveBeenCalled()

      vi.advanceTimersByTime(10_001)
      await durable.alarm()
      expect(expiredWs.close).toHaveBeenCalledWith(1008, "Auth timeout")
      expectNotCalled(freshWs.close, authWs.close)
      expect(storage.setAlarm).toHaveBeenLastCalledWith(now + 15_000)

      // Authenticating the last unauthenticated socket cancels the auth-timeout alarm immediately.
      mockGetValidSessionWithIdentity.mockResolvedValueOnce({
        userId: "u1",
        name: "User",
        discriminator: "0001",
        sessionId: "s_auth",
        expiresAt: "2099-01-01T00:00:00.000Z",
      } as any)
      const soloUnauth = createUnauthSocket("u1", { authDeadlineMs: now + 20_000 })
      getWebSockets.mockReturnValue([soloUnauth])
      storage.deleteAlarm.mockClear()
      await sendAuth(durable, soloUnauth)
      await flushMicrotasks()
      expect(storage.deleteAlarm).toHaveBeenCalledTimes(1)

      // Last unauthenticated socket closes before timeout -> cancels alarm; racing alarm does not hit room storage.
      getWebSockets.mockReturnValue([])
      storage.get.mockClear()
      storage.list.mockClear()
      storage.deleteAlarm.mockClear()
      await durable.webSocketClose(freshWs as any, 1000, "early disconnect", true)
      expect(storage.deleteAlarm).toHaveBeenCalledTimes(1)
      await durable.alarm()
      expectNotCalled(storage.get, storage.list)
    })
  })

  it("refuses the retired machine-token handshake without querying credentials", async () => {
    const { durable, ws } = setupDirectDO(createUnauthSocket("user-1"))
    await sendWsJson(
      durable,
      ws,
      { type: "auth", machineToken: "al_retired", daemonId: "old-daemon" },
      { allowInvalid: true },
    )
    expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
    expect(mockGetValidSessionWithIdentity).not.toHaveBeenCalled()
  })

  describe("webSocketError", () => {
    it("closes with 1011", async () => {
      const { durable, ws } = setupDirectDO(createMockWebSocket())
      await durable.webSocketError(ws as any, new Error("boom"))
      expect(ws.close).toHaveBeenCalledWith(1011, "Internal error")
    })
  })

  describe("webSocketClose — user characterization", () => {
    it("keeps user presence online while another authenticated tab remains", async () => {
      const { durable, sockets: [closing] } = setupAuthUserDO("user-1", 2)
      await closeSocket(durable, closing!)
      expectNotCalled(mockGetCoMemberUserIds, mockStubFetch)
    })

    it("keeps user presence online when auto-reply already removed the closing tab", async () => {
      const closing = createAuthUserSocket("user-1")
      const { durable } = setupDOWithSockets([createAuthUserSocket("user-1")])
      await closeSocket(durable, closing)
      expectNotCalled(mockGetCoMemberUserIds, mockStubFetch)
    })

    it("broadcasts offline presence when the last authenticated user tab closes", async () => {
      const { durable, ws: closing } = setupAuthUserDO("user-1")
      mockGetFriendUserIds.mockResolvedValue(["friend-1"])
      mockStubFetch.mockResolvedValue(new CFResponse(JSON.stringify({ sent: 1 })))
      await closeSocket(durable, closing)
      await expectOfflinePresenceSent("user-1")
    })
  })
})

describe("persisted user session lease", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it.each(["revoked", "historical"] as const)("does not deliver private events to a %s session", async (mode) => {
    const ws = createMockWebSocket()
    ws.serializeAttachment({
      communityContract: BUSINESS_SCHEMA_VERSION,
      type: "user",
      userId: "user-42",
      authenticated: true,
      ...(mode === "historical" ? {} : { sessionId: "old-session", sessionValidUntil: 0 }),
    })
    const { durable } = setupDOWithSockets([ws])
    mockGetValidSessionByIdForUser.mockResolvedValue(null)
    await postCommunityBroadcast(durable, "user-42", makeStatusUpdate("private"))
    expectClosedSilent(ws, 1008, "Session expired or revoked")
    expectAttachment(ws, { authenticated: false })
  })

  it("retries transient D1 errors on session refresh and recovers without disconnecting", async () => {
    await enableRealD1Retry()
    const expiresAt = new Date(Date.now() + 120_000).toISOString()
    const { durable, ws } = setupAuthUserDO("user-42", 1, { sessionId: "live-session", sessionValidUntil: 0 })
    mockGetValidSessionByIdForUser
      .mockRejectedValueOnce(makeD1Error("internal_error"))
      .mockResolvedValueOnce({ expiresAt })
    await expectStatus(postCommunityBroadcast(durable, "user-42", makeStatusUpdate("recovered")), 200)
    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledTimes(2)
    expect(ws.close).not.toHaveBeenCalled()
    expect(ws.send).toHaveBeenCalledOnce()
  })

  it("keeps the socket open on sustained D1 session refresh failure while refusing private delivery", async () => {
    const { durable, ws } = setupAuthUserDO("user-42", 1, { sessionId: "live-session", sessionValidUntil: 0 })
    mockGetValidSessionByIdForUser.mockRejectedValue(new Error("D1 unavailable"))
    await expectStatus(postCommunityBroadcast(durable, "user-42", makeStatusUpdate("private")), 503)
    expectSilent(ws)
    expectAttachment(ws, { authenticated: true, sessionValidUntil: 0 })

    await sendPing(durable, ws, "stay-alive")
    expect(ws.close).not.toHaveBeenCalled()
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "connection.pong", nonce: "stay-alive" }))
  })

  it("refreshes a hibernated valid session and caps its lease at session expiry", async () => {
    const { durable } = createDO()
    const expiresAt = new Date(Date.now() + 10_000).toISOString()
    const ws = createAuthUserSocket("user-42", { sessionId: "session", sessionValidUntil: 0 })
    mockGetValidSessionByIdForUser.mockResolvedValue({ expiresAt })
    await sendPing(durable, ws, "ping")
    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledWith({}, "session", "user-42")
    expectAttachment(ws, { sessionValidUntil: Date.parse(expiresAt) })
    expect(ws.close).not.toHaveBeenCalled()
  })
})

describe("current socket frame version admission", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it.each([undefined, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1])(
    "closes a current authenticated socket for community frame version %s before side effects",
    async (version) => {
      const { durable } = createDO()
      const ws = createAuthUserSocket("user-42", { sessionId: "session" })
      const state = ws.deserializeAttachment()

      await sendWsJson(durable, ws, {
        type: "community:status.update",
        schemaVersion: version,
        userId: "user-42",
        statusEmoji: null,
        statusText: "Must not publish",
      }, { allowInvalid: true })

      expectClosedSilent(ws, 1008, "Unsupported community contract")
      expect(mockUpdateProfile).not.toHaveBeenCalled()
      expect(ws.deserializeAttachment()).toEqual(state)
    },
  )

  it("sends one atomic BOT_RUNTIME_SNAPSHOT on auth & bot.runtime_resync and replaces per-machine state atomically", async () => {
    const { durable, getWebSockets } = setupDOWithSockets([])
    const cloneA = makeBotClone({ purpose: "Hydrate on refresh" })

    // Seed two bots on m_1, one on m_2; legacy omitted-clones upsert preserves bot_1 clones
    for (const [botId, extra] of [
      ["bot_1", { clones: [cloneA] }],
      ["bot_ghost", { clones: [cloneA] }],
      ["bot_2", { machineId: "m_2", state: "idle", clones: [] }],
      ["bot_1", {}],
    ] as const) {
      await expectStatus(upsertBotRuntime(durable, botId, extra), 200)
    }

    const ws1 = await authNewSocket(durable, getWebSockets, OWNER_IDENTITY)
    expect(readSentFrames(ws1).filter((f) => f.type === "community:bot.runtime_snapshot")).toEqual([
      runtimeFrame("community:bot.runtime_snapshot", {
        bots: [
          runtimeBot("bot_1", "working", { clones: [cloneA] }),
          runtimeBot("bot_ghost", "working", { clones: [cloneA] }),
          runtimeBot("bot_2", "idle", { machineId: "m_2" }),
        ],
        snapshotAt: expect.any(String),
      }),
    ])

    // replace_machine clears bot_1 ghost clones & purges deleted bot_ghost without touching m_2
    ws1.send.mockClear()
    await expectStatus(replaceMachine(durable, [{ botId: "bot_1", online: true, state: "idle" }]), 200)
    expect(readSentFrames(ws1)).toEqual([
      runtimeFrame("community:bot.runtime_update", {
        bots: [runtimeBot("bot_1", "idle")],
        removedBotIds: ["bot_ghost"],
      }),
    ])

    // offline_machine marks m_1 offline without touching m_2; bot.runtime_resync replies with atomic snapshot
    ws1.send.mockClear()
    await expectStatus(offlineMachine(durable), 200)
    expect(readSentFrames(ws1)).toEqual([
      runtimeFrame("community:bot.runtime_update", { bots: [runtimeBot("bot_1", "offline")] }),
    ])

    ws1.send.mockClear()
    mockHasOwnerBotTasks.mockResolvedValueOnce(true)
    await sendRuntimeResync(durable, ws1)
    await flushAsyncWork()
    expect(readSentFrames(ws1)).toEqual([
      runtimeFrame("community:bot.runtime_snapshot", {
        bots: [runtimeBot("bot_2", "idle", { machineId: "m_2" }), runtimeBot("bot_1", "offline")],
        snapshotAt: expect.any(String),
      }),
      {
        type: "community:bot.context_usage",
        bots: [],
        snapshot: true,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      },
      {
        type: "community:bot_task.update",
        botId: "*",
        channelId: "*",
        messageId: "*",
        state: "sync",
        updatedAt: expect.any(String),
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      },
    ])
  })

  it("skips duplicate owned-bot-runtime updates when unchanged and clears clones only on explicit clones: []", async () => {
    const { durable, ws } = setupAuthUserDO("u_owner")
    const upsertJson = (extra: Record<string, unknown> = {}) =>
      upsertBotRuntime(durable, "bot_1", extra).then((r) => r.json())
    const snapshot = [makeBotClone({ purpose: "Dedupe test" })]
    const withBackend = [{ ...snapshot[0]!, backend: "claude" }]

    await expect(upsertJson({ clones: snapshot })).resolves.toEqual({ sent: 1, changed: true })
    await expect(upsertJson({ clones: snapshot })).resolves.toEqual({ sent: 0, changed: false })
    await expect(upsertJson()).resolves.toEqual({ sent: 0, changed: false })
    await expect(upsertJson({ clones: withBackend })).resolves.toEqual({ sent: 1, changed: true })
    await expect(upsertJson({ clones: withBackend })).resolves.toEqual({ sent: 0, changed: false })
    await expect(upsertJson({ state: "idle", clones: [] })).resolves.toEqual({ sent: 1, changed: true })
    await expect(upsertJson({ state: "idle", clones: [] })).resolves.toEqual({ sent: 0, changed: false })
    expect(ws.send).toHaveBeenCalledTimes(3)
  })

  it("preserveOnlineState on replace_machine keeps online idle bots idle and working bots working while still clearing stale working bots and handling cold reconnect", async () => {
    const { durable, ws } = setupAuthUserDO("u_owner")
    const clone = makeBotClone({
      createdAt: "2026-12-19T00:00:00.000Z",
      workingSince: "2026-12-19T00:01:00.000Z",
    })
    const botSpec = (botId: string, state: "idle" | "working", preserve: boolean) => ({
      botId,
      online: true,
      state,
      preserveExistingClones: preserve,
      preserveOnlineState: preserve,
    })
    const readyResendPayload = {
      op: "replace_machine",
      machineId: "m_1",
      bots: [
        botSpec("bot_idle", "working", true),
        botSpec("bot_work", "working", true),
        botSpec("bot_stale", "idle", false),
      ],
    }

    await upsertBotRuntime(durable, "bot_idle", { state: "idle", clones: [clone] })
    await upsertBotRuntime(durable, "bot_work", { clones: [clone] })
    await upsertBotRuntime(durable, "bot_stale", { clones: [clone] })
    ws.send.mockClear()

    // In-place ready resend: bot_idle (with idle/bound clones) and bot_work both keep state + clones!
    await expect(postRuntimeJson(durable, readyResendPayload)).resolves.toEqual({ sent: 1, changed: true })
    expect(readSentFrames(ws)).toEqual([
      runtimeFrame("community:bot.runtime_update", { bots: [runtimeBot("bot_stale", "idle")] }),
    ])

    // Second identical resend emits 0 updates (bot_idle stays idle, bot_work stays working with clone).
    ws.send.mockClear()
    await expect(postRuntimeJson(durable, readyResendPayload)).resolves.toEqual({ sent: 0, changed: false })
    expect(ws.send).not.toHaveBeenCalled()

    // Offline -> cold reconnect transitions running bot_work back to working and bot_idle to idle.
    await offlineMachine(durable)
    ws.send.mockClear()
    await expectResponseJson(
      replaceMachine(durable, [botSpec("bot_idle", "idle", false), botSpec("bot_work", "working", true)]),
      200,
      { sent: 1, changed: true },
    )
    expect(readSentFrames(ws)).toEqual([
      runtimeFrame("community:bot.runtime_update", {
        bots: [runtimeBot("bot_idle", "idle"), runtimeBot("bot_work", "working")],
        removedBotIds: ["bot_stale"],
      }),
    ])
  })

  it("bounds ownedBotRuntime to MAX_OWNED_BOT_RUNTIME_ENTRIES by evicting oldest bots on overflow", async () => {
    const { durable, getWebSockets } = setupDOWithSockets([])
    const overflow = 5
    const total = MAX_OWNED_BOT_RUNTIME_ENTRIES + overflow
    for (let i = 0; i < total; i += 1) {
      await expectStatus(
        upsertBotRuntime(durable, `bot_${i}`, {
          clones: [{
            id: `c_${String(i).padStart(16, "0")}`,
            purpose: `Task ${i}`,
            status: "working",
            createdAt: "2026-12-13T10:00:00.000Z",
          }],
        }),
        200,
      )
    }

    const ws = await authNewSocket(durable, getWebSockets, OWNER_IDENTITY)
    const snap = readSentFrames<{ type?: string; bots?: Array<{ botId: string }> }>(ws)
      .find((f) => f.type === "community:bot.runtime_snapshot")
    const hydratedBotIds = (snap?.bots ?? []).map((b) => b.botId)
    expect(hydratedBotIds).toHaveLength(MAX_OWNED_BOT_RUNTIME_ENTRIES)
    for (let i = 0; i < overflow; i += 1) expect(hydratedBotIds).not.toContain(`bot_${i}`)
    expect(hydratedBotIds[0]).toBe(`bot_${overflow}`)
    expect(hydratedBotIds.at(-1)).toBe(`bot_${total - 1}`)
  })

  it("persists ownedBotRuntime across User DO hibernation, replays atomically on auth, and deletes storage when removed", async () => {
    const { durable, ctx, env, getWebSockets, storage, store } = setupDOWithSockets([])
    const hibernatedClone = makeBotClone({
      id: "c_fedcba9876543210",
      purpose: "Survive DO hibernation",
      createdAt: "2026-12-15T01:00:00.000Z",
      workingSince: "2026-12-15T01:02:00.000Z",
    })
    await expectStatus(upsertBotRuntime(durable, "bot_hibernated", { clones: [hibernatedClone] }), 200)
    expect(store.has(OWNED_BOT_RUNTIME_KEY)).toBe(true)

    const wokenDurable = new WebSocketDurableObject(ctx, env)
    const ws = await authNewSocket(wokenDurable, getWebSockets, OWNER_IDENTITY)
    expect(readSentFrames(ws)).toContainEqual(expect.objectContaining({
      type: "community:bot.runtime_snapshot",
      bots: [expect.objectContaining({ botId: "bot_hibernated", state: "working" })],
    }))

    await expectStatus(
      postCommunityBroadcast(wokenDurable, "u_owner", {
        type: "community:bot.runtime_update",
        bots: [],
        removedBotIds: ["bot_hibernated"],
      }),
      200,
    )
    expect(storage.delete).toHaveBeenCalledWith(OWNED_BOT_RUNTIME_KEY)
    expect(store.has(OWNED_BOT_RUNTIME_KEY)).toBe(false)
  })

  it("summarizes owned bot runtime from single store across hibernation for GET /bots", async () => {
    const { durable, ctx, env } = setupDOWithSockets([])
    const expectLiveSummary = (
      target: Durable,
      online: boolean,
      activityState: string,
      workingClones: number,
      totalClones: number,
    ) =>
      expect(postRuntimeJson(target, undefined, null)).resolves.toEqual({
        bots: { bot_live: { online, activityState, workingClones, totalClones } },
      })

    await expectStatus(
      upsertBotRuntime(durable, "bot_live", {
        clones: [
          { id: "c_1", purpose: "Task A", status: "working", createdAt: "2026-12-15T01:00:00.000Z" },
          { id: "c_2", purpose: "Task B", status: "idle", createdAt: "2026-12-15T01:01:00.000Z" },
        ],
      }),
      200,
    )

    const woken = new WebSocketDurableObject(ctx, env)
    await expectLiveSummary(woken, true, "running", 1, 2)

    await expectStatus(upsertBotRuntime(woken, "bot_live", { clones: [] }), 200)
    await expectLiveSummary(woken, true, "running", 0, 0)

    await expectStatus(offlineMachine(woken), 200)
    await expectLiveSummary(woken, false, "idle", 0, 0)

    await expectStatus(postOwnedBotRuntime(woken, { op: "remove_bot", botId: "bot_live" }), 200)
    await expect(postRuntimeJson(woken, undefined, null)).resolves.toEqual({ bots: {} })
  })

  it("cleans legacy owned-bot-clones/activity keys on cold wake, isolates users, validates /owned-bot-runtime payloads, and throttles/orders resync snapshots", async () => {
    vi.useFakeTimers()
    // 1. Cold-DO legacy key cleanup (only when owned-bot-runtime is absent)
    const { durable, getWebSockets, storage, store } = setupDOWithSockets([])
    store.set("owned-bot-clones", {
      bot_legacy: [{ id: "c_old", purpose: "Ghost", status: "working", createdAt: "2026-12-10T00:00:00.000Z" }],
    })
    store.set("owned-bot-activity", { bot_legacy: "running" })
    await expect(postRuntimeJson(durable, undefined, null)).resolves.toEqual({ bots: {} })
    for (const key of ["owned-bot-clones", "owned-bot-activity"]) {
      expect(store.has(key)).toBe(false)
      expect(storage.delete).toHaveBeenCalledWith(key)
    }

    // 2. Validation (400 on missing/invalid target header, unknown op, or missing required fields)
    await expectStatus(postOwnedBotRuntime(durable, { op: "remove_bot", botId: "b1" }, null), 400)
    await expectStatus(postOwnedBotRuntime(durable, { op: "unknown_op" }), 400)
    await expectStatus(postOwnedBotRuntime(durable, { op: "upsert_bot", botId: "b1" }), 400)

    // 3. Cross-user isolation: u_stranger never receives u_owner's BOT_RUNTIME_UPDATE
    const ownerWs = createAuthUserSocket("u_owner", { sessionId: "s1" })
    const strangerWs = createAuthUserSocket("u_stranger", { sessionId: "s2" })
    getWebSockets.mockReturnValue([ownerWs, strangerWs])
    await expectStatus(upsertBotRuntime(durable, "bot_priv", { clones: [] }), 200)
    expect(ownerWs.send).toHaveBeenCalledTimes(1)
    expect(strangerWs.send).not.toHaveBeenCalled()

    // 4. Per-socket resync throttle/coalescing + monotonic seq drop + auth.ok exempt from cooldown
    ownerWs.send.mockClear()
    mockHasOwnerBotTasks.mockClear()
    const slowTasks = makeDeferred<boolean>()
    mockHasOwnerBotTasks.mockReturnValueOnce(slowTasks.promise)
    const firstResync = sendRuntimeResync(durable, ownerWs)
    await Promise.resolve()
    await sendRuntimeResync(durable, ownerWs)
    expect(mockHasOwnerBotTasks).toHaveBeenCalledTimes(1)

    // Newer auth.ok on same socket is exempt from cooldown and supersedes slow resync via monotonic seq
    ownerWs.serializeAttachment({ type: "user", userId: "", targetUserId: "u_owner", authenticated: false })
    mockGetValidSessionWithIdentity.mockResolvedValue(OWNER_IDENTITY)
    mockHasOwnerBotTasks.mockResolvedValueOnce(false)
    await sendAuth(durable, ownerWs)
    await flushMicrotasks()
    expect(mockHasOwnerBotTasks).toHaveBeenCalledTimes(2)

    // Slow older resync finishes AFTER auth -> its late bot_task.update hint is dropped by monotonic seq guard
    slowTasks.resolve(true)
    await firstResync
    await flushMicrotasks()
    expect(readSentFrames(ownerWs).filter((f) => f.type === "community:bot_task.update")).toEqual([])

    // Within cooldown, resync is throttled; after cooldown elapses, resync executes again
    await sendRuntimeResync(durable, ownerWs)
    expect(mockHasOwnerBotTasks).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(BOT_RUNTIME_RESYNC_COOLDOWN_MS + 1)
    mockHasOwnerBotTasks.mockResolvedValueOnce(false)
    await sendRuntimeResync(durable, ownerWs)
    expect(mockHasOwnerBotTasks).toHaveBeenCalledTimes(3)
  })

  it("refreshes user session on /owned-bot-runtime, closes revoked sockets, and skips BOT_RUNTIME_UPDATE on revoked/unverified sockets (RedTeam P2-2)", async () => {
    const expired = Date.now() - 1_000
    const revokedWs = createTargetSocket("u_owner", { sessionId: "sess_revoked", sessionValidUntil: expired })
    const transientWs = createTargetSocket("u_owner", { sessionId: "sess_transient", sessionValidUntil: expired })
    const validWs = createTargetSocket("u_owner", { sessionId: "sess_valid", sessionValidUntil: Date.now() + 60_000 })
    const { durable } = setupDOWithSockets([revokedWs, transientWs, validWs])
    mockGetValidSessionByIdForUser
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("D1 transient"))

    await expectResponseJson(upsertBotRuntime(durable, "bot_1", { clones: [] }), 200, { sent: 1, changed: true })
    expectClosedSilent(revokedWs, 1008, "Session expired or revoked")
    expect(transientWs.send).not.toHaveBeenCalled()
    expect(validWs.send).toHaveBeenCalledTimes(1)
  })

  it("single-flights expired session refreshes across multiple tabs and concurrent fetches sharing a sessionId", async () => {
    const { durable, sockets: tabs } = setupAuthUserDO("u_multi", 4, {
      targetUserId: "u_multi",
      sessionId: "sess_shared",
      sessionValidUntil: Date.now() - 1_000,
    })
    const sessionGate = makeDeferred<{ id: string; expiresAt: string }>()
    mockGetValidSessionByIdForUser.mockImplementation(() => sessionGate.promise)

    const p1 = checkUserOnline(durable, "u_multi")
    const p2 = checkUserOnline(durable, "u_multi")
    await Promise.resolve()
    sessionGate.resolve({ id: "sess_shared", expiresAt: new Date(Date.now() + 3600_000).toISOString() })

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)
    expect(mockGetValidSessionByIdForUser).toHaveBeenCalledTimes(1)
    for (const ws of tabs) {
      expect((ws.deserializeAttachment() as { sessionValidUntil?: number }).sessionValidUntil).toBeGreaterThan(Date.now())
    }
  })

  it("single-flights concurrent revocation and transient D1 errors across sibling tabs, and ignores stale outcomes after sessionId rotation", async () => {
    const statusEvent = makeStatusUpdate("hello", "u_multi")
    const runConcurrentBroadcast = async (
      tabCount: number,
      sessionId: string,
      settle: (gate: ReturnType<typeof makeDeferred<null>>) => void,
      expectedStatus: number,
    ) => {
      mockGetValidSessionByIdForUser.mockClear()
      const { durable, sockets } = setupAuthUserDO("u_multi", tabCount, {
        targetUserId: "u_multi",
        sessionId,
        sessionValidUntil: 0,
      })
      const gate = makeDeferred<null>()
      mockGetValidSessionByIdForUser.mockImplementationOnce(() => gate.promise)
      const p1 = postCommunityBroadcast(durable, "u_multi", statusEvent)
      const p2 = postCommunityBroadcast(durable, "u_multi", statusEvent)
      await Promise.resolve()
      settle(gate)
      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1.status).toBe(expectedStatus)
      expect(r2.status).toBe(expectedStatus)
      expect(mockGetValidSessionByIdForUser).toHaveBeenCalledTimes(1)
      return sockets
    }

    // 1. Concurrent revocation across 3 tabs sharing sessionId -> 1 D1 query, all tabs deactivated & closed, 0 deliveries
    const revTabs = await runConcurrentBroadcast(3, "sess_rev", (g) => g.resolve(null), 200)
    for (const ws of revTabs) {
      expect(ws.deserializeAttachment()).toMatchObject({ authenticated: false })
      expectClosedSilent(ws, 1008, "Session expired or revoked")
    }

    // 2. Concurrent transient D1 error across tabs -> 1 D1 query, 503 without closing tabs
    const errTabs = await runConcurrentBroadcast(2, "sess_err", (g) => g.reject(new Error("D1 down")), 503)
    for (const ws of errTabs) expectSilent(ws)

    // 3. Re-auth rotates sessionId mid-flight while old refresh resolves revoked or transient-error -> new session unaffected
    for (const mode of ["revoked", "transient-error"] as const) {
      mockGetValidSessionByIdForUser.mockClear()
      const { durable: rotDo, ws } = setupAuthUserDO("u_multi", 1, {
        targetUserId: "u_multi",
        sessionId: "sess_old",
        sessionValidUntil: 0,
      })
      const oldGate = makeDeferred<null>()
      mockGetValidSessionByIdForUser.mockImplementationOnce(() => oldGate.promise)
      const deliveryPromise = postCommunityBroadcast(rotDo, "u_multi", statusEvent)
      await Promise.resolve()

      // Mid-flight re-auth rotates the socket onto a fresh valid session
      patchAttachment(ws, { sessionId: "sess_new", sessionValidUntil: Date.now() + 60_000 })

      if (mode === "transient-error") oldGate.reject(new Error("D1 transient"))
      else oldGate.resolve(null)
      await expectStatus(deliveryPromise, 200)
      expect(ws.close).not.toHaveBeenCalled()
      expectAttachment(ws, { authenticated: true, sessionId: "sess_new" })
      expect(ws.send).toHaveBeenCalledTimes(1)
    }
  })

  describe("per-user-DO pre-auth per-IP cap and fair eviction", () => {
    const acceptUpgrades = async (
      durable: Durable,
      count: number,
      userId: string,
      ipKey?: string,
      stepMs = 100,
    ) => {
      for (let i = 0; i < count; i++) {
        vi.advanceTimersByTime(stepMs)
        expect((await durable.fetch(makeUpgradeRequest(userId, ipKey))).status).toBe(101)
      }
    }

    it("caps a single attacker IP at 4 unauthenticated slots, evicts oldest attacker slot at cap 8 for legitimate victim, and never evicts authenticated sockets", async () => {
      useFakeClock("2026-12-20T00:00:00.000Z")
      const existingAuth = createTargetSocket()
      const { durable, liveSockets } = createLiveSocketDO([existingAuth])

      // Single IP can open at most 4 unauthenticated sockets; 5th gets 429.
      await acceptUpgrades(durable, 4, "user-42", "attacker-ip-1")
      expect((await durable.fetch(makeUpgradeRequest("user-42", "attacker-ip-1"))).status).toBe(429)

      const oldestAttackerSocket = liveSockets[1]!
      // Second attacker IP fills remaining 4 slots -> total 8 unauthenticated sockets.
      await acceptUpgrades(durable, 4, "user-42", "attacker-ip-2")
      const unauthCount = liveSockets.filter(
        (ws) => !(ws.deserializeAttachment() as { authenticated?: boolean })?.authenticated,
      ).length
      expect(unauthCount).toBe(8)

      // Legitimate victim from a different IP STILL gets 101 and evicts oldest attacker socket with 1008.
      await acceptUpgrades(durable, 1, "user-42", "victim-ip")
      expect(oldestAttackerSocket.close).toHaveBeenCalledWith(1008, "Pre-auth slot reclaimed")
      expect(existingAuth.close).not.toHaveBeenCalled()

      // Victim authenticates cleanly on the accepted socket.
      const victimServerWs = liveSockets[liveSockets.length - 1]!
      mockGetValidSessionWithIdentity.mockResolvedValueOnce({
        ...ANA_IDENTITY,
        sessionId: "sess-victim",
        expiresAt: "2099-01-01T00:00:00.000Z",
      } as never)
      await sendAuth(durable, victimServerWs)
      expectAttachment(victimServerWs, { authenticated: true, userId: "user-42" })
      expect(readSentFrames(victimServerWs)).toContainEqual({
        type: "auth.ok",
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
    })

    it("remains compatible when X-Alook-Client-Ip-Key is absent (N-1 API) and evicts oldest unauthenticated socket at cap 8", async () => {
      useFakeClock("2026-12-20T00:00:00.000Z")
      const { durable, liveSockets } = createLiveSocketDO()

      await acceptUpgrades(durable, 8, "user-42", undefined, 50)
      const oldest = liveSockets[0]!
      await acceptUpgrades(durable, 1, "user-42", undefined, 50)
      expect(oldest.close).toHaveBeenCalledWith(1008, "Pre-auth slot reclaimed")
      expect(liveSockets).toHaveLength(8)
    })

    it("skips closing/closed sockets when counting per-IP pre-auth slots and never invokes internal DO RPCs on Upgrade: websocket", async () => {
      const closedSockets = Array.from({ length: 4 }, (_, idx) => {
        const ws = createUserSocket({
          userId: "",
          targetUserId: "user-42",
          authenticated: false,
          authDeadlineMs: 1_000 + idx,
          clientIpKey: "same-ip",
        })
        ;(ws as unknown as { readyState: number }).readyState = idx < 2 ? 2 : 3
        return ws
      })
      const { durable } = setupDOWithSockets(closedSockets)

      expect((await durable.fetch(makeUpgradeRequest("user-42", "same-ip"))).status).toBe(101)
      for (const ws of closedSockets) expect(ws.close).not.toHaveBeenCalled()

      // Defense-in-depth inside DO: GET /owned-bot-runtime with Upgrade: websocket upgrades instead of running internal RPC
      const spoofedRpc = await durable.fetch(new Request("http://internal/owned-bot-runtime?userId=user-42", {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }))
      expect(spoofedRpc.status).toBe(101)
    })

    it("ignores duplicate auth on an authenticated socket without clobbering focusedChannelIds or re-emitting snapshots", async () => {
      const { durable, ws } = setupAuthUserDO("user-42", 1, {
        targetUserId: "user-42",
        focusedServerId: "srv-1",
        focusedChannelIds: ["ch-1", "ch-2"],
      })
      mockGetValidSessionWithIdentity.mockResolvedValue(ANA_IDENTITY)
      mockGetValidSessionWithIdentity.mockClear()
      ws.send.mockClear()

      await sendAuthAndFlush(durable, ws, { token: "valid-token" })

      expectAttachment(ws, {
        authenticated: true,
        userId: "user-42",
        focusedServerId: "srv-1",
        focusedChannelIds: ["ch-1", "ch-2"],
      })
      expect(readSentFrames(ws)).toEqual([])
      expect(mockGetValidSessionWithIdentity).not.toHaveBeenCalled()
    })

    it("revokes matching session sockets immediately via POST /revoke-session and all sockets when sessionId is omitted", async () => {
      const ws1 = createTargetSocket("user-42", {
        sessionId: "sess-1",
        focusedServerId: "srv-1",
        focusedChannelIds: ["ch-1"],
      })
      const ws2 = createTargetSocket("user-42", { sessionId: "sess-2" })
      const { durable } = setupDOWithSockets([ws1, ws2])

      await expectResponseJson(
        postRevokeSession(durable, { userId: "user-42", sessionId: "sess-1" }),
        200,
        { closed: 1 },
      )
      expect(ws1.close).toHaveBeenCalledWith(1008, "Session revoked")
      expectAttachment(ws1, { authenticated: false })
      expect(ws2.close).not.toHaveBeenCalled()

      await expectResponseJson(postRevokeSession(durable, { userId: "user-42" }), 200, { closed: 1 })
      expect(ws2.close).toHaveBeenCalledWith(1008, "Session revoked")
    })

    const sdkCode = (codeId: string, canWrite: boolean) => ({
      codeId,
      userId: "user-42",
      email: "ana@example.test",
      name: "Ana",
      discriminator: "0042",
      expiresAt: null,
      canRead: true,
      canWrite,
    })
    const signTestSdkTicket = (codeId: string, canWrite: boolean) =>
      signSdkWsTicket({ userId: "user-42", codeId, canWrite }, "ws-ticket-secret")
    const setupSdkDO = (sockets: MockWebSocket[] = []) => setupDOWithSockets(sockets, "ws-ticket-secret")
    const setupBrowserAndSdkDO = () => {
      const browserWs = createTargetSocket("user-42", { sessionId: "sess-browser" })
      const sdkWs = createTargetSocket("user-42", { sessionId: "aac:code_ro", sdkReadOnly: true })
      return { ...setupDOWithSockets([browserWs, sdkWs]), browserWs, sdkWs }
    }

    it("authenticates signed wst1. tickets and rejects tampered, revoked, or malformed-expiry tickets", async () => {
      const roTicket = await signTestSdkTicket("code_ro", false)
      const [roWs, badWs, revokedWs, malformedExpWs] = Array.from({ length: 4 }, () => createUnauthSocket("user-42"))
      const { durable } = setupSdkDO([roWs!, badWs!, revokedWs!, malformedExpWs!])

      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_ro", false))
      await sendAuthAndFlush(durable, roWs!, { token: roTicket! })
      expectAttachment(roWs!, { authenticated: true, sessionId: "aac:code_ro", sdkReadOnly: true })
      expect(readSentFrames(roWs!).some((f) => f.type === "auth.ok")).toBe(true)

      const expectUnauthorized = async (ws: MockWebSocket, token: string) => {
        await sendAuth(durable, ws, { token })
        expect(ws.close).toHaveBeenCalledWith(1008, "Unauthorized")
      }
      const flippedChar = roTicket!.at(-2) === "A" ? "B" : "A"
      await expectUnauthorized(badWs!, `${roTicket!.slice(0, -2)}${flippedChar}${roTicket!.at(-1)}`)
      mockGetActiveSdkAccessCode.mockResolvedValueOnce(null)
      await expectUnauthorized(revokedWs!, roTicket!)
      mockGetActiveSdkAccessCode.mockResolvedValueOnce({ ...sdkCode("code_ro", false), expiresAt: "not-a-date" })
      await expectUnauthorized(malformedExpWs!, roTicket!)
    })

    it("blocks typing and agent:interrupt write frames on sdkReadOnly sockets", async () => {
      const { durable, ws: roWs } = setupAuthUserDO("user-42", 1, {
        targetUserId: "user-42",
        sessionId: "aac:code_ro",
        sdkReadOnly: true,
      })

      await sendWsJson(durable, roWs, {
        type: WS_EVENTS.TYPING_START,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
        channelId: "ch-1",
      })
      await sendWsJson(durable, roWs, { type: "agent:interrupt", agentId: "bot-1" })
      await flushAsyncWork()
      expect(mockStubFetch).not.toHaveBeenCalled()
    })

    it("refuses clientKind=desktop and client.activity desktop push suppression on aac:* SDK sockets", async () => {
      const roTicket = await signTestSdkTicket("code_ro", false)
      const sdkWs = createUnauthSocket("user-42")
      const { durable } = setupSdkDO([sdkWs])
      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_ro", false))
      await sendAuthAndFlush(durable, sdkWs, { token: roTicket!, clientKind: "desktop" })
      expect((sdkWs.deserializeAttachment() as { clientKind?: string }).clientKind).toBeUndefined()

      patchAttachment(sdkWs, { clientKind: "desktop" })
      await sendClientActivity(durable, sdkWs, true)
      expect(desktopActiveUntil(sdkWs)).toBeUndefined()
      await expectDesktopActive(durable, false)
    })

    it("deduplicates 60s refresh per code across RO/RW sockets and closes downgraded RW sockets", async () => {
      const roTicket = await signTestSdkTicket("code_shared", false)
      const rwTicket = await signTestSdkTicket("code_shared", true)
      const [roWs, rwWs] = [createUnauthSocket("user-42"), createUnauthSocket("user-42")]
      const { durable } = setupSdkDO([roWs, rwWs])

      mockGetActiveSdkAccessCode
        .mockResolvedValueOnce(sdkCode("code_shared", true))
        .mockResolvedValueOnce(sdkCode("code_shared", true))
      await sendAuth(durable, roWs, { token: roTicket! })
      await sendAuth(durable, rwWs, { token: rwTicket! })
      await flushAsyncWork()
      expect((rwWs.deserializeAttachment() as { sdkReadOnly?: boolean }).sdkReadOnly).toBeUndefined()

      patchAttachment(roWs, { sessionValidUntil: 0 })
      patchAttachment(rwWs, { sessionValidUntil: 0 })
      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_shared", false))
      expect((await checkUserOnline(durable, "user-42")).status).toBe(200)
      expect(roWs.close).not.toHaveBeenCalled()
      expectRevokedClose(rwWs)
      expect(mockGetActiveSdkAccessCode).toHaveBeenCalledTimes(3)
    })

    it("revokes solo downgraded, deleted, malformed-expiry, and /revoke-session aac:* sockets", async () => {
      const keepWs = createTargetSocket("user-42", { sessionId: "aac:code_shared" })
      const { durable } = setupDOWithSockets([keepWs])
      const expectRevokedPing = async (
        codeId: string,
        nonce: string,
        resolved: unknown,
        sdkReadOnly?: boolean,
      ) => {
        const ws = createTargetSocket("user-42", {
          sessionId: `aac:${codeId}`,
          sessionValidUntil: 0,
          ...(sdkReadOnly ? { sdkReadOnly } : {}),
        })
        mockGetActiveSdkAccessCode.mockResolvedValueOnce(resolved)
        await sendPing(durable, ws, nonce)
        expectRevokedClose(ws)
      }

      await expectRevokedPing("code_solo", "p-solo", sdkCode("code_solo", false))
      await expectRevokedPing("code_del", "p-del", null, true)
      await expectRevokedPing("code_bad", "p-bad", { ...sdkCode("code_bad", false), expiresAt: "not-a-date" }, true)

      await expectResponseJson(
        postRevokeSession(durable, { userId: "user-42", sessionId: "aac:code_shared" }),
        200,
        { closed: 1 },
      )
      expect(keepWs.close).toHaveBeenCalledWith(1008, "Session revoked")
    })

    const inviteEvent = {
      type: WS_EVENTS.INVITE_CREATE,
      serverId: "srv-1",
      invite: { id: "inv-1", token: "SECRET_JOIN", createdAt: "2026-12-26T00:00:00.000Z" },
    } as const

    it("withholds BOT_AUDIT_EVENT and INVITE_CREATE community broadcasts from aac:* SDK sockets", async () => {
      const { durable, browserWs, sdkWs } = setupBrowserAndSdkDO()
      const auditEvent = {
        type: WS_EVENTS.BOT_AUDIT_EVENT,
        botId: "bot-1",
        id: "evt-1",
        kind: "tool_call",
        payload: { tool: "bash", command: "ls" },
        createdAt: "2026-12-26T00:00:00.000Z",
      } as const
      for (const evt of [auditEvent, inviteEvent]) {
        await expectBroadcastSent(durable, "user-42", evt, 1)
      }
      expect(browserWs.send).toHaveBeenCalledTimes(2)
      expect(sdkWs.send).not.toHaveBeenCalled()
    })

    it("withholds sensitive ordered bundles and raw /broadcast frames from aac:* SDK sockets", async () => {
      const { durable, browserWs, sdkWs } = setupBrowserAndSdkDO()
      const bundleReq = await createBundleRequest([inviteEvent], {
        operationId: await deriveCommunityDeliveryOperationId("op-sdk"),
      })
      await expectResponseMatch(durable.fetch(bundleReq), 200, { matched: 1, enqueued: 1 })

      await expectResponseJson(
        durable.fetch(new Request("http://internal/broadcast", {
          method: "POST",
          headers: { "Content-Type": "application/json", [INTERNAL_USER_TARGET_HEADER]: "user-42" },
          body: JSON.stringify({ type: "raw:internal" }),
        })),
        200,
        { sent: 1 },
      )
      expect(browserWs.send).toHaveBeenCalledTimes(2)
      expect(sdkWs.send).not.toHaveBeenCalled()
    })

    it(
      "delivers projected BOT_RUNTIME_SNAPSHOT and withholds clones/context/tasks/telemetry from aac:* sockets",
      async () => {
      const browserWs = createTargetSocket("user-42", { sessionId: "sess-browser" })
      const sdkUnauthWs = createUnauthSocket("user-42")
      const sdkReconnectWs = createUnauthSocket("user-42")
      const { durable, getWebSockets } = setupSdkDO([browserWs, sdkUnauthWs])
      const sentContains = (ws: { send: ReturnType<typeof vi.fn> }, needle: string) =>
        ws.send.mock.calls.some(([raw]) => String(raw).includes(needle))
      const clone = (id: string, purpose: string) => ({
        id,
        purpose,
        status: "working" as const,
        createdAt: "2026-12-26T10:00:00.000Z",
      })
      const upsertOwnerBot = (
        clones: ReturnType<typeof clone>[],
        extra: Record<string, unknown> = {},
      ) =>
        upsertBotRuntime(
          durable,
          "bot-1",
          { machineId: "cm_owner_1", state: "idle", clones, ...extra },
          "user-42",
        )
      const expectBrowserOnly = (needle: string, sdkSocket: MockWebSocket = sdkReconnectWs) => {
        expect(sentContains(browserWs, needle)).toBe(true)
        expect(sentContains(sdkSocket, needle)).toBe(false)
      }

      mockHasOwnerBotTasks.mockResolvedValue(true)
      await expectStatus(
        upsertOwnerBot([clone("c_1", "PRIVATE_CLONE_SECRET")], {
          contextUsage: { used: 33_000, limit: 200_000 },
        }),
        200,
      )

      // Initial SDK connect receives projected BOT_RUNTIME_SNAPSHOT (folded state="working", clones=[])
      // while skipping BOT_CONTEXT_USAGE and BOT_TASK_UPDATE sync hints.
      mockHasOwnerBotTasks.mockClear()
      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_ro", false))
      const ticket = await signTestSdkTicket("code_ro", false)
      await sendAuthAndFlush(durable, sdkUnauthWs, { token: ticket! })
      expect(sdkUnauthWs.close).not.toHaveBeenCalled()
      expectAttachment(sdkUnauthWs, { authenticated: true, sessionId: "aac:code_ro" })
      const sdkAuthFrames = readSentFrames(sdkUnauthWs)
      expect(sdkAuthFrames.some((f) => f.type === "auth.ok")).toBe(true)
      expect(sdkAuthFrames).toContainEqual({
        type: WS_EVENTS.BOT_RUNTIME_SNAPSHOT,
        bots: [{ botId: "bot-1", machineId: "cm_owner_1", online: true, state: "working", clones: [] }],
        snapshotAt: expect.any(String),
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      expect(sdkAuthFrames.some((f) => f.type === WS_EVENTS.BOT_CONTEXT_USAGE)).toBe(false)
      expect(sdkAuthFrames.some((f) => f.type === WS_EVENTS.BOT_TASK_UPDATE)).toBe(false)
      expect(mockHasOwnerBotTasks).not.toHaveBeenCalled()
      expect(sentContains(sdkUnauthWs, "PRIVATE_CLONE_SECRET")).toBe(false)

      // SDK disconnect + reconnect receives projected BOT_RUNTIME_SNAPSHOT without clones/context/tasks.
      await closeSocket(durable, sdkUnauthWs)
      getWebSockets.mockReturnValue([browserWs, sdkReconnectWs])
      mockGetActiveSdkAccessCode.mockResolvedValueOnce(sdkCode("code_ro", false))
      await sendAuthAndFlush(durable, sdkReconnectWs, { token: ticket! })
      const sdkReconnectFrames = readSentFrames(sdkReconnectWs)
      expect(sdkReconnectFrames).toContainEqual({
        type: WS_EVENTS.BOT_RUNTIME_SNAPSHOT,
        bots: [{ botId: "bot-1", machineId: "cm_owner_1", online: true, state: "working", clones: [] }],
        snapshotAt: expect.any(String),
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      })
      expect(sdkReconnectFrames.some((f) => f.type === WS_EVENTS.BOT_CONTEXT_USAGE)).toBe(false)
      expect(sdkReconnectFrames.some((f) => f.type === WS_EVENTS.BOT_TASK_UPDATE)).toBe(false)
      expect(sentContains(sdkReconnectWs, "PRIVATE_CLONE_SECRET")).toBe(false)

      // Resync snapshot delivers full clones/context/tasks to browser and projected snapshot to SDK.
      browserWs.send.mockClear()
      sdkReconnectWs.send.mockClear()
      await sendRuntimeResync(durable, browserWs)
      await sendRuntimeResync(durable, sdkReconnectWs)
      await flushAsyncWork()
      expect(sdkReconnectWs.close).not.toHaveBeenCalled()
      expectBrowserOnly("PRIVATE_CLONE_SECRET")
      const sdkResyncFrames = readSentFrames(sdkReconnectWs)
      expect(sdkResyncFrames).toEqual([{
        type: WS_EVENTS.BOT_RUNTIME_SNAPSHOT,
        bots: [{ botId: "bot-1", machineId: "cm_owner_1", online: true, state: "working", clones: [] }],
        snapshotAt: expect.any(String),
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }])
      expect(readSentFrames(browserWs).some((f) => f.type === WS_EVENTS.BOT_CONTEXT_USAGE)).toBe(true)
      expect(readSentFrames(browserWs).some((f) => f.type === WS_EVENTS.BOT_TASK_UPDATE)).toBe(true)

      // Live clone update delivers to browser socket only
      await expectStatus(upsertOwnerBot([clone("c_2", "LIVE_PRIVATE_CLONE_SECRET")]), 200)
      expectBrowserOnly("LIVE_PRIVATE_CLONE_SECRET")

      // Machine telemetry & runtime models blocked on SDK socket; BOT_MODEL_CHANGED allowed for SDK state
      await expectBroadcastSent(durable, "user-42", {
        type: WS_EVENTS.MACHINE_QUOTA_UPDATED,
        machineId: "cm_owner_1",
        observedAt: "2026-12-26T10:00:00.000Z",
        quota: {
          agentBackendId: "claude",
          observation: {
            status: "error",
            sourceEpoch: "AAAAAAAAAAAAAAAAAAAAAA",
            code: "unavailable",
            retryable: true,
          },
        },
      }, 1)
      await expectBroadcastSent(durable, "user-42", {
        type: WS_EVENTS.MACHINE_UPDATE_STATUS,
        machineId: "cm_owner_1",
        phase: "started",
        code: "helper_started",
      }, 1)
      await expectBroadcastSent(durable, "user-42", {
        type: WS_EVENTS.RUNTIME_MODELS,
        requestId: "req-1",
        machineId: "cm_owner_1",
        runtimeId: "codex",
        result: { status: "complete", catalog: null },
      }, 1)
      await expectBroadcastSent(durable, "user-42", {
        type: WS_EVENTS.BOT_MODEL_CHANGED,
        botId: "bot-1",
        runtimeConfigRevision: 1,
      }, 2)
    })
  })

  describe("desktop clientKind & client.activity tracking", () => {
    const createClientSocket = (
      clientKind: "desktop" | "web",
      sessionId: string,
      extra: Record<string, unknown> = {},
    ) => createTargetSocket("user-42", { clientKind, sessionId, sessionValidUntil: Date.now() + 600_000, ...extra })
    const createActiveDesktop = (sessionId: string, extra: Record<string, unknown> = {}) =>
      createClientSocket("desktop", sessionId, { desktopActiveUntil: Date.now() + 180_000, ...extra })

    it("persists valid clientKind on auth and silently ignores unknown clientKind values", async () => {
      const [desktopWs, webWs, unknownWs] = Array.from({ length: 3 }, () => createUnauthSocket("user-42"))
      const { durable } = setupDOWithSockets([desktopWs!, webWs!, unknownWs!])
      mockGetValidSessionWithIdentity.mockResolvedValue(makeSessionIdentity(ANA_IDENTITY, "sess-1"))
      await sendAuth(durable, desktopWs!, { clientKind: "desktop" })
      await sendAuth(durable, webWs!, { clientKind: "web" })
      await sendAuthAndFlush(durable, unknownWs!, { clientKind: "smartwatch" }, { allowInvalid: true })
      expectAttachment(desktopWs!, { authenticated: true, clientKind: "desktop" })
      expectAttachment(webWs!, { authenticated: true, clientKind: "web" })
      expectAttachment(unknownWs!, { authenticated: true })
      expect((unknownWs!.deserializeAttachment() as { clientKind?: unknown }).clientKind).toBeUndefined()
    })

    it("handles client.activity only for desktop sockets with zero D1 calls and zero DO alarms", async () => {
      useFakeClock()
      const desktopWs = createClientSocket("desktop", "sess-desktop")
      const webWs = createClientSocket("web", "sess-web")
      const { durable, storage } = setupDOWithSockets([desktopWs, webWs])
      mockCreateDb.mockClear()
      storage.setAlarm.mockClear()

      await sendClientActivity(durable, webWs, true)
      expect(desktopActiveUntil(webWs)).toBeUndefined()

      await sendClientActivity(durable, desktopWs, true)
      expect(desktopActiveUntil(desktopWs)).toBe(Date.now() + 180_000)
      expectNotCalled(mockCreateDb, storage.setAlarm)
      await expectDesktopActive(durable, true)

      await sendClientActivity(durable, desktopWs, false)
      expect(desktopActiveUntil(desktopWs)).toBeUndefined()
      await expectDesktopActive(durable, false)
      expectNotCalled(mockCreateDb, storage.setAlarm)
    })

    it("expires desktop activity after TTL, ORs across multiple sockets, and excludes revoked sessions", async () => {
      useFakeClock()
      const idleDesktop = createClientSocket("desktop", "sess-idle")
      const activeDesktop = createActiveDesktop("sess-active")
      const { durable } = setupDOWithSockets([idleDesktop, activeDesktop])

      await expectDesktopActive(durable, true)
      vi.advanceTimersByTime(180_000)
      await expectDesktopActive(durable, false)

      await sendClientActivity(durable, activeDesktop, true)
      patchAttachment(activeDesktop, { sessionValidUntil: 0 })
      mockGetValidSessionByIdForUser.mockResolvedValueOnce(null)
      await expectDesktopActive(durable, false)
      expectRevokedClose(activeDesktop)
    })

    it("executes zero D1 calls on client.activity with expired sessionValidUntil and on /check-desktop-active with web or idle desktop sockets", async () => {
      useFakeClock()
      const expiredDesktop = createClientSocket("desktop", "sess-expired-desktop", { sessionValidUntil: 0 })
      const expiredWeb = createClientSocket("web", "sess-expired-web", { sessionValidUntil: 0 })
      const { durable } = setupDOWithSockets([expiredDesktop, expiredWeb])
      mockCreateDb.mockClear()
      mockGetValidSessionByIdForUser.mockClear()

      await expectDesktopActive(durable, false)
      expectNotCalled(mockCreateDb, mockGetValidSessionByIdForUser)

      await sendClientActivity(durable, expiredDesktop, true)
      expect(desktopActiveUntil(expiredDesktop)).toBe(Date.now() + 180_000)
      expectNotCalled(mockCreateDb, mockGetValidSessionByIdForUser)
    })

    it("fails open to active: false on /check-desktop-active when D1 session refresh hits a transient error", async () => {
      useFakeClock()
      const { durable } = setupDOWithSockets([createActiveDesktop("sess-transient", { sessionValidUntil: 0 })])
      mockGetValidSessionByIdForUser.mockRejectedValueOnce(new Error("D1 temporary outage"))
      await expectDesktopActive(durable, false)
    })

    it("keeps legacy clients without clientKind inactive and keeps user active when closing an idle desktop window", async () => {
      const legacyWs = createUnauthSocket("user-42")
      const { durable, getWebSockets } = setupDOWithSockets([legacyWs])
      mockGetValidSessionWithIdentity.mockResolvedValue(makeSessionIdentity(ANA_IDENTITY, "sess-legacy"))
      await sendAuthAndFlush(durable, legacyWs)
      await sendClientActivity(durable, legacyWs, true)
      await expectDesktopActive(durable, false)

      const idleDesktop = createClientSocket("desktop", "sess-d2")
      getWebSockets.mockReturnValue([createActiveDesktop("sess-d1"), idleDesktop])
      await durable.webSocketClose(idleDesktop as unknown as WebSocket, 1000, "closed", true)
      await expectDesktopActive(durable, true)
    })
  })

  describe("1-RTT cookie upgrade authentication", () => {
    const INTERNAL_SECRET = "ws-upgrade-internal-secret"

    async function makeSignedUpgradeReq(opts: {
      userId?: string
      sessionToken?: string
      contract?: string
      clientKind?: string
      headerOverride?: string
      secret?: string
    } = {}) {
      const userId = opts.userId ?? "user-42"
      const contract = opts.contract ?? String(BUSINESS_SCHEMA_VERSION)
      const headerValue = opts.headerOverride
        ?? (await signWsUpgradeAuth(
          userId,
          contract,
          opts.sessionToken ?? "valid-cookie-session-tok",
          opts.secret ?? INTERNAL_SECRET,
        ))!
      const qs = new URLSearchParams({ userId, communityContract: contract })
      if (opts.clientKind) qs.set("clientKind", opts.clientKind)
      return new Request(`http://internal/ws?${qs.toString()}`, {
        headers: { Upgrade: "websocket", [WS_UPGRADE_AUTH_HEADER]: headerValue },
      })
    }

    it("authenticates on Upgrade in 1 RTT with 0 auth alarms, ignores redundant auth, sends snapshots", async () => {
      const { durable, liveSockets, storage } = createLiveSocketDO([], INTERNAL_SECRET)
      mockGetValidSessionWithIdentity.mockResolvedValueOnce(makeSessionIdentity(ANA_IDENTITY, "sess-1rtt"))

      await expectStatus(durable.fetch(await makeSignedUpgradeReq({ clientKind: "desktop" })), 101)
      await flushAsyncWork()
      expect(liveSockets).toHaveLength(1)
      const serverWs = liveSockets[0]!
      expectAttachment(serverWs, {
        type: "user",
        userId: "user-42",
        targetUserId: "user-42",
        authenticated: true,
        sessionId: "sess-1rtt",
        communityContract: BUSINESS_SCHEMA_VERSION,
        clientKind: "desktop",
      })
      expect(readSentFrames(serverWs)[0]).toEqual({ type: "auth.ok", communityContract: BUSINESS_SCHEMA_VERSION })
      expect(storage.setAlarm).not.toHaveBeenCalled()

      // Redundant post-open auth frame (warm client / N-1 compat) is silently ignored with 0 extra auth.ok & 0 D1 calls
      mockGetValidSessionWithIdentity.mockClear()
      await sendAuthAndFlush(durable, serverWs, { token: "valid-cookie-session-tok", clientKind: "desktop" })
      expectNotCalled(serverWs.close, mockGetValidSessionWithIdentity)
      expect(readSentFrames(serverWs).filter((f) => f.type === "auth.ok")).toHaveLength(1)
    })

    it("falls back to legacy unauthenticated accept when proof is missing, forged, or wrong secret", async () => {
      const { durable, liveSockets } = createLiveSocketDO([], INTERNAL_SECRET)
      for (const req of [
        await makeSignedUpgradeReq({ headerOverride: "valid-cookie-session-tok.forged-sig" }),
        await makeSignedUpgradeReq({ secret: "wrong-secret" }),
      ]) {
        await expectStatus(durable.fetch(req), 101)
      }
      expect(liveSockets).toHaveLength(2)
      for (const ws of liveSockets) {
        expectAttachment(ws, { authenticated: false, targetUserId: "user-42" })
        expect(readSentFrames(ws)).toEqual([])
      }
      expect(mockGetValidSessionWithIdentity).not.toHaveBeenCalled()
    })

    it("falls back to post-101 auth on bad session, SDK smuggling, target mismatch, or stale contract", async () => {
      const { durable, liveSockets } = createLiveSocketDO([], INTERNAL_SECRET)
      const expectFallback = async (
        opts: Parameters<typeof makeSignedUpgradeReq>[0],
        idx: number,
        att: Record<string, unknown> = { authenticated: false },
      ) => {
        await expectStatus(durable.fetch(await makeSignedUpgradeReq(opts)), 101)
        const ws = liveSockets[idx]!
        expectAttachment(ws, att)
        expect(ws.close).not.toHaveBeenCalled()
        return ws
      }

      mockGetValidSessionWithIdentity.mockResolvedValueOnce(null)
      expect(readSentFrames(await expectFallback({}, 0, { authenticated: false, targetUserId: "user-42" }))).toEqual([])

      mockGetValidSessionWithIdentity.mockResolvedValueOnce(null)
      mockGetActiveSdkAccessCode.mockClear()
      const sdkTicket = (await signSdkWsTicket(
        { userId: "user-42", codeId: "code-1", canWrite: true },
        INTERNAL_SECRET,
      ))!
      await expectFallback({ sessionToken: sdkTicket }, 1)
      expect(mockGetActiveSdkAccessCode).not.toHaveBeenCalled()

      mockGetValidSessionWithIdentity.mockResolvedValueOnce(makeSessionIdentity(ATTACKER_IDENTITY, "sess-attacker"))
      await expectFallback({ userId: "user-42" }, 2)

      mockGetValidSessionWithIdentity.mockClear()
      await expectFallback({ contract: String(BUSINESS_SCHEMA_VERSION - 1) }, 3)
      expect(mockGetValidSessionWithIdentity).not.toHaveBeenCalled()
    })

    it("returns 503 with Retry-After on transient D1 failure during upgrade auth", async () => {
      const { durable } = setupDOWithSockets([], INTERNAL_SECRET)
      mockGetValidSessionWithIdentity.mockRejectedValueOnce(new Error("D1 busy"))
      const res = await expectStatus(durable.fetch(await makeSignedUpgradeReq()), 503)
      expect(res.headers.get("Retry-After")).toBe("1")
    })

    it("streams in-memory BOT_CONTEXT_USAGE with zero DO storage writes, atomic resync snapshots, SDK isolation, and broadcast-batch clears", async () => {
      const { durable, ctx, env, getWebSockets, storage, store } = setupDOWithSockets([])
      const ws = await authNewSocket(durable, getWebSockets, OWNER_IDENTITY)
      const sdkWs = createMockWebSocket()
      sdkWs.serializeAttachment({
        type: "user",
        authenticated: true,
        userId: OWNER_IDENTITY.userId,
        sessionId: `${SDK_WS_SESSION_PREFIX}code_1`,
        sessionValidUntil: Date.now() + 60_000,
        communityContract: BUSINESS_SCHEMA_VERSION,
      })
      getWebSockets.mockImplementation(() => [ws, sdkWs])
      ws.send.mockClear()
      sdkWs.send.mockClear()

      // Upsert online bot with clones & contextUsage -> browser gets full BOT_RUNTIME_UPDATE + BOT_CONTEXT_USAGE;
      // SDK socket gets ONLY slimmed public BOT_RUNTIME_UPDATE (clones stripped, zero BOT_CONTEXT_USAGE).
      const sampleClone = {
        id: "c_0123456789abcdef",
        purpose: "Internal clone task",
        status: "working" as const,
        createdAt: "2026-12-29T00:00:00.000Z",
      }
      await expectResponseJson(
        upsertBotRuntime(durable, "bot_1", {
          clones: [sampleClone],
          contextUsage: { used: 42_000, limit: 272_000 },
        }),
        200,
        { sent: 2, changed: true },
      )
      expect(readSentFrames(ws)).toEqual([
        runtimeFrame("community:bot.runtime_update", {
          bots: [{ ...runtimeBot("bot_1", "working"), clones: [sampleClone] }],
        }),
        {
          type: "community:bot.context_usage",
          bots: [{ botId: "bot_1", contextUsage: { used: 42_000, limit: 272_000 } }],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        },
      ])
      expect(readSentFrames(sdkWs)).toEqual([
        runtimeFrame("community:bot.runtime_update", { bots: [runtimeBot("bot_1", "working")] }),
      ])
      expect(store.get("owned-bot-context-usage")).toEqual({ bot_1: { used: 42_000, limit: 272_000 } })

      // Clone-only change updates browser socket while emitting ZERO frames to SDK socket.
      ws.send.mockClear()
      sdkWs.send.mockClear()
      await expectResponseJson(
        upsertBotRuntime(durable, "bot_1", { clones: [] }),
        200,
        { sent: 1, changed: true },
      )
      expect(readSentFrames(ws)).toEqual([
        runtimeFrame("community:bot.runtime_update", { bots: [runtimeBot("bot_1", "working")] }),
      ])
      expect(sdkWs.send).not.toHaveBeenCalled()

      // Hot mid-turn working context-only tick broadcasts live BOT_CONTEXT_USAGE with 0 DO storage writes (< 30s throttle); duplicate is deduped
      ws.send.mockClear()
      sdkWs.send.mockClear()
      storage.put.mockClear()
      await expectResponseJson(
        upsertBotRuntime(durable, "bot_1", { contextUsage: { used: 84_000, limit: 272_000 } }),
        200,
        { sent: 1, changed: true },
      )
      expect(storage.put).not.toHaveBeenCalled()
      expect(readSentFrames(ws)).toEqual([{
        type: "community:bot.context_usage",
        bots: [{ botId: "bot_1", contextUsage: { used: 84_000, limit: 272_000 } }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }])
      expect(sdkWs.send).not.toHaveBeenCalled()
      ws.send.mockClear()
      storage.put.mockClear()
      await expectResponseJson(
        upsertBotRuntime(durable, "bot_1", { contextUsage: { used: 84_000, limit: 272_000 } }),
        200,
        { sent: 0, changed: false },
      )
      expect(storage.put).not.toHaveBeenCalled()
      expect(ws.send).not.toHaveBeenCalled()

      // Working -> idle transition without new contextUsage flushes the dirty in-memory contextUsage to storage before hibernation
      await expectResponseJson(
        upsertBotRuntime(durable, "bot_1", { state: "idle" }),
        200,
        { sent: 2, changed: true },
      )
      expect(store.get("owned-bot-context-usage")).toEqual({ bot_1: { used: 84_000, limit: 272_000 } })

      // Folding working clones into SDK state: main=idle + working clone emits state="working" (clones=[]),
      // adding a second working clone emits 0 SDK frames, and clearing the last working clone emits state="idle".
      ws.send.mockClear()
      sdkWs.send.mockClear()
      await expectResponseJson(
        upsertBotRuntime(durable, "bot_1", { state: "idle", clones: [sampleClone] }),
        200,
        { sent: 2, changed: true },
      )
      expect(readSentFrames(sdkWs)).toEqual([
        runtimeFrame("community:bot.runtime_update", { bots: [runtimeBot("bot_1", "working")] }),
      ])
      ws.send.mockClear()
      sdkWs.send.mockClear()
      const secondClone = { ...sampleClone, id: "c_fedcba9876543210", purpose: "Second clone" }
      await expectResponseJson(
        upsertBotRuntime(durable, "bot_1", { state: "idle", clones: [sampleClone, secondClone] }),
        200,
        { sent: 1, changed: true },
      )
      expect(sdkWs.send).not.toHaveBeenCalled()
      ws.send.mockClear()
      sdkWs.send.mockClear()
      await expectResponseJson(
        upsertBotRuntime(durable, "bot_1", {
          state: "idle",
          clones: [{ ...sampleClone, status: "idle" as const }],
        }),
        200,
        { sent: 2, changed: true },
      )
      expect(readSentFrames(sdkWs)).toEqual([
        runtimeFrame("community:bot.runtime_update", { bots: [runtimeBot("bot_1", "idle")] }),
      ])
      ws.send.mockClear()
      sdkWs.send.mockClear()
      await expectResponseJson(
        upsertBotRuntime(durable, "bot_1", { state: "idle", clones: [] }),
        200,
        { sent: 1, changed: true },
      )
      expect(sdkWs.send).not.toHaveBeenCalled()

      // After >= 30s during a working turn, a hot working context tick persists once; restore working state for downstream assertions
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000)
      try {
        await expectResponseJson(
          upsertBotRuntime(durable, "bot_1", { state: "working" }),
          200,
          { sent: 2, changed: true },
        )
        storage.put.mockClear()
        await expectResponseJson(
          upsertBotRuntime(durable, "bot_1", { contextUsage: { used: 84_000, limit: 272_000 } }),
          200,
          { sent: 0, changed: false },
        )
        await expectResponseJson(
          upsertBotRuntime(durable, "bot_1", { contextUsage: { used: 85_000, limit: 272_000 } }),
          200,
          { sent: 1, changed: true },
        )
        expect(storage.put).toHaveBeenCalledWith("owned-bot-context-usage", { bot_1: { used: 85_000, limit: 272_000 } })
        await expectResponseJson(
          upsertBotRuntime(durable, "bot_1", { contextUsage: { used: 84_000, limit: 272_000 } }),
          200,
          { sent: 1, changed: true },
        )
      } finally {
        nowSpy.mockRestore()
      }

      // Cold wake after DO hibernation re-hydrates persisted contextUsage (both with and without limit) while pruning offline/corrupt entries
      store.set("owned-bot-runtime", {
        ...(store.get("owned-bot-runtime") as Record<string, unknown>),
        bot_nolimit: runtimeBot("bot_nolimit", "idle"),
      })
      store.set("owned-bot-context-usage", {
        bot_1: { used: 84_000, limit: 272_000 },
        bot_nolimit: { used: 5_000 },
        bot_offline: { used: 9_999, limit: 200_000 },
        bot_corrupt: { used: -5 },
      })
      const hibernatedWake = new WebSocketDurableObject(ctx, env)
      const wsAfterWake = await authNewSocket(hibernatedWake, getWebSockets, OWNER_IDENTITY)
      expect(readSentFrames(wsAfterWake).filter((f) => f.type === "community:bot.context_usage")).toEqual([{
        type: "community:bot.context_usage",
        bots: [
          { botId: "bot_1", contextUsage: { used: 84_000, limit: 272_000 } },
          { botId: "bot_nolimit", contextUsage: { used: 5_000 } },
        ],
        snapshot: true,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }])
      // Clean up bot_nolimit from shared store so subsequent assertions only observe bot_1
      const runtimeMap = { ...(store.get("owned-bot-runtime") as Record<string, unknown>) }
      delete runtimeMap.bot_nolimit
      store.set("owned-bot-runtime", runtimeMap)
      store.set("owned-bot-context-usage", { bot_1: { used: 84_000, limit: 272_000 } })
      getWebSockets.mockImplementation(() => [ws, sdkWs])
      sdkWs.send.mockClear()

      // Direct community-broadcast of BOT_CONTEXT_USAGE is also blocked for SDK sockets
      await expectStatus(durable.fetch(new Request("http://internal/community-broadcast", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [INTERNAL_USER_TARGET_HEADER]: OWNER_IDENTITY.userId,
        },
        body: JSON.stringify({
          type: "community:bot.context_usage",
          bots: [{ botId: "bot_1", contextUsage: { used: 84_000, limit: 272_000 } }],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      })), 200)
      expect(sdkWs.send).not.toHaveBeenCalled()

      // Direct community-broadcast of USER_FEEDBACK_REPLY delivers to browser socket only, never SDK sockets
      ws.send.mockClear()
      sdkWs.send.mockClear()
      await expectStatus(durable.fetch(new Request("http://internal/community-broadcast", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [INTERNAL_USER_TARGET_HEADER]: OWNER_IDENTITY.userId,
        },
        body: JSON.stringify({
          type: "community:user.feedback_reply",
          id: "fb_1",
          repliedAt: "2027-01-01T12:00:00.000Z",
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        }),
      })), 200)
      expect(readSentFrames(ws).filter((f) => f.type === "community:user.feedback_reply")).toEqual([{
        type: "community:user.feedback_reply",
        id: "fb_1",
        repliedAt: "2027-01-01T12:00:00.000Z",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }])
      expect(sdkWs.send).not.toHaveBeenCalled()

      // Live DO auth + resync send atomic BOT_CONTEXT_USAGE snapshot with in-memory values
      ws.send.mockClear()
      await sendRuntimeResync(durable, ws)
      await flushAsyncWork()
      expect(readSentFrames(ws).filter((f) => f.type === "community:bot.context_usage")).toEqual([{
        type: "community:bot.context_usage",
        bots: [{ botId: "bot_1", contextUsage: { used: 84_000, limit: 272_000 } }],
        snapshot: true,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }])

      // Steady-state replace_machine preserves contextUsage; cold replace_machine clears it
      ws.send.mockClear()
      await expectResponseJson(
        replaceMachine(durable, [{
          botId: "bot_1",
          online: true,
          state: "working",
          preserveExistingClones: true,
          preserveExistingContextUsage: true,
          preserveOnlineState: true,
        }]),
        200,
        { sent: 0, changed: false },
      )
      expect(ws.send).not.toHaveBeenCalled()

      await expectResponseJson(
        replaceMachine(durable, [{ botId: "bot_1", online: true, state: "working" }]),
        200,
        { sent: 1, changed: true },
      )
      expect(readSentFrames(ws)).toEqual([{
        type: "community:bot.context_usage",
        bots: [{ botId: "bot_1", contextUsage: null }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }])

      // Broadcast batch offline/removal clears persisted contextUsage
      await expectStatus(upsertBotRuntime(durable, "bot_1", { state: "idle", contextUsage: { used: 12_000 } }), 200)
      expect(store.get("owned-bot-context-usage")).toEqual({ bot_1: { used: 12_000 } })
      const batchRes = await durable.fetch(new Request("http://internal/community-broadcast-batch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [INTERNAL_USER_TARGET_HEADER]: OWNER_IDENTITY.userId,
        },
        body: JSON.stringify({
          events: [{
            type: "community:bot.runtime_update",
            bots: [runtimeBot("bot_1", "offline")],
            schemaVersion: BUSINESS_SCHEMA_VERSION,
          }],
        }),
      }))
      expect(batchRes.status).toBe(200)
      expect(store.has("owned-bot-context-usage")).toBe(false)
      const wsAfterBatch = await authNewSocket(durable, getWebSockets, OWNER_IDENTITY)
      expect(readSentFrames(wsAfterBatch).filter((f) => f.type === "community:bot.context_usage")).toEqual([{
        type: "community:bot.context_usage",
        bots: [],
        snapshot: true,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }])
      getWebSockets.mockImplementation(() => [ws, sdkWs])

      // Explicit null, offline_machine, remove_bot clears remove persisted key, and cold wake reflects empty state
      await expectStatus(upsertBotRuntime(durable, "bot_1", { state: "idle", contextUsage: { used: 12_000 } }), 200)
      expect(store.get("owned-bot-context-usage")).toEqual({ bot_1: { used: 12_000 } })
      ws.send.mockClear()
      await expectResponseJson(upsertBotRuntime(durable, "bot_1", { state: "idle", contextUsage: null }), 200, { sent: 1, changed: true })
      expect(store.has("owned-bot-context-usage")).toBe(false)
      expect(readSentFrames(ws)).toEqual([{
        type: "community:bot.context_usage",
        bots: [{ botId: "bot_1", contextUsage: null }],
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }])

      await expectStatus(upsertBotRuntime(durable, "bot_1", { state: "idle", contextUsage: { used: 9_000 } }), 200)
      expect(store.get("owned-bot-context-usage")).toEqual({ bot_1: { used: 9_000 } })
      ws.send.mockClear()
      sdkWs.send.mockClear()
      await expectResponseJson(offlineMachine(durable), 200, { sent: 2, changed: true })
      expect(store.has("owned-bot-context-usage")).toBe(false)
      expect(readSentFrames(ws)).toEqual([
        runtimeFrame("community:bot.runtime_update", { bots: [runtimeBot("bot_1", "offline")] }),
        {
          type: "community:bot.context_usage",
          bots: [{ botId: "bot_1", contextUsage: null }],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        },
      ])
      expect(readSentFrames(sdkWs)).toEqual([
        runtimeFrame("community:bot.runtime_update", { bots: [runtimeBot("bot_1", "offline")] }),
      ])

      await expectStatus(upsertBotRuntime(durable, "bot_1", { state: "idle", contextUsage: { used: 7_000 } }), 200)
      expect(store.get("owned-bot-context-usage")).toEqual({ bot_1: { used: 7_000 } })
      ws.send.mockClear()
      sdkWs.send.mockClear()
      await expectResponseJson(
        postOwnedBotRuntime(durable, { op: "remove_bot", botId: "bot_1" }),
        200,
        { sent: 2, changed: true },
      )
      expect(store.has("owned-bot-context-usage")).toBe(false)
      expect(readSentFrames(ws)).toEqual([
        runtimeFrame("community:bot.runtime_update", { bots: [], removedBotIds: ["bot_1"] }),
        {
          type: "community:bot.context_usage",
          bots: [{ botId: "bot_1", contextUsage: null }],
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        },
      ])
      expect(readSentFrames(sdkWs)).toEqual([
        runtimeFrame("community:bot.runtime_update", { bots: [], removedBotIds: ["bot_1"] }),
      ])

      // Cold wake after all clears emits empty atomic snapshot
      const woken = new WebSocketDurableObject(ctx, env)
      const ws2 = await authNewSocket(woken, getWebSockets, OWNER_IDENTITY)
      expect(readSentFrames(ws2).filter((f) => f.type === "community:bot.context_usage")).toEqual([{
        type: "community:bot.context_usage",
        bots: [],
        snapshot: true,
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }])
      await expectStatus(upsertBotRuntime(woken, "bot_1", { contextUsage: { used: -1 } }), 400)
    })

    describe("closed-socket send/close resilience and lifecycle isolation", () => {
      it("aborts finalizeAuthenticatedUserSocket with zero authenticated state, analytics, or snapshots when socket closes mid-validateToken", async () => {
        for (const mode of ["readyState-closed", "open-send-throws", "serialize-throws"] as const) {
          resetHarness()
          const writeDataPoint = vi.fn()
          const ws = createUnauthSocket("user-42", { authDeadlineMs: Date.now() + 10_000 })
          const { durable, env, storage } = setupDOWithSockets([ws])
          env.ANALYTICS = { writeDataPoint } as unknown as AnalyticsEngineDataset

          let resolveToken!: (value: typeof ANA_IDENTITY) => void
          mockGetValidSessionWithIdentity.mockImplementationOnce(
            () => new Promise((resolve) => { resolveToken = resolve }),
          )

          const authPromise = sendAuth(durable, ws)
          await vi.waitFor(() => expect(resolveToken).toBeTypeOf("function"))

          if (mode === "readyState-closed") {
            ws.readyState = WebSocket.CLOSED
          } else if (mode === "open-send-throws") {
            ws.send.mockImplementation(() => {
              throw new TypeError("Can't call WebSocket send() after close().")
            })
          } else {
            ws.serializeAttachment.mockImplementation(() => {
              throw new TypeError("Socket already closed")
            })
          }

          resolveToken(ANA_IDENTITY)
          await expect(authPromise).resolves.toBeUndefined()
          await flushAsyncWork()

          expectAttachment(ws, { authenticated: false })
          expect(writeDataPoint).not.toHaveBeenCalled()
          expect(mockGetFriendUserIds).not.toHaveBeenCalled()
          expect(mockHasOwnerBotTasks).not.toHaveBeenCalled()
          expect(storage.get).not.toHaveBeenCalledWith(OWNED_BOT_RUNTIME_KEY)
          expect(mockStubFetch).not.toHaveBeenCalled()
          expect(storage.deleteAlarm).toHaveBeenCalled()
          if (mode === "readyState-closed") {
            expect(ws.send).not.toHaveBeenCalled()
          }
        }
      })

      it("skips duplicate finalizeAuthenticatedUserSocket if a concurrent auth already completed during validateToken", async () => {
        const ws = createUnauthSocket("user-42")
        const { durable } = setupDOWithSockets([ws])
        let resolveFirst!: (value: typeof ANA_IDENTITY) => void
        mockGetValidSessionWithIdentity
          .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
          .mockResolvedValueOnce(ANA_IDENTITY)

        const firstAuth = sendAuth(durable, ws)
        await vi.waitFor(() => expect(resolveFirst).toBeTypeOf("function"))
        await sendAuthAndFlush(durable, ws)
        expect(ws.send.mock.calls.filter(([body]) => String(body).includes("auth.ok"))).toHaveLength(1)

        resolveFirst(ANA_IDENTITY)
        await firstAuth
        await flushAsyncWork()

        expect(ws.send.mock.calls.filter(([body]) => String(body).includes("auth.ok"))).toHaveLength(1)
      })

      it("handles closed socket during connection.ping after refreshSockets without renewing room leases", async () => {
        const staleRenewedAt = Date.now() - 10 * 60 * 1000
        const ws = createAuthUserSocket("user-42", {
          targetUserId: "user-42",
          sessionId: "sess-1",
          sessionValidUntil: 0,
          focusedServerId: "srv-1",
          focusRenewedAt: staleRenewedAt,
        })
        const { durable } = setupDOWithSockets([ws])
        mockGetValidSessionByIdForUser.mockImplementationOnce(async () => {
          ws.send.mockImplementation(() => {
            throw new TypeError("Can't call WebSocket send() after close().")
          })
          return { expiresAt: new Date(Date.now() + 60_000).toISOString() }
        })

        await expect(sendPing(durable, ws, "ping-1")).resolves.toBeUndefined()
        await flushAsyncWork()

        expect(ws.send).toHaveBeenCalledTimes(1)
        expect(mockStubFetch).not.toHaveBeenCalled()
        expect((ws.deserializeAttachment() as { focusRenewedAt?: number }).focusRenewedAt).toBe(staleRenewedAt)
      })

      it("handles closed socket on contract_mismatch auth.error and decouples send from close in isCurrentBusinessSocket", async () => {
        const ws = createUnauthSocket("user-42")
        const { durable } = setupDOWithSockets([ws])
        mockGetValidSessionWithIdentity.mockImplementationOnce(async () => {
          ws.send.mockImplementation(() => {
            throw new TypeError("Can't call WebSocket send() after close().")
          })
          ws.close.mockImplementation(() => {
            throw new TypeError("Can't call WebSocket close() after close().")
          })
          return ANA_IDENTITY
        })

        await expect(
          sendAuth(durable, ws, { communityContract: BUSINESS_SCHEMA_VERSION - 1 }, { allowInvalid: true }),
        ).resolves.toBeUndefined()
        expect(ws.close).toHaveBeenCalledWith(1008, "Unsupported community contract")

        // Outdated business contract on an already-authenticated socket: send throw must NOT skip close().
        const legacyWs = createAuthUserSocket("user-42", {
          targetUserId: "user-42",
          communityContract: BUSINESS_SCHEMA_VERSION - 1,
        })
        legacyWs.send.mockImplementation(() => {
          throw new TypeError("Can't call WebSocket send() after close().")
        })
        const { durable: legacyDurable } = setupDOWithSockets([legacyWs])
        await expect(sendPing(legacyDurable, legacyWs, "legacy-ping")).resolves.toBeUndefined()
        expect(legacyWs.close).toHaveBeenCalledWith(1008, "Unsupported community contract")

        // Session revoked mid-refreshSockets on a post-auth community frame closes safely without throwing.
        const revokedWs = createAuthUserSocket("user-42", {
          targetUserId: "user-42",
          sessionId: "sess-revoked",
          sessionValidUntil: 0,
        })
        revokedWs.close.mockImplementation(() => {
          throw new TypeError("Can't call WebSocket close() after close().")
        })
        const { durable: revokedDurable } = setupDOWithSockets([revokedWs])
        mockGetValidSessionByIdForUser.mockResolvedValueOnce(null)
        await expect(
          sendWsJson(revokedDurable, revokedWs, {
            type: "community:focus.set",
            schemaVersion: BUSINESS_SCHEMA_VERSION,
            serverId: "srv-1",
          }),
        ).resolves.toBeUndefined()
        expect(revokedWs.close).toHaveBeenCalledWith(1008, "Not authenticated")
      })
    })
  })
})
