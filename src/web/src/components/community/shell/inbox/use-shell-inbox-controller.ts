"use client"
import { compareAsciiSqliteBinary, type CommunityMessageRead } from "@alook/shared"
import { cancelAnalyticsTimer, startAnalyticsTimer } from "@/lib/analytics-foundation"
import { apiFetchCommunity } from "@/lib/community/account-cache-lifecycle"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
  commitConfirmedAttentionScopeRead,
  completeCommunityPublication,
} from "@/lib/community-db/sync"
import { isAbortError } from "@/lib/errors"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useCallback, useMemo, useRef, type ComponentProps } from "react"
import { toast } from "sonner"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureWorkbenchFirstHumanMessage } from "@/hooks/community/use-work-threads"
import { channelHref, dmHref, resolveCommunityModulePlan, workThreadHref } from "@/lib/community/navigation/community-route"
import type { InboxChannelReplyOptions, InboxPinnedDm, InboxReplyJumpTarget, InboxTodo, InboxWorkThreadRespondPayload, Marked, UnreadChannel, UnreadChild, UnreadDm, UnreadServer, UnreadWorkThread } from "@/lib/community/models/inbox"
import type { DM } from "@/lib/community/models/people"
import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"
import { useDms } from "@/hooks/community/use-dms"
import { useFriends } from "@/hooks/community/use-friends"
import { usePinDm } from "@/hooks/community/mutations/dm"
import { dmSummaryFromInbox } from "@/lib/community/channels/dm-cache"
import { useInboxAttention, useInboxMarked } from "@/hooks/community/use-inbox"
import { scheduleAccountAttentionReconcile } from "@/hooks/community/use-account-attention"
import type { WorkThreadsListData } from "@/lib/community/ws/work-events"
import { communityKeys } from "@/lib/query-keys"
import { useMarkInboxChannelRead } from "@/hooks/community/use-inbox-channel-messages"
import { useInboxWarmup } from "@/hooks/community/use-inbox-warmup"
import { preloadInboxPopover } from "./community-inbox-popover-lazy"
import { selectInboxWarmupTargets } from "./inbox-unread-deck-entries"
import type { RequestNativeConversationDismissal } from "@/hooks/community/use-native-system-notifications"
import { useInboxAutoCollapse } from "@/hooks/community/use-inbox-auto-collapse"
import { useInboxReplyJumpGuard } from "@/hooks/community/use-inbox-reply-jump-guard"
import {
  inboxChannelRowTarget,
  inboxDmRowTarget,
  inboxThreadRowTarget,
  terminateThreadOpenerReservationHandoff,
  type InboxRowTarget,
} from "@/hooks/community/inbox-read-reservation"
import {
  useMarkAllInboxRead,
  useAcceptFriendRequest,
  useAddReactionApi,
  useRejectFriendRequest,
  useReplyInboxChannel,
  useSubmitInboxDecisionCard,
  useDismissInboxTodo,
  useToggleReactionApi,
  useUnmarkMessage,
} from "@/hooks/community/mutations"
import { useFriendRequestActionState } from "@/hooks/community/use-friend-request-action-state"
import type { InboxPopover } from "./community-inbox-popover"
import type { InboxTab } from "./community-inbox-popover"
import { useInboxTriageController } from "./use-inbox-triage-controller"
import type { QueryClient } from "@tanstack/react-query"
import type { ShellRouter } from "../shell-frame-types"
import {
  armThreadOpenerReadHandoff,
  clearThreadOpenerReadHandoff,
} from "@/hooks/community/thread-opener-read-handoff"
import { startConversationNavigationWarmup } from "@/lib/community/navigation/conversation-navigation-warmup"
import type { ConversationNavigationTarget } from "@/lib/community/navigation/conversation-navigation-warmup"
import { publishCommunityDmSummary } from "@/lib/community-db/sync"
import { useDeferredPostPaintJump } from "@/hooks/community/use-deferred-post-paint-jump"
import { useLatestRef } from "@/hooks/use-latest-ref"
import type { FileAttachment, ImagePreview } from "@/lib/community/models/message"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"


const EMPTY_WORK_THREADS: UnreadWorkThread[] = []
const NOOP = () => {}

type Options = {
  router: ShellRouter
  queryClient: QueryClient
  cancelPendingNavigation: () => void
  publishedHref: string
  navigationPending: boolean
  pendingHref: string | null
  viewerId: string
  dismissNativeConversation?: RequestNativeConversationDismissal
  onCloseExtension?: () => void
  deferJumpNavigation?: boolean
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
}

const EMPTY_PINNED_DMS: InboxPinnedDm[] = []

function inboxNavTarget(href: string): { matchId: string; seq: string } | null {
  const plan = resolveCommunityModulePlan(href)
  const matchId = plan.main.kind === "server-conversation"
    ? plan.main.leafId
    : plan.main.kind === "dm"
      ? plan.main.dmId
      : plan.main.kind === "work-thread"
        ? plan.main.channelId
        : null
  if (!matchId) return null
  const q = href.indexOf("?")
  const seq = q === -1 ? "" : (new URLSearchParams(href.slice(q + 1).split("#", 1)[0]).get("seq") ?? "")
  return { matchId, seq }
}

export function selectInboxPinnedDms(
  dms: readonly DM[],
  unreadDms: readonly UnreadDm[],
  blockedUserIds?: ReadonlySet<string>,
): InboxPinnedDm[] {
  const pinned = dms.filter((dm) => Boolean(dm.pinnedAt))
  if (pinned.length === 0) return EMPTY_PINNED_DMS

  const unreadByChannel = new Map<string, UnreadDm>()
  for (const item of unreadDms) {
    if (!item.parentChannelId) unreadByChannel.set(item.channelId, item)
  }

  const sorted = [...pinned].sort((left, right) => {
    const pinnedOrder = (right.pinnedAt ?? "").localeCompare(left.pinnedAt ?? "")
    if (pinnedOrder !== 0) return pinnedOrder
    const activityOrder = (right.activityAt ?? "").localeCompare(left.activityAt ?? "")
    if (activityOrder !== 0) return activityOrder
    return compareAsciiSqliteBinary(left.id, right.id)
  })

  return sorted.map((dm) => {
    const isGroup = dm.kind === "group_dm"
    const isBlocked = !isGroup && Boolean(blockedUserIds?.has(dm.userId))
    const unreadEntry = unreadByChannel.get(dm.id)
    const unread = selectUnreadPresentation({
      accountUnread: dm.unread === true || Boolean(unreadEntry),
      suppressed: isBlocked,
    }).showDot

    return {
      channelId: dm.id,
      kind: isGroup ? "group_dm" : "dm",
      name: dm.name,
      userId: dm.userId,
      discriminator: isGroup ? undefined : dm.discriminator,
      avatar: dm.avatar,
      presence: isGroup || isBlocked ? undefined : dm.status,
      memberCount: isGroup ? dm.memberCount : undefined,
      memberPreviews: isGroup ? dm.memberPreviews : undefined,
      preview: dm.preview,
      activityAt: dm.activityAt ?? unreadEntry?.lastMessageAt,
      pinnedAt: dm.pinnedAt,
      unread,
      unreadCount: unread ? unreadEntry?.unreadCount : undefined,
    }
  })
}

export function useShellInboxController({
  router,
  queryClient,
  cancelPendingNavigation,
  publishedHref,
  navigationPending,
  pendingHref,
  viewerId,
  dismissNativeConversation,
  onCloseExtension,
  deferJumpNavigation = false,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
}: Options) {
  const activeHref = (navigationPending ? pendingHref : null) ?? publishedHref
  const pushInboxHref = useCallback((href: string, prepare?: () => void) => {
    const dest = inboxNavTarget(href), cur = inboxNavTarget(activeHref)
    const token = dest && (dest.matchId !== cur?.matchId || (dest.seq !== "" && dest.seq !== cur.seq))
      ? startAnalyticsTimer("nav", "inbox.jump", { surface: "inbox", matchId: dest.matchId })
      : 0
    try {
      if (router.pushImmediate) router.pushImmediate(href, prepare)
      else { prepare?.(); router.push(href) }
    } catch (error) {
      if (token) cancelAnalyticsTimer("nav", token)
      throw error
    }
  }, [activeHref, router])
  const deferredJump = useDeferredPostPaintJump({
    queryClient,
    publishedHref,
    navigationPending,
    pendingHref,
  })
  const attention = useInboxAttention()
  const unreadFeed = attention.servers
  const unreadDms = attention.dms
  const unreadWorkThreads = attention.workThreads ?? EMPTY_WORK_THREADS
  const hasMarkableUnreads = attention.hasMarkableUnread ?? attention.hasUnread
  const mentions = attention.mentions
  const todos = attention.todos
  const loading = attention.isLoading
  const [markedTabOpened, setMarkedTabOpened] = useAtom(useCreateAtom(false))
  const [pinnedTabOpened, setPinnedTabOpened] = useAtom(useCreateAtom(false))
  const [activeTab, setActiveTab] = useAtom(useCreateAtom<InboxTab>("unreads"))
  const scrollOffsetsRef = useRef<Record<string, number>>({
    unreads: 0,
    pinned: 0,
    marked: 0,
  })
  const inbox = useInboxAutoCollapse({
    queryClient,
    publishedHref,
    navigationPending,
    pendingHref,
    onClose: onCloseExtension,
  })
  const inboxMarked = useInboxMarked(markedTabOpened)
  const dmsQuery = useDms(pinnedTabOpened, true, { includePresence: inbox.open && activeTab === "pinned" })
  const dms = dmsQuery.dms
  const { blocked } = useFriends({ enabled: false, includePresence: false })
  const pinDm = usePinDm()
  const blockedUserIds = useMemo(() => {
    if (blocked.length === 0) return undefined
    return new Set(blocked.map((entry) => entry.userId ?? entry.id))
  }, [blocked])
  const pinnedDms = useMemo(
    () => selectInboxPinnedDms(dms, unreadDms, blockedUserIds),
    [blockedUserIds, dms, unreadDms],
  )
  const pinnedError = dmsQuery.isInitialError
    || (dmsQuery.isError && dmsQuery.data === undefined && pinnedDms.length === 0)
  const pinnedLoading = !pinnedError
    && (!dmsQuery.isDisplayReady || (dmsQuery.data === undefined && pinnedDms.length === 0))
  const { mutate: unmarkMessageMutate } = useUnmarkMessage()
  const markAllInboxRead = useMarkAllInboxRead()
  const markChannelRead = useMarkInboxChannelRead(dismissNativeConversation)
  const replyInboxChannel = useReplyInboxChannel(dismissNativeConversation)
  const submitInboxDecisionCard = useSubmitInboxDecisionCard()
  const dismissInboxTodo = useDismissInboxTodo()
  const toggleReaction = useToggleReactionApi()
  const addReaction = useAddReactionApi()
  const acceptFriendRequest = useAcceptFriendRequest()
  const rejectFriendRequest = useRejectFriendRequest()
  const replyJumpGuard = useInboxReplyJumpGuard(viewerId)
  const triage = useInboxTriageController({
    queryClient,
    viewerId,
    inboxOpen: inbox.open,
    closeInbox: inbox.closeWithoutProjection,
    cancelPendingNavigation,
    invalidateReplyJump: replyJumpGuard.invalidate,
    pushInboxHref,
  })
  const changeActiveTab = useCallback((tab: InboxTab) => {
    setActiveTab(tab)
    if (tab === "marked") setMarkedTabOpened(true)
    if (tab === "pinned") setPinnedTabOpened(true)
  }, [setActiveTab, setMarkedTabOpened, setPinnedTabOpened])
  const getScrollOffset = useCallback((tab: InboxTab, cardKey?: string) => (
    scrollOffsetsRef.current[cardKey ? `${tab}:${cardKey}` : tab] ?? 0
  ), [])
  const setScrollOffset = useCallback((tab: InboxTab, scrollTop: number, cardKey?: string) => {
    scrollOffsetsRef.current[cardKey ? `${tab}:${cardKey}` : tab] = scrollTop
  }, [])
  const acceptRequest = useCallback(
    (friendshipId: string) => acceptFriendRequest.mutateAsync({ friendshipId }),
    [acceptFriendRequest],
  )
  const rejectRequest = useCallback(
    (friendshipId: string) => rejectFriendRequest.mutateAsync({ friendshipId }),
    [rejectFriendRequest],
  )
  const friendRequestActions = useFriendRequestActionState({
    rows: attention.friendRequests,
    onAccept: acceptRequest,
    onReject: rejectRequest,
  })

  const inboxRef = useLatestRef(inbox)
  const cleanupDeferredJumpMeta = useCallback((
    meta: { epoch?: number; handoffNonce?: string | null },
    rollback: boolean,
  ) => {
    if (meta.handoffNonce) {
      terminateThreadOpenerReservationHandoff(queryClient, meta.handoffNonce)
    }
    if (rollback && meta.epoch !== undefined && inboxRef.current.isLatestProjection(meta.epoch)) {
      inboxRef.current.rollbackProjection(meta.epoch, false)
    }
  }, [inboxRef, queryClient])
  const cancelDeferredJump = useCallback((options?: { rollback?: boolean }) => {
    deferredJump.cancel(Boolean(options?.rollback))
  }, [deferredJump])

  const dispatchInboxJump = useCallback((options: {
    href: string
    warmup?: () => void
    epoch?: number
    previousOpen?: boolean
    afterPush?: () => void
  }) => {
    const { href, warmup, epoch, previousOpen, afterPush } = options
    const handoffNonce = new URLSearchParams(href.split("?")[1] ?? "").get("inboxThreadOpener")
    const handleFailure = (error: unknown, rethrow: boolean) => {
      if (handoffNonce) terminateThreadOpenerReservationHandoff(queryClient, handoffNonce)
      if (epoch !== undefined) {
        if (inboxRef.current.isLatestProjection(epoch)) {
          cancelPendingNavigation()
          inboxRef.current.rollbackProjection(epoch, true)
        }
      } else {
        cancelPendingNavigation()
        if (previousOpen !== undefined) inboxRef.current.onOpenChange(previousOpen)
      }
      if (rethrow) throw error
    }

    if (!deferJumpNavigation || typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      try {
        pushInboxHref(href, warmup)
        if (epoch !== undefined && inboxRef.current.markProjectionSubmitted(epoch)) afterPush?.()
      } catch (error) {
        handleFailure(error, true)
      }
      return
    }

    // Frame 1 (click): warm target immediately while Popover unmounts synchronously
    // (0 blur(18px) overlap), then commit route switch on Frame 2 after paint so
    // neither frame breaches the 136ms LoAF budget.
    warmup?.()
    deferredJump.schedule(
      { epoch, handoffNonce },
      cleanupDeferredJumpMeta,
      (meta, originHref) => {
        if (meta.epoch !== undefined && !inboxRef.current.isLatestProjection(meta.epoch)) {
          if (meta.handoffNonce) terminateThreadOpenerReservationHandoff(queryClient, meta.handoffNonce)
          return
        }
        try {
          pushInboxHref(href, warmup ? NOOP : undefined)
          if (meta.epoch !== undefined) {
            // Defer projection activation (optimistic attentionScopes mutation)
            // until after Frame 2 paints so ShellFrame/ServerSidebar do not
            // re-render synchronously inside the channel-mount frame.
            const targetEpoch = meta.epoch
            deferredJump.scheduleAfterPaint({
              expectedHref: href,
              originHref,
              onCancel: (rollback) => {
                if (rollback && inboxRef.current.isLatestProjection(targetEpoch)) {
                  inboxRef.current.rollbackProjection(targetEpoch, false)
                }
              },
              onCommit: () => {
                if (inboxRef.current.isLatestProjection(targetEpoch) && inboxRef.current.markProjectionSubmitted(targetEpoch)) {
                  afterPush?.()
                }
              },
            })
          }
        } catch (error) {
          handleFailure(error, false)
        }
      },
    )
  }, [cancelPendingNavigation, cleanupDeferredJumpMeta, deferJumpNavigation, deferredJump, inboxRef, pushInboxHref, queryClient])

  const pushProjected = useCallback((
    target: InboxRowTarget,
    destinationHref: string,
    warmup: Omit<ConversationNavigationTarget, "href" | "viewerId">,
    prepare?: () => string | void,
    afterPush?: () => void,
  ) => {
    cancelDeferredJump({ rollback: false })
    replyJumpGuard.invalidate()
    const epoch = inbox.beginProjection(target, destinationHref)
    cancelPendingNavigation()
    clearThreadOpenerReadHandoff(queryClient)
    let pushedHref = destinationHref
    try {
      pushedHref = prepare?.() ?? destinationHref
    } catch (error) {
      if (inbox.isLatestProjection(epoch)) {
        cancelPendingNavigation()
        inbox.rollbackProjection(epoch, true)
      }
      throw error
    }
    dispatchInboxJump({
      href: pushedHref,
      epoch,
      afterPush,
      warmup: () => {
        void startConversationNavigationWarmup(queryClient, {
          ...warmup, href: destinationHref, viewerId,
        })
      },
    })
  }, [cancelDeferredJump, cancelPendingNavigation, dispatchInboxJump, inbox, queryClient, replyJumpGuard, viewerId])

  const pushDirectJump = useCallback((
    href: string,
    warmup?: Omit<ConversationNavigationTarget, "href" | "viewerId">,
    clearOpener = true,
  ) => {
    cancelDeferredJump({ rollback: false })
    replyJumpGuard.invalidate()
    const previousOpen = inbox.closeWithoutProjection()
    cancelPendingNavigation()
    if (clearOpener) clearThreadOpenerReadHandoff(queryClient)
    dispatchInboxJump({
      href,
      previousOpen,
      ...(warmup ? { warmup: () => { void startConversationNavigationWarmup(queryClient, { ...warmup, href, viewerId }) } } : {}),
    })
  }, [cancelDeferredJump, cancelPendingNavigation, dispatchInboxJump, inbox, queryClient, replyJumpGuard, viewerId])

  const openServerChannel = useCallback((
    server: UnreadServer,
    channel: UnreadChannel,
    directUnreadVisible: boolean,
  ) => {
    const href = channelHref(server.serverId, channel.channelId)
    const warmup = {
      channelId: channel.channelId,
      serverId: server.serverId,
      scopeKind: "channel" as const,
      expectedSurfaceKind: channel.type === "forum" ? ("forum" as const) : ("channel" as const),
    }
    const target = directUnreadVisible ? inboxChannelRowTarget(server, channel) : null
    if (!target) { pushDirectJump(href, warmup); return }
    pushProjected(target, href, warmup)
  }, [pushDirectJump, pushProjected])

  const openThread = useCallback((
    server: UnreadServer,
    parent: UnreadChannel,
    child: UnreadChild,
  ) => {
    const target = inboxThreadRowTarget(server, parent, child)
    const href = channelHref(server.serverId, child.channelId)
    pushProjected(target, href, {
      channelId: child.channelId,
      serverId: server.serverId,
      scopeKind: "channel",
      expectedSurfaceKind: "thread",
    }, () => (
      child.openerMessageId
      && child.openerUnread === true
      && child.openerSeq !== undefined
        ? armThreadOpenerReadHandoff(queryClient, {
            serverId: server.serverId,
            parentChannelId: child.parentChannelId ?? parent.channelId,
            childChannelId: child.channelId,
            openerMessageId: child.openerMessageId,
            openerSeq: child.openerSeq,
          })
        : href
    ))
  }, [pushProjected, queryClient])

  const openMarked = useCallback((marked: Marked) => {
    const seq = marked.m.seq
    const seqQuery = seq != null ? `?seq=${seq}` : ""
    const href = marked.serverId ? `${channelHref(marked.serverId, marked.channelId)}${seqQuery}` : `/c/me/${marked.channelId}${seqQuery}`
    pushDirectJump(href, {
      channelId: marked.channelId,
      ...(marked.serverId ? { serverId: marked.serverId } : {}),
      scopeKind: marked.serverId ? "channel" : "dm",
      ...(seq != null ? { anchorSeq: seq } : {}),
      ...(!marked.serverId ? { expectedSurfaceKind: "dm" as const } : {}),
    })
  }, [pushDirectJump])

  const openReplyTarget = useCallback((target: InboxReplyJumpTarget) => {
    cancelDeferredJump({ rollback: false })
    replyJumpGuard.invalidate()
    const previousOpen = inbox.closeWithoutProjection()
    cancelPendingNavigation()
    clearThreadOpenerReadHandoff(queryClient)
    const buildSeqJump = (seq?: number) => {
      const seqQuery = seq != null ? `?seq=${seq}` : ""
      const href = target.serverId
        ? `${channelHref(target.serverId, target.channelId)}${seqQuery}`
        : `/c/me/${target.channelId}${seqQuery}`
      const warmup = () => {
        void startConversationNavigationWarmup(queryClient, {
          href,
          viewerId,
          channelId: target.channelId,
          ...(target.serverId ? { serverId: target.serverId } : {}),
          scopeKind: target.serverId ? "channel" : "dm",
          ...(seq != null ? { anchorSeq: seq } : {}),
          ...(!target.serverId ? { expectedSurfaceKind: "dm" as const } : {}),
        })
      }
      return { href, warmup }
    }
    const cachedSeq = getCommunityDbRegistry(queryClient)?.collections.messages.get(target.messageId)?.seq
    if (cachedSeq != null) {
      const { href, warmup } = buildSeqJump(cachedSeq)
      dispatchInboxJump({ href, previousOpen, warmup })
      return
    }
    const attempt = replyJumpGuard.begin()
    const account = captureCommunityLiveSnapshotToken(queryClient)
    const assertAttemptCurrent = () => {
      if (!attempt.isCurrent()) {
        throw new DOMException("Superseded reply jump", "AbortError")
      }
      assertCommunityLiveSnapshotTokenCurrent(queryClient, account, attempt.signal)
    }
    const isAttemptAlive = () => {
      try {
        assertAttemptCurrent()
        return true
      } catch {
        return false
      }
    }
    void apiFetchCommunity<CommunityMessageRead>(
      `/api/community/messages/${encodeURIComponent(target.messageId)}`,
      { signal: attempt.signal, assertActive: assertAttemptCurrent },
      account,
    )
      .then((read) => {
        if (!isAttemptAlive()) return
        const seq = typeof read.message?.seq === "number" && Number.isSafeInteger(read.message.seq) && read.message.seq > 0
          ? read.message.seq
          : undefined
        const { href, warmup } = buildSeqJump(seq)
        pushInboxHref(href, warmup)
      })
      .catch((error) => {
        if (!isAttemptAlive() || isAbortError(error)) return
        try {
          const { href, warmup } = buildSeqJump()
          pushInboxHref(href, warmup)
        } catch {
          cancelPendingNavigation()
          inbox.onOpenChange(previousOpen)
        }
      })
  }, [cancelDeferredJump, cancelPendingNavigation, dispatchInboxJump, inbox, pushInboxHref, queryClient, replyJumpGuard, viewerId])

  const openDm = useCallback((dm: UnreadDm) => {
    const dmId = dm.channelId
    const isGroupDmThread = dm.kind === "group_dm_thread" || Boolean(dm.parentChannelId)
    pushProjected(
      inboxDmRowTarget(dm),
      `/c/me/${dmId}`,
      {
        channelId: dmId,
        scopeKind: "dm",
        expectedSurfaceKind: isGroupDmThread ? "thread" : "dm",
      },
      isGroupDmThread
        ? undefined
        : () => {
            const summary = dmSummaryFromInbox(dm)
            void Promise.resolve(completeCommunityPublication(queryClient, () => publishCommunityDmSummary(queryClient, summary))).catch(() => undefined)
          },
    )
  }, [pushProjected, queryClient])

  const openWorkThread = useCallback((workThread: UnreadWorkThread) => {
    pushDirectJump(workThreadHref(workThread.channelId), {
      channelId: workThread.channelId,
      scopeKind: "dm",
      expectedSurfaceKind: "work_thread",
    })
  }, [pushDirectJump])

  const sendWorkThreadReply = useCallback(async (channelId: string, content: string, nonce: string) => {
    const [{ sendWorkTurnLocalFirst }, { patchWorkThreadCacheSafe }] = await Promise.all([
      import("@/hooks/community/use-work-local-win"),
      import("@/lib/community/ws/work-events"),
    ])
    const result = await sendWorkTurnLocalFirst(
      queryClient,
      {
        channelId,
        content,
        clientNonce: nonce,
      },
      viewerId,
    )
    if (result.thread && !result.localDispatched) {
      patchWorkThreadCacheSafe(queryClient, result.thread, { source: "server" })
    }
    toast("Reply sent")
    captureWorkbenchFirstHumanMessage(queryClient, viewerId)
    const registry = getCommunityDbRegistry(queryClient)
    const scope = registry?.collections.attentionScopes.get(channelId)
    if (registry && scope && !scope.needsInput && scope.lastUnreadSeq > 0) {
      void commitConfirmedAttentionScopeRead(registry, channelId, scope.lastUnreadSeq)
    }
    scheduleAccountAttentionReconcile(queryClient)
    return result
  }, [queryClient, viewerId])

  const respondWorkThreadInput = useCallback(async (channelId: string, payload: InboxWorkThreadRespondPayload) => {
    const [{ respondWorkInputLocalFirst }, { markWorkPendingInputResponded, patchWorkLiveTurnMeta }] = await Promise.all([
      import("@/hooks/community/use-work-local-win"),
      import("@/stores/community/work-stream"),
    ])
    const result = await respondWorkInputLocalFirst(
      queryClient,
      {
        channelId,
        ...payload,
      },
      viewerId,
    )
    toast("Response sent")
    captureWorkbenchFirstHumanMessage(queryClient, viewerId)
    markWorkPendingInputResponded(channelId, payload.requestId)
    patchWorkLiveTurnMeta(channelId, payload.turnId, { pendingInput: null, sessionPhase: "running" })
    queryClient.removeQueries({
      queryKey: [...communityKeys.workThreads(), "inbox-live", channelId],
    })
    queryClient.setQueryData<WorkThreadsListData>(communityKeys.workThreads(), (prev) => {
      if (!prev) return prev
      let changed = false
      const threads = prev.threads.map((thread) => {
        if (thread.channelId !== channelId) return thread
        if (thread.pendingInput == null && thread.status !== "waiting_input") return thread
        changed = true
        return {
          ...thread,
          pendingInput: null,
          ...(thread.status === "waiting_input" ? { status: "running" as const } : {}),
          sessionPhase: "running" as const,
        }
      })
      return changed ? { ...prev, threads } : prev
    })
    scheduleAccountAttentionReconcile(queryClient)
    return result
  }, [queryClient, viewerId])

  const openTodo = useCallback((todo: InboxTodo) => {
    const seq = todo.m.seq
    const seqQuery = seq != null ? `?seq=${seq}` : ""
    const href = todo.serverId ? `${channelHref(todo.serverId, todo.channelId)}${seqQuery}` : `/c/me/${todo.channelId}${seqQuery}`
    pushDirectJump(href, {
      channelId: todo.channelId,
      ...(todo.serverId ? { serverId: todo.serverId } : {}),
      scopeKind: todo.serverId ? "channel" : "dm",
      ...(seq != null ? { anchorSeq: seq } : {}),
      ...(!todo.serverId ? { expectedSurfaceKind: "dm" as const } : {}),
    })
  }, [pushDirectJump])

  const submitTodo = useCallback((todo: InboxTodo, content: string, nonce: string) => (
    submitInboxDecisionCard.mutateAsync({
      channelId: todo.channelId,
      messageId: todo.messageId,
      content,
      nonce,
    })
  ), [submitInboxDecisionCard])

  const replyTodo = useCallback((todo: InboxTodo, content: string, nonce: string) => (
    submitInboxDecisionCard.mutateAsync({
      channelId: todo.channelId,
      messageId: todo.messageId,
      content,
      nonce,
      toastMessage: "Reply sent",
    })
  ), [submitInboxDecisionCard])

  const submitUnreadDecisionCard = useCallback((channelId: string, messageId: string, content: string, nonce: string) => (
    submitInboxDecisionCard.mutateAsync({
      channelId,
      messageId,
      content,
      nonce,
    })
  ), [submitInboxDecisionCard])

  const replyChannel = useCallback((
    channelId: string,
    content: string,
    nonce: string,
    options?: InboxChannelReplyOptions,
  ) => (
    replyInboxChannel.mutateAsync({
      channelId,
      content,
      nonce,
      ...(options?.replyToId ? { replyToId: options.replyToId } : {}),
      ...(options?.mentionType ? { mentionType: options.mentionType } : {}),
      ...(options?.attachments ? { attachments: options.attachments } : {}),
    })
  ), [replyInboxChannel])

  const onToggleReactionMessage = useCallback((
    channelId: string,
    isDm: boolean,
    messageId: string,
    emoji: string,
  ) => {
    toggleReaction(
      isDm
        ? { dmId: channelId, messageId, emoji, userId: viewerId }
        : { channelId, messageId, emoji, userId: viewerId },
    )
  }, [toggleReaction, viewerId])

  const onReactMessage = useCallback((
    channelId: string,
    isDm: boolean,
    messageId: string,
    emoji: string,
  ) => {
    addReaction(
      isDm
        ? { dmId: channelId, messageId, emoji, userId: viewerId }
        : { channelId, messageId, emoji, userId: viewerId },
    )
  }, [addReaction, viewerId])

  const dismissTodo = useCallback((todo: InboxTodo) => {
    dismissInboxTodo.mutate({ messageId: todo.messageId })
  }, [dismissInboxTodo])

  const openFriendRequests = useCallback(() => {
    pushDirectJump("/c/me/friends?tab=new", undefined, false)
  }, [pushDirectJump])

  const refetchMarked = inboxMarked.refetch
  const onRetryMarked = useCallback(() => { void refetchMarked() }, [refetchMarked])
  const refetchDms = dmsQuery.refetch
  const onRetryPinned = useCallback(() => { void refetchDms() }, [refetchDms])
  const refetchAttention = attention.refetch
  const onRetryAttention = useCallback(() => { void refetchAttention() }, [refetchAttention])
  const friendRequestAct = friendRequestActions.act
  const friendRequestRetry = friendRequestActions.retry
  const onAcceptFriendRequest = useCallback(
    (item: Parameters<typeof friendRequestAct>[0]) => { void friendRequestAct(item, "accept") },
    [friendRequestAct],
  )
  const onRejectFriendRequest = useCallback(
    (item: Parameters<typeof friendRequestAct>[0]) => { void friendRequestAct(item, "reject") },
    [friendRequestAct],
  )
  const onRetryFriendRequest = useCallback(
    (item: Parameters<typeof friendRequestRetry>[0]) => { void friendRequestRetry(item) },
    [friendRequestRetry],
  )
  const onMarkedTabSelected = useCallback(() => setMarkedTabOpened(true), [setMarkedTabOpened])
  const onPinnedTabSelected = useCallback(() => setPinnedTabOpened(true), [setPinnedTabOpened])
  const openPinnedDm = useCallback((item: InboxPinnedDm) => {
    pushDirectJump(dmHref(item.channelId), {
      channelId: item.channelId,
      scopeKind: "dm",
      expectedSurfaceKind: "dm",
    })
  }, [pushDirectJump])
  const pinDmMutate = pinDm.mutate
  const onUnpinDm = useCallback((channelId: string) => {
    pinDmMutate({ channelId, pinned: false })
  }, [pinDmMutate])
  const markAllMutate = markAllInboxRead.mutate
  const onMarkAllRead = useCallback(() => { markAllMutate() }, [markAllMutate])
  const markChannelMutateAsync = markChannelRead.mutateAsync
  const onMarkChannelRead = useCallback(
    (channelId: string, throughSeq: number) => markChannelMutateAsync({ channelId, throughSeq }),
    [markChannelMutateAsync],
  )
  const onUnmark = useCallback((messageId: string) => unmarkMessageMutate({ messageId }), [unmarkMessageMutate])

  const popoverProps = useMemo<ComponentProps<typeof InboxPopover>>(() => ({
    friendRequests: friendRequestActions.items,
    unreads: unreadFeed,
    unreadDms,
    unreadWorkThreads,
    mentions,
    todos,
    todosTruncated: attention.todosTruncated,
    pinnedDms,
    pinnedLoading,
    pinnedError,
    pinnedRetrying: dmsQuery.isFetching,
    onRetryPinned,
    marked: inboxMarked.marked,
    markedLoading: !inboxMarked.isDisplayReady && !inboxMarked.isInitialError,
    markedError: inboxMarked.isInitialError,
    markedRetrying: inboxMarked.isFetching,
    onRetryMarked,
    loading,
    attentionError: attention.isInitialError,
    attentionRetrying: attention.isFetching,
    onRetryAttention,
    hasProjectedUnreads: attention.hasUnread,
    hasMarkableUnreads,
    hasProjectedMentions: attention.hasMention,
    viewerUserId: viewerId,
    onOpenChannel: openServerChannel,
    onOpenThread: openThread,
    onOpenDm: openDm,
    onOpenPinnedDm: openPinnedDm,
    onUnpinDm,
    onOpenWorkThread: openWorkThread,
    onOpenTodo: openTodo,
    onSubmitTodo: submitTodo,
    onReplyTodo: replyTodo,
    onDismissTodo: dismissTodo,
    onSendWorkTurn: sendWorkThreadReply,
    onRespondWorkInput: respondWorkThreadInput,
    onOpenMarked: openMarked,
    onOpenReplyTarget: openReplyTarget,
    onOpenFriendRequests: openFriendRequests,
    onAcceptFriendRequest,
    onRejectFriendRequest,
    onRetryFriendRequest,
    activeTab,
    onActiveTabChange: changeActiveTab,
    onPinnedTabSelected,
    onMarkedTabSelected,
    getScrollOffset,
    onScrollOffsetChange: setScrollOffset,
    onMarkAllRead,
    onMarkChannelRead,
    onReplyChannel: replyChannel,
    onToggleReactionMessage,
    onReactMessage,
    onSubmitDecisionCard: submitUnreadDecisionCard,
    onPreviewImage,
    onPreviewAttachment,
    onOpenPage,
    channelReadActions: markChannelRead.actions,
    triage,
    liveUnreadMessages: true,
    onUnmark,
  }), [
    activeTab,
    attention.hasMention,
    attention.hasUnread,
    attention.isFetching,
    attention.isInitialError,
    attention.todosTruncated,
    changeActiveTab,
    dismissTodo,
    dmsQuery.isFetching,
    friendRequestActions.items,
    getScrollOffset,
    hasMarkableUnreads,
    inboxMarked.isDisplayReady,
    inboxMarked.isFetching,
    inboxMarked.isInitialError,
    inboxMarked.marked,
    loading,
    markChannelRead.actions,
    mentions,
    onAcceptFriendRequest,
    onMarkAllRead,
    onMarkChannelRead,
    onMarkedTabSelected,
    onOpenPage,
    onPinnedTabSelected,
    onPreviewAttachment,
    onPreviewImage,
    onReactMessage,
    onRejectFriendRequest,
    onRetryAttention,
    onRetryFriendRequest,
    onRetryMarked,
    onRetryPinned,
    onToggleReactionMessage,
    onUnmark,
    onUnpinDm,
    openDm,
    openFriendRequests,
    openMarked,
    openPinnedDm,
    openReplyTarget,
    openServerChannel,
    openThread,
    openTodo,
    pinnedDms,
    pinnedError,
    pinnedLoading,
    openWorkThread,
    replyChannel,
    replyTodo,
    respondWorkThreadInput,
    sendWorkThreadReply,
    setScrollOffset,
    submitTodo,
    submitUnreadDecisionCard,
    todos,
    triage,
    unreadDms,
    unreadFeed,
    unreadWorkThreads,
    viewerId,
  ])
  const unreadCount = attention.exactAttentionCount
  const inboxOnOpenChange = inbox.onOpenChange
  const handleOpenChange = useCallback((open: boolean) => {
    if (open) {
      cancelDeferredJump({ rollback: true })
      setActiveTab("unreads")
    }
    inboxOnOpenChange(open)
  }, [cancelDeferredJump, inboxOnOpenChange, setActiveTab])

  const warmupTargets = useMemo(
    () => selectInboxWarmupTargets({ workThreads: unreadWorkThreads, todos, dms: unreadDms, servers: unreadFeed }),
    [todos, unreadDms, unreadFeed, unreadWorkThreads],
  )
  const onPrefetch = useInboxWarmup(queryClient, warmupTargets, preloadInboxPopover)

  const todoCount = todos.length + (attention.needsInputWorkThreadCount ?? 0)
  return useMemo(() => ({
    popoverProps,
    unreadCount,
    unreadCountPartial: attention.todosTruncated,
    todoCount,
    hasUnread: unreadCount > 0,
    open: inbox.open,
    onOpenChange: handleOpenChange,
    onPrefetch,
  }), [attention.todosTruncated, handleOpenChange, inbox.open, onPrefetch, popoverProps, todoCount, unreadCount])
}
