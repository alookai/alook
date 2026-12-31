import { describe, expect, it } from "vitest";
import {
  ACCESS_MODES,
  ACCESS_TIERS,
  allowsAccessTier,
  CHANNEL_CAPABILITIES,
  CHANNEL_CAPABILITY_ACCESS_TIER,
  evaluateChannelCapability,
  formatAccessDeniedError,
  isAccessMode,
  normalizeAccessMode,
  projectMemberAccessMode,
  resolveEffectiveChannelAccess,
} from "../../src/lib/community-capabilities";
import { resolveAndAuthorize } from "../../src/community/kernel/authorize";
import {
  authorizeHouseholdBotPageMutation,
  resolveDocAccess,
  resolvePageInteractiveAccess,
} from "../../src/community/doc-storage";
import { updatePageArchive } from "../../src/community/page-publish";
import {
  evaluateKernelMessageSurfaceAccess,
  evaluatePrefetchedMessageSurfaceAccess,
  requireChannelAccess,
  requireMessageSurfaceCommunicationAccess,
} from "../../src/community/permissions";
import { createInvite, useInvite } from "../../src/db/queries/community/invite";
import {
  addMember,
  listOwnedBotPreferencesInServer,
  listServerPreferencesForUser,
  setServerBotPreferences,
} from "../../src/db/queries/community/member";
import { isPageBoundToReadOnlyServerForBot } from "../../src/db/queries/community/page";
import { resolveHiddenBotChannelKeys } from "../../src/db/queries/community/user-profile";
import { getScheduleEventForBotMutation } from "../../src/db/queries/community/schedule";
import { batchReadThreadCreatePreflight } from "../../src/db/queries/community/thread-create-preflight";
import { createMigratedDb } from "../helpers/migrated-db";

const STAMP = "2026-12-28T00:00:00.000Z";

function seedAccessModeFixture() {
  const migrated = createMigratedDb();
  const { sqlite, db } = migrated;
  sqlite.exec(`
    INSERT INTO user (id, name, email, isBot, ownerUserId, deletedAt, discriminator) VALUES
      ('owner', 'Owner', 'owner@t.test', 0, NULL, NULL, '0001'),
      ('owner2', 'Owner2', 'owner2@t.test', 0, NULL, NULL, '0003'),
      ('human', 'Human', 'human@t.test', 0, NULL, NULL, '0002'),
      ('bot_rw', 'BotRW', 'brw@t.test', 1, 'owner', NULL, '0010'),
      ('bot_ro', 'BotRO', 'bro@t.test', 1, 'owner', NULL, '0011'),
      ('bot_hidden_ro', 'BotHidRO', 'bhro@t.test', 1, 'owner2', NULL, '0014');

    INSERT INTO community_machine (id, user_id, display_name, created_at, updated_at) VALUES
      ('m1', 'owner', 'Mac', '${STAMP}', '${STAMP}'),
      ('m2', 'owner2', 'Mac2', '${STAMP}', '${STAMP}');
    INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
      ('bot_rw', 'm1', 'claude', 1, '${STAMP}'),
      ('bot_ro', 'm1', 'claude', 1, '${STAMP}'),
      ('bot_hidden_ro', 'm2', 'claude', 1, '${STAMP}');

    INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
      ('srv', 'Acme', '1234', 'owner', '${STAMP}');

    INSERT INTO community_server_member (
      id, server_id, user_id, role, hide_my_bots,
      allow_bot_in_private_without_owner, bot_access_mode, joined_at
    ) VALUES
      ('sm_owner', 'srv', 'owner', 'owner', 0, 0, 'read_only', '${STAMP}'),
      ('sm_owner2', 'srv', 'owner2', 'member', 1, 0, 'read_write', '${STAMP}'),
      ('sm_human', 'srv', 'human', 'member', 1, 0, 'read_only', '${STAMP}'),
      ('sm_brw', 'srv', 'bot_rw', 'member', 0, 0, 'read_write', '${STAMP}'),
      ('sm_bro', 'srv', 'bot_ro', 'member', 0, 0, 'read_only', '${STAMP}'),
      ('sm_bhro', 'srv', 'bot_hidden_ro', 'member', 1, 0, 'read_only', '${STAMP}');

    INSERT INTO community_channel (
      id, server_id, name, type, posting_policy, bot_default_permission,
      last_seq, last_visible_seq, created_at
    ) VALUES
      ('ch_open', 'srv', 'general', 'text', 'everyone', 'write', 1, 1, '${STAMP}'),
      ('ch_ro', 'srv', 'announcements', 'text', 'everyone', 'read', 1, 1, '${STAMP}'),
      ('ch_admin', 'srv', 'admins', 'text', 'admins_only', 'write', 1, 1, '${STAMP}'),
      ('ch_none', 'srv', 'secret-bots', 'text', 'everyone', 'none', 1, 1, '${STAMP}');

    INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
      ('msg_open_1', 'ch_open', 'owner', 'hello open', 1, '${STAMP}'),
      ('msg_ro_1', 'ch_ro', 'owner', 'hello ro', 1, '${STAMP}'),
      ('msg_admin_1', 'ch_admin', 'owner', 'hello admin', 1, '${STAMP}');

    INSERT INTO community_attachment (
      id, uploader_id, r2_key, filename, content_type, size, upload_scope, created_at
    ) VALUES
      ('att_open', 'owner', 'attachments/sha256/open', 'doc.txt', 'text/plain', 12, 'human', '${STAMP}'),
      ('att_adm', 'owner', 'attachments/sha256/adm', 'adm.md', 'text/markdown', 12, 'bot', '${STAMP}'),
      ('att_dr', 'owner', 'attachments/sha256/dr', 'dr.md', 'text/markdown', 12, 'bot', '${STAMP}');

    INSERT INTO community_page (
      id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at
    ) VALUES
      ('pg_srv', 'art_srv', 'att_open', 'owner', 'bot_rw', 'page', 'Server Page', '${STAMP}'),
      ('pg_adm', 'art_adm', 'att_adm', 'owner', 'bot_rw', 'docs', 'Admin Doc', '${STAMP}'),
      ('pg_draft', 'art_dr', 'att_dr', 'owner', 'bot_ro', 'docs', 'Draft Doc', '${STAMP}');

    INSERT INTO community_message_page (message_id, page_id) VALUES
      ('msg_open_1', 'pg_srv'),
      ('msg_admin_1', 'pg_adm');
  `);
  return { sqlite, db };
}

describe("2-state access mode & actor-agnostic Read/Write capability tier", () => {
  it("classifies Read vs Write capabilities uniformly across humans, bots, and SDK", () => {
    expect(ACCESS_MODES).toEqual(["read_write", "read_only"]);
    expect(isAccessMode("read_only")).toBe(true);
    expect(isAccessMode("read_write")).toBe(true);
    expect(isAccessMode("write_only")).toBe(false);
    expect(normalizeAccessMode(undefined)).toBe("read_write");
    expect(normalizeAccessMode("write_only")).toBe("read_write");

    expect(projectMemberAccessMode({ isBot: false, botAccessMode: "read_only" })).toBe("read_write");
    expect(projectMemberAccessMode({ isBot: 0, botAccessMode: "read_only" })).toBe("read_write");
    expect(projectMemberAccessMode({ isBot: true, botAccessMode: "read_only" })).toBe("read_only");
    expect(projectMemberAccessMode({ isBot: 1, botAccessMode: "read_write" })).toBe("read_write");

    // Exhaustive 3-tier (read / self_state / write) map across all ChannelCapability values
    expect(ACCESS_TIERS).toEqual(["read", "self_state", "write"]);
    for (const cap of CHANNEL_CAPABILITIES) {
      expect(ACCESS_TIERS).toContain(CHANNEL_CAPABILITY_ACCESS_TIER[cap]);
      expect(CHANNEL_CAPABILITY_ACCESS_TIER[cap] === "write").toBe(cap !== "channel.read");
    }
    expect(allowsAccessTier("read_only", "read")).toBe(true);
    expect(allowsAccessTier("read_only", "self_state")).toBe(true);
    expect(allowsAccessTier("read_only", "write")).toBe(false);
    expect(allowsAccessTier("read_write", "write")).toBe(true);
    expect(allowsAccessTier(undefined, "write")).toBe(true);

    expect(formatAccessDeniedError("server_read_only", "fallback")).toBe(
      "This bot is set to read-only in this server",
    );
    expect(formatAccessDeniedError("channel_read_only", "fallback")).toBe(
      "This channel is read-only",
    );
    expect(formatAccessDeniedError(null, "fallback")).toBe("fallback");

    // Effective access: read_only blocks writes even with poster override or hide_my_bots=1
    const bot = { userId: "b1", role: "member", isBot: true };
    const hiddenBot = { userId: "b2", role: "member", isBot: true, applyBotDefault: false };
    expect(
      resolveEffectiveChannelAccess(
        { postingPolicy: "everyone", botDefaultPermission: "write" },
        bot,
        "poster",
        "read_only",
      ),
    ).toMatchObject({
      canRead: true,
      canWrite: false,
      writeBlockedReason: "server_read_only",
    });
    expect(
      resolveEffectiveChannelAccess(
        { postingPolicy: "everyone", botDefaultPermission: "none" },
        hiddenBot,
        null,
        "read_only",
      ),
    ).toMatchObject({
      canRead: true,
      canWrite: false,
      writeBlockedReason: "server_read_only",
    });

    // Actor-agnostic channel.react: read_write keeps react on admins_only; read_only blocks react
    const human = { userId: "u1", role: "member", isBot: false };
    expect(
      evaluateChannelCapability(human, "channel.react", {
        isPrivate: false,
        isCreator: false,
        isChannelMember: true,
        postingPolicy: "admins_only",
        memberAccessMode: "read_write",
      }),
    ).toBe(true);
    expect(
      evaluateChannelCapability(bot, "channel.react", {
        isPrivate: false,
        isCreator: false,
        isChannelMember: true,
        postingPolicy: "admins_only",
        memberAccessMode: "read_write",
      }),
    ).toBe(true);
    expect(
      evaluateChannelCapability(bot, "channel.react", {
        isPrivate: false,
        isCreator: false,
        isChannelMember: true,
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        memberAccessMode: "read_only",
      }),
    ).toBe(false);
    expect(
      evaluateChannelCapability(human, "channel.manage", {
        isPrivate: false,
        isCreator: false,
        isChannelMember: true,
        memberAccessMode: "read_only",
      }),
    ).toBe(false);
  });
});

describe("bot_access_mode SSOT storage, inheritance, kernel & household Page enforcement", () => {
  it("persists owner default, per-bot override, and inherits on addMember & useInvite", async () => {
    const { sqlite, db } = seedAccessModeFixture();
    try {
      sqlite.exec(`
        UPDATE community_server_member SET bot_access_mode = 'read_only'
        WHERE server_id = 'srv' AND user_id = 'owner2';
        INSERT INTO user (id, name, email, isBot, ownerUserId, deletedAt, discriminator) VALUES
          ('bot_new1', 'BotNew1', 'bn1@t.test', 1, 'owner', NULL, '0020'),
          ('bot_new2', 'BotNew2', 'bn2@t.test', 1, 'owner2', NULL, '0021'),
          ('human_new', 'HumanNew', 'hn@t.test', 0, NULL, NULL, '0022');
      `);
      // Owner's row has bot_access_mode='read_only' -> joining bot inherits 'read_only'; human gets 'read_write'
      await addMember(db, { serverId: "srv", userId: "bot_new1" });
      await addMember(db, { serverId: "srv", userId: "human_new" });
      const invite = await createInvite(db, { serverId: "srv", createdBy: "owner" });
      await useInvite(db, invite.token, "bot_new2", { ownerUserId: "owner2" });
      sqlite.exec(`
        INSERT INTO user (id, name, email, isBot, ownerUserId, deletedAt, discriminator) VALUES
          ('human_inv', 'HumanInv', 'hinv@t.test', 0, NULL, NULL, '0023');
      `);
      await useInvite(db, invite.token, "human_inv");

      const prefsAfterJoin = await listOwnedBotPreferencesInServer(db, "srv", "owner");
      expect(prefsAfterJoin.find((b) => b.botId === "bot_new1")?.botAccessMode).toBe("read_only");
      const owner2Prefs = await listOwnedBotPreferencesInServer(db, "srv", "owner2");
      expect(owner2Prefs.find((b) => b.botId === "bot_new2")?.botAccessMode).toBe("read_only");

      const humanPrefs = await listServerPreferencesForUser(db, "human_new");
      expect(humanPrefs[0]?.botAccessMode).toBe("read_write");

      // Owner-level update applies to owner row + all owned bots in server
      const ownerUpdated = await setServerBotPreferences(db, {
        serverId: "srv",
        userId: "owner",
        botAccessMode: "read_write",
      });
      expect(ownerUpdated?.botAccessMode).toBe("read_write");
      expect(ownerUpdated?.botPreferences.every((b) => b.botAccessMode === "read_write")).toBe(true);

      // Per-bot override updates ONLY that bot without altering owner default
      const perBotUpdated = await setServerBotPreferences(db, {
        serverId: "srv",
        userId: "owner",
        botId: "bot_ro",
        botAccessMode: "read_only",
      });
      expect(perBotUpdated?.botAccessMode).toBe("read_write");
      expect(perBotUpdated?.botPreferences.find((b) => b.botId === "bot_ro")?.botAccessMode).toBe(
        "read_only",
      );
      expect(perBotUpdated?.botPreferences.find((b) => b.botId === "bot_rw")?.botAccessMode).toBe(
        "read_write",
      );
    } finally {
      sqlite.close();
    }
  });

  it("enforces read_only in kernel, permissions, thread preflight, household Pages & schedules", async () => {
    const { sqlite, db } = seedAccessModeFixture();
    try {
      // Human owner row has bot_access_mode='read_only', yet human keeps full write access!
      const ownerAuth = await resolveAndAuthorize(db, {
        kind: "channel_id",
        channelId: "ch_open",
        accountId: "owner",
      });
      expect(ownerAuth.ok).toBe(true);
      if (ownerAuth.ok) {
        expect(ownerAuth.resolved.canRead).toBe(true);
        expect(ownerAuth.resolved.canWrite).toBe(true);
        expect(ownerAuth.resolved.canReact).toBe(true);
      }

      // read_only bot: canRead=true, canWrite=false, canReact=false, server_read_only
      const roRefAuth = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/Acme#1234/general",
        accountId: "bot_ro",
      });
      expect(roRefAuth.ok).toBe(true);
      const roAuth = await resolveAndAuthorize(db, {
        kind: "channel_id",
        channelId: "ch_open",
        accountId: "bot_ro",
      });
      expect(roAuth.ok).toBe(true);
      if (roAuth.ok) {
        expect(roAuth.resolved).toMatchObject({
          canRead: true,
          canWrite: false,
          canReact: false,
          writeBlockedReason: "server_read_only",
        });
      }

      // Hidden read_only bot bypasses channel bot_default_permission='none' for read, still blocked on write
      const hidRoAuth = await resolveAndAuthorize(db, {
        kind: "channel_id",
        channelId: "ch_none",
        accountId: "bot_hidden_ro",
      });
      expect(hidRoAuth.ok).toBe(true);
      if (hidRoAuth.ok) {
        expect(hidRoAuth.resolved).toMatchObject({
          canRead: true,
          canWrite: false,
          writeBlockedReason: "server_read_only",
        });
      }

      const roComm = await requireMessageSurfaceCommunicationAccess(db, "ch_open", "bot_ro");
      expect(roComm).toEqual({
        ok: false,
        status: 403,
        error: "This bot is set to read-only in this server",
      });

      const roAccess = await requireChannelAccess(db, "ch_open", "bot_ro");
      expect(roAccess.ok).toBe(true);
      if (roAccess.ok) {
        expect(roAccess.value.canWrite).toBe(false);
        expect(roAccess.value.writeBlockedReason).toBe("server_read_only");
      }

      // Thread create preflight propagates serverMemberBotAccessMode into prefetched evaluation
      const preflight = await batchReadThreadCreatePreflight(db, "msg_open_1", "bot_ro");
      const prefAuth = evaluatePrefetchedMessageSurfaceAccess(
        preflight.surfaceContext,
        "bot_ro",
        { isActiveOwnerBot: preflight.actorIsActiveOwnerBot },
      );
      expect(prefAuth.ok).toBe(true);
      if (prefAuth.ok && prefAuth.value.surface === "channel") {
        expect(prefAuth.value.canSend).toBe(false);
        expect(prefAuth.value.writeBlockedReason).toBe("server_read_only");
      }

      // Household bot Page mutation: unbound draft allowed, server read_only blocked,
      // read_write on admins_only allowed (identity!), mock-db fallback safe
      expect(await authorizeHouseholdBotPageMutation({} as never, "pg_srv", "bot_ro")).toEqual({
        ok: true,
      });
      expect(await authorizeHouseholdBotPageMutation(db, "pg_draft", "bot_ro")).toEqual({
        ok: true,
      });
      expect(await authorizeHouseholdBotPageMutation(db, "pg_srv", "bot_ro")).toEqual({
        ok: false,
        status: 403,
        error: "This bot is set to read-only in this server",
      });
      expect(await authorizeHouseholdBotPageMutation(db, "pg_adm", "bot_rw")).toEqual({
        ok: true,
      });
      const roArchiveUpdate = await updatePageArchive(
        db,
        {} as never,
        "owner",
        "bot_ro",
        "pg_srv",
        "att_open",
      );
      expect(roArchiveUpdate).toMatchObject({
        ok: false,
        status: 403,
        error: "This bot is set to read-only in this server",
      });
      const roDocScoped = await resolveDocAccess(
        db,
        "pg_adm",
        { kind: "bot", userId: "bot_ro", ownerUserId: "owner" },
        "msg_admin_1",
      );
      expect(roDocScoped?.canEdit).toBe(false);
      expect(roDocScoped?.writeDeniedError).toBe("This bot is set to read-only in this server");
      const rwDocScoped = await resolveDocAccess(
        db,
        "pg_adm",
        { kind: "bot", userId: "bot_rw", ownerUserId: "owner" },
        "msg_admin_1",
      );
      expect(rwDocScoped?.canEdit).toBe(true);
      const roDoc = await resolveDocAccess(db, "pg_adm", {
        kind: "bot",
        userId: "bot_ro",
        ownerUserId: "owner",
      });
      expect(roDoc?.canEdit).toBe(false);
      expect(roDoc?.writeDeniedError).toBe("This bot is set to read-only in this server");
      const roState = await resolvePageInteractiveAccess(db, "pg_srv", {
        kind: "bot",
        userId: "bot_ro",
        ownerUserId: "owner",
      });
      expect(roState?.canWrite).toBe(false);
      expect(roState?.writeDeniedError).toBe("This bot is set to read-only in this server");

      // P0-1: resolveHiddenBotChannelKeys suppresses wake typing (null) for read_only bots
      // under BOTH hide_my_bots=0 and hide_my_bots=1 while keeping read_write visible
      const wakeHidden = await resolveHiddenBotChannelKeys(db, [
        { botId: "bot_ro", channelId: "ch_open" },
        { botId: "bot_hidden_ro", channelId: "ch_open" },
        { botId: "bot_rw", channelId: "ch_open" },
      ]);
      expect(wakeHidden.get("bot_ro\u0000ch_open")).toBeNull();
      expect(wakeHidden.get("bot_hidden_ro\u0000ch_open")).toBeNull();
      expect(wakeHidden.has("bot_rw\u0000ch_open")).toBe(false);

      // P0-2: Dual-linked DM + read_only server Page stays blocked (single flat query, fail-closed)
      sqlite.exec(`
        INSERT INTO community_channel (id, server_id, name, type, last_seq, last_visible_seq, created_at)
        VALUES ('dm_owner_ro', NULL, '', 'dm', 1, 1, '${STAMP}');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('dm_m1', 'dm_owner_ro', 'owner', 'access', '${STAMP}'),
          ('dm_m2', 'dm_owner_ro', 'bot_ro', 'access', '${STAMP}');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_dm_dual', 'dm_owner_ro', 'bot_ro', '', 1, '${STAMP}');
        INSERT INTO community_message_page (message_id, page_id) VALUES
          ('msg_dm_dual', 'pg_srv');
      `);
      expect(await isPageBoundToReadOnlyServerForBot(db, "pg_draft", "bot_ro")).toBe(false);
      expect(await isPageBoundToReadOnlyServerForBot(db, "pg_srv", "bot_ro")).toBe(true);
      expect(await isPageBoundToReadOnlyServerForBot(db, "pg_adm", "bot_rw")).toBe(false);
      expect(await authorizeHouseholdBotPageMutation(db, "pg_srv", "bot_ro")).toEqual({
        ok: false,
        status: 403,
        error: "This bot is set to read-only in this server",
      });

      // Outsider human/bot binding or forwarding a Page into a read-only server must NOT
      // write-lock the Page owner's bot; owner or household bot binding still locks.
      const fwdEmbed = JSON.stringify([
        {
          kind: "forwarded_message",
          sourceKind: "channel",
          items: [{ authorName: "Owner", content: "hi", createdAt: STAMP }],
        },
      ]);
      sqlite.exec(`
        INSERT INTO community_attachment (
          id, uploader_id, r2_key, filename, content_type, size, upload_scope, created_at
        ) VALUES
          ('att_out', 'owner', 'attachments/sha256/out', 'out.md', 'text/markdown', 12, 'bot', '${STAMP}');
        INSERT INTO community_page (
          id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at
        ) VALUES
          ('pg_out', 'art_out', 'att_out', 'owner', 'bot_ro', 'docs', 'Owner Private Doc', '${STAMP}');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, embeds, created_at) VALUES
          ('msg_out_h', 'ch_open', 'human', 'bound by outsider human', 2, NULL, '${STAMP}'),
          ('msg_out_b', 'ch_open', 'bot_hidden_ro', 'bound by outsider bot', 3, NULL, '${STAMP}'),
          ('msg_out_fwd', 'ch_open', 'human', '', 4, '${fwdEmbed}', '${STAMP}');
        INSERT INTO community_message_page (message_id, page_id) VALUES
          ('msg_out_h', 'pg_out'),
          ('msg_out_b', 'pg_out'),
          ('msg_out_fwd', 'pg_out');
      `);
      expect(await isPageBoundToReadOnlyServerForBot(db, "pg_out", "bot_ro")).toBe(false);
      expect(await authorizeHouseholdBotPageMutation(db, "pg_out", "bot_ro")).toEqual({
        ok: true,
      });

      // Household bot binding into the same read-only server still locks the Page owner's bot.
      sqlite.exec(`
        INSERT INTO community_message (id, channel_id, author_id, content, seq, embeds, created_at) VALUES
          ('msg_hh_b', 'ch_open', 'bot_rw', 'bound by household bot', 5, NULL, '${STAMP}');
        INSERT INTO community_message_page (message_id, page_id) VALUES
          ('msg_hh_b', 'pg_out');
      `);
      expect(await isPageBoundToReadOnlyServerForBot(db, "pg_out", "bot_ro")).toBe(true);
      expect(await authorizeHouseholdBotPageMutation(db, "pg_out", "bot_ro")).toEqual({
        ok: false,
        status: 403,
        error: "This bot is set to read-only in this server",
      });

      // Soft-deleting the binding household bot keeps the read-only write-lock fail-closed
      // while the binding message remains live.
      sqlite.exec(`UPDATE user SET deletedAt = '${STAMP}' WHERE id = 'bot_rw';`);
      expect(await isPageBoundToReadOnlyServerForBot(db, "pg_out", "bot_ro")).toBe(true);
      expect(await authorizeHouseholdBotPageMutation(db, "pg_out", "bot_ro")).toEqual({
        ok: false,
        status: 403,
        error: "This bot is set to read-only in this server",
      });
      sqlite.exec(`UPDATE user SET deletedAt = NULL WHERE id = 'bot_rw';`);

      // Schedule mutation batched query fetches sourceAuthRow with serverMemberBotAccessMode
      sqlite.exec(`
        INSERT INTO community_schedule_event (
          id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes,
          time_zone, recurrence_json, next_run_at_ms, source_message_id, source_channel_id,
          created_at_ms, updated_at_ms
        ) VALUES
          ('ev_ro', 'owner', 'bot_ro', 'RO', 'd', 1900000000000, 30, 'UTC', NULL,
           1900000000000, 'msg_open_1', 'ch_open', 1800000000000, 1800000000000);
      `);
      const found = await getScheduleEventForBotMutation(db, "owner", "ev_ro", "bot_ro");
      expect(found?.sourceAuthRow?.serverMemberBotAccessMode).toBe("read_only");
      const evalSched = evaluateKernelMessageSurfaceAccess(found?.sourceAuthRow, "bot_ro", {
        checkCommunication: true,
        enforcePostingPolicy: false,
      });
      expect(evalSched.ok).toBe(true);
      if (evalSched.ok && evalSched.value.surface === "channel") {
        expect(evalSched.value.writeBlockedReason).toBe("server_read_only");
      }
    } finally {
      sqlite.close();
    }
  });
});
