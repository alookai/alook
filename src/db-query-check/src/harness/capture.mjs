import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolvePackageRequire } from '../config.mjs'
import { productionFile, sourceFrames } from './inventory.mjs'
import { querySource, queryOrigin, compiledQueryOrigin, registerQuerySource, nativeBindingSupported } from './source-context.mjs'
import { dependencyPrepare, dependencyQuery } from './kysely-tracer.mjs'

export const BATCH_SOURCE_HOOK_KEY = 'db-query-check.prepare-batch'
export const batchSourceHook = Symbol.for(BATCH_SOURCE_HOOK_KEY)
const batchOrigins = new WeakMap()
const selectTypesCache = new Map()

const selectTypesByPath = new Map()

async function resolveSelectTypes(root, sqliteResolveFrom) {
  const cacheKey = `${root}\0${sqliteResolveFrom ?? ''}`
  if (selectTypesCache.has(cacheKey)) return selectTypesCache.get(cacheKey)
  const req = resolvePackageRequire(root, sqliteResolveFrom)
  const sqliteCore = 'drizzle-orm/sqlite-core'
  const cjsPath = req.resolve(sqliteCore)
  let types = selectTypesByPath.get(cjsPath)
  if (!types) {
    const sqliteCoreEsm = pathToFileURL(cjsPath.replace(/\.cjs$/, '.js')).href
    types = [req(cjsPath).SQLiteSelectBase, (await import(sqliteCoreEsm)).SQLiteSelectBase]
    selectTypesByPath.set(cjsPath, types)
  }
  selectTypesCache.set(cacheKey, types)
  return types
}

const defaultSelectTypes = await resolveSelectTypes(
  process.env.DB_QUERY_CHECK_ROOT || process.cwd(),
  process.env.DB_QUERY_CHECK_SQLITE_RESOLVE_FROM?.trim() || null,
)

export async function preloadSelectTypes(root, sqliteResolveFrom) {
  return resolveSelectTypes(root, sqliteResolveFrom)
}

export function prepareBatchStatement(database, query, sql = query.sql) {
  const statement = querySource.exit(() => database.prepare(sql))
  batchOrigins.set(statement, compiledQueryOrigin(query) ?? null)
  return statement
}

function nativeStack(backendRoots) {
  const previous = Error.prepareStackTrace
  try {
    Error.prepareStackTrace = (_error, frames) => frames.flatMap(frame => {
      const file = frame.getFileName()?.replaceAll('\\', '/')
      return file && backendRoots.some(directory => file.includes(`/${directory}/`)) && productionFile(file) ? [` at (${file}:${frame.getLineNumber()}:${frame.getColumnNumber()})`] : []
    }).join('\n')
    return new Error().stack ?? ''
  } finally { Error.prepareStackTrace = previous }
}

function insertedParentsSatisfied(database, prepare, sql, params) {
  const identifier = '("(?:""|[^""])+"|[a-zA-Z_][a-zA-Z_0-9]*)'
  const match = new RegExp(`^\\s*insert\\s+into\\s+${identifier}\\s*\\(([^)]+)\\)\\s*values\\s*\\(([^()]*)\\)\\s*(?:returning[^;]*)?;?\\s*$`, 'i').exec(sql)
  if (!match || params.some(value => value && typeof value === 'object')) return undefined
  const unquote = value => value.trim().replace(/^"|"$/g, '').replaceAll('""', '"')
  const quote = value => `"${value.replaceAll('"', '""')}"`
  const columns = match[2].split(',').map(unquote)
  const values = match[3].match(/'(?:''|[^'])*'|[^,]+/g)?.map(value => value.trim()) ?? []
  if (values.length !== columns.length) return undefined
  let index = 0
  const data = new Map()
  for (let i = 0; i < columns.length; i++) {
    const token = values[i]
    let value
    if (token === '?') value = params[index++]
    else if (/^null$/i.test(token)) value = null
    else if (/^-?\d+$/.test(token)) value = Number(token)
    else if (/^'(?:''|[^'])*'$/.test(token)) value = token.slice(1, -1).replaceAll("''", "'")
    else return undefined
    data.set(columns[i], value)
  }
  if (index !== params.length) return undefined
  try {
    const definition = prepare.call(database, "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(unquote(match[1]))?.sql ?? ''
    if (/on\s+conflict\s+replace/i.test(definition)) return undefined
    const groups = new Map()
    for (const fk of prepare.call(database, `PRAGMA foreign_key_list(${quote(unquote(match[1]))})`).all()) {
      const group = groups.get(fk.id) ?? []
      group.push(fk)
      groups.set(fk.id, group)
    }
    for (const group of groups.values()) {
      group.sort((a, b) => a.seq - b.seq)
      if (group.some(fk => !data.has(fk.from))) return undefined
      const bound = group.map(fk => data.get(fk.from))
      if (bound.some(value => value === null)) continue
      let parentColumns = group.map(fk => fk.to)
      if (parentColumns.some(column => !column)) parentColumns = prepare.call(database, `PRAGMA table_info(${quote(group[0].table)})`).all().filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name)
      if (parentColumns.length !== bound.length) return undefined
      const lookup = `SELECT 1 FROM ${quote(group[0].table)} WHERE ${parentColumns.map(column => `${quote(column)}=?`).join(' AND ')} LIMIT 1`
      if (!prepare.call(database, lookup).get(...bound)) return false
    }
    return true
  } catch { return undefined }
}

export function instrumentDatabase(prototype, collect, options = {}) {
  const backendRoots = options.backendRoots ?? []
  const original = prototype.prepare
  const originalExec = prototype.exec
  if (originalExec) prototype.exec = function (sql, ...args) {
    collect({ sql, params: [], stack: nativeStack(backendRoots) })
    return originalExec.call(this, sql, ...args)
  }
  prototype.prepare = function instrumentedPrepare(sql, ...options) {
    const scope = querySource.getStore()
    const compiled = scope?.compiled
    if (compiled) delete scope.compiled
    const source = compiled?.sql === sql ? { ...scope, compiled } : scope
    const dependency = source ? undefined : dependencyPrepare(sql, instrumentedPrepare)
    const origin = source && source.kind !== 'test-fixture' ? '' : nativeStack(backendRoots)
    const database = this
    const context = params => {
      let deferForeignKeys
      try { deferForeignKeys = original.call(database, 'PRAGMA defer_foreign_keys').get().defer_foreign_keys === 1 } catch { deferForeignKeys = undefined }
      return { inTransaction: typeof database.inTransaction === 'boolean' ? database.inTransaction : database.isTransaction, deferForeignKeys, insertedParentsSatisfied: insertedParentsSatisfied(database, original, sql, params) }
    }
    let statement
    try { statement = original.call(this, sql, ...options) } catch (error) {
      collect({ sql, params: [], stack: origin, source })
      throw error
    }
    let bound
    let proxy
    proxy = new Proxy(statement, {
      get(target, key) {
        const value = Reflect.get(target, key, target)
        if (typeof value !== 'function') return value
        return (...args) => {
          if (key === 'bind') bound = args
          if (['all', 'get', 'run', 'iterate'].includes(key)) {
            const registered = queryOrigin(proxy)
            const params = bound ?? args
            const batch = batchOrigins.get(proxy)
            const batchSource = batch?.sql === sql && isDeepStrictEqual(batch.params, params) ? batch.origin : undefined
            const inherited = registered?.kind === 'test-fixture' && registered.proof === 'literal-sql' && registered.literalSql === sql ? registered : source ?? registered ?? querySource.getStore()
            const executingSource = batch === undefined ? inherited : batchSource
            const dependencySource = !executingSource && dependency && dependency.query === dependencyQuery.getStore() && isDeepStrictEqual(dependency.query.params, params)
              ? dependency.source : undefined
            collect({ sql, params, source: executingSource, dependencySource, context: () => context(params), stack: executingSource && executingSource.kind !== 'test-fixture' ? '' : `${origin}\n${nativeStack(backendRoots)}` })
          }
          const result = Reflect.apply(value, target, args)
          return result === target ? proxy : result
        }
      },
    })
    return proxy
  }
  return () => { prototype.prepare = original; if (originalExec) prototype.exec = originalExec }
}

export function createCapture(root, options = {}) {
  const backendRoots = options.backendRoots ?? []
  const sqliteResolveFrom = options.sqliteResolveFrom ?? null
  const selectTypes = selectTypesCache.get(`${root}\0${sqliteResolveFrom ?? ''}`) ?? defaultSelectTypes
  const records = new Map()
  function collect(query) {
    const frames = sourceFrames(root, query.stack, backendRoots)
    if (query.source?.kind === 'test-fixture' && !frames.length) return
    if (query.source) frames.unshift({ file: query.source.file, line: query.source.line, column: 1 })
    if (!frames.length || (!query.compilationError && !/^\s*(?:select|insert|update|delete|replace|with)\b/i.test(query.sql))) return
    const params = !query.compilationOnly && query.params.length === 1 && Array.isArray(query.params[0]) ? query.params[0] : query.params
    const serializable = params.map(value => typeof value === 'bigint' ? { bigint: String(value) } : value instanceof Uint8Array ? { blob: Buffer.from(value).toString('base64') } : value)
    const fixtureSqlVerified = query.source?.kind === 'test-fixture' && (query.source.literalSql === query.sql || query.source.preparedSql === query.sql)
    const siteKeys = query.source?.compiled?.siteKeys
    const insertBuilderSiteKey = query.source?.insertBuilderSiteKey
    const composedSiteKeys = query.source?.kind !== 'test-fixture' && query.source?.compiled?.sql === query.sql
      ? (insertBuilderSiteKey ? [...siteKeys, insertBuilderSiteKey] : siteKeys)
      : undefined
    const record = { sql: query.sql, params: serializable, frames, siteKey: query.source?.kind !== 'test-fixture' || fixtureSqlVerified ? query.source?.key : undefined, fixtureSqlVerified, composedSiteKeys, context: typeof query.context === 'function' ? query.context() : query.context, compilationOnly: query.compilationOnly, compilationError: query.compilationError, dependencySource: query.dependencySource }
    const key = JSON.stringify(record)
    records.set(key, record)
  }
  return {
    collect,
    register(value, source) {
      if (!source.compilationOnly) return registerQuerySource(value, source)
      const evidence = { source, stack: '', compilationOnly: source.compilationOnly }
      let compiled = value
      if (source.compilationOnly === 'standalone-exists') {
        const type = selectTypes.find(candidate => value instanceof candidate)
        if (!type || value.toSQL !== type.prototype.toSQL || value.getSQL !== type.prototype.getSQL) {
          collect({ ...evidence, sql: '', params: [], compilationError: 'Expected an unmodified Drizzle SQLite select builder' })
          return value
        }
        registerQuerySource(value, source)
        try { compiled = type.prototype.toSQL.call(value) } catch {
          collect({ ...evidence, sql: '', params: [], compilationError: 'Standalone EXISTS builder compilation failed' })
          return value
        }
      }
      if (typeof compiled?.sql !== 'string' || !Array.isArray(compiled.params)) {
        collect({ ...evidence, sql: '', params: [], compilationError: 'Invalid compiler output for source plan' })
        return value
      }
      const unsupported = compiled.params.findIndex(param => !nativeBindingSupported(param))
      if (unsupported >= 0) {
        collect({ ...evidence, sql: compiled.sql, params: [], compilationError: `Unsupported binding at position ${unsupported + 1} (${typeof compiled.params[unsupported]})` })
      } else collect({ ...evidence, sql: compiled.sql, params: compiled.params })
      return value
    },
    write(directory) {
      writeFileSync(join(directory, `${process.pid}-${randomUUID()}.json`), JSON.stringify({ records: [...records.values()] }), { mode: 0o600 })
    },
  }
}

export function nativeDatabasePrototypes(root, sqliteResolveFrom = null) {
  const req = resolvePackageRequire(root, sqliteResolveFrom)
  return [req('better-sqlite3').prototype, req('node:sqlite').DatabaseSync.prototype]
}
