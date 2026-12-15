import {
  controlTransferOpcodes,
  programBoundsForOffset,
} from './correlated-exists-loops.mjs'
import {
  cursorReplacements,
  findIndexLoops,
  findSubroutineRanges,
  indexCursorOpens,
  insideNestedSubroutine,
  isUniqueExactSeek,
} from './correlated-exists.mjs'
import {
  COMPARISON_BRANCH_OPCODES,
  SQLITE_STOREP2_FLAG,
  writtenRegisters,
} from './flattened-exists-taint.mjs'

export const defaultOrderedStreamColumn = column =>
  /^(?:seq|created_at|updated_at|occurred_at|sent_at|timestamp)$/i.test(column) ||
  /_(?:seq|created_at|updated_at|occurred_at|sent_at|timestamp)$/i.test(column)

export function propagateRegisterTaint(row, tainted) {
  if (row.opcode === 'Copy' || row.opcode === 'SCopy') {
    const count = row.opcode === 'Copy' ? row.p3 + 1 : 1
    for (let slot = 0; slot < count; slot++) {
      if (tainted.has(row.p1 + slot)) tainted.add(row.p2 + slot)
      else tainted.delete(row.p2 + slot)
    }
    return true
  }
  if (row.opcode === 'Move') {
    for (let slot = 0; slot < row.p3; slot++) {
      if (tainted.has(row.p1 + slot)) tainted.add(row.p2 + slot)
      else tainted.delete(row.p2 + slot)
      tainted.delete(row.p1 + slot)
    }
    return true
  }
  if (row.opcode === 'Affinity' || row.opcode === 'RealAffinity' || row.opcode === 'Cast' || row.opcode === 'MustBeInt') {
    return true
  }
  if (['Variable', 'Integer', 'Int64', 'Real', 'String8', 'String', 'Blob'].includes(row.opcode)) {
    tainted.delete(row.p2)
    return true
  }
  if (row.opcode === 'Null') {
    for (let reg = row.p2; reg <= Math.max(row.p2, row.p3); reg++) tainted.delete(reg)
    return true
  }
  if (['Function', 'PureFunc'].includes(row.opcode)) {
    const match = /\((\d+)\)\s*$/.exec(String(row.p4 ?? ''))
    const argCount = Number(row.p5 || (match ? Number(match[1]) : 0))
    let any = false
    for (let slot = 0; slot < argCount; slot++) {
      if (tainted.has(row.p2 + slot)) any = true
    }
    if (any) tainted.add(row.p3)
    else tainted.delete(row.p3)
    return true
  }
  if (['Add', 'Subtract', 'Multiply', 'Divide', 'Remainder', 'Concat'].includes(row.opcode)) {
    if (tainted.has(row.p1) || tainted.has(row.p2)) tainted.add(row.p3)
    else tainted.delete(row.p3)
    return true
  }
  return false
}

export function droppedRangeBoundSeeks(db, bytecode, roots, params, recordBound, boundedIndexWork) {
  const ranges = findSubroutineRanges(bytecode)
  const indexCursors = new Map()
  const tableCursors = new Map()
  const indexInfoCache = new Map()
  const risks = []
  const getIndexColumns = name => {
    if (!indexInfoCache.has(name)) {
      indexInfoCache.set(name, db.prepare('SELECT seqno, cid, name, desc FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno').all(name))
    }
    return indexInfoCache.get(name)
  }

  for (const [offset, row] of bytecode.entries()) {
    if (row.addr === 0) {
      indexCursors.clear()
      tableCursors.clear()
    }
    if (indexCursorOpens.includes(row.opcode)) {
      const source = row.p3 === 0 ? roots.get(row.p2) : undefined
      if (source?.type === 'index') {
        indexCursors.set(row.p1, { openOffset: offset, source })
        tableCursors.delete(row.p1)
      } else if (source?.type === 'table') {
        tableCursors.set(row.p1, { openOffset: offset, source })
        indexCursors.delete(row.p1)
      } else {
        indexCursors.delete(row.p1)
        tableCursors.delete(row.p1)
      }
    } else if (cursorReplacements.includes(row.opcode)) {
      indexCursors.delete(row.p1)
      tableCursors.delete(row.p1)
    }

    const active = indexCursors.get(row.p1)
    if (!active || !['SeekGE', 'SeekLE'].includes(row.opcode)) continue
    const boundCols = Number(row.p4)
    if (!Number.isInteger(boundCols) || boundCols <= 0) continue
    const end = bytecode[offset + 1]
    const exactEquality = end?.addr === row.addr + 1 &&
      end.opcode === (row.opcode === 'SeekGE' ? 'IdxGT' : 'IdxLT') &&
      end.p1 === row.p1 && end.p2 === row.p2 && end.p3 === row.p3 && end.p4 === row.p4
    if (!exactEquality) continue

    const indexColumns = getIndexColumns(active.source.name)
    if (boundCols >= indexColumns.length) continue
    const nextCol = indexColumns[boundCols]
    if (!nextCol?.name) continue

    const stepOpcode = row.opcode === 'SeekGE' ? 'Next' : 'Prev'
    let stepOffset = -1
    for (let i = offset + 2; i < bytecode.length; i++) {
      const candidate = bytecode[i]
      if (candidate.addr === 0) break
      if (candidate.p1 === row.p1 && (indexCursorOpens.includes(candidate.opcode) || cursorReplacements.includes(candidate.opcode))) break
      if (candidate.opcode === stepOpcode && candidate.p1 === row.p1 && candidate.p2 === end.addr) {
        stepOffset = i
        break
      }
    }
    if (stepOffset < 0) continue

    const seek = { offset, openOffset: active.openOffset }
    const location = { cursor: row.p1, opcode: row.opcode, address: row.addr }

    let companionTableCursor
    const nextColRegs = new Set()
    let droppedFilter = false
    let unboundedAgg = false
    for (let i = offset + 2; i < stepOffset; i++) {
      if (insideNestedSubroutine(i, offset, stepOffset, ranges)) continue
      const op = bytecode[i]
      if (op.opcode === 'DeferredSeek' && op.p1 === row.p1 && tableCursors.get(op.p3)?.source.tbl_name === active.source.tbl_name) {
        companionTableCursor = op.p3
        continue
      }
      if (op.opcode === 'Column') {
        const isNextIndexCol = op.p1 === row.p1 && op.p2 === boundCols
        const isNextTableCol = companionTableCursor !== undefined && op.p1 === companionTableCursor && nextCol.cid >= 0 && op.p2 === nextCol.cid
        if (isNextIndexCol || isNextTableCol) nextColRegs.add(op.p3)
        else nextColRegs.delete(op.p3)
        continue
      }
      if (propagateRegisterTaint(op, nextColRegs)) continue
      if (['Lt', 'Le', 'Gt', 'Ge'].includes(op.opcode) && (nextColRegs.has(op.p1) || nextColRegs.has(op.p3))) {
        droppedFilter = true
        break
      }
      if (['AggStep', 'AggStep1'].includes(op.opcode) && /^(?:max|min)\(/i.test(String(op.p4 ?? '')) && nextColRegs.has(op.p2)) {
        const afterAgg = bytecode[i + 1]
        const exitsLoopImmediately = afterAgg?.opcode === 'Goto' && afterAgg.p2 > bytecode[stepOffset].addr
        if (!exitsLoopImmediately) {
          unboundedAgg = true
          break
        }
      }
    }
    if (!droppedFilter && !unboundedAgg) continue
    if (recordBound(active.source, boundedIndexWork(bytecode, active.source.rootpage, params, seek), location)) continue

    risks.push({
      table: active.source.tbl_name,
      index: active.source.name,
      columns: indexColumns.slice(0, boundCols).map(col => col.name),
      unboundedColumn: nextCol.name,
      ...location,
      detail: `${row.opcode} on index ${active.source.name} at bytecode address ${row.addr}, cursor ${row.p1}`,
      reason: droppedFilter
        ? `index seek binds only prefix (${indexColumns.slice(0, boundCols).map(col => col.name).join(', ')}); subsequent index column ${nextCol.name} is range-filtered post-seek instead of bounding the index range`
        : `index seek binds only prefix (${indexColumns.slice(0, boundCols).map(col => col.name).join(', ')}) and scans the full partition to compute ${nextCol.name} extremum instead of a bounded seek`,
    })
  }
  return risks
}

export function uncorrelatedSubquerySeeks(db, bytecode, roots, plan, params, recordBound, boundedIndexWork) {
  if (!plan.some(row => /^CORRELATED\b/.test(row.detail))) return []
  const ranges = findSubroutineRanges(bytecode)
  const uniqueIndexCache = new Map()
  const risks = []

  for (const range of ranges) {
    const firstOp = bytecode.slice(range.start + 1, range.end).find(op => op.opcode !== 'Noop')
    if (firstOp?.opcode === 'Once' && firstOp.p2 === range.endAddr) continue

    const gosubSites = []
    for (let i = 0; i < bytecode.length; i++) {
      if (bytecode[i].opcode === 'Gosub' && bytecode[i].p2 === range.entryAddr) gosubSites.push(i)
    }
    if (gosubSites.length > 0 && gosubSites.every(site => bytecode[site - 1]?.opcode === 'Once')) continue

    const innerCursors = new Map()
    const outerTainted = new Set()
    let readsOuterColumn = false
    const seeks = []

    for (const i of gosubSites) {
      for (let k = i - 1; k >= 0; k--) {
        const prev = bytecode[k]
        if (prev.addr + 1 !== bytecode[k + 1].addr) break
        if (['Column', 'VColumn'].includes(prev.opcode)) outerTainted.add(prev.p3)
        else if (['Rowid', 'IdxRowid'].includes(prev.opcode)) outerTainted.add(prev.p2)
        else if (['Copy', 'SCopy', 'Move', 'Affinity', 'Cast', 'RealAffinity', 'Noop'].includes(prev.opcode)) propagateRegisterTaint(prev, outerTainted)
        else break
      }
    }

    let skipOnceUntil = -1
    const coalesceGuardedUntil = new Map()
    for (let i = range.start + 1; i < range.end; i++) {
      if (insideNestedSubroutine(i, range.start, range.end, ranges)) continue
      const op = bytecode[i]
      if (op.addr < skipOnceUntil) continue
      if (op.opcode === 'Once' && op.p2 > op.addr && op.p2 <= range.endAddr) {
        skipOnceUntil = op.p2
        continue
      }
      if (op.opcode === 'NotNull' && outerTainted.has(op.p1) && op.p2 > op.addr) {
        coalesceGuardedUntil.set(op.p1, Math.max(coalesceGuardedUntil.get(op.p1) ?? -1, op.p2))
        continue
      }
      if (indexCursorOpens.includes(op.opcode)) {
        const source = op.p3 === 0 ? roots.get(op.p2) : undefined
        innerCursors.set(op.p1, { openOffset: i, source })
        continue
      }
      if (cursorReplacements.includes(op.opcode)) {
        if (op.opcode !== 'Close') innerCursors.set(op.p1, { openOffset: i, source: undefined })
        else innerCursors.delete(op.p1)
        continue
      }
      if (['Column', 'VColumn'].includes(op.opcode)) {
        if (!innerCursors.has(op.p1)) {
          outerTainted.add(op.p3)
          readsOuterColumn = true
        } else if ((coalesceGuardedUntil.get(op.p3) ?? -1) <= op.addr) {
          outerTainted.delete(op.p3)
        }
        continue
      }
      if (['Rowid', 'IdxRowid'].includes(op.opcode)) {
        if (!innerCursors.has(op.p1)) {
          outerTainted.add(op.p2)
          readsOuterColumn = true
        } else if ((coalesceGuardedUntil.get(op.p2) ?? -1) <= op.addr) {
          outerTainted.delete(op.p2)
        }
        continue
      }
      if (propagateRegisterTaint(op, outerTainted)) {
        for (const [reg, until] of coalesceGuardedUntil) {
          if (op.addr < until) outerTainted.add(reg)
        }
        continue
      }
      if (['SeekGE', 'SeekGT', 'SeekLE', 'SeekLT', 'SeekRowid'].includes(op.opcode)) {
        const inner = innerCursors.get(op.p1)
        if (!inner?.source) continue
        const keyCount = op.opcode === 'SeekRowid' ? 1 : Number(op.p4)
        let bindsOuter = false
        for (let slot = 0; slot < keyCount; slot++) {
          if (outerTainted.has(op.p3 + slot)) bindsOuter = true
        }
        const uniqueExact = isUniqueExactSeek(db, bytecode, i, inner.source, uniqueIndexCache)
        seeks.push({ offset: i, openOffset: inner.openOffset, source: inner.source, bindsOuter, uniqueExact })
      }
    }

    if (!readsOuterColumn || !seeks.length || seeks.some(seek => seek.bindsOuter)) continue
    for (const seek of seeks) {
      if (seek.source.type !== 'index' || seek.uniqueExact) continue
      const row = bytecode[seek.offset]
      const location = { cursor: row.p1, opcode: row.opcode, address: row.addr }
      if (recordBound(seek.source, boundedIndexWork(bytecode, seek.source.rootpage, params, seek), location)) continue
      risks.push({
        table: seek.source.tbl_name,
        index: seek.source.name,
        ...location,
        detail: `${row.opcode} on index ${seek.source.name} inside correlated subquery at bytecode address ${row.addr}, cursor ${row.p1}`,
        reason: 'correlated subquery index seek binds no outer column; inner index is re-scanned for every outer row',
      })
    }
  }
  return risks
}

function findTopNSortCursors(plan, bytecode, mainEnd) {
  const cursors = new Set()
  const hasFullTempSort = plan.some(row => /\bUSE TEMP B-TREE FOR ORDER BY\b/.test(row.detail) && !/\bLAST TERM OF ORDER BY\b/.test(row.detail))
  if (!hasFullTempSort) return cursors
  const sorterCursors = new Set()
  const keyedEphemeralCursors = new Set()
  const insertedCursors = new Set()
  const deletedCursors = new Set()
  for (let i = 0; i < mainEnd; i++) {
    const op = bytecode[i]
    if (op.opcode === 'SorterOpen') sorterCursors.add(op.p1)
    if (op.opcode === 'OpenEphemeral' && String(op.p4 ?? '').startsWith('k(')) keyedEphemeralCursors.add(op.p1)
    if (op.opcode === 'IdxInsert') insertedCursors.add(op.p1)
    if (op.opcode === 'Delete') deletedCursors.add(op.p1)
  }
  for (let i = 0; i < mainEnd; i++) {
    const op = bytecode[i]
    if (op.opcode !== 'SorterSort' || !sorterCursors.has(op.p1)) continue
    let nextIdx = -1
    for (let j = i + 1; j < mainEnd; j++) {
      if (bytecode[j].opcode === 'SorterNext' && bytecode[j].p1 === op.p1) {
        nextIdx = j
        break
      }
    }
    if (nextIdx < 0) continue
    const nextAddr = bytecode[nextIdx].addr
    for (let j = i + 1; j < nextIdx; j++) {
      if (bytecode[j].opcode === 'DecrJumpZero' && bytecode[j].p2 > nextAddr) {
        cursors.add(op.p1)
        break
      }
    }
  }
  for (const cur of keyedEphemeralCursors) {
    if (insertedCursors.has(cur) && deletedCursors.has(cur)) cursors.add(cur)
  }
  return cursors
}

function findDistinctGroupTempCursors(plan, bytecode, mainEnd) {
  const cursors = new Set()
  const hasTempDistinctOrGroup = plan.some(row => /\bUSE TEMP B-TREE FOR (?:DISTINCT|GROUP BY)\b/.test(row.detail))
  if (!hasTempDistinctOrGroup) return cursors
  for (let i = 0; i < mainEnd; i++) {
    const op = bytecode[i]
    if (op.opcode === 'SorterOpen') cursors.add(op.p1)
    if (op.opcode === 'OpenEphemeral' && String(op.p4 ?? '').startsWith('k(')) cursors.add(op.p1)
  }
  return cursors
}

function leadingSortKeyMatchesLoopOrStream(bytecode, roots, loop, insertOffset, ranges, getIndexColumns, getTableColumns, orderedStreamColumn) {
  const insertOp = bytecode[insertOffset]
  let startReg
  for (let i = insertOffset - 1; i > loop.offset; i--) {
    if (insideNestedSubroutine(i, loop.offset, insertOffset, ranges)) continue
    const op = bytecode[i]
    if (op.opcode === 'MakeRecord' && op.p3 === insertOp.p2) {
      startReg = op.p1
      break
    }
  }
  if (startReg === undefined) return false
  const cursorSources = new Map()
  const regOrigin = new Map()
  for (let i = 0; i < insertOffset; i++) {
    const op = bytecode[i]
    if (op.addr === 0 && i > 0) break
    if (['OpenRead', 'OpenWrite', 'ReopenIdx'].includes(op.opcode)) {
      if (op.p3 === 0 && roots.has(op.p2)) cursorSources.set(op.p1, roots.get(op.p2))
      else cursorSources.delete(op.p1)
      continue
    }
    if (cursorReplacements.includes(op.opcode)) {
      cursorSources.delete(op.p1)
      continue
    }
    if (i < loop.offset) continue
    if (insideNestedSubroutine(i, loop.offset, insertOffset, ranges)) continue
    if (op.opcode === 'Column') {
      const src = cursorSources.get(op.p1)
      if (src) regOrigin.set(op.p3, { source: src, colIdx: op.p2 })
      else regOrigin.delete(op.p3)
      continue
    }
    if (['Copy', 'SCopy'].includes(op.opcode)) {
      const count = op.opcode === 'Copy' ? (op.p3 ?? 0) + 1 : 1
      for (let k = 0; k < count; k++) {
        if (regOrigin.has(op.p1 + k)) regOrigin.set(op.p2 + k, regOrigin.get(op.p1 + k))
        else regOrigin.delete(op.p2 + k)
      }
      continue
    }
    if (op.opcode === 'Move') {
      for (let k = 0; k < op.p3; k++) {
        if (regOrigin.has(op.p1 + k)) regOrigin.set(op.p2 + k, regOrigin.get(op.p1 + k))
        else regOrigin.delete(op.p2 + k)
      }
      continue
    }
    if (['Integer', 'Int64', 'Real', 'String8', 'String', 'Blob', 'Null', 'Variable', 'Function', 'PureFunc'].includes(op.opcode)) {
      const target = ['Function', 'PureFunc'].includes(op.opcode) ? op.p3 : op.p2
      regOrigin.delete(target)
    }
  }
  const origin = regOrigin.get(startReg)
  if (!origin) return false
  if (origin.source.tbl_name === loop.source.tbl_name) return true
  const cols = origin.source.type === 'index'
    ? getIndexColumns(origin.source.name)
    : getTableColumns(origin.source.tbl_name)
  const colName = cols[origin.colIdx]?.name
  return Boolean(colName && orderedStreamColumn(colName))
}

function isEarlyExitSingleRowLoop(bytecode, loop) {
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

function isExistsSemiJoinOuter(bytecode, outer, inner) {
  const stepAddr = bytecode[outer.stepOffset].addr
  const beforeStep = bytecode[outer.stepOffset - 1]
  if (beforeStep?.opcode !== 'Goto' || beforeStep.p2 <= stepAddr) return false
  for (let i = inner.stepOffset + 1; i < outer.stepOffset - 1; i++) {
    const op = bytecode[i]
    if (op.p2 === stepAddr && ['Goto', 'If', 'IfNot', 'Eq', 'Ne', 'Lt', 'Le', 'Gt', 'Ge', 'IsNull', 'NotNull', 'IfPos', 'DecrJumpZero', 'Found', 'NotFound'].includes(op.opcode)) {
      return false
    }
  }
  return true
}

function hasStreamingLoopLimit(bytecode, loop, ranges) {
  const stepAddr = bytecode[loop.stepOffset].addr
  let hasResetSorter = false
  let hasExitIfNot = false
  for (let i = loop.offset + 2; i < loop.stepOffset; i++) {
    if (insideNestedSubroutine(i, loop.offset, loop.stepOffset, ranges)) continue
    const op = bytecode[i]
    if (op.opcode === 'DecrJumpZero' && op.p2 > stepAddr) return true
    if (op.opcode === 'ResetSorter') hasResetSorter = true
    if (op.opcode === 'IfNot' && op.p2 > stepAddr) hasExitIfNot = true
  }
  return hasResetSorter && hasExitIfNot
}

const INVARIANT_LITERAL_OPCODES = new Set(['Variable', 'Integer', 'Int64', 'Real', 'String8', 'String', 'Blob', 'Null'])

function isLiteralNullReg(bytecode, programStart, beforeOffset, register) {
  let reg = register
  for (let i = beforeOffset - 1; i >= programStart; i--) {
    const op = bytecode[i]
    if (op.opcode === 'Null') {
      if (reg >= op.p2 && reg <= Math.max(op.p2, op.p3)) return true
      continue
    }
    if (op.opcode === 'Copy' || op.opcode === 'SCopy' || op.opcode === 'IntCopy') {
      const count = op.opcode === 'Copy' ? (op.p3 ?? 0) + 1 : 1
      if (reg >= op.p2 && reg < op.p2 + count) reg += op.p1 - op.p2
      continue
    }
    if (op.opcode === 'Move') {
      if (reg >= op.p2 && reg < op.p2 + op.p3) reg += op.p1 - op.p2
      continue
    }
    if (['Affinity', 'RealAffinity', 'Noop'].includes(op.opcode)) continue
    if (writtenRegisters(op).includes(reg)) return false
    if (controlTransferOpcodes.has(op.opcode) && op.opcode !== 'IsNull' && op.opcode !== 'NotNull') return false
  }
  return false
}

function hasForwardJumpInLoop(bytecode, bodyStart, opOffset, matches, ranges) {
  for (let i = bodyStart; i < opOffset; i++) {
    if (insideNestedSubroutine(i, bodyStart - 1, opOffset, ranges)) continue
    const prev = bytecode[i]
    if (prev.opcode === 'Gosub') continue
    if (COMPARISON_BRANCH_OPCODES.has(prev.opcode) && (prev.p5 & SQLITE_STOREP2_FLAG) !== 0) continue
    if (prev.opcode === 'Jump') {
      if (matches(prev.addr, prev.p1) || matches(prev.addr, prev.p2) || matches(prev.addr, prev.p3)) return true
      continue
    }
    if (controlTransferOpcodes.has(prev.opcode) && prev.p2 > 0 && matches(prev.addr, prev.p2)) {
      return true
    }
  }
  return false
}

function isBypassedInLoop(bytecode, bodyStart, opOffset, stepAddr, ranges) {
  const opAddr = bytecode[opOffset].addr
  return hasForwardJumpInLoop(bytecode, bodyStart, opOffset, (_prevAddr, target) => target > opAddr && target < stepAddr, ranges)
}

function isDefBypassedInLoop(bytecode, bodyStart, opOffset, defAddr, ranges) {
  if (defAddr < 0) return false
  const opAddr = bytecode[opOffset].addr
  return hasForwardJumpInLoop(bytecode, bodyStart, opOffset, (prevAddr, target) => prevAddr < defAddr && target > defAddr && target <= opAddr, ranges)
}

function copyOrMoveRegDefMap(op, regMap, targetDefAddr, isSourceValid) {
  if (op.opcode === 'Copy' || op.opcode === 'SCopy' || op.opcode === 'IntCopy') {
    const count = op.opcode === 'Copy' ? (op.p3 ?? 0) + 1 : 1
    const snapshot = Array.from({ length: count }, (_, slot) => {
      const srcDef = regMap.get(op.p1 + slot)
      return srcDef !== undefined && isSourceValid(srcDef) ? (targetDefAddr >= 0 ? targetDefAddr : srcDef) : undefined
    })
    for (let slot = 0; slot < count; slot++) {
      if (snapshot[slot] !== undefined) regMap.set(op.p2 + slot, snapshot[slot])
      else regMap.delete(op.p2 + slot)
    }
    return true
  }
  if (op.opcode === 'Move') {
    const snapshot = Array.from({ length: op.p3 }, (_, slot) => {
      const srcDef = regMap.get(op.p1 + slot)
      return srcDef !== undefined && isSourceValid(srcDef) ? (targetDefAddr >= 0 ? targetDefAddr : srcDef) : undefined
    })
    for (let slot = 0; slot < op.p3; slot++) regMap.delete(op.p1 + slot)
    for (let slot = 0; slot < op.p3; slot++) {
      if (snapshot[slot] !== undefined) regMap.set(op.p2 + slot, snapshot[slot])
      else regMap.delete(op.p2 + slot)
    }
    return true
  }
  return false
}

function updateInvariantRegs(op, invariantRegs, defAddr, isSourceValid = () => true) {
  if (INVARIANT_LITERAL_OPCODES.has(op.opcode)) {
    if (op.opcode === 'Null') {
      for (let reg = op.p2; reg <= Math.max(op.p2, op.p3); reg++) invariantRegs.set(reg, defAddr)
    } else {
      invariantRegs.set(op.p2, defAddr)
    }
    return
  }
  if (copyOrMoveRegDefMap(op, invariantRegs, defAddr, isSourceValid)) return
  if (op.opcode === 'Affinity' || op.opcode === 'RealAffinity' || op.opcode === 'MustBeInt') return
  for (const reg of writtenRegisters(op)) invariantRegs.delete(reg)
}

function findRedundantRangeFilterColumn(bytecode, loop, indexColumns, ranges) {
  if (loop.exactEquality || loop.source.type !== 'index') return null
  const seekCols = loop.boundCols
  const stopCols = loop.stopOp ? Number(loop.stopOp.p4) : 0
  const maxCols = Math.max(seekCols, stopCols)
  if (maxCols <= 0 || maxCols > indexColumns.length) return null
  const rangeColIdx = maxCols - 1
  const rangeCol = indexColumns[rangeColIdx]
  if (!rangeCol?.name) return null
  const isDesc = Boolean(rangeCol.desc)

  const { start: programStart, end: programEnd } = programBoundsForOffset(bytecode, loop.offset)
  const stopOffset = loop.stopOp
    ? bytecode.findIndex((op, idx) => idx > loop.offset && idx < loop.stepOffset && op === loop.stopOp)
    : -1
  const bodyStart = stopOffset >= 0 ? stopOffset + 1 : loop.offset + 1

  let hasLowerBound = false
  let hasUpperBound = false
  const seekOp = bytecode[loop.offset]
  if (seekCols === maxCols && !isLiteralNullReg(bytecode, programStart, loop.offset, seekOp.p3 + rangeColIdx)) {
    const isSeekLow = loop.opcode === 'SeekGE' || loop.opcode === 'SeekGT'
    if (isSeekLow ? !isDesc : isDesc) hasLowerBound = true
    else hasUpperBound = true
  }
  if (stopOffset >= 0 && stopCols === maxCols && !isLiteralNullReg(bytecode, programStart, stopOffset, loop.stopOp.p3 + rangeColIdx)) {
    const isStopHigh = loop.stopOp.opcode === 'IdxGE' || loop.stopOp.opcode === 'IdxGT'
    if (isStopHigh ? !isDesc : isDesc) hasUpperBound = true
    else hasLowerBound = true
  }
  if (!hasLowerBound && !hasUpperBound) return null

  const invariantRegs = new Map()
  const initTarget = bytecode[programStart]?.opcode === 'Init' ? bytecode[programStart].p2 : -1
  const epilogueStart = initTarget > 0
    ? bytecode.findIndex((row, idx) => idx > programStart && idx < programEnd && row.addr === initTarget)
    : -1
  if (epilogueStart > 0) {
    for (let i = epilogueStart; i < programEnd; i++) updateInvariantRegs(bytecode[i], invariantRegs, -1)
  }
  for (let i = programStart; i < bodyStart; i++) updateInvariantRegs(bytecode[i], invariantRegs, -1)

  const stepAddr = bytecode[loop.stepOffset].addr
  const rangeColRegs = new Map()
  for (let i = bodyStart; i < loop.stepOffset; i++) {
    if (insideNestedSubroutine(i, loop.offset, loop.stepOffset, ranges)) continue
    const op = bytecode[i]
    const isSourceValid = srcDef => !isDefBypassedInLoop(bytecode, bodyStart, i, srcDef, ranges)
    if (op.opcode === 'Column') {
      const isRangeIndexCol = op.p1 === loop.cursor && op.p2 === rangeColIdx
      const isRangeTableCol = loop.companionTableCursor !== undefined && op.p1 === loop.companionTableCursor && rangeCol.cid >= 0 && op.p2 === rangeCol.cid
      if (isRangeIndexCol || isRangeTableCol) rangeColRegs.set(op.p3, op.addr)
      else rangeColRegs.delete(op.p3)
      invariantRegs.delete(op.p3)
      continue
    }
    if (op.opcode === 'Cast') {
      rangeColRegs.delete(op.p1)
      continue
    }
    if (copyOrMoveRegDefMap(op, rangeColRegs, op.addr, isSourceValid)) {
      updateInvariantRegs(op, invariantRegs, op.addr, isSourceValid)
      continue
    }
    if (op.opcode === 'Affinity' || op.opcode === 'RealAffinity' || op.opcode === 'MustBeInt') continue
    if (['Lt', 'Le', 'Gt', 'Ge'].includes(op.opcode) && (op.p5 & SQLITE_STOREP2_FLAG) === 0 && op.p2 === stepAddr) {
      let isLowerFilter = false
      let isUpperFilter = false
      let colDefAddr
      let boundDefAddr
      if (rangeColRegs.has(op.p3) && invariantRegs.has(op.p1)) {
        colDefAddr = rangeColRegs.get(op.p3)
        boundDefAddr = invariantRegs.get(op.p1)
        if (op.opcode === 'Lt' || op.opcode === 'Le') isLowerFilter = true
        else isUpperFilter = true
      } else if (rangeColRegs.has(op.p1) && invariantRegs.has(op.p3)) {
        colDefAddr = rangeColRegs.get(op.p1)
        boundDefAddr = invariantRegs.get(op.p3)
        if (op.opcode === 'Gt' || op.opcode === 'Ge') isLowerFilter = true
        else isUpperFilter = true
      }
      if (
        ((isLowerFilter && hasLowerBound) || (isUpperFilter && hasUpperBound)) &&
        !isDefBypassedInLoop(bytecode, bodyStart, i, colDefAddr, ranges) &&
        !isDefBypassedInLoop(bytecode, bodyStart, i, boundDefAddr, ranges) &&
        !isBypassedInLoop(bytecode, bodyStart, i, stepAddr, ranges)
      ) {
        return { rangeCol, boundColumns: indexColumns.slice(0, maxCols).map(col => col.name) }
      }
    }
    for (const reg of writtenRegisters(op)) rangeColRegs.delete(reg)
    updateInvariantRegs(op, invariantRegs, op.addr, isSourceValid)
  }
  return null
}

export function extendedSeekRisks(
  db,
  bytecode,
  roots,
  plan,
  params,
  recordBound,
  reportedSeekOffsets,
  reportedFlagsIndexes = new Set(),
  boundedIndexWork,
  orderedStreamColumn = defaultOrderedStreamColumn,
) {
  const ranges = findSubroutineRanges(bytecode)
  const firstSubprogram = bytecode.findIndex((row, index) => index > 0 && row.addr === 0)
  const mainEnd = firstSubprogram >= 0 ? firstSubprogram : bytecode.length
  const containingSubroutine = offset => ranges.findLast(r => offset > r.start && offset < r.end) ?? null
  const uniqueIndexCache = new Map()
  const indexInfoCache = new Map()
  const tableInfoCache = new Map()
  const pkInfoCache = new Map()
  const getIndexColumns = name => {
    if (!indexInfoCache.has(name)) {
      indexInfoCache.set(name, db.prepare('SELECT seqno, cid, name, desc FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno').all(name))
    }
    return indexInfoCache.get(name)
  }
  const getTableColumns = table => {
    if (!tableInfoCache.has(table)) {
      tableInfoCache.set(table, db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all())
    }
    return tableInfoCache.get(table)
  }
  const getSinglePkColumn = table => {
    if (!pkInfoCache.has(table)) {
      const cols = getTableColumns(table).filter(c => c.pk > 0)
      pkInfoCache.set(table, cols.length === 1 ? cols[0] : null)
    }
    return pkInfoCache.get(table)
  }

  const loops = findIndexLoops(db, bytecode, roots, uniqueIndexCache)
  const topNSortCursors = findTopNSortCursors(plan, bytecode, mainEnd)
  const distinctGroupCursors = findDistinctGroupTempCursors(plan, bytecode, mainEnd)
  const hasOffset = bytecode.some(row => row.opcode === 'OffsetLimit')
  const risks = []
  const reported = new Set()
  const pushRisk = (key, risk) => {
    if (reported.has(key)) return
    reported.add(key)
    risks.push(risk)
  }

  for (const loop of loops) {
    if (loop.uniqueExact) continue
    const indexColumns = getIndexColumns(loop.source.name)
    const seek = { offset: loop.offset, openOffset: loop.openOffset }
    const location = { cursor: loop.cursor, opcode: loop.opcode, address: loop.addr }
    const prefixCols = indexColumns.slice(0, loop.boundCols).map(col => col.name)
    const nextCol = indexColumns[loop.boundCols]
    const earlyExit = isEarlyExitSingleRowLoop(bytecode, loop)
    const streamLimited = !hasOffset && hasStreamingLoopLimit(bytecode, loop, ranges)
    const inMainQuery = loop.offset < mainEnd && !containingSubroutine(loop.offset)

    if (loop.exactEquality && !reportedSeekOffsets.has(loop.offset) && !reportedFlagsIndexes.has(loop.source.name)) {
      const pkCol = getSinglePkColumn(loop.source.tbl_name)
      if (pkCol) {
        const pkIndexPos = indexColumns.findIndex(col => col.cid === pkCol.cid)
        const pkRegs = new Set()
        const paramOrConstRegs = new Set()
        const ephemeralCursors = new Set(loop.ephemeralCursors)
        const stepAddr = bytecode[loop.stepOffset].addr
        let programStart = 0
        for (let k = loop.offset; k >= 0; k--) {
          if (bytecode[k].addr === 0) { programStart = k; break }
        }
        let programEnd = bytecode.length
        for (let k = programStart + 1; k < bytecode.length; k++) {
          if (bytecode[k].addr === 0) { programEnd = k; break }
        }
        const initTarget = bytecode[programStart]?.opcode === 'Init' ? bytecode[programStart].p2 : -1
        const epilogueStart = initTarget > 0
          ? bytecode.findIndex((row, idx) => idx > programStart && idx < programEnd && row.addr === initTarget)
          : -1
        const collectParamOrConst = (from, to) => {
          for (let i = from; i < to; i++) {
            const op = bytecode[i]
            if (['Variable', 'Integer', 'Int64', 'Real', 'String8', 'String', 'Blob'].includes(op.opcode)) {
              paramOrConstRegs.add(op.p2)
            } else if (['Column', 'VColumn', 'Rowid', 'IdxRowid', 'Function', 'PureFunc'].includes(op.opcode)) {
              paramOrConstRegs.delete(['Rowid', 'IdxRowid'].includes(op.opcode) ? op.p2 : op.p3)
            } else if (['Copy', 'SCopy', 'Move', 'Affinity', 'RealAffinity', 'Cast', 'MustBeInt'].includes(op.opcode)) {
              propagateRegisterTaint(op, paramOrConstRegs)
            }
          }
        }
        if (epilogueStart > 0) collectParamOrConst(epilogueStart, programEnd)
        collectParamOrConst(programStart, loop.offset + 2)
        let filtersPk = false
        for (let i = loop.offset + 2; i < loop.stepOffset; i++) {
          const op = bytecode[i]
          if (op.opcode === 'OpenEphemeral') { ephemeralCursors.add(op.p1); continue }
          if (op.opcode === 'Close') { ephemeralCursors.delete(op.p1); continue }
          if (insideNestedSubroutine(i, loop.offset, loop.stepOffset, ranges)) continue
          if (op.opcode === 'Column') {
            const isIdxPk = pkIndexPos >= 0 && op.p1 === loop.cursor && op.p2 === pkIndexPos
            const isTblPk = loop.companionTableCursor !== undefined && op.p1 === loop.companionTableCursor && op.p2 === pkCol.cid
            if (isIdxPk || isTblPk) pkRegs.add(op.p3)
            else pkRegs.delete(op.p3)
            paramOrConstRegs.delete(op.p3)
            continue
          }
          if (['Variable', 'Integer', 'Int64', 'Real', 'String8', 'String', 'Blob'].includes(op.opcode)) {
            paramOrConstRegs.add(op.p2)
            pkRegs.delete(op.p2)
            continue
          }
          if (['Copy', 'SCopy', 'Move', 'Affinity', 'RealAffinity', 'Cast', 'MustBeInt', 'Null'].includes(op.opcode)) {
            propagateRegisterTaint(op, pkRegs)
            propagateRegisterTaint(op, paramOrConstRegs)
            continue
          }
          if (['Function', 'PureFunc', 'VColumn', 'Rowid', 'IdxRowid'].includes(op.opcode)) {
            const target = ['Rowid', 'IdxRowid'].includes(op.opcode) ? op.p2 : op.p3
            pkRegs.delete(target)
            paramOrConstRegs.delete(target)
            continue
          }
          if (op.opcode === 'NotFound' && ephemeralCursors.has(op.p1) && pkRegs.has(op.p3) && op.p2 === stepAddr) {
            filtersPk = true
            break
          }
          if (op.opcode === 'Ne' && op.p2 === stepAddr &&
              ((pkRegs.has(op.p1) && paramOrConstRegs.has(op.p3)) || (pkRegs.has(op.p3) && paramOrConstRegs.has(op.p1)))) {
            filtersPk = true
            break
          }
        }
        if (filtersPk && !recordBound(loop.source, boundedIndexWork(bytecode, loop.source.rootpage, params, seek), location)) {
          pushRisk(`pk:${loop.offset}`, {
            table: loop.source.tbl_name,
            index: loop.source.name,
            columns: prefixCols,
            ...location,
            detail: `${loop.opcode} on index ${loop.source.name} at bytecode address ${loop.addr}, cursor ${loop.cursor}`,
            reason: `non-unique index seek on (${prefixCols.join(', ')}) filters primary key ${pkCol.name} post-seek; drive the lookup from the primary key instead of scanning the secondary partition`,
          })
        }
      }
    }

    const redundantRange = findRedundantRangeFilterColumn(bytecode, loop, indexColumns, ranges)
    if (redundantRange && !recordBound(loop.source, boundedIndexWork(bytecode, loop.source.rootpage, params, seek), location)) {
      pushRisk(`dup-range:${loop.offset}`, {
        table: loop.source.tbl_name,
        index: loop.source.name,
        columns: redundantRange.boundColumns,
        unboundedColumn: redundantRange.rangeCol.name,
        ...location,
        detail: `${loop.opcode} on index ${loop.source.name} at bytecode address ${loop.addr}, cursor ${loop.cursor}`,
        reason: `index range seek on ${redundantRange.rangeCol.name} applies a redundant post-seek range filter on ${redundantRange.rangeCol.name} (for example, duplicate same-direction bounds such as col > ? AND col > ?); collapse the bounds so SQLite seeks directly to the tightest bound`,
      })
    }

    if (loop.opcode === 'SeekGE' && loop.stopOp && Number(loop.stopOp.p4) > loop.boundCols && nextCol?.name && orderedStreamColumn(nextCol.name)) {
      if (!earlyExit && !streamLimited && !recordBound(loop.source, boundedIndexWork(bytecode, loop.source.rootpage, params, seek), location)) {
        pushRisk(`upper:${loop.offset}`, {
          table: loop.source.tbl_name,
          index: loop.source.name,
          columns: prefixCols,
          unboundedColumn: nextCol.name,
          ...location,
          detail: `${loop.opcode} on index ${loop.source.name} at bytecode address ${loop.addr}, cursor ${loop.cursor}`,
          reason: `open-ended upper-bound range on ${nextCol.name} starts from the beginning of partition (${prefixCols.join(', ')}) without a streaming LIMIT`,
        })
      }
    }

    if (inMainQuery && distinctGroupCursors.size > 0 && !reportedSeekOffsets.has(loop.offset) && loop.exactEquality && nextCol?.name && orderedStreamColumn(nextCol.name)) {
      let feedsDistinctOrGroup = false
      for (let i = loop.offset + 2; i < loop.stepOffset; i++) {
        if (insideNestedSubroutine(i, loop.offset, loop.stepOffset, ranges)) continue
        const op = bytecode[i]
        if ((op.opcode === 'SorterInsert' || op.opcode === 'IdxInsert') && distinctGroupCursors.has(op.p1)) {
          feedsDistinctOrGroup = true
          break
        }
      }
      if (feedsDistinctOrGroup && !earlyExit && !streamLimited && !recordBound(loop.source, boundedIndexWork(bytecode, loop.source.rootpage, params, seek), location)) {
        pushRisk(`stream:${loop.offset}`, {
          table: loop.source.tbl_name,
          index: loop.source.name,
          columns: prefixCols,
          unboundedColumn: nextCol.name,
          ...location,
          detail: `${loop.opcode} on index ${loop.source.name} at bytecode address ${loop.addr}, cursor ${loop.cursor}`,
          reason: `prefix-only index seek on (${prefixCols.join(', ')}) scans the entire ordered ${nextCol.name} history into USE TEMP B-TREE FOR DISTINCT/GROUP BY; maintain a dedicated covering index on the aggregated columns`,
        })
      }
    }

    const isExistsLoop = bytecode[loop.stepOffset - 1]?.opcode === 'Goto' && bytecode[loop.stepOffset - 1].p2 > bytecode[loop.stepOffset].addr
    if (inMainQuery && !isExistsLoop && topNSortCursors.size > 0 && !reportedSeekOffsets.has(loop.offset) && loop.exactEquality) {
      let feedsTopN = false
      for (let i = loop.offset + 2; i < loop.stepOffset; i++) {
        if (insideNestedSubroutine(i, loop.offset, loop.stepOffset, ranges)) continue
        const op = bytecode[i]
        if ((op.opcode === 'SorterInsert' || op.opcode === 'IdxInsert') && topNSortCursors.has(op.p1)) {
          if (leadingSortKeyMatchesLoopOrStream(bytecode, roots, loop, i, ranges, getIndexColumns, getTableColumns, orderedStreamColumn)) {
            feedsTopN = true
            break
          }
        }
      }
      if (feedsTopN && !earlyExit && !streamLimited && !recordBound(loop.source, boundedIndexWork(bytecode, loop.source.rootpage, params, seek), location)) {
        pushRisk(`temp:${loop.offset}`, {
          table: loop.source.tbl_name,
          index: loop.source.name,
          columns: prefixCols,
          ...location,
          detail: `${loop.opcode} on index ${loop.source.name} at bytecode address ${loop.addr}, cursor ${loop.cursor}`,
          reason: `unbounded prefix-only seek on (${prefixCols.join(', ')}) feeds USE TEMP B-TREE FOR ORDER BY with LIMIT; materialize only a bounded range or align the index order`,
        })
      }
    }
  }

  for (const inner of loops) {
    if (inner.uniqueExact) continue
    const innerSub = containingSubroutine(inner.offset)
    const enclosing = loops.filter(outer =>
      outer !== inner &&
      !outer.uniqueExact &&
      outer.offset < inner.offset &&
      outer.stepOffset > inner.stepOffset &&
      containingSubroutine(outer.offset) === innerSub &&
      !isExistsSemiJoinOuter(bytecode, outer, inner)
    )
    if (!enclosing.length) continue

    const outerCursors = new Set()
    const enclosingCursors = new Set()
    for (const outer of enclosing) {
      outerCursors.add(outer.cursor)
      enclosingCursors.add(outer.cursor)
      if (outer.companionTableCursor !== undefined) {
        outerCursors.add(outer.companionTableCursor)
        enclosingCursors.add(outer.companionTableCursor)
      }
    }
    const outermostStart = Math.min(...enclosing.map(o => o.offset))
    const outerTainted = new Set()
    const coalesceGuardedUntil = new Map()
    let skipOnceUntil = -1
    for (let i = outermostStart + 1; i < inner.offset; i++) {
      if (insideNestedSubroutine(i, outermostStart, inner.offset, ranges)) continue
      const op = bytecode[i]
      if (op.addr < skipOnceUntil) continue
      if (op.opcode === 'Once' && op.p2 > op.addr && op.p2 <= bytecode[inner.offset].addr) {
        skipOnceUntil = op.p2
        continue
      }
      if (op.opcode === 'NotNull' && outerTainted.has(op.p1) && op.p2 > op.addr) {
        coalesceGuardedUntil.set(op.p1, Math.max(coalesceGuardedUntil.get(op.p1) ?? -1, op.p2))
        continue
      }
      if (op.opcode === 'DeferredSeek' && outerCursors.has(op.p1)) {
        outerCursors.add(op.p3)
        continue
      }
      if (['SeekGE', 'SeekGT', 'SeekLE', 'SeekLT', 'SeekRowid'].includes(op.opcode)) {
        const keyCount = op.opcode === 'SeekRowid' ? 1 : Number(op.p4)
        let seekTainted = false
        for (let slot = 0; slot < keyCount; slot++) {
          if (outerTainted.has(op.p3 + slot)) seekTainted = true
        }
        if (seekTainted) outerCursors.add(op.p1)
        else if (!enclosingCursors.has(op.p1)) outerCursors.delete(op.p1)
        continue
      }
      if (['Column', 'VColumn'].includes(op.opcode)) {
        if (outerCursors.has(op.p1)) outerTainted.add(op.p3)
        else if ((coalesceGuardedUntil.get(op.p3) ?? -1) <= op.addr) outerTainted.delete(op.p3)
        continue
      }
      if (['Rowid', 'IdxRowid'].includes(op.opcode)) {
        if (outerCursors.has(op.p1)) outerTainted.add(op.p2)
        else if ((coalesceGuardedUntil.get(op.p2) ?? -1) <= op.addr) outerTainted.delete(op.p2)
        continue
      }
      if (propagateRegisterTaint(op, outerTainted)) {
        for (const [reg, until] of coalesceGuardedUntil) {
          if (op.addr < until) outerTainted.add(reg)
        }
      }
    }
    const innerOp = bytecode[inner.offset]
    const keyCount = Number(innerOp.p4)
    let bindsOuter = false
    for (let slot = 0; slot < keyCount; slot++) {
      if (outerTainted.has(innerOp.p3 + slot)) bindsOuter = true
    }
    if (bindsOuter) continue
    const seek = { offset: inner.offset, openOffset: inner.openOffset }
    const location = { cursor: inner.cursor, opcode: inner.opcode, address: inner.addr }
    if (recordBound(inner.source, boundedIndexWork(bytecode, inner.source.rootpage, params, seek), location)) continue
    pushRisk(`cart:${inner.offset}`, {
      table: inner.source.tbl_name,
      index: inner.source.name,
      ...location,
      detail: `${inner.opcode} on index ${inner.source.name} nested inside outer loop at bytecode address ${inner.addr}, cursor ${inner.cursor}`,
      reason: 'nested join index seek binds no column from enclosing outer loops; inner index is re-scanned as a Cartesian product',
    })
  }

  return risks
}
