// RFC 6455 / WHATWG WebSocket.close(code) permits only 1000 or 3000-4999 from browsers/WKWebView.
export const WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED = 4011

export type CommunityWsSubscription = {
  channelId?: string
  secondaryChannelId?: string
  dmConversationId?: string
}

export type CommunityWsReconcilePolicy =
  | "focused-messages"
  | "focused-opener"
  | "focused-channel-roster"
  | "focused-pins"
  | "focused-following-bots"
  | "focused-threads"
  | "inbox-dms"
  | "cached-read-state"
  | "all-cached-servers"
  | "server-rail"
  | "friends"
  | "status-overlay"
  | "identity-surfaces"
  | "ephemeral-typing"
  | "machines"
  | "bot-audits"
  | "bot-tasks"
  | "schedule"
  | "work-threads"

export type CommunityWsLifecycleRecoveryTrigger =
  | "focus"
  | "online"
  | "pageshow"
  | "resume"
  | "sentinel"
  | "visibility"
