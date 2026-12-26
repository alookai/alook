import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { COMMUNITY_CONTRACT_HEADER } from "@alook/shared/community-contract"
import {
  CommunityConversationEntryReadSchema,
  CommunityMessagePostedSchema,
  CommunityMessageReadSchema,
  communityReadSchemas,
} from "@alook/shared/community-resources"
import { AlookSchemaMismatchError } from "./errors"
import { communityReadTarget } from "./read-target"

export { communityReadTarget } from "./read-target"

export function decodeCommunityReadResponse(
  path: string,
  method: string | undefined,
  response: Response,
  value: unknown,
  requestedContract: number = BUSINESS_SCHEMA_VERSION,
): unknown {
  const target = communityReadTarget(path, method)
  if (!target) return value
  if (target.resource === "entry" && new URL(path, "https://alook.invalid").searchParams.get("entry") !== "1") {
    throw new Error("Community entry protocol confirmation mismatch")
  }
  const bodyVersion = typeof value === "object" && value !== null && "contractVersion" in value
    ? value.contractVersion
    : undefined
  if (Number.isSafeInteger(bodyVersion) && Number(bodyVersion) > BUSINESS_SCHEMA_VERSION) {
    throw new AlookSchemaMismatchError(Number(bodyVersion), "Community read protocol confirmation mismatch")
  }
  if (
    requestedContract !== BUSINESS_SCHEMA_VERSION
    || response.headers.get(COMMUNITY_CONTRACT_HEADER) !== String(BUSINESS_SCHEMA_VERSION)
    || bodyVersion !== BUSINESS_SCHEMA_VERSION
  ) {
    throw new Error("Community read protocol confirmation mismatch")
  }
  const schemas = communityReadSchemas(requestedContract)
  const assertScope = (channelId: string) => {
    if (channelId !== target.channelId) {
      throw new Error("Community read resource scope mismatch")
    }
  }
  if (target.resource === "entry") {
    const data = CommunityConversationEntryReadSchema.parse(value)
    assertScope(data.channelId)
    const requestedBoundary = new URL(path, "https://alook.invalid").searchParams.get("newAfterSeq")
    if (requestedBoundary !== null && String(data.newBoundary.afterSeq) !== requestedBoundary) {
      throw new Error("Community entry New snapshot mismatch")
    }
    return { ...data, messages: data.messages }
  }
  if (target.resource === "message") {
    const data = CommunityMessageReadSchema.parse(value)
    if (data.channelId !== data.message.channelId || data.message.id !== target.messageId) {
      throw new Error("Community message resource scope mismatch")
    }
    return data
  }
  if (target.resource === "metadata") {
    const data = schemas.channel.parse(value)
    assertScope(data.channelId)
    assertScope(data.channel.id)
    assertScope(data.access.channelId)
    return { ...data.channel, accessDecision: data.access }
  }
  if (target.resource === "posted") {
    const data = CommunityMessagePostedSchema.parse(value)
    assertScope(data.channelId)
    assertScope(data.message.channelId)
    if (
      data.thread
      && (
        data.thread.id !== data.threadId
        || data.thread.parentChannelId !== data.channelId
        || data.thread.parentMessageId !== data.message.id
      )
    ) {
      throw new Error("Community posted thread scope mismatch")
    }
    if (data.initialReply && (!data.threadId || data.initialReply.message.channelId !== data.threadId)) {
      throw new Error("Community posted initial reply scope mismatch")
    }
    return {
      profiles: data.profiles,
      ...(data.relatedMessages ? { relatedMessages: data.relatedMessages } : {}),
      message: data.message,
      deduped: data.deduped,
      ...(data.threadId ? { threadId: data.threadId } : {}),
      ...(data.thread ? { thread: data.thread } : {}),
      ...(data.initialReply ? { initialReply: data.initialReply } : {}),
      ...(data.localWakes?.length ? { localWakes: data.localWakes } : {}),
    }
  }
  if (target.resource === "messages") {
    const data = schemas.messages.parse(value)
    assertScope(data.channelId)
    assertScope(data.surfaceReceipt.channelId)
    for (const message of data.messages) {
      assertScope(message.channelId)
    }
    return {
      profiles: data.profiles,
      ...(data.relatedMessages ? { relatedMessages: data.relatedMessages } : {}),
      ...(data.refs ? { refs: data.refs } : {}),
      messages: data.messages,
      olderCursor: data.page.olderCursor ?? undefined,
      newerCursor: data.page.newerCursor ?? undefined,
      hasMoreOlder: data.page.hasMoreOlder,
      hasMoreNewer: data.page.hasMoreNewer,
      latestSeq: data.page.latestSeq,
      surfaceReceipt: data.surfaceReceipt,
    }
  }
  if (target.resource === "read") {
    const data = schemas.readAdvance.parse(value)
    assertScope(data.channelId)
    return { changed: data.changed, targetSeq: data.targetSeq, revision: data.revision }
  }
  if (target.resource === "threads") {
    const data = schemas.threads.parse(value)
    assertScope(data.channelId)
    assertScope(data.channel.id)
    const children = new Set(data.threads.map((thread) => thread.id))
    for (const thread of data.threads) {
      if (thread.parentChannelId !== target.channelId || thread.serverId !== data.channel.serverId) {
        throw new Error("Thread resource scope mismatch")
      }
    }
    for (const message of data.included.messages) {
      if (message.channelId !== target.channelId && !children.has(message.channelId)) {
        throw new Error("Included message scope mismatch")
      }
    }
    const profiles = new Set(data.included.profiles.map((profile) => profile.id))
    const openerIds = new Set(data.threads.flatMap((thread) => (thread.parentMessageId ? [thread.parentMessageId] : [])))
    if (data.included.tags.some((row) => !openerIds.has(row.messageId))) {
      throw new Error("Included tag scope mismatch")
    }
    if (data.included.participantCounts.some((row) => !children.has(row.channelId))) {
      throw new Error("Participant count scope mismatch")
    }
    for (const member of data.included.members) {
      if (!children.has(member.channelId) || member.relation !== "notify") {
        throw new Error("Included member scope mismatch")
      }
      if (!profiles.has(member.userId)) {
        throw new Error("Included member profile missing")
      }
    }
    return data
  }
  const data = schemas.members.parse(value)
  assertScope(data.channelId)
  const requested = new URL(path, "https://alook.invalid").searchParams.get("relation")
  if (requested !== data.relation) {
    throw new Error("Community member relation mismatch")
  }
  const profiles = new Set(data.profiles.map((profile) => profile.id))
  for (const member of data.members) {
    assertScope(member.channelId)
    if (member.relation !== data.relation) {
      throw new Error("Community member resource relation mismatch")
    }
    if (!profiles.has(member.userId)) {
      throw new Error("Community member profile missing")
    }
  }
  return data
}
