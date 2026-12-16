/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, FORUM_SIDEBAR_ACTIVE_WITHIN } from "@alook/shared"
import { queries, schema } from "@alook/shared/db"
import workerEntry from "../src/index"
import {
  ServerTimingCollector,
  wrapD1ForServerTiming,
  wrapFetcherForServerTiming,
} from "../src/middleware/server-timing"
import { getDb, getPrimaryDb } from "../src/services/db"
import type { ApiEnv } from "../src/types"

type WorkerRequest = Parameters<NonNullable<ExportedHandler<ApiEnv>["fetch"]>>[0]

const runtimeEnv = env as unknown as ApiEnv
const defaultWorker = (exports as unknown as {
  default: {
    fetch(request: Request): Promise<Response>
  }
}).default

const r2KeysToClean: string[] = []

afterEach(async () => {
  for (const key of r2KeysToClean.splice(0)) {
    await runtimeEnv.COMMUNITY_MEDIA.delete(key)
  }
})

function buildRuntimeEnv(overrides: Partial<ApiEnv> = {}): ApiEnv {
  const cloned = Object.create(Object.getPrototypeOf(runtimeEnv) as object | null) as Record<
    string,
    unknown
  >
  for (const key of Object.keys(runtimeEnv)) {
    cloned[key] = Reflect.get(runtimeEnv, key, runtimeEnv)
  }
  return Object.assign(cloned, overrides) as unknown as ApiEnv
}

function createRuntimeCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = []
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise)
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext
  return {
    ctx,
    flush: async () => {
      await Promise.allSettled(pending.splice(0))
    },
  }
}

async function signSessionCookie(
  token: string,
  secret: string,
  cookieName = "__Secure-better-auth.session_token",
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token))
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
  return `${cookieName}=${encodeURIComponent(`${token}.${b64}`)}`
}

async function seedAuthenticatedHuman() {
  const primaryDb = getPrimaryDb(runtimeEnv.DB)
  const email = `st-${crypto.randomUUID()}@runtime.test`
  const user = await queries.user.createUser(primaryDb, {
    name: "ServerTimingRuntimeHuman",
    email,
  })
  const token = `rt_st_tok_${crypto.randomUUID()}`
  const nowIso = new Date().toISOString()
  await primaryDb.insert(schema.session).values({
    id: `rt_st_sess_${crypto.randomUUID()}`,
    userId: user.id,
    token,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: nowIso,
    updatedAt: nowIso,
  })
  const cookie = await signSessionCookie(token, runtimeEnv.BETTER_AUTH_SECRET!)
  return { user, email, token, cookie }
}

describe("alook-api Server-Timing workerd runtime", () => {
  it("wraps real workerd D1Database, D1DatabaseSession (withSession), batch statement unwrapping, and Fetcher with zero Illegal invocation", async () => {
    const collector = new ServerTimingCollector()
    const wrappedDb = wrapD1ForServerTiming(runtimeEnv.DB, () => collector)
    const wrappedFetcher = wrapFetcherForServerTiming(runtimeEnv.WS_DO_WORKER, () => collector)

    const directFirst = await wrappedDb
      .prepare("SELECT name FROM sqlite_master WHERE type = ? AND name = ?")
      .bind("table", "community_message")
      .first<{ name: string }>()
    expect(directFirst?.name).toBe("community_message")

    const directAll = await wrappedDb
      .prepare("SELECT name FROM sqlite_master WHERE type = ? LIMIT 2")
      .bind("table")
      .all<{ name: string }>()
    expect(directAll.results.length).toBeGreaterThan(0)

    const directRaw = await wrappedDb
      .prepare("SELECT 1")
      .raw<[number]>()
    expect(directRaw).toEqual([[1]])

    const directRawCols = await wrappedDb
      .prepare("SELECT 1 AS one")
      .raw<[number]>({ columnNames: true })
    expect(directRawCols[0]).toEqual(["one"])

    const directBatch = await wrappedDb.batch([
      wrappedDb.prepare("SELECT 1 AS a"),
      wrappedDb.prepare("SELECT name FROM sqlite_master WHERE type = ? LIMIT 1").bind("table"),
    ])
    expect(directBatch).toHaveLength(2)

    const execResult = await wrappedDb.exec("SELECT 1")
    expect(execResult.count).toBeGreaterThanOrEqual(1)

    const session = wrappedDb.withSession("first-primary")
    const sessionBatch = await session.batch([
      session.prepare("SELECT name FROM sqlite_master WHERE type = ? LIMIT 1").bind("table"),
      session.prepare("SELECT 2 AS b"),
    ])
    expect(sessionBatch).toHaveLength(2)
    expect(typeof session.getBookmark()).toBe("string")

    const drizzleDb = getDb(wrappedDb)
    const rows = await drizzleDb
      .select({ id: schema.user.id })
      .from(schema.user)
      .limit(1)
    expect(Array.isArray(rows)).toBe(true)

    const wsRes = await wrappedFetcher.fetch("http://internal/presence/users")
    expect(wsRes.status).toBe(200)
    await expect(wsRes.json()).resolves.toEqual({ online: [], offline: [] })

    const header = collector.formatHeader()
    expect(header).toMatch(/total;dur=\d+\.\d{2}/)
    expect(header).toMatch(/d1;dur=\d+\.\d{2};desc="n=8"/)
    expect(header).toMatch(/d1_max;dur=\d+\.\d{2};desc="(?:(?:SELECT|INSERT|UPDATE|DELETE|WITH|PRAGMA)(?: [A-Za-z0-9_]+)?|batch\(\d+\))"/)
    expect(header).toMatch(/ws_do;dur=\d+\.\d{2};desc="n=1"/)
  })

  it("emits zero Server-Timing header when ENABLE_SERVER_TIMING is unset or '0'", async () => {
    const { cookie } = await seedAuthenticatedHuman()
    const { ctx, flush } = createRuntimeCtx()

    const defaultHealth = await defaultWorker.fetch(new Request("https://alook.ai/api/health"))
    expect(defaultHealth.status).toBe(200)
    expect(defaultHealth.headers.get("Server-Timing")).toBeNull()

    const disabledEnv = buildRuntimeEnv({ ENABLE_SERVER_TIMING: "0" })
    const disabledReadState = await workerEntry.fetch!(
      new Request("https://alook.ai/api/community/users/me/read-state", {
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }) as WorkerRequest,
      disabledEnv,
      ctx,
    )
    await flush()
    expect(disabledReadState.status).toBe(200)
    expect(disabledReadState.headers.get("Server-Timing")).toBeNull()
  })

  it("emits valid W3C Server-Timing with total, auth, d1, d1_max, and ws_do on real staging API routes with zero PII leakage", async () => {
    const { user, email, token, cookie } = await seedAuthenticatedHuman()
    const stagingEnv = buildRuntimeEnv({ ENABLE_SERVER_TIMING: "1" })
    const { ctx, flush } = createRuntimeCtx()

    const createServerRes = await workerEntry.fetch!(
      new Request("https://staging.alook.ai/api/community/servers", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
        body: JSON.stringify({ name: "ServerTimingRuntimeSrv" }),
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(createServerRes.status).toBe(201)
    const createServerTiming = createServerRes.headers.get("Server-Timing") ?? ""
    expect(createServerTiming).toMatch(/total;dur=\d+\.\d{2}/)
    expect(createServerTiming).toMatch(/auth;dur=\d+\.\d{2}/)
    expect(createServerTiming).toMatch(/d1;dur=\d+\.\d{2};desc="n=[1-9]\d*"/)
    expect(createServerTiming).toMatch(
      /d1_max;dur=\d+\.\d{2};desc="(?:(?:SELECT|INSERT|UPDATE|DELETE|WITH|PRAGMA)(?: [A-Za-z0-9_]+)?|batch\(\d+\))"/,
    )
    expect(createServerTiming).not.toContain(email)
    expect(createServerTiming).not.toContain(token)
    expect(createServerTiming).not.toContain(user.id)
    expect(createServerTiming).not.toContain("ServerTimingRuntimeSrv")
    expect(createServerRes.headers.get("Cache-Control")).toContain("no-store")
    expect(createServerRes.headers.get("Vary")).toContain("Cookie")
    expect(createServerRes.headers.get("X-Request-ID")).toBeTruthy()

    const createdServer = (await createServerRes.json()) as {
      server: { id: string }
    }
    const channelsRes = await workerEntry.fetch!(
      new Request(`https://staging.alook.ai/api/community/servers/${createdServer.server.id}/channels`, {
        headers: {
          Cookie: cookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(channelsRes.status).toBe(200)
    const { channels } = (await channelsRes.json()) as { channels: Array<{ id: string }> }
    const defaultChannelId = channels[0]!.id

    const sendMsgRes = await workerEntry.fetch!(
      new Request(
        `https://staging.alook.ai/api/community/channels/${defaultChannelId}/messages`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: cookie,
            [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          },
          body: JSON.stringify({ content: "secret-message-body-never-leak" }),
        },
      ) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(sendMsgRes.status).toBe(201)
    const msgTiming = sendMsgRes.headers.get("Server-Timing") ?? ""
    expect(msgTiming).toMatch(/total;dur=\d+\.\d{2}/)
    expect(msgTiming).toMatch(/auth;dur=\d+\.\d{2}/)
    expect(msgTiming).toMatch(/d1;dur=\d+\.\d{2};desc="n=[1-9]\d*"/)
    expect(msgTiming).toMatch(/d1_max;dur=\d+\.\d{2};desc="/)
    expect(msgTiming).toMatch(/ws_do;dur=\d+\.\d{2};desc="n=[1-9]\d*"/)
    expect(msgTiming).not.toContain("secret-message-body-never-leak")
    expect(msgTiming).not.toContain(token)
    expect(msgTiming).not.toContain(user.id)
  })

  it("preserves Set-Cookie, error statuses (401/403/404), real R2 304, and skips WS 101 and static share assets", async () => {
    const { user, cookie } = await seedAuthenticatedHuman()
    const stagingEnv = buildRuntimeEnv({ ENABLE_SERVER_TIMING: "1" })
    const { ctx, flush } = createRuntimeCtx()

    // 401 with soft-deleted user's session must clear cookies via multiple Set-Cookie headers AND emit Server-Timing
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const deletedUser = await queries.user.createUser(primaryDb, {
      name: "DeletedServerTimingUser",
      email: `st-del-${crypto.randomUUID()}@runtime.test`,
    })
    const deletedToken = `rt_st_deleted_${crypto.randomUUID()}`
    const nowIso = new Date().toISOString()
    await primaryDb.insert(schema.session).values({
      id: `rt_st_del_sess_${crypto.randomUUID()}`,
      userId: deletedUser.id,
      token: deletedToken,
      expiresAt: "2099-01-01T00:00:00.000Z",
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    await runtimeEnv.DB.prepare('UPDATE "user" SET "deletedAt" = ? WHERE "id" = ?')
      .bind(nowIso, deletedUser.id)
      .run()
    const invalidCookie = await signSessionCookie(deletedToken, runtimeEnv.BETTER_AUTH_SECRET!)
    const invalidRes = await workerEntry.fetch!(
      new Request("https://staging.alook.ai/api/community/users/me/read-state", {
        headers: {
          Cookie: invalidCookie,
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(invalidRes.status).toBe(401)
    expect(invalidRes.headers.getSetCookie().length).toBeGreaterThanOrEqual(4)
    expect(invalidRes.headers.get("Server-Timing")).toMatch(
      /total;dur=\d+\.\d{2}, auth;dur=\d+\.\d{2}, d1;dur=\d+\.\d{2};desc="n=[1-9]\d*"/,
    )
    expect(invalidRes.headers.get("Server-Timing")).not.toContain("rt_st_deleted_")

    // 403 forbidden (bot header on human-only endpoint)
    const forbiddenRes = await workerEntry.fetch!(
      new Request("https://staging.alook.ai/api/community/users/me/read-state", {
        headers: {
          Cookie: cookie,
          "X-Alook-Bot-Id": "bot-forbidden",
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        },
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(forbiddenRes.status).toBe(403)
    expect(forbiddenRes.headers.get("Server-Timing")).toMatch(/total;dur=\d+\.\d{2}, auth;dur=\d+\.\d{2}/)

    // 404 unknown API path
    const notFoundRes = await workerEntry.fetch!(
      new Request("https://staging.alook.ai/api/not-a-real-endpoint") as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(notFoundRes.status).toBe(404)
    expect(notFoundRes.headers.get("Server-Timing")).toMatch(/^total;dur=\d+\.\d{2}$/)

    // Real workerd R2 conditional 304 Not Modified on private attachment read + 500 error path
    const imgKey = `runtime-st-att/${crypto.randomUUID()}/photo.png`
    r2KeysToClean.push(imgKey)
    const imgBytes = new TextEncoder().encode("png-st-runtime-bytes")
    const stored = await runtimeEnv.COMMUNITY_MEDIA.put(imgKey, imgBytes, {
      httpMetadata: { contentType: "image/png" },
    })
    const attachment = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: user.id,
      r2Key: imgKey,
      thumbnailR2Key: null,
      filename: "photo.png",
      contentType: "image/png",
      size: imgBytes.byteLength,
    })

    const conditionalRes = await workerEntry.fetch!(
      new Request(`https://staging.alook.ai/api/community/channels/ch-any/attachments/${attachment.id}`, {
        headers: {
          Cookie: cookie,
          "If-None-Match": stored!.httpEtag,
        },
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(conditionalRes.status).toBe(304)
    expect(conditionalRes.body).toBeNull()
    expect(conditionalRes.headers.get("ETag")).toBe(stored!.httpEtag)
    expect(conditionalRes.headers.get("Server-Timing")).toMatch(
      /total;dur=\d+\.\d{2}, auth;dur=\d+\.\d{2}, d1;dur=\d+\.\d{2};desc="n=[1-9]\d*"/,
    )

    // 500 internal error still emits Server-Timing without leaking secrets
    const brokenR2Env = buildRuntimeEnv({
      ENABLE_SERVER_TIMING: "1",
      COMMUNITY_MEDIA: {
        get: async () => {
          throw new Error("simulated r2 failure Bearer secret_token_do_not_leak")
        },
      } as unknown as R2Bucket,
    })
    const errRes = await workerEntry.fetch!(
      new Request(`https://staging.alook.ai/api/community/channels/ch-any/attachments/${attachment.id}`, {
        headers: { Cookie: cookie },
      }) as WorkerRequest,
      brokenR2Env,
      ctx,
    )
    await flush()
    expect(errRes.status).toBe(500)
    expect(errRes.headers.get("Server-Timing")).toMatch(
      /total;dur=\d+\.\d{2}, auth;dur=\d+\.\d{2}, d1;dur=\d+\.\d{2};desc="n=[1-9]\d*"/,
    )
    expect(errRes.headers.get("Server-Timing")).not.toContain("secret_token_do_not_leak")

    // WebSocket Upgrade: websocket -> 101, zero Server-Timing
    const wsRes = await workerEntry.fetch!(
      new Request("https://staging.alook.ai/api/ws/user?userId=u-st", {
        headers: { Upgrade: "WebSocket" },
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    expect(wsRes.status).toBe(101)
    expect(wsRes.headers.get("Server-Timing")).toBeNull()
    wsRes.webSocket?.accept()
    wsRes.webSocket?.close(1000, "done")

    // Public share static assets -> zero Server-Timing
    for (const assetUrl of [
      "https://alook.page/robots.txt",
      "https://alook.page/alook.svg",
      "https://alook.page/favicon.ico",
    ]) {
      const assetRes = await workerEntry.fetch!(
        new Request(assetUrl) as WorkerRequest,
        stagingEnv,
        ctx,
      )
      expect(assetRes.headers.get("Server-Timing"), assetUrl).toBeNull()
    }
  })

  it("isolates per-request Server-Timing across repeated Better Auth /api/auth/get-session calls", async () => {
    const { user, token } = await seedAuthenticatedHuman()
    const plainCookie = await signSessionCookie(
      token,
      runtimeEnv.BETTER_AUTH_SECRET!,
      "better-auth.session_token",
    )
    const stagingEnv = buildRuntimeEnv({ ENABLE_SERVER_TIMING: "1" })
    const { ctx, flush } = createRuntimeCtx()

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await workerEntry.fetch!(
        new Request("https://staging.alook.ai/api/auth/get-session?disableCookieCache=true", {
          headers: { Cookie: plainCookie },
        }) as WorkerRequest,
        stagingEnv,
        ctx,
      )
      await flush()
      expect(res.status).toBe(200)
      const data = (await res.json()) as { user?: { id: string } } | null
      expect(data?.user?.id).toBe(user.id)
      const timing = res.headers.get("Server-Timing") ?? ""
      expect(timing, `attempt ${attempt}`).toMatch(/total;dur=\d+\.\d{2}/)
      expect(timing, `attempt ${attempt}`).toMatch(/d1;dur=\d+\.\d{2};desc="n=[1-9]\d*"/)
      expect(timing, `attempt ${attempt}`).toMatch(/d1_max;dur=\d+\.\d{2};desc="/)
      expect(timing, `attempt ${attempt}`).not.toContain(token)
      expect(timing, `attempt ${attempt}`).not.toContain(user.id)
    }
  })

  it("executes batched community D1 reads cleanly in workerd on sidebar threads, conversation entry (thread and forum), and includeRefs=1", async () => {
    const { user, cookie } = await seedAuthenticatedHuman()
    const stagingEnv = buildRuntimeEnv({ ENABLE_SERVER_TIMING: "1" })
    const { ctx, flush } = createRuntimeCtx()
    const authHeaders = {
      Cookie: cookie,
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    }

    const createServerRes = await workerEntry.fetch!(
      new Request("https://staging.alook.ai/api/community/servers", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "BatchedReadsWorkerdSrv" }),
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(createServerRes.status).toBe(201)
    const { server } = (await createServerRes.json()) as {
      server: { id: string; name: string; discriminator: string }
    }

    const treeRes = await workerEntry.fetch!(
      new Request(`https://staging.alook.ai/api/community/servers/${server.id}/channels`, {
        headers: authHeaders,
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(treeRes.status).toBe(200)
    const treeTiming = treeRes.headers.get("Server-Timing") ?? ""
    const treeD1Count = Number(/d1;dur=\d+\.\d{2};desc="n=(\d+)"/.exec(treeTiming)?.[1] ?? 99)
    expect(treeD1Count).toBeLessThanOrEqual(2)
    const { channels } = (await treeRes.json()) as { channels: Array<{ id: string; name: string }> }
    const channelId = channels[0]!.id
    const channelName = channels[0]!.name

    const postMsgRes = await workerEntry.fetch!(
      new Request(`https://staging.alook.ai/api/community/channels/${channelId}/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Workerd batched opener" }),
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(postMsgRes.status).toBe(201)
    const { message: openerMsg } = (await postMsgRes.json()) as { message: { id: string; seq: number } }

    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const thread = await queries.communityChannel.createChannel(primaryDb, {
      serverId: server.id,
      parentChannelId: channelId,
      parentMessageId: openerMsg.id,
      name: "Workerd Thread",
      type: "thread",
      creatorId: user.id,
    })
    await queries.communityThread.addThreadParticipant(primaryDb, {
      threadChannelId: thread.id,
      userId: user.id,
      source: "spoke",
    })
    const threadReplyRes = await workerEntry.fetch!(
      new Request(`https://staging.alook.ai/api/community/channels/${thread.id}/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Workerd batched thread reply" }),
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(threadReplyRes.status).toBe(201)

    const sidebarRes = await workerEntry.fetch!(
      new Request(
        `https://staging.alook.ai/api/community/servers/${server.id}/channels?type=thread&parentType=forum,text&participating=true&activeWithin=${FORUM_SIDEBAR_ACTIVE_WITHIN}&limitPerParent=5&include=parentMessage&retainId=${thread.id}`,
        { headers: authHeaders },
      ) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(sidebarRes.status).toBe(200)
    const sidebarTiming = sidebarRes.headers.get("Server-Timing") ?? ""
    const sidebarD1Count = Number(/d1;dur=\d+\.\d{2};desc="n=(\d+)"/.exec(sidebarTiming)?.[1] ?? 99)
    expect(sidebarD1Count).toBeLessThanOrEqual(4)
    const sidebarBody = (await sidebarRes.json()) as {
      channels: Array<{ id: string }>
      resources: { channels: Array<{ id: string; postingPolicy?: string }> }
    }
    expect(sidebarBody.channels.some((c) => c.id === thread.id)).toBe(true)
    expect(sidebarBody.resources.channels.find((c) => c.id === thread.id)?.postingPolicy).toBeDefined()

    const entryRes = await workerEntry.fetch!(
      new Request(
        `https://staging.alook.ai/api/community/channels/${thread.id}/messages?entry=1&window=tail&includeRefs=1`,
        { headers: authHeaders },
      ) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(entryRes.status).toBe(200)
    const entryTiming = entryRes.headers.get("Server-Timing") ?? ""
    const entryD1Count = Number(/d1;dur=\d+\.\d{2};desc="n=(\d+)"/.exec(entryTiming)?.[1] ?? 99)
    expect(entryD1Count).toBeLessThanOrEqual(4)
    const entryBody = (await entryRes.json()) as {
      viewerId: string
      parent?: { id: string }
      opener?: { id: string }
      access: { canSend: boolean }
    }
    expect(entryBody.viewerId).toBe(user.id)
    expect(entryBody.parent?.id).toBe(channelId)
    expect(entryBody.opener?.id).toBe(openerMsg.id)
    expect(entryBody.access.canSend).toBe(true)

    // Forum Entry batched read in workerd (<=5 D1 RPCs)
    const forumChannel = await queries.communityChannel.createChannel(primaryDb, {
      serverId: server.id,
      name: "forum-ideas",
      type: "forum",
      creatorId: user.id,
    })
    const forumOpenerRes = await workerEntry.fetch!(
      new Request(`https://staging.alook.ai/api/community/channels/${forumChannel.id}/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Workerd forum opener" }),
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(forumOpenerRes.status).toBe(201)
    const { message: forumOpener } = (await forumOpenerRes.json()) as {
      message: { id: string }
    }
    const forumPost = await queries.communityChannel.getThreadChannelByParentMessage(
      primaryDb,
      forumChannel.id,
      forumOpener.id,
    )
    const forumPostId = forumPost?.id
    expect(forumPostId).toBeTruthy()
    const forumEntryRes = await workerEntry.fetch!(
      new Request(
        `https://staging.alook.ai/api/community/channels/${forumChannel.id}/messages?entry=1&window=tail&includeRefs=1`,
        { headers: authHeaders },
      ) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(forumEntryRes.status).toBe(200)
    const forumTiming = forumEntryRes.headers.get("Server-Timing") ?? ""
    const forumD1Count = Number(/d1;dur=\d+\.\d{2};desc="n=(\d+)"/.exec(forumTiming)?.[1] ?? 99)
    expect(forumD1Count).toBeLessThanOrEqual(5)
    const forumBody = (await forumEntryRes.json()) as {
      forumFeed?: {
        threads: Array<{ id: string }>
        included: { messages: Array<{ id: string }>; profiles: Array<{ id: string }> }
      }
    }
    expect(forumBody.forumFeed?.threads.some((t) => t.id === forumPostId)).toBe(true)
    expect(forumBody.forumFeed?.included.messages.some((m) => m.id === forumOpener.id)).toBe(true)
    expect(forumBody.forumFeed?.included.profiles.some((p) => p.id === user.id)).toBe(true)

    // includeRefs=1 batched resolution for channel + thread refs in workerd (<=6 D1 RPCs)
    const serverHandle = `${server.name}#${server.discriminator}`
    const refMsgRes = await workerEntry.fetch!(
      new Request(`https://staging.alook.ai/api/community/channels/${channelId}/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          content: `Refs /${serverHandle}/${channelName} and /${serverHandle}/${channelName}/#${openerMsg.seq}`,
        }),
      }) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(refMsgRes.status).toBe(201)

    const refsEntryRes = await workerEntry.fetch!(
      new Request(
        `https://staging.alook.ai/api/community/channels/${channelId}/messages?entry=1&window=tail&includeRefs=1`,
        { headers: authHeaders },
      ) as WorkerRequest,
      stagingEnv,
      ctx,
    )
    await flush()
    expect(refsEntryRes.status).toBe(200)
    const refsTiming = refsEntryRes.headers.get("Server-Timing") ?? ""
    const refsD1Count = Number(/d1;dur=\d+\.\d{2};desc="n=(\d+)"/.exec(refsTiming)?.[1] ?? 99)
    expect(refsD1Count).toBeLessThanOrEqual(6)
    const refsBody = (await refsEntryRes.json()) as {
      refs?: {
        resolvedRefs: Array<{ ref: string; status: string; channelId?: string }>
      }
    }
    expect(
      refsBody.refs?.resolvedRefs.some((r) => r.status === "ready" && r.channelId === channelId),
    ).toBe(true)
    expect(
      refsBody.refs?.resolvedRefs.some((r) => r.status === "ready" && r.channelId === thread.id),
    ).toBe(true)
  })
})
