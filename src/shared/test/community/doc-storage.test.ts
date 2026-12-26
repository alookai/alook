import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/db/exports";

const mockCommAccessBatch = vi.fn();
const mockSurfaceAccessBatch = vi.fn();
vi.mock("../../src/community/permissions", () => ({
  requireMessageSurfaceAccessBatch: (...a: unknown[]) => mockSurfaceAccessBatch(...a),
  requireMessageSurfaceCommunicationAccessBatch: (...a: unknown[]) => mockCommAccessBatch(...a),
}));

const q = vi.hoisted(() => ({
  user: { getUsersByIdsInternal: vi.fn() },
  communityPage: { getReadablePage: vi.fn(), getReadableResource: vi.fn(), listReadablePageChannels: vi.fn() },
  communityFriendship: { isBlocked: vi.fn() },
  communityUserProfile: { resolveHiddenBotIds: vi.fn(), resolveHiddenBotServerIds: vi.fn() },
  communityBan: { findBannedServerIds: vi.fn() },
}));
vi.mock("../../src/db/exports", () => ({ queries: q }));

import {
  isDocBackedPageType,
  isStatefulPageType,
  resolveDocAccess,
  resolvePageCreatorBot,
  resolvePageInteractiveAccess,
  writeDocToR2,
  type DocStorageBucket,
} from "../../src/community/doc-storage";

const VALID_DASH_JSON = JSON.stringify({
  description: "Weekly KPI pulse",
  datasets: {
    rev: {
      columns: [{ key: "month", label: "Month" }, { key: "mrr", label: "MRR", type: "currency" }],
      rows: [["Jan", 10000], ["Feb", 12500]],
    },
  },
  widgets: [{ id: "k1", type: "metric", title: "MRR", dataset: "rev", value: "mrr", compare: "previous" }],
});

const DASH_ROW = {
  id: "pg_dash_1", artifactId: "dsh_1", archiveAttachmentId: "att_1", ownerUserId: "owner_1", botId: "bot_1",
  publicShareToken: null, type: "dashboard", title: "Revenue Pulse", createdAt: "2026-12-26T00:00:00.000Z",
  channelId: "ch_1", channelServerId: "srv_1", channelType: "text", sourceMessageEmbeds: null,
  sourceAuthorId: "bot_1", sourceAuthorIsBot: true, sourceAuthorOwnerUserId: "owner_1",
};
const OWNER = { kind: "human" as const, userId: "owner_1" };
const OWNER_BOT = { kind: "bot" as const, userId: "bot_1", ownerUserId: "owner_1" };
const VIEWER = { kind: "human" as const, userId: "member_1" };

describe("dashboard doc-storage predicates, validation, and access locks", () => {
  const db = {} as Database;

  beforeEach(() => {
    vi.resetAllMocks();
    mockCommAccessBatch.mockResolvedValue(new Map([["ch_1", { ok: true }]]));
    mockSurfaceAccessBatch.mockResolvedValue(new Map([["ch_1", { ok: true }]]));
    q.communityFriendship.isBlocked.mockResolvedValue(false);
    q.communityUserProfile.resolveHiddenBotIds.mockResolvedValue(new Set<string>());
    q.communityUserProfile.resolveHiddenBotServerIds.mockResolvedValue(new Set<string>());
    q.communityBan.findBannedServerIds.mockResolvedValue(new Set<string>());
    q.communityPage.getReadablePage.mockResolvedValue(DASH_ROW);
    q.user.getUsersByIdsInternal.mockResolvedValue([
      { id: "bot_1", name: "Cecilia", isBot: true, deletedAt: null, ownerUserId: "owner_1" },
    ]);
  });

  it("classifies dashboard as both stateful and doc-backed", () => {
    expect(isStatefulPageType("dashboard")).toBe(true);
    expect(isStatefulPageType("page")).toBe(true);
    expect(isStatefulPageType("docs")).toBe(false);
    expect(isDocBackedPageType("dashboard")).toBe(true);
    expect(isDocBackedPageType("docs")).toBe(true);
    expect(isDocBackedPageType("slides")).toBe(true);
    expect(isDocBackedPageType("page")).toBe(false);
  });

  it("validates dashboard JSON in writeDocToR2, stores application/json, and computes KPI excerpt", async () => {
    const put = vi.fn(async () => ({ etag: "etag_dash_1" }));
    const bucket = { get: vi.fn(), head: vi.fn(), put, delete: vi.fn() } as unknown as DocStorageBucket;
    const env = { COMMUNITY_MEDIA: bucket };
    const base = { pageId: "pg_dash_1", ownerUserId: "owner_1", updatedBy: "bot_1", type: "dashboard" as const };
    expect(await writeDocToR2(env, { ...base, markdown: "{not-json", title: "Broken" })).toEqual({
      ok: false, status: 400, error: "Dashboard file is not valid JSON.",
    });
    expect(put).not.toHaveBeenCalled();
    const ok = await writeDocToR2(env, { ...base, markdown: VALID_DASH_JSON, title: "   " });
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.title).toBe("Untitled dashboard");
    expect(ok.excerpt).toContain("MRR:");
    expect(put).toHaveBeenCalledWith(
      "docs/pg_dash_1/content.md",
      expect.any(Uint8Array),
      expect.objectContaining({
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: expect.objectContaining({ title: "Untitled dashboard", excerpt: ok.excerpt }),
      }),
    );
  });

  it("locks dashboard interactive state writes and doc edits strictly to owner and owner bot", async () => {
    const ownerInt = await resolvePageInteractiveAccess(db, "pg_dash_1", OWNER, "msg_1");
    expect(ownerInt?.canWrite).toBe(true);
    expect(ownerInt?.canManageShare).toBe(true);
    const botInt = await resolvePageInteractiveAccess(db, "pg_dash_1", OWNER_BOT, "msg_1");
    expect(botInt?.canWrite).toBe(true);
    expect(botInt?.canManageShare).toBe(false);
    const viewerInt = await resolvePageInteractiveAccess(db, "pg_dash_1", VIEWER, "msg_1");
    expect(viewerInt?.canWrite).toBe(false);
    expect(viewerInt?.writableChannels).toHaveLength(1);
    expect((await resolveDocAccess(db, "pg_dash_1", OWNER, "msg_1"))?.canEdit).toBe(true);
    expect((await resolveDocAccess(db, "pg_dash_1", OWNER_BOT, "msg_1"))?.canEdit).toBe(true);
    expect((await resolveDocAccess(db, "pg_dash_1", VIEWER, "msg_1"))?.canEdit).toBe(false);
  });

  it("allows dashboard owner and authorized channel viewer to resolve creator bot", async () => {
    const ownerAccess = await resolvePageInteractiveAccess(db, "pg_dash_1", OWNER, "msg_1");
    expect(await resolvePageCreatorBot(db, ownerAccess!, "owner_1")).toEqual({ id: "bot_1", name: "Cecilia" });
    const viewerAccess = await resolvePageInteractiveAccess(db, "pg_dash_1", VIEWER, "msg_1");
    expect(viewerAccess?.canWrite).toBe(false);
    expect(await resolvePageCreatorBot(db, viewerAccess!, "member_1")).toEqual({ id: "bot_1", name: "Cecilia" });
  });

  it("denies dashboard creator bot resolution for blocked, hidden, or non-member viewers", async () => {
    const viewerAccess = await resolvePageInteractiveAccess(db, "pg_dash_1", VIEWER, "msg_1");
    q.communityFriendship.isBlocked.mockResolvedValueOnce(true);
    expect(await resolvePageCreatorBot(db, viewerAccess!, "member_1")).toBeNull();
    q.communityUserProfile.resolveHiddenBotServerIds.mockResolvedValueOnce(new Set(["srv_1"]));
    expect(await resolvePageCreatorBot(db, viewerAccess!, "member_1")).toBeNull();
    expect(await resolvePageCreatorBot(db, { ...viewerAccess!, writableChannels: [] }, "outsider_1")).toBeNull();
  });
});
