import { z } from "zod"
import type { BotErrorEmbed, BotMemoryUpdateEmbed, BotTriggerRequestPayload, BuiltinMemeSlug, CommunityChannelResource, CommunityMessageResource, CommunityMessageAttachment, CommunityMessagesRead, DecisionCardEmbed, EmailSendApprovalEmbed, ForwardedMessageEmbed, WorkTurnEmbed } from "@alook/shared"
import type { InfiniteData } from "@tanstack/react-query"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import type { FlightRect } from "@/lib/motion/lightbox-flight"

// ── Messages ───────────────────────────────────────────────────────────────
export type AttachmentPreview = Pick<CommunityMessageAttachment, "name" | "url"> & Partial<Omit<CommunityMessageAttachment, "name" | "url">>

type AttachmentMetadata = Pick<CommunityMessageAttachment, "name" | "url"> & {
  id?: CommunityMessageAttachment["id"]
  contentType?: NonNullable<CommunityMessageAttachment["contentType"]>
  sizeBytes?: NonNullable<CommunityMessageAttachment["sizeBytes"]>
}

export type FileAttachment = AttachmentMetadata & { kind: "file"; size: string }

type AttachmentDisplayMode = "sticker"

export type Attachment =
  | (AttachmentMetadata & {
      kind: "image"
      thumbnailUrl?: string
      width?: number
      height?: number
      displayMode?: AttachmentDisplayMode | null
    })
  | FileAttachment

export type ImagePreviewItem = {
  key?: string
  attachmentId?: string
  originalUrl: string
  thumbnailUrl?: string
  name: string
  width?: number
  height?: number
  displayMode?: AttachmentDisplayMode | null
}

export type ImagePreview = ImagePreviewItem & {
  images?: readonly ImagePreviewItem[]
  originRect?: FlightRect | null
}

const optionalString = z.string().optional().catch(undefined)
const optionalNumber = z.number().optional().catch(undefined)
const optionalObject = <Shape extends z.ZodRawShape>(shape: Shape) => z.object(shape).optional().catch(undefined)

export const MessageEmbedSchema = z.object({
  title: z.string(),
  provider: optionalString, url: optionalString, desc: optionalString, color: optionalString,
  image: optionalObject({ url: z.string(), width: optionalNumber, height: optionalNumber }),
  thumbnail: optionalObject({ url: z.string() }),
  fields: z.array(z.object({ name: z.string(), value: z.string(), inline: z.boolean().optional().catch(undefined) }).optional().catch(undefined))
    .transform((rows) => { const valid = rows.filter((row) => row !== undefined); return valid.length ? valid : undefined }).optional().catch(undefined),
  footer: optionalObject({ text: z.string(), iconUrl: optionalString }),
  author: optionalObject({ name: z.string(), url: optionalString, iconUrl: optionalString }),
})

type Embed = z.infer<typeof MessageEmbedSchema>

export type Reaction = NonNullable<CommunityMessageResource["reactions"]>[number]
export type ReplyTarget = Pick<NonNullable<CommunityMessageResource["replyTo"]>, "id" | "authorId" | "authorName"> & {
  text: string
}

export type Msg = Pick<CommunityMessageResource, "id" | "type"> & Partial<Omit<CommunityMessageResource,
  "id" | "type" | "channelId" | "replyToId" | "clientNonce" | "attachments" | "embeds" | "authorAvatar" | "thread" | "replyTo" | "botTrigger"
>> & {
  replyTo?: NonNullable<CommunityMessageResource["replyTo"]> & { text: string; loading?: boolean }
  color?: string
  failed?: boolean
  clientNonce?: string
  attachments?: Attachment[]
  embeds?: Embed[]
  pages?: AlookPageEmbed[]
  botTrigger?: BotTriggerRequestPayload
  emailSendApproval?: EmailSendApprovalEmbed
  decisionCard?: DecisionCardEmbed
  botError?: BotErrorEmbed
  botMemoryUpdate?: BotMemoryUpdateEmbed
  forwarded?: ForwardedMessageEmbed
  workTurn?: WorkTurnEmbed
  authorAvatar?: string
  thread?: CommunityMessageResource["thread"]
}

export type MessageInput = CommunityMessageResource & { failed?: boolean }
export type CanonicalMessage = CommunityMessageResource

export function applyMessageReaction(source: Msg["reactions"], emoji: string, userId: string, add: boolean, viewerId: string | null): Reaction[] {
  const rows = (source ?? []).map((row) => ({ ...row, userIds: [...row.userIds] }))
  const row = rows.find((candidate) => candidate.emoji === emoji)
  if (add) {
    if (row && !row.userIds.includes(userId)) row.userIds.push(userId)
    else if (!row) rows.push({ emoji, count: 1, me: userId === viewerId, userIds: [userId] })
  } else if (row) row.userIds = row.userIds.filter((id) => id !== userId)
  return rows.filter((row) => row.userIds.length).map((row) => ({ ...row, count: row.userIds.length, me: viewerId !== null && row.userIds.includes(viewerId) }))
}

export function isApprovalCardMessage(
  message: Pick<Msg, "botCreation" | "serverSetup" | "botTrigger" | "emailSendApproval">,
): boolean {
  return Boolean(message.botCreation || message.serverSetup || message.botTrigger || message.emailSendApproval)
}

export function isWorkAgentApprovalCardMessage(
  message: Pick<Msg, "botCreation" | "serverSetup" | "botTrigger">,
): boolean {
  return Boolean(
    (message.botCreation && message.botCreation.requesterId === message.botCreation.ownerUserId)
    || (message.serverSetup && message.serverSetup.requesterId === message.serverSetup.ownerUserId)
    || (message.botTrigger && message.botTrigger.requesterId === message.botTrigger.ownerUserId),
  )
}

export function messageProfileIds(message: Partial<Pick<CommunityMessageResource, "authorId" | "replyTo" | "thread" | "approval" | "botCreation" | "serverSetup" | "botTrigger">>): string[] {
  return [
    ...(message.authorId ? [message.authorId] : []),
    ...(message.botCreation ? [message.botCreation.requesterId, ...message.botCreation.bots.flatMap((bot) => bot.createdBot ? [bot.createdBot.id] : [])] : []),
    ...(message.serverSetup ? [message.serverSetup.requesterId, ...message.serverSetup.members.map((member) => member.userId)] : []),
    ...(message.botTrigger ? [message.botTrigger.requesterId] : []),
    ...(message.replyTo?.authorId ? [message.replyTo.authorId] : []),
    ...(message.thread?.participants ?? []).map((participant) => participant.id),
    ...[message.approval?.otherProfile, message.approval?.botProfile, message.approval?.waitingOnProfile]
      .flatMap((profile) => profile?.id ? [profile.id] : []),
  ]
}

// `grouped` is a RENDER-TIME decision (computed by `message-list.tsx`'s
// cluster-building `useMemo`, based on adjacent messages' author/timestamp)
// — never a fact about a message itself, so it never belonged on `Msg`
// (#7). `<Message>` and any other consumer that needs the clustering
// decision takes a `RenderMsg`, not a bare `Msg` with `grouped` spread on.
export type RenderMsg = Msg & { grouped: boolean; avatarSeed?: string }

// ── Threads / forum ──────────────────────────────────────────────────────────
// Child-thread summaries shown in side panels and forum lists. Actual
// message content for a thread or post is loaded into `ctx.messages` once the
// user navigates into the child channel — these summaries don't carry messages.
export type Thread = Pick<CommunityChannelResource, "id" | "messageCount"> & {
  name: NonNullable<CommunityChannelResource["name"]>
  lastMessageAt: NonNullable<CommunityChannelResource["lastMessageAt"]>
  pinnedAt?: string | null
  parent: Omit<ReplyTarget, "id">
  parentSeq?: CommunityMessageResource["seq"]
  openerMessageId?: CommunityMessageResource["id"]
}

export type ForumThread = Thread & Required<Pick<CommunityMessageResource,
  "authorId" | "authorAvatar" | "authorAvatarVersion"
>> & {
  openerMessageId: CommunityMessageResource["id"]
  openerCreatedAt?: CommunityMessageResource["createdAt"]
  archived?: boolean
  tags: NonNullable<NonNullable<CommunityMessageResource["thread"]>["tags"]>
  preview: string
  participants: NonNullable<NonNullable<CommunityMessageResource["thread"]>["participants"]>
  participantCount: NonNullable<NonNullable<CommunityMessageResource["thread"]>["participantCount"]>
}

export type SendAttachment = {
  file: File
  thumbnailBlob?: Blob
  previewObjectUrl?: string
  width?: number
  height?: number
  existingAttachmentId?: string
  hasThumbnail?: boolean
  builtinMemeSlug?: BuiltinMemeSlug
  sourceUrl?: string
  displayMode?: AttachmentDisplayMode | null
}

export type MessagesPage = Partial<{ [Field in keyof CommunityMessagesRead["page"]]: NonNullable<CommunityMessagesRead["page"][Field]> }> & {
  messages: MessageInput[]
  hasMore?: CommunityMessagesRead["page"]["hasMoreOlder"]
  cursor?: NonNullable<CommunityMessagesRead["page"]["olderCursor"]>
}

export type MessagesReadPage = MessagesPage & Pick<CommunityMessagesRead, "profiles" | "relatedMessages" | "refs">

export type MessagesWindowPage = Omit<MessagesPage, "messages"> & { messages: Array<Pick<CommunityMessageResource, "id"> & Partial<Pick<CommunityMessageResource, "seq">>>; newestCursor?: string }

export function messageWindowPage(page: MessagesPage | MessagesReadPage): MessagesWindowPage {
  let newestCursor: string | undefined
  for (const message of page.messages) {
    if (!message.createdAt) continue
    const cursor = `${message.createdAt}|${message.id}`
    if (newestCursor === undefined || cursor > newestCursor) newestCursor = cursor
  }
  const { profiles: _profiles, relatedMessages: _relatedMessages, refs: _refs, ...window } = page as MessagesReadPage
  return { ...window, messages: page.messages.map((message) => ({ id: message.id, ...(message.seq === undefined ? {} : { seq: message.seq }) })), ...(newestCursor ? { newestCursor } : {}) }
}

// Discriminated pageParam. The queryFn dispatches on `mode` — the URL param
// map is: newest → no param, older → cursor, newer/since → since, anchor →
// anchor. Since also powers bounded reconnect catch-up without refetching
// every cached historical page.
export type MessagesPageParam =
  | { mode: "newest" }
  | { mode: "anchor"; anchor: string }
  | { mode: "anchorSeq"; anchorSeq: number }
  | { mode: "since"; since: string }
  | { mode: "older"; cursor: string }
  | { mode: "newer"; cursor: string }

export type MessageWindowData = InfiniteData<MessagesWindowPage, MessagesPageParam>
