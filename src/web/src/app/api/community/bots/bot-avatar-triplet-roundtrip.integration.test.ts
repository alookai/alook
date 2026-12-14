import { createMigratedDb } from "../../../../../../shared/test/helpers/migrated-db"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { queries, type Database } from "@alook/shared/db"

interface StoredR2Object {
  bytes: Uint8Array
  httpMetadata?: Record<string, string>
  customMetadata?: Record<string, string>
  etag: string
}

function createFakeR2Bucket() {
  const store = new Map<string, StoredR2Object>()
  let etagCounter = 0

  const makeObject = (entry: StoredR2Object) => ({
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(entry.bytes)
        controller.close()
      },
    }),
    size: entry.bytes.byteLength,
    httpMetadata: entry.httpMetadata,
    customMetadata: entry.customMetadata,
    httpEtag: entry.etag,
    etag: entry.etag,
    arrayBuffer: async () =>
      entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength),
  })

  const bucket = {
    store,
    put: vi.fn(async (key: string, value: unknown, opts?: { httpMetadata?: Record<string, string>; customMetadata?: Record<string, string> }) => {
      let bytes: Uint8Array
      if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value)
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value)
      } else if (value && typeof (value as Blob).arrayBuffer === "function") {
        bytes = new Uint8Array(await (value as Blob).arrayBuffer())
      } else {
        bytes = new TextEncoder().encode(String(value ?? ""))
      }
      const entry: StoredR2Object = {
        bytes,
        httpMetadata: opts?.httpMetadata,
        customMetadata: opts?.customMetadata,
        etag: `"etag-${++etagCounter}"`,
      }
      store.set(key, entry)
      return { key, size: bytes.byteLength, etag: entry.etag, httpEtag: entry.etag }
    }),
    get: vi.fn(async (key: string) => {
      const entry = store.get(key)
      return entry ? makeObject(entry) : null
    }),
    head: vi.fn(async (key: string) => {
      const entry = store.get(key)
      return entry
        ? { key, size: entry.bytes.byteLength, httpMetadata: entry.httpMetadata, httpEtag: entry.etag }
        : null
    }),
    delete: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list) store.delete(k)
    }),
  }

  return bucket
}

const fixture = vi.hoisted(() => ({
  db: undefined as Database | undefined,
  ownerId: "owner_avatar_rt",
  machineId: "machine_avatar_rt",
  r2: null as ReturnType<typeof createFakeR2Bucket> | null,
  pendingWaitUntil: [] as Promise<unknown>[],
}))

const mockFanOutIdentityUpdate = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutProfileUpdate = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutToServerMembers = vi.hoisted(() => vi.fn(async () => {}))
const mockPushBotEventToMachine = vi.hoisted(() => vi.fn(async () => {}))
const mockLoggerWarn = vi.hoisted(() => vi.fn())

vi.mock("@alook/shared", async (original) => {
  const actual = await original<typeof import("@alook/shared")>()
  return {
    ...actual,
    createLogger: (...args: Parameters<typeof actual.createLogger>) => {
      const logger = actual.createLogger(...args)
      return {
        ...logger,
        warn: (...warnArgs: unknown[]) => {
          mockLoggerWarn(...warnArgs)
        },
      }
    },
  }
})

vi.mock("@/lib/db", () => ({
  getDb: () => fixture.db,
  getPrimaryDb: () => fixture.db,
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: { DB: {}, COMMUNITY_MEDIA: fixture.r2 },
    ctx: {
      waitUntil: (promise: Promise<unknown>) => {
        fixture.pendingWaitUntil.push(promise)
      },
    },
  }),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: {
        env: { DB: {}, COMMUNITY_MEDIA: fixture.r2 },
        userId: fixture.ownerId,
        email: "owner@example.test",
      },
    }),
  },
}))

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async () => ({
      context: {
        env: { DB: {}, COMMUNITY_MEDIA: fixture.r2 },
        actor: {
          kind: "human" as const,
          userId: fixture.ownerId,
          email: "owner@example.test",
        },
      },
    }),
  }),
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutIdentityUpdate: mockFanOutIdentityUpdate,
  fanOutProfileUpdate: mockFanOutProfileUpdate,
  fanOutToServerMembers: mockFanOutToServerMembers,
}))

vi.mock("@/lib/community/bots/bot-push", () => ({
  pushBotEventToMachine: mockPushBotEventToMachine,
  pushAgentModelSwitchToMachine: vi.fn(async () => {}),
  pushAgentProviderSwitchToMachine: vi.fn(async () => {}),
  pushAgentRuntimeConfigUpdateToMachine: vi.fn(async () => {}),
}))

import { GET as GET_BOTS } from "./route"
import { PATCH as PATCH_BOT } from "./[id]/route"
import { GET as GET_BOT_AVATAR, POST as POST_BOT_AVATAR } from "./[id]/avatar/route"
import { GET as GET_USER_PROFILE } from "../users/[userId]/profile/route"
import { buildBotAvatarKey, isOwnedBotAvatarObjectKey } from "@/lib/community/storage"

// Minimal 1x1 transparent PNG bytes.
const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

async function flushWaitUntil() {
  const pending = fixture.pendingWaitUntil.splice(0, fixture.pendingWaitUntil.length)
  await Promise.all(pending)
}

describe("Suite 2: Bot avatar triplet cross-endpoint round-trip (real migrated SQLite + fake R2)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fixture.pendingWaitUntil = []
    fixture.r2 = createFakeR2Bucket()
  })

  it("uploads R2 avatar, switches to preset and null via PATCH with atomic version bump, R2 cleanup, clean 404, and fanout, and rejects /avatar spoofing", async () => {
    const { sqlite, db } = createMigratedDb()
    try {
      fixture.db = db
      sqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, discriminator)
        VALUES ('${fixture.ownerId}', 'Owner', 'owner@example.test', 1, '2026-01-01', '2026-01-01', 0, '6185');
        INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, available_runtimes, status, created_at, updated_at)
        VALUES ('${fixture.machineId}', '${fixture.ownerId}', 'Mac', 'mac.local', 'darwin', 'arm64', '["codex"]', 'online', '2026-01-01', '2026-01-01');
      `)

      const { botId } = await queries.communityBot.createBot(db, {
        ownerId: fixture.ownerId,
        name: "AvatarBot",
        machineId: fixture.machineId,
        runtime: "codex",
      })

      // 1. Upload a managed R2 avatar via POST /api/community/bots/[id]/avatar
      const form = new FormData()
      form.append("file", new File([SAMPLE_PNG], "avatar.png", { type: "image/png" }))
      const uploadRes = await POST_BOT_AVATAR(
        new NextRequest(`http://localhost/api/community/bots/${botId}/avatar`, {
          method: "POST",
          body: form,
        }),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(uploadRes.status).toBe(200)
      const uploadJson = await uploadRes.json()
      expect(uploadJson).toEqual({
        url: `/api/community/bots/${botId}/avatar?v=1`,
        avatarVersion: 1,
      })
      await flushWaitUntil()

      const uploadedRow = sqlite
        .prepare("SELECT image, avatarVersion, avatarObjectKey FROM user WHERE id = ?")
        .get(botId) as { image: string | null; avatarVersion: number; avatarObjectKey: string | null }
      expect(uploadedRow.image).toBe(`/api/community/bots/${botId}/avatar`)
      expect(uploadedRow.avatarVersion).toBe(1)
      expect(uploadedRow.avatarObjectKey).toBeTruthy()
      const uploadedObjectKey = uploadedRow.avatarObjectKey!
      expect(isOwnedBotAvatarObjectKey(uploadedObjectKey, botId)).toBe(true)
      const aliasKey = buildBotAvatarKey(botId)
      expect(fixture.r2!.store.has(uploadedObjectKey)).toBe(true)
      expect(fixture.r2!.store.has(aliasKey)).toBe(true)

      // GET /bots/[id]/avatar?v=1 serves the uploaded bytes
      const serveRes = await GET_BOT_AVATAR(
        new NextRequest(`http://localhost/api/community/bots/${botId}/avatar?v=1`),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(serveRes.status).toBe(200)
      expect(new Uint8Array(await serveRes.arrayBuffer())).toEqual(SAMPLE_PNG)

      // 2. Switch to preset avatar via PATCH /api/community/bots/[id] { image: "avatar:sunset" }
      vi.clearAllMocks()
      const presetRes = await PATCH_BOT(
        new NextRequest(`http://localhost/api/community/bots/${botId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: "avatar:sunset" }),
        }),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(presetRes.status).toBe(200)
      await flushWaitUntil()

      // DB triplet updated atomically: version bumped to 2, avatarObjectKey cleared to null
      const presetRow = sqlite
        .prepare("SELECT image, avatarVersion, avatarObjectKey FROM user WHERE id = ?")
        .get(botId) as { image: string | null; avatarVersion: number; avatarObjectKey: string | null }
      expect(presetRow).toEqual({
        image: "avatar:sunset",
        avatarVersion: 2,
        avatarObjectKey: null,
      })

      // Old R2 object and alias cleaned up via waitUntil
      expect(fixture.r2!.store.has(uploadedObjectKey)).toBe(false)
      expect(fixture.r2!.store.has(aliasKey)).toBe(false)

      // Identity update WS fanout emitted with preset avatar and bumped version
      expect(mockFanOutIdentityUpdate).toHaveBeenCalledWith(botId, "avatar:sunset", 2, fixture.ownerId)

      // GET /bots/[id]/avatar now returns 404 cleanly with ZERO invalid_pair warning
      const afterPresetAvatarRes = await GET_BOT_AVATAR(
        new NextRequest(`http://localhost/api/community/bots/${botId}/avatar?v=2`),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(afterPresetAvatarRes.status).toBe(404)
      expect(mockLoggerWarn).not.toHaveBeenCalledWith(
        "community_bot_avatar_state_inconsistent",
        expect.anything(),
      )

      // Cross-endpoint reads: GET /users/[botId]/profile & GET /bots agree
      const presetProfileRes = await GET_USER_PROFILE(
        new NextRequest(`http://localhost/api/community/users/${botId}/profile`),
        { params: Promise.resolve({ userId: botId }) } as any,
      )
      expect(presetProfileRes.status).toBe(200)
      expect(await presetProfileRes.json()).toMatchObject({
        id: botId,
        image: "avatar:sunset",
        avatarVersion: 2,
      })

      const presetBotsRes = await GET_BOTS(new NextRequest("http://localhost/api/community/bots"))
      expect(presetBotsRes.status).toBe(200)
      expect((await presetBotsRes.json()).bots[0]).toMatchObject({
        id: botId,
        image: "avatar:sunset",
        avatarVersion: 2,
      })

      // 3. Reject internal /api/community/bots/{id}/avatar spoofing via PATCH
      vi.clearAllMocks()
      const spoofRes = await PATCH_BOT(
        new NextRequest(`http://localhost/api/community/bots/${botId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: `/api/community/bots/${botId}/avatar` }),
        }),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(spoofRes.status).toBe(400)
      expect(mockFanOutIdentityUpdate).not.toHaveBeenCalled()

      // 4. Clear avatar to null via PATCH /api/community/bots/[id] { image: null }
      vi.clearAllMocks()
      const clearRes = await PATCH_BOT(
        new NextRequest(`http://localhost/api/community/bots/${botId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: null }),
        }),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(clearRes.status).toBe(200)
      await flushWaitUntil()

      const clearedRow = sqlite
        .prepare("SELECT image, avatarVersion, avatarObjectKey FROM user WHERE id = ?")
        .get(botId) as { image: string | null; avatarVersion: number; avatarObjectKey: string | null }
      expect(clearedRow).toEqual({
        image: null,
        avatarVersion: 3,
        avatarObjectKey: null,
      })
      expect(mockFanOutIdentityUpdate).toHaveBeenCalledWith(botId, null, 3, fixture.ownerId)

      const clearedProfileRes = await GET_USER_PROFILE(
        new NextRequest(`http://localhost/api/community/users/${botId}/profile`),
        { params: Promise.resolve({ userId: botId }) } as any,
      )
      expect(clearedProfileRes.status).toBe(200)
      expect(await clearedProfileRes.json()).toMatchObject({
        id: botId,
        image: null,
        avatarVersion: 3,
      })

      const clearedBotsRes = await GET_BOTS(new NextRequest("http://localhost/api/community/bots"))
      expect(clearedBotsRes.status).toBe(200)
      expect((await clearedBotsRes.json()).bots[0]).toMatchObject({
        id: botId,
        image: null,
        avatarVersion: 3,
      })

      // 5. Re-upload a managed R2 avatar and clear directly to null via PATCH { image: null }
      const form2 = new FormData()
      form2.append("file", new File([SAMPLE_PNG], "avatar2.png", { type: "image/png" }))
      const upload2Res = await POST_BOT_AVATAR(
        new NextRequest(`http://localhost/api/community/bots/${botId}/avatar`, {
          method: "POST",
          body: form2,
        }),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(upload2Res.status).toBe(200)
      await flushWaitUntil()
      const uploaded2Row = sqlite
        .prepare("SELECT avatarVersion, avatarObjectKey FROM user WHERE id = ?")
        .get(botId) as { avatarVersion: number; avatarObjectKey: string | null }
      expect(uploaded2Row.avatarVersion).toBe(4)
      expect(uploaded2Row.avatarObjectKey).toBeTruthy()
      const uploaded2Key = uploaded2Row.avatarObjectKey!
      expect(fixture.r2!.store.has(uploaded2Key)).toBe(true)

      vi.clearAllMocks()
      const directClearRes = await PATCH_BOT(
        new NextRequest(`http://localhost/api/community/bots/${botId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: null }),
        }),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(directClearRes.status).toBe(200)
      await flushWaitUntil()

      expect(fixture.r2!.store.has(uploaded2Key)).toBe(false)
      expect(fixture.r2!.store.has(aliasKey)).toBe(false)
      expect(mockFanOutIdentityUpdate).toHaveBeenCalledWith(botId, null, 5, fixture.ownerId)
      const afterDirectClearAvatarRes = await GET_BOT_AVATAR(
        new NextRequest(`http://localhost/api/community/bots/${botId}/avatar?v=5`),
        { params: Promise.resolve({ id: botId }) } as any,
      )
      expect(afterDirectClearAvatarRes.status).toBe(404)
      expect(mockLoggerWarn).not.toHaveBeenCalledWith(
        "community_bot_avatar_state_inconsistent",
        expect.anything(),
      )

      expect(sqlite.pragma("foreign_key_check")).toEqual([])
    } finally {
      fixture.db = undefined
      sqlite.close()
    }
  })
})
