"use client"

import { useCallback } from "react"
import { useConversationActivity } from "@/contexts/view-activity"
import { useCreateAtom } from "@tanstack/react-store"
import { isConversationAccessError } from "@/lib/community/navigation/conversation-read"
import { useMessageUnreadCount } from "./use-message-unread-count"
import { useTimelineReadObserver } from "./use-read-observer"
import { useMessages } from "./use-messages"
import { usePins, useThreads } from "./use-channel-panels"

export function useChannelMessageFeed({
  channelId,
  serverId,
  viewerUserId,
  anchorMessageId,
  anchorSeq,
  threadsEnabled = false,
}: {
  channelId: string | null
  serverId: string | null
  viewerUserId: string
  anchorMessageId?: string | null
  anchorSeq?: number | null
  threadsEnabled?: boolean
}) {
  const active = useConversationActivity()
  const messagesQuery = useMessages(channelId, {
    serverId,
    anchorMessageId,
    anchorSeq,
    viewerUserId,
  })
  const readSnapshot = messagesQuery.readSnapshot
  const newDividerBefore = messagesQuery.newBoundary?.target?.id
  const scrollRootAtom = useCreateAtom<HTMLDivElement | null>(null)
  const setScrollRootEl = useCallback((el: HTMLDivElement | null) => {
    scrollRootAtom.set(el)
  }, [scrollRootAtom])
  /* istanbul ignore next -- retained Chromium covers the mounted observer integration */
  useTimelineReadObserver({
    channelId: active ? channelId : null,
    messages: messagesQuery.messages,
    scrollRootEl: scrollRootAtom,
    snapshotStatus: messagesQuery.entryDenied || isConversationAccessError(messagesQuery.initialLoadError)
      ? "error"
      : messagesQuery.readSnapshotFetching || messagesQuery.entryBoundaryPending
      ? "pending"
      : readSnapshot
        ? "ready"
        : "error",
    feedStatus: messagesQuery.isPending
      ? "pending"
      : messagesQuery.isError
        ? "error"
        : "ready",
    tailAttached: !messagesQuery.hasMoreNewer,
    confirmedSeq: readSnapshot?.lastReadSeq ?? 0,
    catchUp: () => messagesQuery.refetch(),
  })
  const unreadCount = useMessageUnreadCount({ channelId, viewerUserId, messages: messagesQuery.messages,
    entryReadSeq: readSnapshot?.lastReadSeq, latestSeq: messagesQuery.latestSeq,
    historyStartKnown: messagesQuery.historyStartKnown, hasMoreNewer: messagesQuery.hasMoreNewer,
    ready: !!readSnapshot && !messagesQuery.readSnapshotFetching && !messagesQuery.isPending && !messagesQuery.isError,
  })
  const threadsQuery = useThreads(channelId, threadsEnabled)
  const pinsQuery = usePins(channelId, serverId !== null)
  return {
    ...messagesQuery,
    readSnapshot,
    newDividerBefore,
    unreadCount,
    scrollRootEl: scrollRootAtom.get(),
    setScrollRootEl,
    threads: threadsQuery.threads,
    threadsKnown: threadsQuery.data !== undefined,
    threadsLoading: threadsQuery.data === undefined && !threadsQuery.isError || threadsQuery.canonicalPending,
    threadsError: threadsQuery.isError,
    retryThreads: threadsQuery.refetch,
    pinned: pinsQuery.pins,
    pinnedKnown: pinsQuery.data !== undefined,
    pinnedLoading: pinsQuery.data === undefined && !pinsQuery.isError || pinsQuery.canonicalPending,
    pinnedError: pinsQuery.isError,
    retryPinned: pinsQuery.refetch,
  }
}
