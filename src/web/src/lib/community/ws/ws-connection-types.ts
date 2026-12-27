export { WS_CLOSE_COMMUNITY_ADMISSION_OVERLOADED } from "@alook/shared/community-contract"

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

export type CommunityWsLifecycleRecoveryTrigger =
  | "focus"
  | "network_changed"
  | "online"
  | "pageshow"
  | "resume"
  | "sentinel"
  | "visibility"
