import { and, eq, sql } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import type { NotificationLevelValue } from "../../../constants/community"
import { buildChannelIdAuthQuery } from "../../../community/kernel/authorize"
import {
  evaluateResolvedAuthRow,
  type RawAuthChannelRow,
} from "../../../community/kernel/authorize-eval"
import type { Database } from "../.."
import { runBatchDynamic, runChunkedBatchDynamic } from "../../batch"
import {
  communityChannel,
  communityMessage,
  communityNotificationSetting,
} from "../../community-schema"
import { user } from "../../schema"
import { inJsonTextSetSql } from "../json-set"
import { CHANNEL_COLUMNS, messageChannelReadableSql, type CommunityChannelRow } from "./channel"
import {
  notificationLevelAllowsMentions,
  resolveEffectiveNotificationLevel,
  type NotificationSettingLookup,
} from "./notification-eligibility"

export type BotScheduleSourceAccessState = "ready" | "cannot_post" | "lost_access"

export function evaluateBotScheduleSourceAccess(
  row: RawAuthChannelRow | undefined,
  botUserId: string,
  notifLookup?: NotificationSettingLookup,
): BotScheduleSourceAccessState {
  const auth = evaluateResolvedAuthRow(row, botUserId, { includeCommunicationChecks: true })
  if (!auth.ok) return "lost_access"

  const { channel, parentChannel, canWrite, dmAreFriends } = auth.resolved
  const isDmSurface = channel.type === "dm" || parentChannel?.type === "dm"
  if (isDmSurface) {
    if (row?.dmPeerDeletedAt != null || !dmAreFriends) return "lost_access"
  }

  if (channel.archived || parentChannel?.archived || !canWrite) {
    return "cannot_post"
  }

  if (notifLookup) {
    const level = resolveEffectiveNotificationLevel(notifLookup, channel)
    if (!notificationLevelAllowsMentions(level)) return "cannot_post"
  }

  return "ready"
}

const MAX_HYDRATION_BATCH_STATEMENTS = 50

export interface ScheduleBotChannelPair {
  key: string
  channelId: string
  botUserId: string
}

export interface HydratedScheduleSourceMessageRow {
  id: string
  channelId: string
  seq: number
  content: string
  deletedAt: string | null
}

export interface HydratedScheduleCreatorUserRow {
  id: string
  name: string
  discriminator: string
  avatarVersion: number
}

export interface BatchHydrateScheduleSourcesInput {
  callerUserId: string
  channelIds: readonly string[]
  messageIds: readonly string[]
  botChannelPairs: readonly ScheduleBotChannelPair[]
  botUserIds: readonly string[]
  extraCreatorUserIds?: readonly string[]
}

export interface BatchHydrateScheduleSourcesResult {
  readableChannels: CommunityChannelRow[]
  messagesById: Map<string, HydratedScheduleSourceMessageRow>
  botAuthRowByPairKey: Map<string, RawAuthChannelRow | undefined>
  notifLookupByBotId: Map<string, NotificationSettingLookup>
  extraCreatorUsers: HydratedScheduleCreatorUserRow[]
}

export async function batchHydrateScheduleSources(
  db: Database,
  input: BatchHydrateScheduleSourcesInput,
): Promise<BatchHydrateScheduleSourcesResult> {
  const uniqueChannelIds = [...new Set(input.channelIds.filter((id) => id.length > 0))]
  const uniqueMessageIds = [...new Set(input.messageIds.filter((id) => id.length > 0))]
  const uniqueBotIds = [...new Set(input.botUserIds.filter((id) => id.length > 0))]
  const uniqueExtraCreators = [
    ...new Set((input.extraCreatorUserIds ?? []).filter((id) => id.length > 0)),
  ]
  const uniquePairs: ScheduleBotChannelPair[] = []
  const seenPairKeys = new Set<string>()
  for (const pair of input.botChannelPairs) {
    if (!pair.channelId || !pair.botUserId || seenPairKeys.has(pair.key)) continue
    seenPairKeys.add(pair.key)
    uniquePairs.push(pair)
  }

  const notifLookupByBotId = new Map<string, NotificationSettingLookup>()
  for (const botId of uniqueBotIds) {
    notifLookupByBotId.set(botId, { byChannelId: new Map(), byServerId: new Map() })
  }
  const messagesById = new Map<string, HydratedScheduleSourceMessageRow>()
  const botAuthRowByPairKey = new Map<string, RawAuthChannelRow | undefined>()

  if (
    uniqueChannelIds.length === 0
    && uniqueMessageIds.length === 0
    && uniquePairs.length === 0
    && uniqueExtraCreators.length === 0
  ) {
    return {
      readableChannels: [],
      messagesById,
      botAuthRowByPairKey,
      notifLookupByBotId,
      extraCreatorUsers: [],
    }
  }

  const baseStatements: BatchItem<"sqlite">[] = []
  let extraCreatorsIdx = -1
  let readableChannelsIdx = -1
  let messagesIdx = -1
  let notifSettingsIdx = -1

  if (uniqueExtraCreators.length > 0) {
    extraCreatorsIdx = baseStatements.length
    baseStatements.push(
      db
        .select({
          id: user.id,
          name: user.name,
          discriminator: user.discriminator,
          avatarVersion: user.avatarVersion,
        })
        .from(user)
        .where(inJsonTextSetSql(user.id, uniqueExtraCreators)),
    )
  }

  if (uniqueChannelIds.length > 0) {
    readableChannelsIdx = baseStatements.length
    baseStatements.push(
      db
        .select(CHANNEL_COLUMNS)
        .from(communityChannel)
        .where(
          and(
            inJsonTextSetSql(communityChannel.id, uniqueChannelIds),
            messageChannelReadableSql(db, input.callerUserId, CHANNEL_COLUMNS),
          ),
        ),
    )
  }

  if (uniqueMessageIds.length > 0 && uniqueChannelIds.length > 0) {
    messagesIdx = baseStatements.length
    baseStatements.push(
      db
        .select({
          id: communityMessage.id,
          channelId: communityMessage.channelId,
          seq: communityMessage.seq,
          content: communityMessage.content,
          deletedAt: communityMessage.deletedAt,
        })
        .from(communityMessage)
        .where(
          and(
            inJsonTextSetSql(communityMessage.id, uniqueMessageIds),
            inJsonTextSetSql(sql`+${communityMessage.channelId}`, uniqueChannelIds),
          ),
        ),
    )
  }

  if (uniqueBotIds.length > 0) {
    notifSettingsIdx = baseStatements.length
    baseStatements.push(
      db
        .select({
          userId: communityNotificationSetting.userId,
          serverId: communityNotificationSetting.serverId,
          channelId: communityNotificationSetting.channelId,
          level: communityNotificationSetting.level,
        })
        .from(communityNotificationSetting)
        .where(inJsonTextSetSql(communityNotificationSetting.userId, uniqueBotIds)),
    )
  }

  const pairStatements = uniquePairs.map((pair) =>
    buildChannelIdAuthQuery(db, pair.botUserId, true, eq(communityChannel.id, pair.channelId)),
  )

  const firstPairCount = Math.max(0, MAX_HYDRATION_BATCH_STATEMENTS - baseStatements.length)
  const firstBatch = [...baseStatements, ...pairStatements.slice(0, firstPairCount)]
  const firstResults = await runBatchDynamic(db, firstBatch)

  const remainingPairStatements = pairStatements.slice(firstPairCount)
  const remainingResults =
    remainingPairStatements.length > 0
      ? await runChunkedBatchDynamic(
          db,
          remainingPairStatements,
          MAX_HYDRATION_BATCH_STATEMENTS,
        )
      : []

  const extraCreatorUsers =
    extraCreatorsIdx >= 0
      ? (firstResults[extraCreatorsIdx] as HydratedScheduleCreatorUserRow[])
      : []
  const readableChannels =
    readableChannelsIdx >= 0
      ? (firstResults[readableChannelsIdx] as CommunityChannelRow[])
      : []
  const messageRows =
    messagesIdx >= 0
      ? (firstResults[messagesIdx] as HydratedScheduleSourceMessageRow[])
      : []
  for (const row of messageRows) {
    messagesById.set(row.id, row)
  }

  if (notifSettingsIdx >= 0) {
    const settingRows = firstResults[notifSettingsIdx] as Array<{
      userId: string
      serverId: string | null
      channelId: string | null
      level: string
    }>
    for (const row of settingRows) {
      const lookup = notifLookupByBotId.get(row.userId)
      if (!lookup) continue
      const level = row.level as NotificationLevelValue
      if (row.channelId) lookup.byChannelId.set(row.channelId, level)
      else if (row.serverId) lookup.byServerId.set(row.serverId, level)
    }
  }

  const pairResults = [
    ...firstResults.slice(baseStatements.length),
    ...remainingResults,
  ] as Array<Array<RawAuthChannelRow> | undefined>
  for (let i = 0; i < uniquePairs.length; i += 1) {
    botAuthRowByPairKey.set(uniquePairs[i]!.key, pairResults[i]?.[0])
  }

  return {
    readableChannels,
    messagesById,
    botAuthRowByPairKey,
    notifLookupByBotId,
    extraCreatorUsers,
  }
}
