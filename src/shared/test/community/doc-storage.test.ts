import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/db/exports";

const mockCommAccessBatch = vi.fn();
vi.mock("../../src/community/permissions", () => ({
  requireMessageSurfaceAccessBatch: vi.fn(),
  requireMessageSurfaceCommunicationAccessBatch: (...a: unknown[]) => mockCommAccessBatch(...a),
}));

const q = vi.hoisted(() => ({
  communityPage: { getReadablePage: vi.fn(), getReadableResource: vi.fn(), listReadablePageChannels: vi.fn() },
}));
vi.mock("../../src/db/exports", () => ({ queries: q }));

import { resolveDocAccess, resolvePageInteractiveAccess, writeDocToR2, type DocStorageBucket } from "../../src/community/doc-storage";

const VALID_DASH_JSON = JSON.stringify({
  datasets: {
    rev: { columns: [{ key: "m", label: "M" }, { key: "mrr", label: "MRR", type: "currency" }], rows: [["Jan", 10000], ["Feb", 12500]] },
  },
  widgets: [{ id: "k1", type: "metric", title: "MRR", dataset: "rev", value: "mrr", compareBy: "m" }],
});
const DASH_ROW = {
  id: "pg_dash_1", artifactId: "dsh_1", archiveAttachmentId: "att_1", ownerUserId: "owner_1", botId: "bot_1",
  publicShareToken: null, type: "dashboard", title: "Revenue Pulse", createdAt: "2026-12-26T00:00:00.000Z",
  channelId: "ch_1", channelServerId: "srv_1", channelType: "text", sourceMessageEmbeds: null,
  sourceAuthorId: "bot_1", sourceAuthorIsBot: true, sourceAuthorOwnerUserId: "owner_1",
};

describe("dashboard doc-storage validation and edit lock", () => {
  const db = {} as Database;
  beforeEach(() => {
    vi.resetAllMocks();
    mockCommAccessBatch.mockResolvedValue(new Map([["ch_1", { ok: true }]]));
    q.communityPage.getReadablePage.mockResolvedValue(DASH_ROW);
  });

  it("validates dashboard JSON in writeDocToR2, stores application/json, and computes KPI excerpt", async () => {
    const put = vi.fn(async () => ({ etag: "etag_dash_1" }));
    const bucket = { get: vi.fn(), head: vi.fn(), put, delete: vi.fn() } as unknown as DocStorageBucket;
    const base = { pageId: "pg_dash_1", ownerUserId: "owner_1", updatedBy: "bot_1", type: "dashboard" as const };
    expect(await writeDocToR2({ COMMUNITY_MEDIA: bucket }, { ...base, markdown: "{not-json", title: "Broken" }))
      .toEqual({ ok: false, status: 400, error: "Dashboard file is not valid JSON." });
    expect(put).not.toHaveBeenCalled();
    const ok = await writeDocToR2({ COMMUNITY_MEDIA: bucket }, { ...base, markdown: VALID_DASH_JSON, title: "   " });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.title).toBe("Untitled dashboard");
    expect(ok.excerpt).toContain("MRR:");
    expect(put).toHaveBeenCalledWith("docs/pg_dash_1/content.md", expect.any(Uint8Array), expect.objectContaining({
      httpMetadata: { contentType: "application/json; charset=utf-8" },
      customMetadata: expect.objectContaining({ title: "Untitled dashboard", excerpt: ok.excerpt }),
    }));
  });

  it("locks dashboard doc edits to owner/ownerBot and denies interactive state access", async () => {
    const owner = { kind: "human" as const, userId: "owner_1" };
    const bot = { kind: "bot" as const, userId: "bot_1", ownerUserId: "owner_1" };
    const viewer = { kind: "human" as const, userId: "member_1" };
    expect((await resolveDocAccess(db, "pg_dash_1", owner, "msg_1"))?.canEdit).toBe(true);
    expect((await resolveDocAccess(db, "pg_dash_1", bot, "msg_1"))?.canEdit).toBe(true);
    expect((await resolveDocAccess(db, "pg_dash_1", viewer, "msg_1"))?.canEdit).toBe(false);
    expect(await resolvePageInteractiveAccess(db, "pg_dash_1", owner, "msg_1")).toBeNull();
  });
});
