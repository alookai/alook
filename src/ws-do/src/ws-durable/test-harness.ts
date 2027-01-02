import { vi } from "vitest"
import { createMockCtx, createMockWebSocket, createUserSocket, type MockWebSocket } from "../__mocks__/cf"
import {
  assertValidReadyTestFrame,
  assertValidWsTestFrame,
  type WsFrameBuilderOptions,
} from "../test/ws-frame-validator"
export { createUserSocket }

const loggerMocks = vi.hoisted(() => ({
  mockLogDebug: vi.fn(),
  mockLogInfo: vi.fn(),
  mockLogWarn: vi.fn(),
  mockLogError: vi.fn(),
}))
const deliveryTransportMocks = vi.hoisted(() => ({
  encodePreparedCommunityBrowserEventBatch: vi.fn(),
}))
export const mockEncodeCommunityBrowserEventBatchForContract =
  deliveryTransportMocks.encodePreparedCommunityBrowserEventBatch
export const mockLogDebug = loggerMocks.mockLogDebug
const mockLogInfo = loggerMocks.mockLogInfo
export const mockLogWarn = loggerMocks.mockLogWarn
const mockLogError = loggerMocks.mockLogError

// --- Cloudflare Workers globals that don't exist in Node ---

// Replace the global Response with one that allows status 101 and a webSocket property
export class CFResponse {
  status: number
  webSocket: unknown
  private _body: BodyInit | null
  private _headers: Headers

  static json(body: unknown, init: ResponseInit = {}) {
    const headers = new Headers(init.headers)
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json")
    return new CFResponse(JSON.stringify(body), { ...init, headers })
  }

  constructor(body: BodyInit | null = null, init: ResponseInit & { webSocket?: unknown } = {}) {
    this._body = body
    this._headers = new Headers(init.headers)
    this.status = init.status ?? 200
    this.webSocket = (init as { webSocket?: unknown }).webSocket
  }

  async text(): Promise<string> {
    if (this._body == null) return ""
    if (typeof this._body === "string") return this._body
    return ""
  }

  async json(): Promise<unknown> {
    return JSON.parse(await this.text())
  }

  get ok() { return this.status >= 200 && this.status < 300 }

  get headers() { return this._headers }
}

globalThis.Response = CFResponse as unknown as typeof Response

// WebSocketPair — creates a paired (client, server) mock
const globalCf = globalThis as Record<string, unknown>
globalCf.WebSocketPair = class {
  0: ReturnType<typeof createMockWebSocket>
  1: ReturnType<typeof createMockWebSocket>
  constructor() {
    this[0] = createMockWebSocket()
    this[1] = createMockWebSocket()
  }
} as unknown as typeof WebSocketPair

// WebSocketRequestResponsePair — used for the ping/pong auto-response
globalCf.WebSocketRequestResponsePair = class {
  constructor(public request: string, public response: string) { }
} as unknown as typeof WebSocketRequestResponsePair

// --- Module mocks ---

// Mock cloudflare:workers DurableObject base class
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

// Mock @alook/shared
export const mockGetValidSession = vi.fn<(db: unknown, token: string) => Promise<string | null>>()
export const mockGetValidSessionByIdForUser = vi.fn().mockResolvedValue({ expiresAt: "2099-01-01T00:00:00.000Z" })
export const mockGetActiveSdkAccessCode = vi.fn().mockResolvedValue(null)
export const mockGetValidSessionWithIdentity = vi.fn<
  (db: unknown, token: string) => Promise<{
    userId: string
    name: string
    discriminator: string
    sessionId?: string
    expiresAt?: string
  } | null>
>()
export const mockCreateDb = vi.fn().mockReturnValue({})
export const mockHashCredential = vi.fn(async (bearer: string) => `hash:${bearer}`)
export const mockFindCredentialByHash = vi.fn()
export const mockGetMachineByIdForUser = vi.fn()
export const mockAssertMachineCapacity = vi.fn()
export const mockGetActiveDoNamesForMachine = vi.fn<(db: unknown, machineId: string) => Promise<string[]>>().mockResolvedValue([])
export const mockUpsertMachineByMachineId = vi.fn()
export const mockTouchMachineHeartbeat = vi.fn()
export const mockMarkMachineOffline = vi.fn()
export const mockMarkMachineOnlineIfOffline = vi.fn()
export const mockTimeoutPendingDiagnosticReportsForMachine = vi.fn().mockResolvedValue([])
export const mockGetNextPendingDiagnosticDeadlineForMachine = vi.fn().mockResolvedValue(null)
export const mockGetCoMemberUserIds = vi.fn<(db: unknown, userId: string) => Promise<string[]>>().mockResolvedValue([])
export const mockListServerIdsForUser = vi.fn<(db: unknown, userId: string) => Promise<string[]>>().mockResolvedValue([])
export const mockListVisibleServerIdsForBot = vi.fn<(db: unknown, userId: string) => Promise<string[]>>()
export const mockResolveHiddenBotChannelKeys = vi
  .fn<(db: unknown, pairs: readonly { botId: string; channelId: string }[]) => Promise<Map<string, string | null>>>()
  .mockResolvedValue(new Map())
export const mockGetMember = vi.fn<(db: unknown, serverId: string, userId: string) => Promise<{ id: string } | null>>().mockResolvedValue({ id: "mem_1" })
export const mockGetFriendUserIds = vi.fn<(db: unknown, userId: string) => Promise<string[]>>().mockResolvedValue([])
export const mockListReadableChannelsForUser = vi.fn()
const mockGetReadableMessageChannelId = vi.fn()
export const mockGetChannelForMember = vi.fn()
export const mockCanUserWriteChannel = vi.fn<(db: unknown, channelId: string, userId: string) => Promise<boolean>>().mockResolvedValue(true)
export const mockListChannelMemberUserIds = vi.fn<(db: unknown, channelId: string) => Promise<string[]>>().mockResolvedValue([])
export const mockResolveScopeMemberUserIds = vi.fn<(db: unknown, opts: { scope: string; scopeId: string }) => Promise<string[]>>().mockResolvedValue([])
// Default: non-thread channel → typing uses the shared resolver path.
export const mockGetChannelType = vi.fn<(db: unknown, channelId: string) => Promise<string | null>>().mockResolvedValue("text")
export const mockListThreadParticipantUserIds = vi.fn<(db: unknown, channelId: string) => Promise<string[]>>().mockResolvedValue([])
export const mockIsThreadParticipant = vi.fn<(db: unknown, channelId: string, userId: string) => Promise<boolean>>().mockResolvedValue(false)
async function resolveChannelContentRecipientUserIdsMock(db: unknown, channelId: string): Promise<string[]> {
  const type = await mockGetChannelType(db, channelId)
  if (type === "dm") return mockListChannelMemberUserIds(db, channelId)
  return mockResolveScopeMemberUserIds(db, { scope: "channel", scopeId: channelId })
}
type ChannelRecipientResolution =
  | string[]
  | { channelType: string; serverId: string | null; recipientUserIds: string[] }

export const mockResolveChannelRecipientUserIds = vi.fn<
  (db: unknown, channelId: string) => Promise<ChannelRecipientResolution>
>(resolveChannelContentRecipientUserIdsMock)
export const mockWithD1Retry = vi.fn(
  async (fn: () => Promise<any>, _opts?: any): Promise<any> => fn(),
)
export const mockCreateOrGetDM = vi.fn<(db: unknown, data: { userId1: string; userId2: string }) => Promise<{ id: string }>>()
  .mockResolvedValue({ id: "dm_alert_1" })
export const mockCreateMessage = vi.fn<(db: unknown, data: any) => Promise<{ id: string; seq: number; content: string; createdAt: string } | null>>()
  .mockImplementation(async (_db, data: any) => ({
    id: "msg_alert_1",
    seq: 1,
    content: data.content ?? "",
    createdAt: "2026-09-09T06:00:00.000Z",
  }))
export const mockGetMessageByAuthorAndNonce = vi.fn<(db: unknown, authorId: string, nonce: string) => Promise<{ id: string; seq: number } | null>>()
  .mockResolvedValue(null)
export const mockGetResourceProfiles = vi.fn<(db: unknown, userIds: readonly string[]) => Promise<Array<{ id: string; name: string; discriminator: string; avatar: string | null; avatarVersion: number }>>>()
  .mockResolvedValue([])
export const mockGetDMPeer = vi.fn()
export const mockListDmPeerUserIds = vi.fn<(db: unknown, userId: string) => Promise<string[]>>().mockResolvedValue([])
export const mockListGroupDmPeerUserIds = vi.fn<(db: unknown, userId: string) => Promise<string[]>>().mockResolvedValue([])
export const mockIsBlocked = vi.fn()
export const mockAreFriends = vi.fn()
export const mockListMembers = vi.fn()
export const mockListBotsForMachine = vi.fn<(db: unknown, machineId: string) => Promise<Array<{ id: string; name: string; discriminator: string; description: string }>>>().mockResolvedValue([])
export const mockListActiveBotIdsForOwner = vi.fn<(db: unknown, ownerId: string) => Promise<string[]>>().mockResolvedValue([])
export const mockIsBotOnline = vi.fn<(db: unknown, botUserId: string) => Promise<boolean>>().mockResolvedValue(false)
export const mockGetBotPresenceStates = vi.fn<(db: unknown, userIds: string[]) => Promise<{ botUserIds: Set<string>; onlineBotUserIds: Set<string>; botStatuses: Array<{ userId: string; statusEmoji: string | null; statusText: string | null }> }>>().mockResolvedValue({ botUserIds: new Set(), onlineBotUserIds: new Set(), botStatuses: [] })
export const mockListServerBotPresenceAndStatuses = vi.fn<
  (
    db: unknown,
    serverId: string,
    viewerId?: string,
  ) => Promise<{
    botUserIds: string[]
    visibleBotUserIds?: string[]
    onlineBotUserIds: string[]
    botStatuses: Array<{ userId: string; statusEmoji: string | null; statusText: string | null }>
  }>
>().mockResolvedValue({ botUserIds: [], onlineBotUserIds: [], botStatuses: [] })
export const mockClearBotActivityPresetsOnDisconnect = vi.fn<(db: unknown, machineId: string) => Promise<Array<{ botUserId: string; statusEmoji: null; statusText: null }>>>().mockResolvedValue([])
export const mockGetBotBinding = vi.fn<
  (db: unknown, botId: string) => Promise<{ machineId: string; runtime: string; isActive?: boolean } | null>
>().mockResolvedValue(null)
export const mockGetBotBindingWithOwner = vi.fn<(db: unknown, botId: string) => Promise<{ machineId: string; runtime: string; ownerUserId: string; name: string; discriminator: string; isActive?: boolean } | null>>().mockResolvedValue(null)
export const mockInsertBotActivityEventAndPrune = vi.fn<(db: unknown, data: any, extraStatements?: unknown[]) => Promise<{ id: string; createdAt: string } | null>>().mockResolvedValue(null)
export const mockInsertBotAuditSessionReset = vi.fn<(db: unknown, data: unknown) => Promise<{ id: string; createdAt: string } | null>>().mockResolvedValue(null)
export const mockInsertBotAuditNap = vi.fn<(db: unknown, data: unknown) => Promise<{ id: string; createdAt: string } | null>>().mockResolvedValue(null)
export const mockInsertBotAuditModelChanged = vi.fn<(db: unknown, data: unknown) => Promise<{ id: string; createdAt: string } | null>>().mockResolvedValue(null)
export const mockInsertBotAuditProviderChanged = vi.fn<(db: unknown, data: unknown) => Promise<{ id: string; createdAt: string } | null>>().mockResolvedValue(null)
export const mockTouchBotRefreshContext = vi.fn<(db: unknown, botId: string, now: string) => Promise<void>>().mockResolvedValue(undefined)
export const mockTouchBotRefreshContextForAuditEventStatement = vi.fn().mockReturnValue({ __stmt: "touch-awake" })
export const mockRecordBotModelObservation = vi.fn<
  (...a: unknown[]) => Promise<"written" | "unchanged" | "rejected">
>().mockResolvedValue("rejected")
export const mockUpdateProfile = vi
  .fn<(db: unknown, userId: string, data: { statusEmoji?: string | null; statusText?: string | null }) => Promise<unknown>>()
  .mockResolvedValue({})
export const mockGetProfile = vi
  .fn<(db: unknown, userId: string) => Promise<{ statusEmoji: string | null; statusText: string | null } | null>>()
  .mockResolvedValue(null)
export const mockGetNotifyBotMemoryUpdates = vi
  .fn<(db: unknown, userId: string) => Promise<boolean>>()
  .mockResolvedValue(true)
export const mockReconcileBotActivityFromRunningAgents = vi
  .fn<(db: unknown, machineId: string, runningAgentIds: string[]) => Promise<Array<{ botUserId: string; statusEmoji: string; statusText: string }> & { nonRunningBotIds?: string[] }>>()
  .mockResolvedValue([])
const mockD1Prepare = vi.fn((sql: string) => ({
  bind: (...values: unknown[]) => ({ sql, values }),
}))
export const mockD1WithSession = vi.fn().mockReturnValue({})
export const mockD1Batch = vi.fn(async (statements: unknown[]) =>
  statements.map(() => ({ success: true, meta: { changes: 1 } })))
export const mockHasOwnerBotTasks = vi.fn<(db: unknown, ownerUserId: string, botIds: readonly string[], doneSinceIso: string) => Promise<boolean>>().mockResolvedValue(false)
export const mockGetUserInternal = vi.fn<(db: unknown, id: string) => Promise<{ isBot: boolean; ownerUserId: string | null } | null>>().mockResolvedValue(null)
// mockToSummary now returns row.status verbatim — status is the source of
// truth on the column, not a derivation from lastSeenAt.
const mockToSummary = vi.fn((row: any) => ({
  id: row.id,
  hostname: row.hostname ?? "",
  displayName: row.displayName ?? row.hostname ?? "",
  platform: row.platform ?? "",
  arch: row.arch ?? "",
  osRelease: row.osRelease ?? "",
  daemonVersion: row.daemonVersion ?? "",
  lastSeenAt: row.lastSeenAt ?? null,
  status: (row.status as "online" | "offline") ?? "offline",
  availableRuntimes: row.availableRuntimes ?? [],
  createdAt: row.createdAt ?? "",
  updatedAt: row.updatedAt ?? "",
}))

vi.mock("@alook/shared/messaging-kernel", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/messaging-kernel")>(
    "@alook/shared/messaging-kernel",
  )
  return {
    ...actual,
    resolveAndAuthorize: async (
      db: unknown,
      input: { kind: string; channelId?: string; accountId: string; includeCommunicationChecks?: boolean },
    ) => {
      if (input.kind !== "channel_id" || !input.channelId) {
        return { ok: false, status: 404, code: "not_found", error: "not found" }
      }
      const [membership, canWrite] = await Promise.all([
        mockGetChannelForMember(db, input.channelId, input.accountId),
        mockCanUserWriteChannel(db, input.channelId, input.accountId),
      ])
      if (!membership) return { ok: false, status: 403, code: "forbidden", error: "forbidden" }
      let dmOtherUserId: string | null = null
      let dmAreFriends = true
      if (membership.type === "dm") {
        const peer = await mockGetDMPeer(db, input.channelId, input.accountId)
        if (!peer) return { ok: false, status: 404, code: "not_found", error: "dm not found" }
        dmOtherUserId = peer.otherUserId
        if (await mockIsBlocked(db, input.accountId, peer.otherUserId)) {
          return { ok: false, status: 403, code: "blocked", error: "blocked" }
        }
        if (input.includeCommunicationChecks) {
          dmAreFriends = Boolean(await mockAreFriends(db, input.accountId, peer.otherUserId))
        }
      }
      return {
        ok: true,
        resolved: {
          channel: {
            id: input.channelId,
            serverId: membership.serverId ?? null,
            categoryId: null,
            parentChannelId: membership.parentChannelId ?? null,
            parentMessageId: null,
            creatorId: null,
            name: membership.name ?? null,
            type: membership.type ?? "text",
            topic: null,
            position: 0,
            createdAt: "",
            isPrivate: false,
            archived: false,
            lastSeq: 0,
            lastVisibleSeq: 0,
            lastMessageAt: null,
            messageCount: 0,
            postingPolicy: "everyone",
            botDefaultPermission: "write",
            defaultNotificationLevel: null,
            parentDefaultNotificationLevel: null,
            serverDefaultLevel: null,
          },
          caps: actual.getChannelCaps(membership.type ?? "text", false),
          canRead: true,
          canWrite: Boolean(canWrite),
          canManage: false,
          isBot: false,
          isHiddenBot: false,
          isUnattendedPrivateBot: false,
          dmOtherUserId,
          dmBlocked: false,
          dmAreFriends,
        },
      }
    },
  }
})

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  deliveryTransportMocks.encodePreparedCommunityBrowserEventBatch.mockImplementation(
    (input: Parameters<typeof actual.encodeCommunityBrowserEventBatchForContract>[0]) =>
      actual.encodeCommunityBrowserEventBatchForContract(input),
  )
  const noopLogger = {
    debug: loggerMocks.mockLogDebug,
    info: loggerMocks.mockLogInfo,
    warn: loggerMocks.mockLogWarn,
    error: loggerMocks.mockLogError,
    child: () => noopLogger,
  }
  return {
    ...actual,
    encodeCommunityBrowserEventBatchForContract: (
      input: Parameters<typeof actual.encodeCommunityBrowserEventBatchForContract>[0],
    ) => deliveryTransportMocks.encodePreparedCommunityBrowserEventBatch(input),
    createLogger: () => noopLogger,
    COMMUNITY_MACHINE_HEARTBEAT_MS: 60_000,
    COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS: 120_000,
    pickBotActivityPreset: (state: string) => {
      if (state === "running") return { emoji: "⚡", text: "Working on it" }
      if (state === "starting") return { emoji: "🌀", text: "Waking up" }
      if (state === "stopping") return { emoji: "🌙", text: "Wrapping up" }
      return { emoji: "💤", text: "Idle" }
    },
  }
})
vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    createDb: (d1: unknown) => mockCreateDb(d1),
    withD1Retry: <T>(fn: () => Promise<T>, opts?: unknown): Promise<T> =>
      mockWithD1Retry(fn, opts) as Promise<T>,
    readOrStale: async <T>(
      fn: () => Promise<T>,
      fallback: T,
      _opts?: unknown,
    ): Promise<{ value: T; stale: boolean }> => {
      try { return { value: await fn(), stale: false } }
      catch { return { value: fallback, stale: true } }
    },
    queries: {
      productPlan: { ...actual.queries.productPlan, assertMachineCapacity: (...a: any[]) => mockAssertMachineCapacity(...a) },
      session: {
        getValidSession: (db: unknown, token: string) => mockGetValidSession(db, token),
        getValidSessionWithIdentity: async (db: unknown, token: string) => {
          const identity = await mockGetValidSessionWithIdentity(db, token)
          return identity ? { sessionId: "test-session", expiresAt: "2099-01-01T00:00:00.000Z", ...identity } : null
        },
        getValidSessionByIdForUser: (...args: unknown[]) => mockGetValidSessionByIdForUser(...args),
      },
      automation: {
        getActiveSdkAccessCode: (...args: unknown[]) => mockGetActiveSdkAccessCode(...args),
      },
      communityMachine: {
        hashCredential: (bearer: string) => mockHashCredential(bearer),
        findCredentialByHash: (...a: any[]) => mockFindCredentialByHash(...a),
        getMachineByIdForUser: (...a: any[]) => mockGetMachineByIdForUser(...a),
        getActiveDoNamesForMachine: (...a: [unknown, string]) => mockGetActiveDoNamesForMachine(...a),
        toSummary: (row: any) => mockToSummary(row),
        isBotOnline: (...a: [unknown, string]) => mockIsBotOnline(...a),
        getBotPresenceStates: (...a: [unknown, string[]]) => mockGetBotPresenceStates(...a),
        listServerBotPresenceAndStatuses: (...a: [unknown, string, string?]) =>
          mockListServerBotPresenceAndStatuses(...a),
        listOwnedBotIds: (...a: [unknown, string]) => mockListActiveBotIdsForOwner(...a),
        clearBotActivityPresetsOnDisconnect: (...a: [unknown, string]) => mockClearBotActivityPresetsOnDisconnect(...a),
        reconcileBotActivityFromRunningAgents: (...a: any[]) =>
          mockReconcileBotActivityFromRunningAgents(...(a as [unknown, string, string[]])),
      },
      communityMachineSession: {
        transitionMachineSessionEpoch: async (db: unknown, command: any) => {
          if (command.type === "ready") {
            const result = await mockUpsertMachineByMachineId(
              db,
              command.epoch.userId,
              command.epoch.machineId,
              command.metadata,
              command.epoch.credentialHash,
            )
            return result ? { type: "transitioned", ...result } : { type: "stale_epoch" }
          }
          if (command.type === "renew") {
            const result = await mockTouchMachineHeartbeat(
              db,
              command.epoch.userId,
              command.epoch.machineId,
              command.epoch.credentialHash,
            )
            return result ? { type: "transitioned", ...result } : { type: "stale_epoch" }
          }
          const machine = await mockMarkMachineOffline(db, command.epoch)
          return machine
            ? {
                type: "transitioned",
                machine,
                priorLastSeenAt: machine.lastSeenAt ?? null,
                priorAvailableRuntimes: machine.availableRuntimes ?? [],
                priorDaemonVersion: machine.daemonVersion ?? "",
                priorStatus: "online",
              }
            : { type: "stale_epoch" }
        },
      },
      communityDiagnosticReport: {
        timeoutPendingDiagnosticReportsForMachine: (...a: any[]) => mockTimeoutPendingDiagnosticReportsForMachine(...a),
        getNextPendingDiagnosticDeadlineForMachine: (...a: any[]) => mockGetNextPendingDiagnosticDeadlineForMachine(...a),
      },
      communityUserProfile: {
        updateProfile: (...a: any[]) =>
          mockUpdateProfile(...(a as [unknown, string, { statusEmoji?: string | null; statusText?: string | null }])),
        getProfile: (...a: any[]) => mockGetProfile(...(a as [unknown, string])),
        getNotifyBotMemoryUpdates: (...a: any[]) =>
          mockGetNotifyBotMemoryUpdates(...(a as [unknown, string])),
        getResourceProfiles: (...a: [unknown, readonly string[], unknown?]) =>
          mockGetResourceProfiles(...(a.slice(0, 2) as [unknown, readonly string[]])),
        resolveHiddenBotChannelKeys: (...a: [unknown, readonly { botId: string; channelId: string }[]]) =>
          mockResolveHiddenBotChannelKeys(...a),
      },
      communityMember: {
        getCoMemberUserIds: (...a: [unknown, string]) => mockGetCoMemberUserIds(...a),
        listServerIdsForUser: (...a: [unknown, string]) => mockListServerIdsForUser(...a),
        listVisibleServerIdsForBot: (...a: [unknown, string]) => mockListVisibleServerIdsForBot(...a),
        listVisibleServerIdsForBots: async (db: unknown, botIds: readonly string[]) => {
          const out = new Map<string, string[]>()
          for (const botId of [...new Set(botIds.filter(Boolean))]) {
            const servers = await mockListVisibleServerIdsForBot(db, botId)
            if (servers.length > 0) out.set(botId, servers)
          }
          return out
        },
        listServerIdsForUsers: async (db: unknown, userIds: readonly string[]) => {
          const out = new Map<string, string[]>()
          for (const uid of userIds) out.set(uid, await mockListServerIdsForUser(db, uid))
          return out
        },
        getMember: (...a: [unknown, string, string]) => mockGetMember(...a),
        listMembers: (...a: any[]) => mockListMembers(...a),
      },
      communityFriendship: {
        getFriendUserIds: (...a: [unknown, string]) => mockGetFriendUserIds(...a),
        getFriendUserIdsForUsers: async (db: unknown, userIds: readonly string[]) => {
          const out = new Map<string, string[]>()
          for (const uid of [...new Set(userIds.filter(Boolean))]) {
            const friends = await mockGetFriendUserIds(db, uid)
            if (friends.length > 0) out.set(uid, friends)
          }
          return out
        },
        listDirectPresencePeersForUsers: async (db: unknown, userIds: readonly string[]) => {
          const out = new Map<string, {
            friendIds: string[]
            dmPeerIds: string[]
            groupDmPeerIds: string[]
            allPeerIds: string[]
          }>()
          for (const uid of [...new Set(userIds.filter(Boolean))]) {
            const [friendIds, dmPeerIds, groupDmPeerIds] = await Promise.all([
              mockGetFriendUserIds(db, uid),
              mockListDmPeerUserIds(db, uid),
              mockListGroupDmPeerUserIds(db, uid),
            ])
            const allPeerIds = [...new Set([...friendIds, ...dmPeerIds, ...groupDmPeerIds])]
              .filter((id) => id && id !== uid)
            out.set(uid, { friendIds, dmPeerIds, groupDmPeerIds, allPeerIds })
          }
          return out
        },
        isBlocked: (...a: any[]) => mockIsBlocked(...a),
        areFriends: (...a: any[]) => mockAreFriends(...a),
        checkFriendshipRelationsBatch: async (db: unknown, actorId: string, targetIds: readonly string[]) => {
          const blockedTargetIds = new Set<string>()
          const acceptedTargetIds = new Set<string>()
          for (const targetId of targetIds) {
            if (await mockIsBlocked(db, actorId, targetId)) blockedTargetIds.add(targetId)
            else if (await mockAreFriends(db, actorId, targetId)) acceptedTargetIds.add(targetId)
          }
          return { usersById: new Map(), blockedTargetIds, acceptedTargetIds }
        },
      },
      communityChannel: {
        listReadableChannelsForUser: (...a: unknown[]) => mockListReadableChannelsForUser(...a),
        getReadableMessageChannelId: (...a: unknown[]) => mockGetReadableMessageChannelId(...a),
        getChannelForMember: (...a: any[]) => mockGetChannelForMember(...a),
        canUserWriteChannel: (...a: [unknown, string, string]) => mockCanUserWriteChannel(...a),
        getChannelType: (db: unknown, channelId: string) => mockGetChannelType(db, channelId),
        listChannelMemberUserIds: (db: unknown, channelId: string) => mockListChannelMemberUserIds(db, channelId),
      },
      communityMembersResolver: {
        resolveScopeMemberUserIds: (db: unknown, opts: { scope: string; scopeId: string }) =>
          mockResolveScopeMemberUserIds(db, opts),
        resolveChannelContentRecipientUserIds: (...a: [unknown, string]) =>
          mockResolveChannelRecipientUserIds(...a),
      },
      communityThread: {
        listThreadParticipantUserIds: (db: unknown, channelId: string) =>
          mockListThreadParticipantUserIds(db, channelId),
        isThreadParticipant: (...a: [unknown, string, string]) => mockIsThreadParticipant(...a),
      },
      communityDm: {
        createOrGetDM: (...a: [unknown, { userId1: string; userId2: string }]) => mockCreateOrGetDM(...a),
        getDMPeer: (...a: any[]) => mockGetDMPeer(...a),
        listDmPeerUserIds: (...a: [unknown, string]) => mockListDmPeerUserIds(...a),
        listGroupDmPeerUserIds: (...a: [unknown, string]) => mockListGroupDmPeerUserIds(...a),
      },
      communityMessage: {
        createMessage: (...a: [unknown, any]) => mockCreateMessage(...a),
        getMessageByAuthorAndNonce: (...a: [unknown, string, string]) => mockGetMessageByAuthorAndNonce(...a),
      },
      communityBot: {
        listBotsForMachine: (...a: [unknown, string]) => mockListBotsForMachine(...a),
        getBotBinding: async (...a: [unknown, string]) => {
          const binding = await mockGetBotBinding(...a)
          return binding ? { isActive: true, ...binding } : null
        },
        getBotBindingWithOwner: async (...a: [unknown, string]) => {
          const binding = await mockGetBotBindingWithOwner(...a)
          return binding ? { isActive: true, ...binding } : null
        },
        touchBotRefreshContext: (...a: [unknown, string, string]) => mockTouchBotRefreshContext(...a),
        touchBotRefreshContextForAuditEventStatement: (...a: [unknown, string, string, string]) =>
          mockTouchBotRefreshContextForAuditEventStatement(...a),
        recordBotModelObservation: (...a: unknown[]) => mockRecordBotModelObservation(...a),
      },
      communityBotAuditLog: {
        insertBotActivityEventAndPrune: (...a: [unknown, any, unknown[]?]) =>
          mockInsertBotActivityEventAndPrune(...a),
        insertBotAuditSessionReset: (db: unknown, data: unknown) => mockInsertBotAuditSessionReset(db, data),
        insertBotAuditNap: (db: unknown, data: unknown) => mockInsertBotAuditNap(db, data),
        insertBotAuditModelChanged: (db: unknown, data: unknown) => mockInsertBotAuditModelChanged(db, data),
        insertBotAuditProviderChanged: (db: unknown, data: unknown) =>
          mockInsertBotAuditProviderChanged(db, data),
      },
      communityBotTask: {
        hasOwnerBotTasks: (...a: [unknown, string, readonly string[], string]) => mockHasOwnerBotTasks(...a),
      },
      user: {
        getUserInternal: (...a: [unknown, string]) => mockGetUserInternal(...a),
      },
    },
  }
})

// Import after mocks
const { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } = await import("@alook/shared")
const { INTERNAL_USER_TARGET_HEADER } = await import("../internal-user-broadcast")
export const { WebSocketDurableObject } = await import("../ws-durable")

export const mockStubFetch = vi.fn().mockResolvedValue(new (globalThis.Response as any)(JSON.stringify({ sent: 1 })))

const rateLimitWindows = new Map<string, { count: number; windowStart: number }>()
async function defaultRateLimitCheck(doName: string, req: Request): Promise<Response> {
  const { windowMs, max } = (await req.clone().json()) as { windowMs: number; max: number }
  const now = Date.now()
  const existing = rateLimitWindows.get(doName)
  if (!existing || now - existing.windowStart >= windowMs) {
    rateLimitWindows.set(doName, { count: 1, windowStart: now })
    return new (globalThis.Response as any)(JSON.stringify({ allowed: true }))
  }
  if (existing.count >= max) {
    const retryAfterSec = Math.max(1, Math.ceil((existing.windowStart + windowMs - now) / 1000))
    return new (globalThis.Response as any)(JSON.stringify({ allowed: false, retryAfterSec }))
  }
  existing.count += 1
  return new (globalThis.Response as any)(JSON.stringify({ allowed: true }))
}
export const mockRateLimitFetch = vi.fn(defaultRateLimitCheck)

export function createDO() {
  const { ctx, acceptWebSocket, getWebSockets, storage, store } = createMockCtx()
  const stubGet = vi.fn().mockReturnValue({ fetch: mockStubFetch })
  const env: Env = {
    DB: {
      prepare: (sql: string) => mockD1Prepare(sql),
      batch: (statements: unknown[]) => mockD1Batch(statements),
      withSession: (constraint: string) => mockD1WithSession(constraint),
    } as unknown as D1Database,
    WS_DO: {
      idFromName: vi.fn().mockReturnValue("mock-do-id"),
      get: stubGet,
    } as unknown as DurableObjectNamespace,
    OWNER_SCHEDULE_DO: {
      idFromName: vi.fn().mockReturnValue("mock-schedule-do-id"),
      get: stubGet,
    } as unknown as DurableObjectNamespace,
    RATE_LIMIT_DO: {
      idFromName: vi.fn((name: string) => name as unknown as DurableObjectId),
      get: vi.fn((id: DurableObjectId) => ({
        fetch: (req: Request) => mockRateLimitFetch(String(id), req),
      })),
    } as unknown as DurableObjectNamespace,
  }
  const durable = new WebSocketDurableObject(ctx, env)
  return { durable, ctx, acceptWebSocket, getWebSockets, env, stubGet, storage, store }
}

export const flushAsyncWork = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}
export function resetHarness() {
    vi.clearAllMocks()
    rateLimitWindows.clear()
    mockRateLimitFetch.mockReset().mockImplementation(defaultRateLimitCheck)
    mockGetValidSessionByIdForUser.mockReset().mockResolvedValue({ expiresAt: "2099-01-01T00:00:00.000Z" })
    mockGetActiveSdkAccessCode.mockReset().mockResolvedValue(null)
    mockD1WithSession.mockReturnValue({})
    mockAssertMachineCapacity.mockReset().mockResolvedValue(undefined)
    mockGetMachineByIdForUser.mockResolvedValue({ id: "cm_1", status: "online", availableRuntimes: [] })
    mockListReadableChannelsForUser.mockReset().mockImplementation(async (_db, _userId, ids: string[]) => ids.map((id) => ({ id, serverId: null, parentChannelId: null })))
    mockGetReadableMessageChannelId.mockResolvedValue("ch-1")
    // `clearAllMocks` doesn't undo a `mockResolvedValue` set by a prior test —
    // re-pin these two to their empty default so presence-audience tests
    // don't leak state into unrelated auth-flow tests.
    mockGetCoMemberUserIds.mockResolvedValue([])
    mockListServerIdsForUser.mockResolvedValue([])
    mockListVisibleServerIdsForBot.mockImplementation((db, userId) => mockListServerIdsForUser(db, userId))
    mockResolveHiddenBotChannelKeys.mockResolvedValue(new Map())
    mockGetMember.mockResolvedValue({ id: "mem_1" })
    mockGetFriendUserIds.mockResolvedValue([])
    mockListBotsForMachine.mockResolvedValue([])
    mockListActiveBotIdsForOwner.mockResolvedValue([])
    mockIsBotOnline.mockResolvedValue(false)
    mockGetBotPresenceStates.mockResolvedValue({ botUserIds: new Set(), onlineBotUserIds: new Set(), botStatuses: [] })
    mockListServerBotPresenceAndStatuses.mockResolvedValue({ botUserIds: [], onlineBotUserIds: [], botStatuses: [] })
    mockClearBotActivityPresetsOnDisconnect.mockResolvedValue([])
    mockHasOwnerBotTasks.mockReset().mockResolvedValue(false)
    mockGetUserInternal.mockResolvedValue(null)
    mockGetMessageByAuthorAndNonce.mockReset().mockResolvedValue(null)
    // Non-thread default so typing uses the shared resolver path; the
    // thread-typing test overrides this.
    mockGetChannelType.mockResolvedValue("text")
    mockListThreadParticipantUserIds.mockResolvedValue([])
    mockIsThreadParticipant.mockReset().mockResolvedValue(false)
    mockListChannelMemberUserIds.mockResolvedValue([])
    mockCanUserWriteChannel.mockResolvedValue(true)
    mockGetDMPeer.mockResolvedValue(null)
    mockCreateOrGetDM.mockReset().mockResolvedValue({ id: "dm_alert_1" })
    mockCreateMessage.mockReset().mockImplementation(async (_db, data: any) => ({
      id: "msg_alert_1",
      seq: 1,
      content: data.content ?? "",
      createdAt: "2026-09-09T06:00:00.000Z",
    }))
    mockGetResourceProfiles.mockReset().mockResolvedValue([])
    mockGetNotifyBotMemoryUpdates.mockReset().mockResolvedValue(true)
    mockListDmPeerUserIds.mockResolvedValue([])
    mockListGroupDmPeerUserIds.mockResolvedValue([])
    mockIsBlocked.mockResolvedValue(false)
    mockAreFriends.mockResolvedValue(true)
    mockResolveScopeMemberUserIds.mockResolvedValue([])
    mockResolveChannelRecipientUserIds.mockImplementation(resolveChannelContentRecipientUserIdsMock)
    mockWithD1Retry.mockImplementation(async <T>(fn: () => Promise<T>, _opts?: unknown): Promise<T> => fn())
    mockGetBotBinding.mockResolvedValue(null)
    mockGetBotBindingWithOwner.mockResolvedValue(null)
    mockGetActiveDoNamesForMachine.mockResolvedValue([])
    mockUpdateProfile.mockResolvedValue({})
    mockGetProfile.mockResolvedValue(null)
    mockReconcileBotActivityFromRunningAgents.mockResolvedValue([])
    mockD1Prepare.mockImplementation((sql: string) => ({
      bind: (...values: unknown[]) => ({ sql, values }),
    }))
    mockD1Batch.mockImplementation(async (statements: unknown[]) =>
      statements.map(() => ({ success: true, meta: { changes: 1 } })))
    mockTimeoutPendingDiagnosticReportsForMachine.mockResolvedValue([])
    mockGetNextPendingDiagnosticDeadlineForMachine.mockResolvedValue(null)
    // Daemon-auth binds the token to a machine row for daemonId+workspace;
    // default to a present row so auth-flow success tests pass. Tests that
    // exercise a missing machine override this.

}

export function createAuthUserSocket(
  userId = "user-42",
  overrides: Record<string, unknown> = {},
  readyState = WebSocket.OPEN,
) {
  const ws = createMockWebSocket(readyState)
  ws.serializeAttachment({
    communityContract: BUSINESS_SCHEMA_VERSION,
    type: "user",
    userId,
    authenticated: true,
    sessionId: "test-session",
    sessionValidUntil: Date.now() + 60_000,
    ...overrides,
  })
  return ws
}

export function createMachineDO(
  overrides: Partial<{ userId: string; machineId: string; credentialHash: string }> = {},
  opts: { handle?: boolean } = {},
) {
  const result = createDO()
  const identity = {
    userId: "u_1",
    machineId: "cm_1",
    credentialHash: "0".repeat(64),
    ...overrides,
  }
  result.store.set("community-machine-identity", identity)
  if (opts.handle) {
    result.store.set("community-machine-handle", { userId: identity.userId, machineId: identity.machineId })
  }
  return result
}

export function createMachineSocket(overrides: Record<string, unknown> = {}) {
  const ws = createMockWebSocket()
  ws.serializeAttachment({
    type: "community-machine",
    machineId: "cm_1",
    userId: "u_1",
    authenticated: true,
    ...overrides,
  })
  return ws
}

export function createConnectedMachineDO(
  identityOverrides: Partial<{ userId: string; machineId: string; credentialHash: string }> = {},
  socketOverrides: Record<string, unknown> = {},
  opts: { handle?: boolean } = {},
) {
  const result = createMachineDO(identityOverrides, opts)
  const ws = createMachineSocket({
    userId: identityOverrides.userId ?? "u_1",
    machineId: identityOverrides.machineId ?? "cm_1",
    ...socketOverrides,
  })
  result.getWebSockets.mockReturnValue([ws])
  return { ...result, ws }
}

export function sendWsJson(
  durable: InstanceType<typeof WebSocketDurableObject>,
  ws: MockWebSocket,
  frame: unknown,
  options?: WsFrameBuilderOptions,
) {
  if (!options?.allowInvalid) {
    assertValidWsTestFrame(frame, "sendWsJson")
  }
  return durable.webSocketMessage(ws as unknown as WebSocket, JSON.stringify(frame))
}

export function postCommunityBroadcast(
  durable: InstanceType<typeof WebSocketDurableObject>,
  targetUserId: string,
  payload: Record<string, unknown> | string,
) {
  const body = typeof payload === "string"
    ? payload
    : JSON.stringify("schemaVersion" in payload ? payload : { ...payload, schemaVersion: BUSINESS_SCHEMA_VERSION })
  return durable.fetch(new Request("http://internal/community-broadcast", {
    method: "POST",
    headers: {
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      [INTERNAL_USER_TARGET_HEADER]: encodeURIComponent(targetUserId),
    },
    body,
  }))
}

export async function readStubFetchCalls<T = Record<string, unknown>>(urlSuffix?: string) {
  const requests = mockStubFetch.mock.calls
    .map(([req]) => req as Request)
    .filter((req) => !urlSuffix || req.url.endsWith(urlSuffix))
  return Promise.all(
    requests.map(async (request) => {
      const rawBody = await request.clone().text()
      let body: T
      try {
        body = JSON.parse(rawBody) as T
      } catch {
        body = null as T
      }
      return {
        url: request.url,
        method: request.method,
        targetUserId: request.headers.get(INTERNAL_USER_TARGET_HEADER),
        rawBody,
        body,
      }
    }),
  )
}

export async function readStubFetchBodies<T = Record<string, unknown>>(urlSuffix?: string): Promise<T[]> {
  return (await readStubFetchCalls<T>(urlSuffix)).map((call) => call.body)
}

export function readSentFrames<T = Record<string, unknown>>(ws: MockWebSocket): T[] {
  return ws.send.mock.calls.map(([raw]) => JSON.parse(String(raw)) as T)
}

export function makeMachineTransition(
  overrides: {
    machine?: Record<string, unknown>
    priorLastSeenAt?: string | null
    priorAvailableRuntimes?: unknown[]
    priorDaemonVersion?: string
    priorStatus?: "online" | "offline"
  } = {},
) {
  const { machine, ...rest } = overrides
  return {
    machine: {
      id: "cm_1",
      hostname: "host",
      availableRuntimes: [],
      status: "online",
      lastSeenAt: "2026-08-08T00:00:00.000Z",
      ...machine,
    },
    priorLastSeenAt: "2026-08-07T00:00:00.000Z",
    priorAvailableRuntimes: [],
    priorDaemonVersion: "0.1.0",
    priorStatus: "online" as const,
    ...rest,
  }
}

export function makeReadyFrame(
  overrides: Record<string, unknown> = {},
  options?: WsFrameBuilderOptions,
) {
  const frame = {
    type: "ready",
    runtimeReport: [],
    capabilities: ["control-heartbeat-v1"],
    runningAgents: [],
    ...overrides,
  }
  if (!options?.allowInvalid) {
    assertValidReadyTestFrame(frame, "makeReadyFrame")
  }
  return frame
}

export function cleanupHarness() {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
}
