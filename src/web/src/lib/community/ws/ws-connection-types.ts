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
