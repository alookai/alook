import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FORUM_ARCHIVE_TAG } from "@alook/shared"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import * as apiClient from "@/lib/api/client"
import { tid } from "@/lib/community/testids"
import { ApiError } from "@/lib/errors"
import { renderCommunity } from "@/test/community-owner-harness"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { ArchivedForumPostNotice, ArchivedPostNotice } from "./archived-post-notice"

const mockMutateAsync = vi.fn()

vi.mock("@/hooks/community/mutations/forum", () => ({
  useUpdatePostTags: () => ({ mutateAsync: mockMutateAsync }),
}))

describe("ArchivedPostNotice & ArchivedForumPostNotice", () => {
  beforeEach(() => {
    mockMutateAsync.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("renders a quiet non-clickable pill when the viewer cannot restore the post", () => {
    const view = render(<ArchivedPostNotice canRestore={false} />)
    expect(view.getByTestId(tid.archivedPostNotice)).toHaveTextContent("Archived post")
    expect(view.queryByRole("button")).toBeNull()
    expect(view.queryByRole("dialog")).toBeNull()
  })

  it("opens ConfirmDialog, surfaces ApiError via toastApiError, tracks valid telemetry on success", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const toastSpy = vi.spyOn(apiClient, "toastApiError").mockImplementation(() => {})
    const apiErr = new ApiError("Only post authors or admins can restore posts", 403)
    const onRestore = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(apiErr)
      .mockResolvedValueOnce(undefined)

    render(<ArchivedPostNotice canRestore onRestore={onRestore} />)

    const pill = screen.getByTestId(tid.archivedPostRestorePill)
    expect(pill).toHaveTextContent("Archived post")
    expect(pill).toHaveClass("bg-popover", "hover:bg-muted")
    expect(pill).not.toHaveClass("dark:hover:bg-accent")

    // Open and dismiss via Cancel -> no restore call and no telemetry.
    fireEvent.click(pill)
    expect(await screen.findByText("Restore this post?")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByText("Restore this post?")).toBeNull())
    expect(onRestore).not.toHaveBeenCalled()

    // Reopen and confirm: first attempt fails with ApiError -> toastApiError + inline message, 0 analytics events.
    fireEvent.click(pill)
    expect(
      await screen.findByText("This post is archived. Restore it to move it back to active posts."),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByTestId(tid.archivedPostRestoreConfirm))
    expect(await screen.findByText("Only post authors or admins can restore posts")).toBeInTheDocument()
    expect(toastSpy).toHaveBeenCalledWith(apiErr, "Failed to restore post")
    expect(trackSpy).not.toHaveBeenCalled()

    // Second confirm succeeds -> valid analytics event emitted once and dialog closes cleanly.
    fireEvent.click(screen.getByTestId(tid.archivedPostRestoreConfirm))
    await waitFor(() => expect(screen.queryByText("Restore this post?")).toBeNull())
    expect(onRestore).toHaveBeenCalledTimes(2)
    expect(trackSpy).toHaveBeenCalledTimes(1)
    const emittedEvent = trackSpy.mock.calls[0]?.[0]
    expect(emittedEvent).toEqual({
      kind: "feature",
      name: "feature.use",
      surface: "thread",
      target: "forum_post_restore",
    })
    expect(parseAnalyticsEvent(emittedEvent)).not.toBeNull()
  })

  it("guards against same-frame double-click on Confirm with a synchronous restoringRef", async () => {
    const pending = Promise.withResolvers<void>()
    const onRestore = vi.fn(() => pending.promise)

    render(<ArchivedPostNotice canRestore onRestore={onRestore} />)

    fireEvent.click(screen.getByTestId(tid.archivedPostRestorePill))
    const confirmBtn = await screen.findByTestId(tid.archivedPostRestoreConfirm)
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)

    expect(onRestore).toHaveBeenCalledTimes(1)
    pending.resolve()
    await waitFor(() => expect(screen.queryByText("Restore this post?")).toBeNull())
  })

  it("uses atomic removeTag via useUpdatePostTags even when previousTags is empty or unhydrated", async () => {
    mockMutateAsync.mockResolvedValue({ tags: ["bug", "roadmap"] })

    renderCommunity(
      <ArchivedForumPostNotice
        serverId="srv_1"
        forumChannelId="ch_forum"
        threadId="th_post"
        openerMessageId="msg_opener"
        previousTags={[]}
        canRestore
      />,
    )

    fireEvent.click(screen.getByTestId(tid.archivedPostRestorePill))
    fireEvent.click(await screen.findByTestId(tid.archivedPostRestoreConfirm))

    await waitFor(() =>
      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          serverId: "srv_1",
          forumChannelId: "ch_forum",
          threadId: "th_post",
          openerMessageId: "msg_opener",
          removeTag: FORUM_ARCHIVE_TAG,
        }),
      ),
    )
    expect(mockMutateAsync.mock.calls[0]?.[0]).not.toHaveProperty("tags")
  })

  it("falls back to a quiet non-clickable pill when forum opener metadata is missing", () => {
    const view = renderCommunity(
      <ArchivedForumPostNotice
        serverId="srv_1"
        forumChannelId="ch_forum"
        threadId="th_post"
        openerMessageId={null}
        canRestore
      />,
    )
    expect(view.getByTestId(tid.archivedPostNotice)).toHaveTextContent("Archived post")
    expect(view.queryByTestId(tid.archivedPostRestorePill)).toBeNull()
  })
})
