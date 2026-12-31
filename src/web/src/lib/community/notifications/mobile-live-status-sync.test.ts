import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BotTask } from "@/lib/community/models/bot-task"
import {
  EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
  type ActiveSessionsSnapshot,
} from "@/lib/community/rail/active-sessions-model"

const sharedMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  isMobile: vi.fn(() => true),
  tauriInvoke: vi.fn(async (_cmd: string, _args?: Record<string, unknown>): Promise<unknown> => undefined),
}))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    isTauri: sharedMocks.isTauri,
    isMobile: sharedMocks.isMobile,
    tauriInvoke: sharedMocks.tauriInvoke,
  }
})

import {
  clearMobileLiveStatus,
  openMobileLiveStatusSettings,
  projectForegroundLiveStatusSnapshot,
  syncMobileLiveStatus,
} from "./mobile-live-status-sync"

type MockWindow = {
  __TAURI__?: {
    core?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
    }
  }
}

function setMockWindow(invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const win: MockWindow = invoke ? { __TAURI__: { core: { invoke } } } : {}
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: win,
  })
}

function makeTask(overrides: Partial<BotTask> = {}): BotTask {
  return {
    id: "task_1",
    messageId: "msg_1",
    channelId: "ch_1",
    serverId: "srv_1",
    messageSeq: 12,
    title: "Deploy release build",
    status: "running",
    latestNote: null,
    updatedAt: "2026-12-30T10:00:00.000Z",
    createdAt: "2026-12-30T09:50:00.000Z",
    participants: [
      {
        botId: "bot_1",
        botName: "Alli",
        status: "running",
        updatedAt: "2026-12-30T10:00:00.000Z",
        createdAt: "2026-12-30T09:50:00.000Z",
      },
    ],
    ...overrides,
  }
}

function makeSessions(botCount: number): ActiveSessionsSnapshot {
  return {
    total: botCount,
    tier: botCount >= 4 ? "charged" : "warm",
    botGroups: Array.from({ length: botCount }, (_, index) => ({
      botId: `bot_${index + 1}`,
      name: `Bot${index + 1}#1234`,
      avatar:
        index === 0
          ? `/api/community/bots/bot_1/avatar?v=3`
          : index === 1
            ? `/api/community/users/bot_2/avatar?v=2`
            : "https://external.example/avatar.png",
      isWorking: true,
      tasks: [],
    })),
  }
}

describe("mobile-live-status-sync", () => {
  const originalWindow = globalThis.window

  beforeEach(() => {
    sharedMocks.isTauri.mockReset().mockReturnValue(true)
    sharedMocks.isMobile.mockReset().mockReturnValue(true)
    sharedMocks.tauriInvoke.mockReset().mockResolvedValue(undefined)
    setMockWindow(vi.fn(async () => undefined))
  })

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: originalWindow,
    })
  })

  it("projects pure Tasks rows (needs_you top, zero filler subtitles), caps liveBots at 4, and normalizes avatars", () => {
    const snapshot = projectForegroundLiveStatusSnapshot({
      viewerUserId: "viewer_1",
      activeSessions: makeSessions(5),
      tasks: [
        makeTask({
          id: "t_run",
          messageId: "m_run",
          title: "@Alli Ship Android build",
          status: "running",
          latestNote: "Running unit tests",
          updatedAt: "2026-12-30T10:02:00.000Z",
        }),
        makeTask({
          id: "t_needs",
          messageId: "m_needs",
          channelId: "dm_1",
          serverId: null,
          messageSeq: 5,
          title: "Approve production deploy",
          status: "blocked",
          blockedBy: [{ id: "viewer_1", name: "Owner" }],
          latestNote: null,
          updatedAt: "2026-12-30T10:01:00.000Z",
        }),
        makeTask({
          id: "t_other_blocked",
          messageId: "m_other",
          title: "Await partner API",
          status: "blocked",
          blockedBy: [{ id: "other_user", name: "Peer" }],
          latestNote: "Rate limited",
          updatedAt: "2026-12-30T10:03:00.000Z",
        }),
        makeTask({
          id: "t_hold",
          messageId: "m_hold",
          status: "hold",
          title: "Paused task",
        }),
        makeTask({
          id: "t_done",
          messageId: "m_done",
          status: "done",
          title: "Completed task",
        }),
      ],
      updatedAtMs: 1_767_000_000_000,
    })

    expect(snapshot.phase).toBe("active")
    expect(snapshot.liveCount).toBe(5)
    expect(snapshot.tasksCount).toBe(3)
    expect(snapshot.needsYouCount).toBe(1)
    expect(snapshot.tasksGlyphState).toBe("blocked_by_you")

    // Max 4 liveBots, discriminators stripped, /bots/ avatar normalized to /users/, external dropped.
    expect(snapshot.liveBots).toHaveLength(4)
    expect(snapshot.liveBots[0]).toEqual({
      id: "bot_1",
      name: "Bot1",
      avatarUrl: "/api/community/users/bot_1/avatar?v=3",
    })
    expect(snapshot.liveBots[1]).toEqual({
      id: "bot_2",
      name: "Bot2",
      avatarUrl: "/api/community/users/bot_2/avatar?v=2",
    })
    expect(snapshot.liveBots[2]).toEqual({ id: "bot_3", name: "Bot3" })

    // Zero mixed rows: only task rows, needs_you pinned top with Bot attribution + concise progress.
    expect(snapshot.items).toHaveLength(2)
    expect(snapshot.items[0]).toMatchObject({
      kind: "needs_you",
      title: "Alli",
      subtitle: "Review ready",
      deepLink: "/c/me/dm_1?seq=5",
      accent: "amber",
    })
    expect(snapshot.items[1]).toMatchObject({
      kind: "task",
      title: "Alli",
      subtitle: "Rate limited",
      deepLink: "/c/channels/srv_1/ch_1?seq=12",
      accent: "neutral",
    })
    expect(JSON.stringify(snapshot)).not.toContain("Approve production deploy")
  })

  it("keeps liveCount=0 with needsYou>0 active, excludes hold-only tasks from auto-dismiss, and falls back to live_bot rows when tasks=0", () => {
    const needsYouOnly = projectForegroundLiveStatusSnapshot({
      viewerUserId: "viewer_1",
      activeSessions: EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
      tasks: [
        makeTask({
          status: "blocked",
          blockedBy: [{ id: "viewer_1", name: "Owner" }],
          latestNote: null,
        }),
      ],
      updatedAtMs: 1_767_000_000_000,
    })
    expect(needsYouOnly.phase).toBe("active")
    expect(needsYouOnly.liveCount).toBe(0)
    expect(needsYouOnly.needsYouCount).toBe(1)
    expect(needsYouOnly.items[0]?.title).toBe("Alli")
    expect(needsYouOnly.items[0]?.subtitle).toBe("Review ready")

    const holdOnly = projectForegroundLiveStatusSnapshot({
      viewerUserId: "viewer_1",
      activeSessions: EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
      tasks: [makeTask({ status: "hold" })],
      updatedAtMs: 1_767_000_000_000,
    })
    expect(holdOnly.phase).toBe("ended")
    expect(holdOnly.tasksCount).toBe(0)
    expect(holdOnly.items).toEqual([])

    const liveOnly = projectForegroundLiveStatusSnapshot({
      viewerUserId: "viewer_1",
      activeSessions: makeSessions(2),
      tasks: [],
      updatedAtMs: 1_767_000_000_000,
    })
    expect(liveOnly.phase).toBe("active")
    expect(liveOnly.tasksCount).toBe(0)
    expect(liveOnly.items.every((item) => item.kind === "live_bot")).toBe(true)
    expect(liveOnly.items[0]?.deepLink).toBe("/c/me/bots")
  })

  it("dedupes identical snapshots by viewer+hash, swallows unsupported commands, and supports clear + open settings", async () => {
    const snap = projectForegroundLiveStatusSnapshot({
      viewerUserId: "viewer_1",
      activeSessions: makeSessions(1),
      tasks: [],
      updatedAtMs: 1_767_000_000_000,
    })

    await syncMobileLiveStatus("viewer_1", snap)
    await syncMobileLiveStatus("viewer_1", { ...snap, revision: 99, updatedAtMs: 1_767_000_999_000 })
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(1)
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledWith(
      "mobile_live_status_sync",
      expect.objectContaining({
        viewerUserId: "viewer_1",
        snapshot: expect.objectContaining({ liveCount: 1, phase: "active" }),
      }),
    )

    // Viewer switch forces new sync; clear sends ended snapshot.
    await syncMobileLiveStatus("viewer_2", snap)
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(2)

    await clearMobileLiveStatus("viewer_2")
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(3)
    expect(sharedMocks.tauriInvoke).toHaveBeenLastCalledWith(
      "mobile_live_status_sync",
      expect.objectContaining({
        viewerUserId: "viewer_2",
        snapshot: expect.objectContaining({ liveCount: 0, tasksCount: 0, phase: "ended" }),
      }),
    )

    expect(await openMobileLiveStatusSettings()).toBe(true)
    expect(sharedMocks.tauriInvoke).toHaveBeenLastCalledWith("mobile_live_status_open_settings")

    sharedMocks.tauriInvoke.mockRejectedValueOnce(new Error("Command mobile_live_status_open_settings not found"))
    expect(await openMobileLiveStatusSettings()).toBe(false)

    // Unsupported mobile_live_status_sync flips sticky unsupported flag (0 follow-up IPCs).
    setMockWindow(vi.fn(async () => undefined))
    sharedMocks.tauriInvoke.mockClear()
    sharedMocks.tauriInvoke.mockRejectedValueOnce(new Error("Command mobile_live_status_sync not found"))
    await syncMobileLiveStatus("viewer_1", snap)
    await syncMobileLiveStatus("viewer_1", snap, { force: true })
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(1)

    // Non-mobile platforms are a clean no-op.
    sharedMocks.isMobile.mockReturnValue(false)
    sharedMocks.tauriInvoke.mockClear()
    await syncMobileLiveStatus("viewer_1", snap, { force: true })
    expect(await openMobileLiveStatusSettings()).toBe(false)
    expect(sharedMocks.tauriInvoke).not.toHaveBeenCalled()
  })
})
