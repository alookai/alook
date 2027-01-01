import { and, eq, inArray, isNull, sql } from "drizzle-orm"
import { nanoid } from "nanoid"
import type { Database } from "../.."
import { communityServerSetupRequest as requests } from "../../server-setup-schema"
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityServer,
  communityServerMember,
} from "../../community-schema"
import { user } from "../../schema"
import {
  ServerSetupError,
  ServerSetupPayloadSchema,
  type ServerSetupCreatedChannel,
  type ServerSetupCreatedResult,
  type ServerSetupMemberPreview,
  type ServerSetupPayload,
  type ServerSetupStoredSpec,
  type ServerSetupSubmit,
} from "../../../community/server-setup"
import { formatHandle, parseNameAndTag } from "../../../lib/discriminator"
import { slugify } from "../../../lib/slugify"
import { jsonTextSet } from "../json-set"
import { withUniqueDiscriminator } from "../user"
import { ACTOR_PREVIEW_COLUMNS, createOwnerApprovalOps, type OwnerApprovalActorRow } from "./owner-approval-kernel"

export { ServerSetupError } from "../../../community/server-setup"

type JoinedSetupMember = Omit<OwnerApprovalActorRow, "id"> & {
  id: string
  userId: string
  role: string
  joinedAt: string
}

const handleKey = (name: string, discriminator: string) => `${name.toLowerCase()}#${discriminator}`

export function projectServerSetupRequest(row: typeof requests.$inferSelect): ServerSetupPayload {
  return ServerSetupPayloadSchema.parse({
    requestId: row.id, status: row.status, requesterId: row.requesterId, ownerUserId: row.ownerId,
    createdAt: row.createdAt, resolvedAt: row.resolvedAt,
    name: row.spec.name, description: row.spec.description, reason: row.spec.reason,
    members: row.spec.members, createdServer: row.result ?? null,
  })
}

const ops = createOwnerApprovalOps({
  table: requests,
  entity: "server_setup",
  allowOwnerAsRequester: true,
  notFoundMessage: "Server setup request not found",
  ErrorClass: ServerSetupError,
  project: projectServerSetupRequest,
})

export const getServerSetupRequest = ops.get
export const hydrateServerSetupRequestsForDmMessages = ops.hydrate

function toMemberPreview(actor: OwnerApprovalActorRow, isBot: boolean, isOwner?: true): ServerSetupMemberPreview {
  return {
    userId: actor.id, name: actor.name, discriminator: actor.discriminator,
    image: actor.image, avatarVersion: actor.avatarVersion, isBot,
    ...(isOwner ? { isOwner: true } : {}),
  }
}

async function resolveOwnedBots(db: Database, ownerId: string, handles: readonly string[]) {
  const ownedBots = await db
    .select(ACTOR_PREVIEW_COLUMNS)
    .from(user)
    .where(and(eq(user.ownerUserId, ownerId), eq(user.isBot, true), isNull(user.deletedAt)))
  const byKey = new Map(ownedBots.map((bot) => [handleKey(bot.name, bot.discriminator), bot]))
  const resolved = new Map<string, OwnerApprovalActorRow>()
  for (const raw of handles) {
    const parsed = parseNameAndTag(raw)
    if (!parsed) throw new ServerSetupError("INVALID_BOT_HANDLE", `Invalid bot handle: ${raw}`, 400, { handle: raw })
    const key = handleKey(parsed.name, parsed.discriminator)
    const bot = byKey.get(key)
    if (!bot) {
      throw new ServerSetupError(
        "BOT_NOT_FOUND",
        `Owned bot not found: ${raw}. Server setup can only invite bots owned by your owner.`,
        404,
        { handle: raw },
      )
    }
    resolved.set(key, bot)
  }
  return { byKey, resolved }
}

function buildNormalizedSpec(
  input: ServerSetupSubmit,
  owner: OwnerApprovalActorRow,
  requester: OwnerApprovalActorRow,
  resolvedBots: ReadonlyMap<string, OwnerApprovalActorRow>,
): ServerSetupStoredSpec {
  const serverSlug = slugify(input.name)
  if (!serverSlug) {
    throw new ServerSetupError("INVALID_SERVER_NAME", "Server name must contain letters or numbers", 400, {
      field: "name",
    })
  }

  const memberMap = new Map<string, ServerSetupMemberPreview>([[owner.id, toMemberPreview(owner, false, true)]])
  if (requester.id !== owner.id) memberMap.set(requester.id, toMemberPreview(requester, true))
  for (const bot of resolvedBots.values()) {
    if (!memberMap.has(bot.id)) memberMap.set(bot.id, toMemberPreview(bot, true))
  }

  const seenCategoryNames = new Set<string>()
  const seenChannelSlugs = new Set<string>()
  const categories: ServerSetupStoredSpec["categories"] = []

  const normalizeChannel = (
    ch: { name: string; type?: "text" | "forum"; topic?: string; members?: string[] },
    isPrivate: boolean,
  ) => {
    const slug = slugify(ch.name)
    if (!slug) {
      throw new ServerSetupError("INVALID_CHANNEL_NAME", `Invalid channel name: ${ch.name}`, 400, { field: "channels" })
    }
    const lower = slug.toLowerCase()
    if (seenChannelSlugs.has(lower)) {
      throw new ServerSetupError("DUPLICATE_CHANNEL_NAME", `Duplicate channel name: ${slug}`, 400, {
        field: "channels", channel: slug,
      })
    }
    seenChannelSlugs.add(lower)

    let memberIds: string[] | undefined
    if (isPrivate) {
      if (ch.members?.length) {
        const ids = new Set<string>([owner.id])
        for (const handle of ch.members) {
          const parsed = parseNameAndTag(handle)
          const bot = resolvedBots.get(parsed ? handleKey(parsed.name, parsed.discriminator) : "")
          if (!bot) throw new ServerSetupError("BOT_NOT_FOUND", `Owned bot not found: ${handle}`, 404, { handle })
          ids.add(bot.id)
        }
        memberIds = [...ids]
      } else {
        memberIds = [...memberMap.keys()]
      }
    }
    return {
      name: slug, type: ch.type ?? "text",
      ...(ch.topic ? { topic: ch.topic } : {}),
      ...(memberIds ? { memberIds } : {}),
    }
  }

  const flatChannels = input.channels ?? []
  if (flatChannels.length > 0) {
    seenCategoryNames.add("public")
    categories.push({ name: "Public", private: false, channels: flatChannels.map((ch) => normalizeChannel(ch, false)) })
  }

  for (const cat of input.categories ?? []) {
    const catName = cat.name.trim()
    const lowerCat = catName.toLowerCase()
    if (seenCategoryNames.has(lowerCat)) {
      throw new ServerSetupError("DUPLICATE_CATEGORY_NAME", `Duplicate category name: ${catName}`, 400, {
        field: "categories", category: catName,
      })
    }
    seenCategoryNames.add(lowerCat)
    categories.push({
      name: catName, private: cat.private === true,
      channels: cat.channels.map((ch) => normalizeChannel(ch, cat.private === true)),
    })
  }

  if (categories.length === 0) {
    categories.push({ name: "Public", private: false, channels: [{ name: "all", type: "text" }] })
  }

  return {
    name: input.name.trim(), slug: serverSlug, description: input.description ?? "",
    reason: input.reason.trim(), members: [...memberMap.values()], categories,
  }
}

export function submitServerSetupRequest(
  db: Database,
  ownerId: string,
  requesterId: string,
  input: ServerSetupSubmit,
) {
  return ops.submit(db, {
    ownerId, requesterId, requestId: input.requestId, targetChannelId: input.targetChannelId,
    targetMode: "dm_or_thread", messageType: "server_setup_request", clientNoncePrefix: "server-setup",
    authorKind: "bot",
    prepare: async ({ owner, requester }) => {
      const allHandles = new Set<string>(input.bots ?? [])
      for (const cat of input.categories ?? []) {
        for (const ch of cat.channels) for (const handle of ch.members ?? []) allHandles.add(handle)
      }
      const { resolved } = await resolveOwnedBots(db, ownerId, [...allHandles])
      return buildNormalizedSpec(input, owner, requester, resolved)
    },
    buildRow: (base, spec) => ({ ...base, spec, result: null }),
    summarize: (spec) => `Request to create server ${spec.name}`,
  })
}

export async function decideServerSetupRequest(
  db: Database,
  ownerId: string,
  requestId: string,
  decision: "approve" | "decline",
): Promise<{ row: typeof requests.$inferSelect; changed: boolean; joinedMembers: JoinedSetupMember[] }> {
  if (decision === "decline") return { ...(await ops.decline(db, ownerId, requestId)), joinedMembers: [] }

  const claimed = await ops.claim(db, ownerId, requestId)
  if (claimed.kind === "already_decided") return { row: claimed.row, changed: false, joinedMembers: [] }

  const { row, decisionNonce, actors } = claimed
  try {
    const requestedBotIds = row.spec.members.filter((m) => m.isBot).map((m) => m.userId)
    const activeBots = requestedBotIds.length
      ? await db
          .select(ACTOR_PREVIEW_COLUMNS)
          .from(user)
          .where(
            and(
              inArray(user.id, jsonTextSet(db, requestedBotIds)),
              // Unary `+` keeps SQLite driving from the PRIMARY KEY `id IN (...)`
              // instead of scanning the secondary `(ownerUserId, isBot)` index.
              sql`+${user.ownerUserId} = ${ownerId}`,
              sql`+${user.isBot} = 1`,
              isNull(user.deletedAt),
            ),
          )
      : []
    const activeBotById = new Map(activeBots.map((bot) => [bot.id, bot]))
    const now = new Date().toISOString()
    const serverId = nanoid()

    const categoryEntries = row.spec.categories.map((cat, categoryPosition) => {
      const categoryId = nanoid()
      const channels = cat.channels.map((ch, channelPosition) => ({
        id: nanoid(), categoryId, name: ch.name, type: ch.type, topic: ch.topic ?? "",
        position: channelPosition, private: cat.private,
        memberIds: cat.private
          ? [...new Set([ownerId, ...(ch.memberIds ?? []).filter((id) => id === ownerId || activeBotById.has(id))])]
          : [],
      }))
      return { id: categoryId, name: cat.name, position: categoryPosition, private: cat.private, channels }
    })

    const allChannels = categoryEntries.flatMap((cat) => cat.channels)
    const defaultChannel = allChannels.find((ch) => !ch.private) ?? allChannels[0]!
    const memberIdsToJoin = [
      { user: actors.owner, role: "owner" as const, memberId: nanoid() },
      ...activeBots.map((bot) => ({ user: bot, role: "member" as const, memberId: nanoid() })),
    ]
    const finalizedGuard = ops.approvedGuard(db, ownerId, requestId, decisionNonce)

    return await withUniqueDiscriminator(
      db,
      { id: serverId, name: row.spec.slug },
      async (discriminator) => {
        const handle = formatHandle(row.spec.slug, discriminator)
        const createdChannels: ServerSetupCreatedChannel[] = allChannels.map((ch) => ({
          id: ch.id, name: ch.name, type: ch.type,
          ref: `/${handle}/${ch.name}`, visibility: ch.private ? "private" : "public",
        }))
        const createdResult: ServerSetupCreatedResult = {
          id: serverId, name: row.spec.slug, discriminator, handle,
          defaultChannelId: defaultChannel.id, channels: createdChannels,
        }

        // Commit finalize (with live-message guard) FIRST and gate community_server.name
        // (NOT NULL) on the finalized row so a concurrent DM soft-delete aborts the batch
        // with zero orphan server/channel/member rows.
        const results = await db.batch([
          ops.buildFinalize(db, ownerId, requestId, decisionNonce, createdResult, now, row.messageId),
          db.insert(communityServer).values({
            id: serverId,
            name: sql<string>`CASE WHEN ${finalizedGuard} THEN ${row.spec.slug} ELSE NULL END`,
            discriminator, description: row.spec.description, ownerId,
          }),
          ...categoryEntries.map((cat) =>
            db.insert(communityCategory).values({
              id: cat.id, serverId, name: cat.name, position: cat.position,
              private: cat.private ? 1 : 0, creatorId: cat.private ? ownerId : null,
            }),
          ),
          ...allChannels.map((ch) =>
            db.insert(communityChannel).values({
              id: ch.id, serverId, categoryId: ch.categoryId, name: ch.name, type: ch.type,
              topic: ch.topic, position: ch.position, creatorId: ch.private ? ownerId : null,
            }),
          ),
          ...allChannels.flatMap((ch) =>
            ch.memberIds.map((memberUserId) =>
              db.insert(communityChannelMember).values({
                channelId: ch.id, userId: memberUserId, relation: "access", source: "added", addedBy: ownerId,
              }),
            ),
          ),
          ...memberIdsToJoin.map((entry) =>
            db.insert(communityServerMember).values({
              id: entry.memberId, serverId, userId: entry.user.id, role: entry.role, joinedAt: now,
            }),
          ),
        ] as never)

        const latest = await ops.get(db, requestId, { ownerId })
        if (!latest) throw new ServerSetupError("REQUEST_NOT_FOUND", "Server setup request not found", 404)
        const changed = ((results as unknown as Array<Array<{ id: string }>>)[0] ?? []).length > 0
        return {
          row: latest,
          changed,
          joinedMembers: changed
            ? memberIdsToJoin.map((entry) => ({
                id: entry.memberId, userId: entry.user.id, name: entry.user.name,
                discriminator: entry.user.discriminator, image: entry.user.image,
                avatarVersion: entry.user.avatarVersion, role: entry.role, joinedAt: now,
              }))
            : [],
        }
      },
      ["community_server.name", "community_server.discriminator"],
    )
  } catch (error) {
    try {
      await ops.release(db, ownerId, requestId, decisionNonce)
    } catch {
      // Best-effort lease release; never mask the root error.
    }
    const winner = await ops.get(db, requestId, { ownerId })
    if (!winner) throw new ServerSetupError("REQUEST_NOT_FOUND", "Server setup request not found", 404)
    if (winner.status !== "pending") return { row: winner, changed: false, joinedMembers: [] }
    throw error
  }
}
