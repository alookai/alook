import {
  applyWorkStreamPatch,
  utf8ByteLength,
  type WorkLiveTurnSnapshot,
  type WorkStreamPatch,
} from "@alook/shared"

const LIVE_TURN_BLOCKS_MAX_BYTES = 65_536

const liveTurnBlockBytes = new WeakMap<WorkLiveTurnSnapshot, number>()

function startsWithLowSurrogate(text: string): boolean {
  if (text.length === 0) return false
  const code = text.charCodeAt(0)
  return code >= 0xdc00 && code <= 0xdfff
}

export function applyWorkStreamBlocksWithinCap(
  snapshot: WorkLiveTurnSnapshot,
  patch: WorkStreamPatch,
): void {
  const prevBlocks = snapshot.blocks
  const prevBytes =
    liveTurnBlockBytes.get(snapshot)
    ?? (prevBlocks.length === 0 ? 2 : utf8ByteLength(JSON.stringify(prevBlocks)))

  if (patch.op === "text_delta" || patch.op === "reasoning_delta") {
    const idx = Math.min(patch.blockIndex, prevBlocks.length)
    const existingBlock = prevBlocks[idx]
    const kind = patch.op === "text_delta" ? "text" : "reasoning"
    if (existingBlock && existingBlock.kind === kind && !startsWithLowSurrogate(patch.text)) {
      const nextExactBytes = prevBytes + (utf8ByteLength(JSON.stringify(patch.text)) - 2)
      if (nextExactBytes > LIVE_TURN_BLOCKS_MAX_BYTES) return
      snapshot.blocks = applyWorkStreamPatch(prevBlocks, patch)
      liveTurnBlockBytes.set(snapshot, nextExactBytes)
      return
    }
    if (existingBlock === undefined) {
      const addedBlock = { kind, text: patch.text }
      const nextExactBytes = prevBytes + utf8ByteLength(JSON.stringify(addedBlock)) + (prevBlocks.length > 0 ? 1 : 0)
      if (nextExactBytes > LIVE_TURN_BLOCKS_MAX_BYTES) return
      snapshot.blocks = applyWorkStreamPatch(prevBlocks, patch)
      liveTurnBlockBytes.set(snapshot, nextExactBytes)
      return
    }
  }

  const nextBlocks = applyWorkStreamPatch(prevBlocks, patch)
  const exactBytes = utf8ByteLength(JSON.stringify(nextBlocks))
  if (exactBytes <= LIVE_TURN_BLOCKS_MAX_BYTES) {
    snapshot.blocks = nextBlocks
    liveTurnBlockBytes.set(snapshot, exactBytes)
  }
}
