import type { WorkProjectSummary, WorkThreadSummary } from "@alook/shared"

export const WORK_SIDEBAR_DND_ITEM_TYPE = "community/work-sidebar"
export const WORK_SCRATCH_GROUP_KEY = "scratch"
const DEFAULT_VISIBLE_THREADS = 5
const WORK_SIDEBAR_DND_MIDPOINT_DEADBAND_PX = 6

export function computeVisibleThreads(
  list: readonly WorkThreadSummary[],
  activeChannelId: string | null,
  expanded: boolean,
): { visible: WorkThreadSummary[]; hiddenCount: number } {
  if (expanded || list.length <= DEFAULT_VISIBLE_THREADS) {
    return { visible: [...list], hiddenCount: 0 }
  }
  const visible = list.slice(0, DEFAULT_VISIBLE_THREADS)
  if (activeChannelId && !visible.some((t) => t.channelId === activeChannelId)) {
    const activeThread = list.find((t) => t.channelId === activeChannelId)
    if (activeThread) visible[DEFAULT_VISIBLE_THREADS - 1] = activeThread
  }
  return { visible, hiddenCount: list.length - visible.length }
}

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

export type WorkSidebarDropFeedbackPlacement = "before" | "after" | "inside"

export function workSidebarDragItemKey(item: WorkSidebarDragItem): string {
  if (item.kind === "project") return `project:${item.projectId}`
  return `thread:${item.sourceVariant}:${item.channelId}`
}

export function workSidebarDragItemFlatKey(item: WorkSidebarDragItem | null): string | null {
  if (!item) return null
  if (item.kind === "project") return `proj:${item.projectId}`
  if (item.sourceVariant === "working") return `working:${item.channelId}`
  if (item.sourceVariant === "pinned") return `pinned:${item.channelId}`
  return `thread:${item.channelId}`
}

export function workSidebarZoneFeedbackKey(
  target: Exclude<WorkSidebarDropTarget, { kind: "project-row" } | { kind: "thread-row" }>,
): string {
  if (target.kind === "pinned-zone") return "zone:pinned"
  if (target.kind === "archived-zone") return "zone:archived"
  if (target.kind === "scratch-zone") return "zone:scratch"
  return `zone:project:${target.projectId}`
}

export function resolveWorkSidebarDropFeedback(
  target: WorkSidebarDropTarget,
  action: WorkSidebarDropAction,
): { targetKey: string; placement: WorkSidebarDropFeedbackPlacement } {
  if (action.type === "reorder-projects" && target.kind === "project-row") {
    return { targetKey: `project-row:${target.projectId}`, placement: target.placement }
  }
  if (action.type === "reorder-threads" && target.kind === "thread-row") {
    return { targetKey: `thread-row:${target.channelId}`, placement: target.placement }
  }
  if (action.type === "pin-thread") {
    return { targetKey: "zone:pinned", placement: "inside" }
  }
  if (action.type === "archive-thread") {
    return { targetKey: "zone:archived", placement: "inside" }
  }
  if (target.kind === "project-zone" || target.kind === "project-row") {
    return { targetKey: `zone:project:${target.projectId}`, placement: "inside" }
  }
  if (target.kind === "thread-row") {
    return {
      targetKey: target.projectId ? `zone:project:${target.projectId}` : "zone:scratch",
      placement: "inside",
    }
  }
  return { targetKey: "zone:scratch", placement: "inside" }
}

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

export type WorkSidebarFlatItem =
  | { kind: "working-header"; key: string; count: number; waitingCount: number }
  | { kind: "working-thread"; key: string; thread: WorkThreadSummary }
  | { kind: "pinned-header"; key: string; count: number; hasTopGap: boolean }
  | { kind: "pinned-drop-zone"; key: string; hasTopGap: boolean }
  | { kind: "pinned-thread"; key: string; thread: WorkThreadSummary; isUnread: boolean }
  | { kind: "projects-header"; key: string; hasTopGap: boolean }
  | { kind: "projects-empty"; key: string }
  | {
      kind: "project-header"
      key: string
      project: WorkProjectSummary
      collapsed: boolean
      threadCount: number
      waitingCount: number
      runningCount: number
      unreadCount: number
      failedCount: number
    }
  | {
      kind: "project-draft"
      key: string
      projectId: string
      isFirstInProject: boolean
      isLastInProject: boolean
    }
  | {
      kind: "project-thread"
      key: string
      projectId: string
      thread: WorkThreadSummary
      isUnread: boolean
      isFirstInProject: boolean
      isLastInProject: boolean
    }
  | {
      kind: "project-cap-toggle"
      key: string
      projectId: string
      mode: "more" | "less"
      hiddenCount: number
      isLastInProject: boolean
    }
  | { kind: "scratch-header"; key: string; hasTopGap: boolean }
  | { kind: "scratch-empty"; key: string }
  | { kind: "scratch-draft"; key: string }
  | { kind: "scratch-thread"; key: string; thread: WorkThreadSummary; isUnread: boolean }
  | { kind: "scratch-cap-toggle"; key: string; mode: "more" | "less"; hiddenCount: number }
  | { kind: "archived-header"; key: string; count: number; open: boolean; hasTopGap: boolean }
  | { kind: "archived-drop-zone"; key: string; hasTopGap: boolean }
  | { kind: "archived-thread"; key: string; thread: WorkThreadSummary }

const EMPTY_PROJECT_THREADS: readonly WorkThreadSummary[] = []

export function buildWorkSidebarFlatItems({
  workingThreads,
  workingWaitingCount,
  pinnedThreads,
  orderedProjects,
  threadsByProject,
  scratchThreadsCount,
  visibleScratch,
  archivedThreads,
  projectsCount,
  activeChannelId,
  activeDraftProjectId = null,
  activeDraftInScratch = false,
  unreadChannelIds,
  filtering,
  scratchExpanded,
  showArchivedOpen,
  expandedCaps,
  isProjectCollapsed,
  isDraggingActiveThread,
  isDraggingUnpinnedActiveThread,
}: {
  workingThreads: readonly WorkThreadSummary[]
  workingWaitingCount: number
  pinnedThreads: readonly WorkThreadSummary[]
  orderedProjects: readonly WorkProjectSummary[]
  threadsByProject: ReadonlyMap<string, WorkThreadSummary[]>
  scratchThreadsCount: number
  visibleScratch: { visible: WorkThreadSummary[]; hiddenCount: number }
  archivedThreads: readonly WorkThreadSummary[]
  projectsCount: number
  activeChannelId: string | null
  activeDraftProjectId?: string | null
  activeDraftInScratch?: boolean
  unreadChannelIds: ReadonlySet<string>
  filtering: boolean
  scratchExpanded: boolean
  showArchivedOpen: boolean
  expandedCaps: Readonly<Record<string, boolean>>
  isProjectCollapsed: (projectId: string) => boolean
  isDraggingActiveThread: boolean
  isDraggingUnpinnedActiveThread: boolean
}): WorkSidebarFlatItem[] {
  const items: WorkSidebarFlatItem[] = []

  if (workingThreads.length > 0) {
    items.push({
      kind: "working-header",
      key: "sec:working",
      count: workingThreads.length,
      waitingCount: workingWaitingCount,
    })
    for (const thread of workingThreads) {
      items.push({ kind: "working-thread", key: `working:${thread.channelId}`, thread })
    }
  }

  if (pinnedThreads.length > 0) {
    items.push({
      kind: "pinned-header",
      key: "sec:pinned",
      count: pinnedThreads.length,
      hasTopGap: items.length > 0,
    })
    for (const thread of pinnedThreads) {
      items.push({
        kind: "pinned-thread",
        key: `pinned:${thread.channelId}`,
        thread,
        isUnread: unreadChannelIds.has(thread.channelId),
      })
    }
  } else if (isDraggingUnpinnedActiveThread) {
    items.push({
      kind: "pinned-drop-zone",
      key: "drop:pinned",
      hasTopGap: items.length > 0,
    })
  }

  items.push({
    kind: "projects-header",
    key: "sec:projects",
    hasTopGap: items.length > 0,
  })

  if (orderedProjects.length === 0 && !filtering) {
    items.push({ kind: "projects-empty", key: "empty:projects" })
  } else {
    for (const project of orderedProjects) {
      const projectThreads = threadsByProject.get(project.id) ?? EMPTY_PROJECT_THREADS
      const collapsed = isProjectCollapsed(project.id)
      let waitingCount = 0
      let runningCount = 0
      let failedCount = 0
      let unreadCount = 0
      for (const t of projectThreads) {
        if (t.status === "waiting_input") waitingCount += 1
        else if (t.status === "running") runningCount += 1
        else if (t.status === "failed") failedCount += 1
        if (unreadChannelIds.has(t.channelId) && t.channelId !== activeChannelId) unreadCount += 1
      }
      items.push({
        kind: "project-header",
        key: `proj:${project.id}`,
        project,
        collapsed,
        threadCount: projectThreads.length,
        waitingCount,
        runningCount,
        unreadCount,
        failedCount,
      })
      const hasProjectDraft = activeDraftProjectId === project.id
      if (!collapsed && (projectThreads.length > 0 || hasProjectDraft)) {
        const expandedCap = Boolean(expandedCaps[project.id])
        const { visible, hiddenCount } = computeVisibleThreads(
          projectThreads,
          activeChannelId,
          expandedCap || filtering,
        )
        const showMore = hiddenCount > 0
        const showLess = expandedCap && !filtering && projectThreads.length > DEFAULT_VISIBLE_THREADS
        const hasCapRow = showMore || showLess
        if (hasProjectDraft) {
          items.push({
            kind: "project-draft",
            key: `draft:project:${project.id}`,
            projectId: project.id,
            isFirstInProject: true,
            isLastInProject: visible.length === 0 && !hasCapRow,
          })
        }
        for (let idx = 0; idx < visible.length; idx += 1) {
          const thread = visible[idx]!
          items.push({
            kind: "project-thread",
            key: `thread:${thread.channelId}`,
            projectId: project.id,
            thread,
            isUnread: unreadChannelIds.has(thread.channelId),
            isFirstInProject: !hasProjectDraft && idx === 0,
            isLastInProject: idx === visible.length - 1 && !hasCapRow,
          })
        }
        if (showMore) {
          items.push({
            kind: "project-cap-toggle",
            key: `cap-more:${project.id}`,
            projectId: project.id,
            mode: "more",
            hiddenCount,
            isLastInProject: !showLess,
          })
        }
        if (showLess) {
          items.push({
            kind: "project-cap-toggle",
            key: `cap-less:${project.id}`,
            projectId: project.id,
            mode: "less",
            hiddenCount: 0,
            isLastInProject: true,
          })
        }
      }
    }
  }

  if (!filtering || scratchThreadsCount > 0 || activeDraftInScratch) {
    items.push({
      kind: "scratch-header",
      key: "sec:scratch",
      hasTopGap: items.length > 0,
    })
    if (activeDraftInScratch) {
      items.push({ kind: "scratch-draft", key: "draft:scratch" })
    }
    if (scratchThreadsCount === 0 && projectsCount === 0 && !activeDraftInScratch) {
      items.push({ kind: "scratch-empty", key: "empty:scratch" })
    } else {
      for (const thread of visibleScratch.visible) {
        items.push({
          kind: "scratch-thread",
          key: `thread:${thread.channelId}`,
          thread,
          isUnread: unreadChannelIds.has(thread.channelId),
        })
      }
      if (visibleScratch.hiddenCount > 0) {
        items.push({
          kind: "scratch-cap-toggle",
          key: "cap-more:scratch",
          mode: "more",
          hiddenCount: visibleScratch.hiddenCount,
        })
      }
      if (scratchExpanded && !filtering && scratchThreadsCount > DEFAULT_VISIBLE_THREADS) {
        items.push({
          kind: "scratch-cap-toggle",
          key: "cap-less:scratch",
          mode: "less",
          hiddenCount: 0,
        })
      }
    }
  }

  if (archivedThreads.length > 0) {
    items.push({
      kind: "archived-header",
      key: "sec:archived",
      count: archivedThreads.length,
      open: showArchivedOpen,
      hasTopGap: items.length > 0,
    })
    if (showArchivedOpen) {
      for (const thread of archivedThreads) {
        items.push({
          kind: "archived-thread",
          key: `archived:${thread.channelId}`,
          thread,
        })
      }
    }
  } else if (isDraggingActiveThread) {
    items.push({
      kind: "archived-drop-zone",
      key: "drop:archived",
      hasTopGap: items.length > 0,
    })
  }

  return items
}

export function estimateWorkSidebarItemSize(
  item: WorkSidebarFlatItem,
  multiMachine: boolean,
  isMobile = false,
): number {
  switch (item.kind) {
    case "working-header":
      return 28
    case "pinned-header":
    case "projects-header":
    case "scratch-header":
      if (isMobile) return item.hasTopGap ? 32 : 28
      return item.hasTopGap ? 38 : 30
    case "archived-header":
      if (isMobile) return item.hasTopGap ? 34 : 28
      return item.hasTopGap ? 38 : 30
    case "pinned-drop-zone":
    case "archived-drop-zone":
      if (isMobile) return item.hasTopGap ? 36 : 32
      return item.hasTopGap ? 42 : 34
    case "projects-empty":
    case "scratch-empty":
      return isMobile ? 32 : 34
    case "project-header":
    case "project-draft":
    case "project-thread":
    case "scratch-draft":
      return 32
    case "scratch-thread":
      return multiMachine && item.thread.machineId ? (isMobile ? 37 : 40) : 32
    case "working-thread":
    case "pinned-thread":
    case "archived-thread":
      return isMobile ? 37 : 40
    case "project-cap-toggle":
    case "scratch-cap-toggle":
      return 30
  }
}
