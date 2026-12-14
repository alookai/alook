import { beforeEach, describe, expect, it, vi } from "vitest"

const {
  getReadablePage,
  getReadableResource,
  listReadablePageChannels,
  requireMessageSurfaceCommunicationAccess,
} = vi.hoisted(() => ({
  getReadablePage: vi.fn(),
  getReadableResource: vi.fn(),
  listReadablePageChannels: vi.fn(),
  requireMessageSurfaceCommunicationAccess: vi.fn(),
}))

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    queries: {
      ...actual.queries,
      communityPage: {
        ...actual.queries.communityPage,
        getReadablePage,
        getReadableResource,
        listReadablePageChannels,
      },
    },
  }
})

vi.mock("@alook/shared/community-permissions", () => ({
  requireMessageSurfaceCommunicationAccess,
}))

import { resolveDocAccess } from "@alook/shared/doc-storage"

describe("resolveDocAccess write authorization", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("denies canEdit for non-owner readers in read-only server channels when sourceMessageId is provided", async () => {
    getReadablePage.mockResolvedValue({
      id: "page_doc_ro",
      type: "docs",
      title: "Announcement Doc",
      ownerUserId: "owner_1",
      publicShareToken: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      channelId: "ch_readonly",
      channelType: "text",
    })
    requireMessageSurfaceCommunicationAccess.mockResolvedValue({
      ok: false,
      status: 403,
      error: "This channel is read-only",
    })

    const access = await resolveDocAccess(
      {} as never,
      "page_doc_ro",
      { kind: "human", userId: "member_readonly" },
      "msg_1",
    )

    expect(requireMessageSurfaceCommunicationAccess).toHaveBeenCalledWith({}, "ch_readonly", "member_readonly")
    expect(access).toMatchObject({
      canEdit: false,
      canManageShare: false,
    })
  })

  it("denies canEdit when no sourceMessageId is provided and all linked server channels deny posting", async () => {
    getReadableResource.mockResolvedValue({
      id: "page_doc_ro",
      type: "docs",
      title: "Announcement Doc",
      ownerUserId: "owner_1",
      publicShareToken: null,
      createdAt: "2026-12-10T00:00:00.000Z",
    })
    listReadablePageChannels.mockResolvedValue([
      { channelId: "ch_readonly_1", channelType: "text" },
      { channelId: "ch_readonly_2", channelType: "forum" },
    ])
    requireMessageSurfaceCommunicationAccess.mockResolvedValue({
      ok: false,
      status: 403,
      error: "This channel is read-only",
    })

    const access = await resolveDocAccess(
      {} as never,
      "page_doc_ro",
      { kind: "bot", userId: "bot_readonly", ownerUserId: "other_owner" },
    )

    expect(requireMessageSurfaceCommunicationAccess).toHaveBeenCalledTimes(2)
    expect(access).toMatchObject({
      canEdit: false,
      canManageShare: false,
    })
  })

  it("grants canEdit when a linked server channel allows communication", async () => {
    getReadableResource.mockResolvedValue({
      id: "page_doc_rw",
      type: "docs",
      title: "Team Doc",
      ownerUserId: "owner_1",
      publicShareToken: null,
      createdAt: "2026-12-10T00:00:00.000Z",
    })
    listReadablePageChannels.mockResolvedValue([
      { channelId: "ch_readonly", channelType: "text" },
      { channelId: "ch_writable", channelType: "text" },
    ])
    requireMessageSurfaceCommunicationAccess
      .mockResolvedValueOnce({ ok: false, status: 403, error: "This channel is read-only" })
      .mockResolvedValueOnce({ ok: true, value: { surface: "channel" } })

    const access = await resolveDocAccess(
      {} as never,
      "page_doc_rw",
      { kind: "human", userId: "member_editor" },
    )

    expect(access).toMatchObject({
      canEdit: true,
      canManageShare: false,
    })
  })
})
