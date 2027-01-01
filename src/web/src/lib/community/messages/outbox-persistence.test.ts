import "fake-indexeddb/auto"
import { QueryClient } from "@tanstack/react-query"
import { get, keys, set } from "idb-keyval"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { presentMessageAttachment } from "@/lib/community/media/attachment-presentation"
import { acceptMessageIntent, prepareMessageIntent } from "@/lib/community/messages/message-send-intent"
import { materializeIntent } from "@/lib/community/messages/message-stream"
import { resolveCanonicalMessageSignSpec } from "@/lib/community/messages/owner-message-sign-context"
import { isMessageOutboxCacheKey } from "@/lib/persisted-account-store"
import * as storage from "@/lib/query-cache-store"
import {
  clearAllPersistedCaches,
  clearPersistedCache,
  createIdbPersister,
  getPersistedCacheSizeBytes,
} from "@/lib/query-persister"
import { messageScopeKey } from "@/stores/community/message-stream-store"
import {
  deletePersistedOutboxIntent,
  hydratePersistedMessageOutbox,
  savePersistedOutboxIntent,
} from "./outbox-persistence"

let accountId: string
let channelId: string
let serverId: string
let createdBlobUrls: string[]
let revokedBlobUrls: string[]
const registries: CommunityDbRegistry[] = []

async function qualifyAccount(id: string) {
  const persister = createIdbPersister(id)
  expect(await persister.isCurrent()).toBe(true)
  await persister.rememberAccountIdentity({ id, email: `${id}@example.test` }, () => {})
  return persister
}

async function makeRegistry(id: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const registry = createCommunityDbRegistry(client, id)
  await registry.preload()
  registries.push(registry)
  return registry
}

beforeEach(async () => {
  accountId = `outbox-${crypto.randomUUID()}`
  channelId = `ch-${crypto.randomUUID()}`
  serverId = `srv-${crypto.randomUUID()}`
  createdBlobUrls = []
  revokedBlobUrls = []
  let seq = 0
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn(() => {
      const url = `blob:outbox-${++seq}`
      createdBlobUrls.push(url)
      return url
    }),
    revokeObjectURL: vi.fn((url: string) => {
      revokedBlobUrls.push(url)
    }),
  })
  await clearAllPersistedCaches()
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  while (registries.length > 0) {
    const reg = registries.pop()!
    await reg.cleanup()
    reg.queryClient.clear()
  }
})

describe("durable IDB outbox persistence and reopen hydration", () => {
  it(
    "persists text + 2 images, hydrates as failed on reopen, reuses nonce & partial upload ID on retry, and cleans up",
    async () => {
    const persister = await qualifyAccount(accountId)
    const reg1 = await makeRegistry(accountId)
    const scope = { kind: "channel" as const, id: channelId, serverId }
    const img1 = new File([new Uint8Array([1, 2, 3, 4])], "photo-1.jpg", { type: "image/jpeg" })
    const img2 = new File([new Uint8Array([5, 6, 7, 8, 9])], "photo-2.png", { type: "image/png" })
    const thumb1 = new Blob([new Uint8Array([255, 216, 1])], { type: "image/jpeg" })

    const nonce = acceptMessageIntent(reg1.runtime, scope, {
      content: "two images",
      author: { id: accountId, name: "Bryan", avatar: "B" },
      attachments: [
        { file: img1, thumbnailBlob: thumb1, width: 1200, height: 800 },
        { file: img2, width: 2000, height: 1500 },
      ],
    })!
    expect(nonce).toBeTruthy()

    // First upload succeeds, second fails -> partial uploadAttachmentId persisted
    const firstAttemptUpload = vi.fn()
      .mockResolvedValueOnce({
        id: "att_1",
        filename: "photo-1.jpg",
        contentType: "image/jpeg",
        size: 4,
        hasThumbnail: true,
      })
      .mockRejectedValueOnce(new Error("network drop"))
    const firstPrep = await prepareMessageIntent({
      runtime: reg1.runtime,
      scope,
      nonce,
      assertOwner: () => {},
      uploadFileAsync: firstAttemptUpload,
      target: { channelId },
    })
    expect(firstPrep.ok).toBe(false)
    expect(firstAttemptUpload).toHaveBeenCalledTimes(2)

    await vi.waitFor(async () => {
      const storedKeys = (await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))
      expect(storedKeys).toHaveLength(2)
    })
    expect(await getPersistedCacheSizeBytes()).toBeGreaterThan(img1.size + img2.size)

    // Simulate WebView reload / app reopen with a brand-new registry & empty in-memory messageStream
    persister.stopPersisting()
    await reg1.cleanup()
    const reg2 = await makeRegistry(accountId)
    expect(await hydratePersistedMessageOutbox(reg2)).toBe(1)

    const hydratedEntry = reg2.runtime.messageStream.get().entries.get(messageScopeKey(scope))
    const hydratedIntent = hydratedEntry?.state.outboxByNonce.get(nonce)
    expect(hydratedIntent).toBeDefined()
    expect(hydratedIntent?.status).toBe("failed")
    expect(materializeIntent(hydratedIntent!).failed).toBe(true)
    expect(hydratedIntent?.message.content).toBe("two images")
    expect(hydratedIntent?.localUploads).toHaveLength(2)
    expect(hydratedIntent?.localUploads[0]?.uploadedAttachmentId).toBe("att_1")
    expect(hydratedIntent?.localUploads[1]?.uploadedAttachmentId).toBeUndefined()
    expect(new Uint8Array(await hydratedIntent!.localUploads[1]!.file.arrayBuffer())).toEqual(
      new Uint8Array([5, 6, 7, 8, 9]),
    )

    // Retry reuses the same nonce and skips already-uploaded image 1
    reg2.runtime.messageStream.actions.dispatch(scope, { type: "retry", nonce })
    const retryUpload = vi.fn().mockResolvedValueOnce({
      id: "att_2",
      filename: "photo-2.png",
      contentType: "image/png",
      size: 5,
    })
    const retryPrep = await prepareMessageIntent({
      runtime: reg2.runtime,
      scope,
      nonce,
      assertOwner: () => {},
      uploadFileAsync: retryUpload,
      target: { channelId },
    })
    expect(retryPrep.ok).toBe(true)
    expect(retryUpload).toHaveBeenCalledTimes(1)
    expect(retryUpload.mock.calls[0]?.[0]?.file.name).toBe("photo-2.png")
    if (retryPrep.ok) {
      expect(retryPrep.attachments?.map((a) => a.id)).toEqual(["att_1", "att_2"])
    }

    // postAck removes from IDB and revokes created preview blob URLs
    const hydratedBlobUrls = hydratedIntent!.localUploads
      .map((u) => u.previewObjectUrl)
      .filter((u): u is string => Boolean(u?.startsWith("blob:")))
    reg2.runtime.messageStream.actions.dispatch(scope, {
      type: "postAck",
      nonce,
      message: {
        id: "msg_server_1",
        seq: 42,
        channelId,
        type: "chat",
        authorId: accountId,
        content: "two images",
        createdAt: new Date().toISOString(),
        replyToId: null,
        attachments: [],
        clientNonce: nonce,
      },
    })
    await vi.waitFor(async () => {
      const remaining = (await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))
      expect(remaining).toHaveLength(0)
    })
    for (const url of hydratedBlobUrls) {
      expect(revokedBlobUrls).toContain(url)
    }
  })

  it(
    "skips hydrating and deletes stale IDB entry when canonical message with matching nonce already exists",
    async () => {
    await qualifyAccount(accountId)
    const reg1 = await makeRegistry(accountId)
    const scope = { kind: "channel" as const, id: channelId, serverId }
    const nonce = acceptMessageIntent(reg1.runtime, scope, {
      content: "already delivered",
      author: { id: accountId, name: "Bryan", avatar: "B" },
    })!
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(1)
    })

    const reg2 = await makeRegistry(accountId)
    reg2.collections.messages.utils.writeInsert({
      id: "msg_99",
      seq: 99,
      channelId,
      type: "chat",
      authorId: accountId,
      content: "already delivered",
      createdAt: new Date().toISOString(),
      replyToId: null,
      attachments: [],
      clientNonce: nonce,
    })

    expect(await hydratePersistedMessageOutbox(reg2)).toBe(0)
    expect(reg2.runtime.messageStream.get().entries.size).toBe(0)
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(0)
    })
  })

  it("isolates accounts, evicts retired channels, and degrades gracefully on QuotaExceededError", async () => {
    const persisterA = await qualifyAccount(accountId)
    const regA = await makeRegistry(accountId)
    const ch2 = `ch2-${crypto.randomUUID()}`
    const scope1 = { kind: "channel" as const, id: channelId, serverId }
    const scope2 = { kind: "channel" as const, id: ch2, serverId }

    acceptMessageIntent(regA.runtime, scope1, {
      content: "channel 1 draft",
      author: { id: accountId, name: "A", avatar: "A" },
    })
    acceptMessageIntent(regA.runtime, scope2, {
      content: "channel 2 draft",
      author: { id: accountId, name: "A", avatar: "A" },
    })
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(2)
    })

    // Channel retirement wipes only ch1 outbox rows
    await persisterA.retireChannels([channelId], true)
    const remainingA = (await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))
    expect(remainingA).toHaveLength(1)
    expect(String(remainingA[0])).toContain(encodeURIComponent(ch2))

    // Account B cannot see Account A's rows; clearing A keeps B intact
    const accountB = `other-${crypto.randomUUID()}`
    await qualifyAccount(accountB)
    const regB = await makeRegistry(accountB)
    expect(await hydratePersistedMessageOutbox(regB)).toBe(0)
    acceptMessageIntent(regB.runtime, scope2, {
      content: "account B draft",
      author: { id: accountB, name: "B", avatar: "B" },
    })
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountB))).toHaveLength(1)
    })
    await clearPersistedCache(accountId)
    expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(0)
    expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountB))).toHaveLength(1)

    // QuotaExceededError degrades gracefully without throwing
    vi.spyOn(storage, "cacheTransaction").mockRejectedValueOnce(
      new DOMException("Quota exceeded", "QuotaExceededError"),
    )
    expect(() => acceptMessageIntent(regB.runtime, scope2, {
      content: "quota test",
      author: { id: accountB, name: "B", avatar: "B" },
    })).not.toThrow()
  })

  it(
    "uploads sequentially on coarse-pointer mobile and marks uploadFailed even when assertOwner throws transiently",
    async () => {
    vi.stubGlobal("window", { matchMedia: vi.fn(() => ({ matches: true })) })
    const reg = await makeRegistry(accountId)
    const scope = { kind: "channel" as const, id: channelId, serverId }
    const f1 = new File(["111"], "1.jpg", { type: "image/jpeg" })
    const f2 = new File(["222"], "2.png", { type: "image/png" })
    const nonce = acceptMessageIntent(reg.runtime, scope, {
      content: "mobile two images",
      author: { id: accountId, name: "M", avatar: "M" },
      attachments: [{ file: f1 }, { file: f2 }],
    })!

    let inFlight = 0
    let maxConcurrent = 0
    let callIdx = 0
    let scopeBumped = false
    const uploadSpy = vi.fn(async () => {
      inFlight += 1
      maxConcurrent = Math.max(maxConcurrent, inFlight)
      await Promise.resolve()
      inFlight -= 1
      callIdx += 1
      if (callIdx === 1) {
        return { id: "att_seq_1", filename: "1.jpg", contentType: "image/jpeg", size: 3 }
      }
      scopeBumped = true
      throw new Error("second failed")
    })

    const res = await prepareMessageIntent({
      runtime: reg.runtime,
      scope,
      nonce,
      assertOwner: () => {
        if (scopeBumped) throw new DOMException("Transient scope bump", "AbortError")
      },
      uploadFileAsync: uploadSpy,
      target: { channelId },
    })
    expect(res.ok).toBe(false)
    expect(maxConcurrent).toBe(1)
    const intent = reg.runtime.messageStream.get().entries.get(messageScopeKey(scope))?.state.outboxByNonce.get(nonce)
    expect(intent?.status).toBe("failed")
    expect(intent?.uploadStatus).toBe("failed")
    expect(intent?.localUploads[0]?.uploadedAttachmentId).toBe("att_seq_1")
  })

  it(
    "stores ArrayBuffer bytes (not File/Blob) in IDB and rejects/purges truncated or expired (>7d) records on hydrate",
    async () => {
    await qualifyAccount(accountId)
    const reg1 = await makeRegistry(accountId)
    const scope = { kind: "channel" as const, id: channelId, serverId }
    const img = new File([new Uint8Array([11, 22, 33, 44])], "ios.jpg", { type: "image/jpeg" })
    const thumb = new Blob([new Uint8Array([9, 8])], { type: "image/jpeg" })
    acceptMessageIntent(reg1.runtime, scope, {
      content: "arraybuffer test",
      author: { id: accountId, name: "B", avatar: "B" },
      attachments: [{ file: img, thumbnailBlob: thumb }],
    })

    let metaKey!: IDBValidKey
    let blobKey!: IDBValidKey
    await vi.waitFor(async () => {
      const found = (await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))
      expect(found).toHaveLength(2)
      metaKey = found.find((k) => String(k).startsWith("alook:outbox:v1:"))!
      blobKey = found.find((k) => String(k).startsWith("alook:outbox:v2:"))!
    })
    const rawMeta = await get<Record<string, unknown>>(metaKey, storage.cacheStore)
    const rawBlobs = await get<{ items?: Array<Record<string, unknown>> }>(blobKey, storage.cacheStore)
    expect(rawBlobs?.items?.[0]?.bytes).toBeInstanceOf(ArrayBuffer)
    expect(rawBlobs?.items?.[0]?.expectedSize).toBe(4)
    expect(rawBlobs?.items?.[0]?.thumbnailBytes).toBeInstanceOf(ArrayBuffer)

    // Corrupt byteLength mismatch -> blob ignored & empty-text attachment record purged on hydrate
    const corruptedBlobs = {
      ...rawBlobs,
      items: [{ ...rawBlobs?.items?.[0], bytes: new Uint8Array([11, 22]).buffer }],
    }
    const emptyMsgMeta = {
      ...rawMeta,
      message: { ...(rawMeta?.message as Record<string, unknown>), content: "" },
    }
    await set(metaKey, emptyMsgMeta, storage.cacheStore)
    await set(blobKey, corruptedBlobs, storage.cacheStore)
    const reg2 = await makeRegistry(accountId)
    expect(await hydratePersistedMessageOutbox(reg2)).toBe(0)
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(0)
    })

    // Expired (>7 days) record -> rejected & purged (both v1 meta & v2 blob) on hydrate
    const expired = { ...rawMeta, savedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }
    await set(metaKey, expired, storage.cacheStore)
    await set(blobKey, rawBlobs, storage.cacheStore)
    expect(await hydratePersistedMessageOutbox(reg2)).toBe(0)
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(0)
    })
  })

  it(
    "serializes save vs delete races so a slow save never resurrects a deleted intent, and drops revoked channels",
    async () => {
    await qualifyAccount(accountId)
    const reg1 = await makeRegistry(accountId)
    const scope = { kind: "channel" as const, id: channelId, serverId }
    let releaseRead: ((buf: ArrayBuffer) => void) | undefined
    const slowFile = new File([new Uint8Array([1, 2, 3])], "slow.png", { type: "image/png" })
    vi.spyOn(slowFile, "arrayBuffer").mockImplementation(
      () => new Promise<ArrayBuffer>((resolve) => { releaseRead = resolve }),
    )

    const slowSave = savePersistedOutboxIntent(accountId, scope, {
      nonce: "race_nonce",
      tempId: "temp_race",
      localOrdinal: 1,
      status: "pending",
      uploadStatus: "pending",
      message: { id: "temp_race", type: "chat", authorId: accountId, content: "raced" },
      localUploads: [{ file: slowFile }],
    })
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf("function"))
    const fastDelete = deletePersistedOutboxIntent(accountId, channelId, "race_nonce")
    releaseRead!(new Uint8Array([1, 2, 3]).buffer)
    await slowSave
    await fastDelete
    expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(0)

    // Post-kick channel revocation skips hydration, purges stale record, and blocks late saves
    acceptMessageIntent(reg1.runtime, scope, {
      content: "private msg",
      author: { id: accountId, name: "B", avatar: "B" },
    })
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(1)
    })
    const reg2 = await makeRegistry(accountId)
    reg2.runtime.ws.actions.revokeChannelAccess(serverId, channelId)
    expect(await hydratePersistedMessageOutbox(reg2)).toBe(0)
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(0)
    })

    // clearServer removes all persisted outbox entries belonging to that server
    acceptMessageIntent(reg1.runtime, scope, {
      content: "server cleared msg",
      author: { id: accountId, name: "B", avatar: "B" },
    })
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(1)
    })
    reg1.runtime.messageStream.actions.removeServer(serverId)
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(0)
    })
  })

  it(
    "fails closed after clearAllPersistedCaches and retireAccount, keeps stickers & replyTo.seq, and skips duplicates",
    async () => {
    const persister = await qualifyAccount(accountId)
    const scope = { kind: "channel" as const, id: channelId, serverId }

    // P0-2: After clearAllPersistedCaches() wipes LAST_ACCOUNT_KEY and rotates DEVICE_EPOCH_KEY,
    // stale saves & hydration MUST fail closed and write 0 keys.
    await clearAllPersistedCaches()
    const staleSaved = await savePersistedOutboxIntent(accountId, scope, {
      nonce: "post_wipe_nonce",
      tempId: "temp_wipe",
      localOrdinal: 1,
      status: "pending",
      uploadStatus: "none",
      message: { id: "temp_wipe", type: "chat", authorId: accountId, content: "must not persist" },
      localUploads: [],
    })
    expect(staleSaved).toBe(false)
    expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(0)
    const wipeReg = await makeRegistry(accountId)
    expect(await hydratePersistedMessageOutbox(wipeReg)).toBe(0)

    // Re-qualify, then test P2-3: retireAccount() fires notifyAccountStorageReset(), aborting in-flight save
    const persister2 = await qualifyAccount(accountId)
    let releaseRetireRead!: (buf: ArrayBuffer) => void
    const retireFile = new File([new Uint8Array([1, 2])], "retire.png", { type: "image/png" })
    vi.spyOn(retireFile, "arrayBuffer").mockImplementation(
      () => new Promise<ArrayBuffer>((resolve) => { releaseRetireRead = resolve }),
    )
    const retireSave = savePersistedOutboxIntent(accountId, scope, {
      nonce: "retire_nonce",
      tempId: "temp_retire",
      localOrdinal: 1,
      status: "pending",
      uploadStatus: "pending",
      message: { id: "temp_retire", type: "chat", authorId: accountId, content: "retire race" },
      localUploads: [{ file: retireFile }],
    })
    await vi.waitFor(() => expect(releaseRetireRead).toBeTypeOf("function"))
    await persister2.retireAccount()
    releaseRetireRead(new Uint8Array([1, 2]).buffer)
    expect(await retireSave).toBe(false)

    // Re-qualify for stickers + replyTo.seq + duplicate hydrate count check
    const persister3 = await qualifyAccount(accountId)
    const reg1 = await makeRegistry(accountId)
    const stickerUrl = "/api/community/memes/builtin/alook-cooking"
    const nonce = acceptMessageIntent(reg1.runtime, scope, {
      content: "reply outside window",
      author: { id: accountId, name: "Bryan", avatar: "B" },
      replyTo: { id: "old_parent_msg", seq: 41, authorId: "u_other", authorName: "Other", text: "old" },
      attachments: [{
        file: new File([], "alook-cooking.gif", { type: "image/gif" }),
        previewObjectUrl: stickerUrl,
        builtinMemeSlug: "alook-cooking",
        sourceUrl: stickerUrl,
        displayMode: "sticker",
      }],
    })!
    await vi.waitFor(async () => {
      expect((await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))).toHaveLength(1)
    })

    // Reopen into a fresh registry where old_parent_msg is NOT in communityDb.messages
    persister.stopPersisting()
    persister3.stopPersisting()
    await reg1.cleanup()
    const reg2 = await makeRegistry(accountId)
    reg2.collections.servers.utils.writeUpsert({
      id: serverId,
      name: "Lab",
      discriminator: "1234",
      ownerId: accountId,
      icon: null,
      position: 0,
      description: "",
      official: false,
      isOwner: true,
    })
    reg2.collections.channels.utils.writeUpsert({
      id: channelId,
      serverId,
      categoryId: null,
      name: "general",
      topic: "",
      type: "text",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      position: 0,
      archived: false,
      createdAt: "2027-01-01T00:00:00.000Z",
      lastMessageAt: null,
      messageCount: 0,
      muted: false,
      tags: [],
      pending: false,
      memberPreviewIds: [],
    })
    expect(await hydratePersistedMessageOutbox(reg2)).toBe(1)
    // Second hydration call for already-present nonce returns 0 (no duplicate count)
    expect(await hydratePersistedMessageOutbox(reg2)).toBe(0)

    const hydrated = reg2.runtime.messageStream.get()
      .entries.get(messageScopeKey(scope))?.state.outboxByNonce.get(nonce)
    expect(hydrated?.localUploads[0]?.previewObjectUrl).toBe(stickerUrl)
    expect(hydrated?.message.replyTo?.seq).toBe(41)

    // Trusted Devices canonical ownerSign resolves cleanly even when old_parent_msg is outside messages window
    const signSpec = resolveCanonicalMessageSignSpec(reg2, channelId, accountId, {
      replyToId: hydrated?.message.replyTo?.id,
      replyToSeq: hydrated?.message.replyTo?.seq,
    })
    expect(signSpec).toEqual({
      kind: "message",
      conversationRef: "/Lab#1234/general",
      replyToRef: "#41",
    })
  })

  it(
    "preserves in-flight save #1 on save #2 read error, skips File reads on upload settlement, and deletes blobs",
    async () => {
    await qualifyAccount(accountId)
    const scope = { kind: "channel" as const, id: channelId, serverId }

    // (a) Failing save #2 (arrayBuffer rejects) must NOT cancel an in-flight save #1
    let releaseSave1: ((buf: ArrayBuffer) => void) | undefined
    const file1 = new File([new Uint8Array([7, 8, 9])], "first.jpg", { type: "image/jpeg" })
    vi.spyOn(file1, "arrayBuffer").mockImplementation(
      () => new Promise<ArrayBuffer>((resolve) => { releaseSave1 = resolve }),
    )
    const brokenFile2 = new File([new Uint8Array([1, 2, 3])], "broken.jpg", { type: "image/jpeg" })
    vi.spyOn(brokenFile2, "arrayBuffer").mockRejectedValueOnce(new DOMException("Revoked handle", "NotReadableError"))

    const baseIntent = {
      nonce: "non_cancel_nonce",
      tempId: "temp_nc",
      localOrdinal: 1,
      status: "pending" as const,
      uploadStatus: "pending" as const,
      message: { id: "temp_nc", type: "chat" as const, authorId: accountId, content: "keep me" },
    }
    const save1 = savePersistedOutboxIntent(accountId, scope, { ...baseIntent, localUploads: [{ file: file1 }] })
    const save2 = savePersistedOutboxIntent(accountId, scope, { ...baseIntent, localUploads: [{ file: brokenFile2 }] })
    await vi.waitFor(() => expect(releaseSave1).toBeTypeOf("function"))
    releaseSave1!(new Uint8Array([7, 8, 9]).buffer)
    expect(await save1).toBe(true)
    expect(await save2).toBe(false)
    const savedKeys = (await keys(storage.cacheStore)).filter((k) => isMessageOutboxCacheKey(k, accountId))
    expect(savedKeys).toHaveLength(2)

    // (b) uploadFileSettled dispatched while accept's file.arrayBuffer() is STILL pending
    // queues behind accept, persists uploadedAttachmentId in v1 meta, and reads File bytes only ONCE
    const reg = await makeRegistry(accountId)
    let releasePhotoRead!: (buf: ArrayBuffer) => void
    const photo = new File([new Uint8Array([1, 2, 3, 4])], "photo.png", { type: "image/png" })
    const readSpy = vi.spyOn(photo, "arrayBuffer").mockImplementation(
      () => new Promise<ArrayBuffer>((resolve) => { releasePhotoRead = resolve }),
    )
    const nonce = acceptMessageIntent(reg.runtime, scope, {
      content: "in-place patch",
      author: { id: accountId, name: "Bryan", avatar: "B" },
      attachments: [{ file: photo }],
    })!
    await vi.waitFor(() => expect(readSpy).toHaveBeenCalledTimes(1))

    // Dispatch uploadFileSettled while accept's arrayBuffer() has NOT resolved yet
    reg.runtime.messageStream.actions.dispatch(scope, {
      type: "uploadFileSettled",
      nonce,
      index: 0,
      attachmentId: "att_inplace_1",
      hasThumbnail: true,
    })
    releasePhotoRead(new Uint8Array([1, 2, 3, 4]).buffer)

    await vi.waitFor(async () => {
      const metaKey = (await keys(storage.cacheStore)).find((x) =>
        String(x).startsWith("alook:outbox:v1:") && String(x).endsWith(`:${nonce}`))
      expect(metaKey).toBeDefined()
      const rec = await get<{ uploads?: Array<{ uploadedAttachmentId?: string }> }>(metaKey!, storage.cacheStore)
      expect(rec?.uploads?.[0]?.uploadedAttachmentId).toBe("att_inplace_1")
    })
    expect(readSpy).toHaveBeenCalledTimes(1)

    // uploadSettled immediately deletes the v2 binary blob key while preserving settled v1 metadata
    reg.runtime.messageStream.actions.dispatch(scope, {
      type: "uploadSettled",
      nonce,
      attachments: [presentMessageAttachment({
        id: "att_inplace_1",
        name: "photo.png",
        url: `/api/community/channels/${channelId}/attachments/att_inplace_1`,
        contentType: "image/png",
        sizeBytes: 4,
      })],
    })
    reg.runtime.messageStream.actions.dispatch(scope, { type: "postFail", nonce })
    reg.runtime.messageStream.actions.dispatch(scope, { type: "retry", nonce })

    await vi.waitFor(async () => {
      const all = (await keys(storage.cacheStore)).filter((x) => String(x).endsWith(`:${nonce}`))
      expect(all).toHaveLength(1)
      expect(String(all[0])).toContain("alook:outbox:v1:")
      const rec = await get<{ uploadStatus?: string; uploads?: Array<{ uploadedAttachmentId?: string }> }>(
        all[0]!,
        storage.cacheStore,
      )
      expect(rec?.uploadStatus).toBe("settled")
      expect(rec?.uploads?.[0]?.uploadedAttachmentId).toBe("att_inplace_1")
    })
    expect(readSpy).toHaveBeenCalledTimes(1)
  })

  it(
    "enforces 10 MiB per-file & 24 MiB total blob budgets, hydrates video/settled records, and emits 0-PII telemetry",
    async () => {
    const collector = await import("@alook/shared/client-errors/collector")
    const crumbSpy = vi.spyOn(collector, "recordClientErrorBreadcrumb")
    const analyticsMod = await import("@/lib/analytics-foundation")
    const trackSpy = vi.spyOn(analyticsMod, "trackAnalyticsEvent").mockImplementation(() => {})

    await qualifyAccount(accountId)
    const scope = { kind: "channel" as const, id: channelId, serverId }
    const videoFile = new File([new Uint8Array([1, 2, 3, 4])], "clip.mp4", { type: "video/mp4" })
    const posterBlob = new Blob([new Uint8Array([9, 8, 7])], { type: "image/jpeg" })

    // 1. Oversized (>10 MiB) file skips binary IDB read & persistence while preserving message text + sibling photo
    const hugeVideo = new File([new Uint8Array(11 * 1024 * 1024)], "huge-secret-name.mp4", { type: "video/mp4" })
    const hugeReadSpy = vi.spyOn(hugeVideo, "arrayBuffer")
    const smallPhoto = new File([new Uint8Array([1, 2, 3])], "small.jpg", { type: "image/jpeg" })
    expect(await savePersistedOutboxIntent(accountId, scope, {
      nonce: "oversized_n",
      tempId: "temp_over",
      localOrdinal: 1,
      status: "pending",
      uploadStatus: "pending",
      message: { id: "temp_over", type: "chat", authorId: accountId, content: "kept text with huge video" },
      localUploads: [{ file: hugeVideo }, { file: smallPhoto }],
    })).toBe(true)
    expect(hugeReadSpy).not.toHaveBeenCalled()

    const regOver = await makeRegistry(accountId)
    expect(await hydratePersistedMessageOutbox(regOver)).toBe(1)
    const oversizedIntent = regOver.runtime.messageStream.get()
      .entries.get(messageScopeKey(scope))?.state.outboxByNonce.get("oversized_n")
    expect(oversizedIntent?.message.content).toBe("kept text with huge video")
    expect(oversizedIntent?.localUploads.map((u) => u.file.name)).toEqual(["small.jpg"])
    await deletePersistedOutboxIntent(accountId, channelId, "oversized_n")

    // 2. Bounded 24 MiB total blob budget prunes oldest v2 blob bundle via pruneIdbPrefixCache
    const nineMbA = new File([new Uint8Array(9 * 1024 * 1024)], "a.jpg", { type: "image/jpeg" })
    const nineMbB = new File([new Uint8Array(9 * 1024 * 1024)], "b.jpg", { type: "image/jpeg" })
    const nineMbC = new File([new Uint8Array(9 * 1024 * 1024)], "c.jpg", { type: "image/jpeg" })
    await savePersistedOutboxIntent(accountId, scope, {
      nonce: "budget_1", tempId: "t_b1", localOrdinal: 2, status: "pending", uploadStatus: "pending",
      message: { id: "t_b1", type: "chat", authorId: accountId, content: "m1" },
      localUploads: [{ file: nineMbA }],
    })
    await savePersistedOutboxIntent(accountId, scope, {
      nonce: "budget_2", tempId: "t_b2", localOrdinal: 3, status: "pending", uploadStatus: "pending",
      message: { id: "t_b2", type: "chat", authorId: accountId, content: "m2" },
      localUploads: [{ file: nineMbB }],
    })
    await savePersistedOutboxIntent(accountId, scope, {
      nonce: "budget_3", tempId: "t_b3", localOrdinal: 4, status: "pending", uploadStatus: "pending",
      message: { id: "t_b3", type: "chat", authorId: accountId, content: "m3" },
      localUploads: [{ file: nineMbC }],
    })
    const remainingBlobKeys = (await keys(storage.cacheStore)).filter(
      (k) => String(k).startsWith(`alook:outbox:v2:${encodeURIComponent(accountId)}:`),
    )
    expect(remainingBlobKeys.some((k) => String(k).endsWith(":budget_3"))).toBe(true)
    expect(remainingBlobKeys.some((k) => String(k).endsWith(":budget_1"))).toBe(false)
    expect(remainingBlobKeys.length).toBeLessThanOrEqual(2)

    // 3. Video with poster + settled-only record + malformed key cleanup + 0-PII telemetry on hydrate & quota error
    const badKey = `alook:outbox:v1:${encodeURIComponent(accountId)}::bad_n`
    await set(badKey, { savedAt: Date.now() }, storage.cacheStore)
    expect(await savePersistedOutboxIntent(accountId, scope, {
      nonce: "video_fallback_n",
      tempId: "temp_vid",
      localOrdinal: 5,
      status: "pending",
      uploadStatus: "pending",
      mentionType: "everyone",
      analyticsOperation: "decision_card.respond",
      message: { id: "temp_vid", type: "chat", authorId: accountId, content: "watch" },
      localUploads: [{ file: videoFile, thumbnailBlob: posterBlob }],
    })).toBe(true)

    const revokedFile = new File([new Uint8Array([5, 6])], "gone.png", { type: "image/png" })
    const revokedReadSpy = vi.spyOn(revokedFile, "arrayBuffer")
    const settledAttachment = presentMessageAttachment({
      id: "att_settled_only",
      name: "gone.png",
      url: `/api/community/channels/${channelId}/attachments/att_settled_only`,
      contentType: "image/png",
      sizeBytes: 2,
    })
    expect(await savePersistedOutboxIntent(accountId, scope, {
      nonce: "settled_only_n",
      tempId: "temp_settled",
      localOrdinal: 6,
      status: "pending",
      uploadStatus: "settled",
      message: {
        id: "temp_settled",
        type: "chat",
        authorId: accountId,
        content: "settled",
        attachments: [settledAttachment],
      },
      localUploads: [{ file: revokedFile, uploadedAttachmentId: "att_settled_only" }],
    })).toBe(true)
    expect(revokedReadSpy).not.toHaveBeenCalled()

    const reg = await makeRegistry(accountId)
    expect(await hydratePersistedMessageOutbox(reg)).toBeGreaterThanOrEqual(2)
    const entry = reg.runtime.messageStream.get().entries.get(messageScopeKey(scope))
    const vidIntent = entry?.state.outboxByNonce.get("video_fallback_n")
    expect(vidIntent?.localUploads[0]?.previewObjectUrl).toMatch(/^blob:/)
    expect(vidIntent?.localUploads[0]?.thumbnailObjectUrl).toMatch(/^blob:/)
    expect(vidIntent?.mentionType).toBe("everyone")
    expect(vidIntent?.analyticsOperation).toBe("decision_card.respond")
    const settledIntent = entry?.state.outboxByNonce.get("settled_only_n")
    expect(settledIntent?.uploadStatus).toBe("settled")
    expect(settledIntent?.message.attachments).toEqual([settledAttachment])
    await vi.waitFor(async () => {
      expect(await get(badKey, storage.cacheStore)).toBeUndefined()
    })

    // P1-4: Verify 0-PII breadcrumbs & WAE telemetry on hydrate ok + QuotaExceededError
    expect(crumbSpy).toHaveBeenCalledWith("idb:outbox:hydrate:ok")
    vi.spyOn(storage, "cacheTransaction").mockRejectedValueOnce(
      new DOMException("Quota exceeded", "QuotaExceededError"),
    )
    expect(await savePersistedOutboxIntent(accountId, scope, {
      nonce: "quota_n", tempId: "t_q", localOrdinal: 7, status: "pending", uploadStatus: "none",
      message: { id: "t_q", type: "chat", authorId: accountId, content: "private body" },
      localUploads: [],
    })).toBe(false)
    expect(crumbSpy).toHaveBeenCalledWith("idb:outbox:save:error:quota_exceeded")
    await vi.waitFor(() => {
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "operation",
        name: "outbox.persist",
        surface: "outbox",
        target: "save",
        outcome: "error",
        errorCode: "quota_exceeded",
      })
    })
    for (const [ev] of trackSpy.mock.calls) {
      expect(JSON.stringify(ev)).not.toContain("huge-secret-name.mp4")
      expect(JSON.stringify(ev)).not.toContain("private body")
      expect(JSON.stringify(ev)).not.toContain(channelId)
    }
  })

  it(
    "preserves uploadedSizeBytes and blob preview when reloading after uploadFileSettled before uploadSettled",
    async () => {
      await qualifyAccount(accountId)
      const reg1 = await makeRegistry(accountId)
      const scope = { kind: "channel" as const, id: channelId, serverId }
      const bigVideo = new File([new Uint8Array(11 * 1024 * 1024)], "big.mov", { type: "" })
      const smallPhoto = new File([new Uint8Array([1, 2, 3, 4])], "snap.jpg", { type: "image/jpeg" })
      const nonce = acceptMessageIntent(reg1.runtime, scope, {
        content: "all file settled before batch settle",
        author: { id: accountId, name: "Bryan", avatar: "B" },
        attachments: [{ file: bigVideo }, { file: smallPhoto }],
      })!

      // Both files settle individually before uploadSettled runs, then app reloads
      reg1.runtime.messageStream.actions.dispatch(scope, {
        type: "uploadFileSettled",
        nonce,
        index: 0,
        attachmentId: "att_big_1",
      })
      reg1.runtime.messageStream.actions.dispatch(scope, {
        type: "uploadFileSettled",
        nonce,
        index: 1,
        attachmentId: "att_small_2",
      })
      await vi.waitFor(async () => {
        const metaKey = (await keys(storage.cacheStore)).find((k) =>
          String(k).startsWith("alook:outbox:v1:") && String(k).endsWith(`:${nonce}`))
        const rec = metaKey
          ? await get<{ uploads?: Array<{ uploadedAttachmentId?: string }> }>(metaKey, storage.cacheStore)
          : undefined
        expect(rec?.uploads?.[1]?.uploadedAttachmentId).toBe("att_small_2")
      })

      await reg1.cleanup()
      const reg2 = await makeRegistry(accountId)
      expect(await hydratePersistedMessageOutbox(reg2)).toBe(1)
      const hydrated = reg2.runtime.messageStream.get()
        .entries.get(messageScopeKey(scope))?.state.outboxByNonce.get(nonce)
      expect(hydrated?.localUploads[0]?.uploadedSizeBytes).toBe(11 * 1024 * 1024)
      expect(hydrated?.localUploads[1]?.uploadedSizeBytes).toBe(4)
      expect(hydrated?.localUploads[1]?.previewObjectUrl).toMatch(/^blob:/)

      // Retry reuses both uploadedAttachmentIds with exact non-zero sizes and zero upload calls
      reg2.runtime.messageStream.actions.dispatch(scope, { type: "retry", nonce })
      const uploadSpy = vi.fn()
      const prep = await prepareMessageIntent({
        runtime: reg2.runtime,
        scope,
        nonce,
        assertOwner: () => {},
        uploadFileAsync: uploadSpy,
        target: { channelId },
      })
      expect(prep.ok).toBe(true)
      expect(uploadSpy).not.toHaveBeenCalled()
      if (prep.ok) {
        expect(prep.attachments?.map((a) => ({ id: a.id, size: a.size }))).toEqual([
          { id: "att_big_1", size: 11 * 1024 * 1024 },
          { id: "att_small_2", size: 4 },
        ])
      }
    },
  )
})
