import { createRequire } from 'node:module'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const require = createRequire(new URL('../../src/shared/package.json', import.meta.url))
export const Sqlite = require('better-sqlite3')

export function migratedDatabase(root) {
  const db = new Sqlite(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    const directory = resolve(root, 'src/web/migrations')
    for (const file of readdirSync(directory).filter(name => name.endsWith('.sql')).sort()) {
      db.exec(readFileSync(resolve(directory, file), 'utf8'))
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function normalizedSql(sql) {
  return sql.replace(/'(?:''|[^'])*'/g, '?').replace(/\b\d+(?:\.\d+)?\b/g, '?').replace(/\s+/g, ' ').trim()
}

export function bindShape(params) {
  return params.map(value => value === null ? 'null' : Buffer.isBuffer(value) || value instanceof Uint8Array ? 'blob' : typeof value)
}

function haltsBeforeRowAccess(bytecode) {
  const main = bytecode.slice(0, bytecode.findIndex((row, index) => index > 0 && row.addr === 0) < 0 ? bytecode.length : bytecode.findIndex((row, index) => index > 0 && row.addr === 0))
  const registers = new Map()
  let address = 0
  for (let steps = 0; steps < main.length * 2; steps++) {
    const row = main[address]
    if (!row || row.addr !== address) return false
    if (row.opcode === 'Halt') return row.p1 === 0
    if (row.opcode === 'Init' || row.opcode === 'Goto') { address = row.p2; continue }
    if (row.opcode === 'Integer' || row.opcode === 'Int64') {
      registers.set(row.p2, BigInt(row.opcode === 'Integer' ? row.p1 : row.p4))
    } else if (row.opcode === 'Null') {
      for (let register = row.p2; register <= Math.max(row.p2, row.p3); register++) registers.set(register, null)
    } else if (row.opcode === 'RowSetRead') {
      if (registers.get(row.p1) !== null) return false
      address = row.p2
      continue
    } else if (['Eq', 'Ne', 'Lt', 'Le', 'Gt', 'Ge'].includes(row.opcode)) {
      const a = registers.get(row.p3)
      const b = registers.get(row.p1)
      if (typeof a !== 'bigint' || typeof b !== 'bigint') return false
      const jump = { Eq: a === b, Ne: a !== b, Lt: a < b, Le: a <= b, Gt: a > b, Ge: a >= b }[row.opcode]
      if (jump) { address = row.p2; continue }
    } else if (!['Transaction', 'Noop', 'Explain', 'OpenRead', 'OpenWrite'].includes(row.opcode)) return false
    address++
  }
  return false
}

function boundedLoop(bytecode, position) {
  const start = bytecode[position]
  const comparisons = start.opcode === 'Rewind' ? ['IdxGE', 'IdxGT'] : ['IdxLE', 'IdxLT']
  let rowid
  for (let index = position + 1; index < bytecode.length; index++) {
    const row = bytecode[index]
    if (row.addr === 0 || row.addr >= start.p2) return undefined
    if (comparisons.includes(row.opcode) && row.p1 === start.p1 && row.p2 === start.p2) return row.addr
    if (row.opcode === 'Rowid' && row.p1 === start.p1) { rowid = row.p2; continue }
    const rowidComparisons = start.opcode === 'Rewind' ? ['Ge', 'Gt'] : ['Le', 'Lt']
    if (rowid !== undefined) return rowidComparisons.includes(row.opcode) && row.p3 === rowid && row.p2 === start.p2 ? row.addr : undefined
    if (row.opcode === 'IsNull' && row.p2 === start.p2) continue
    if (!['Variable', 'Integer', 'Int64', 'Real', 'String8', 'String', 'Null', 'Affinity', 'SCopy', 'Copy', 'Noop'].includes(row.opcode)) return undefined
  }
  return undefined
}

function boundedScalarSeek(bytecode, openOffset, stepOffset) {
  const open = bytecode[openOffset]
  const step = bytecode[stepOffset]
  const exit = bytecode[stepOffset + 1]
  const countdown = bytecode[stepOffset - 1]
  if (exit?.opcode !== 'Return' || exit.addr !== step.addr + 1 || exit.p3 !== 1 ||
      countdown.opcode !== 'DecrJumpZero' || countdown.p2 !== exit.addr ||
      step.p2 <= open.addr || step.p2 >= countdown.addr) return false
  const register = countdown.p1
  const begin = bytecode.slice(0, openOffset).findLastIndex(row => row.opcode === 'BeginSubrtn')
  if (begin < 0 || bytecode[begin].p2 !== exit.p1 || exit.addr - bytecode[begin].addr !== stepOffset + 1 - begin) return false
  const setup = bytecode.slice(begin + 1, openOffset)
  const initializer = setup.findIndex(row => row.opcode === 'Integer' && row.p1 === 1 && row.p2 === register)
  if (initializer < 0 || setup.slice(0, initializer).some(row =>
    !['Noop', 'Null', 'Integer'].includes(row.opcode) && !(row.opcode === 'Once' && row.p2 === exit.addr)
  )) return false
  const guard = setup.slice(initializer + 1)
  if (guard.length !== 0) {
    const [compare, zero, integer, skip] = guard
    if (guard.length !== 4 || compare.opcode !== 'Ne' || compare.p2 !== integer.addr ||
        zero.opcode !== 'ZeroOrNull' || zero.p2 !== register || integer.opcode !== 'MustBeInt' ||
        integer.p1 !== register || integer.p2 !== 0 || skip.opcode !== 'IfNot' ||
        skip.p1 !== register || skip.p2 !== exit.addr) return false
  }
  const keysAndRow = bytecode.slice(openOffset + 1, stepOffset - 1)
  return keysAndRow.every(row => {
    if (['SeekGE', 'SeekLE', 'IdxGE', 'IdxGT', 'IdxLE', 'IdxLT'].includes(row.opcode)) {
      return row.p1 === open.p1 && row.p2 === exit.addr &&
        (register < row.p3 || register >= row.p3 + Number(row.p4))
    }
    if (row.opcode === 'IsNull') return row.p2 === exit.addr
    if (row.opcode === 'Null') return register < row.p2 || register > Math.max(row.p2, row.p3)
    if (row.opcode === 'Affinity') return register < row.p1 || register >= row.p1 + row.p2
    if (row.opcode === 'Column') return row.p3 !== register
    if (['Variable', 'Integer', 'Int64', 'Real', 'String8', 'Rowid', 'IdxRowid', 'SCopy'].includes(row.opcode)) return row.p2 !== register
    return row.opcode === 'Noop' || row.opcode === 'DeferredSeek'
  })
}

const indexCursorOpens = ['OpenRead', 'OpenWrite', 'ReopenIdx']
const cursorReplacements = ['OpenEphemeral', 'OpenAutoindex', 'OpenPseudo', 'OpenDup', 'SorterOpen', 'VOpen', 'Close']

function boundedIndexWork(bytecode, rootpage, params, seek) {
  const limits = []
  const lastOpenOffset = seek ? seek.openOffset : bytecode.length - 1
  for (let start = seek?.openOffset ?? 0; start <= lastOpenOffset; start++) {
    const open = bytecode[start]
    if (!['OpenRead', 'ReopenIdx'].includes(open.opcode) || open.p2 !== rootpage || open.p3 !== 0) continue
    for (let index = start + 1; index < bytecode.length; index++) {
      const step = bytecode[index]
      if (step.addr === 0 || step.p1 === open.p1 &&
          (indexCursorOpens.includes(step.opcode) || cursorReplacements.includes(step.opcode))) break
      if (!['Next', 'Prev'].includes(step.opcode) || step.p1 !== open.p1) continue
      if (seek && (index <= seek.offset || step.p2 !== bytecode[seek.offset].addr + 1)) continue
      const body = bytecode.slice(start + 1, index).filter(row => row.addr >= step.p2)
      const output = body.findIndex(row => row.opcode === 'ResultRow')
      if (output < 0) {
        if (!boundedScalarSeek(bytecode, start, index)) return undefined
        limits.push(1)
        continue
      }
      const safeBeforeOutput = new Set(['Column', 'Rowid', 'IdxRowid', 'DeferredSeek', 'Null', 'Integer', 'Real', 'String8', 'Copy', 'SCopy', 'Affinity', 'RealAffinity', 'Noop', 'IdxGE', 'IdxGT', 'IdxLE', 'IdxLT'])
      if (body.slice(0, output).some(row => !safeBeforeOutput.has(row.opcode))) return undefined
      const limit = body.slice(output + 1).find(row => row.opcode === 'DecrJumpZero' && row.p2 > step.addr)
      if (!limit) return undefined
      const assignment = bytecode.find(row => ['Variable', 'Integer'].includes(row.opcode) && row.p2 === limit.p1)
      const value = assignment?.opcode === 'Variable' ? params[assignment.p1 - 1] : assignment?.p1
      if (!Number.isSafeInteger(value) || value <= 0) return undefined
      limits.push(value)
    }
  }
  return limits.length ? Math.max(...limits) : undefined
}

function literalNullRegister(bytecode, before, register) {
  for (let index = before - 1; index >= 0; index--) {
    const row = bytecode[index]
    // Trace only the local fallthrough initialization of this seek key.
    // An unknown opcode may branch or replace the value.
    if (row.addr + 1 !== bytecode[index + 1].addr) return false
    if (row.opcode === 'Null') {
      if (register >= row.p2 && register <= Math.max(row.p2, row.p3)) return true
    } else if (row.opcode === 'Copy' || row.opcode === 'SCopy') {
      const count = row.opcode === 'Copy' ? row.p3 + 1 : 1
      if (register >= row.p2 && register < row.p2 + count) register += row.p1 - row.p2
    } else if (['Variable', 'Integer', 'Int64', 'Real', 'String8', 'String', 'Blob'].includes(row.opcode)) {
      if (row.p2 === register) return false
    } else if (!['Affinity', 'Noop'].includes(row.opcode)) {
      return false
    }
  }
  return false
}

function literalNullSeeks(db, bytecode, index, constraints, lowCardinality) {
  if (constraints.some(term => term.operator !== '=')) return []
  const columns = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name)
  if (constraints.some((term, offset) => columns[offset]?.name !== term.column)) return []
  const cursors = new Map()
  const seeks = []
  for (const [offset, row] of bytecode.entries()) {
    if (row.addr === 0) cursors.clear()
    if (indexCursorOpens.includes(row.opcode)) {
      if (row.p2 === index.rootpage && row.p3 === 0) cursors.set(row.p1, offset)
      else cursors.delete(row.p1)
    }
    if (cursorReplacements.includes(row.opcode)) cursors.delete(row.p1)
    if (!cursors.has(row.p1) || !['SeekGE', 'SeekLE'].includes(row.opcode) || Number(row.p4) !== constraints.length) continue
    const end = bytecode[offset + 1]
    const exactEquality = end?.addr === row.addr + 1 && end.opcode === (row.opcode === 'SeekGE' ? 'IdxGT' : 'IdxLT') &&
      end.p1 === row.p1 && end.p2 === row.p2 && end.p3 === row.p3 && end.p4 === row.p4 &&
      constraints.every(({ column }, slot) => lowCardinality(column) || literalNullRegister(bytecode, offset, row.p3 + slot))
    if (exactEquality) seeks.push({ offset, openOffset: cursors.get(row.p1) })
  }
  return seeks
}

function findSubroutineRanges(bytecode) {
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

function insideNestedSubroutine(offset, outerStart, outerEnd, ranges) {
  return ranges.some(range => range.start > outerStart && range.end < outerEnd && offset >= range.start && offset <= range.end)
}

function propagateRegisterTaint(row, tainted) {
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

function droppedRangeBoundSeeks(db, bytecode, roots, params, recordBound) {
  const ranges = findSubroutineRanges(bytecode)
  const indexCursors = new Map()
  const tableCursors = new Map()
  const indexInfoCache = new Map()
  const risks = []
  const getIndexColumns = name => {
    if (!indexInfoCache.has(name)) {
      indexInfoCache.set(name, db.prepare('SELECT seqno, cid, name FROM pragma_index_info(?) ORDER BY seqno').all(name))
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

function isUniqueExactSeek(db, bytecode, offset, source, uniqueIndexCache) {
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

function uncorrelatedSubquerySeeks(db, bytecode, roots, plan, params, recordBound) {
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

    // Seed registers passed right before Gosub into this correlated subroutine.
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

const orderedStreamColumn = column => /^(?:seq|created_at|updated_at|occurred_at|sent_at|timestamp)$/i.test(column) || /_(?:seq|created_at|updated_at|occurred_at|sent_at|timestamp)$/i.test(column)

function offsetClauseRisks(bytecode, alreadyFlagged) {
  if (alreadyFlagged) return []
  const risks = []
  for (const row of bytecode) {
    if (row.opcode !== 'OffsetLimit') continue
    risks.push({
      table: '*',
      index: null,
      opcode: row.opcode,
      address: row.addr,
      detail: `OffsetLimit at bytecode address ${row.addr}`,
      reason: 'query uses SQL OFFSET which scans and discards skipped rows on every execution; use keyset cursor pagination or bounded cutoff pruning',
    })
  }
  return risks
}

function opaqueParamValue(value) {
  if (value === null || Buffer.isBuffer(value) || value instanceof Uint8Array) return value
  if (typeof value === 'number') return -987654321
  if (typeof value === 'bigint') return -987654321n
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        JSON.parse(trimmed)
        return value
      } catch {
        // fall through to opaque sentinel string
      }
    }
    return '__db_query_check_opaque__'
  }
  return value
}

function extractPlanIndexConstraints(plan, schema, tableName) {
  const results = []
  for (const row of plan) {
    const match = /\bSEARCH\s+(\S+)\s+(?:AS\s+\S+\s+)?(?:EXISTS\s+)?USING\s+(?:COVERING\s+)?INDEX\s+(\S+)\s+\(([^()]*)\)/.exec(row.detail)
    if (!match) continue
    const source = schema.find(item => item.type === 'index' && item.name === match[2])
    const resolvedTable = source?.tbl_name ?? match[1]
    if (tableName && resolvedTable !== tableName) continue
    const cols = new Set()
    for (const term of match[3].split(' AND ')) {
      const field = /^([a-zA-Z_][a-zA-Z_0-9]*)[=<>]/.exec(term.trim())
      if (field) cols.add(field[1])
    }
    results.push({ table: resolvedTable, index: match[2], cols })
  }
  return results
}

function expandShortInLists(sql, params, minSize = 4) {
  let out = ''
  const expandedParams = []
  let paramIdx = 0
  let i = 0
  let expandedAny = false
  while (i < sql.length) {
    const ch = sql[i]
    if (ch === "'" || ch === '"') {
      const quote = ch
      out += ch
      i++
      while (i < sql.length) {
        out += sql[i]
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            out += sql[i + 1]
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    if (ch === '?') {
      out += '?'
      if (paramIdx < params.length) expandedParams.push(params[paramIdx])
      paramIdx++
      i++
      continue
    }
    const rest = sql.slice(i)
    const inMatch = /^in\s*\(\s*(\?(?:\s*,\s*\?)*)\s*\)/i.exec(rest)
    const prevCh = i > 0 ? sql[i - 1] : ' '
    if (inMatch && !/[a-zA-Z0-9_$]/.test(prevCh)) {
      const count = (inMatch[1].match(/\?/g) || []).length
      const groupParams = params.slice(paramIdx, paramIdx + count)
      paramIdx += count
      if (count > 0 && count < minSize && groupParams.length === count) {
        expandedAny = true
        const padded = [...groupParams]
        const template = groupParams[groupParams.length - 1]
        while (padded.length < minSize) {
          padded.push(typeof template === 'string' ? `${template}__${padded.length}` : template)
        }
        out += `IN (${padded.map(() => '?').join(', ')})`
        expandedParams.push(...padded)
      } else {
        out += inMatch[0]
        expandedParams.push(...groupParams)
      }
      i += inMatch[0].length
      continue
    }
    out += ch
    i++
  }
  return { expandedAny, sql: out, params: expandedParams }
}

function inListNullPlannerTrapRisks(db, sql, params, schema, userOwned, lowCardinality, existingRisks) {
  if (!params.length || !/\bis\s+null\b/i.test(sql) || !/\bin\s*\(\s*\?/i.test(sql)) return []
  const expanded = expandShortInLists(sql, params, 4)
  if (!expanded.expandedAny) return []
  let expandedPlan
  let expandedBytecode
  try {
    expandedPlan = db.prepare(`EXPLAIN QUERY PLAN ${expanded.sql}`).all(...expanded.params)
    expandedBytecode = db.prepare(`EXPLAIN ${expanded.sql}`).all(...expanded.params)
  } catch {
    return []
  }
  const alreadyReportedIndexes = new Set(existingRisks.map(r => `${r.table}:${r.index}`))
  const risks = []
  const seen = new Set()
  for (const row of expandedPlan) {
    const match = /\bSEARCH .*? USING (?:COVERING )?INDEX (\S+) \(([^()]*)\)/.exec(row.detail)
    if (!match) continue
    const source = schema.find(item => item.type === 'index' && item.name === match[1])
    if (!source || !userOwned(source.tbl_name)) continue
    const key = `${source.tbl_name}:${source.name}`
    if (alreadyReportedIndexes.has(key) || seen.has(key)) continue
    const constraints = match[2].split(' AND ').map(term => {
      const field = /^([a-zA-Z_][a-zA-Z_0-9]*)([=<>])/.exec(term)
      return field ? { column: field[1], operator: field[2] } : undefined
    })
    if (!constraints.length || constraints.some(term => !term)) continue
    const seeks = literalNullSeeks(db, expandedBytecode, source, constraints, lowCardinality)
    for (const seek of seeks) {
      if (boundedIndexWork(expandedBytecode, source.rootpage, expanded.params, seek) !== undefined) continue
      seen.add(key)
      const { addr: address, opcode, p1: cursor } = expandedBytecode[seek.offset]
      risks.push({
        table: source.tbl_name,
        index: source.name,
        columns: constraints.map(term => term.column),
        cursor,
        opcode,
        address,
        detail: `multi-element IN (...) degrades to ${opcode} on index ${source.name} (${constraints.map(t => t.column).join(', ')})`,
        reason: `multi-element IN (...) with IS NULL degrades to literal-NULL index ${source.name} on ${source.tbl_name}; drive from json_each(...) CROSS JOIN instead`,
      })
      break
    }
  }
  return risks
}

function partialIndexBindPeekRisks(db, sql, params, plan, schema) {
  if (!params.length) return []
  const usedPartialIndexes = new Map()
  for (const row of plan) {
    const match = /\bSEARCH\s+(\S+)\s+(?:AS\s+\S+\s+)?(?:EXISTS\s+)?USING\s+(?:COVERING\s+)?INDEX\s+(\S+)\s+\(([^()]*)\)/.exec(row.detail)
    if (!match) continue
    const source = schema.find(item => item.type === 'index' && item.name === match[2])
    if (!source?.sql || !/\bWHERE\b/i.test(source.sql)) continue
    const cols = new Set()
    for (const term of match[3].split(' AND ')) {
      const field = /^([a-zA-Z_][a-zA-Z_0-9]*)[=<>]/.exec(term.trim())
      if (field) cols.add(field[1])
    }
    usedPartialIndexes.set(source.name, { source, cols })
  }
  if (!usedPartialIndexes.size) return []
  const opaqueParams = params.map(opaqueParamValue)
  let opaquePlan
  try {
    opaquePlan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...opaqueParams)
  } catch {
    return []
  }
  const opaqueIndexes = new Set()
  for (const row of opaquePlan) {
    const match = /\b(?:SEARCH|SCAN) .*? USING (?:COVERING )?INDEX (\S+)\b/.exec(row.detail)
    if (match) opaqueIndexes.add(match[1])
  }
  const origTempBtrees = plan.filter(row => /\bUSE TEMP B-TREE\b/.test(row.detail)).length
  const opaqueTempBtrees = opaquePlan.filter(row => /\bUSE TEMP B-TREE\b/.test(row.detail)).length
  const risks = []
  for (const [name, { source, cols }] of usedPartialIndexes) {
    if (opaqueIndexes.has(name)) continue
    const opaqueScansTable = opaquePlan.some(row => new RegExp(`\\bSCAN\\s+${source.tbl_name}\\b`).test(row.detail))
    const opaqueTableSearches = extractPlanIndexConstraints(opaquePlan, schema, source.tbl_name)
    const hasEquivalentFallback = !opaqueScansTable &&
      opaqueTempBtrees <= origTempBtrees &&
      opaqueTableSearches.some(entry => [...cols].every(col => entry.cols.has(col)))
    if (hasEquivalentFallback) continue
    risks.push({
      table: source.tbl_name,
      index: source.name,
      detail: `partial index ${source.name} on ${source.tbl_name}`,
      reason: `partial index ${source.name} matched only via local STAT4 bind-peeking on bound parameters and degrades on Cloudflare D1; inline the partial-index predicate as SQL literals`,
    })
  }
  return risks
}

function findIndexLoops(db, bytecode, roots, uniqueIndexCache) {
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
  // Case A: SorterOpen + SorterSort .. SorterNext with DecrJumpZero exiting the sorter loop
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
  // Case B: Top-N bounded B-tree sort uses OpenEphemeral(k(...)) with both IdxInsert and Delete on the same cursor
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

function leadingSortKeyMatchesLoopOrStream(bytecode, roots, loop, insertOffset, ranges, getIndexColumns, getTableColumns) {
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
      // If every path reaching stepOffset is dead (no branch targets stepOffset), or AggStep immediately exits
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

function extendedSeekRisks(db, bytecode, roots, plan, params, recordBound, reportedSeekOffsets, reportedFlagsIndexes = new Set()) {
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
      indexInfoCache.set(name, db.prepare('SELECT seqno, cid, name FROM pragma_index_info(?) ORDER BY seqno').all(name))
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

  // 1. Post-seek PK filter, open-ended upper-bound range, ordered-stream DISTINCT/GROUP BY temp B-tree, and top-N TEMP B-TREE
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

    // 1a. Post-seek PRIMARY KEY equality / IN filter on a non-unique secondary index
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
        // SQLite hoists constant/parameter loads into the Init epilogue (after Halt).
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

    // 1b. Open-ended upper-bound range (e.g. channel_id=? AND seq<=?) scanning from row 1 without streaming LIMIT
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

    // 1c. Prefix-only seek on an ordered stream index directly feeding USE TEMP B-TREE FOR DISTINCT / GROUP BY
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

    // 1d. Non-unique index seek directly feeding top-N USE TEMP B-TREE FOR ORDER BY + LIMIT on an ordered-stream or same-table sort key
    const isExistsLoop = bytecode[loop.stepOffset - 1]?.opcode === 'Goto' && bytecode[loop.stepOffset - 1].p2 > bytecode[loop.stepOffset].addr
    if (inMainQuery && !isExistsLoop && topNSortCursors.size > 0 && !reportedSeekOffsets.has(loop.offset) && loop.exactEquality) {
      let feedsTopN = false
      for (let i = loop.offset + 2; i < loop.stepOffset; i++) {
        if (insideNestedSubroutine(i, loop.offset, loop.stepOffset, ranges)) continue
        const op = bytecode[i]
        if ((op.opcode === 'SorterInsert' || op.opcode === 'IdxInsert') && topNSortCursors.has(op.p1)) {
          if (leadingSortKeyMatchesLoopOrStream(bytecode, roots, loop, i, ranges, getIndexColumns, getTableColumns)) {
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

  // 2. Uncorrelated inner loop inside regular JOIN (Cartesian nested loop)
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

function unscopedSearches(db, sql, plan, schema, bytecode, params, roots) {
  const quote = value => `"${value.replaceAll('"', '""')}"`
  function userOwned(table, seen = new Set()) {
    if (table === 'user') return true
    if (seen.has(table)) return false
    seen.add(table)
    return db.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all().some(fk => userOwned(fk.table, seen))
  }
  const lowCardinality = column => /^(?:is|has)(?:_|[A-Z])/.test(column) || /^(?:status|type|relation|source|private|archived|role|kind|visibility)$/i.test(column)
  const bounded = []
  const recordedBounds = new Set()
  const reportedNullSeeks = new Set()
  const reportedFlagsIndexes = new Set()
  function recordBound(source, maxRows, seek = {}) {
    if (maxRows === undefined) return false
    const key = `${source.tbl_name}:${source.name}:${seek.address ?? ''}:${seek.cursor ?? ''}`
    if (!recordedBounds.has(key)) {
      recordedBounds.add(key)
      bounded.push({
        table: source.tbl_name, index: source.name, ...seek, maxRows,
        proof: 'each visit counts against a positive row limit before the index can advance',
      })
    }
    return true
  }
  const risks = plan.flatMap(row => {
    const match = /\bSEARCH .*? USING (?:COVERING )?INDEX (\S+) \(([^()]*)\)/.exec(row.detail)
    if (!match) return []
    const source = schema.find(item => item.type === 'index' && item.name === match[1])
    if (!source) return []
    const constraints = match[2].split(' AND ').map(term => {
      const field = /^([a-zA-Z_][a-zA-Z_0-9]*)([=<>])/.exec(term)
      return field ? { column: field[1], operator: field[2] } : undefined
    })
    if (!constraints.length || constraints.some(term => !term) || !userOwned(source.tbl_name)) return []
    const flagsOnly = constraints.every(term => lowCardinality(term.column))
    const prefix = {
      table: source.tbl_name, index: source.name,
      columns: constraints.map(term => term.column),
    }
    if (flagsOnly) {
      if (recordBound(source, boundedIndexWork(bytecode, source.rootpage, params))) return []
      reportedFlagsIndexes.add(source.name)
      return [{
        ...prefix, detail: row.detail,
        reason: 'index bounds only low-cardinality fields on user-owned data; business scope is not an index bound',
      }]
    }
    // EXPLAIN and EXPLAIN QUERY PLAN do not expose a shared alias identifier.
    // Report the executable seek itself when multiple plan rows use the same index.
    return literalNullSeeks(db, bytecode, source, constraints, lowCardinality).flatMap(seek => {
      if (reportedNullSeeks.has(seek.offset)) return []
      reportedNullSeeks.add(seek.offset)
      const { addr: address, opcode, p1: cursor } = bytecode[seek.offset]
      const location = { cursor, opcode, address }
      if (recordBound(source, boundedIndexWork(bytecode, source.rootpage, params, seek), location)) return []
      return [{
        ...prefix, ...location,
        detail: `${opcode} on index ${source.name} at bytecode address ${address}, cursor ${cursor}`,
        reason: 'index bounds only low-cardinality or literal NULL keys on user-owned data; business scope is not an index bound',
      }]
    })
  })
  const rangeRisks = droppedRangeBoundSeeks(db, bytecode, roots, params, recordBound)
  const correlatedRisks = uncorrelatedSubquerySeeks(db, bytecode, roots, plan, params, recordBound)
  const offsetRisks = offsetClauseRisks(bytecode, risks.length > 0)
  const partialRisks = partialIndexBindPeekRisks(db, sql, params, plan, schema)
  const inNullRisks = inListNullPlannerTrapRisks(db, sql, params, schema, userOwned, lowCardinality, risks)
  const extendedRisks = extendedSeekRisks(db, bytecode, roots, plan, params, recordBound, reportedNullSeeks, reportedFlagsIndexes)
  return { risks: [...risks, ...rangeRisks, ...correlatedRisks, ...offsetRisks, ...partialRisks, ...inNullRisks, ...extendedRisks], bounded }
}

export function analyzeQuery(db, sql, params = [], context = { inTransaction: db.inTransaction, deferForeignKeys: db.pragma('defer_foreign_keys', { simple: true }) === 1 }) {
  const version = db.prepare('SELECT sqlite_version() AS version').get().version
  if (version !== '3.53.2') return { sql: normalizedSql(sql), bindShape: bindShape(params), plan: [], scans: [], unscopedSearches: [], error: `SQLite ${version} needs checker compatibility validation (validated: 3.53.2)` }
  const schema = db.prepare("SELECT type, name, tbl_name, rootpage, sql FROM sqlite_schema WHERE rootpage > 0 AND tbl_name NOT LIKE 'sqlite_%'").all()
  const roots = new Map(schema.map(row => [row.rootpage, row]))
  const result = { sql: normalizedSql(sql), bindShape: bindShape(params), plan: [], scans: [], unscopedSearches: [] }
  try {
    result.plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
    const bytecode = db.prepare(`EXPLAIN ${sql}`).all(...params)
    const virtualTables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND upper(sql) LIKE 'CREATE VIRTUAL TABLE%'").all()
    for (const { name } of virtualTables) {
      const quoted = `"${name.replaceAll('"', '""')}"`
      const pointers = db.prepare(`EXPLAIN SELECT * FROM ${quoted} LIMIT 1`).all().filter(row => row.opcode === 'VOpen').map(row => row.p4)
      if (bytecode.some(row => row.opcode === 'VOpen' && pointers.includes(row.p4))) throw new Error(`Persisted virtual table ${name} requires explicit index-bound analysis`)
    }
    if (haltsBeforeRowAccess(bytecode)) return { ...result, noAccessProof: 'constant guard halts before business row access' }
    const prefixes = unscopedSearches(db, sql, result.plan, schema, bytecode, params, roots)
    result.unscopedSearches = prefixes.risks
    if (prefixes.bounded.length) result.boundedSearches = prefixes.bounded
    const firstSubprogram = bytecode.findIndex((row, index) => index > 0 && row.addr === 0)
    const subprogramCanIncrement = firstSubprogram >= 0 && bytecode.slice(firstSubprogram).some(row => row.opcode === 'FkCounter' && row.p2 > 0)
    let cursors = new Map()
    let counters = new Map([[0, context.deferForeignKeys === false || context.inTransaction === false], [1, context.inTransaction === false]])
    let skipUntil = -1
    const skipped = []
    for (const [position, row] of bytecode.entries()) {
      if (row.opcode === 'Init') { cursors = new Map(); counters = new Map([[0, row === bytecode[0] && (context.deferForeignKeys === false || context.inTransaction === false)], [1, row === bytecode[0] && context.inTransaction === false]]); skipUntil = -1 }
      if (row.addr < skipUntil) continue
      if (row.opcode === 'FkIfZero' && counters.get(row.p1) && row.p2 > row.addr) {
        skipped.push({ from: row.addr + 1, to: row.p2 - 1, proof: `foreign key counter ${row.p1} is proved zero before this guarded block` })
        skipUntil = row.p2
        continue
      }
      if (row.opcode === 'FkCounter' && row.p2 > 0 && !(row.p1 === 0 && context.insertedParentsSatisfied === true)) counters.set(row.p1, false)
      if (row.opcode === 'Program' && subprogramCanIncrement) { counters.set(0, false); counters.set(1, false) }
      if (['OpenRead', 'OpenWrite', 'ReopenIdx'].includes(row.opcode)) {
        if (row.p3 === 0 && roots.has(row.p2)) cursors.set(row.p1, roots.get(row.p2))
        else cursors.delete(row.p1)
      }
      if (['OpenEphemeral', 'OpenAutoindex', 'VOpen', 'OpenPseudo', 'SorterOpen', 'Close'].includes(row.opcode)) cursors.delete(row.p1)
      if (row.opcode === 'OpenDup' && cursors.has(row.p2)) cursors.set(row.p1, cursors.get(row.p2))
      if (row.opcode === 'Clear' && row.p2 === 0 && roots.has(row.p1)) {
        const source = roots.get(row.p1)
        result.scans.push({ table: source.tbl_name, access: source.type, index: source.type === 'index' ? source.name : null, opcode: row.opcode, address: row.addr })
      }
      if (['Rewind', 'Last', 'Count'].includes(row.opcode) && cursors.has(row.p1)) {
        const source = cursors.get(row.p1)
        const boundary = ['Rewind', 'Last'].includes(row.opcode) ? boundedLoop(bytecode, position) : undefined
        if (boundary !== undefined) {
          result.boundedLoops ??= []
          result.boundedLoops.push({ table: source.tbl_name, index: source.type === 'index' ? source.name : null, start: row.addr, boundary })
          continue
        }
        const scan = { table: source.tbl_name, access: source.type, index: source.type === 'index' ? source.name : null, opcode: row.opcode, address: row.addr }
        if (!result.scans.some(old => old.table === scan.table && old.index === scan.index && old.opcode === scan.opcode)) result.scans.push(scan)
      }
    }
    if (skipped.length) result.skippedForeignKeyBlocks = skipped
  } catch (error) {
    result.error = String(error.message)
  }
  return result
}

export function foreignKeyQueries(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
  const queries = []
  const quote = value => `"${value.replaceAll('"', '""')}"`
  for (const { name } of tables) {
    const groups = new Map()
    for (const fk of db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all()) {
      const group = groups.get(fk.id) ?? []
      group.push(fk)
      groups.set(fk.id, group)
    }
    for (const [id, group] of groups) {
      group.sort((a, b) => a.seq - b.seq)
      queries.push({ source: `${name}:foreign-key:${id}`, parent: group[0].table, sql: `SELECT 1 FROM ${quote(name)} WHERE ${group.map(fk => `${quote(fk.from)} = ?`).join(' AND ')} LIMIT 1`, params: group.map(() => '__query_check_parent__') })
    }
  }
  return queries
}
