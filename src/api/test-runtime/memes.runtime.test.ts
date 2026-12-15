/// <reference types="@cloudflare/vitest-plugin/types" />

import { env, exports } from "cloudflare:workers"
import { afterEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { queries, schema } from "@alook/shared/db"
import { executeAccountDeletion, type ApiAccountDeletionEnv } from "../src/services/account-deletion"
import { API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "../src/services/attachment-media"
import { getPrimaryDb } from "../src/services/db"

const runtimeEnv = env as unknown as ApiAccountDeletionEnv & {
  DB: D1Database
  COMMUNITY_MEDIA: R2Bucket
  BUG_REPORTS: R2Bucket
  BETTER_AUTH_SECRET: string
}
const worker = (exports as unknown as {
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

async function signSessionCookie(token: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token))
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${b64}`)}`
}

async function createAuthedHuman(name: string) {
  const primaryDb = getPrimaryDb(runtimeEnv.DB)
  const user = await queries.user.createUser(primaryDb, {
    name,
    email: `${crypto.randomUUID()}@memes-runtime.test`,
  })
  const token = `rt_meme_${crypto.randomUUID()}`
  const nowIso = new Date().toISOString()
  await primaryDb.insert(schema.session).values({
    id: `rt_sess_${crypto.randomUUID()}`,
    userId: user.id,
    token,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: nowIso,
    updatedAt: nowIso,
  })
  const cookie = await signSessionCookie(token, runtimeEnv.BETTER_AUTH_SECRET)
  return {
    user,
    cookie,
    headers: (extra: Record<string, string> = {}) => ({
      Cookie: cookie,
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      ...extra,
    }),
  }
}

function makeAnimatedWebp(width: number, height: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(34)
  bytes.set([0x52, 0x49, 0x46, 0x46], 0)
  bytes[4] = 26
  bytes.set([0x57, 0x45, 0x42, 0x50], 8)
  bytes.set([0x56, 0x50, 0x38, 0x58], 12)
  bytes[16] = 10
  bytes[20] = 0x02 // animated WebP flag
  const w = width - 1
  const h = height - 1
  bytes[24] = w & 0xff
  bytes[25] = (w >>> 8) & 0xff
  bytes[26] = (w >>> 16) & 0xff
  bytes[27] = h & 0xff
  bytes[28] = (h >>> 8) & 0xff
  bytes[29] = (h >>> 16) & 0xff
  bytes[30] = seed & 0xff
  return bytes
}

function makeGif89a(width: number, height: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(16)
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0)
  bytes[6] = width & 0xff
  bytes[7] = (width >>> 8) & 0xff
  bytes[8] = height & 0xff
  bytes[9] = (height >>> 8) & 0xff
  bytes[14] = seed & 0xff
  return bytes
}

function makePng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8)
  bytes[16] = (width >>> 24) & 0xff
  bytes[17] = (width >>> 16) & 0xff
  bytes[18] = (width >>> 8) & 0xff
  bytes[19] = width & 0xff
  bytes[20] = (height >>> 24) & 0xff
  bytes[21] = (height >>> 16) & 0xff
  bytes[22] = (height >>> 8) & 0xff
  bytes[23] = height & 0xff
  return bytes
}

describe("alook-api memes & stickers workerd runtime", () => {
  it("runs collect R2 copy, dedupe, multi-channel send + zero-leak access, private immutable 304 cache, last_used_at, trigger guard, delete, sticker upload, and account deletion", async () => {
    const primaryDb = getPrimaryDb(runtimeEnv.DB)
    const sender = await createAuthedHuman("MemeSender")
    const collector = await createAuthedHuman("MemeCollector")
    const peerB = await createAuthedHuman("MemePeerB")
    const outsider = await createAuthedHuman("MemeOutsider")

    // Create Server A (sender + collector) and Server B (collector + peerB)
    const { server: srvA } = await queries.communityServer.createServer(primaryDb, {
      name: "SrvA",
      ownerId: sender.user.id,
    })
    const chA = await queries.communityChannel.createChannel(primaryDb, {
      serverId: srvA.id,
      name: "general-a",
      type: "text",
    })
    await queries.communityMember.addMember(primaryDb, {
      serverId: srvA.id,
      userId: collector.user.id,
      role: "member",
    })

    const { server: srvB } = await queries.communityServer.createServer(primaryDb, {
      name: "SrvB",
      ownerId: collector.user.id,
    })
    const chB = await queries.communityChannel.createChannel(primaryDb, {
      serverId: srvB.id,
      name: "general-b",
      type: "text",
    })
    await queries.communityMember.addMember(primaryDb, {
      serverId: srvB.id,
      userId: peerB.user.id,
      role: "member",
    })

    // 1. Sender uploads animated WebP + static PNG thumbnail as a normal channel message
    const animWebp = makeAnimatedWebp(160, 120, 7)
    const staticPng = makePng(80, 60)
    const srcR2Key = `attachments/test-src-${crypto.randomUUID()}`
    const srcThumbKey = `attachment-thumbnails/test-src-thumb-${crypto.randomUUID()}`
    r2KeysToClean.push(srcR2Key, srcThumbKey)
    await runtimeEnv.COMMUNITY_MEDIA.put(srcR2Key, animWebp, {
      httpMetadata: { contentType: "image/webp" },
    })
    await runtimeEnv.COMMUNITY_MEDIA.put(srcThumbKey, staticPng, {
      httpMetadata: { contentType: "image/png" },
    })
    const srcAtt = await queries.communityAttachment.createAttachment(primaryDb, {
      uploaderId: sender.user.id,
      r2Key: srcR2Key,
      thumbnailR2Key: srcThumbKey,
      filename: "retro-bot.webp",
      contentType: "image/webp",
      size: animWebp.byteLength,
      width: 160,
      height: 120,
    })

    const sendSrcRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${chA.id}/messages`, {
        method: "POST",
        headers: sender.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ content: "check this out", attachments: [srcAtt.id] }),
      }),
    )
    expect(sendSrcRes.status).toBe(201)
    const sendSrcJson = (await sendSrcRes.json()) as { message: { id: string } }

    // Outsider cannot collect an unreadable attachment
    const outsiderCollect = await worker.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: outsider.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ sourceAttachmentId: srcAtt.id }),
      }),
    )
    expect(outsiderCollect.status).toBe(404)

    // 2. Collector collects srcAtt -> same-bucket R2 copy into collector-owned keys
    const collectRes = await worker.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: collector.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ sourceAttachmentId: srcAtt.id, tag: "  retro bot  " }),
      }),
    )
    expect(collectRes.status).toBe(201)
    const collected = (await collectRes.json()) as {
      deduped: boolean
      meme: {
        id: string
        attachmentId: string
        tag: string
        contentType: string
        size: number
        width: number
        height: number
        url: string
        thumbnailUrl: string | null
        displayMode: string
        sourceHash: string
        lastUsedAt: number | null
        createdAt: number
      }
    }
    expect(collected.deduped).toBe(false)
    expect(collected.meme.attachmentId).not.toBe(srcAtt.id)
    expect(collected.meme.tag).toBe("retro bot")
    expect(collected.meme.contentType).toBe("image/webp")
    expect(collected.meme.width).toBe(160)
    expect(collected.meme.height).toBe(120)
    expect(collected.meme.displayMode).toBe("sticker")
    expect(collected.meme.thumbnailUrl).toBe(
      `/api/community/channels/memes/attachments/${collected.meme.attachmentId}/thumbnail`,
    )

    // Verify collector owns an independent community_attachment row pointing at content-addressed R2 keys
    const copiedAttRow = await runtimeEnv.DB.prepare(
      "SELECT uploader_id, r2_key, thumbnail_r2_key, display_mode FROM community_attachment WHERE id = ?",
    )
      .bind(collected.meme.attachmentId)
      .first<{
        uploader_id: string
        r2_key: string
        thumbnail_r2_key: string | null
        display_mode: string | null
      }>()
    expect(copiedAttRow?.uploader_id).toBe(collector.user.id)
    expect(copiedAttRow?.display_mode).toBe("sticker")
    expect(copiedAttRow?.r2_key).toMatch(/^attachments\/sha256\/[0-9a-f]{64}$/)
    expect(copiedAttRow?.thumbnail_r2_key).toMatch(/^attachment-thumbnails\/sha256\/[0-9a-f]{64}$/)
    if (copiedAttRow?.r2_key) r2KeysToClean.push(copiedAttRow.r2_key)
    if (copiedAttRow?.thumbnail_r2_key) r2KeysToClean.push(copiedAttRow.thumbnail_r2_key)

    // 3. Dedupe on (owner_user_id, source_hash)
    const dedupeRes = await worker.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: collector.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ sourceAttachmentId: srcAtt.id, tag: "ignored-dup" }),
      }),
    )
    expect(dedupeRes.status).toBe(200)
    const deduped = (await dedupeRes.json()) as { deduped: boolean; meme: { id: string; attachmentId: string } }
    expect(deduped.deduped).toBe(true)
    expect(deduped.meme.id).toBe(collected.meme.id)
    expect(deduped.meme.attachmentId).toBe(collected.meme.attachmentId)

    // 4. Delete original sender's message -> collector's meme & R2 objects survive untouched
    const delSrcMsg = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${sendSrcJson.message.id}`, {
        method: "DELETE",
        headers: sender.headers(),
      }),
    )
    expect(delSrcMsg.status).toBe(204)

    // Collector can still download their own meme directly via GET /api/community/memes url
    const selfDownload = await worker.fetch(
      new Request(`https://alook.ai${collected.meme.url}`, {
        headers: { Cookie: collector.cookie },
      }),
    )
    expect(selfDownload.status).toBe(200)
    expect(selfDownload.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(selfDownload.headers.get("Cache-Control")).not.toContain("public")
    const selfEtag = selfDownload.headers.get("ETag")
    expect(selfEtag).toBeTruthy()
    expect(new Uint8Array(await selfDownload.arrayBuffer())).toEqual(animWebp)

    // Conditional 304 Not Modified on sticker download & thumbnail
    const self304 = await worker.fetch(
      new Request(`https://alook.ai${collected.meme.url}`, {
        headers: { Cookie: collector.cookie, "If-None-Match": selfEtag! },
      }),
    )
    expect(self304.status).toBe(304)
    expect(self304.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    expect(self304.headers.get("ETag")).toBe(selfEtag)

    const thumbDownload = await worker.fetch(
      new Request(`https://alook.ai${collected.meme.thumbnailUrl!}`, {
        headers: { Cookie: collector.cookie },
      }),
    )
    expect(thumbDownload.status).toBe(200)
    expect(thumbDownload.headers.get("Content-Type")).toBe("image/png")
    expect(thumbDownload.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)
    const thumbEtag = thumbDownload.headers.get("ETag")
    expect(thumbEtag).toBeTruthy()

    const thumb304 = await worker.fetch(
      new Request(`https://alook.ai${collected.meme.thumbnailUrl!}`, {
        headers: { Cookie: collector.cookie, "If-None-Match": thumbEtag! },
      }),
    )
    expect(thumb304.status).toBe(304)
    expect(thumb304.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)

    // 5. Multi-channel send (Channel A + Channel B) -> recipients read with zero source leakage
    const sendChA = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${chA.id}/messages`, {
        method: "POST",
        headers: collector.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ content: "", attachments: [collected.meme.attachmentId] }),
      }),
    )
    expect(sendChA.status).toBe(201)
    const sendChAJson = (await sendChA.json()) as {
      message: { id: string; attachments: Array<{ id: string; displayMode?: string; width: number; height: number; thumbnailUrl: string | null }> }
    }
    expect(sendChAJson.message.attachments[0]).toMatchObject({
      id: collected.meme.attachmentId,
      displayMode: "sticker",
      width: 160,
      height: 120,
      url: `/api/community/channels/memes/attachments/${collected.meme.attachmentId}`,
      thumbnailUrl: `/api/community/channels/memes/attachments/${collected.meme.attachmentId}/thumbnail`,
    })

    const sendChB = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${chB.id}/messages`, {
        method: "POST",
        headers: collector.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ content: "", attachments: [collected.meme.attachmentId] }),
      }),
    )
    expect(sendChB.status).toBe(201)

    // PeerB (only in Server B, NOT Server A) can read the sticker in Channel B!
    const peerBRead = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/channels/${chB.id}/attachments/${collected.meme.attachmentId}`,
        { headers: { Cookie: peerB.cookie } },
      ),
    )
    expect(peerBRead.status).toBe(200)
    expect(peerBRead.headers.get("Cache-Control")).toBe(API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE)

    // Outsider (in neither A nor B) gets 404!
    const outsiderRead = await worker.fetch(
      new Request(
        `https://alook.ai/api/community/channels/${chB.id}/attachments/${collected.meme.attachmentId}`,
        { headers: { Cookie: outsider.cookie } },
      ),
    )
    expect(outsiderRead.status).toBe(404)

    // Verify last_used_at was updated by waitUntil on send
    const listAfterSend = await worker.fetch(
      new Request("https://alook.ai/api/community/memes", {
        headers: collector.headers(),
      }),
    )
    expect(listAfterSend.status).toBe(200)
    const listJson = (await listAfterSend.json()) as {
      memes: Array<{ id: string; lastUsedAt: number | null }>
    }
    expect(listJson.memes[0]?.id).toBe(collected.meme.id)
    expect(typeof listJson.memes[0]?.lastUsedAt).toBe("number")

    // 6. PATCH tag (owner-only)
    const nonOwnerPatch = await worker.fetch(
      new Request(`https://alook.ai/api/community/memes/${collected.meme.id}`, {
        method: "PATCH",
        headers: peerB.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ tag: "stolen" }),
      }),
    )
    expect(nonOwnerPatch.status).toBe(404)

    const ownerPatch = await worker.fetch(
      new Request(`https://alook.ai/api/community/memes/${collected.meme.id}`, {
        method: "PATCH",
        headers: collector.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ tag: "alook-wave" }),
      }),
    )
    expect(ownerPatch.status).toBe(200)
    await expect(ownerPatch.json()).resolves.toMatchObject({
      meme: { id: collected.meme.id, tag: "alook-wave" },
    })

    // 7. Delete collector's message in Channel A -> meme & backing attachment survive (0159 trigger guard)
    const delChAMsg = await worker.fetch(
      new Request(`https://alook.ai/api/community/messages/${sendChAJson.message.id}`, {
        method: "DELETE",
        headers: collector.headers(),
      }),
    )
    expect(delChAMsg.status).toBe(204)
    expect(await runtimeEnv.COMMUNITY_MEDIA.head(copiedAttRow!.r2_key)).not.toBeNull()

    // 8. Delete meme while Channel B still references its attachment -> meme row gone, attachment & R2 survive!
    const delMemeWhileSent = await worker.fetch(
      new Request(`https://alook.ai/api/community/memes/${collected.meme.id}`, {
        method: "DELETE",
        headers: collector.headers(),
      }),
    )
    expect(delMemeWhileSent.status).toBe(200)
    expect(await runtimeEnv.COMMUNITY_MEDIA.head(copiedAttRow!.r2_key)).not.toBeNull()

    // 9. Direct multipart upload of GIF89a + unreferenced DELETE cleans up DB + R2 main & distinct thumbnail
    const gifBytes = makeGif89a(128, 128, 9)
    const distinctThumbPng = makePng(48, 48)
    const gifForm = new FormData()
    gifForm.append("file", new File([new Uint8Array(gifBytes)], "loop.gif", { type: "image/gif" }))
    gifForm.append("thumbnail", new File([new Uint8Array(distinctThumbPng)], "frame0.png", { type: "image/png" }))
    gifForm.append("tag", "gif-loop")
    const uploadMemeRes = await worker.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: collector.headers(),
        body: gifForm,
      }),
    )
    expect(uploadMemeRes.status).toBe(201)
    const uploadedMeme = (await uploadMemeRes.json()) as {
      meme: { id: string; attachmentId: string; contentType: string; width: number; height: number }
    }
    expect(uploadedMeme.meme).toMatchObject({
      contentType: "image/gif",
      width: 128,
      height: 128,
    })

    const uploadedAttRow = await runtimeEnv.DB.prepare(
      "SELECT r2_key, thumbnail_r2_key FROM community_attachment WHERE id = ?",
    )
      .bind(uploadedMeme.meme.attachmentId)
      .first<{ r2_key: string; thumbnail_r2_key: string | null }>()
    expect(uploadedAttRow?.r2_key).toBeTruthy()
    expect(uploadedAttRow?.thumbnail_r2_key).toBeTruthy()

    const delUnrefMeme = await worker.fetch(
      new Request(`https://alook.ai/api/community/memes/${uploadedMeme.meme.id}`, {
        method: "DELETE",
        headers: collector.headers(),
      }),
    )
    expect(delUnrefMeme.status).toBe(200)
    expect(await runtimeEnv.COMMUNITY_MEDIA.head(uploadedAttRow!.r2_key)).toBeNull()
    expect(await runtimeEnv.COMMUNITY_MEDIA.head(uploadedAttRow!.thumbnail_r2_key!)).toBeNull()

    // 10. Upload via existing attachment route with displayMode=sticker + send inherits displayMode="sticker"
    const stickerForm = new FormData()
    const gif2 = makeGif89a(96, 96, 3)
    stickerForm.append("file", new File([new Uint8Array(gif2)], "bot-sticker.gif", { type: "image/gif" }))
    stickerForm.append("displayMode", "sticker")
    const attUploadRes = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${chB.id}/attachments`, {
        method: "POST",
        headers: collector.headers(),
        body: stickerForm,
      }),
    )
    expect(attUploadRes.status).toBe(200)
    const attUploaded = (await attUploadRes.json()) as { id: string; displayMode?: string; width?: number; height?: number }
    expect(attUploaded).toMatchObject({ displayMode: "sticker", width: 96, height: 96 })
    const sendStickerAtt = await worker.fetch(
      new Request(`https://alook.ai/api/community/channels/${chB.id}/messages`, {
        method: "POST",
        headers: collector.headers({ "content-type": "application/json" }),
        body: JSON.stringify({ content: "", attachments: [attUploaded.id] }),
      }),
    )
    expect(sendStickerAtt.status).toBe(201)
    const sentStickerMsg = (await sendStickerAtt.json()) as {
      message: { attachments: Array<{ id: string; displayMode?: string }> }
    }
    expect(sentStickerMsg.message.attachments[0]).toMatchObject({
      id: attUploaded.id,
      displayMode: "sticker",
      url: `/api/community/channels/memes/attachments/${attUploaded.id}`,
    })

    // 11. Account deletion cleanly deletes owned memes + R2 keys (r2_key + thumbnail_r2_key) without trigger/FK error
    const doomedUser = await createAuthedHuman("DoomedMemeOwner")
    const doomedForm = new FormData()
    doomedForm.append("file", new File([new Uint8Array(makeAnimatedWebp(100, 100, 42))], "doomed.webp", { type: "image/webp" }))
    doomedForm.append("thumbnail", new File([new Uint8Array(makePng(40, 40))], "doomed.png", { type: "image/png" }))
    const doomedUpload = await worker.fetch(
      new Request("https://alook.ai/api/community/memes", {
        method: "POST",
        headers: doomedUser.headers(),
        body: doomedForm,
      }),
    )
    expect(doomedUpload.status).toBe(201)
    const doomedMeme = (await doomedUpload.json()) as { meme: { attachmentId: string } }
    const doomedAtt = await runtimeEnv.DB.prepare(
      "SELECT r2_key, thumbnail_r2_key FROM community_attachment WHERE id = ?",
    )
      .bind(doomedMeme.meme.attachmentId)
      .first<{ r2_key: string; thumbnail_r2_key: string | null }>()
    expect(await runtimeEnv.COMMUNITY_MEDIA.head(doomedAtt!.r2_key)).not.toBeNull()
    expect(await runtimeEnv.COMMUNITY_MEDIA.head(doomedAtt!.thumbnail_r2_key!)).not.toBeNull()

    const deletionOutcome = await executeAccountDeletion(
      primaryDb,
      runtimeEnv,
      undefined,
      doomedUser.user.id,
    )
    expect(deletionOutcome).toEqual({ kind: "deleted" })
    expect(await runtimeEnv.COMMUNITY_MEDIA.head(doomedAtt!.r2_key)).toBeNull()
    expect(await runtimeEnv.COMMUNITY_MEDIA.head(doomedAtt!.thumbnail_r2_key!)).toBeNull()
  })
})
