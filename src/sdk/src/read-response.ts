import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { COMMUNITY_CONTRACT_HEADER } from "@alook/shared/community-contract"
import {
  CommunityConversationEntryReadSchema, CommunityMessagePostedSchema, CommunityMessageReadSchema, communityReadSchemas,
} from "@alook/shared/community-resources"
import { AlookSchemaMismatchError } from "./errors"
import { communityReadTarget } from "./read-target"

export { communityReadTarget } from "./read-target"
const fail = (message: string): never => {
  throw new Error(message)
}

export function decodeCommunityReadResponse(
  path: string,
  method: string | undefined,
  response: Response,
  value: unknown,
  requestedContract: number = BUSINESS_SCHEMA_VERSION,
): unknown {
  const target = communityReadTarget(path, method)
  if (!target) return value
  const params = new URL(path, "https://alook.invalid").searchParams
  if (target.resource === "entry" && params.get("entry") !== "1") fail("Community entry protocol confirmation mismatch")
  const bodyVersion = typeof value === "object" && value !== null && "contractVersion" in value ? value.contractVersion : undefined
  if (Number.isSafeInteger(bodyVersion) && Number(bodyVersion) > BUSINESS_SCHEMA_VERSION) {
    throw new AlookSchemaMismatchError(Number(bodyVersion), "Community read protocol confirmation mismatch")
  }
  if (
    requestedContract !== BUSINESS_SCHEMA_VERSION
    || response.headers.get(COMMUNITY_CONTRACT_HEADER) !== String(BUSINESS_SCHEMA_VERSION)
    || bodyVersion !== BUSINESS_SCHEMA_VERSION
  ) fail("Community read protocol confirmation mismatch")

  const schemas = communityReadSchemas(requestedContract)
  const assertScope = (...ids: string[]) => {
    for (const id of ids) if ("channelId" in target && id !== target.channelId) fail("Community read resource scope mismatch")
  }
  if (target.resource === "entry") {
    const data = CommunityConversationEntryReadSchema.parse(value)
    assertScope(data.channelId)
    const boundary = params.get("newAfterSeq")
    if (boundary !== null && String(data.newBoundary.afterSeq) !== boundary) fail("Community entry New snapshot mismatch")
    return { ...data, messages: data.messages }
  }
  if (target.resource === "message") {
    const data = CommunityMessageReadSchema.parse(value)
    if (data.channelId !== data.message.channelId || data.message.id !== target.messageId) {
      fail("Community message resource scope mismatch")
    }
    return data
  }
  if (target.resource === "metadata") {
    const data = schemas.channel.parse(value)
    assertScope(data.channelId, data.channel.id, data.access.channelId)
    return { ...data.channel, accessDecision: data.access }
  }
  if (target.resource === "posted") {
    const data = CommunityMessagePostedSchema.parse(value)
    assertScope(data.channelId, data.message.channelId)
    if (
      data.thread && (
        data.thread.id !== data.threadId || data.thread.parentChannelId !== data.channelId
        || data.thread.parentMessageId !== data.message.id
      )
    ) fail("Community posted thread scope mismatch")
    if (data.initialReply && (!data.threadId || data.initialReply.message.channelId !== data.threadId)) {
      fail("Community posted initial reply scope mismatch")
    }
    return {
      profiles: data.profiles, message: data.message, deduped: data.deduped,
      ...(data.relatedMessages ? { relatedMessages: data.relatedMessages } : {}),
      ...(data.threadId ? { threadId: data.threadId } : {}),
      ...(data.thread ? { thread: data.thread } : {}),
      ...(data.initialReply ? { initialReply: data.initialReply } : {}),
      ...(data.localWakes?.length ? { localWakes: data.localWakes } : {}),
    }
  }
  if (target.resource === "messages") {
    const data = schemas.messages.parse(value)
    assertScope(data.channelId, data.surfaceReceipt.channelId, ...data.messages.map((m) => m.channelId))
    return {
      profiles: data.profiles, messages: data.messages,
      ...(data.relatedMessages ? { relatedMessages: data.relatedMessages } : {}),
      ...(data.refs ? { refs: data.refs } : {}),
      olderCursor: data.page.olderCursor ?? undefined, newerCursor: data.page.newerCursor ?? undefined,
      hasMoreOlder: data.page.hasMoreOlder, hasMoreNewer: data.page.hasMoreNewer,
      latestSeq: data.page.latestSeq, surfaceReceipt: data.surfaceReceipt,
    }
  }
  if (target.resource === "read") {
    const data = schemas.readAdvance.parse(value)
    assertScope(data.channelId)
    return { changed: data.changed, targetSeq: data.targetSeq, revision: data.revision }
  }
  if (target.resource === "threads") {
    const data = schemas.threads.parse(value)
    assertScope(data.channelId, data.channel.id)
    const children = new Set(data.threads.map((t) => t.id))
    const profiles = new Set(data.included.profiles.map((p) => p.id))
    const openers = new Set(data.threads.flatMap((t) => (t.parentMessageId ? [t.parentMessageId] : [])))
    if (data.threads.some((t) => t.parentChannelId !== target.channelId || t.serverId !== data.channel.serverId)) {
      fail("Thread resource scope mismatch")
    }
    if (data.included.messages.some((m) => m.channelId !== target.channelId && !children.has(m.channelId))) {
      fail("Included message scope mismatch")
    }
    if (data.included.tags.some((row) => !openers.has(row.messageId))) fail("Included tag scope mismatch")
    if (data.included.participantCounts.some((row) => !children.has(row.channelId))) fail("Participant count scope mismatch")
    for (const member of data.included.members) {
      if (!children.has(member.channelId) || member.relation !== "notify") fail("Included member scope mismatch")
      if (!profiles.has(member.userId)) fail("Included member profile missing")
    }
    return data
  }
  const data = schemas.members.parse(value)
  assertScope(data.channelId)
  if (params.get("relation") !== data.relation) fail("Community member relation mismatch")
  const profiles = new Set(data.profiles.map((p) => p.id))
  for (const member of data.members) {
    assertScope(member.channelId)
    if (member.relation !== data.relation) fail("Community member resource relation mismatch")
    if (!profiles.has(member.userId)) fail("Community member profile missing")
  }
  return data
}
