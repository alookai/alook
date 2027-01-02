import { getTableConfig } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queries } from "../../src/db/exports";
import { communityPageWriter } from "../../src/db/page-schema";
import { createMigratedDb } from "../helpers/migrated-db";
import { assertNoBusinessTableScans, type BoundQuery, queryPlan } from "../helpers/query-plan";
import {
  createAttachment,
  getBotAttachableAttachmentById,
  getOwnedAttachmentById,
  getReadableAttachmentById,
} from "../../src/db/queries/community/attachment";
import {
  getPageCapacitySummary,
  isPageEntitlementLimitError,
} from "../../src/db/queries/product-plan";
import { isMessagePageConflict } from "../../src/db/queries/community/message";
import { softDeleteMessage } from "../../src/db/queries/community/message-delete";
import { resolveDocAccess, resolvePageCreatorBot, resolvePageInteractiveAccess } from "../../src/community/doc-storage";
import {
  issuePageViewer,
  issuePublicPageViewer,
  proxyPageLiveKv,
  syncPageHostPublicShare,
} from "../../src/community/page-viewer";
import { dispatchBotPrivateInboxEvent } from "../../src/community/bot-private-inbox-dispatch";
import { enqueuePrivateInboxEvent } from "../../src/db/queries/community/bot-private-inbox";
import { hasSharedDmOrGroupDm } from "../../src/db/queries/community/dm";
import {
  canHumanSharePageToChannel,
  createPage,
  deleteOwnedPage,
  getOwnedPage,
  getPageByPublicShareToken,
  getReadableAndOwnedPage,
  getReadablePage,
  getReadableResource,
  grantPageWriter,
  isExplicitPageWriter,
  listByMessageIds,
  listOwnedPages,
  listPageWriters,
  listReadablePageChannels,
  pageBindingStatement,
  publicShareTokenHash,
  revokePageWriter,
  setPagePublicShareToken,
  updateOwnedStaticPage,
  updatePageTitle,
} from "../../src/db/queries/community/page";

describe("Page ownership, bindings, and public share", () => {
  let store: ReturnType<typeof createMigratedDb>;
  let reads: BoundQuery[];
  beforeEach(() => {
    reads = [];
    store = createMigratedDb({ logQuery(sql, params) { reads.push({ sql, params }); } });
    const { sqlite } = store;
    for (const id of ["owner", "bot", "sibling-bot", "reader", "outsider"]) {
      const isBot = id === "bot" || id === "sibling-bot";
      sqlite.prepare('INSERT INTO user (id,name,email,"createdAt","updatedAt","isBot","ownerUserId") VALUES (?,?,?,?,?,?,?)')
        .run(id, id, `${id}@example.invalid`, "now", "now", isBot ? 1 : 0, isBot ? "owner" : null);
    }
    sqlite.exec(`
      INSERT INTO community_server (id,name,owner_id,created_at) VALUES ('server','server','owner','now');
      INSERT INTO community_server_member (id,server_id,user_id,role,joined_at) VALUES
        ('owner-member','server','owner','owner','now'),('reader-member','server','reader','member','now'),('bot-member','server','bot','member','now');
      INSERT INTO community_category (id,server_id,name,private,creator_id) VALUES ('private','server','private',1,'owner');
      INSERT INTO community_channel (id,server_id,type,category_id,creator_id,created_at) VALUES
        ('public','server','text',NULL,'owner','now'),('private-channel','server','text','private','owner','now'),
        ('thread','server','thread',NULL,'owner','now'),('dm',NULL,'dm',NULL,NULL,'now');
      UPDATE community_channel SET parent_channel_id='private-channel' WHERE id='thread';
      INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES
        ('private-reader','private-channel','reader','access','now'),('dm-reader','dm','reader','access','now'),('dm-bot','dm','bot','access','now');
      INSERT INTO community_message (id,channel_id,author_id,content,type,seq,created_at) VALUES
        ('public-message','public','bot','Page','default',1,'now'),('private-message','thread','bot','Page','default',1,'now'),
        ('dm-message','dm','bot','Page','default',1,'now');
    `);
  });
  afterEach(() => store?.sqlite.close());

  const binding = (id = "page", messageId = "public-message", authorId = "bot") => ({ id, messageId, authorId });
  async function resource(id = "page") {
    const archive = await createAttachment(store.db, { uploaderId: "bot", r2Key: `attachments/${id}.zip`, filename: "page.zip", contentType: "application/zip", size: 128 });
    return createPage(store.db, { id, artifactId: `art_${id}`, archiveAttachmentId: archive.id, ownerUserId: "owner", botId: "bot", type: "page", title: "Test", createdAt: "now" });
  }

  it("stores a Page owned by ownerUserId, shares household access with sibling bots, and links only the author's messages", async () => {
    const created = await resource();
    expect(created).toMatchObject({ id: "page", ownerUserId: "owner", botId: "bot", publicShareToken: null });
    await expect(getReadableResource(store.db, "page", "owner")).resolves.not.toBeNull();
    await expect(getReadableResource(store.db, "page", "bot")).resolves.not.toBeNull();
    await expect(getReadableResource(store.db, "page", "sibling-bot")).resolves.not.toBeNull();
    await expect(getReadableResource(store.db, "page", "reader")).resolves.toBeNull();
    await pageBindingStatement(store.db, binding());
    await expect(getReadablePage(store.db, "page", "reader")).resolves.toMatchObject({ messageId: "public-message", channelId: "public", ownerUserId: "owner", botId: "bot", sourceBotId: "bot" });
    expect(() => pageBindingStatement(store.db, binding()).run()).toThrow(/UNIQUE/);
    expect(() => pageBindingStatement(store.db, binding("page", "private-message", "owner")).run()).toThrow(/NOT NULL/);
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM community_message_page").get()).toEqual({ n: 1 });
  });

  it("forwards one live resource, requires an exact opening source when ambiguous, and retains other associations", async () => {
    await resource();
    await pageBindingStatement(store.db, binding());
    await pageBindingStatement(store.db, binding("page", "private-message"));
    await expect(getReadableResource(store.db, "page", "reader")).resolves.toMatchObject({ artifactId: "art_page" });
    await expect(getReadablePage(store.db, "page", "reader")).resolves.toBeNull();
    await expect(getReadablePage(store.db, "page", "reader", "public-message")).resolves.toMatchObject({ channelId: "public" });
    await expect(getReadablePage(store.db, "page", "reader", "dm-message")).resolves.toBeNull();
    store.sqlite.prepare("DELETE FROM community_message WHERE id=?").run("public-message");
    await expect(getReadableResource(store.db, "page", "reader")).resolves.not.toBeNull();
    await expect(getReadablePage(store.db, "page", "reader", "public-message")).resolves.toBeNull();
    store.sqlite.prepare("DELETE FROM community_message WHERE id=?").run("private-message");
    await expect(getReadableResource(store.db, "page", "reader")).resolves.toBeNull();
    await expect(getReadableResource(store.db, "page", "owner")).resolves.not.toBeNull();
    await expect(getReadableResource(store.db, "page", "bot")).resolves.not.toBeNull();
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM community_page").get()).toEqual({ n: 1 });
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM community_attachment").get()).toEqual({ n: 1 });
  });

  it("enforces atomic DM-only share boundary and server-link revocation in pageBindingStatement", async () => {
    // 1. Server-channel binding allows non-owner sharing, and fails closed atomically on
    //    concurrent membership or server-channel link revocation.
    await resource(); await pageBindingStatement(store.db, binding());
    store.sqlite.prepare(
      'INSERT INTO user (id,name,email,"createdAt","updatedAt","isBot","ownerUserId") VALUES (?,?,?,?,?,?,?)',
    ).run("forwarder", "forwarder", "forwarder@invalid", "now", "now", 1, "reader");
    store.sqlite.prepare(
      "INSERT INTO community_server_member(id,server_id,user_id,role,joined_at)"
      + " VALUES ('forwarder-member','server','forwarder','member','now')",
    ).run();
    await expect(canHumanSharePageToChannel(store.db, "page", "forwarder", "dm")).resolves.toBe(true);
    const pendingSrv = pageBindingStatement(store.db, {
      ...binding("page", "forwarded-message", "forwarder"),
      targetChannelId: "dm",
    });
    const writeSrv = store.sqlite.transaction(() => {
      store.sqlite.prepare(
        "INSERT INTO community_message(id,channel_id,author_id,content,type,seq,created_at)"
        + " VALUES ('forwarded-message','dm','forwarder','','default',2,'now')",
      ).run();
      pendingSrv.run();
    });
    store.sqlite.prepare("DELETE FROM community_server_member WHERE id='forwarder-member'").run();
    expect(writeSrv).toThrow(/NOT NULL/);
    store.sqlite.prepare(
      "INSERT INTO community_server_member(id,server_id,user_id,role,joined_at)"
      + " VALUES ('forwarder-member','server','forwarder','member','now')",
    ).run();
    // Concurrent soft-delete of the server-channel binding also fails closed atomically.
    store.sqlite.prepare("UPDATE community_message SET deleted_at = 'now' WHERE id = 'public-message'").run();
    expect(writeSrv).toThrow(/NOT NULL/);
    store.sqlite.prepare("UPDATE community_message SET deleted_at = NULL WHERE id = 'public-message'").run();
    writeSrv();
    await expect(getReadablePage(store.db, "page", "reader", "forwarded-message")).resolves.toMatchObject({
      artifactId: "art_page",
      sourceBotId: "forwarder",
      channelId: "dm",
    });

    // 2. 1:1 DM-only private Page blocks outward sharing (targetChannelId != dm), allows same 1:1 DM,
    //    allows outward once publicShareToken is set, and fails closed on concurrent token revocation.
    await resource("dm-only");
    await pageBindingStatement(store.db, binding("dm-only", "dm-message"));
    await expect(canHumanSharePageToChannel(store.db, "dm-only", "reader", "public")).resolves.toBe(false);
    await expect(canHumanSharePageToChannel(store.db, "dm-only", "reader", "dm")).resolves.toBe(true);

    const pendingOutward = pageBindingStatement(store.db, {
      ...binding("dm-only", "reader-outward", "reader"),
      targetChannelId: "public",
    });
    const writeOutward = store.sqlite.transaction(() => {
      store.sqlite.prepare(
        "INSERT INTO community_message(id,channel_id,author_id,content,type,seq,created_at)"
        + " VALUES ('reader-outward','public','reader','','default',3,'now')",
      ).run();
      pendingOutward.run();
    });
    expect(writeOutward).toThrow(/NOT NULL/);

    const pendingSameDm = pageBindingStatement(store.db, {
      ...binding("dm-only", "reader-same-dm", "reader"),
      targetChannelId: "dm",
    });
    store.sqlite.transaction(() => {
      store.sqlite.prepare(
        "INSERT INTO community_message(id,channel_id,author_id,content,type,seq,created_at)"
        + " VALUES ('reader-same-dm','dm','reader','','default',3,'now')",
      ).run();
      pendingSameDm.run();
    })();

    await setPagePublicShareToken(store.db, "dm-only", "owner", "pub-tok-dm-only");
    writeOutward();

    const pendingRevoked = pageBindingStatement(store.db, {
      ...binding("dm-only", "reader-revoked", "reader"),
      targetChannelId: "public",
    });
    await setPagePublicShareToken(store.db, "dm-only", "owner", null);
    store.sqlite.prepare("DELETE FROM community_message_page WHERE message_id = 'reader-outward'").run();
    const writeRevoked = store.sqlite.transaction(() => {
      store.sqlite.prepare(
        "INSERT INTO community_message(id,channel_id,author_id,content,type,seq,created_at)"
        + " VALUES ('reader-revoked','public','reader','','default',4,'now')",
      ).run();
      pendingRevoked.run();
    });
    expect(writeRevoked).toThrow(/NOT NULL/);
  });

  it("inherits private parent access and revokes after membership, account or source deletion", async () => {
    await resource("private-page");
    await pageBindingStatement(store.db, binding("private-page", "private-message"));
    await expect(getReadablePage(store.db, "private-page", "reader")).resolves.not.toBeNull();
    store.sqlite.prepare("DELETE FROM community_channel_member WHERE id=?").run("private-reader");
    await expect(getReadablePage(store.db, "private-page", "reader")).resolves.toBeNull();
    await expect(getReadablePage(store.db, "private-page", "owner")).resolves.not.toBeNull();
    store.sqlite.prepare('UPDATE user SET "deletedAt"=? WHERE id=?').run("now", "owner");
    await expect(getReadablePage(store.db, "private-page", "owner")).resolves.toBeNull();
    store.sqlite.prepare("DELETE FROM community_message WHERE id=?").run("private-message");
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM community_page").get()).toEqual({ n: 1 });
  });

  it("denies blocked DMs and uses resource-key searches with unrelated data present", async () => {
    await resource("dm-page");
    await pageBindingStatement(store.db, binding("dm-page", "dm-message"));
    await expect(getReadablePage(store.db, "dm-page", "reader")).resolves.not.toBeNull();
    store.sqlite.prepare("INSERT INTO community_friendship (id,requester_id,addressee_id,status,created_at,updated_at) VALUES ('block','reader','bot','blocked','now','now')").run();
    await expect(getReadablePage(store.db, "dm-page", "reader")).resolves.toBeNull();
    store.sqlite.exec("UPDATE product_plan_entitlement SET value_json='2000' WHERE plan_id='free' AND entitlement_key='pages.max';");
    store.sqlite.exec("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000) INSERT INTO community_message(id,channel_id,author_id,content,type,seq,created_at) SELECT 'noise-'||x,'public','bot','','default',x+1,'now' FROM n;");
    store.sqlite.exec("INSERT INTO community_attachment(id,uploader_id,r2_key,filename,content_type,size,created_at) SELECT 'noise-archive-'||seq,'bot',id,'page.zip','application/zip',128,'now' FROM community_message WHERE channel_id='public' AND seq>1;");
    store.sqlite.exec("INSERT INTO community_page(id,artifact_id,archive_attachment_id,owner_user_id,bot_id,type,title,created_at) SELECT 'noise-page-'||seq,'noise-art-'||seq,'noise-archive-'||seq,'owner','bot','page','Noise','now' FROM community_message WHERE channel_id='public' AND seq>1;");
    reads = [];
    await getReadablePage(store.db, "dm-page", "reader");
    await getReadableResource(store.db, "dm-page", "reader");
    expect(reads).toHaveLength(2);
    for (const query of reads) {
      assertNoBusinessTableScans(store.sqlite, query);
      expect(queryPlan(store.sqlite, query).some(row => /SEARCH community_page USING INDEX/.test(row.detail))).toBe(true);
    }
  });

  it("manages public share tokens with owner-only control and indexed lookup", async () => {
    await resource();
    const tokenA = "A".repeat(43);
    const tokenB = "B".repeat(43);
    await expect(setPagePublicShareToken(store.db, "page", "reader", tokenA)).resolves.toBeNull();
    const enabled = await setPagePublicShareToken(store.db, "page", "owner", tokenA);
    expect(enabled).toEqual({ id: "page", artifactId: "art_page", publicShareToken: tokenA });
    const idempotent = await setPagePublicShareToken(store.db, "page", "owner", tokenB);
    expect(idempotent?.publicShareToken).toBe(tokenA);
    reads = [];
    const byToken = await getPageByPublicShareToken(store.db, tokenA);
    expect(byToken).toMatchObject({ id: "page", ownerUserId: "owner", publicShareToken: tokenA });
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
    expect(queryPlan(store.sqlite, reads[0]!).some(row => /uq_community_page_public_share_token/.test(row.detail))).toBe(true);
    expect(await publicShareTokenHash(tokenA)).toMatch(/^[0-9a-f]{24}$/);
    expect(await publicShareTokenHash(tokenA)).not.toBe(await publicShareTokenHash(tokenB));

    const disabled = await setPagePublicShareToken(store.db, "page", "owner", null);
    expect(disabled).toEqual({ id: "page", artifactId: "art_page", publicShareToken: null });
    await expect(getPageByPublicShareToken(store.db, tokenA)).resolves.toBeNull();

    await setPagePublicShareToken(store.db, "page", "owner", tokenB);
    await expect(getPageByPublicShareToken(store.db, tokenA)).resolves.toBeNull();
    await expect(getPageByPublicShareToken(store.db, tokenB)).resolves.toMatchObject({ id: "page", publicShareToken: tokenB });
    store.sqlite.prepare('UPDATE user SET "deletedAt"=? WHERE id=?').run("now", "owner");
    await expect(getPageByPublicShareToken(store.db, tokenB)).resolves.toBeNull();
  });

  it("lists only the owner's resources with total, bounded pagination and indexed message counts", async () => {
    for (const id of ["page-a", "page-b", "page-c"]) await resource(id);
    await pageBindingStatement(store.db, binding("page-a")); await pageBindingStatement(store.db, binding("page-a", "private-message"));
    store.sqlite.prepare('INSERT INTO user(id,name,email,"createdAt","updatedAt","isBot","ownerUserId") VALUES (?,?,?,?,?,?,?)').run("other-owner", "OtherOwner", "other-owner@invalid", "now", "now", 0, null);
    store.sqlite.prepare('INSERT INTO user(id,name,email,"createdAt","updatedAt","isBot","ownerUserId") VALUES (?,?,?,?,?,?,?)').run("other-bot", "Other", "other@invalid", "now", "now", 1, "other-owner");
    store.sqlite.exec("UPDATE product_plan_entitlement SET value_json='2000' WHERE plan_id='free' AND entitlement_key='pages.max';");
    store.sqlite.exec("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000) INSERT INTO community_attachment(id,uploader_id,r2_key,filename,content_type,size,created_at) SELECT 'other-archive-'||x,'other-bot','other-key-'||x,'page.zip','application/zip',128,'now' FROM n;");
    store.sqlite.exec("INSERT INTO community_page(id,artifact_id,archive_attachment_id,owner_user_id,bot_id,type,title,created_at) SELECT 'other-page-'||id,'other-art-'||id,id,'other-owner','other-bot','page','Other','now' FROM community_attachment WHERE uploader_id='other-bot';");
    reads = [];
    const first = await listOwnedPages(store.db, "owner", { limit: 2 });
    expect(first.total).toBe(3); expect(first.pages.map(page => [page.id, page.messageCount, page.botId])).toEqual([["page-c", 0, "bot"], ["page-b", 0, "bot"]]);
    const last = await listOwnedPages(store.db, "owner", { limit: 2, cursor: first.nextCursor });
    expect(last.pages.map(page => [page.id, page.messageCount])).toEqual([["page-a", 2]]); expect(last.nextCursor).toBeUndefined();
    await expect(listOwnedPages(store.db, "reader")).resolves.toMatchObject({ total: 0, pages: [] });
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
    expect(queryPlan(store.sqlite, reads[1]!).some(row => /idx_community_page_owner_user_id/.test(row.detail))).toBe(true);
  });

  it("deletes only the owner's resource and immediately revokes every linked viewer", async () => {
    await resource(); await pageBindingStatement(store.db, binding()); await pageBindingStatement(store.db, binding("page", "private-message"));
    await expect(getOwnedPage(store.db, "page", "reader")).resolves.toBeNull();
    await expect(deleteOwnedPage(store.db, "page", "reader")).resolves.toBeNull();
    await expect(getOwnedPage(store.db, "page", "owner")).resolves.toMatchObject({ id: "page", ownerUserId: "owner" });
    reads = []; await expect(deleteOwnedPage(store.db, "page", "owner")).resolves.toEqual({ id: "page" });
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM community_message_page").get()).toEqual({ n: 0 });
    await expect(getReadablePage(store.db, "page", "reader", "public-message")).resolves.toBeNull();
    await expect(getReadableResource(store.db, "art_page", "reader", "artifactId")).resolves.toBeNull();
    await expect(deleteOwnedPage(store.db, "page", "owner")).resolves.toBeNull();
  });

  it("retains owner's Page with bot_id=NULL when creator bot is deleted, and cascades only when owner is deleted", async () => {
    await resource(); await pageBindingStatement(store.db, binding());
    expect(() => store.sqlite.prepare("DELETE FROM community_attachment WHERE uploader_id='bot'").run()).toThrow(/FOREIGN KEY/);
    store.sqlite.prepare("DELETE FROM user WHERE id='bot'").run();
    const afterBotDelete = store.sqlite.prepare("SELECT id, owner_user_id, bot_id FROM community_page WHERE id='page'").get() as { id: string; owner_user_id: string; bot_id: string | null };
    expect(afterBotDelete).toEqual({ id: "page", owner_user_id: "owner", bot_id: null });
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM community_attachment").get()).toEqual({ n: 1 });
    await expect(getOwnedAttachmentById(store.db, (store.sqlite.prepare("SELECT id FROM community_attachment").get() as { id: string }).id, "bot")).resolves.toBeNull();
    store.sqlite.prepare("DELETE FROM community_server WHERE id='server'").run();
    store.sqlite.prepare("DELETE FROM user WHERE id='sibling-bot'").run();
    store.sqlite.prepare("DELETE FROM user WHERE id='owner'").run();
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM community_page").get()).toEqual({ n: 0 });
    expect(store.sqlite.prepare("SELECT count(*) AS n FROM community_message_page").get()).toEqual({ n: 0 });
  });

  it("reads owned Page archives only for their active uploader", async () => {
    const uploaded = await createAttachment(store.db, {
      uploaderId: "bot",
      r2Key: "attachments/page.zip",
      filename: "page.zip",
      contentType: "application/zip",
      size: 128,
    });
    reads = [];
    await expect(getOwnedAttachmentById(store.db, uploaded.id, "bot")).resolves.toMatchObject({ id: uploaded.id, uploaderId: "bot" });
    await expect(getOwnedAttachmentById(store.db, uploaded.id, "reader")).resolves.toBeNull();
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
    store.sqlite.prepare('UPDATE user SET "deletedAt"=? WHERE id=?').run("now", "bot");
    await expect(getOwnedAttachmentById(store.db, uploaded.id, "bot")).resolves.toBeNull();
  });

  it("enforces per-owner hidden Page quotas across Free (8), Studio (32), House (64), sibling bots, deletes, downgrades, and idempotent retries", async () => {
    const createForBot = async (id: string, botId = "bot") => {
      const archive = await createAttachment(store.db, { uploaderId: botId, r2Key: `attachments/${id}.zip`, filename: "page.zip", contentType: "application/zip", size: 128 });
      return createPage(store.db, { id, artifactId: `art_${id}`, archiveAttachmentId: archive.id, ownerUserId: "owner", botId, type: "page", title: id, createdAt: "now" });
    };

    expect(await getPageCapacitySummary(store.db, "owner")).toEqual({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
      limit: 8,
      ownedCount: 0,
    });

    for (let i = 1; i <= 7; i++) await createForBot(`free-${i}`);
    await createForBot("free-8", "sibling-bot");

    reads = [];
    expect(await getPageCapacitySummary(store.db, "owner")).toMatchObject({ plan: { id: "free" }, limit: 8, ownedCount: 8 });
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);

    let freeOverflow: unknown;
    try { await createForBot("free-9"); } catch (error) { freeOverflow = error; }
    expect(isPageEntitlementLimitError(freeOverflow)).toBe(true);

    let siblingOverflow: unknown;
    try { await createForBot("free-9-sibling", "sibling-bot"); } catch (error) { siblingOverflow = error; }
    expect(isPageEntitlementLimitError(siblingOverflow)).toBe(true);

    const existingArchive = store.sqlite.prepare("SELECT archive_attachment_id AS id FROM community_page WHERE id='free-1'").get() as { id: string };
    await expect(createPage(store.db, {
      id: "free-1", artifactId: "art_free-1", archiveAttachmentId: existingArchive.id, ownerUserId: "owner", botId: "bot", type: "page", title: "free-1", createdAt: "now",
    })).resolves.toMatchObject({ id: "free-1" });

    await expect(deleteOwnedPage(store.db, "free-8", "owner")).resolves.toEqual({ id: "free-8" });
    await expect(createForBot("free-replacement")).resolves.toMatchObject({ id: "free-replacement" });

    store.sqlite.prepare("INSERT INTO user_product_plan (user_id, plan_id) VALUES ('owner', 'studio')").run();
    expect(await getPageCapacitySummary(store.db, "owner")).toMatchObject({ plan: { id: "studio" }, limit: 32, ownedCount: 8 });
    for (let i = 9; i <= 32; i++) await createForBot(`studio-${i}`);
    let studioOverflow: unknown;
    try { await createForBot("studio-33"); } catch (error) { studioOverflow = error; }
    expect(isPageEntitlementLimitError(studioOverflow)).toBe(true);

    store.sqlite.prepare("UPDATE user_product_plan SET plan_id='free' WHERE user_id='owner'").run();
    expect(await getPageCapacitySummary(store.db, "owner")).toMatchObject({ plan: { id: "free" }, limit: 8, ownedCount: 32 });
    let downgradedOverflow: unknown;
    try { await createForBot("after-downgrade"); } catch (error) { downgradedOverflow = error; }
    expect(isPageEntitlementLimitError(downgradedOverflow)).toBe(true);
    await expect(getReadableResource(store.db, "studio-32", "owner")).resolves.not.toBeNull();

    store.sqlite.prepare("UPDATE user_product_plan SET plan_id='house', is_founder=1 WHERE user_id='owner'").run();
    expect(await getPageCapacitySummary(store.db, "owner")).toMatchObject({ plan: { id: "house" }, isFounder: true, limit: 64, ownedCount: 32 });
    for (let i = 33; i <= 64; i++) await createForBot(`house-${i}`);
    let houseOverflow: unknown;
    try { await createForBot("house-65"); } catch (error) { houseOverflow = error; }
    expect(isPageEntitlementLimitError(houseOverflow)).toBe(true);
  });

  it("lists readable channels for a Doc and updates only docs titles with indexed plans", async () => {
    const docArchive = await createAttachment(store.db, {
      uploaderId: "bot", r2Key: "attachments/doc-1.md", filename: "spec.md", contentType: "text/markdown", size: 64,
    });
    await createPage(store.db, {
      id: "doc-1", artifactId: "doc_1", archiveAttachmentId: docArchive.id, ownerUserId: "owner", botId: "bot", type: "docs", title: "Original", createdAt: "now",
    });
    await resource("html-1");
    await pageBindingStatement(store.db, binding("doc-1", "public-message"));
    await pageBindingStatement(store.db, binding("doc-1", "dm-message"));

    reads = [];
    const readerChannels = await listReadablePageChannels(store.db, "doc-1", "reader");
    expect(readerChannels).toEqual(expect.arrayContaining([
      { channelId: "public", channelType: "text", channelServerId: "server", messageEmbeds: null, authorId: "bot", authorIsBot: true, authorOwnerUserId: "owner" },
      { channelId: "dm", channelType: "dm", channelServerId: null, messageEmbeds: null, authorId: "bot", authorIsBot: true, authorOwnerUserId: "owner" },
    ]));
    expect(await listReadablePageChannels(store.db, "doc-1", "outsider")).toEqual([]);
    expect(await updatePageTitle(store.db, "doc-1", "Renamed Spec", "Short summary")).toEqual({
      id: "doc-1", title: "Renamed Spec", excerpt: "Short summary", publicShareToken: null,
    });
    expect(await updatePageTitle(store.db, "html-1", "Ignored")).toBeNull();
    const multiLinked = await getReadableAndOwnedPage(store.db, "doc-1", "reader");
    expect(multiLinked.linked).toBeNull();
    expect(multiLinked.owned).toBeNull();
    const ownerOnly = await getReadableAndOwnedPage(store.db, "html-1", "owner");
    expect(ownerOnly.linked).toBeNull();
    expect(ownerOnly.owned?.id).toBe("html-1");
    await pageBindingStatement(store.db, binding("html-1", "public-message"));
    const singleLinked = await getReadableAndOwnedPage(store.db, "html-1", "reader");
    expect(singleLinked.linked?.id).toBe("html-1");
    expect(singleLinked.linked?.channelId).toBe("public");
    expect(singleLinked.owned).toBeNull();
    const viewerRes = await issuePageViewer(
      store.db,
      "html-1",
      "owner",
      "https://alook.page",
      1_780_000_000_000,
      undefined,
      {
        serviceKey: "page-host-service-key-32-bytes-ok",
        pageHost: {
          fetch: async () => Response.json({ directUrl: "https://alook.page/direct/t1", contentOrigin: "https://alook.page" }),
        },
      },
    );
    expect(viewerRes).toMatchObject({ directUrl: "https://alook.page/direct/t1", canManageShare: true, canWrite: true });
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
  });

  it("allows human owner createPage while rejecting foreign users and foreign-owned bots", async () => {
    const ownerArchive = await createAttachment(store.db, {
      uploaderId: "owner",
      r2Key: "attachments/owner-doc.md",
      filename: "owner.md",
      contentType: "text/markdown",
      size: 64,
    });
    const created = await createPage(store.db, {
      id: "owner-doc-1",
      artifactId: "doc_owner_1",
      archiveAttachmentId: ownerArchive.id,
      ownerUserId: "owner",
      botId: "owner",
      type: "docs",
      title: "Owner Spec",
      createdAt: "now",
    });
    expect(created).toMatchObject({ id: "owner-doc-1", ownerUserId: "owner", botId: "owner", title: "Owner Spec" });

    // Foreign human (botId !== ownerUserId, isBot = 0) must be rejected.
    const foreignHuman = await createPage(store.db, {
      id: "foreign-human-doc",
      artifactId: "doc_foreign_human",
      archiveAttachmentId: ownerArchive.id,
      ownerUserId: "owner",
      botId: "outsider",
      type: "docs",
      title: "Nope",
      createdAt: "now",
    });
    expect(foreignHuman).toBeNull();

    // Foreign-owned bot (ownerUserId mismatch) must be rejected.
    const foreignBot = await createPage(store.db, {
      id: "foreign-bot-doc",
      artifactId: "doc_foreign_bot",
      archiveAttachmentId: ownerArchive.id,
      ownerUserId: "reader",
      botId: "bot",
      type: "docs",
      title: "Nope",
      createdAt: "now",
    });
    expect(foreignBot).toBeNull();
  });

  it("updates owned static HTML Pages in place with indexed plans while rejecting cross-owner and non-page types", async () => {
    const htmlPage = await resource("html-upd");
    const shareToken = "S".repeat(43);
    await setPagePublicShareToken(store.db, htmlPage.id, "owner", shareToken);
    const docArchive = await createAttachment(store.db, {
      uploaderId: "bot", r2Key: "attachments/doc-upd.md", filename: "doc.md", contentType: "text/markdown", size: 64,
    });
    await createPage(store.db, {
      id: "doc-upd", artifactId: "doc_upd", archiveAttachmentId: docArchive.id, ownerUserId: "owner", botId: "bot", type: "docs", title: "Doc", createdAt: "now",
    });
    const nextArchive = await createAttachment(store.db, {
      uploaderId: "bot", r2Key: "attachments/html-upd-v2.zip", filename: "v2.zip", contentType: "application/zip", size: 256,
    });

    reads = [];
    expect(await updateOwnedStaticPage(store.db, {
      id: htmlPage.id,
      ownerUserId: "outsider",
      expectedArchiveAttachmentId: htmlPage.archiveAttachmentId,
      archiveAttachmentId: nextArchive.id,
      title: "Hacked",
    })).toBeNull();
    expect(await updateOwnedStaticPage(store.db, {
      id: "doc-upd",
      ownerUserId: "owner",
      expectedArchiveAttachmentId: docArchive.id,
      archiveAttachmentId: nextArchive.id,
      title: "Wrong Type",
    })).toBeNull();
    expect(await updateOwnedStaticPage(store.db, {
      id: htmlPage.id,
      ownerUserId: "owner",
      expectedArchiveAttachmentId: "stale-archive-id",
      archiveAttachmentId: nextArchive.id,
      title: "Stale CAS",
    })).toBeNull();

    const updated = await updateOwnedStaticPage(store.db, {
      id: htmlPage.id,
      ownerUserId: "owner",
      expectedArchiveAttachmentId: htmlPage.archiveAttachmentId,
      archiveAttachmentId: nextArchive.id,
      title: "Updated HTML Title",
    });
    expect(updated).toMatchObject({
      id: htmlPage.id,
      artifactId: htmlPage.artifactId,
      archiveAttachmentId: nextArchive.id,
      publicShareToken: shareToken,
      type: "page",
      title: "Updated HTML Title",
    });
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
  });

  it("lists bound Pages across multiple messages with indexed plans and excludes deleted Pages", async () => {
    await resource("page-1");
    await resource("page-2");
    await pageBindingStatement(store.db, binding("page-1", "public-message"));
    await pageBindingStatement(store.db, binding("page-2", "dm-message"));

    expect(await listByMessageIds(store.db, [])).toEqual([]);
    expect(await listByMessageIds(store.db, [""])).toEqual([]);

    reads = [];
    const rows = await listByMessageIds(store.db, ["public-message", "dm-message", "public-message"]);
    expect(rows.map((row) => [row.messageId, row.id])).toEqual([
      ["public-message", "page-1"],
      ["dm-message", "page-2"],
    ]);
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);

    await deleteOwnedPage(store.db, "page-1", "owner");
    const afterDelete = await listByMessageIds(store.db, ["public-message", "dm-message"]);
    expect(afterDelete.map((row) => [row.messageId, row.id])).toEqual([
      ["dm-message", "page-2"],
    ]);

    let conflictError: unknown;
    try {
      pageBindingStatement(store.db, binding("page-1", "public-message")).run();
    } catch (error) {
      conflictError = error;
    }
    expect(isMessagePageConflict(conflictError)).toBe(true);
    expect(isMessagePageConflict(new Error("unrelated error"))).toBe(false);
    expect(isMessagePageConflict(null)).toBe(false);
  });

  it("revokes Page access on softDeleteMessage and ignores pre-existing soft-deleted message links", async () => {
    await resource("soft-del-page");
    await pageBindingStatement(store.db, binding("soft-del-page", "public-message"));
    await pageBindingStatement(store.db, binding("soft-del-page", "dm-message"));

    const del = await softDeleteMessage(store.db, { messageId: "public-message", channelId: "public" });
    expect(del.deleted).toBe(true);
    expect(
      store.sqlite.prepare("SELECT count(*) AS n FROM community_message_page WHERE message_id = ?").get("public-message"),
    ).toEqual({ n: 0 });

    reads = [];
    await expect(getReadablePage(store.db, "soft-del-page", "reader", "public-message")).resolves.toBeNull();
    await expect(getReadablePage(store.db, "soft-del-page", "reader", "dm-message")).resolves.not.toBeNull();
    expect(await listReadablePageChannels(store.db, "soft-del-page", "reader")).toEqual([
      { channelId: "dm", channelType: "dm", channelServerId: null, messageEmbeds: null, authorId: "bot", authorIsBot: true, authorOwnerUserId: "owner" },
    ]);

    store.sqlite.prepare("UPDATE community_message SET deleted_at = 'now' WHERE id = ?").run("dm-message");
    await expect(getReadablePage(store.db, "soft-del-page", "reader", "dm-message")).resolves.toBeNull();
    await expect(getReadableResource(store.db, "soft-del-page", "reader")).resolves.toBeNull();
    expect(await listReadablePageChannels(store.db, "soft-del-page", "reader")).toEqual([]);
    await expect(getReadableResource(store.db, "soft-del-page", "owner")).resolves.not.toBeNull();
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
  });

  it("blocks forwarded and external-bot re-published Doc links from delegating channel edit access while preserving owner-household direct delegation", async () => {
    const docArchive = await createAttachment(store.db, {
      uploaderId: "bot",
      r2Key: "attachments/doc-authz.md",
      filename: "doc-authz.md",
      contentType: "text/markdown",
      size: 64,
    });
    await createPage(store.db, {
      id: "doc-authz",
      artifactId: "doc_authz",
      archiveAttachmentId: docArchive.id,
      ownerUserId: "owner",
      botId: "bot",
      type: "docs",
      title: "Protected Spec",
      createdAt: "now",
    });

    store.sqlite.prepare('INSERT INTO user (id,name,email,"createdAt","updatedAt","isBot","ownerUserId") VALUES (?,?,?,?,?,?,?)')
      .run("ext-bot", "ExtBot", "ext-bot@example.invalid", "now", "now", 1, "outsider");
    store.sqlite.prepare('INSERT INTO user (id,name,email,"createdAt","updatedAt","isBot","ownerUserId") VALUES (?,?,?,?,?,?,?)')
      .run("target-human", "TargetHuman", "target-human@example.invalid", "now", "now", 0, null);
    store.sqlite.exec(`
      INSERT INTO community_server (id,name,owner_id,created_at) VALUES ('srv-ext','srv-ext','outsider','now');
      INSERT INTO community_server_member (id,server_id,user_id,role,joined_at) VALUES
        ('ext-bot-srv1','server','ext-bot','member','now'),
        ('ext-bot-srv2','srv-ext','ext-bot','member','now'),
        ('target-human-srv2','srv-ext','target-human','member','now');
      INSERT INTO community_channel (id,server_id,type,category_id,creator_id,created_at) VALUES
        ('ext-chan','srv-ext','text',NULL,'outsider','now');
    `);

    await pageBindingStatement(store.db, binding("doc-authz", "public-message", "bot"));

    const fwdEmbed = JSON.stringify([{
      kind: "forwarded_message",
      sourceKind: "channel",
      items: [{ authorName: "Bot", content: "Spec", createdAt: "2026-12-16T00:00:00.000Z" }],
    }]);
    store.sqlite.prepare(
      "INSERT INTO community_message (id,channel_id,author_id,content,type,seq,embeds,created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("ext-fwd-msg", "ext-chan", "ext-bot", "", "default", 1, fwdEmbed, "now");
    await pageBindingStatement(store.db, binding("doc-authz", "ext-fwd-msg", "ext-bot"));

    const repubEmbed = JSON.stringify([
      { kind: "alook_page", id: "doc-authz", type: "docs", title: "Protected Spec" },
    ]);
    store.sqlite.prepare(
      "INSERT INTO community_message (id,channel_id,author_id,content,type,seq,embeds,created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("ext-repub-msg", "ext-chan", "ext-bot", "Laundered", "default", 2, repubEmbed, "now");
    await pageBindingStatement(store.db, binding("doc-authz", "ext-repub-msg", "ext-bot"));

    reads = [];
    // Unified permission model: external channel readers are read-only by default until explicitly granted.
    const directMemberScoped = await resolveDocAccess(
      store.db, "doc-authz", { kind: "human", userId: "reader" }, "public-message",
    );
    expect(directMemberScoped).toMatchObject({ canEdit: false, canManageShare: false });

    const directMemberUnscoped = await resolveDocAccess(store.db, "doc-authz", { kind: "human", userId: "reader" });
    expect(directMemberUnscoped).toMatchObject({ canEdit: false, canManageShare: false });

    // Granting explicit writer access unlocks canEdit for exact userId only (never inherited by other users/bots).
    expect(await grantPageWriter(store.db, { pageId: "doc-authz", userId: "reader", grantedBy: "owner" }))
      .toEqual({ ok: true, created: true });
    expect(await resolveDocAccess(store.db, "doc-authz", { kind: "human", userId: "reader" }, "public-message"))
      .toMatchObject({ canEdit: true, canManageShare: false });
    expect(await resolveDocAccess(store.db, "doc-authz", { kind: "human", userId: "reader" }))
      .toMatchObject({ canEdit: true, canManageShare: false });
    expect(await revokePageWriter(store.db, "doc-authz", "reader")).toBe(true);
    expect(await resolveDocAccess(store.db, "doc-authz", { kind: "human", userId: "reader" }))
      .toMatchObject({ canEdit: false, canManageShare: false });

    const targetForwardedScoped = await resolveDocAccess(store.db, "doc-authz", { kind: "human", userId: "target-human" }, "ext-fwd-msg");
    expect(targetForwardedScoped).toMatchObject({ canEdit: false, canManageShare: false });

    const targetRepubScoped = await resolveDocAccess(store.db, "doc-authz", { kind: "human", userId: "target-human" }, "ext-repub-msg");
    expect(targetRepubScoped).toMatchObject({ canEdit: false, canManageShare: false });

    const targetUnscoped = await resolveDocAccess(store.db, "doc-authz", { kind: "human", userId: "target-human" });
    expect(targetUnscoped).toMatchObject({ canEdit: false, canManageShare: false });

    const extBotRepubScoped = await resolveDocAccess(
      store.db,
      "doc-authz",
      { kind: "bot", userId: "ext-bot", ownerUserId: "outsider" },
      "ext-repub-msg",
    );
    expect(extBotRepubScoped).toMatchObject({ canEdit: false, canManageShare: false });

    store.sqlite.prepare(
      "INSERT INTO community_server_member (id,server_id,user_id,role,joined_at)"
      + " VALUES ('sib-doc-authz','server','sibling-bot','member','now')",
    ).run();
    const { preparePagePublication } = await import("../../src/community/page-publish");
    expect(await preparePagePublication(store.db, "ext-bot", "doc-authz", "public")).toEqual({
      ok: false,
      status: 404,
      error: "Page not found",
    });
    expect(await preparePagePublication(store.db, "bot", "doc-authz", "public"))
      .toMatchObject({ ok: true });
    expect(await preparePagePublication(store.db, "sibling-bot", "doc-authz", "public"))
      .toMatchObject({ ok: true });

    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
  });

  it("checks interactive access, delivers page private-inbox notifications, and cascades on delete", async () => {
    const created = await resource("interactive-1");
    expect(created).toMatchObject({ id: "interactive-1" });

    await pageBindingStatement(store.db, binding("interactive-1", "public-message", "bot"));
    await pageBindingStatement(store.db, binding("interactive-1", "private-message", "bot"));

    // resolvePageInteractiveAccess matrix (readers default read-only; explicit writers canWrite; outsiders denied)
    expect(await resolvePageInteractiveAccess(
      store.db, "interactive-1", { kind: "human", userId: "reader" }, "public-message",
    )).toMatchObject({ canWrite: false });
    await grantPageWriter(store.db, { pageId: "interactive-1", userId: "reader", grantedBy: "owner" });
    expect(await resolvePageInteractiveAccess(
      store.db, "interactive-1", { kind: "human", userId: "reader" }, "public-message",
    )).toMatchObject({ canWrite: true });
    expect(await resolvePageInteractiveAccess(store.db, "interactive-1", { kind: "human", userId: "owner" }))
      .toMatchObject({ canWrite: true });
    expect(await resolvePageInteractiveAccess(store.db, "interactive-1", { kind: "bot", userId: "bot", ownerUserId: "owner" }))
      .toMatchObject({ canWrite: true });
    expect(await resolvePageInteractiveAccess(store.db, "interactive-1", { kind: "human", userId: "outsider" }))
      .toBeNull();

    // Private inbox page notification: online dispatch + offline pending persistence
    store.sqlite.exec(`
      INSERT INTO community_machine (id,user_id,display_name,hostname,platform,arch,available_runtimes,status,created_at,updated_at)
      VALUES ('mach-1','owner','Mac','host','darwin','arm64','[]','online','now','now');
      INSERT INTO community_bot_binding (user_id,machine_id,runtime,is_active,created_at)
      VALUES ('bot','mach-1','codex-cli',1,'now');
    `);
    const enqOnline = await enqueuePrivateInboxEvent(store.db, {
      ownerUserId: "owner",
      botUserId: "bot",
      sourceKind: "page",
      sourceId: "interactive-1",
      senderId: "owner",
      senderLabel: "@owner#0001",
      chatLabel: "Test",
      eventType: "page.send",
      summary: "@owner#0001: Approve release",
      promptText: "[Alook Page Notification]\n{}",
      status: "pending",
    });
    const pushed: unknown[] = [];
    const onlineRes = await dispatchBotPrivateInboxEvent(
      store.db,
      async (_machineId, cmd) => { pushed.push(cmd); return { sent: 1 }; },
      enqOnline.event,
    );
    expect(onlineRes.outcome).toBe("dispatched");
    expect(pushed).toHaveLength(1);

    // Make bot visible in server so reader is authorized to notify bot while machine is offline
    store.sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'server' AND user_id IN ('owner', 'bot')").run();
    const enqOffline = await enqueuePrivateInboxEvent(store.db, {
      ownerUserId: "owner",
      botUserId: "bot",
      sourceKind: "page",
      sourceId: "interactive-1",
      senderId: "reader",
      senderLabel: "@reader#0002",
      chatLabel: "Test",
      eventType: "page.send",
      summary: "@reader#0002: Check item",
      promptText: "[Alook Page Notification]\n{}",
      status: "pending",
    });
    const offlineRes = await dispatchBotPrivateInboxEvent(
      store.db,
      async () => ({ sent: 0 }),
      enqOffline.event,
    );
    expect(offlineRes.outcome).toBe("pending");
    expect(offlineRes.event.lastError).toBe("machine_offline");

    // Page deletion removes owned page cleanly
    expect(await deleteOwnedPage(store.db, "interactive-1", "owner")).toEqual({ id: "interactive-1" });
  });

  it("enforces Hide My Bots (server & Group DM), forwarded/read-only delegation, foreign bot, and blocked user guards against real SQLite", async () => {
    const page = await resource("acl-page-1");
    await pageBindingStatement(store.db, binding("acl-page-1", "public-message", "bot"));
    await grantPageWriter(store.db, { pageId: page.id, userId: "reader", grantedBy: "owner" });

    // 1. Server with hide_my_bots=1 hides creator bot from non-owner, while owner still sees it
    store.sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'server' AND user_id IN ('owner', 'bot')").run();
    const readerSrvAccess = await resolvePageInteractiveAccess(store.db, page.id, { kind: "human", userId: "reader" }, "public-message");
    expect(readerSrvAccess).toMatchObject({ canWrite: true });
    expect(await resolvePageCreatorBot(store.db, readerSrvAccess!, "reader")).toBeNull();
    const ownerAccess = await resolvePageInteractiveAccess(store.db, page.id, { kind: "human", userId: "owner" }, "public-message");
    expect(await resolvePageCreatorBot(store.db, ownerAccess!, "owner")).toMatchObject({ id: "bot" });

    // Flipping hide_my_bots=0 reveals bot in server to non-owner
    store.sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'server' AND user_id IN ('owner', 'bot')").run();
    expect(await resolvePageCreatorBot(store.db, readerSrvAccess!, "reader")).toMatchObject({ id: "bot" });

    // 2. Blocked user cannot notify creator bot even when visible
    store.sqlite.exec("INSERT INTO community_friendship (id,requester_id,addressee_id,status,created_at,updated_at) VALUES ('blk-1','reader','bot','blocked','now','now')");
    expect(await resolvePageCreatorBot(store.db, readerSrvAccess!, "reader")).toBeNull();
    store.sqlite.exec("DELETE FROM community_friendship WHERE id='blk-1'");

    // 3. Group DM hides non-friend bot from non-owner
    store.sqlite.exec(`
      INSERT INTO community_channel (id,server_id,type,name,created_at) VALUES ('gdm-1',NULL,'group_dm','Team','now');
      INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES ('gm1','gdm-1','owner','access','now'),('gm2','gdm-1','reader','access','now'),('gm3','gdm-1','bot','access','now');
      INSERT INTO community_message (id,channel_id,author_id,content,type,seq,created_at) VALUES ('gdm-msg','gdm-1','bot','hi','default',1,'now');
    `);
    await pageBindingStatement(store.db, binding(page.id, "gdm-msg", "bot"));
    const gdmAccess = await resolvePageInteractiveAccess(store.db, page.id, { kind: "human", userId: "reader" }, "gdm-msg");
    expect(gdmAccess).toMatchObject({ canWrite: true });
    expect(await resolvePageCreatorBot(store.db, gdmAccess!, "reader")).toBeNull();

    // 4. Forwarded Page message yields empty writableChannels and creatorBot: null even for explicit writers
    const fwdEmbedJson = JSON.stringify([{
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#general",
      sourceRef: "/srv#0001/general#1",
      items: [{ authorId: "bot", authorName: "Bot", content: "Page", createdAt: "2026-12-23T00:00:00.000Z" }],
    }]);
    store.sqlite.prepare(
      "INSERT INTO community_message (id,channel_id,author_id,content,type,seq,embeds,created_at) VALUES ('fwd-msg','public','bot','fwd','default',2,?,'now')",
    ).run(fwdEmbedJson);
    await pageBindingStatement(store.db, binding(page.id, "fwd-msg", "bot"));
    const fwdAccess = await resolvePageInteractiveAccess(store.db, page.id, { kind: "human", userId: "reader" }, "fwd-msg");
    expect(fwdAccess?.writableChannels).toEqual([]);
    expect(await resolvePageCreatorBot(store.db, fwdAccess!, "reader")).toBeNull();

    // 5. Read-only posting_policy='admins_only' channel yields empty writableChannels and creatorBot: null
    store.sqlite.exec(`
      INSERT INTO community_channel (id,server_id,type,name,posting_policy,created_at)
      VALUES ('ann-ch','server','text','announcements','admins_only','now');
      INSERT INTO community_message (id,channel_id,author_id,content,type,seq,created_at)
      VALUES ('ann-msg','ann-ch','owner','announce','default',1,'now');
    `);
    await pageBindingStatement(store.db, binding(page.id, "ann-msg", "owner"));
    const annAccess = await resolvePageInteractiveAccess(store.db, page.id, { kind: "human", userId: "reader" }, "ann-msg");
    expect(annAccess?.writableChannels).toEqual([]);
    expect(await resolvePageCreatorBot(store.db, annAccess!, "reader")).toBeNull();

    // 6. Foreign bot (bot.ownerUserId !== page.ownerUserId) is rejected
    store.sqlite.prepare('INSERT INTO user (id,name,email,"createdAt","updatedAt","isBot","ownerUserId") VALUES (?,?,?,?,?,?,?)')
      .run("foreign-bot", "ForeignBot", "fb@t", "now", "now", 1, "outsider");
    expect(await resolvePageCreatorBot(store.db, {
      page: { botId: "foreign-bot", ownerUserId: "owner" },
      canWrite: true,
      visibilityScopes: readerSrvAccess!.visibilityScopes,
    }, "reader")).toBeNull();
  });

  it("isolates non-member, kicked, banned, private-excluded, perm_none, offline-revoked bots and rejects docs/slides on interactive access", async () => {
    store.sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'server' AND user_id IN ('owner', 'bot')").run();
    const docArchive = await createAttachment(store.db, { uploaderId: "bot", r2Key: "attachments/d.md", filename: "d.md", contentType: "text/markdown", size: 32 });
    await createPage(store.db, { id: "doc-int", artifactId: "doc_int", archiveAttachmentId: docArchive.id, ownerUserId: "owner", botId: "bot", type: "docs", title: "Doc", createdAt: "now" });
    const slidesArchive = await createAttachment(store.db, { uploaderId: "bot", r2Key: "attachments/s.md", filename: "s.md", contentType: "text/markdown", size: 32 });
    await createPage(store.db, { id: "slides-int", artifactId: "sld_int", archiveAttachmentId: slidesArchive.id, ownerUserId: "owner", botId: "bot", type: "slides", title: "Slides", createdAt: "now" });
    await pageBindingStatement(store.db, binding("doc-int", "public-message", "bot"));
    await pageBindingStatement(store.db, binding("slides-int", "public-message", "bot"));
    expect(await resolvePageInteractiveAccess(store.db, "doc-int", { kind: "human", userId: "owner" })).toBeNull();
    expect(await resolvePageInteractiveAccess(store.db, "doc-int", { kind: "human", userId: "reader" }, "public-message")).toBeNull();
    expect(await resolvePageInteractiveAccess(store.db, "slides-int", { kind: "human", userId: "owner" })).toBeNull();
    expect(await resolvePageInteractiveAccess(store.db, "slides-int", { kind: "human", userId: "reader" }, "public-message")).toBeNull();

    // Non-member private bot (sibling-bot is NOT in server) denied for external member, allowed for owner
    const privBotArchive = await createAttachment(store.db, { uploaderId: "sibling-bot", r2Key: "attachments/pb.zip", filename: "pb.zip", contentType: "application/zip", size: 64 });
    await createPage(store.db, { id: "priv-bot-page", artifactId: "art_pb", archiveAttachmentId: privBotArchive.id, ownerUserId: "owner", botId: "sibling-bot", type: "page", title: "Private Bot Page", createdAt: "now" });
    store.sqlite.prepare("INSERT INTO community_message (id,channel_id,author_id,content,type,seq,created_at) VALUES ('owner-pub-msg','public','owner','shared','default',9,'now')").run();
    await pageBindingStatement(store.db, binding("priv-bot-page", "owner-pub-msg", "owner"));
    await grantPageWriter(store.db, { pageId: "priv-bot-page", userId: "reader", grantedBy: "owner" });
    const nonMemberAccess = await resolvePageInteractiveAccess(store.db, "priv-bot-page", { kind: "human", userId: "reader" }, "owner-pub-msg");
    expect(nonMemberAccess).toMatchObject({ canWrite: true });
    expect(await resolvePageCreatorBot(store.db, nonMemberAccess!, "reader")).toBeNull();
    const ownerPrivBotAccess = await resolvePageInteractiveAccess(store.db, "priv-bot-page", { kind: "human", userId: "owner" });
    expect(await resolvePageCreatorBot(store.db, ownerPrivBotAccess!, "owner")).toMatchObject({ id: "sibling-bot" });

    // Private-channel excluded bot: bot is in server, NOT in private-channel access roster
    const page = await resource("iso-page");
    await grantPageWriter(store.db, { pageId: page.id, userId: "reader", grantedBy: "owner" });
    await pageBindingStatement(store.db, binding(page.id, "public-message", "bot"));
    store.sqlite.prepare("INSERT INTO community_message (id,channel_id,author_id,content,type,seq,created_at) VALUES ('priv-owner-msg','private-channel','owner','secret','default',2,'now')").run();
    await pageBindingStatement(store.db, binding(page.id, "priv-owner-msg", "owner"));
    const privExcludedAccess = await resolvePageInteractiveAccess(store.db, page.id, { kind: "human", userId: "reader" }, "priv-owner-msg");
    expect(privExcludedAccess).toMatchObject({ canWrite: true });
    expect(await resolvePageCreatorBot(store.db, privExcludedAccess!, "reader")).toBeNull();

    // Legitimate visible member bot in public channel succeeds with indexed plans
    reads = [];
    const pubAccess = await resolvePageInteractiveAccess(store.db, page.id, { kind: "human", userId: "reader" }, "public-message");
    expect(await resolvePageCreatorBot(store.db, pubAccess!, "reader")).toMatchObject({ id: "bot" });
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);

    // perm_none bot denied
    store.sqlite.prepare("INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES ('pn-bot','public','bot','perm_none','now')").run();
    expect(await resolvePageCreatorBot(store.db, pubAccess!, "reader")).toBeNull();
    store.sqlite.prepare("DELETE FROM community_channel_member WHERE id='pn-bot'").run();

    // Banned bot in community_server_ban denied even if member row remains
    store.sqlite.prepare("INSERT INTO community_server_ban (server_id,user_id,banned_by,reason,created_at) VALUES ('server','bot','owner','abuse','now')").run();
    expect(await resolvePageCreatorBot(store.db, pubAccess!, "reader")).toBeNull();
    store.sqlite.prepare("DELETE FROM community_server_ban WHERE server_id='server' AND user_id='bot'").run();

    // Offline revocation checked at dispatch time before pushAgentEvent
    store.sqlite.exec(`
      INSERT INTO community_machine (id,user_id,display_name,hostname,platform,arch,available_runtimes,status,created_at,updated_at)
      VALUES ('mach-iso','owner','Mac','host','darwin','arm64','[]','online','now','now');
      INSERT INTO community_bot_binding (user_id,machine_id,runtime,is_active,created_at)
      VALUES ('bot','mach-iso','codex-cli',1,'now');
    `);
    const queued = await enqueuePrivateInboxEvent(store.db, {
      ownerUserId: "owner",
      botUserId: "bot",
      sourceKind: "page",
      sourceId: page.id,
      sourceRefId: "public-message",
      senderId: "reader",
      senderLabel: "@reader#0002",
      chatLabel: "Test",
      eventType: "page.send",
      summary: "@reader#0002: Run job",
      promptText: "[Alook Page Notification]\n{}",
      status: "pending",
    });
    const offlineAttempt = await dispatchBotPrivateInboxEvent(store.db, async () => ({ sent: 0 }), queued.event);
    expect(offlineAttempt.outcome).toBe("pending");

    // Kick bot from server while offline, then resync/dispatch -> blocked_access, marked failed, 0 pushes
    store.sqlite.prepare("DELETE FROM community_server_member WHERE server_id='server' AND user_id='bot'").run();
    expect(await resolvePageCreatorBot(store.db, pubAccess!, "reader")).toBeNull();
    let pushCalls = 0;
    const revokedDispatch = await dispatchBotPrivateInboxEvent(
      store.db,
      async () => { pushCalls += 1; return { sent: 1 }; },
      offlineAttempt.event,
    );
    expect(revokedDispatch.outcome).toBe("blocked_access");
    expect(revokedDispatch.event.status).toBe("failed");
    expect(revokedDispatch.event.lastError).toBe("page_access_revoked");
    expect(pushCalls).toBe(0);

    // Owner's own queued page notification still dispatches even after bot is kicked from server
    const ownerQueued = await enqueuePrivateInboxEvent(store.db, {
      ownerUserId: "owner",
      botUserId: "bot",
      sourceKind: "page",
      sourceId: page.id,
      senderId: "owner",
      senderLabel: "@owner#0001",
      chatLabel: "Test",
      eventType: "page.send",
      summary: "@owner#0001: Owner ping",
      promptText: "[Alook Page Notification]\n{}",
      status: "pending",
    });
    const ownerDispatch = await dispatchBotPrivateInboxEvent(
      store.db,
      async () => { pushCalls += 1; return { sent: 1 }; },
      ownerQueued.event,
    );
    expect(ownerDispatch.outcome).toBe("dispatched");
    expect(pushCalls).toBe(1);
  });

  it("batches multi-server page delegation and creator-bot checks while enforcing hide_my_bots, bot/owner bans, perm_none, and private exclusions", async () => {
    const now = "2026-12-24T00:00:00.000Z";
    store.sqlite.exec(`
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
        ('srv_2', 'Server2', '0002', 'owner', '${now}'),
        ('srv_3', 'Server3', '0003', 'owner', '${now}');
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm2_o', 'srv_2', 'owner', 'owner', 0, '${now}'),
        ('sm2_r', 'srv_2', 'reader', 'member', 0, '${now}'),
        ('sm2_b', 'srv_2', 'bot', 'member', 0, '${now}'),
        ('sm3_o', 'srv_3', 'owner', 'owner', 0, '${now}'),
        ('sm3_r', 'srv_3', 'reader', 'member', 0, '${now}'),
        ('sm3_b', 'srv_3', 'bot', 'member', 0, '${now}');
      INSERT INTO community_category (id, server_id, name, private, position) VALUES
        ('cat3_priv', 'srv_3', 'Secret', 1, 0);
      INSERT INTO community_channel (id, server_id, category_id, name, type, posting_policy, created_at) VALUES
        ('ch_s1_ro', 'server', NULL, 'readonly', 'text', 'admins_only', '${now}'),
        ('ch_s2_a', 'srv_2', NULL, 's2-a', 'text', 'everyone', '${now}'),
        ('ch_s2_b', 'srv_2', NULL, 's2-b', 'text', 'everyone', '${now}'),
        ('ch_s3_pub', 'srv_3', NULL, 's3-pub', 'text', 'everyone', '${now}'),
        ('ch_s3_priv', 'srv_3', 'cat3_priv', 's3-priv', 'text', 'everyone', '${now}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_s3_priv_r', 'ch_s3_priv', 'reader', 'access', '${now}'),
        ('cm_s3_priv_o', 'ch_s3_priv', 'owner', 'access', '${now}');
      INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
        ('gdm_multi', NULL, 'GDM', 'group_dm', '${now}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('gm_m_o', 'gdm_multi', 'owner', 'access', '${now}'),
        ('gm_m_r', 'gdm_multi', 'reader', 'access', '${now}'),
        ('gm_m_b', 'gdm_multi', 'bot', 'access', '${now}');
    `);

    const page = await resource("multi-srv-page");
    const msgs = [
      ["ms_s1_pub", "public", "bot", 10],
      ["ms_s1_ro", "ch_s1_ro", "owner", 1],
      ["ms_s2_a", "ch_s2_a", "bot", 1],
      ["ms_s2_b", "ch_s2_b", "bot", 1],
      ["ms_s3_pub", "ch_s3_pub", "bot", 1],
      ["ms_s3_priv", "ch_s3_priv", "owner", 1],
      ["ms_gdm", "gdm_multi", "bot", 1],
    ] as const;
    const insMsg = store.sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES (?, ?, ?, 'pg', 'default', ?, '${now}')`,
    );
    for (const [id, ch, author, seq] of msgs) {
      insMsg.run(id, ch, author, seq);
      await pageBindingStatement(store.db, binding(page.id, id, author));
    }

    // Server 1: hide_my_bots=1; Server 2: bot banned; Server 3: owner banned (propagates to bot); GDM: non-friend hidden
    store.sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'server' AND user_id IN ('owner', 'bot')").run();
    store.sqlite.exec(`
      INSERT INTO community_server_ban (server_id, user_id, banned_by, reason, created_at) VALUES
        ('srv_2', 'bot', 'owner', 'bot-ban', '${now}'),
        ('srv_3', 'owner', 'owner', 'owner-ban', '${now}');
    `);

    await grantPageWriter(store.db, { pageId: page.id, userId: "reader", grantedBy: "owner" });
    reads = [];
    const access = await resolvePageInteractiveAccess(store.db, page.id, { kind: "human", userId: "reader" });
    expect(access).not.toBeNull();
    expect(access!.canWrite).toBe(true);
    // Read-only admins_only channel must be excluded from writableChannels
    expect(access!.writableChannels.map((c) => c.channelId)).not.toContain("ch_s1_ro");
    expect(access!.writableChannels.map((c) => c.channelId)).toEqual(
      expect.arrayContaining(["public", "ch_s2_a", "ch_s2_b", "ch_s3_pub", "ch_s3_priv", "gdm_multi"]),
    );
    // All 4 surfaces deny creator bot -> null
    expect(await resolvePageCreatorBot(store.db, access!, "reader")).toBeNull();
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);

    // Owner still resolves creator bot even when hidden/banned from external servers
    const ownerAccess = await resolvePageInteractiveAccess(store.db, page.id, { kind: "human", userId: "owner" });
    expect(await resolvePageCreatorBot(store.db, ownerAccess!, "owner")).toMatchObject({ id: "bot" });

    // Unban owner in srv_3 -> bot is visible & has access to ch_s3_pub -> allowed
    store.sqlite.prepare("DELETE FROM community_server_ban WHERE server_id = 'srv_3' AND user_id = 'owner'").run();
    expect(await resolvePageCreatorBot(store.db, access!, "reader")).toMatchObject({ id: "bot" });

    // Adding perm_none on bot in ch_s3_pub leaves only ch_s3_priv (where bot is excluded) -> denied
    store.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES ('pn_s3', 'ch_s3_pub', 'bot', 'perm_none', '${now}')`,
    ).run();
    expect(await resolvePageCreatorBot(store.db, access!, "reader")).toBeNull();
    store.sqlite.prepare("DELETE FROM community_channel_member WHERE id = 'pn_s3'").run();

    // Blocking bot denies across all channels
    store.sqlite.exec(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES ('blk_multi', 'reader', 'bot', 'blocked', '${now}', '${now}')`,
    );
    expect(await resolvePageCreatorBot(store.db, access!, "reader")).toBeNull();
    store.sqlite.prepare("DELETE FROM community_friendship WHERE id = 'blk_multi'").run();

    // P1-1 regression: non-server scopes with same kind but distinct fields must not collide,
    // and server scope with viewerId === bot.id must honor revealToOwner (false hides, true reveals).
    const baseAccess = {
      page: { botId: "bot", ownerUserId: "owner", type: "page" as const },
      canWrite: true,
      visibilityScopes: [] as const,
    };
    // Distinct broadcast_server scopes: 'server' hides bot (hide_my_bots=1), 'srv_3' reveals bot (hide_my_bots=0)
    expect(await resolvePageCreatorBot(store.db, {
      ...baseAccess,
      writableChannels: [
        { channelId: "public", scope: { kind: "broadcast_server", serverId: "server" } },
        { channelId: "ch_s3_pub", scope: { kind: "broadcast_server", serverId: "srv_3" } },
      ],
    }, "reader")).toMatchObject({ id: "bot" });
    // Distinct owner_self scopes: foreign owner hides, real owner reveals
    expect(await resolvePageCreatorBot(store.db, {
      ...baseAccess,
      writableChannels: [
        { channelId: "public", scope: { kind: "owner_self", ownerUserId: "reader" } },
        { channelId: "ch_s3_pub", scope: { kind: "owner_self", ownerUserId: "owner" } },
      ],
    }, "reader")).toMatchObject({ id: "bot" });
    // Distinct viewer scopes: preloadedViewerServerIds=[] (empty) vs undefined (DB lookup via shared srv_3) must not collide
    expect(await resolvePageCreatorBot(store.db, {
      ...baseAccess,
      writableChannels: [
        { channelId: "public", scope: { kind: "viewer", viewerId: "reader", alwaysHideNonFriends: false, preloadedViewerServerIds: [] } },
        { channelId: "ch_s3_pub", scope: { kind: "viewer", viewerId: "reader", alwaysHideNonFriends: false } },
      ],
    }, "reader")).toMatchObject({ id: "bot" });
    // server scope with viewerId === bot.id or bot.ownerUserId: revealToOwner=false hides; true reveals
    for (const scopeViewer of ["bot", "owner"] as const) {
      expect(await resolvePageCreatorBot(store.db, {
        ...baseAccess,
        writableChannels: [{ channelId: "public", scope: { kind: "server", serverId: "server", viewerId: scopeViewer, revealToOwner: false } }],
      }, "bot")).toBeNull();
      expect(await resolvePageCreatorBot(store.db, {
        ...baseAccess,
        writableChannels: [{ channelId: "public", scope: { kind: "server", serverId: "server", viewerId: scopeViewer, revealToOwner: true } }],
      }, "bot")).toMatchObject({ id: "bot" });
    }
  });

  it("persists title renames via updatePageTitle for dashboard pages", async () => {
    const archive = await createAttachment(store.db, {
      uploaderId: "bot", r2Key: "attachments/dash.json", filename: "dash.json", contentType: "application/json", size: 128,
    });
    await createPage(store.db, {
      id: "page-dash-rename", artifactId: "dsh_rename_1", archiveAttachmentId: archive.id,
      ownerUserId: "owner", botId: "bot", type: "dashboard", title: "Original Dashboard", createdAt: "now",
    });
    expect(await updatePageTitle(store.db, "page-dash-rename", "Renamed Dashboard"))
      .toEqual({ id: "page-dash-rename", title: "Renamed Dashboard", excerpt: null, publicShareToken: null });
    expect((await getOwnedPage(store.db, "page-dash-rename", "owner"))?.title).toBe("Renamed Dashboard");
  });

  it("supports type filter on listOwnedPages, updatePageTitle for skill, and household resolveDocAccess", async () => {
    const skArc1 = await createAttachment(store.db, {
      uploaderId: "bot", r2Key: "attachments/sk1.md", filename: "SKILL.md", contentType: "text/markdown", size: 64,
    });
    const skArc2 = await createAttachment(store.db, {
      uploaderId: "bot", r2Key: "attachments/sk2.md", filename: "SKILL.md", contentType: "text/markdown", size: 64,
    });
    const docArc = await createAttachment(store.db, {
      uploaderId: "bot", r2Key: "attachments/d1.md", filename: "doc.md", contentType: "text/markdown", size: 64,
    });
    await createPage(store.db, {
      id: "page-skill-1", artifactId: "skl_1", archiveAttachmentId: skArc1.id,
      ownerUserId: "owner", botId: "bot", type: "skill", title: "Skill One", createdAt: "2027-01-01T00:00:01.000Z",
    });
    await createPage(store.db, {
      id: "page-skill-2", artifactId: "skl_2", archiveAttachmentId: skArc2.id,
      ownerUserId: "owner", botId: "bot", type: "skill", title: "Skill Two", createdAt: "2027-01-01T00:00:02.000Z",
    });
    await createPage(store.db, {
      id: "page-doc-filter", artifactId: "doc_f1", archiveAttachmentId: docArc.id,
      ownerUserId: "owner", botId: "bot", type: "docs", title: "Plain Doc", createdAt: "2027-01-01T00:00:03.000Z",
    });
    await pageBindingStatement(store.db, binding("page-skill-1", "public-message", "bot"));
    await pageBindingStatement(store.db, binding("page-doc-filter", "public-message", "bot"));

    reads = [];
    const page1 = await listOwnedPages(store.db, "owner", { type: "skill", limit: 1 });
    expect(page1.total).toBe(2);
    expect(page1.pages.map((p) => p.id)).toEqual(["page-skill-2"]);
    expect(page1.nextCursor).toBeDefined();
    const page2 = await listOwnedPages(store.db, "owner", { type: "skill", limit: 1, cursor: page1.nextCursor });
    expect(page2.pages.map((p) => p.id)).toEqual(["page-skill-1"]);
    expect(page2.nextCursor).toBeUndefined();

    expect(await updatePageTitle(store.db, "page-skill-1", "Renamed Skill", "Skill summary"))
      .toEqual({ id: "page-skill-1", title: "Renamed Skill", excerpt: "Skill summary", publicShareToken: null });
    expect((await getOwnedPage(store.db, "page-skill-1", "owner"))?.title).toBe("Renamed Skill");
    const listedWithExcerpt = await listOwnedPages(store.db, "owner", { type: "skill" });
    expect(listedWithExcerpt.pages.find((p) => p.id === "page-skill-1")?.excerpt).toBe("Skill summary");

    // Unified permission model: owner & household bot canEdit=true; external channel reader canEdit=false by default!
    expect(await resolveDocAccess(store.db, "page-skill-1", { kind: "human", userId: "owner" }))
      .toMatchObject({ canEdit: true, canManageShare: true });
    expect(await resolveDocAccess(store.db, "page-skill-1", { kind: "bot", userId: "bot", ownerUserId: "owner" }))
      .toMatchObject({ canEdit: true, canManageShare: false });
    expect(await resolveDocAccess(store.db, "page-skill-1", { kind: "human", userId: "reader" }, "public-message"))
      .toMatchObject({ canEdit: false, canManageShare: false });
    expect(await resolveDocAccess(store.db, "page-doc-filter", { kind: "human", userId: "reader" }, "public-message"))
      .toMatchObject({ canEdit: false, canManageShare: false });

    // Explicit writer grant unlocks canEdit for exact userId across doc & skill, and lists/revokes with indexed plans
    expect(await isExplicitPageWriter(store.db, "page-skill-1", "reader")).toBe(false);
    expect(await grantPageWriter(store.db, { pageId: "page-skill-1", userId: "reader", grantedBy: "owner" }))
      .toEqual({ ok: true, created: true });
    expect(await grantPageWriter(store.db, { pageId: "page-skill-1", userId: "reader", grantedBy: "owner" }))
      .toEqual({ ok: true, created: false });
    expect(await grantPageWriter(store.db, {
      pageId: "page-skill-1", userId: "reader", grantedBy: "owner", maxWriters: 1,
    })).toEqual({ ok: true, created: false });
    expect(await grantPageWriter(store.db, {
      pageId: "page-skill-1", userId: "outsider", grantedBy: "owner", maxWriters: 1,
    })).toEqual({ ok: false, code: "page_writer_limit_reached" });
    // Soft-deleted writers MUST NOT consume cap slots
    store.sqlite.prepare('UPDATE user SET "deletedAt"=? WHERE id=?').run("now", "reader");
    expect(await grantPageWriter(store.db, {
      pageId: "page-skill-1", userId: "outsider", grantedBy: "owner", maxWriters: 1,
    })).toEqual({ ok: true, created: true });
    expect(await revokePageWriter(store.db, "page-skill-1", "outsider")).toBe(true);
    store.sqlite.prepare('UPDATE user SET "deletedAt"=NULL WHERE id=?').run("reader");
    const writerCfg = getTableConfig(communityPageWriter);
    expect(writerCfg.indexes.map((idx) => idx.config.name)).toEqual([
      "idx_community_page_writer_page_created",
      "idx_community_page_writer_user",
      "idx_community_page_writer_granted_by",
    ]);
    expect(writerCfg.foreignKeys.map((fk) => fk.reference().foreignTable)).toHaveLength(3);
    expect(await isExplicitPageWriter(store.db, "page-skill-1", "reader")).toBe(true);
    expect(await listPageWriters(store.db, "page-skill-1")).toHaveLength(1);
    expect(await resolveDocAccess(store.db, "page-skill-1", { kind: "human", userId: "reader" }, "public-message"))
      .toMatchObject({ canEdit: true, canManageShare: false });
    expect(await revokePageWriter(store.db, "page-skill-1", "reader")).toBe(true);
    expect(await revokePageWriter(store.db, "page-skill-1", "reader")).toBe(false);
    expect(await resolveDocAccess(store.db, "page-skill-1", { kind: "human", userId: "reader" }, "public-message"))
      .toMatchObject({ canEdit: false, canManageShare: false });

    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
  });

  it("enforces DM-only 2-branch bot Page DLP, household archive reads, and zero table scans", async () => {
    const { preparePagePublication } = await import("../../src/community/page-publish");
    store.sqlite.exec(`
      INSERT INTO user (id,name,email,"createdAt","updatedAt","isBot","ownerUserId") VALUES
        ('ext-bot','ExtBot','ext-dlp@example.invalid','now','now',1,'outsider');
      INSERT INTO community_channel (id,server_id,type,category_id,creator_id,created_at) VALUES
        ('public-2','server','text',NULL,'owner','now'),
        ('group-dm',NULL,'group_dm',NULL,'owner','now'),
        ('dm-thread',NULL,'thread',NULL,'owner','now'),
        ('ext-dm',NULL,'dm',NULL,NULL,'now');
      UPDATE community_channel SET parent_channel_id='dm' WHERE id='dm-thread';
      INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES
        ('priv-bot','private-channel','bot','access','now'),
        ('gdm-bot','group-dm','bot','access','now'),
        ('gdm-owner','group-dm','owner','access','now'),
        ('ext-dm-r','ext-dm','reader','access','now'),
        ('ext-dm-o','ext-dm','outsider','access','now');
      INSERT INTO community_message (id,channel_id,author_id,content,type,seq,created_at) VALUES
        ('priv-root-msg','private-channel','bot','Private','default',1,'now'),
        ('gdm-page-msg','group-dm','bot','Group','default',1,'now'),
        ('dm-thread-msg','dm-thread','bot','Thread','default',1,'now'),
        ('pub-share-msg','public','bot','Public','default',2,'now'),
        ('ext-dm-fwd','ext-dm','reader','Fwd','default',1,'now');
    `);

    const unbound = await resource("bot-unbound");
    const dmBound = await resource("bot-dm-bound");
    await resource("bot-gdm-bound");
    await resource("bot-dm-thread-bound");
    const privBound = await resource("bot-priv-bound");
    const pubShared = await resource("bot-pub-shared");
    const creatorless = await resource("bot-creatorless");
    store.sqlite.prepare("UPDATE community_page SET bot_id = NULL WHERE id = 'bot-creatorless'").run();

    await pageBindingStatement(store.db, binding("bot-dm-bound", "dm-message", "bot"));
    await pageBindingStatement(store.db, binding("bot-gdm-bound", "gdm-page-msg", "bot"));
    await pageBindingStatement(store.db, binding("bot-dm-thread-bound", "dm-thread-msg", "bot"));
    await pageBindingStatement(store.db, binding("bot-priv-bound", "priv-root-msg", "bot"));
    await pageBindingStatement(store.db, binding("bot-pub-shared", "pub-share-msg", "bot"));
    // Outsider DM-forward of owner's public Page must NOT poison public publication
    await pageBindingStatement(store.db, binding("bot-pub-shared", "ext-dm-fwd", "reader"));

    reads = [];
    // Branch 1: own unbound Page + creatorless (bot_id=NULL) unbound Page -> allowed
    expect(await preparePagePublication(store.db, "bot", "bot-unbound", "public"))
      .toMatchObject({ ok: true });
    expect(await preparePagePublication(store.db, "sibling-bot", "bot-creatorless", "public"))
      .toMatchObject({ ok: true });
    // Sibling bot cannot steal bot's still-owned unbound Page -> 403
    expect(await preparePagePublication(store.db, "sibling-bot", "bot-unbound", "public"))
      .toMatchObject({ ok: false, status: 403, error: "DM pages cannot be published to external channels" });

    // Readable private-category server channel -> ALLOWED (DM-only rule)
    expect(await preparePagePublication(store.db, "bot", "bot-priv-bound", "public"))
      .toMatchObject({ ok: true });
    // Unreadable private-category server channel (sibling-bot lacks access) -> BLOCKED (403)
    store.sqlite.prepare(
      "INSERT INTO community_server_member (id,server_id,user_id,role,joined_at)"
      + " VALUES ('sib-srv','server','sibling-bot','member','now')",
    ).run();
    expect(await preparePagePublication(store.db, "sibling-bot", "bot-priv-bound", "public"))
      .toMatchObject({ ok: false, status: 403 });

    // DM / group_dm / DM-thread outward -> BLOCKED (403); same-DM & same-group_dm -> ALLOWED
    for (const id of ["bot-dm-bound", "bot-gdm-bound", "bot-dm-thread-bound"]) {
      expect(await preparePagePublication(store.db, "bot", id, "public")).toMatchObject({
        ok: false,
        status: 403,
        error: "DM pages cannot be published to external channels",
      });
    }
    expect(await preparePagePublication(store.db, "bot", "bot-dm-bound", "dm"))
      .toMatchObject({ ok: true });
    expect(await preparePagePublication(store.db, "bot", "bot-gdm-bound", "group-dm"))
      .toMatchObject({ ok: true });

    // Outsider DM-forward does NOT poison owner/sibling publication of public Page
    expect(await preparePagePublication(store.db, "bot", "bot-pub-shared", "public-2"))
      .toMatchObject({ ok: true });
    expect(await preparePagePublication(store.db, "sibling-bot", "bot-pub-shared", "public-2"))
      .toMatchObject({ ok: true });

    // Atomic TOCTOU race in pageBindingStatement rejects DM binding added before commit
    const preparedUnbound = await preparePagePublication(store.db, "bot", "bot-unbound", "public-2");
    expect(preparedUnbound.ok).toBe(true);
    if (preparedUnbound.ok) {
      store.sqlite.prepare(
        "INSERT INTO community_message (id,channel_id,author_id,content,type,seq,created_at)"
        + " VALUES ('dm-race','dm','bot','dm','default',2,'now')",
      ).run();
      await pageBindingStatement(store.db, binding("bot-unbound", "dm-race", "bot"));
      store.sqlite.prepare(
        "INSERT INTO community_message (id,channel_id,author_id,content,type,seq,created_at)"
        + " VALUES ('pub-race','public-2','bot','pub','default',1,'now')",
      ).run();
      expect(() => preparedUnbound.statements("pub-race")[0]!.run()).toThrow(/NOT NULL/);
    }

    // Household bot direct archive read: allowed ONLY for type='page' within 2-branch bot scope
    // (shared/readable static page or creatorless unbound page), never DM/unbound/unreadable-private/docs
    expect(await getReadableAttachmentById(store.db, pubShared.archiveAttachmentId, "sibling-bot"))
      .toMatchObject({ id: pubShared.archiveAttachmentId });
    expect(await getReadableAttachmentById(store.db, creatorless.archiveAttachmentId, "sibling-bot"))
      .toMatchObject({ id: creatorless.archiveAttachmentId });
    expect(await getReadableAttachmentById(store.db, pubShared.archiveAttachmentId, "ext-bot"))
      .toBeNull();
    // Blocked: sibling bot's unbound, DM-only, and unreadable private-category static pages
    for (const blockedArchiveId of [
      unbound.archiveAttachmentId,
      dmBound.archiveAttachmentId,
      privBound.archiveAttachmentId,
    ]) {
      expect(await getReadableAttachmentById(store.db, blockedArchiveId, "sibling-bot"))
        .toBeNull();
    }
    // Blocked on attachable / scoped options even for shared static page
    expect(await getBotAttachableAttachmentById(
      store.db,
      pubShared.archiveAttachmentId,
      "sibling-bot",
      { targetChannelId: "public" },
    )).toBeNull();
    expect(await getReadableAttachmentById(store.db, pubShared.archiveAttachmentId, "sibling-bot", {
      excludeDmExceptChannelId: null,
    })).toBeNull();
    expect(await getReadableAttachmentById(store.db, pubShared.archiveAttachmentId, "sibling-bot", {
      channelId: "public",
    })).toBeNull();

    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
  });

  it("blocks sibling bots from reading docs, slides, and dashboard archive attachments", async () => {
    store.sqlite.prepare(
      "INSERT INTO community_server_member (id,server_id,user_id,role,joined_at)"
      + " VALUES ('sib-nonstatic','server','sibling-bot','member','now')",
    ).run();
    const archiveIds: string[] = [];
    for (const kind of ["docs", "slides", "dashboard"] as const) {
      const arc = await createAttachment(store.db, {
        uploaderId: "bot",
        r2Key: `attachments/${kind}-arc.zip`,
        filename: `${kind}.zip`,
        contentType: "application/zip",
        size: 64,
      });
      await createPage(store.db, {
        id: `pub-${kind}`,
        artifactId: `art_${kind}_pub`,
        archiveAttachmentId: arc.id,
        ownerUserId: "owner",
        botId: "bot",
        type: kind,
        title: `Public ${kind}`,
        createdAt: "now",
      });
      await pageBindingStatement(store.db, binding(`pub-${kind}`, "public-message", "bot"));
      archiveIds.push(arc.id);
    }
    reads = [];
    for (const archiveId of archiveIds) {
      expect(await getReadableAttachmentById(store.db, archiveId, "sibling-bot")).toBeNull();
      // Creator bot (uploader) still reads its own upload
      expect(await getReadableAttachmentById(store.db, archiveId, "bot"))
        .toMatchObject({ id: archiveId });
    }
    for (const query of reads) assertNoBusinessTableScans(store.sqlite, query);
  });

  it(
    "blocks archived page delegation and creator-bot wakes on read-only/muted/unfriended surfaces",
    async () => {
    const now = "2026-12-29T00:00:00.000Z";
    const appPage = await resource("pg-wake-guard");
    const docArchive = await createAttachment(store.db, {
      uploaderId: "bot",
      r2Key: "attachments/doc-wake-guard.md",
      filename: "doc.md",
      contentType: "text/markdown",
      size: 64,
    });
    const docPage = await createPage(store.db, {
      id: "doc-wake-guard", artifactId: "art_doc_wg", archiveAttachmentId: docArchive.id,
      ownerUserId: "owner", botId: "bot", type: "docs", title: "Doc Guard", createdAt: now,
    });

    store.sqlite.exec(`
      UPDATE community_server_member SET hide_my_bots = 0
        WHERE server_id = 'server' AND user_id IN ('owner', 'bot');
      INSERT INTO community_channel (
        id, server_id, name, type, posting_policy, bot_default_permission,
        archived, default_notification_level, creator_id, created_at
      ) VALUES
        ('ch-wg-arch', 'server', 'arch', 'text', 'everyone', 'write', 1, NULL, 'owner', '${now}'),
        ('ch-wg-arch-p', 'server', 'arch-p', 'text', 'everyone', 'write', 1, NULL, 'owner', '${now}'),
        ('ch-wg-ro-bot', 'server', 'ro-bot', 'text', 'everyone', 'read', 0, NULL, 'owner', '${now}'),
        ('ch-wg-pr', 'server', 'pr', 'text', 'everyone', 'write', 0, NULL, 'owner', '${now}'),
        ('ch-wg-adm', 'server', 'adm', 'text', 'admins_only', 'write', 0, NULL, 'owner', '${now}'),
        ('ch-wg-def-none', 'server', 'def-none', 'text', 'everyone', 'write', 0, 'nothing', 'owner', '${now}'),
        ('ch-wg-p-none', 'server', 'p-none', 'text', 'everyone', 'write', 0, 'nothing', 'owner', '${now}'),
        ('ch-wg-dm-nf', NULL, '', 'dm', 'everyone', 'write', 0, NULL, 'owner', '${now}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm-wg-pr', 'ch-wg-pr', 'bot', 'perm_read', '${now}'),
        ('cm-wg-adm-r', 'ch-wg-adm', 'reader', 'poster', '${now}'),
        ('cm-wg-dm-1', 'ch-wg-dm-nf', 'bot', 'access', '${now}'),
        ('cm-wg-dm-2', 'ch-wg-dm-nf', 'reader', 'access', '${now}');
      INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
        ('m-wg-arch', 'ch-wg-arch', 'bot', 'p', 'default', 1, '${now}'),
        ('m-wg-arch-p', 'ch-wg-arch-p', 'bot', 'p', 'default', 1, '${now}'),
        ('m-wg-ro-bot', 'ch-wg-ro-bot', 'bot', 'p', 'default', 1, '${now}'),
        ('m-wg-pr', 'ch-wg-pr', 'bot', 'p', 'default', 1, '${now}'),
        ('m-wg-adm', 'ch-wg-adm', 'owner', 'p', 'default', 1, '${now}'),
        ('m-wg-def-none', 'ch-wg-def-none', 'bot', 'p', 'default', 1, '${now}'),
        ('m-wg-p-none', 'ch-wg-p-none', 'bot', 'p', 'default', 1, '${now}'),
        ('m-wg-dm-nf', 'ch-wg-dm-nf', 'bot', 'p', 'default', 1, '${now}');
      INSERT INTO community_channel (
        id, server_id, parent_channel_id, parent_message_id, name, type,
        archived, default_notification_level, creator_id, created_at
      ) VALUES
        ('th-wg-arch', 'server', 'ch-wg-arch-p', 'm-wg-arch-p', 'th-a', 'thread', 0, NULL, 'owner', '${now}'),
        ('th-wg-p-none', 'server', 'ch-wg-p-none', 'm-wg-p-none', 'th-n', 'thread', 0, NULL, 'owner', '${now}'),
        ('th-wg-pub', 'server', 'public', 'public-message', 'th-pub', 'thread', 0, NULL, 'owner', '${now}');
      INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
        ('m-wg-th-arch', 'th-wg-arch', 'bot', 'p', 'default', 1, '${now}'),
        ('m-wg-th-p-none', 'th-wg-p-none', 'bot', 'p', 'default', 1, '${now}'),
        ('m-wg-th-pub', 'th-wg-pub', 'bot', 'p', 'default', 1, '${now}');
    `);
    for (const [msgId, authorId] of [
      ["public-message", "bot"],
      ["m-wg-arch", "bot"],
      ["m-wg-th-arch", "bot"],
      ["m-wg-ro-bot", "bot"],
      ["m-wg-pr", "bot"],
      ["m-wg-adm", "owner"],
      ["m-wg-def-none", "bot"],
      ["m-wg-th-p-none", "bot"],
      ["m-wg-th-pub", "bot"],
      ["m-wg-dm-nf", "bot"],
    ] as const) {
      await pageBindingStatement(store.db, binding(appPage.id, msgId, authorId));
    }
    await pageBindingStatement(store.db, binding(docPage.id, "m-wg-arch", "bot"));
    await pageBindingStatement(store.db, binding(docPage.id, "m-wg-th-arch", "bot"));

    // 1. Archived channel & thread under archived parent: external reader without grant has canWrite/canSend false
    for (const msgId of ["m-wg-arch", "m-wg-th-arch"]) {
      const acc = await resolvePageInteractiveAccess(
        store.db, appPage.id, { kind: "human", userId: "reader" }, msgId,
      );
      expect(acc?.canWrite).toBe(false);
      expect(await resolvePageCreatorBot(store.db, acc!, "reader")).toBeNull();
      const docAcc = await resolveDocAccess(
        store.db, docPage.id, { kind: "human", userId: "reader" }, msgId,
      );
      expect(docAcc?.canEdit).toBe(false);
    }
    // Grant explicit writer for creator-bot wake tests below
    await grantPageWriter(store.db, { pageId: appPage.id, userId: "reader", grantedBy: "owner" });
    // Direct resolvePageCreatorBot with archived channel also fails closed
    expect(await resolvePageCreatorBot(store.db, {
      page: { botId: "bot", ownerUserId: "owner", type: "page" },
      canWrite: true,
      visibilityScopes: [],
      writableChannels: [{
        channelId: "ch-wg-arch",
        scope: { kind: "server", serverId: "server", viewerId: "reader", revealToOwner: true },
      }],
    }, "reader")).toBeNull();
    // Owner keeps write + send on own page even when linked to archived channel
    const ownArch = await resolvePageInteractiveAccess(
      store.db, appPage.id, { kind: "human", userId: "owner" }, "m-wg-arch",
    );
    expect(ownArch?.canWrite).toBe(true);
    expect(await resolvePageCreatorBot(store.db, ownArch!, "owner")).toMatchObject({ id: "bot" });

    // 2. Creator-bot write restrictions (channel_read_only, perm_read, admins_only, unfriended DM)
    for (const msgId of ["m-wg-ro-bot", "m-wg-pr", "m-wg-adm", "m-wg-dm-nf"]) {
      const acc = await resolvePageInteractiveAccess(
        store.db, appPage.id, { kind: "human", userId: "reader" }, msgId,
      );
      expect(await resolvePageCreatorBot(store.db, acc!, "reader")).toBeNull();
    }

    // 3. server_read_only on bot blocks creator-bot wake while reader still has canWrite
    const pubAcc = await resolvePageInteractiveAccess(
      store.db, appPage.id, { kind: "human", userId: "reader" }, "public-message",
    );
    expect(pubAcc?.canWrite).toBe(true);
    expect(await resolvePageCreatorBot(store.db, pubAcc!, "reader")).toMatchObject({ id: "bot" });
    const setBotMode = (mode: "read_only" | "read_write") =>
      store.sqlite
        .prepare(
          "UPDATE community_server_member SET bot_access_mode = ?"
          + " WHERE server_id = 'server' AND user_id = 'bot'",
        )
        .run(mode);
    setBotMode("read_only");
    expect(await resolvePageCreatorBot(store.db, pubAcc!, "reader")).toBeNull();
    const stubPageHost = {
      fetch: async () => Response.json({
        directUrl: "https://alook.page/direct/wg",
        contentOrigin: "https://alook.page",
      }),
    };
    const roViewer = await issuePageViewer(
      store.db, appPage.id, "reader", "https://alook.page", Date.now(), "public-message",
      { serviceKey: "k".repeat(32), pageHost: stubPageHost },
    );
    expect(roViewer).toMatchObject({ canWrite: true, canSend: false, botName: null });
    const archViewer = await issuePageViewer(
      store.db, appPage.id, "reader", "https://alook.page", Date.now(), "m-wg-arch",
      { serviceKey: "k".repeat(32), pageHost: stubPageHost },
    );
    expect(archViewer).toMatchObject({ canWrite: true, canSend: false, botName: null });
    setBotMode("read_write");

    // 4. Notification level = 'nothing' (channel default, parent default, user parent, user server)
    for (const msgId of ["m-wg-def-none", "m-wg-th-p-none"]) {
      const acc = await resolvePageInteractiveAccess(
        store.db, appPage.id, { kind: "human", userId: "reader" }, msgId,
      );
      expect(acc?.canWrite).toBe(true);
      expect(await resolvePageCreatorBot(store.db, acc!, "reader")).toBeNull();
    }
    const pubThreadAcc = await resolvePageInteractiveAccess(
      store.db, appPage.id, { kind: "human", userId: "reader" }, "m-wg-th-pub",
    );
    expect(await resolvePageCreatorBot(store.db, pubThreadAcc!, "reader")).toMatchObject({ id: "bot" });
    store.sqlite.exec(`
      INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
      VALUES ('ns-wg-parent', 'bot', NULL, 'public', 'nothing');
    `);
    expect(await resolvePageCreatorBot(store.db, pubThreadAcc!, "reader")).toBeNull();
    store.sqlite.prepare("DELETE FROM community_notification_setting WHERE id = 'ns-wg-parent'").run();
    store.sqlite.exec(`
      INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
      VALUES ('ns-wg-srv', 'bot', 'server', NULL, 'nothing');
    `);
    expect(await resolvePageCreatorBot(store.db, pubAcc!, "reader")).toBeNull();
    // Channel-level 'mentions' overrides server-level 'nothing' -> allowed again
    store.sqlite.exec(`
      INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
      VALUES ('ns-wg-ch', 'bot', NULL, 'public', 'mentions');
    `);
    expect(await resolvePageCreatorBot(store.db, pubAcc!, "reader")).toMatchObject({ id: "bot" });
  });

  it("propagates isLive/liveTicket in viewer APIs and fails closed on public-share sync", async () => {
    const secret = "page-viewer-live-secret-32-bytes-ok";
    const archive = await createAttachment(store.db, {
      uploaderId: "bot", r2Key: "attachments/live.zip", filename: "live.zip", contentType: "application/zip", size: 64,
    });
    const pubTok = "P".repeat(43);
    const livePage = await createPage(store.db, {
      id: "live-html-1", artifactId: "art_livehtml1234", archiveAttachmentId: archive.id,
      ownerUserId: "owner", botId: "bot", type: "page", title: "Live App", createdAt: "now",
    });
    await setPagePublicShareToken(store.db, livePage!.id, "owner", pubTok);
    await pageBindingStatement(store.db, {
      id: livePage!.id, messageId: "public-message", authorId: "bot", botPublishTargetChannelId: "public",
    });
    const liveHost = {
      fetch: async () => Response.json({
        directUrl: "https://art-livehtml1234.alook.page/_p/v1/sig/index.html",
        contentOrigin: "https://art-livehtml1234.alook.page", isLive: true, liveTicket: "live.ticket.value",
      }),
    };
    expect(await issuePageViewer(
      store.db, livePage!.id, "reader", "https://page.alook.ai", 1_780_000_000_000, "public-message",
      { serviceKey: secret, pageHost: liveHost },
    )).toMatchObject({ isLive: true, liveTicket: "live.ticket.value" });
    expect(await issuePublicPageViewer(
      store.db, pubTok, "https://page.alook.ai", 1_780_000_000_000, { serviceKey: secret, pageHost: liveHost },
    )).toMatchObject({ isLive: true, liveTicket: "live.ticket.value" });

    const okHost = { fetch: async () => new Response(JSON.stringify({ synced: true }), { status: 200 }) };
    const badHost = { fetch: async () => new Response("down", { status: 503 }) };
    const throwHost = { fetch: async () => { throw new Error("net"); } };
    const baseEnv = { ALOOK_PAGE_ORIGIN: "https://page.alook.ai", ALOOK_PAGE_SERVICE_KEY: secret };
    expect(await syncPageHostPublicShare({}, "art_1234567890", "a".repeat(24))).toBe(true);
    expect(await syncPageHostPublicShare({ ...baseEnv, ALOOK_PAGE_HOST: okHost }, "art_1234567890", "a".repeat(24)))
      .toBe(true);
    expect(await syncPageHostPublicShare({ ...baseEnv, ALOOK_PAGE_HOST: badHost }, "art_1234567890", "a".repeat(24)))
      .toBe(false);
    expect(await syncPageHostPublicShare({ ...baseEnv, ALOOK_PAGE_HOST: throwHost }, "art_1234567890", "a".repeat(24)))
      .toBe(false);

    // proxyPageLiveKv: missing config, prod binding, localhost dev origin, and network throw
    expect(await proxyPageLiveKv({}, "art_1234567890", { method: "GET" })).toBeNull();
    expect(await proxyPageLiveKv({ ...baseEnv, NODE_ENV: "production" }, "art_1234567890", { method: "GET" }))
      .toBeNull();
    const seenKvReqs: Request[] = [];
    const kvHost = {
      fetch: async (req: Request) => {
        seenKvReqs.push(req);
        return Response.json({ entries: { score: 1 } });
      },
    };
    const kvGet = await proxyPageLiveKv(
      { ...baseEnv, ALOOK_PAGE_HOST: kvHost },
      "art_1234567890",
      { method: "GET", key: "score" },
    );
    expect(kvGet?.status).toBe(200);
    expect(seenKvReqs[0]!.url).toBe("https://art-1234567890.page.alook.ai/_alook/live/kv?k=score");
    expect(seenKvReqs[0]!.headers.get("origin")).toBe("https://art-1234567890.page.alook.ai");
    expect(seenKvReqs[0]!.headers.get("authorization")).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const kvLocalPost = await proxyPageLiveKv(
      {
        ALOOK_PAGE_ORIGIN: "http://localhost:8795",
        ALOOK_PAGE_SERVICE_KEY: secret,
        ALOOK_PAGE_HOST: kvHost,
        NODE_ENV: "development",
      },
      "art_1234567890",
      { method: "POST", body: { op: "set", key: "score", value: 2 } },
    );
    expect(kvLocalPost?.status).toBe(200);
    expect(seenKvReqs[1]!.url).toBe("http://art-1234567890.localhost:8795/_alook/live/kv");
    for (const loopbackOrigin of ["http://127.0.0.1:8795", "http://[::1]:8795"]) {
      const res = await proxyPageLiveKv(
        {
          ALOOK_PAGE_ORIGIN: loopbackOrigin,
          ALOOK_PAGE_SERVICE_KEY: secret,
          ALOOK_PAGE_HOST: kvHost,
          NODE_ENV: "development",
        },
        "art_1234567890",
        { method: "GET" },
      );
      expect(res?.status).toBe(200);
      expect(seenKvReqs.at(-1)!.url).toBe("http://art-1234567890.localhost:8795/_alook/live/kv");
    }
    expect(await proxyPageLiveKv({ ...baseEnv, ALOOK_PAGE_HOST: throwHost }, "art_1234567890", { method: "GET" }))
      .toBeNull();

    // hasSharedDmOrGroupDm checks indexed DM / Group DM overlap without full scans (single & multi scope)
    store.sqlite.exec(`
      INSERT INTO community_channel (id, type, created_at) VALUES ('gdm_shared', 'group_dm', 'now');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('gdm_m1', 'gdm_shared', 'bot', 'access', 'now'),
        ('gdm_m2', 'gdm_shared', 'outsider', 'access', 'now');
    `);
    reads = [];
    expect(await hasSharedDmOrGroupDm(store.db, ["bot"], "reader")).toBe(true);
    expect(await hasSharedDmOrGroupDm(store.db, ["owner"], "reader")).toBe(false);
    expect(await hasSharedDmOrGroupDm(store.db, ["owner"], "outsider")).toBe(false);

    // Owner issuePageViewer resolves creator bot in 1 D1 wave using joined creatorBot* columns (0 extra user queries)
    const getUsersSpy = vi.spyOn(queries.user, "getUsersByIdsInternal");
    const ownerHost = {
      fetch: async () => Response.json({
        directUrl: "https://art-livehtml1234.alook.page/_p/v1/sig/index.html",
        contentOrigin: "https://art-livehtml1234.alook.page",
      }),
    };
    reads = [];
    const ownerViewer = await issuePageViewer(
      store.db, livePage!.id, "owner", "https://page.alook.ai", 1_780_000_000_000, "public-message",
      { serviceKey: secret, pageHost: ownerHost },
    );
    expect(ownerViewer).toMatchObject({ canManageShare: true, canWrite: true, canSend: true, botName: "bot" });
    expect(getUsersSpy).not.toHaveBeenCalled();
    expect(reads).toHaveLength(1);

    // Unlinked owner open (getOwnedPage path) also resolves creator bot in 1 D1 wave with 0 extra user queries
    const ownerDirect = await issuePageViewer(
      store.db, livePage!.id, "owner", "https://page.alook.ai", 1_780_000_000_000, undefined,
      { serviceKey: secret, pageHost: ownerHost },
    );
    expect(ownerDirect).toMatchObject({ canManageShare: true, canWrite: true, canSend: true, botName: "bot" });
    expect(getUsersSpy).not.toHaveBeenCalled();

    // Soft-deleted creator bot still yields canSend=false with 0 extra user queries
    store.sqlite.exec(`UPDATE user SET deletedAt = 1764547200000 WHERE id = 'bot';`);
    const deletedBotViewer = await issuePageViewer(
      store.db, livePage!.id, "owner", "https://page.alook.ai", 1_780_000_000_000, "public-message",
      { serviceKey: secret, pageHost: ownerHost },
    );
    expect(deletedBotViewer).toMatchObject({ canManageShare: true, canWrite: true, canSend: false, botName: null });
    expect(getUsersSpy).not.toHaveBeenCalled();
    store.sqlite.exec(`UPDATE user SET deletedAt = NULL WHERE id = 'bot';`);

    // issuePageViewer replica-miss fallback to primaryDb resolves creator bot in 1 fallback wave
    const staleReplica = createMigratedDb();
    try {
      const fallbackViewer = await issuePageViewer(
        staleReplica.db, livePage!.id, "owner", "https://page.alook.ai", 1_780_000_000_000, "public-message",
        { serviceKey: secret, pageHost: ownerHost, fallbackDb: store.db },
      );
      expect(fallbackViewer).toMatchObject({ canManageShare: true, canWrite: true, canSend: true, botName: "bot" });
      expect(getUsersSpy).not.toHaveBeenCalled();
    } finally {
      staleReplica.sqlite.close();
    }
    getUsersSpy.mockRestore();
    expect(await hasSharedDmOrGroupDm(store.db, ["bot", "owner"], "outsider")).toBe(true);
    expect(await hasSharedDmOrGroupDm(store.db, ["reader"], "outsider")).toBe(false);
    expect(await hasSharedDmOrGroupDm(store.db, ["bot"], "bot")).toBe(false);
    expect(await hasSharedDmOrGroupDm(store.db, [], "reader")).toBe(false);
    for (const q of reads) assertNoBusinessTableScans(store.sqlite, q);
  });
});
