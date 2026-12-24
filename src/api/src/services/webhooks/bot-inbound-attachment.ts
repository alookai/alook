import { MAX_ATTACHMENT_SIZE_BYTES } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { ApiEnv } from "../../types"
import { withR2Retry } from "../r2-retry"
import { bytesToHex } from "../bot-webhook-crypto"

async function putAttachmentContent(
  bucket: R2Bucket,
  bytes: Uint8Array,
  prefix: string,
): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", copy)))
  const key = `${prefix}/sha256/${digest}`
  const stored = await withR2Retry(
    () => bucket.put(key, copy, {
      onlyIf: { etagDoesNotMatch: "*" },
      sha256: digest,
    }),
    { op: "put" },
  ) ?? await withR2Retry(
    () => bucket.head(key),
    { op: "head" },
  )
  const storedSha256 = stored?.checksums.sha256
    ? bytesToHex(new Uint8Array(stored.checksums.sha256))
    : null
  if (!stored || stored.size !== copy.byteLength || storedSha256 !== digest) {
    throw new Error("attachment content verification failed")
  }
  return key
}

export async function storeBotInboundAttachment(
  db: Database,
  env: Pick<ApiEnv, "COMMUNITY_MEDIA">,
  input: {
    uploaderId: string
    bytes: Uint8Array
    filename: string
    contentType: string
  },
): Promise<
  | { ok: true; id: string; filename: string; contentType: string; size: number }
  | { ok: false; error: string }
> {
  if (!env.COMMUNITY_MEDIA) {
    return { ok: false, error: "attachment storage unavailable" }
  }
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_ATTACHMENT_SIZE_BYTES) {
    return { ok: false, error: "attachment size out of bounds" }
  }
  const safeName =
    input.filename
      .replace(/[\r\n\t\0/\\]+/g, "_")
      .trim()
      .slice(0, 160) || "attachment"
  const safeContentType = input.contentType.trim() || "application/octet-stream"
  const r2Key = await putAttachmentContent(env.COMMUNITY_MEDIA, input.bytes, "attachments")
  const row = await queries.communityAttachment.createAttachment(db, {
    uploaderId: input.uploaderId,
    r2Key,
    thumbnailR2Key: null,
    filename: safeName,
    contentType: safeContentType,
    size: input.bytes.byteLength,
    uploadScope: "im_inbound",
  })
  return {
    ok: true,
    id: row.id,
    filename: row.filename,
    contentType: safeContentType,
    size: input.bytes.byteLength,
  }
}
