import { describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { ApiError } from "@/lib/errors"
import type { ComputerPermissionsController, ComputerPermissionsStatus } from "@/lib/computer-permissions"
import { useComputerPermissions } from "./use-computer-permissions"

const initialStatus: ComputerPermissionsStatus = {
  supported: true,
  accessibility: "denied",
  screenRecording: "denied",
  helperBundled: true,
}

describe("useComputerPermissions classified error copy", () => {
  it("hides raw internal errors behind fallbacks on refresh, openSystemSettings, and confirmReset", async () => {
    const controller: ComputerPermissionsController = {
      getStatus: vi.fn().mockRejectedValue(new Error("tccutil failed at /usr/bin/tccutil")),
      openSystemSettings: vi.fn().mockRejectedValue(new Error("osascript stderr trace")),
      resetPermissions: vi.fn().mockRejectedValue(new Error("sqlite3 lock error")),
    }
    const { result } = renderHook(() => useComputerPermissions({ controller, initialStatus }))

    await act(async () => { await result.current.refresh() })
    expect(result.current.error).toBe("Couldn't check macOS permissions.")

    await act(async () => { await result.current.openSystemSettings("accessibility") })
    expect(result.current.error).toBe("Couldn't open System Settings.")

    await act(async () => { await result.current.confirmReset() })
    expect(result.current.error).toBe("Couldn't reset macOS permissions.")
  })

  it("preserves classified ApiError copy when controller rejects with an ApiError", async () => {
    const timeoutErr = new ApiError("Request timed out.", 0, undefined, undefined, {
      kind: "timeout",
      code: "timeout",
      retryable: true,
      isJson: false,
    })
    const controller: ComputerPermissionsController = {
      getStatus: vi.fn().mockRejectedValue(timeoutErr),
      openSystemSettings: vi.fn().mockResolvedValue(undefined),
      resetPermissions: vi.fn().mockResolvedValue(initialStatus),
    }
    const { result } = renderHook(() => useComputerPermissions({ controller }))

    await waitFor(() => expect(result.current.error).toBe("Request timed out."))
  })
})
