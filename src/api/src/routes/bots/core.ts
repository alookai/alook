import {
  canonicalCommunityUserImage,
  communityBotAvatarUrl,
  CommunityBotActivationRequestSchema,
  CommunityBotPatchRequestSchema,
  createLogger,
  formatHandle,
  formatReasoningEffortLabel,
  isBotActivityActive,
  makeRuntimeConfig,
  requiresExplicitModel,
  resolveModelConfig,
  resolveReasoningEffort,
  validateRuntimeModelFormat,
  WS_EVENTS,
  type CommunityMachineRuntime,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import {
  buildBotUpdatedPayloadCandidates,
  OptionalOwnerAuthBodySchema,
  type OwnerAuthEnvelope,
} from "@alook/shared/owner-auth"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { validateJson } from "../../middleware/validation"
import { buildBotAvatarKey, isOwnedBotAvatarObjectKey } from "../../services/media-cleanup"
import {
  buildBotSoftDeleteFanoutTasks,
  fanOutBotActivation,
  fanOutBotDeactivation,
  fanOutBotIdentityUpdate,
  fanOutBotProfileUpdate,
  snapshotBotSoftDeleteTargets,
} from "../../services/bot-fanout"
import {
  createBotForUser,
  readCommunityBots,
  readCommunityBotUsage,
} from "../../services/bot-lifecycle"
import {
  verifyBotAddedWriteOwnerAuth,
  verifyBotProfileWriteOwnerAuth,
} from "../../services/bot-owner-profile-auth"
import { fanOutRemoteLocalClonesTeardown, pushBotEventToMachine } from "../../services/bot-push"
import {
  pushAgentModelSwitchToMachine,
  pushAgentProviderSwitchToMachine,
  pushAgentRuntimeConfigUpdateToMachine,
} from "../../services/bot-push-commands"
import { BULK_BROADCAST_MAX_ACTIVE } from "../../services/broadcast"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { fetchOwnedBotRuntime } from "../../services/presence"
import { scheduleCommunityMediaCleanup } from "../../services/media-cleanup"
import { generateApiId } from "../../services/member-dto"
import type { AppEnv } from "../../types"
import {
  makeFanoutDeps,
  parseJsonBody,
  parseOptionalValidatedJsonBody,
  resolveOwnedBotPrimary,
  runBoundedTasks,
  tryGetExecutionCtx,
} from "../route-helpers"

const log = createLogger({ service: "api-community-bots-core" })
const WORKERS_MAX_SIMULTANEOUS_CONNECTIONS = 6
const DELETE_FANOUT_MAX_ACTIVE = Math.max(
  1,
  Math.floor(WORKERS_MAX_SIMULTANEOUS_CONNECTIONS / BULK_BROADCAST_MAX_ACTIVE),
)

export const botsCoreRoutes = new Hono<AppEnv>()
  .get("/usage", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    return c.json(await readCommunityBotUsage(getDb(c.env.DB), authUser.userId), 200)
  })
  .get("/", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const db = getDb(c.env.DB)
    if (actor.kind === "human") {
      return c.json(await readCommunityBots(db, actor.userId), 200)
    }
    const [bots, runtimeByBotId] = await Promise.all([
      withD1Retry(
        () => queries.communityBot.listBotsForOwner(db, actor.ownerUserId),
        { route: "community/bots:bot-list" },
      ),
      fetchOwnedBotRuntime(c.env, actor.ownerUserId),
    ])
    return c.json(
      {
        bots: bots.map((bot) => {
          const runtime = runtimeByBotId?.[bot.id]
          const online = runtime?.online ?? (bot.presence === "online")
          const mainWorking = online && (
            runtime?.activityState !== undefined
              ? (runtime.activityState === "running" || runtime.activityState === "starting" || runtime.activityState === "stopping")
              : isBotActivityActive(bot.statusEmoji, bot.statusText)
          )
          const workingClones = online ? (runtime?.workingClones ?? 0) : 0
          const status: "working" | "idle" | "offline" = !online
            ? "offline"
            : (mainWorking || workingClones > 0)
              ? "working"
              : "idle"
          const parallelCount = !online ? 0 : (mainWorking ? 1 : 0) + workingClones
          return {
            id: bot.id,
            handle: `${bot.name}#${bot.discriminator}`,
            name: bot.name,
            ...(bot.description ? { description: bot.description } : {}),
            machineId: bot.machineId,
            backendId: bot.runtime,
            model: bot.modelName,
            reasoningEffort: bot.reasoningEffort,
            isActive: bot.isActive,
            allowRemoteMachines: bot.allowRemoteMachines,
            presence: online ? "online" : "offline",
            status,
            parallelCount,
            ...(bot.modelObservation ? { modelObservation: bot.modelObservation } : {}),
          }
        }),
      },
      200,
    )
  })
  .post("/", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const [rawBody, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr
    return createBotForUser(c.env, getPrimaryDb(c.env.DB), authUser.userId, rawBody, {
      executionCtx: tryGetExecutionCtx(c),
    })
  })
  .patch("/:id", requireHumanAuth(), validateJson(CommunityBotPatchRequestSchema), async (c) => {
    const body = c.req.valid("json")
    const [ctx, err] = await resolveOwnedBotPrimary(c)
    if (err) return err
    const { bot: before, botId: id, db } = ctx
    const authUser = c.get("humanAuth")!
    const pushBotUpdated = (input: {
      machineId: string
      name: string
      discriminator: string
      description?: string
      owner: { name: string; discriminator: string }
      ownerAuth?: OwnerAuthEnvelope
    }) =>
      pushBotEventToMachine(c.env, input.machineId, {
        type: "bot:updated",
        botId: id,
        name: input.name,
        discriminator: input.discriminator,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ownerName: input.owner.name,
        ownerDiscriminator: input.owner.discriminator,
        ...(input.ownerAuth ? { ownerAuth: input.ownerAuth } : {}),
      })

    if (body.profileOwnerAuthBackfill) {
      const buildBackfillResponse = (applied: boolean) =>
        c.json(
          {
            bot: {
              id,
              name: before.name,
              description: before.description,
              image: canonicalCommunityUserImage(id, before.image, before.avatarVersion),
              avatarVersion: before.avatarVersion,
              runtime: before.runtime,
              modelName: before.modelName ?? null,
              reasoningEffort: before.reasoningEffort,
              runtimeConfigRevision: before.runtimeConfigRevision,
              allowRemoteMachines: before.allowRemoteMachines,
            },
            applied,
            deliveryError: false,
            application: "unchanged" as const,
          },
          200,
        )
      if (!before.machineId || body.name === undefined) {
        return buildBackfillResponse(false)
      }
      const machine = await queries.communityBot.getMachineForOwner(db, before.machineId, authUser.userId)
      const ownerSigEnforced = machine?.ownerSecurity?.ownerSigEnforced === true
      if (!ownerSigEnforced && !body.ownerAuth) {
        return buildBackfillResponse(false)
      }
      const authCheck = await verifyBotProfileWriteOwnerAuth({
        env: c.env,
        ownerUserId: authUser.userId,
        machineId: before.machineId,
        ownerSigEnforced,
        surface: "bot_patch_backfill",
        ownerAuth: body.ownerAuth,
        candidates: buildBotUpdatedPayloadCandidates({
          botId: id,
          name: body.name,
          description: body.description !== undefined ? body.description : (before.description ?? ""),
          includeDescription: body.description !== undefined,
        }),
        persistProof: true,
      })
      if (!authCheck.ok) {
        return c.json({ error: authCheck.error, code: authCheck.code }, authCheck.status)
      }
      const nameMatches = before.name.trim() === body.name.trim()
      const descMatches =
        body.description === undefined || (before.description ?? "").trim() === body.description.trim()
      if (!authCheck.profileOwnerAuth || before.hasProfileOwnerAuth || !nameMatches || !descMatches) {
        return buildBackfillResponse(false)
      }
      const persisted = await queries.communityBot.persistBotProfileOwnerAuthIfMissing(
        db,
        id,
        authUser.userId,
        authCheck.profileOwnerAuth,
      )
      if (!persisted) {
        return buildBackfillResponse(false)
      }
      if (before.isActive) {
        const owner = await queries.user.getUserPublic(db, before.ownerUserId)
        if (owner) {
          const wsDescription = authCheck.proofCoversDescription ? (before.description ?? "") : undefined
          await pushBotUpdated({
            machineId: before.machineId,
            name: before.name,
            discriminator: before.discriminator,
            ...(wsDescription !== undefined ? { description: wsDescription } : {}),
            owner,
            ownerAuth: authCheck.profileOwnerAuth,
          })
        }
      }
      return buildBackfillResponse(true)
    }

    const nameChanged = body.name !== undefined && body.name !== before.name
    const descriptionChanged =
      body.description !== undefined && body.description !== before.description
    const profileSignedHeal = Boolean(
      body.ownerAuth && (body.name !== undefined || body.description !== undefined),
    )
    const profileMutationOrHeal = nameChanged || descriptionChanged || profileSignedHeal
    const imageProvided = "image" in body && body.image !== undefined
    const imageChanged = imageProvided && body.image !== (before.image ?? null)
    const allowRemoteMachinesChanged =
      body.allowRemoteMachines !== undefined && body.allowRemoteMachines !== before.allowRemoteMachines
    const nextAllowRemoteMachines = body.allowRemoteMachines ?? before.allowRemoteMachines
    const runtimeChanged = body.runtime !== undefined && body.runtime !== before.runtime
    const targetRuntime = body.runtime ?? before.runtime
    if (runtimeChanged && targetRuntime === "codex") {
      return apiError(c, 400, "bot_codex_variant_required", "Choose Codex App or Codex CLI")
    }
    const nextModel =
      body.model !== undefined
        ? (body.model ?? null)
        : runtimeChanged
          ? null
          : undefined
    const modelChanged = nextModel !== undefined && nextModel !== (before.modelName ?? null)
    const storedModel = nextModel !== undefined ? nextModel : (before.modelName ?? null)
    if (requiresExplicitModel(targetRuntime) && !storedModel?.trim()) {
      return apiError(c, 400, "bot_model_required", "Choose a model before saving")
    }
    const restartChanged = runtimeChanged || modelChanged
    const configRequested = restartChanged || "reasoningEffort" in body
    let runtimeDescriptor: CommunityMachineRuntime | null = null
    let botOnline = false
    let boundMachine: Awaited<ReturnType<typeof queries.communityBot.getMachineForOwner>> | null = null

    if (configRequested) {
      if (!before.machineId || !targetRuntime || !before.runtime) {
        return apiError(
          c,
          409,
          "bot_not_bound",
          "This bot isn't connected to an AI agent on a machine.",
        )
      }
      botOnline = await queries.communityMachine.isBotOnline(db, id)
      if (restartChanged && !botOnline) {
        return apiError(
          c,
          409,
          "bot_offline",
          "This bot is offline — bring it online before changing its AI agent or model.",
        )
      }
      boundMachine = await queries.communityBot.getMachineForOwner(
        db,
        before.machineId,
        authUser.userId,
      )
      if (!boundMachine) return apiError(c, 404, "machine_not_found", "machine not found")
      runtimeDescriptor = boundMachine.availableRuntimes.find((item) => item.id === targetRuntime) ?? null
      if (!runtimeDescriptor) {
        return apiError(
          c,
          400,
          "bot_runtime_unavailable",
          "This AI agent isn't available on that machine.",
        )
      }
      if (restartChanged && runtimeDescriptor.status === "unhealthy") {
        return apiError(
          c,
          400,
          "bot_runtime_unhealthy",
          "This AI agent isn't available on that machine right now.",
        )
      }
      if (restartChanged) {
        const formatError = validateRuntimeModelFormat(
          targetRuntime,
          storedModel,
          runtimeDescriptor.reasoning?.models.map((item) => item.id),
        )
        if (formatError) {
          return apiError(c, 400, "bot_model_invalid", formatError)
        }
      }
    }

    const requestedEffort =
      "reasoningEffort" in body ? (body.reasoningEffort ?? null) : before.reasoningEffort
    const effortResolution = resolveReasoningEffort(runtimeDescriptor, storedModel, requestedEffort)
    if (
      "reasoningEffort" in body
      && requestedEffort !== null
      && !effortResolution.supported
      && !restartChanged
    ) {
      const effortName = formatReasoningEffortLabel(requestedEffort)
      return apiError(
        c,
        400,
        "bot_thinking_effort_unsupported",
        `Thinking effort "${effortName}" isn't supported by this AI agent and model.`,
        { effort: effortName },
      )
    }
    const storedEffort = configRequested ? effortResolution.canonicalEffort : before.reasoningEffort
    const effortChanged = storedEffort !== before.reasoningEffort

    const willPush = before.isActive && profileMutationOrHeal && Boolean(before.machineId)
    const owner = willPush ? await queries.user.getUserPublic(db, before.ownerUserId) : null
    if (willPush && !owner) {
      return c.json(
        {
          error: "bot owner not resolvable — refusing to push a bot update with unresolved ownership",
        },
        500,
      )
    }

    let verifiedProfileOwnerAuth: OwnerAuthEnvelope | undefined
    let proofCoversDescription = true
    if (profileMutationOrHeal && before.machineId) {
      if (!boundMachine) {
        boundMachine = await queries.communityBot.getMachineForOwner(
          db,
          before.machineId,
          authUser.userId,
        )
      }
      const ownerSigEnforced = boundMachine?.ownerSecurity?.ownerSigEnforced === true
      if (ownerSigEnforced || body.ownerAuth !== undefined) {
        const nextName = body.name ?? before.name
        const effectiveDesc = body.description !== undefined ? body.description : (before.description ?? "")
        const authCheck = await verifyBotProfileWriteOwnerAuth({
          env: c.env,
          ownerUserId: authUser.userId,
          machineId: before.machineId,
          ownerSigEnforced,
          surface: "bot_patch",
          ownerAuth: body.ownerAuth,
          candidates: buildBotUpdatedPayloadCandidates({
            botId: id,
            name: nextName,
            description: effectiveDesc,
            includeDescription: body.description !== undefined,
          }),
          persistProof: true,
        })
        if (!authCheck.ok) {
          return c.json({ error: authCheck.error, code: authCheck.code }, authCheck.status)
        }
        verifiedProfileOwnerAuth = authCheck.profileOwnerAuth
        if (authCheck.verified && authCheck.proofCoversDescription !== undefined) {
          proofCoversDescription = authCheck.proofCoversDescription
        }
      }
    }

    const publicProfile =
      nameChanged || descriptionChanged
        ? await queries.communityUserProfile.getProfile(db, id)
        : null

    const needsPrecheckAvatarCleanup =
      imageChanged && (before.avatarObjectKey != null || before.image === communityBotAvatarUrl(id))
    const executionCtx = tryGetExecutionCtx(c)
    if (needsPrecheckAvatarCleanup && !executionCtx) {
      return c.json({ error: "internal error" }, 500)
    }

    const updated = await queries.communityBot.updateBot(db, id, authUser.userId, {
      name: body.name,
      description: body.description,
      ...(imageChanged ? { image: body.image } : {}),
      ...(verifiedProfileOwnerAuth ? { profileOwnerAuth: verifiedProfileOwnerAuth } : {}),
    })
    if (!updated) return apiError(c, 404, "bot_not_found", "bot not found")

    if (allowRemoteMachinesChanged) {
      const ok = await queries.communityBot.updateBotAllowRemoteMachines(
        db,
        id,
        authUser.userId,
        nextAllowRemoteMachines,
      )
      if (!ok) return apiError(c, 404, "bot_not_found", "bot not found")
      if (!nextAllowRemoteMachines) {
        const teardownAuth =
          body.remoteTeardownOwnerAuth
          ?? (body.ownerAuth?.scope === "local_clones:teardown_remote" ? body.ownerAuth : undefined)
        await fanOutRemoteLocalClonesTeardown(c.env, db, authUser.userId, id, before.machineId, {
          includeHostMachine: true,
          ...(teardownAuth ? { ownerAuth: teardownAuth } : {}),
        })
      }
    }

    if (imageChanged) {
      const cleanupKeys: string[] = []
      const previousObjectKey = updated.previousAvatarObjectKey ?? before.avatarObjectKey ?? null
      const previousImage = updated.previousImage ?? before.image ?? null
      if (previousObjectKey && isOwnedBotAvatarObjectKey(previousObjectKey, id)) {
        cleanupKeys.push(previousObjectKey)
      }
      if (previousObjectKey || previousImage === communityBotAvatarUrl(id)) {
        cleanupKeys.push(buildBotAvatarKey(id))
      }
      if (cleanupKeys.length > 0) {
        if (executionCtx) {
          scheduleCommunityMediaCleanup(c.env.COMMUNITY_MEDIA, executionCtx, {
            db,
            keys: cleanupKeys,
            warning: {
              event: "community_bot_avatar_cleanup_failed",
              fields: { botId: id, phase: "bot_patch" },
            },
          })
        } else {
          log.warn("community_bot_avatar_cleanup_context_unavailable", {
            botId: id,
            phase: "bot_patch",
          })
        }
      }
      const nextAvatar = canonicalCommunityUserImage(id, updated.image, updated.avatarVersion)
      void fanOutBotIdentityUpdate(
        makeFanoutDeps(c, db),
        id,
        nextAvatar,
        updated.avatarVersion,
        before.ownerUserId,
      )
    }

    if (nameChanged || descriptionChanged) {
      await fanOutBotProfileUpdate(makeFanoutDeps(c, db), {
        id,
        name: updated.name,
        discriminator: updated.discriminator,
        aboutMe: updated.description,
        bannerColor: publicProfile?.bannerColor ?? null,
        ownerUserId: before.ownerUserId,
      })
    }

    if (willPush && owner && before.machineId) {
      const wsDescription = !proofCoversDescription
        ? undefined
        : body.description !== undefined
          ? (updated.description ?? "")
          : (updated.description || undefined)
      await pushBotUpdated({
        machineId: before.machineId,
        name: updated.name,
        discriminator: updated.discriminator,
        ...(wsDescription !== undefined ? { description: wsDescription } : {}),
        owner,
        ...(body.ownerAuth ? { ownerAuth: body.ownerAuth } : {}),
      })
    }

    let applied = false
    let deliveryError = false
    let application: "unchanged" | "next_turn" | "saved_not_applied" = "unchanged"
    let runtimeConfigRevision = before.runtimeConfigRevision

    const buildBotResponse = (
      modelName: string | null,
      state: { applied: boolean; deliveryError: boolean; application: typeof application },
    ) =>
      c.json(
        {
          bot: {
            id,
            name: updated.name,
            description: updated.description,
            image: canonicalCommunityUserImage(id, updated.image, updated.avatarVersion),
            avatarVersion: updated.avatarVersion,
            runtime: targetRuntime,
            modelName,
            reasoningEffort: storedEffort,
            runtimeConfigRevision,
            allowRemoteMachines: nextAllowRemoteMachines,
          },
          ...state,
        },
        200,
      )

    const buildBotRuntimeConfig = () =>
      makeRuntimeConfig({
        runtime: targetRuntime!,
        model: resolveModelConfig(storedModel),
        reasoningEffort: storedEffort ?? undefined,
        runtimeConfigRevision,
        agentName: updated.name,
        agentHandle: `@${formatHandle(updated.name, updated.discriminator)}`,
      })

    const persistRuntimeConfig = async (logEvent: string, errMessage: string) => {
      try {
        const wrote = await queries.communityBot.updateBotRuntimeConfig(db, id, authUser.userId, {
          runtime: targetRuntime!,
          modelName: storedModel,
          reasoningEffort: storedEffort,
        })
        if (!wrote) {
          return {
            ok: false as const,
            response: apiError(
              c,
              409,
              "bot_runtime_config_conflict",
              "Couldn't save your AI agent settings. Try again.",
            ),
          }
        }
        return { ok: true as const, revision: wrote.runtimeConfigRevision }
      } catch (persistErr) {
        log.error(logEvent, { botId: id, persistErr: String(persistErr) })
        return { ok: false as const, response: c.json({ error: errMessage }, 500) }
      }
    }

    let modelConfigBroadcasted = false
    if (restartChanged && before.machineId && before.runtime && targetRuntime) {
      const persisted = await persistRuntimeConfig(
        "bot_runtime_switch_persist_failed",
        "Couldn't save your AI agent settings. Try again.",
      )
      if (!persisted.ok) return persisted.response
      runtimeConfigRevision = persisted.revision
      modelConfigBroadcasted = true
      void broadcastToUserSafe(makeFanoutDeps(c, db), authUser.userId, {
        type: WS_EVENTS.BOT_MODEL_CHANGED,
        botId: id,
        runtimeConfigRevision,
      })
      const config = buildBotRuntimeConfig()
      const launchId = generateApiId()
      let result = { sent: 0, deliveryError: true }
      try {
        result = runtimeChanged
          ? await pushAgentProviderSwitchToMachine(c.env, before.machineId, {
              agentId: id,
              config,
              launchId,
              from: before.runtime,
              to: targetRuntime,
            })
          : await pushAgentModelSwitchToMachine(c.env, before.machineId, {
              agentId: id,
              config,
              launchId,
              from: before.modelName ?? null,
              to: storedModel,
            })
      } catch (pushErr) {
        log.warn("bot_runtime_switch_delivery_deferred", {
          botId: id,
          machineId: before.machineId,
          runtimeConfigRevision,
          pushErr: String(pushErr),
        })
      }
      deliveryError = result.deliveryError
      applied = result.sent > 0
      application = applied ? "next_turn" : "saved_not_applied"
      if (!applied) {
        log.warn("bot_runtime_switch_delivery_deferred", {
          botId: id,
          machineId: before.machineId,
          runtimeFrom: before.runtime,
          runtimeTo: targetRuntime,
          modelFrom: before.modelName ?? null,
          modelTo: storedModel,
          runtimeConfigRevision,
          deliveryError,
        })
      }
    } else if (effortChanged && before.machineId && targetRuntime) {
      const persisted = await persistRuntimeConfig(
        "bot_reasoning_effort_persist_failed",
        "Couldn't save thinking effort settings. Try again.",
      )
      if (!persisted.ok) return persisted.response
      runtimeConfigRevision = persisted.revision
      modelConfigBroadcasted = true
      void broadcastToUserSafe(makeFanoutDeps(c, db), authUser.userId, {
        type: WS_EVENTS.BOT_MODEL_CHANGED,
        botId: id,
        runtimeConfigRevision,
      })
      if (!botOnline) {
        return buildBotResponse(storedModel, {
          applied: false,
          deliveryError: false,
          application: "saved_not_applied",
        })
      }
      let result = { sent: 0, deliveryError: true }
      try {
        result = await pushAgentRuntimeConfigUpdateToMachine(c.env, before.machineId, {
          agentId: id,
          config: buildBotRuntimeConfig(),
        })
      } catch (pushErr) {
        log.warn("bot_reasoning_effort_delivery_deferred", {
          botId: id,
          machineId: before.machineId,
          runtimeConfigRevision,
          pushErr: String(pushErr),
        })
      }
      deliveryError = result.deliveryError
      applied = result.sent > 0
      application = applied ? "next_turn" : "saved_not_applied"
    }

    if (allowRemoteMachinesChanged && !modelConfigBroadcasted) {
      void broadcastToUserSafe(makeFanoutDeps(c, db), authUser.userId, {
        type: WS_EVENTS.BOT_MODEL_CHANGED,
        botId: id,
        runtimeConfigRevision,
      })
    }

    return buildBotResponse(nextModel !== undefined ? nextModel : (before.modelName ?? null), {
      applied,
      deliveryError,
      application,
    })
  })
  .delete("/:id", requireHumanAuth(), async (c) => {
    const [parsedBody, bodyErr] = await parseOptionalValidatedJsonBody(
      c.req.raw,
      OptionalOwnerAuthBodySchema,
      "invalid request body",
      { requireJsonContentType: true },
    )
    if (bodyErr) return bodyErr
    const ownerAuth = parsedBody?.ownerAuth
    const remoteTeardownOwnerAuth = parsedBody?.remoteTeardownOwnerAuth
    const [ctx, err] = await resolveOwnedBotPrimary(c)
    if (err) return err
    const { bot: before, botId: id, db } = ctx
    const authUser = c.get("humanAuth")!

    const deleteSnapshot = await snapshotBotSoftDeleteTargets(db, id, authUser.userId)

    const executionCtx = tryGetExecutionCtx(c)
    if (!executionCtx) {
      return c.json({ error: "internal error" }, 500)
    }

    const ok = await queries.communityBot.softDeleteBot(db, id, authUser.userId)
    if (!ok) return apiError(c, 404, "bot_not_found", "bot not found")

    scheduleCommunityMediaCleanup(c.env.COMMUNITY_MEDIA, executionCtx, {
      db,
      keys: [
        ...(before.avatarObjectKey && isOwnedBotAvatarObjectKey(before.avatarObjectKey, id)
          ? [before.avatarObjectKey]
          : []),
        buildBotAvatarKey(id),
      ],
      warning: {
        event: "community_bot_avatar_cleanup_failed",
        fields: { botId: id, phase: "bot_delete" },
      },
    })

    const fanoutDeps = makeFanoutDeps(c, db)
    const fanoutTasks = buildBotSoftDeleteFanoutTasks(fanoutDeps, {
      botId: id,
      ownerId: authUser.userId,
      snapshot: deleteSnapshot,
      ...(before.allowRemoteMachines !== false
        ? {
            teardownRemoteLocalClones: {
              hostMachineId: before.machineId,
              ...(remoteTeardownOwnerAuth ? { ownerAuth: remoteTeardownOwnerAuth } : {}),
            },
          }
        : {}),
    })
    if (fanoutTasks.length > 0) {
      const fanoutWork = runBoundedTasks(fanoutTasks, DELETE_FANOUT_MAX_ACTIVE)
      try {
        executionCtx.waitUntil(fanoutWork)
      } catch {
        // Non-CF test context
      }
    }

    if (before.machineId) {
      await pushBotEventToMachine(c.env, before.machineId, {
        type: "bot:removed",
        botId: id,
        reason: "deleted",
        ...(ownerAuth ? { ownerAuth } : {}),
      })
    }

    return new Response(null, { status: 204 })
  })
  .patch(
    "/:id/active",
    requireHumanAuth(),
    validateJson(CommunityBotActivationRequestSchema),
    async (c) => {
      const authUser = c.get("humanAuth")!
      const id = c.req.param("id")
      const body = c.req.valid("json")
      const db = getPrimaryDb(c.env.DB)
      let verifiedProfileOwnerAuth: OwnerAuthEnvelope | undefined
      if (body.active) {
        const before = await queries.communityBot.getBotOwnedBy(db, id, authUser.userId)
        if (before && !before.isActive && before.machineId) {
          const machine = await queries.communityBot.getMachineForOwner(db, before.machineId, authUser.userId)
          const ownerSigEnforced = machine?.ownerSecurity?.ownerSigEnforced === true
          if (ownerSigEnforced || body.ownerAuth !== undefined) {
            const authCheck = await verifyBotAddedWriteOwnerAuth({
              env: c.env,
              ownerUserId: authUser.userId,
              machineId: before.machineId,
              ownerSigEnforced,
              ownerAuth: body.ownerAuth,
              botId: id,
              name: before.name,
              description: before.description ?? "",
              persistProof: true,
            })
            if (!authCheck.ok) {
              return c.json({ error: authCheck.error, code: authCheck.code }, authCheck.status)
            }
            verifiedProfileOwnerAuth = authCheck.profileOwnerAuth
          }
        }
      }

      const result = await queries.communityBot.setBotActive(
        db,
        id,
        authUser.userId,
        body.active,
        verifiedProfileOwnerAuth ? { profileOwnerAuth: verifiedProfileOwnerAuth } : undefined,
      )
      if (result.state === "not_found") return apiError(c, 404, "bot_not_found", "bot not found")
      if (result.state === "capacity") {
        return c.json(
          {
            error: "Active bot limit reached.",
            code: "bot_active_limit_reached",
            plan: result.capacity.plan.id,
            planDisplayName: result.capacity.plan.displayName,
            limit: result.capacity.limit,
            ownedCount: result.capacity.ownedCount,
            activeCount: result.capacity.activeCount,
          },
          409,
        )
      }

      const changed = result.state === "updated"
      if (changed) {
        const fanoutDeps = makeFanoutDeps(c, db)
        await (body.active
          ? fanOutBotActivation(fanoutDeps, {
              ownerId: authUser.userId,
              bots: [{ ...result.bot, ...(body.ownerAuth ? { ownerAuth: body.ownerAuth } : {}) }],
              emitFollowUpdates: true,
            })
          : fanOutBotDeactivation(fanoutDeps, {
              ownerId: authUser.userId,
              bot: result.bot,
              route: "bots-core",
              ...(body.remoteTeardownOwnerAuth ?? body.ownerAuth
                ? { ownerAuth: body.remoteTeardownOwnerAuth ?? body.ownerAuth }
                : {}),
            }))
      }

      return c.json(
        {
          bot: { id: result.bot.id, isActive: result.bot.isActive },
          changed,
        },
        200,
      )
    },
  )
