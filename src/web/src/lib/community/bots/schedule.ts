import { queryOptions } from "@tanstack/react-query"
import {
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  type CommunityMessageRead,
  type ScheduleActorSummary,
  type ScheduleEvent,
  type ScheduleListResponse,
  type ScheduleOccurrenceStatus,
  type ScheduleRecurrence,
  type ScheduleRunStatus,
  type ScheduleSourceMessageStatus,
} from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { captureCommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { apiFetchCommunity } from "../account-cache-lifecycle"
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

export type ScheduleSourceMessageView = {
  messageId: string
  accessible: boolean
  status?: ScheduleSourceMessageStatus | (string & {})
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

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

export function formatScheduleRecurrence(recurrence: ScheduleRecurrenceRule | null): {
  recurring: boolean
  label: string
  ruleText: string | null
} {
  if (!recurrence) {
    return { recurring: false, label: "One-time", ruleText: null }
  }
  const interval = Math.max(1, Math.floor(recurrence.interval || 1))
  let base: string
  switch (recurrence.freq) {
    case "hourly":
      base = interval === 1 ? "Hourly" : `Every ${interval} hours`
      break
    case "daily":
      base = interval === 1 ? "Daily" : `Every ${interval} days`
      break
    case "weekly": {
      const days = (recurrence.byWeekday ?? [])
        .filter((d) => d >= 0 && d <= 6)
        .map((d) => WEEKDAY_LABELS[d])
      const prefix = interval === 1 ? "Weekly" : `Every ${interval} weeks`
      base = days.length > 0 ? `${prefix} · ${days.join(", ")}` : prefix
      break
    }
    case "monthly":
      base = interval === 1 ? "Monthly" : `Every ${interval} months`
      break
  }

  const limits: string[] = []
  if (recurrence.untilAt) {
    const until = new Date(recurrence.untilAt)
    if (!Number.isNaN(until.getTime())) {
      limits.push(
        `until ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(until)}`,
      )
    }
  }
  if (recurrence.count && recurrence.count > 0) {
    limits.push(`${recurrence.count} ${recurrence.count === 1 ? "time" : "times"}`)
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

function unavailableSourceReason(status: ScheduleSourceMessageStatus): string {
  if (status === "deleted") {
    return "The original message was deleted. Content is hidden and automatic replies cannot be posted."
  }
  return "Access to the original conversation was lost. Content is hidden and automatic replies cannot be posted."
}

function mapScheduleEventDto(
  dto: ScheduleEvent,
  avatarByUserId: ReadonlyMap<string, string | null> = new Map(),
): ScheduleEventItem {
  const formatted = formatScheduleRecurrence(dto.recurrence)
  const endMs = Date.parse(dto.startAt) + dto.durationMinutes * 60_000
  const endAt = Number.isFinite(endMs) ? new Date(endMs).toISOString() : null
  const accessible = dto.sourceMessage.accessible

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
      channelLabel: accessible ? (dto.sourceMessage.ref ?? dto.sourceMessage.channelRef) : null,
      channelId: accessible ? (dto.sourceMessage.channelId ?? null) : null,
      serverId: accessible ? (dto.sourceMessage.serverId ?? null) : null,
      seq: accessible ? (dto.sourceMessage.seq ?? null) : null,
      excerpt: accessible ? dto.sourceMessage.preview : null,
      unavailableReason: accessible ? null : unavailableSourceReason(dto.sourceMessage.status),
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
      const search = new URLSearchParams({
        from: params.from,
        to: params.to,
      })
      return apiFetchCommunity<ScheduleListResponseDto>(
        `/api/community/schedule/events?${search.toString()}`,
        { signal },
        token,
      )
    },
  })
}

export function presentScheduleBoundMessage(read: Pick<CommunityMessageRead, "message"> & Partial<Pick<CommunityMessageRead, "profiles">>): ScheduleBoundMessage {
  const profilesById = new Map((read.profiles ?? []).map((profile) => [profile.id, profile]))
  const presented = presentCanonicalMessage(read.message)
  const authorProfile = read.message.authorId ? profilesById.get(read.message.authorId) : undefined
  const authorName = authorProfile?.name ?? presented.authorName ?? "Unknown"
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
        const page = await apiFetchCommunity<MessagesReadPage>(
          `/api/community/channels/${encodeURIComponent(normalized.channelId)}/messages?anchorSeq=${normalized.seq}&limit=1`,
          {
            signal,
            headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION) },
          },
          token,
        )
        const matched = (page.messages ?? []).find((message) => message.seq === normalized.seq)
        if (!matched) {
          throw new ApiError("Source message not found", 404)
        }
        return presentScheduleBoundMessage({
          message: matched,
          profiles: page.profiles ?? [],
        })
      }
      const read = await apiFetchCommunity<CommunityMessageRead>(
        `/api/community/messages/${encodeURIComponent(normalized.messageId)}`,
        {
          signal,
          headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION) },
        },
        token,
      )
      return presentScheduleBoundMessage(read)
    },
  })
}
