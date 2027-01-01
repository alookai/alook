"use client"

import { community_settings_channels_deleted_user } from "#paraglide/messages/community_settings_channels_deleted_user"
import { messagePreviewText } from "@alook/shared"
import type { ImagePreview } from "@/lib/community/models/message"
import { withImageGallery } from "../media/image-preview-gallery"
import { isConversationAccessError } from "@/lib/community/navigation/conversation-read"
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useMessageListController, type MessageListController } from "./message-list-controller"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { MessageTimelineSlot } from "./message-timeline-rail"
import {
  MessageSelectionQuoteHostContext,
  useMessageSelectionQuote,
} from "@/hooks/community/use-message-selection-quote"
import {
  firstMessageKeyOf,
} from "@/hooks/community/use-conversation-scroll-geometry"
import {
  createVirtualizerBridgeProxy,
  useMessageListVirtualizer,
  type VirtualizerBridgeProxy,
} from "@/hooks/community/use-message-list-virtualizer"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { useSkeletonRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { useSuppressHydratedSkeleton } from "@/hooks/use-pending-skeleton-host"
import { useConversationFooterSlot } from "../composer/conversation-footer-shell"
import type { MessageListProps, ResolvedMessageListProps } from "./message-list-types"
export type { MessageListProps } from "./message-list-types"
import {
  getCachedItemSize,
  getInitialObservedScrollRect,
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  recordObservedScrollRect,
  resolveItemCacheKey,
  resolveItemSize,
} from "./message-list-height-cache"
import { renderMessageListRow } from "./message-list-row"
import { renderMessageListView } from "./message-list-view"
import {
  MessageOverlayHostProvider,
  useMessageOverlayHost,
  useMessageOverlayPinnedMessageId,
} from "../message-overlay-host"
import { MessageUpdateMotionContext, useMessageArrivalMotion } from "./message-update-motion"
import { ConversationPresentationContext, useConversationActivity } from "@/contexts/view-activity"
import { useChannelBotTasksMap } from "@/hooks/community/use-bot-tasks"
import { useTrackEmptyStateShown } from "@/hooks/community/use-empty-state-telemetry"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { privacyHref } from "@/lib/community/navigation/community-route"
import { emitOwnerAuthRequired } from "@/lib/owner-auth/egress-stub"
import {
  findOwnerSecurityBlockForMessage,
  resolveChannelSecurityBlockRefs,
  useOwnerSecurityBlocksState,
  type OwnerSecurityBlockEvent,
} from "@/lib/owner-auth/security-blocks"
import {
  OwnerMessageBlockedNotice,
  SecurityBlockDetailsDialog,
} from "../../machines/owner-security-block-alerts"
import type { Msg } from "@/lib/community/models/message"
import type { BotTask } from "@/lib/community/models/bot-task"

export function MessageList({
  variant = "channel",
  initialScrollReady = true,
  ...props
}: MessageListProps) {
  const accountId = props.viewerUserId ?? props.positionScope?.proof.viewerId ?? null
  return <MessageListOwner key={accountId ?? "anon"} {...props} variant={variant} initialScrollReady={initialScrollReady} />
}

function useImageGalleryPreview(messages: MessageListProps["messages"], onPreviewImage: MessageListProps["onPreviewImage"]) {
  const previewContext = useRef({ messages: messages, onPreviewImage: onPreviewImage })
  useLayoutEffect(() => { previewContext.current = { messages: messages, onPreviewImage: onPreviewImage } }, [messages, onPreviewImage])
  return useCallback((image: ImagePreview) => {
    const current = previewContext.current
    current.onPreviewImage?.(withImageGallery(image, current.messages))
  }, [])
}

const MESSAGE_LIST_HEIGHT_CACHE_FALLBACK_ELIGIBLE = {
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  resolveItemSize,
  resolveItemCacheKey,
  getCachedItemSize,
  getInitialObservedScrollRect,
  recordObservedScrollRect,
}

const MESSAGE_LIST_HEIGHT_CACHE_SCOPED_ONLY = {
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  resolveItemSize,
  resolveItemCacheKey,
  getCachedItemSize,
  getInitialObservedScrollRect,
  recordObservedScrollRect: (scopeKey: string, width: number, height: number) =>
    recordObservedScrollRect(scopeKey, width, height, { updateFallback: false }),
}

const MESSAGE_LIST_HEIGHT_CACHE_EMBEDDED = {
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  resolveItemSize,
  resolveItemCacheKey,
  getCachedItemSize,
  getInitialObservedScrollRect: (scopeKey: string) =>
    getInitialObservedScrollRect(`${scopeKey}:embedded`),
  recordObservedScrollRect: (scopeKey: string, width: number, height: number) =>
    recordObservedScrollRect(`${scopeKey}:embedded`, width, height, { updateFallback: false }),
}

const MESSAGE_LIST_HEIGHT_CACHE_SECONDARY = {
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  resolveItemSize,
  resolveItemCacheKey,
  getCachedItemSize,
  getInitialObservedScrollRect: (scopeKey: string) =>
    getInitialObservedScrollRect(`${scopeKey}:secondary`),
  recordObservedScrollRect: (scopeKey: string, width: number, height: number) =>
    recordObservedScrollRect(`${scopeKey}:secondary`, width, height, { updateFallback: false }),
}

function VirtualizedMessageRows({
  controller,
  resolvedProps,
  bridgeProxy,
  activeSelectionMessageId,
  selectionQuoteMessageId,
  transientPinKey,
  onRowMounted,
}: {
  controller: MessageListController
  resolvedProps: ResolvedMessageListProps
  bridgeProxy: VirtualizerBridgeProxy
  activeSelectionMessageId: string | null
  selectionQuoteMessageId: string | null
  transientPinKey: string | null
  onRowMounted?: (key: string, row: HTMLElement | null) => void
}) {
  const overlayHost = useMessageOverlayHost()
  const overlayPinnedMessageId = useMessageOverlayPinnedMessageId(overlayHost)
  const pinnedMessageIds = useMemo(
    () => [activeSelectionMessageId, selectionQuoteMessageId, overlayPinnedMessageId],
    [activeSelectionMessageId, overlayPinnedMessageId, selectionQuoteMessageId],
  )
  const hasExplicitJumpTarget = Boolean(
    resolvedProps.initialPositionMessageId
    || resolvedProps.scrollToMessageId
    || resolvedProps.hasMoreNewer,
  )
  const getScrollElement = useCallback(() => controller.scrollRef.current, [controller.scrollRef])
  // Keep item height cache scope stable across primary/secondary transitions
  // (item heights are already bucketed by viewport width), while keeping
  // observed scroll rects isolated per presentation role.
  const heightCache = resolvedProps.embedded
    ? MESSAGE_LIST_HEIGHT_CACHE_EMBEDDED
    : resolvedProps.secondary
      ? MESSAGE_LIST_HEIGHT_CACHE_SECONDARY
      : resolvedProps.kind === "thread"
        ? MESSAGE_LIST_HEIGHT_CACHE_SCOPED_ONLY
        : MESSAGE_LIST_HEIGHT_CACHE_FALLBACK_ELIGIBLE
  const { virtualizer, measureRowElement: measureVirtualizerRowElement } = useMessageListVirtualizer({
    getScrollElement,
    items: controller.items,
    scopeKey: controller.scopeKey,
    tailPaddingEnd: controller.tailPaddingEnd,
    heightCache,
    scrollBridgeControl: controller.scrollBridgeControl,
    bridgeProxy,
    pinnedMessageIds,
    transientPinKey,
    hasInitialPositionTarget: hasExplicitJumpTarget,
    hasExplicitJumpTarget,
    compactOverscan: Boolean(resolvedProps.compactOverscan),
    deferInitialRowRead: Boolean(resolvedProps.deferColdSwitchMount)
      && !hasExplicitJumpTarget
      && !resolvedProps.alignTop,
    deferWarmScrollAttach: !hasExplicitJumpTarget
      && !resolvedProps.preserveInitialPresentation
      && resolvedProps.positionDataState !== "pending",
  })

  const measureRowElement = useCallback((node: HTMLElement | null) => {
    measureVirtualizerRowElement(node)
    if (!node || !onRowMounted) return
    const row = node.querySelector<HTMLElement>("[data-message-row-key]")
    const key = row?.dataset.messageRowKey
    if (key && row) onRowMounted(key, row)
  }, [measureVirtualizerRowElement, onRowMounted])
  const bindContainer = useCallback((node: HTMLDivElement | null) => {
    virtualizer.containerRef(node)
  }, [virtualizer])
  const rows = virtualizer.getVirtualItems()

  return (
    <div
      data-message-rows
      ref={bindContainer}
      className="mt-auto w-full shrink-0"
      style={{ position: "relative" }}
    >
      {rows.map((virtualRow) => {
        const item = controller.items[virtualRow.index]
        if (!item) return null
        return (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            ref={measureRowElement}
            className="message-virtual-row absolute left-0 w-full"
          >
            {renderMessageListRow(item, resolvedProps, controller)}
          </div>
        )
      })}
    </div>
  )
}

function MessageListOwner({ variant, initialScrollReady, ...props }: MessageListProps & {
  variant: "channel" | "dm"
  initialScrollReady: boolean
}) {
  const previewImage = useImageGalleryPreview(props.messages, props.onPreviewImage)
  const detectedHoverCapable = useHoverCapable()
  const hoverCapable = props.hoverCapable ?? detectedHoverCapable
  const conversationActive = useConversationActivity()
  const conversationPresented = useContext(ConversationPresentationContext) ?? conversationActive
  const hasAccessError = isConversationAccessError(props.initialLoadError)
  const visibleMessages = useMemo(
    () => (hasAccessError ? [] : props.messages),
    [hasAccessError, props.messages],
  )
  const replierUserIdsByMessageId = useMemo(() => {
    if (!visibleMessages.some((m) => m.decisionCard)) return undefined
    const map = new Map<string, string[]>()
    for (const m of visibleMessages) {
      if (m.failed) continue
      const targetId = m.replyTo?.id
      if (!targetId || !m.authorId) continue
      const list = map.get(targetId)
      if (!list) {
        map.set(targetId, [m.authorId])
      } else if (!list.includes(m.authorId)) {
        list.push(m.authorId)
      }
    }
    return map
  }, [visibleMessages])
  const registry = useOptionalCommunityDbRegistry()
  const securityBlocksState = useOwnerSecurityBlocksState()
  const [securityBlockDialog, setSecurityBlockDialog] = useState<{
    item: OwnerSecurityBlockEvent
    retryText: string | null
  } | null>(null)
  const viewerIdForBlocks = props.viewerUserId ?? props.positionScope?.proof.viewerId ?? null
  const channelBlockRefs = useMemo(
    () => (
      securityBlocksState.index.byChannelRefSeq.size > 0
        ? resolveChannelSecurityBlockRefs(registry, props.channelId, viewerIdForBlocks)
        : []
    ),
    [props.channelId, registry, securityBlocksState.index.byChannelRefSeq.size, viewerIdForBlocks],
  )
  const triggerSecurityBlockReapproval = useCallback(() => {
    setSecurityBlockDialog(null)
    emitOwnerAuthRequired({
      kind: "message",
      scope: "message.send",
      pathname: props.channelId ? `/api/community/channels/${props.channelId}/messages` : "/api/community/messages",
    })
  }, [props.channelId])
  const onResendMessageText = props.onResendMessageText
  const resolveMessageSecurityBlockNotice = useMemo(() => {
    if (channelBlockRefs.length === 0 || !viewerIdForBlocks) return undefined
    function renderSecurityBlockNotice(message: Msg) {
      if (message.authorId !== viewerIdForBlocks || typeof message.seq !== "number") return undefined
      const block = findOwnerSecurityBlockForMessage(securityBlocksState.index, channelBlockRefs, message.seq)
      if (!block) return undefined
      const retryText = message.content?.trim() ? message.content : null
      return (
        <OwnerMessageBlockedNotice
          item={block}
          onRetry={retryText && onResendMessageText ? () => onResendMessageText(retryText) : undefined}
          onApproveDevice={triggerSecurityBlockReapproval}
          onViewDetails={(item) => setSecurityBlockDialog({ item, retryText })}
        />
      )
    }
    return renderSecurityBlockNotice
  }, [
    channelBlockRefs,
    onResendMessageText,
    securityBlocksState.index,
    triggerSecurityBlockReapproval,
    viewerIdForBlocks,
  ])
  const cachedTasksByMessageId = useChannelBotTasksMap(props.tasksByMessageId ? null : props.channelId)
  const tasksByMessageId = props.tasksByMessageId ?? cachedTasksByMessageId
  const openCachedTask = useCallback((task: BotTask) => {
    registry?.runtime.ui.actions.setActiveTaskMessageId(task.messageId)
  }, [registry])
  const onOpenTask = props.onOpenTask ?? (tasksByMessageId ? openCachedTask : undefined)
  const resolvedProps: ResolvedMessageListProps = {
    ...props,
    tasksByMessageId,
    onOpenTask,
    resolveMessageSecurityBlockNotice,
    onPreviewImage: props.onPreviewImage ? previewImage : undefined,
    onPreviewFoldedImage: props.onPreviewImage,
    messages: visibleMessages,
    variant,
    initialScrollReady,
    hoverCapable,
    replierUserIdsByMessageId,
    active: conversationActive && props.active !== false,
    positioningActive: conversationPresented && (props.positioningActive ?? props.active) !== false,
  }
  const footerSlot = useConversationFooterSlot()
  const suppressSkeleton = useSuppressHydratedSkeleton()
  const capsuleHeight = footerSlot?.capsuleHeight ?? 0
  const [virtualizerBridgeProxy] = useState(createVirtualizerBridgeProxy)
  const controller = useMessageListController(resolvedProps, capsuleHeight, virtualizerBridgeProxy)
  const emptyHeroActive =
    ((resolvedProps.messages.length === 0 && !(resolvedProps.privateEvents?.length))
      || controller.items.length === 0)
    && Boolean(resolvedProps.historyStartKnown)
    && !(resolvedProps.messages.length === 0 && Boolean(resolvedProps.initialLoadError))
    && controller.initialPosition.phase !== "skeleton"
    && !resolvedProps.embedded
  useTrackEmptyStateShown(
    resolvedProps.emptyStateTelemetry?.surface ?? "text_channel",
    resolvedProps.emptyStateTelemetry?.variant ?? null,
    Boolean(resolvedProps.emptyStateTelemetry) && emptyHeroActive,
  )
  const resolveUserName = props.resolveUserName
  const resolveExtraQuotableMessage = props.resolveExtraQuotableMessage
  const resolveQuotableMessage = useCallback((messageId: string) => {
    const message = visibleMessages.find((item) => item.id === messageId)
    if (!message) return resolveExtraQuotableMessage?.(messageId) ?? null
    if (message.failed) return null
    const authorName =
      message.authorName
      || (message.authorId ? resolveUserName?.(message.authorId) : undefined)
      || community_settings_channels_deleted_user()
    return {
      id: message.id,
      ...(message.authorId ? { authorId: message.authorId } : {}),
      authorName,
      text: messagePreviewText(message),
      failed: message.failed,
    }
  }, [resolveExtraQuotableMessage, resolveUserName, visibleMessages])
  const selectionQuoteState = useMessageSelectionQuote({
    containerRef: controller.scrollRef,
    enabled: resolvedProps.active === true && !controller.selectMode && Boolean(props.onQuote),
    hoverCapable,
    scopeKey: controller.scopeKey,
    resolveMessage: resolveQuotableMessage,
    onQuote: props.onQuote,
  })
  const reducedMotion = useReducedMotion()
  const streamRowRef = useRef<HTMLDivElement | null>(null)
  const timelineReady = !controller.selectMode
    && !controller.isLoading
    && !controller.initialPosition.showSkeleton
    && !(resolvedProps.messages.length === 0 && resolvedProps.initialLoadError)
  const timelineSlot = (
    <MessageTimelineSlot
      messages={visibleMessages}
      itemsRef={controller.itemsRef}
      viewerUserId={props.viewerUserId ?? props.positionScope?.proof.viewerId ?? undefined}
      resolveUserName={resolveUserName}
      botTasksByMessageId={tasksByMessageId}
      scrollRef={controller.scrollRef}
      containerRef={streamRowRef}
      virtualizerBridge={virtualizerBridgeProxy}
      capsuleHeight={capsuleHeight}
      scopeKey={controller.scopeKey}
      active={resolvedProps.active}
      embedded={resolvedProps.embedded}
      ready={timelineReady}
      defaultWide={!resolvedProps.secondary}
      onJump={controller.jumpTo}
      onOpenTask={resolvedProps.onOpenTask}
    />
  )
  const motionActive = resolvedProps.active === true && controller.initialPosition.contentInteractive && !reducedMotion
  const notifyArrivalRowMounted = useMessageArrivalMotion(controller.items, controller.scrollRef, {
    active: motionActive,
    channel: props.channel,
    entry: props.positionEntry,
    tailAttached: !props.hasMoreNewer && !props.isFetchingNewer && !props.presentPending,
    viewerId: props.viewerUserId ?? props.positionScope?.proof.viewerId,
  })
  useSkeletonRevealMotion({
    ref: controller.scrollRef,
    loading: controller.initialPosition.showSkeleton && !(resolvedProps.messages.length === 0 && resolvedProps.initialLoadError),
  })
  const prependPinKey = controller.scrollBridgeControl?.getPrependPinKey(
    resolvedProps.positioningActive !== false,
    firstMessageKeyOf(controller.items),
    controller.items,
  ) ?? null
  return (
    <MessageOverlayHostProvider scrollRef={controller.scrollRef}>
      {renderMessageListView(resolvedProps, controller, () => (
        <MessageUpdateMotionContext.Provider value={motionActive}>
          <MessageSelectionQuoteHostContext.Provider value={selectionQuoteState.iframeSelectionHost}>
            <VirtualizedMessageRows
              controller={controller}
              resolvedProps={resolvedProps}
              bridgeProxy={virtualizerBridgeProxy}
              activeSelectionMessageId={selectionQuoteState.activeSelectionMessageId}
              selectionQuoteMessageId={selectionQuoteState.selectionQuote?.messageId ?? null}
              transientPinKey={prependPinKey}
              onRowMounted={notifyArrivalRowMounted}
            />
          </MessageSelectionQuoteHostContext.Provider>
        </MessageUpdateMotionContext.Provider>
      ), footerSlot?.target ?? null, footerSlot?.accessoryTarget ?? null, capsuleHeight, selectionQuoteState, suppressSkeleton, streamRowRef, timelineSlot)}
      {securityBlockDialog ? (
        <SecurityBlockDetailsDialog
          open
          onOpenChange={(open) => { if (!open) setSecurityBlockDialog(null) }}
          item={securityBlockDialog.item}
          onOpenTrustedDevices={() => {
            setSecurityBlockDialog(null)
            registry?.runtime.ui.get().uiHandlers.navigatePath?.(privacyHref(undefined, undefined, { tab: "devices" }))
          }}
          onRetrySending={securityBlockDialog.retryText && onResendMessageText
            ? () => {
                const text = securityBlockDialog.retryText
                setSecurityBlockDialog(null)
                if (text) onResendMessageText(text)
              }
            : undefined}
          onApproveDevice={triggerSecurityBlockReapproval}
        />
      ) : null}
    </MessageOverlayHostProvider>
  )
}
