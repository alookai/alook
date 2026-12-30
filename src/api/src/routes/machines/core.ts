import { isSelfHostedEnv, projectMachineBackends, projectModelOptions, WS_EVENTS, type CommunityWsEvent } from "@alook/shared"
import { queries } from "@alook/shared/db"
import {
  OwnerAuthEnvelopeSchema,
  verifyOwnerControlEnvelope,
  type OwnerAuthEnvelope,
  type OwnerRevocationList,
  type OwnerSecurityInventory,
} from "@alook/shared/owner-auth"
import { Hono } from "hono"
import { z } from "zod"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import {
  buildBotSoftDeleteFanoutTasks,
  snapshotBotSoftDeleteTargets,
} from "../../services/bot-fanout"
import { getDb, getPrimaryDb } from "../../services/db"
import { discoverModels } from "../../services/discover-models"
import { parseDevWsPort, wsDoFetch } from "../../services/ws-do-client"
import { broadcastToUserSafe } from "../../services/fanout"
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
  .get("/", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const db = getDb(c.env.DB)
    if (actor.kind === "bot") {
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
  .get("/:id", requireCommunityActor(), async (c) => {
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
    const DeleteMachineBodySchema = z.object({
      cascade: z.boolean().optional(),
      ownerAuth: OwnerAuthEnvelopeSchema.optional(),
      remoteTeardownOwnerAuthByBotId: z.record(z.string().min(1).max(128), OwnerAuthEnvelopeSchema).optional(),
    })
    let cascade = false
    let ownerAuth: OwnerAuthEnvelope | undefined
    let teardownAuthByBotId: Record<string, OwnerAuthEnvelope> | undefined
    const rawDeleteText = await c.req.raw.clone().text().catch(() => "")
    if (rawDeleteText.trim().length > 0) {
      let rawJson: unknown
      try {
        rawJson = JSON.parse(rawDeleteText)
      } catch {
        return c.json({ error: "invalid JSON body" }, 400)
      }
      const parsedBody = DeleteMachineBodySchema.safeParse(rawJson)
      if (!parsedBody.success) {
        return c.json({ error: "invalid machine delete payload" }, 400)
      }
      if (parsedBody.data.cascade === true) cascade = true
      ownerAuth = parsedBody.data.ownerAuth
      teardownAuthByBotId = parsedBody.data.remoteTeardownOwnerAuthByBotId
    }
    if (bots.length > 0 && !cascade) {
      return c.json({ error: "MACHINE_HAS_BOTS", bots }, 409)
    }

    // Track B P0-4 / P1-2: Fail closed (503) if DO inventory is unavailable; when protection is enabled,
    // verify `machine:delete` ownerAuth against pinned root/cert + revocation list before deleting.
    const invRes = await wsDoFetch(
      c.env,
      `/user/${encodeURIComponent(human.userId)}/owner-security/inventory`,
      { method: "GET", signal: AbortSignal.timeout(4_000) },
    ).catch(() => null)
    if (!invRes || !invRes.ok) {
      if (invRes) await invRes.body?.cancel().catch(() => undefined)
      return c.json(
        { error: "owner security inventory unavailable", code: "OWNER_INVENTORY_UNAVAILABLE" },
        503,
      )
    }
    const invData = (await invRes.json().catch(() => null)) as {
      inventory?: OwnerSecurityInventory
      revocationList?: OwnerRevocationList | null
    } | null
    if (!invData) {
      return c.json(
        { error: "owner security inventory unavailable", code: "OWNER_INVENTORY_UNAVAILABLE" },
        503,
      )
    }
    const rootPubKey = invData.inventory?.rootPubKey
    const rootKeyId = invData.inventory?.rootKeyId
    if (rootPubKey && rootKeyId) {
      if (!ownerAuth) {
        return c.json({ error: "owner signature required", code: "OWNER_SIG_REQUIRED" }, 403)
      }
      const valid = await verifyOwnerControlEnvelope({
        ownerAuth,
        expectedRootPubKey: rootPubKey,
        expectedRootKeyId: rootKeyId,
        expectedOwnerUserId: human.userId,
        expectedScope: "machine:delete",
        expectedMachineId: id,
        expectedPayload: { type: "machine:delete", machineId: id },
        revokedKeyIds: invData.revocationList?.revokedKeyIds,
        currentRevocationRev: invData.revocationList?.rev,
      }).catch(() => false)
      if (!valid) {
        return c.json({ error: "invalid owner signature", code: "OWNER_SIG_INVALID" }, 403)
      }
    }

    const executionContext = bots.length > 0 ? tryGetExecutionCtx(c) : undefined
    if (bots.length > 0 && !executionContext) {
      return c.json({ error: "internal error" }, 500)
    }

    const fanoutDeps = makeFanoutDeps(c, db)
    const cascadeFanoutDeps = { db, env: c.env }
    const fanoutTasks: Array<() => Promise<unknown>> = []
    const avatarKeys: string[] = []
    const deletedBotIds: string[] = []
    let cascadeCompleted = false
    try {
      for (const bot of bots) {
        const before = await queries.communityBot.getBotOwnedBy(db, bot.id, human.userId)
        if (!before) continue
        const deleteSnapshot = await snapshotBotSoftDeleteTargets(db, bot.id, human.userId)
        const deleted = await queries.communityBot.softDeleteBot(db, bot.id, human.userId)
        if (!deleted) continue
        deletedBotIds.push(bot.id)
        if (before.avatarObjectKey && isOwnedBotAvatarObjectKey(before.avatarObjectKey, bot.id)) {
          avatarKeys.push(before.avatarObjectKey)
        }
        avatarKeys.push(buildBotAvatarKey(bot.id))
        const teardownAuth = teardownAuthByBotId?.[bot.id]
        fanoutTasks.push(
          ...buildBotSoftDeleteFanoutTasks(cascadeFanoutDeps, {
            botId: bot.id,
            ownerId: human.userId,
            snapshot: deleteSnapshot,
            teardownRemoteLocalClones: {
              hostMachineId: id,
              ...(teardownAuth ? { ownerAuth: teardownAuth } : {}),
            },
          }),
        )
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
  .get("/:id/models", requireCommunityActor(), async (c) => {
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
    requireCommunityActor(),
    async (c) => {
      const actor = c.get("actor")!
      const targetMachineId = c.req.param("id")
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
