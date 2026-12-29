import { QueryClient } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LocalTriggerSummary } from "@alook/shared"
import { ApiError } from "@/lib/errors"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { useBotLocalTriggers } from "./use-bot-local-triggers"

const mocks = vi.hoisted(() => ({
  runLocalTriggersOperation: vi.fn(),
}))

vi.mock("@/lib/alook-sdk", () => ({
  webSdk: {
    bots: {
      runLocalTriggersOperation: mocks.runLocalTriggersOperation,
    },
  },
}))

vi.mock("@/lib/analytics-foundation", () => ({
  measureAnalyticsOperation: (_name: string, fn: () => Promise<unknown>) => fn(),
}))

const sampleTrigger: LocalTriggerSummary = {
  id: "lt_build_1",
  name: "Build watcher",
  description: "Watches build output.",
  intervalSec: 300,
  timeoutSec: 30,
  enabled: true,
  nextDueAt: "2026-12-29T12:00:00.000Z",
  createdAt: "2026-12-29T10:00:00.000Z",
  updatedAt: "2026-12-29T11:55:00.000Z",
  lastRunAt: "2026-12-29T11:55:00.000Z",
  lastFiredAt: null,
  lastStatus: "silent",
  lastDurationMs: 100,
  lastError: null,
  lastSummary: null,
  runCount: 3,
  fireCount: 0,
  consecutiveFailures: 0,
  skippedOverlaps: 0,
  running: true,
  inFlight: false,
  nextRunAt: "2026-12-29T12:00:00.000Z",
}

function makeWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <CommunityTestProvider client={client}>{children}</CommunityTestProvider>
  }
}

describe("useBotLocalTriggers", () => {
  beforeEach(() => {
    mocks.runLocalTriggersOperation.mockReset()
  })

  it("live-fetches triggers when online and updates cache on setEnabled, runNow, remove, and reload", async () => {
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [sampleTrigger] })
    const { result } = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })

    await waitFor(() => expect(result.current.triggers).toEqual([sampleTrigger]))
    expect(mocks.runLocalTriggersOperation).toHaveBeenCalledWith(
      "bot-1",
      { action: "list" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )

    const paused = { ...sampleTrigger, enabled: false, running: false }
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [paused] })
    await act(async () => {
      expect(await result.current.setEnabled("lt_build_1", false)).toBe(true)
    })
    await waitFor(() => expect(result.current.triggers).toEqual([paused]))

    const runningNow = { ...sampleTrigger, inFlight: true }
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [runningNow] })
    await act(async () => {
      expect(await result.current.runNow("lt_build_1")).toBe(true)
    })
    await waitFor(() => expect(result.current.triggers).toEqual([runningNow]))

    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [] })
    await act(async () => {
      expect(await result.current.remove("lt_build_1")).toBe(true)
    })
    await waitFor(() => expect(result.current.triggers).toEqual([]))

    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [sampleTrigger] })
    await act(async () => {
      expect(await result.current.reload()).toBe(true)
    })
    await waitFor(() => expect(result.current.triggers).toEqual([sampleTrigger]))
  })

  it("reports offline immediately without calling the API and maps upgrade/timeout/not-found errors", async () => {
    const offline = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", false), {
      wrapper: makeWrapper(),
    })
    expect(offline.result.current.machineOffline).toBe(true)
    expect(offline.result.current.unavailable).toBe("Machine is offline. Reconnect to view local triggers.")
    expect(mocks.runLocalTriggersOperation).not.toHaveBeenCalled()
    expect(await offline.result.current.reload()).toBe(false)
    expect(await offline.result.current.runNow("lt_build_1")).toBe(false)

    mocks.runLocalTriggersOperation.mockRejectedValueOnce(new ApiError("UPGRADE_REQUIRED", 409))
    const upgrade = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() =>
      expect(upgrade.result.current.unavailable).toBe(
        "Update Alook on this machine to view local triggers.",
      ),
    )

    mocks.runLocalTriggersOperation.mockRejectedValueOnce(new ApiError("LOCAL_TRIGGERS_TIMEOUT", 504))
    const timeout = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() =>
      expect(timeout.result.current.error).toBe(
        "Your computer took too long to respond. Reload to try again.",
      ),
    )

    mocks.runLocalTriggersOperation
      .mockResolvedValueOnce({ triggers: [sampleTrigger] })
      .mockRejectedValueOnce(new ApiError("TRIGGER_NOT_FOUND", 404))
      .mockResolvedValueOnce({ triggers: [] })
    const deletedElsewhere = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() => expect(deletedElsewhere.result.current.triggers).toEqual([sampleTrigger]))
    await act(async () => {
      expect(await deletedElsewhere.result.current.remove("lt_build_1")).toBe(false)
    })
    await waitFor(() => expect(deletedElsewhere.result.current.triggers).toEqual([]))
    expect(deletedElsewhere.result.current.error).toBeUndefined()

    mocks.runLocalTriggersOperation.mockRejectedValueOnce(new ApiError("MACHINE_OFFLINE", 409))
    const midOffline = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() =>
      expect(midOffline.result.current.unavailable).toBe(
        "Machine is offline. Reconnect to view local triggers.",
      ),
    )

    mocks.runLocalTriggersOperation.mockRejectedValueOnce(new Error("boom"))
    const listFail = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() =>
      expect(listFail.result.current.error).toBe(
        "Could not load local triggers. Reload to try again.",
      ),
    )

    mocks.runLocalTriggersOperation
      .mockResolvedValueOnce({ triggers: [sampleTrigger] })
      .mockRejectedValueOnce(new Error("mutate_failed"))
    const mutateFail = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() => expect(mutateFail.result.current.triggers).toEqual([sampleTrigger]))
    await act(async () => {
      expect(await mutateFail.result.current.setEnabled("lt_build_1", false)).toBe(false)
    })
    await waitFor(() =>
      expect(mutateFail.result.current.error).toBe(
        "Could not confirm the change. Reload to refresh the list.",
      ),
    )
  })
})
