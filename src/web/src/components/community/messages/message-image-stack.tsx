"use client"

import { Images } from "lucide-react"
import { useRef, useState } from "react"
import type React from "react"
import { toast } from "sonner"
import { ImageOff } from "@/components/icons/lucide"
import { RemoteContentImage } from "@/components/remote-image/remote-image"
import type { ImagePreview, RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { useFileDownload } from "@/lib/file-download"
import { cn } from "@/lib/utils"
import { AttachmentContextMenu } from "./attachment-context-menu"
import { withImageGallery } from "./image-preview-gallery"
import {
  IMAGE_STACK_MAX_VISIBLE_CARDS,
  IMAGE_STACK_REST_TRANSFORMS,
  clampStackAspectRatio,
  computeStackFanStepPx,
  getVisibleStackSlots,
  normalizeStackActiveIndex,
  type VisibleImageEntry,
} from "./message-image-stack-layout"

const DEFAULT_DESKTOP_HEIGHT_PX = 160
const TOUCH_SWIPE_THRESHOLD_PX = 36
const TOUCH_SWIPE_INTENT_PX = 12
const TOUCH_SWIPE_AXIS_RATIO = 1.2

interface TouchSwipeGesture {
  startX: number
  startY: number
  lastX: number
  lastY: number
}

function StackCard({
  messageId,
  item,
  slot,
  visibleCount,
  overflowCount,
  expanded,
  fanStepPx,
  cardWidthCss,
  selectMode,
  onOpen,
  onReady,
}: {
  messageId: string
  item: VisibleImageEntry
  slot: number
  visibleCount: number
  overflowCount: number
  expanded: boolean
  fanStepPx: number
  cardWidthCss: string
  selectMode?: boolean
  onOpen?: () => void
  onReady?: () => void
}) {
  const download = useFileDownload(item.attachment)
  const rest = IMAGE_STACK_REST_TRANSFORMS[slot] ?? IMAGE_STACK_REST_TRANSFORMS[IMAGE_STACK_REST_TRANSFORMS.length - 1]
  const transform = expanded
    ? `translate3d(${slot * fanStepPx}px, 0px, 0) rotate(0deg)`
    : `translate3d(${rest.xPx}px, ${rest.yPx}px, 0) rotate(${rest.rotateDeg}deg)`

  return (
    <div
      data-stack-card-slot={slot}
      data-stack-card-index={item.index}
      className="absolute top-0 left-0 h-(--image-stack-height) origin-bottom-left will-change-transform transition-transform duration-200 ease-out motion-reduce:transition-none"
      style={{
        width: cardWidthCss,
        transform,
        zIndex: visibleCount - slot,
      }}
    >
      <RemoteContentImage
        data-testid={tid.messageImage(messageId, item.index)}
        src={item.attachment.thumbnailUrl ?? item.attachment.url}
        alt={item.attachment.name}
        width={item.attachment.width}
        height={item.attachment.height}
        onActivate={selectMode ? undefined : onOpen}
        frameClassName="block size-full rounded-lg border border-border bg-card shadow-sm transition-colors hover:border-primary/40"
        imageClassName="block rounded-lg object-cover"
        errorLabel={<ImageOff role="img" aria-label="Image unavailable" className="size-7" />}
        onReady={onReady}
        renderFrame={(frame) => (
          <AttachmentContextMenu
            attachmentName={item.attachment.name}
            trigger={frame}
            onOpen={onOpen}
            onDownload={() => {
              void download.start((receipt) => {
                if (receipt.status === "error") toast.error("Couldn’t save this attachment")
              })
            }}
            downloading={download.state.status === "downloading"}
            disabled={selectMode}
          />
        )}
      />
      {overflowCount > 0 && (
        <span
          data-stack-overflow-badge
          aria-label={`${overflowCount} more images`}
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
  onPreviewImage,
  onImageLoad,
}: {
  message: RenderMsg
  items: readonly VisibleImageEntry[]
  selectMode?: boolean
  onPreviewImage?: (image: ImagePreview) => void
  onImageLoad?: () => void
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const cardMeasureRef = useRef<HTMLDivElement | null>(null)
  const touchGestureRef = useRef<TouchSwipeGesture | null>(null)
  const suppressNextClickRef = useRef(false)

  const firstItem = items[0]
  const aspectRatio = clampStackAspectRatio(firstItem?.attachment.width, firstItem?.attachment.height)
  const visibleCount = Math.min(items.length, IMAGE_STACK_MAX_VISIBLE_CARDS)

  const [activeIndex, setActiveIndex] = useState(0)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [fanStepPx, setFanStepPx] = useState(() =>
    computeStackFanStepPx(0, Math.round(DEFAULT_DESKTOP_HEIGHT_PX * aspectRatio), visibleCount),
  )

  if (!firstItem) return null

  const normalizedActiveIndex = normalizeStackActiveIndex(activeIndex, items.length)
  const visibleSlots = getVisibleStackSlots(items, normalizedActiveIndex, IMAGE_STACK_MAX_VISIBLE_CARDS)
  const expanded = !selectMode && (hovered || focused)
  const cardWidthRawCss = `calc(var(--image-stack-height) * ${aspectRatio})`
  const cardWidthCss = `min(100%, ${cardWidthRawCss})`
  const restMaxOffsetPx =
    IMAGE_STACK_REST_TRANSFORMS[Math.max(0, visibleSlots.length - 1)]?.xPx ?? 0
  const deckSpanPx = expanded ? Math.max(0, (visibleSlots.length - 1) * fanStepPx) : restMaxOffsetPx
  const deckWidthCss = deckSpanPx > 0 ? `min(100%, calc(${cardWidthRawCss} + ${deckSpanPx}px))` : cardWidthCss

  const syncFanStep = () => {
    const containerWidth = containerRef.current?.clientWidth ?? 0
    const measuredCardWidth = cardMeasureRef.current?.offsetWidth ?? 0
    const cardWidth = measuredCardWidth > 0
      ? measuredCardWidth
      : Math.round(DEFAULT_DESKTOP_HEIGHT_PX * aspectRatio)
    setFanStepPx(computeStackFanStepPx(containerWidth, cardWidth, visibleSlots.length))
  }

  const handlePointerEnter = (event: React.PointerEvent<HTMLDivElement>) => {
    if (selectMode || event.pointerType === "touch") return
    syncFanStep()
    setHovered(true)
  }

  const handlePointerLeave = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return
    setHovered(false)
  }

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") {
      if (!selectMode) event.stopPropagation()
      return
    }
    suppressNextClickRef.current = false
  }

  const handleFocus = () => {
    if (selectMode) return
    syncFanStep()
    setFocused(true)
  }

  const handleBlur = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setFocused(false)
    }
  }

  const handleTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
    suppressNextClickRef.current = false
    if (selectMode || event.touches.length !== 1) {
      touchGestureRef.current = null
      return
    }
    const touch = event.touches[0]
    if (!touch) return
    setHovered(false)
    touchGestureRef.current = {
      startX: touch.clientX,
      startY: touch.clientY,
      lastX: touch.clientX,
      lastY: touch.clientY,
    }
  }

  const handleTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
    const gesture = touchGestureRef.current
    if (!gesture || event.touches.length !== 1) return
    const touch = event.touches[0]
    if (!touch) return
    gesture.lastX = touch.clientX
    gesture.lastY = touch.clientY
    const dx = touch.clientX - gesture.startX
    const dy = touch.clientY - gesture.startY
    if (Math.abs(dx) >= TOUCH_SWIPE_INTENT_PX && Math.abs(dx) > Math.abs(dy) * TOUCH_SWIPE_AXIS_RATIO) {
      event.stopPropagation()
    }
  }

  const handleTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
    const gesture = touchGestureRef.current
    touchGestureRef.current = null
    if (!gesture || selectMode) return
    const touch = event.changedTouches[0]
    const endX = touch ? touch.clientX : gesture.lastX
    const endY = touch ? touch.clientY : gesture.lastY
    const dx = endX - gesture.startX
    const dy = endY - gesture.startY
    if (Math.abs(dx) >= TOUCH_SWIPE_THRESHOLD_PX && Math.abs(dx) > Math.abs(dy) * TOUCH_SWIPE_AXIS_RATIO) {
      const delta = dx < 0 ? 1 : -1
      setActiveIndex((prev) => normalizeStackActiveIndex(prev + delta, items.length))
      suppressNextClickRef.current = true
      event.stopPropagation()
    }
  }

  const handleTouchCancel = () => {
    touchGestureRef.current = null
  }

  const createOpenHandler = (item: VisibleImageEntry) => {
    if (!onPreviewImage) return undefined
    return () => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false
        return
      }
      onPreviewImage(
        withImageGallery(
          {
            key: `${message.id}:${item.index}`,
            originalUrl: item.attachment.url,
            thumbnailUrl: item.attachment.thumbnailUrl,
            name: item.attachment.name,
            width: item.attachment.width,
            height: item.attachment.height,
          },
          [message],
        ),
      )
    }
  }

  return (
    <div
      ref={containerRef}
      className="w-full py-1.5 [--image-stack-height:140px] sm:[--image-stack-height:160px]"
    >
      <div
        role="group"
        aria-label={`${items.length} attached images`}
        data-testid={tid.messageImageStack(message.id, firstItem.index)}
        data-stack-state={expanded ? "expanded" : "stacked"}
        data-stack-active-index={normalizedActiveIndex}
        data-stack-fan-step={fanStepPx}
        className="relative h-(--image-stack-height) max-w-full touch-pan-y select-none"
        style={{ width: deckWidthCss }}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerDown={handlePointerDown}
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

        {visibleSlots.map(({ item, slot, overflowCount }) => (
          <StackCard
            key={`${message.id}:${item.index}`}
            messageId={message.id}
            item={item}
            slot={slot}
            visibleCount={visibleSlots.length}
            overflowCount={overflowCount}
            expanded={expanded}
            fanStepPx={fanStepPx}
            cardWidthCss={cardWidthCss}
            selectMode={selectMode}
            onOpen={createOpenHandler(item)}
            onReady={onImageLoad}
          />
        ))}

        <div
          className="pointer-events-none absolute top-0 left-0 z-10 h-(--image-stack-height)"
          style={{ width: cardWidthCss }}
        >
          <span
            data-stack-count-pill
            aria-label={`${items.length} images`}
            className={cn(
              "absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-full bg-black/70 px-2 py-0.5 text-xs font-medium text-white tabular-nums shadow-sm transition-opacity duration-150 motion-reduce:transition-none",
              expanded ? "opacity-0" : "opacity-100",
            )}
          >
            <Images aria-hidden className="size-3" />
            <span>{items.length}</span>
          </span>
        </div>
      </div>
    </div>
  )
}
