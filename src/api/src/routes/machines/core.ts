import { isSelfHostedEnv, projectMachineBackends, projectModelOptions, WS_EVENTS, type CommunityWsEvent } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import { fanOutRemoteLocalClonesTeardown } from "../../services/bot-push"
import { getDb, getPrimaryDb } from "../../services/db"
import { discoverModels } from "../../services/discover-models"
import { parseDevWsPort } from "../../services/ws-do-client"
import {
  broadcastToUserSafe,
  fanOutToServerMembers,
} from "../../services/fanout"
import { forceCloseCommunityMachinesByDoNames } from "../../services/machine-disconnect"
import {
  readCommunityMachineList,
  readCommunityMachineObservations,
  readCommunityMachines,
  readPlatformMachines,
} from "../../services/machines-read"
import {
  buildBotAvatarKey,
  isOwnedBotAvatarObjectKey,
  scheduleCommunityMediaCleanup,
} from "../../services/media-cleanup"
import { checkRateLimit } from "../../services/rate-limit"
import type { ApiEnv, AppEnv } from "../../types"
import { makeFanoutDeps, rateLimitExceededResponse, runBoundedTasks, tryGetExecutionCtx } from "../route-helpers"

export function buildMachinePairPayload(
  token: { tokenId: string; expiresAt: string },
  env: Pick<ApiEnv, "ALOOK_SELF_HOSTED" | "DEV_WS_DO_URL">,
) {
  const wsPort = parseDevWsPort(env.DEV_WS_DO_URL)
  return {
    tokenId: token.tokenId,
    expiresAt: token.expiresAt,
    ...(wsPort ? { wsPort } : {}),
    ...(isSelfHostedEnv(env) ? { selfHosted: true } : {}),
  }
}

export const machineCoreRoutes = new Hono<AppEnv>()
  .get("/", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const actor = c.get("actor")!
    const db = getDb(c.env.DB)
    if (actor.kind === "bot" || actor.kind === "work_thread_machine") {
      return c.json(await readPlatformMachines(db, actor.ownerUserId, actor.machineId), 200)
    }
    try {
      const view = c.req.query("view")
      const payload =
        view === "list"
          ? await readCommunityMachineList(db, actor.userId)
          : view === "observations"
            ? await readCommunityMachineObservations(db, actor.userId)
            : await readCommunityMachines(db, actor.userId)
      return c.json(payload, 200)
    } catch (error) {
      if (error instanceof queries.productPlan.ProductEntitlementUnavailableError) {
        return c.json({ error: "MACHINE_LIMIT_UNAVAILABLE" }, 503)
      }
      throw error
    }
  })
  .post("/pair", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "community:machinePair", human.userId)
    if (!rate.allowed) {
      return rateLimitExceededResponse(rate.retryAfterSec, "Too many pairing requests")
    }
    const db = getPrimaryDb(c.env.DB)
    const startedAt = Date.now()
    try {
      const token = await queries.communityMachine.createPairingToken(db, human.userId)
      recordAnalyticsEvent(c.env, {
        kind: "operation",
        name: "machine.enroll",
        actorId: human.userId,
        surface: "pair",
        outcome: "ok",
        durationMs: Date.now() - startedAt,
      })
      return c.json(buildMachinePairPayload(token, c.env), 200)
    } catch (error) {
      if (error instanceof queries.productPlan.MachineLimitReachedError) {
        recordAnalyticsEvent(c.env, { kind: "operation", name: "machine.enroll", actorId: human.userId, surface: "paywall", target: error.capacity.plan.id, outcome: "error", errorCode: "machine_limit_reached", durationMs: Date.now() - startedAt })
        return c.json(
          { error: "MACHINE_LIMIT_REACHED", machineCapacity: error.capacity },
          409,
        )
      }
      if (error instanceof queries.productPlan.ProductEntitlementUnavailableError) {
        return c.json({ error: "MACHINE_LIMIT_UNAVAILABLE" }, 503)
      }
      throw error
    }
  })
  .get("/:id", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const actor = c.get("actor")!
    const id = c.req.param("id")
    const ownerId = actor.kind === "human" ? actor.userId : actor.ownerUserId
    const machine = await queries.communityBot.getMachineForOwner(getPrimaryDb(c.env.DB), id, ownerId)
    if (!machine) {
      return c.json({ error: "machine not found", code: "MACHINE_NOT_FOUND", machineId: id }, 404)
    }
    if (machine.status !== "online") {
      return c.json(
        { error: "Target machine is offline", code: "MACHINE_OFFLINE", machineId: machine.id },
        409,
      )
    }
    return c.json(
      {
        machineId: machine.id,
        status: machine.status,
        backends: projectMachineBackends(machine.availableRuntimes),
        ...(machine.e2eePubKey ? { e2eePubKey: machine.e2eePubKey } : {}),
        ...(machine.hostFingerprint ? { hostFingerprint: machine.hostFingerprint } : {}),
      },
      200,
    )
  })
  .delete("/:id", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const id = c.req.param("id")
    if (!id) return c.json({ error: "machine id is required" }, 400)
    const db = getPrimaryDb(c.env.DB)

    const machine = await queries.communityMachine.getMachineByIdForUser(db, human.userId, id)
    if (!machine) return c.json({ error: "machine not found" }, 404)

    const bots = await queries.communityBot.listBotsBoundToMachine(db, id, human.userId)
    let cascade = false
    try {
      const body = (await c.req.raw.clone().json().catch(() => null)) as {
        cascade?: boolean
      } | null
      if (body?.cascade === true) cascade = true
    } catch {
      // No JSON body keeps cascade false.
    }
    if (bots.length > 0 && !cascade) {
      return c.json({ error: "MACHINE_HAS_BOTS", bots }, 409)
    }

    const executionContext = bots.length > 0 ? tryGetExecutionCtx(c) : undefined
    if (bots.length > 0 && !executionContext) {
      return c.json({ error: "internal error" }, 500)
    }

    const fanoutDeps = makeFanoutDeps(c, db)
    const cascadeFanoutDeps = { db, env: c.env }
    const fanoutTasks: Array<() => Promise<void>> = []
    const avatarKeys: string[] = []
    const deletedBotIds: string[] = []
    let cascadeCompleted = false
    try {
      for (const bot of bots) {
        const before = await queries.communityBot.getBotOwnedBy(db, bot.id, human.userId)
        if (!before) continue
        const [priorMemberships, priorFollows] = await Promise.all([
          queries.communityBot.listBotServerMemberships(db, bot.id, human.userId),
          queries.communityBot.listBotChannelFollowTargets(db, bot.id, human.userId),
        ])
        const deleted = await queries.communityBot.softDeleteBot(db, bot.id, human.userId)
        if (!deleted) continue
        deletedBotIds.push(bot.id)
        fanoutTasks.push(() =>
          fanOutRemoteLocalClonesTeardown(c.env, db, human.userId, bot.id, id, {
            includeHostMachine: false,
          }),
        )
        if (before.avatarObjectKey && isOwnedBotAvatarObjectKey(before.avatarObjectKey, bot.id)) {
          avatarKeys.push(before.avatarObjectKey)
        }
        avatarKeys.push(buildBotAvatarKey(bot.id))
        fanoutTasks.push(() =>
          broadcastToUserSafe({ env: c.env }, human.userId, {
            type: WS_EVENTS.BOT_RUNTIME_UPDATE,
            bots: [],
            removedBotIds: [bot.id],
          }),
        )
        for (const serverId of priorMemberships) {
          fanoutTasks.push(() =>
            fanOutToServerMembers(cascadeFanoutDeps, serverId, {
              type: WS_EVENTS.MEMBER_LEAVE,
              serverId,
              userId: bot.id,
            }),
          )
        }
        const followUpdatedAt = new Date().toISOString()
        for (const follow of priorFollows) {
          fanoutTasks.push(() =>
            broadcastToUserSafe({ env: c.env }, human.userId, {
              type: WS_EVENTS.BOT_FOLLOW_UPDATE,
              channelId: follow.channelId,
              serverId: follow.serverId,
              botId: bot.id,
              state: "unfollowed",
              updatedAt: followUpdatedAt,
            }),
          )
        }
      }
      cascadeCompleted = true
    } finally {
      if (executionContext && avatarKeys.length > 0) {
        scheduleCommunityMediaCleanup(c.env.COMMUNITY_MEDIA, executionContext, {
          db,
          keys: avatarKeys,
          warning: {
            event: "community_bot_avatar_cleanup_failed",
            fields: { machineId: id, phase: "machine_cascade" },
          },
        })
      }
      if (!cascadeCompleted && executionContext && fanoutTasks.length > 0) {
        executionContext.waitUntil(runBoundedTasks(fanoutTasks, 2))
      }
    }

    const { doNames } = await queries.communityMachine.revokeCredentialsForMachine(
      db,
      human.userId,
      id,
    )
    await queries.communityMachine.revokeRunnerKeysForMachine(db, id)
    await forceCloseCommunityMachinesByDoNames(c.env, doNames, {
      reason: "machine_deleted",
      ...(deletedBotIds.length > 0 ? { deletedBotIds } : {}),
    })
    await queries.communityMachine.deleteMachineForUser(db, human.userId, id)

    const event: CommunityWsEvent = { type: WS_EVENTS.MACHINE_REMOVED, machineId: id }
    if (executionContext && fanoutTasks.length > 0) {
      fanoutTasks.push(() => broadcastToUserSafe({ env: c.env }, human.userId, event))
      executionContext.waitUntil(runBoundedTasks(fanoutTasks, 2))
    } else {
      void broadcastToUserSafe(fanoutDeps, human.userId, event)
    }

    return c.body(null, 204)
  })
  .get("/:id/models", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const actor = c.get("actor")!
    const id = c.req.param("id")
    const ownerId = actor.kind === "human" ? actor.userId : actor.ownerUserId
    const machine = await queries.communityBot.getMachineForOwner(getDb(c.env.DB), id, ownerId)
    if (!machine) {
      return c.json({ error: "machine not found", code: "MACHINE_NOT_FOUND", machineId: id }, 404)
    }
    if (machine.status !== "online") {
      return c.json(
        { error: "Target machine is offline", code: "MACHINE_OFFLINE", machineId: machine.id },
        409,
      )
    }
    const backend = c.req.query("backend") ?? null
    const runtime = machine.availableRuntimes.find((entry) => entry.id === backend)
    if (!runtime) {
      return c.json(
        {
          error: "backend not found",
          code: "BACKEND_NOT_FOUND",
          machineId: machine.id,
          backendId: backend,
        },
        404,
      )
    }
    return c.json(projectModelOptions(machine.id, runtime, c.req.query("model") ?? null), 200)
  })
  .post(
    "/:id/discover-models",
    requireCommunityActor({ allowWorkThreadMachine: true }),
    async (c) => {
      const actor = c.get("actor")!
      const targetMachineId = c.req.param("id")
      if (actor.kind === "work_thread_machine" && actor.machineId !== targetMachineId) {
        return c.json({ error: "forbidden: machine mismatch", code: "MACHINE_MISMATCH" }, 403)
      }
      const ownerId = actor.kind === "human" ? actor.userId : actor.ownerUserId
      const rate = await checkRateLimit(c.env, "community:discoverModels", ownerId)
      if (!rate.allowed) {
        return rateLimitExceededResponse(rate.retryAfterSec, "Too many model discovery requests")
      }
      return discoverModels(c.req.raw, {
        env: c.env,
        machineId: targetMachineId,
        kind: actor.kind === "human" ? "human" : "bot",
        userId: actor.kind === "human" ? actor.userId : actor.ownerUserId,
      })
    },
  )
