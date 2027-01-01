import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it, vi } from "vitest"
import { toast } from "sonner"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import * as clipboard from "@/lib/clipboard"
import * as openArtifact from "@/lib/community/media/open-artifact"
import { usePageSharePopover } from "./use-page-share-popover"

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}))

afterEach(() => {
  setLocale("en", { reload: false })
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe("usePageSharePopover", () => {
  it("falls back to localized error messages for non-Error load, update, and clipboard failures", async () => {
    setLocale("zh-CN", { reload: false })
    vi.spyOn(openArtifact, "fetchPageShareState").mockRejectedValueOnce("load_err")
    const updateSpy = vi.spyOn(openArtifact, "updatePageShareState")
      .mockRejectedValueOnce("update_err")
      .mockResolvedValueOnce({ canManage: true, publicAccess: true, shareUrl: "https://alook.ai/p/1" })
    vi.spyOn(clipboard, "copyTextToClipboard").mockRejectedValueOnce(new Error("denied"))

    const { result } = renderHook(() => usePageSharePopover("pg_1"))

    act(() => {
      result.current.handleOpenChange(true)
    })
    await waitFor(() => expect(result.current.error).toBe(m.community_pages_share_load_error()))

    await act(async () => {
      await result.current.handleToggle(true)
    })
    expect(result.current.error).toBe(m.community_pages_share_update_error())
    expect(toast.error).toHaveBeenCalledWith(m.community_pages_share_update_error())

    await act(async () => {
      await result.current.handleToggle(true)
    })
    expect(toast).toHaveBeenCalledWith(m.community_pages_share_public_enabled())
    expect(updateSpy).toHaveBeenCalledTimes(2)

    await act(async () => {
      await result.current.handleCopy()
    })
    expect(toast.error).toHaveBeenCalledWith(m.community_pages_share_copy_error())
  })

  it("localizes coded API errors via PAGES_ERROR_MAP without leaking raw English", async () => {
    const { ApiError } = await import("@/lib/errors")
    setLocale("zh-CN", { reload: false })
    vi.spyOn(openArtifact, "fetchPageShareState").mockRejectedValueOnce(
      new ApiError("Page not found", 404, undefined, "/api/community/pages/pg_1/share", {
        domainCode: "page_not_found",
      }),
    )
    vi.spyOn(openArtifact, "updatePageShareState").mockRejectedValueOnce(
      new ApiError("rate limited", 429, undefined, "/api/community/pages/pg_1/share", {
        domainCode: "rate_limited",
      }),
    )

    const { result } = renderHook(() => usePageSharePopover("pg_1"))

    act(() => {
      result.current.handleOpenChange(true)
    })
    await waitFor(() => expect(result.current.error).toBe(m.community_pages_err_not_found()))

    await act(async () => {
      await result.current.handleToggle(true)
    })
    expect(result.current.error).toBe(m.errors_core_rate_limited())
    expect(toast.error).toHaveBeenCalledWith(m.errors_core_rate_limited())
  })
})
