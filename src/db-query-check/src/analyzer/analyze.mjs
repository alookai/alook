import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { DEFAULT_EXPECTED_SQLITE_VERSION, loadSqlite } from '../config.mjs'
import {
  correlatedExistsInScanRisks,
  cursorReplacements,
  indexCursorOpens,
} from './correlated-exists.mjs'
import {
  inListNullPlannerTrapRisks,
  literalNullSeeks,
  offsetClauseRisks,
  orCollapsedStreamSeekRisks,
  partialIndexBindPeekRisks,
  rangeScanCorrelatedExistsRisks,
  uncorrelatedVirtualTableJoinRisks,
} from './planner-traps.mjs'
import {
  defaultOrderedStreamColumn,
  droppedRangeBoundSeeks,
  extendedSeekRisks,
  uncorrelatedSubquerySeeks,
} from './seek-risks.mjs'

export const defaultLowCardinalityColumn = column =>
  /^(?:is|has)(?:_|[A-Z])/.test(column) ||
  /^(?:status|type|relation|source|private|archived|role|kind|visibility)$/i.test(column)

export function openMigratedDatabase(migrationsDir, options = {}) {
  const SqliteCtor = options.Sqlite ?? loadSqlite({ root: options.root, resolveFrom: options.sqliteResolveFrom })
  const db = new SqliteCtor(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    const directory = resolve(migrationsDir)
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
  const firstSubprogram = bytecode.findIndex((row, index) => index > 0 && row.addr === 0)
  const main = bytecode.slice(0, firstSubprogram < 0 ? bytecode.length : firstSubprogram)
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

export function boundedIndexWork(bytecode, rootpage, params, seek) {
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

const dbSchemaCache = new WeakMap()

function getDbSchemaSnapshot(db) {
  const schemaVersion = db.pragma('schema_version', { simple: true })
  const cached = dbSchemaCache.get(db)
  if (cached && cached.schemaVersion === schemaVersion) return cached
  const version = db.prepare('SELECT sqlite_version() AS version').get().version
  const schema = db.prepare("SELECT type, name, tbl_name, rootpage, sql FROM sqlite_schema WHERE rootpage > 0 AND tbl_name NOT LIKE 'sqlite_%'").all()
  const roots = new Map(schema.map(row => [row.rootpage, row]))
  const indexByName = new Map(schema.filter(item => item.type === 'index').map(item => [item.name, item]))
  const virtualTables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND upper(sql) LIKE 'CREATE VIRTUAL TABLE%'").all()
  const snapshot = {
    schemaVersion,
    version,
    schema,
    roots,
    indexByName,
    virtualTables,
    virtualTablePointers: null,
    fkListByTable: new Map(),
  }
  dbSchemaCache.set(db, snapshot)
  return snapshot
}

function getVirtualTablePointers(db, snapshot) {
  if (snapshot.virtualTablePointers) return snapshot.virtualTablePointers
  const pointers = snapshot.virtualTables.map(({ name }) => {
    const quoted = `"${name.replaceAll('"', '""')}"`
    return {
      name,
      pointers: new Set(db.prepare(`EXPLAIN SELECT * FROM ${quoted} LIMIT 1`).all().filter(row => row.opcode === 'VOpen').map(row => row.p4)),
    }
  })
  snapshot.virtualTablePointers = pointers
  return pointers
}

function unscopedSearches(db, sql, plan, schema, bytecode, params, roots, options = {}, snapshot = null) {
  const quote = value => `"${value.replaceAll('"', '""')}"`
  const tenantRoots = new Set(options.tenantRootTables ?? ['user'])
  const fkCache = snapshot?.fkListByTable
  const getForeignKeys = table => {
    if (fkCache?.has(table)) return fkCache.get(table)
    const rows = db.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all()
    fkCache?.set(table, rows)
    return rows
  }
  function tenantOwned(table, seen = new Set()) {
    if (tenantRoots.has(table)) return true
    if (seen.has(table)) return false
    seen.add(table)
    return getForeignKeys(table).some(fk => tenantOwned(fk.table, seen))
  }
  const lowCardinality = options.isLowCardinalityColumn ?? defaultLowCardinalityColumn
  const orderedStreamColumn = options.isOrderedStreamColumn ?? defaultOrderedStreamColumn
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
    const source = snapshot ? snapshot.indexByName.get(match[1]) : schema.find(item => item.type === 'index' && item.name === match[1])
    if (!source) return []
    const constraints = match[2].split(' AND ').map(term => {
      const field = /^([a-zA-Z_][a-zA-Z_0-9]*)([=<>])/.exec(term)
      return field ? { column: field[1], operator: field[2] } : undefined
    })
    if (!constraints.length || constraints.some(term => !term) || !tenantOwned(source.tbl_name)) return []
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
  const rangeRisks = droppedRangeBoundSeeks(db, bytecode, roots, params, recordBound, boundedIndexWork)
  const correlatedRisks = uncorrelatedSubquerySeeks(db, bytecode, roots, plan, params, recordBound, boundedIndexWork)
  const offsetRisks = offsetClauseRisks(bytecode, risks.length > 0)
  const partialRisks = partialIndexBindPeekRisks(db, sql, params, plan, schema)
  const inNullRisks = inListNullPlannerTrapRisks(db, sql, params, schema, tenantOwned, lowCardinality, risks, boundedIndexWork)
  const rangeExistsRisks = rangeScanCorrelatedExistsRisks(db, plan, schema, getForeignKeys)
  const vtabJoinRisks = uncorrelatedVirtualTableJoinRisks(db, bytecode, roots, params, recordBound, boundedIndexWork)
  const orStreamRisks = orCollapsedStreamSeekRisks(db, bytecode, roots, schema, params, recordBound, boundedIndexWork, orderedStreamColumn)
  const extendedRisks = extendedSeekRisks(
    db,
    bytecode,
    roots,
    plan,
    params,
    recordBound,
    reportedNullSeeks,
    reportedFlagsIndexes,
    boundedIndexWork,
    orderedStreamColumn,
  )
  return { risks: [...risks, ...rangeRisks, ...correlatedRisks, ...offsetRisks, ...partialRisks, ...inNullRisks, ...rangeExistsRisks, ...vtabJoinRisks, ...orStreamRisks, ...extendedRisks], bounded }
}

export function analyzeQuery(
  db,
  sql,
  params = [],
  context = { inTransaction: db.inTransaction, deferForeignKeys: db.pragma('defer_foreign_keys', { simple: true }) === 1 },
  options = {},
) {
  const expectedVersion = options.expectedSqliteVersion ?? DEFAULT_EXPECTED_SQLITE_VERSION
  const snapshot = getDbSchemaSnapshot(db)
  const { version, schema, roots } = snapshot
  if (expectedVersion && version !== expectedVersion) {
    return {
      sql: normalizedSql(sql),
      bindShape: bindShape(params),
      plan: [],
      scans: [],
      unscopedSearches: [],
      correlatedExistsRisks: [],
      error: `SQLite ${version} needs checker compatibility validation (validated: ${expectedVersion})`,
    }
  }
  const result = { sql: normalizedSql(sql), bindShape: bindShape(params), plan: [], scans: [], unscopedSearches: [], correlatedExistsRisks: [] }
  try {
    result.plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
    const bytecode = db.prepare(`EXPLAIN ${sql}`).all(...params)
    for (const { name, pointers } of getVirtualTablePointers(db, snapshot)) {
      if (bytecode.some(row => row.opcode === 'VOpen' && pointers.has(row.p4))) throw new Error(`Persisted virtual table ${name} requires explicit index-bound analysis`)
    }
    if (haltsBeforeRowAccess(bytecode)) return { ...result, noAccessProof: 'constant guard halts before business row access' }
    const prefixes = unscopedSearches(db, sql, result.plan, schema, bytecode, params, roots, options, snapshot)
    result.unscopedSearches = prefixes.risks
    if (prefixes.bounded.length) result.boundedSearches = prefixes.bounded
    result.correlatedExistsRisks = correlatedExistsInScanRisks(db, bytecode, roots, result.plan, params, {
      maxStreamLimit: options.maxCorrelatedExistsStreamLimit,
    })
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
