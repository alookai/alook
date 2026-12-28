import {
  formatHandle,
  isReservedServerName,
  isUniqueConstraintError,
  makeRuntimeConfig,
  MAX_SERVER_DESCRIPTION_LENGTH,
  MAX_SERVER_NAME_LENGTH,
  resolveModelConfig,
  ROLES,
  slugify,
  WS_EVENTS,
  type CommunityMemberJoin,
  type ServerSetupCreatedResult,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { projectMemberJoinMember } from "./actor-egress"
import { pushBotEventToMachine } from "./bot-push"
import { broadcastToUserSafe, fanOutToServerMembers, type ApiFanoutDeps } from "./fanout"
import { generateApiId } from "./member-dto"

export interface ApiBotIdentity {
  id: string
  name: string
  discriminator: string
  image: string | null
  avatarVersion: number
}

export interface ApiJoinedSetupMember {
  id: string
  userId: string
  name: string
  discriminator: string
  image: string | null
  avatarVersion: number
  role: string
  joinedAt: string
}

export async function createServerForUser(
  req: Request,
  deps: ApiFanoutDeps & {
    userId: string
    beforeCreate?: () => Promise<Response | null>
    onCreated?: (server: { id: string; name: string; discriminator: string }) => void
  },
): Promise<Response> {
  let body: { name?: unknown; description?: unknown }
  try {
    body = (await req.json()) as { name?: unknown; description?: unknown }
  } catch {
    return Response.json({ error: "invalid request body" }, { status: 400 })
  }

  if (!body || typeof body !== "object" || !body.name || typeof body.name !== "string") {
    return Response.json({ error: "name is required" }, { status: 400 })
  }
  const trimmed = body.name.trim()
  if (!trimmed || trimmed.length > MAX_SERVER_NAME_LENGTH) {
    return Response.json(
      { error: `name must be 1-${MAX_SERVER_NAME_LENGTH} characters` },
      { status: 400 },
    )
  }
  const name = slugify(trimmed)
  if (!name) {
    return Response.json({ error: "name is required" }, { status: 400 })
  }
  if (isReservedServerName(name)) {
    return Response.json({ error: `server name "${name}" is reserved` }, { status: 400 })
  }

  let description: string | undefined
  if (body.description !== undefined) {
    if (typeof body.description !== "string") {
      return Response.json({ error: "description must be a string" }, { status: 400 })
    }
    if (body.description.length > MAX_SERVER_DESCRIPTION_LENGTH) {
      return Response.json(
        { error: `description must be ≤ ${MAX_SERVER_DESCRIPTION_LENGTH} characters` },
        { status: 400 },
      )
    }
    description = body.description
  }

  const denied = await deps.beforeCreate?.()
  if (denied) return denied

  const { server, ownerMember } = await queries.communityServer.createServer(deps.db, {
    name,
    description,
    ownerId: deps.userId,
  })

  deps.onCreated?.(server)

  void fanOutToServerMembers(deps, server.id, {
    type: WS_EVENTS.MEMBER_JOIN,
    serverId: server.id,
    online: true,
    member: projectMemberJoinMember({
      id: ownerMember.id,
      userId: deps.userId,
      name: ownerMember.userName,
      discriminator: ownerMember.userDiscriminator,
      image: ownerMember.userImage,
      avatarVersion: ownerMember.userAvatarVersion,
      role: ROLES.OWNER,
      joinedAt: ownerMember.joinedAt,
      isBot: false,
    }),
  })

  return Response.json({ server }, { status: 201 })
}

export async function ensureBotServerMember(
  deps: ApiFanoutDeps,
  input: { serverId: string; bot: ApiBotIdentity; online?: boolean; broadcastOnRace?: boolean },
) {
  let alreadyMember = false
  let row: Awaited<ReturnType<typeof queries.communityMember.addMember>> | null = null
  try {
    row = await queries.communityMember.addMember(deps.db, {
      serverId: input.serverId,
      userId: input.bot.id,
      role: ROLES.MEMBER,
    })
  } catch (err: unknown) {
    if (!isUniqueConstraintError(err)) throw err
    alreadyMember = true
    row = await queries.communityMember.getMember(deps.db, input.serverId, input.bot.id)
    if (!row) throw err
  }

  const online = input.online ?? (await queries.communityMachine.isBotOnline(deps.db, input.bot.id))
  const role = row.role ?? ROLES.MEMBER
  if (!alreadyMember || input.broadcastOnRace) {
    const memberEvent: CommunityMemberJoin = {
      type: WS_EVENTS.MEMBER_JOIN,
      serverId: input.serverId,
      online,
      member: projectMemberJoinMember({
        id: row.id,
        userId: row.userId,
        name: input.bot.name,
        discriminator: input.bot.discriminator,
        image: input.bot.image,
        avatarVersion: input.bot.avatarVersion,
        role,
        joinedAt: row.joinedAt,
        isBot: true,
        ownerHideMyBots: row.hideMyBots,
      }),
    }
    void fanOutToServerMembers(deps, input.serverId, memberEvent)
  }

  return {
    alreadyMember,
    online,
    serverId: input.serverId,
    member: {
      ...row,
      role,
      userName: input.bot.name,
      userImage: input.bot.image,
      userAvatarVersion: input.bot.avatarVersion,
      discriminator: input.bot.discriminator,
    },
  }
}

export async function addOwnedBotToServer(
  deps: ApiFanoutDeps,
  input: { serverId: string; botId: string; ownerUserId: string },
) {
  const bot = await queries.communityBot.getBotOwnedBy(deps.db, input.botId, input.ownerUserId)
  if (!bot) return { ok: false as const, status: 404 as const, error: "bot not found" }
  const bannedUserId = await queries.communityBan.findBannedUserIdInServer(
    deps.db,
    input.serverId,
    input.botId,
    input.ownerUserId,
  )
  if (bannedUserId) {
    return {
      ok: false as const,
      status: 403 as const,
      error:
        bannedUserId === input.ownerUserId
          ? "You are banned from this server"
          : "This bot is banned from this server",
    }
  }
  return { ok: true as const, ...(await ensureBotServerMember(deps, { serverId: input.serverId, bot })) }
}

export async function completeServerSetupApproval(
  deps: ApiFanoutDeps,
  ownerId: string,
  requesterId: string,
  created: ServerSetupCreatedResult,
  joinedMembers: readonly ApiJoinedSetupMember[],
): Promise<void> {
  const botIds = joinedMembers
    .filter((member) => member.userId !== ownerId)
    .map((member) => member.userId)
  const { onlineBotUserIds } =
    botIds.length > 0
      ? await queries.communityMachine.getBotPresenceStates(deps.db, botIds)
      : { onlineBotUserIds: new Set<string>() }

  const fanoutTasks: Array<() => Promise<void>> = [
    ...joinedMembers.map(
      (member) => () =>
        fanOutToServerMembers(deps, created.id, {
          type: WS_EVENTS.MEMBER_JOIN,
          serverId: created.id,
          online: member.userId === ownerId ? true : onlineBotUserIds.has(member.userId),
          member: projectMemberJoinMember({
            id: member.id,
            userId: member.userId,
            name: member.name,
            discriminator: member.discriminator,
            image: member.image,
            avatarVersion: member.avatarVersion,
            role: member.role,
            joinedAt: member.joinedAt,
            isBot: member.userId !== ownerId,
            ownerHideMyBots: true,
          }),
        }),
    ),
    () => broadcastToUserSafe(deps, ownerId, { type: WS_EVENTS.SERVER_RAIL_CHANGED }),
  ]

  let next = 0
  await Promise.allSettled(
    Array.from({ length: Math.min(6, fanoutTasks.length) }, async () => {
      while (next < fanoutTasks.length) {
        const index = next++
        await fanoutTasks[index]!()
      }
    }),
  )

  try {
    const wakeContext = await queries.communityBot.getBotWakeContext(deps.db, requesterId)
    if (wakeContext.state === "ready") {
      const channelLines = created.channels
        .map((ch) => `- ${ch.ref} (${ch.type}, ${ch.visibility})`)
        .join("\n")
      const prompt = [
        `Your owner approved creating server /${created.handle}.`,
        "",
        "Created channels:",
        channelLines,
        "",
        "You can now greet your owner or start work in the relevant channel(s).",
      ].join("\n")
      await pushBotEventToMachine(deps.env, wakeContext.machineId, {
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
        launchId: generateApiId(),
        prompt,
      })
    }
  } catch {
    // Best-effort wake; the server is already created and visible to the owner.
  }
}

export function formatServerSetupFailure(
  error: unknown,
  context: Record<string, unknown> = {},
): Response {
  if (error instanceof queries.communityServerSetup.ServerSetupError) {
    return Response.json(
      { error: error.message, code: error.code, ...error.details, ...context },
      { status: error.status },
    )
  }
  throw error
}

function joinHandles(handles: string[]): string {
  if (handles.length <= 1) return handles[0] ?? ""
  if (handles.length === 2) return `${handles[0]} and ${handles[1]}`
  return `${handles.slice(0, -1).join(", ")}, and ${handles.at(-1)}`
}

export function onboardingGettingReadyMessage(teammateHandles: string[]): string {
  const teammates = joinHandles(teammateHandles)
  return `We’re getting settled in Alook${teammates ? ` with ${teammates}` : ""}. Give us a few seconds, then come back—we’ll be ready to start.`
}

export function onboardingPromptWithSpace(
  prompt: string,
  serverHandle: string,
  channelName: string,
  tasksChannelName: string,
): string {
  const serverRef = `/${serverHandle}`
  return [
    prompt,
    "",
    "## Your Alook space",
    "",
    `- Server: ${serverRef}`,
    `- Public channel: ${serverRef}/${channelName}`,
    `- Public tasks forum: ${serverRef}/${tasksChannelName}`,
  ].join("\n")
}
