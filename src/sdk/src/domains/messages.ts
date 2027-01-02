import type {
  CommunityConversationEntryRead,
  CommunityMessagePosted,
  CommunityMessageRead,
  CommunityMessageRefs,
  CommunityMessageResource,
  CommunityMessageSurfaceReceipt,
  CommunityReactionDetailsRead,
  CommunityResourceProfile,
  ForwardMessagesRequest,
  MentionType,
} from "@alook/shared"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const BASE = "/api/community/messages"
const msg = (id: string) => `${BASE}/${enc(id)}`
const channelMsgs = (channelId: string) => `/api/community/channels/${enc(channelId)}/messages`

function isRetryableMessageNonce(nonce: string | undefined): boolean {
  return typeof nonce === "string" && nonce.trim().length > 0 && !nonce.startsWith("srv:")
}

export type AlookMessagesPage = {
  profiles: CommunityResourceProfile[]
  messages: CommunityMessageResource[]
  relatedMessages?: CommunityMessageResource[]
  refs?: CommunityMessageRefs
  olderCursor?: string
  newerCursor?: string
  hasMoreOlder: boolean
  hasMoreNewer: boolean
  latestSeq: number
  surfaceReceipt: CommunityMessageSurfaceReceipt
}

export type AlookPostedMessage = Omit<CommunityMessagePosted, "contractVersion" | "channelId">

export type MessagesListQuery = {
  cursor?: string
  since?: string
  anchor?: string
  anchorSeq?: number
  limit?: number
  tag?: string
  entry?: string | number
  window?: string
  newAfterSeq?: number
  includeRefs?: string
}

export type MessageSendInput = {
  content: string
  attachments?: string[]
  page?: { id: string }
  replyToId?: string
  mentionType?: MentionType
  nonce?: string
  preserveReadState?: boolean
  unblockTaskMessageId?: string
  initialReply?: {
    content: string
    attachments?: string[]
    nonce?: string
  }
}

export function createMessagesDomain(t: AlookTransport) {
  return {
    list: <T = undefined, Q extends MessagesListQuery = MessagesListQuery>(
      channelId: string,
      query?: Q,
      opts?: Opts,
    ) => t.get<
      [T] extends [undefined]
        ? (Q extends { entry: string | number } ? CommunityConversationEntryRead : AlookMessagesPage)
        : T
    >(channelMsgs(channelId), query ? { ...opts, query } : opts),
    get: <T = CommunityMessageRead>(messageId: string, opts?: Opts) => t.get<T>(msg(messageId), opts),
    getBySeq: <T = { id: string }>(channelId: string, seq: number, opts?: Opts) =>
      t.get<T>(`${channelMsgs(channelId)}/seq/${seq}`, opts),
    send: <T = AlookPostedMessage>(channelId: string, input: MessageSendInput, opts?: Opts) =>
      t.post<T>(channelMsgs(channelId), input, {
        ...opts,
        retryOnTransportError: opts?.retryOnTransportError ?? isRetryableMessageNonce(input.nonce),
      }),
    delete: (messageId: string, opts?: Opts) => t.delete<void>(msg(messageId), opts),

    setTags: <T = { tags: string[] }>(messageId: string, tags: string[], opts?: Opts) =>
      t.put<T>(`${msg(messageId)}/tags`, { tags }, opts),
    removeTag: <T = { tags: string[] }>(messageId: string, tag: string, opts?: Opts) =>
      t.delete<T>(`${msg(messageId)}/tags/${enc(tag)}`, opts),
    forward: <T = unknown>(input: ForwardMessagesRequest, opts?: Opts) =>
      t.post<T>(`${BASE}/forward`, input, opts),

    getReactions: <T = CommunityReactionDetailsRead>(messageId: string, opts?: Opts) =>
      t.get<T>(`${msg(messageId)}/reactions`, opts),
    setReaction: (messageId: string, emoji: string, active: boolean, opts?: Opts) => {
      const path = `${msg(messageId)}/reactions/${enc(emoji)}`
      return active ? t.put<void>(path, undefined, opts) : t.delete<void>(path, opts)
    },

    getMarks: <T = unknown>(messageId: string, opts?: Opts) => t.get<T>(`${msg(messageId)}/marks`, opts),
    setMark: (messageId: string, marked: boolean, channelId?: string, opts?: Opts) => {
      const path = `${msg(messageId)}/marks`
      return marked ? t.put<void>(path, { channelId }, opts) : t.delete<void>(path, opts)
    },
  }
}

export type AlookMessagesDomain = ReturnType<typeof createMessagesDomain>
