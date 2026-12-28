import type { DatabaseSync } from "node:sqlite"
import { encodeCommunityUserTargetPathSegment, WS_EVENTS } from "@alook/shared"
import { createDb } from "@alook/shared/db"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
} from "../../../shared/test/helpers/budget-d1"
import { executeAccountDeletion, type ApiAccountDeletionEnv } from "./account-deletion"

const STAMP = "2026-12-28T00:00:00.000Z"

describe("executeAccountDeletion post-commit fanout", () => {
  let sqlite: DatabaseSync | null = null

  afterEach(() => {
    sqlite?.close()
    sqlite = null
  })

  it("routes bot and owner departure through bot-fanout and ServerRoomDO without touching owned servers", async () => {
    sqlite = createMigratedBudgetSqlite()
    const d1 = createBudgetedD1(sqlite).d1
    const db = createDb(d1)
    sqlite.exec(`
      INSERT INTO user (
        id, email, name, discriminator, image, "avatarVersion",
        "isBot", "ownerUserId", "deletedAt", "createdAt", "updatedAt"
      ) VALUES
        ('owner_del', 'owner@del.test', 'DelOwner', '0001', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}'),
        ('bot_del', 'bot@del.test', 'DelBot', '0002', NULL, 0, 1, 'owner_del', NULL, '${STAMP}', '${STAMP}'),
        ('srv_admin', 'admin@del.test', 'Admin', '0003', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}'),
        ('own_member', 'own@del.test', 'OwnMem', '0004', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}'),
        ('gdm_peer', 'gdm@del.test', 'GdmPeer', '0005', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}'),
        ('bot_friend', 'bf@del.test', 'BotFriend', '0006', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}'),
        ('bot_dm_peer', 'bdm@del.test', 'BotDmPeer', '0007', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}'),
        ('owner_friend', 'of@del.test', 'OwnerFriend', '0008', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}');

      INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at)
      VALUES ('m_del', 'owner_del', 'Mac', 'online', '${STAMP}', '${STAMP}');
      INSERT INTO community_machine_credential (id, machine_id, user_id, credential_hash, do_name, created_at)
      VALUES ('cred_del', 'm_del', 'owner_del', 'hash_del', 'do_del', '${STAMP}');
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
      VALUES ('bot_del', 'm_del', 'claude-code', 1, '${STAMP}');

      INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
        ('srv_own', 'OwnSrv', '1001', 'owner_del', '${STAMP}'),
        ('srv_ext', 'ExtSrv', '1002', 'srv_admin', '${STAMP}');

      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_own_o', 'srv_own', 'owner_del', 'owner', 0, '${STAMP}'),
        ('sm_own_b', 'srv_own', 'bot_del', 'member', 0, '${STAMP}'),
        ('sm_own_m', 'srv_own', 'own_member', 'member', 1, '${STAMP}'),
        ('sm_ext_a', 'srv_ext', 'srv_admin', 'owner', 1, '${STAMP}'),
        ('sm_ext_o', 'srv_ext', 'owner_del', 'member', 0, '${STAMP}'),
        ('sm_ext_b', 'srv_ext', 'bot_del', 'member', 0, '${STAMP}');

      INSERT INTO community_channel (id, server_id, name, type, topic, position, creator_id, created_at) VALUES
        ('gdm_1', NULL, 'Group', 'group_dm', '', 0, 'gdm_peer', '${STAMP}'),
        ('dm_bot_peer', NULL, NULL, 'dm', '', 0, 'bot_dm_peer', '${STAMP}');

      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_g_p', 'gdm_1', 'gdm_peer', 'access', '${STAMP}'),
        ('cm_g_o', 'gdm_1', 'owner_del', 'access', '${STAMP}'),
        ('cm_g_b', 'gdm_1', 'bot_del', 'access', '${STAMP}'),
        ('cm_d_p', 'dm_bot_peer', 'bot_dm_peer', 'access', '${STAMP}'),
        ('cm_d_b', 'dm_bot_peer', 'bot_del', 'access', '${STAMP}');

      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('fr_bf', 'bot_friend', 'bot_del', 'accepted', '${STAMP}', '${STAMP}'),
        ('fr_of', 'owner_friend', 'owner_del', 'accepted', '${STAMP}', '${STAMP}');

      INSERT INTO community_schedule_event (
        id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes,
        time_zone, occurrence_count, next_run_at_ms, source_message_id, source_channel_id,
        version, created_at_ms, updated_at_ms
      ) VALUES (
        'sch_1', 'owner_del', 'bot_del', 'Ping', 'hi', 1800000000000, 15,
        'UTC', 1, 1800000000000, 'msg_sch_1', 'gdm_1', 1, 1766880000000, 1766880000000
      );
    `)

    const wsRequests: Array<{ url: string; body: unknown }> = []
    const pending: Promise<unknown>[] = []
    const env: ApiAccountDeletionEnv = {
      DB: d1,
      COMMUNITY_MEDIA: {
        list: vi.fn(async () => ({ objects: [], truncated: false }) as unknown as R2Objects),
        delete: vi.fn(async () => undefined),
      },
      BUG_REPORTS: {
        list: vi.fn(async () => ({ objects: [], truncated: false }) as unknown as R2Objects),
        delete: vi.fn(async () => undefined),
      },
      WS_DO_WORKER: {
        fetch: vi.fn(async (req: string | Request, init?: RequestInit) => {
          const url = typeof req === "string" ? req : req.url
          let body: unknown = null
          if (typeof init?.body === "string") {
            try { body = JSON.parse(init.body) } catch { body = init.body }
          } else if (typeof req !== "string") {
            try { body = await req.clone().json() } catch { body = null }
          }
          wsRequests.push({ url, body })
          return Response.json({ ok: true, sent: 1, closed: 1 })
        }),
      } as unknown as Fetcher,
    }

    const result = await executeAccountDeletion(
      db,
      env,
      { waitUntil: (promise) => { pending.push(promise) } },
      "owner_del",
    )
    expect(result).toEqual({ kind: "deleted" })
    await Promise.all(pending)

    const deliveries = wsRequests.flatMap((req) => {
      const b = req.body as Record<string, unknown> | null
      if (!b) return []
      if (Array.isArray(b.deliveries)) {
        return b.deliveries as Array<{ userId: string; event: Record<string, unknown> }>
      }
      if (Array.isArray(b.userIds) && (b.event || b.message)) {
        const ev = (b.event ?? b.message) as Record<string, unknown>
        return (b.userIds as string[]).map((uid) => ({ userId: uid, event: ev }))
      }
      const userMatch = req.url.match(/\/broadcast\/(?:community\/)?user\/([^/?]+)/)
      if (userMatch && typeof b.type === "string") {
        const prefix = encodeCommunityUserTargetPathSegment("")
        const rawSeg = userMatch[1]!
        const stripped = rawSeg.startsWith(prefix) ? rawSeg.slice(prefix.length) : rawSeg
        return [{ userId: decodeURIComponent(stripped), event: b }]
      }
      return []
    })

    // Owned server gets SERVER_DELETE; non-owned server gets MEMBER_LEAVE + ServerRoomDO offline for owner + bot.
    expect(deliveries).toContainEqual({
      userId: "own_member",
      event: expect.objectContaining({ type: WS_EVENTS.SERVER_DELETE, serverId: "srv_own" }),
    })
    expect(deliveries).toContainEqual({
      userId: "srv_admin",
      event: expect.objectContaining({ type: WS_EVENTS.MEMBER_LEAVE, serverId: "srv_ext", userId: "owner_del" }),
    })
    expect(deliveries).toContainEqual({
      userId: "srv_admin",
      event: expect.objectContaining({ type: WS_EVENTS.MEMBER_LEAVE, serverId: "srv_ext", userId: "bot_del" }),
    })
    expect(
      deliveries.some(
        (d) => d.event.type === WS_EVENTS.MEMBER_LEAVE && d.event.serverId === "srv_own",
      ),
    ).toBe(false)

    const roomPresenceCalls = wsRequests
      .filter((r) => r.url.includes("/presence/room-change"))
      .map((r) => r.body as { serverIds?: string[]; userId?: string; userIds?: string[]; online?: boolean })
    expect(roomPresenceCalls).toContainEqual({
      serverIds: ["srv_ext"],
      userId: "owner_del",
      online: false,
    })
    expect(roomPresenceCalls).toContainEqual({
      serverIds: ["srv_ext"],
      userId: "bot_del",
      online: false,
    })
    expect(roomPresenceCalls.some((c) => c.serverIds?.includes("srv_own"))).toBe(false)

    // Group DM surviving peer receives access removal for both owner and bot.
    expect(deliveries).toContainEqual({
      userId: "gdm_peer",
      event: expect.objectContaining({
        type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
        channelId: "gdm_1",
        serverId: null,
        userId: "owner_del",
        relation: "access",
        present: false,
      }),
    })
    expect(deliveries).toContainEqual({
      userId: "gdm_peer",
      event: expect.objectContaining({
        type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
        channelId: "gdm_1",
        serverId: null,
        userId: "bot_del",
        relation: "access",
        present: false,
      }),
    })

    // Surviving direct peers receive offline PRESENCE_UPDATE; only accepted bot friend receives STATUS_UPDATE clear.
    expect(deliveries).toContainEqual({
      userId: "owner_friend",
      event: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "owner_del", online: false }),
    })
    expect(deliveries).toContainEqual({
      userId: "bot_friend",
      event: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "bot_del", online: false }),
    })
    expect(deliveries).toContainEqual({
      userId: "bot_dm_peer",
      event: expect.objectContaining({ type: WS_EVENTS.PRESENCE_UPDATE, userId: "bot_del", online: false }),
    })
    expect(deliveries).toContainEqual({
      userId: "bot_friend",
      event: expect.objectContaining({
        type: WS_EVENTS.STATUS_UPDATE,
        userId: "bot_del",
        statusEmoji: null,
        statusText: null,
      }),
    })
    expect(
      deliveries.some(
        (d) => d.userId === "bot_dm_peer" && d.event.type === WS_EVENTS.STATUS_UPDATE,
      ),
    ).toBe(false)

    // Deleted owner does NOT receive BOT_RUNTIME_UPDATE / BOT_FOLLOW_UPDATE deliveries; deleted bot receives none.
    expect(
      deliveries.some(
        (d) =>
          d.userId === "owner_del"
          && (d.event.type === WS_EVENTS.BOT_RUNTIME_UPDATE || d.event.type === WS_EVENTS.BOT_FOLLOW_UPDATE),
      ),
    ).toBe(false)
    expect(deliveries.some((d) => d.userId === "bot_del")).toBe(false)
  })

  it("handles deleting a bot-free account with no direct peers cleanly", async () => {
    sqlite = createMigratedBudgetSqlite()
    const d1 = createBudgetedD1(sqlite).d1
    const db = createDb(d1)
    sqlite.exec(`
      INSERT INTO user (
        id, email, name, discriminator, image, "avatarVersion",
        "isBot", "ownerUserId", "deletedAt", "createdAt", "updatedAt"
      ) VALUES
        ('solo_u', 'solo@del.test', 'Solo', '0009', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}');
    `)
    const pending: Promise<unknown>[] = []
    const env: ApiAccountDeletionEnv = {
      DB: d1,
      COMMUNITY_MEDIA: {
        list: vi.fn(async () => ({ objects: [], truncated: false }) as unknown as R2Objects),
        delete: vi.fn(async () => undefined),
      },
      BUG_REPORTS: {
        list: vi.fn(async () => ({ objects: [], truncated: false }) as unknown as R2Objects),
        delete: vi.fn(async () => undefined),
      },
      WS_DO_WORKER: {
        fetch: vi.fn(async () => Response.json({ ok: true, sent: 0, closed: 0 })),
      } as unknown as Fetcher,
    }
    const result = await executeAccountDeletion(
      db,
      env,
      { waitUntil: (promise) => { pending.push(promise) } },
      "solo_u",
    )
    expect(result).toEqual({ kind: "deleted" })
    await Promise.all(pending)
  })
})
