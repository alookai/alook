import { describe, it, expect, vi, beforeEach } from "vitest";
import { createJsonRequest } from "@/test/api-route-harness";

const { mockGetChannel, mockGetChannelForMember, mockGetMember, mockUnpinMessage, mockFanOut } = vi.hoisted(() => ({
  mockGetChannel: vi.fn(),
  mockGetChannelForMember: vi.fn(),
  mockGetMember: vi.fn(),
  mockUnpinMessage: vi.fn(),
  mockFanOut: vi.fn(),
}));

vi.mock("@/lib/db", async () => (await import("@/test/api-route-harness")).mockRouteDb());
vi.mock("@/lib/middleware/auth", async () => (await import("@/test/api-route-harness")).mockHumanAuth({ env: {} }));
vi.mock("@/lib/community/server/fanout.server", () => ({ fanOutToChannel: mockFanOut }));
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityChannel: { getChannel: mockGetChannel, getChannelForMember: mockGetChannelForMember },
  communityMember: { getMember: mockGetMember },
  communityPin: { unpinMessage: mockUnpinMessage },
}));

import { DELETE } from "./route";

const delReq = () => createJsonRequest("/api/community/channels/c1/pins/m1", "DELETE");
const ctx = { params: { id: "c1", messageId: "m1" } } as any;

describe("DELETE /api/community/channels/[id]/pins/[messageId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetChannel.mockResolvedValue({ id: "c1", serverId: "s1", type: "text" });
    mockGetChannelForMember.mockResolvedValue({ id: "c1", serverId: "s1", type: "text" });
    mockGetMember.mockResolvedValue({ userId: "u1", role: "admin" });
    mockUnpinMessage.mockResolvedValue(undefined);
    mockFanOut.mockResolvedValue(undefined);
  });

  it("unpins a message and returns 204", async () => {
    const res = await DELETE(delReq(), ctx);
    expect(res.status).toBe(204);
    expect(mockUnpinMessage).toHaveBeenCalledWith(expect.anything(), { channelId: "c1", messageId: "m1" });
    expect(mockFanOut).toHaveBeenCalled();
  });

  it("returns 404 when the channel does not exist", async () => {
    mockGetChannel.mockResolvedValue(null);
    const res = await DELETE(delReq(), ctx);
    expect(res.status).toBe(404);
    expect(mockUnpinMessage).not.toHaveBeenCalled();
  });

  it("unpins a message in a forum top-level (phase2 forum≡thread write-guard reversal — forum is now a message-bearing surface)", async () => {
    mockGetChannel.mockResolvedValue({ id: "c1", serverId: "s1", type: "forum" });
    const res = await DELETE(delReq(), ctx);
    expect(res.status).toBe(204);
    expect(mockUnpinMessage).toHaveBeenCalledWith(expect.anything(), { channelId: "c1", messageId: "m1" });
  });

  it("returns 400 in a DM (governance model does not fit)", async () => {
    mockGetChannel.mockResolvedValue({ id: "c1", serverId: null, type: "dm" });
    const res = await DELETE(delReq(), ctx);
    expect(res.status).toBe(400);
    expect(mockUnpinMessage).not.toHaveBeenCalled();
  });

  it("returns 403 when the caller is not a server admin", async () => {
    mockGetMember.mockResolvedValue({ userId: "u1", role: "member" });
    const res = await DELETE(delReq(), ctx);
    expect(res.status).toBe(403);
    expect(mockUnpinMessage).not.toHaveBeenCalled();
  });

  it("rejects inaccessible channels before admin checks, writes or fanout", async () => {
    mockGetChannelForMember.mockResolvedValue(null);
    const res = await DELETE(delReq(), ctx);
    expect(res.status).toBe(403);
    expect(mockGetChannelForMember).toHaveBeenCalledWith(expect.anything(), "c1", "u1");
    expect(mockGetMember).not.toHaveBeenCalled();
    expect(mockUnpinMessage).not.toHaveBeenCalled();
    expect(mockFanOut).not.toHaveBeenCalled();
  });

  it("retains missing path parameter errors without writes or fanout", async () => {
    expect((await DELETE(delReq(), { params: { id: "c1" } })).status).toBe(400);
    expect(mockUnpinMessage).not.toHaveBeenCalled();
    expect(mockFanOut).not.toHaveBeenCalled();
  });
});
