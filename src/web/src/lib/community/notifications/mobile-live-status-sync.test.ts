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

  it("prefetches bounded 64px/16KiB avatars, dedupes, clears on sign-out, and falls back on N-1", async () => {
    const origFetch = globalThis.fetch
    const origCreateImageBitmap = globalThis.createImageBitmap
    const origDocument = globalThis.document
    const closeSpy = vi.fn()
    const drawImageSpy = vi.fn()
    const toDataURLSpy = vi.fn()
    const bitmapWidth = 128
    const bitmapHeight = 96
    let ctxAvailable = true

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      headers: { get: (k: string): string | null => (k.toLowerCase() === "content-type" ? "image/png" : null) },
      blob: async () => new Blob(["png"]),
    }))
    Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: fetchMock })
    Object.defineProperty(globalThis, "createImageBitmap", {
      configurable: true,
      writable: true,
      value: vi.fn(async () => ({ width: bitmapWidth, height: bitmapHeight, close: closeSpy })),
    })
    const createdCanvas = {
      width: 0,
      height: 0,
      getContext: () => (ctxAvailable ? { drawImage: drawImageSpy } : null),
      toDataURL: toDataURLSpy,
    }
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: { createElement: () => createdCanvas },
    })

    try {
      const snap = projectForegroundLiveStatusSnapshot({
        viewerUserId: "viewer_1",
        activeSessions: makeSessions(1),
        tasks: [],
        updatedAtMs: 1_767_000_000_000,
      })

      // 1. Quality 0.8 returns >16 KiB, quality 0.6 fits <=16 KiB -> cached once and deduped.
      const hugeB64 = "A".repeat(24_000)
      const smallB64 = "QUJDRA=="
      toDataURLSpy
        .mockReturnValueOnce(`data:image/jpeg;base64,${hugeB64}`)
        .mockReturnValueOnce(`data:image/jpeg;base64,${smallB64}`)

      await syncMobileLiveStatus("viewer_1", snap)
      await vi.waitFor(() => {
        expect(sharedMocks.tauriInvoke).toHaveBeenCalledWith("mobile_live_status_cache_avatar", {
          viewerUserId: "viewer_1",
          avatarUrl: "/api/community/users/bot_1/avatar?v=3",
          dataBase64: smallB64,
        })
      })
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/community/users/bot_1/avatar?v=3",
        expect.objectContaining({ credentials: "include" }),
      )
      expect(createdCanvas.width).toBe(64)
      expect(createdCanvas.height).toBe(64)
      expect(drawImageSpy).toHaveBeenCalledWith(expect.anything(), 16, 0, 96, 96, 0, 0, 64, 64)
      expect(closeSpy).toHaveBeenCalledTimes(1)

      // Repeat sync for same viewer+avatar does not re-fetch.
      fetchMock.mockClear()
      await syncMobileLiveStatus("viewer_1", snap, { force: true })
      await new Promise((r) => setTimeout(r, 10))
      expect(fetchMock).not.toHaveBeenCalled()

      // Clear resets synced set so next sync fetches again; single '=' padding works too.
      await clearMobileLiveStatus("viewer_1")
      toDataURLSpy.mockReturnValueOnce("data:image/png;base64,abc").mockReturnValueOnce("data:image/jpeg;base64,QUJD=")
      await syncMobileLiveStatus("viewer_1", snap, { force: true })
      await vi.waitFor(() => {
        expect(sharedMocks.tauriInvoke).toHaveBeenCalledWith("mobile_live_status_cache_avatar", {
          viewerUserId: "viewer_1",
          avatarUrl: "/api/community/users/bot_1/avatar?v=3",
          dataBase64: "QUJD=",
        })
      })

      // Non-image / 404 / oversized / missing ctx skip invoking cache command cleanly.
      setMockWindow(undefined)
      sharedMocks.tauriInvoke.mockClear()
      fetchMock.mockResolvedValueOnce({
        ok: false,
        headers: { get: () => "text/html" },
        blob: async () => new Blob([]),
      })
      await syncMobileLiveStatus("viewer_1", snap, { force: true })
      await new Promise((r) => setTimeout(r, 10))
      expect(sharedMocks.tauriInvoke).not.toHaveBeenCalledWith("mobile_live_status_cache_avatar", expect.anything())

      ctxAvailable = false
      await syncMobileLiveStatus("viewer_1", snap, { force: true })
      await new Promise((r) => setTimeout(r, 10))
      expect(sharedMocks.tauriInvoke).not.toHaveBeenCalledWith("mobile_live_status_cache_avatar", expect.anything())

      ctxAvailable = true
      toDataURLSpy.mockReturnValue(`data:image/jpeg;base64,${hugeB64}`)
      await syncMobileLiveStatus("viewer_1", snap, { force: true })
      await new Promise((r) => setTimeout(r, 10))
      expect(sharedMocks.tauriInvoke).not.toHaveBeenCalledWith("mobile_live_status_cache_avatar", expect.anything())

      // Missing createImageBitmap returns null cleanly.
      Object.defineProperty(globalThis, "createImageBitmap", { configurable: true, writable: true, value: undefined })
      await syncMobileLiveStatus("viewer_1", snap, { force: true })
      await new Promise((r) => setTimeout(r, 10))
      expect(sharedMocks.tauriInvoke).not.toHaveBeenCalledWith("mobile_live_status_cache_avatar", expect.anything())

      // Unsupported N-1 command flips sticky unsupported flag (zero follow-up fetches).
      Object.defineProperty(globalThis, "createImageBitmap", {
        configurable: true,
        writable: true,
        value: vi.fn(async () => ({ width: 32, height: 32, close: closeSpy })),
      })
      setMockWindow(vi.fn(async () => undefined))
      fetchMock.mockClear()
      toDataURLSpy.mockReturnValue(`data:image/jpeg;base64,${smallB64}`)
      sharedMocks.tauriInvoke.mockImplementation(async (cmd) => {
        if (cmd === "mobile_live_status_cache_avatar") {
          throw new Error("Command mobile_live_status_cache_avatar not found")
        }
        return undefined
      })
      await syncMobileLiveStatus("viewer_1", snap, { force: true })
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      await new Promise((r) => setTimeout(r, 10))
      fetchMock.mockClear()
      await syncMobileLiveStatus("viewer_2", snap, { force: true })
      await new Promise((r) => setTimeout(r, 10))
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true, value: origFetch })
      Object.defineProperty(globalThis, "createImageBitmap", {
        configurable: true,
        writable: true,
        value: origCreateImageBitmap,
      })
      Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: origDocument })
    }
  })
})
