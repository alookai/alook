import type { Attachment, RenderMsg } from "@/lib/community/models/message"

export function stableMessageAttachmentKey(
  message: Pick<RenderMsg, "id" | "authorId" | "clientNonce">,
): string {
  const nonce = message.clientNonce
  if (nonce && !nonce.startsWith("srv:")) {
    return message.authorId ? `client:${message.authorId}:${nonce}` : `client:${nonce}`
  }
  return message.id
}

type ImageAttachment = Extract<Attachment, { kind: "image" }>

interface VisibleAttachmentEntry {
  attachment: Attachment
  index: number
}

export interface VisibleImageEntry {
  attachment: ImageAttachment
  index: number
}

type AttachmentRenderGroup =
  | { kind: "single"; item: VisibleAttachmentEntry }
  | { kind: "image-stack"; items: VisibleImageEntry[] }

interface StackCardSlot {
  item: VisibleImageEntry
  slot: number
  overflowCount: number
}

const IMAGE_STACK_MIN_COUNT = 3
export const IMAGE_STACK_MAX_VISIBLE_CARDS = 4
const IMAGE_STACK_MIN_ASPECT_RATIO = 3 / 4
const IMAGE_STACK_MAX_ASPECT_RATIO = 4 / 3
const IMAGE_STACK_DEFAULT_ASPECT_RATIO = 4 / 3
const IMAGE_STACK_FAN_GAP_PX = 8

export const IMAGE_STACK_REST_TRANSFORMS: readonly { xPx: number; yPx: number; rotateDeg: number }[] = [
  { xPx: 0, yPx: 0, rotateDeg: 0 },
  { xPx: 8, yPx: 1, rotateDeg: 2.5 },
  { xPx: 15, yPx: 3, rotateDeg: 5 },
  { xPx: 22, yPx: 5, rotateDeg: 7.5 },
]

const IMAGE_STACK_MAX_DRAG_PX = 220
const IMAGE_STACK_MAX_DRAG_ROTATE_DEG = 14
const IMAGE_STACK_HIGHLIGHT_LIFT_PX = 10
const IMAGE_STACK_HIGHLIGHT_SCALE = 1.04
const IMAGE_STACK_BOTTOM_SHADOW_CLEARANCE_PX = 4

export function computeStackBottomOverhang({
  visibleCount,
  aspectRatio,
  shadowClearancePx = IMAGE_STACK_BOTTOM_SHADOW_CLEARANCE_PX,
}: {
  visibleCount: number
  aspectRatio: number
  shadowClearancePx?: number
}): { heightFactor: number; basePx: number; css: string } {
  const count = Math.min(Math.max(0, Math.floor(visibleCount)), IMAGE_STACK_REST_TRANSFORMS.length)
  const clearancePx = Math.max(0, shadowClearancePx)
  if (count === 0 || !Number.isFinite(aspectRatio) || aspectRatio <= 0) {
    return { heightFactor: 0, basePx: clearancePx, css: `${clearancePx}px` }
  }
  let maxSin = 0
  let maxYPx = 0
  for (let slot = 0; slot < count; slot++) {
    const transform = IMAGE_STACK_REST_TRANSFORMS[slot]
    if (!transform) continue
    const sinTheta = Math.sin((Math.max(0, transform.rotateDeg) * Math.PI) / 180)
    if (sinTheta > maxSin) maxSin = sinTheta
    if (transform.yPx > maxYPx) maxYPx = transform.yPx
  }
  const heightFactor = Math.ceil(aspectRatio * maxSin * 10000) / 10000
  const basePx = maxYPx + clearancePx
  const css = heightFactor > 0
    ? `calc(var(--image-stack-height) * ${heightFactor} + ${basePx}px)`
    : `${basePx}px`
  return { heightFactor, basePx, css }
}

export function computeFanCardTransform({
  slot,
  visibleCount,
  fanStepPx,
  highlighted,
}: {
  slot: number
  visibleCount: number
  fanStepPx: number
  highlighted: boolean
}): string {
  const xPx = slot * fanStepPx
  const center = (visibleCount - 1) / 2
  const offsetFromCenter = slot - center
  const arcYPx = Math.round(offsetFromCenter * offsetFromCenter * 2.5)
  const rawRotate = offsetFromCenter * 2.5
  const arcRotateDeg = Math.sign(rawRotate) * Math.round(Math.abs(rawRotate) * 10) / 10

  if (highlighted) {
    return `translate3d(${xPx}px, ${arcYPx - IMAGE_STACK_HIGHLIGHT_LIFT_PX}px, 0) rotate(0deg) scale(${IMAGE_STACK_HIGHLIGHT_SCALE})`
  }
  return `translate3d(${xPx}px, ${arcYPx}px, 0) rotate(${arcRotateDeg}deg)`
}

export function clampStackDragX(rawDx: number): number {
  if (!Number.isFinite(rawDx)) return 0
  return Math.max(-IMAGE_STACK_MAX_DRAG_PX, Math.min(IMAGE_STACK_MAX_DRAG_PX, Math.round(rawDx)))
}

export function computeDragCardTransform(dragX: number): string {
  const clampedX = clampStackDragX(dragX)
  const yPx = Math.min(12, Math.round(Math.abs(clampedX) * 0.06))
  const rotateDeg = Math.max(
    -IMAGE_STACK_MAX_DRAG_ROTATE_DEG,
    Math.min(IMAGE_STACK_MAX_DRAG_ROTATE_DEG, Math.round(clampedX * 0.08 * 10) / 10),
  )
  return `translate3d(${clampedX}px, ${yPx}px, 0) rotate(${rotateDeg}deg)`
}

export function groupVisibleAttachments(
  visibleAttachments: readonly VisibleAttachmentEntry[],
): AttachmentRenderGroup[] {
  const groups: AttachmentRenderGroup[] = []
  let imageRun: VisibleImageEntry[] = []

  const flushImageRun = () => {
    if (imageRun.length >= IMAGE_STACK_MIN_COUNT) {
      groups.push({ kind: "image-stack", items: imageRun })
    } else {
      for (const item of imageRun) {
        groups.push({ kind: "single", item })
      }
    }
    imageRun = []
  }

  for (const entry of visibleAttachments) {
    if (entry.attachment.kind === "image" && entry.attachment.displayMode !== "sticker") {
      imageRun.push({ attachment: entry.attachment, index: entry.index })
    } else {
      flushImageRun()
      groups.push({ kind: "single", item: entry })
    }
  }
  flushImageRun()

  return groups
}

export function clampStackAspectRatio(
  width: number | undefined,
  height: number | undefined,
): number {
  if (!width || !height || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return IMAGE_STACK_DEFAULT_ASPECT_RATIO
  }
  const raw = width / height
  return Math.min(IMAGE_STACK_MAX_ASPECT_RATIO, Math.max(IMAGE_STACK_MIN_ASPECT_RATIO, raw))
}

export function computeStackFanStepPx(
  containerWidth: number,
  cardWidth: number,
  visibleCount: number,
): number {
  if (visibleCount <= 1 || !Number.isFinite(cardWidth) || cardWidth <= 0) return 0
  const desiredStep = Math.round(cardWidth + IMAGE_STACK_FAN_GAP_PX)
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return desiredStep
  const availableSpan = Math.max(0, containerWidth - cardWidth)
  const clampedStep = Math.floor(availableSpan / (visibleCount - 1))
  return Math.max(0, Math.min(desiredStep, clampedStep))
}

export function normalizeStackActiveIndex(activeIndex: number, totalCount: number): number {
  if (totalCount <= 0) return 0
  return ((activeIndex % totalCount) + totalCount) % totalCount
}

export function getVisibleStackSlots(
  items: readonly VisibleImageEntry[],
  activeIndex: number,
  maxCards = IMAGE_STACK_MAX_VISIBLE_CARDS,
): StackCardSlot[] {
  const totalCount = items.length
  if (totalCount === 0 || maxCards <= 0) return []
  const normalized = normalizeStackActiveIndex(activeIndex, totalCount)
  const visibleCount = Math.min(totalCount, maxCards)
  const overflowCount = Math.max(0, totalCount - maxCards)
  const slots: StackCardSlot[] = []

  for (let slot = 0; slot < visibleCount; slot++) {
    const item = items[(normalized + slot) % totalCount]
    if (!item) continue
    slots.push({
      item,
      slot,
      overflowCount: slot === visibleCount - 1 ? overflowCount : 0,
    })
  }

  return slots
}
