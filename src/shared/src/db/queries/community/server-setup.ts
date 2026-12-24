import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm"
import { nanoid } from "nanoid"
import type { Database } from "../.."
import { communityServerSetupRequest as requests } from "../../server-setup-schema"
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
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
import { createOrGetDM, getDMBetween } from "./dm"
import { createMessage } from "./message"
import { formatHandle, parseNameAndTag } from "../../../lib/discriminator"
import { slugify } from "../../../lib/slugify"
import { withUniqueDiscriminator } from "../user"
import { jsonTextSet } from "../json-set"
import { assertValidServerSetupTransition, canTransitionServerSetup } from "../../../community/state-machines"

export { ServerSetupError } from "../../../community/server-setup"

async function assertRequesterAndOwner(db: Database, ownerId: string, requesterId: string) {
  const owners = await db.select({
    id: user.id,
    name: user.name,
    discriminator: user.discriminator,
    image: user.image,
    avatarVersion: user.avatarVersion,
  })
    .from(user)
    .where(and(eq(user.id, ownerId), eq(user.isBot, false), isNull(user.deletedAt)))
    .limit(1)
  const owner = owners[0]
  if (!owner) {
    throw new ServerSetupError("REQUESTER_UNAVAILABLE", "Requesting bot or owner is unavailable", 409)
  }
  if (requesterId === ownerId) {
    return { requester: owner, owner }
  }
  const requesters = await db.select({
    id: user.id,
    name: user.name,
    discriminator: user.discriminator,
    image: user.image,
    avatarVersion: user.avatarVersion,
  })
    .from(user)
    .where(and(eq(user.id, requesterId), eq(user.ownerUserId, ownerId), eq(user.isBot, true), isNull(user.deletedAt)))
    .limit(1)
  const requester = requesters[0]
  if (!requester) {
    throw new ServerSetupError("REQUESTER_UNAVAILABLE", "Requesting bot or owner is unavailable", 409)
  }
  return { requester, owner }
}

async function resolveOwnedBots(db: Database, ownerId: string, handles: readonly string[]) {
  const ownedBots = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
    })
    .from(user)
    .where(and(eq(user.ownerUserId, ownerId), eq(user.isBot, true), isNull(user.deletedAt)))

  const byKey = new Map(ownedBots.map((bot) => [`${bot.name.toLowerCase()}#${bot.discriminator}`, bot]))
  const resolved = new Map<string, (typeof ownedBots)[number]>()

  for (const raw of handles) {
    const parsed = parseNameAndTag(raw)
    if (!parsed) {
      throw new ServerSetupError("INVALID_BOT_HANDLE", `Invalid bot handle: ${raw}`, 400, { handle: raw })
    }
    const key = `${parsed.name.toLowerCase()}#${parsed.discriminator}`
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
  owner: { id: string; name: string; discriminator: string; image: string | null; avatarVersion: number },
  requester: { id: string; name: string; discriminator: string; image: string | null; avatarVersion: number },
  resolvedBots: ReadonlyMap<string, { id: string; name: string; discriminator: string; image: string | null; avatarVersion: number }>,
): ServerSetupStoredSpec {
  const serverSlug = slugify(input.name)
  if (!serverSlug) {
    throw new ServerSetupError("INVALID_SERVER_NAME", "Server name must contain letters or numbers", 400, { field: "name" })
  }

  const memberMap = new Map<string, ServerSetupMemberPreview>()
  memberMap.set(owner.id, {
    userId: owner.id,
    name: owner.name,
    discriminator: owner.discriminator,
    image: owner.image,
    avatarVersion: owner.avatarVersion,
    isBot: false,
    isOwner: true,
  })
  if (requester.id !== owner.id) {
    memberMap.set(requester.id, {
      userId: requester.id,
      name: requester.name,
      discriminator: requester.discriminator,
      image: requester.image,
      avatarVersion: requester.avatarVersion,
      isBot: true,
    })
  }
  for (const bot of resolvedBots.values()) {
    if (!memberMap.has(bot.id)) {
      memberMap.set(bot.id, {
        userId: bot.id,
        name: bot.name,
        discriminator: bot.discriminator,
        image: bot.image,
        avatarVersion: bot.avatarVersion,
        isBot: true,
      })
    }
  }

  const seenCategoryNames = new Set<string>()
  const seenChannelSlugs = new Set<string>()
  const categories: ServerSetupStoredSpec["categories"] = []

  const normalizeChannel = (ch: { name: string; type?: "text" | "forum"; topic?: string; members?: string[] }, isPrivate: boolean) => {
    const slug = slugify(ch.name)
    if (!slug) {
      throw new ServerSetupError("INVALID_CHANNEL_NAME", `Invalid channel name: ${ch.name}`, 400, { field: "channels" })
    }
    const lower = slug.toLowerCase()
    if (seenChannelSlugs.has(lower)) {
      throw new ServerSetupError("DUPLICATE_CHANNEL_NAME", `Duplicate channel name: ${slug}`, 400, { field: "channels", channel: slug })
    }
    seenChannelSlugs.add(lower)

    let memberIds: string[] | undefined
    if (isPrivate) {
      if (ch.members && ch.members.length > 0) {
        const ids = new Set<string>([owner.id])
        for (const handle of ch.members) {
          const parsed = parseNameAndTag(handle)
          const key = parsed ? `${parsed.name.toLowerCase()}#${parsed.discriminator}` : ""
          const bot = resolvedBots.get(key)
          if (!bot) {
            throw new ServerSetupError("BOT_NOT_FOUND", `Owned bot not found: ${handle}`, 404, { handle })
          }
          ids.add(bot.id)
        }
        memberIds = [...ids]
      } else {
        memberIds = [...memberMap.keys()]
      }
    }

    return {
      name: slug,
      type: ch.type ?? "text",
      ...(ch.topic ? { topic: ch.topic } : {}),
      ...(memberIds ? { memberIds } : {}),
    }
  }

  const flatChannels = input.channels ?? []
  const inputCategories = input.categories ?? []

  if (flatChannels.length > 0) {
    seenCategoryNames.add("public")
    categories.push({
      name: "Public",
      private: false,
      channels: flatChannels.map((ch) => normalizeChannel(ch, false)),
    })
  }

  for (const cat of inputCategories) {
    const catName = cat.name.trim()
    const lowerCat = catName.toLowerCase()
    if (seenCategoryNames.has(lowerCat)) {
      throw new ServerSetupError("DUPLICATE_CATEGORY_NAME", `Duplicate category name: ${catName}`, 400, { field: "categories", category: catName })
    }
    seenCategoryNames.add(lowerCat)
    categories.push({
      name: catName,
      private: cat.private === true,
      channels: cat.channels.map((ch) => normalizeChannel(ch, cat.private === true)),
    })
  }

  if (categories.length === 0) {
    categories.push({
      name: "Public",
      private: false,
      channels: [{ name: "all", type: "text" }],
    })
  }

  return {
    name: input.name.trim(),
    slug: serverSlug,
    description: input.description ?? "",
    reason: input.reason.trim(),
    members: [...memberMap.values()],
    categories,
  }
}

export function projectServerSetupRequest(row: typeof requests.$inferSelect): ServerSetupPayload {
  return ServerSetupPayloadSchema.parse({
    requestId: row.id,
    status: row.status,
    requesterId: row.requesterId,
    ownerUserId: row.ownerId,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
    name: row.spec.name,
    description: row.spec.description,
    reason: row.spec.reason,
    members: row.spec.members,
    createdServer: row.result ?? null,
  })
}

export async function getServerSetupRequest(
  db: Database,
  requestId: string,
  scope: { ownerId: string } | { requesterId: string },
) {
  const rows = await db
    .select({ request: requests })
    .from(requests)
    .innerJoin(communityMessage, and(eq(communityMessage.id, requests.messageId), isNull(communityMessage.deletedAt)))
    .where(and(
      eq(requests.id, requestId),
      "ownerId" in scope ? eq(requests.ownerId, scope.ownerId) : eq(requests.requesterId, scope.requesterId),
    ))
    .limit(1)
  return rows[0]?.request ?? null
}

export async function submitServerSetupRequest(
  db: Database,
  ownerId: string,
  requesterId: string,
  input: ServerSetupSubmit,
  options?: { targetChannelId?: string },
) {
  const existing = await getServerSetupRequest(db, input.requestId, { requesterId })
  if (existing) {
    if (options?.targetChannelId && existing.channelId !== options.targetChannelId) {
      throw new ServerSetupError("REQUEST_ID_CONFLICT", "requestId already used in another channel", 409)
    }
    return { row: existing, isNew: false }
  }

  const { requester, owner } = await assertRequesterAndOwner(db, ownerId, requesterId)

  const allHandles = new Set<string>(input.bots ?? [])
  for (const cat of input.categories ?? []) {
    for (const ch of cat.channels) {
      for (const handle of ch.members ?? []) {
        allHandles.add(handle)
      }
    }
  }
  const { resolved } = await resolveOwnedBots(db, ownerId, [...allHandles])
  const spec = buildNormalizedSpec(input, owner, requester, resolved)

  let targetChannelId: string
  if (options?.targetChannelId) {
    const [chRows, ownerDm] = await Promise.all([
      db.select({ id: communityChannel.id, type: communityChannel.type, creatorId: communityChannel.creatorId, parentChannelId: communityChannel.parentChannelId, archived: communityChannel.archived })
        .from(communityChannel)
        .where(eq(communityChannel.id, options.targetChannelId))
        .limit(1),
      requesterId !== ownerId ? getDMBetween(db, ownerId, requesterId) : Promise.resolve(null),
    ])
    const candidate = chRows[0]
    const isOwnerWorkThread = candidate?.type === "work_thread" && candidate.creatorId === ownerId
    const isOwnerDmSidechat = Boolean(
      ownerDm
      && candidate?.type === "thread"
      && candidate.parentChannelId === ownerDm.id
      && !candidate.archived,
    )
    if (!isOwnerWorkThread && !isOwnerDmSidechat) {
      throw new ServerSetupError("INVALID_TARGET_CHANNEL", "Target channel is not an active sidechat thread", 403)
    }
    targetChannelId = candidate!.id
  } else {
    targetChannelId = (await createOrGetDM(db, { userId1: ownerId, userId2: requesterId })).id
  }
  const messageId = nanoid()
  const row: typeof requests.$inferInsert = {
    id: input.requestId,
    requesterId,
    ownerId,
    channelId: targetChannelId,
    messageId,
    status: "pending",
    spec,
    result: null,
    decisionNonce: null,
    createdAt: new Date().toISOString(),
    resolvedAt: null,
  }

  try {
    await createMessage(db, {
      id: messageId,
      authorId: requesterId,
      authorKind: "bot",
      channelId: targetChannelId,
      content: `Request to create server ${spec.name}`,
      type: "server_setup_request",
      clientNonce: `server-setup:${input.requestId}`,
      skipAuthorWatermark: requesterId === ownerId,
      extraStatements: [db.insert(requests).values(row)],
    })
  } catch (error) {
    const winner = await getServerSetupRequest(db, input.requestId, { requesterId })
    if (winner) {
      if (options?.targetChannelId && winner.channelId !== options.targetChannelId) {
        throw new ServerSetupError("REQUEST_ID_CONFLICT", "requestId already used in another channel", 409)
      }
      return { row: winner, isNew: false }
    }
    throw error
  }

  return { row: (await getServerSetupRequest(db, input.requestId, { requesterId }))!, isNew: true }
}

export async function decideServerSetupRequest(
  db: Database,
  ownerId: string,
  requestId: string,
  decision: "approve" | "decline",
) {
  const row = await getServerSetupRequest(db, requestId, { ownerId })
  if (!row) throw new ServerSetupError("REQUEST_NOT_FOUND", "Server setup request not found", 404)
  const targetStatus = decision === "decline" ? "declined" : "approved"
  if (!canTransitionServerSetup(row.status, targetStatus)) return { row, changed: false, joinedMembers: [] as Array<{ id: string; userId: string; name: string; discriminator: string; image: string | null; avatarVersion: number; role: string; joinedAt: string }> }
  assertValidServerSetupTransition("pending", targetStatus)

  const liveMessage = exists(
    db.select({ id: communityMessage.id }).from(communityMessage).where(and(eq(communityMessage.id, row.messageId), isNull(communityMessage.deletedAt))),
  )
  const pending = and(eq(requests.id, requestId), eq(requests.ownerId, ownerId), eq(requests.status, "pending"), liveMessage)
  const now = new Date().toISOString()

  if (decision === "decline") {
    const changed = await db
      .update(requests)
      .set({ status: "declined", resolvedAt: now })
      .where(pending)
      .returning({ id: requests.id })
    const latest = await getServerSetupRequest(db, requestId, { ownerId })
    if (!latest) throw new ServerSetupError("REQUEST_NOT_FOUND", "Server setup request not found", 404)
    return {
      row: latest,
      changed: changed.length > 0,
      joinedMembers: [],
    }
  }

  await assertRequesterAndOwner(db, ownerId, row.requesterId)

  const requestedBotIds = row.spec.members.filter((member) => member.isBot).map((member) => member.userId)
  const activeBots = requestedBotIds.length > 0
    ? await db
        .select({
          id: user.id,
          name: user.name,
          discriminator: user.discriminator,
          image: user.image,
          avatarVersion: user.avatarVersion,
        })
        .from(user)
        .where(and(
          inArray(user.id, jsonTextSet(db, requestedBotIds)),
          // Unary `+` keeps SQLite driving from the PRIMARY KEY `id IN (...)`
          // instead of scanning the secondary `(ownerUserId, isBot)` index.
          sql`+${user.ownerUserId} = ${ownerId}`,
          sql`+${user.isBot} = 1`,
          isNull(user.deletedAt),
        ))
    : []
  const activeBotById = new Map(activeBots.map((bot) => [bot.id, bot]))

  const [ownerUser] = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
    })
    .from(user)
    .where(and(eq(user.id, ownerId), eq(user.isBot, false), isNull(user.deletedAt)))
    .limit(1)
  if (!ownerUser) throw new ServerSetupError("REQUESTER_UNAVAILABLE", "Owner is unavailable", 409)

  const serverId = nanoid()
  const decisionNonce = nanoid()

  const categoryEntries = row.spec.categories.map((cat, categoryPosition) => {
    const categoryId = nanoid()
    const channels = cat.channels.map((ch, channelPosition) => ({
      id: nanoid(),
      categoryId,
      name: ch.name,
      type: ch.type,
      topic: ch.topic ?? "",
      position: channelPosition,
      private: cat.private,
      memberIds: cat.private
        ? [...new Set([ownerId, ...(ch.memberIds ?? []).filter((id) => id === ownerId || activeBotById.has(id))])]
        : [],
    }))
    return { id: categoryId, name: cat.name, position: categoryPosition, private: cat.private, channels }
  })

  const allChannels = categoryEntries.flatMap((cat) => cat.channels)
  const defaultChannel = allChannels.find((ch) => !ch.private) ?? allChannels[0]!

  const memberIdsToJoin = [
    { user: ownerUser, role: "owner" as const, memberId: nanoid() },
    ...activeBots.map((bot) => ({ user: bot, role: "member" as const, memberId: nanoid() })),
  ]

  try {
    return await withUniqueDiscriminator(
      db,
      { id: serverId, name: row.spec.slug },
      async (discriminator) => {
        const handle = formatHandle(row.spec.slug, discriminator)
        const createdChannels: ServerSetupCreatedChannel[] = allChannels.map((ch) => ({
          id: ch.id,
          name: ch.name,
          type: ch.type,
          ref: `/${handle}/${ch.name}`,
          visibility: ch.private ? "private" : "public",
        }))
        const createdResult: ServerSetupCreatedResult = {
          id: serverId,
          name: row.spec.slug,
          discriminator,
          handle,
          defaultChannelId: defaultChannel.id,
          channels: createdChannels,
        }

        const validOwner = exists(
          db.select({ id: user.id }).from(user).where(and(eq(user.id, ownerId), eq(user.isBot, false), isNull(user.deletedAt))),
        )
        const validRequester = row.requesterId === ownerId
          ? validOwner
          : exists(
              db.select({ id: user.id }).from(user).where(and(eq(user.id, row.requesterId), eq(user.ownerUserId, ownerId), eq(user.isBot, true), isNull(user.deletedAt))),
            )

        const claim = db
          .update(requests)
          .set({ status: "approved", result: createdResult, resolvedAt: now, decisionNonce })
          .where(and(pending, validOwner, validRequester))
          .returning({ id: requests.id })

        const claimed = exists(
          db.select({ id: requests.id }).from(requests).where(and(
            eq(requests.id, requestId),
            eq(requests.ownerId, ownerId),
            eq(requests.status, "approved"),
            eq(requests.decisionNonce, decisionNonce),
          )),
        )

        const statements = [
          claim,
          db.insert(communityServer).values({
            id: serverId,
            name: row.spec.slug,
            discriminator,
            description: row.spec.description,
            ownerId,
          }),
          ...categoryEntries.map((cat) =>
            db.insert(communityCategory).values({
              id: cat.id,
              serverId,
              name: cat.name,
              position: cat.position,
              private: cat.private ? 1 : 0,
              creatorId: cat.private ? ownerId : null,
            }),
          ),
          ...allChannels.map((ch) =>
            db.insert(communityChannel).values({
              id: ch.id,
              serverId,
              categoryId: ch.categoryId,
              name: ch.name,
              type: ch.type,
              topic: ch.topic,
              position: ch.position,
              creatorId: ch.private ? ownerId : null,
            }),
          ),
          ...allChannels.flatMap((ch) =>
            ch.memberIds.map((memberUserId) =>
              db.insert(communityChannelMember).values({
                channelId: ch.id,
                userId: memberUserId,
                relation: "access",
                source: "added",
                addedBy: ownerId,
              }),
            ),
          ),
          ...memberIdsToJoin.map((entry) =>
            db.insert(communityServerMember).values({
              id: entry.memberId,
              serverId,
              userId: entry.user.id,
              role: entry.role,
              joinedAt: now,
            }),
          ),
        ]

        // Verify the claim matched before running the full batch; if a concurrent
        // decision already won, D1 batch rolls back cleanly on FK/check or returns 0.
        // Guard server insertion so a lost race cannot insert an orphan server.
        const claimFirst = await db.batch([
          claim,
        ])
        if (claimFirst[0].length === 0) {
          const latest = await getServerSetupRequest(db, requestId, { ownerId })
          if (!latest) throw new ServerSetupError("REQUEST_NOT_FOUND", "Server setup request not found", 404)
          return {
            row: latest,
            changed: false,
            joinedMembers: [],
          }
        }

        try {
          await db.batch(statements.slice(1) as never)
        } catch (batchError) {
          // Roll back claim to pending if discriminator collision or transient D1 failure occurs
          await db
            .update(requests)
            .set({ status: "pending", result: null, resolvedAt: null, decisionNonce: null })
            .where(and(eq(requests.id, requestId), eq(requests.decisionNonce, decisionNonce), claimed))
          throw batchError
        }

        const latest = await getServerSetupRequest(db, requestId, { ownerId })
        if (!latest) throw new ServerSetupError("REQUEST_NOT_FOUND", "Server setup request not found", 404)
        return {
          row: latest,
          changed: true,
          joinedMembers: memberIdsToJoin.map((entry) => ({
            id: entry.memberId,
            userId: entry.user.id,
            name: entry.user.name,
            discriminator: entry.user.discriminator,
            image: entry.user.image,
            avatarVersion: entry.user.avatarVersion,
            role: entry.role,
            joinedAt: now,
          })),
        }
      },
      ["community_server.name", "community_server.discriminator"],
    )
  } catch (error) {
    const winner = await getServerSetupRequest(db, requestId, { ownerId })
    if (winner && winner.status !== "pending") {
      return { row: winner, changed: false, joinedMembers: [] }
    }
    throw error
  }
}

export async function hydrateServerSetupRequestsForDmMessages(
  db: Database,
  messageIds: string[],
  viewerId: string,
) {
  if (!messageIds.length) return new Map<string, ServerSetupPayload>()
  // Unary `+` keeps SQLite on the UNIQUE `message_id` index instead of running a
  // MULTI-INDEX OR scan across the viewer's full owner/requester request history.
  const rows = await db
    .select()
    .from(requests)
    .where(
      and(
        inArray(requests.messageId, jsonTextSet(db, messageIds)),
        or(sql`+${requests.ownerId} = ${viewerId}`, sql`+${requests.requesterId} = ${viewerId}`),
      ),
    )
  return new Map(rows.map((row) => [row.messageId, projectServerSetupRequest(row)]))
}
