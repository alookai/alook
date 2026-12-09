import type { ComponentProps } from "react"
import type { ConversationSurface } from "./conversation-surface"

type SurfaceMessageListProps = NonNullable<ComponentProps<typeof ConversationSurface>["messageListProps"]>

type SurfaceMessageFeed = {
  messages: SurfaceMessageListProps["messages"]
  isLoading?: boolean
  initialLoadError?: SurfaceMessageListProps["initialLoadError"]
  targetLoadError?: SurfaceMessageListProps["targetLoadError"]
  retryingInitialLoad?: boolean
  retryInitialLoad?: SurfaceMessageListProps["onRetryInitialLoad"]
  newDividerBefore?: SurfaceMessageListProps["newDividerBefore"]
  newBoundary?: SurfaceMessageListProps["newBoundary"]
  latestSeq?: SurfaceMessageListProps["latestSeq"]
  retiredNewTargetId?: SurfaceMessageListProps["retiredNewTargetId"]
  loadNewTarget?: SurfaceMessageListProps["onLoadNewTarget"]
  readNewBoundary?: SurfaceMessageListProps["onReadNewBoundary"]
  setScrollRootEl?: SurfaceMessageListProps["onScrollRoot"]
  initialDisplayReady?: boolean
  preserveInitialPresentation?: boolean
  onUserTakeover?: SurfaceMessageListProps["onUserTakeover"]
  hasMoreOlder?: boolean
  historyStartKnown?: boolean
  initialPositionMessageId?: SurfaceMessageListProps["initialPositionMessageId"]
  positionEntry?: SurfaceMessageListProps["positionEntry"]
  positionScope?: SurfaceMessageListProps["positionScope"]
  positionDataState?: SurfaceMessageListProps["positionDataState"]
  targetPositionDataState?: SurfaceMessageListProps["targetPositionDataState"]
  messageWindow?: SurfaceMessageListProps["messageWindow"]
  messageNeighborhood?: SurfaceMessageListProps["messageNeighborhood"]
  onReadingMessage?: SurfaceMessageListProps["onReadingMessage"]
  onReadingRange?: SurfaceMessageListProps["onReadingRange"]
  isFetching?: boolean
  isFetchingOlder?: boolean
  fetchOlder?: SurfaceMessageListProps["onLoadOlder"]
  fillHistory?: SurfaceMessageListProps["onFillHistory"]
  hasMoreNewer?: boolean
  isFetchingNewer?: boolean
  fetchNewer?: SurfaceMessageListProps["onLoadNewer"]
  jumpToPresent?: SurfaceMessageListProps["onJumpToPresent"]
  presentVersion?: number
  presentRequest?: SurfaceMessageListProps["presentRequest"]
  olderLoadError?: SurfaceMessageListProps["olderLoadError"]
  newerLoadError?: SurfaceMessageListProps["newerLoadError"]
  presentPending?: boolean
  presentError?: SurfaceMessageListProps["presentError"]
  unreadCount?: number
}

type SharedFeedMessageListProps = Pick<
  SurfaceMessageListProps,
  | "messages"
  | "loading"
  | "initialLoadError"
  | "targetLoadError"
  | "retryingInitialLoad"
  | "onRetryInitialLoad"
  | "newDividerBefore"
  | "newBoundary"
  | "latestSeq"
  | "retiredNewTargetId"
  | "onLoadNewTarget"
  | "onReadNewBoundary"
  | "onScrollRoot"
  | "initialScrollReady"
  | "preserveInitialPresentation"
  | "onUserTakeover"
  | "hasMore"
  | "historyStartKnown"
  | "initialPositionMessageId"
  | "positionEntry"
  | "positionScope"
  | "positionDataState"
  | "targetPositionDataState"
  | "messageWindow"
  | "messageNeighborhood"
  | "onReadingMessage"
  | "onReadingRange"
  | "isFetching"
  | "isFetchingOlder"
  | "onLoadOlder"
  | "onFillHistory"
  | "hasMoreNewer"
  | "isFetchingNewer"
  | "onLoadNewer"
  | "onJumpToPresent"
  | "presentVersion"
  | "presentRequest"
  | "olderLoadError"
  | "newerLoadError"
  | "presentPending"
  | "presentError"
  | "unreadCount"
>

export function buildMessageListProps(feed: SurfaceMessageFeed): SharedFeedMessageListProps {
  return {
    messages: feed.messages,
    loading: feed.isLoading,
    initialLoadError: feed.initialLoadError,
    targetLoadError: feed.targetLoadError,
    retryingInitialLoad: feed.retryingInitialLoad,
    onRetryInitialLoad: feed.retryInitialLoad,
    newDividerBefore: feed.newDividerBefore,
    newBoundary: feed.newBoundary,
    latestSeq: feed.latestSeq,
    retiredNewTargetId: feed.retiredNewTargetId,
    onLoadNewTarget: feed.loadNewTarget,
    onReadNewBoundary: feed.readNewBoundary,
    onScrollRoot: feed.setScrollRootEl,
    initialScrollReady: feed.initialDisplayReady,
    preserveInitialPresentation: feed.preserveInitialPresentation,
    onUserTakeover: feed.onUserTakeover,
    hasMore: feed.hasMoreOlder,
    historyStartKnown: feed.historyStartKnown,
    initialPositionMessageId: feed.initialPositionMessageId,
    positionEntry: feed.positionEntry,
    positionScope: feed.positionScope,
    positionDataState: feed.positionDataState,
    targetPositionDataState: feed.targetPositionDataState,
    messageWindow: feed.messageWindow,
    messageNeighborhood: feed.messageNeighborhood,
    onReadingMessage: feed.onReadingMessage,
    onReadingRange: feed.onReadingRange,
    isFetching: feed.isFetching,
    isFetchingOlder: feed.isFetchingOlder,
    onLoadOlder: feed.fetchOlder,
    onFillHistory: feed.fillHistory,
    hasMoreNewer: feed.hasMoreNewer,
    isFetchingNewer: feed.isFetchingNewer,
    onLoadNewer: feed.fetchNewer,
    onJumpToPresent: feed.jumpToPresent,
    presentVersion: feed.presentVersion,
    presentRequest: feed.presentRequest,
    olderLoadError: feed.olderLoadError,
    newerLoadError: feed.newerLoadError,
    presentPending: feed.presentPending,
    presentError: feed.presentError,
    unreadCount: feed.unreadCount,
  }
}
