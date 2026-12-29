import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FORUM_ARCHIVE_TAG } from "@alook/shared"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { tid } from "@/lib/community/testids"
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
    const view = render(<ArchivedPostNotice inline canRestore={false} />)
    expect(view.getByTestId(tid.archivedPostNotice)).toHaveTextContent("Archived post")
    expect(view.queryByRole("button")).toBeNull()
    expect(view.queryByRole("dialog")).toBeNull()
  })

  it("opens ConfirmDialog, emits feature telemetry, restores on confirm, and surfaces errors", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const onRestore = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(undefined)

    render(<ArchivedPostNotice inline canRestore onRestore={onRestore} />)

    const pill = screen.getByTestId(tid.archivedPostRestorePill)
    expect(pill).toHaveTextContent("Archived post")

    fireEvent.click(pill)
    expect(await screen.findByText("Restore this post?")).toBeInTheDocument()
    expect(
      screen.getByText("This post is archived. Restore it to move it back to active posts."),
    ).toBeInTheDocument()

    // First confirm fails -> error alert renders and dialog remains open.
    fireEvent.click(screen.getByTestId(tid.archivedPostRestoreConfirm))
    expect(await screen.findByText("Failed to restore post")).toBeInTheDocument()
    expect(trackSpy).toHaveBeenCalledWith({
      kind: "feature",
      name: "feature.use",
      surface: "thread",
      target: "forum_post_restore",
    })

    // Second confirm succeeds -> dialog closes cleanly.
    fireEvent.click(screen.getByTestId(tid.archivedPostRestoreConfirm))
    await waitFor(() => expect(screen.queryByText("Restore this post?")).toBeNull())
    expect(onRestore).toHaveBeenCalledTimes(2)
  })

  it("supports standalone (non-inline) pill layout and closes ConfirmDialog via Cancel", async () => {
    const onRestore = vi.fn(async () => {})
    render(<ArchivedPostNotice canRestore onRestore={onRestore} />)

    fireEvent.click(screen.getByTestId(tid.archivedPostRestorePill))
    expect(await screen.findByText("Restore this post?")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByText("Restore this post?")).toBeNull())
    expect(onRestore).not.toHaveBeenCalled()
  })

  it("strips only the archived tag via useUpdatePostTags when confirming ArchivedForumPostNotice", async () => {
    mockMutateAsync.mockResolvedValue({ tags: ["roadmap"] })

    renderCommunity(
      <ArchivedForumPostNotice
        inline
        serverId="srv_1"
        forumChannelId="ch_forum"
        threadId="th_post"
        openerMessageId="msg_opener"
        previousTags={[FORUM_ARCHIVE_TAG, "roadmap"]}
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
          previousTags: [FORUM_ARCHIVE_TAG, "roadmap"],
          tags: ["roadmap"],
        }),
      ),
    )
  })

  it("falls back to a quiet non-clickable pill when forum opener metadata is missing", () => {
    const view = renderCommunity(
      <ArchivedForumPostNotice
        inline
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
