import { readFileSync } from 'node:fs'

export const indexCursorOpens = ['OpenRead', 'OpenWrite', 'ReopenIdx']
export const cursorReplacements = ['OpenEphemeral', 'OpenAutoindex', 'OpenPseudo', 'OpenDup', 'SorterOpen', 'VOpen', 'Close']

export const MAX_CORRELATED_EXISTS_STREAM_LIMIT = 200
export const CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION = 1

export function findSubroutineRanges(bytecode) {
  const ranges = []
  for (let start = 0; start < bytecode.length; start++) {
    const row = bytecode[start]
    if (row.opcode !== 'BeginSubrtn') continue
    const retReg = row.p2
    for (let end = start + 1; end < bytecode.length; end++) {
      const candidate = bytecode[end]
      if (candidate.addr === 0) break
      if (candidate.opcode === 'Return' && candidate.p1 === retReg && candidate.p3 === 1) {
        ranges.push({ start, end, entryAddr: bytecode[start + 1]?.addr, endAddr: candidate.addr })
        break
      }
    }
  }
  return ranges
}

export function insideNestedSubroutine(offset, outerStart, outerEnd, ranges) {
  return ranges.some(range => range.start > outerStart && range.end < outerEnd && offset >= range.start && offset <= range.end)
}

export function isUniqueExactSeek(db, bytecode, offset, source, uniqueIndexCache) {
  const row = bytecode[offset]
  if (row.opcode === 'SeekRowid') return true
  if (source.type !== 'index' || !['SeekGE', 'SeekLE'].includes(row.opcode)) return false
  const end = bytecode[offset + 1]
  const exactEquality = end?.addr === row.addr + 1 &&
    end.opcode === (row.opcode === 'SeekGE' ? 'IdxGT' : 'IdxLT') &&
    end.p1 === row.p1 && end.p2 === row.p2 && end.p3 === row.p3 && end.p4 === row.p4
  if (!exactEquality) return false
  const key = `${source.tbl_name}:${source.name}`
  if (!uniqueIndexCache.has(key)) {
    const quoted = `"${source.tbl_name.replaceAll('"', '""')}"`
    const meta = db.prepare(`PRAGMA index_list(${quoted})`).all().find(item => item.name === source.name)
    const cols = meta?.unique ? db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(source.name).length : 0
    uniqueIndexCache.set(key, cols)
  }
  const uniqueColCount = uniqueIndexCache.get(key)
  return uniqueColCount > 0 && Number(row.p4) >= uniqueColCount
}

export function findIndexLoops(db, bytecode, roots, uniqueIndexCache) {
  const indexCursors = new Map()
  const tableCursors = new Map()
  const ephemeralCursors = new Set()
  const loops = []
  for (const [offset, row] of bytecode.entries()) {
    if (row.addr === 0) {
      indexCursors.clear()
      tableCursors.clear()
      ephemeralCursors.clear()
    }
    if (indexCursorOpens.includes(row.opcode)) {
      const source = row.p3 === 0 ? roots.get(row.p2) : undefined
      if (source?.type === 'index') {
        indexCursors.set(row.p1, { openOffset: offset, source })
        tableCursors.delete(row.p1)
        ephemeralCursors.delete(row.p1)
      } else if (source?.type === 'table') {
        tableCursors.set(row.p1, { openOffset: offset, source })
        indexCursors.delete(row.p1)
        ephemeralCursors.delete(row.p1)
      } else {
        indexCursors.delete(row.p1)
        tableCursors.delete(row.p1)
        ephemeralCursors.delete(row.p1)
      }
      continue
    }
    if (cursorReplacements.includes(row.opcode)) {
      indexCursors.delete(row.p1)
      tableCursors.delete(row.p1)
      if (row.opcode === 'OpenEphemeral') ephemeralCursors.add(row.p1)
      else ephemeralCursors.delete(row.p1)
      continue
    }
    const active = indexCursors.get(row.p1)
    if (!active || !['SeekGE', 'SeekGT', 'SeekLE', 'SeekLT'].includes(row.opcode)) continue
    const stepOpcode = ['SeekGE', 'SeekGT'].includes(row.opcode) ? 'Next' : 'Prev'
    const end = bytecode[offset + 1]
    const exactEquality = ['SeekGE', 'SeekLE'].includes(row.opcode) &&
      end?.addr === row.addr + 1 &&
      end.opcode === (row.opcode === 'SeekGE' ? 'IdxGT' : 'IdxLT') &&
      end.p1 === row.p1 && end.p2 === row.p2 && end.p3 === row.p3 && end.p4 === row.p4
    let stepOffset = -1
    let companionTableCursor
    let stopOp
    for (let i = offset + 1; i < bytecode.length; i++) {
      const candidate = bytecode[i]
      if (candidate.addr === 0) break
      if (candidate.p1 === row.p1 && (indexCursorOpens.includes(candidate.opcode) || cursorReplacements.includes(candidate.opcode))) break
      if (candidate.opcode === 'DeferredSeek' && candidate.p1 === row.p1 && tableCursors.get(candidate.p3)?.source.tbl_name === active.source.tbl_name) {
        companionTableCursor = candidate.p3
      }
      if (!stopOp && candidate.p1 === row.p1 && candidate.p2 === row.p2 &&
          ((stepOpcode === 'Next' && ['IdxGT', 'IdxGE'].includes(candidate.opcode)) ||
           (stepOpcode === 'Prev' && ['IdxLT', 'IdxLE'].includes(candidate.opcode)))) {
        stopOp = candidate
      }
      if (candidate.opcode === stepOpcode && candidate.p1 === row.p1 && candidate.p2 > row.addr && candidate.p2 <= (stopOp?.addr ?? row.addr + 1)) {
        stepOffset = i
        break
      }
    }
    if (stepOffset < 0) continue
    const uniqueExact = isUniqueExactSeek(db, bytecode, offset, active.source, uniqueIndexCache)
    loops.push({
      offset,
      openOffset: active.openOffset,
      stepOffset,
      cursor: row.p1,
      companionTableCursor,
      source: active.source,
      opcode: row.opcode,
      addr: row.addr,
      boundCols: Number(row.p4),
      stopOp,
      exactEquality,
      uniqueExact,
      ephemeralCursors: new Set(ephemeralCursors),
    })
  }
  return loops
}

function findPersistedScanLoops(bytecode, roots) {
  const cursors = new Map()
  const loops = []
  for (const [offset, row] of bytecode.entries()) {
    if (row.addr === 0) cursors.clear()
    if (indexCursorOpens.includes(row.opcode)) {
      const source = row.p3 === 0 ? roots.get(row.p2) : undefined
      if (source) cursors.set(row.p1, { openOffset: offset, source })
      else cursors.delete(row.p1)
      continue
    }
    if (cursorReplacements.includes(row.opcode)) {
      cursors.delete(row.p1)
      continue
    }
    if (!['Rewind', 'Last'].includes(row.opcode)) continue
    const active = cursors.get(row.p1)
    if (!active) continue
    const stepOpcode = row.opcode === 'Rewind' ? 'Next' : 'Prev'
    let stepOffset = -1
    for (let i = offset + 1; i < bytecode.length; i++) {
      const candidate = bytecode[i]
      if (candidate.addr === 0) break
      if (candidate.p1 === row.p1 && (indexCursorOpens.includes(candidate.opcode) || cursorReplacements.includes(candidate.opcode))) break
      if (candidate.opcode === stepOpcode && candidate.p1 === row.p1 && candidate.p2 > row.addr) {
        stepOffset = i
        break
      }
    }
    if (stepOffset < 0) continue
    loops.push({
      offset,
      openOffset: active.openOffset,
      stepOffset,
      cursor: row.p1,
      source: active.source,
      opcode: row.opcode,
      addr: row.addr,
      exactEquality: false,
      uniqueExact: false,
      isFullScan: true,
    })
  }
  return loops
}

function programBoundsForOffset(bytecode, offset) {
  let start = 0
  for (let i = offset; i >= 0; i--) {
    if (bytecode[i].addr === 0) {
      start = i
      break
    }
  }
  let end = bytecode.length
  for (let i = start + 1; i < bytecode.length; i++) {
    if (bytecode[i].addr === 0) {
      end = i
      break
    }
  }
  return { start, end }
}

function isOnceGuardedSubroutine(bytecode, range, programStart, programEnd) {
  const firstOp = bytecode.slice(range.start + 1, range.end).find(op => op.opcode !== 'Noop')
  if (firstOp?.opcode === 'Once' && firstOp.p2 === range.endAddr) return true
  const gosubSites = []
  for (let i = programStart; i < programEnd; i++) {
    if (bytecode[i].opcode === 'Gosub' && bytecode[i].p2 === range.entryAddr) gosubSites.push(i)
  }
  return gosubSites.length > 0 && gosubSites.every(site => bytecode[site - 1]?.opcode === 'Once')
}

function inspectExistsSubroutine(bytecode, range, roots, ranges) {
  const zeroInitRegs = new Set()
  const oneLimitRegs = new Set()
  const tables = new Set()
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
    if (op.opcode === 'DecrJumpZero' && op.p2 === range.endAddr && oneLimitRegs.has(op.p1)) {
      hasLimitExit = true
    }
  }

  if (!hasTableAccess || !setsResultOne || !hasLimitExit) return null
  return { tables: [...tables].sort() }
}

function findGosubBodyRange(bytecode, programStart, programEnd, retReg, targetAddr) {
  let start = -1
  for (let i = programStart; i < programEnd; i++) {
    if (bytecode[i].addr === targetAddr) {
      start = i
      break
    }
  }
  if (start < 0 || bytecode[start].opcode === 'BeginSubrtn') return null
  for (let end = start; end < programEnd; end++) {
    const op = bytecode[end]
    if (op.opcode === 'AggFinal') return null
    if (op.opcode === 'Return' && op.p1 === retReg && op.p3 === 0) {
      return { start, end }
    }
  }
  return null
}

function collectLoopBodySegments(bytecode, loop, ranges, programStart, programEnd) {
  const segments = [{ start: loop.offset + 1, end: loop.stepOffset, outerStart: loop.offset, outerEnd: loop.stepOffset }]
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
      const body = findGosubBodyRange(bytecode, programStart, programEnd, op.p1, op.p2)
      if (body) {
        segments.push({ start: body.start, end: body.end, outerStart: body.start - 1, outerEnd: body.end })
      }
    }
  }
  return segments
}

function resolvePositiveLimitRegister(bytecode, programStart, programEnd, loopOffset, ranges, register, params) {
  const initTarget = bytecode[programStart]?.opcode === 'Init' ? bytecode[programStart].p2 : -1
  const epilogueStart = initTarget > 0
    ? bytecode.findIndex((row, idx) => idx > programStart && idx < programEnd && row.addr === initTarget)
    : -1
  const enclosingSub = ranges.findLast(r => loopOffset > r.start && loopOffset < r.end) ?? null
  const skipOffset = idx => ranges.some(r => r !== enclosingSub && !(enclosingSub && r.start < enclosingSub.start && r.end > enclosingSub.end) && idx >= r.start && idx <= r.end)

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
      return Number.isSafeInteger(found.value) && found.value >= 1 && found.value <= MAX_CORRELATED_EXISTS_STREAM_LIMIT
        ? found.value
        : undefined
    }
    currentReg = found.alias
  }
  return undefined
}

const controlTransferOpcodes = new Set([
  'Goto', 'Gosub', 'If', 'IfNot', 'IfNullRow', 'IfPos', 'IfNotZero', 'IfSizeBetween',
  'Eq', 'Ne', 'Lt', 'Le', 'Gt', 'Ge', 'ElseEq',
  'IsNull', 'NotNull', 'IsTrue',
  'SeekGE', 'SeekGT', 'SeekLE', 'SeekLT', 'SeekRowid', 'SeekEnd',
  'IdxGT', 'IdxGE', 'IdxLT', 'IdxLE',
  'Rewind', 'Last', 'Next', 'Prev', 'SorterNext', 'VNext',
  'NotExists', 'Found', 'NotFound', 'NoConflict',
  'Filter', 'VFilter', 'Once', 'DecrJumpZero',
])

function offsetHasBoundedStreamLimit(bytecode, loop, seg, afterOffset, ranges, programStart, programEnd, params) {
  const stepAddr = bytecode[loop.stepOffset].addr
  let decrOffset = -1
  for (let i = afterOffset + 1; i < seg.end; i++) {
    if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
    const op = bytecode[i]
    if (op.opcode === 'DecrJumpZero' && op.p2 > stepAddr) {
      const limit = resolvePositiveLimitRegister(bytecode, programStart, programEnd, loop.offset, ranges, op.p1, params)
      if (limit !== undefined) {
        decrOffset = i
        break
      }
    }
  }
  if (decrOffset < 0) return false
  const decrAddr = bytecode[decrOffset].addr
  for (let i = afterOffset + 1; i < decrOffset; i++) {
    if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
    const op = bytecode[i]
    if (op.opcode === 'Gosub' || op.opcode === 'Return' || op.opcode === 'Halt') return false
    if (op.opcode === 'Jump') {
      if (op.p1 > decrAddr || op.p2 > decrAddr || op.p3 > decrAddr) return false
      continue
    }
    if (controlTransferOpcodes.has(op.opcode) && op.p2 > decrAddr) {
      return false
    }
  }
  return true
}

function loopHasEarlyExitExtremum(bytecode, loop) {
  const stepAddr = bytecode[loop.stepOffset].addr
  for (let i = loop.offset + 2; i < loop.stepOffset; i++) {
    const op = bytecode[i]
    if (op.opcode === 'Goto' && op.p2 > stepAddr) {
      const prev = bytecode[i - 1]
      if (['AggStep', 'AggStep1'].includes(prev?.opcode)) return true
    }
  }
  return false
}

function collectCorrelatedExistsInSegments(bytecode, segments, ranges, rangeByStart, roots, programStart, programEnd) {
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
      const existsInfo = inspectExistsSubroutine(bytecode, subRange, roots, ranges)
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

function findEphemeralScanLoops(bytecode) {
  const cursors = new Set()
  const loops = []
  for (let offset = 0; offset < bytecode.length; offset++) {
    const row = bytecode[offset]
    if (row.addr === 0) cursors.clear()
    if (row.opcode === 'OpenEphemeral') {
      cursors.add(row.p1)
      continue
    }
    if (indexCursorOpens.includes(row.opcode) || cursorReplacements.includes(row.opcode)) {
      cursors.delete(row.p1)
      continue
    }
    if (!cursors.has(row.p1)) continue
    if (!['Rewind', 'Last', 'SeekGE', 'SeekGT', 'SeekLE', 'SeekLT'].includes(row.opcode)) continue
    const stepOpcode = ['Rewind', 'SeekGE', 'SeekGT'].includes(row.opcode) ? 'Next' : 'Prev'
    let stepOffset = -1
    for (let i = offset + 1; i < bytecode.length; i++) {
      const candidate = bytecode[i]
      if (candidate.addr === 0) break
      if (candidate.p1 === row.p1 && (indexCursorOpens.includes(candidate.opcode) || cursorReplacements.includes(candidate.opcode))) break
      if (candidate.opcode === stepOpcode && candidate.p1 === row.p1 && candidate.p2 > row.addr) {
        stepOffset = i
        break
      }
    }
    if (stepOffset < 0) continue
    const { start: programStart, end: programEnd } = programBoundsForOffset(bytecode, offset)
    loops.push({
      cursor: row.p1,
      offset,
      stepOffset,
      opcode: row.opcode,
      addr: row.addr,
      programStart,
      programEnd,
    })
  }
  return loops
}

function findGroupBySorterLoops(bytecode, ranges) {
  const sorterLoops = []
  for (let offset = 0; offset < bytecode.length; offset++) {
    const row = bytecode[offset]
    if (row.opcode !== 'SorterSort') continue
    let stepOffset = -1
    for (let i = offset + 1; i < bytecode.length; i++) {
      const candidate = bytecode[i]
      if (candidate.addr === 0) break
      if (candidate.opcode === 'SorterNext' && candidate.p1 === row.p1 && candidate.p2 > row.addr) {
        stepOffset = i
        break
      }
    }
    if (stepOffset < 0) continue
    let hasAggStep = false
    for (let i = offset + 1; i < stepOffset; i++) {
      if (insideNestedSubroutine(i, offset, stepOffset, ranges)) continue
      if (['AggStep', 'AggStep1'].includes(bytecode[i].opcode)) {
        hasAggStep = true
        break
      }
    }
    if (!hasAggStep) continue
    const { start: programStart, end: programEnd } = programBoundsForOffset(bytecode, offset)
    sorterLoops.push({
      cursor: row.p1,
      offset,
      stepOffset,
      addr: row.addr,
      programStart,
      programEnd,
    })
  }
  return sorterLoops
}

export function correlatedExistsInScanRisks(db, bytecode, roots, plan, params) {
  if (!plan.some(row => /^CORRELATED\b/.test(row.detail))) return []
  const ranges = findSubroutineRanges(bytecode)
  if (!ranges.length) return []
  const rangeByStart = new Map(ranges.map(range => [range.start, range]))
  const uniqueIndexCache = new Map()
  const allLoops = [
    ...findIndexLoops(db, bytecode, roots, uniqueIndexCache),
    ...findPersistedScanLoops(bytecode, roots),
  ]
  if (!allLoops.length) return []

  const groupBySorterLoops = findGroupBySorterLoops(bytecode, ranges)
  const groupBySorterByProgramCursor = new Map(
    groupBySorterLoops.map(sorter => [`${sorter.programStart}:${sorter.cursor}`, sorter]),
  )
  const sorterFeeders = new Map()
  const ephemeralLoops = findEphemeralScanLoops(bytecode)
  const ephemeralLoopsByProgramCursor = new Map()
  for (const eph of ephemeralLoops) {
    const key = `${eph.programStart}:${eph.cursor}`
    if (!ephemeralLoopsByProgramCursor.has(key)) ephemeralLoopsByProgramCursor.set(key, [])
    ephemeralLoopsByProgramCursor.get(key).push(eph)
  }
  const ephemeralFeeders = new Map()

  const risks = []
  const reportedSubroutines = new Set()

  const pushHit = (programStart, hit, loop, accessKind) => {
    const subAddr = bytecode[hit.range.start].addr
    const dedupeKey = `${programStart}:${subAddr}`
    if (reportedSubroutines.has(dedupeKey)) return
    reportedSubroutines.add(dedupeKey)
    risks.push({
      kind: 'correlated-exists-in-scan',
      table: loop.source.tbl_name,
      index: loop.source.type === 'index' ? loop.source.name : null,
      accessKind,
      outerCursor: loop.cursor,
      outerOpcode: loop.opcode,
      outerAddress: loop.addr,
      subqueryAddress: subAddr,
      subqueryTables: hit.tables,
      detail: `correlated EXISTS on (${hit.tables.join(', ')}) at bytecode address ${subAddr} inside ${accessKind} on ${loop.source.tbl_name}${loop.source.type === 'index' ? ` (${loop.source.name})` : ''} at address ${loop.addr}`,
      reason: `correlated EXISTS executes once per row inside an unbounded ${accessKind} on ${loop.source.tbl_name}; replace with a bounded O(1) probe or pre-filtered join`,
    })
  }

  for (const loop of allLoops) {
    if (loop.uniqueExact) continue
    if (loopHasEarlyExitExtremum(bytecode, loop)) continue

    const { start: programStart, end: programEnd } = programBoundsForOffset(bytecode, loop.offset)
    const hasOffset = bytecode.slice(programStart, programEnd).some(op => op.opcode === 'OffsetLimit')
    const segments = collectLoopBodySegments(bytecode, loop, ranges, programStart, programEnd)

    let feedsAggregate = false
    const ephemeralInsertSites = []
    for (const seg of segments) {
      for (let i = seg.start; i < seg.end; i++) {
        if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
        const op = bytecode[i]
        if (['AggStep', 'AggStep1'].includes(op.opcode)) {
          feedsAggregate = true
        } else if (op.opcode === 'SorterInsert') {
          const sorterKey = `${programStart}:${op.p1}`
          if (groupBySorterByProgramCursor.has(sorterKey)) {
            feedsAggregate = true
            if (!sorterFeeders.has(sorterKey)) sorterFeeders.set(sorterKey, [])
            sorterFeeders.get(sorterKey).push(loop)
          }
        } else if (op.opcode === 'Insert' || op.opcode === 'IdxInsert') {
          const ephKey = `${programStart}:${op.p1}`
          if (ephemeralLoopsByProgramCursor.has(ephKey)) {
            ephemeralInsertSites.push({ ephKey, seg, offset: i })
          }
        }
      }
    }

    for (const site of ephemeralInsertSites) {
      const boundedInsert = !loop.isFullScan && !feedsAggregate && !hasOffset
        && offsetHasBoundedStreamLimit(bytecode, loop, site.seg, site.offset, ranges, programStart, programEnd, params)
      if (!boundedInsert) {
        if (!ephemeralFeeders.has(site.ephKey)) ephemeralFeeders.set(site.ephKey, [])
        ephemeralFeeders.get(site.ephKey).push(loop)
      }
    }

    const isRangeSearch = !loop.isFullScan && (['SeekGT', 'SeekLT'].includes(loop.opcode) || !loop.exactEquality)
    const accessKind = loop.isFullScan
      ? (feedsAggregate ? 'table-aggregate-scan' : 'table-scan')
      : isRangeSearch
        ? (feedsAggregate ? 'range-aggregate-scan' : 'range-scan')
        : (feedsAggregate ? 'aggregate-scan' : 'partition-scan')

    const hits = collectCorrelatedExistsInSegments(bytecode, segments, ranges, rangeByStart, roots, programStart, programEnd)
    for (const hit of hits) {
      if (!loop.isFullScan && !feedsAggregate && !hasOffset
          && offsetHasBoundedStreamLimit(bytecode, loop, hit.segment, hit.afterOffset, ranges, programStart, programEnd, params)) {
        continue
      }
      pushHit(programStart, hit, loop, accessKind)
    }
  }

  for (const eph of ephemeralLoops) {
    const ephKey = `${eph.programStart}:${eph.cursor}`
    const feeders = ephemeralFeeders.get(ephKey)
    if (!feeders?.length) continue
    const preferredFeeder = feeders.find(loop => loop.isFullScan || ['SeekGT', 'SeekLT'].includes(loop.opcode) || !loop.exactEquality) ?? feeders[0]
    const hasOffset = bytecode.slice(eph.programStart, eph.programEnd).some(op => op.opcode === 'OffsetLimit')
    const segments = collectLoopBodySegments(bytecode, eph, ranges, eph.programStart, eph.programEnd)
    let ephFeedsAggregate = false
    for (const seg of segments) {
      for (let i = seg.start; i < seg.end; i++) {
        if (insideNestedSubroutine(i, seg.outerStart, seg.outerEnd, ranges)) continue
        const op = bytecode[i]
        if (['AggStep', 'AggStep1'].includes(op.opcode)) {
          ephFeedsAggregate = true
        } else if (op.opcode === 'SorterInsert') {
          const sorterKey = `${eph.programStart}:${op.p1}`
          if (groupBySorterByProgramCursor.has(sorterKey)) {
            ephFeedsAggregate = true
            if (!sorterFeeders.has(sorterKey)) sorterFeeders.set(sorterKey, [])
            sorterFeeders.get(sorterKey).push(preferredFeeder)
          }
        }
      }
    }
    const accessKind = ephFeedsAggregate ? 'materialized-aggregate-scan' : 'materialized-scan'
    const hits = collectCorrelatedExistsInSegments(bytecode, segments, ranges, rangeByStart, roots, eph.programStart, eph.programEnd)
    for (const hit of hits) {
      if (!ephFeedsAggregate && !hasOffset
          && offsetHasBoundedStreamLimit(bytecode, eph, hit.segment, hit.afterOffset, ranges, eph.programStart, eph.programEnd, params)) {
        continue
      }
      pushHit(eph.programStart, hit, preferredFeeder, accessKind)
    }
  }

  for (const sorter of groupBySorterLoops) {
    const sorterKey = `${sorter.programStart}:${sorter.cursor}`
    const feeders = sorterFeeders.get(sorterKey)
    if (!feeders?.length) continue
    const preferredFeeder = feeders.find(loop => loop.isFullScan || ['SeekGT', 'SeekLT'].includes(loop.opcode) || !loop.exactEquality) ?? feeders[0]
    const isRangeSearch = !preferredFeeder.isFullScan && (['SeekGT', 'SeekLT'].includes(preferredFeeder.opcode) || !preferredFeeder.exactEquality)
    const accessKind = preferredFeeder.isFullScan
      ? 'table-aggregate-scan'
      : isRangeSearch
        ? 'range-aggregate-scan'
        : 'aggregate-scan'
    const segments = collectLoopBodySegments(bytecode, sorter, ranges, sorter.programStart, sorter.programEnd)
    const hits = collectCorrelatedExistsInSegments(bytecode, segments, ranges, rangeByStart, roots, sorter.programStart, sorter.programEnd)
    for (const hit of hits) {
      pushHit(sorter.programStart, hit, preferredFeeder, accessKind)
    }
  }
  return risks
}

function compareCodePoint(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

export function loadCorrelatedExistsRatchet(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

export function evaluateCorrelatedExistsRatchet(queries, ratchet, options = {}) {
  const {
    inventorySiteKeys = null,
    enforceTightening = false,
  } = options
  const violations = []
  const hasValidRatchetMap = !ratchet
    || (typeof ratchet.maxSubqueriesBySite === 'object'
      && ratchet.maxSubqueriesBySite !== null
      && !Array.isArray(ratchet.maxSubqueriesBySite))
  const allowedBySite = hasValidRatchetMap ? (ratchet?.maxSubqueriesBySite ?? {}) : {}

  if (ratchet) {
    if (ratchet.schemaVersion !== CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION) {
      violations.push(
        `Invalid correlated-exists ratchet schemaVersion: expected ${CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION}, received ${String(ratchet.schemaVersion)}.`,
      )
    }
    if (!hasValidRatchetMap) {
      violations.push(
        `Invalid correlated-exists ratchet maxSubqueriesBySite: expected a non-null plain object, received ${Array.isArray(ratchet.maxSubqueriesBySite) ? 'array' : String(ratchet.maxSubqueriesBySite)}.`,
      )
    } else {
      const keys = Object.keys(allowedBySite)
      const sortedKeys = [...keys].sort(compareCodePoint)
      if (JSON.stringify(keys) !== JSON.stringify(sortedKeys)) {
        violations.push('correlated-exists-ratchet.json maxSubqueriesBySite keys must remain sorted lexicographically.')
      }
      for (const key of sortedKeys) {
        const cap = allowedBySite[key]
        if (!Number.isInteger(cap) || cap < 1) {
          violations.push(`Invalid correlated-exists ratchet cap for "${key}": expected integer >= 1, received ${String(cap)}.`)
        }
        if (inventorySiteKeys && !inventorySiteKeys.has(key)) {
          violations.push(`Stale correlated-exists ratchet entry "${key}": site no longer exists in DB query inventory; remove it from correlated-exists-ratchet.json.`)
        }
      }
    }
  }

  const maxCountBySite = new Map()
  const queriesBySite = new Map()
  const unattributedQueries = []

  for (const query of queries) {
    const count = query.correlatedExistsRisks?.length ?? 0
    if (count === 0) continue
    const siteKey = query.sites?.[0]
    if (!siteKey) {
      unattributedQueries.push(query)
      continue
    }
    const prev = maxCountBySite.get(siteKey) ?? 0
    if (count > prev) maxCountBySite.set(siteKey, count)
    if (!queriesBySite.has(siteKey)) queriesBySite.set(siteKey, [])
    queriesBySite.get(siteKey).push(query)
  }

  const unratchetedQueries = [...unattributedQueries]
  const ratchetedSites = {}

  for (const [siteKey, actual] of [...maxCountBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))) {
    const allowed = allowedBySite[siteKey]
    if (allowed === undefined) {
      violations.push(
        `Unratcheted correlated EXISTS in unbounded scan at "${siteKey}" (${actual} correlated EXISTS ${actual === 1 ? 'subquery' : 'subqueries'} per outer row). Eliminate the correlated EXISTS instead of adding to correlated-exists-ratchet.json.`,
      )
      unratchetedQueries.push(...(queriesBySite.get(siteKey) ?? []))
      continue
    }
    if (actual > allowed) {
      violations.push(
        `Ratcheted site "${siteKey}" grew beyond its correlated EXISTS cap: actual=${actual}, allowed=${allowed}. Reduce correlated EXISTS usage instead of raising the cap.`,
      )
      unratchetedQueries.push(...(queriesBySite.get(siteKey) ?? []))
      continue
    }
    ratchetedSites[siteKey] = actual
  }

  for (const query of unattributedQueries) {
    const source = typeof query.source === 'string' ? query.source : `${query.source?.file ?? 'unknown'}:${query.source?.line ?? 0}`
    violations.push(
      `Unattributed correlated EXISTS in unbounded scan at "${source}" (${query.correlatedExistsRisks.length} correlated EXISTS ${query.correlatedExistsRisks.length === 1 ? 'subquery' : 'subqueries'}).`,
    )
  }

  if (ratchet && enforceTightening) {
    for (const [siteKey, allowed] of Object.entries(allowedBySite).sort(([a], [b]) => compareCodePoint(a, b))) {
      if (!Number.isInteger(allowed) || allowed < 1) continue
      if (inventorySiteKeys && !inventorySiteKeys.has(siteKey)) continue
      const actual = maxCountBySite.get(siteKey) ?? 0
      if (actual === 0) {
        violations.push(
          `Stale correlated-exists ratchet entry "${siteKey}": 0 correlated EXISTS in scan detected; remove it from correlated-exists-ratchet.json.`,
        )
      } else if (actual < allowed) {
        violations.push(
          `Ratchet cap for "${siteKey}" can be tightened: actual=${actual}, allowed=${allowed}; lower its cap in correlated-exists-ratchet.json.`,
        )
      }
    }
  }

  return {
    actualBySite: Object.fromEntries([...maxCountBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))),
    ratchetedSites,
    unratchetedQueries,
    violations,
  }
}
