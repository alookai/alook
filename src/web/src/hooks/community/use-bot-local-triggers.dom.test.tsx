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
  IN_FLIGHT_POLL_MS,
  useBotLocalTriggers,
} from "./use-bot-local-triggers"

const mocks = vi.hoisted(() => ({
  runLocalTriggersOperation: vi.fn(),
  analyticsCalls: [] as Array<{ name: string; surface?: string; target?: string; errorCode?: string }>,
}))

vi.mock("@/lib/alook-sdk", () => ({
  webSdk: { bots: { runLocalTriggersOperation: mocks.runLocalTriggersOperation } },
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
  const c = classifyApiError({ status, isJson: status > 0, serverError: serverCode, isTimeout })
  return new ApiError(c.message, status, undefined, "/api/community/bots/bot-1/local-triggers", c.meta)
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

function renderTriggers(initialOnline = true, initialBotActive = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <CommunityTestProvider client={client}>{children}</CommunityTestProvider>
  )
  const hook = renderHook(
    ({ online, botActive }) => useBotLocalTriggers("bot-1", "mach-1", online, botActive),
    {
      initialProps: { online: initialOnline, botActive: initialBotActive },
      wrapper: Wrapper,
    },
  )
  return { ...hook, client }
}

async function renderLoaded(trigger = sampleTrigger) {
  mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [trigger] })
  const rendered = renderTriggers(true)
  await waitFor(() => expect(rendered.result.current.triggers).toEqual([trigger]))
  return rendered
}

describe("useBotLocalTriggers", () => {
  beforeEach(() => {
    mocks.runLocalTriggersOperation.mockReset()
    mocks.analyticsCalls.length = 0
  })

  it("emits SLUG_RE-compliant WAE analytics targets accepted by parseAnalyticsEvent", () => {
    for (const action of ["list", "setEnabled", "runNow", "delete"] as const) {
      const target = analyticsTargetForLocalTriggerAction(action)
      const parsed = parseAnalyticsEvent({
        kind: "operation",
        name: "privacy.local_triggers.mutate",
        surface: "privacy",
        target,
        outcome: "ok",
        durationMs: 12,
      })
      expect(parsed?.target).toBe(target)
    }
    expect(analyticsTargetForLocalTriggerAction("setEnabled")).toBe("set_enabled")
    expect(analyticsTargetForLocalTriggerAction("runNow")).toBe("run_now")
    expect(IN_FLIGHT_POLL_MS).toBeGreaterThanOrEqual(4_000)
  })

  it("live-fetches triggers and updates cache on setEnabled, runNow, remove, and reload", async () => {
    const { result } = await renderLoaded()

    const paused = { ...sampleTrigger, enabled: false, running: false }
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [paused] })
    await act(async () => { expect(await result.current.setEnabled("lt_build_1", false)).toBe(true) })
    await waitFor(() => expect(result.current.triggers).toEqual([paused]))
    expect(mocks.analyticsCalls.at(-1)?.target).toBe("set_enabled")

    const runningNow = { ...sampleTrigger, inFlight: true }
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [runningNow] })
    await act(async () => { expect(await result.current.runNow("lt_build_1")).toBe(true) })
    await waitFor(() => expect(result.current.triggers).toEqual([runningNow]))
    expect(mocks.analyticsCalls.at(-1)?.target).toBe("run_now")

    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [] })
    await act(async () => { expect(await result.current.remove("lt_build_1")).toBe(true) })
    await waitFor(() => expect(result.current.triggers).toEqual([]))

    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [sampleTrigger] })
    await act(async () => { expect(await result.current.reload()).toBe(true) })
    await waitFor(() => expect(result.current.triggers).toEqual([sampleTrigger]))
  })

  it("recovers serverCodes, clears stale offline error on reconnect, and stops error polls", async () => {
    const offline = renderTriggers(false)
    expect(offline.result.current.machineOffline).toBe(true)
    expect(offline.result.current.unavailable).toBe("This computer is offline. Reconnect to view local triggers.")
    expect(await offline.result.current.reload()).toBe(false)
    expect(await offline.result.current.runNow("lt_build_1")).toBe(false)

    const upgradeErr = classifiedApiError(409, "UPGRADE_REQUIRED")
    expect(upgradeErr.message).not.toBe("UPGRADE_REQUIRED")
    expect(extractLocalTriggerErrorCode(upgradeErr)).toBe("UPGRADE_REQUIRED")
    expect(extractLocalTriggerErrorCode(classifiedApiError(0, undefined, true))).toBe("LOCAL_TRIGGERS_TIMEOUT")
    expect(extractLocalTriggerErrorCode({ message: "UPGRADE_REQUIRED" })).toBe("UPGRADE_REQUIRED")
    expect(extractLocalTriggerErrorCode(null)).toBeUndefined()

    const listCases: Array<[unknown, "unavailable" | "error", string]> = [
      [upgradeErr, "unavailable", "Update Alook on this computer to view local triggers."],
      [
        classifiedApiError(504, "LOCAL_TRIGGERS_TIMEOUT"),
        "error",
        "Your computer took too long to respond. Reload to try again.",
      ],
      [new Error("boom"), "error", "Could not load local triggers. Reload to try again."],
    ]
    for (const [err, field, expected] of listCases) {
      mocks.runLocalTriggersOperation.mockRejectedValueOnce(err)
      const h = renderTriggers(true)
      await waitFor(() => expect(h.result.current[field]).toBe(expected))
    }

    // 404 TRIGGER_NOT_FOUND refetches fresh list AND preserves mutationError across refetch.
    const deleted = await renderLoaded()
    mocks.runLocalTriggersOperation
      .mockRejectedValueOnce(classifiedApiError(404, "TRIGGER_NOT_FOUND"))
      .mockResolvedValueOnce({ triggers: [] })
    await act(async () => { expect(await deleted.result.current.remove("lt_build_1")).toBe(false) })
    await waitFor(() => expect(deleted.result.current.triggers).toEqual([]))
    expect(deleted.result.current.error).toBe("This trigger was removed. Reload to refresh the list.")

    // Mid-mutation 409 MACHINE_OFFLINE clears when list 200 OK or reconnect arrives.
    for (const mode of ["invalidate", "reconnect"] as const) {
      const h = await renderLoaded()
      mocks.runLocalTriggersOperation
        .mockRejectedValueOnce(classifiedApiError(409, "MACHINE_OFFLINE"))
        .mockResolvedValueOnce({ triggers: [sampleTrigger] })
      await act(async () => { expect(await h.result.current.setEnabled("lt_build_1", false)).toBe(false) })
      await waitFor(() => expect(h.result.current.machineOffline).toBe(true))
      if (mode === "invalidate") {
        await act(async () => { await h.client.invalidateQueries() })
      } else {
        h.rerender({ online: false, botActive: true })
        h.rerender({ online: true, botActive: true })
      }
      await waitFor(() => expect(h.result.current.machineOffline).toBe(false))
      expect(h.result.current.unavailable).toBeUndefined()
    }

    // Error during in-flight polling stops refetchInterval instead of looping on 429.
    const pollErr = await renderLoaded({ ...sampleTrigger, inFlight: true })
    mocks.runLocalTriggersOperation.mockRejectedValueOnce(classifiedApiError(429, "RATE_LIMITED"))
    await act(async () => { await pollErr.client.refetchQueries() })
    await waitFor(() =>
      expect(pollErr.result.current.error).toBe("Too many requests. Wait a moment and try again."),
    )
    expect(pollErr.client.getQueryCache().getAll()[0]?.state.status).toBe("error")

    const mutateFail = await renderLoaded()
    mocks.runLocalTriggersOperation.mockRejectedValueOnce(new Error("mutate_failed"))
    await act(async () => { expect(await mutateFail.result.current.setEnabled("lt_build_1", false)).toBe(false) })
    await waitFor(() =>
      expect(mutateFail.result.current.error).toBe("Could not confirm the change. Reload to refresh the list."),
    )
  })

  it("blocks enable and runNow while inactive, allows disable/delete, and clears BOT_INACTIVE cleanly", async () => {
    const inactiveNotice = "This bot is turned off. Activate it in My Bots to turn triggers on or run checks."
    const inFlightTrigger = { ...sampleTrigger, inFlight: true }
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [inFlightTrigger] })
    const inactive = renderTriggers(true, false)
    await waitFor(() => expect(inactive.result.current.triggers).toEqual([inFlightTrigger]))

    // Inactive bot blocks setEnabled(true) and runNow locally without calling the API.
    const callsAfterLoad = mocks.runLocalTriggersOperation.mock.calls.length
    await act(async () => {
      expect(await inactive.result.current.setEnabled("lt_build_1", true)).toBe(false)
      expect(await inactive.result.current.runNow("lt_build_1")).toBe(false)
    })
    expect(mocks.runLocalTriggersOperation).toHaveBeenCalledTimes(callsAfterLoad)

    // Inactive bot still allows setEnabled(false) and delete.
    const disabledTrigger = { ...sampleTrigger, enabled: false, running: false }
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [disabledTrigger] })
    await act(async () => {
      expect(await inactive.result.current.setEnabled("lt_build_1", false)).toBe(true)
    })
    await waitFor(() => expect(inactive.result.current.triggers).toEqual([disabledTrigger]))

    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [] })
    await act(async () => {
      expect(await inactive.result.current.remove("lt_build_1")).toBe(true)
    })
    await waitFor(() => expect(inactive.result.current.triggers).toEqual([]))

    // Stale-tab 409 BOT_INACTIVE surfaces plain-language error and clears on list success or active transition.
    for (const clearMode of ["list_success", "bot_active_change"] as const) {
      const stale = await renderLoaded(inFlightTrigger)
      mocks.runLocalTriggersOperation
        .mockRejectedValueOnce(classifiedApiError(409, "BOT_INACTIVE"))
        .mockResolvedValueOnce({ triggers: [sampleTrigger] })
      if (clearMode === "bot_active_change") {
        mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [sampleTrigger] })
      }
      await act(async () => {
        expect(await stale.result.current.runNow("lt_build_1")).toBe(false)
      })
      await waitFor(() => expect(stale.result.current.error).toBe(inactiveNotice))
      if (clearMode === "list_success") {
        await act(async () => { await stale.client.invalidateQueries() })
      } else {
        stale.rerender({ online: true, botActive: false })
        stale.rerender({ online: true, botActive: true })
      }
      await waitFor(() => expect(stale.result.current.error).toBeUndefined())
    }
  })

  it("refetches when botActive changes while online without duplicate mount or offline fetches", async () => {
    const staleInFlight: LocalTriggerSummary = { ...sampleTrigger, inFlight: true, running: true }
    const inactiveFresh: LocalTriggerSummary = {
      ...sampleTrigger,
      inFlight: false,
      running: false,
      nextRunAt: null,
    }
    const reactivatedFresh: LocalTriggerSummary = {
      ...sampleTrigger,
      inFlight: false,
      running: true,
      nextRunAt: "2026-12-29T12:15:00.000Z",
    }

    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [staleInFlight] })
    const rendered = renderTriggers(true, true)
    await waitFor(() => expect(rendered.result.current.triggers).toEqual([staleInFlight]))
    expect(mocks.runLocalTriggersOperation).toHaveBeenCalledTimes(1)

    // Same botActive rerender does not trigger a duplicate fetch.
    rendered.rerender({ online: true, botActive: true })
    expect(mocks.runLocalTriggersOperation).toHaveBeenCalledTimes(1)

    // active -> inactive while online refetches fresh triggers.
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [inactiveFresh] })
    rendered.rerender({ online: true, botActive: false })
    await waitFor(() => expect(rendered.result.current.triggers).toEqual([inactiveFresh]))
    expect(mocks.runLocalTriggersOperation).toHaveBeenCalledTimes(2)

    // inactive -> active while online refetches resumed triggers.
    mocks.runLocalTriggersOperation.mockResolvedValueOnce({ triggers: [reactivatedFresh] })
    rendered.rerender({ online: true, botActive: true })
    await waitFor(() => expect(rendered.result.current.triggers).toEqual([reactivatedFresh]))
    expect(mocks.runLocalTriggersOperation).toHaveBeenCalledTimes(3)

    // Going offline and changing botActive does not fetch while offline.
    rendered.rerender({ online: false, botActive: true })
    rendered.rerender({ online: false, botActive: false })
    expect(mocks.runLocalTriggersOperation).toHaveBeenCalledTimes(3)
  })
})
