import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  underlyingSignOut: vi.fn(),
  resume: vi.fn(),
  suspend: vi.fn(),
  unregister: vi.fn(),
  readPending: vi.fn(),
  clearDesktop: vi.fn(),
  clearMobile: vi.fn(),
  clearDirectReply: vi.fn(),
  resetLiveActivityCache: vi.fn(),
  clearLiveStatus: vi.fn(),
  clearWeb: vi.fn(),
  clearUnreadBadge: vi.fn(),
  discardAllShareIn: vi.fn(),
  clearAllStoredDeviceAuth: vi.fn(),
  sessionViewer: vi.fn<() => string | null>(() => null),
}))

vi.mock("better-auth/react", () => ({
  createAuthClient: () => ({
    signIn: {},
    signUp: {},
    signOut: mocks.underlyingSignOut,
    useSession: vi.fn(),
  }),
}))

vi.mock("better-auth/client/plugins", () => ({
  emailOTPClient: vi.fn(() => ({})),
  lastLoginMethodClient: vi.fn((cfg: unknown) => ({ __plugin: "lastLoginMethodClient", cfg })),
}))

vi.mock("./auth-session", async () => {
  const actual = await vi.importActual<typeof import("./auth-session")>("./auth-session")
  return {
    ...actual,
    currentSessionViewer: mocks.sessionViewer,
  }
})

vi.mock("@/lib/community/notifications/web-system-notification", () => ({
  clearWebSystemNotificationsForViewer: mocks.clearWeb,
}))

vi.mock("@/lib/community/notifications/native-unread-badge", () => ({
  clearNativeUnreadBadge: mocks.clearUnreadBadge,
}))

vi.mock("@/lib/community/share-in/mobile-share-in", () => ({
  discardAllMobileShareIn: mocks.discardAllShareIn,
}))

vi.mock("@/lib/community/notifications/desktop-system-notification", () => ({
  clearDesktopSystemNotificationsForViewer: mocks.clearDesktop,
}))

vi.mock("@/lib/community/notifications/mobile-system-notification", () => ({
  clearMobileDirectReplyToken: mocks.clearDirectReply,
  clearMobileSystemNotificationsForViewer: mocks.clearMobile,
  readPendingMobileSystemNotificationUnregistration: mocks.readPending,
  resetMobileLiveActivityTokenSyncCache: mocks.resetLiveActivityCache,
  resumeMobileSystemNotificationRegistration: mocks.resume,
  suspendMobileSystemNotificationRegistration: mocks.suspend,
  unregisterCurrentMobileSystemNotification: mocks.unregister,
}))

vi.mock("@/lib/community/notifications/mobile-live-status-sync", () => ({
  clearMobileLiveStatus: mocks.clearLiveStatus,
}))

vi.mock("@/lib/owner-auth/device-auth", () => ({
  clearAllStoredDeviceAuth: mocks.clearAllStoredDeviceAuth,
}))

import { PUSH_INSTALLATION_ID_HEADER } from "@/lib/community/notifications/notification-device-schema"
import { signOut } from "./auth-client"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.unregister.mockResolvedValue(undefined)
  mocks.clearDesktop.mockResolvedValue(undefined)
  mocks.clearMobile.mockResolvedValue(undefined)
  mocks.clearDirectReply.mockResolvedValue(undefined)
  mocks.clearLiveStatus.mockResolvedValue(undefined)
  mocks.clearWeb.mockResolvedValue(undefined)
  mocks.clearUnreadBadge.mockResolvedValue(undefined)
  mocks.discardAllShareIn.mockResolvedValue(undefined)
  mocks.clearAllStoredDeviceAuth.mockResolvedValue(undefined)
  mocks.sessionViewer.mockReturnValue(null)
  mocks.readPending.mockReturnValue(null)
  mocks.underlyingSignOut.mockResolvedValue({ data: null, error: null })
})

describe("auth client sign out", () => {
  it("deletes the mobile installation before clearing the old session", async () => {
    const calls: string[] = []
    mocks.unregister.mockImplementation(async () => { calls.push("delete") })
    mocks.underlyingSignOut.mockImplementation(async () => {
      calls.push("sign-out")
      return { data: null, error: null }
    })

    await signOut()
    expect(calls).toEqual(["delete", "sign-out"])
    expect(mocks.suspend).toHaveBeenCalledOnce()
    expect(mocks.resume).not.toHaveBeenCalled()
    expect(mocks.clearUnreadBadge).toHaveBeenCalledOnce()
    expect(mocks.discardAllShareIn).toHaveBeenCalledOnce()
  })

  it("keeps logout best-effort when mobile cleanup is unavailable", async () => {
    mocks.unregister.mockRejectedValue(new Error("native unavailable"))
    await expect(signOut()).resolves.toEqual({ data: null, error: null })
    expect(mocks.underlyingSignOut).toHaveBeenCalledOnce()
    expect(mocks.resume).not.toHaveBeenCalled()
  })

  it("resumes mobile registration when sign out returns an error", async () => {
    const result = { data: null, error: { message: "auth failed" } }
    mocks.underlyingSignOut.mockResolvedValue(result)

    await expect(signOut()).resolves.toBe(result)
    expect(mocks.resume).toHaveBeenCalledOnce()
  })

  it("resumes mobile registration when sign out throws", async () => {
    const error = new Error("auth failed")
    mocks.underlyingSignOut.mockRejectedValue(error)

    await expect(signOut()).rejects.toBe(error)
    expect(mocks.resume).toHaveBeenCalledOnce()
  })
  it("preserves both SDK option positions while using the logout transport", async () => {
    const onSuccess = vi.fn()
    await signOut({ fetchOptions: { onSuccess } }, { headers: { "x-request-id": "fixture" } })
    const options = mocks.underlyingSignOut.mock.calls[0][0].fetchOptions
    expect(options.onSuccess).toBe(onSuccess)
    expect(options.headers).toEqual({ "x-request-id": "fixture" })
    expect(options.customFetchImpl).toBeTypeOf("function")
  })

  it("forwards the mobile installation header on sign-out even after a pre-signout DELETE failure", async () => {
    mocks.unregister.mockRejectedValueOnce(new Error("transient 503"))
    mocks.readPending.mockReturnValueOnce({ installationId: "123e4567-e89b-42d3-a456-426614174000", queuedAt: Date.now() })
    await signOut(undefined, { headers: { "x-request-id": "fixture" } })
    const options = mocks.underlyingSignOut.mock.calls[0][0].fetchOptions
    expect(options.headers).toEqual({
      "x-request-id": "fixture",
      [PUSH_INSTALLATION_ID_HEADER]: "123e4567-e89b-42d3-a456-426614174000",
    })
  })

  it("clears desktop, mobile, and web notifications for the active viewer on sign-out", async () => {
    mocks.sessionViewer.mockReturnValueOnce("viewer_1")
    await signOut()
    expect(mocks.clearDesktop).toHaveBeenCalledWith("viewer_1")
    expect(mocks.clearMobile).toHaveBeenCalledWith("viewer_1")
    expect(mocks.clearWeb).toHaveBeenCalledWith("viewer_1")
    expect(mocks.clearDirectReply).toHaveBeenCalledOnce()
    expect(mocks.resetLiveActivityCache).toHaveBeenCalledOnce()
    expect(mocks.clearLiveStatus).toHaveBeenCalledWith("viewer_1")
  })

  it("expires alook_ft on successful sign-out only", async () => {
    const cookieWrites: string[] = []
    vi.stubGlobal("document", {
      get cookie() { return cookieWrites.at(-1) ?? "alook_ft=existing" },
      set cookie(value: string) { cookieWrites.push(value) },
    })
    try {
      mocks.underlyingSignOut.mockResolvedValueOnce({ data: null, error: { message: "failed" } })
      await signOut()
      expect(cookieWrites).toEqual([])

      await signOut()
      expect(cookieWrites).toContain("alook_ft=; Path=/; Max-Age=0; SameSite=Lax")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("releases the session sign-out lease before awaiting stored device auth cleanup", async () => {
    let resolveClear!: () => void
    const clearPromise = new Promise<void>((resolve) => { resolveClear = resolve })
    mocks.clearAllStoredDeviceAuth.mockReturnValueOnce(clearPromise)
    const transport = await import("./session-transport")
    const sessionFetch = transport.sessionFetch(vi.fn(async () => new Response("ok")))

    const pendingSignOut = signOut()
    await vi.waitFor(() => expect(mocks.clearAllStoredDeviceAuth).toHaveBeenCalledOnce())
    // While clearAllStoredDeviceAuth is still pending, the session transport lease MUST already be released
    // so BetterAuth's post-signOut /get-session refetch is never aborted with AbortError.
    await expect(sessionFetch("/api/auth/get-session")).resolves.toBeInstanceOf(Response)

    resolveClear()
    await expect(pendingSignOut).resolves.toEqual({ data: null, error: null })
  })

})
