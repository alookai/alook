import { verifyMediaEdgePathname } from "@alook/shared/media-edge"
import { describe, expect, it } from "vitest"
import {
  groupAttachments,
  recordMediaEdgeTier,
  resolveMediaEdgeTier,
  runWithRequestMediaEdge,
} from "./member-dto"

const SECRET = "test-media-signing-secret-32-bytes-01"
const SHA = "d".repeat(64)

const BASE_ROW = {
  filename: "clip.mp4",
  contentType: "application/octet-stream",
  size: 4096,
  r2Key: `attachments/sha256/${SHA}`,
  thumbnailR2Key: `attachment-thumbnails/sha256/${SHA}`,
  width: 1280,
  height: 720,
}

describe("member-dto media edge ALS signing", () => {
  it("fails closed on missing isPrivate across channel and DM surfaces", () => {
    const cases = [
      [{ surface: "dm" as const }, "dm"],
      [{ surface: "group_dm" as const }, "dm"],
      [{ surface: "channel" as const, channel: { type: "text", serverId: "s1" } }, "private"],
      [{ surface: "channel" as const, isPrivate: true, channel: { type: "text", serverId: "s1" } }, "private"],
      [{ surface: "channel" as const, isPrivate: false, channel: { type: "text", serverId: "s1" } }, "public"],
    ] as const
    for (const [access, expectedTier] of cases) {
      expect(resolveMediaEdgeTier(access)).toBe(expectedTier)
    }
  })

  it("keeps canonical /api/... URLs outside ALS and for legacy or non-video attachments", () => {
    const rows = [
      { ...BASE_ROW, id: "att-1", messageId: "m1", targetId: "ch-1" },
      { ...BASE_ROW, id: "att-legacy", messageId: "m1", targetId: "ch-1", r2Key: "attachments/ch-1/old.mp4", thumbnailR2Key: null },
      { ...BASE_ROW, id: "att-img", messageId: "m1", targetId: "ch-1", filename: "p.jpg", contentType: "image/jpeg", thumbnailR2Key: null },
    ]
    expect(groupAttachments(rows).m1?.[0]?.url).toBe("/api/community/channels/ch-1/attachments/att-1")

    const signed = runWithRequestMediaEdge(SECRET, () => groupAttachments(rows))
    expect(signed.m1![1]!.url).toBe("/api/community/channels/ch-1/attachments/att-legacy")
    expect(signed.m1![2]!.url).toBe("/api/community/channels/ch-1/attachments/att-img")
  })

  it("signs human ALS sha256 videos+thumbnails, scopes duplicate IDs, and supports seeded WS scope", () => {
    const rows = [
      { ...BASE_ROW, id: "att-dup", messageId: "m1", targetId: "ch-1" },
      { ...BASE_ROW, id: "att-dup", messageId: "m2", targetId: "ch-2" },
    ]
    const signed = runWithRequestMediaEdge(SECRET, () => {
      recordMediaEdgeTier("ch-1", { surface: "channel", isPrivate: false, channel: { type: "text", serverId: "s1" } })
      recordMediaEdgeTier("ch-2", { surface: "dm" })
      return groupAttachments(rows)
    })
    expect(signed.m1![0]!.url).toMatch(/^\/media\/v1\/c\/ch-1\/a\/att-dup\/file\//)
    expect(signed.m2![0]!.url).toMatch(/^\/media\/v1\/c\/ch-2\/a\/att-dup\/file\//)
    expect(verifyMediaEdgePathname(signed.m1![0]!.url, SECRET)).toMatchObject({ ok: true, contentType: "video/mp4" })
    expect(verifyMediaEdgePathname(signed.m1![0]!.thumbnailUrl!, SECRET)).toMatchObject({ ok: true, kind: "thumb" })

    const wsSigned = runWithRequestMediaEdge(SECRET, () => groupAttachments([rows[0]!]), ["ch-1", { surface: "dm" }])
    expect(wsSigned.m1![0]!.url).toMatch(/^\/media\/v1\/c\/ch-1\/a\/att-dup\/file\//)
  })
})
