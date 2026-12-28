import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  extractMp4Dimensions,
  patchMoovChunkOffsets,
  relocateMp4MoovToFront,
} from "../../src/community/mp4-faststart"

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

function makeBox(type: string, payload: Uint8Array, opts?: { extendedSize?: boolean; sizeZero?: boolean }): Uint8Array {
  const headerSize = opts?.extendedSize ? 16 : 8
  const totalSize = headerSize + payload.byteLength
  const out = new Uint8Array(totalSize)
  const view = new DataView(out.buffer)
  if (opts?.extendedSize) {
    view.setUint32(0, 1, false)
    for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i)
    view.setBigUint64(8, BigInt(totalSize), false)
  } else {
    view.setUint32(0, opts?.sizeZero ? 0 : totalSize, false)
    for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i)
  }
  out.set(payload, headerSize)
  return out
}

function makeStco(offsets: number[]): Uint8Array {
  const payload = new Uint8Array(8 + offsets.length * 4)
  const view = new DataView(payload.buffer)
  view.setUint32(4, offsets.length, false)
  for (let i = 0; i < offsets.length; i += 1) {
    view.setUint32(8 + i * 4, offsets[i]!, false)
  }
  return makeBox("stco", payload)
}

function makeCo64(offsets: bigint[]): Uint8Array {
  const payload = new Uint8Array(8 + offsets.length * 8)
  const view = new DataView(payload.buffer)
  view.setUint32(4, offsets.length, false)
  for (let i = 0; i < offsets.length; i += 1) {
    view.setBigUint64(8 + i * 8, offsets[i]!, false)
  }
  return makeBox("co64", payload)
}

function wrapMoov(stblChild: Uint8Array, extraMoovChildren: Uint8Array[] = [], opts?: { sizeZero?: boolean }): Uint8Array {
  const stbl = makeBox("stbl", stblChild)
  const minf = makeBox("minf", stbl)
  const mdia = makeBox("mdia", minf)
  const trak = makeBox("trak", mdia)
  return makeBox("moov", concatBytes(trak, ...extraMoovChildren), opts)
}

function makeFtyp(): Uint8Array {
  const payload = new Uint8Array(12)
  payload.set([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d])
  return makeBox("ftyp", payload)
}

function listTopBoxes(bytes: Uint8Array): Array<{ type: string; offset: number; size: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: Array<{ type: string; offset: number; size: number }> = []
  let offset = 0
  while (offset + 8 <= bytes.byteLength) {
    const raw = view.getUint32(offset, false)
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!)
    const size = raw === 1 ? Number(view.getBigUint64(offset + 8, false)) : raw === 0 ? bytes.byteLength - offset : raw
    out.push({ type, offset, size })
    offset += size
  }
  return out
}

function readU32sAfterType(bytes: Uint8Array, boxType: string): number[] {
  const marker = Array.from(boxType, c => c.charCodeAt(0))
  for (let i = 4; i + 12 <= bytes.byteLength; i += 1) {
    if (
      bytes[i] === marker[0]
      && bytes[i + 1] === marker[1]
      && bytes[i + 2] === marker[2]
      && bytes[i + 3] === marker[3]
    ) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const count = view.getUint32(i + 8, false)
      const vals: number[] = []
      for (let j = 0; j < count; j += 1) vals.push(view.getUint32(i + 12 + j * 4, false))
      return vals
    }
  }
  return []
}

function readU64sAfterType(bytes: Uint8Array, boxType: string): bigint[] {
  const marker = Array.from(boxType, c => c.charCodeAt(0))
  for (let i = 4; i + 12 <= bytes.byteLength; i += 1) {
    if (
      bytes[i] === marker[0]
      && bytes[i + 1] === marker[1]
      && bytes[i + 2] === marker[2]
      && bytes[i + 3] === marker[3]
    ) {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const count = view.getUint32(i + 8, false)
      const vals: bigint[] = []
      for (let j = 0; j < count; j += 1) vals.push(view.getBigUint64(i + 12 + j * 8, false))
      return vals
    }
  }
  return []
}

describe("relocateMp4MoovToFront", () => {
  it("returns zero-copy no-op when moov is already before mdat", () => {
    const ftyp = makeFtyp()
    const moov = wrapMoov(makeStco([120, 140]))
    const mdat = makeBox("mdat", new Uint8Array(64))
    const input = concatBytes(ftyp, moov, mdat)

    const result = relocateMp4MoovToFront(input)
    expect(result.relocated).toBe(false)
    expect(result.bytes).toBe(input)
  })

  it("relocates moov before mdat and shifts stco chunk offsets by +moov.size", () => {
    const ftyp = makeFtyp()
    const free = makeBox("free", new Uint8Array(8))
    const mdatPayload = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80])
    const mdat = makeBox("mdat", mdatPayload)
    const mdatDataStart = ftyp.byteLength + free.byteLength + 8
    const moov = wrapMoov(makeStco([mdatDataStart, mdatDataStart + 4]), [makeBox("udta", new Uint8Array([1, 2, 3]))])
    const trailing = makeBox("free", new Uint8Array([9, 9, 9, 9]))
    const input = concatBytes(ftyp, free, mdat, moov, trailing)

    const result = relocateMp4MoovToFront(input)
    expect(result.relocated).toBe(true)
    expect(result.bytes.byteLength).toBe(input.byteLength)
    const boxes = listTopBoxes(result.bytes)
    expect(boxes.map(b => b.type)).toEqual(["ftyp", "moov", "free", "mdat", "free"])
    expect(readU32sAfterType(result.bytes, "stco")).toEqual([
      mdatDataStart + moov.byteLength,
      mdatDataStart + 4 + moov.byteLength,
    ])
    const relocatedMdat = boxes.find(b => b.type === "mdat")!
    expect(result.bytes.subarray(relocatedMdat.offset + 8, relocatedMdat.offset + relocatedMdat.size)).toEqual(mdatPayload)
  })

  it("shifts co64 64-bit chunk offsets and keeps trailing-after-moov offsets unchanged", () => {
    const ftyp = makeFtyp()
    const mdat = makeBox("mdat", new Uint8Array(32))
    const mdatDataStart = ftyp.byteLength + 8
    const dummyMoov = wrapMoov(makeCo64([BigInt(mdatDataStart), 0n]))
    const afterMoovOffset = ftyp.byteLength + mdat.byteLength + dummyMoov.byteLength + 8
    const moov = wrapMoov(makeCo64([BigInt(mdatDataStart), BigInt(afterMoovOffset)]))
    const trailingMdat = makeBox("mdat", new Uint8Array(16))
    const input = concatBytes(ftyp, mdat, moov, trailingMdat)

    const result = relocateMp4MoovToFront(input)
    expect(result.relocated).toBe(true)
    expect(readU64sAfterType(result.bytes, "co64")).toEqual([
      BigInt(mdatDataStart + moov.byteLength),
      BigInt(afterMoovOffset),
    ])
  })

  it("handles 64-bit extended size (size === 1) mdat and size === 0 to-EOF moov cleanly", () => {
    const ftyp = makeFtyp()
    const mdat = makeBox("mdat", new Uint8Array(32), { extendedSize: true })
    const mdatDataStart = ftyp.byteLength + 16
    const moov = wrapMoov(makeStco([mdatDataStart]), [], { sizeZero: true })
    const input = concatBytes(ftyp, mdat, moov)

    const result = relocateMp4MoovToFront(input)
    expect(result.relocated).toBe(true)
    const boxes = listTopBoxes(result.bytes)
    expect(boxes.map(b => b.type)).toEqual(["ftyp", "moov", "mdat"])
    expect(boxes[1]!.size).toBe(moov.byteLength)
    expect(readU32sAfterType(result.bytes, "stco")).toEqual([mdatDataStart + moov.byteLength])
  })

  it("returns fail-safe no-op for fragmented MP4 (mvex), overflow, non-MP4, and malformed boxes", () => {
    const ftyp = makeFtyp()
    const mdat = makeBox("mdat", new Uint8Array(24))
    const mdatStart = ftyp.byteLength + 8

    // Fragmented MP4 containing mvex
    const mvex = makeBox("mvex", new Uint8Array(8))
    const fragmented = concatBytes(ftyp, mdat, wrapMoov(makeStco([mdatStart]), [mvex]))
    expect(relocateMp4MoovToFront(fragmented)).toEqual({ bytes: fragmented, relocated: false })

    // Non-MP4 bytes
    const text = new TextEncoder().encode("not an mp4 file at all, just text")
    expect(relocateMp4MoovToFront(text)).toEqual({ bytes: text, relocated: false })

    // Too small / empty
    const tiny = new Uint8Array(8)
    expect(relocateMp4MoovToFront(tiny)).toEqual({ bytes: tiny, relocated: false })

    // Truncated box
    const truncated = concatBytes(ftyp, mdat, wrapMoov(makeStco([mdatStart]))).subarray(0, 40)
    expect(relocateMp4MoovToFront(truncated)).toEqual({ bytes: truncated, relocated: false })

    // Duplicate moov boxes
    const singleMoov = wrapMoov(makeStco([mdatStart]))
    const dupMoov = concatBytes(ftyp, mdat, singleMoov, singleMoov)
    expect(relocateMp4MoovToFront(dupMoov)).toEqual({ bytes: dupMoov, relocated: false })

    // Corrupt stco offset pointing inside ftyp (< insertOffset)
    const badStco = concatBytes(ftyp, mdat, wrapMoov(makeStco([4])))
    expect(relocateMp4MoovToFront(badStco)).toEqual({ bytes: badStco, relocated: false })

    // Corrupt stco offset pointing inside moov itself
    const insideMoov = ftyp.byteLength + mdat.byteLength + 8
    const badSelfRef = concatBytes(ftyp, mdat, wrapMoov(makeStco([insideMoov])))
    expect(relocateMp4MoovToFront(badSelfRef)).toEqual({ bytes: badSelfRef, relocated: false })

    // Truncated stco table (claims 5 entries but payload has 0)
    const badStcoPayload = new Uint8Array(8)
    new DataView(badStcoPayload.buffer).setUint32(4, 5, false)
    const corruptTable = concatBytes(ftyp, mdat, wrapMoov(makeBox("stco", badStcoPayload)))
    expect(relocateMp4MoovToFront(corruptTable)).toEqual({ bytes: corruptTable, relocated: false })

    // Truncated co64 table
    const badCo64 = concatBytes(ftyp, mdat, wrapMoov(makeBox("co64", badStcoPayload)))
    expect(relocateMp4MoovToFront(badCo64)).toEqual({ bytes: badCo64, relocated: false })

    // moov with zero chunk offset tables
    const noChunkTables = concatBytes(ftyp, mdat, makeBox("moov", makeBox("mvhd", new Uint8Array(16))))
    expect(relocateMp4MoovToFront(noChunkTables)).toEqual({ bytes: noChunkTables, relocated: false })

    // Box size < 8 inside file
    const badSize = new Uint8Array(32)
    badSize.set(ftyp, 0)
    new DataView(badSize.buffer).setUint32(ftyp.byteLength, 4, false)
    expect(relocateMp4MoovToFront(badSize)).toEqual({ bytes: badSize, relocated: false })
  })

  it("bails out on inner size===0 boxes, offset-bearing boxes, out-of-EOF offsets, and stco 32-bit overflow", () => {
    const ftyp = makeFtyp()
    const mdat = makeBox("mdat", new Uint8Array(24))
    const mdatStart = ftyp.byteLength + 8

    // Inner size===0 (extendsToEof) child inside moov -> fail-safe no-op
    const stcoZero = makeBox("stco", makeStco([mdatStart]).subarray(8), { sizeZero: true })
    const innerZeroMoov = makeBox("moov", makeBox("trak", makeBox("mdia", makeBox("minf", makeBox("stbl", stcoZero)))))
    const innerZeroInput = concatBytes(ftyp, mdat, innerZeroMoov)
    expect(relocateMp4MoovToFront(innerZeroInput)).toEqual({ bytes: innerZeroInput, relocated: false })

    // Top-level offset-bearing boxes (moof, mfra, sidx, ssix, meta) -> fail-safe no-op
    for (const type of ["moof", "mfra", "sidx", "ssix", "meta"]) {
      const extra = makeBox(type, new Uint8Array(8))
      const withTop = concatBytes(ftyp, extra, mdat, wrapMoov(makeStco([mdatStart + extra.byteLength])))
      expect(relocateMp4MoovToFront(withTop)).toEqual({ bytes: withTop, relocated: false })
    }

    // moov child offset-bearing boxes (saio, iloc) -> fail-safe no-op
    for (const type of ["saio", "iloc"]) {
      const withChild = concatBytes(ftyp, mdat, wrapMoov(makeStco([mdatStart]), [makeBox(type, new Uint8Array(8))]))
      expect(relocateMp4MoovToFront(withChild)).toEqual({ bytes: withChild, relocated: false })
    }

    // Out-of-EOF chunk offsets (>= bytes.byteLength) in stco and co64 -> fail-safe no-op
    const baseMoov = wrapMoov(makeStco([mdatStart]))
    const totalLen = ftyp.byteLength + mdat.byteLength + baseMoov.byteLength
    const eofStco = concatBytes(ftyp, mdat, wrapMoov(makeStco([totalLen])))
    expect(relocateMp4MoovToFront(eofStco)).toEqual({ bytes: eofStco, relocated: false })
    const eofCo64 = concatBytes(ftyp, mdat, wrapMoov(makeCo64([BigInt(totalLen + 16)])))
    expect(relocateMp4MoovToFront(eofCo64)).toEqual({ bytes: eofCo64, relocated: false })

    // Real stco 32-bit overflow (oldOffset + delta > 0xffffffff) -> fail-safe false
    const overflowMoov = wrapMoov(makeStco([0xfffffff0]))
    expect(
      patchMoovChunkOffsets(
        overflowMoov.slice(),
        8,
        24,
        0xffffffff,
        overflowMoov.byteLength,
        0x100000000 + overflowMoov.byteLength,
      ),
    ).toBe(false)
  })

  it("relocates a real ffmpeg non-faststart MP4 and decodes cleanly frame-for-frame", () => {
    let hasFfmpeg = false
    try {
      execFileSync("ffmpeg", ["-version"], { stdio: "ignore" })
      hasFfmpeg = true
    } catch {
      hasFfmpeg = false
    }
    if (!hasFfmpeg) return

    const dir = mkdtempSync(resolve(tmpdir(), "alook-mp4-faststart-test-"))
    try {
      const srcPath = resolve(dir, "nonfast.mp4")
      const outPath = resolve(dir, "fast.mp4")
      execFileSync(
        "ffmpeg",
        [
          "-hide_banner", "-loglevel", "error", "-y",
          "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=15:duration=1",
          "-f", "lavfi", "-i", "sine=frequency=440:duration=1:sample_rate=44100",
          "-c:v", "libx264", "-profile:v", "baseline", "-preset", "ultrafast",
          "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
          srcPath,
        ],
        { stdio: "ignore" },
      )
      const srcBytes = new Uint8Array(readFileSync(srcPath))
      const srcBoxes = listTopBoxes(srcBytes)
      expect(srcBoxes.findIndex(b => b.type === "moov")).toBeGreaterThan(srcBoxes.findIndex(b => b.type === "mdat"))

      const relocated = relocateMp4MoovToFront(srcBytes)
      expect(relocated.relocated).toBe(true)
      expect(extractMp4Dimensions(srcBytes)).toEqual({ width: 160, height: 120 })
      expect(extractMp4Dimensions(relocated.bytes)).toEqual({ width: 160, height: 120 })
      const outBoxes = listTopBoxes(relocated.bytes)
      expect(outBoxes.findIndex(b => b.type === "moov")).toBeLessThan(outBoxes.findIndex(b => b.type === "mdat"))

      // Running a second time is a zero-copy no-op.
      const second = relocateMp4MoovToFront(relocated.bytes)
      expect(second.relocated).toBe(false)
      expect(second.bytes).toBe(relocated.bytes)

      writeFileSync(outPath, relocated.bytes)
      const srcHash = execFileSync("ffmpeg", ["-v", "error", "-i", srcPath, "-f", "framemd5", "-"], { encoding: "utf8" })
      const outHash = execFileSync("ffmpeg", ["-v", "error", "-i", outPath, "-f", "framemd5", "-"], { encoding: "utf8" })
      expect(outHash).toBe(srcHash)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function makeHdlr(handler: string): Uint8Array {
  const payload = new Uint8Array(16)
  for (let i = 0; i < 4; i += 1) payload[8 + i] = handler.charCodeAt(i)
  return makeBox("hdlr", payload)
}

function makeTkhd(
  width: number,
  height: number,
  opts?: { version?: number; matrix?: [number, number, number, number]; enabled?: boolean },
): Uint8Array {
  const version = opts?.version ?? 0
  const matrixOffset = version === 1 ? 52 : 40
  const payload = new Uint8Array(matrixOffset + 44)
  const view = new DataView(payload.buffer)
  payload[0] = version
  if (opts?.enabled !== false) payload[3] = 1
  const [a, b, c, d] = opts?.matrix ?? [0x00010000, 0, 0, 0x00010000]
  view.setInt32(matrixOffset, a, false)
  view.setInt32(matrixOffset + 4, b, false)
  view.setInt32(matrixOffset + 12, c, false)
  view.setInt32(matrixOffset + 16, d, false)
  view.setUint32(matrixOffset + 36, Math.round(width * 65536), false)
  view.setUint32(matrixOffset + 40, Math.round(height * 65536), false)
  return makeBox("tkhd", payload)
}

describe("extractMp4Dimensions", () => {
  it("extracts video track dimensions from v0 and v1 tkhd while skipping audio tracks", () => {
    const audioTrak = makeBox("trak", concatBytes(makeTkhd(999, 888), makeBox("mdia", makeHdlr("soun"))))
    const videoTrakV0 = makeBox("trak", concatBytes(makeTkhd(1280, 720), makeBox("mdia", makeHdlr("vide"))))
    const mp4V0 = concatBytes(makeFtyp(), makeBox("moov", concatBytes(audioTrak, videoTrakV0)))
    expect(extractMp4Dimensions(mp4V0)).toEqual({ width: 1280, height: 720 })

    const videoTrakV1 = makeBox(
      "trak",
      concatBytes(makeTkhd(1920, 1080, { version: 1 }), makeBox("mdia", makeHdlr("vide"))),
    )
    const mp4V1 = concatBytes(makeFtyp(), makeBox("moov", videoTrakV1))
    expect(extractMp4Dimensions(mp4V1)).toEqual({ width: 1920, height: 1080 })
  })

  it("swaps width and height for exact and near-90-degree rotated tracks and prefers enabled tracks", () => {
    const rotated = makeBox(
      "trak",
      concatBytes(
        makeTkhd(1920, 1080, { matrix: [12, 0x0000ffff, -0x0000ffff, 12] }),
        makeBox("mdia", makeHdlr("vide")),
      ),
    )
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", rotated))))
      .toEqual({ width: 1080, height: 1920 })

    const disabledTrak = makeBox(
      "trak",
      concatBytes(makeTkhd(640, 360, { enabled: false }), makeBox("mdia", makeHdlr("vide"))),
    )
    const enabledTrak = makeBox(
      "trak",
      concatBytes(makeTkhd(1920, 1080, { enabled: true }), makeBox("mdia", makeHdlr("vide"))),
    )
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", concatBytes(disabledTrak, enabledTrak)))))
      .toEqual({ width: 1920, height: 1080 })
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", disabledTrak))))
      .toEqual({ width: 640, height: 360 })
  })

  it("returns null for non-MP4, missing moov, bad dims, unsupported tkhd version, or truncated boxes", () => {
    expect(extractMp4Dimensions(new Uint8Array(10))).toBeNull()
    expect(extractMp4Dimensions(concatBytes(makeBox("mdat", new Uint8Array(24)), makeBox("free", new Uint8Array(8)))))
      .toBeNull()
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("mdat", new Uint8Array(16))))).toBeNull()

    const badVer = makeBox("trak", concatBytes(makeTkhd(640, 480, { version: 2 }), makeBox("mdia", makeHdlr("vide"))))
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", badVer)))).toBeNull()

    const zeroDims = makeBox("trak", concatBytes(makeTkhd(0, 480), makeBox("mdia", makeHdlr("vide"))))
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", zeroDims)))).toBeNull()

    const hugeDims = makeBox("trak", concatBytes(makeTkhd(20000, 1080), makeBox("mdia", makeHdlr("vide"))))
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", hugeDims)))).toBeNull()

    const shortTkhd = makeBox(
      "trak",
      concatBytes(makeBox("tkhd", new Uint8Array(2)), makeBox("mdia", makeHdlr("vide"))),
    )
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", shortTkhd)))).toBeNull()

    const truncTkhd = makeBox(
      "trak",
      concatBytes(makeBox("tkhd", new Uint8Array(20)), makeBox("mdia", makeHdlr("vide"))),
    )
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", truncTkhd)))).toBeNull()

    const noHdlrMdia = makeBox(
      "trak",
      concatBytes(makeTkhd(640, 480), makeBox("mdia", makeBox("free", new Uint8Array(4)))),
    )
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", noHdlrMdia)))).toBeNull()

    const badChildMdia = makeBox(
      "trak",
      concatBytes(makeTkhd(640, 480), makeBox("mdia", makeBox("free", new Uint8Array(4), { sizeZero: true }))),
    )
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", badChildMdia)))).toBeNull()

    const sizeZeroTrak = makeBox("trak", concatBytes(makeTkhd(640, 480), makeBox("mdia", makeHdlr("vide"))), {
      sizeZero: true,
    })
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", sizeZeroTrak)))).toBeNull()

    const sizeZeroChild = makeBox("trak", makeBox("tkhd", new Uint8Array(84), { sizeZero: true }))
    expect(extractMp4Dimensions(concatBytes(makeFtyp(), makeBox("moov", sizeZeroChild)))).toBeNull()
  })
})
