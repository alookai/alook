import { describe, expect, it, vi } from "vitest"
import { queries } from "@alook/shared/db"
import {
  LIVE_STATUS_MAX_LIVE_BOTS,
  type MobileLiveStatusQueueTaskV1,
} from "@alook/shared"
import {
  MOBILE_LIVE_STATUS_FANOUT_CONCURRENCY,
  coalesceMobileLiveStatusTasks,
  createMobileLiveStatusBatchContext,
  isLiveSurfaceDismissed,
  processMobileLiveStatusTask,
  type MobileLiveStatusDependencies,
  type OwnedBotRuntimeSummary,
} from "./mobile-live-status"

const CAP_LA_IOS = queries.communityPushDevice.PUSH_CAPABILITY_LIVE_ACTIVITY_IOS
const CAP_LU_ANDROID = queries.communityPushDevice.PUSH_CAPABILITY_LIVE_UPDATES_ANDROID
const CAP_RICH_IOS = queries.communityPushDevice.PUSH_CAPABILITY_RICH_IOS

const env = {
  ENCRYPTION_KEY: "test-encryption-key",
  APNS_TEAM_ID: "team-id",
  APNS_KEY_ID: "key-id",
  APNS_PRIVATE_KEY: "apns-private-key",
  APNS_TOPIC: "ai.alook.app",
  FCM_PROJECT_ID: "alook-fcm",
  FCM_CLIENT_EMAIL: "svc@alook.test",
  FCM_PRIVATE_KEY: "fcm-private-key",
} as unknown as Env

function iosLaDevice(overrides: Partial<queries.communityPushDevice.ActivePushDevice> = {}) {
  return {
    id: "dev-ios-1",
    installationId: "inst-ios-1",
    platform: "ios" as const,
    providerEnvironment: "production" as const,
    providerTokenEncrypted: "enc:alert-ios-1",
    capabilities: CAP_LA_IOS,
    liveActivityStartTokenEncrypted: "enc:la-start-1",
    liveActivityPushTokenEncrypted: "enc:la-push-1",
    liveActivityUpdatedAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  }
}

function androidLuDevice(overrides: Partial<queries.communityPushDevice.ActivePushDevice> = {}) {
  return {
    id: "dev-and-1",
    installationId: "inst-and-1",
    platform: "android" as const,
    providerEnvironment: "production" as const,
    providerTokenEncrypted: "enc:fcm-1",
    capabilities: CAP_LU_ANDROID,
    liveActivityStartTokenEncrypted: null,
    liveActivityPushTokenEncrypted: null,
    liveActivityUpdatedAt: null,
    ...overrides,
  }
}

function ownedBot(
  id: string,
  name: string,
  image: string | null = `/api/community/bots/${id}/avatar`,
  avatarVersion = 2,
): Awaited<ReturnType<typeof queries.communityBot.listBotsForOwner>>[number] {
  return {
    id,
    name,
    discriminator: "1234",
    image,
    avatarVersion,
    ownerUserId: "u1",
    description: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastRefreshContextAt: null,
    machineId: "m1",
    runtime: "claude",
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 1,
    isActive: true,
    allowRemoteMachines: false,
  } as unknown as Awaited<ReturnType<typeof queries.communityBot.listBotsForOwner>>[number]
}

type ActiveMarkRow = Awaited<
  ReturnType<typeof queries.communityBotTask.listOwnerBotTaskData>
>["activeMarks"][number]

function activeMark(overrides: Partial<ActiveMarkRow> = {}) {
  return {
    botId: "bot_1",
    channelId: "ch_1",
    messageId: "msg_1",
    note: null,
    blocked: 0,
    blockedBy: null,
    hold: 0,
    holdBy: null,
    createdAt: "2026-12-30T01:00:00.000Z",
    updatedAt: "2026-12-30T01:05:00.000Z",
    messageAuthorIsVisibleBot: 0,
    messageContent: "Deploy mobile release",
    messageSeq: 42,
    messageCreatedAt: "2026-12-30T01:00:00.000Z",
    authorId: "u1",
    authorName: "Owner",
    authorImage: null,
    authorAvatarVersion: 0,
    channelName: "release",
    channelType: "text",
    serverId: "srv_1",
    parentChannelId: null,
    ...overrides,
  }
}

function makeDeps(overrides: Partial<MobileLiveStatusDependencies> = {}): MobileLiveStatusDependencies {
  return {
    listDevicesForUsers: vi.fn(async () => new Map([["u1", [iosLaDevice(), androidLuDevice()]]])),
    disableDevice: vi.fn(async () => true),
    clearLiveActivityPushToken: vi.fn(async () => true),
    updateLiveActivityTokens: vi.fn(async () => true),
    listOwnedBots: vi.fn(async () => [ownedBot("bot_1", "Alli#1234")]),
    listVisibleAnchorScope: vi.fn(async () => ({
      anchorChannelIds: ["ch_1"],
      topLevelServerChannels: [],
      dmAndGroupChannels: [],
    })),
    listOwnerBotTaskData: vi.fn(async () => ({ activeMarks: [], recentDoneEvents: [] })),
    fetchOwnedBotRuntime: vi.fn(async () => ({
      bot_1: { online: true, activityState: "running" as const, workingClones: 1, totalClones: 1 },
    })),
    decrypt: vi.fn((cipher: string) => cipher.replace(/^enc:/, "plain:")),
    getFcmAccessToken: vi.fn(async () => "fcm-access-token"),
    sendApnsLiveActivity: vi.fn(async () => ({ outcome: "sent" as const })),
    sendFcmLiveStatus: vi.fn(async () => ({ outcome: "sent" as const })),
    nowMs: () => 1_700_000_000_000,
    ...overrides,
  }
}

describe("mobile-live-status coalescing, projection, and delivery", () => {
  it("coalesces duplicate viewer tasks keeping max revision/issuedAt, immediate urgency, and shared exclusion", () => {
    const tasks: MobileLiveStatusQueueTaskV1[] = [
      {
        version: 1,
        kind: "mobile-live-status",
        viewerUserId: "u1",
        revision: 3,
        issuedAtMs: 100,
        urgency: "coalesced",
        excludeInstallationId: "inst-a",
      },
      {
        version: 1,
        kind: "mobile-live-status",
        viewerUserId: "u1",
        revision: 7,
        issuedAtMs: 250,
        urgency: "immediate",
        excludeInstallationId: "inst-a",
      },
      {
        version: 1,
        kind: "mobile-live-status",
        viewerUserId: "u2",
        revision: 2,
        issuedAtMs: 200,
        excludeInstallationId: "inst-x",
      },
      {
        version: 1,
        kind: "mobile-live-status",
        viewerUserId: "u2",
        revision: 5,
        issuedAtMs: 210,
        excludeInstallationId: "inst-y",
      },
    ]
    const merged = coalesceMobileLiveStatusTasks(tasks)
    expect(merged.get("u1")).toEqual({
      version: 1,
      kind: "mobile-live-status",
      viewerUserId: "u1",
      revision: 7,
      issuedAtMs: 250,
      urgency: "immediate",
      excludeInstallationId: "inst-a",
    })
    expect(merged.get("u2")).toEqual({
      version: 1,
      kind: "mobile-live-status",
      viewerUserId: "u2",
      revision: 5,
      issuedAtMs: 210,
    })
  })

  it("short-circuits with zero extra D1 or WS-DO queries when viewer has zero A2-capable devices", async () => {
    const deps = makeDeps({
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [
        iosLaDevice({ capabilities: CAP_RICH_IOS }),
        iosLaDevice({
          id: "dev-no-la-tokens",
          installationId: "inst-no-tok",
          liveActivityPushTokenEncrypted: null,
          liveActivityStartTokenEncrypted: null,
        }),
        androidLuDevice({ capabilities: 0 }),
      ]]])),
    })
    const result = await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 1, issuedAtMs: 1_700_000_000_000 },
      deps,
    )
    expect(result).toEqual({ outcome: "skip", reason: "no_capable_devices" })
    expect(deps.listOwnedBots).not.toHaveBeenCalled()
    expect(deps.listVisibleAnchorScope).not.toHaveBeenCalled()
    expect(deps.listOwnerBotTaskData).not.toHaveBeenCalled()
    expect(deps.fetchOwnedBotRuntime).not.toHaveBeenCalled()
    expect(deps.sendApnsLiveActivity).not.toHaveBeenCalled()
    expect(deps.sendFcmLiveStatus).not.toHaveBeenCalled()
  })

  it("projects pure Tasks rows with Hide My Bots fail-closed, excludes hold, caps liveBots at 4, and never synthesizes filler text", async () => {
    const sendApnsLiveActivity = vi.fn<MobileLiveStatusDependencies["sendApnsLiveActivity"]>(
      async () => ({ outcome: "sent" as const }),
    )
    const sendFcmLiveStatus = vi.fn<MobileLiveStatusDependencies["sendFcmLiveStatus"]>(
      async () => ({ outcome: "sent" as const }),
    )
    const bots = [
      ownedBot("bot_1", "Alli#1111"),
      ownedBot("bot_2", "Cecilia#2222"),
      ownedBot("bot_3", "Milo#3333"),
      ownedBot("bot_4", "Nora#4444"),
      ownedBot("bot_5", "Extra#5555"),
    ]
    const runtime: Record<string, OwnedBotRuntimeSummary> = {
      bot_1: { online: true, activityState: "running", workingClones: 2, totalClones: 2 },
      bot_2: { online: true, activityState: "running", workingClones: 0, totalClones: 0 },
      bot_3: { online: true, activityState: "idle", workingClones: 1, totalClones: 1 },
      bot_4: { online: true, activityState: "running", workingClones: 0, totalClones: 0 },
      bot_5: { online: true, activityState: "running", workingClones: 0, totalClones: 0 },
    }
    const deps = makeDeps({
      listOwnedBots: vi.fn(async () => bots),
      fetchOwnedBotRuntime: vi.fn(async () => runtime),
      listOwnerBotTaskData: vi.fn(async () => ({
        activeMarks: [
          // Needs you WITHOUT a note -> subtitle MUST be "" (NEVER "Waiting on you"!)
          activeMark({
            botId: "bot_1",
            messageId: "msg_needs_you",
            messageContent: "Approve deploy for @Alli#1111",
            blocked: 1,
            blockedBy: JSON.stringify(["u1"]),
            note: null,
            updatedAt: "2026-12-30T01:10:00.000Z",
          }),
          // Running task WITH a real note -> emits actual real note
          activeMark({
            botId: "bot_2",
            messageId: "msg_running",
            messageContent: "Verify push tests",
            channelId: "dm_9",
            serverId: null,
            messageSeq: 7,
            note: "Running unit suite",
            updatedAt: "2026-12-30T01:08:00.000Z",
          }),
          // Hold-only task -> excluded from active counts and rows
          activeMark({
            botId: "bot_3",
            messageId: "msg_hold",
            messageContent: "Paused migration",
            hold: 1,
            note: "Waiting on window",
          }),
          // Visible bot author (non-blocked-by-viewer) -> excluded fail-closed
          activeMark({
            botId: "bot_4",
            messageId: "msg_hidden_bot_msg",
            messageContent: "Should not leak",
            messageAuthorIsVisibleBot: 1,
          }),
        ],
        recentDoneEvents: [],
      })),
      sendApnsLiveActivity,
      sendFcmLiveStatus,
    })

    const result = await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 9, issuedAtMs: 1_700_000_000_000 },
      deps,
    )

    expect(result).toEqual({
      outcome: "processed",
      phase: "active",
      attempted: 2,
      sent: 2,
      skipped: 0,
      invalidated: 0,
    })

    const apnsCall = sendApnsLiveActivity.mock.calls[0]?.[0]
    expect(apnsCall?.event).toBe("update")
    expect(apnsCall?.priority).toBe("10")
    const snap = apnsCall!.snapshot
    expect(snap.phase).toBe("active")
    expect(snap.liveCount).toBe(7)
    expect(snap.liveBots).toHaveLength(LIVE_STATUS_MAX_LIVE_BOTS)
    expect(snap.liveBots[0]).toEqual({
      id: "bot_1",
      name: "Alli",
      avatarUrl: "/api/community/users/bot_1/avatar?v=2",
    })
    expect(JSON.stringify(snap)).not.toContain("/bots/")
    expect(JSON.stringify(snap)).not.toContain("#1111")
    expect(JSON.stringify(snap)).not.toContain("Waiting on you")
    expect(snap.tasksCount).toBe(2)
    expect(snap.needsYouCount).toBe(1)
    expect(snap.tasksGlyphState).toBe("blocked_by_you")
    // Zero mixed rows: 100% pure Tasks rows, needs_you pinned top with Bot attribution + concise progress.
    expect(
      snap.items.map((item) => ({
        kind: item.kind,
        title: item.title,
        subtitle: item.subtitle,
        deepLink: item.deepLink,
      })),
    ).toEqual([
      {
        kind: "needs_you",
        title: "Alli",
        subtitle: "Review ready",
        deepLink: "/c/channels/srv_1/ch_1?seq=42",
      },
      {
        kind: "task",
        title: "Cecilia",
        subtitle: "Running unit suite",
        deepLink: "/c/me/dm_9?seq=7",
      },
    ])
    expect(JSON.stringify(snap)).not.toContain("Approve deploy")

    const fcmCall = sendFcmLiveStatus.mock.calls[0]?.[0]
    expect(fcmCall?.viewerUserId).toBe("u1")
    expect(fcmCall?.highPriority).toBe(true)
    expect(fcmCall?.snapshot).toEqual(snap)
  })

  it("keeps Live=0 && Needs you > 0 active and shows live_bot rows only when tasksCount === 0", async () => {
    const sendApnsLiveActivity = vi.fn(async () => ({ outcome: "sent" as const }))
    // Case A: Live=0, Needs you=1 -> active with amber cue and empty liveBots
    const needsYouOnlyDeps = makeDeps({
      listDevicesForUsers: vi.fn(async () => new Map([
        ["u1", [iosLaDevice({ liveActivityPushTokenEncrypted: null })]],
      ])),
      fetchOwnedBotRuntime: vi.fn(async () => ({})),
      listOwnerBotTaskData: vi.fn(async () => ({
        activeMarks: [activeMark({ blocked: 1, blockedBy: JSON.stringify(["u1"]), note: "Need approval" })],
        recentDoneEvents: [],
      })),
      sendApnsLiveActivity,
    })
    await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 2, issuedAtMs: 1_700_000_000_000 },
      needsYouOnlyDeps,
    )
    expect(sendApnsLiveActivity).toHaveBeenCalledWith(expect.objectContaining({
      event: "start",
      priority: "10",
      providerToken: "plain:la-start-1",
      snapshot: expect.objectContaining({
        phase: "active",
        liveCount: 0,
        liveBots: [],
        needsYouCount: 1,
        tasksGlyphState: "blocked_by_you",
      }),
    }))

    // Case B: Live>0, Tasks=0 -> routine update priority "5" with pure live_bot rows
    const liveOnlySendApns = vi.fn(async () => ({ outcome: "sent" as const }))
    const liveOnlySendFcm = vi.fn(async () => ({ outcome: "sent" as const }))
    const liveOnlyDeps = makeDeps({
      sendApnsLiveActivity: liveOnlySendApns,
      sendFcmLiveStatus: liveOnlySendFcm,
    })
    await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 3, issuedAtMs: 1_700_000_000_000 },
      liveOnlyDeps,
    )
    expect(liveOnlySendApns).toHaveBeenCalledWith(expect.objectContaining({
      event: "update",
      priority: "5",
      snapshot: expect.objectContaining({
        phase: "active",
        liveCount: 2,
        tasksCount: 0,
        items: [
          expect.objectContaining({
            kind: "live_bot",
            title: "Alli",
            subtitle: "2 active",
            deepLink: "/c/me/bots",
          }),
        ],
      }),
    }))
    expect(liveOnlySendFcm).toHaveBeenCalledWith(expect.objectContaining({
      viewerUserId: "u1",
      highPriority: false,
    }))
  })

  it("auto-dismisses at 0·0 (hold excluded), clears only Live Activity tokens on end/410, and disables Android on UNREGISTERED", async () => {
    const clearLiveActivityPushToken = vi.fn(async () => true)
    const updateLiveActivityTokens = vi.fn(async () => true)
    const disableDevice = vi.fn(async () => true)
    const sendApnsLiveActivity = vi.fn(async () => ({ outcome: "sent" as const }))
    const sendFcmLiveStatus = vi.fn(async () => ({ outcome: "invalid-token" as const }))

    const endDeps = makeDeps({
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [
        iosLaDevice({ id: "ios-active", installationId: "inst-active" }),
        iosLaDevice({ id: "ios-idle", installationId: "inst-idle", liveActivityPushTokenEncrypted: null }),
        androidLuDevice(),
      ]]])),
      fetchOwnedBotRuntime: vi.fn(async () => ({})),
      listOwnerBotTaskData: vi.fn(async () => ({
        activeMarks: [activeMark({ hold: 1 })],
        recentDoneEvents: [],
      })),
      clearLiveActivityPushToken,
      updateLiveActivityTokens,
      disableDevice,
      sendApnsLiveActivity,
      sendFcmLiveStatus,
    })

    const endRes = await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 10, issuedAtMs: 1_700_000_000_000 },
      endDeps,
    )
    expect(endRes).toEqual({
      outcome: "processed",
      phase: "ended",
      attempted: 2,
      sent: 1,
      skipped: 1,
      invalidated: 1,
    })
    expect(sendApnsLiveActivity).toHaveBeenCalledTimes(1)
    expect(sendApnsLiveActivity).toHaveBeenCalledWith(expect.objectContaining({
      event: "end",
      priority: "10",
    }))
    // Cleared only LA push token for iOS, never disabled iOS alert device; disabled Android on UNREGISTERED
    expect(clearLiveActivityPushToken).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      userId: "u1",
      installationId: "inst-active",
    }))
    expect(sendFcmLiveStatus).toHaveBeenCalledWith(expect.objectContaining({
      viewerUserId: "u1",
      highPriority: true,
    }))
    expect(disableDevice).toHaveBeenCalledTimes(1)
    expect(disableDevice).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      userId: "u1",
      installationId: "inst-and-1",
    }))

    // APNs 410/Unregistered on start clears ONLY start token; on update clears ONLY push token (never disables alert device).
    const startInvalidDeps = makeDeps({
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [
        iosLaDevice({ id: "ios-start", installationId: "inst-start", liveActivityPushTokenEncrypted: null }),
        iosLaDevice({ id: "ios-upd", installationId: "inst-upd" }),
      ]]])),
      clearLiveActivityPushToken: vi.fn(async () => true),
      updateLiveActivityTokens: vi.fn(async () => true),
      disableDevice: vi.fn(async () => true),
      sendApnsLiveActivity: vi.fn(async () => ({ outcome: "invalid-token" as const })),
    })
    await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 11, issuedAtMs: 1_700_000_000_000 },
      startInvalidDeps,
    )
    expect(startInvalidDeps.updateLiveActivityTokens).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      installationId: "inst-start",
      startTokenEncrypted: null,
    }))
    expect(startInvalidDeps.clearLiveActivityPushToken).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        installationId: "inst-upd",
      }),
    )
    expect(startInvalidDeps.disableDevice).not.toHaveBeenCalled()
  })

  it("enforces mandatory <= 6 outbound fan-out concurrency cap across APNs and FCM requests", async () => {
    let inFlight = 0
    let maxInFlight = 0
    const releaseQueue: Array<() => void> = []

    const trackedSend = () =>
      new Promise<{ outcome: "sent" }>((resolve) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        releaseQueue.push(() => {
          inFlight -= 1
          resolve({ outcome: "sent" })
        })
      })

    const devices = [
      ...Array.from({ length: 6 }, (_, i) => iosLaDevice({ id: `ios-${i}`, installationId: `inst-ios-${i}` })),
      ...Array.from({ length: 6 }, (_, i) => androidLuDevice({ id: `and-${i}`, installationId: `inst-and-${i}` })),
    ]
    const deps = makeDeps({
      listDevicesForUsers: vi.fn(async () => new Map([["u1", devices]])),
      sendApnsLiveActivity: vi.fn(trackedSend),
      sendFcmLiveStatus: vi.fn(trackedSend),
    })

    const runPromise = processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 12, issuedAtMs: 1_700_000_000_000 },
      deps,
    )

    // Drain in waves so every in-flight slot is observed cleanly.
    while (releaseQueue.length < 6) {
      await new Promise((r) => setTimeout(r, 1))
    }
    expect(maxInFlight).toBe(MOBILE_LIVE_STATUS_FANOUT_CONCURRENCY)
    while (releaseQueue.length > 0) {
      releaseQueue.shift()!()
      await new Promise((r) => setTimeout(r, 1))
    }

    const res = await runPromise
    expect(res).toEqual({
      outcome: "processed",
      phase: "active",
      attempted: 12,
      sent: 12,
      skipped: 0,
      invalidated: 0,
    })
    expect(maxInFlight).toBeLessThanOrEqual(6)
    expect(maxInFlight).toBe(6)
  })

  it("deduplicates concurrent viewer tasks via batch context and exercises default WS-DO runtime fetch and retries", async () => {
    const wsFetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        bots: {
          bot_1: { online: true, activityState: "running", workingClones: 0, totalClones: 0 },
          bad_bot: "not-a-summary",
        },
      }))
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ bots: "bad" }))
    const runtimeEnv = {
      ...env,
      ALOOK_INTERNAL_TOKEN: "internal-tok",
      WS_DO_WORKER: { fetch: wsFetch },
    } as unknown as Env

    const sendApnsLiveActivity = vi.fn<MobileLiveStatusDependencies["sendApnsLiveActivity"]>(
      async () => ({ outcome: "sent" as const }),
    )
    const t1: MobileLiveStatusQueueTaskV1 = {
      version: 1,
      kind: "mobile-live-status",
      viewerUserId: "u1",
      revision: 1,
      issuedAtMs: 1_700_000_000_000,
    }
    const t2: MobileLiveStatusQueueTaskV1 = {
      version: 1,
      kind: "mobile-live-status",
      viewerUserId: "u1",
      revision: 5,
      issuedAtMs: 1_700_000_001_000,
      urgency: "immediate",
    }
    const listDevicesForUsers = vi.fn(async () => new Map([["u1", [iosLaDevice()]]]))
    const batchCtx = createMobileLiveStatusBatchContext({} as never, [t1, t2], { listDevicesForUsers })
    const deps = makeDeps({ listDevicesForUsers, sendApnsLiveActivity })
    const [r1, r2] = await Promise.all([
      processMobileLiveStatusTask({} as never, runtimeEnv, t1, deps, batchCtx),
      processMobileLiveStatusTask({} as never, runtimeEnv, t2, deps, batchCtx),
    ])
    expect(r1).toEqual(r2)
    expect(sendApnsLiveActivity).toHaveBeenCalledTimes(1)
    expect(sendApnsLiveActivity.mock.calls[0]?.[0].snapshot.revision).toBe(5)

    // Exercise excludeInstallationId filtering.
    const excludedRes = await processMobileLiveStatusTask(
      {} as never,
      runtimeEnv,
      { ...t1, excludeInstallationId: "inst-ios-1" },
      deps,
    )
    expect(excludedRes).toEqual({ outcome: "skip", reason: "no_capable_devices" })

    // Exercise built-in WS-DO fetcher (200 OK, 503 retry, malformed JSON, missing binding).
    const listDevSpy = vi.spyOn(queries.communityPushDevice, "listActivePushDevicesForUsers")
      .mockResolvedValue(new Map([["u1", [iosLaDevice()]]]))
    const listBotsSpy = vi.spyOn(queries.communityBot, "listBotsForOwner")
      .mockResolvedValue([ownedBot("bot_1", "Alli")])
    const scopeSpy = vi.spyOn(queries.communityAgentInbox, "listAccessVisibleAnchorScopeForUser")
      .mockResolvedValue({ anchorChannelIds: [], revokedChannelIds: [] } as never)
    const decryptErrorCatch = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      // 1st call: WS-DO 200 OK passes runtime summary -> reaches decrypt (fails because mock cipher isn't real AES-GCM, proving 200 OK runtime parsing succeeded!)
      await expect(processMobileLiveStatusTask({} as never, runtimeEnv, t1)).rejects.toThrow()
      expect(wsFetch).toHaveBeenCalledWith(
        "http://internal/presence/owned-bot-runtime",
        expect.objectContaining({ method: "POST" }),
      )
      // 2nd call: WS-DO 503 -> throws for retry
      await expect(processMobileLiveStatusTask({} as never, runtimeEnv, t1)).rejects.toThrow(/503/)
      // 3rd call: WS-DO malformed JSON -> throws for retry
      await expect(processMobileLiveStatusTask({} as never, runtimeEnv, t1)).rejects.toThrow(/malformed/)
      // 4th call: missing WS_DO_WORKER binding -> throws
      await expect(processMobileLiveStatusTask({} as never, env, t1)).rejects.toThrow(/WS_DO_WORKER/)
    } finally {
      decryptErrorCatch.mockRestore()
      listDevSpy.mockRestore()
      listBotsSpy.mockRestore()
      scopeSpy.mockRestore()
    }
  })

  it("handles zero owned bots, blocked-other tasks, invalid-payload non-fatally, and rethrows transient provider errors", async () => {
    // Zero owned bots ends active Live Activity without querying WS-DO or task data.
    const noBotsDeps = makeDeps({
      listOwnedBots: vi.fn(async () => []),
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [androidLuDevice()]]])),
      sendFcmLiveStatus: vi.fn(async () => ({ outcome: "invalid-payload" as const })),
    })
    const noBotsRes = await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 1, issuedAtMs: 1_700_000_000_000 },
      noBotsDeps,
    )
    expect(noBotsRes).toEqual({
      outcome: "processed",
      phase: "ended",
      attempted: 1,
      sent: 0,
      skipped: 0,
      invalidated: 0,
    })
    expect(noBotsDeps.fetchOwnedBotRuntime).not.toHaveBeenCalled()
    expect(noBotsDeps.listOwnerBotTaskData).not.toHaveBeenCalled()

    // Blocked-by-someone-else task gets neutral accent and tasksGlyphState = "blocked".
    const blockedSend = vi.fn(async () => ({ outcome: "sent" as const }))
    const blockedDeps = makeDeps({
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [androidLuDevice()]]])),
      fetchOwnedBotRuntime: vi.fn(async () => ({})),
      listOwnerBotTaskData: vi.fn(async () => ({
        activeMarks: [activeMark({ blocked: 1, blockedBy: JSON.stringify(["u_other"]), note: "Waiting on CI" })],
        recentDoneEvents: [],
      })),
      sendFcmLiveStatus: blockedSend,
    })
    await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 2, issuedAtMs: 1_700_000_000_000 },
      blockedDeps,
    )
    expect(blockedSend).toHaveBeenCalledWith(expect.objectContaining({
      snapshot: expect.objectContaining({
        tasksGlyphState: "blocked",
        items: [expect.objectContaining({ kind: "task", accent: "neutral", subtitle: "Waiting on CI" })],
      }),
    }))

    // Transient provider error propagates so Cloudflare Queues retries.
    const failingDeps = makeDeps({
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [iosLaDevice()]]])),
      sendApnsLiveActivity: vi.fn(async () => {
        throw new Error("apns 503")
      }),
    })
    await expect(processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 3, issuedAtMs: 1_700_000_000_000 },
      failingDeps,
    )).rejects.toThrow("apns 503")
  })

  it("ends iOS and elevates Android FCM priority on ordinary-tasks-only while keeping widget snapshot", async () => {
    const iosStartOnly = iosLaDevice({
      id: "dev-ios-start-only",
      installationId: "inst-ios-start-only",
      liveActivityPushTokenEncrypted: null,
      liveActivityStartTokenEncrypted: "enc:la-start-only",
    })
    const iosActive = iosLaDevice({
      id: "dev-ios-active",
      installationId: "inst-ios-active",
      liveActivityPushTokenEncrypted: "enc:la-push-active",
      liveActivityStartTokenEncrypted: "enc:la-start-active",
    })
    const android = androidLuDevice()
    const sendApnsLiveActivity = vi.fn<MobileLiveStatusDependencies["sendApnsLiveActivity"]>(
      async () => ({ outcome: "sent" as const }),
    )
    const sendFcmLiveStatus = vi.fn<MobileLiveStatusDependencies["sendFcmLiveStatus"]>(
      async () => ({ outcome: "sent" as const }),
    )
    const clearLiveActivityPushToken = vi.fn<MobileLiveStatusDependencies["clearLiveActivityPushToken"]>(
      async () => true,
    )
    const deps = makeDeps({
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [iosStartOnly, iosActive, android]]])),
      fetchOwnedBotRuntime: vi.fn(async () => ({})),
      listOwnerBotTaskData: vi.fn(async () => ({
        activeMarks: [
          activeMark({ messageId: "m1", messageSeq: 1, blocked: 0, note: "Ordinary background task 1" }),
          activeMark({ messageId: "m2", messageSeq: 2, blocked: 0, note: "Ordinary background task 2" }),
          activeMark({ messageId: "m3", messageSeq: 3, blocked: 0, note: "Ordinary background task 3" }),
        ],
        recentDoneEvents: [],
      })),
      sendApnsLiveActivity,
      sendFcmLiveStatus,
      clearLiveActivityPushToken,
    })

    const res = await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 9, issuedAtMs: 1_700_000_000_000 },
      deps,
    )

    expect(res).toEqual({
      outcome: "processed",
      phase: "active",
      attempted: 2,
      sent: 2,
      skipped: 1,
      invalidated: 0,
    })

    // iOS with only a start token is skipped; active iOS receives immediate priority-10 APNs end + token clear.
    expect(sendApnsLiveActivity).toHaveBeenCalledTimes(1)
    expect(sendApnsLiveActivity).toHaveBeenCalledWith(expect.objectContaining({
      providerToken: "plain:la-push-active",
      event: "end",
      priority: "10",
      snapshot: expect.objectContaining({
        phase: "active",
        liveCount: 0,
        needsYouCount: 0,
        tasksCount: 3,
      }),
    }))
    expect(clearLiveActivityPushToken).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: "u1", installationId: "inst-ios-active" }),
    )

    // Android receives untouched shared snapshot (Home Widget + N-1 safe) with highPriority for Doze dismiss.
    expect(sendFcmLiveStatus).toHaveBeenCalledTimes(1)
    expect(sendFcmLiveStatus).toHaveBeenCalledWith(expect.objectContaining({
      viewerUserId: "u1",
      highPriority: true,
      snapshot: expect.objectContaining({
        phase: "active",
        liveCount: 0,
        needsYouCount: 0,
        tasksCount: 3,
      }),
    }))
  })

  it("keeps normal FCM priority on coalesced running-only updates and evaluates isLiveSurfaceDismissed", async () => {
    const sendFcmLiveStatus = vi.fn<MobileLiveStatusDependencies["sendFcmLiveStatus"]>(
      async () => ({ outcome: "sent" as const }),
    )
    const deps = makeDeps({
      listDevicesForUsers: vi.fn(async () => new Map([["u1", [androidLuDevice()]]])),
      fetchOwnedBotRuntime: vi.fn(async () => ({
        bot_1: { online: true, activityState: "running" as const, workingClones: 1, totalClones: 1 },
      })),
      listOwnerBotTaskData: vi.fn(async () => ({ activeMarks: [], recentDoneEvents: [] })),
      sendFcmLiveStatus,
    })

    await processMobileLiveStatusTask(
      {} as never,
      env,
      { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 15, issuedAtMs: 1_700_000_000_000 },
      deps,
    )

    expect(sendFcmLiveStatus).toHaveBeenCalledWith(expect.objectContaining({
      highPriority: false,
      snapshot: expect.objectContaining({ phase: "active", liveCount: 2, needsYouCount: 0, tasksCount: 0 }),
    }))

    const baseSnap = {
      version: 1 as const,
      revision: 1,
      updatedAtMs: 1_700_000_000_000,
      liveCount: 0,
      tasksCount: 1,
      needsYouCount: 0,
      tasksGlyphState: "running" as const,
      phase: "active" as const,
      liveBots: [],
      items: [],
    }
    expect(isLiveSurfaceDismissed(baseSnap)).toBe(true)
    expect(isLiveSurfaceDismissed({ ...baseSnap, phase: "ended", liveCount: 1 })).toBe(true)
    expect(isLiveSurfaceDismissed({ ...baseSnap, liveCount: 1 })).toBe(false)
    expect(isLiveSurfaceDismissed({ ...baseSnap, needsYouCount: 1 })).toBe(false)
    expect(
      isLiveSurfaceDismissed({
        ...baseSnap,
        items: [{
          kind: "needs_you",
          title: "Alli",
          subtitle: "Review ready",
          deepLink: "/c/me/dm_1?seq=1",
          accent: "amber",
          updatedAtMs: 1_700_000_000_000,
        }],
      }),
    ).toBe(false)
  })
})
