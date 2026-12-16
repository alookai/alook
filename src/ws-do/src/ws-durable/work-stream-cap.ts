import {
  applyWorkStreamPatch,
  clampWorkTurnBlock,
  utf8ByteLength,
  type WorkLiveTurnSnapshot,
  type WorkStreamPatch,
  type WorkTurnBlock,
} from "@alook/shared"

const LIVE_TURN_BLOCKS_MAX_BYTES = 65_536

type LiveTurnBlockMetrics = {
  totalBytes: number
  blockBytes: number[]
  toolIndexByCallId: Map<string, number>
  blocksRef: WorkTurnBlock[]
}

const liveTurnMetrics = new WeakMap<WorkLiveTurnSnapshot, LiveTurnBlockMetrics>()

function startsWithLowSurrogate(text: string): boolean {
  if (text.length === 0) return false
  const code = text.charCodeAt(0)
  return code >= 0xdc00 && code <= 0xdfff
}

function buildLiveTurnMetrics(blocks: WorkTurnBlock[]): LiveTurnBlockMetrics {
  const blockBytes = new Array<number>(blocks.length)
  const toolIndexByCallId = new Map<string, number>()
  let totalBytes = 2
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!
    const bytes = utf8ByteLength(JSON.stringify(block))
    blockBytes[i] = bytes
    totalBytes += bytes + (i > 0 ? 1 : 0)
    if (block.kind === "tool_call" && !toolIndexByCallId.has(block.callId)) {
      toolIndexByCallId.set(block.callId, i)
    }
  }
  return { totalBytes, blockBytes, toolIndexByCallId, blocksRef: blocks }
}

function getLiveTurnMetrics(snapshot: WorkLiveTurnSnapshot): LiveTurnBlockMetrics {
  const existing = liveTurnMetrics.get(snapshot)
  if (existing && existing.blocksRef === snapshot.blocks) return existing
  const built = buildLiveTurnMetrics(snapshot.blocks)
  liveTurnMetrics.set(snapshot, built)
  return built
}

function removeToolIndexAt(
  metrics: LiveTurnBlockMetrics,
  nextBlocks: readonly WorkTurnBlock[],
  block: WorkTurnBlock | undefined,
  index: number,
): void {
  if (!block || block.kind !== "tool_call") return
  if (metrics.toolIndexByCallId.get(block.callId) !== index) return
  for (let i = index + 1; i < nextBlocks.length; i += 1) {
    const candidate = nextBlocks[i]!
    if (candidate.kind === "tool_call" && candidate.callId === block.callId) {
      metrics.toolIndexByCallId.set(block.callId, i)
      return
    }
  }
  metrics.toolIndexByCallId.delete(block.callId)
}

export function applyWorkStreamBlocksWithinCap(
  snapshot: WorkLiveTurnSnapshot,
  patch: WorkStreamPatch,
): void {
  const prevBlocks = snapshot.blocks
  const metrics = getLiveTurnMetrics(snapshot)
  const prevBytes = metrics.totalBytes

  if (patch.op === "text_delta" || patch.op === "reasoning_delta") {
    const idx = Math.min(patch.blockIndex, prevBlocks.length)
    const existingBlock = prevBlocks[idx]
    const kind = patch.op === "text_delta" ? "text" : "reasoning"
    if (existingBlock && existingBlock.kind === kind) {
      if (!startsWithLowSurrogate(patch.text)) {
        const deltaBytes = utf8ByteLength(JSON.stringify(patch.text)) - 2
        const nextExactBytes = prevBytes + deltaBytes
        if (nextExactBytes > LIVE_TURN_BLOCKS_MAX_BYTES) return
        const nextBlocks = applyWorkStreamPatch(prevBlocks, patch)
        snapshot.blocks = nextBlocks
        metrics.totalBytes = nextExactBytes
        metrics.blockBytes[idx] = metrics.blockBytes[idx]! + deltaBytes
        metrics.blocksRef = nextBlocks
        return
      }
      const mergedBlock: WorkTurnBlock = { kind, text: existingBlock.text + patch.text }
      const mergedBytes = utf8ByteLength(JSON.stringify(mergedBlock))
      const nextExactBytes = prevBytes - metrics.blockBytes[idx]! + mergedBytes
      if (nextExactBytes > LIVE_TURN_BLOCKS_MAX_BYTES) return
      const nextBlocks = prevBlocks.slice()
      nextBlocks[idx] = mergedBlock
      snapshot.blocks = nextBlocks
      metrics.totalBytes = nextExactBytes
      metrics.blockBytes[idx] = mergedBytes
      metrics.blocksRef = nextBlocks
      return
    }
    if (existingBlock === undefined) {
      const addedBlock: WorkTurnBlock = { kind, text: patch.text }
      const addedBytes = utf8ByteLength(JSON.stringify(addedBlock))
      const nextExactBytes = prevBytes + addedBytes + (prevBlocks.length > 0 ? 1 : 0)
      if (nextExactBytes > LIVE_TURN_BLOCKS_MAX_BYTES) return
      const nextBlocks = applyWorkStreamPatch(prevBlocks, patch)
      snapshot.blocks = nextBlocks
      metrics.totalBytes = nextExactBytes
      metrics.blockBytes.push(addedBytes)
      metrics.blocksRef = nextBlocks
      return
    }
    const replacementBlock: WorkTurnBlock = { kind, text: patch.text }
    const replacementBytes = utf8ByteLength(JSON.stringify(replacementBlock))
    const nextExactBytes = prevBytes - metrics.blockBytes[idx]! + replacementBytes
    if (nextExactBytes > LIVE_TURN_BLOCKS_MAX_BYTES) return
    const nextBlocks = prevBlocks.slice()
    nextBlocks[idx] = replacementBlock
    snapshot.blocks = nextBlocks
    removeToolIndexAt(metrics, nextBlocks, existingBlock, idx)
    metrics.totalBytes = nextExactBytes
    metrics.blockBytes[idx] = replacementBytes
    metrics.blocksRef = nextBlocks
    return
  }

  const clamped = clampWorkTurnBlock(patch.block)
  const newBlockBytes = utf8ByteLength(JSON.stringify(clamped))
  const existingByCall = metrics.toolIndexByCallId.get(clamped.callId)
  const idx = Math.min(patch.blockIndex, prevBlocks.length)
  const targetIdx = existingByCall !== undefined ? existingByCall : idx
  const isReplace = targetIdx < prevBlocks.length
  const nextExactBytes = isReplace
    ? prevBytes - metrics.blockBytes[targetIdx]! + newBlockBytes
    : prevBytes + newBlockBytes + (prevBlocks.length > 0 ? 1 : 0)
  if (nextExactBytes > LIVE_TURN_BLOCKS_MAX_BYTES) return

  const nextBlocks = prevBlocks.slice()
  if (isReplace) {
    const replacedBlock = prevBlocks[targetIdx]
    nextBlocks[targetIdx] = clamped
    if (!replacedBlock || replacedBlock.kind !== "tool_call" || replacedBlock.callId !== clamped.callId) {
      removeToolIndexAt(metrics, nextBlocks, replacedBlock, targetIdx)
    }
    metrics.blockBytes[targetIdx] = newBlockBytes
  } else {
    nextBlocks.push(clamped)
    metrics.blockBytes.push(newBlockBytes)
  }
  metrics.toolIndexByCallId.set(clamped.callId, targetIdx)
  metrics.totalBytes = nextExactBytes
  metrics.blocksRef = nextBlocks
  snapshot.blocks = nextBlocks
}
