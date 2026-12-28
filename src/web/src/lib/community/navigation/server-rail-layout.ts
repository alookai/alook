import type { RailEntity, RailState } from "./server-rail-model"

export const RAIL_ICON_SIZE = 40
export const RAIL_ITEM_GAP = 8
export const RAIL_ITEM_PITCH = RAIL_ICON_SIZE + RAIL_ITEM_GAP
export const RAIL_VIEWPORT_PADDING_Y = 8
const RAIL_FOLDER_OPEN_PADDING_TOP = 4
const RAIL_FOLDER_DRAWER_TOP_GAP = 8
const RAIL_FOLDER_DRAWER_BOTTOM_PADDING = 8
export const RAIL_FOLDER_DRAWER_OFFSET =
  RAIL_FOLDER_OPEN_PADDING_TOP + RAIL_ICON_SIZE + RAIL_FOLDER_DRAWER_TOP_GAP
export const RAIL_END_DROP_ACTIVE_HEIGHT = 40
export const RAIL_MEGA_FOLDER_THRESHOLD = 16
export const RAIL_VIRTUALIZER_OVERSCAN = 5
export const RAIL_VIRTUALIZER_INITIAL_RECT = { width: 56, height: 720 } as const

export type RailLayoutOptions = {
  activeEndDropFolderId?: string | null
  draggingFolderId?: string | null
  keepOpenFolderIds?: ReadonlySet<string> | null
}

export type RailEntityLayout = {
  entryIndex: number
  top: number
  bottom: number
  childIndex?: number
}

export function isRailMegaFolder(childCount: number): boolean {
  return childCount > RAIL_MEGA_FOLDER_THRESHOLD
}

function isRailFolderVisuallyOpen(
  folderId: string,
  state: RailState,
  options?: RailLayoutOptions,
): boolean {
  if (options?.draggingFolderId === folderId) return false
  if (state.expanded.includes(folderId)) return true
  return options?.keepOpenFolderIds?.has(folderId) ?? false
}

export function estimateRailEntryHeight(
  entry: RailEntity,
  state: RailState,
  options?: RailLayoutOptions,
): number {
  if (entry.kind === "server") return RAIL_ICON_SIZE
  const childCount = state.folders[entry.id]?.length ?? 0
  if (childCount === 0 || !isRailFolderVisuallyOpen(entry.id, state, options)) {
    return RAIL_ICON_SIZE
  }
  const endDropExtra = options?.activeEndDropFolderId === entry.id
    ? RAIL_END_DROP_ACTIVE_HEIGHT
    : 0
  return (
    RAIL_FOLDER_OPEN_PADDING_TOP
    + RAIL_ICON_SIZE
    + RAIL_FOLDER_DRAWER_TOP_GAP
    + childCount * RAIL_ICON_SIZE
    + Math.max(0, childCount - 1) * RAIL_ITEM_GAP
    + RAIL_FOLDER_DRAWER_BOTTOM_PADDING
    + endDropExtra
  )
}

export function resolveRailEntityEntryIndex(
  entries: readonly RailEntity[],
  state: RailState,
  entity: RailEntity,
): number {
  if (entity.kind === "folder") {
    return entries.findIndex((entry) => entry.kind === "folder" && entry.id === entity.id)
  }
  const directIndex = entries.findIndex((entry) => entry.kind === "server" && entry.id === entity.id)
  if (directIndex >= 0) return directIndex
  const parentFolderId = state.folderIds.find((folderId) => state.folders[folderId]?.includes(entity.id))
  if (!parentFolderId) return -1
  return entries.findIndex((entry) => entry.kind === "folder" && entry.id === parentFolderId)
}

export function resolveRailEntityLayout(
  entries: readonly RailEntity[],
  state: RailState,
  entity: RailEntity,
  options?: RailLayoutOptions,
): RailEntityLayout | null {
  let cursor = 0
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!
    const height = estimateRailEntryHeight(entry, state, options)
    if (entry.kind === entity.kind && entry.id === entity.id) {
      return {
        entryIndex: index,
        top: cursor,
        bottom: cursor + RAIL_ICON_SIZE,
      }
    }
    if (entry.kind === "folder" && entity.kind === "server") {
      const childIndex = state.folders[entry.id]?.indexOf(entity.id) ?? -1
      if (childIndex >= 0) {
        if (!isRailFolderVisuallyOpen(entry.id, state, options)) {
          return {
            entryIndex: index,
            top: cursor,
            bottom: cursor + RAIL_ICON_SIZE,
          }
        }
        const childTop = cursor + RAIL_FOLDER_DRAWER_OFFSET + childIndex * RAIL_ITEM_PITCH
        return {
          entryIndex: index,
          top: childTop,
          bottom: childTop + RAIL_ICON_SIZE,
          childIndex,
        }
      }
    }
    cursor += height + RAIL_ITEM_GAP
  }
  return null
}

export function computeRailAutoScrollTop({
  itemTop,
  itemBottom,
  scrollTop,
  clientHeight,
  viewportPaddingY = RAIL_VIEWPORT_PADDING_Y,
}: {
  itemTop: number
  itemBottom: number
  scrollTop: number
  clientHeight: number
  viewportPaddingY?: number
}): number | null {
  if (clientHeight <= 0) return null
  const contentTop = itemTop + viewportPaddingY
  const contentBottom = itemBottom + viewportPaddingY
  const visibleTop = scrollTop + viewportPaddingY
  const visibleBottom = scrollTop + clientHeight - viewportPaddingY

  if (contentTop >= visibleTop && contentBottom <= visibleBottom) {
    return null
  }

  const itemHeight = contentBottom - contentTop
  const farJump =
    contentBottom < scrollTop - clientHeight * 0.5
    || contentTop > scrollTop + clientHeight * 1.5

  if (farJump) {
    return Math.max(0, Math.round(contentTop - (clientHeight - itemHeight) / 2))
  }
  if (contentTop < visibleTop) {
    return Math.max(0, Math.round(contentTop - viewportPaddingY))
  }
  return Math.max(0, Math.round(contentBottom - clientHeight + viewportPaddingY))
}

export function buildPinnedRailIndices(
  baseRange: readonly number[],
  count: number,
  pinnedIndices: Iterable<number>,
): number[] {
  if (count <= 0) return []
  let needsMerge = false
  const extras: number[] = []
  for (const index of pinnedIndices) {
    if (!Number.isInteger(index) || index < 0 || index >= count) continue
    if (!baseRange.includes(index) && !extras.includes(index)) {
      extras.push(index)
      needsMerge = true
    }
  }
  if (!needsMerge) return [...baseRange]
  return [...baseRange, ...extras].sort((a, b) => a - b)
}

export function formatRailFocusEntity(entity: RailEntity): string {
  return `${entity.kind}:${entity.id}`
}

export function parseRailFocusEntity(raw: string | null | undefined): RailEntity | null {
  if (!raw) return null
  if (raw.startsWith("server:")) {
    const id = raw.slice("server:".length)
    return id ? { kind: "server", id } : null
  }
  if (raw.startsWith("folder:")) {
    const id = raw.slice("folder:".length)
    return id ? { kind: "folder", id } : null
  }
  return null
}

export function railLayoutMeasureKey(
  entries: readonly RailEntity[],
  state: RailState,
  options?: RailLayoutOptions,
): string {
  const parts: string[] = []
  for (const entry of entries) {
    if (entry.kind === "server") {
      parts.push(`s:${entry.id}`)
    } else {
      const childCount = state.folders[entry.id]?.length ?? 0
      const open = isRailFolderVisuallyOpen(entry.id, state, options) ? 1 : 0
      const endDrop = options?.activeEndDropFolderId === entry.id ? 1 : 0
      parts.push(`f:${entry.id}:${childCount}:${open}:${endDrop}`)
    }
  }
  return parts.join("|")
}
