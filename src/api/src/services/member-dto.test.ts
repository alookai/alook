import { verifyMediaEdgePathname } from "@alook/shared/media-edge-token"
import { describe, expect, it } from "vitest"
import { groupAttachments, resolveMediaEdgeContext } from "./member-dto"

const SECRET = "test-media-signing-secret-32-bytes-01"
const SHA = "d".repeat(64)

describe("member-dto media edge signing", () => {
  it("resolves human-only tiered contexts and returns undefined for bots or missing secrets", () => {
    expect(resolveMediaEdgeContext(undefined, "human", { surface: "channel" })).toBeUndefined()
    expect(resolveMediaEdgeContext(SECRET, "bot", { surface: "channel" })).toBeUndefined()
    expect(resolveMediaEdgeContext(SECRET, "human", { surface: "dm" })).toEqual({ secret: SECRET, tier: "dm" })
    expect(
      resolveMediaEdgeContext(SECRET, "human", { channel: { type: "group_dm", serverId: null } }),
    ).toEqual({ secret: SECRET, tier: "dm" })
    expect(
      resolveMediaEdgeContext(SECRET, "human", {
        surface: "channel", isPrivate: true, channel: { type: "text", serverId: "s1" },
      }),
    ).toEqual({ secret: SECRET, tier: "private" })
    expect(
      resolveMediaEdgeContext(SECRET, "human", {
        surface: "channel", isPrivate: false, channel: { type: "text", serverId: "s1" },
      }),
    ).toEqual({ secret: SECRET, tier: "public" })
  })

  it("signs human sha256 videos (including legacy octet-stream .mp4) and thumbnails while keeping others on /api/...", () => {
    const rows = [
      {
        id: "att-vid", messageId: "m1", targetId: "ch-1",
        filename: "clip.mp4", contentType: "application/octet-stream", size: 4096,
        r2Key: `attachments/sha256/${SHA}`, thumbnailR2Key: `attachment-thumbnails/sha256/${SHA}`,
        width: 1280, height: 720,
      },
      {
        id: "att-legacy", messageId: "m1", targetId: "ch-1",
        filename: "old.mp4", contentType: "video/mp4", size: 4096,
        r2Key: "attachments/ch-1/old.mp4", thumbnailR2Key: null, width: null, height: null,
      },
      {
        id: "att-pdf", messageId: "m1", targetId: "ch-1",
        filename: "doc.pdf", contentType: "application/pdf", size: 1024,
        r2Key: `attachments/sha256/${SHA}`, thumbnailR2Key: null, width: null, height: null,
      },
      {
        id: "att-img", messageId: "m1", targetId: "ch-1",
        filename: "photo.jpg", contentType: "image/jpeg", size: 2048,
        r2Key: `attachments/sha256/${SHA}`, thumbnailR2Key: null, width: 800, height: 600,
      },
    ]

    // Secret off -> everything stays canonical /api/...
    const unsigned = groupAttachments(rows, undefined)
    expect(unsigned.m1?.[0]?.url).toBe("/api/community/channels/ch-1/attachments/att-vid")
    expect(unsigned.m1?.[0]?.thumbnailUrl).toBe("/api/community/channels/ch-1/attachments/att-vid/thumbnail")

    // Secret on (DM tier = 30m max TTL)
    const signed = groupAttachments(rows, { secret: SECRET, tier: "dm" })
    const [vid, legacy, pdf, img] = signed.m1!

    expect(vid!.url).toMatch(/^\/media\/v1\/c\/ch-1\/a\/att-vid\/file\//)
    expect(vid!.thumbnailUrl).toMatch(/^\/media\/v1\/c\/ch-1\/a\/att-vid\/thumb\//)
    const verifiedFile = verifyMediaEdgePathname(vid!.url, SECRET)
    expect(verifiedFile).toMatchObject({ ok: true, contentType: "video/mp4", size: 4096, ttlSec: 1800 })
    const verifiedThumb = verifyMediaEdgePathname(vid!.thumbnailUrl!, SECRET)
    expect(verifiedThumb).toMatchObject({ ok: true, kind: "thumb", contentType: "image/jpeg", ttlSec: 1800 })

    // Legacy non-sha256 video, PDF, and image stay on canonical /api/...
    expect(legacy!.url).toBe("/api/community/channels/ch-1/attachments/att-legacy")
    expect(pdf!.url).toBe("/api/community/channels/ch-1/attachments/att-pdf")
    expect(img!.url).toBe("/api/community/channels/ch-1/attachments/att-img")
  })
})
