import { queries, type Database } from "@alook/shared/db"
import { ROLES, WS_EVENTS, isUniqueConstraintError, type CommunityMemberJoin } from "@alook/shared"
import { fanOutToServerMembers } from "./fanout.server"
import { canonicalUserImage } from "../storage"

type BotIdentity = {
  id: string
  name: string
  discriminator: string
  image: string | null
  avatarVersion: number
}

export async function ensureBotServerMember(
  db: Database,
  input: { serverId: string; bot: BotIdentity; online?: boolean; broadcastOnRace?: boolean },
) {
  let alreadyMember = false
  let row: Awaited<ReturnType<typeof queries.communityMember.addMember>> | null = null
  try {
    row = await queries.communityMember.addMember(db, {
      serverId: input.serverId,
      userId: input.bot.id,
      role: ROLES.MEMBER,
    })
  } catch (err: unknown) {
    if (!isUniqueConstraintError(err)) throw err
    alreadyMember = true
    row = await queries.communityMember.getMember(db, input.serverId, input.bot.id)
    if (!row) throw err
  }

  const online = input.online ?? await queries.communityMachine.isBotOnline(db, input.bot.id)
  const role = row.role ?? ROLES.MEMBER
  if (!alreadyMember || input.broadcastOnRace) {
    const memberEvent: CommunityMemberJoin = {
      type: WS_EVENTS.MEMBER_JOIN,
      serverId: input.serverId,
      online,
      member: {
        id: row.id,
        userId: row.userId,
        name: input.bot.name,
        discriminator: input.bot.discriminator,
        avatar: canonicalUserImage(input.bot.id, input.bot.image, input.bot.avatarVersion),
        avatarVersion: input.bot.avatarVersion,
        role,
        joinedAt: row.joinedAt,
      },
    }
    void fanOutToServerMembers(input.serverId, memberEvent)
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
  db: Database,
  input: { serverId: string; botId: string; ownerUserId: string },
) {
  const bot = await queries.communityBot.getBotOwnedBy(db, input.botId, input.ownerUserId)
  if (!bot) return { ok: false as const, status: 404 as const, error: "bot not found" }
  const bannedUserId = await queries.communityBan.findBannedUserIdInServer(
    db,
    input.serverId,
    input.botId,
    input.ownerUserId,
  )
  if (bannedUserId) {
    return {
      ok: false as const,
      status: 403 as const,
      error: bannedUserId === input.ownerUserId
        ? "You are banned from this server"
        : "This bot is banned from this server",
    }
  }
  return { ok: true as const, ...(await ensureBotServerMember(db, { serverId: input.serverId, bot })) }
}
