import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"

export type ReactionArgs = {
  assertActive?: ActiveViewGuard
  serverId?: string
  channelId?: string
  dmId?: string
  messageId: string
  emoji: string
  userId: string
  currentMe?: boolean
  onError?: (error: unknown) => void
}

export type PinMessageArgs = { channelId: string; messageId: string; assertActive?: ActiveViewGuard }
export type MarkMessageArgs = { channelId: string; messageId: string; assertActive?: ActiveViewGuard }
export type UnmarkMessageArgs = { messageId: string; assertActive?: ActiveViewGuard }
