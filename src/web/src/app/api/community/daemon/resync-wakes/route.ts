import { withAuth } from "@/lib/middleware/auth-policy"
import { NextResponse } from "next/server"
import { queries, dispatchOneUnreadWake, withD1Retry } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { wsDoFetch } from "@/lib/broadcast"
import { log } from "@/lib/logger"
import { resyncSystemPrivateInboxForBots } from "@/lib/community/bot-webhook.server"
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

  let attempted = 0
  const wokenBotIds = new Set<string>()
  const anchorScopeByBot = new Map<
    string,
    Awaited<ReturnType<typeof queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser>>
  >()

  for (const bot of bots) {
    const anchorScope = await withD1Retry(
      () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, bot.id),
      { route: "community/daemon/resync-wakes:visibility" },
    )
    anchorScopeByBot.set(bot.id, anchorScope)
    if (anchorScope.anchorChannelIds.length === 0) continue

    const latest = await withD1Retry(
      () =>
        queries.communityAgentInbox.getLatestUnreadMessageForAgent(db, bot.id, {
          anchorScope,
        }),
      { route: "community/daemon/resync-wakes:latest-unread" },
    )
    if (!latest) continue
    const result = await dispatchOneUnreadWake(db, wakeEnv, { messageId: latest.messageId, botUserId: bot.id })
    if (result.outcome === "attempted") {
      attempted++
      wokenBotIds.add(bot.id)
    }
  }

  const privateInboxResync = await resyncSystemPrivateInboxForBots(
    db,
    ctx.env,
    ctx.userId,
    bots.map((bot) => bot.id),
  )
  attempted += privateInboxResync.dispatched
  for (const botId of privateInboxResync.dispatchedBotIds ?? []) {
    wokenBotIds.add(botId)
  }

  const markedBotIds: string[] = []
  for (const bot of bots) {
    if (wokenBotIds.has(bot.id)) continue
    const anchorScope = anchorScopeByBot.get(bot.id)
    if (!anchorScope || anchorScope.anchorChannelIds.length === 0) continue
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
    if (markedCount > 0) {
      markedBotIds.push(bot.id)
    }
  }

  return NextResponse.json({ attempted, markedBotIds })
})
