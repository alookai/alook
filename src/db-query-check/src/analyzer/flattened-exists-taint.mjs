import {
  cursorReplacements,
  indexCursorOpens,
} from './correlated-exists-loops.mjs'

export const READ_CURSOR_OPCODES = new Set(['OpenRead', 'ReopenIdx'])
export const PROBE_OPCODES = new Set(['SeekGE', 'SeekGT', 'SeekLE', 'SeekLT', 'SeekRowid', 'Rewind', 'Last'])
export const INDEX_SEEK_OPCODES = new Set(['SeekGE', 'SeekGT', 'SeekLE', 'SeekLT'])
export const INDEX_BOUND_OPCODES = new Set(['IdxGT', 'IdxGE', 'IdxLT', 'IdxLE'])
export const COMPARISON_BRANCH_OPCODES = new Set(['Eq', 'Ne', 'Lt', 'Le', 'Gt', 'Ge'])
export const UNARY_BRANCH_OPCODES = new Set(['IsNull', 'NotNull', 'If', 'IfNot', 'IfPos', 'IfNotZero'])
export const OUTPUT_OR_STEP_OPCODES = new Set(['ResultRow', 'AggStep', 'AggStep1', 'SorterInsert', 'Insert', 'IdxInsert', 'Yield', 'DecrJumpZero'])
export const SQLITE_STOREP2_FLAG = 0x20
export const SQLITE_NULLEQ_FLAG = 0x80
export const ARITHMETIC_BINARY_OPCODES = new Set(['Add', 'Subtract', 'Multiply', 'Divide', 'Remainder', 'Concat', 'BitAnd', 'BitOr', 'ShiftLeft', 'ShiftRight', 'And', 'Or'])
export const CONST_WRITE_OPCODES = new Set(['Variable', 'Integer', 'Int64', 'Real', 'String8', 'String', 'Blob', 'Sequence'])
export const SUB_LOCAL_CURSOR_OPCODES = new Set(['OpenRead', 'ReopenIdx', 'OpenWrite', 'OpenEphemeral', 'OpenAutoindex', 'OpenPseudo', 'OpenDup', 'SorterOpen', 'VOpen'])
const SUBQUERY_PLAN_RE = /^(?:(?:CORRELATED )?SCALAR|LIST) SUBQUERY\b/

export function parsePlanScanRows(plan) {
  const subqueryIds = new Set()
  for (const row of plan) {
    if (SUBQUERY_PLAN_RE.test(row.detail) || subqueryIds.has(row.parent)) {
      subqueryIds.add(row.id)
    }
  }
  const rows = []
  for (const row of plan) {
    if (!/^(?:SEARCH|SCAN)\b/.test(row.detail)) continue
    if (/\bVIRTUAL TABLE\b/.test(row.detail) || /^SCAN SUBQUERY \d+\b/.test(row.detail)) continue
    const indexMatch = /\bUSING (?:COVERING )?INDEX (\S+)/.exec(row.detail)
    const isRowidPk = /\bUSING INTEGER PRIMARY KEY\b/.test(row.detail)
    const isWithoutRowidPk = !indexMatch && !isRowidPk && /\bUSING (?:COVERING )?PRIMARY KEY\b/.test(row.detail)
    const isTableScan = /^SCAN\b/.test(row.detail) && !indexMatch && !isWithoutRowidPk
    const sourceKey = indexMatch
      ? `index:${indexMatch[1]}`
      : isRowidPk
        ? 'rowid'
        : isWithoutRowidPk
          ? 'pk'
          : isTableScan
            ? 'table-scan'
            : null
    if (!sourceKey) continue
    const tokenMatch = /^(?:SEARCH|SCAN)\s+("[^"]+"|\S+)/.exec(row.detail)
    const tableOrAlias = tokenMatch ? tokenMatch[1].replace(/^"|"$/g, '') : null
    rows.push({
      id: row.id,
      detail: row.detail,
      scope: subqueryIds.has(row.id) ? 'sub' : 'main',
      isExists: /\bEXISTS\b/.test(row.detail),
      isCovering: isRowidPk || isWithoutRowidPk || /\bUSING COVERING (?:INDEX|PRIMARY KEY)\b/.test(row.detail),
      indexName: indexMatch?.[1] ?? null,
      tableOrAlias,
      sourceKey,
    })
  }
  return rows
}

export function probeSourceKey(bytecode, offset, source, opcode, op, missOffset, mainEnd, addrToOffset) {
  if (source.type === 'index') {
    return `index:${source.name}`
  }
  if (source.type === 'table') {
    if (opcode === 'SeekRowid') return 'rowid'
    if (INDEX_SEEK_OPCODES.has(opcode)) return Number(op?.p4) > 0 ? 'pk' : 'rowid'
    if (opcode === 'Rewind' || opcode === 'Last') {
      const limit = missOffset !== undefined && missOffset > offset ? missOffset : mainEnd
      const expectedStep = opcode === 'Rewind' ? 'Next' : 'Prev'
      let rowidReg = null
      for (let i = offset + 1; i < limit; i++) {
        const nextOp = bytecode[i]
        if (OUTPUT_OR_STEP_OPCODES.has(nextOp.opcode) || PROBE_OPCODES.has(nextOp.opcode)) break
        if (INDEX_BOUND_OPCODES.has(nextOp.opcode) && nextOp.p1 === op.p1) return 'pk'
        if (nextOp.opcode === 'Rowid' && nextOp.p1 === op.p1) {
          rowidReg = nextOp.p2
          continue
        }
        const isBoundDir = opcode === 'Rewind'
          ? (nextOp.opcode === 'Ge' || nextOp.opcode === 'Gt')
          : (nextOp.opcode === 'Le' || nextOp.opcode === 'Lt')
        if (
          rowidReg !== null
          && isBoundDir
          && (nextOp.p5 & SQLITE_STOREP2_FLAG) === 0
          && nextOp.p3 === rowidReg
        ) {
          if (nextOp.p2 === op.p2) return 'rowid'
          const jumpOff = addrToOffset?.get(nextOp.p2)
          const prevOp = jumpOff !== undefined ? bytecode[jumpOff - 1] : undefined
          if (prevOp?.opcode === expectedStep && prevOp.p1 === op.p1) return 'rowid'
        }
      }
      return 'table-scan'
    }
  }
  return null
}

export function semiJoinExitMatchesTarget(bytecode, probe, missOffset, targetAddr) {
  if (targetAddr === probe.missAddr) return true
  if (targetAddr < probe.missAddr) return false
  let cur = missOffset
  const limit = Math.min(bytecode.length, missOffset + 16)
  while (cur < limit) {
    const op = bytecode[cur]
    if (op.addr === targetAddr) return true
    if (op.addr > targetAddr) return false
    if (op.opcode === 'IfNoHope' && op.p1 === probe.cursor) {
      cur += 1
      continue
    }
    if ((op.opcode === 'Next' || op.opcode === 'Prev') && op.p1 !== probe.cursor && op.p2 < probe.addr) {
      cur += 1
      continue
    }
    if (op.opcode === 'Noop') {
      cur += 1
      continue
    }
    return false
  }
  return false
}

export function collectSemiJoinInCursors(bytecode, probe, missOffset, earlyExitGotoOffset) {
  const inCursors = new Set()
  const targetAddr = bytecode[earlyExitGotoOffset]?.p2
  if (targetAddr === undefined || targetAddr <= probe.missAddr) return inCursors
  let cur = missOffset
  const limit = Math.min(bytecode.length, missOffset + 16)
  while (cur < limit) {
    const op = bytecode[cur]
    if (op.addr >= targetAddr) break
    if ((op.opcode === 'Next' || op.opcode === 'Prev') && op.p1 !== probe.cursor && op.p2 < probe.addr) {
      inCursors.add(op.p1)
    }
    cur += 1
  }
  return inCursors
}

export function matchSemiJoinEarlyExit(bytecode, probe, missOffset) {
  if (missOffset <= probe.offset) return null
  const prev1 = bytecode[missOffset - 1]
  if (!prev1) return null
  if (
    (prev1.opcode === 'Next' || prev1.opcode === 'Prev')
    && prev1.p1 === probe.cursor
    && prev1.p2 > probe.addr
    && prev1.p2 < probe.missAddr
  ) {
    const prev2 = bytecode[missOffset - 2]
    if (prev2?.opcode === 'Goto' && semiJoinExitMatchesTarget(bytecode, probe, missOffset, prev2.p2)) {
      return { innerStepOffset: missOffset - 1, earlyExitGotoOffset: missOffset - 2, effectiveMissOffset: missOffset }
    }
    return null
  }
  if (prev1.opcode === 'Goto' && semiJoinExitMatchesTarget(bytecode, probe, missOffset, prev1.p2)) {
    return { innerStepOffset: null, earlyExitGotoOffset: missOffset - 1, effectiveMissOffset: missOffset }
  }
  if (probe.opcode === 'Rewind' || probe.opcode === 'Last') {
    for (let j = missOffset - 1; j > probe.offset + 1; j--) {
      const innerOp = bytecode[j]
      if (
        (innerOp.opcode === 'Next' || innerOp.opcode === 'Prev')
        && innerOp.p1 === probe.cursor
        && innerOp.p2 > probe.addr
        && innerOp.p2 < probe.missAddr
      ) {
        const candidateMissOffset = j + 1
        const candidateMissAddr = bytecode[candidateMissOffset]?.addr
        const prevGoto = bytecode[j - 1]
        if (
          candidateMissAddr !== undefined
          && prevGoto?.opcode === 'Goto'
          && semiJoinExitMatchesTarget(bytecode, { ...probe, missAddr: candidateMissAddr }, candidateMissOffset, prevGoto.p2)
        ) {
          return { innerStepOffset: j, earlyExitGotoOffset: j - 1, effectiveMissOffset: candidateMissOffset }
        }
        break
      }
    }
  }
  return null
}

export function findCompanionDeferredSeekCursor(bytecode, seekOffset, cursor, source, cursors, missOffset, mainEnd) {
  const limit = missOffset !== undefined && missOffset > seekOffset ? missOffset : mainEnd
  const fromIndexRegs = new Set()
  for (let i = seekOffset + 1; i < limit; i++) {
    const op = bytecode[i]
    if (op.p1 === cursor && (indexCursorOpens.includes(op.opcode) || cursorReplacements.includes(op.opcode))) {
      break
    }
    if (op.opcode === 'ResultRow' || (PROBE_OPCODES.has(op.opcode) && op.p1 !== cursor)) {
      break
    }
    if (op.opcode === 'DeferredSeek' && op.p1 === cursor && cursors.get(op.p3)?.tbl_name === source.tbl_name) {
      return op.p3
    }
    if (source.type === 'index') {
      if (op.opcode === 'Column' && op.p1 === cursor) {
        fromIndexRegs.add(op.p3)
      } else if (op.opcode === 'NotFound' && op.p1 !== cursor) {
        const target = cursors.get(op.p1)
        const pkCount = Number(op.p4)
        if (target?.type === 'table' && target.tbl_name === source.tbl_name && pkCount > 0) {
          let allFromIndex = true
          for (let slot = 0; slot < pkCount; slot++) {
            if (!fromIndexRegs.has(op.p3 + slot)) {
              allFromIndex = false
              break
            }
          }
          if (allFromIndex) return op.p1
        }
      } else {
        for (const reg of writtenRegisters(op)) fromIndexRegs.delete(reg)
      }
    }
  }
  return undefined
}

export function isLeftJoinAtMissOffset(bytecode, missOffset, cursor, companionTableCursor) {
  const head = bytecode[missOffset]
  if (!head || head.opcode !== 'IfPos') return false
  const limit = Math.min(bytecode.length, missOffset + 8)
  for (let i = missOffset + 1; i < limit; i++) {
    const op = bytecode[i]
    if (op.opcode === 'NullRow' && (op.p1 === cursor || (companionTableCursor !== undefined && op.p1 === companionTableCursor))) {
      return true
    }
    if (op.opcode === 'Goto') break
  }
  return false
}

export function missReachesOffsetWithoutDecr(bytecode, startOffset, targetOffset, loopCursor, addrToOffset, nonUniqueLoopStepOffsets, semiJoinInCursors) {
  let current = startOffset
  const visited = new Set()
  while (current !== undefined && !visited.has(current)) {
    if (current === targetOffset) return true
    if (current > targetOffset) return false
    const op = bytecode[current]
    if (!op || op.opcode === 'DecrJumpZero' || op.opcode === 'Halt' || op.opcode === 'ResultRow') return false
    if (nonUniqueLoopStepOffsets?.has(current)) {
      if ((op.opcode === 'Next' || op.opcode === 'Prev') && semiJoinInCursors?.has(op.p1)) {
        visited.add(current)
        current += 1
        continue
      }
      return false
    }
    visited.add(current)
    if (op.opcode === 'Noop' || (op.opcode === 'Return' && op.p3 === 1)) {
      current += 1
      continue
    }
    if (op.opcode === 'IfPos' && op.p2 > op.addr) {
      current = addrToOffset.get(op.p2)
      continue
    }
    if (op.opcode === 'Goto' && op.p2 > op.addr) {
      current = addrToOffset.get(op.p2)
      continue
    }
    if (op.opcode === 'Goto' && op.p2 < op.addr) {
      const headOffset = addrToOffset.get(op.p2)
      const loopHead = headOffset !== undefined ? bytecode[headOffset] : undefined
      if (loopHead?.opcode === 'Yield' && loopHead.p2 > op.addr) {
        current = addrToOffset.get(loopHead.p2)
        continue
      }
    }
    if (op.opcode === 'IfNoHope' && op.p1 !== loopCursor && op.p2 > op.addr) {
      current += 1
      continue
    }
    if ((op.opcode === 'Next' || op.opcode === 'Prev' || op.opcode === 'VNext' || op.opcode === 'SorterNext') && op.p1 !== loopCursor) {
      current += 1
      continue
    }
    return false
  }
  return false
}

export function findRightJoinSubroutineRanges(bytecode, ranges, mainEnd) {
  const rightJoinRanges = new Set()
  for (const r of ranges) {
    if (r.end >= mainEnd) continue
    if (isOnceGuardedSubroutineRange(bytecode, r, 0, mainEnd)) continue
    const retReg = bytecode[r.start]?.p2
    if (retReg === undefined) continue
    for (let i = 0; i < mainEnd; i++) {
      const op = bytecode[i]
      if (op.opcode === 'Gosub' && op.p1 === retReg && op.p2 === r.entryAddr) {
        rightJoinRanges.add(r)
        break
      }
    }
  }
  return rightJoinRanges
}

export function detectMultiIndexOrSemiJoins(bytecode, probes, mainEnd, addrToOffset) {
  const results = []
  for (let retOffset = 1; retOffset < mainEnd; retOffset++) {
    const retOp = bytecode[retOffset]
    if (retOp.opcode !== 'Return' || retOp.p3 !== 0 || retOp.p2 <= 0) continue
    const bodyOffset = addrToOffset?.get(retOp.p2)
    if (bodyOffset === undefined || bodyOffset <= 1 || bodyOffset >= retOffset) continue
    const dispatchEndOp = bytecode[bodyOffset - 1]
    if (!dispatchEndOp || dispatchEndOp.opcode !== 'Goto' || dispatchEndOp.p2 <= retOp.addr) continue
    const exitAddr = dispatchEndOp.p2
    const earlyExitGotoOp = bytecode[retOffset - 1]
    if (!earlyExitGotoOp || earlyExitGotoOp.opcode !== 'Goto' || earlyExitGotoOp.p2 !== exitAddr) continue
    const exitOffset = addrToOffset?.get(exitAddr)
    if (exitOffset === undefined) continue

    let dispatchStart = -1
    for (let i = bodyOffset - 2; i >= 0; i--) {
      const op = bytecode[i]
      if (op.opcode === 'Integer' && op.p1 === dispatchEndOp.addr && op.p2 === retOp.p1) {
        dispatchStart = i
        break
      }
    }
    if (dispatchStart < 0) continue
    const dedupEphCursor = dispatchStart > 0 && bytecode[dispatchStart - 1]?.opcode === 'OpenEphemeral'
      ? bytecode[dispatchStart - 1].p1
      : undefined

    const gosubs = []
    for (let i = dispatchStart + 1; i < bodyOffset - 1; i++) {
      const op = bytecode[i]
      if (op.opcode === 'Gosub' && op.p1 === retOp.p1 && op.p2 === retOp.p2) {
        const recent = bytecode.slice(Math.max(dispatchStart, i - 4), i)
        const hasDedup = recent.some(
          prev => prev.opcode === 'RowSetTest'
            || (dedupEphCursor !== undefined && (prev.opcode === 'IdxInsert' || prev.opcode === 'Found') && prev.p1 === dedupEphCursor),
        )
        if (hasDedup) gosubs.push(i)
      }
    }
    if (!gosubs.length) continue
    const branchProbes = []
    let branchStart = dispatchStart
    for (const gOff of gosubs) {
      const currentBranchStart = branchStart
      const stepOp = bytecode[gOff + 1]
      const hasNextAfterGosub = stepOp && (stepOp.opcode === 'Next' || stepOp.opcode === 'Prev')
      let match = hasNextAfterGosub
        ? probes.findLast(
            p => p.offset >= branchStart && p.offset < gOff && p.cursor === stepOp.p1,
          )
        : undefined
      const branchStepOffset = match ? gOff + 1 : null
      if (!match) {
        const rowidOp = bytecode.slice(Math.max(branchStart, gOff - 4), gOff)
          .findLast(prev => prev.opcode === 'Rowid' || prev.opcode === 'IdxRowid')
        match = (rowidOp
          ? probes.findLast(p => p.offset >= branchStart && p.offset < gOff && p.cursor === rowidOp.p1)
          : undefined)
          ?? probes.findLast(p => p.offset >= branchStart && p.offset < gOff)
      }
      const branchInCursors = new Set()
      let nextStart = branchStepOffset !== null ? branchStepOffset + 1 : gOff + 1
      while (nextStart < bodyOffset - 1) {
        const op = bytecode[nextStart]
        if (op.opcode === 'IfNoHope' && (!match || op.p1 === match.cursor)) {
          nextStart += 1
          continue
        }
        if (
          (op.opcode === 'Next' || op.opcode === 'Prev')
          && (!match || (op.p1 !== match.cursor && op.p2 < match.addr))
          && op.p2 > bytecode[dispatchStart].addr
        ) {
          branchInCursors.add(op.p1)
          nextStart += 1
          continue
        }
        break
      }
      branchStart = nextStart
      if (!match) continue
      branchProbes.push({
        ...match,
        branchStart: currentBranchStart,
        branchGosubOffset: gOff,
        branchStepOffset,
        branchInCursors,
        branchMissOffset: addrToOffset?.get(match.missAddr),
      })
    }
    if (!branchProbes.length) continue
    const firstProbe = branchProbes[0]
    if (isLeftJoinAtMissOffset(bytecode, exitOffset, firstProbe.cursor, firstProbe.companionTableCursor)) continue
    results.push({
      ...firstProbe,
      missAddr: exitAddr,
      multiOrBranches: branchProbes,
      multiOrDispatchEndOffset: bodyOffset - 1,
      multiOrBodyStartOffset: bodyOffset,
      multiOrReturnOffset: retOffset,
      semiJoin: {
        innerStepOffset: null,
        earlyExitGotoOffset: retOffset - 1,
        effectiveMissOffset: exitOffset,
      },
    })
  }
  return results
}

export function isCursorProjectedInBody(bytecode, probe, earlyExitGotoOffset) {
  const ownCursors = new Set([probe.cursor])
  if (probe.companionTableCursor !== undefined) ownCursors.add(probe.companionTableCursor)
  const ownRegs = new Set()
  const bodyWrittenRegs = new Set()
  for (let i = probe.offset + 1; i < earlyExitGotoOffset; i++) {
    const op = bytecode[i]
    if (op.opcode === 'Column' || op.opcode === 'VColumn') {
      if (ownCursors.has(op.p1)) ownRegs.add(op.p3)
      else ownRegs.delete(op.p3)
      bodyWrittenRegs.add(op.p3)
      continue
    }
    if (op.opcode === 'Rowid' || op.opcode === 'IdxRowid') {
      if (ownCursors.has(op.p1)) ownRegs.add(op.p2)
      else ownRegs.delete(op.p2)
      bodyWrittenRegs.add(op.p2)
      continue
    }
    if (propagateTaint(op, ownRegs, bodyWrittenRegs)) {
      updateExprWrittenRegs(op, bodyWrittenRegs)
      continue
    }
    if (op.opcode === 'ResultRow') {
      for (let slot = 0; slot < op.p2; slot++) {
        if (ownRegs.has(op.p1 + slot)) return true
      }
    } else if (op.opcode === 'AggStep' || op.opcode === 'AggStep1') {
      if (op.p5 > 0) {
        for (let slot = 0; slot < op.p5; slot++) {
          if (ownRegs.has(op.p2 + slot)) return true
        }
      }
    } else if (op.opcode === 'SorterInsert' || op.opcode === 'Insert' || op.opcode === 'IdxInsert') {
      if (ownRegs.has(op.p2)) return true
    }
  }
  return false
}

export function functionArgCount(op, writtenRegs) {
  if (Number(op.p5) > 0) return Number(op.p5)
  const match = /\((-?\d+)\)\s*$/.exec(String(op.p4 ?? ''))
  if (!match) return 0
  const parsed = Number(match[1])
  if (parsed >= 0) return parsed
  if (op.p2 <= 0) return 0
  let count = 0
  while (count < 32) {
    const isConst = ((op.p1 >>> count) & 1) !== 0
    if (isConst || writtenRegs?.has(op.p2 + count)) {
      count += 1
    } else {
      break
    }
  }
  return count
}

export function writtenRegisters(op) {
  if (op.opcode === 'Column' || op.opcode === 'VColumn' || op.opcode === 'MakeRecord' || op.opcode === 'Function' || op.opcode === 'PureFunc' || op.opcode === 'AggValue' || ARITHMETIC_BINARY_OPCODES.has(op.opcode)) {
    return [op.p3]
  }
  if (op.opcode === 'Rowid' || op.opcode === 'IdxRowid' || op.opcode === 'SCopy' || op.opcode === 'IntCopy' || op.opcode === 'ZeroOrNull' || op.opcode === 'BitNot' || op.opcode === 'Not' || op.opcode === 'IsTrue' || CONST_WRITE_OPCODES.has(op.opcode)) {
    return [op.p2]
  }
  if (op.opcode === 'AggFinal' || op.opcode === 'SoftNull') {
    return [op.p1]
  }
  if (op.opcode === 'Copy') {
    const regs = []
    const count = (op.p3 ?? 0) + 1
    for (let slot = 0; slot < count; slot++) regs.push(op.p2 + slot)
    return regs
  }
  if (op.opcode === 'Move') {
    const regs = []
    for (let slot = 0; slot < op.p3; slot++) regs.push(op.p2 + slot)
    return regs
  }
  if (op.opcode === 'Null') {
    const regs = []
    for (let reg = op.p2; reg <= Math.max(op.p2, op.p3); reg++) regs.push(reg)
    return regs
  }
  if (op.opcode === 'IfNullRow') {
    return op.p3 > 0 ? [op.p3] : []
  }
  if (COMPARISON_BRANCH_OPCODES.has(op.opcode) && (op.p5 & SQLITE_STOREP2_FLAG) !== 0) {
    return [op.p2]
  }
  return []
}

export function updateExprWrittenRegs(op, writtenRegs) {
  if (op.opcode === 'Function' || op.opcode === 'PureFunc') {
    const argCount = functionArgCount(op, writtenRegs)
    for (let slot = 0; slot < argCount; slot++) writtenRegs.delete(op.p2 + slot)
    writtenRegs.add(op.p3)
    return
  }
  for (const reg of writtenRegisters(op)) writtenRegs.add(reg)
}

export function propagateTaint(op, tainted, writtenRegs) {
  if (op.opcode === 'Copy' || op.opcode === 'SCopy' || op.opcode === 'IntCopy') {
    const count = op.opcode === 'Copy' ? (op.p3 ?? 0) + 1 : 1
    const srcTainted = []
    for (let slot = 0; slot < count; slot++) srcTainted.push(tainted.has(op.p1 + slot))
    for (let slot = 0; slot < count; slot++) {
      if (srcTainted[slot]) tainted.add(op.p2 + slot)
      else tainted.delete(op.p2 + slot)
    }
    return true
  }
  if (op.opcode === 'Move') {
    const srcTainted = []
    for (let slot = 0; slot < op.p3; slot++) srcTainted.push(tainted.has(op.p1 + slot))
    for (let slot = 0; slot < op.p3; slot++) tainted.delete(op.p1 + slot)
    for (let slot = 0; slot < op.p3; slot++) {
      if (srcTainted[slot]) tainted.add(op.p2 + slot)
      else tainted.delete(op.p2 + slot)
    }
    return true
  }
  if (['Affinity', 'RealAffinity', 'Cast', 'MustBeInt'].includes(op.opcode)) {
    return true
  }
  if (op.opcode === 'SoftNull') {
    tainted.delete(op.p1)
    return true
  }
  if (op.opcode === 'ZeroOrNull') {
    if (tainted.has(op.p1) || tainted.has(op.p3)) tainted.add(op.p2)
    else tainted.delete(op.p2)
    return true
  }
  if (CONST_WRITE_OPCODES.has(op.opcode)) {
    tainted.delete(op.p2)
    return true
  }
  if (op.opcode === 'Null') {
    for (let reg = op.p2; reg <= Math.max(op.p2, op.p3); reg++) tainted.delete(reg)
    return true
  }
  if (op.opcode === 'MakeRecord') {
    let any = false
    for (let slot = 0; slot < op.p2; slot++) {
      if (tainted.has(op.p1 + slot)) any = true
    }
    if (any) tainted.add(op.p3)
    else tainted.delete(op.p3)
    return true
  }
  if (op.opcode === 'Function' || op.opcode === 'PureFunc') {
    const argCount = functionArgCount(op, writtenRegs)
    let any = false
    for (let slot = 0; slot < argCount; slot++) {
      if (tainted.has(op.p2 + slot)) any = true
    }
    if (any) tainted.add(op.p3)
    else tainted.delete(op.p3)
    return true
  }
  if (COMPARISON_BRANCH_OPCODES.has(op.opcode) && (op.p5 & SQLITE_STOREP2_FLAG) !== 0) {
    if (tainted.has(op.p1) || tainted.has(op.p3)) tainted.add(op.p2)
    else tainted.delete(op.p2)
    return true
  }
  if (ARITHMETIC_BINARY_OPCODES.has(op.opcode)) {
    if (tainted.has(op.p1) || tainted.has(op.p2)) tainted.add(op.p3)
    else tainted.delete(op.p3)
    return true
  }
  if (op.opcode === 'BitNot' || op.opcode === 'Not' || op.opcode === 'IsTrue') {
    if (tainted.has(op.p1)) tainted.add(op.p2)
    else tainted.delete(op.p2)
    return true
  }
  return false
}

export function opReadsTainted(op, tainted, writtenRegs) {
  if (op.opcode === 'Copy' || op.opcode === 'SCopy' || op.opcode === 'IntCopy') {
    const count = op.opcode === 'Copy' ? (op.p3 ?? 0) + 1 : 1
    for (let slot = 0; slot < count; slot++) if (tainted.has(op.p1 + slot)) return true
    return false
  }
  if (op.opcode === 'Move') {
    for (let slot = 0; slot < op.p3; slot++) if (tainted.has(op.p1 + slot)) return true
    return false
  }
  if (op.opcode === 'MakeRecord') {
    for (let slot = 0; slot < op.p2; slot++) if (tainted.has(op.p1 + slot)) return true
    return false
  }
  if (op.opcode === 'Function' || op.opcode === 'PureFunc') {
    const argCount = functionArgCount(op, writtenRegs)
    for (let slot = 0; slot < argCount; slot++) if (tainted.has(op.p2 + slot)) return true
    return false
  }
  if (ARITHMETIC_BINARY_OPCODES.has(op.opcode)) {
    return tainted.has(op.p1) || tainted.has(op.p2)
  }
  if (op.opcode === 'ZeroOrNull' || COMPARISON_BRANCH_OPCODES.has(op.opcode)) {
    return tainted.has(op.p1) || tainted.has(op.p3)
  }
  if (op.opcode === 'BitNot' || op.opcode === 'Not' || op.opcode === 'IsTrue' || UNARY_BRANCH_OPCODES.has(op.opcode) || op.opcode === 'RealAffinity' || op.opcode === 'Cast' || op.opcode === 'MustBeInt') {
    return tainted.has(op.p1)
  }
  if (op.opcode === 'Affinity') {
    for (let slot = 0; slot < op.p2; slot++) if (tainted.has(op.p1 + slot)) return true
    return false
  }
  if (op.opcode === 'SeekRowid' || op.opcode === 'NotExists') {
    return tainted.has(op.p3)
  }
  if (INDEX_SEEK_OPCODES.has(op.opcode) || INDEX_BOUND_OPCODES.has(op.opcode) || op.opcode === 'Found' || op.opcode === 'NotFound') {
    const count = Number(op.p4) > 0 ? Number(op.p4) : 1
    for (let slot = 0; slot < count; slot++) if (tainted.has(op.p3 + slot)) return true
    return false
  }
  return false
}

export function isConditionalBranchOp(op) {
  return (COMPARISON_BRANCH_OPCODES.has(op.opcode) && (op.p5 & SQLITE_STOREP2_FLAG) === 0)
    || UNARY_BRANCH_OPCODES.has(op.opcode)
    || op.opcode === 'Found'
    || op.opcode === 'NotFound'
    || op.opcode === 'NotExists'
}

export function isConditionalBranchOnTainted(op, tainted) {
  if (COMPARISON_BRANCH_OPCODES.has(op.opcode) && (op.p5 & SQLITE_STOREP2_FLAG) === 0) {
    return tainted.has(op.p1) || tainted.has(op.p3)
  }
  if (UNARY_BRANCH_OPCODES.has(op.opcode)) {
    return tainted.has(op.p1)
  }
  if (op.opcode === 'NotExists') {
    return tainted.has(op.p3)
  }
  if (op.opcode === 'Found' || op.opcode === 'NotFound') {
    const count = op.p4 > 0 ? op.p4 : 1
    for (let slot = 0; slot < count; slot++) {
      if (tainted.has(op.p3 + slot)) return true
    }
  }
  return false
}

export function trackIntRegValue(op, intRegValues) {
  if (op.opcode === 'Integer') {
    intRegValues.set(op.p2, op.p1)
    return
  }
  for (const reg of writtenRegisters(op)) intRegValues.delete(reg)
}

export function isOnceGuardedSubroutineRange(bytecode, range, programStart, programEnd) {
  if (!range) return false
  const firstOp = bytecode.slice(range.start + 1, range.end).find(op => op.opcode !== 'Noop')
  if (firstOp?.opcode === 'Once' && firstOp.p2 === range.endAddr) return true
  const gosubSites = []
  for (let i = programStart; i < programEnd; i++) {
    if (bytecode[i].opcode === 'Gosub' && bytecode[i].p2 === range.entryAddr) gosubSites.push(i)
  }
  return gosubSites.length > 0 && gosubSites.every(site => bytecode[site - 1]?.opcode === 'Once')
}

export function collectSubroutineCursors(bytecode, subRange, targetSet, extraTargetSet = null) {
  for (let j = subRange.start + 1; j < subRange.end; j++) {
    const op = bytecode[j]
    if (SUB_LOCAL_CURSOR_OPCODES.has(op.opcode)) {
      targetSet.add(op.p1)
      extraTargetSet?.add(op.p1)
    }
  }
}

export function isOuterDistinctStart(bytecode, offset, earlyExitGotoOffset, bodyLocalCursors, filterTargetAddr, effectiveMissAddr, addrToOffset) {
  const op = bytecode[offset]
  if (op.opcode === 'Found' && !bodyLocalCursors.has(op.p1)) {
    for (let j = offset + 1; j < earlyExitGotoOffset; j++) {
      const nextOp = bytecode[j]
      if (nextOp.opcode === 'IdxInsert' && nextOp.p1 === op.p1) return true
      if (PROBE_OPCODES.has(nextOp.opcode) || OUTPUT_OR_STEP_OPCODES.has(nextOp.opcode) || isConditionalBranchOp(nextOp)) {
        return false
      }
    }
    return false
  }
  if (
    op.opcode === 'Eq'
    && (op.p5 & SQLITE_NULLEQ_FLAG) !== 0
    && (op.p2 === filterTargetAddr || op.p2 === effectiveMissAddr)
  ) {
    const nextOp = bytecode[offset + 1]
    if (nextOp?.opcode === 'Copy' && nextOp.p1 === op.p1 && nextOp.p2 === op.p3 && (nextOp.p3 ?? 0) === 0) {
      return true
    }
    return false
  }
  if (op.opcode === 'Ne' && (op.p5 & SQLITE_NULLEQ_FLAG) !== 0 && addrToOffset) {
    const copyOff = addrToOffset.get(op.p2)
    if (copyOff === undefined || copyOff <= offset || copyOff >= earlyExitGotoOffset) return false
    const copyOp = bytecode[copyOff]
    if (!copyOp || copyOp.opcode !== 'Copy') return false
    const count = (copyOp.p3 ?? 0) + 1
    if (count !== copyOff - offset) return false
    const lastEq = bytecode[copyOff - 1]
    if (
      !lastEq
      || lastEq.opcode !== 'Eq'
      || (lastEq.p5 & SQLITE_NULLEQ_FLAG) === 0
      || (lastEq.p2 !== filterTargetAddr && lastEq.p2 !== effectiveMissAddr)
    ) {
      return false
    }
    for (let k = 0; k < count; k++) {
      const cmp = bytecode[offset + k]
      if (!cmp || cmp.p1 !== copyOp.p1 + k || cmp.p3 !== copyOp.p2 + k) return false
      if (k < count - 1 && (cmp.opcode !== 'Ne' || (cmp.p5 & SQLITE_NULLEQ_FLAG) === 0 || cmp.p2 !== copyOp.addr)) {
        return false
      }
    }
    return true
  }
  return false
}

export function applyNonOnceSubroutineTaint(bytecode, subRange, probe, innerTableCursor, outerTainted, innerTainted, onceCursors, exprWrittenRegs) {
  const localCursors = new Set()
  const localOuter = new Set(outerTainted)
  const localInner = new Set(innerTainted)
  const subWrittenRegs = new Set()
  const subIntRegValues = new Map()
  const writtenRegs = new Set()
  const retReg = bytecode[subRange.start]?.p2
  let readsOuter = false
  let readsInner = false
  let skipOnceUntil = -1
  for (let i = subRange.start + 1; i < subRange.end; i++) {
    const op = bytecode[i]
    if (op.addr < skipOnceUntil) {
      if (SUB_LOCAL_CURSOR_OPCODES.has(op.opcode)) localCursors.add(op.p1)
      continue
    }
    if (op.opcode === 'Once' && op.p2 > op.addr && op.p2 <= bytecode[subRange.end].addr) {
      skipOnceUntil = op.p2
      continue
    }
    if (SUB_LOCAL_CURSOR_OPCODES.has(op.opcode)) {
      localCursors.add(op.p1)
      continue
    }
    if (op.opcode === 'VFilter') {
      const argc = subIntRegValues.get(op.p3 + 1) ?? 0
      for (let slot = 0; slot < argc; slot++) {
        if (localOuter.has(op.p3 + 2 + slot)) readsOuter = true
        if (localInner.has(op.p3 + 2 + slot)) readsInner = true
      }
      continue
    }
    if (opReadsTainted(op, localOuter, subWrittenRegs)) readsOuter = true
    if (opReadsTainted(op, localInner, subWrittenRegs)) readsInner = true
    if (op.opcode === 'Column' || op.opcode === 'VColumn') {
      if (op.p1 === probe.cursor || op.p1 === innerTableCursor) {
        readsInner = true
        localInner.add(op.p3)
        localOuter.delete(op.p3)
      } else if (localCursors.has(op.p1) || onceCursors.has(op.p1)) {
        localOuter.delete(op.p3)
        localInner.delete(op.p3)
      } else {
        readsOuter = true
        localOuter.add(op.p3)
        localInner.delete(op.p3)
      }
    } else if (op.opcode === 'Rowid' || op.opcode === 'IdxRowid') {
      if (op.p1 === probe.cursor || op.p1 === innerTableCursor) {
        readsInner = true
        localInner.add(op.p2)
        localOuter.delete(op.p2)
      } else if (localCursors.has(op.p1) || onceCursors.has(op.p1)) {
        localOuter.delete(op.p2)
        localInner.delete(op.p2)
      } else {
        readsOuter = true
        localOuter.add(op.p2)
        localInner.delete(op.p2)
      }
    } else if (op.opcode === 'IfNullRow') {
      if (op.p1 === probe.cursor || op.p1 === innerTableCursor) {
        readsInner = true
        if (op.p3 > 0) {
          localInner.add(op.p3)
          localOuter.delete(op.p3)
        }
      } else if (localCursors.has(op.p1) || onceCursors.has(op.p1)) {
        if (op.p3 > 0) {
          localOuter.delete(op.p3)
          localInner.delete(op.p3)
        }
      } else {
        readsOuter = true
        if (op.p3 > 0) {
          localOuter.add(op.p3)
          localInner.delete(op.p3)
        }
      }
    } else if (op.opcode === 'AggFinal') {
      localOuter.delete(op.p1)
      localInner.delete(op.p1)
    } else if (op.opcode === 'AggValue') {
      localOuter.delete(op.p3)
      localInner.delete(op.p3)
    } else {
      propagateTaint(op, localOuter, subWrittenRegs)
      propagateTaint(op, localInner, subWrittenRegs)
    }
    updateExprWrittenRegs(op, subWrittenRegs)
    trackIntRegValue(op, subIntRegValues)
    for (const reg of writtenRegisters(op)) {
      if (reg !== retReg) writtenRegs.add(reg)
    }
  }
  for (const reg of writtenRegs) {
    if (readsOuter) outerTainted.add(reg)
    else outerTainted.delete(reg)
    if (readsInner) innerTainted.add(reg)
    else innerTainted.delete(reg)
    exprWrittenRegs.add(reg)
  }
}
