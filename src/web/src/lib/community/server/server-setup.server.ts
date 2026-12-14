import { formatHandle, makeRuntimeConfig, resolveModelConfig, WS_EVENTS, type ServerSetupCreatedResult } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { nanoid } from "nanoid"
import { pushBotEventToMachine } from "../bots/bot-push"
import { broadcastToUserSafe, fanOutToServerMembers } from "./fanout.server"
import { canonicalUserImage } from "../storage"

export async function completeServerSetupApproval(
  env: Env,
  db: Database,
  ownerId: string,
  requesterId: string,
  created: ServerSetupCreatedResult,
  joinedMembers: readonly {
    id: string
    userId: string
    name: string
    discriminator: string
    image: string | null
    avatarVersion: number
    role: string
    joinedAt: string
  }[],
) {
  const botIds = joinedMembers.filter((member) => member.userId !== ownerId).map((member) => member.userId)
  const { onlineBotUserIds } = botIds.length > 0
    ? await queries.communityMachine.getBotPresenceStates(db, botIds)
    : { onlineBotUserIds: new Set<string>() }

  await Promise.allSettled([
    ...joinedMembers.map((member) =>
      fanOutToServerMembers(created.id, {
        type: WS_EVENTS.MEMBER_JOIN,
        serverId: created.id,
        online: member.userId === ownerId ? true : onlineBotUserIds.has(member.userId),
        member: {
          id: member.id,
          userId: member.userId,
          name: member.name,
          discriminator: member.discriminator,
          avatar: canonicalUserImage(member.userId, member.image, member.avatarVersion),
          avatarVersion: member.avatarVersion,
          role: member.role,
          joinedAt: member.joinedAt,
        },
      }),
    ),
    broadcastToUserSafe(ownerId, { type: WS_EVENTS.SERVER_RAIL_CHANGED }),
  ])

  if (requesterId !== ownerId) try {
    const wakeContext = await queries.communityBot.getBotWakeContext(db, requesterId)
    if (wakeContext.state === "ready") {
      const channelLines = created.channels.map((ch) => `- ${ch.ref} (${ch.type}, ${ch.visibility})`).join("\n")
      const prompt = [
        `Your owner approved creating server /${created.handle}.`,
        "",
        "Created channels:",
        channelLines,
        "",
        "You can now greet your owner or start work in the relevant channel(s).",
      ].join("\n")
      await pushBotEventToMachine(env, wakeContext.machineId, {
        type: "agent:event",
        agentId: requesterId,
        config: makeRuntimeConfig({
          runtime: wakeContext.runtime,
          model: resolveModelConfig(wakeContext.modelName),
          reasoningEffort: wakeContext.reasoningEffort ?? undefined,
          runtimeConfigRevision: wakeContext.runtimeConfigRevision,
          agentName: wakeContext.name,
          agentHandle: `@${formatHandle(wakeContext.name, wakeContext.discriminator)}`,
        }),
        launchId: nanoid(),
        prompt,
      })
    }
  } catch {
    // Best-effort wake; the server is already created and visible to the owner.
  }
}

export function serverSetupFailure(error: unknown, context: Record<string, unknown> = {}) {
  if (error instanceof queries.communityServerSetup.ServerSetupError) {
    return Response.json(
      { error: error.message, code: error.code, ...error.details, ...context },
      { status: error.status },
    )
  }
  throw error
}
