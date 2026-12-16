import { cursorReplacements, indexCursorOpens } from './correlated-exists.mjs'

function literalNullRegister(bytecode, before, register) {
  for (let index = before - 1; index >= 0; index--) {
    const row = bytecode[index]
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

export function literalNullSeeks(db, bytecode, index, constraints, lowCardinality) {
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

export function offsetClauseRisks(bytecode, alreadyFlagged) {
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

export function inListNullPlannerTrapRisks(db, sql, params, schema, tenantOwned, lowCardinality, existingRisks, boundedIndexWork) {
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
    if (!source || !tenantOwned(source.tbl_name)) continue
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

export function partialIndexBindPeekRisks(db, sql, params, plan, schema) {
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

export function rangeScanCorrelatedExistsRisks(db, plan, schema, getForeignKeys) {
  const indexByName = new Map(schema.filter(item => item.type === 'index').map(item => [item.name, item]))
  const outerRangeScans = []
  const childExistsProbes = []
  const usedDrivingIndexes = new Set()

  for (const row of plan) {
    const detail = row.detail ?? ''
    const existsMatch = /\bSEARCH\s+\S+\s+(?:AS\s+\S+\s+)?EXISTS\s+USING\s+(?:COVERING\s+)?INDEX\s+(\S+)\s+\(([^()]*)\)/.exec(detail)
    if (existsMatch) {
      const source = indexByName.get(existsMatch[1])
      if (!source) continue
      const eqCols = new Set()
      for (const term of existsMatch[2].split(' AND ')) {
        const field = /^([a-zA-Z_][a-zA-Z_0-9]*)=/.exec(term.trim())
        if (field) eqCols.add(field[1])
      }
      if (eqCols.size >= 2) childExistsProbes.push({ table: source.tbl_name, index: source.name, eqCols, detail })
      continue
    }
    const searchMatch = /\bSEARCH\s+\S+\s+(?:AS\s+\S+\s+)?USING\s+(?:COVERING\s+)?INDEX\s+(\S+)\s+\(([^()]*)\)/.exec(detail)
    if (!searchMatch) continue
    const source = indexByName.get(searchMatch[1])
    if (!source) continue
    usedDrivingIndexes.add(source.name)
    const eqCols = new Set()
    let hasRange = false
    for (const term of searchMatch[2].split(' AND ')) {
      const trimmed = term.trim()
      const eqField = /^([a-zA-Z_][a-zA-Z_0-9]*)=/.exec(trimmed)
      if (eqField) eqCols.add(eqField[1])
      else if (/^[a-zA-Z_][a-zA-Z_0-9]*[<>]/.test(trimmed)) hasRange = true
    }
    if (eqCols.size > 0 && hasRange) {
      outerRangeScans.push({ table: source.tbl_name, index: source.name, eqCols, detail })
    }
  }

  if (!outerRangeScans.length || !childExistsProbes.length) return []
  const indexColsCache = new Map()
  const getIndexCols = name => {
    if (indexColsCache.has(name)) return indexColsCache.get(name)
    const cols = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(name).map(c => c.name)
    indexColsCache.set(name, cols)
    return cols
  }

  const risks = []
  const seen = new Set()
  for (const child of childExistsProbes) {
    const fks = getForeignKeys(child.table)
    const childIndexes = schema.filter(
      item => item.type === 'index' && item.tbl_name === child.table && !item.name.startsWith('sqlite_autoindex_'),
    )
    for (const outer of outerRangeScans) {
      if (outer.table === child.table) continue
      const fk = fks.find(entry => entry.table === outer.table && child.eqCols.has(entry.from))
      if (!fk) continue
      const filterCols = [...child.eqCols].filter(col => col !== fk.from)
      if (!filterCols.length) continue
      const drivingIndex = childIndexes.find(idx => {
        if (usedDrivingIndexes.has(idx.name)) return false
        const cols = getIndexCols(idx.name)
        return cols.length >= 3 && filterCols.includes(cols[0]) && outer.eqCols.has(cols[1])
      })
      if (!drivingIndex) continue
      const key = `${outer.table}:${outer.index}:${child.table}:${drivingIndex.name}`
      if (seen.has(key)) continue
      seen.add(key)
      risks.push({
        table: outer.table,
        index: outer.index,
        detail: `${outer.detail} + ${child.detail}`,
        reason: `range scan on ${outer.table} (${outer.index}) filtered by correlated EXISTS on ${child.table} (${child.index}) scans O(parent_range); drive from ${child.table} via composite index ${drivingIndex.name} instead`,
      })
    }
  }
  return risks
}
