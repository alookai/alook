export interface Mp4FaststartResult {
  bytes: Uint8Array
  relocated: boolean
}

interface IsoBox {
  type: string
  offset: number
  size: number
  headerSize: number
  extendsToEof: boolean
}

const MAX_TOP_LEVEL_BOXES = 512
const MAX_TRAVERSAL_BOXES = 8192
const MAX_TRAVERSAL_DEPTH = 12
const UINT32_MAX = 0xffffffff
const UINT64_MAX = 0xffffffffffffffffn
const TWO_POW_32 = 4294967296

// Only container boxes on the stco/co64 path inside moov are descended into.
const MOOV_CONTAINER_TYPES = new Set(["moov", "trak", "mdia", "minf", "stbl"])
// Top-level or moov-child boxes carrying file offsets not updated by stco/co64 patching.
const UNSAFE_TOP_LEVEL_TYPES = new Set(["moof", "mfra", "sidx", "ssix", "meta"])
const UNSAFE_MOOV_CHILD_TYPES = new Set(["mvex", "saio", "iloc"])

function readFourCc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  )
}

function readBoxHeader(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  limit: number,
): IsoBox | null {
  if (offset < 0 || offset + 8 > limit) return null
  const rawSize = view.getUint32(offset, false)
  const type = readFourCc(bytes, offset + 4)

  if (rawSize === 1) {
    if (offset + 16 > limit) return null
    const hi = view.getUint32(offset + 8, false)
    const lo = view.getUint32(offset + 12, false)
    const size = hi * TWO_POW_32 + lo
    if (!Number.isSafeInteger(size) || size < 16 || offset + size > limit) return null
    return { type, offset, size, headerSize: 16, extendsToEof: false }
  }

  if (rawSize === 0) {
    const size = limit - offset
    if (size < 8) return null
    return { type, offset, size, headerSize: 8, extendsToEof: true }
  }

  if (rawSize < 8 || offset + rawSize > limit) return null
  return { type, offset, size: rawSize, headerSize: 8, extendsToEof: false }
}

function parseTopLevelBoxes(bytes: Uint8Array, view: DataView): IsoBox[] | null {
  const boxes: IsoBox[] = []
  let offset = 0
  while (offset < bytes.byteLength) {
    if (boxes.length >= MAX_TOP_LEVEL_BOXES) return null
    const box = readBoxHeader(bytes, view, offset, bytes.byteLength)
    if (!box) return null
    boxes.push(box)
    offset += box.size
    if (box.extendsToEof) break
  }
  return offset === bytes.byteLength ? boxes : null
}

function patchStcoBox(
  view: DataView,
  payloadStart: number,
  boxEnd: number,
  insertOffset: number,
  moovOffset: number,
  delta: number,
  fileSize: number,
): boolean {
  if (payloadStart + 8 > boxEnd) return false
  const entryCount = view.getUint32(payloadStart + 4, false)
  const tableEnd = payloadStart + 8 + entryCount * 4
  if (!Number.isSafeInteger(tableEnd) || tableEnd > boxEnd) return false

  for (let i = 0; i < entryCount; i += 1) {
    const pos = payloadStart + 8 + i * 4
    const oldOffset = view.getUint32(pos, false)
    if (oldOffset < insertOffset || oldOffset >= fileSize) return false
    if (oldOffset >= moovOffset && oldOffset < moovOffset + delta) return false
    if (oldOffset < moovOffset) {
      const nextOffset = oldOffset + delta
      if (nextOffset > UINT32_MAX) return false
      view.setUint32(pos, nextOffset, false)
    }
  }
  return true
}

function patchCo64Box(
  view: DataView,
  payloadStart: number,
  boxEnd: number,
  insertOffset: number,
  moovOffset: number,
  delta: number,
  fileSize: number,
): boolean {
  if (payloadStart + 8 > boxEnd) return false
  const entryCount = view.getUint32(payloadStart + 4, false)
  const tableEnd = payloadStart + 8 + entryCount * 8
  if (!Number.isSafeInteger(tableEnd) || tableEnd > boxEnd) return false

  const insertBig = BigInt(insertOffset)
  const moovStartBig = BigInt(moovOffset)
  const deltaBig = BigInt(delta)
  const moovEndBig = moovStartBig + deltaBig
  const fileSizeBig = BigInt(fileSize)

  for (let i = 0; i < entryCount; i += 1) {
    const pos = payloadStart + 8 + i * 8
    const oldOffset = view.getBigUint64(pos, false)
    if (oldOffset < insertBig || oldOffset >= fileSizeBig) return false
    if (oldOffset >= moovStartBig && oldOffset < moovEndBig) return false
    if (oldOffset < moovStartBig) {
      const nextOffset = oldOffset + deltaBig
      if (nextOffset > UINT64_MAX) return false
      view.setBigUint64(pos, nextOffset, false)
    }
  }
  return true
}

/** @internal Exported for overflow unit testing without allocating >4 GiB fixtures. */
export function patchMoovChunkOffsets(
  moovBytes: Uint8Array,
  moovHeaderSize: number,
  insertOffset: number,
  moovOffset: number,
  delta: number,
  fileSize: number,
): boolean {
  const view = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength)
  let visited = 0
  let chunkTables = 0

  const walk = (start: number, end: number, depth: number): boolean => {
    if (depth > MAX_TRAVERSAL_DEPTH) return false
    let pos = start
    while (pos < end) {
      visited += 1
      if (visited > MAX_TRAVERSAL_BOXES) return false
      const box = readBoxHeader(moovBytes, view, pos, end)
      if (!box || box.extendsToEof) return false
      const payloadStart = box.offset + box.headerSize
      const boxEnd = box.offset + box.size

      if (UNSAFE_MOOV_CHILD_TYPES.has(box.type)) return false

      if (box.type === "stco") {
        if (!patchStcoBox(view, payloadStart, boxEnd, insertOffset, moovOffset, delta, fileSize)) {
          return false
        }
        chunkTables += 1
      } else if (box.type === "co64") {
        if (!patchCo64Box(view, payloadStart, boxEnd, insertOffset, moovOffset, delta, fileSize)) {
          return false
        }
        chunkTables += 1
      } else if (MOOV_CONTAINER_TYPES.has(box.type)) {
        if (!walk(payloadStart, boxEnd, depth + 1)) return false
      }

      pos = boxEnd
    }
    return pos === end
  }

  return walk(moovHeaderSize, moovBytes.byteLength, 1) && chunkTables > 0
}

/**
 * Losslessly relocates an ISO BMFF (MP4/MOV) `moov` atom ahead of `mdat` so
 * browsers can parse metadata and start playback on the first Range request.
 * Returns `{ bytes, relocated: false }` with zero copying when the input is
 * already faststart, fragmented (`mvex`), non-MP4, or malformed.
 */
export function relocateMp4MoovToFront(bytes: Uint8Array): Mp4FaststartResult {
  if (bytes.byteLength < 24) return { bytes, relocated: false }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const boxes = parseTopLevelBoxes(bytes, view)
  if (!boxes || boxes.length < 3 || boxes[0]!.type !== "ftyp") {
    return { bytes, relocated: false }
  }

  let moov: IsoBox | null = null
  let firstMdat: IsoBox | null = null
  for (const box of boxes) {
    if (UNSAFE_TOP_LEVEL_TYPES.has(box.type)) return { bytes, relocated: false }
    if (box.type === "moov") {
      if (moov) return { bytes, relocated: false }
      moov = box
    } else if (box.type === "mdat" && !firstMdat) {
      firstMdat = box
    }
  }
  if (!moov || !firstMdat || moov.offset < firstMdat.offset) {
    return { bytes, relocated: false }
  }

  // If moov used size=0 (extends-to-EOF), moving it before mdat requires an explicit 32-bit size.
  if (moov.extendsToEof && moov.size > UINT32_MAX) {
    return { bytes, relocated: false }
  }

  const insertOffset = boxes[0]!.offset + boxes[0]!.size
  const moovCopy = bytes.slice(moov.offset, moov.offset + moov.size)
  if (moov.extendsToEof) {
    new DataView(moovCopy.buffer, moovCopy.byteOffset, moovCopy.byteLength).setUint32(
      0,
      moov.size,
      false,
    )
  }

  const patched = patchMoovChunkOffsets(
    moovCopy,
    moov.headerSize,
    insertOffset,
    moov.offset,
    moov.size,
    bytes.byteLength,
  )
  if (!patched) return { bytes, relocated: false }

  const out = new Uint8Array(bytes.byteLength)
  out.set(bytes.subarray(0, insertOffset), 0)
  out.set(moovCopy, insertOffset)
  out.set(bytes.subarray(insertOffset, moov.offset), insertOffset + moov.size)
  const trailingStart = moov.offset + moov.size
  if (trailingStart < bytes.byteLength) {
    out.set(bytes.subarray(trailingStart), trailingStart)
  }
  return { bytes: out, relocated: true }
}
