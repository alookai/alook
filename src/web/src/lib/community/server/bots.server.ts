import { tokenUsageCapability, parseCommunityBotsProfileRead, DAILY_TOKEN_USAGE_WINDOW_DAYS, calendarDayKeyDaysAgo, dayKeyInTimeZone, utcDayKey, utcDayKeyDaysAgo } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { BotTokenUsage } from "../bots/bots"
import { canonicalUserImage } from "../storage"

export function tokenUsageDayWindow(now: Date, timeZone: string | null | undefined): string[] {
  let today = utcDayKey(now)
  if (timeZone) {
    try {
      today = dayKeyInTimeZone(now, timeZone)
    } catch { }
  }
  return Array.from(
    { length: DAILY_TOKEN_USAGE_WINDOW_DAYS },
    (_, index) => calendarDayKeyDaysAgo(today, DAILY_TOKEN_USAGE_WINDOW_DAYS - 1 - index),
  )
}

export async function readCommunityBots(db: Database, userId: string) {
  const useEntitlementOnly = typeof queries.productPlan.resolveBotsMaxForUser === "function"
  const [bots, capacity] = await Promise.all([
    queries.communityBot.listBotsForOwner(db, userId),
    useEntitlementOnly
      ? queries.productPlan.resolveBotsMaxForUser(db, userId).then((entitlement) => ({
          plan: entitlement.plan,
          isFounder: entitlement.isFounder,
          limit: entitlement.value,
          ownedCount: undefined as number | undefined,
          activeCount: undefined as number | undefined,
        }))
      : queries.productPlan.getBotCapacitySummary(db, userId),
  ])
  const publicBots = bots.map((bot) => {
    const { tokenUsageTimeZone: _tokenUsageTimeZone, ...publicBot } = bot
    return {
      ...publicBot,
      image: canonicalUserImage(bot.id, bot.image, bot.avatarVersion),
    }
  })
  const result = {
    bots: publicBots,
    plan: capacity.plan,
    isFounder: capacity.isFounder,
    limit: capacity.limit,
    ownedCount: capacity.ownedCount ?? bots.length,
    activeCount: capacity.activeCount ?? bots.filter((bot) => bot.isActive).length,
  }
  parseCommunityBotsProfileRead(result, userId)
  return result
}

export async function readCommunityBotUsage(
  db: Database,
  userId: string,
): Promise<{ usageByBotId: Record<string, BotTokenUsage> }> {
  const now = new Date()
  const usageSinceDay = utcDayKeyDaysAgo(now, DAILY_TOKEN_USAGE_WINDOW_DAYS)
  const [bots, usageByBot] = await Promise.all([
    queries.communityBot.listBotsForOwner(db, userId),
    queries.communityBot.getBotDailyTokenUsageForOwner(db, userId, usageSinceDay),
  ])
  const usageByBotId: Record<string, BotTokenUsage> = {}
  for (const bot of bots) {
    const usageDays = tokenUsageDayWindow(now, bot.tokenUsageTimeZone)
    usageByBotId[bot.id] = {
      capability: tokenUsageCapability(bot.runtime),
      days: usageDays.map((day, index) => {
        const stored = usageByBot.get(bot.id)?.find((snapshot) => snapshot.day === day)
        return {
          day,
          period: index === usageDays.length - 1 ? "in_progress" : "closed",
          metrics: stored?.metrics ?? {
            input: null,
            output: null,
            cache: null,
          },
          ...(stored?.breakdowns && stored.breakdowns.length > 0 ? { breakdowns: stored.breakdowns } : {}),
        }
      }),
    }
  }
  return { usageByBotId }
}
