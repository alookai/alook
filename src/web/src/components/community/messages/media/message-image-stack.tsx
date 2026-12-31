"use client"

import * as m from "#paraglide/messages"
import {
  community_messages_image_attached_count_aria,
} from "#paraglide/messages/community_messages_image_attached_count_aria"
import {
  community_messages_image_more_count_aria,
} from "#paraglide/messages/community_messages_image_more_count_aria"
import {
  community_messages_image_unavailable_aria,
} from "#paraglide/messages/community_messages_image_unavailable_aria"
import { Images } from "lucide-react"
import { useRef, useState } from "react"
import type React from "react"
import { toast } from "sonner"
import { ImageOff } from "@/components/icons/lucide"
import { RemoteContentImage } from "@/components/remote-image/remote-image"
import { useSaveAttachmentToMemes } from "@/hooks/community/use-memes"
import { useMessageImageStackThrow, type StackThrowPhase } from "@/hooks/community/use-message-image-stack-throw"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useHoverCollapseDwell } from "@/hooks/use-hover-dwell"
import { useOptionalMediaOverlaysPreload } from "@/stores/community/runtime"
import type { ImagePreview, RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { useFileDownload } from "@/lib/file-download"
import { useMediaTransfer } from "@/hooks/use-media-transfer"
import { captureFlightRect } from "@/lib/motion/lightbox-flight"
import { cn } from "@/lib/utils"
import { AttachmentContextMenu } from "./attachment-context-menu"
import { withImageGallery } from "./image-preview-gallery"
import { useMessageOverlayHost } from "../message-overlay-host"
import {
  IMAGE_STACK_MAX_VISIBLE_CARDS,
  IMAGE_STACK_REST_TRANSFORMS,
  clampStackAspectRatio,
  clampStackDragX,
  computeDragCardTransform,
  computeFanCardTransform,
  computeStackBottomOverhang,
  computeStackFanStepPx,
  getVisibleStackSlots,
  normalizeStackActiveIndex,
  stableMessageAttachmentKey,
  type VisibleImageEntry,
} from "./message-image-stack-layout"

const DEFAULT_DESKTOP_HEIGHT_PX = 160
const TOUCH_SWIPE_THRESHOLD_PX = 36
const TOUCH_SWIPE_INTENT_PX = 8
const TOUCH_SWIPE_AXIS_RATIO = 1.2
const THROW_OUT_X_PX = 160
const HOVER_COLLAPSE_DELAY_MS = 450

function isFocusVisibleTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  try {
    return target.matches(":focus-visible")
  } catch {
    return false
  }
}

interface DragSwipeGesture {
  pointerId: number | null
  startX: number
  startY: number
  lastX: number
  lastY: number
  lockedHorizontal: boolean
}

function StackCard({
  messageId,
  item,
  slot,
  visibleCount,
  overflowCount,
  expanded,
  highlighted,
  dimmed,
  draggingTop,
  dragX,
  throwDirection,
  throwPhase,
  fanStepPx,
  cardWidthCss,
  selectMode,
  onCardPointerEnter,
  onCardFocus,
  onOpen,
  onReady,
}: {
  messageId: string
  item: VisibleImageEntry
  slot: number
  visibleCount: number
  overflowCount: number
  expanded: boolean
  highlighted: boolean
  dimmed: boolean
  draggingTop: boolean
  dragX: number
  throwDirection: -1 | 1 | null
  throwPhase: StackThrowPhase | null
  fanStepPx: number
  cardWidthCss: string
  selectMode?: boolean
  onCardPointerEnter?: (event: React.PointerEvent<HTMLDivElement>) => void
  onCardFocus?: (event: React.FocusEvent<HTMLDivElement>) => void
  onOpen?: () => void
  onReady?: () => void
}) {
  const download = useFileDownload(item.attachment)
  const transfer = useMediaTransfer({
    url: item.attachment.url,
    name: item.attachment.name,
    contentType: item.attachment.contentType,
    kind: "image",
  })
  const saveMeme = useSaveAttachmentToMemes(item.attachment.id, item.attachment.url)
  const rest = IMAGE_STACK_REST_TRANSFORMS[slot] ?? IMAGE_STACK_REST_TRANSFORMS[IMAGE_STACK_REST_TRANSFORMS.length - 1]
  const isThrowingOut = throwPhase === "throw" && throwDirection !== null
  const isSettlingHidden = throwPhase === "settle"

  let transform: string
  let zIndex = visibleCount - slot

  if (isThrowingOut) {
    transform = `translate3d(${throwDirection * THROW_OUT_X_PX}px, 6px, 0) rotate(${throwDirection * 11}deg) scale(0.94)`
    zIndex = visibleCount + 2
  } else if (isSettlingHidden) {
    transform = `translate3d(${rest.xPx}px, ${rest.yPx}px, 0) rotate(${rest.rotateDeg}deg)`
  } else if (draggingTop) {
    transform = computeDragCardTransform(dragX)
    zIndex = visibleCount + 2
  } else if (expanded) {
    transform = computeFanCardTransform({
      slot,
      visibleCount,
      fanStepPx,
      highlighted,
    })
    if (highlighted) {
      zIndex = visibleCount + 4
    }
  } else if (dragX !== 0 && slot > 0) {
    const progress = Math.min(1, Math.abs(dragX) / 140)
    const targetSlot = dragX < 0 ? slot - 1 : Math.min(visibleCount - 1, slot + 1)
    const targetRest = IMAGE_STACK_REST_TRANSFORMS[targetSlot]
    const xPx = Math.round((rest.xPx + (targetRest.xPx - rest.xPx) * progress) * 10) / 10
    const yPx = Math.round((rest.yPx + (targetRest.yPx - rest.yPx) * progress) * 10) / 10
    const rotateDeg = Math.round((rest.rotateDeg + (targetRest.rotateDeg - rest.rotateDeg) * progress) * 10) / 10
    transform = `translate3d(${xPx}px, ${yPx}px, 0) rotate(${rotateDeg}deg)`
  } else {
    transform = `translate3d(${rest.xPx}px, ${rest.yPx}px, 0) rotate(${rest.rotateDeg}deg)`
  }

  return (
    <div
      data-stack-card-slot={slot}
      data-stack-card-index={item.index}
      data-lightbox-source={`${messageId}:${item.index}`}
      data-stack-card-highlighted={highlighted ? "true" : undefined}
      data-stack-card-throwing={isThrowingOut ? "true" : isSettlingHidden ? "settle" : undefined}
      onPointerEnter={onCardPointerEnter}
      onFocus={onCardFocus}
      className={cn(
        "absolute top-0 left-0 h-(--image-stack-height) origin-bottom-left motion-reduce:transition-none",
        (draggingTop || expanded || isThrowingOut) && "will-change-transform",
        draggingTop || isSettlingHidden
          ? "transition-none"
          : isThrowingOut
            ? "message-image-stack-card-transition duration-150 ease-out"
            : "message-image-stack-card-transition duration-300 ease-out",
        (isThrowingOut || isSettlingHidden) && "pointer-events-none opacity-0",
      )}
      style={{
        width: cardWidthCss,
        transform,
        zIndex,
        filter: dimmed ? "brightness(0.92)" : undefined,
      }}
    >
      <RemoteContentImage
        data-testid={tid.messageImage(messageId, item.index)}
        src={item.attachment.thumbnailUrl ?? item.attachment.url}
        alt={item.attachment.name}
        width={item.attachment.width}
        height={item.attachment.height}
        draggable={false}
        onActivate={selectMode ? undefined : onOpen}
        frameClassName={cn(
          "block size-full rounded-lg border bg-card transition duration-200 ease-out motion-reduce:transition-none",
          highlighted
            ? "border-primary/50 shadow-xl ring-1 ring-primary/25"
            : "border-border shadow-sm hover:border-primary/40",
        )}
        imageClassName="block rounded-lg object-cover select-none"
        errorLabel={
          <ImageOff role="img" aria-label={community_messages_image_unavailable_aria()} className="size-7" />
        }
        onReady={onReady}
        renderFrame={(frame) => (
          <AttachmentContextMenu
            attachmentName={item.attachment.name}
            trigger={frame}
            onOpen={onOpen}
            onDownload={!transfer.canSaveToPhotos
              ? () => {
                  void download.start((receipt) => {
                    if (receipt.status === "error") toast.error(m.community_messages_transfer_save_error())
                  })
                }
              : undefined}
            downloading={download.state.status === "downloading"}
            downloadLabel={transfer.preferSaveToFilesLabel ? m.community_messages_media_save_file() : m.nav_download()}
            onCopyImage={transfer.canCopyImage ? () => { void transfer.copyImage() } : undefined}
            copyingImage={transfer.busyAction === "copy"}
            onSaveToPhotos={transfer.canSaveToPhotos ? () => { void transfer.saveToPhotos() } : undefined}
            savingToPhotos={transfer.busyAction === "photos"}
            onShare={transfer.canShare ? () => { void transfer.share() } : undefined}
            sharing={transfer.busyAction === "share"}
            onSaveToMemes={saveMeme.canSave ? saveMeme.save : undefined}
            savedToMemes={saveMeme.saved}
            savingToMemes={saveMeme.saving}
            disabled={selectMode}
          />
        )}
      />
      {overflowCount > 0 && (
        <span
          data-stack-overflow-badge
          aria-label={community_messages_image_more_count_aria({ count: overflowCount })}
          className={cn(
            "pointer-events-none absolute inset-0 z-2 flex items-center justify-center rounded-lg bg-black/55 text-base font-semibold tracking-tight text-white tabular-nums transition-opacity duration-150 motion-reduce:transition-none",
            expanded ? "opacity-100" : "opacity-0",
          )}
        >
          +{overflowCount}
        </span>
      )}
    </div>
  )
}

export function MessageImageStack({
  message,
  items,
  selectMode,
  interactionMode = "auto",
  className,
  onPreviewImage,
  onImageLoad,
}: {
  message: RenderMsg
  items: readonly VisibleImageEntry[]
  selectMode?: boolean
  interactionMode?: "auto" | "touch"
  className?: string
  onPreviewImage?: (image: ImagePreview) => void
  onImageLoad?: () => void
}) {
  const overlayHost = useMessageOverlayHost()
  const hoverCapable = useHoverCapable()
  const preloadMediaOverlays = useOptionalMediaOverlaysPreload()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const cardMeasureRef = useRef<HTMLDivElement | null>(null)
  const dragGestureRef = useRef<DragSwipeGesture | null>(null)
  const dragBlurCleanupRef = useRef<(() => void) | null>(null)
  const suppressNextClickRef = useRef(false)
  const { cancel: cancelCollapseTimer, schedule: scheduleCollapseTimer } = useHoverCollapseDwell(HOVER_COLLAPSE_DELAY_MS)

  const isScrollHoverSuppressed = () => (
    Boolean(overlayHost?.isScrolling())
    || Boolean(containerRef.current?.closest('[data-message-rows][data-scrolling="true"]'))
  )

  const firstItem = items[0]
  const cardKeyPrefix = stableMessageAttachmentKey(message)
  const aspectRatio = clampStackAspectRatio(firstItem?.attachment.width, firstItem?.attachment.height)
  const visibleCount = Math.min(items.length, IMAGE_STACK_MAX_VISIBLE_CARDS)
  const touchOnlyMode = interactionMode === "touch" || (interactionMode === "auto" && !hoverCapable)

  const [activeIndex, setActiveIndex] = useState(0)
  const [hasCycled, setHasCycled] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [hoveredSlot, setHoveredSlot] = useState<number | null>(null)
  const [focusedSlot, setFocusedSlot] = useState<number | null>(null)
  const [dragX, setDragX] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [fanStepPx, setFanStepPx] = useState(() =>
    computeStackFanStepPx(0, Math.round(DEFAULT_DESKTOP_HEIGHT_PX * aspectRatio), visibleCount),
  )
  const { thrownCard, triggerThrow, clearThrow } = useMessageImageStackThrow()

  if (!firstItem) return null

  const normalizedActiveIndex = normalizeStackActiveIndex(activeIndex, items.length)
  const visibleSlots = getVisibleStackSlots(items, normalizedActiveIndex, IMAGE_STACK_MAX_VISIBLE_CARDS)
  const bottomOverhang = computeStackBottomOverhang({
    visibleCount: visibleSlots.length,
    aspectRatio,
  })
  const expanded = !selectMode && !touchOnlyMode && !dragging && (hovered || focused)
  const highlightedSlot = expanded ? (hoveredSlot ?? focusedSlot) : null
  const cardWidthRawCss = `calc(var(--image-stack-height) * ${aspectRatio})`
  const cardWidthCss = `min(100%, ${cardWidthRawCss})`
  const restMaxOffsetPx =
    IMAGE_STACK_REST_TRANSFORMS[Math.max(0, visibleSlots.length - 1)]?.xPx ?? 0
  const deckSpanPx = expanded ? Math.max(0, (visibleSlots.length - 1) * fanStepPx) : restMaxOffsetPx
  const deckWidthCss = deckSpanPx > 0 ? `min(100%, calc(${cardWidthRawCss} + ${deckSpanPx}px))` : cardWidthCss
  const showingCycleCount = hasCycled || dragging || normalizedActiveIndex > 0
  const countPillText = showingCycleCount
    ? `${normalizedActiveIndex + 1} / ${items.length}`
    : String(items.length)
  const countPillAriaLabel = showingCycleCount
    ? m.community_messages_lightbox_index_aria({
        index: String(normalizedActiveIndex + 1),
        total: String(items.length),
      })
    : m.community_messages_media_images_count({ count: String(items.length) })

  const thrownExtraItem =
    thrownCard?.phase === "throw" && !visibleSlots.some((entry) => entry.item.index === thrownCard.itemIndex)
      ? items.find((entry) => entry.index === thrownCard.itemIndex) ?? null
      : null

  const syncFanStep = () => {
    const containerWidth = containerRef.current?.clientWidth ?? 0
    const measuredCardWidth = cardMeasureRef.current?.offsetWidth ?? 0
    const cardWidth = measuredCardWidth > 0
      ? measuredCardWidth
      : Math.round(DEFAULT_DESKTOP_HEIGHT_PX * aspectRatio)
    setFanStepPx(computeStackFanStepPx(containerWidth, cardWidth, visibleSlots.length))
  }

  const detachDragBlurGuard = () => {
    dragBlurCleanupRef.current?.()
    dragBlurCleanupRef.current = null
  }

  const cancelDrag = () => {
    detachDragBlurGuard()
    dragGestureRef.current = null
    setDragging(false)
    setDragX(0)
  }

  const attachDragBlurGuard = () => {
    detachDragBlurGuard()
    if (typeof window === "undefined" || typeof document === "undefined") return
    const onBlur = () => cancelDrag()
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") cancelDrag()
    }
    window.addEventListener("blur", onBlur)
    document.addEventListener("visibilitychange", onVisibilityChange)
    dragBlurCleanupRef.current = () => {
      window.removeEventListener("blur", onBlur)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }

  const beginDrag = (clientX: number, clientY: number, pointerId: number | null) => {
    cancelCollapseTimer()
    clearThrow()
    suppressNextClickRef.current = false
    setHovered(false)
    setHoveredSlot(null)
    dragGestureRef.current = {
      pointerId,
      startX: clientX,
      startY: clientY,
      lastX: clientX,
      lastY: clientY,
      lockedHorizontal: false,
    }
    attachDragBlurGuard()
  }

  const updateDrag = (clientX: number, clientY: number): boolean => {
    const gesture = dragGestureRef.current
    if (!gesture) return false
    gesture.lastX = clientX
    gesture.lastY = clientY
    const dx = clientX - gesture.startX
    const dy = clientY - gesture.startY
    if (!gesture.lockedHorizontal) {
      if (Math.abs(dx) >= TOUCH_SWIPE_INTENT_PX && Math.abs(dx) > Math.abs(dy) * TOUCH_SWIPE_AXIS_RATIO) {
        gesture.lockedHorizontal = true
      } else {
        return false
      }
    }
    setDragging(true)
    setDragX(clampStackDragX(dx))
    return true
  }

  const finishDrag = (endX: number, endY: number): boolean => {
    detachDragBlurGuard()
    const gesture = dragGestureRef.current
    dragGestureRef.current = null
    setDragging(false)
    setDragX(0)
    if (!gesture || selectMode) return false

    const dx = endX - gesture.startX
    const dy = endY - gesture.startY
    const movedHorizontally = gesture.lockedHorizontal || Math.abs(dx) > Math.abs(dy) * TOUCH_SWIPE_AXIS_RATIO
    if (Math.abs(dx) >= TOUCH_SWIPE_THRESHOLD_PX && movedHorizontally) {
      const topItem = visibleSlots[0]?.item
      const direction: -1 | 1 = dx < 0 ? -1 : 1
      const delta = dx < 0 ? 1 : -1
      setActiveIndex((prev) => normalizeStackActiveIndex(prev + delta, items.length))
      setHasCycled(true)
      if (topItem) {
        triggerThrow(topItem.index, direction, delta < 0 || items.length <= IMAGE_STACK_MAX_VISIBLE_CARDS)
      }
      suppressNextClickRef.current = true
      return true
    }
    if (gesture.lockedHorizontal) {
      suppressNextClickRef.current = true
    }
    return false
  }

  const handlePointerEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!selectMode && onPreviewImage) preloadMediaOverlays()
    if (selectMode || touchOnlyMode || event.pointerType === "touch") return
    if (isScrollHoverSuppressed()) return
    cancelCollapseTimer()
    syncFanStep()
    setHovered(true)
  }

  const handlePointerLeave = (event: React.PointerEvent<HTMLDivElement>) => {
    if (touchOnlyMode || event.pointerType === "touch") return
    scheduleCollapseTimer(() => {
      setHovered(false)
      setHoveredSlot(null)
    })
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") {
      if (!selectMode) event.stopPropagation()
      return
    }
    if (touchOnlyMode && !selectMode && event.button === 0) {
      beginDrag(event.clientX, event.clientY, event.pointerId)
      return
    }
    suppressNextClickRef.current = false
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return
    if (!touchOnlyMode) {
      if (selectMode || isScrollHoverSuppressed()) return
      cancelCollapseTimer()
      if (!hovered) {
        syncFanStep()
        setHovered(true)
        const card = event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-stack-card-slot]")
          : null
        const slot = card ? Number(card.dataset.stackCardSlot) : Number.NaN
        if (Number.isInteger(slot)) setHoveredSlot(slot)
      }
      return
    }
    const gesture = dragGestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    const wasLocked = gesture.lockedHorizontal
    if (updateDrag(event.clientX, event.clientY)) {
      if (!wasLocked) {
        try {
          event.currentTarget.setPointerCapture?.(event.pointerId)
        } catch {
          // Synthetic pointer events in tests may not support capture.
        }
      }
      event.stopPropagation()
    }
  }

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!touchOnlyMode || event.pointerType === "touch") return
    const gesture = dragGestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore release failures on synthetic events.
    }
    if (finishDrag(event.clientX, event.clientY)) {
      event.stopPropagation()
    }
  }

  const handlePointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!touchOnlyMode || event.pointerType === "touch") return
    const gesture = dragGestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore release failures on synthetic events.
    }
    cancelDrag()
  }

  const handleLostPointerCapture = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    const gesture = dragGestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return
    cancelDrag()
  }

  const handleFocus = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!selectMode && onPreviewImage) preloadMediaOverlays()
    if (selectMode || touchOnlyMode) return
    if (!isFocusVisibleTarget(event.target)) {
      setFocused(false)
      setFocusedSlot(null)
      return
    }
    cancelCollapseTimer()
    syncFanStep()
    setFocused(true)
  }

  const handleBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setFocused(false)
      setFocusedSlot(null)
    }
  }

  const handleTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    if (!selectMode && onPreviewImage) preloadMediaOverlays()
    suppressNextClickRef.current = false
    if (selectMode || event.touches.length !== 1) {
      cancelDrag()
      return
    }
    const touch = event.touches[0]
    if (!touch) return
    event.stopPropagation()
    beginDrag(touch.clientX, touch.clientY, null)
  }

  const handleTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
    if (event.touches.length !== 1) return
    const touch = event.touches[0]
    if (!touch) return
    if (updateDrag(touch.clientX, touch.clientY)) {
      event.stopPropagation()
    }
  }

  const handleTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
    const gesture = dragGestureRef.current
    if (!gesture) return
    const touch = event.changedTouches[0]
    const endX = touch ? touch.clientX : gesture.lastX
    const endY = touch ? touch.clientY : gesture.lastY
    if (finishDrag(endX, endY)) {
      event.stopPropagation()
    }
  }

  const handleTouchCancel = () => {
    cancelDrag()
  }

  const createOpenHandler = (item: VisibleImageEntry) => {
    if (!onPreviewImage) return undefined
    return () => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false
        return
      }
      const key = `${message.id}:${item.index}`
      const sourceEl = containerRef.current?.querySelector<HTMLElement>(
        `[data-lightbox-source="${CSS.escape(key)}"]`,
      )
      const originRect = captureFlightRect(sourceEl?.querySelector("img") ?? sourceEl) ?? undefined
      onPreviewImage(
        withImageGallery(
          {
            key,
            ...(item.attachment.id ? { attachmentId: item.attachment.id } : {}),
            originalUrl: item.attachment.url,
            thumbnailUrl: item.attachment.thumbnailUrl,
            name: item.attachment.name,
            width: item.attachment.width,
            height: item.attachment.height,
            originRect,
          },
          [message],
        ),
      )
    }
  }

  return (
    <div
      ref={(node) => {
        containerRef.current = node
        if (!node) detachDragBlurGuard()
      }}
      className={cn("w-full pt-1.5 [--image-stack-height:140px] sm:[--image-stack-height:160px]", className)}
      style={{ paddingBottom: bottomOverhang.css }}
    >
      <div
        role="group"
        aria-label={community_messages_image_attached_count_aria({ count: items.length })}
        data-base-ui-swipe-ignore={selectMode ? undefined : ""}
        data-testid={tid.messageImageStack(message.id, firstItem.index)}
        data-stack-state={expanded ? "expanded" : "stacked"}
        data-stack-active-index={normalizedActiveIndex}
        data-stack-fan-step={fanStepPx}
        data-stack-highlighted-slot={highlightedSlot !== null ? highlightedSlot : undefined}
        data-stack-dragging={dragging ? "true" : undefined}
        data-stack-drag-x={dragging ? dragX : undefined}
        data-stack-throwing={thrownCard !== null ? "true" : undefined}
        className={cn(
          "relative h-(--image-stack-height) max-w-full touch-pan-y select-none",
          touchOnlyMode && !selectMode && (dragging ? "cursor-grabbing" : "cursor-grab"),
        )}
        style={{ width: deckWidthCss }}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handleLostPointerCapture}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
      >
        {/* Fixed-size reference frame for synchronous card width measurement and rest count pill anchor. */}
        <div
          ref={cardMeasureRef}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 left-0 h-(--image-stack-height)"
          style={{ width: cardWidthCss }}
        />

        {visibleSlots.map(({ item, slot, overflowCount }) => {
          const isHighlighted = highlightedSlot === slot
          const isDimmed = highlightedSlot !== null && highlightedSlot !== slot
          const isThrowing = thrownCard?.itemIndex === item.index
          return (
            <StackCard
              key={`${cardKeyPrefix}:${item.index}`}
              messageId={message.id}
              item={item}
              slot={slot}
              visibleCount={visibleSlots.length}
              overflowCount={overflowCount}
              expanded={expanded}
              highlighted={isHighlighted}
              dimmed={isDimmed}
              draggingTop={dragging && slot === 0}
              dragX={dragX}
              throwDirection={isThrowing ? thrownCard.direction : null}
              throwPhase={isThrowing ? thrownCard.phase : null}
              fanStepPx={fanStepPx}
              cardWidthCss={cardWidthCss}
              selectMode={selectMode}
              onCardPointerEnter={(event) => {
                if (selectMode || touchOnlyMode || event.pointerType === "touch") return
                if (isScrollHoverSuppressed()) return
                setHoveredSlot(slot)
              }}
              onCardFocus={(event) => {
                if (selectMode || touchOnlyMode || !isFocusVisibleTarget(event.target)) return
                setFocusedSlot(slot)
              }}
              onOpen={createOpenHandler(item)}
              onReady={onImageLoad}
            />
          )
        })}

        {thrownExtraItem && thrownCard && (
          <StackCard
            key={`${cardKeyPrefix}:${thrownExtraItem.index}`}
            messageId={message.id}
            item={thrownExtraItem}
            slot={visibleSlots.length}
            visibleCount={visibleSlots.length}
            overflowCount={0}
            expanded={false}
            highlighted={false}
            dimmed={false}
            draggingTop={false}
            dragX={0}
            throwDirection={thrownCard.direction}
            throwPhase={thrownCard.phase}
            fanStepPx={fanStepPx}
            cardWidthCss={cardWidthCss}
            selectMode={true}
          />
        )}

        <div
          className="pointer-events-none absolute top-0 left-0 z-10 h-(--image-stack-height)"
          style={{ width: cardWidthCss }}
        >
          <span
            data-stack-count-pill
            aria-label={countPillAriaLabel}
            className={cn(
              "absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-xs font-medium text-white tabular-nums shadow-sm transition-opacity duration-150 motion-reduce:transition-none",
              expanded ? "opacity-0" : "opacity-100",
            )}
          >
            <Images aria-hidden className="size-3" />
            <span>{countPillText}</span>
          </span>
        </div>
      </div>
    </div>
  )
}
