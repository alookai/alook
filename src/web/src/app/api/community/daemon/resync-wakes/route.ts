import { withAuth } from "@/lib/middleware/auth-policy"
import { NextResponse } from "next/server"
import { queries, withD1Retry } from "@alook/shared/db"
import { dispatchOneUnreadWake } from "@alook/shared/wake-dispatch"
import { getPrimaryDb } from "@/lib/db"
import { wsDoFetch } from "@/lib/broadcast"
import { log } from "@/lib/logger"
import { resyncSystemPrivateInboxForBots } from "@/lib/community/server/bot-webhook.server"
import { machineAuthPolicy } from "@/lib/middleware/community-daemon-auth"

/**
 * POST /api/community/daemon/resync-wakes
 *
 * Daemon-initiated recovery for the "message sent while the daemon was
 * offline" gap: the queue consumer acks (never retries) a wake whose
 * daemon was unreachable at delivery time (`dispatchOneUnreadWake`'s
 * `attempted_nowhere` outcome) — that queue item is gone for good. Rather
 * than the server pushing a catch-up wake on its own when the daemon's WS
 * reconnects, the DAEMON proactively calls this route right after it opens
 * its control-plane connection (`channel.onOpen()`), asking "do any of my
 * bots still have unread or marked work?".
 *
 * For unread work, every bot bound to `ctx.machineId` calls the SAME
 * `dispatchOneUnreadWake` the real `alook-queue-worker` queue consumer uses,
 * which re-reads current D1 state and forwards a freshly built `agent:wake`.
 * For bots not already woken by unread or private-inbox dispatch, this route
 * checks visible un-cleared marks and returns `markedBotIds` so the daemon
 * can wake only idle/unregistered bots locally without interrupting active
 * turns.
 */
const RESYNC_BOT_CONCURRENCY = 6

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++
      results[current] = await worker(items[current]!)
    }
  })
  await Promise.all(runners)
  return results
}

export const POST = withAuth(machineAuthPolicy, async (_req, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const wakeEnv = {
    WS_DO_WORKER: {
      fetch(input: string, init: RequestInit = {}) {
        const url = new URL(input)
        return wsDoFetch(ctx.env, url.pathname + url.search, init, {
          label: ctx.machineId,
          type: "agent:wake",
        })
      },
    },
  }
  const bots = await withD1Retry(
    () => queries.communityBot.listBotsForMachine(db, ctx.machineId),
    { route: "community/daemon/resync-wakes:list-bots" },
  )

  if (bots.length === 0) {
    return NextResponse.json({ attempted: 0, markedBotIds: [] })
  }

  const botIds = bots.map((bot) => bot.id)
  const isRealDb = typeof (db as { select?: unknown })?.select === "function"
  const canBatchSettings =
    typeof queries.communityNotificationEligibility?.loadNotificationSettingLookupsForUsers === "function"
  const canPrefilterMarks =
    typeof queries.communityMessageMark?.listUserIdsWithAnyMarks === "function"
  const canBatchResync =
    isRealDb
    && canBatchSettings
    && typeof queries.communityBatchResync?.listAccessVisibleAnchorScopesForUsers === "function"
    && typeof queries.communityBatchResync?.getLatestUnreadMessagesForAgents === "function"
    && typeof queries.communityBatchResync?.listMarkedBotIdsWithVisibleMarks === "function"

  const [settingsByBot, botIdsWithAnyMarks, privateInboxResync, batchedScopes] = await Promise.all([
    canBatchSettings
      ? withD1Retry(
          () => queries.communityNotificationEligibility.loadNotificationSettingLookupsForUsers(
            db,
            botIds,
            { includeServerDefaults: true },
          ),
          { route: "community/daemon/resync-wakes:notification-settings" },
        )
      : Promise.resolve(null),
    canPrefilterMarks
      ? withD1Retry(
          () => queries.communityMessageMark.listUserIdsWithAnyMarks(db, botIds),
          { route: "community/daemon/resync-wakes:mark-prefilter" },
        ).catch(() => null)
      : Promise.resolve(null),
    resyncSystemPrivateInboxForBots(db, ctx.env, ctx.userId, botIds),
    canBatchResync
      ? withD1Retry(
          () => queries.communityBatchResync.listAccessVisibleAnchorScopesForUsers(db, botIds),
          { route: "community/daemon/resync-wakes:batch-visibility" },
        )
      : Promise.resolve(null),
  ])

  const wokenBotIds = new Set<string>(privateInboxResync.dispatchedBotIds ?? [])
  const anchorScopeByBot = new Map<
    string,
    Awaited<ReturnType<typeof queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser>>
  >(batchedScopes ?? [])

  let unreadOutcomes: boolean[]
  if (canBatchResync && batchedScopes && settingsByBot) {
    const latestUnreadByBot = await withD1Retry(
      () => queries.communityBatchResync.getLatestUnreadMessagesForAgents(
        db,
        botIds,
        batchedScopes,
        settingsByBot,
      ),
      { route: "community/daemon/resync-wakes:batch-latest-unread" },
    )
    const botsWithUnread = bots.filter((bot) => latestUnreadByBot.get(bot.id) != null)
    unreadOutcomes = await runWithConcurrency(botsWithUnread, RESYNC_BOT_CONCURRENCY, async (bot) => {
      const latest = latestUnreadByBot.get(bot.id)!
      const result = await dispatchOneUnreadWake(db, wakeEnv, { messageId: latest.messageId, botUserId: bot.id })
      if (result.outcome === "attempted") {
        wokenBotIds.add(bot.id)
        return true
      }
      return false
    })
  } else {
    unreadOutcomes = await runWithConcurrency(bots, RESYNC_BOT_CONCURRENCY, async (bot) => {
      const anchorScope = await withD1Retry(
        () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, bot.id),
        { route: "community/daemon/resync-wakes:visibility" },
      )
      anchorScopeByBot.set(bot.id, anchorScope)
      if (anchorScope.anchorChannelIds.length === 0) return false

      const botSettings = settingsByBot?.get(bot.id)
      const latest = await withD1Retry(
        () =>
          queries.communityAgentInbox.getLatestUnreadMessageForAgent(db, bot.id, {
            anchorScope,
            ...(botSettings ? { settings: botSettings } : {}),
          }),
        { route: "community/daemon/resync-wakes:latest-unread" },
      )
      if (!latest) return false
      const result = await dispatchOneUnreadWake(db, wakeEnv, { messageId: latest.messageId, botUserId: bot.id })
      if (result.outcome === "attempted") {
        wokenBotIds.add(bot.id)
        return true
      }
      return false
    })
  }

  const attempted =
    privateInboxResync.dispatched
    + unreadOutcomes.filter(Boolean).length

  const botsToCheckMarks = bots.filter((bot) => {
    if (wokenBotIds.has(bot.id)) return false
    const anchorScope = anchorScopeByBot.get(bot.id)
    if (!anchorScope || anchorScope.anchorChannelIds.length === 0) return false
    if (botIdsWithAnyMarks !== null && !botIdsWithAnyMarks.has(bot.id)) return false
    return true
  })

  let markedBotIds: string[]
  if (canBatchResync && botsToCheckMarks.length > 0) {
    try {
      const markedSet = await withD1Retry(
        () => queries.communityBatchResync.listMarkedBotIdsWithVisibleMarks(
          db,
          botsToCheckMarks.map((bot) => ({
            botId: bot.id,
            anchorChannelIds: anchorScopeByBot.get(bot.id)!.anchorChannelIds,
          })),
        ),
        { route: "community/daemon/resync-wakes:batch-count-marks" },
      )
      markedBotIds = botsToCheckMarks.filter((bot) => markedSet.has(bot.id)).map((bot) => bot.id)
    } catch (err: unknown) {
      log.warn("community_resync_wakes_batch_marked_count_failed", {
        botCount: botsToCheckMarks.length,
        err: err instanceof Error ? err.message : String(err),
      })
      markedBotIds = []
    }
  } else {
    const markResults = await runWithConcurrency(botsToCheckMarks, RESYNC_BOT_CONCURRENCY, async (bot) => {
      const anchorScope = anchorScopeByBot.get(bot.id)!
      const markedCount = await withD1Retry(
        () => queries.communityMessageMark.countMarksForUser(db, bot.id, {
          visibleAnchorChannelIds: anchorScope.anchorChannelIds,
        }),
        { route: "community/daemon/resync-wakes:count-marks" },
      ).catch((err: unknown) => {
        log.warn("community_resync_wakes_marked_count_failed", {
          botUserId: bot.id,
          err: err instanceof Error ? err.message : String(err),
        })
        return 0
      })
      return markedCount > 0 ? bot.id : null
    })
    markedBotIds = markResults.filter((id): id is string => id !== null)
  }

  return NextResponse.json({ attempted, markedBotIds })
})
