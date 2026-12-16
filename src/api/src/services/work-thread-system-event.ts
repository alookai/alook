import { createLogger, formatCanonicalMessageRef, formatRef, parseRef } from "@alook/shared"
import type { ApiCommunityActor } from "../types"
import { createCommunityMessage } from "./message-create"
import type { ApiDispatchDeps } from "./message-dispatcher"

const log = createLogger({ service: "api-work-thread-system-event" })

function formatWorkThreadAckSummary(
  applied: ReadonlyArray<{ channel: string; seq: number }>,
): string | null {
  if (applied.length === 0) return null
  if (applied.length === 1) {
    const only = applied[0]!
    return `Marked ${formatCanonicalMessageRef(only.channel, only.seq)} read`
  }
  const refs = applied
    .slice(0, 3)
    .map((cursor) => formatCanonicalMessageRef(cursor.channel, cursor.seq))
  const suffix = applied.length > 3 ? ` +${applied.length - 3} more` : ""
  return `Marked ${applied.length} conversations read (${refs.join(", ")}${suffix})`
}

export async function emitWorkThreadAckReceipt(
  deps: ApiDispatchDeps,
  actor: ApiCommunityActor,
  applied: ReadonlyArray<{ channel: string; channelId?: string; seq: number }>,
  changedChannelIds?: ReadonlySet<string>,
): Promise<void> {
  if (actor.kind !== "work_thread_machine" || !changedChannelIds || changedChannelIds.size === 0) {
    return
  }
  const changedApplied = applied.filter(
    (cursor) => cursor.channelId && changedChannelIds.has(cursor.channelId),
  )
  const summary = formatWorkThreadAckSummary(changedApplied)
  if (summary) await emitWorkThreadSystemEvent(deps, actor, summary)
}

export function normalizeWorkThreadRef(rawRef: string): string {
  const trimmed = rawRef.trim()
  try {
    return formatRef(parseRef(trimmed))
  } catch {
    return trimmed
  }
}

export function formatWorkThreadPropertySummary(params: {
  action: "set" | "remove"
  channel: string
  seq: number
  type: "emoji" | "tag"
  value?: unknown
}): string {
  const ref = formatCanonicalMessageRef(normalizeWorkThreadRef(params.channel), params.seq)
  if (params.type === "emoji") {
    const emoji = typeof params.value === "string" && params.value.trim() ? params.value.trim() : "reaction"
    return params.action === "set" ? `Added ${emoji} to ${ref}` : `Removed ${emoji} on ${ref}`
  }
  const tags = Array.isArray(params.value)
    ? params.value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : typeof params.value === "string" && params.value.trim()
      ? [params.value.trim()]
      : []
  const tagLabel = tags.length > 0 ? tags.join(", ") : "tags"
  return params.action === "set" ? `Tagged ${ref} (${tagLabel})` : `Removed tags on ${ref} (${tagLabel})`
}

export async function emitWorkThreadSystemEvent(
  deps: ApiDispatchDeps,
  actor: ApiCommunityActor,
  content: string,
): Promise<void> {
  if (actor.kind !== "work_thread_machine") return
  const trimmed = content.trim()
  if (!trimmed) return
  try {
    const res = await createCommunityMessage(deps, {
      authorId: actor.ownerUserId,
      authorKind: "human",
      target: { kind: "work_thread", channelId: actor.workThreadId },
      type: "system",
      body: { content: trimmed },
      source: "cli",
      explicitMentionedUserIds: [],
      skipAuthorWatermark: true,
    })
    if (!res.ok) {
      log.warn("work_thread_system_event_rejected", {
        workThreadId: actor.workThreadId,
        status: res.status,
        error: res.error,
      })
    }
  } catch (err) {
    log.warn("work_thread_system_event_failed", {
      workThreadId: actor.workThreadId,
      err: err instanceof Error ? err.message : String(err),
    })
  }
}
