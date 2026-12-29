import { QueryClient } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LocalTriggerSummary } from "@alook/shared"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { classifyApiError } from "@alook/sdk"
import { ApiError } from "@/lib/errors"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import {
  analyticsTargetForLocalTriggerAction,
  extractLocalTriggerErrorCode,
  useBotLocalTriggers,
} from "./use-bot-local-triggers"

const mocks = vi.hoisted(() => ({
  runLocalTriggersOperation: vi.fn(),
  analyticsCalls: [] as Array<{ name: string; surface?: string; target?: string; errorCode?: string }>,
}))

vi.mock("@/lib/alook-sdk", () => ({
  webSdk: {
    bots: {
      runLocalTriggersOperation: mocks.runLocalTriggersOperation,
    },
  },
}))

vi.mock("@/lib/analytics-foundation", () => ({
  measureAnalyticsOperation: async (
    name: string,
    fn: () => Promise<unknown>,
    opts?: { surface?: string; target?: string; errorCode?: (err: unknown) => string | undefined },
  ) => {
    try {
      const res = await fn()
      mocks.analyticsCalls.push({ name, surface: opts?.surface, target: opts?.target })
      return res
    } catch (err) {
      mocks.analyticsCalls.push({
        name,
        surface: opts?.surface,
        target: opts?.target,
        errorCode: opts?.errorCode?.(err),
      })
      throw err
    }
  },
}))

function classifiedApiError(status: number, serverCode?: string, isTimeout = false): ApiError {
  const classified = classifyApiError({
    status,
    isJson: status > 0,
    serverError: serverCode,
    isTimeout,
  })
  return new ApiError(classified.message, status, undefined, "/api/community/bots/bot-1/local-triggers", classified.meta)
}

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
    mocks.analyticsCalls.length = 0
  })

  it("emits SLUG_RE-compliant WAE analytics targets accepted by parseAnalyticsEvent", () => {
    const actions = ["list", "setEnabled", "runNow", "delete"] as const
    for (const action of actions) {
      const target = analyticsTargetForLocalTriggerAction(action)
      const parsed = parseAnalyticsEvent({
        kind: "operation",
        name: "privacy.local_triggers.mutate",
        surface: "privacy",
        target,
        outcome: "ok",
        durationMs: 12,
      })
      expect(parsed).not.toBeNull()
      expect(parsed?.target).toBe(target)
    }
    expect(analyticsTargetForLocalTriggerAction("setEnabled")).toBe("set_enabled")
    expect(analyticsTargetForLocalTriggerAction("runNow")).toBe("run_now")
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
    expect(mocks.analyticsCalls.at(-1)?.target).toBe("set_enabled")

    const runningNow = { ...sampleTrigger, inFlight: true }
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [runningNow] })
    await act(async () => {
      expect(await result.current.runNow("lt_build_1")).toBe(true)
    })
    await waitFor(() => expect(result.current.triggers).toEqual([runningNow]))
    expect(mocks.analyticsCalls.at(-1)?.target).toBe("run_now")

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

  it("recovers domain serverCodes through real classifyApiError and preserves mutation errors across refetch", async () => {
    const offline = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", false), {
      wrapper: makeWrapper(),
    })
    expect(offline.result.current.machineOffline).toBe(true)
    expect(offline.result.current.unavailable).toBe(
      "This computer is offline. Reconnect to view local triggers.",
    )
    expect(mocks.runLocalTriggersOperation).not.toHaveBeenCalled()
    expect(await offline.result.current.reload()).toBe(false)
    expect(await offline.result.current.runNow("lt_build_1")).toBe(false)

    // Verify real classifyApiError strips raw UPPER_SNAKE_CASE from message into serverCode.
    const upgradeErr = classifiedApiError(409, "UPGRADE_REQUIRED")
    expect(upgradeErr.message).not.toBe("UPGRADE_REQUIRED")
    expect(upgradeErr.serverCode).toBe("UPGRADE_REQUIRED")
    expect(extractLocalTriggerErrorCode(upgradeErr)).toBe("UPGRADE_REQUIRED")

    mocks.runLocalTriggersOperation.mockRejectedValueOnce(upgradeErr)
    const upgrade = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() =>
      expect(upgrade.result.current.unavailable).toBe(
        "Update Alook on this computer to view local triggers.",
      ),
    )

    // Real 504 LOCAL_TRIGGERS_TIMEOUT and client-side timeout (status 0, isTimeout: true).
    mocks.runLocalTriggersOperation.mockRejectedValueOnce(
      classifiedApiError(504, "LOCAL_TRIGGERS_TIMEOUT"),
    )
    const timeout = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() =>
      expect(timeout.result.current.error).toBe(
        "Your computer took too long to respond. Reload to try again.",
      ),
    )
    expect(extractLocalTriggerErrorCode(classifiedApiError(0, undefined, true))).toBe(
      "LOCAL_TRIGGERS_TIMEOUT",
    )

    // 404 TRIGGER_NOT_FOUND refetches fresh list AND keeps mutationError visible (not wiped by queryFn).
    mocks.runLocalTriggersOperation
      .mockResolvedValueOnce({ triggers: [sampleTrigger] })
      .mockRejectedValueOnce(classifiedApiError(404, "TRIGGER_NOT_FOUND"))
      .mockResolvedValueOnce({ triggers: [] })
    const deletedElsewhere = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() => expect(deletedElsewhere.result.current.triggers).toEqual([sampleTrigger]))
    await act(async () => {
      expect(await deletedElsewhere.result.current.remove("lt_build_1")).toBe(false)
    })
    await waitFor(() => expect(deletedElsewhere.result.current.triggers).toEqual([]))
    expect(deletedElsewhere.result.current.error).toBe(
      "This trigger was removed. Reload to refresh the list.",
    )

    // Mid-mutation 409 MACHINE_OFFLINE flips machineOffline and unavailable banner cleanly.
    mocks.runLocalTriggersOperation
      .mockResolvedValueOnce({ triggers: [sampleTrigger] })
      .mockRejectedValueOnce(classifiedApiError(409, "MACHINE_OFFLINE"))
    const midOffline = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() => expect(midOffline.result.current.triggers).toEqual([sampleTrigger]))
    await act(async () => {
      expect(await midOffline.result.current.setEnabled("lt_build_1", false)).toBe(false)
    })
    await waitFor(() => expect(midOffline.result.current.machineOffline).toBe(true))
    expect(midOffline.result.current.unavailable).toBe(
      "This computer is offline. Reconnect to view local triggers.",
    )

    // 429 RATE_LIMITED surfaces friendly rate-limit copy.
    mocks.runLocalTriggersOperation.mockRejectedValueOnce(classifiedApiError(429, "RATE_LIMITED"))
    const rateLimited = renderHook(() => useBotLocalTriggers("bot-1", "mach-1", true), {
      wrapper: makeWrapper(),
    })
    await waitFor(() =>
      expect(rateLimited.result.current.error).toBe(
        "Too many requests. Wait a moment and try again.",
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
