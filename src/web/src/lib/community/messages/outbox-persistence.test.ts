import "fake-indexeddb/auto"
import { QueryClient } from "@tanstack/react-query"
import { keys } from "idb-keyval"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { acceptMessageIntent, prepareMessageIntent } from "@/lib/community/messages/message-send-intent"
import { materializeIntent } from "@/lib/community/messages/message-stream"
import { isMessageOutboxCacheKey } from "@/lib/persisted-account-store"
import * as storage from "@/lib/query-cache-store"
import {
  clearAllPersistedCaches,
  clearPersistedCache,
  createIdbPersister,
  getPersistedCacheSizeBytes,
} from "@/lib/query-persister"
import { messageScopeKey } from "@/stores/community/message-stream-store"
import { hydratePersistedMessageOutbox } from "./outbox-persistence"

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
      expect(storedKeys).toHaveLength(1)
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
})
