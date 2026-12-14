export const indexCursorOpens = ['OpenRead', 'OpenWrite', 'ReopenIdx']
export const cursorReplacements = ['OpenEphemeral', 'OpenAutoindex', 'OpenPseudo', 'OpenDup', 'SorterOpen', 'VOpen', 'Close']

export const controlTransferOpcodes = new Set([
  'Goto', 'Gosub', 'InitCoroutine',
  'If', 'IfNot', 'IfNullRow', 'IfPos', 'IfNotZero', 'IfSizeBetween',
  'IfNoHope', 'IfNotOpen', 'MustBeInt',
  'Eq', 'Ne', 'Lt', 'Le', 'Gt', 'Ge', 'ElseEq',
  'IsNull', 'NotNull',
  'SeekGE', 'SeekGT', 'SeekLE', 'SeekLT', 'SeekRowid', 'SeekEnd', 'SeekScan',
  'IdxGT', 'IdxGE', 'IdxLT', 'IdxLE',
  'Rewind', 'Last', 'Sort', 'SorterSort', 'Next', 'Prev', 'SorterNext', 'VNext',
  'NotExists', 'Found', 'NotFound', 'NoConflict',
  'RowSetTest', 'RowSetRead',
  'Filter', 'VFilter', 'Once', 'DecrJumpZero',
])

const nonNullLiteralOpcodes = new Set(['Integer', 'Int64', 'Real', 'String8', 'String', 'Blob'])
const p2WriteOpcodes = new Set(['Variable', 'Rowid', 'Sequence', 'IsTrue'])
const p3WriteOpcodes = new Set([
  'Column', 'Function', 'PureFunc', 'MakeRecord',
  'Add', 'Subtract', 'Multiply', 'Divide', 'Remainder', 'Concat',
  'BitAnd', 'BitOr', 'ShiftLeft', 'ShiftRight',
])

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

function isBypassedBeforeTarget(bytecode, programStart, offset, destOffset) {
  const offAddr = bytecode[offset].addr
  const destAddr = bytecode[destOffset].addr
  const bypasses = target => target > offAddr && target <= destAddr

  for (let j = programStart; j < offset; j++) {
    const op = bytecode[j]
    if (op.opcode === 'BeginSubrtn') {
      const retReg = op.p2
      let subEnd = -1
      for (let k = j + 1; k < offset; k++) {
        if (bytecode[k].opcode === 'Return' && bytecode[k].p1 === retReg && bytecode[k].p3 === 1) {
          subEnd = k
          break
        }
      }
      if (subEnd > j) j = subEnd
      continue
    }
    if (op.opcode === 'Jump') {
      if (bypasses(op.p1) || bypasses(op.p2) || bypasses(op.p3)) return true
      continue
    }
    if (op.opcode === 'Yield') {
      if (op.p2 > 0 && bypasses(op.p2)) return true
      continue
    }
    if (op.opcode !== 'Gosub' && controlTransferOpcodes.has(op.opcode) && op.p2 > 0 && bypasses(op.p2)) {
      return true
    }
  }
  return false
}

function variableParamGuardedNonNull(bytecode, programStart, fromOffset, paramIdx, seekEndAddr) {
  const guardedRegs = new Map()
  for (let i = fromOffset - 1; i >= programStart; i--) {
    const op = bytecode[i]
    if (op.opcode === 'Return' && op.p3 === 1) {
      const retReg = op.p1
      while (i > programStart && !(bytecode[i].opcode === 'BeginSubrtn' && bytecode[i].p2 === retReg)) {
        i--
      }
      continue
    }
    if (op.opcode === 'Halt' || op.opcode === 'EndCoroutine' || (op.opcode === 'Return' && op.p3 === 0)) {
      break
    }
    if (op.opcode === 'IsNull' && op.p2 >= seekEndAddr) {
      if (!isBypassedBeforeTarget(bytecode, programStart, i, fromOffset)) {
        guardedRegs.set(op.p1, i)
      }
      continue
    }
    if (!guardedRegs.size) continue
    if (op.opcode === 'Variable' && guardedRegs.has(op.p2)) {
      const guardOff = guardedRegs.get(op.p2)
      if (op.p1 === paramIdx && !isBypassedBeforeTarget(bytecode, programStart, i, guardOff)) return true
      guardedRegs.delete(op.p2)
      continue
    }
    if (op.opcode === 'Null') {
      const hi = Math.max(op.p2, op.p3)
      for (let r = op.p2; r <= hi; r++) guardedRegs.delete(r)
      continue
    }
    if (op.opcode === 'Copy' || op.opcode === 'SCopy') {
      for (let delta = 0; delta <= op.p3; delta++) {
        const dst = op.p2 + delta
        if (!guardedRegs.has(dst)) continue
        const guardOff = guardedRegs.get(dst)
        guardedRegs.delete(dst)
        if (!isBypassedBeforeTarget(bytecode, programStart, i, guardOff)) {
          guardedRegs.set(op.p1 + delta, i)
        }
      }
      continue
    }
    if (op.opcode === 'Move') {
      for (let delta = 0; delta < op.p3; delta++) {
        const dst = op.p2 + delta
        if (!guardedRegs.has(dst)) continue
        const guardOff = guardedRegs.get(dst)
        guardedRegs.delete(dst)
        if (!isBypassedBeforeTarget(bytecode, programStart, i, guardOff)) {
          guardedRegs.set(op.p1 + delta, i)
        }
      }
      continue
    }
    if (nonNullLiteralOpcodes.has(op.opcode) || p2WriteOpcodes.has(op.opcode)) {
      guardedRegs.delete(op.p2)
    } else if (p3WriteOpcodes.has(op.opcode)) {
      guardedRegs.delete(op.p3)
    } else if (op.opcode === 'AggFinal') {
      guardedRegs.delete(op.p1)
    }
  }
  return false
}

function seekRegisterGuardedNonNull(bytecode, seekOffset, targetReg) {
  const { start: programStart, end: programEnd } = programBoundsForOffset(bytecode, seekOffset)
  const seekEndAddr = bytecode[seekOffset].p2
  let reg = targetReg
  let destOffset = seekOffset
  let reachedProgramStart = true

  for (let i = seekOffset - 1; i >= programStart; i--) {
    const op = bytecode[i]
    if (op.opcode === 'Return' && op.p3 === 1) {
      const retReg = op.p1
      while (i > programStart && !(bytecode[i].opcode === 'BeginSubrtn' && bytecode[i].p2 === retReg)) {
        i--
      }
      continue
    }
    if (op.opcode === 'IsNull' && op.p1 === reg && op.p2 >= seekEndAddr) {
      if (!isBypassedBeforeTarget(bytecode, programStart, i, destOffset)) return true
      continue
    }
    if (op.opcode === 'Null' && reg >= op.p2 && reg <= Math.max(op.p2, op.p3)) return false
    if (nonNullLiteralOpcodes.has(op.opcode) && op.p2 === reg) {
      return !isBypassedBeforeTarget(bytecode, programStart, i, destOffset)
    }
    if ((op.opcode === 'Copy' || op.opcode === 'SCopy') && reg >= op.p2 && reg <= op.p2 + op.p3) {
      if (isBypassedBeforeTarget(bytecode, programStart, i, destOffset)) return false
      reg = op.p1 + (reg - op.p2)
      destOffset = i
      continue
    }
    if (op.opcode === 'Move' && reg >= op.p2 && reg < op.p2 + op.p3) {
      if (isBypassedBeforeTarget(bytecode, programStart, i, destOffset)) return false
      reg = op.p1 + (reg - op.p2)
      destOffset = i
      continue
    }
    if (op.opcode === 'Variable' && op.p2 === reg) {
      if (isBypassedBeforeTarget(bytecode, programStart, i, destOffset)) return false
      return variableParamGuardedNonNull(bytecode, programStart, i, op.p1, seekEndAddr)
    }
    if (p2WriteOpcodes.has(op.opcode) && op.p2 === reg) return false
    if (p3WriteOpcodes.has(op.opcode) && op.p3 === reg) return false
    if (op.opcode === 'AggFinal' && op.p1 === reg) return false
    if (op.opcode === 'Halt' || op.opcode === 'EndCoroutine' || (op.opcode === 'Return' && op.p3 === 0)) {
      reachedProgramStart = false
      break
    }
  }

  if (!reachedProgramStart) return false
  const initTarget = bytecode[programStart]?.opcode === 'Init' ? bytecode[programStart].p2 : -1
  if (initTarget <= 0) return false
  const epilogueStart = bytecode.findIndex((row, idx) => idx > programStart && idx < programEnd && row.addr === initTarget)
  if (epilogueStart <= 0) return false
  for (let i = programEnd - 1; i >= epilogueStart; i--) {
    const op = bytecode[i]
    if (nonNullLiteralOpcodes.has(op.opcode) && op.p2 === reg) return true
    if (op.opcode === 'Null' && reg >= op.p2 && reg <= Math.max(op.p2, op.p3)) return false
    if (p2WriteOpcodes.has(op.opcode) && op.p2 === reg) return false
    if (p3WriteOpcodes.has(op.opcode) && op.p3 === reg) return false
  }
  return false
}

export function isUniqueExactSeek(db, bytecode, offset, source, uniqueIndexCache) {
  const row = bytecode[offset]
  if (row.opcode === 'SeekRowid') return true
  if (!['SeekGE', 'SeekLE'].includes(row.opcode)) return false
  if (source.type === 'table') {
    if (Number(row.p4) <= 0) return false
    const end = bytecode[offset + 1]
    const exactEquality = end?.addr === row.addr + 1 &&
      end.opcode === (row.opcode === 'SeekGE' ? 'IdxGT' : 'IdxLT') &&
      end.p1 === row.p1 && end.p2 === row.p2 && end.p3 === row.p3 && end.p4 === row.p4
    if (!exactEquality) return false
    const key = `pk:${source.tbl_name}`
    if (!uniqueIndexCache.has(key)) {
      const quoted = `"${source.tbl_name.replaceAll('"', '""')}"`
      const pkCols = db.prepare(`PRAGMA table_info(${quoted})`).all().filter(col => col.pk > 0)
      uniqueIndexCache.set(key, pkCols.length)
    }
    const pkColCount = uniqueIndexCache.get(key)
    return pkColCount > 0 && Number(row.p4) >= pkColCount
  }
  if (source.type !== 'index') return false
  const end = bytecode[offset + 1]
  const exactEquality = end?.addr === row.addr + 1 &&
    end.opcode === (row.opcode === 'SeekGE' ? 'IdxGT' : 'IdxLT') &&
    end.p1 === row.p1 && end.p2 === row.p2 && end.p3 === row.p3 && end.p4 === row.p4
  if (!exactEquality) return false
  const key = `${source.tbl_name}:${source.name}`
  if (!uniqueIndexCache.has(key)) {
    const quoted = `"${source.tbl_name.replaceAll('"', '""')}"`
    const meta = db.prepare(`PRAGMA index_list(${quoted})`).all().find(item => item.name === source.name)
    if (!meta?.unique) {
      uniqueIndexCache.set(key, [])
    } else {
      const tableCols = new Map(db.prepare(`PRAGMA table_info(${quoted})`).all().map(col => [col.name, col.notnull === 1]))
      const indexCols = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(source.name)
      uniqueIndexCache.set(key, indexCols.map(col => col.name != null && tableCols.get(col.name) === true))
    }
  }
  const uniqueColNotNull = uniqueIndexCache.get(key)
  if (uniqueColNotNull.length === 0 || Number(row.p4) < uniqueColNotNull.length) return false
  for (let colIdx = 0; colIdx < uniqueColNotNull.length; colIdx++) {
    if (uniqueColNotNull[colIdx]) continue
    if (!seekRegisterGuardedNonNull(bytecode, offset, row.p3 + colIdx)) return false
  }
  return true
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
    const active = indexCursors.get(row.p1) ?? tableCursors.get(row.p1)
    if (!active || !['SeekGE', 'SeekGT', 'SeekLE', 'SeekLT'].includes(row.opcode)) continue
    const isRowidRange = active.source.type === 'table' && Number(row.p4) === 0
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
      const validBackTarget = isRowidRange
        ? candidate.p2 > row.addr && candidate.p2 < candidate.addr
        : candidate.p2 > row.addr && candidate.p2 <= (stopOp?.addr ?? row.addr + 1)
      if (candidate.opcode === stepOpcode && candidate.p1 === row.p1 && validBackTarget) {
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

export function findPersistedScanLoops(bytecode, roots) {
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

export function programBoundsForOffset(bytecode, offset) {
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

export function buildProgramAddrMap(bytecode, programStart, programEnd) {
  const map = new Map()
  for (let i = programStart; i < programEnd; i++) {
    map.set(bytecode[i].addr, i)
  }
  return map
}

export function findEphemeralScanLoops(bytecode) {
  const ephemeralRoots = new Map()
  const insertRootAtOffset = new Map()
  const loops = []
  for (let offset = 0; offset < bytecode.length; offset++) {
    const row = bytecode[offset]
    if (row.addr === 0) ephemeralRoots.clear()
    if (row.opcode === 'OpenEphemeral' || row.opcode === 'OpenAutoindex') {
      ephemeralRoots.set(row.p1, row.p1)
      continue
    }
    if (row.opcode === 'OpenDup') {
      const root = ephemeralRoots.get(row.p2)
      if (root !== undefined) ephemeralRoots.set(row.p1, root)
      else ephemeralRoots.delete(row.p1)
      continue
    }
    if (indexCursorOpens.includes(row.opcode) || cursorReplacements.includes(row.opcode)) {
      ephemeralRoots.delete(row.p1)
      continue
    }
    if ((row.opcode === 'Insert' || row.opcode === 'IdxInsert') && ephemeralRoots.has(row.p1)) {
      insertRootAtOffset.set(offset, ephemeralRoots.get(row.p1))
      continue
    }
    if (!ephemeralRoots.has(row.p1)) continue
    if (!['Rewind', 'Last', 'Sort', 'SeekGE', 'SeekGT', 'SeekLE', 'SeekLT'].includes(row.opcode)) continue
    const stepOpcode = ['Rewind', 'Sort', 'SeekGE', 'SeekGT'].includes(row.opcode) ? 'Next' : 'Prev'
    const allowFifoDrain = row.opcode === 'Rewind' || row.opcode === 'Last'
    let stepOffset = -1
    let sawDelete = false
    for (let i = offset + 1; i < bytecode.length; i++) {
      const candidate = bytecode[i]
      if (candidate.addr === 0) break
      if (candidate.p1 === row.p1 && (indexCursorOpens.includes(candidate.opcode) || cursorReplacements.includes(candidate.opcode))) break
      if (allowFifoDrain && candidate.opcode === 'Delete' && candidate.p1 === row.p1) {
        sawDelete = true
      }
      if (candidate.opcode === stepOpcode && candidate.p1 === row.p1 && candidate.p2 > row.addr) {
        stepOffset = i
        break
      }
      if (allowFifoDrain && sawDelete && candidate.opcode === 'Goto' && candidate.p2 === row.addr) {
        stepOffset = i
        break
      }
    }
    if (stepOffset < 0) continue
    const { start: programStart, end: programEnd } = programBoundsForOffset(bytecode, offset)
    loops.push({
      kind: 'ephemeral',
      cursor: row.p1,
      rootCursor: ephemeralRoots.get(row.p1),
      offset,
      stepOffset,
      opcode: row.opcode,
      addr: row.addr,
      programStart,
      programEnd,
    })
  }
  return { loops, insertRootAtOffset }
}

export function findSorterScanLoops(bytecode, ranges) {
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
    let isGroupBy = false
    for (let i = offset + 1; i < stepOffset; i++) {
      if (insideNestedSubroutine(i, offset, stepOffset, ranges)) continue
      const op = bytecode[i]
      if (['AggStep', 'AggStep1'].includes(op.opcode)) {
        isGroupBy = true
        break
      }
      if (op.opcode === 'Compare' && bytecode[i + 1]?.opcode === 'Jump' && bytecode[i + 2]?.opcode === 'Gosub') {
        isGroupBy = true
        break
      }
    }
    const { start: programStart, end: programEnd } = programBoundsForOffset(bytecode, offset)
    sorterLoops.push({
      kind: 'sorter',
      cursor: row.p1,
      offset,
      stepOffset,
      addr: row.addr,
      isGroupBy,
      programStart,
      programEnd,
    })
  }
  return sorterLoops
}

export function findCoroutinesAndConsumers(bytecode, rangeByStart, addrMapByProgram) {
  const producers = []
  const consumersByKey = new Map()
  const enclosingProducersByKey = new Map()
  const enclosingMaterializationsByKey = new Map()
  const materializationBlocks = []

  for (let offset = 0; offset < bytecode.length; offset++) {
    const row = bytecode[offset]
    if (row.opcode === 'Once' && row.p2 > 0) {
      const { start: programStart, end: programEnd } = programBoundsForOffset(bytecode, offset)
      const endOffset = addrMapByProgram.get(programStart)?.get(row.p2)
      if (endOffset !== undefined && endOffset > offset && bytecode[endOffset].opcode === 'Return' && (bytecode[endOffset].p3 === 0 || bytecode[endOffset].p3 === 1)) {
        materializationBlocks.push({
          key: `${programStart}:once:${offset}`,
          startOffset: offset,
          endOffset,
          programStart,
          programEnd,
        })
      }
      continue
    }
    if (row.opcode !== 'InitCoroutine' || row.p2 <= 0) continue
    const { start: programStart, end: programEnd } = programBoundsForOffset(bytecode, offset)
    const addrToOffset = addrMapByProgram.get(programStart)
    const entryOffset = addrToOffset?.get(row.p3)
    const jumpOverOffset = addrToOffset?.get(row.p2)
    if (entryOffset === undefined || jumpOverOffset === undefined || entryOffset >= jumpOverOffset) continue
    let endOffset = -1
    for (let i = jumpOverOffset - 1; i >= entryOffset; i--) {
      if (bytecode[i].opcode === 'EndCoroutine' && bytecode[i].p1 === row.p1) {
        endOffset = i
        break
      }
    }
    if (endOffset < 0) continue
    const key = `${programStart}:${row.p1}:${entryOffset}`
    producers.push({
      key,
      coroReg: row.p1,
      entryAddr: row.p3,
      entryOffset,
      endOffset,
      programStart,
      programEnd,
    })
  }

  for (const prod of producers) {
    const addrToOffset = addrMapByProgram.get(prod.programStart)
    const consumers = []
    const enclosing = new Set()
    const enclosingMats = new Set()
    for (let offset = prod.programStart; offset < prod.programEnd; offset++) {
      if (offset >= prod.entryOffset && offset <= prod.endOffset) continue
      const row = bytecode[offset]
      if (row.opcode !== 'Yield' || row.p1 !== prod.coroReg || row.p2 <= 0) continue
      let matchingInit = true
      for (let i = offset - 1; i >= prod.programStart; i--) {
        const prev = bytecode[i]
        if (prev.opcode === 'InitCoroutine' && prev.p1 === prod.coroReg) {
          matchingInit = prev.p3 === prod.entryAddr
          break
        }
      }
      if (!matchingInit) continue
      const eofOffset = addrToOffset?.get(row.p2)
      if (eofOffset === undefined) continue
      let stepOffset = -1
      if (eofOffset > offset) {
        for (let i = offset + 1; i < eofOffset; i++) {
          const candidate = bytecode[i]
          if (candidate.opcode === 'BeginSubrtn') {
            const sub = rangeByStart.get(i)
            if (sub) i = sub.end
            continue
          }
          if (candidate.opcode === 'Goto' && candidate.p2 === row.addr) {
            stepOffset = i
          }
        }
      }
      if (stepOffset >= 0) {
        consumers.push({
          kind: 'coroutine',
          coroKey: prod.key,
          coroReg: prod.coroReg,
          offset,
          stepOffset,
          opcode: row.opcode,
          addr: row.addr,
          programStart: prod.programStart,
          programEnd: prod.programEnd,
        })
      } else {
        let innermost = null
        for (const candidate of producers) {
          if (candidate === prod || candidate.programStart !== prod.programStart) continue
          if (offset < candidate.entryOffset || offset > candidate.endOffset) continue
          if (!innermost || (candidate.endOffset - candidate.entryOffset) < (innermost.endOffset - innermost.entryOffset)) {
            innermost = candidate
          }
        }
        if (innermost) {
          enclosing.add(innermost)
        } else {
          let innermostMat = null
          for (const mat of materializationBlocks) {
            if (mat.programStart !== prod.programStart) continue
            if (offset <= mat.startOffset || offset >= mat.endOffset) continue
            if (!innermostMat || (mat.endOffset - mat.startOffset) < (innermostMat.endOffset - innermostMat.startOffset)) {
              innermostMat = mat
            }
          }
          if (innermostMat) enclosingMats.add(innermostMat)
        }
      }
    }
    consumersByKey.set(prod.key, consumers)
    if (enclosing.size) enclosingProducersByKey.set(prod.key, [...enclosing])
    if (enclosingMats.size) enclosingMaterializationsByKey.set(prod.key, [...enclosingMats])
  }

  return { producers, consumersByKey, enclosingProducersByKey, enclosingMaterializationsByKey }
}
