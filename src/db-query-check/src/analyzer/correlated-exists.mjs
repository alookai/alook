import {
  buildFlattenedExistsContext,
  collectFlattenedExistsInLoop,
  hasFlattenedExistsPlan,
} from './flattened-exists.mjs'
import {
  buildProgramAddrMap,
  controlTransferOpcodes,
  cursorReplacements,
  findCoroutinesAndConsumers,
  findEphemeralScanLoops,
  findIndexLoops,
  findPersistedScanLoops,
  findSorterScanLoops,
  findSubroutineRanges,
  indexCursorOpens,
  insideNestedSubroutine,
  isUniqueExactSeek,
  programBoundsForOffset,
} from './correlated-exists-loops.mjs'

export {
  cursorReplacements,
  findIndexLoops,
  findSubroutineRanges,
  indexCursorOpens,
  insideNestedSubroutine,
  isUniqueExactSeek,
}
export {
  CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
  evaluateCorrelatedExistsRatchet,
  loadCorrelatedExistsRatchet,
} from './correlated-exists-ratchet.mjs'

const MAX_CORRELATED_EXISTS_STREAM_LIMIT = 200

function isOnceGuardedSubroutine(bytecode, range, programStart, programEnd) {
  const firstOp = bytecode.slice(range.start + 1, range.end).find(op => op.opcode !== 'Noop')
  if (firstOp?.opcode === 'Once' && firstOp.p2 === range.endAddr) return true
  const gosubSites = []
  for (let i = programStart; i < programEnd; i++) {
    if (bytecode[i].opcode === 'Gosub' && bytecode[i].p2 === range.entryAddr) gosubSites.push(i)
  }
  return gosubSites.length > 0 && gosubSites.every(site => bytecode[site - 1]?.opcode === 'Once')
}

function inspectExistsSubroutine(bytecode, range, roots, ranges, addrToOffset) {
  const zeroInitRegs = new Set()
  const oneLimitRegs = new Set()
  const tables = new Set()
  const ifPosEndRegs = new Set()
  const abortFlagCandidates = new Set()
  let hasTableAccess = false
  let setsResultOne = false
  let hasLimitExit = false
  let sawAccess = false

  for (let i = range.start + 1; i < range.end; i++) {
    const op = bytecode[i]
    if (indexCursorOpens.includes(op.opcode) && op.p3 === 0 && roots.has(op.p2)) {
      hasTableAccess = true
      tables.add(roots.get(op.p2).tbl_name)
    }
    if (insideNestedSubroutine(i, range.start, range.end, ranges)) continue
    if (op.opcode === 'IfPos' && op.p2 === range.endAddr) {
      ifPosEndRegs.add(op.p1)
    }
    if (indexCursorOpens.includes(op.opcode) || ['SeekGE', 'SeekGT', 'SeekLE', 'SeekLT', 'SeekRowid', 'Rewind', 'Last'].includes(op.opcode)) {
      sawAccess = true
    }
    if (!sawAccess && op.opcode === 'Integer') {
      if (op.p1 === 0) zeroInitRegs.add(op.p2)
      else if (op.p1 === 1) oneLimitRegs.add(op.p2)
    }
    if (sawAccess && op.opcode === 'Integer' && op.p1 === 1 && zeroInitRegs.has(op.p2)) {
      setsResultOne = true
    }
    if (op.opcode === 'DecrJumpZero' && oneLimitRegs.has(op.p1)) {
      if (op.p2 === range.endAddr) {
        hasLimitExit = true
      } else {
        const abortOffset = addrToOffset?.get(op.p2)
        if (
          abortOffset !== undefined
          && abortOffset > range.start
          && abortOffset < range.end
          && bytecode[abortOffset]?.opcode === 'Integer'
          && bytecode[abortOffset].p1 === 1
          && bytecode[abortOffset + 1]?.opcode === 'Return'
          && bytecode[abortOffset + 1].p3 === 0
        ) {
          abortFlagCandidates.add(bytecode[abortOffset].p2)
        }
      }
    }
  }

  if (!hasLimitExit) {
    for (const reg of abortFlagCandidates) {
      if (ifPosEndRegs.has(reg)) {
        hasLimitExit = true
        break
      }
    }
  }

  if (!hasTableAccess || !setsResultOne || !hasLimitExit) return null
  return { tables: [...tables].sort() }
}

function findGosubBodyRange(bytecode, programEnd, retReg, targetAddr, rangeByStart, addrToOffset) {
  const start = addrToOffset.get(targetAddr) ?? -1
  if (start < 0 || bytecode[start].opcode === 'BeginSubrtn') return null
  if (start > 0 && bytecode[start - 1]?.opcode === 'BeginSubrtn' && bytecode[start - 1].p2 === retReg) {
    const sub = rangeByStart.get(start - 1)
    if (sub && sub.entryAddr === targetAddr) {
      const firstOp = bytecode.slice(sub.start + 1, sub.end).find(op => op.opcode !== 'Noop')
      if (firstOp?.opcode === 'Once' && firstOp.p2 === sub.endAddr) return null
      return { start, end: sub.end }
    }
  }

  const leadsToOwnReturn = (fromIdx) => {
    for (let j = fromIdx; j < programEnd; j++) {
      const op = bytecode[j]
      if (op.opcode === 'BeginSubrtn') {
        const sub = rangeByStart.get(j)
        if (sub) j = sub.end
        continue
      }
      if (op.opcode === 'InitCoroutine' && op.p2 > op.addr) {
        const jumpOff = addrToOffset.get(op.p2)
        if (jumpOff !== undefined && jumpOff > j) {
          j = jumpOff - 1
          continue
        }
      }
      if (op.opcode === 'Halt' || op.opcode === 'EndCoroutine') return false
      if (op.opcode === 'Return' && op.p3 === 0) {
        if (op.p1 !== retReg) {
          if (op.p2 > 0 && (addrToOffset.get(op.p2) ?? -1) >= start) continue
          return false
        }
        return true
      }
    }
    return false
  }

  let maxReach = start
  const considerTarget = (target, currentOffset) => {
    if (target <= 0) return
    const targetOffset = addrToOffset.get(target)
    if (targetOffset !== undefined && targetOffset > currentOffset && targetOffset > maxReach && leadsToOwnReturn(targetOffset)) {
      maxReach = targetOffset
    }
  }

  for (let end = start; end < programEnd; end++) {
    const op = bytecode[end]
    if (op.opcode === 'BeginSubrtn') {
      const sub = rangeByStart.get(end)
      if (sub) end = sub.end
      continue
    }
    if (op.opcode === 'InitCoroutine' && op.p2 > op.addr) {
      const jumpOff = addrToOffset.get(op.p2)
      if (jumpOff !== undefined && jumpOff > end) {
        end = jumpOff - 1
        continue
      }
    }
    if (op.opcode === 'Halt' || op.opcode === 'EndCoroutine') return null
    if (op.opcode === 'Return' && op.p3 === 0) {
      if (op.p1 !== retReg) {
        if (op.p2 > 0 && (addrToOffset.get(op.p2) ?? -1) >= start) continue
        return null
      }
      if (end >= maxReach) return { start, end }
      continue
    }
    if (op.opcode === 'Jump') {
      considerTarget(op.p1, end)
      considerTarget(op.p2, end)
      considerTarget(op.p3, end)
    } else if (op.opcode !== 'Gosub' && controlTransferOpcodes.has(op.opcode)) {
      considerTarget(op.p2, end)
    }
  }
  return null
}

function collectLoopBodySegments(bytecode, loop, ranges, rangeByStart, programEnd, addrToOffset) {
  const segments = [{
    start: loop.offset + 1,
    end: loop.stepOffset,
    outerStart: loop.offset,
    outerEnd: loop.stepOffset,
    isGosub: false,
  }]
  const visitedGosubTargets = new Set()

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const seg = segments[segIdx]
    for (let i = seg.start; i < seg.end; i++) {
      if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
      const op = bytecode[i]
      if (op.opcode !== 'Gosub') continue
      if (bytecode[i - 1]?.opcode === 'Once') continue
      const key = `${op.p1}:${op.p2}`
      if (visitedGosubTargets.has(key)) continue
      visitedGosubTargets.add(key)
      const body = findGosubBodyRange(bytecode, programEnd, op.p1, op.p2, rangeByStart, addrToOffset)
      if (body) {
        segments.push({
          start: body.start,
          end: body.end,
          outerStart: body.start - 1,
          outerEnd: body.end,
          isGosub: true,
          retReg: op.p1,
          callOffset: i,
          callerSeg: seg,
        })
      }
    }
  }
  return segments
}

function resolvePositiveLimitRegister(
  bytecode,
  programStart,
  programEnd,
  loopOffset,
  ranges,
  coroutineRanges,
  register,
  params,
  maxStreamLimit = MAX_CORRELATED_EXISTS_STREAM_LIMIT,
) {
  const initTarget = bytecode[programStart]?.opcode === 'Init' ? bytecode[programStart].p2 : -1
  const epilogueStart = initTarget > 0
    ? bytecode.findIndex((row, idx) => idx > programStart && idx < programEnd && row.addr === initTarget)
    : -1
  const enclosingSub = ranges.findLast(r => loopOffset > r.start && loopOffset < r.end) ?? null
  const enclosingCoros = coroutineRanges.filter(c => loopOffset >= c.entryOffset && loopOffset <= c.endOffset)
  const skipOffset = idx => (
    ranges.some(r => r !== enclosingSub && !(enclosingSub && r.start < enclosingSub.start && r.end > enclosingSub.end) && idx >= r.start && idx <= r.end)
    || coroutineRanges.some(c => !enclosingCoros.includes(c) && idx >= c.entryOffset && idx <= c.endOffset)
  )

  const searchBackward = (from, to, reg) => {
    for (let i = from; i >= to; i--) {
      if (skipOffset(i)) continue
      const op = bytecode[i]
      if (op.opcode === 'Integer' && op.p2 === reg) return { value: op.p1 }
      if (op.opcode === 'Int64' && op.p2 === reg) {
        const parsed = Number(op.p4)
        return { value: Number.isSafeInteger(parsed) ? parsed : undefined }
      }
      if (op.opcode === 'Variable' && op.p2 === reg) return { value: params[op.p1 - 1] }
      if ((op.opcode === 'Copy' || op.opcode === 'SCopy') && op.p2 === reg) return { alias: op.p1 }
    }
    return null
  }

  let currentReg = register
  const seen = new Set()
  while (!seen.has(currentReg)) {
    seen.add(currentReg)
    const found = searchBackward(loopOffset, programStart, currentReg)
      ?? (epilogueStart > 0 ? searchBackward(programEnd - 1, epilogueStart, currentReg) : null)
    if (!found) return undefined
    if ('value' in found) {
      return Number.isSafeInteger(found.value) && found.value >= 1 && found.value <= maxStreamLimit
        ? found.value
        : undefined
    }
    currentReg = found.alias
  }
  return undefined
}

function hasUnconditionalPathTo(bytecode, seg, afterOffset, targetOffset, ranges) {
  const targetAddr = bytecode[targetOffset].addr
  for (let i = afterOffset + 1; i < targetOffset; i++) {
    if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
    const op = bytecode[i]
    if (op.opcode === 'Gosub' || op.opcode === 'Return' || op.opcode === 'Halt' || op.opcode === 'EndCoroutine') {
      return false
    }
    if (op.opcode === 'Jump') {
      if (
        op.p1 > targetAddr || op.p1 <= op.addr
        || op.p2 > targetAddr || op.p2 <= op.addr
        || op.p3 > targetAddr || op.p3 <= op.addr
      ) {
        return false
      }
      continue
    }
    if (op.opcode === 'Yield') {
      if (op.p2 > 0 && (op.p2 > targetAddr || op.p2 <= op.addr)) return false
      continue
    }
    if (controlTransferOpcodes.has(op.opcode) && op.p2 > 0 && (op.p2 > targetAddr || op.p2 <= op.addr)) {
      return false
    }
  }
  return true
}

function gosubDecrExitsLoop(bytecode, loop, seg, decrOp, ranges, addrToOffset) {
  const stepAddr = bytecode[loop.stepOffset].addr
  const segEndAddr = bytecode[seg.end].addr
  if (decrOp.p2 > stepAddr && decrOp.p2 > segEndAddr) return true
  const abortOffset = addrToOffset.get(decrOp.p2)
  if (abortOffset === undefined) return false
  const setFlag = bytecode[abortOffset]
  const retOp = bytecode[abortOffset + 1]
  if (
    setFlag?.opcode !== 'Integer'
    || setFlag.p1 !== 1
    || retOp?.opcode !== 'Return'
    || retOp.p1 !== seg.retReg
    || retOp.p3 !== 0
  ) {
    return false
  }
  const abortFlagReg = setFlag.p2
  const callerSeg = seg.callerSeg
  if (!callerSeg || callerSeg.isGosub) return false
  for (let i = seg.callOffset + 1; i < callerSeg.end; i++) {
    if (insideNestedSubroutine(i, callerSeg.outerStart, callerSeg.outerEnd, ranges)) continue
    const op = bytecode[i]
    if (op.opcode === 'IfPos' && op.p1 === abortFlagReg && op.p2 > stepAddr) {
      return hasUnconditionalPathTo(bytecode, callerSeg, seg.callOffset, i, ranges)
    }
  }
  return false
}

function offsetHasBoundedStreamLimit(bytecode, loop, seg, afterOffset, ranges, coroutineRanges, programStart, programEnd, params, addrToOffset, maxStreamLimit) {
  const stepAddr = bytecode[loop.stepOffset].addr
  for (let i = afterOffset + 1; i < seg.end; i++) {
    if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
    const op = bytecode[i]
    if (op.opcode !== 'DecrJumpZero') continue
    const exitsLoop = seg.isGosub
      ? gosubDecrExitsLoop(bytecode, loop, seg, op, ranges, addrToOffset)
      : op.p2 > stepAddr
    if (!exitsLoop) continue
    const limit = resolvePositiveLimitRegister(bytecode, programStart, programEnd, loop.offset, ranges, coroutineRanges, op.p1, params, maxStreamLimit)
    if (limit !== undefined && hasUnconditionalPathTo(bytecode, seg, afterOffset, i, ranges)) {
      return true
    }
  }
  return false
}

function offsetHasUnconditionalEarlyExit(bytecode, loop, seg, afterOffset, ranges) {
  if (seg.isGosub) return false
  const stepAddr = bytecode[loop.stepOffset].addr
  for (let i = afterOffset + 1; i < seg.end; i++) {
    if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
    const op = bytecode[i]
    if (op.opcode === 'Halt' || (op.opcode === 'Goto' && op.p2 > stepAddr)) {
      return hasUnconditionalPathTo(bytecode, seg, afterOffset, i, ranges)
    }
  }
  return false
}

function isTopNBoundedEphemeralInsert(bytecode, loop, seg, insertOffset, ranges, coroutineRanges, programStart, programEnd, params, maxStreamLimit) {
  const insertOp = bytecode[insertOffset]
  const cursor = insertOp.p1
  const insertAddr = insertOp.addr
  let deleteOffset = -1
  for (let i = insertOffset - 1; i >= seg.start; i--) {
    if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
    const op = bytecode[i]
    if (op.opcode === 'Delete' && op.p1 === cursor) {
      deleteOffset = i
      break
    }
  }
  if (deleteOffset < 0 || !hasUnconditionalPathTo(bytecode, seg, deleteOffset, insertOffset, ranges)) return false

  let ifNotZeroOffset = -1
  for (let i = deleteOffset - 1; i >= seg.start; i--) {
    if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
    const op = bytecode[i]
    if (op.opcode === 'IfNotZero' && op.p2 > bytecode[deleteOffset].addr && op.p2 <= insertAddr) {
      ifNotZeroOffset = i
      break
    }
  }
  if (ifNotZeroOffset < 0) return false
  const limit = resolvePositiveLimitRegister(
    bytecode,
    programStart,
    programEnd,
    loop.offset,
    ranges,
    coroutineRanges,
    bytecode[ifNotZeroOffset].p1,
    params,
    maxStreamLimit,
  )
  if (limit === undefined) return false

  const deleteAddr = bytecode[deleteOffset].addr
  let sawCursorCheck = false
  for (let i = ifNotZeroOffset + 1; i < deleteOffset; i++) {
    if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
    const op = bytecode[i]
    if (['Last', 'Rewind'].includes(op.opcode) && op.p1 === cursor) sawCursorCheck = true
    if (['IdxLE', 'IdxGE', 'IdxLT', 'IdxGT'].includes(op.opcode) && op.p1 === cursor && op.p2 > insertAddr) continue
    if (op.opcode === 'Gosub' || op.opcode === 'Return' || op.opcode === 'Halt' || op.opcode === 'EndCoroutine') return false
    if (controlTransferOpcodes.has(op.opcode) && op.p2 > 0 && (op.p2 > deleteAddr || op.p2 <= op.addr)) return false
  }
  return sawCursorCheck
}

function collectCorrelatedExistsInSegments(bytecode, segments, ranges, rangeByStart, roots, programStart, programEnd, addrToOffset) {
  const found = []
  const visitedRanges = new Set()

  const walkRange = (start, end, seg, outerRangeEnd = null) => {
    for (let i = start; i < end; i++) {
      const op = bytecode[i]
      if (op.opcode !== 'BeginSubrtn') continue
      const subRange = rangeByStart.get(i)
      if (!subRange) continue
      i = subRange.end
      if (visitedRanges.has(subRange.start)) continue
      visitedRanges.add(subRange.start)
      if (isOnceGuardedSubroutine(bytecode, subRange, programStart, programEnd)) continue
      const existsInfo = inspectExistsSubroutine(bytecode, subRange, roots, ranges, addrToOffset)
      if (existsInfo) {
        found.push({ range: subRange, tables: existsInfo.tables, segment: seg, afterOffset: outerRangeEnd ?? subRange.end })
      } else {
        walkRange(subRange.start + 1, subRange.end, seg, outerRangeEnd ?? subRange.end)
      }
    }
  }

  for (const seg of segments) {
    walkRange(seg.start, seg.end, seg)
  }
  return found
}

function choosePreferredFeeder(feeders) {
  return feeders.find(loop => loop.isFullScan || ['SeekGT', 'SeekLT'].includes(loop.opcode) || !loop.exactEquality) ?? feeders[0]
}

export function correlatedExistsInScanRisks(db, bytecode, roots, plan, params, options = {}) {
  const maxStreamLimit = options.maxStreamLimit ?? MAX_CORRELATED_EXISTS_STREAM_LIMIT
  const hasCorrelatedPlan = plan.some(row => /^CORRELATED\b/.test(row.detail))
  const hasFlattenedPlan = hasFlattenedExistsPlan(plan)
  if (!hasCorrelatedPlan && !hasFlattenedPlan) return []
  const ranges = findSubroutineRanges(bytecode)
  if (!hasFlattenedPlan && !ranges.length) return []
  const rangeByStart = new Map(ranges.map(range => [range.start, range]))
  const uniqueIndexCache = new Map()
  const persistedLoops = [
    ...findIndexLoops(db, bytecode, roots, uniqueIndexCache),
    ...findPersistedScanLoops(bytecode, roots),
  ]
  if (!persistedLoops.length) return []

  const addrMapByProgram = new Map()
  const hasOffsetByProgram = new Map()
  const ensureProgramInfo = (offset) => {
    const { start, end } = programBoundsForOffset(bytecode, offset)
    if (!addrMapByProgram.has(start)) {
      addrMapByProgram.set(start, buildProgramAddrMap(bytecode, start, end))
      hasOffsetByProgram.set(start, bytecode.slice(start, end).some(op => op.opcode === 'OffsetLimit'))
    }
    return { programStart: start, programEnd: end, addrToOffset: addrMapByProgram.get(start), hasOffset: hasOffsetByProgram.get(start) }
  }
  for (let i = 0; i < bytecode.length; i++) {
    if (bytecode[i].addr === 0) ensureProgramInfo(i)
  }
  const flattenedContext = hasFlattenedPlan
    ? buildFlattenedExistsContext(bytecode, roots, plan, ranges, addrMapByProgram)
    : null

  const sorterLoops = findSorterScanLoops(bytecode, ranges)
  const sorterByProgramCursor = new Map(sorterLoops.map(sorter => [`${sorter.programStart}:${sorter.cursor}`, sorter]))
  const { loops: ephemeralLoops, insertRootAtOffset: ephemeralInsertRootAtOffset } = findEphemeralScanLoops(bytecode)
  const ephemeralLoopsByProgramCursor = new Map()
  for (const eph of ephemeralLoops) {
    const key = `${eph.programStart}:${eph.rootCursor}`
    if (!ephemeralLoopsByProgramCursor.has(key)) ephemeralLoopsByProgramCursor.set(key, [])
    ephemeralLoopsByProgramCursor.get(key).push(eph)
  }
  const {
    producers: coroutineProducers,
    consumersByKey: coroutineConsumersByKey,
    enclosingProducersByKey,
    enclosingMaterializationsByKey,
  } = findCoroutinesAndConsumers(
    bytecode,
    rangeByStart,
    addrMapByProgram,
  )
  const producersByProgramReg = new Map()
  for (const prod of coroutineProducers) {
    const key = `${prod.programStart}:${prod.coroReg}`
    if (!producersByProgramReg.has(key)) producersByProgramReg.set(key, [])
    producersByProgramReg.get(key).push(prod)
  }

  const risks = []
  const reportedSubroutines = new Set()
  const pushHit = (programStart, hit, feederLoop, accessKind) => {
    const subAddr = bytecode[hit.range.start].addr
    const dedupeKey = `${programStart}:${subAddr}`
    if (reportedSubroutines.has(dedupeKey)) return
    reportedSubroutines.add(dedupeKey)
    risks.push({
      kind: 'correlated-exists-in-scan',
      table: feederLoop.source.tbl_name,
      index: feederLoop.source.type === 'index' ? feederLoop.source.name : null,
      accessKind,
      outerCursor: feederLoop.cursor,
      outerOpcode: feederLoop.opcode,
      outerAddress: feederLoop.addr,
      subqueryAddress: subAddr,
      subqueryTables: hit.tables,
      detail: `correlated EXISTS on (${hit.tables.join(', ')}) at bytecode address ${subAddr} inside ${accessKind} on ${feederLoop.source.tbl_name}${feederLoop.source.type === 'index' ? ` (${feederLoop.source.name})` : ''} at address ${feederLoop.addr}`,
      reason: `correlated EXISTS executes once per row inside an unbounded ${accessKind} on ${feederLoop.source.tbl_name}; replace with a bounded O(1) probe or pre-filtered join`,
    })
  }

  const pushFlattenedHit = (programStart, hit, feederLoop, accessKind) => {
    const dedupeKey = `${programStart}:semijoin:${hit.seekAddr}`
    if (reportedSubroutines.has(dedupeKey)) return
    reportedSubroutines.add(dedupeKey)
    const zeroTolerance = !hit.correlated
    risks.push({
      kind: hit.correlated ? 'correlated-exists-semijoin-in-scan' : 'uncorrelated-exists-semijoin-in-scan',
      zeroTolerance,
      table: feederLoop.source.tbl_name,
      index: feederLoop.source.type === 'index' ? feederLoop.source.name : null,
      accessKind,
      outerCursor: feederLoop.cursor,
      outerOpcode: feederLoop.opcode,
      outerAddress: feederLoop.addr,
      subqueryAddress: hit.seekAddr,
      subqueryTables: [hit.table],
      detail: `${hit.correlated ? 'correlated' : 'uncorrelated'} semi-join EXISTS on (${hit.table}) at bytecode address ${hit.seekAddr} inside ${accessKind} on ${feederLoop.source.tbl_name}${feederLoop.source.type === 'index' ? ` (${feederLoop.source.name})` : ''} at address ${feederLoop.addr}`,
      reason: hit.correlated
        ? `flattened semi-join EXISTS on ${hit.table} executes once per row inside ${accessKind} on ${feederLoop.source.tbl_name} and bypasses LIMIT on miss; drive from the selective side or pre-filter`
        : `uncorrelated constant-bound semi-join EXISTS on ${hit.table} executes once per row inside ${accessKind} on ${feederLoop.source.tbl_name} and bypasses LIMIT on miss; drive from the guard table first (caller-first INNER JOIN) or check once before scanning`,
    })
  }

  const sorterFeeders = new Map()
  const ephemeralFeeders = new Map()
  const coroutineFeeders = new Map()
  const queuedDerived = new Set()
  const worklist = []
  const nonUniqueLoopStepOffsets = new Set()

  for (const loop of persistedLoops) {
    if (loop.uniqueExact) continue
    const { programStart, programEnd } = ensureProgramInfo(loop.offset)
    if (programStart === 0) nonUniqueLoopStepOffsets.add(loop.stepOffset)
    worklist.push({
      ...loop,
      kind: 'persisted',
      programStart,
      programEnd,
      preferredFeeder: loop,
    })
  }

  const enqueueDerived = (derivedKey, feedersMap, feederLoop, targetLoops) => {
    if (!feedersMap.has(derivedKey)) feedersMap.set(derivedKey, [])
    feedersMap.get(derivedKey).push(feederLoop)
    if (queuedDerived.has(derivedKey)) return
    queuedDerived.add(derivedKey)
    for (const target of targetLoops) {
      if (target.programStart === 0) nonUniqueLoopStepOffsets.add(target.stepOffset)
      worklist.push({ ...target, derivedKey, feedersMap })
    }
  }

  const isBlockSiteBoundedByLimit = (programStart, programEnd, blockStart, blockEnd, siteOffset) => {
    if (hasOffsetByProgram.get(programStart)) return false
    const endAddr = bytecode[blockEnd].addr
    const limitExitAddr = (
      blockEnd > blockStart
      && bytecode[blockEnd].opcode === 'Return'
      && bytecode[blockEnd - 1]?.opcode === 'NullRow'
    ) ? bytecode[blockEnd - 1].addr : endAddr
    const blockSeg = { outerStart: blockStart - 1, outerEnd: blockEnd }
    for (let i = siteOffset + 1; i <= blockEnd; i++) {
      if (insideNestedSubroutine(i, blockSeg.outerStart, blockSeg.outerEnd, ranges)) continue
      const op = bytecode[i]
      if ((op.opcode === 'Return' && op.p3 === 0) || op.opcode === 'EndCoroutine' || op.opcode === 'Halt') break
      if (op.opcode === 'DecrJumpZero' && op.p2 >= limitExitAddr) {
        const limit = resolvePositiveLimitRegister(
          bytecode,
          programStart,
          programEnd,
          siteOffset,
          ranges,
          coroutineProducers,
          op.p1,
          params,
          maxStreamLimit,
        )
        if (limit !== undefined && hasUnconditionalPathTo(bytecode, blockSeg, siteOffset, i, ranges)) {
          return true
        }
      }
    }
    return false
  }

  const isProducerBoundedByStreamLimit = (prod) => {
    if (hasOffsetByProgram.get(prod.programStart)) return false
    const innerCoros = coroutineProducers.filter(
      c => c !== prod && c.programStart === prod.programStart && c.entryOffset > prod.entryOffset && c.endOffset < prod.endOffset,
    )
    const yieldOffsets = []
    for (let i = prod.entryOffset; i < prod.endOffset; i++) {
      if (insideNestedSubroutine(i, prod.entryOffset - 1, prod.endOffset, ranges)) continue
      if (innerCoros.some(c => i >= c.entryOffset && i <= c.endOffset)) continue
      const op = bytecode[i]
      if (op.opcode === 'Yield' && op.p1 === prod.coroReg && op.p2 === 0) {
        yieldOffsets.push(i)
      }
    }
    if (!yieldOffsets.length) return false
    return yieldOffsets.every(yOff =>
      isBlockSiteBoundedByLimit(prod.programStart, prod.programEnd, prod.entryOffset, prod.endOffset, yOff),
    )
  }

  const collectUnboundedMaterializationRoots = (matBlock) => {
    const innerCoros = coroutineProducers.filter(
      c => c.programStart === matBlock.programStart && c.entryOffset > matBlock.startOffset && c.endOffset < matBlock.endOffset,
    )
    const insertsByRoot = new Map()
    for (let i = matBlock.startOffset + 1; i < matBlock.endOffset; i++) {
      if (insideNestedSubroutine(i, matBlock.startOffset, matBlock.endOffset, ranges)) continue
      if (innerCoros.some(c => i >= c.entryOffset && i <= c.endOffset)) continue
      const op = bytecode[i]
      if (op.opcode !== 'Insert' && op.opcode !== 'IdxInsert') continue
      const rootCursor = ephemeralInsertRootAtOffset.get(i) ?? op.p1
      const ephKey = `${matBlock.programStart}:${rootCursor}`
      if (!ephemeralLoopsByProgramCursor.has(ephKey)) continue
      if (!insertsByRoot.has(rootCursor)) insertsByRoot.set(rootCursor, [])
      insertsByRoot.get(rootCursor).push(i)
    }
    const unboundedRoots = []
    for (const [rootCursor, insertOffsets] of insertsByRoot) {
      const allBounded = insertOffsets.every(insOff =>
        isBlockSiteBoundedByLimit(matBlock.programStart, matBlock.programEnd, matBlock.startOffset + 1, matBlock.endOffset, insOff),
      )
      if (!allBounded) unboundedRoots.push(rootCursor)
    }
    return unboundedRoots
  }

  const propagatedEnclosingProducers = new Set()
  const propagateCoroutineProducer = (prod, feederLoop) => {
    const consumers = coroutineConsumersByKey.get(prod.key) ?? []
    if (consumers.length) {
      enqueueDerived(`coro:${prod.key}`, coroutineFeeders, feederLoop, consumers)
    }
    const enclosingList = enclosingProducersByKey.get(prod.key) ?? []
    for (const outerProd of enclosingList) {
      const edgeKey = `${prod.key}->${outerProd.key}`
      if (propagatedEnclosingProducers.has(edgeKey)) continue
      propagatedEnclosingProducers.add(edgeKey)
      if (!isProducerBoundedByStreamLimit(outerProd)) {
        propagateCoroutineProducer(outerProd, feederLoop)
      }
    }
    const enclosingMats = enclosingMaterializationsByKey.get(prod.key) ?? []
    for (const matBlock of enclosingMats) {
      for (const rootCursor of collectUnboundedMaterializationRoots(matBlock)) {
        const ephKey = `${matBlock.programStart}:${rootCursor}`
        enqueueDerived(`eph:${ephKey}`, ephemeralFeeders, feederLoop, ephemeralLoopsByProgramCursor.get(ephKey))
      }
    }
  }

  const flattenedCandidates = []

  for (let idx = 0; idx < worklist.length; idx++) {
    const loop = worklist[idx]
    const feederLoop = loop.kind === 'persisted'
      ? loop.preferredFeeder
      : choosePreferredFeeder(loop.feedersMap.get(loop.derivedKey))
    const { programStart, programEnd } = loop
    const addrToOffset = addrMapByProgram.get(programStart)
    const hasOffset = hasOffsetByProgram.get(programStart)
    const segments = collectLoopBodySegments(bytecode, loop, ranges, rangeByStart, programEnd, addrToOffset)

    let feedsAggregate = Boolean(loop.isGroupBy)
    const sorterInsertSites = []
    const ephemeralInsertSites = []
    const coroutineYieldSites = []

    for (const seg of segments) {
      for (let i = seg.start; i < seg.end; i++) {
        if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
        const op = bytecode[i]
        if (['AggStep', 'AggStep1', 'AggFinal'].includes(op.opcode)) {
          feedsAggregate = true
        } else if (!seg.isGosub && op.opcode === 'Compare' && bytecode[i + 1]?.opcode === 'Jump' && bytecode[i + 2]?.opcode === 'Gosub') {
          feedsAggregate = true
        } else if (op.opcode === 'SorterInsert') {
          const sorterKey = `${programStart}:${op.p1}`
          const sorter = sorterByProgramCursor.get(sorterKey)
          if (sorter) {
            if (sorter.isGroupBy) feedsAggregate = true
            sorterInsertSites.push({ sorterKey, sorter, seg, offset: i })
          }
        } else if (op.opcode === 'Insert' || op.opcode === 'IdxInsert') {
          const rootCursor = ephemeralInsertRootAtOffset.get(i) ?? op.p1
          const ephKey = `${programStart}:${rootCursor}`
          if (ephemeralLoopsByProgramCursor.has(ephKey)) {
            ephemeralInsertSites.push({ ephKey, seg, offset: i })
          }
        } else if (op.opcode === 'Yield' && op.p2 === 0) {
          const candidates = producersByProgramReg.get(`${programStart}:${op.p1}`)
          const prod = candidates?.find(p => i >= p.entryOffset && i <= p.endOffset)
          if (prod) {
            coroutineYieldSites.push({ prod, seg, offset: i })
          }
        }
      }
    }

    const isSiteBounded = (seg, afterOffset) => {
      if (offsetHasUnconditionalEarlyExit(bytecode, loop, seg, afterOffset, ranges)) return true
      if (loop.isFullScan || hasOffset) return false
      if (feedsAggregate && !seg.isGosub) return false
      return offsetHasBoundedStreamLimit(
        bytecode,
        loop,
        seg,
        afterOffset,
        ranges,
        coroutineProducers,
        programStart,
        programEnd,
        params,
        addrToOffset,
        maxStreamLimit,
      )
    }

    for (const site of sorterInsertSites) {
      if (!isSiteBounded(site.seg, site.offset)) {
        enqueueDerived(`sorter:${site.sorterKey}`, sorterFeeders, feederLoop, [site.sorter])
      }
    }

    for (const site of ephemeralInsertSites) {
      const bounded = isSiteBounded(site.seg, site.offset)
        || isTopNBoundedEphemeralInsert(
          bytecode,
          loop,
          site.seg,
          site.offset,
          ranges,
          coroutineProducers,
          programStart,
          programEnd,
          params,
          maxStreamLimit,
        )
      if (!bounded) {
        enqueueDerived(`eph:${site.ephKey}`, ephemeralFeeders, feederLoop, ephemeralLoopsByProgramCursor.get(site.ephKey))
      }
    }

    for (const site of coroutineYieldSites) {
      if (!isSiteBounded(site.seg, site.offset)) {
        propagateCoroutineProducer(site.prod, feederLoop)
      }
    }

    const isRangeSearch = !feederLoop.isFullScan && (['SeekGT', 'SeekLT'].includes(feederLoop.opcode) || !feederLoop.exactEquality)
    let accessKind
    if (loop.kind === 'persisted' || (loop.kind === 'sorter' && loop.isGroupBy)) {
      accessKind = feederLoop.isFullScan
        ? (feedsAggregate ? 'table-aggregate-scan' : 'table-scan')
        : isRangeSearch
          ? (feedsAggregate ? 'range-aggregate-scan' : 'range-scan')
          : (feedsAggregate ? 'aggregate-scan' : 'partition-scan')
    } else if (loop.kind === 'coroutine') {
      accessKind = feedsAggregate ? 'coroutine-aggregate-scan' : 'coroutine-scan'
    } else {
      accessKind = feedsAggregate ? 'materialized-aggregate-scan' : 'materialized-scan'
    }

    if (hasCorrelatedPlan && ranges.length) {
      const hits = collectCorrelatedExistsInSegments(bytecode, segments, ranges, rangeByStart, roots, programStart, programEnd, addrToOffset)
      for (const hit of hits) {
        if (isSiteBounded(hit.segment, hit.afterOffset)) continue
        pushHit(programStart, hit, feederLoop, accessKind)
      }
    }

    if (flattenedContext && programStart === 0) {
      flattenedCandidates.push({
        loop,
        feederLoop,
        accessKind,
        segments,
        programStart,
        addrToOffset,
      })
    }
  }

  for (const cand of flattenedCandidates) {
    const flattenedHits = collectFlattenedExistsInLoop({
      bytecode,
      loop: cand.loop,
      segments: cand.segments,
      ranges,
      programStart: cand.programStart,
      addrToOffset: cand.addrToOffset,
      flattenedContext,
      nonUniqueLoopStepOffsets,
    })
    for (const hit of flattenedHits) {
      pushFlattenedHit(cand.programStart, hit, cand.feederLoop, cand.accessKind)
    }
  }

  return risks
}
