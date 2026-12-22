import { crc32 } from "node:zlib"
import { describe, expect, it, vi } from "vitest"
import { registerSlidesAttachment, type PagePublishEnv, type PagePublishMediaBucket } from "../../src/community/page-publish"
import type { Database } from "../../src/db/exports"

function buildStoredZip(entries: Array<{ name: string; bytes: Uint8Array }>): Uint8Array {
  const localParts: Buffer[] = []
  const cdParts: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8")
    const dataBuf = Buffer.from(entry.bytes)
    const checksum = crc32(dataBuf) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, nameBuf, dataBuf)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0, 8)
    cd.writeUInt16LE(0, 10)
    cd.writeUInt32LE(checksum, 16)
    cd.writeUInt32LE(dataBuf.length, 20)
    cd.writeUInt32LE(dataBuf.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt32LE(offset, 42)
    cdParts.push(cd, nameBuf)
    offset += local.length + nameBuf.length + dataBuf.length
  }
  const cdSize = cdParts.reduce((sum, b) => sum + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...localParts, ...cdParts, eocd]))
}

const MINIMAL_PNG = (() => {
  const b = new Uint8Array(24)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const v = new DataView(b.buffer)
  v.setUint32(8, 13, false)
  b.set([0x49, 0x48, 0x44, 0x52], 12)
  v.setUint32(16, 10, false)
  v.setUint32(20, 10, false)
  return b
})()

const mocks = vi.hoisted(() => ({
  getBotAttachableAttachmentById: vi.fn(),
  getPageCapacitySummary: vi.fn().mockResolvedValue({ plan: "pro", isFounder: false, limit: 100, ownedCount: 0 }),
  getReadableResource: vi.fn().mockResolvedValue(null),
  createPage: vi.fn(),
}))

vi.mock("../../src/db/exports", async (original) => {
  const mod = await original<typeof import("../../src/db/exports")>()
  return {
    ...mod,
    queries: {
      ...mod.queries,
      communityAttachment: {
        ...mod.queries.communityAttachment,
        getBotAttachableAttachmentById: mocks.getBotAttachableAttachmentById,
      },
      productPlan: {
        ...mod.queries.productPlan,
        getPageCapacitySummary: mocks.getPageCapacitySummary,
      },
      communityPage: {
        ...mod.queries.communityPage,
        getReadableResource: mocks.getReadableResource,
        createPage: mocks.createPage,
      },
    },
  }
})

describe("registerSlidesAttachment parallel R2 uploads", () => {
  it("uploads slides ZIP assets concurrently with bounded concurrency <= 8", async () => {
    mocks.getBotAttachableAttachmentById.mockResolvedValue({
      id: "att_slides",
      filename: "deck.zip",
      contentType: "application/zip",
      size: 4096,
      r2Key: "uploads/deck.zip",
      uploadScope: null,
    })
    mocks.createPage.mockResolvedValue({ id: "page_1" })

    const zipBytes = buildStoredZip([
      { name: "slides.md", bytes: Buffer.from("# Deck\n\n---\n\nSlide 2", "utf8") },
      { name: "theme.css", bytes: Buffer.from("section { color: #111; }", "utf8") },
      ...Array.from({ length: 20 }, (_, i) => ({
        name: `assets/img-${i}.png`,
        bytes: MINIMAL_PNG,
      })),
    ])

    let activePuts = 0
    let peakPuts = 0
    const putKeys: string[] = []
    const bucket: PagePublishMediaBucket = {
      async get(key) {
        if (key !== "uploads/deck.zip") return null
        return {
          size: zipBytes.byteLength,
          body: new ReadableStream(),
          arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength),
          text: async () => "",
        }
      },
      async put(key) {
        activePuts += 1
        peakPuts = Math.max(peakPuts, activePuts)
        putKeys.push(key)
        await new Promise((resolve) => setTimeout(resolve, 4))
        activePuts -= 1
        return { etag: `"etag-${key}"` }
      },
      async head() { return null },
      async delete() {},
      async list() { return { objects: [], truncated: false } },
    }
    const env: Pick<PagePublishEnv, "COMMUNITY_MEDIA"> = { COMMUNITY_MEDIA: bucket }

    const result = await registerSlidesAttachment({} as Database, env, "owner_1", "bot_1", "att_slides")
    expect(result.ok).toBe(true)
    expect(putKeys).toHaveLength(22)
    expect(peakPuts).toBeGreaterThan(1)
    expect(peakPuts).toBeLessThanOrEqual(8)
  })

  it("waits for all in-flight R2 PUTs to settle before running rollback cleanup on mid-flight error", async () => {
    mocks.getBotAttachableAttachmentById.mockResolvedValue({
      id: "att_fail",
      filename: "deck.zip",
      contentType: "application/zip",
      size: 4096,
      r2Key: "uploads/deck-fail.zip",
      uploadScope: null,
    })

    const zipBytes = buildStoredZip([
      { name: "slides.md", bytes: Buffer.from("# Failing Deck", "utf8") },
      ...Array.from({ length: 12 }, (_, i) => ({
        name: `assets/img-${i}.png`,
        bytes: MINIMAL_PNG,
      })),
    ])

    let activePuts = 0
    let activePutsAtCleanup = -1
    let putCount = 0
    const bucket: PagePublishMediaBucket = {
      async get(key) {
        if (key !== "uploads/deck-fail.zip") return null
        return {
          size: zipBytes.byteLength,
          body: new ReadableStream(),
          arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength),
          text: async () => "",
        }
      },
      async put(key) {
        const seq = ++putCount
        activePuts += 1
        await new Promise((resolve) => setTimeout(resolve, seq === 2 ? 2 : 12))
        activePuts -= 1
        if (seq === 2) throw new Error("R2 transient failure")
        return { etag: `"etag-${key}"` }
      },
      async head() { return null },
      async delete() {
        if (activePutsAtCleanup === -1) activePutsAtCleanup = activePuts
      },
      async list() { return { objects: [], truncated: false } },
    }

    await expect(
      registerSlidesAttachment(
        {} as Database,
        { COMMUNITY_MEDIA: bucket },
        "owner_1",
        "bot_1",
        "att_fail",
      ),
    ).rejects.toThrow("R2 transient failure")
    expect(activePutsAtCleanup).toBe(0)
  })
})
