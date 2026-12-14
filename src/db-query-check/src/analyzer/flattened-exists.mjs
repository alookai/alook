import {
  cursorReplacements,
  insideNestedSubroutine,
} from './correlated-exists-loops.mjs'
import {
  isMultiIndexOrProbeCorrelated,
  isSemiJoinCorrelated,
} from './flattened-exists-correlation.mjs'
import {
  PROBE_OPCODES,
  READ_CURSOR_OPCODES,
  collectSemiJoinInCursors,
  detectMultiIndexOrSemiJoins,
  findCompanionDeferredSeekCursor,
  findRightJoinSubroutineRanges,
  isCursorProjectedInBody,
  isLeftJoinAtMissOffset,
  matchSemiJoinEarlyExit,
  missReachesOffsetWithoutDecr,
  parsePlanScanRows,
  probeSourceKey,
} from './flattened-exists-taint.mjs'

const FLATTENED_EXISTS_PLAN_RE = /^(?:SEARCH|SCAN)\b.*\bEXISTS\b/
const MULTI_INDEX_OR_PLAN_RE = /^MULTI-INDEX OR\b/

export function hasFlattenedExistsPlan(plan) {
  return Array.isArray(plan) && plan.some(
    row => FLATTENED_EXISTS_PLAN_RE.test(row.detail) || MULTI_INDEX_OR_PLAN_RE.test(row.detail),
  )
}

export function buildFlattenedExistsContext(bytecode, roots, plan, ranges, addrMapByProgram) {
  const planRows = parsePlanScanRows(plan)
  const existsRows = planRows.filter(row => row.isExists)
  const hasMultiIndexOr = Array.isArray(plan) && plan.some(row => MULTI_INDEX_OR_PLAN_RE.test(row.detail))
  if (!existsRows.length && !hasMultiIndexOr) return null

  const planRowsByBucket = new Map()
  for (const row of planRows) {
    const bucketKey = `${row.scope}:${row.sourceKey}`
    if (!planRowsByBucket.has(bucketKey)) planRowsByBucket.set(bucketKey, [])
    planRowsByBucket.get(bucketKey).push(row)
  }

  const firstSubprogram = bytecode.findIndex((row, idx) => idx > 0 && row.addr === 0)
  const mainEnd = firstSubprogram >= 0 ? firstSubprogram : bytecode.length
  const addrToOffset = addrMapByProgram.get(0)
  const rightJoinRanges = findRightJoinSubroutineRanges(bytecode, ranges, mainEnd)
  const effectiveRanges = ranges.filter(r => !rightJoinRanges.has(r))
  const rangeByStart = new Map(effectiveRanges.map(r => [r.start, r]))
  const rangeByEnd = new Map(effectiveRanges.map(r => [r.end, r]))

  let cursors = new Map()
  const cursorStack = []
  const probes = []
  for (let i = 0; i < mainEnd; i++) {
    const op = bytecode[i]
    if (op.opcode === 'BeginSubrtn' && rangeByStart.has(i)) {
      cursorStack.push(new Map(cursors))
      continue
    }
    if (rangeByEnd.has(i) && cursorStack.length > 0) {
      cursors = cursorStack.pop()
      continue
    }
    if (READ_CURSOR_OPCODES.has(op.opcode)) {
      const source = op.p3 === 0 ? roots.get(op.p2) : undefined
      if (source) cursors.set(op.p1, source)
      else cursors.delete(op.p1)
      continue
    }
    if (op.opcode === 'OpenWrite' || cursorReplacements.includes(op.opcode)) {
      cursors.delete(op.p1)
      continue
    }
    if (!PROBE_OPCODES.has(op.opcode)) continue
    const source = cursors.get(op.p1)
    if (!source) continue
    const missOffset = addrToOffset?.get(op.p2)
    const sourceKey = probeSourceKey(bytecode, i, source, op.opcode, op, missOffset, mainEnd, addrToOffset)
    if (!sourceKey) continue
    const companionTableCursor = findCompanionDeferredSeekCursor(bytecode, i, op.p1, source, cursors, missOffset, mainEnd)
    const probe = {
      offset: i,
      addr: op.addr,
      scope: cursorStack.length > 0 ? 'sub' : 'main',
      cursor: op.p1,
      companionTableCursor,
      isCovering: companionTableCursor === undefined,
      opcode: op.opcode,
      missAddr: op.p2,
      source,
      sourceKey,
    }
    const rawSemiJoin = missOffset !== undefined && !isLeftJoinAtMissOffset(bytecode, missOffset, probe.cursor, companionTableCursor)
      ? matchSemiJoinEarlyExit(bytecode, probe, missOffset)
      : null
    const semiJoin = rawSemiJoin && !isLeftJoinAtMissOffset(bytecode, rawSemiJoin.effectiveMissOffset, probe.cursor, companionTableCursor)
      ? rawSemiJoin
      : null
    probe.semiJoin = semiJoin
    probe.isProjected = semiJoin ? isCursorProjectedInBody(bytecode, probe, semiJoin.earlyExitGotoOffset) : false
    probes.push(probe)
  }

  const probesByBucket = new Map()
  for (const probe of probes) {
    const bucketKey = `${probe.scope}:${probe.sourceKey}`
    if (!probesByBucket.has(bucketKey)) probesByBucket.set(bucketKey, [])
    probesByBucket.get(bucketKey).push(probe)
  }

  const existsProbeByOffset = new Map()
  for (const [bucketKey, eqpList] of planRowsByBucket) {
    if (!eqpList.some(row => row.isExists)) continue
    const vdbeList = probesByBucket.get(bucketKey) ?? []
    const exactAligned = vdbeList.length === eqpList.length
      && eqpList.every((row, idx) => !row.isExists || vdbeList[idx].semiJoin !== null)
    if (exactAligned) {
      for (let idx = 0; idx < vdbeList.length; idx++) {
        if (eqpList[idx].isExists) {
          existsProbeByOffset.set(vdbeList[idx].offset, vdbeList[idx])
        }
      }
      continue
    }
    const structural = vdbeList.filter(probe => probe.semiJoin !== null)
    const remaining = [...structural]
    for (const eqpRow of eqpList.filter(row => row.isExists)) {
      if (!remaining.length) break
      let bestIdx = 0
      let bestRank = Infinity
      for (let idx = 0; idx < remaining.length; idx++) {
        const cand = remaining[idx]
        const projectedPenalty = cand.isProjected ? 100 : 0
        const coverPenalty = cand.isCovering === eqpRow.isCovering ? 0 : 10
        const namePenalty = eqpRow.tableOrAlias && cand.source.tbl_name === eqpRow.tableOrAlias ? 0 : 1
        const rank = projectedPenalty + coverPenalty + namePenalty
        const best = remaining[bestIdx]
        if (rank < bestRank || (rank === bestRank && cand.missAddr === best.missAddr && cand.offset > best.offset)) {
          bestRank = rank
          bestIdx = idx
        }
      }
      const [chosen] = remaining.splice(bestIdx, 1)
      existsProbeByOffset.set(chosen.offset, chosen)
    }
  }

  if (hasMultiIndexOr) {
    for (const multiProbe of detectMultiIndexOrSemiJoins(bytecode, probes, mainEnd, addrToOffset)) {
      if (!existsProbeByOffset.has(multiProbe.offset)) {
        existsProbeByOffset.set(multiProbe.offset, multiProbe)
      }
    }
  }

  if (!existsProbeByOffset.size) return null
  return { existsProbeByOffset, mainEnd, effectiveRanges }
}

function segMissReachesLoopStep(bytecode, seg, missOffset, loop, addrToOffset, nonUniqueLoopStepOffsets, semiJoinInCursors) {
  if (!seg.isGosub) {
    if (missOffset > loop.stepOffset) return false
    return missReachesOffsetWithoutDecr(bytecode, missOffset, loop.stepOffset, loop.cursor, addrToOffset, nonUniqueLoopStepOffsets, semiJoinInCursors)
  }
  if (missOffset > seg.end) return false
  const endOp = bytecode[seg.end]
  if (!endOp || endOp.opcode !== 'Return' || (endOp.p3 !== 0 && endOp.p3 !== 1)) return false
  if (!missReachesOffsetWithoutDecr(bytecode, missOffset, seg.end, loop.cursor, addrToOffset, nonUniqueLoopStepOffsets, semiJoinInCursors)) {
    return false
  }
  let curSeg = seg
  const visitedSegs = new Set()
  while (curSeg?.isGosub && !visitedSegs.has(curSeg)) {
    visitedSegs.add(curSeg)
    const nextTarget = curSeg.callerSeg?.isGosub ? curSeg.callerSeg.end : loop.stepOffset
    if (!missReachesOffsetWithoutDecr(bytecode, curSeg.callOffset + 1, nextTarget, loop.cursor, addrToOffset, nonUniqueLoopStepOffsets, semiJoinInCursors)) {
      return false
    }
    curSeg = curSeg.callerSeg
  }
  return true
}

export function collectFlattenedExistsInLoop({
  bytecode,
  loop,
  segments,
  ranges,
  programStart,
  addrToOffset,
  flattenedContext,
  nonUniqueLoopStepOffsets,
}) {
  if (!flattenedContext || programStart !== 0) return []
  const effectiveRanges = flattenedContext.effectiveRanges ?? ranges
  const hits = []
  for (const seg of segments) {
    let skipOnceUntil = -1
    for (let i = seg.start; i < seg.end; i++) {
      if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, effectiveRanges)) continue
      const op = bytecode[i]
      if (op.addr < skipOnceUntil) continue
      if (op.opcode === 'Once' && op.p2 > op.addr && op.p2 <= bytecode[seg.end].addr) {
        skipOnceUntil = op.p2
        continue
      }
      const probe = flattenedContext.existsProbeByOffset.get(i)
      if (!probe || !probe.semiJoin) continue
      if (probe.cursor === loop.cursor || probe.cursor === loop.companionTableCursor) continue
      const missOffset = probe.semiJoin.effectiveMissOffset ?? addrToOffset.get(probe.missAddr)
      if (missOffset === undefined || missOffset <= i) continue
      const semiJoinInCursors = collectSemiJoinInCursors(bytecode, probe, missOffset, probe.semiJoin.earlyExitGotoOffset)
      if (semiJoinInCursors.has(loop.cursor)) continue
      if (!segMissReachesLoopStep(bytecode, seg, missOffset, loop, addrToOffset, nonUniqueLoopStepOffsets, semiJoinInCursors)) continue
      const correlated = probe.multiOrBranches
        ? isMultiIndexOrProbeCorrelated(bytecode, programStart, flattenedContext.mainEnd, probe, loop.cursor, effectiveRanges, addrToOffset)
        : isSemiJoinCorrelated(
            bytecode,
            programStart,
            flattenedContext.mainEnd,
            probe,
            loop.cursor,
            missOffset,
            semiJoinInCursors,
            probe.companionTableCursor,
            probe.semiJoin.innerStepOffset,
            probe.semiJoin.earlyExitGotoOffset,
            effectiveRanges,
            addrToOffset,
          )
      hits.push({
        seekOffset: i,
        seekAddr: probe.addr,
        table: probe.source.tbl_name,
        index: probe.source.type === 'index' ? probe.source.name : null,
        correlated,
      })
    }
  }
  return hits
}
