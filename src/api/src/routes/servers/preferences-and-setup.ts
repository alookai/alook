import {
  AGENT_EVENT_PROMPT_MAX_LENGTH,
  CommunityServerOnboardRequestSchema,
  formatHandle,
  isAccessMode,
  makeRuntimeConfig,
  normalizeAccessMode,
  readBoundedJsonRequest,
  resolveModelConfig,
  SERVER_SETUP_BODY_MAX_BYTES,
  ServerSetupDecisionSchema,
  ServerSetupSubmitSchema,
  WS_EVENTS,
  type BotAccessMode,
} from "@alook/shared"
import { advanceCursor } from "@alook/shared/messaging-kernel"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { validateJson } from "../../middleware/validation"
import {
  fanOutServerAddableMembersInvalidation,
  fanOutServerBotVisibilityToggle,
} from "../../services/bot-fanout"
import { pushBotEventToMachine } from "../../services/bot-push"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe, fanOutDroppedBotState } from "../../services/fanout"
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
  requireBotActor,
  resolveServerAdminPrimary,
  resolveServerMemberRead,
} from "../route-helpers"

export const serverSetupRequestRoutes = new Hono<AppEnv>()
  .post("/setup-requests", requireCommunityActor(), async (c) => {
    const gate = requireBotActor(c.get("actor")!)
    if (!gate.ok) return gate.response
    const actor = gate.bot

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
    try {
      const result = await queries.communityServerSetup.submitServerSetupRequest(
        db,
        actor.ownerUserId,
        actor.userId,
        parsed.data,
      )
      if (result.isNew) {
        await dispatchCommittedMessage(makeDispatchDeps(c, db), result.row.messageId)
      }
      const targetRef = parsed.data.targetChannelId
        ? await queries.communityAgentInbox?.resolveUnreadNoticeChannel?.(db, { channelId: result.row.channelId }, actor.userId) : null
      const owner = targetRef ? null : await queries.user.getUserPublic(db, actor.ownerUserId)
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
          dmRef: targetRef ?? (owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null),
          hint: "Your owner must approve this request in DM before the server is created.",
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

type ServerOwnedBotPreference = Awaited<
  ReturnType<typeof queries.communityMember.listOwnedBotPreferencesInServer>
>[number]

function projectServerMyPreferences(row: {
  serverId: string
  allowBotInPrivateWithoutOwner: boolean
  hideMyBots: boolean
  botAccessMode?: BotAccessMode | string | null
  botPreferences: ServerOwnedBotPreference[]
}) {
  return {
    serverId: row.serverId,
    allowBotInPrivateWithoutOwner: Boolean(row.allowBotInPrivateWithoutOwner),
    hideMyBots: Boolean(row.hideMyBots),
    botAccessMode: normalizeAccessMode(row.botAccessMode),
    unattendedPrivateChannels: [],
    memberOwnedBotIds: row.botPreferences.map((bot) => bot.botId),
    botPreferences: row.botPreferences,
  }
}

function parsePreferencesPatchBody(body: {
  botId?: unknown
  allowBotInPrivateWithoutOwner?: unknown
  hideMyBots?: unknown
  botAccessMode?: unknown
}):
  | {
      ok: true
      botId?: string
      hasAllow: boolean
      hasHide: boolean
      hasAccessMode: boolean
      allow?: boolean
      hide?: boolean
      botAccessMode?: BotAccessMode
    }
  | { ok: false; error: string } {
  let botId: string | undefined
  if (body.botId !== undefined) {
    if (typeof body.botId !== "string" || body.botId.trim().length === 0) {
      return { ok: false, error: "botId must be a non-empty string" }
    }
    botId = body.botId.trim()
  }
  const hasAllow = body.allowBotInPrivateWithoutOwner !== undefined
  const hasHide = body.hideMyBots !== undefined
  const hasAccessMode = body.botAccessMode !== undefined
  if (!hasAllow && !hasHide && !hasAccessMode) {
    return {
      ok: false,
      error: "allowBotInPrivateWithoutOwner, hideMyBots, or botAccessMode is required",
    }
  }
  if (hasAllow && typeof body.allowBotInPrivateWithoutOwner !== "boolean") {
    return { ok: false, error: "allowBotInPrivateWithoutOwner must be a boolean" }
  }
  if (hasHide && typeof body.hideMyBots !== "boolean") {
    return { ok: false, error: "hideMyBots must be a boolean" }
  }
  if (hasAccessMode && !isAccessMode(body.botAccessMode)) {
    return {
      ok: false,
      error: "botAccessMode must be 'read_write' or 'read_only'",
    }
  }
  return {
    ok: true,
    ...(botId ? { botId } : {}),
    hasAllow,
    hasHide,
    hasAccessMode,
    ...(hasAllow ? { allow: body.allowBotInPrivateWithoutOwner as boolean } : {}),
    ...(hasHide ? { hide: body.hideMyBots as boolean } : {}),
    ...(hasAccessMode ? { botAccessMode: body.botAccessMode as BotAccessMode } : {}),
  }
}

async function fanOutVisibilityForBotIds(
  c: Parameters<typeof makeFanoutDeps>[0],
  db: ReturnType<typeof getPrimaryDb>,
  serverId: string,
  ownerUserId: string,
  botIds: readonly string[],
  nextHide: boolean,
) {
  if (botIds.length === 0) return
  const [botUsers, botProfiles] = await Promise.all([
    queries.user.getUsersByIds(db, [...botIds]),
    queries.communityUserProfile.getProfilesByUserIds(db, [...botIds]),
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
        ownerUserId,
        status: {
          statusEmoji: p?.statusEmoji ?? null,
          statusText: p?.statusText ?? null,
        },
      }
    }),
    nextHide,
  )
}

export const serverPreferencesAndOnboardRoutes = new Hono<AppEnv>()
  .get("/my-preferences", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    const rows = await withD1Retry(
      () => queries.communityMember.listServerPreferencesForUser(db, authUser.userId),
      { route: "community/servers/my-preferences:list" },
    )
    return c.json({ preferences: rows.map(projectServerMyPreferences) }, 200)
  })
  .get("/:id/my-preferences", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveServerMemberRead(c)
    if (err) return err
    const { serverId, userId, db, member } = ctx

    const botPreferences = await withD1Retry(
      () => queries.communityMember.listOwnedBotPreferencesInServer(db, serverId, userId),
      { route: "community/servers/my-preferences:owned-bots" },
    )

    return c.json(
      projectServerMyPreferences({
        serverId,
        allowBotInPrivateWithoutOwner: Boolean(member.allowBotInPrivateWithoutOwner),
        hideMyBots: Boolean(member.hideMyBots),
        botAccessMode: normalizeAccessMode(member.botAccessMode),
        botPreferences,
      }),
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

    const [body, bodyErr] = await parseJsonBody<{
      botId?: unknown
      allowBotInPrivateWithoutOwner?: unknown
      hideMyBots?: unknown
      botAccessMode?: unknown
    }>(c.req.raw)
    if (bodyErr) return bodyErr

    const parsed = parsePreferencesPatchBody(body)
    if (!parsed.ok) return c.json({ error: parsed.error }, 400)

    const prevBotPrefs = await withD1Retry(
      () => queries.communityMember.listOwnedBotPreferencesInServer(db, serverId, authUser.userId),
      { route: "community/servers/my-preferences:prev-owned-bots" },
    )

    const updated = await queries.communityMember.setServerBotPreferences(db, {
      serverId,
      userId: authUser.userId,
      ...(parsed.botId ? { botId: parsed.botId } : {}),
      ...(parsed.hasHide ? { hideMyBots: parsed.hide } : {}),
      ...(parsed.hasAllow ? { allowBotInPrivateWithoutOwner: parsed.allow } : {}),
      ...(parsed.hasAccessMode ? { botAccessMode: parsed.botAccessMode } : {}),
    })
    if (!updated) {
      return c.json(
        { error: parsed.botId ? "bot not found in this server" : "not a member of this server" },
        parsed.botId ? 404 : 403,
      )
    }

    const prevByBotId = new Map(prevBotPrefs.map((bot) => [bot.botId, bot]))
    const fanoutDeps = makeFanoutDeps(c, db)
    if (parsed.hasHide) {
      const changedHideBotIds = updated.botPreferences
        .filter((bot) => prevByBotId.get(bot.botId)?.hideMyBots !== bot.hideMyBots)
        .map((bot) => bot.botId)
      await fanOutVisibilityForBotIds(
        c,
        db,
        serverId,
        authUser.userId,
        changedHideBotIds,
        parsed.hide!,
      )
    }

    const tightenedBotIds = updated.botPreferences
      .filter((bot) => {
        const prev = prevByBotId.get(bot.botId)
        return (
          (prev?.hideMyBots === true && bot.hideMyBots === false)
          || (prev?.allowBotInPrivateWithoutOwner === true
            && bot.allowBotInPrivateWithoutOwner === false)
        )
      })
      .map((bot) => bot.botId)
    if (tightenedBotIds.length > 0) {
      const dropped = await queries.communityMember.cleanupTightenedServerBotPreferences(
        db,
        serverId,
        tightenedBotIds,
      )
      if (dropped.removedFollows.length > 0 || dropped.removedMarks.length > 0) {
        void fanOutDroppedBotState(fanoutDeps, dropped, new Date().toISOString())
      }
    }

    if (parsed.hasAllow) {
      const changedVisibleAllow = updated.botPreferences.some((bot) => {
        const prev = prevByBotId.get(bot.botId)
        return (
          bot.hideMyBots === false
          && prev?.allowBotInPrivateWithoutOwner !== bot.allowBotInPrivateWithoutOwner
        )
      })
      if (changedVisibleAllow) {
        await fanOutServerAddableMembersInvalidation(fanoutDeps, serverId, authUser.userId)
      }
    }

    const ownerPrefsChanged =
      Boolean(auth.value.hideMyBots) !== updated.hideMyBots
      || Boolean(auth.value.allowBotInPrivateWithoutOwner) !== updated.allowBotInPrivateWithoutOwner
      || normalizeAccessMode(auth.value.botAccessMode) !== updated.botAccessMode
    const botPrefsChanged = updated.botPreferences.some((bot) => {
      const prev = prevByBotId.get(bot.botId)
      return (
        prev?.hideMyBots !== bot.hideMyBots
        || prev?.allowBotInPrivateWithoutOwner !== bot.allowBotInPrivateWithoutOwner
        || prev?.botAccessMode !== bot.botAccessMode
      )
    })
    if (ownerPrefsChanged || botPrefsChanged) {
      await broadcastToUserSafe(fanoutDeps, authUser.userId, {
        type: WS_EVENTS.MEMBER_UPDATE,
        serverId,
        memberId: "",
        changes: {},
      })
    }

    return c.json(
      {
        ...projectServerMyPreferences({
          serverId,
          allowBotInPrivateWithoutOwner: updated.allowBotInPrivateWithoutOwner,
          hideMyBots: updated.hideMyBots,
          botAccessMode: updated.botAccessMode,
          botPreferences: updated.botPreferences,
        }),
        joinedChannels: [],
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
