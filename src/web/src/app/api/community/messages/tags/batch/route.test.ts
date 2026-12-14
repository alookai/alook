import { beforeEach, describe, expect, it, vi } from "vitest"
import { createJsonRequest } from "@/test/api-route-harness"

const { mockRequireMessageSurfaceAccess, mockGetMessagesByIdsInScope, mockListTagsForMessages } = vi.hoisted(() => ({
  mockRequireMessageSurfaceAccess: vi.fn(),
  mockGetMessagesByIdsInScope: vi.fn(),
  mockListTagsForMessages: vi.fn(),
}))

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb())
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth({ userId: "user_1" }))
vi.mock("@/lib/community/server/permissions.server", () => ({ requireMessageSurfaceAccess: mockRequireMessageSurfaceAccess }))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityMessage: { getMessagesByIdsInScope: mockGetMessagesByIdsInScope },
  communityMessageTag: { listTagsForMessages: mockListTagsForMessages },
}))

import { POST } from "./route"

describe("POST /api/community/messages/tags/batch", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRequireMessageSurfaceAccess.mockResolvedValue({ ok: true })
    mockGetMessagesByIdsInScope.mockResolvedValue([{ id: "message_1" }])
    mockListTagsForMessages.mockResolvedValue([{ messageId: "message_1", tag: "bug" }])
  })

  it("reads tags only for message ids selected inside the authorized channel scope", async () => {
    const response = await POST(createJsonRequest("/api/community/messages/tags/batch", "POST", { channelId: "forum_1", messageIds: ["message_1", "foreign_message"] }))

    expect(response.status).toBe(200)
    expect(mockGetMessagesByIdsInScope).toHaveBeenCalledWith(expect.anything(), ["message_1", "foreign_message"], { channelId: "forum_1" })
    expect(mockListTagsForMessages).toHaveBeenCalledWith(expect.anything(), ["message_1"])
  })
})
