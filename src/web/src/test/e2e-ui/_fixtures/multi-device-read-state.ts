import { type CapturedCommunityFrame, communityFrameEvents } from "./community-ws-proxy"

type CapturedReadStateAdvancedEvent = CapturedCommunityFrame & {
  type: "community:read_state.advanced"
  revision: number
  inboxChanged: boolean
}

type CapturedInboxChangedEvent = CapturedCommunityFrame & {
  type: "community:inbox.changed"
  revision: number
  inboxChanged: boolean
  reason: "read_all" | "mention_read_all" | "mention_dismiss" | "notification_policy"
}

function isCapturedReadStateAdvancedEvent(
  event: CapturedCommunityFrame,
): event is CapturedReadStateAdvancedEvent {
  return (
    event.type === "community:read_state.advanced"
    && typeof event.revision === "number"
    && typeof event.inboxChanged === "boolean"
  )
}

function isCapturedInboxChangedEvent(
  event: CapturedCommunityFrame,
): event is CapturedInboxChangedEvent {
  return (
    event.type === "community:inbox.changed"
    && typeof event.revision === "number"
    && typeof event.inboxChanged === "boolean"
    && (
      event.reason === "read_all"
      || event.reason === "mention_read_all"
      || event.reason === "mention_dismiss"
      || event.reason === "notification_policy"
    )
  )
}

export function readStateEventsSince(
  frames: CapturedCommunityFrame[],
  start: number,
): CapturedReadStateAdvancedEvent[] {
  return frames
    .slice(start)
    .flatMap((frame) => communityFrameEvents(frame))
    .filter(isCapturedReadStateAdvancedEvent)
}

export function inboxChangedEventsSince(
  frames: CapturedCommunityFrame[],
  start: number,
): CapturedInboxChangedEvent[] {
  return frames
    .slice(start)
    .flatMap((frame) => communityFrameEvents(frame))
    .filter(isCapturedInboxChangedEvent)
}

export function unreadBumpsSince(
  frames: CapturedCommunityFrame[],
  start: number,
  channelId: string,
) {
  return frames
    .slice(start)
    .flatMap((frame) => communityFrameEvents(frame))
    .filter((event) => event.type === "community:unread.bump" && event.channelId === channelId)
}
