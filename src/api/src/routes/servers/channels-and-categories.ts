import {
  BUSINESS_SCHEMA_VERSION,
  channelReorderRequestSchema,
  CommunityCategoryResourceSchema,
  communityChannelResourceFromStorage,
  CommunityForumSidebarChannelSummarySchema,
  CommunityForumSidebarEnvelopeSchema,
  compareAsciiSqliteBinary,
  DM_SERVER,
  FORUM_SIDEBAR_ACTIVE_WITHIN,
  FORUM_SIDEBAR_ACTIVITY_WINDOW_MS,
  FORUM_SIDEBAR_MAX_PER_PARENT,
  GROUP_SERVER,
  isUniqueConstraintError,
  MAX_CATEGORIES_PER_SERVER,
  MAX_CATEGORY_NAME_LENGTH,
  parseNameAndTag,
  readBoundedJsonRequest,
  WS_EVENTS,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import { apiErrorResponse } from "../../services/api-error"
import { readCommunityResourceBundle } from "../../services/attention-resources"
import { getDb, getPrimaryDb } from "../../services/db"
import { fanOutToServerMembers } from "../../services/fanout"
import { buildDmChannelGroups, buildGroupDmChannelGroups, buildServerChannelGroups, listChildThreadsForCli, parseCliChannelListLimit } from "../../services/list-channels"
import { supportsSidebarThreads } from "../../services/member-dto"
import { requireServerMember, resolveBotServerCreateTarget } from "../../services/permissions"
import { checkRateLimit } from "../../services/rate-limit"
import type { AppEnv } from "../../types"
import {
  formatFollowingBotsByChannel,
  makeFanoutDeps,
  parseJsonBody,
  parseValidatedJsonBody,
  rejectBotResponse,
  resolveServerAdminPrimary,
  resolveServerMemberRead,
} from "../route-helpers"

const SIDEBAR_QUERY_KEYS = [
  "type",
  "parentType",
  "participating",
  "activeWithin",
  "limitPerParent",
  "retainId",
  "include",
] as const

const StrippedCommunityCategoryResourceSchema = CommunityCategoryResourceSchema.strip()
const StrippedForumSidebarChannelSummarySchema = CommunityForumSidebarChannelSummarySchema.strip()

async function requireOwnedCategoryAdmin(c: Context<AppEnv>) {
  const categoryId = c.req.param("catId")
  if (!categoryId) {
    return [null, apiErrorResponse(400, "invalid_request", "missing params")] as const
  }
  const [ctx, err] = await resolveServerAdminPrimary(c, { missingError: "missing params" })
  if (err) return [null, err] as const
  const category = await queries.communityCategory.getCategory(ctx.db, categoryId)
  if (!category || category.serverId !== ctx.serverId) {
    return [null, apiErrorResponse(404, "category_not_found", "category not found")] as const
  }
  return [{ serverId: ctx.serverId, categoryId, db: ctx.db, category }, null] as const
}

export const serverChannelsAndCategoriesRoutes = new Hono<AppEnv>()
  .get("/:id/categories", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveServerMemberRead(c)
    if (err) return err
    const categories = await withD1Retry(
      () => queries.communityCategory.listServerCategoryRows(ctx.db, ctx.serverId),
      { route: "community/servers/categories:list" },
    )
    return c.json(
      {
        categories: categories.map((row) =>
          StrippedCommunityCategoryResourceSchema.parse({ ...row, private: Boolean(row.private) }),
        ),
      },
      200,
    )
  })
  .post("/:id/categories", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind === "bot" && (!actor.ownerUserId || actor.ownerUserId === actor.userId)) {
      return apiError(c, 403, "admin_permission_required", "admin permission required")
    }
    const creatorId = actor.kind === "bot" ? actor.ownerUserId : actor.userId
    const rate = await checkRateLimit(c.env, "community:spaceCreate", creatorId)
    if (!rate.allowed) {
      return apiErrorResponse(
        429,
        "rate_limited",
        "Too many category or channel creations. Please try again later.",
        undefined,
        { "Retry-After": String(rate.retryAfterSec) },
      )
    }

    let serverId: string
    let db: ReturnType<typeof getPrimaryDb>
    let resolvedServerHandle: string | undefined

    if (actor.kind === "bot") {
      const pathServerId = c.req.param("id")
      if (!pathServerId) return apiError(c, 400, "invalid_request", "missing server id")
      db = getPrimaryDb(c.env.DB)
      const isResolve = pathServerId === "resolve"
      if (isResolve && !c.req.query("server")?.trim()) {
        return apiError(c, 400, "invalid_request", "missing server query param")
      }
      const target = await resolveBotServerCreateTarget(db, {
        ...(isResolve ? { serverHandle: c.req.query("server") } : { serverId: pathServerId }),
        botUserId: actor.userId,
        ownerUserId: actor.ownerUserId,
      })
      if (!target.ok) return c.json({ error: target.error }, target.status)
      serverId = target.serverId
      resolvedServerHandle = target.serverHandle
    } else {
      const [ctx, err] = await resolveServerAdminPrimary(c, { userId: actor.userId })
      if (err) return err
      serverId = ctx.serverId
      db = ctx.db
    }

    const raw = await readBoundedJsonRequest(c.req.raw, 64 * 1024)
    if (!raw.ok) {
      if (raw.reason === "oversized") {
        await c.req.raw.body?.cancel?.().catch(() => undefined)
        return apiError(c, 413, "payload_too_large", "request body too large")
      }
      return apiError(c, 400, "invalid_request", "invalid request body")
    }
    if (!raw.value || typeof raw.value !== "object" || Array.isArray(raw.value)) {
      return apiError(c, 400, "invalid_request", "invalid request body")
    }
    const body = raw.value as { name?: unknown; private?: unknown }

    if (!body.name || typeof body.name !== "string") {
      return apiError(c, 400, "category_name_required", "name is required")
    }
    const name = body.name.trim()
    if (!name || name.length > MAX_CATEGORY_NAME_LENGTH) {
      return apiError(
        c,
        400,
        "category_name_length",
        `name must be 1-${MAX_CATEGORY_NAME_LENGTH} characters`,
        { max: MAX_CATEGORY_NAME_LENGTH },
      )
    }
    if (body.private !== undefined && typeof body.private !== "boolean") {
      return apiError(c, 400, "invalid_request", "private must be a boolean")
    }

    const categoryCount = await queries.communityCategory.countServerCategories(db, serverId)
    if (categoryCount >= MAX_CATEGORIES_PER_SERVER) {
      return apiError(
        c,
        409,
        "category_limit_reached",
        `category limit reached (max ${MAX_CATEGORIES_PER_SERVER} per server)`,
        { max: MAX_CATEGORIES_PER_SERVER },
      )
    }

    let row
    try {
      row = await queries.communityCategory.createCategory(db, {
        serverId,
        name,
        private: body.private,
        creatorId,
      })
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return apiError(c, 409, "category_name_exists", "a category with this name already exists")
      }
      throw err
    }

    const category = StrippedCommunityCategoryResourceSchema.parse({
      ...row,
      private: Boolean(row.private),
    })

    void fanOutToServerMembers(makeFanoutDeps(c, db), serverId, {
      type: WS_EVENTS.CATEGORY_CREATE,
      serverId,
      category,
    })

    recordAnalyticsEvent(c.env, {
      kind: "feature",
      name: "category.create",
      actorId: creatorId,
      surface: actor.kind === "bot" ? "bot_cli" : "server",
      target: category.private ? "private" : "public",
      outcome: "ok",
    })

    return c.json(
      resolvedServerHandle ? { category, server: resolvedServerHandle } : { category },
      201,
    )
  })
  .patch("/:id/categories/reorder", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveServerAdminPrimary(c)
    if (err) return err
    const { serverId, db } = ctx

    const [body, bodyErr] = await parseJsonBody<{ categoryIds?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    if (
      !Array.isArray(body.categoryIds)
      || body.categoryIds.length === 0
      || !body.categoryIds.every((id): id is string => typeof id === "string")
    ) {
      return apiError(c, 400, "invalid_request", "categoryIds must be a non-empty array")
    }
    const categoryIds = body.categoryIds
    const unique = new Set(categoryIds)
    if (unique.size !== categoryIds.length) {
      return apiError(c, 400, "invalid_request", "categoryIds must be unique")
    }

    const categories = await queries.communityCategory.getCategoriesByIds(db, categoryIds)
    if (categories.length !== categoryIds.length) {
      return apiError(c, 404, "category_not_found", "one or more categories not found")
    }
    if (categories.some((cat) => cat.serverId !== serverId)) {
      return apiError(c, 400, "category_wrong_server", "category does not belong to this server")
    }

    const updated = await queries.communityCategory.reorderCategories(db, serverId, categoryIds)
    if (updated.length !== categoryIds.length) {
      return apiError(c, 409, "category_order_conflict", "category order changed concurrently")
    }

    await fanOutToServerMembers(makeFanoutDeps(c, db), serverId, {
      type: WS_EVENTS.CATEGORY_REORDER,
      serverId,
      categories: categoryIds.map((id, i) => ({ id, position: i })),
    })

    return c.json({ ok: true }, 200)
  })
  .patch("/:id/categories/:catId", requireHumanAuth(), async (c) => {
    const [ctx, err] = await requireOwnedCategoryAdmin(c)
    if (err) return err
    const { serverId, categoryId, db } = ctx

    const [body, bodyErr] = await parseJsonBody<{ name?: unknown }>(c.req.raw)
    if (bodyErr) return bodyErr

    const changes: { name?: string } = {}
    if (body.name !== undefined) {
      if (typeof body.name !== "string") {
        return apiError(c, 400, "invalid_category_name", "name must be a string")
      }
      const trimmed = body.name.trim()
      if (!trimmed || trimmed.length > MAX_CATEGORY_NAME_LENGTH) {
        return apiError(
          c,
          400,
          "category_name_length",
          `name must be 1-${MAX_CATEGORY_NAME_LENGTH} characters`,
          { max: MAX_CATEGORY_NAME_LENGTH },
        )
      }
      changes.name = trimmed
    }

    if (Object.keys(changes).length === 0) {
      return apiError(c, 400, "no_changes_provided", "no changes provided")
    }

    let updated
    try {
      updated = await queries.communityCategory.updateCategory(db, categoryId, changes)
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return apiError(c, 409, "category_name_exists", "a category with this name already exists")
      }
      throw err
    }
    if (!updated) return apiError(c, 404, "category_not_found", "category not found")

    await fanOutToServerMembers(makeFanoutDeps(c, db), serverId, {
      type: WS_EVENTS.CATEGORY_UPDATE,
      serverId,
      categoryId,
      changes,
    })

    return c.json(updated, 200)
  })
  .delete("/:id/categories/:catId", requireHumanAuth(), async (c) => {
    const [ctx, err] = await requireOwnedCategoryAdmin(c)
    if (err) return err
    const { serverId, categoryId, db } = ctx

    const hasChannels = await queries.communityCategory.hasChannels(db, categoryId)
    if (hasChannels) {
      return apiError(c, 409, "category_not_empty", "Move or delete its channels first")
    }

    const deleted = await queries.communityCategory.deleteCategory(db, categoryId)
    if (!deleted) return apiError(c, 404, "category_not_found", "category not found")

    await fanOutToServerMembers(makeFanoutDeps(c, db), serverId, {
      type: WS_EVENTS.CATEGORY_DELETE,
      serverId,
      categoryId,
    })

    return c.body(null, 204)
  })
  .get("/:id/channels/admin", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const rejected = rejectBotResponse(actor)
    if (rejected) {
      rejected.headers.set("Cache-Control", "private, no-store")
      return rejected
    }
    const [ctx, err] = await resolveServerAdminPrimary(c, {
      userId: actor.userId,
      headers: { "Cache-Control": "private, no-store" },
    })
    if (err) return err
    const channels = await withD1Retry(
      () =>
        queries.communityChannel.listServerChannelDirectoryForAdmin(
          ctx.db,
          ctx.serverId,
          actor.userId,
        ),
      { route: "community/servers/channels-admin:list" },
    )
    return c.json({ channels }, 200, { "Cache-Control": "private, no-store" })
  })
  .patch("/:id/channels/reorder", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveServerAdminPrimary(c)
    if (err) return err
    const { serverId, db } = ctx

    const [parsedData, bodyErr] = await parseValidatedJsonBody(
      c.req.raw,
      channelReorderRequestSchema,
      "invalid channel order",
    )
    if (bodyErr) return bodyErr

    const { channelIds, move } = parsedData
    const channels = await queries.communityChannel.getServerRootChannelsByIds(
      db,
      serverId,
      channelIds,
    )
    if (channels.length !== channelIds.length) {
      return apiError(c, 404, "channel_not_found", "one or more server channels not found")
    }
    if (move) {
      const categories = await queries.communityCategory.listCategoriesByServer(db, serverId)
      const moving = channels.find((channel) => channel.id === move.channelId)!
      const source = moving.categoryId
        ? categories.find((category) => category.id === moving.categoryId)
        : null
      const target = move.categoryId
        ? categories.find((category) => category.id === move.categoryId)
        : null
      if ((moving.categoryId && !source) || (move.categoryId && !target)) {
        return apiError(c, 404, "category_not_found", "category not found")
      }
      if (Boolean(source?.private) !== Boolean(target?.private)) {
        return apiError(
          c, 400, "channel_privacy_boundary", "Can't move a channel across a public/private boundary",
        )
      }
    }

    await queries.communityChannel.reorderChannels(db, serverId, channelIds, move)
    await fanOutToServerMembers(makeFanoutDeps(c, db), serverId, {
      type: WS_EVENTS.CHANNEL_REORDER,
      serverId,
      channels: channelIds.map((id, position) => ({ id, position })),
    })
    return c.json({ ok: true }, 200)
  })
  .get("/:id/channels", requireCommunityActor(), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!

    if (actor.kind === "human") {
      const serverId = c.req.param("id")
      if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")
      const canSidebarBatch =
        typeof (db as unknown as { select?: unknown })?.select === "function"
        && typeof queries.communityBatchSidebarReads?.listServerChannelsForServerMember === "function"
      let visibleChannels: Awaited<ReturnType<typeof queries.communityChannel.listServerChannelsForViewer>>
      if (canSidebarBatch) {
        const resolvedChannels = await withD1Retry(
          () =>
            queries.communityBatchSidebarReads.listServerChannelsForServerMember(
              db,
              serverId,
              actor.userId,
            ),
          { route: "community/servers/channels:list" },
        )
        if (resolvedChannels === null) {
          return apiError(c, 403, "not_server_member", "not a member of this server")
        }
        visibleChannels = resolvedChannels
      } else {
        const auth = await requireServerMember(db, serverId, actor.userId)
        if (!auth.ok) return c.json({ error: auth.error }, auth.status)
        visibleChannels = await withD1Retry(
          () => queries.communityChannel.listServerChannelsForViewer(db, serverId, actor.userId),
          { route: "community/servers/channels:list" },
        )
      }
      const search = new URL(c.req.url).searchParams
      const wantsSidebarThreads = SIDEBAR_QUERY_KEYS.some((key) => search.has(key))
      if (!wantsSidebarThreads) {
        return c.json({ channels: visibleChannels.map(communityChannelResourceFromStorage) }, 200)
      }

      if (
        search.get("type") !== "thread"
        || !["forum", "forum,text"].includes(search.get("parentType") ?? "")
        || search.get("participating") !== "true"
        || search.get("activeWithin") !== FORUM_SIDEBAR_ACTIVE_WITHIN
        || search.get("include") !== "parentMessage"
      ) {
        return apiError(c, 400, "invalid_request", "invalid thread sidebar query")
      }
      const rawLimit = search.get("limitPerParent")
      const limitPerParent = rawLimit && /^\d+$/.test(rawLimit) ? Number(rawLimit) : Number.NaN
      if (
        !Number.isInteger(limitPerParent)
        || limitPerParent < 1
        || limitPerParent > FORUM_SIDEBAR_MAX_PER_PARENT
      ) {
        return apiError(
          c,
          400,
          "invalid_request",
          `limitPerParent must be between 1 and ${FORUM_SIDEBAR_MAX_PER_PARENT}`,
        )
      }
      const retainId = search.get("retainId")?.trim()
      if (search.has("retainId") && !retainId) {
        return apiError(c, 400, "invalid_request", "retainId is required")
      }

      const parentIds = visibleChannels
        .filter(
          (channel) =>
            supportsSidebarThreads(channel.type)
            && (search.get("parentType") !== "forum" || channel.type === "forum"),
        )
        .map((channel) => channel.id)
      const serverNow = new Date().toISOString()
      const windowMs = FORUM_SIDEBAR_ACTIVITY_WINDOW_MS
      const activeAfter = new Date(Date.parse(serverNow) - windowMs).toISOString()
      const maxDefaultPinned = queries.communityThreadPin.THREAD_PIN_MAX_PER_PARENT ?? 5
      const canBatchWave3 =
        canSidebarBatch
        && typeof queries.communityBatchSidebarReads?.batchListSidebarThreadsForParents === "function"
      let pinnedRows: Array<{
        id: string
        name: string | null
        serverId: string | null
        parentChannelId: string | null
        parentMessageId: string | null
        activityAt: string
        pinnedAt: string
      }>
      let initialProjection: Awaited<
        ReturnType<typeof queries.communityThread.listParticipatingForumThreads>
      >
      let rowsHaveFullChannelColumns = false

      if (parentIds.length === 0) {
        pinnedRows = []
        initialProjection = {
          canonical: [],
          retained: null,
          retainedDisposition: retainId ? "genuine-negative" : null,
        }
        rowsHaveFullChannelColumns = true
      } else if (canBatchWave3) {
        const batched = await withD1Retry(
          () =>
            queries.communityBatchSidebarReads.batchListSidebarThreadsForParents(db, {
              userId: actor.userId,
              serverId,
              parentChannelIds: parentIds,
              activeAfter,
              limitPerParent: limitPerParent + maxDefaultPinned,
              ...(retainId ? { retainId } : {}),
            }),
          { route: "community/servers/channels:sidebar-threads" },
        )
        pinnedRows = batched.pinnedRows
        initialProjection = {
          canonical: batched.canonical,
          retained: batched.retained,
          retainedDisposition: batched.retainedDisposition,
        }
        rowsHaveFullChannelColumns = true
      } else {
        const [legacyPinned, legacyProjection] = await Promise.all([
          withD1Retry(
            () =>
              queries.communityThreadPin.listPinnedSidebarThreadsInServer(
                db,
                actor.userId,
                serverId,
                parentIds,
              ),
            { route: "community/servers/channels:pinned-sidebar" },
          ),
          withD1Retry(
            () =>
              queries.communityThread.listParticipatingForumThreads(db, {
                parentChannelIds: parentIds,
                userId: actor.userId,
                activeAfter,
                limitPerParent: limitPerParent + maxDefaultPinned,
                ...(retainId ? { retainId } : {}),
              }),
            { route: "community/servers/channels:participating-threads" },
          ),
        ])
        pinnedRows = legacyPinned
        initialProjection = legacyProjection
      }
      const pinnedById = new Map(pinnedRows.map((row) => [row.id, row.pinnedAt] as const))
      const pinnedCountByParent = new Map<string | null, number>()
      let maxPinnedPerParent = 0
      for (const row of pinnedRows) {
        const nextCount = (pinnedCountByParent.get(row.parentChannelId) ?? 0) + 1
        pinnedCountByParent.set(row.parentChannelId, nextCount)
        if (nextCount > maxPinnedPerParent) maxPinnedPerParent = nextCount
      }
      let projection = initialProjection
      if (maxPinnedPerParent > maxDefaultPinned) {
        if (canBatchWave3) {
          const overflow = await withD1Retry(
            () =>
              queries.communityBatchSidebarReads.batchListSidebarThreadsForParents(db, {
                userId: actor.userId,
                serverId,
                parentChannelIds: parentIds,
                activeAfter,
                limitPerParent: limitPerParent + maxPinnedPerParent,
                ...(retainId ? { retainId } : {}),
              }),
            { route: "community/servers/channels:sidebar-threads" },
          )
          projection = {
            canonical: overflow.canonical,
            retained: overflow.retained,
            retainedDisposition: overflow.retainedDisposition,
          }
        } else {
          projection = await withD1Retry(
            () =>
              queries.communityThread.listParticipatingForumThreads(db, {
                parentChannelIds: parentIds,
                userId: actor.userId,
                activeAfter,
                limitPerParent: limitPerParent + maxPinnedPerParent,
                ...(retainId ? { retainId } : {}),
              }),
            { route: "community/servers/channels:participating-threads" },
          )
          rowsHaveFullChannelColumns = false
        }
      }
      const activeByParent = new Map<string, typeof projection.canonical>()
      for (const row of projection.canonical) {
        if (pinnedById.has(row.id) || !row.parentChannelId) continue
        const siblings = activeByParent.get(row.parentChannelId) ?? []
        if (siblings.length < limitPerParent) {
          siblings.push(row)
          activeByParent.set(row.parentChannelId, siblings)
        }
      }
      const activeCanonical = [...activeByParent.values()].flat()
      const combinedCanonical = [
        ...pinnedRows.map((row) => ({ ...row, pinnedAt: row.pinnedAt as string | null })),
        ...activeCanonical.map((row) => ({ ...row, pinnedAt: null as string | null })),
      ]
      const retainedRow = projection.retained
        ? { ...projection.retained, pinnedAt: pinnedById.get(projection.retained.id) ?? null }
        : null
      const rows = [
        ...new Map(
          (retainedRow ? [...combinedCanonical, retainedRow] : combinedCanonical).map(
            (channel) => [channel.id, channel] as const,
          ),
        ).values(),
      ]
      const parentMessageIds = rows
        .map((channel) => channel.parentMessageId)
        .filter((id): id is string => Boolean(id))
      const threadIds = rows.map((row) => row.id)
      const prefetchedChannels = rowsHaveFullChannelColumns
        ? [
            ...visibleChannels,
            ...rows.map(({ pinnedAt: _pinnedAt, activityAt: _activityAt, ...channel }) =>
              channel as unknown as (typeof visibleChannels)[number],
            ),
          ]
        : visibleChannels
      let unreadIds: Set<string>
      let rawResources: Awaited<ReturnType<typeof readCommunityResourceBundle>>
      if (
        canSidebarBatch
        && typeof queries.communityBatchSidebarReads?.batchReadSidebarHydration === "function"
      ) {
        let batchedUnreadIds = new Set<string>()
        rawResources = await readCommunityResourceBundle(db, actor.userId, {
          channelIds: [...parentIds, ...threadIds],
          messageIds: parentMessageIds,
          serverIds: [serverId],
          prefetchedChannels,
          allowMissingMessages: true,
          sidebarHydration: {
            serverId,
            threadIds,
            onUnreadThreadIds: (ids) => {
              batchedUnreadIds = ids
            },
          },
        })
        unreadIds = batchedUnreadIds
      } else {
        const [legacyResources, unreadRows] = await Promise.all([
          readCommunityResourceBundle(db, actor.userId, {
            channelIds: [...parentIds, ...threadIds],
            messageIds: parentMessageIds,
            serverIds: [serverId],
            prefetchedChannels,
            allowMissingMessages: true,
          }),
          withD1Retry(
            () =>
              queries.communityInbox.listEligibleUnreadChannels(
                db,
                actor.userId,
                threadIds,
                { includePassive: true },
              ),
            { route: "community/servers/channels:sidebar-unread" },
          ),
        ])
        rawResources = legacyResources
        unreadIds = new Set(unreadRows.map((row) => row.channelId))
      }
      const hydratedChannels = rawResources.channels.map((channel) => {
        const pinnedAt = pinnedById.get(channel.id)
        return channel.type === "thread" && pinnedAt ? { ...channel, pinnedAt } : channel
      })
      const channelById = new Map(hydratedChannels.map((c) => [c.id, c] as const))
      const msgChannelById = new Map(rawResources.messages.map((m) => [m.id, m.channelId] as const))
      const notifyIds = new Set(
        rawResources.memberships
          .filter((m) => m.userId === rawResources.viewerId && m.relation === "notify")
          .map((m) => m.channelId),
      )
      const isConsistent = (row: (typeof rows)[number]) => {
        const ch = channelById.get(row.id)
        return Boolean(
          ch && ch.type === "thread" && ch.serverId === serverId && row.serverId === serverId
          && ch.parentChannelId === row.parentChannelId && ch.parentMessageId === row.parentMessageId
          && row.parentMessageId && msgChannelById.get(row.parentMessageId) === row.parentChannelId
          && (row.pinnedAt || notifyIds.has(row.id)),
        )
      }
      const consistentIds = new Set(rows.filter(isConsistent).map((r) => r.id))
      const consistentCanonical = combinedCanonical.filter((r) => consistentIds.has(r.id))
      const consistentRetained = retainedRow && consistentIds.has(retainedRow.id) ? retainedRow : null
      const retainedDisposition =
        projection.retainedDisposition === "eligible" && !consistentRetained
          ? "genuine-negative"
          : projection.retainedDisposition
      const droppedIds = new Set(threadIds.filter((id) => !consistentIds.has(id)))
      const resources = droppedIds.size > 0
        ? {
            ...rawResources,
            channels: hydratedChannels.filter((c) => !droppedIds.has(c.id)),
            memberships: rawResources.memberships.filter((m) => !droppedIds.has(m.channelId)),
          }
        : { ...rawResources, channels: hydratedChannels }
      const projectChannel = (channel: (typeof rows)[number]) =>
        StrippedForumSidebarChannelSummarySchema.parse({
          ...channel,
          ...(channel.pinnedAt ? { pinnedAt: channel.pinnedAt } : { pinnedAt: undefined }),
          expiresAt: new Date(Date.parse(channel.activityAt) + windowMs).toISOString(),
          unread: unreadIds.has(channel.id),
        })
      const sortSidebarSummaries = (
        a: ReturnType<typeof projectChannel>,
        b: ReturnType<typeof projectChannel>,
      ) => {
        const parentOrder = compareAsciiSqliteBinary(a.parentChannelId ?? "", b.parentChannelId ?? "")
        if (parentOrder !== 0) return parentOrder
        const leftPinned = a.pinnedAt ?? null
        const rightPinned = b.pinnedAt ?? null
        if (leftPinned !== null && rightPinned !== null) {
          return (
            compareAsciiSqliteBinary(rightPinned, leftPinned)
            || compareAsciiSqliteBinary(b.id, a.id)
          )
        }
        if (leftPinned !== null) return -1
        if (rightPinned !== null) return 1
        return (
          compareAsciiSqliteBinary(b.activityAt, a.activityAt)
          || compareAsciiSqliteBinary(b.id, a.id)
        )
      }
      const canonicalChannels = consistentCanonical.map(projectChannel).sort(sortSidebarSummaries)
      const retainedChannel = consistentRetained ? projectChannel(consistentRetained) : null
      let channels = canonicalChannels
      if (
        retainedChannel?.parentChannelId
        && !canonicalChannels.some((channel) => channel.id === retainedChannel.id)
      ) {
        const parentId = retainedChannel.parentChannelId
        const parentPinned = canonicalChannels.filter(
          (channel) => channel.parentChannelId === parentId && Boolean(channel.pinnedAt),
        )
        const parentActive = canonicalChannels.filter(
          (channel) => channel.parentChannelId === parentId && !channel.pinnedAt,
        )
        channels = [
          ...canonicalChannels.filter((channel) => channel.parentChannelId !== parentId),
          ...parentPinned,
          ...parentActive.slice(0, limitPerParent - 1),
          retainedChannel,
        ].sort(sortSidebarSummaries)
      }
      return c.json(
        CommunityForumSidebarEnvelopeSchema.parse({
          schemaVersion: BUSINESS_SCHEMA_VERSION,
          serverId,
          resources,
          channels,
          canonicalChannels,
          retainedChannel,
          retainedDisposition,
          serverNow,
        }),
        200,
      )
    }

    const botUserId = actor.userId
    const serverRef = c.req.query("server")
    const channelRef = c.req.query("channel")
    if (serverRef && channelRef) {
      const msg = "server and channel query params are mutually exclusive"
      return apiError(c, 400, "invalid_request", msg)
    }
    if (channelRef) {
      const parsedLimit = parseCliChannelListLimit(c.req.query("limit"))
      if (!parsedLimit.ok) {
        return apiError(c, 400, "invalid_request", "limit must be an integer between 1 and 100")
      }
      const callerKind = actor.kind === "bot" ? "bot" : "human"
      const result = await listChildThreadsForCli(db, botUserId, channelRef, callerKind, parsedLimit.value)
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: result.status })
      }
      return c.json({ channels: result.channels }, 200)
    }
    if (!serverRef) {
      return apiError(c, 400, "invalid_request", "missing server or channel query param")
    }
    if (serverRef === DM_SERVER) {
      const groups = await buildDmChannelGroups(db, botUserId)
      return c.json({ groups }, 200)
    }
    if (serverRef === GROUP_SERVER) {
      const groups = await buildGroupDmChannelGroups(db, botUserId, { enrich: true })
      return c.json({ groups }, 200)
    }
    if (!parseNameAndTag(serverRef)) {
      return apiError(c, 400, "invalid_server_handle", "invalid server handle, expected name#0042")
    }

    const servers = await withD1Retry(
      () => queries.communityServer.resolveServerByNameForMember(db, botUserId, serverRef),
      { route: "community/servers/channels:bot-resolve" },
    )
    if (servers.length === 0) {
      return apiError(c, 404, "server_not_found", `server not found: ${serverRef}`)
    }
    const groups = await buildServerChannelGroups(db, servers[0]!, botUserId, { enrich: true })
    return c.json({ groups }, 200)
  })
  .get("/:id/following-bots", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveServerMemberRead(c)
    if (err) return err
    const rows = await withD1Retry(
      () => queries.communityBotFollow.listFollowingBotsForServer(ctx.db, ctx.serverId, ctx.userId),
      { route: "community/servers/following-bots:list" },
    )
    return c.json(formatFollowingBotsByChannel(rows), 200, {
      "Cache-Control": "private, no-store",
    })
  })
  .get("/:id/forum-counts", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    let counts: Record<string, number>
    if (
      typeof (db as unknown as { select?: unknown })?.select === "function"
      && typeof queries.communityBatchReads?.countVisibleUnarchivedForumPosts === "function"
    ) {
      const resolved = await withD1Retry(
        () =>
          queries.communityBatchReads.countVisibleUnarchivedForumPosts(
            db,
            serverId,
            authUser.userId,
          ),
        { route: "community/servers/forum-counts:batched" },
      )
      if (resolved === null) {
        return apiError(c, 403, "not_server_member", "not a member of this server")
      }
      counts = resolved
    } else {
      const auth = await requireServerMember(db, serverId, authUser.userId)
      if (!auth.ok) return c.json({ error: auth.error }, auth.status)
      const channels = await withD1Retry(
        () => queries.communityChannel.listServerChannelsForViewer(db, serverId, authUser.userId),
        { route: "community/servers/forum-counts:channels" },
      )
      counts = await withD1Retry(
        () =>
          queries.communityThread.countUnarchivedForumPosts(
            db,
            serverId,
            channels.filter((channel) => channel.type === "forum").map((channel) => channel.id),
          ),
        { route: "community/servers/forum-counts:counts" },
      )
    }
    return c.json({ serverId, counts }, 200, { "Cache-Control": "private, no-store" })
  })
