import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import { queryOptions } from "@tanstack/react-query"
import {
  assertNever,
  type CommunityMessageRead,
  type ScheduleActorSummary,
  type ScheduleEvent,
  type ScheduleListResponse,
  type ScheduleOccurrenceStatus,
  type ScheduleRecurrence,
  type ScheduleRunStatus,
  type ScheduleSourceDeliveryStatus,
  type ScheduleSourceMessageStatus,
} from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { webSdk } from "@/lib/alook-sdk"
import { loadCommunityRequest } from "../account-cache-lifecycle"
import { avatarInitial } from "../media/avatar"
import { presentCanonicalMessage } from "../messages/message-wire"
import { ApiError } from "@/lib/errors"
import type { MessagesReadPage, Msg } from "../models/message"

export type ScheduleViewMode = "week" | "agenda"

export type ScheduleBoundMessage = {
  id: string
  authorId?: string
  authorName: string
  authorAvatar: string
  createdAt?: string
  content: string
  attachments?: Msg["attachments"]
}

export type ScheduleBoundMessageState = {
  status: "idle" | "loading" | "ready" | "unavailable" | "error"
  message: ScheduleBoundMessage | null
  onRetry?: () => void
}

type ScheduleActorKind = "human" | "bot"

export type ScheduleActor = {
  id: string
  name: string
  handle?: string | null
  kind: ScheduleActorKind
  avatarUrl?: string | null
}

export type ScheduleSourceKind =
  | "accessible"
  | "private_active"
  | "lost_access"
  | "cannot_post"
  | "message_deleted"

export type ScheduleSourceMessageView = {
  messageId: string
  accessible: boolean
  status?: ScheduleSourceMessageStatus | (string & {})
  deliveryStatus?: ScheduleSourceDeliveryStatus
  sourceKind?: ScheduleSourceKind
  channelLabel?: string | null
  channelId?: string | null
  serverId?: string | null
  seq?: number | null
  excerpt?: string | null
  unavailableReason?: string | null
}

export type ScheduleOccurrenceRunStatus = ScheduleOccurrenceStatus

type ScheduleExecutionSummary = {
  status: ScheduleRunStatus
  scheduledAt?: string | null
  updatedAt?: string | null
  ackedAt?: string | null
  ackResult?: string | null
  lastError?: string | null
}

type ScheduleRecurrenceRule = ScheduleRecurrence

export type ScheduleRecurrenceSummary = {
  recurring: boolean
  label: string
  ruleText?: string | null
  rule?: ScheduleRecurrenceRule | null
  nextRunAt?: string | null
}

export type ScheduleEventItem = {
  id: string
  title: string
  description?: string | null
  creator: ScheduleActor
  startAt: string
  durationMinutes: number
  endAt?: string | null
  timeZone: string
  recurrence: ScheduleRecurrenceSummary
  sourceMessage: ScheduleSourceMessageView
  lastExecution?: ScheduleExecutionSummary | null
}

export type ScheduleOccurrenceItem = {
  occurrenceKey: string
  eventId: string
  startAt: string
  endAt?: string | null
  runStatus?: ScheduleOccurrenceRunStatus | null
  ackedAt?: string | null
  ackResult?: string | null
  event: ScheduleEventItem
}

export type ScheduleListResponseDto = ScheduleListResponse

const WEEKDAY_LABEL_GETTERS = [
  () => m.community_schedule_weekday_sun(),
  () => m.community_schedule_weekday_mon(),
  () => m.community_schedule_weekday_tue(),
  () => m.community_schedule_weekday_wed(),
  () => m.community_schedule_weekday_thu(),
  () => m.community_schedule_weekday_fri(),
  () => m.community_schedule_weekday_sat(),
] as const

const untilDateFmtCache = new Map<string, Intl.DateTimeFormat>()

function formatUntilDate(date: Date): string {
  const locale = getLocale()
  let fmt = untilDateFmtCache.get(locale)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "numeric" })
    untilDateFmtCache.set(locale, fmt)
  }
  return fmt.format(date)
}

export function formatScheduleRecurrence(recurrence: ScheduleRecurrenceRule | null): {
  recurring: boolean
  label: string
  ruleText: string | null
} {
  if (!recurrence) {
    return { recurring: false, label: m.community_schedule_recurrence_one_time(), ruleText: null }
  }
  const interval = Math.max(1, Math.floor(recurrence.interval || 1))
  let base: string
  switch (recurrence.freq) {
    case "hourly":
      base = interval === 1
        ? m.community_schedule_recurrence_hourly()
        : m.community_schedule_recurrence_every_hours({ count: interval })
      break
    case "daily":
      base = interval === 1
        ? m.community_schedule_recurrence_daily()
        : m.community_bots_local_triggers_every_days({ count: interval })
      break
    case "weekly": {
      const days = (recurrence.byWeekday ?? [])
        .filter((d) => d >= 0 && d <= 6)
        .map((d) => WEEKDAY_LABEL_GETTERS[d]!())
      const prefix = interval === 1
        ? m.community_schedule_recurrence_weekly()
        : m.community_schedule_recurrence_every_weeks({ count: interval })
      base = days.length > 0 ? `${prefix} · ${days.join(", ")}` : prefix
      break
    }
    case "monthly":
      base = interval === 1
        ? m.community_schedule_recurrence_monthly()
        : m.community_schedule_recurrence_every_months({ count: interval })
      break
  }

  const limits: string[] = []
  if (recurrence.untilAt) {
    const until = new Date(recurrence.untilAt)
    if (!Number.isNaN(until.getTime())) {
      limits.push(m.community_schedule_recurrence_until({ date: formatUntilDate(until) }))
    }
  }
  if (recurrence.count && recurrence.count > 0) {
    limits.push(
      recurrence.count === 1
        ? m.community_schedule_recurrence_count_one()
        : m.community_schedule_recurrence_count_other({ count: recurrence.count }),
    )
  }

  return {
    recurring: true,
    label: base,
    ruleText: limits.length > 0 ? limits.join(" · ") : null,
  }
}

function mapActor(
  dto: ScheduleActorSummary,
  avatarByUserId: ReadonlyMap<string, string | null>,
): ScheduleActor {
  return {
    id: dto.id,
    name: dto.name,
    handle: dto.handle,
    kind: dto.isBot ? "bot" : "human",
    avatarUrl: avatarByUserId.get(dto.id) ?? null,
  }
}

export function resolveScheduleSourceKind(
  source: Pick<
    ScheduleSourceMessageView,
    "accessible" | "status" | "deliveryStatus" | "sourceKind"
  >,
): ScheduleSourceKind {
  if (source.sourceKind) return source.sourceKind
  if (source.deliveryStatus) {
    switch (source.deliveryStatus) {
      case "ready":
        return source.accessible ? "accessible" : "private_active"
      case "cannot_post":
        return "cannot_post"
      case "lost_access":
        return "lost_access"
      case "message_deleted":
        return "message_deleted"
      default:
        return assertNever(source.deliveryStatus, "ScheduleSourceDeliveryStatus")
    }
  }
  if (source.accessible) return "accessible"
  if (source.status === "deleted") return "message_deleted"
  return "lost_access"
}

export function isScheduleSourceDegraded(
  source: Pick<
    ScheduleSourceMessageView,
    "accessible" | "status" | "deliveryStatus" | "sourceKind"
  >,
): boolean {
  const kind = resolveScheduleSourceKind(source)
  switch (kind) {
    case "accessible":
    case "private_active":
      return false
    case "lost_access":
    case "cannot_post":
    case "message_deleted":
      return true
    default:
      return assertNever(kind, "ScheduleSourceKind")
  }
}

export function isOccurrenceDegraded(occurrence: ScheduleOccurrenceItem): boolean {
  const runStatus = occurrence.runStatus ?? occurrence.event.lastExecution?.status ?? null
  return isScheduleSourceDegraded(occurrence.event.sourceMessage) || runStatus === "blocked_access"
}

function unavailableSourceReason(kind: ScheduleSourceKind, botName: string): string | null {
  switch (kind) {
    case "accessible":
    case "private_active":
      return null
    case "message_deleted":
      return m.community_messages_original_deleted()
    case "cannot_post":
      return m.community_schedule_source_cannot_post_body({ botName })
    case "lost_access":
      return m.community_schedule_source_lost_body({ botName })
    default:
      return assertNever(kind, "ScheduleSourceKind")
  }
}

function mapScheduleEventDto(
  dto: ScheduleEvent,
  avatarByUserId: ReadonlyMap<string, string | null> = new Map(),
): ScheduleEventItem {
  const formatted = formatScheduleRecurrence(dto.recurrence)
  const endMs = Date.parse(dto.startAt) + dto.durationMinutes * 60_000
  const endAt = Number.isFinite(endMs) ? new Date(endMs).toISOString() : null
  const accessible = dto.sourceMessage.accessible
  const sourceKind = resolveScheduleSourceKind({
    accessible,
    status: dto.sourceMessage.status,
    deliveryStatus: dto.sourceMessage.deliveryStatus,
  })

  return {
    id: dto.id,
    title: dto.title,
    description: dto.description || null,
    creator: mapActor(dto.createdBy, avatarByUserId),
    startAt: dto.startAt,
    durationMinutes: dto.durationMinutes,
    endAt,
    timeZone: dto.timeZone,
    recurrence: {
      ...formatted,
      rule: dto.recurrence,
      nextRunAt: dto.nextRunAt,
    },
    sourceMessage: {
      messageId: dto.sourceMessage.id,
      accessible,
      status: dto.sourceMessage.status,
      ...(dto.sourceMessage.deliveryStatus
        ? { deliveryStatus: dto.sourceMessage.deliveryStatus }
        : {}),
      sourceKind,
      channelLabel: accessible ? (dto.sourceMessage.ref ?? dto.sourceMessage.channelRef) : null,
      channelId: accessible ? (dto.sourceMessage.channelId ?? null) : null,
      serverId: accessible ? (dto.sourceMessage.serverId ?? null) : null,
      seq: accessible ? (dto.sourceMessage.seq ?? null) : null,
      excerpt: accessible ? dto.sourceMessage.preview : null,
      unavailableReason: unavailableSourceReason(sourceKind, dto.createdBy.name),
    },
    lastExecution: dto.lastExecution
      ? {
          status: dto.lastExecution.status,
          scheduledAt: dto.lastExecution.scheduledAt,
          updatedAt: dto.lastExecution.updatedAt,
          ackedAt: dto.lastExecution.ackedAt ?? null,
          ackResult: dto.lastExecution.ackResult ?? null,
          lastError: dto.lastExecution.lastError,
        }
      : null,
  }
}

export function mapScheduleListResponse(
  response: ScheduleListResponseDto,
  avatarByUserId: ReadonlyMap<string, string | null> = new Map(),
): {
  events: ScheduleEventItem[]
  occurrences: ScheduleOccurrenceItem[]
  creators: ScheduleActor[]
} {
  const events = response.events.map((dto) => mapScheduleEventDto(dto, avatarByUserId))
  const eventById = new Map(events.map((item) => [item.id, item]))
  const occurrences: ScheduleOccurrenceItem[] = []
  for (const occ of response.occurrences) {
    const event = eventById.get(occ.eventId)
    if (!event) continue
    occurrences.push({
      occurrenceKey: occ.occurrenceKey,
      eventId: occ.eventId,
      startAt: occ.startAt,
      endAt: occ.endAt,
      runStatus: occ.runStatus,
      ackedAt: occ.ackedAt ?? null,
      ackResult: occ.ackResult ?? null,
      event,
    })
  }
  const creators = response.creators.map((actor) => mapActor(actor, avatarByUserId))
  return { events, occurrences, creators }
}

export function scheduleEventsQueryOptions(params: {
  from: string
  to: string
}) {
  return queryOptions({
    queryKey: communityKeys.scheduleEvents(params),
    queryFn: async ({ client, signal }): Promise<ScheduleListResponseDto> => {
      const token = captureCommunityLiveSnapshotToken(client)
      return loadCommunityRequest(
        (options) => webSdk.schedule.listEvents({ from: params.from, to: params.to }, options),
        token,
        signal,
      )
    },
  })
}

export function presentScheduleBoundMessage(read: Pick<CommunityMessageRead, "message"> & Partial<Pick<CommunityMessageRead, "profiles">>): ScheduleBoundMessage {
  const profilesById = new Map((read.profiles ?? []).map((profile) => [profile.id, profile]))
  const presented = presentCanonicalMessage(read.message)
  const authorProfile = read.message.authorId ? profilesById.get(read.message.authorId) : undefined
  const authorName = authorProfile?.name ?? presented.authorName ?? m.community_channels_forum_count_unknown()
  const authorAvatar = authorProfile?.avatar ?? presented.authorAvatar ?? avatarInitial(authorName)

  return {
    id: presented.id,
    authorId: read.message.authorId,
    authorName,
    authorAvatar,
    createdAt: presented.createdAt,
    content: presented.content ?? "",
    ...(presented.attachments ? { attachments: presented.attachments } : {}),
  }
}

export type ScheduleSourceMessageTarget = {
  messageId: string
  channelId?: string | null
  seq?: number | null
}

export function scheduleSourceMessageQueryOptions(target: string | ScheduleSourceMessageTarget) {
  const normalized: ScheduleSourceMessageTarget = typeof target === "string"
    ? { messageId: target }
    : target
  const cacheKey = normalized.channelId && normalized.seq != null
    ? `${normalized.channelId}#${normalized.seq}`
    : normalized.messageId
  return queryOptions({
    queryKey: communityKeys.scheduleSourceMessage(cacheKey),
    queryFn: async ({ client, signal }): Promise<ScheduleBoundMessage> => {
      const token = captureCommunityLiveSnapshotToken(client)
      if (normalized.channelId && normalized.seq != null) {
        const query = { anchorSeq: normalized.seq, limit: 1 }
        const page = await loadCommunityRequest(
          (o) => webSdk.messages.list<MessagesReadPage>(normalized.channelId!, query, o), token, signal,
        )
        const matched = (page.messages ?? []).find((message) => message.seq === normalized.seq)
        if (!matched) throw new ApiError("Source message not found", 404)
        return presentScheduleBoundMessage({ message: matched, profiles: page.profiles ?? [] })
      }
      const read = await loadCommunityRequest(
        (o) => webSdk.messages.get<CommunityMessageRead>(normalized.messageId, o), token, signal,
      )
      return presentScheduleBoundMessage(read)
    },
  })
}
