import { AutomationMessageSendSchema, CommunityAgentSendRequestSchema, PARTICIPANT_SOURCE, WS_EVENTS } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { flattenError } from "zod"
import { resolveOwnedBotActor } from "./bot-auth"
import { parseJsonWithSchema } from "./bot-creation"
import { getPrimaryDb } from "./db"
import { fanOutToUsers } from "./fanout"
import { createCommunityMessage, getCommunityMessageReplay } from "./message-create"
import type { ApiDispatchDeps, ApiDispatchEnv } from "./message-dispatcher"
import { createMessageWithThread, resolveMessageTarget } from "./message-target"
import { checkRateLimit, type ApiRateLimitEnv } from "./rate-limit"

export type ApiAutomationMessageEnv = ApiDispatchEnv & ApiRateLimitEnv & { DB: D1Database }

export interface ApiAutomationMessageContext {
  env: ApiAutomationMessageEnv
  executionCtx?: ApiDispatchDeps["executionCtx"]
  userId: string
  beforeCreate: () => Promise<Response | null>
}

async function sendHumanAutomationMessage(
  deps: ApiDispatchDeps & { env: ApiAutomationMessageEnv },
  userId: string,
  targetRef: string,
  content: string,
  nonce: string | undefined,
): Promise<Response> {
  const rateLimit = await checkRateLimit(deps.env, "community:msgSend", userId)
  if (!rateLimit.allowed) {
    return Response.json(
      { error: "rate limited" },
      { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } },
    )
  }

  const resolved = await resolveMessageTarget(
    deps.db,
    userId,
    { ref: targetRef, createDmIfMissing: true, createThreadIfMissing: true, fanoutDeps: deps },
    "human",
    "communicate",
  )
  if (!resolved.ok) {
    return Response.json({ error: resolved.error }, { status: resolved.status })
  }

  const target = resolved.value.target
  if (target.kind === "forum") {
    if (!content.trim()) {
      return Response.json({ error: "content is required" }, { status: 400 })
    }
    const created = await createMessageWithThread(deps, {
      authorId: userId,
      authorKind: "human",
      parentChannelId: target.channelId,
      serverId: target.serverId,
      body: { content },
      clientNonce: nonce,
      source: "web",
    })
    if (!created.ok) {
      return Response.json({ error: created.error }, { status: created.status })
    }
    return Response.json(
      {
        state: "sent",
        seq: `#${created.message.seq}`,
        deduped: created.deduped === true,
        threadId: created.thread.id,
      },
      { status: created.deduped ? 200 : 201 },
    )
  }

  const replay = await getCommunityMessageReplay({
    db: deps.db,
    authorId: userId,
    channelId: target.channelId,
    clientNonce: nonce,
  })
  if (replay) {
    return Response.json(
      {
        state: "sent",
        seq: `#${replay.row.seq}`,
        deduped: true,
      },
      { status: 200 },
    )
  }

  const resolvedChannel = resolved.value.access?.channel
  const result = await createCommunityMessage(deps, {
    authorId: userId,
    authorKind: "human",
    target,
    body: { content },
    source: "web",
    clientNonce: nonce,
    skipNoncePrecheck: true,
    ...(resolvedChannel ? { resolvedChannel } : {}),
  })
  if (!result.ok) {
    return Response.json({ error: result.error }, { status: result.status })
  }
  return Response.json(
    {
      state: "sent",
      seq: `#${result.row.seq}`,
      deduped: result.deduped === true,
    },
    { status: 201 },
  )
}

async function sendBotAutomationMessage(
  deps: ApiDispatchDeps,
  botUserId: string,
  targetRef: string,
  content: string,
  nonce: string | undefined,
): Promise<Response> {
  const parsed = CommunityAgentSendRequestSchema.safeParse({
    channel: targetRef,
    content: { text: content },
    nonce,
  })
  if (!parsed.success) {
    return Response.json(
      { error: "invalid payload", details: flattenError(parsed.error) },
      { status: 400 },
    )
  }
  const body = parsed.data
  const resolved = await resolveMessageTarget(
    deps.db,
    botUserId,
    { ref: body.channel, createDmIfMissing: true, createThreadIfMissing: true, fanoutDeps: deps },
    "bot",
    "communicate",
  )
  if (!resolved.ok) {
    return Response.json(
      { error: resolved.error, ...(resolved.hint ? { hint: resolved.hint } : {}) },
      { status: resolved.status },
    )
  }
  const target = resolved.value.target
  const channelId = target.channelId
  const db: Database = deps.db

  const replay = await getCommunityMessageReplay({
    db,
    authorId: botUserId,
    channelId,
    clientNonce: body.nonce,
  })
  if (replay) {
    if (target.kind === "forum") {
      const created = await createMessageWithThread(deps, {
        authorId: botUserId,
        authorKind: "bot",
        parentChannelId: channelId,
        serverId: target.serverId,
        body: { content: body.content.text },
        clientNonce: body.nonce,
        source: "cli",
      })
      if (!created.ok) {
        return Response.json({ error: created.error }, { status: created.status })
      }
      return Response.json(
        {
          state: "sent",
          seq: `#${created.message.seq}`,
          deduped: created.deduped === true,
          threadId: created.thread.id,
        },
        { status: 200 },
      )
    }
    return Response.json(
      {
        state: "sent",
        seq: `#${replay.row.seq}`,
        deduped: true,
      },
      { status: 200 },
    )
  }

  if (target.kind === "thread") {
    const joined = await withD1Retry(
      () =>
        queries.communityThread.addThreadParticipant(db, {
          threadChannelId: channelId,
          userId: botUserId,
          source: PARTICIPANT_SOURCE.ADDED,
        }),
      { route: "community/messages:thread-auto-join" },
    )
    if (joined) {
      const recipients = await queries.communityThread.listThreadParticipantUserIds(db, channelId)
      void fanOutToUsers(deps, [...new Set(recipients)], {
        type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
        relation: "notify",
        present: true,
        serverId: target.serverId,
        channelId,
        userId: botUserId,
      })
    }
  }

  if (target.kind === "forum") {
    const created = await createMessageWithThread(deps, {
      authorId: botUserId,
      authorKind: "bot",
      parentChannelId: channelId,
      serverId: target.serverId,
      body: { content: body.content.text },
      clientNonce: body.nonce,
      skipNoncePrecheck: true,
      source: "cli",
    })
    if (!created.ok) {
      return Response.json({ error: created.error }, { status: created.status })
    }
    return Response.json(
      {
        state: "sent",
        seq: `#${created.message.seq}`,
        deduped: created.deduped === true,
        threadId: created.thread.id,
      },
      { status: 200 },
    )
  }

  const resolvedChannel = resolved.value.access?.channel
  const result = await createCommunityMessage(deps, {
    authorId: botUserId,
    authorKind: "bot",
    target,
    body: { content: body.content.text },
    source: "cli",
    clientNonce: body.nonce,
    skipNoncePrecheck: true,
    ...(resolvedChannel ? { resolvedChannel } : {}),
  })
  if (!result.ok) {
    return Response.json({ error: result.error }, { status: result.status })
  }
  return Response.json(
    {
      state: "sent",
      seq: `#${result.row.seq}`,
      deduped: result.deduped === true,
    },
    { status: 200 },
  )
}

export async function sendAutomationMessage(
  req: Request,
  ctx: ApiAutomationMessageContext,
): Promise<Response> {
  const [body, error] = await parseJsonWithSchema(req, AutomationMessageSendSchema)
  if (error) return error
  const db = getPrimaryDb(ctx.env.DB)
  let botId: string | undefined
  if (body.as !== "me") {
    const bot = await queries.automation.getOwnedBotByHandle(db, ctx.userId, body.as.slice(1))
    if (!bot) return Response.json({ error: "Bot not found" }, { status: 404 })
    const actor = await resolveOwnedBotActor(db, bot.id, ctx.userId)
    if (actor.kind === "error") return actor.response
    botId = actor.actor.botUserId
  }
  const denied = await ctx.beforeCreate()
  if (denied) return denied

  const deps: ApiDispatchDeps & { env: ApiAutomationMessageEnv } = {
    db,
    env: ctx.env,
    executionCtx: ctx.executionCtx,
  }
  return botId
    ? sendBotAutomationMessage(deps, botId, body.target, body.content, body.nonce)
    : sendHumanAutomationMessage(deps, ctx.userId, body.target, body.content, body.nonce)
}
