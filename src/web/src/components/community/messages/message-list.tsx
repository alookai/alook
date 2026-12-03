"use client"

import { messagePreviewText } from "@alook/shared"
import type { ImagePreview } from "@/lib/community/models/message"
import { withImageGallery } from "./image-preview-gallery"
import { isConversationAccessError } from "@/lib/community/conversation-read"
import { useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useMessageListController } from "./message-list-controller"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useMessageSelectionQuote } from "@/hooks/community/use-message-selection-quote"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { useConversationFooterSlot } from "./conversation-footer-shell"
import type { MessageListProps, ResolvedMessageListProps } from "./message-list-types"
import { renderMessageListRow } from "./message-list-row"
import { renderMessageListView } from "./message-list-view"
import { MessageOverlayHostProvider } from "./message-overlay-host"
import { MessageUpdateMotionContext, useMessageArrivalMotion } from "./message-update-motion"
import { ConversationPresentationContext, useConversationActivity } from "@/contexts/view-activity"

export function MessageList({
  variant = "channel",
  initialScrollReady = true,
  ...props
}: MessageListProps) {
  const accountId = props.viewerUserId ?? props.positionScope?.proof.viewerId ?? null
  const resolvedChannelId = props.channelId ?? props.positionScope?.proof.channelId ?? null
  const [mountSlot, setMountSlot] = useState(() => ({
    accountId,
    channelId: resolvedChannelId,
    generation: 0,
  }))
  let nextMountSlot = mountSlot
  if (
    mountSlot.accountId !== accountId
    || (resolvedChannelId !== null && mountSlot.channelId !== null && resolvedChannelId !== mountSlot.channelId)
  ) {
    nextMountSlot = {
      accountId,
      channelId: resolvedChannelId,
      generation: mountSlot.generation + 1,
    }
    setMountSlot(nextMountSlot)
  } else if (mountSlot.channelId === null && resolvedChannelId !== null) {
    nextMountSlot = { ...mountSlot, channelId: resolvedChannelId }
    setMountSlot(nextMountSlot)
  }
  return <MessageListOwner key={nextMountSlot.generation} {...props} variant={variant} initialScrollReady={initialScrollReady} />
}

function useImageGalleryPreview(messages: MessageListProps["messages"], onPreviewImage: MessageListProps["onPreviewImage"]) {
  const previewContext = useRef({ messages: messages, onPreviewImage: onPreviewImage })
  useLayoutEffect(() => { previewContext.current = { messages: messages, onPreviewImage: onPreviewImage } }, [messages, onPreviewImage])
  return useCallback((image: ImagePreview) => {
    const current = previewContext.current
    current.onPreviewImage?.(withImageGallery(image, current.messages))
  }, [])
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
  const resolvedProps: ResolvedMessageListProps = {
    ...props,
    onPreviewImage: props.onPreviewImage ? previewImage : undefined,
    messages: visibleMessages,
    variant,
    initialScrollReady,
    hoverCapable,
    replierUserIdsByMessageId,
    active: conversationActive && props.active !== false,
    positioningActive: conversationPresented && (props.positioningActive ?? props.active) !== false,
  }
  const footerSlot = useConversationFooterSlot()
  const capsuleHeight = footerSlot?.capsuleHeight ?? 0
  const controller = useMessageListController(resolvedProps, capsuleHeight)
  const resolveUserName = props.resolveUserName
  const resolveQuotableMessage = useCallback((messageId: string) => {
    const message = visibleMessages.find((item) => item.id === messageId)
    if (!message || message.failed) return null
    const authorName = message.authorName
      || (message.authorId ? resolveUserName?.(message.authorId) : undefined)
      || "Deleted user"
    return {
      id: message.id,
      ...(message.authorId ? { authorId: message.authorId } : {}),
      authorName,
      text: messagePreviewText(message),
      failed: message.failed,
    }
  }, [resolveUserName, visibleMessages])
  const selectionQuoteState = useMessageSelectionQuote({
    containerRef: controller.scrollRef,
    enabled: resolvedProps.active === true && !controller.selectMode && Boolean(props.onQuote),
    hoverCapable,
    resolveMessage: resolveQuotableMessage,
    onQuote: props.onQuote,
  })
  const reducedMotion = useReducedMotion()
  const motionActive = resolvedProps.active === true && controller.initialPosition.contentInteractive && !reducedMotion
  useMessageArrivalMotion(controller.items, controller.scrollRef, {
    active: motionActive,
    channel: props.channel,
    entry: props.positionEntry,
    tailAttached: !props.hasMoreNewer && !props.isFetchingNewer && !props.presentPending,
    viewerId: props.viewerUserId ?? props.positionScope?.proof.viewerId,
  })
  return renderMessageListView(resolvedProps, controller, () => (
    <MessageUpdateMotionContext.Provider value={motionActive}>
      <MessageOverlayHostProvider scrollRef={controller.scrollRef}>
        <div
          data-message-rows
          className="mt-auto flex w-full flex-col"
        >
          {controller.items.map((item, index) => (
            <div
              key={item.key}
              data-index={index}
              className="w-full"
            >
              {renderMessageListRow(item, resolvedProps, controller)}
            </div>
          ))}
          <div
            aria-hidden="true"
            data-message-list-tail
            className="shrink-0"
            style={{ height: controller.tailPaddingEnd }}
          />
        </div>
      </MessageOverlayHostProvider>
    </MessageUpdateMotionContext.Provider>
  ), footerSlot?.target ?? null, footerSlot?.accessoryTarget ?? null, capsuleHeight, footerSlot?.quoteTarget ?? null, selectionQuoteState)
}
