import {
  buildCommunityNotificationCopy,
  sanitizeLiveStatusText,
  type MobilePushDismissScope,
} from "@alook/shared"
import { signPushAvatarUrl, signPushMediaEdgeUrl } from "@alook/shared/media-edge"
import type { queries } from "@alook/shared/db"

type PushNotificationTargetKind = "dm" | "server"

interface PushNotificationRichMetadata {
  senderId?: string
  senderName: string
  conversationTitle: string
  canDirectReply: boolean
  requiresOwnerSig?: boolean
  directReplySignTarget?: queries.communityNotificationTarget.DirectReplySignTargetMeta
  senderAvatarUrl?: string
  mediaThumbUrl?: string
}

export interface PushNotificationPayload {
  notificationId: string
  title: string
  body: string
  route: {
    notificationId: string
    messageId: string
    targetId: string
    targetKind?: PushNotificationTargetKind
    viewerUserId: string
    serverId?: string
    seq?: number
  }
  rich?: PushNotificationRichMetadata
}

export interface BuildPushNotificationPayloadOptions {
  mediaSigningSecret?: string
  publicUrl?: string
  hidePreview?: boolean
  disableDirectReply?: boolean
  requiresOwnerSig?: boolean
  nowSec?: number
}

export interface PushDismissPayload {
  viewerUserId: string
  targetId?: string
  scope?: MobilePushDismissScope
  readThroughSeq?: number
  issuedAtMs: number
}

const HEX_BYTES = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"))
const textEncoder = new TextEncoder()

function bytesToUuid(bytes: Uint8Array): string {
  const b6 = (bytes[6]! & 0x0f) | 0x50
  const b8 = (bytes[8]! & 0x3f) | 0x80
  return (
    HEX_BYTES[bytes[0]!]! + HEX_BYTES[bytes[1]!]! + HEX_BYTES[bytes[2]!]! + HEX_BYTES[bytes[3]!]! + "-"
    + HEX_BYTES[bytes[4]!]! + HEX_BYTES[bytes[5]!]! + "-"
    + HEX_BYTES[b6]! + HEX_BYTES[bytes[7]!]! + "-"
    + HEX_BYTES[b8]! + HEX_BYTES[bytes[9]!]! + "-"
    + HEX_BYTES[bytes[10]!]! + HEX_BYTES[bytes[11]!]! + HEX_BYTES[bytes[12]!]!
    + HEX_BYTES[bytes[13]!]! + HEX_BYTES[bytes[14]!]! + HEX_BYTES[bytes[15]!]!
  )
}

export async function deriveNotificationId(input: {
  messageId: string
  userId: string
}): Promise<string> {
  const encoded = textEncoder.encode(JSON.stringify([
    "alook:mobile-push:v1",
    input.userId,
    input.messageId,
  ]))
  const digest = await crypto.subtle.digest("SHA-256", encoded)
  return bytesToUuid(new Uint8Array(digest))
}

export async function deriveDismissCollapseId(payload: Pick<
  PushDismissPayload,
  "viewerUserId" | "targetId" | "scope"
>): Promise<string> {
  const encoded = textEncoder.encode(JSON.stringify([
    "alook:mobile-push-dismiss:v1",
    payload.viewerUserId,
    payload.targetId ?? "",
    payload.scope ?? "",
  ]))
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoded))
  let hex = ""
  for (let i = 0; i < 16; i += 1) hex += HEX_BYTES[digest[i]!]!
  return `dismiss-${hex}`
}

export type PushNotificationCopy = ReturnType<typeof buildCommunityNotificationCopy>

export function buildPushNotificationCopy(
  target: queries.communityNotificationTarget.PushNotificationTarget,
): PushNotificationCopy {
  return buildCommunityNotificationCopy({
    conversationKind: target.conversationKind,
    authorName: target.authorName,
    content: target.content,
    attachments: target.attachments,
    approval: target.approval,
    botCreation: target.botCreation,
    serverSetup: target.serverSetup,
    botTrigger: target.botTrigger,
    systemKind: target.systemKind,
    embeds: target.embeds,
    serverName: target.serverName,
    channelName: target.channelName,
    parentChannelName: target.parentChannelName,
  })
}

function resolvePublicMediaUrl(
  signedPath: string | null,
  publicUrl: string | undefined,
): string | undefined {
  if (!signedPath) return undefined
  const trimmed = publicUrl?.trim()
  if (!trimmed) return signedPath
  try {
    const parsed = new URL(trimmed)
    const isSafeHttp =
      parsed.protocol === "https:"
      || (parsed.protocol === "http:"
        && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"))
    if (!isSafeHttp) return signedPath
    return `${parsed.origin}${signedPath}`
  } catch {
    return signedPath
  }
}

export async function buildPushNotificationPayload(
  target: queries.communityNotificationTarget.PushNotificationTarget,
  userId: string,
  precomputedCopy?: PushNotificationCopy,
  options?: BuildPushNotificationPayloadOptions,
): Promise<PushNotificationPayload> {
  const notificationId = await deriveNotificationId({
    messageId: target.messageId,
    userId,
  })
  const copy = precomputedCopy ?? buildPushNotificationCopy(target)

  const isDmConversation =
    !target.serverId
    && (
      target.conversationKind === "dm"
      || target.conversationKind === "group_dm"
      || target.conversationKind === "dm_thread"
      || target.conversationKind === "group_dm_thread"
    )
  const targetKind: PushNotificationTargetKind = isDmConversation ? "dm" : "server"
  const senderName = sanitizeLiveStatusText(target.authorName, 64) || "Alook"
  const canSignMedia = !options?.hidePreview && Boolean(options?.mediaSigningSecret?.trim())
  const nowSec = options?.nowSec
  const signedAvatarPath = canSignMedia
    ? signPushAvatarUrl(target.authorAvatarUrl, options?.mediaSigningSecret, nowSec)
    : null
  const signedMediaThumbPath =
    canSignMedia && target.firstMediaThumb
      ? signPushMediaEdgeUrl(
          {
            channelId: target.channelId,
            attachmentId: target.firstMediaThumb.attachmentId,
            kind: target.firstMediaThumb.kind,
            r2Key: target.firstMediaThumb.r2Key,
            contentType: target.firstMediaThumb.contentType,
            size: target.firstMediaThumb.sizeBytes,
          },
          options?.mediaSigningSecret,
          nowSec,
        )
      : null
  const senderAvatarUrl = resolvePublicMediaUrl(signedAvatarPath, options?.publicUrl)
  const mediaThumbUrl = resolvePublicMediaUrl(signedMediaThumbPath, options?.publicUrl)

  return {
    notificationId,
    ...copy,
    route: {
      notificationId,
      messageId: target.messageId,
      targetId: target.channelId,
      targetKind,
      viewerUserId: userId,
      ...(target.serverId ? { serverId: target.serverId } : {}),
      ...(typeof target.seq === "number" && Number.isSafeInteger(target.seq) && target.seq > 0
        ? { seq: target.seq }
        : {}),
    },
    rich: {
      ...(target.authorId ? { senderId: target.authorId } : {}),
      senderName,
      conversationTitle: copy.title,
      canDirectReply: Boolean(target.canDirectReply) && !options?.disableDirectReply,
      ...(options?.requiresOwnerSig ? { requiresOwnerSig: true } : {}),
      ...(target.directReplySignTarget && !options?.disableDirectReply
        ? { directReplySignTarget: target.directReplySignTarget }
        : {}),
      ...(senderAvatarUrl ? { senderAvatarUrl } : {}),
      ...(mediaThumbUrl ? { mediaThumbUrl } : {}),
    },
  }
}
