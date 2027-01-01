import { describe, expect, it, vi } from "vitest"
import { webInternalTransport, webSdk } from "./alook-sdk"

vi.mock("@/lib/api/client", () => ({ apiFetch: vi.fn(async () => ({ ok: true })) }))

describe("webSdk", () => {
  it("delegates domain requests through apiFetch, guards GET method, and uses cookie raw transport", async () => {
    const { apiFetch } = await import("@/lib/api/client")
    const mockFetch = vi.fn(async () => new Response("{}", { status: 200 }))
    vi.stubGlobal("fetch", mockFetch)
    try {
      await webSdk.me.getProfile()
      await webSdk.me.getProfile({ method: "POST" })
      await webSdk.bots.listTasks()
      await webSdk.machines.list("observations")
      await webSdk.schedule.listEvents({ from: "2026-01-01", to: "2026-01-02" })
      await webInternalTransport.submitUserFeedback({ text: "Crisp!" })
      await webInternalTransport.getLatestUserFeedbackReply()
      await webInternalTransport.updateUserFeedbackReplyState({ id: "fb_1", action: "read" })
      await webInternalTransport.updateUserFeedbackReplyState({ id: "fb_1", action: "dismiss" })
      await webSdk.me.requestAccountDeletionCodeRaw()
      expect(apiFetch).toHaveBeenCalledWith("/api/community/users/me/profile", undefined)
      expect(apiFetch).toHaveBeenCalledWith("/api/community/users/me/profile", { method: "GET" })
      expect(apiFetch).toHaveBeenCalledWith("/api/community/bots/tasks", undefined)
      expect(apiFetch).toHaveBeenCalledWith("/api/community/machines?view=observations", {})
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/community/schedule/events?from=2026-01-01&to=2026-01-02",
        {},
      )
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/community/platform/user-feedback",
        { method: "POST", body: JSON.stringify({ text: "Crisp!" }) },
      )
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/community/platform/user-feedback/latest-reply",
        undefined,
      )
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/community/platform/user-feedback/reply-state",
        { method: "POST", body: JSON.stringify({ id: "fb_1", action: "read" }) },
      )
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/community/platform/user-feedback/reply-state",
        { method: "POST", body: JSON.stringify({ id: "fb_1", action: "dismiss" }) },
      )
      expect(mockFetch).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
