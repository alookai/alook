import { verifyMediaEdgePathname } from "@alook/shared/media-edge-token"
import { describe, expect, it } from "vitest"
import { groupAttachments, resolveMediaEdgeContext } from "./member-dto"

const SECRET = "test-media-signing-secret-32-bytes-01"
const SHA = "d".repeat(64)

describe("member-dto media edge signing", () => {
  it("fails closed on missing isPrivate and rejects bots/isBot/missing secrets", () => {
    expect(resolveMediaEdgeContext(undefined, { kind: "human" }, { surface: "channel" })).toBeUndefined()
    expect(resolveMediaEdgeContext(SECRET, { kind: "bot" }, { surface: "channel" })).toBeUndefined()
    expect(resolveMediaEdgeContext(SECRET, { kind: "human", isBot: true }, { surface: "channel" })).toBeUndefined()
    expect(resolveMediaEdgeContext(SECRET, { kind: "human" }, { surface: "dm" })).toEqual({ secret: SECRET, tier: "dm" })
    expect(resolveMediaEdgeContext(SECRET, { kind: "human" }, { surface: "group_dm" })).toEqual({ secret: SECRET, tier: "dm" })
    // Missing isPrivate fails closed to "private" (1h), never "public" (6h)
    expect(
      resolveMediaEdgeContext(SECRET, { kind: "human" }, { surface: "channel", channel: { type: "text", serverId: "s1" } }),
    ).toEqual({ secret: SECRET, tier: "private" })
    expect(
      resolveMediaEdgeContext(SECRET, { kind: "human" }, {
        surface: "channel", isPrivate: true, channel: { type: "text", serverId: "s1" },
      }),
    ).toEqual({ secret: SECRET, tier: "private" })
    expect(
      resolveMediaEdgeContext(SECRET, { kind: "human" }, {
        surface: "channel", isPrivate: false, channel: { type: "text", serverId: "s1" },
      }),
    ).toEqual({ secret: SECRET, tier: "public" })
  })

  it("signs human sha256 videos+thumbnails, scopes duplicate IDs by messageId, and leaves non-video/legacy on /api/...", () => {
    const base = {
      filename: "clip.mp4", contentType: "application/octet-stream", size: 4096,
      r2Key: `attachments/sha256/${SHA}`, thumbnailR2Key: `attachment-thumbnails/sha256/${SHA}`, width: 1280, height: 720,
    }
    const rows = [
      { ...base, id: "att-dup", messageId: "m1", targetId: "ch-1" },
      { ...base, id: "att-dup", messageId: "m2", targetId: "ch-2" },
      { ...base, id: "att-legacy", messageId: "m1", targetId: "ch-1", r2Key: "attachments/ch-1/old.mp4", thumbnailR2Key: null },
      { ...base, id: "att-img", messageId: "m1", targetId: "ch-1", filename: "p.jpg", contentType: "image/jpeg", thumbnailR2Key: null },
    ]
    expect(groupAttachments(rows, undefined).m1?.[0]?.url).toBe("/api/community/channels/ch-1/attachments/att-dup")

    const signed = groupAttachments(rows, { secret: SECRET, tier: "dm" })
    expect(signed.m1![0]!.url).toMatch(/^\/media\/v1\/c\/ch-1\/a\/att-dup\/file\//)
    expect(signed.m2![0]!.url).toMatch(/^\/media\/v1\/c\/ch-2\/a\/att-dup\/file\//)
    expect(verifyMediaEdgePathname(signed.m1![0]!.url, SECRET)).toMatchObject({ ok: true, contentType: "video/mp4", ttlSec: 1800 })
    expect(verifyMediaEdgePathname(signed.m1![0]!.thumbnailUrl!, SECRET)).toMatchObject({ ok: true, kind: "thumb", ttlSec: 1800 })
    expect(signed.m1![1]!.url).toBe("/api/community/channels/ch-1/attachments/att-legacy")
    expect(signed.m1![2]!.url).toBe("/api/community/channels/ch-1/attachments/att-img")
  })
})
