import {
  WS_EVENTS,
  type BotTaskEventKind,
  type ChannelFollowSyncDelta,
} from "@alook/shared"
import { createBatchPlan, queries, withD1Retry, type Database } from "@alook/shared/db"
import type { Context } from "hono"
import { broadcastToUserSafe, buildBotFollowUpdateEvent, type ApiFanoutDeps } from "../../services/fanout"
import type { AppEnv } from "../../types"
import { tryGetExecutionCtx } from "../route-helpers"
import { resolveUserHandleMap } from "./mark-blocked-by"

export type BotProfileLoader = () => Promise<queries.communityBotFollow.FollowingBotPublicProfileRow | null>

export interface MarkFollowScope {
  channelId: string
  serverId: string | null
  channelRef: string
  forumOpenerMessageId: string | null
  openerRef: string | null
  inheritedParentMessageId?: string | null
}

export function broadcastBotTaskUpdate(
  c: Context<AppEnv>,
  fanoutDeps: ApiFanoutDeps,
  input: {
    ownerUserId: string
    botId: string
    channelId: string
    messageId: string
    state: "running" | "blocked" | "done"
    at: string
  },
): void {
  // Intentional privacy & fanout boundary: only notify the mutating bot's owner.
  // Collaborating peer owners never receive push WS events for another user's bot
  // (preventing Hide-My-Bots inference on live WS frames); peers see updates on focus/refetch.
  const wsWork = broadcastToUserSafe(fanoutDeps, input.ownerUserId, {
    type: WS_EVENTS.BOT_TASK_UPDATE, botId: input.botId, channelId: input.channelId,
    messageId: input.messageId, state: input.state, updatedAt: input.at,
  }).catch(() => undefined)
  tryGetExecutionCtx(c)?.waitUntil(wsWork)
}

export async function persistAndBroadcastBotTaskUpdate(
  c: Context<AppEnv>,
  db: Database,
  fanoutDeps: ApiFanoutDeps,
  input: {
    ownerUserId: string
    botId: string
    channelId: string
    messageId: string
    kind: BotTaskEventKind | null
    state: "running" | "blocked" | "done"
    note: string | null
    blockedBy?: readonly string[] | null
    at: string
  },
): Promise<void> {
  if (input.kind && typeof queries.communityBotTask?.appendBotTaskEvent === "function") {
    await withD1Retry(
      () => queries.communityBotTask.appendBotTaskEvent(db, {
        ownerUserId: input.ownerUserId, botId: input.botId, channelId: input.channelId,
        messageId: input.messageId, kind: input.kind!, note: input.note,
        ...(input.blockedBy !== undefined ? { blockedBy: input.blockedBy } : {}),
        createdAt: input.at,
      }),
      { route: "community/messages/properties:bot-task-event" },
    )
  }
  broadcastBotTaskUpdate(c, fanoutDeps, input)
}

export async function resolveMarkFollowScope(
  db: Database,
  target: {
    channelId: string
    messageId: string
    channelType: string
    channel?: {
      id: string
      type: string | null
      serverId: string | null
      parentChannelId: string | null
      parentMessageId: string | null
      parentChannelType?: string | null
    }
  },
  targetChannelRef: string,
  targetSeq: number,
): Promise<MarkFollowScope> {
  if (target.channelType === "forum") {
    const thread = await queries.communityChannel.getThreadChannelByParentMessage(
      db,
      target.channelId,
      target.messageId,
    )
    if (thread) {
      return {
        channelId: thread.id,
        serverId: thread.serverId ?? null,
        channelRef: `${targetChannelRef}/#${targetSeq}`,
        forumOpenerMessageId: target.messageId,
        openerRef: `${targetChannelRef}#${targetSeq}`,
      }
    }
    const forumChannel =
      target.channel ?? (await queries.communityChannel.getChannel(db, target.channelId))
    return {
      channelId: target.channelId,
      serverId: forumChannel?.serverId ?? null,
      channelRef: targetChannelRef,
      forumOpenerMessageId: null,
      openerRef: null,
    }
  }

  const channelRow =
    target.channel ?? (await queries.communityChannel.getChannel(db, target.channelId))
  let forumOpenerMessageId: string | null = null
  let openerRef: string | null = null
  let inheritedParentMessageId: string | null = null
  if (target.channelType === "thread" && channelRow?.parentChannelId && channelRow.parentMessageId) {
    const prefetchedParentType = "parentChannelType" in channelRow ? channelRow.parentChannelType : null
    const parentType =
      prefetchedParentType
      ?? (await queries.communityChannel.getChannelType(db, channelRow.parentChannelId))
    if (parentType === "forum") {
      forumOpenerMessageId = channelRow.parentMessageId
      openerRef = targetChannelRef.replace(/\/#(\d+)$/, "#$1")
    } else if (parentType === "text" || parentType === "group_dm") {
      inheritedParentMessageId = channelRow.parentMessageId
    }
  }
  return {
    channelId: target.channelId,
    serverId: channelRow?.serverId ?? null,
    channelRef: targetChannelRef,
    forumOpenerMessageId,
    openerRef,
    inheritedParentMessageId,
  }
}

export function syncProjectedSideThreadFollow(
  fanoutDeps: ApiFanoutDeps,
  c: Context<AppEnv>,
  args: {
    botId: string
    ownerUserId: string
    parentChannelId: string
    parentChannelType: string
    messageId: string
    wasFollowingMessage: boolean
    isFollowingMessage: boolean
    loadBotProfile: BotProfileLoader
  },
): void {
  if ((args.parentChannelType !== "text" && args.parentChannelType !== "group_dm") || args.wasFollowingMessage === args.isFollowingMessage) return
  const { db } = fanoutDeps
  const work = (async () => {
    const childThread = await queries.communityChannel.getThreadChannelByParentMessage(db, args.parentChannelId, args.messageId)
    if (!childThread || childThread.archived !== 0) return
    const [hasDirect, visibleIds, currentMark, profile] = await Promise.all([
      queries.communityBotFollow.hasBotChannelFollow(db, { botId: args.botId, channelId: childThread.id }),
      queries.communityChannel.filterChannelVisibleUserIds(db, childThread.id, [args.botId, args.ownerUserId]),
      queries.communityMessageMark.getMessageMark(db, args.botId, args.messageId),
      args.isFollowingMessage ? args.loadBotProfile() : Promise.resolve(null),
    ])
    if (hasDirect || !visibleIds.has(args.ownerUserId)) return
    if (args.isFollowingMessage && (!visibleIds.has(args.botId) || !currentMark?.following)) return
    if (!args.isFollowingMessage && currentMark?.following) return
    await broadcastToUserSafe(
      fanoutDeps,
      args.ownerUserId,
      buildBotFollowUpdateEvent({
        channelId: childThread.id,
        serverId: childThread.serverId ?? null,
        botId: args.botId,
        state: args.isFollowingMessage ? "following" : "unfollowed",
        updatedAt: new Date().toISOString(),
        bot: profile,
      }),
    )
  })().catch(() => undefined)
  tryGetExecutionCtx(c)?.waitUntil(work)
}

export async function finalizeMarkFollow(
  fanoutDeps: ApiFanoutDeps,
  c: Context<AppEnv>,
  args: {
    botId: string
    ownerUserId: string
    scope: MarkFollowScope
    resetBackoff: boolean
    loadBotProfile: BotProfileLoader
    activeMarks: readonly queries.communityMessageMark.FollowingMarkRow[]
    wasFollowing: boolean
    now: string
  },
): Promise<ChannelFollowSyncDelta> {
  if (args.activeMarks.length === 0) {
    if (args.wasFollowing) {
      const parentStillFollowing = args.scope.inheritedParentMessageId
        ? Boolean((await queries.communityMessageMark.getMessageMark(fanoutDeps.db, args.botId, args.scope.inheritedParentMessageId))?.following)
        : false
      if (!parentStillFollowing) {
        const wsWork = broadcastToUserSafe(
          fanoutDeps,
          args.ownerUserId,
          buildBotFollowUpdateEvent({
            channelId: args.scope.channelId,
            serverId: args.scope.serverId,
            botId: args.botId,
            state: "unfollowed",
            updatedAt: args.now,
          }),
        ).catch(() => undefined)
        tryGetExecutionCtx(c)?.waitUntil(wsWork)
      }
    }
    return { state: "unfollowed", channel: args.scope.channelRef, channelId: args.scope.channelId }
  }
  if (!args.wasFollowing) {
    const work = (async () => {
      const profile = await args.loadBotProfile()
      await broadcastToUserSafe(
        fanoutDeps,
        args.ownerUserId,
        buildBotFollowUpdateEvent({
          channelId: args.scope.channelId,
          serverId: args.scope.serverId,
          botId: args.botId,
          state: "following",
          updatedAt: args.now,
          bot: profile,
        }),
      )
    })().catch(() => undefined)
    tryGetExecutionCtx(c)?.waitUntil(work)
  }
  const markRefs: string[] = []
  const blockedRefEntries: Array<{ msgRef: string; blockerIds: string[] }> = []
  const allBlockerIds = new Set<string>()
  for (const row of args.activeMarks) {
    if (row.seq === null) continue
    const msgRef =
      args.scope.forumOpenerMessageId
      && row.messageId === args.scope.forumOpenerMessageId
      && args.scope.openerRef
        ? args.scope.openerRef
        : `${args.scope.channelRef}#${row.seq}`
    markRefs.push(msgRef)
    if (row.blocked) {
      const blockerIds = row.blockedByIds ?? []
      blockedRefEntries.push({ msgRef, blockerIds })
      for (const id of blockerIds) allBlockerIds.add(id)
    }
  }
  const blockedByRef: Record<string, string[]> = {}
  if (blockedRefEntries.length > 0) {
    const handleById = await resolveUserHandleMap(fanoutDeps.db, [...allBlockerIds])
    for (const entry of blockedRefEntries) {
      blockedByRef[entry.msgRef] = entry.blockerIds
        .map((id) => handleById.get(id))
        .filter((h): h is string => Boolean(h))
    }
  }
  return {
    state: "following",
    channel: args.scope.channelRef,
    channelId: args.scope.channelId,
    resetBackoff: args.resetBackoff,
    markRefs,
    ...(Object.keys(blockedByRef).length > 0 ? { blockedByRef } : {}),
  }
}

export async function syncMarkChannelFollow(
  fanoutDeps: ApiFanoutDeps,
  c: Context<AppEnv>,
  args: {
    botId: string
    ownerUserId: string
    scope: MarkFollowScope
    resetBackoff: boolean
    loadBotProfile: BotProfileLoader
  },
): Promise<ChannelFollowSyncDelta> {
  const { db } = fanoutDeps
  const [activeMarks, wasFollowing] = await Promise.all([
    queries.communityMessageMark.listFollowingMarksForUserInChannel(db, {
      userId: args.botId,
      channelId: args.scope.channelId,
      forumOpenerMessageId: args.scope.forumOpenerMessageId,
    }),
    queries.communityBotFollow.hasBotChannelFollow(db, {
      botId: args.botId,
      channelId: args.scope.channelId,
    }),
  ])

  const now = new Date().toISOString()
  if (activeMarks.length > 0) {
    await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
      botId: args.botId,
      channelId: args.scope.channelId,
      serverId: args.scope.serverId,
      now,
    })
  } else if (wasFollowing) {
    await queries.communityBotFollow.buildClearBotChannelFollowStatement(db, {
      botId: args.botId,
      channelId: args.scope.channelId,
    })
  }
  return finalizeMarkFollow(fanoutDeps, c, { ...args, activeMarks, wasFollowing, now })
}

function addFollowReadSlots(
  plan: ReturnType<typeof createBatchPlan>,
  db: Database,
  botId: string,
  scope: MarkFollowScope,
) {
  const wasFollowSlot = plan.add(
    queries.communityBotFollow.buildHasBotChannelFollowQuery(db, { botId, channelId: scope.channelId }),
  )
  const followQueries = queries.communityMessageMark.buildFollowingMarksInChannelQueries(db, {
    userId: botId,
    channelId: scope.channelId,
    forumOpenerMessageId: scope.forumOpenerMessageId,
  })
  const channelMarksSlot = plan.add(followQueries.channelQuery)
  const openerMarksSlot = plan.addIf(followQueries.openerQuery !== null, () => followQueries.openerQuery!, [])
  return (results: Awaited<ReturnType<typeof plan.execute>>) => ({
    wasFollowing: results.get(wasFollowSlot).length > 0,
    activeMarks: queries.communityMessageMark.mergeFollowingMarkRows(
      results.get(channelMarksSlot),
      results.get(openerMarksSlot),
      followQueries.limit,
    ),
  })
}

export async function executeBatchedMarkSet(
  db: Database,
  args: {
    botId: string
    ownerUserId: string | null
    channelId: string
    messageId: string
    scope: MarkFollowScope
    markInput: queries.communityMessageMark.MarkMessageInput
    willFollow: boolean
    mutationNow: string
    taskEvent: {
      kind: BotTaskEventKind
      note: string | null
      blockedBy?: readonly string[] | null
    } | null
  },
) {
  const plan = createBatchPlan()
  const markSlot = plan.add(
    queries.communityMessageMark.markMessage(
      db,
      { ...args.markInput, updatedAt: args.mutationNow },
      { asBatchItem: true },
    ),
  )
  const readFollow = addFollowReadSlots(plan, db, args.botId, args.scope)
  const otherBotSlot = plan.add(
    queries.communityMessageMark.listOtherBotMarks(db, args.botId, [args.messageId], { asBatchItem: true }),
  )
  if (args.willFollow) {
    plan.add(
      queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
        botId: args.botId,
        channelId: args.scope.channelId,
        serverId: args.scope.serverId,
        now: args.mutationNow,
      }),
    )
  }
  if (args.taskEvent && args.ownerUserId) {
    const taskBuilt = queries.communityBotTask.buildAppendBotTaskEventStatements(db, {
      ownerUserId: args.ownerUserId,
      botId: args.botId,
      channelId: args.channelId,
      messageId: args.messageId,
      kind: args.taskEvent.kind,
      note: args.taskEvent.note,
      ...(args.taskEvent.blockedBy !== undefined ? { blockedBy: args.taskEvent.blockedBy } : {}),
      createdAt: args.mutationNow,
    })
    for (const stmt of taskBuilt.statements) plan.add(stmt)
  }
  const results = await plan.execute(db)
  return {
    changedRow: results.get(markSlot)[0] ?? null,
    ...readFollow(results),
    otherBotRows: results.get(otherBotSlot),
  }
}

export async function executeBatchedMarkRemove(
  db: Database,
  args: {
    botId: string
    messageId: string
    scope: MarkFollowScope
  },
) {
  const plan = createBatchPlan()
  const unmarkSlot = plan.add(
    queries.communityMessageMark.buildUnmarkMessageStatement(db, {
      userId: args.botId,
      messageId: args.messageId,
    }),
  )
  const readFollow = addFollowReadSlots(plan, db, args.botId, args.scope)
  const results = await plan.execute(db)
  return {
    changedRow: results.get(unmarkSlot)[0] ?? null,
    ...readFollow(results),
  }
}
