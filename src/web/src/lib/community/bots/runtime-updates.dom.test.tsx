import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement, type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  updateRuntime: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}))

vi.mock("@/lib/alook-sdk", () => ({
  webSdk: {
    machines: {
      updateRuntime: mocks.updateRuntime,
    },
  },
}))

import { ApiError } from "@/lib/errors"
import { useTriggerRuntimeUpdate } from "./runtime-updates"

function mountHook() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(QueryClientProvider, { client }, children)
  return renderHook(() => useTriggerRuntimeUpdate(), { wrapper })
}

beforeEach(() => {
  mocks.updateRuntime.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
})

afterEach(() => {
  setLocale("en", { reload: false })
})

describe("useTriggerRuntimeUpdate", () => {
  it("localizes single and batch runtime update toasts in English and zh-CN", async () => {
    setLocale("zh-CN", { reload: false })
    const hook = mountHook()

    mocks.updateRuntime.mockResolvedValueOnce(undefined)
    await act(async () => {
      expect(await hook.result.current.triggerUpdate({ machineId: "m1", runtimeId: "codex" })).toBe(true)
    })
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      m.community_bots_runtime_update_requested({ runtime: m.community_bots_runtime_codex_auto() }),
    )

    mocks.updateRuntime.mockRejectedValueOnce("opaque-error")
    await act(async () => {
      expect(await hook.result.current.triggerUpdate({ machineId: "m1", runtimeId: "claude" })).toBe(false)
    })
    expect(mocks.toastError).toHaveBeenCalledWith(m.community_bots_runtime_update_start_failed())

    mocks.updateRuntime.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    await act(async () => {
      expect(await hook.result.current.triggerMachineUpdates("m1", ["claude", "codex"])).toBe(true)
    })
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      m.community_bots_runtime_update_batch_requested({ count: 2 }),
    )

    mocks.updateRuntime.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"))
    await act(async () => {
      expect(await hook.result.current.triggerMachineUpdates("m1", ["claude", "codex"])).toBe(false)
    })
    expect(mocks.toastError).toHaveBeenCalledWith(
      m.community_bots_runtime_update_batch_partial({ succeeded: 1, total: 2, failed: 1 }),
    )

    mocks.updateRuntime.mockRejectedValueOnce("fail-1").mockRejectedValueOnce("fail-2")
    await act(async () => {
      expect(await hook.result.current.triggerMachineUpdates("m1", ["claude", "codex"])).toBe(false)
    })
    expect(mocks.toastError).toHaveBeenCalledWith(m.community_bots_runtime_update_batch_failed())
  })

  it("maps runtime update domain error codes to localized messages", async () => {
    setLocale("en", { reload: false })
    const hook = mountHook()
    const cases: Array<[string, () => string]> = [
      ["daemon_upgrade_required", () => m.community_machines_err_daemon_upgrade()],
      ["machine_offline", () => m.community_machines_err_offline()],
      ["runtime_not_found", () => m.community_machines_err_runtime_not_found()],
      ["runtime_update_unsupported", () => m.community_machines_err_runtime_update_unsupported()],
      ["unsupported_runtime", () => m.community_machines_err_unsupported_runtime()],
    ]
    for (const [domainCode, expected] of cases) {
      mocks.toastError.mockClear()
      mocks.updateRuntime.mockRejectedValueOnce(
        new ApiError("raw", 409, undefined, undefined, { domainCode }),
      )
      await act(async () => {
        expect(await hook.result.current.triggerUpdate({ machineId: "m1", runtimeId: "claude" })).toBe(false)
      })
      expect(mocks.toastError).toHaveBeenCalledWith(expected())
    }
  })
})
