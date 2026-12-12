import type { WorkProjectSummary, WorkThreadSummary } from "@alook/shared"

export const WORK_SIDEBAR_DND_ITEM_TYPE = "community/work-sidebar"
export const WORK_SCRATCH_GROUP_KEY = "scratch"
const WORK_SIDEBAR_DND_MIDPOINT_DEADBAND_PX = 6

export type WorkSidebarRowVariant = "canonical" | "working" | "pinned"

export type WorkSidebarDragItem =
  | {
      kind: "project"
      projectId: string
      title: string
    }
  | {
      kind: "thread"
      channelId: string
      title: string
      projectId: string | null
      sourceVariant: WorkSidebarRowVariant
      pinned: boolean
      archived: boolean
    }

export type WorkSidebarDropTarget =
  | {
      kind: "project-row"
      projectId: string
      placement: "before" | "after"
    }
  | {
      kind: "thread-row"
      channelId: string
      projectId: string | null
      placement: "before" | "after"
    }
  | { kind: "pinned-zone" }
  | { kind: "archived-zone" }
  | { kind: "project-zone"; projectId: string }
  | { kind: "scratch-zone" }

export type WorkSidebarDropContext = {
  orderedProjectIds: readonly string[]
  threadIdsByGroup: Readonly<Record<string, readonly string[]>>
  visibleThreadIdsByGroup?: Readonly<Record<string, readonly string[]>>
  filtering?: boolean
}

export type WorkSidebarDropAction =
  | { type: "reorder-projects"; projectOrder: string[] }
  | { type: "reorder-threads"; groupKey: string; threadOrder: string[] }
  | { type: "pin-thread"; channelId: string }
  | { type: "unpin-thread"; channelId: string }
  | { type: "archive-thread"; channelId: string }

export function workProjectGroupKey(projectId: string): string {
  return `project:${projectId}`
}

function workThreadGroupKey(projectId: string | null): string {
  return projectId ? workProjectGroupKey(projectId) : WORK_SCRATCH_GROUP_KEY
}

function compareProjectsStable(a: WorkProjectSummary, b: WorkProjectSummary): number {
  return (
    b.createdAt.localeCompare(a.createdAt)
    || a.name.localeCompare(b.name)
    || a.id.localeCompare(b.id)
  )
}

export function sortProjectsWithCustomOrder(
  projects: readonly WorkProjectSummary[],
  customOrder: readonly string[],
): WorkProjectSummary[] {
  if (customOrder.length === 0) {
    return [...projects].sort(compareProjectsStable)
  }
  const rank = new Map<string, number>()
  for (let i = 0; i < customOrder.length; i += 1) {
    const id = customOrder[i]!
    if (!rank.has(id)) rank.set(id, i)
  }
  const unseen: WorkProjectSummary[] = []
  const ordered: WorkProjectSummary[] = []
  for (const project of projects) {
    if (rank.has(project.id)) ordered.push(project)
    else unseen.push(project)
  }
  unseen.sort(compareProjectsStable)
  ordered.sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0))
  return [...unseen, ...ordered]
}

export function sortThreadsWithCustomOrder(
  threads: readonly WorkThreadSummary[],
  customOrder: readonly string[] | undefined,
): WorkThreadSummary[] {
  if (!customOrder || customOrder.length === 0) {
    return [...threads]
  }
  const rank = new Map<string, number>()
  for (let i = 0; i < customOrder.length; i += 1) {
    const id = customOrder[i]!
    if (!rank.has(id)) rank.set(id, i)
  }
  const unseen: WorkThreadSummary[] = []
  const ordered: WorkThreadSummary[] = []
  for (const thread of threads) {
    if (rank.has(thread.channelId)) ordered.push(thread)
    else unseen.push(thread)
  }
  ordered.sort((a, b) => (rank.get(a.channelId) ?? 0) - (rank.get(b.channelId) ?? 0))
  return [...unseen, ...ordered]
}

function buildVisualThreadOrderIds(
  allIds: readonly string[],
  visibleIds: readonly string[] | undefined,
): string[] {
  if (!visibleIds || visibleIds.length === 0) return [...allIds]
  const allSet = new Set(allIds)
  const seen = new Set<string>()
  const orderedVisible: string[] = []
  for (const id of visibleIds) {
    if (allSet.has(id) && !seen.has(id)) {
      seen.add(id)
      orderedVisible.push(id)
    }
  }
  const hiddenIds: string[] = []
  for (const id of allIds) {
    if (!seen.has(id)) hiddenIds.push(id)
  }
  return [...orderedVisible, ...hiddenIds]
}

export function reorderListByPlacement(
  ids: readonly string[],
  activeId: string,
  overId: string,
  placement: "before" | "after",
): string[] | null {
  if (activeId === overId) return null
  if (!ids.includes(activeId) || !ids.includes(overId)) return null
  const without = ids.filter((id) => id !== activeId)
  const overIndex = without.indexOf(overId)
  if (overIndex === -1) return null
  const insertAt = placement === "after" ? overIndex + 1 : overIndex
  const next = [...without.slice(0, insertAt), activeId, ...without.slice(insertAt)]
  if (next.length === ids.length && next.every((id, index) => id === ids[index])) {
    return null
  }
  return next
}

export function resolveWorkSidebarPlacement(
  y: number,
  rect: { top: number; height: number },
  previous?: "before" | "after" | null,
  deadbandPx = WORK_SIDEBAR_DND_MIDPOINT_DEADBAND_PX,
): "before" | "after" {
  if (rect.height <= 0) return previous ?? "before"
  const midpoint = rect.top + rect.height / 2
  const effectiveDeadband = Math.min(deadbandPx, rect.height * 0.25)
  if (previous && Math.abs(y - midpoint) < effectiveDeadband) return previous
  return y < midpoint ? "before" : "after"
}

export function resolveWorkSidebarDrop(
  item: WorkSidebarDragItem,
  target: WorkSidebarDropTarget,
  context: WorkSidebarDropContext,
): WorkSidebarDropAction | null {
  if (item.kind === "project") {
    if (context.filtering || target.kind !== "project-row") return null
    const nextOrder = reorderListByPlacement(
      context.orderedProjectIds,
      item.projectId,
      target.projectId,
      target.placement,
    )
    return nextOrder ? { type: "reorder-projects", projectOrder: nextOrder } : null
  }

  if (item.archived) return null

  if (target.kind === "pinned-zone") {
    return item.pinned ? null : { type: "pin-thread", channelId: item.channelId }
  }

  if (target.kind === "archived-zone") {
    return { type: "archive-thread", channelId: item.channelId }
  }

  if (target.kind === "project-zone" || target.kind === "scratch-zone") {
    if (item.sourceVariant === "pinned" && item.pinned) {
      return { type: "unpin-thread", channelId: item.channelId }
    }
    return null
  }

  if (target.kind === "project-row") {
    if (item.sourceVariant === "pinned" && item.pinned) {
      return { type: "unpin-thread", channelId: item.channelId }
    }
    return null
  }

  if (target.kind === "thread-row") {
    if (item.sourceVariant === "pinned" && item.pinned) {
      return { type: "unpin-thread", channelId: item.channelId }
    }
    if (context.filtering || item.sourceVariant !== "canonical") return null
    if (item.projectId !== target.projectId) return null
    const groupKey = workThreadGroupKey(item.projectId)
    const rawGroupIds = context.threadIdsByGroup[groupKey] ?? []
    const groupIds = buildVisualThreadOrderIds(rawGroupIds, context.visibleThreadIdsByGroup?.[groupKey])
    const nextOrder = reorderListByPlacement(
      groupIds,
      item.channelId,
      target.channelId,
      target.placement,
    )
    return nextOrder ? { type: "reorder-threads", groupKey, threadOrder: nextOrder } : null
  }

  return null
}

export function canDropOnWorkSidebarTarget(
  item: WorkSidebarDragItem,
  target: WorkSidebarDropTarget,
  context: WorkSidebarDropContext,
): boolean {
  return resolveWorkSidebarDrop(item, target, context) !== null
}
