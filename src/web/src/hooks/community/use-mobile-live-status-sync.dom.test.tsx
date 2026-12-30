import { StrictMode } from "react"
import { render, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BotTask } from "@/lib/community/models/bot-task"
import {
  EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
  type ActiveSessionsSnapshot,
} from "@/lib/community/rail/active-sessions-model"

const mocks = vi.hoisted(() => ({
  isMobile: vi.fn(() => true),
  botsData: undefined as { bots: Array<{ id: string; isActive?: boolean }> } | undefined,
  botRuntimeHydrated: false,
  hasBotTasks: false,
  activeSessions: { total: 0, tier: "warm", botGroups: [] } as ActiveSessionsSnapshot,
  tasks: [] as readonly BotTask[],
  tasksHasData: false,
  syncMobileLiveStatus: vi.fn(async () => undefined),
  clearMobileLiveStatus: vi.fn(async () => undefined),
}))

vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return {
    ...actual,
    isMobile: mocks.isMobile,
  }
})

vi.mock("@tanstack/react-query", async () => {
  const actual = await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query")
  return {
    ...actual,
    useQuery: vi.fn(() => ({ data: mocks.botsData, isError: false })),
  }
})

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => ({ runtime: { ws: {} } }),
}))

vi.mock("@/stores/community/ws-store", () => ({
  useCommunityWsSelector: (
    _ws: unknown,
    selector: (state: { botRuntimeHydrated: boolean; hasBotTasks: boolean }) => unknown,
  ) => selector({ botRuntimeHydrated: mocks.botRuntimeHydrated, hasBotTasks: mocks.hasBotTasks }),
}))

vi.mock("./use-active-sessions", () => ({
  useActiveSessions: vi.fn(() => mocks.activeSessions),
}))

vi.mock("./use-bot-tasks", () => ({
  useBotTasks: vi.fn(() => ({
    tasks: mocks.tasks,
    isLoading: false,
    hasData: mocks.tasksHasData,
  })),
}))

vi.mock("@/lib/community/notifications/mobile-live-status-sync", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/community/notifications/mobile-live-status-sync")
  >("@/lib/community/notifications/mobile-live-status-sync")
  return {
    ...actual,
    syncMobileLiveStatus: mocks.syncMobileLiveStatus,
    clearMobileLiveStatus: mocks.clearMobileLiveStatus,
  }
})

import { mobileSystemNotificationCapabilitiesStore } from "@/lib/community/notifications/mobile-system-notification"
import { useMobileLiveStatusSync } from "./use-mobile-live-status-sync"

function Harness({ viewerUserId }: { viewerUserId: string | null }) {
  useMobileLiveStatusSync(viewerUserId)
  return null
}

describe("useMobileLiveStatusSync", () => {
  beforeEach(() => {
    mocks.isMobile.mockReset().mockReturnValue(true)
    mocks.botsData = undefined
    mocks.botRuntimeHydrated = false
    mocks.hasBotTasks = false
    mocks.activeSessions = EMPTY_ACTIVE_SESSIONS_SNAPSHOT
    mocks.tasks = []
    mocks.tasksHasData = false
    mocks.syncMobileLiveStatus.mockReset().mockResolvedValue(undefined)
    mocks.clearMobileLiveStatus.mockReset().mockResolvedValue(undefined)
    mobileSystemNotificationCapabilitiesStore.setState(() => ({
      capabilities: ["live_activity_ios"],
      liveStatusCapable: true,
      promotedNotificationsEnabled: null,
    }))
  })

  it("skips syncing until bots, WS runtime, and tasks are hydrated, then syncs and clears on viewer logout only", async () => {
    const view = render(<Harness viewerUserId="user_1" />)
    expect(mocks.syncMobileLiveStatus).not.toHaveBeenCalled()
    expect(mocks.clearMobileLiveStatus).not.toHaveBeenCalled()

    // Bots loaded, WS hydrated, hasBotTasks=true, but tasks query not yet loaded -> still unhydrated.
    mocks.botsData = { bots: [{ id: "bot_1", isActive: true }] }
    mocks.botRuntimeHydrated = true
    mocks.hasBotTasks = true
    mocks.tasksHasData = false
    view.rerender(<Harness viewerUserId="user_1" />)
    expect(mocks.syncMobileLiveStatus).not.toHaveBeenCalled()

    // Tasks loaded -> hydrated -> syncs snapshot.
    mocks.tasksHasData = true
    mocks.activeSessions = {
      total: 1,
      tier: "warm",
      botGroups: [{ botId: "bot_1", name: "Alli", avatar: null, isWorking: true, tasks: [] }],
    }
    view.rerender(<Harness viewerUserId="user_1" />)
    await waitFor(() => {
      expect(mocks.syncMobileLiveStatus).toHaveBeenCalledWith(
        "user_1",
        expect.objectContaining({ liveCount: 1, phase: "active" }),
      )
    })

    // Transitioning viewerUserId -> null clears once via hadViewerRef.
    view.rerender(<Harness viewerUserId={null} />)
    await waitFor(() => {
      expect(mocks.clearMobileLiveStatus).toHaveBeenCalledTimes(1)
    })

    // Unmount does not emit a duplicate clear.
    view.unmount()
    expect(mocks.clearMobileLiveStatus).toHaveBeenCalledTimes(1)
  })

  it("does not clear on StrictMode double-mount, signed-in unmount, initial null viewer, or legacy non-capable shells", async () => {
    const guest = render(<Harness viewerUserId={null} />)
    expect(mocks.clearMobileLiveStatus).not.toHaveBeenCalled()
    guest.unmount()
    expect(mocks.clearMobileLiveStatus).not.toHaveBeenCalled()

    mocks.botsData = { bots: [{ id: "bot_1", isActive: true }] }
    mocks.botRuntimeHydrated = true
    mocks.hasBotTasks = false
    mocks.activeSessions = {
      total: 1,
      tier: "warm",
      botGroups: [{ botId: "bot_1", name: "Alli", avatar: null, isWorking: true, tasks: [] }],
    }

    const strictView = render(
      <StrictMode>
        <Harness viewerUserId="user_1" />
      </StrictMode>,
    )
    await waitFor(() => expect(mocks.syncMobileLiveStatus).toHaveBeenCalled())
    expect(mocks.clearMobileLiveStatus).not.toHaveBeenCalled()
    strictView.unmount()
    expect(mocks.clearMobileLiveStatus).not.toHaveBeenCalled()

    // Legacy mobile binary without live_activity_ios / live_updates_android skips all syncs.
    mocks.syncMobileLiveStatus.mockClear()
    mobileSystemNotificationCapabilitiesStore.setState(() => ({
      capabilities: [],
      liveStatusCapable: false,
      promotedNotificationsEnabled: null,
    }))
    const legacyView = render(<Harness viewerUserId="user_1" />)
    expect(mocks.syncMobileLiveStatus).not.toHaveBeenCalled()
    legacyView.unmount()
  })
})
