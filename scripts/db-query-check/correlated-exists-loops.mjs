export const indexCursorOpens = ['OpenRead', 'OpenWrite', 'ReopenIdx']
export const cursorReplacements = ['OpenEphemeral', 'OpenAutoindex', 'OpenPseudo', 'OpenDup', 'SorterOpen', 'VOpen', 'Close']

export const controlTransferOpcodes = new Set([
  'Goto', 'Gosub', 'If', 'IfNot', 'IfNullRow', 'IfPos', 'IfNotZero', 'IfSizeBetween',
  'IfNoHope', 'IfNotOpen', 'MustBeInt',
  'Eq', 'Ne', 'Lt', 'Le', 'Gt', 'Ge', 'ElseEq',
  'IsNull', 'NotNull', 'IsTrue',
  'SeekGE', 'SeekGT', 'SeekLE', 'SeekLT', 'SeekRowid', 'SeekEnd', 'SeekScan',
  'IdxGT', 'IdxGE', 'IdxLT', 'IdxLE',
  'Rewind', 'Last', 'Sort', 'SorterSort', 'Next', 'Prev', 'SorterNext', 'VNext',
  'NotExists', 'Found', 'NotFound', 'NoConflict',
  'RowSetTest', 'RowSetRead',
  'Filter', 'VFilter', 'Once', 'DecrJumpZero',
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
    if (!['Rewind', 'Last', 'Sort', 'SeekGE', 'SeekGT', 'SeekLE', 'SeekLT'].includes(row.opcode)) continue
    const stepOpcode = ['Rewind', 'Sort', 'SeekGE', 'SeekGT'].includes(row.opcode) ? 'Next' : 'Prev'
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
      kind: 'ephemeral',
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

  for (let offset = 0; offset < bytecode.length; offset++) {
    const row = bytecode[offset]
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
      if (eofOffset === undefined || eofOffset <= offset) continue
      let stepOffset = -1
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
      if (stepOffset < 0) continue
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
    }
    consumersByKey.set(prod.key, consumers)
  }

  return { producers, consumersByKey }
}
