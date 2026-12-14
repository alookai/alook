import {
  cursorReplacements,
  insideNestedSubroutine,
} from './correlated-exists-loops.mjs'
import {
  COMPARISON_BRANCH_OPCODES,
  INDEX_BOUND_OPCODES,
  INDEX_SEEK_OPCODES,
  OUTPUT_OR_STEP_OPCODES,
  PROBE_OPCODES,
  READ_CURSOR_OPCODES,
  SQLITE_STOREP2_FLAG,
  SUB_LOCAL_CURSOR_OPCODES,
  UNARY_BRANCH_OPCODES,
  applyNonOnceSubroutineTaint,
  collectSemiJoinInCursors,
  collectSubroutineCursors,
  detectMultiIndexOrSemiJoins,
  findCompanionDeferredSeekCursor,
  findRightJoinSubroutineRanges,
  isConditionalBranchOnTainted,
  isConditionalBranchOp,
  isCursorProjectedInBody,
  isLeftJoinAtMissOffset,
  isOnceGuardedSubroutineRange,
  isOuterDistinctStart,
  matchSemiJoinEarlyExit,
  missReachesOffsetWithoutDecr,
  opReadsTainted,
  parsePlanScanRows,
  probeSourceKey,
  propagateTaint,
  trackIntRegValue,
  updateExprWrittenRegs,
  writtenRegisters,
} from './flattened-exists-taint.mjs'

const FLATTENED_EXISTS_PLAN_RE = /^(?:SEARCH|SCAN)\b.*\bEXISTS\b/
const MULTI_INDEX_OR_PLAN_RE = /^MULTI-INDEX OR\b/

export function hasFlattenedExistsPlan(plan) {
  return Array.isArray(plan) && plan.some(
    row => FLATTENED_EXISTS_PLAN_RE.test(row.detail) || MULTI_INDEX_OR_PLAN_RE.test(row.detail),
  )
}

function isSemiJoinCorrelated(bytecode, programStart, programEnd, probe, loopCursor, missOffset, semiJoinInCursors, innerTableCursor, innerStepOffset, earlyExitGotoOffset, ranges, addrToOffset, preProbeBranchGuard = null) {
  let outerTainted = new Set()
  let innerTainted = new Set()
  let onceCursors = new Set()
  const coroYieldOuter = new Map()
  const activeCoroStack = []
  const bodyLocalCursors = new Set()
  const bodyEphemeralCursors = new Set()
  const bodyEphemeralRoot = new Map()
  const bodySorterCursors = new Set()
  const bodyPseudoByReg = new Map()
  const taintedBodyCursors = new Set()
  const taintedBodyAggRegs = new Set()
  const taintedBodyCoros = new Set()
  const taintedBodyGosubTargets = new Set()
  const bodyLoopStack = []
  const mergeOuterAt = new Map()
  const exprWrittenRegs = new Set()
  const intRegValues = new Map()
  let controlTaintUntil = -1
  let skipOnceUntil = -1

  const isBodyCursorTainted = (cursor) => {
    if (taintedBodyCursors.has(cursor)) return true
    const root = bodyEphemeralRoot.get(cursor)
    return root !== undefined && taintedBodyCursors.has(root)
  }

  const markBodyCursorTainted = (cursor) => {
    taintedBodyCursors.add(cursor)
    const root = bodyEphemeralRoot.get(cursor)
    if (root !== undefined) taintedBodyCursors.add(root)
  }

  const registerBodyCursor = (op, isOnce) => {
    bodyLocalCursors.add(op.p1)
    if (op.opcode === 'OpenEphemeral' || op.opcode === 'OpenAutoindex') {
      bodyEphemeralCursors.add(op.p1)
      bodyEphemeralRoot.set(op.p1, op.p1)
    } else if (op.opcode === 'OpenDup' && bodyEphemeralRoot.has(op.p2)) {
      bodyEphemeralCursors.add(op.p1)
      bodyEphemeralRoot.set(op.p1, bodyEphemeralRoot.get(op.p2))
    } else if (op.opcode === 'SorterOpen') {
      bodySorterCursors.add(op.p1)
      bodyEphemeralCursors.delete(op.p1)
      bodyEphemeralRoot.delete(op.p1)
    } else {
      bodyEphemeralCursors.delete(op.p1)
      bodyEphemeralRoot.delete(op.p1)
      if (op.opcode === 'OpenPseudo') {
        let bucket = bodyPseudoByReg.get(op.p2)
        if (!bucket) {
          bucket = new Set()
          bodyPseudoByReg.set(op.p2, bucket)
        }
        bucket.add(op.p1)
      }
    }
    if (isOnce) onceCursors.add(op.p1)
    else onceCursors.delete(op.p1)
  }

  const flushMergeAt = (addr) => {
    const merged = mergeOuterAt.get(addr)
    if (!merged) return
    for (const reg of merged) outerTainted.add(reg)
    mergeOuterAt.delete(addr)
  }

  const recordCoroutineYield = (coroReg) => {
    const activeFrame = activeCoroStack.findLast(frame => frame.reg === coroReg)
    if (outerTainted.size > 0 || (activeFrame && activeFrame.written.size > 0)) {
      let bucket = coroYieldOuter.get(coroReg)
      if (!bucket) {
        bucket = new Set()
        coroYieldOuter.set(coroReg, bucket)
      }
      for (const reg of outerTainted) bucket.add(reg)
      if (activeFrame) {
        for (const reg of activeFrame.written) bucket.add(reg)
      }
    }
  }

  const applyCoroutineConsumerYield = (coroReg) => {
    const saved = coroYieldOuter.get(coroReg)
    if (!saved) return
    for (const reg of saved) {
      outerTainted.add(reg)
      exprWrittenRegs.add(reg)
    }
  }

  const stepTaint = (op, maxControlTarget, bodyAggRegs = null) => {
    flushMergeAt(op.addr)
    trackIntRegValue(op, intRegValues)
    if (SUB_LOCAL_CURSOR_OPCODES.has(op.opcode)) {
      onceCursors.delete(op.p1)
      return
    }
    if (op.opcode === 'Rewind' || op.opcode === 'Last' || op.opcode === 'Sort') {
      if (op.p1 === loopCursor || (!semiJoinInCursors.has(op.p1) && op.p2 > maxControlTarget)) {
        onceCursors.delete(op.p1)
      }
      if (op.addr < controlTaintUntil && op.p2 > op.addr && op.p2 <= maxControlTarget) {
        controlTaintUntil = Math.max(controlTaintUntil, op.p2)
      }
      return
    }
    if ((INDEX_SEEK_OPCODES.has(op.opcode) || op.opcode === 'SeekRowid') && op.p1 !== probe.cursor) {
      const seekTainted = opReadsTainted(op, outerTainted, exprWrittenRegs) || op.addr < controlTaintUntil
      if (op.p1 === loopCursor || op.p2 > maxControlTarget || seekTainted) {
        onceCursors.delete(op.p1)
      }
      if (seekTainted && op.p2 > op.addr && op.p2 <= maxControlTarget) {
        controlTaintUntil = Math.max(controlTaintUntil, op.p2)
      }
      return
    }
    if (op.opcode === 'InitCoroutine' && op.p2 > 0 && !bodyAggRegs) {
      activeCoroStack.push({ reg: op.p1, written: new Set() })
      return
    }
    if (op.opcode === 'Yield') {
      if (op.p2 === 0) recordCoroutineYield(op.p1)
      else applyCoroutineConsumerYield(op.p1)
      return
    }
    if (op.opcode === 'EndCoroutine') {
      controlTaintUntil = -1
      for (let idx = activeCoroStack.length - 1; idx >= 0; idx--) {
        if (activeCoroStack[idx].reg === op.p1) {
          activeCoroStack.splice(idx, 1)
          break
        }
      }
      return
    }
    if (!bodyAggRegs && activeCoroStack.length > 0) {
      const topCoro = activeCoroStack[activeCoroStack.length - 1]
      for (const reg of writtenRegisters(op)) {
        if (reg !== topCoro.reg) topCoro.written.add(reg)
      }
    }
    if (op.opcode === 'Goto' && op.p2 > op.addr && op.p2 <= maxControlTarget) {
      if (op.addr < controlTaintUntil) {
        controlTaintUntil = Math.max(controlTaintUntil, op.p2)
      }
      if (outerTainted.size > 0) {
        let bucket = mergeOuterAt.get(op.p2)
        if (!bucket) {
          bucket = new Set()
          mergeOuterAt.set(op.p2, bucket)
        }
        for (const reg of outerTainted) bucket.add(reg)
      }
      return
    }
    if (isConditionalBranchOp(op)) {
      const isTaintedBranch = isConditionalBranchOnTainted(op, outerTainted)
        || ((op.opcode === 'Found' || op.opcode === 'NotFound') && isBodyCursorTainted(op.p1))
      if ((isTaintedBranch || op.addr < controlTaintUntil) && op.p2 > op.addr && op.p2 <= maxControlTarget) {
        controlTaintUntil = Math.max(controlTaintUntil, op.p2)
      } else if (op.p2 > maxControlTarget) {
        exprWrittenRegs.clear()
      }
      return
    }
    const underOuterControl = op.addr < controlTaintUntil
    const inTaintedBodyLoop = bodyLoopStack.some(l => isBodyCursorTainted(l.cursor))
    if (op.opcode === 'IfNullRow') {
      const isInner = op.p1 === probe.cursor || op.p1 === innerTableCursor
      const isBodyLocal = bodyLocalCursors.has(op.p1)
      const isOnce = onceCursors.has(op.p1)
      const outerDependent = (!isInner && !isBodyLocal && !isOnce)
        || (isBodyLocal && (isBodyCursorTainted(op.p1) || inTaintedBodyLoop))
        || underOuterControl
      if (outerDependent && op.p2 > op.addr && op.p2 <= maxControlTarget) {
        controlTaintUntil = Math.max(controlTaintUntil, op.p2)
      }
      if (op.p3 > 0) {
        if (isInner) innerTainted.add(op.p3)
        else innerTainted.delete(op.p3)
        if (outerDependent) outerTainted.add(op.p3)
        else outerTainted.delete(op.p3)
        exprWrittenRegs.add(op.p3)
      }
      return
    }
    if (op.opcode === 'AggFinal') {
      if (bodyAggRegs?.has(op.p1)) {
        if (taintedBodyAggRegs.has(op.p1) || underOuterControl || inTaintedBodyLoop) outerTainted.add(op.p1)
        else outerTainted.delete(op.p1)
      } else {
        outerTainted.add(op.p1)
      }
      innerTainted.delete(op.p1)
      exprWrittenRegs.add(op.p1)
      return
    }
    if (op.opcode === 'AggValue') {
      if (bodyAggRegs?.has(op.p1)) {
        if (taintedBodyAggRegs.has(op.p1) || underOuterControl || inTaintedBodyLoop) outerTainted.add(op.p3)
        else outerTainted.delete(op.p3)
      } else {
        outerTainted.add(op.p3)
      }
      innerTainted.delete(op.p3)
      exprWrittenRegs.add(op.p3)
      return
    }
    if (op.opcode === 'Column' || op.opcode === 'VColumn') {
      if (op.p1 === probe.cursor || op.p1 === innerTableCursor) {
        innerTainted.add(op.p3)
        if (underOuterControl) outerTainted.add(op.p3)
        else outerTainted.delete(op.p3)
      } else if (bodyLocalCursors.has(op.p1)) {
        innerTainted.delete(op.p3)
        if (isBodyCursorTainted(op.p1) || underOuterControl || inTaintedBodyLoop) outerTainted.add(op.p3)
        else outerTainted.delete(op.p3)
      } else if (onceCursors.has(op.p1)) {
        innerTainted.delete(op.p3)
        if (underOuterControl) outerTainted.add(op.p3)
        else outerTainted.delete(op.p3)
      } else {
        outerTainted.add(op.p3)
        innerTainted.delete(op.p3)
      }
      exprWrittenRegs.add(op.p3)
      return
    }
    if (op.opcode === 'Rowid' || op.opcode === 'IdxRowid') {
      if (op.p1 === probe.cursor || op.p1 === innerTableCursor) {
        innerTainted.add(op.p2)
        if (underOuterControl) outerTainted.add(op.p2)
        else outerTainted.delete(op.p2)
      } else if (bodyLocalCursors.has(op.p1)) {
        innerTainted.delete(op.p2)
        if (isBodyCursorTainted(op.p1) || underOuterControl || inTaintedBodyLoop) outerTainted.add(op.p2)
        else outerTainted.delete(op.p2)
      } else if (onceCursors.has(op.p1)) {
        innerTainted.delete(op.p2)
        if (underOuterControl) outerTainted.add(op.p2)
        else outerTainted.delete(op.p2)
      } else {
        outerTainted.add(op.p2)
        innerTainted.delete(op.p2)
      }
      exprWrittenRegs.add(op.p2)
      return
    }
    propagateTaint(op, outerTainted, exprWrittenRegs)
    propagateTaint(op, innerTainted, exprWrittenRegs)
    updateExprWrittenRegs(op, exprWrittenRegs)
    if (underOuterControl) {
      for (const reg of writtenRegisters(op)) {
        outerTainted.add(reg)
      }
    }
  }

  const enclosingSubs = ranges.filter(r => probe.offset > r.start && probe.offset < r.end)
  const innermostOnceSub = enclosingSubs.findLast(r => isOnceGuardedSubroutineRange(bytecode, r, programStart, programEnd)) ?? null
  const scanStart = innermostOnceSub ? innermostOnceSub.start + 1 : programStart
  const enclosingSubSet = new Set(enclosingSubs)
  const nonEnclosingRangeByStart = new Map()
  const nonEnclosingRangeByEntryAddr = new Map()
  for (const r of ranges) {
    if (enclosingSubSet.has(r)) continue
    nonEnclosingRangeByStart.set(r.start, r)
    nonEnclosingRangeByEntryAddr.set(r.entryAddr, r)
  }

  for (let i = scanStart; i < probe.offset; i++) {
    const subAtStart = nonEnclosingRangeByStart.get(i)
    if (subAtStart) {
      if (isOnceGuardedSubroutineRange(bytecode, subAtStart, programStart, programEnd)) {
        collectSubroutineCursors(bytecode, subAtStart, onceCursors)
      } else {
        applyNonOnceSubroutineTaint(bytecode, subAtStart, probe, innerTableCursor, outerTainted, innerTainted, onceCursors, exprWrittenRegs)
      }
      i = subAtStart.end
      continue
    }
    const op = bytecode[i]
    if (op.addr < skipOnceUntil) {
      if (SUB_LOCAL_CURSOR_OPCODES.has(op.opcode)) onceCursors.add(op.p1)
      continue
    }
    if (op.opcode === 'Once' && op.p2 > op.addr && op.p2 <= probe.addr) {
      skipOnceUntil = op.p2
      continue
    }
    if (op.opcode === 'Gosub') {
      const targetSub = nonEnclosingRangeByEntryAddr.get(op.p2)
      if (targetSub) {
        if (isOnceGuardedSubroutineRange(bytecode, targetSub, programStart, programEnd)) {
          collectSubroutineCursors(bytecode, targetSub, onceCursors)
        } else {
          applyNonOnceSubroutineTaint(bytecode, targetSub, probe, innerTableCursor, outerTainted, innerTainted, onceCursors, exprWrittenRegs)
        }
      }
      continue
    }
    if (preProbeBranchGuard && i >= preProbeBranchGuard.startOffset) {
      if (
        (
          (isConditionalBranchOp(op) && (isConditionalBranchOnTainted(op, outerTainted) || op.addr < controlTaintUntil))
          || (op.opcode === 'Goto' && op.addr < controlTaintUntil)
          || ((INDEX_SEEK_OPCODES.has(op.opcode) || op.opcode === 'SeekRowid') && (opReadsTainted(op, outerTainted, exprWrittenRegs) || op.addr < controlTaintUntil))
        )
        && op.p2 > probe.addr
        && op.p2 <= preProbeBranchGuard.maxTargetAddr
      ) {
        return true
      }
      if (op.opcode === 'IfNullRow' && op.p2 > probe.addr && op.p2 <= preProbeBranchGuard.maxTargetAddr) {
        const isInner = op.p1 === probe.cursor || op.p1 === innerTableCursor
        if ((!isInner && !onceCursors.has(op.p1)) || op.addr < controlTaintUntil) return true
      }
    }
    stepTaint(op, probe.addr)
  }

  flushMergeAt(probe.addr)
  const seekOp = bytecode[probe.offset]
  const keyCount = seekOp.opcode === 'SeekRowid'
    ? 1
    : INDEX_SEEK_OPCODES.has(seekOp.opcode)
      ? (probe.sourceKey === 'rowid' ? 1 : Number(seekOp.p4))
      : 0
  for (let slot = 0; slot < keyCount; slot++) {
    if (outerTainted.has(seekOp.p3 + slot)) return true
  }

  const innerStepAddr = innerStepOffset !== null ? bytecode[innerStepOffset].addr : null
  const effectiveMissAddr = bytecode[missOffset]?.addr ?? probe.missAddr
  const filterTargetAddr = innerStepAddr ?? effectiveMissAddr
  const earlyExitAddr = bytecode[earlyExitGotoOffset].addr
  const subsequentProbeMissAddrs = new Set()
  const bodyAggRegs = new Set()
  const bodyCoroRegs = new Set()
  for (let i = probe.offset + 1; i < earlyExitGotoOffset; i++) {
    if (insideNestedSubroutine(i, probe.offset, earlyExitGotoOffset, ranges)) continue
    const op = bytecode[i]
    if (PROBE_OPCODES.has(op.opcode) && op.p1 !== probe.cursor && op.p2 > op.addr) {
      subsequentProbeMissAddrs.add(op.p2)
    }
    if (op.opcode === 'AggFinal' || op.opcode === 'AggValue') bodyAggRegs.add(op.p1)
    if (op.opcode === 'InitCoroutine') bodyCoroRegs.add(op.p1)
  }

  const collectTaintedGosubsFromTarget = (targetAddr) => {
    const startOff = addrToOffset?.get(targetAddr)
    if (startOff === undefined) return
    const limit = Math.min(earlyExitGotoOffset, startOff + 6)
    for (let j = startOff; j < limit; j++) {
      const targetOp = bytecode[j]
      if (targetOp.opcode === 'Gosub' && targetOp.p2 > probe.addr && targetOp.p2 < earlyExitAddr) {
        taintedBodyGosubTargets.add(targetOp.p2)
      }
      if (['Goto', 'Return', 'Jump', 'ResultRow', 'Halt'].includes(targetOp.opcode)) break
    }
  }

  const initialOuterTainted = new Set(outerTainted)
  const initialInnerTainted = new Set(innerTainted)
  const initialOnceCursors = new Set(onceCursors)
  for (let pass = 0; pass < 4; pass++) {
    const prevTaintSize = taintedBodyCursors.size + taintedBodyAggRegs.size + taintedBodyCoros.size + taintedBodyGosubTargets.size
    outerTainted = new Set(initialOuterTainted)
    innerTainted = new Set(initialInnerTainted)
    onceCursors = new Set(initialOnceCursors)
    bodyLocalCursors.clear()
    bodyEphemeralCursors.clear()
    bodyEphemeralRoot.clear()
    bodySorterCursors.clear()
    bodyPseudoByReg.clear()
    bodyLoopStack.length = 0
    mergeOuterAt.clear()
    exprWrittenRegs.clear()
    intRegValues.clear()
    skipOnceUntil = -1
    controlTaintUntil = -1
    let compareTainted = false

    for (let i = probe.offset + 1; i < earlyExitGotoOffset; i++) {
      const subAtStart = nonEnclosingRangeByStart.get(i)
      if (subAtStart && subAtStart.end < earlyExitGotoOffset) {
        if (isOnceGuardedSubroutineRange(bytecode, subAtStart, programStart, programEnd)) {
          collectSubroutineCursors(bytecode, subAtStart, onceCursors, bodyLocalCursors)
        } else {
          applyNonOnceSubroutineTaint(bytecode, subAtStart, probe, innerTableCursor, outerTainted, innerTainted, onceCursors, exprWrittenRegs)
        }
        i = subAtStart.end
        continue
      }
      if (insideNestedSubroutine(i, probe.offset, earlyExitGotoOffset, ranges)) continue
      const op = bytecode[i]
      while (bodyLoopStack.length > 0 && op.addr >= bodyLoopStack[bodyLoopStack.length - 1].endAddr) {
        bodyLoopStack.pop()
      }
      if (taintedBodyGosubTargets.has(op.addr)) {
        for (let j = i + 1; j < earlyExitGotoOffset; j++) {
          const endOp = bytecode[j]
          if (endOp.opcode === 'Return' && endOp.p3 === 0) {
            controlTaintUntil = Math.max(controlTaintUntil, endOp.addr)
            break
          }
        }
      }
      if (op.addr < skipOnceUntil) {
        if (SUB_LOCAL_CURSOR_OPCODES.has(op.opcode)) registerBodyCursor(op, true)
        continue
      }
      if (op.opcode === 'Once' && op.p2 > op.addr && op.p2 <= earlyExitAddr) {
        skipOnceUntil = op.p2
        continue
      }
      const inTaintedBodyLoop = bodyLoopStack.some(l => isBodyCursorTainted(l.cursor))
      if (op.opcode === 'Gosub') {
        const targetSub = nonEnclosingRangeByEntryAddr.get(op.p2)
        if (targetSub) {
          if (isOnceGuardedSubroutineRange(bytecode, targetSub, programStart, programEnd)) {
            collectSubroutineCursors(bytecode, targetSub, onceCursors, bodyLocalCursors)
          } else {
            applyNonOnceSubroutineTaint(bytecode, targetSub, probe, innerTableCursor, outerTainted, innerTainted, onceCursors, exprWrittenRegs)
          }
        } else if (op.p2 > probe.addr && op.p2 < earlyExitAddr && (inTaintedBodyLoop || op.addr < controlTaintUntil || compareTainted)) {
          taintedBodyGosubTargets.add(op.p2)
        }
        continue
      }
      if (SUB_LOCAL_CURSOR_OPCODES.has(op.opcode)) {
        registerBodyCursor(op, false)
        continue
      }
      if (op.opcode === 'Compare') {
        compareTainted = false
        for (let slot = 0; slot < (op.p3 ?? 0); slot++) {
          if (outerTainted.has(op.p1 + slot) || outerTainted.has(op.p2 + slot)) {
            compareTainted = true
            break
          }
        }
        continue
      }
      if (op.opcode === 'Jump') {
        if (compareTainted || inTaintedBodyLoop || op.addr < controlTaintUntil) {
          collectTaintedGosubsFromTarget(op.p1)
          collectTaintedGosubsFromTarget(op.p2)
          collectTaintedGosubsFromTarget(op.p3)
        }
        continue
      }
      if (op.opcode === 'RowData' && bodyLocalCursors.has(op.p1)) {
        if (isBodyCursorTainted(op.p1) || op.addr < controlTaintUntil || inTaintedBodyLoop) {
          outerTainted.add(op.p2)
          for (const pseudoCursor of bodyPseudoByReg.get(op.p2) ?? []) {
            markBodyCursorTainted(pseudoCursor)
          }
        } else {
          outerTainted.delete(op.p2)
        }
        innerTainted.delete(op.p2)
        exprWrittenRegs.add(op.p2)
        continue
      }
      if (op.opcode === 'VFilter') {
        if (!bodyLocalCursors.has(op.p1)) break
        const argc = intRegValues.get(op.p3 + 1) ?? 0
        let argOuter = false
        for (let slot = 0; slot < argc; slot++) {
          if (outerTainted.has(op.p3 + 2 + slot)) argOuter = true
        }
        if (argOuter || op.addr < controlTaintUntil || inTaintedBodyLoop) {
          markBodyCursorTainted(op.p1)
        }
        if (op.p2 > op.addr) {
          bodyLoopStack.push({ cursor: op.p1, endAddr: op.p2 })
        }
        continue
      }
      if ((op.opcode === 'IdxInsert' || op.opcode === 'Insert') && bodyEphemeralCursors.has(op.p1)) {
        if (outerTainted.has(op.p2) || op.addr < controlTaintUntil || inTaintedBodyLoop) {
          markBodyCursorTainted(op.p1)
        }
        continue
      }
      if (op.opcode === 'SorterInsert' && bodySorterCursors.has(op.p1)) {
        if (outerTainted.has(op.p2) || op.addr < controlTaintUntil || inTaintedBodyLoop) {
          markBodyCursorTainted(op.p1)
        }
        continue
      }
      if (op.opcode === 'SorterSort' && bodySorterCursors.has(op.p1)) {
        if (op.p2 > op.addr) {
          bodyLoopStack.push({ cursor: op.p1, endAddr: op.p2 })
        }
        continue
      }
      if (op.opcode === 'SorterData' && bodySorterCursors.has(op.p1)) {
        if (isBodyCursorTainted(op.p1) || op.addr < controlTaintUntil || inTaintedBodyLoop) {
          markBodyCursorTainted(op.p3)
          outerTainted.add(op.p2)
        } else {
          outerTainted.delete(op.p2)
        }
        exprWrittenRegs.add(op.p2)
        continue
      }
      if ((op.opcode === 'AggStep' || op.opcode === 'AggStep1' || op.opcode === 'AggInverse') && bodyAggRegs.has(op.p3)) {
        let argOuter = false
        for (let slot = 0; slot < (op.p5 ?? 0); slot++) {
          if (outerTainted.has(op.p2 + slot)) argOuter = true
        }
        if (argOuter || op.addr < controlTaintUntil || inTaintedBodyLoop) {
          taintedBodyAggRegs.add(op.p3)
        }
        continue
      }
      if (op.opcode === 'Yield' && bodyCoroRegs.has(op.p1)) {
        if (op.p2 === 0) {
          recordCoroutineYield(op.p1)
          if (inTaintedBodyLoop || op.addr < controlTaintUntil) taintedBodyCoros.add(op.p1)
        } else {
          applyCoroutineConsumerYield(op.p1)
          if (taintedBodyCoros.has(op.p1) && op.p2 > probe.addr && op.p2 < op.addr) {
            collectTaintedGosubsFromTarget(op.p2)
          }
          if (op.p2 > op.addr) {
            const coroKey = `coro:${op.p1}`
            if (taintedBodyCoros.has(op.p1)) markBodyCursorTainted(coroKey)
            bodyLoopStack.push({ cursor: coroKey, endAddr: op.p2 })
          }
        }
        continue
      }
      if (op.opcode === 'EndCoroutine' && bodyCoroRegs.has(op.p1)) {
        controlTaintUntil = -1
        continue
      }
      if (op.opcode === 'DecrJumpZero' && op.p2 <= earlyExitAddr) {
        continue
      }
      if (OUTPUT_OR_STEP_OPCODES.has(op.opcode)) break
      if (isOuterDistinctStart(bytecode, i, earlyExitGotoOffset, bodyLocalCursors, filterTargetAddr, effectiveMissAddr, addrToOffset)) break
      if (PROBE_OPCODES.has(op.opcode) && op.p1 !== probe.cursor) {
        if (!bodyLocalCursors.has(op.p1)) break
        if (opReadsTainted(op, outerTainted, exprWrittenRegs) || op.addr < controlTaintUntil || inTaintedBodyLoop) {
          markBodyCursorTainted(op.p1)
        }
        if (op.p2 > op.addr) {
          bodyLoopStack.push({ cursor: op.p1, endAddr: op.p2 })
        }
        continue
      }

      flushMergeAt(op.addr)

      if (INDEX_BOUND_OPCODES.has(op.opcode) && op.p1 === probe.cursor) {
        const boundCount = Number(op.p4)
        for (let slot = 0; slot < boundCount; slot++) {
          if (outerTainted.has(op.p3 + slot)) return true
        }
        continue
      }

      if (INDEX_BOUND_OPCODES.has(op.opcode) && bodyLocalCursors.has(op.p1)) {
        if (opReadsTainted(op, outerTainted, exprWrittenRegs)) {
          markBodyCursorTainted(op.p1)
        }
        continue
      }

      if (op.opcode === 'IfNullRow' && bodyLoopStack.length > 0) {
        const isInner = op.p1 === probe.cursor || op.p1 === innerTableCursor
        const isBodyLocal = bodyLocalCursors.has(op.p1)
        const isOnce = onceCursors.has(op.p1)
        const outerDependent = (!isInner && !isBodyLocal && !isOnce)
          || (isBodyLocal && (isBodyCursorTainted(op.p1) || inTaintedBodyLoop))
          || op.addr < controlTaintUntil
        const topLoop = bodyLoopStack[bodyLoopStack.length - 1]
        if (outerDependent && op.p2 > op.addr && op.p2 <= topLoop.endAddr) {
          markBodyCursorTainted(topLoop.cursor)
        }
      }

      const isTaintedBodyBranch = isConditionalBranchOnTainted(op, outerTainted)
        || ((op.opcode === 'Found' || op.opcode === 'NotFound') && isBodyCursorTainted(op.p1))
      if (isTaintedBodyBranch || (isConditionalBranchOp(op) && op.addr < controlTaintUntil)) {
        if (bodyLoopStack.length > 0) {
          const topLoop = bodyLoopStack[bodyLoopStack.length - 1]
          if (op.p2 > op.addr && op.p2 <= topLoop.endAddr) {
            markBodyCursorTainted(topLoop.cursor)
          }
        }
        if (op.p2 < op.addr && op.p2 > probe.addr && addrToOffset) {
          const targetOff = addrToOffset.get(op.p2)
          const targetOp = targetOff !== undefined ? bytecode[targetOff] : undefined
          if (targetOp?.opcode === 'Return' && targetOp.p3 === 0) {
            for (let j = i + 1; j < earlyExitGotoOffset; j++) {
              const endOp = bytecode[j]
              if (endOp.opcode === 'Return' && endOp.p1 === targetOp.p1 && endOp.p3 === 0) {
                controlTaintUntil = Math.max(controlTaintUntil, endOp.addr)
                break
              }
            }
          }
        }
      }

      const isStoreP2 = COMPARISON_BRANCH_OPCODES.has(op.opcode) && (op.p5 & SQLITE_STOREP2_FLAG) !== 0
      const inSemiJoinBranchWindow = !isStoreP2
        && op.p2 > probe.addr
        && op.p2 <= probe.missAddr
        && !subsequentProbeMissAddrs.has(op.p2)
      if (inSemiJoinBranchWindow) {
        if ((isConditionalBranchOp(op) || op.opcode === 'Goto') && op.p2 === filterTargetAddr && op.addr < controlTaintUntil) {
          return true
        }
        if (COMPARISON_BRANCH_OPCODES.has(op.opcode)) {
          const outerP1 = outerTainted.has(op.p1)
          const outerP3 = outerTainted.has(op.p3)
          const innerP1 = innerTainted.has(op.p1)
          const innerP3 = innerTainted.has(op.p3)
          if ((outerP1 && innerP3) || (outerP3 && innerP1) || (op.p2 === filterTargetAddr && (outerP1 || outerP3))) {
            return true
          }
        } else if (op.opcode === 'Found' || op.opcode === 'NotFound') {
          const regCount = op.p4 > 0 ? op.p4 : 1
          let hasOuterKey = false
          let hasInnerKey = false
          for (let slot = 0; slot < regCount; slot++) {
            if (outerTainted.has(op.p3 + slot)) hasOuterKey = true
            if (innerTainted.has(op.p3 + slot)) hasInnerKey = true
          }
          const taintedCursor = isBodyCursorTainted(op.p1)
          if (
            (op.p2 === filterTargetAddr && (taintedCursor || hasOuterKey))
            || (taintedCursor && hasInnerKey)
            || (hasOuterKey && hasInnerKey)
          ) {
            return true
          }
        } else if (op.opcode === 'NotExists') {
          if (outerTainted.has(op.p3) && (innerTainted.has(op.p3) || op.p2 === filterTargetAddr)) return true
        } else if (UNARY_BRANCH_OPCODES.has(op.opcode)) {
          if (outerTainted.has(op.p1) && (innerTainted.has(op.p1) || op.p2 === filterTargetAddr)) {
            return true
          }
        }
      }

      if (op.p2 === filterTargetAddr && !isStoreP2 && (COMPARISON_BRANCH_OPCODES.has(op.opcode) || UNARY_BRANCH_OPCODES.has(op.opcode) || op.opcode === 'Found' || op.opcode === 'NotFound' || op.opcode === 'NotExists')) {
        exprWrittenRegs.clear()
      }
      stepTaint(op, filterTargetAddr, bodyAggRegs)
    }

    const nextTaintSize = taintedBodyCursors.size + taintedBodyAggRegs.size + taintedBodyCoros.size + taintedBodyGosubTargets.size
    if (nextTaintSize === prevTaintSize) break
  }

  return false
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

function isMultiIndexOrProbeCorrelated(bytecode, programStart, mainEnd, probe, loopCursor, effectiveRanges, addrToOffset) {
  for (const branch of probe.multiOrBranches) {
    const branchMissOffset = branch.branchMissOffset ?? (branch.branchStepOffset !== null ? branch.branchStepOffset + 1 : branch.branchGosubOffset + 1)
    if (isSemiJoinCorrelated(
      bytecode,
      programStart,
      mainEnd,
      branch,
      loopCursor,
      branchMissOffset,
      branch.branchInCursors ?? new Set(),
      branch.companionTableCursor,
      branch.branchStepOffset,
      branch.branchGosubOffset,
      effectiveRanges,
      addrToOffset,
      { startOffset: branch.branchStart, maxTargetAddr: probe.missAddr },
    )) {
      return true
    }
  }
  const retAddr = bytecode[probe.multiOrReturnOffset].addr
  const innerTableCursor = probe.companionTableCursor
    ?? probe.multiOrBranches.find(b => b.companionTableCursor !== undefined)?.companionTableCursor
  const bodyProbe = {
    ...probe,
    offset: probe.multiOrDispatchEndOffset,
    addr: bytecode[probe.multiOrDispatchEndOffset].addr,
    missAddr: retAddr,
  }
  return isSemiJoinCorrelated(
    bytecode,
    programStart,
    mainEnd,
    bodyProbe,
    loopCursor,
    probe.multiOrReturnOffset,
    new Set(),
    innerTableCursor,
    null,
    probe.semiJoin.earlyExitGotoOffset,
    effectiveRanges,
    addrToOffset,
  )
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
