import * as msg from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  desktop: false,
  tauri: false,
  tauriInvoke: vi.fn(),
}))

vi.mock("@alook/shared", async (importOriginal) => {
  const original = await importOriginal<typeof import("@alook/shared")>()
  return {
    ...original,
    isDesktop: () => mocks.desktop,
    isTauri: () => mocks.tauri,
    tauriInvoke: (...args: unknown[]) => mocks.tauriInvoke(...args),
  }
})

import {
  pairLocalDaemon,
  resetDesktopLocalDaemonForTest,
  startLocalDaemon,
} from "./desktop-local-daemon"

describe("desktop-local-daemon localized error messages", () => {
  afterEach(() => {
    mocks.desktop = false
    mocks.tauri = false
    mocks.tauriInvoke.mockReset()
    resetDesktopLocalDaemonForTest()
    setLocale("en", { reload: false })
  })

  it("localizes unsupported-client, invalid-token, and non-Error failure messages", async () => {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      mocks.desktop = false
      mocks.tauri = false

      const startUnsupported = await startLocalDaemon("cm_1")
      expect(startUnsupported.message).toBe(
        msg.community_onboarding_desktop_local_reconnect_unavailable(),
      )

      const pairUnsupported = await pairLocalDaemon("cmt_valid")
      expect(pairUnsupported.message).toBe(
        msg.community_onboarding_desktop_local_pair_unavailable(),
      )

      mocks.desktop = true
      mocks.tauri = true

      const invalidToken = await pairLocalDaemon("invalid_prefix")
      expect(invalidToken.message).toBe(
        msg.community_onboarding_desktop_invalid_pair_token(),
      )

      mocks.tauriInvoke.mockRejectedValueOnce(42)
      const unknownStartError = await startLocalDaemon("cm_1")
      expect(unknownStartError.message).toBe(
        msg.community_onboarding_desktop_local_reconnect_failed(),
      )

      mocks.tauriInvoke.mockRejectedValueOnce("Custom reconnect string")
      const stringStartError = await startLocalDaemon("cm_1")
      expect(stringStartError.message).toBe("Custom reconnect string")

      mocks.tauriInvoke.mockResolvedValueOnce({
        status: "failed",
        success: false,
        busy: false,
        errorCode: "pair_timeout",
        message: "Raw English timeout",
      })
      const codedPairResult = await pairLocalDaemon("cmt_valid")
      expect(codedPairResult.errorCode).toBe("pair_timeout")
      expect(codedPairResult.message).toBe(msg.errors_ipc_pair_timeout())

      mocks.tauriInvoke.mockResolvedValueOnce({
        status: "failed",
        success: false,
        busy: false,
        message: "Legacy N-1 pair failure",
      })
      const legacyPairResult = await pairLocalDaemon("cmt_valid")
      expect(legacyPairResult.errorCode).toBeUndefined()
      expect(legacyPairResult.message).toBe("Legacy N-1 pair failure")

      mocks.tauriInvoke.mockRejectedValueOnce({
        code: "data_dir_unavailable",
        message: "Alook local data folder is unavailable.",
      })
      const structuredStartErr = await startLocalDaemon("cm_1")
      expect(structuredStartErr.errorCode).toBe("data_dir_unavailable")
      expect(structuredStartErr.message).toBe(msg.errors_ipc_data_dir_unavailable())

      mocks.tauriInvoke.mockRejectedValueOnce({
        code: "account_switched",
        message: "Active account changed",
      })
      const structuredPairErr = await pairLocalDaemon("cmt_valid")
      expect(structuredPairErr.errorCode).toBe("account_switched")
      expect(structuredPairErr.message).toBe(msg.errors_ipc_account_switched())
    }
  })
})
