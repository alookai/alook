import {
  AutomationMessageSentSchema,
  AutomationSetupInputSchema,
  AutomationSetupResultSchema,
  formatHandle,
  ROLES,
  WS_EVENTS,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { z } from "zod"
import type { ApiAutomationSetupPermission } from "../types"
import { apiErrorResponse } from "./api-error"
import { sendAutomationMessage, type ApiAutomationMessageEnv } from "./automation-message"
import { parseJsonWithSchema } from "./bot-creation"
import { getPrimaryDb } from "./db"
import {
  broadcastDeliveriesSafe,
  fanOutToServerMembers,
  fanOutToUsers,
  type ApiFanoutDeps,
} from "./fanout"
import { projectMemberJoinMember } from "./actor-egress"
import { createServerForUser } from "./server-domain"

const ServerReceiptSchema = z.object({
  server: z.object({
    id: z.string(),
    name: z.string(),
    discriminator: z.string(),
  }),
})

export interface ApiAutomationSetupRunnerContext {
  env: ApiAutomationMessageEnv
  executionCtx?: ApiFanoutDeps["executionCtx"]
  userId: string
  beforeAction: (permission: ApiAutomationSetupPermission) => Promise<Response | null>
}

export async function runAutomationSetup(
  req: Request,
  ctx: ApiAutomationSetupRunnerContext,
): Promise<Response> {
  const [input, error] = await parseJsonWithSchema(req, AutomationSetupInputSchema)
  if (error) return error
  const db = getPrimaryDb(ctx.env.DB)
  const fanoutDeps: ApiFanoutDeps = {
    db,
    env: ctx.env,
    executionCtx: ctx.executionCtx,
  }
  let createdServer: { id: string; handle: string } | undefined
  const makeSubRequest = (body: unknown) =>
    new Request(req.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  const requireSuccess = async (response: Response) => {
    if (!response.ok) throw response
    return response.json()
  }

  try {
    const bots: Array<{ id: string; handle: string }> = []
    for (const handle of input.bots) {
      const bot = await queries.automation.getOwnedBotByHandle(db, ctx.userId, handle)
      if (!bot) throw apiErrorResponse(404, "bot_not_found", "Owned bot not found")
      bots.push({ id: bot.id, handle })
    }

    const serverResponse = await createServerForUser(makeSubRequest(input.server), {
      ...fanoutDeps,
      userId: ctx.userId,
      beforeCreate: () => ctx.beforeAction("server.create"),
      onCreated: (server) => {
        createdServer = {
          id: server.id,
          handle: formatHandle(server.name, server.discriminator),
        }
      },
    })
    const { server } = ServerReceiptSchema.parse(await requireSuccess(serverResponse))

    for (const bot of bots) {
      const denied = await ctx.beforeAction("server.invite")
      if (denied) throw denied
      const owned = await queries.communityBot.getBotOwnedBy(db, bot.id, ctx.userId)
      if (!owned) throw apiErrorResponse(404, "bot_not_found", "Owned bot not found")
      bot.handle = formatHandle(owned.name, owned.discriminator)
      const member = await queries.communityMember.addMember(db, {
        serverId: server.id,
        userId: bot.id,
      })
      const botOnline = await queries.communityMachine.isBotOnline(db, bot.id)
      await fanOutToServerMembers(fanoutDeps, server.id, {
        type: WS_EVENTS.MEMBER_JOIN,
        serverId: server.id,
        online: botOnline,
        member: projectMemberJoinMember({
          id: member.id,
          userId: bot.id,
          name: owned.name,
          discriminator: owned.discriminator,
          image: owned.image,
          avatarVersion: owned.avatarVersion,
          role: ROLES.MEMBER,
          joinedAt: member.joinedAt,
          isBot: true,
          ownerHideMyBots: member.hideMyBots,
        }),
      })
    }

    const serverHandle = formatHandle(server.name, server.discriminator)
    const target = `/${serverHandle}/all`
    const messageResponse = await sendAutomationMessage(
      makeSubRequest({
        target,
        as: "me",
        nonce: crypto.randomUUID(),
        content: `${bots.map((bot) => `@${bot.handle}`).join(" ")}\n\n${input.firstTask}`,
      }),
      {
        env: ctx.env,
        executionCtx: ctx.executionCtx,
        userId: ctx.userId,
        beforeCreate: () => ctx.beforeAction("message.send"),
      },
    )
    const sent = AutomationMessageSentSchema.parse(await requireSuccess(messageResponse))

    return Response.json(
      AutomationSetupResultSchema.parse({
        state: "sent",
        server: {
          handle: serverHandle,
          channel: target,
          url: `${new URL(req.url).origin}/c/channels/${encodeURIComponent(server.id)}`,
        },
        bots: bots.map((bot) => bot.handle),
        message: { seq: sent.seq },
      }),
      { status: 200 },
    )
  } catch (failure) {
    let remainingServer: string | undefined
    if (createdServer) {
      try {
        const recipients = await queries.communityMember.listMemberUserIds(db, createdServer.id)
        const deleted = await queries.communityDeleteMedia.deleteServerWithMedia(db, {
          serverId: createdServer.id,
          ownerId: ctx.userId,
        })
        await Promise.allSettled([
          fanOutToUsers(fanoutDeps, recipients, {
            type: WS_EVENTS.SERVER_DELETE,
            serverId: createdServer.id,
          }),
          broadcastDeliveriesSafe(
            fanoutDeps,
            deleted.readStateRevisions.map((revision) => ({
              userId: revision.userId,
              event: {
                type: WS_EVENTS.READ_STATE_ADVANCED,
                revision: revision.revision,
                inboxChanged: true,
              },
            })),
          ),
        ])
      } catch {
        remainingServer = createdServer.handle
      }
    }
    let detail: Record<string, unknown> = {
      error: "Setup outcome is unknown; check the server and its bot membership before another attempt",
      code: "SETUP_OUTCOME_UNKNOWN",
    }
    if (failure instanceof Response) {
      try {
        detail = (await failure.json()) as Record<string, unknown>
      } catch {
        // Keep default detail payload when failure response is not JSON.
      }
    }
    const headers: Record<string, string> = {}
    if (failure instanceof Response && failure.headers.has("Retry-After")) {
      headers["Retry-After"] = failure.headers.get("Retry-After")!
    }
    return Response.json(
      {
        ...detail,
        cleanup: remainingServer
          ? "incomplete"
          : failure instanceof Response
            ? "complete"
            : "unknown",
        ...(remainingServer ? { remaining: { server: remainingServer } } : {}),
        hint: remainingServer
          ? "Inspect the remaining server before another setup attempt"
          : "If the command response was not received, check the server and its bot membership before running setup again",
      },
      {
        status: failure instanceof Response ? failure.status : 503,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      },
    )
  }
}
