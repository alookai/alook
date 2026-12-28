import { normalizeAnalyticsPlatform } from "@alook/shared/analytics"
import {
  CommunityDaemonActivateRequestSchema,
  CommunityDaemonEnrollAgentRequestSchema,
  createLogger,
  mapWithConcurrency,
  WS_EVENTS,
  type CommunityDaemonActivateResponse,
  type CommunityDaemonEnrollAgentResponse,
  type CommunityMachineCreated,
} from "@alook/shared"
import { isTransientD1Error, queries, withD1Retry, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { flattenError } from "zod"
import { requireDaemonAuth, requirePairingToken } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import { fanOutBotsPresenceUpdate } from "../../services/bot-fanout"
import { broadcastToUser } from "../../services/broadcast"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastDeliveriesSafe, broadcastToUserSafe, fanOutStatusUpdate } from "../../services/fanout"
import { forceCloseCommunityMachinesByDoNames } from "../../services/machine-disconnect"
import { offlineMachineOwnedBotRuntime } from "../../services/presence"
import type { ApiEnv, AppEnv } from "../../types"
import { parseJsonBody, tryGetExecutionCtx } from "../route-helpers"

const activateLog = createLogger({ service: "api-community-daemon-activate" })
const ROTATION_CLEANUP_AWAIT_MS = 2_000
const REVOKED_FANOUT_CONCURRENCY = 4

async function awaitBounded(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function cleanupRevokedMachineAfterRotation(
  env: ApiEnv,
  db: Database,
  userId: string,
  machineId: string,
  revokedDoNames: readonly string[],
): Promise<void> {
  await forceCloseCommunityMachinesByDoNames(env, revokedDoNames)
  const isStillRotatedOffline = async () => {
    const current = await queries.communityMachine.getMachineByIdForUser(db, userId, machineId)
    return Boolean(current && current.status === "offline" && current.lastSeenAt === null)
  }
  if (!(await isStillRotatedOffline())) return
  const [clearedBots, bots] = await Promise.all([
    queries.communityMachine.clearBotActivityPresetsOnDisconnect(db, machineId),
    queries.communityBot.listBotsForMachine(db, machineId),
  ])
  if (!(await isStillRotatedOffline())) return
  const fanoutDeps = { env, db }
  await Promise.all([
    offlineMachineOwnedBotRuntime(env, userId, machineId),
    broadcastToUserSafe({ env }, userId, {
      type: WS_EVENTS.MACHINE_STATUS,
      machineId,
      status: "offline",
      lastSeenAt: new Date().toISOString(),
    }),
    clearedBots.length > 0
      ? mapWithConcurrency(clearedBots, REVOKED_FANOUT_CONCURRENCY, ({ botUserId }) =>
          fanOutStatusUpdate(fanoutDeps, botUserId, null, null, userId))
      : Promise.resolve(),
    fanOutBotsPresenceUpdate(fanoutDeps, bots.map((bot) => bot.id), false, userId, {
      shouldBroadcast: isStillRotatedOffline,
    }),
  ])
}

export const daemonLifecycleRoutes = new Hono<AppEnv>()
  .post("/activate", requirePairingToken(), async (c) => {
    const tokenId = c.get("pairingToken")!.rawTokenId

    let raw: unknown
    try {
      raw = await c.req.json()
    } catch {
      return c.json({ error: "invalid JSON body", sessionOutcome: "not_committed" }, 400)
    }
    const parsed = CommunityDaemonActivateRequestSchema.safeParse(raw)
    if (!parsed.success) {
      return c.json(
        {
          error: "invalid payload",
          details: flattenError(parsed.error),
          sessionOutcome: "not_committed",
        },
        400,
      )
    }

    const db = getPrimaryDb(c.env.DB)
    const executionCtx = tryGetExecutionCtx(c)
    const startedAt = Date.now()
    const platform = normalizeAnalyticsPlatform(parsed.data.platform)

    try {
      const { runtimeReport, expectedMachineId, ...rest } = parsed.data
      const result = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
        type: "rotate",
        tokenId,
        metadata: {
          ...rest,
          availableRuntimes: runtimeReport,
        },
        expectedMachineId,
      })

      const cleanup = Promise.resolve()
        .then(() =>
          result.revokedDoNames.length > 0
            ? cleanupRevokedMachineAfterRotation(
                c.env,
                db,
                result.userId,
                result.machineId,
                result.revokedDoNames,
              )
            : undefined,
        )
        .catch((err) => {
          activateLog.warn("post-commit machine cleanup failed", {
            err: err instanceof Error ? err.message : String(err),
          })
        })
      const publish = (async () => {
        const machine = await queries.communityMachine.getMachineByIdForUser(
          db,
          result.userId,
          result.machineId,
        )
        if (machine) {
          const summary = queries.communityMachine.toSummary(machine)
          const event: CommunityMachineCreated = {
            type: WS_EVENTS.MACHINE_CREATED,
            machine: summary,
            tokenId,
          }
          await broadcastToUser({ env: c.env }, result.userId, event)
        }
      })().catch((err) => {
        activateLog.warn("post-commit machine event failed", {
          err: err instanceof Error ? err.message : String(err),
        })
      })
      for (const work of [cleanup, publish]) {
        try {
          executionCtx?.waitUntil(work)
        } catch (err) {
          activateLog.warn("failed to register post-commit activation work", {
            err: err instanceof Error ? err.message : String(err),
          })
        }
      }
      if (result.revokedDoNames.length > 0) {
        await awaitBounded(cleanup, ROTATION_CLEANUP_AWAIT_MS)
      }

      const body: CommunityDaemonActivateResponse = {
        credential: result.credential,
        machineId: result.machineId,
        ownerUserId: result.userId,
        expiresAt: null,
        sessionOutcome: "committed",
      }
      recordAnalyticsEvent(c.env, { kind: "operation", name: "runtime.connect", actorId: result.userId, clientType: "daemon", platform, surface: "daemon_activate", outcome: "ok", durationMs: Date.now() - startedAt })
      return c.json(body, 200)
    } catch (err) {
      const errorCode = err instanceof queries.productPlan.MachineLimitReachedError ? "machine_limit_reached"
        : err instanceof queries.productPlan.ProductEntitlementUnavailableError ? "machine_limit_unavailable"
        : err instanceof queries.communityMachineSession.MachineSessionRotationError ? err.kind
        : "activate_failed"
      recordAnalyticsEvent(c.env, { kind: "operation", name: "runtime.connect", clientType: "daemon", platform, surface: "daemon_activate", outcome: "error", errorCode, durationMs: Date.now() - startedAt })
      if (err instanceof queries.productPlan.MachineLimitReachedError) {
        return c.json(
          {
            error: "MACHINE_LIMIT_REACHED",
            machineCapacity: err.capacity,
            sessionOutcome: "not_committed",
          },
          409,
        )
      }
      if (err instanceof queries.productPlan.ProductEntitlementUnavailableError) {
        return c.json(
          { error: "MACHINE_LIMIT_UNAVAILABLE", sessionOutcome: "not_committed" },
          503,
        )
      }
      if (err instanceof queries.communityMachineSession.MachineSessionRotationError) {
        const errorBody = { error: err.message, sessionOutcome: err.sessionOutcome }
        switch (err.kind) {
          case "unknown":
            return c.json(errorBody, 404)
          case "expired":
            return c.json(errorBody, 410)
          case "revoked":
          case "already_active":
          case "expected_machine_required":
          case "machine_mismatch":
            return c.json(errorBody, 409)
        }
      }
      if (isTransientD1Error(err)) {
        throw err
      }
      activateLog.error("activate failed", {
        err: err instanceof Error ? err : String(err),
      })
      return c.json({ error: "activate failed" }, 500)
    }
  })
  .get("/identity", requireDaemonAuth(), (c) => {
    const daemon = c.get("daemonAuth")!
    return c.json({ machineId: daemon.machineId, ownerUserId: daemon.userId }, 200)
  })
  .get("/bots", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const includeInactive = c.req.query("includeInactive") === "true"
    const serverTimeMs = Date.now()
    const db = includeInactive ? getPrimaryDb(c.env.DB) : getDb(c.env.DB)
    const [bots, allowedRemoteBotIds, ownerMachines, earliestScheduleRunMs] = await Promise.all([
      queries.communityBot.listBotsForMachine(db, daemon.machineId, { includeInactive }),
      typeof queries.communityBot.listAllowedRemoteBotIdsForMachine === "function"
        ? queries.communityBot.listAllowedRemoteBotIdsForMachine(
            getPrimaryDb(c.env.DB),
            daemon.userId,
            daemon.machineId,
          )
        : Promise.resolve(undefined),
      typeof queries.communityMachine?.listMachinesForUser === "function"
        ? queries.communityMachine.listMachinesForUser(getPrimaryDb(c.env.DB), daemon.userId)
        : Promise.resolve(undefined),
      typeof queries.communitySchedule?.getEarliestNextRunMs === "function"
        ? queries.communitySchedule.getEarliestNextRunMs(db, daemon.userId)
        : Promise.resolve(undefined),
    ])
    const allowedPeerMachineIds = Array.isArray(ownerMachines)
      ? ownerMachines.filter((m) => m.id !== daemon.machineId).map((m) => m.id)
      : undefined
    return c.json(
      {
        bots,
        serverTimeMs,
        ...(Array.isArray(allowedRemoteBotIds) ? { allowedRemoteBotIds } : {}),
        ...(Array.isArray(allowedPeerMachineIds) ? { allowedPeerMachineIds } : {}),
        ...(earliestScheduleRunMs !== undefined
          ? { hasActiveSchedules: earliestScheduleRunMs !== null }
          : {}),
      },
      200,
    )
  })
  .post("/enroll-agent", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const [raw, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
    if (jsonErr) return jsonErr
    const parsed = CommunityDaemonEnrollAgentRequestSchema.safeParse(raw)
    if (!parsed.success) {
      return c.json({ error: "invalid payload", details: flattenError(parsed.error) }, 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const isRealDb = typeof (db as { select?: unknown })?.select === "function"
    if (isRealDb) {
      const target = await withD1Retry(
        () => queries.communityBatchReads.getEnrollableBotForMachine(db, parsed.data.agentId),
        { route: "community/daemon/enroll-agent:target" },
      )
      if (
        !target
        || target.isBot !== true
        || target.ownerUserId !== daemon.userId
        || target.deletedAt !== null
      ) {
        return c.json({ error: "bot not found" }, 404)
      }
      if (
        !target.binding
        || !target.binding.isActive
        || target.binding.machineId !== daemon.machineId
      ) {
        return c.json({ error: "bot not on this machine" }, 404)
      }
    } else {
      const target = await withD1Retry(
        () => queries.user.getUserInternal(db, parsed.data.agentId),
        { route: "community/daemon/enroll-agent:target" },
      )
      if (
        !target
        || target.isBot !== true
        || target.ownerUserId !== daemon.userId
        || target.deletedAt !== null
      ) {
        return c.json({ error: "bot not found" }, 404)
      }
      const binding = await withD1Retry(
        () => queries.communityBot.getBotBinding(db, parsed.data.agentId),
        { route: "community/daemon/enroll-agent:binding" },
      )
      if (!binding || !binding.isActive || binding.machineId !== daemon.machineId) {
        return c.json({ error: "bot not on this machine" }, 404)
      }
    }

    const { runnerKey } = await queries.communityMachine.mintAgentRunnerKey(db, {
      userId: daemon.userId,
      machineId: daemon.machineId,
      agentId: parsed.data.agentId,
    })
    const body: CommunityDaemonEnrollAgentResponse = { runnerKey, expiresAt: null }
    return c.json(body, 200)
  })
  .get("/follow", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const rawBotId = c.req.query("botId")
    const botId = rawBotId?.trim() || undefined
    if (rawBotId !== undefined && !botId) {
      return c.json({ error: "invalid botId" }, 400)
    }
    const db = getPrimaryDb(c.env.DB)
    const follows = await withD1Retry(
      () => queries.communityBotFollow.listBotChannelFollowsForMachine(db, daemon.machineId, { botId }),
      { route: "community/daemon/follow" },
    )
    return c.json({ follows }, 200)
  })
  .delete("/follow", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const [rawBody, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
    if (jsonErr) return jsonErr
    const body =
      rawBody !== null && typeof rawBody === "object"
        ? (rawBody as { botId?: unknown; channelIds?: unknown })
        : {}
    const botId = typeof body.botId === "string" ? body.botId.trim() : ""
    if (!botId) {
      return c.json({ error: "botId is required" }, 400)
    }
    if (
      !Array.isArray(body.channelIds)
      || body.channelIds.some((id) => typeof id !== "string" || !id.trim())
    ) {
      return c.json({ error: "channelIds must be a non-empty array of channel ids" }, 400)
    }
    const channelIds = [...new Set(body.channelIds.map((id) => (id as string).trim()))]
    if (channelIds.length === 0 || channelIds.length > 100) {
      return c.json({ error: "channelIds must contain 1 to 100 ids" }, 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const cleared = await withD1Retry(
      () =>
        queries.communityBotFollow.clearBotChannelFollowsForMachine(db, {
          machineId: daemon.machineId,
          botId,
          channelIds,
          ownerUserId: daemon.userId,
        }),
      { route: "community/daemon/follow:delete" },
    )
    if (!cleared.authorized) {
      return c.json({ error: "bot not bound to this machine" }, 403)
    }
    const updatedAt = new Date().toISOString()
    const fanoutDeps = { db, env: c.env }
    const retainedIds = new Set(cleared.retainedProjectedChannelIds ?? [])
    const unfollowedTargets = new Map<string, string | null>()
    for (const channelId of cleared.clearedChannelIds) {
      if (!retainedIds.has(channelId)) {
        unfollowedTargets.set(channelId, cleared.serverIdByChannelId.get(channelId) ?? null)
      }
    }
    for (const thread of cleared.unfollowedProjectedThreads ?? []) {
      if (!unfollowedTargets.has(thread.channelId)) {
        unfollowedTargets.set(thread.channelId, thread.serverId ?? null)
      }
    }
    const deliveries = [...unfollowedTargets.entries()].map(([channelId, serverId]) => ({
      userId: daemon.userId,
      event: {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId,
        serverId,
        botId,
        state: "unfollowed" as const,
        updatedAt,
      },
    }))
    if (deliveries.length > 0) {
      const work = broadcastDeliveriesSafe(fanoutDeps, deliveries)
      tryGetExecutionCtx(c)?.waitUntil(work)
    }
    return c.json({ ok: true, cleared: cleared.clearedChannelIds }, 200)
  })
