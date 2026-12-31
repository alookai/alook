import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import {
  DAEMON_UPDATE_TIMEOUT_MS,
  beginMachineUpdates,
  clearMachineUpdates,
  getMachineUpdateSnapshot,
  settleMachineUpdates,
  useMachineUpdateSync,
} from "./machine-update-status-events"

describe("useMachineUpdateSync localized timeout", () => {
  afterEach(() => {
    vi.useRealTimers()
    setLocale("en", { reload: false })
  })

  it("emits localized timeout copy when an accepted update exceeds the timeout window", () => {
    vi.useFakeTimers()
    setLocale("zh-CN", { reload: false })
    const queryClient = new QueryClient()
    const onFailure = vi.fn()
    const requestId = beginMachineUpdates(queryClient, [{ id: "cm_timeout_1", daemonVersion: "0.1.114" }])
    settleMachineUpdates(queryClient, requestId, ["cm_timeout_1"], [])

    const { unmount } = renderHook(() =>
      useMachineUpdateSync(
        queryClient,
        [{ id: "cm_timeout_1", daemonVersion: "0.1.114" }],
        "0.1.115",
        { enabled: true, onFailure },
      ),
    )

    act(() => {
      vi.advanceTimersByTime(DAEMON_UPDATE_TIMEOUT_MS + 1_000)
    })

    const expected = m.community_machines_update_err_timeout()
    expect(getMachineUpdateSnapshot(queryClient).get("cm_timeout_1")).toMatchObject({
      phase: "failed",
      reason: expected,
    })
    expect(onFailure).toHaveBeenCalledWith("cm_timeout_1", expected, true)
    unmount()
    clearMachineUpdates(queryClient)
  })
})
