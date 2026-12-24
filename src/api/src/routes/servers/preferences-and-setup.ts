import { AGENT_EVENT_PROMPT_MAX_LENGTH, CommunityServerOnboardRequestSchema, formatHandle, makeRuntimeConfig, readBoundedJsonRequest, resolveModelConfig, SERVER_SETUP_BODY_MAX_BYTES, ServerSetupDecisionSchema, ServerSetupSubmitSchema, WS_EVENTS } from "@alook/shared"
import { advanceCursor } from "@alook/shared/messaging-kernel"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { validateJson } from "../../middleware/validation"
import { fanOutServerBotVisibilityToggle } from "../../services/bot-fanout"
import { pushBotEventToMachine } from "../../services/bot-push"
import { getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { generateApiId } from "../../services/member-dto"
import { createCommunityMessage } from "../../services/message-create"
import { dispatchCommittedMessage } from "../../services/message-dispatcher"
import { requireServerMember } from "../../services/permissions"
import {
  completeServerSetupApproval,
  ensureBotServerMember,
  formatServerSetupFailure,
  onboardingGettingReadyMessage,
  onboardingPromptWithSpace,
} from "../../services/server-domain"
import type { AppEnv } from "../../types"
import {
  makeDispatchDeps,
  makeFanoutDeps,
  parseJsonBody,
  requireBotOrWorkThreadActor,
  resolveApprovalTargetChannel,
  resolveServerAdminPrimary,
  resolveServerMemberRead,
} from "../route-helpers"

export const serverSetupRequestRoutes = new Hono<AppEnv>()
  .post("/setup-requests", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const gate = requireBotOrWorkThreadActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const actor = gate.actor
    const workThreadId = actor.kind === "work_thread_machine" ? actor.workThreadId : undefined

    const raw = await readBoundedJsonRequest(c.req.raw, SERVER_SETUP_BODY_MAX_BYTES)
    if (!raw.ok && raw.reason === "oversized") {
      return c.json(
        { error: "Server setup request is too large", code: "REQUEST_TOO_LARGE" },
        413,
      )
    }
    const parsed = ServerSetupSubmitSchema.safeParse(raw.ok ? raw.value : null)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const field = issue?.path.at(-1)
      return c.json(
        {
          error: issue?.message ?? "Invalid server setup proposal",
          code:
            field === "reason" && issue?.code === "too_small"
              ? "REASON_REQUIRED"
              : "INVALID_PROPOSAL",
          field,
        },
        400,
      )
    }

    const db = getPrimaryDb(c.env.DB)
    const targetResolution = await resolveApprovalTargetChannel(
      db,
      actor,
      parsed.data.targetChannelId,
    )
    if (!targetResolution.ok) return targetResolution.response
    const { targetChannelId, isSidechat, sidechatRef } = targetResolution
    try {
      const result = targetChannelId
        ? await queries.communityServerSetup.submitServerSetupRequest(
            db,
            actor.ownerUserId,
            actor.userId,
            parsed.data,
            { targetChannelId },
          )
        : await queries.communityServerSetup.submitServerSetupRequest(
            db,
            actor.ownerUserId,
            actor.userId,
            parsed.data,
          )
      if (result.isNew) {
        await dispatchCommittedMessage(makeDispatchDeps(c, db), result.row.messageId)
      }
      const owner = workThreadId || sidechatRef
        ? null
        : await queries.user.getUserPublic(db, actor.ownerUserId)
      const channelCount = result.row.spec.categories.reduce(
        (sum, category) => sum + category.channels.length,
        0,
      )
      return c.json(
        {
          kind: "server_setup_request",
          requestId: result.row.id,
          status: result.row.status,
          serverName: result.row.spec.name,
          channelCount,
          memberCount: result.row.spec.members.length,
          cardMessageId: result.row.messageId,
          dmRef: sidechatRef ?? (owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null),
          hint: workThreadId
            ? "Your owner must approve this request in the work thread before the server is created."
            : isSidechat
              ? "Your owner must approve this request in the sidechat before the server is created."
              : "Your owner must approve this request in DM before the server is created.",
        },
        result.isNew ? 201 : 200,
      )
    } catch (error) {
      return formatServerSetupFailure(error)
    }
  })
  .patch(
    "/setup-requests/:id",
    requireCommunityActor(),
    async (c, next) => {
      const actor = c.get("actor")!
      if (actor.kind !== "human" || actor.isBot) {
        return c.json({ error: "Only the human owner can decide" }, 403)
      }
      await next()
    },
    validateJson(ServerSetupDecisionSchema),
    async (c) => {
      const actor = c.get("actor")!
      const requestId = c.req.param("id")
      const body = c.req.valid("json")
      const db = getPrimaryDb(c.env.DB)
      try {
        const result = await queries.communityServerSetup.decideServerSetupRequest(
          db,
          actor.userId,
          requestId,
          body.decision,
        )
        const serverSetup = queries.communityServerSetup.projectServerSetupRequest(result.row)
        const fanoutDeps = makeFanoutDeps(c, db)
        if (result.changed && result.row.status === "approved" && result.row.result) {
          await completeServerSetupApproval(
            fanoutDeps,
            actor.userId,
            result.row.requesterId,
            result.row.result,
            result.joinedMembers,
          )
        }
        if (result.changed) {
          await broadcastToUserSafe(fanoutDeps, actor.userId, {
            type: WS_EVENTS.MESSAGE_UPDATED,
            channelId: result.row.channelId,
            messageId: result.row.messageId,
            serverSetup,
          })
        }
        return c.json({ serverSetup }, 200)
      } catch (error) {
        if (error instanceof queries.communityServerSetup.ServerSetupError) {
          const current = await queries.communityServerSetup.getServerSetupRequest(db, requestId, {
            ownerId: actor.userId,
          })
          return formatServerSetupFailure(error, {
            requestId,
            ...(current ? { status: current.status } : {}),
          })
        }
        return formatServerSetupFailure(error)
      }
    },
  )

export const serverPreferencesAndOnboardRoutes = new Hono<AppEnv>()
  .get("/:id/my-preferences", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveServerMemberRead(c)
    if (err) return err
    const { serverId, userId, db, member } = ctx

    const memberOwnedBotIds = await withD1Retry(
      () => queries.communityMember.listOwnedBotIdsInServer(db, serverId, userId),
      { route: "community/servers/my-preferences:owned-bots" },
    )

    return c.json(
      {
        serverId,
        allowBotInPrivateWithoutOwner: Boolean(member.allowBotInPrivateWithoutOwner),
        hideMyBots: Boolean(member.hideMyBots),
        unattendedPrivateChannels: [],
        memberOwnedBotIds,
      },
      200,
    )
  })
  .patch("/:id/my-preferences", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return c.json({ error: "missing server id" }, 400)
    const authUser = c.get("humanAuth")!
    const db = getPrimaryDb(c.env.DB)

    const auth = await requireServerMember(db, serverId, authUser.userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)
    const currentMember = auth.value

    const [body, bodyErr] = await parseJsonBody<{
      allowBotInPrivateWithoutOwner?: unknown
      hideMyBots?: unknown
    }>(c.req.raw)
    if (bodyErr) return bodyErr

    const hasAllow = body.allowBotInPrivateWithoutOwner !== undefined
    const hasHide = body.hideMyBots !== undefined
    if (!hasAllow && !hasHide) {
      return c.json({ error: "allowBotInPrivateWithoutOwner or hideMyBots is required" }, 400)
    }
    if (hasAllow && typeof body.allowBotInPrivateWithoutOwner !== "boolean") {
      return c.json({ error: "allowBotInPrivateWithoutOwner must be a boolean" }, 400)
    }
    if (hasHide && typeof body.hideMyBots !== "boolean") {
      return c.json({ error: "hideMyBots must be a boolean" }, 400)
    }

    let nextAllow = Boolean(currentMember.allowBotInPrivateWithoutOwner)
    let nextHide = Boolean(currentMember.hideMyBots)

    if (hasHide) {
      const updatedHide = await queries.communityMember.setHideMyBots(db, {
        serverId,
        userId: authUser.userId,
        hide: body.hideMyBots as boolean,
      })
      if (!updatedHide) return c.json({ error: "not a member of this server" }, 403)
      nextHide = updatedHide.hideMyBots
    }

    if (hasAllow) {
      const updated = await queries.communityMember.setAllowBotInPrivateWithoutOwner(db, {
        serverId,
        userId: authUser.userId,
        allow: body.allowBotInPrivateWithoutOwner as boolean,
      })
      if (!updated) return c.json({ error: "not a member of this server" }, 403)
      nextAllow = updated.allowBotInPrivateWithoutOwner
    }

    const joinedChannels: Array<{
      channelId: string
      channelName: string
      bots: Array<{ id: string; name: string }>
    }> = []

    if (
      hasHide
      && nextHide !== Boolean(currentMember.hideMyBots)
      && typeof queries.communityMember.listOwnedBotIdsInServer === "function"
    ) {
      const botIds = await queries.communityMember
        .listOwnedBotIdsInServer(db, serverId, authUser.userId)
        .catch(() => [] as string[])
      if (botIds.length > 0) {
        const [botUsers, botProfiles] = await Promise.all([
          queries.user.getUsersByIds(db, botIds),
          queries.communityUserProfile.getProfilesByUserIds(db, botIds),
        ]).catch(() => [[], []] as const)
        const profileById = new Map(botProfiles.map((p) => [p.userId, p]))
        const fanoutDeps = makeFanoutDeps(c, db)
        await fanOutServerBotVisibilityToggle(
          fanoutDeps,
          serverId,
          botUsers.map((bot) => {
            const p = profileById.get(bot.id)
            return {
              id: bot.id,
              name: bot.name,
              discriminator: bot.discriminator,
              aboutMe: p?.aboutMe ?? "",
              bannerColor: p?.bannerColor ?? null,
              ownerUserId: authUser.userId,
              status: {
                statusEmoji: p?.statusEmoji ?? null,
                statusText: p?.statusText ?? null,
              },
            }
          }),
          nextHide,
        )
      }
    }

    return c.json(
      {
        serverId,
        allowBotInPrivateWithoutOwner: nextAllow,
        hideMyBots: nextHide,
        joinedChannels,
      },
      200,
    )
  })
  .post(
    "/:id/onboard",
    requireHumanAuth(),
    validateJson(CommunityServerOnboardRequestSchema),
    async (c) => {
      const [ctx, err] = await resolveServerAdminPrimary(c, { missingError: "server id is required" })
      if (err) return err
      const { serverId, userId: ownerUserId, db } = ctx
      const body = c.req.valid("json")
      const server = await queries.communityServer.getServer(db, serverId)
      if (!server) return c.json({ error: "server not found" }, 404)

      const bots = []
      for (const requestedBot of body.bots) {
        const bot = await queries.communityBot.getBotOwnedBy(db, requestedBot.id, ownerUserId)
        if (!bot) return c.json({ error: "bot not found" }, 404)
        const wakeContext = await queries.communityBot.getBotWakeContext(db, requestedBot.id)
        if (wakeContext.state !== "ready") return c.json({ error: wakeContext.state }, 409)
        bots.push({ bot, wakeContext, wakePrompt: requestedBot.wakePrompt })
      }

      const channels = await queries.communityChannel.listServerChannels(db, serverId)
      const publicChannel = channels.find(
        (channel) => channel.name === "all" && channel.type === "text",
      )
      if (!publicChannel) {
        return c.json({ error: "the new server is missing its public channel" }, 409)
      }
      const tasksChannel = channels.find(
        (channel) => channel.name?.toLowerCase() === "tasks" && channel.type === "forum",
      )
      if (!tasksChannel || tasksChannel.categoryId !== publicChannel.categoryId) {
        return c.json(
          { error: "the onboarding server is missing its public tasks forum beside all" },
          409,
        )
      }
      if (tasksChannel.categoryId) {
        const category = (await queries.communityCategory.listCategoriesByServer(db, serverId)).find(
          (entry) => entry.id === tasksChannel.categoryId,
        )
        if (!category || category.private) {
          return c.json({ error: "the onboarding tasks forum must be public" }, 409)
        }
      }

      const serverHandle = formatHandle(server.name, server.discriminator)
      const eventBots = bots.map((entry) => ({
        ...entry,
        eventPrompt: onboardingPromptWithSpace(
          entry.wakePrompt,
          serverHandle,
          publicChannel.name,
          tasksChannel.name,
        ),
      }))
      if (eventBots.some(({ eventPrompt }) => eventPrompt.length > AGENT_EVENT_PROMPT_MAX_LENGTH)) {
        return c.json({ error: "wakePrompt is too long after adding the Alook space refs" }, 400)
      }
      const lead = eventBots.find(({ bot }) => bot.id === body.leadBotId)!

      const { onlineBotUserIds } = await queries.communityMachine.getBotPresenceStates(
        db,
        eventBots.map(({ bot }) => bot.id),
      )

      const fanoutDeps = makeFanoutDeps(c, db)
      for (const { bot } of eventBots) {
        if (await queries.communityMember.getMember(db, serverId, bot.id)) continue
        await ensureBotServerMember(fanoutDeps, {
          serverId,
          bot,
          online: onlineBotUserIds.has(bot.id),
          broadcastOnRace: true,
        })
      }

      const teammateHandles = eventBots
        .filter(({ bot }) => bot.id !== lead.bot.id)
        .map(({ bot }) => `@${formatHandle(bot.name, bot.discriminator)}`)

      if (body.action.type === "wake") {
        const wakeBotId = body.action.botId
        const eventBot = eventBots.find(({ bot }) => bot.id === wakeBotId)!
        const { bot, wakeContext, eventPrompt } = eventBot
        const result = await pushBotEventToMachine(c.env, wakeContext.machineId, {
          type: "agent:event",
          agentId: bot.id,
          config: makeRuntimeConfig({
            runtime: wakeContext.runtime,
            model: resolveModelConfig(wakeContext.modelName),
            reasoningEffort: wakeContext.reasoningEffort ?? undefined,
            runtimeConfigRevision: wakeContext.runtimeConfigRevision,
            agentName: wakeContext.name,
            agentHandle: `@${formatHandle(wakeContext.name, wakeContext.discriminator)}`,
          }),
          launchId: generateApiId(),
          prompt: eventPrompt,
          ...(bot.id === lead.bot.id ? { includeRecentContext: true } : {}),
        })
        if (result.sent === 0) {
          return c.json({ error: "This machine is offline — reconnect it and try again." }, 409)
        }
        return c.json({ onboarded: 1, finalized: false }, 200)
      }

      const gettingReady = await createCommunityMessage(makeDispatchDeps(c, db), {
        authorId: lead.bot.id,
        authorKind: "bot",
        target: { kind: "channel", channelId: publicChannel.id, serverId },
        body: { content: onboardingGettingReadyMessage(teammateHandles) },
        source: "web",
        deferBroadcast: true,
        clientNonce: `srv:onboarding-ready:${serverId}`,
      })
      if (!gettingReady.ok) return c.json({ error: gettingReady.error }, gettingReady.status)

      if (!gettingReady.deduped) await gettingReady.broadcast?.()

      const readerIds = [...new Set([ownerUserId, ...eventBots.map(({ bot }) => bot.id)])]
      const readStates = await Promise.all(
        readerIds.map(async (userId) => {
          const res = await advanceCursor(db, userId, publicChannel.id, gettingReady.row.seq, {
            actorKind: userId === ownerUserId ? "human" : "bot",
            expectedMessageId: gettingReady.row.id,
          })
          return {
            userId,
            result: { count: res.advanced ? 1 : 0, changed: res.changed, revision: res.revision },
          }
        }),
      )

      const ownerReadState = readStates.find(({ userId }) => userId === ownerUserId)?.result
      if (ownerReadState?.changed) {
        await broadcastToUserSafe(fanoutDeps, ownerUserId, {
          type: WS_EVENTS.READ_STATE_ADVANCED,
          revision: ownerReadState.revision,
          inboxChanged: true,
        })
      }
      return c.json({ onboarded: 0, finalized: true }, 200)
    },
  )
