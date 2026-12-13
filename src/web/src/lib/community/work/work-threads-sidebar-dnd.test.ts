import { describe, expect, it } from "vitest"
import type { WorkProjectSummary, WorkThreadSummary } from "@alook/shared"
import {
  canDropOnWorkSidebarTarget,
  estimateWorkSidebarItemSize,
  reorderListByPlacement,
  resolveWorkSidebarDrop,
  resolveWorkSidebarDropFeedback,
  resolveWorkSidebarPlacement,
  sortProjectsWithCustomOrder,
  sortThreadsWithCustomOrder,
  WORK_SCRATCH_GROUP_KEY,
  workProjectGroupKey,
  workSidebarDragItemKey,
  workSidebarZoneFeedbackKey,
  type WorkSidebarDragItem,
  type WorkSidebarDropContext,
} from "./work-threads-sidebar-dnd"

function makeProject(id: string, name: string, createdAt: string): WorkProjectSummary {
  return {
    id,
    machineId: "m_1",
    name,
    cwd: `~/work/${name}`,
    gitBranch: "main",
    defaultRuntime: "codex",
    defaultModel: null,
    defaultEffort: null,
    createdAt,
    updatedAt: createdAt,
  }
}

function makeThread(channelId: string, projectId: string | null, updatedAt: string): WorkThreadSummary {
  return {
    channelId,
    title: channelId,
    projectId,
    machineId: "m_1",
    cwd: projectId ? `~/work/${projectId}` : null,
    gitBranch: null,
    runtime: "codex",
    model: null,
    effort: null,
    status: "idle",
    activeTurnId: null,
    lastError: null,
    pinnedAt: null,
    archivedAt: null,
    lastMessageAt: updatedAt,
    createdAt: updatedAt,
    updatedAt,
  }
}

const baseContext: WorkSidebarDropContext = {
  orderedProjectIds: ["proj_a", "proj_b", "proj_c"],
  threadIdsByGroup: {
    [workProjectGroupKey("proj_a")]: ["ch_a1", "ch_a2", "ch_a3"],
    [workProjectGroupKey("proj_b")]: ["ch_b1", "ch_b2"],
    [WORK_SCRATCH_GROUP_KEY]: ["ch_s1", "ch_s2"],
  },
  filtering: false,
}

describe("work-threads-sidebar-dnd", () => {
  it("sorts projects and threads with persisted custom order while falling back stably for unseen IDs", () => {
    const projects = [
      makeProject("proj_old", "alpha", "2026-12-12T01:00:00.000Z"),
      makeProject("proj_mid", "beta", "2026-12-12T05:00:00.000Z"),
      makeProject("proj_new", "gamma", "2026-12-12T09:00:00.000Z"),
    ]
    expect(sortProjectsWithCustomOrder(projects, []).map((p) => p.id)).toEqual([
      "proj_new",
      "proj_mid",
      "proj_old",
    ])
    expect(sortProjectsWithCustomOrder(projects, ["proj_old", "proj_deleted", "proj_mid"]).map((p) => p.id)).toEqual([
      "proj_new",
      "proj_old",
      "proj_mid",
    ])

    const threads = [
      makeThread("ch_3", "proj_a", "2026-12-12T09:00:00.000Z"),
      makeThread("ch_2", "proj_a", "2026-12-12T08:00:00.000Z"),
      makeThread("ch_1", "proj_a", "2026-12-12T07:00:00.000Z"),
    ]
    expect(sortThreadsWithCustomOrder(threads, undefined).map((t) => t.channelId)).toEqual(["ch_3", "ch_2", "ch_1"])
    expect(sortThreadsWithCustomOrder(threads, ["ch_1", "ch_stale", "ch_2"]).map((t) => t.channelId)).toEqual([
      "ch_3",
      "ch_1",
      "ch_2",
    ])
  })

  it("reorders lists by placement and ignores no-op adjacent moves", () => {
    expect(reorderListByPlacement(["a", "b", "c"], "c", "a", "before")).toEqual(["c", "a", "b"])
    expect(reorderListByPlacement(["a", "b", "c"], "a", "c", "after")).toEqual(["b", "c", "a"])
    expect(reorderListByPlacement(["a", "b", "c"], "a", "b", "before")).toBeNull()
    expect(reorderListByPlacement(["a", "b", "c"], "b", "a", "after")).toBeNull()
    expect(reorderListByPlacement(["a", "b", "c"], "a", "a", "before")).toBeNull()
    expect(reorderListByPlacement(["a", "b", "c"], "z", "a", "before")).toBeNull()
  })

  it("computes row placement with midpoint deadband hysteresis", () => {
    const rect = { top: 100, height: 40 }
    expect(resolveWorkSidebarPlacement(110, rect, null)).toBe("before")
    expect(resolveWorkSidebarPlacement(130, rect, null)).toBe("after")
    // Within 6px of midpoint (120) preserves previous placement
    expect(resolveWorkSidebarPlacement(123, rect, "before")).toBe("before")
    expect(resolveWorkSidebarPlacement(117, rect, "after")).toBe("after")
    expect(resolveWorkSidebarPlacement(128, rect, "before")).toBe("after")
  })

  it("resolves project reorder drops and rejects invalid project targets", () => {
    const dragProject: WorkSidebarDragItem = { kind: "project", projectId: "proj_c", title: "C" }
    expect(
      resolveWorkSidebarDrop(dragProject, { kind: "project-row", projectId: "proj_a", placement: "before" }, baseContext),
    ).toEqual({ type: "reorder-projects", projectOrder: ["proj_c", "proj_a", "proj_b"] })

    // Filtering disables project reorder
    expect(
      resolveWorkSidebarDrop(
        dragProject,
        { kind: "project-row", projectId: "proj_a", placement: "before" },
        { ...baseContext, filtering: true },
      ),
    ).toBeNull()

    // Projects cannot drop on Pinned, Archived, Scratch, or thread rows
    expect(canDropOnWorkSidebarTarget(dragProject, { kind: "pinned-zone" }, baseContext)).toBe(false)
    expect(canDropOnWorkSidebarTarget(dragProject, { kind: "archived-zone" }, baseContext)).toBe(false)
    expect(canDropOnWorkSidebarTarget(dragProject, { kind: "scratch-zone" }, baseContext)).toBe(false)
    expect(
      canDropOnWorkSidebarTarget(
        dragProject,
        { kind: "thread-row", channelId: "ch_a1", projectId: "proj_a", placement: "before" },
        baseContext,
      ),
    ).toBe(false)
  })

  it("resolves intra-group thread reorder and blocks cross-project or project-scratch drops safely", () => {
    const dragProjAThread: WorkSidebarDragItem = {
      kind: "thread",
      channelId: "ch_a3",
      title: "A3",
      projectId: "proj_a",
      sourceVariant: "canonical",
      pinned: false,
      archived: false,
    }
    expect(
      resolveWorkSidebarDrop(
        dragProjAThread,
        { kind: "thread-row", channelId: "ch_a1", projectId: "proj_a", placement: "before" },
        baseContext,
      ),
    ).toEqual({
      type: "reorder-threads",
      groupKey: workProjectGroupKey("proj_a"),
      threadOrder: ["ch_a3", "ch_a1", "ch_a2"],
    })

    // Cross-project drag is a safe no-op
    expect(
      resolveWorkSidebarDrop(
        dragProjAThread,
        { kind: "thread-row", channelId: "ch_b1", projectId: "proj_b", placement: "before" },
        baseContext,
      ),
    ).toBeNull()

    // Project -> Scratch drag is a safe no-op
    expect(
      resolveWorkSidebarDrop(
        dragProjAThread,
        { kind: "thread-row", channelId: "ch_s1", projectId: null, placement: "before" },
        baseContext,
      ),
    ).toBeNull()
    expect(resolveWorkSidebarDrop(dragProjAThread, { kind: "scratch-zone" }, baseContext)).toBeNull()
    expect(resolveWorkSidebarDrop(dragProjAThread, { kind: "project-zone", projectId: "proj_b" }, baseContext)).toBeNull()

    // Intra-Scratch reorder works cleanly
    const dragScratchThread: WorkSidebarDragItem = {
      kind: "thread",
      channelId: "ch_s2",
      title: "S2",
      projectId: null,
      sourceVariant: "canonical",
      pinned: false,
      archived: false,
    }
    expect(
      resolveWorkSidebarDrop(
        dragScratchThread,
        { kind: "thread-row", channelId: "ch_s1", projectId: null, placement: "before" },
        baseContext,
      ),
    ).toEqual({
      type: "reorder-threads",
      groupKey: WORK_SCRATCH_GROUP_KEY,
      threadOrder: ["ch_s2", "ch_s1"],
    })
  })

  it("resolves drag to Pinned, drag out of Pinned to Project/Scratch, drag to Archived, and rejects archived threads", () => {
    const activeThread: WorkSidebarDragItem = {
      kind: "thread",
      channelId: "ch_a1",
      title: "A1",
      projectId: "proj_a",
      sourceVariant: "canonical",
      pinned: false,
      archived: false,
    }
    expect(resolveWorkSidebarDrop(activeThread, { kind: "pinned-zone" }, baseContext)).toEqual({
      type: "pin-thread",
      channelId: "ch_a1",
    })
    expect(resolveWorkSidebarDrop(activeThread, { kind: "archived-zone" }, baseContext)).toEqual({
      type: "archive-thread",
      channelId: "ch_a1",
    })

    // Already-pinned thread dragged onto Pinned is a no-op
    const pinnedRowItem: WorkSidebarDragItem = {
      kind: "thread",
      channelId: "ch_a1",
      title: "A1",
      projectId: "proj_a",
      sourceVariant: "pinned",
      pinned: true,
      archived: false,
    }
    expect(resolveWorkSidebarDrop(pinnedRowItem, { kind: "pinned-zone" }, baseContext)).toBeNull()

    // Dragging a pinned thread out of Pinned onto Project, Scratch, project header, or thread row unpins it
    expect(resolveWorkSidebarDrop(pinnedRowItem, { kind: "project-zone", projectId: "proj_a" }, baseContext)).toEqual({
      type: "unpin-thread",
      channelId: "ch_a1",
    })
    expect(resolveWorkSidebarDrop(pinnedRowItem, { kind: "scratch-zone" }, baseContext)).toEqual({
      type: "unpin-thread",
      channelId: "ch_a1",
    })
    expect(
      resolveWorkSidebarDrop(pinnedRowItem, { kind: "project-row", projectId: "proj_a", placement: "before" }, baseContext),
    ).toEqual({
      type: "unpin-thread",
      channelId: "ch_a1",
    })
    expect(
      resolveWorkSidebarDrop(
        pinnedRowItem,
        { kind: "thread-row", channelId: "ch_a2", projectId: "proj_a", placement: "after" },
        baseContext,
      ),
    ).toEqual({
      type: "unpin-thread",
      channelId: "ch_a1",
    })

    // Dragging a pinned thread onto Archived archives it
    expect(resolveWorkSidebarDrop(pinnedRowItem, { kind: "archived-zone" }, baseContext)).toEqual({
      type: "archive-thread",
      channelId: "ch_a1",
    })

    // Archived threads cannot be pinned, unpinned, reordered, or re-archived
    const archivedItem: WorkSidebarDragItem = {
      kind: "thread",
      channelId: "ch_old",
      title: "Old",
      projectId: "proj_a",
      sourceVariant: "canonical",
      pinned: false,
      archived: true,
    }
    expect(resolveWorkSidebarDrop(archivedItem, { kind: "pinned-zone" }, baseContext)).toBeNull()
    expect(resolveWorkSidebarDrop(archivedItem, { kind: "archived-zone" }, baseContext)).toBeNull()
    expect(
      resolveWorkSidebarDrop(
        archivedItem,
        { kind: "thread-row", channelId: "ch_a1", projectId: "proj_a", placement: "before" },
        baseContext,
      ),
    ).toBeNull()
  })

  it("reorders against visual order [...visibleIds, ...hiddenIds] around a promoted active thread in capped (>5) groups", () => {
    const cappedContext: WorkSidebarDropContext = {
      orderedProjectIds: ["proj_cap"],
      threadIdsByGroup: {
        [workProjectGroupKey("proj_cap")]: ["ch_0", "ch_1", "ch_2", "ch_3", "ch_4", "ch_5", "ch_6"],
        [WORK_SCRATCH_GROUP_KEY]: ["s_0", "s_1", "s_2", "s_3", "s_4", "s_5"],
      },
      visibleThreadIdsByGroup: {
        // Active thread ch_6 promoted into visible slot 5 (ch_4, ch_5 hidden behind "Show 2 more")
        [workProjectGroupKey("proj_cap")]: ["ch_0", "ch_1", "ch_2", "ch_3", "ch_6"],
        // Active thread s_5 promoted into visible slot 5 (s_4 hidden behind "Show 1 more")
        [WORK_SCRATCH_GROUP_KEY]: ["s_0", "s_1", "s_2", "s_3", "s_5"],
      },
      filtering: false,
    }

    const dragCh0: WorkSidebarDragItem = {
      kind: "thread",
      channelId: "ch_0",
      title: "T0",
      projectId: "proj_cap",
      sourceVariant: "canonical",
      pinned: false,
      archived: false,
    }
    // Dragging ch_0 before promoted ch_6 keeps ch_0 visible at slot 4 instead of teleporting behind hidden items
    expect(
      resolveWorkSidebarDrop(
        dragCh0,
        { kind: "thread-row", channelId: "ch_6", projectId: "proj_cap", placement: "before" },
        cappedContext,
      ),
    ).toEqual({
      type: "reorder-threads",
      groupKey: workProjectGroupKey("proj_cap"),
      threadOrder: ["ch_1", "ch_2", "ch_3", "ch_0", "ch_6", "ch_4", "ch_5"],
    })

    // Dragging ch_0 after promoted ch_6 keeps ch_0 visible at slot 5 right after ch_6
    expect(
      resolveWorkSidebarDrop(
        dragCh0,
        { kind: "thread-row", channelId: "ch_6", projectId: "proj_cap", placement: "after" },
        cappedContext,
      ),
    ).toEqual({
      type: "reorder-threads",
      groupKey: workProjectGroupKey("proj_cap"),
      threadOrder: ["ch_1", "ch_2", "ch_3", "ch_6", "ch_0", "ch_4", "ch_5"],
    })

    // Dragging ch_3 before promoted ch_6 is already visually adjacent -> no-op
    expect(
      resolveWorkSidebarDrop(
        { ...dragCh0, channelId: "ch_3", title: "T3" },
        { kind: "thread-row", channelId: "ch_6", projectId: "proj_cap", placement: "before" },
        cappedContext,
      ),
    ).toBeNull()

    // Dragging promoted ch_6 earlier moves it cleanly while preserving hidden items at the tail
    expect(
      resolveWorkSidebarDrop(
        { ...dragCh0, channelId: "ch_6", title: "T6" },
        { kind: "thread-row", channelId: "ch_1", projectId: "proj_cap", placement: "before" },
        cappedContext,
      ),
    ).toEqual({
      type: "reorder-threads",
      groupKey: workProjectGroupKey("proj_cap"),
      threadOrder: ["ch_0", "ch_6", "ch_1", "ch_2", "ch_3", "ch_4", "ch_5"],
    })

    // Same visual-order guarantee applies to capped Scratch groups
    expect(
      resolveWorkSidebarDrop(
        {
          kind: "thread",
          channelId: "s_0",
          title: "S0",
          projectId: null,
          sourceVariant: "canonical",
          pinned: false,
          archived: false,
        },
        { kind: "thread-row", channelId: "s_5", projectId: null, placement: "before" },
        cappedContext,
      ),
    ).toEqual({
      type: "reorder-threads",
      groupKey: WORK_SCRATCH_GROUP_KEY,
      threadOrder: ["s_1", "s_2", "s_3", "s_0", "s_5", "s_4"],
    })
  })

  it("maps drop actions and drag items to deterministic centralized feedback keys", () => {
    expect(workSidebarDragItemKey({ kind: "project", projectId: "proj_a", title: "A" })).toBe("project:proj_a")
    expect(
      workSidebarDragItemKey({
        kind: "thread",
        channelId: "ch_1",
        title: "T1",
        projectId: "proj_a",
        sourceVariant: "pinned",
        pinned: true,
        archived: false,
      }),
    ).toBe("thread:pinned:ch_1")

    expect(workSidebarZoneFeedbackKey({ kind: "pinned-zone" })).toBe("zone:pinned")
    expect(workSidebarZoneFeedbackKey({ kind: "archived-zone" })).toBe("zone:archived")
    expect(workSidebarZoneFeedbackKey({ kind: "scratch-zone" })).toBe("zone:scratch")
    expect(workSidebarZoneFeedbackKey({ kind: "project-zone", projectId: "proj_a" })).toBe("zone:project:proj_a")

    expect(
      resolveWorkSidebarDropFeedback(
        { kind: "project-row", projectId: "proj_a", placement: "before" },
        { type: "reorder-projects", projectOrder: ["proj_b", "proj_a"] },
      ),
    ).toEqual({ targetKey: "project-row:proj_a", placement: "before" })
    expect(
      resolveWorkSidebarDropFeedback(
        { kind: "thread-row", channelId: "ch_a2", projectId: "proj_a", placement: "after" },
        { type: "reorder-threads", groupKey: "project:proj_a", threadOrder: ["ch_a2", "ch_a1"] },
      ),
    ).toEqual({ targetKey: "thread-row:ch_a2", placement: "after" })
    expect(
      resolveWorkSidebarDropFeedback(
        { kind: "pinned-zone" },
        { type: "pin-thread", channelId: "ch_a1" },
      ),
    ).toEqual({ targetKey: "zone:pinned", placement: "inside" })
    expect(
      resolveWorkSidebarDropFeedback(
        { kind: "project-row", projectId: "proj_a", placement: "before" },
        { type: "unpin-thread", channelId: "ch_a1" },
      ),
    ).toEqual({ targetKey: "zone:project:proj_a", placement: "inside" })
    expect(
      resolveWorkSidebarDropFeedback(
        { kind: "thread-row", channelId: "ch_s1", projectId: null, placement: "before" },
        { type: "unpin-thread", channelId: "ch_s2" },
      ),
    ).toEqual({ targetKey: "zone:scratch", placement: "inside" })
    expect(
      resolveWorkSidebarDropFeedback(
        { kind: "archived-zone" },
        { type: "archive-thread", channelId: "ch_a1" },
      ),
    ).toEqual({ targetKey: "zone:archived", placement: "inside" })
  })

  it("estimates compact section headers, 1-line, and 2-line rows across desktop and mobile", () => {
    const sampleThread = makeThread("ch_1", null, "2026-12-12T09:00:00.000Z")
    expect(estimateWorkSidebarItemSize({ kind: "working-header", key: "sec:working", count: 1, waitingCount: 0 }, false)).toBe(28)
    expect(estimateWorkSidebarItemSize({ kind: "pinned-header", key: "sec:pinned", count: 1, hasTopGap: false }, false)).toBe(30)
    expect(estimateWorkSidebarItemSize({ kind: "pinned-header", key: "sec:pinned", count: 1, hasTopGap: true }, false)).toBe(38)
    expect(estimateWorkSidebarItemSize({ kind: "projects-header", key: "sec:projects", hasTopGap: true }, false)).toBe(38)
    expect(estimateWorkSidebarItemSize({ kind: "scratch-header", key: "sec:scratch", hasTopGap: true }, false)).toBe(38)
    expect(estimateWorkSidebarItemSize({ kind: "archived-header", key: "sec:archived", count: 1, open: false, hasTopGap: true }, false)).toBe(38)
    expect(estimateWorkSidebarItemSize({ kind: "working-thread", key: "working:ch_1", thread: sampleThread }, false)).toBe(40)
    expect(estimateWorkSidebarItemSize({ kind: "pinned-thread", key: "pinned:ch_1", thread: sampleThread, isUnread: false }, false)).toBe(40)
    expect(estimateWorkSidebarItemSize({ kind: "archived-thread", key: "archived:ch_1", thread: sampleThread }, false)).toBe(40)
    expect(estimateWorkSidebarItemSize({ kind: "scratch-thread", key: "thread:ch_1", thread: sampleThread, isUnread: false }, true)).toBe(40)
    expect(estimateWorkSidebarItemSize({ kind: "scratch-thread", key: "thread:ch_1", thread: sampleThread, isUnread: false }, false)).toBe(32)
    expect(estimateWorkSidebarItemSize({ kind: "project-cap-toggle", key: "cap-more:p1", projectId: "p1", mode: "more", hiddenCount: 2, isLastInProject: true }, false)).toBe(30)

    // Mobile (< 640px) tightened heights (30px rows + 2px gap = 32px, 26px headers + 2px = 28px, +4px top gap = 32px, 28px cap toggles + 2px = 30px)
    expect(estimateWorkSidebarItemSize({ kind: "projects-header", key: "sec:projects", hasTopGap: false }, false, true)).toBe(28)
    expect(estimateWorkSidebarItemSize({ kind: "scratch-header", key: "sec:scratch", hasTopGap: true }, false, true)).toBe(32)
    expect(estimateWorkSidebarItemSize({ kind: "archived-header", key: "sec:archived", count: 1, open: false, hasTopGap: false }, false, true)).toBe(28)
    expect(estimateWorkSidebarItemSize({ kind: "archived-header", key: "sec:archived", count: 1, open: false, hasTopGap: true }, false, true)).toBe(34)
    expect(estimateWorkSidebarItemSize({ kind: "scratch-thread", key: "thread:ch_1", thread: sampleThread, isUnread: false }, false, true)).toBe(32)
    expect(estimateWorkSidebarItemSize({ kind: "scratch-thread", key: "thread:ch_1", thread: sampleThread, isUnread: false }, true, true)).toBe(37)
    expect(estimateWorkSidebarItemSize({ kind: "pinned-thread", key: "pinned:ch_1", thread: sampleThread, isUnread: false }, false, true)).toBe(37)
    expect(estimateWorkSidebarItemSize({ kind: "projects-empty", key: "empty:projects" }, false, true)).toBe(32)
    expect(estimateWorkSidebarItemSize({ kind: "project-cap-toggle", key: "cap-more:p1", projectId: "p1", mode: "more", hiddenCount: 2, isLastInProject: true }, false, true)).toBe(30)
  })
})
