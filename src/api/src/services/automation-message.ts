import { AutomationMessageSendSchema, CommunityAgentSendRequestSchema, PARTICIPANT_SOURCE, WS_EVENTS } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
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

async function dispatchAutomationMessage(
  deps: ApiDispatchDeps & { env: ApiAutomationMessageEnv },
  input: {
    authorId: string
    authorKind: "human" | "bot"
    targetRef: string
    content: string
    nonce: string | undefined
  },
): Promise<Response> {
  const isBot = input.authorKind === "bot"
  let targetRef = input.targetRef
  let content = input.content
  let nonce = input.nonce

  if (nonce?.trim().toLowerCase().startsWith("srv:")) {
    return Response.json({ error: "Nonce prefix 'srv:' is reserved" }, { status: 400 })
  }

  if (isBot) {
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
    targetRef = parsed.data.channel
    content = parsed.data.content.text
    nonce = parsed.data.nonce
  } else {
    const rateLimit = await checkRateLimit(deps.env, "community:msgSend", input.authorId)
    if (!rateLimit.allowed) {
      return Response.json(
        { error: "rate limited" },
        { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } },
      )
    }
  }

  const resolved = await resolveMessageTarget(
    deps.db,
    input.authorId,
    { ref: targetRef, createDmIfMissing: true, createThreadIfMissing: true, fanoutDeps: deps },
    input.authorKind,
    "communicate",
  )
  if (!resolved.ok) {
    return Response.json(
      { error: resolved.error, ...(isBot && resolved.hint ? { hint: resolved.hint } : {}) },
      { status: resolved.status },
    )
  }

  const target = resolved.value.target
  if (target.kind === "work_thread") {
    return Response.json({ error: "Work threads are not accessible via automation" }, { status: 403 })
  }
  const source = isBot ? "cli" : "web"
  const createForumReply = async (
    forumTarget: Extract<typeof target, { kind: "forum" }>,
    skipNoncePrecheck: boolean,
  ): Promise<Response> => {
    const created = await createMessageWithThread(deps, {
      authorId: input.authorId,
      authorKind: input.authorKind,
      parentChannelId: forumTarget.channelId,
      serverId: forumTarget.serverId,
      body: { content },
      clientNonce: nonce,
      ...(skipNoncePrecheck ? { skipNoncePrecheck: true } : {}),
      source,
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
      { status: isBot || created.deduped ? 200 : 201 },
    )
  }

  if (!isBot && target.kind === "forum") {
    if (!content.trim()) {
      return Response.json({ error: "content is required" }, { status: 400 })
    }
    return createForumReply(target, false)
  }

  const replay = await getCommunityMessageReplay({
    db: deps.db,
    authorId: input.authorId,
    channelId: target.channelId,
    clientNonce: nonce,
  })
  if (replay) {
    if (!replay.ok) return Response.json({ error: replay.error }, { status: replay.status })
    if (isBot && target.kind === "forum") return createForumReply(target, false)
    return Response.json({ state: "sent", seq: `#${replay.row.seq}`, deduped: true }, { status: 200 })
  }

  if (isBot && target.kind === "thread") {
    const joined = await withD1Retry(
      () =>
        queries.communityThread.addThreadParticipant(deps.db, {
          threadChannelId: target.channelId,
          userId: input.authorId,
          source: PARTICIPANT_SOURCE.ADDED,
        }),
      { route: "community/messages:thread-auto-join" },
    )
    if (joined) {
      const recipients = await queries.communityThread.listThreadParticipantUserIds(
        deps.db,
        target.channelId,
      )
      void fanOutToUsers(deps, [...new Set(recipients)], {
        type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
        relation: "notify",
        present: true,
        serverId: target.serverId,
        channelId: target.channelId,
        userId: input.authorId,
      })
    }
  }

  if (target.kind === "forum") return createForumReply(target, true)

  const resolvedChannel = resolved.value.access?.channel
  const result = await createCommunityMessage(deps, {
    authorId: input.authorId,
    authorKind: input.authorKind,
    target,
    body: { content },
    source,
    clientNonce: nonce,
    skipNoncePrecheck: true,
    ...(resolvedChannel ? { resolvedChannel } : {}),
  })
  if (!result.ok) {
    return Response.json({ error: result.error }, { status: result.status })
  }
  return Response.json(
    { state: "sent", seq: `#${result.row.seq}`, deduped: result.deduped === true },
    { status: isBot ? 200 : 201 },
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

  return dispatchAutomationMessage(
    { db, env: ctx.env, executionCtx: ctx.executionCtx },
    {
      authorId: botId ?? ctx.userId,
      authorKind: botId ? "bot" : "human",
      targetRef: body.target,
      content: body.content,
      nonce: body.nonce,
    },
  )
}
