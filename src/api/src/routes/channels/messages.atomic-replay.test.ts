import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { communityWriteDb } from "../../../../shared/test/helpers/community-write-db"
import type { ApiEnv } from "../../types"

const background: Promise<unknown>[] = []

let fixture: ReturnType<typeof communityWriteDb>
let actorKind: "human" | "bot" = "bot"
let actorOwnerUserId: string | undefined = "owner_1"
let targetKind: "channel" | "forum" | "dm" = "channel"
let dmOtherUserId = "owner_1"
let nonceReads = 0
let releaseReads: (() => void) | undefined
let bothPrechecks: Promise<void>
let beforeUnread: (() => Promise<boolean>) | undefined

vi.mock("../../services/db", () => ({
  getDb: () => fixture.db,
  getPrimaryDb: () => fixture.db,
  withD1Retry: async <T>(op: () => Promise<T>) => op(),
}))
vi.mock("../../middleware/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../middleware/auth")>()
  return {
    ...actual,
    requireCommunityActor:
      () =>
      async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
        c.set("actor", {
          kind: actorKind,
          userId: "author",
          email: "author@example.test",
          ...(actorKind === "bot" && actorOwnerUserId ? { ownerUserId: actorOwnerUserId } : {}),
        })
        await next()
      },
  }
})
vi.mock("../../services/resolve-ref", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/resolve-ref")>()
  return {
    ...actual,
    resolveMessageTarget: async (_db: unknown, _actorId: string, descriptor: { id?: string; ref?: string }) => {
      const channelId =
        descriptor?.id === "channel-b" || descriptor?.ref?.endsWith("/other")
          ? "channel-b"
          : "channel"
      return {
        ok: true,
        value: targetKind === "dm"
          ? {
              target: { kind: "dm" as const, channelId, otherUserId: dmOtherUserId },
              isDm: true,
              access: {
                surface: "dm" as const,
                channel: {
                  id: channelId,
                  serverId: null,
                  type: "dm" as const,
                  parentChannelId: null,
                  name: "dm",
                  archived: 0,
                },
              },
            }
          : {
              target: { kind: targetKind, channelId, serverId: "server" },
              isDm: false,
              access: {
                surface: "channel" as const,
                channel: {
                  id: channelId,
                  serverId: "server",
                  type: targetKind === "forum" ? "forum" : "text",
                  parentChannelId: null,
                  name: channelId === "channel-b" ? "other" : "general",
                  archived: 0,
                },
              },
            },
      }
    },
  }
})
vi.mock("../../services/bot-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/bot-auth")>()
  return {
    ...actual,
    resolveOwnedBotActor: async () => ({
      kind: "bot",
      actor: { botUserId: "author" },
    }),
  }
})
vi.mock("../../services/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/rate-limit")>()
  return {
    ...actual,
    checkRateLimit: async () => ({ allowed: true }),
  }
})
vi.mock("../../services/fanout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/fanout")>()
  return {
    ...actual,
    broadcastToUserSafe: vi.fn(),
    fanOutToChannel: vi.fn(),
    fanOutToServerMembers: vi.fn(),
  }
})
vi.mock("../../services/message-dispatcher", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/message-dispatcher")>()
  return {
    ...actual,
    dispatchCommittedMessage: vi.fn(),
  }
})
vi.mock("@alook/shared/db", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared/db")>("@alook/shared/db")
  return {
    ...actual,
    queries: {
      ...actual.queries,
      automation: {
        ...actual.queries.automation,
        getOwnedBotByHandle: async () => ({ id: "author" }),
      },
      communityChannel: {
        ...actual.queries.communityChannel,
        isChannelPrivate: async () => false,
      },
      communityMessage: {
        ...actual.queries.communityMessage,
        getMessageByAuthorAndNonce: async (
          ...args: Parameters<typeof actual.queries.communityMessage.getMessageByAuthorAndNonce>
        ) => {
          const row = await actual.queries.communityMessage.getMessageByAuthorAndNonce(...args)
          const read = ++nonceReads
          if (read <= 2) {
            expect(row).toBeNull()
            if (read === 2) releaseReads?.()
            await bothPrechecks
          }
          return row
        },
      },
      communityAgentInbox: {
        ...actual.queries.communityAgentInbox,
        getLatestSeqForScope: async () =>
          (
            fixture.sqlite
              .prepare("SELECT last_seq FROM community_channel WHERE id = 'channel'")
              .get() as { last_seq?: number } | undefined
          )?.last_seq ?? 0,
        hasDeliverableUnreadForAgentScope: async () =>
          beforeUnread ? beforeUnread() : false,
        toAgentMessage: async (
          _db: unknown,
          row: { seq: number },
          _userId: unknown,
          attachments: unknown,
        ) => ({ ...row, seq: `#${row.seq}`, attachments }),
      },
    },
  }
})

import { app } from "../../app"
import { sendAutomationMessage } from "../../services/automation-message"
import { dispatchCommittedMessage } from "../../services/message-dispatcher"

const mockEnv = { DB: {} } as unknown as ApiEnv
const mockCtx = {
  waitUntil: (work: Promise<unknown>) => {
    background.push(work)
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext

describe("message HTTP route — concurrent nonce with real SQL writes", () => {
  beforeEach(() => {
    fixture = communityWriteDb()
    actorKind = "bot"
    targetKind = "channel"
    nonceReads = 0
    background.length = 0
    beforeUnread = undefined
    bothPrechecks = new Promise<void>((resolve) => {
      releaseReads = resolve
    })
    vi.clearAllMocks()
    fixture.sqlite.exec(`
      ALTER TABLE user ADD COLUMN name TEXT;
      ALTER TABLE user ADD COLUMN email TEXT;
      ALTER TABLE user ADD COLUMN image TEXT;
      ALTER TABLE user ADD COLUMN emailVerified INTEGER;
      ALTER TABLE user ADD COLUMN createdAt TEXT;
      ALTER TABLE user ADD COLUMN updatedAt TEXT;
      ALTER TABLE user ADD COLUMN discriminator TEXT NOT NULL DEFAULT '0000';
      UPDATE user SET discriminator='0042',email=id || '@example.test',createdAt='2026-10-28T00:00:00Z',updatedAt='2026-10-28T00:00:00Z';
      CREATE TABLE community_user_profile (user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,about_me TEXT DEFAULT '',banner_color TEXT,status_emoji TEXT,status_text TEXT DEFAULT '');
      ALTER TABLE user ADD COLUMN avatarVersion INTEGER DEFAULT 0;
      UPDATE user SET name='Author' WHERE id='author';
      UPDATE user SET name='Peer' WHERE id='peer';
      INSERT INTO community_attachment(id, uploader_id, r2_key, filename, created_at) VALUES ('a', 'author', 'original', 'a.png', 'now');
      INSERT INTO community_channel(id, server_id, name, type, message_count, created_at) VALUES ('channel-b', 'server', 'other', 'text', 0, 'now');
    `)
  })
  afterEach(() => fixture.sqlite.close())

  function postMessage(extra: Record<string, unknown> = {}, channelId = "channel") {
    const channelRef = channelId === "channel-b" ? "/test#1234/other" : "/test#1234/general"
    const body =
      actorKind === "bot"
        ? { channel: channelRef, content: { text: "hello" }, nonce: "same-nonce", attachments: ["a"], ...extra }
        : { content: "hello", nonce: "same-nonce", attachments: ["a"], ...extra }
    return app.fetch(
      new Request(`http://localhost/api/community/channels/${channelId}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify(body),
      }),
      mockEnv,
      mockCtx,
    )
  }

  it.each(["human", "bot"] as const)(
    "%s concurrent first sends both acknowledge the same complete attached message",
    async (kind) => {
      actorKind = kind
      fixture.sqlite.prepare("UPDATE community_attachment SET upload_scope = ? WHERE id = 'a'").run(kind)
      const responses = await Promise.all([postMessage(), postMessage()])
      const bodies = (await Promise.all(
        responses.map((response) => response.json()),
      )) as Array<{ message: { id: string; clientNonce?: string }; deduped?: boolean }>
      expect(responses.map((response) => response.status)).toEqual(
        kind === "human" ? [201, 201] : [200, 200],
      )
      expect(bodies[0].message.id).toBe(bodies[1].message.id)
      if (kind === "human") {
        expect(bodies.map((body) => body.message.clientNonce)).toEqual(["same-nonce", "same-nonce"])
      }
      expect(bodies.filter((body) => body.deduped)).toHaveLength(1)
      expect(
        fixture.sqlite.prepare("SELECT count(*) AS count FROM community_message").get(),
      ).toEqual({ count: 1 })
      expect(
        fixture.sqlite.prepare("SELECT message_id FROM community_message_attachment").get(),
      ).toEqual({ message_id: bodies[0].message.id })
      expect(dispatchCommittedMessage).toHaveBeenCalledOnce()
    },
  )

  it("concurrent bot forum titles return the same complete thread", async () => {
    targetKind = "forum"
    const responses = await Promise.all([postMessage(), postMessage()])
    const bodies = (await Promise.all(
      responses.map((response) => response.json()),
    )) as Array<{ message: { id: string }; threadId?: string }>
    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(bodies[0].message.id).toBe(bodies[1].message.id)
    expect(bodies[0].threadId).toBe(bodies[1].threadId)
    expect(bodies[0].threadId).toBeTruthy()
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS count FROM community_channel WHERE type='thread'")
        .get(),
    ).toEqual({ count: 1 })
    expect(fixture.sqlite.prepare("SELECT id FROM community_attachment").get()).toEqual({ id: "a" })
    expect(fixture.sqlite.prepare("SELECT * FROM community_message_attachment").all()).toEqual([])
  })

  it.each(["channel", "forum"] as const)(
    "Automation %s sends with unread messages and concurrent nonce persist once",
    async (kind) => {
      targetKind = kind
      await queries.communityMessage.createMessage(fixture.db, {
        authorId: "peer",
        content: "unread incoming message",
        channelId: "channel",
      })
      beforeUnread = async () => {
        throw new Error("Automation must not query alignment")
      }
      const send = () =>
        sendAutomationMessage(
          new Request("http://localhost/api/community/automation/messages", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              target: "/test#1234/general",
              as: "@Author#0042",
              content: "scheduled report",
              nonce: "job-nonce",
            }),
          }),
          {
            env: mockEnv,
            executionCtx: mockCtx,
            userId: "owner",
            beforeCreate: async () => null,
          },
        )
      const responses = await Promise.all([send(), send()])
      const bodies = (await Promise.all(
        responses.map((response) => response.json()),
      )) as Array<{ state?: string; seq?: string; deduped?: boolean; threadId?: string }>
      expect(responses.map((response) => response.status)).toEqual([200, 200])
      expect(bodies[0]).toMatchObject({ state: "sent", seq: "#2" })
      expect(bodies[1]).toMatchObject({ state: "sent", seq: "#2" })
      expect(bodies.filter((body) => body.deduped)).toHaveLength(1)
      expect(
        fixture.sqlite
          .prepare("SELECT count(*) AS count FROM community_message WHERE author_id='author'")
          .get(),
      ).toEqual({ count: 1 })
      expect(dispatchCommittedMessage).toHaveBeenCalledOnce()
      if (kind === "forum") {
        expect(bodies[0].threadId).toBeTruthy()
        expect(bodies[0].threadId).toBe(bodies[1].threadId)
        expect(
          fixture.sqlite
            .prepare("SELECT count(*) AS count FROM community_channel WHERE type='thread'")
            .get(),
        ).toEqual({ count: 1 })
      }
    },
  )

  it("a nonce committed during the unread gate is returned instead of blocked", async () => {
    await queries.communityMessage.createMessage(fixture.db, {
      authorId: "peer",
      content: "incoming peer message",
      channelId: "channel",
    })
    nonceReads = 2
    beforeUnread = async () => {
      await queries.communityMessage.createMessage(fixture.db, {
        authorId: "author",
        content: "hello",
        channelId: "channel",
        clientNonce: "same-nonce",
        attachmentIds: ["a"],
      })
      return true
    }
    const response = await postMessage()
    const body = (await response.json()) as { state?: string; deduped?: boolean }
    expect(response.status).toBe(200)
    expect(body).toMatchObject({ state: "sent", deduped: true })
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS count FROM community_message WHERE author_id='author'")
        .get(),
    ).toEqual({ count: 1 })
  })

  it("notification failure after a forum commit preserves storage and replay dedupes", async () => {
    targetKind = "forum"
    nonceReads = 2
    vi.mocked(dispatchCommittedMessage).mockRejectedValueOnce(new Error("notification offline"))
    expect((await postMessage()).status).toBe(200)
    await Promise.all(background)
    const committed = fixture.sqlite.prepare("SELECT id FROM community_message").get() as {
      id: string
    }
    expect(committed.id).toBeTruthy()
    expect(
      fixture.sqlite
        .prepare("SELECT count(*) AS count FROM community_channel WHERE type='thread'")
        .get(),
    ).toEqual({ count: 1 })
    const response = await postMessage()
    expect(await response.json()).toMatchObject({
      state: "sent",
      message: { id: committed.id },
      deduped: true,
    })
    expect(dispatchCommittedMessage).toHaveBeenCalledOnce()
  })

  it("allows skipAlignment only for bot -> owner 1:1 DM without advancing the bot read cursor, and enforces alignment elsewhere", async () => {
    actorKind = "bot"
    actorOwnerUserId = "peer"
    nonceReads = 2
    beforeUnread = async () => true
    await queries.communityMessage.createMessage(fixture.db, {
      authorId: "peer",
      content: "owner unread message",
      channelId: "channel",
    })

    // 1. Server channel ignores skipAlignment and blocks as unaligned
    targetKind = "channel"
    const chRes = await postMessage({ skipAlignment: true, nonce: "n-ch", attachments: [] })
    expect(await chRes.json()).toMatchObject({ state: "blocked", reason: "unaligned" })

    // 2. Non-owner DM ignores skipAlignment and blocks as unaligned
    targetKind = "dm"
    dmOtherUserId = "stranger"
    const otherDmRes = await postMessage({ channel: "/.dm/stranger#0042", skipAlignment: true, nonce: "n-other", attachments: [] })
    expect(await otherDmRes.json()).toMatchObject({ state: "blocked", reason: "unaligned" })

    // 3. Owner DM with skipAlignment succeeds AND leaves the bot's read cursor untouched!
    dmOtherUserId = "peer"
    const ownerDmRes = await postMessage({ channel: "/.dm/peer#0042", skipAlignment: true, nonce: "n-owner", attachments: [] })
    expect(ownerDmRes.status).toBe(200)
    expect(await ownerDmRes.json()).toMatchObject({ state: "sent" })
    const readRow = fixture.sqlite
      .prepare("SELECT read_seq AS last_read_seq FROM account_channel_cursor WHERE account_id='author' AND channel_id='channel'")
      .get() as { last_read_seq: number } | undefined
    expect(readRow?.last_read_seq ?? 0).toBe(0)
  })

  const sendAuto = (target: string, nonce: string, content = "scheduled report") =>
    sendAutomationMessage(
      new Request("http://localhost/api/community/automation/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ target, as: "@Author#0042", content, nonce }),
      }),
      { env: mockEnv, executionCtx: mockCtx, userId: "owner", beforeCreate: async () => null },
    )

  const expectedContractConflict = {
    contractVersion: BUSINESS_SCHEMA_VERSION,
    error: {
      code: "idempotency_conflict",
      message: "clientNonce already used in another channel",
      retryable: false,
    },
  }

  it("returns 409 on cross-channel clientNonce precheck across human, bot, and automation sends while preserving same-channel replay", async () => {
    nonceReads = 2
    await queries.communityMessage.createMessage(fixture.db, {
      authorId: "author",
      content: "first channel message",
      channelId: "channel-b",
      clientNonce: "cross-nonce",
    })

    for (const kind of ["human", "bot"] as const) {
      actorKind = kind
      const res = await postMessage({ nonce: "cross-nonce", attachments: [] }, "channel")
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual(expectedContractConflict)
    }

    const autoRes = await sendAuto("/test#1234/general", "cross-nonce")
    expect(autoRes.status).toBe(409)
    expect(await autoRes.json()).toEqual({ error: "clientNonce already used in another channel" })
    expect(
      fixture.sqlite.prepare("SELECT count(*) AS count FROM community_message WHERE channel_id='channel'").get(),
    ).toEqual({ count: 0 })

    const sameChannelReplay = await sendAuto("/test#1234/other", "cross-nonce")
    expect(sameChannelReplay.status).toBe(200)
    expect(await sameChannelReplay.json()).toMatchObject({ state: "sent", seq: "#1", deduped: true })
  })

  it.each(["human", "bot", "automation"] as const)(
    "returns 409 instead of 500 when concurrent %s sends race the same clientNonce across two channels",
    async (mode) => {
      const sendTo = (channelId: "channel" | "channel-b") => {
        if (mode === "automation") {
          return sendAuto(channelId === "channel-b" ? "/test#1234/other" : "/test#1234/general", "race-cross-nonce", "concurrent report")
        }
        actorKind = mode
        return postMessage({ nonce: "race-cross-nonce", attachments: [] }, channelId)
      }

      const responses = await Promise.all([sendTo("channel"), sendTo("channel-b")])
      expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([mode === "human" ? 201 : 200, 409])
      const conflictRes = responses.find((r) => r.status === 409)!
      expect(await conflictRes.json()).toEqual(
        mode === "automation"
          ? { error: "clientNonce already used in another channel" }
          : mode === "human"
            ? {
                ...expectedContractConflict,
                error: { ...expectedContractConflict.error, domainCode: "message_conflict" },
              }
            : expectedContractConflict,
      )
      expect(
        fixture.sqlite.prepare("SELECT count(*) AS count FROM community_message WHERE author_id='author'").get(),
      ).toEqual({ count: 1 })
    },
  )

  it("deduplicates human-to-owned-bot 1:1 DM sends across sequential and concurrent body.nonce retries and rejects cross-channel reuse with 409", async () => {
    actorKind = "human"
    targetKind = "dm"
    dmOtherUserId = "peer"
    fixture.sqlite.exec(`
      UPDATE community_channel SET type='dm', server_id=NULL WHERE id='channel';
    `)

    const firstNonce = "onboard-butler-wake:bot-1"
    nonceReads = 2

    const firstRes = await postMessage({ content: "Hello assistant", nonce: firstNonce, attachments: [] }, "channel")
    expect(firstRes.status).toBe(201)
    const firstBody = (await firstRes.json()) as { message: { id: string; seq: number }; deduped?: boolean }
    expect(firstBody.message.id).toBeTruthy()
    expect(firstBody.message.seq).toBe(1)
    expect(firstBody.deduped).toBeFalsy()
    expect(
      fixture.sqlite.prepare("SELECT count(*) AS count FROM community_message WHERE channel_id='channel'").get(),
    ).toEqual({ count: 1 })
    expect(dispatchCommittedMessage).toHaveBeenCalledTimes(1)

    // Sequential retry with exact same body.nonce returns 200 + deduped: true + identical message.id.
    const seqRetryRes = await postMessage({ content: "Hello assistant", nonce: firstNonce, attachments: [] }, "channel")
    expect(seqRetryRes.status).toBe(200)
    const seqRetryBody = (await seqRetryRes.json()) as { message: { id: string; seq: number }; deduped?: boolean }
    expect(seqRetryBody.deduped).toBe(true)
    expect(seqRetryBody.message.id).toBe(firstBody.message.id)
    expect(seqRetryBody.message.seq).toBe(1)
    expect(
      fixture.sqlite.prepare("SELECT count(*) AS count FROM community_message WHERE channel_id='channel'").get(),
    ).toEqual({ count: 1 })
    expect(dispatchCommittedMessage).toHaveBeenCalledTimes(1)

    // Concurrent retries racing past precheck with a fresh body.nonce still persist strictly one row.
    const concurrentNonce = "onboard-butler-wake:bot-2"
    nonceReads = 0
    bothPrechecks = new Promise<void>((resolve) => {
      releaseReads = resolve
    })
    const concurrentResponses = await Promise.all([
      postMessage({ content: "Concurrent hello", nonce: concurrentNonce, attachments: [] }, "channel"),
      postMessage({ content: "Concurrent hello", nonce: concurrentNonce, attachments: [] }, "channel"),
    ])
    const concurrentBodies = (await Promise.all(
      concurrentResponses.map((r) => r.json()),
    )) as Array<{ message: { id: string; seq: number }; deduped?: boolean }>
    expect(concurrentResponses.map((r) => r.status)).toEqual([201, 201])
    expect(concurrentBodies[0]!.message.id).toBe(concurrentBodies[1]!.message.id)
    expect(concurrentBodies[0]!.message.seq).toBe(2)
    expect(concurrentBodies.filter((b) => b.deduped)).toHaveLength(1)
    expect(
      fixture.sqlite.prepare("SELECT count(*) AS count FROM community_message WHERE channel_id='channel'").get(),
    ).toEqual({ count: 2 })
    expect(dispatchCommittedMessage).toHaveBeenCalledTimes(2)

    // Reusing the DM nonce on a different channel returns 409 and inserts zero rows there.
    nonceReads = 2
    const crossChannelRes = await postMessage({ content: "Wrong channel", nonce: firstNonce, attachments: [] }, "channel-b")
    expect(crossChannelRes.status).toBe(409)
    expect(await crossChannelRes.json()).toEqual(expectedContractConflict)
    expect(
      fixture.sqlite.prepare("SELECT count(*) AS count FROM community_message WHERE channel_id='channel-b'").get(),
    ).toEqual({ count: 0 })
  })
})
