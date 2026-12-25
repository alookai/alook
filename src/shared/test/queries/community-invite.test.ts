import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import { createInvite, useInvite } from "../../src/db/queries/community/invite";
import { createMigratedDb } from "../helpers/migrated-db";
import { seedUsers } from "../helpers/community-fixtures";

describe("community invite quota consumption", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(async () => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
    await seedUsers(db, [
      { id: "u1", name: "One", discriminator: "0001" },
      { id: "u2", name: "Two", discriminator: "0002" },
    ]);
  });

  afterEach(() => sqlite.close());

  function seedInvite(maxUses: number | null = 1, createdBy: string | null = "owner") {
    sqlite.prepare(`
      INSERT INTO community_server_invite
        (id, server_id, created_by, token, max_uses, uses, created_at)
      VALUES ('iv1', 's1', ?, 'token1', ?, 0, '2026-01-01T00:00:00.000Z')
    `).run(createdBy, maxUses);
  }

  it("admits only one member for the final finite use", async () => {
    seedInvite(1);
    await expect(useInvite(db as never, "token1", "u1")).resolves.not.toBeNull();
    await expect(useInvite(db as never, "token1", "u2")).resolves.toBeNull();

    expect(sqlite.prepare("SELECT uses FROM community_server_invite WHERE id='iv1'").get())
      .toEqual({ uses: 1 });
    expect(sqlite.prepare("SELECT user_id FROM community_server_member ORDER BY user_id").all())
      .toEqual([{ user_id: "u1" }]);
  });

  it("preserves duplicate capacity and rolls back earlier writes after a late analytics failure", async () => {
    seedInvite(null);
    sqlite.prepare("INSERT INTO user (id, name, email, discriminator) VALUES (?, ?, ?, ?)")
      .run("owner", "Owner", "owner@test.local", "0009");
    const first = await useInvite(db as never, "token1", "u1");
    expect(first).not.toBeNull();
    if (!first || "alreadyMember" in first) throw new Error("expected joined result");
    const beforeMembers = sqlite.prepare("SELECT * FROM community_server_member ORDER BY id").all();
    const beforeEvents = sqlite.prepare("SELECT * FROM community_funnel_analytics_event ORDER BY id").all();
    expect(beforeMembers).toHaveLength(1);
    expect(beforeMembers[0]).toMatchObject({ server_id: "s1", user_id: "u1", role: "member" });
    const memberId = (beforeMembers[0] as { id: string }).id;
    expect(first.member.id).toBe(memberId);
    expect(beforeEvents).toHaveLength(1);
    expect(beforeEvents[0]).toMatchObject({
      owner_user_id: "owner", event_name: "invited_human_joined", source_id: memberId,
    });
    expect(sqlite.prepare("SELECT uses FROM community_server_invite WHERE id='iv1'").get())
      .toEqual({ uses: 1 });

    const duplicate = await useInvite(db as never, "token1", "u1");
    expect(duplicate).toEqual({ alreadyMember: true });
    expect(sqlite.prepare("SELECT uses FROM community_server_invite WHERE id='iv1'").get())
      .toEqual({ uses: 1 });
    expect(sqlite.prepare("SELECT * FROM community_server_member ORDER BY id").all()).toEqual(beforeMembers);
    expect(sqlite.prepare("SELECT * FROM community_funnel_analytics_event ORDER BY id").all()).toEqual(beforeEvents);

    sqlite.exec(`
      CREATE TRIGGER reject_late_invite_event
      BEFORE INSERT ON community_funnel_analytics_event
      WHEN NEW.event_name = 'invited_human_joined'
      BEGIN SELECT RAISE(ABORT, 'late analytics insertion rejected'); END;
    `);
    await expect(useInvite(db as never, "token1", "u2")).rejects.toThrow("late analytics insertion rejected");
    expect(sqlite.prepare("SELECT uses FROM community_server_invite WHERE id='iv1'").get())
      .toEqual({ uses: 1 });
    expect(sqlite.prepare("SELECT * FROM community_server_member ORDER BY id").all()).toEqual(beforeMembers);
    expect(sqlite.prepare("SELECT * FROM community_funnel_analytics_event ORDER BY id").all()).toEqual(beforeEvents);
  });

  it("admits a legacy invite without inventing a funnel owner", async () => {
    seedInvite(1, null);

    await expect(useInvite(db as never, "token1", "u1")).resolves.not.toBeNull();

    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM community_funnel_analytics_event").get())
      .toEqual({ count: 0 });
  });

  it("does not consume capacity or create membership when the joining person is absent", async () => {
    seedInvite(1);
    await expect(useInvite(db as never, "token1", "missing")).resolves.toBeNull();
    expect(sqlite.prepare("SELECT uses FROM community_server_invite WHERE id='iv1'").get()).toEqual({ uses: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM community_server_member").get()).toEqual({ count: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM community_funnel_analytics_event").get()).toEqual({ count: 0 });
  });

  it("rejects an invalid complete identity before member or capacity writes", async () => {
    seedInvite(1);
    sqlite.prepare("UPDATE user SET discriminator='' WHERE id='u1'").run();
    await expect(useInvite(db as never, "token1", "u1")).rejects.toThrow();
    expect(sqlite.prepare("SELECT uses FROM community_server_invite WHERE id='iv1'").get()).toEqual({ uses: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM community_server_member").get()).toEqual({ count: 0 });
  });

  it("enforces the active invite cap inside the insert statement", async () => {
    seedInvite(null);

    await expect(createInvite(db as never, {
      serverId: "s1",
      createdBy: "u1",
      maxActive: 1,
    })).resolves.toBeNull();

    expect(sqlite.prepare("SELECT count(*) AS count FROM community_server_invite WHERE server_id='s1'").get())
      .toEqual({ count: 1 });
  });

  it("atomically requires ownerUserId to be an active server member when a bot joins via useInvite", async () => {
    seedInvite(5, "owner");
    sqlite.prepare(
      "INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId) VALUES (?, ?, ?, ?, 1, ?)",
    ).run("bot1", "BotOne", "bot1@test.local", "1001", "owner");

    // Owner is NOT a member of s1 -> bot rejoin fails atomically without consuming invite uses.
    await expect(useInvite(db as never, "token1", "bot1", { ownerUserId: "owner" })).resolves.toBeNull();
    expect(sqlite.prepare("SELECT uses FROM community_server_invite WHERE id='iv1'").get()).toEqual({ uses: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM community_server_member WHERE user_id='bot1'").get())
      .toEqual({ count: 0 });

    // Once owner is a member of s1, bot can join and uses increments.
    sqlite.prepare(`
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
      VALUES ('sm_owner', 's1', 'owner', 'member', '2026-01-01T00:00:00.000Z')
    `).run();
    const joined = await useInvite(db as never, "token1", "bot1", { ownerUserId: "owner" });
    expect(joined).not.toBeNull();
    if (!joined || "alreadyMember" in joined) throw new Error("expected bot join");
    expect(joined.member.userId).toBe("bot1");
    expect(sqlite.prepare("SELECT uses FROM community_server_invite WHERE id='iv1'").get()).toEqual({ uses: 1 });
  });
});
