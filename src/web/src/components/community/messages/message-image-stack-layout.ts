import type { Attachment } from "@/lib/community/models/message"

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
    if (entry.attachment.kind === "image") {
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
