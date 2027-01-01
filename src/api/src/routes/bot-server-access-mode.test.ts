import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  encodeCommunityUserTargetPathSegment,
  WS_EVENTS,
} from "@alook/shared"
import { type Database, queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import type { ApiEnv } from "../types"
import { makeHumanHeaders } from "./route-test-helpers"

let currentDb: Database | null = null

vi.mock("../services/db", () => ({
  getDb: () => {
    if (!currentDb) throw new Error("test db not initialized")
    return currentDb
  },
  getPrimaryDb: () => {
    if (!currentDb) throw new Error("test db not initialized")
    return currentDb
  },
}))

vi.mock("../services/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({
    allowed: true,
    remaining: 99,
    resetAt: Date.now() + 60_000,
  })),
}))

import { app } from "../app"

const SECRET = "bot-server-access-mode-test-secret"
const STAMP = "2026-12-28T00:00:00.000Z"
const MSG_STAMP = "2026-12-28T00:01:00.000Z"

const humanHeaders = (token: string, extra: Record<string, string> = {}) =>
  makeHumanHeaders(SECRET, token, extra)

const botHeaders = (token: string, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${token}`,
  ...extra,
})

const propBody = (channel: string, property: Record<string, unknown>, seq = 1) => ({
  channel,
  seq,
  property,
})

const schedBody = (sourceMessageRef: string, title = "Blocked") => ({
  title,
  startAt: "2030-01-01T10:00:00.000Z",
  timeZone: "UTC",
  sourceMessageRef,
})

function makeEnv(): { env: ApiEnv; wsRequests: Array<{ url: string; body: unknown }> } {
  const wsRequests: Array<{ url: string; body: unknown }> = []
  const r2Objects = new Map<string, { body: Uint8Array; contentType: string }>([
    ["attachments/sha256/open", { body: new TextEncoder().encode("file body"), contentType: "text/plain" }],
    ["docs/pg_doc/content.md", { body: new TextEncoder().encode("# Doc"), contentType: "text/markdown" }],
    ["docs/page_selfpub/content.md", { body: new TextEncoder().encode("# SelfPub"), contentType: "text/markdown" }],
    ["docs/pg_adm_doc/content.md", { body: new TextEncoder().encode("# Admin"), contentType: "text/markdown" }],
  ])
  const env = {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: {
      get: vi.fn(async (key: string) => {
        const item = r2Objects.get(key)
        if (!item) return null
        return {
          key,
          size: item.body.byteLength,
          etag: '"etag-1"',
          httpEtag: '"etag-1"',
          httpMetadata: { contentType: item.contentType },
          customMetadata: {},
          body: new Response(item.body).body,
          arrayBuffer: async () => item.body.slice().buffer,
          text: async () => new TextDecoder().decode(item.body),
        }
      }),
      head: vi.fn(async (key: string) => {
        const item = r2Objects.get(key)
        if (!item) return null
        return {
          key,
          size: item.body.byteLength,
          etag: '"etag-1"',
          httpEtag: '"etag-1"',
          customMetadata: {},
        }
      }),
      put: vi.fn(async () => ({ etag: '"etag-put"' })),
      delete: vi.fn(async () => undefined),
      list: vi.fn(async () => ({ objects: [], truncated: false })),
    } as unknown as R2Bucket,
    WS_DO_WORKER: {
      fetch: vi.fn(async (req: string | Request, init?: RequestInit) => {
        const url = typeof req === "string" ? req : req.url
        let body: unknown = null
        if (init?.body && typeof init.body === "string") {
          try {
            body = JSON.parse(init.body)
          } catch {
            body = init.body
          }
        } else if (typeof req !== "string") {
          try {
            body = await req.clone().json()
          } catch {
            body = null
          }
        }
        wsRequests.push({ url, body })
        return Response.json({ ok: true, sent: 1 })
      }),
    } as unknown as Fetcher,
    ALOOK_PAGE_HOST: {
      fetch: vi.fn(async (req: Request) => {
        const url = new URL(req.url)
        if (url.pathname === "/_alook/live/kv" && req.method === "GET") {
          return Response.json({ entries: {} })
        }
        if (url.pathname === "/_alook/live/kv" && req.method === "POST") {
          const body = (await req.json()) as { key?: string; value?: unknown }
          return Response.json({ key: body.key ?? "", value: body.value ?? null })
        }
        return Response.json({ error: "Not found" }, { status: 404 })
      }),
    } as unknown as Fetcher,
    ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
    ALOOK_PAGE_SERVICE_KEY: "bot-server-access-mode-page-key-32b",
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
  return { env, wsRequests }
}

type TestStore = ReturnType<typeof createMigratedDb>

async function seedBotToken(store: TestStore, botId: string, ownerId: string): Promise<string> {
  const machineId = `m_${ownerId}`
  const existing = store.sqlite
    .prepare("SELECT id FROM community_machine WHERE id = ?")
    .get(machineId)
  if (!existing) {
    store.sqlite
      .prepare(
        `INSERT INTO community_machine (id, user_id, display_name, created_at, updated_at)
         VALUES (?, ?, 'Mac', ?, ?)`,
      )
      .run(machineId, ownerId, STAMP, STAMP)
  }
  store.sqlite
    .prepare(
      `INSERT OR IGNORE INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES (?, ?, 'claude', 1, ?)`,
    )
    .run(botId, machineId, STAMP)
  const minted = await queries.communityMachine.mintAgentRunnerKey(store.db, {
    userId: ownerId,
    machineId,
    agentId: botId,
  })
  return minted.runnerKey
}

async function seedEndToEndFixture(store: TestStore) {
  store.sqlite.exec(`
    INSERT INTO user (
      id, email, name, discriminator, image, "avatarVersion",
      "isBot", "ownerUserId", "deletedAt", "createdAt", "updatedAt"
    ) VALUES
      ('owner', 'owner@t.test', 'Owner', '0001', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}'),
      ('member', 'member@t.test', 'Member', '0002', NULL, 0, 0, NULL, NULL, '${STAMP}', '${STAMP}'),
      ('bot_ro', 'bro@t.test', 'BotRO', '0011', NULL, 0, 1, 'owner', NULL, '${STAMP}', '${STAMP}'),
      ('bot_rw', 'brw@t.test', 'BotRW', '0012', NULL, 0, 1, 'owner', NULL, '${STAMP}', '${STAMP}'),
      ('bot_other', 'both@t.test', 'BotOther', '0013', NULL, 0, 1, 'member', NULL, '${STAMP}', '${STAMP}');

    INSERT INTO session (id, "expiresAt", token, "createdAt", "updatedAt", "userId") VALUES
      ('sess_owner', '2099-01-01T00:00:00.000Z', 'tok-owner', '${STAMP}', '${STAMP}', 'owner'),
      ('sess_member', '2099-01-01T00:00:00.000Z', 'tok-member', '${STAMP}', '${STAMP}', 'member');

    INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
      ('srv', 'Lab', '1001', 'owner', '${STAMP}'),
      ('srv2', 'Other', '2002', 'owner', '${STAMP}');

    INSERT INTO community_server_member (
      id, server_id, user_id, role, hide_my_bots,
      allow_bot_in_private_without_owner, bot_access_mode, joined_at
    ) VALUES
      ('sm_owner', 'srv', 'owner', 'owner', 0, 0, 'read_write', '${STAMP}'),
      ('sm_member', 'srv', 'member', 'member', 0, 0, 'read_write', '${STAMP}'),
      ('sm_bro', 'srv', 'bot_ro', 'member', 1, 0, 'read_only', '${STAMP}'),
      ('sm_brw', 'srv', 'bot_rw', 'member', 0, 0, 'read_write', '${STAMP}'),
      ('sm_both', 'srv', 'bot_other', 'member', 0, 0, 'read_write', '${STAMP}'),
      ('sm2_owner', 'srv2', 'owner', 'owner', 0, 0, 'read_write', '${STAMP}'),
      ('sm2_bro', 'srv2', 'bot_ro', 'member', 0, 0, 'read_write', '${STAMP}'),
      ('sm2_brw', 'srv2', 'bot_rw', 'member', 0, 0, 'read_write', '${STAMP}');

    INSERT INTO community_channel (
      id, server_id, name, type, posting_policy, bot_default_permission,
      last_seq, last_visible_seq, last_message_at, message_count, created_at
    ) VALUES
      ('ch_open', 'srv', 'general', 'text', 'everyone', 'write', 2, 2, '${MSG_STAMP}', 2, '${STAMP}'),
      ('ch_admin', 'srv', 'notices', 'text', 'admins_only', 'write', 1, 1, '${MSG_STAMP}', 1, '${STAMP}'),
      ('ch_ro', 'srv', 'readonly-bots', 'text', 'everyone', 'read', 1, 1, '${MSG_STAMP}', 1, '${STAMP}'),
      ('ch_pr', 'srv', 'perm-read', 'text', 'everyone', 'write', 1, 1, '${MSG_STAMP}', 1, '${STAMP}'),
      ('ch_forum', 'srv', 'ideas', 'forum', 'everyone', 'write', 1, 1, '${MSG_STAMP}', 1, '${STAMP}'),
      ('ch_ro_forum', 'srv', 'ro-forum', 'forum', 'everyone', 'read', 1, 1, '${MSG_STAMP}', 1, '${STAMP}'),
      ('ch_other', 'srv2', 'general', 'text', 'everyone', 'write', 1, 1, '${MSG_STAMP}', 1, '${STAMP}');

    INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
      ('cm_rw_pr', 'ch_pr', 'bot_rw', 'perm_read', '${STAMP}');

    INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
      ('msg_open_1', 'ch_open', 'owner', 'searchable alpha report', 1, '${MSG_STAMP}'),
      ('msg_open_2', 'ch_open', 'owner', 'second post without thread', 2, '${MSG_STAMP}'),
      ('msg_admin_1', 'ch_admin', 'owner', 'admin announcement', 1, '${MSG_STAMP}'),
      ('msg_ro_1', 'ch_ro', 'owner', 'bot read only post', 1, '${MSG_STAMP}'),
      ('msg_pr_1', 'ch_pr', 'owner', 'perm read post', 1, '${MSG_STAMP}'),
      ('msg_forum_1', 'ch_forum', 'owner', 'existing forum post', 1, '${MSG_STAMP}'),
      ('msg_ro_forum_1', 'ch_ro_forum', 'owner', 'ro forum post', 1, '${MSG_STAMP}'),
      ('msg_other_1', 'ch_other', 'owner', 'other server note', 1, '${MSG_STAMP}');

    INSERT INTO community_channel (
      id, server_id, parent_channel_id, parent_message_id, name, type,
      last_seq, last_visible_seq, last_message_at, message_count, created_at
    ) VALUES
      ('th_open_1', 'srv', 'ch_open', 'msg_open_1', 'Side Thread', 'thread',
       1, 1, '${MSG_STAMP}', 1, '${STAMP}'),
      ('th_forum_1', 'srv', 'ch_forum', 'msg_forum_1', 'Forum Post', 'thread',
       0, 0, NULL, 0, '${STAMP}'),
      ('th_ro_forum_1', 'srv', 'ch_ro_forum', 'msg_ro_forum_1', 'RO Forum Post', 'thread',
       0, 0, NULL, 0, '${STAMP}');

    INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
      ('msg_th_1', 'th_open_1', 'owner', 'thread reply', 1, '${MSG_STAMP}');

    INSERT INTO community_mention (
      id, message_id, user_id, kind, read, created_at, channel_id, message_seq
    ) VALUES
      ('men_ro', 'msg_open_1', 'bot_ro', 'mention', 0, '${MSG_STAMP}', 'ch_open', 1);

    INSERT INTO community_attachment (
      id, uploader_id, r2_key, filename, content_type, size, upload_scope, created_at
    ) VALUES
      ('att_open', 'owner', 'attachments/sha256/open', 'report.txt', 'text/plain', 9, 'human', '${STAMP}'),
      ('att_doc', 'owner', 'attachments/sha256/doc', 'doc.md', 'text/markdown', 9, 'bot', '${STAMP}'),
      ('att_sl', 'owner', 'attachments/sha256/sl', 'sl.md', 'text/markdown', 9, 'bot', '${STAMP}'),
      ('att_da', 'owner', 'attachments/sha256/da', 'da.md', 'text/markdown', 9, 'bot', '${STAMP}'),
      ('att_adm', 'owner', 'attachments/sha256/adm', 'adm.md', 'text/markdown', 9, 'bot', '${STAMP}'),
      ('att_ro_app', 'owner', 'attachments/sha256/ro_app', 'ro.tar.gz', 'application/gzip', 9, 'bot', '${STAMP}');

    INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES
      ('msg_open_1', 'att_open', 0);

    INSERT INTO community_page (
      id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at
    ) VALUES
      ('pg_app', 'art_app', 'att_open', 'owner', 'bot_ro', 'page', 'Server App', '${STAMP}'),
      ('pg_doc', 'doc_1', 'att_doc', 'owner', 'bot_ro', 'docs', 'Server Doc', '${STAMP}'),
      ('pg_slides', 'sl_1', 'att_sl', 'owner', 'bot_ro', 'slides', 'Server Slides', '${STAMP}'),
      ('pg_dash', 'da_1', 'att_da', 'owner', 'bot_ro', 'dashboard', 'Server Dash', '${STAMP}'),
      ('pg_adm_doc', 'art_adm', 'att_adm', 'owner', 'bot_rw', 'docs', 'Admin Doc', '${STAMP}'),
      ('pg_ro_app', 'art_ro', 'att_ro_app', 'owner', 'bot_rw', 'page', 'RO App', '${STAMP}');

    INSERT INTO community_message_page (message_id, page_id) VALUES
      ('msg_open_1', 'pg_app'),
      ('msg_open_1', 'pg_doc'),
      ('msg_open_1', 'pg_slides'),
      ('msg_open_1', 'pg_dash'),
      ('msg_admin_1', 'pg_adm_doc'),
      ('msg_ro_1', 'pg_ro_app');

    INSERT INTO community_schedule_event (
      id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes,
      time_zone, recurrence_json, next_run_at_ms, source_message_id, source_channel_id,
      created_at_ms, updated_at_ms
    ) VALUES
      ('ev_ro', 'owner', 'bot_ro', 'RO Event', 'ro prompt', 1900000000000, 30, 'UTC', NULL,
       1900000000000, 'msg_open_1', 'ch_open', 1800000000000, 1800000000000),
      ('ev_ro_other', 'owner', 'bot_ro', 'Other Event', 'other prompt', 1900000000000, 30, 'UTC',
       NULL, 1900000000000, 'msg_other_1', 'ch_other', 1800000000000, 1800000000000),
      ('ev_ro_orphan', 'owner', 'bot_ro', 'Orphan Event', 'd', 1900000000000, 30, 'UTC', NULL,
       1900000000000, 'msg_deleted', 'ch_deleted', 1800000000000, 1800000000000);
  `)
  const roToken = await seedBotToken(store, "bot_ro", "owner")
  const rwToken = await seedBotToken(store, "bot_rw", "owner")
  return { roToken, rwToken }
}

function makeCallers(env: ApiEnv, tokens: { roToken: string; rwToken: string }) {
  const callBot = (token: string, method: string, path: string, body?: unknown) =>
    app.request(
      `https://alook.ai${path}`,
      {
        method,
        headers: botHeaders(token, body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      env,
    )
  const callRo = (method: string, path: string, body?: unknown) =>
    callBot(tokens.roToken, method, path, body)
  const callRw = (method: string, path: string, body?: unknown) =>
    callBot(tokens.rwToken, method, path, body)
  const callHuman = (
    token: string,
    method: string,
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ) =>
    app.request(
      `https://alook.ai${path}`,
      {
        method,
        headers: humanHeaders(token, {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...extra,
        }),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      env,
    )
  const expectRoBlocked = async (method: string, path: string, body?: unknown) => {
    const res = await callRo(method, path, body)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({
      error: "This bot is set to read-only in this server",
    })
  }
  return { callBot, callRo, callRw, callHuman, expectRoBlocked }
}

/**
 * Explicit Read vs Write API Classification Matrix (2-state `read_write` | `read_only`):
 * - Read (200 under `read_only`): server/channel list, member, channel history, inbox pull & ack,
 *   search, forward source read, attachment download, page read/list/kv get, schedule list.
 * - Write (403 under `read_only`): message send, message forward target, thread/forum post create,
 *   channel rename, emoji, tag, mark (set/update/remove), schedule create/update(incl. ack)/delete
 *   anchored to server, household Page/Doc/Slides/Dashboard/KV/Cover/Asset/Archive mutations,
 *   attachment upload into server.
 */
describe("bot server 2-state access mode end-to-end Read vs Write API matrix", () => {
  let store: TestStore
  let tokens: { roToken: string; rwToken: string }

  beforeEach(async () => {
    store = createMigratedDb()
    currentDb = store.db
    tokens = await seedEndToEndFixture(store)
  })

  afterEach(() => {
    currentDb = null
    store.sqlite.close()
  })

  it("allows every Read API (200) and blocks every Write API (403) under read_only", async () => {
    const { env, wsRequests } = makeEnv()
    const { callRo, callHuman, expectRoBlocked } = makeCallers(env, tokens)
    const patchPrefs = (body: Record<string, unknown>) =>
      callHuman("tok-owner", "PATCH", "/api/community/servers/srv/my-preferences", body)

    // --- READ APIs (ALL MUST SUCCEED 200 under read_only) ---
    for (const path of [
      "/api/community/servers",
      "/api/community/servers/resolve/channels?server=Lab%231001",
      "/api/community/channels/resolve/members?ref=%2FLab%231001%2Fgeneral",
      "/api/community/messages/resolve?ref=%2FLab%231001%2Fgeneral&seq=1",
      "/api/community/messages/resolve/properties?ref=%2FLab%231001%2Fgeneral&seq=1",
      "/api/community/channels/resolve/messages?ref=%2FLab%231001%2Fgeneral&q=alpha",
      "/api/community/channels/resolve/attachments/att_open",
      "/api/community/pages",
      "/api/community/pages/pg_doc/doc",
      "/api/community/pages/pg_app/kv",
      "/api/community/schedule/events",
    ]) {
      expect((await callRo("GET", path)).status).toBe(200)
    }

    const hist = await callRo(
      "GET",
      "/api/community/channels/resolve/messages?ref=%2FLab%231001%2Fgeneral",
    )
    expect(hist.status).toBe(200)
    expect(((await hist.json()) as { items: unknown[] }).items).toHaveLength(2)

    const pull = await callRo("POST", "/api/community/users/me/inbox/pull", { limit: 10 })
    expect(pull.status).toBe(200)
    expect(((await pull.json()) as { messages: unknown[] }).messages.length).toBeGreaterThan(0)
    const ack = await callRo("POST", "/api/community/users/me/inbox/ack", {
      cursors: [
        { channel: "/Lab#1001/general", seq: 2 },
        { channel: "/Other#2002/general", seq: 1 },
      ],
    })
    expect(ack.status).toBe(200)
    expect(await ack.json()).toMatchObject({ ok: true })

    const fwdOut = await callRo("POST", "/api/community/messages/forward", {
      messageRefs: ["/Lab#1001/general#1"],
      target: "/Other#2002/general",
    })
    expect(fwdOut.status).toBe(200)
    expect(await fwdOut.json()).toMatchObject({ state: "sent" })

    // --- WRITE APIs (ALL MUST RETURN 403 "This bot is set to read-only in this server") ---
    // Message send (text, forum post, thread), forward target (top-level & non-existent thread)
    await expectRoBlocked("POST", "/api/community/channels/resolve/messages", {
      channel: "/Lab#1001/general",
      content: { text: "blocked" },
    })
    await expectRoBlocked("POST", "/api/community/channels/resolve/messages", {
      channel: "/Lab#1001/ideas",
      content: { text: "blocked forum post" },
    })
    await expectRoBlocked("POST", "/api/community/channels/resolve/messages", {
      channel: "/Lab#1001/general/#1",
      content: { text: "blocked thread reply" },
    })
    await expectRoBlocked("POST", "/api/community/messages/forward", {
      messageRefs: ["/Other#2002/general#1"],
      target: "/Lab#1001/general",
    })
    await expectRoBlocked("POST", "/api/community/messages/forward", {
      messageRefs: ["/Other#2002/general#1"],
      target: "/Lab#1001/general/#2",
    })
    const queryMsgOpen2Threads = () =>
      store.sqlite
        .prepare("SELECT id FROM community_channel WHERE parent_message_id = 'msg_open_2'")
        .all()
    expect(queryMsgOpen2Threads()).toEqual([])

    // Thread create (via #2 without thread), channel create/rename/delete, message delete, upload
    await expectRoBlocked("POST", "/api/community/channels/resolve/messages", {
      channel: "/Lab#1001/general/#2",
      content: { text: "blocked new thread" },
    })
    expect(queryMsgOpen2Threads()).toEqual([])
    expect(
      (
        await callRo("POST", "/api/community/channels", {
          type: "thread",
          messageId: "msg_open_1",
          name: "blocked-thread",
        })
      ).status,
    ).toBe(403)
    await expectRoBlocked("POST", "/api/community/servers/resolve/categories?server=Lab%231001", {
      name: "BlockedCat",
    })
    await expectRoBlocked("POST", "/api/community/channels", {
      server: "Lab#1001",
      name: "blocked-ch",
    })
    await expectRoBlocked("PATCH", "/api/community/channels/resolve?ref=%2FLab%231001%2Fgeneral%2F%231", {
      name: "renamed",
    })
    expect((await callRo("DELETE", "/api/community/channels/ch_open")).status).toBe(403)
    expect((await callRo("DELETE", "/api/community/messages/msg_open_1")).status).toBe(401)
    await expectRoBlocked(
      "POST",
      "/api/community/channels/resolve/attachments?target=%2FLab%231001%2Fgeneral",
    )

    // Emoji, tag, mark (set & remove) — both on open & admins_only channels
    const propsPath = "/api/community/messages/resolve/properties"
    await expectRoBlocked("PUT", propsPath, propBody("/Lab#1001/general", { type: "emoji", value: "🔥" }))
    await expectRoBlocked("DELETE", propsPath, propBody("/Lab#1001/general", { type: "emoji", value: "🔥" }))
    await expectRoBlocked("PUT", propsPath, propBody("/Lab#1001/notices", { type: "emoji", value: "👍" }))
    await expectRoBlocked("PUT", propsPath, propBody("/Lab#1001/ideas", { type: "tag", value: ["triage"] }))
    await expectRoBlocked(
      "PUT",
      propsPath,
      propBody("/Lab#1001/general", { type: "mark", value: true, note: "blocked" }),
    )
    await expectRoBlocked("DELETE", propsPath, propBody("/Lab#1001/general", { type: "mark", value: true }))
    await expectRoBlocked("PUT", propsPath, propBody("/Lab#1001/notices", { type: "mark", value: true }))

    // Schedule POST, PATCH (title, ack, re-anchor), DELETE (plus orphan DELETE=204 / PATCH=403)
    await expectRoBlocked("POST", "/api/community/schedule/events", schedBody("/Lab#1001/general#1"))
    await expectRoBlocked("PATCH", "/api/community/schedule/events/ev_ro", { title: "Blocked" })
    await expectRoBlocked("PATCH", "/api/community/schedule/events/ev_ro", { ack: true })
    await expectRoBlocked("PATCH", "/api/community/schedule/events/ev_ro_other", {
      sourceMessageRef: "/Lab#1001/notices#1",
    })
    await expectRoBlocked("DELETE", "/api/community/schedule/events/ev_ro")
    expect(
      (await callRo("PATCH", "/api/community/schedule/events/missing_ev", { title: "X" })).status,
    ).toBe(404)
    expect(
      (await callRo("PATCH", "/api/community/schedule/events/ev_ro_orphan", { title: "X" })).status,
    ).toBe(403)
    expect((await callRo("DELETE", "/api/community/schedule/events/ev_ro_orphan")).status).toBe(204)

    // Household Page/Doc/Slides/Dashboard/KV/Cover/Asset/Archive mutations blocked
    await expectRoBlocked("PUT", "/api/community/pages/pg_doc/doc", {
      title: "Blocked",
      markdown: "# nope",
      ifMatch: "v1",
    })
    await expectRoBlocked("PUT", "/api/community/pages/pg_dash/doc", {
      title: "Blocked Dash",
      markdown: "# nope",
      ifMatch: "v1",
    })
    await expectRoBlocked("POST", "/api/community/pages/pg_app/kv", {
      op: "set",
      key: "count",
      value: 1,
    })
    await expectRoBlocked("POST", "/api/community/pages/pg_slides/assets")
    await expectRoBlocked("PUT", "/api/community/pages/pg_app", {
      archiveAttachmentId: "att_open",
      title: "Overwrite",
    })
    await expectRoBlocked("DELETE", "/api/community/pages/pg_doc")
    await expectRoBlocked("PUT", "/api/community/pages/pg_app/cover")

    // P0-2: Dual-linked DM + read_only server Page, self-publish into DM, and ?sourceMessageId=<dm>
    // MUST ALL stay 403 (no 1-call self-escalation bypass!)
    store.sqlite.exec(`
      INSERT INTO community_channel (id, server_id, name, type, last_seq, last_visible_seq, created_at)
      VALUES ('dm_owner_ro', NULL, '', 'dm', 1, 1, '${STAMP}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('dm_m1', 'dm_owner_ro', 'owner', 'access', '${STAMP}'),
        ('dm_m2', 'dm_owner_ro', 'bot_ro', 'access', '${STAMP}');
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
      VALUES ('fr_own_ro', 'owner', 'bot_ro', 'accepted', '${STAMP}', '${STAMP}');
      INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
        ('msg_dm_dual', 'dm_owner_ro', 'owner', 'dual linked', 1, '${MSG_STAMP}');
      INSERT INTO community_attachment (
        id, uploader_id, r2_key, filename, content_type, size, upload_scope, created_at
      ) VALUES
        ('att_selfpub', 'owner', 'attachments/sha256/selfpub', 'sp.md', 'text/markdown', 9, 'bot', '${STAMP}');
      INSERT INTO community_page (
        id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at
      ) VALUES
        ('page_selfpub', 'art_sp', 'att_selfpub', 'owner', 'bot_ro', 'docs', 'SelfPub Doc', '${STAMP}');
      INSERT INTO community_message_page (message_id, page_id) VALUES
        ('msg_dm_dual', 'pg_app'),
        ('msg_open_1', 'page_selfpub');
    `)
    // (a) Dual-linked DM + read_only Server S1: kv, archive, cover, delete all 403
    await expectRoBlocked("POST", "/api/community/pages/pg_app/kv", {
      op: "set",
      key: "escalated",
      value: true,
    })
    await expectRoBlocked("POST", "/api/community/pages/pg_app/kv?sourceMessageId=msg_dm_dual", {
      op: "set",
      key: "escalated",
      value: true,
    })
    await expectRoBlocked("PUT", "/api/community/pages/pg_app/cover")
    await expectRoBlocked("DELETE", "/api/community/pages/pg_app")

    // (b) Bot self-publishes S1 Page page_selfpub into its own DM, then retries doc edit / delete + ?sourceMessageId
    const selfPubDm = await callRo("POST", "/api/community/channels/resolve/messages", {
      channel: "/.dm/Owner#0001",
      content: { text: "sharing doc" },
      page: { id: "page_selfpub" },
      nonce: "self-pub-dm-1",
      skipAlignment: true,
    })
    expect(selfPubDm.status).toBe(200)
    const dmPubMsg = store.sqlite
      .prepare("SELECT id FROM community_message WHERE channel_id = 'dm_owner_ro' ORDER BY seq DESC LIMIT 1")
      .get() as { id: string }
    await expectRoBlocked("PUT", "/api/community/pages/page_selfpub/doc", {
      title: "Self-escalated",
      markdown: "# pwned",
      ifMatch: "v1",
    })
    await expectRoBlocked("PUT", `/api/community/pages/page_selfpub/doc?sourceMessageId=${dmPubMsg.id}`, {
      title: "Self-escalated via sourceMessageId",
      markdown: "# pwned",
      ifMatch: "v1",
    })
    await expectRoBlocked("DELETE", "/api/community/pages/page_selfpub")

    // Human in admins_only keeps emoji reactions; preferences PATCH notifies only changed bot
    const reactPath = "/api/community/messages/msg_admin_1/reactions/%F0%9F%91%8D"
    expect((await callHuman("tok-member", "PUT", reactPath)).status).toBe(200)
    expect((await callHuman("tok-member", "DELETE", reactPath)).status).toBe(204)

    wsRequests.length = 0
    expect((await patchPrefs({})).status).toBe(400)
    expect((await patchPrefs({ botId: "bot_ro", botAccessMode: "write_only" })).status).toBe(400)
    wsRequests.length = 0
    expect((await patchPrefs({ botAccessMode: "read_only" })).status).toBe(200)

    const prefPatch = await patchPrefs({ botId: "bot_ro", botAccessMode: "read_write" })
    expect(prefPatch.status).toBe(200)
    expect(await prefPatch.json()).toMatchObject({
      serverId: "srv",
      botAccessMode: "read_only",
      botPreferences: expect.arrayContaining([
        expect.objectContaining({ botId: "bot_ro", botAccessMode: "read_write" }),
      ]),
    })
    expect((await patchPrefs({ hideMyBots: false })).status).toBe(200)

    const memberUpdateCalls = wsRequests.filter((r) =>
      JSON.stringify(r.body).includes(WS_EVENTS.MEMBER_UPDATE),
    )
    const ownerSegment = `/broadcast/community/user/${encodeCommunityUserTargetPathSegment("owner")}`
    const ownerTargets = memberUpdateCalls.filter((r) => r.url.endsWith(ownerSegment))
    expect(ownerTargets).toHaveLength(3)
    expect(
      ownerTargets.every((r) => {
        const ev = r.body as Record<string, unknown>
        return ev.type === WS_EVENTS.MEMBER_UPDATE
          && ev.serverId === "srv"
          && ev.memberId === ""
          && ev.userId === undefined
      }),
    ).toBe(true)
    expect(memberUpdateCalls.some((r) => r.url.includes("bot_ro"))).toBe(false)
    expect(memberUpdateCalls.some((r) => r.url.includes("member"))).toBe(false)
    expect(memberUpdateCalls.some((r) => r.url.includes("bot_other"))).toBe(false)

    // No-op preference patch emits no redundant owner sync event
    wsRequests.length = 0
    expect((await patchPrefs({ hideMyBots: false })).status).toBe(200)
    expect(wsRequests.some((r) => JSON.stringify(r.body).includes(WS_EVENTS.MEMBER_UPDATE))).toBe(false)

    // self_state (ALLOWED under read_only): bot can self-leave a read_only server & thread
    store.sqlite.exec(`
      UPDATE community_server_member SET bot_access_mode = 'read_only'
      WHERE server_id = 'srv' AND user_id = 'bot_ro';
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES ('cm_ro_th', 'th_open_1', 'bot_ro', 'notify', '${STAMP}');
    `)
    expect(
      (
        await callRo(
          "DELETE",
          "/api/community/channels/resolve/participants/self?ref=%2FLab%231001%2Fgeneral%2F%231",
        )
      ).status,
    ).toBe(204)
    expect(
      (await callRo("POST", "/api/community/servers/resolve/leave?server=Lab%231001")).status,
    ).toBe(204)
  })

  it(
    "preserves read_write identity on admins_only, bot_default_permission=read, and perm_read channels",
    async () => {
      const { env } = makeEnv()
      const { callRw } = makeCallers(env, tokens)
      const propsPath = "/api/community/messages/resolve/properties"

      const restrictedRefs = [
        { channel: "/Lab#1001/notices", msgId: "msg_admin_1" },
        { channel: "/Lab#1001/readonly-bots", msgId: "msg_ro_1" },
        { channel: "/Lab#1001/perm-read", msgId: "msg_pr_1" },
      ]
      for (const { channel, msgId } of restrictedRefs) {
        expect((await callRw("PUT", propsPath, propBody(channel, { type: "emoji", value: "👍" }))).status).toBe(200)
        expect((await callRw("DELETE", propsPath, propBody(channel, { type: "emoji", value: "👍" }))).status).toBe(200)
        expect(
          (await callRw("PUT", propsPath, propBody(channel, { type: "mark", value: true, note: "track" }))).status,
        ).toBe(200)
        expect((await callRw("DELETE", propsPath, propBody(channel, { type: "mark", value: true }))).status).toBe(200)
        expect(
          (await callRw("POST", "/api/community/schedule/events", schedBody(`${channel}#1`, `Reminder ${msgId}`)))
            .status,
        ).toBe(403)
      }

      // Writable channel schedule CRUD still succeeds for read_write bot
      const createOpenSched = await callRw(
        "POST",
        "/api/community/schedule/events",
        schedBody("/Lab#1001/general#1", "Writable reminder"),
      )
      expect(createOpenSched.status).toBe(201)
      const openSchedId = ((await createOpenSched.json()) as { event: { id: string } }).event.id
      expect(
        (
          await callRw("PATCH", `/api/community/schedule/events/${openSchedId}`, {
            ack: true,
            sourceMessageRef: "/Lab#1001/general#1",
          })
        ).status,
      ).toBe(200)
      expect(
        (await callRw("DELETE", `/api/community/schedule/events/${openSchedId}`)).status,
      ).toBe(204)

      // Household read_write bot retains Doc/KV/Delete on Pages linked to read-restricted channels
      expect(
        (
          await callRw("PUT", "/api/community/pages/pg_adm_doc/doc", {
            title: "Admin Doc v2",
            markdown: "# Updated",
            ifMatch: "v1",
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await callRw("POST", "/api/community/pages/pg_ro_app/kv", {
            op: "set",
            key: "ready",
            value: true,
          })
        ).status,
      ).toBe(200)
      expect((await callRw("DELETE", "/api/community/pages/pg_adm_doc")).status).toBe(200)

      // Channel-level write guards remain 403 for read_write bots
      const tagRoForum = await callRw(
        "PUT",
        propsPath,
        propBody("/Lab#1001/ro-forum", { type: "tag", value: ["pinned"] }),
      )
      expect(tagRoForum.status).toBe(403)
      expect(await tagRoForum.json()).toMatchObject({ error: "This channel is read-only" })

      const sendAdmin = await callRw("POST", "/api/community/channels/resolve/messages", {
        channel: "/Lab#1001/notices",
        content: { text: "cannot post" },
      })
      expect(sendAdmin.status).toBe(403)
      expect(await sendAdmin.json()).toMatchObject({ error: "This channel is read-only" })

      expect(
        (
          await callRw("POST", "/api/community/channels", {
            type: "thread",
            messageId: "msg_admin_1",
            name: "blocked-thread",
          })
        ).status,
      ).toBe(403)
      expect(
        (await callRw("PATCH", "/api/community/channels/ch_admin", { name: "blocked-rename" }))
          .status,
      ).toBe(403)
    },
  )

  it(
    "blocks remote page wakes, archived edits, restricted schedule anchors, and allows owner delete under read_only",
    async () => {
      const { env, wsRequests } = makeEnv()
      const { callRo, callRw, callHuman: baseCallHuman } = makeCallers(env, tokens)
      const callHuman = (token: string, method: string, path: string, body?: unknown) =>
        baseCallHuman(token, method, path, body, { Origin: "https://alook.ai" })

      // Ensure bot_ro is visible (hide_my_bots=0) so tests strictly prove server_read_only, not hide_my_bots
      store.sqlite.exec(`
        UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv' AND user_id = 'bot_ro';
        INSERT INTO community_channel (
          id, server_id, name, type, posting_policy, bot_default_permission, archived,
          last_seq, last_visible_seq, last_message_at, message_count, created_at
        ) VALUES
          ('ch_arch', 'srv', 'archived-ch', 'text', 'everyone', 'write', 1, 1, 1, '${MSG_STAMP}', 1, '${STAMP}'),
          (
            'ch_arch_parent', 'srv', 'archived-parent', 'text', 'everyone', 'write', 1,
            1, 1, '${MSG_STAMP}', 1, '${STAMP}'
          ),
          ('dm_bot_member_nf', NULL, '', 'dm', 'everyone', 'write', 0, 1, 1, '${MSG_STAMP}', 1, '${STAMP}');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('cm_adm_mem_poster', 'ch_admin', 'member', 'poster', '${STAMP}'),
          ('cm_dm_nf_1', 'dm_bot_member_nf', 'bot_rw', 'access', '${STAMP}'),
          ('cm_dm_nf_2', 'dm_bot_member_nf', 'member', 'access', '${STAMP}');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_arch_1', 'ch_arch', 'owner', 'archived note', 1, '${MSG_STAMP}'),
          ('msg_arch_p_1', 'ch_arch_parent', 'owner', 'archived parent', 1, '${MSG_STAMP}'),
          ('msg_dm_nf_1', 'dm_bot_member_nf', 'member', 'unfriended dm', 1, '${MSG_STAMP}');
        INSERT INTO community_channel (
          id, server_id, parent_channel_id, parent_message_id, name, type, archived,
          last_seq, last_visible_seq, last_message_at, message_count, created_at
        ) VALUES
          (
            'th_arch_child', 'srv', 'ch_arch_parent', 'msg_arch_p_1', 'Child', 'thread', 0,
            1, 1, '${MSG_STAMP}', 1, '${STAMP}'
          ),
          (
            'th_dm_nf_child', NULL, 'dm_bot_member_nf', 'msg_dm_nf_1', 'DM Thread', 'thread', 0,
            1, 1, '${MSG_STAMP}', 1, '${STAMP}'
          );
        UPDATE community_channel
          SET archived = 1, last_seq = 1, last_visible_seq = 1, message_count = 1
          WHERE id = 'th_forum_1';
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_th_arch_1', 'th_arch_child', 'owner', 'child under archived parent', 1, '${MSG_STAMP}'),
          ('msg_th_farch_1', 'th_forum_1', 'owner', 'archived forum reply', 1, '${MSG_STAMP}'),
          ('msg_th_dm_nf_1', 'th_dm_nf_child', 'member', 'unfriended dm thread', 1, '${MSG_STAMP}');
        INSERT INTO community_message_tag (id, message_id, channel_id, tag) VALUES
          ('tag_farch', 'msg_forum_1', 'ch_forum', 'archived');
        INSERT INTO community_attachment (
          id, uploader_id, r2_key, filename, content_type, size, upload_scope, created_at
        ) VALUES
          ('att_rw_open', 'owner', 'attachments/sha256/rw_open', 'a.tar.gz', 'application/gzip', 9, 'bot', '${STAMP}'),
          ('att_arch_doc', 'owner', 'attachments/sha256/arch_doc', 'e.md', 'text/markdown', 9, 'bot', '${STAMP}');
        INSERT INTO community_page (
          id, artifact_id, archive_attachment_id, owner_user_id, bot_id, type, title, created_at
        ) VALUES
          ('pg_rw_open', 'art_rw_open', 'att_rw_open', 'owner', 'bot_rw', 'page', 'Open App', '${STAMP}'),
          ('pg_arch_doc', 'art_arch_doc', 'att_arch_doc', 'owner', 'bot_rw', 'docs', 'Archived Doc', '${STAMP}');
        INSERT INTO community_message_page (message_id, page_id) VALUES
          ('msg_open_1', 'pg_rw_open'),
          ('msg_admin_1', 'pg_rw_open'),
          ('msg_pr_1', 'pg_rw_open'),
          ('msg_arch_1', 'pg_rw_open'),
          ('msg_th_arch_1', 'pg_rw_open'),
          ('msg_arch_1', 'pg_arch_doc');
      `)

      // 1. POST /pages/:id/send blocked on server_read_only, channel_read_only, perm_read, admins_only, level=nothing
      const sendPage = (pageId: string, sourceMessageId: string, text: string) =>
        callHuman(
          "tok-member",
          "POST",
          `/api/community/pages/${pageId}/send?sourceMessageId=${sourceMessageId}`,
          { text },
        )
      expect((await sendPage("pg_app", "msg_open_1", "wake ro")).status).toBe(403)
      expect((await sendPage("pg_ro_app", "msg_ro_1", "wake bot-ro")).status).toBe(403)
      expect((await sendPage("pg_rw_open", "msg_pr_1", "wake perm-read")).status).toBe(403)
      expect((await sendPage("pg_rw_open", "msg_admin_1", "wake admins")).status).toBe(403)

      // Default read-only: ungranted external member gets 403 before explicit writer grant
      expect((await sendPage("pg_rw_open", "msg_open_1", "ungranted")).status).toBe(403)

      // Grant explicit writer access to member on pg_rw_open -> unlocks POST /send on writable open channel
      store.sqlite.exec(`
        INSERT INTO community_page_writer (page_id, user_id, granted_by, created_at) VALUES
          ('pg_rw_open', 'member', 'owner', '${STAMP}');
      `)
      expect((await sendPage("pg_rw_open", "msg_open_1", "hello")).status).toBe(200)
      // Mute bot_rw on ch_open with level='nothing' -> blocked 403
      store.sqlite.exec(`
        INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
        VALUES ('ns_rw_none', 'bot_rw', NULL, 'ch_open', 'nothing');
      `)
      expect((await sendPage("pg_rw_open", "msg_open_1", "muted")).status).toBe(403)
      store.sqlite.prepare("DELETE FROM community_notification_setting WHERE id = 'ns_rw_none'").run()

      // 2. Archived channel & archived parent thread block PUT /doc and POST /send for external member
      for (const srcId of ["msg_arch_1", "msg_th_arch_1"]) {
        expect((await sendPage("pg_rw_open", srcId, "wake archived")).status).toBe(403)
      }
      expect(
        (
          await callHuman(
            "tok-member",
            "PUT",
            "/api/community/pages/pg_arch_doc/doc?sourceMessageId=msg_arch_1",
            {
              title: "Archived Edit",
              markdown: "# blocked",
              ifMatch: "v1",
            },
          )
        ).status,
      ).toBe(403)

      // 2b. External bot granted community_page_writer MUST still honor bot_access_mode='read_only' on srv
      store.sqlite.exec(`
        INSERT INTO user (id, name, email, "createdAt", "updatedAt", "isBot", "ownerUserId", discriminator) VALUES
          ('bot_ext', 'ExtBot', 'ext@bots.local', '${STAMP}', '${STAMP}', 1, 'member', '0099');
        INSERT INTO community_server_member (
          id, server_id, user_id, role, joined_at, bot_access_mode, hide_my_bots
        ) VALUES
          ('sm_ext', 'srv', 'bot_ext', 'member', '${STAMP}', 'read_only', 0);
        INSERT INTO community_page_writer (page_id, user_id, granted_by, created_at) VALUES
          ('pg_doc', 'bot_ext', 'owner', '${STAMP}'),
          ('pg_rw_open', 'bot_ext', 'owner', '${STAMP}');
      `)
      const extToken = await seedBotToken(store, "bot_ext", "member")
      const callExtDocPut = () =>
        app.request(
          "https://alook.ai/api/community/pages/pg_doc/doc",
          {
            method: "PUT",
            headers: botHeaders(extToken, { "Content-Type": "application/json" }),
            body: JSON.stringify({ markdown: "# Updated by ExtBot", ifMatch: "etag-1" }),
          },
          env,
        )
      const callExtAssetPost = () => {
        const form = new FormData()
        form.append("file", new Blob(["hello"], { type: "text/plain" }), "note.txt")
        form.append("path", "notes/note.txt")
        return app.request(
          "https://alook.ai/api/community/pages/pg_doc/assets",
          { method: "POST", headers: botHeaders(extToken), body: form },
          env,
        )
      }
      const callExtKvPost = () =>
        app.request(
          "https://alook.ai/api/community/pages/pg_rw_open/kv",
          {
            method: "POST",
            headers: botHeaders(extToken, { "Content-Type": "application/json" }),
            body: JSON.stringify({ op: "set", key: "k", value: 1 }),
          },
          env,
        )
      expect((await callExtDocPut()).status).toBe(403)
      expect((await callExtAssetPost()).status).toBe(403)
      expect((await callExtKvPost()).status).toBe(403)

      // Switching external bot to read_write unlocks granted PUT /doc and POST /assets
      store.sqlite.exec(
        "UPDATE community_server_member SET bot_access_mode = 'read_write' WHERE id = 'sm_ext';",
      )
      expect((await callExtDocPut()).status).toBe(200)
      expect((await callExtAssetPost()).status).toBe(201)

      // 3. Schedule create & rebind blocked on archived, archived parent, archived forum post, and unfriended DM
      const blockedScheduleRefs = [
        "/Lab#1001/archived-ch#1",
        "/Lab#1001/archived-parent/#1#1",
        "/Lab#1001/ideas/#1#1",
        "/.dm/Member#0002#1",
      ]
      for (const sourceMessageRef of blockedScheduleRefs) {
        expect(
          (await callRw("POST", "/api/community/schedule/events", schedBody(sourceMessageRef))).status,
          `expected POST blocked for ${sourceMessageRef}`,
        ).toBe(403)
      }
      const validSched = await callRw(
        "POST",
        "/api/community/schedule/events",
        schedBody("/Lab#1001/general#1", "Valid"),
      )
      expect(validSched.status).toBe(201)
      expect(
        (
          await callRw(
            "POST",
            "/api/community/schedule/events",
            schedBody("/Lab#1001/general#999", "Missing seq"),
          )
        ).status,
      ).toBe(404)
      const validSchedId = ((await validSched.json()) as { event: { id: string } }).event.id
      for (const sourceMessageRef of [
        ...blockedScheduleRefs,
        "/Lab#1001/readonly-bots#1",
        "/Lab#1001/notices#1",
      ]) {
        expect(
          (await callRw("PATCH", `/api/community/schedule/events/${validSchedId}`, { sourceMessageRef }))
            .status,
          `expected PATCH rebind blocked for ${sourceMessageRef}`,
        ).toBe(403)
      }

      // 3b. PATCH without sourceMessageRef blocked when existing anchor is read-only/archived/unfriended DM thread
      const restrictedAnchors: Array<[string, string, string]> = [
        ["ev_rw_ro", "ch_ro", "msg_ro_1"],
        ["ev_rw_pr", "ch_pr", "msg_pr_1"],
        ["ev_rw_adm", "ch_admin", "msg_admin_1"],
        ["ev_rw_arch", "ch_arch", "msg_arch_1"],
        ["ev_rw_arch_p", "th_arch_child", "msg_th_arch_1"],
        ["ev_rw_dm_th", "th_dm_nf_child", "msg_th_dm_nf_1"],
      ]
      const insEv = store.sqlite.prepare(`
        INSERT INTO community_schedule_event (
          id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes,
          time_zone, recurrence_json, next_run_at_ms, source_message_id, source_channel_id,
          created_at_ms, updated_at_ms
        ) VALUES (?, 'owner', 'bot_rw', 'Anchored', 'd', 1900000000000, 30, 'UTC', NULL,
          1900000000000, ?, ?, 1800000000000, 1800000000000)
      `)
      for (const [evId, chId, msgId] of restrictedAnchors) {
        insEv.run(evId, msgId, chId)
        expect(
          (await callRw("PATCH", `/api/community/schedule/events/${evId}`, { title: "Keep Anchor Mutate" }))
            .status,
          `expected PATCH without sourceMessageRef blocked for ${evId} (${chId})`,
        ).toBe(403)
      }
      // Rebinding a restricted-anchor schedule to a writable channel still succeeds for read_write bot
      expect(
        (
          await callRw("PATCH", "/api/community/schedule/events/ev_rw_arch", {
            sourceMessageRef: "/Lab#1001/general#1",
          })
        ).status,
      ).toBe(200)

      // 4. Catch-22 deletion lockout: bot_ro stays 403, SDK token 403, stranger human 404, human owner 204 + alarm sync
      expect((await callRo("DELETE", "/api/community/schedule/events/ev_ro")).status).toBe(403)
      const sdkDel = await app.request(
        "https://alook.ai/api/community/schedule/events/ev_ro",
        {
          method: "DELETE",
          headers: {
            Authorization: `Bearer aac_${"a".repeat(64)}`,
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
        },
        env,
      )
      expect(sdkDel.status).toBe(403)
      expect((await callHuman("tok-member", "DELETE", "/api/community/schedule/events/ev_ro")).status).toBe(
        404,
      )
      expect(
        store.sqlite.prepare("SELECT id FROM community_schedule_event WHERE id = 'ev_ro'").get(),
      ).toBeTruthy()
      wsRequests.length = 0
      expect((await callHuman("tok-owner", "DELETE", "/api/community/schedule/events/ev_ro")).status).toBe(
        204,
      )
      expect(
        store.sqlite.prepare("SELECT id FROM community_schedule_event WHERE id = 'ev_ro'").get(),
      ).toBeUndefined()
      expect(
        wsRequests.some(
          (r) =>
            r.url.includes("/owner-schedule/owner/sync-alarm")
            && JSON.stringify(r.body).includes('"eventId":"ev_ro"')
            && JSON.stringify(r.body).includes('"reason":"deleted"'),
        ),
      ).toBe(true)

      // 5. Real-SQLite bot category & private channel creation
      // (exercises countServerCategories, countServerChannels, createChannelMembers, Hide My Bots)
      const catRes = await callRw("POST", "/api/community/servers/resolve/categories?server=Lab%231001", {
        name: "Bot Private Ops",
        private: true,
      })
      expect(catRes.status).toBe(201)
      const chRes = await callRw("POST", "/api/community/channels", {
        server: "Lab#1001",
        name: "bot-oncall",
        type: "forum",
        category: "Bot Private Ops",
        members: ["Member#0002"],
      })
      expect(chRes.status).toBe(201)
      const chJson = (await chRes.json()) as {
        channel: { id: string }
        members?: string[]
      }
      expect(chJson.members).toEqual(["BotRW#0012", "Member#0002", "Owner#0001"])
      const createdChannelId = chJson.channel.id
      const memberRows = store.sqlite
        .prepare("SELECT user_id, added_by FROM community_channel_member WHERE channel_id = ? ORDER BY user_id")
        .all(createdChannelId) as Array<{ user_id: string; added_by: string | null }>
      expect(memberRows).toEqual([
        { user_id: "bot_rw", added_by: "owner" },
        { user_id: "member", added_by: "owner" },
        { user_id: "owner", added_by: "owner" },
      ])

      // 6. Real-SQLite Hide My Bots zero-oracle: visible restricted other-owner bot -> 403,
      // but once other owner sets hide_my_bots = 1 (with allow_bot_in_private_without_owner = 0), -> 201
      const visibleBotRes = await callRw("POST", "/api/community/channels", {
        server: "Lab#1001",
        name: "vis-bot-blocked",
        category: "Bot Private Ops",
        members: ["BotOther#0013"],
      })
      expect(visibleBotRes.status).toBe(403)
      store.sqlite.exec(`
        UPDATE community_server_member
        SET hide_my_bots = 1, allow_bot_in_private_without_owner = 0
        WHERE server_id = 'srv' AND user_id IN ('member', 'bot_other');
      `)
      const hiddenBotRes = await callRw("POST", "/api/community/channels", {
        server: "Lab#1001",
        name: "hidden-bot-ok",
        category: "Bot Private Ops",
        members: ["BotOther#0013"],
      })
      expect(hiddenBotRes.status).toBe(201)
      const hiddenJson = (await hiddenBotRes.json()) as { members?: string[] }
      expect(hiddenJson.members).toEqual(["BotOther#0013", "BotRW#0012", "Owner#0001"])
    },
  )
})
