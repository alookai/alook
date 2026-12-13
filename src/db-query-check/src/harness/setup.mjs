import { resolve } from 'node:path'
import { afterAll } from 'vitest'
import { sourceHook } from './source-context.mjs'
import {
  batchSourceHook,
  createCapture,
  instrumentDatabase,
  nativeDatabasePrototypes,
  preloadSelectTypes,
  prepareBatchStatement,
} from './capture.mjs'
import { instrumentKyselyBetterAuthQueries } from './kysely-tracer.mjs'

const directory = process.env.DB_QUERY_CHECK_CAPTURE_DIR
const root = process.env.DB_QUERY_CHECK_ROOT
if (!directory || !root) throw new Error('DB query setup requires the checker command')
const sqliteResolveFrom = process.env.DB_QUERY_CHECK_SQLITE_RESOLVE_FROM?.trim() || null
const backendRoots = process.env.DB_QUERY_CHECK_BACKEND_ROOTS
  ? JSON.parse(process.env.DB_QUERY_CHECK_BACKEND_ROOTS)
  : []
await preloadSelectTypes(root, sqliteResolveFrom)
const previousHook = globalThis[sourceHook]
const previousBatchHook = globalThis[batchSourceHook]
const capture = createCapture(root, { backendRoots, sqliteResolveFrom })
globalThis[sourceHook] = capture.register
globalThis[batchSourceHook] = prepareBatchStatement
const previousStackLimit = Error.stackTraceLimit
Error.stackTraceLimit = 100
const restores = nativeDatabasePrototypes(root, sqliteResolveFrom).map(prototype =>
  instrumentDatabase(prototype, query => capture.collect(query), { backendRoots }),
)
const authManifest = process.env.DB_QUERY_CHECK_AUTH_MANIFEST?.trim()
if (process.env.DB_QUERY_CHECK_AUTH_TRACE === '1' && authManifest) {
  restores.push(await instrumentKyselyBetterAuthQueries(resolve(root, authManifest)))
}
afterAll(() => {
  for (const restore of restores.reverse()) restore()
  globalThis[sourceHook] = previousHook
  globalThis[batchSourceHook] = previousBatchHook
  Error.stackTraceLimit = previousStackLimit
  capture.write(directory)
})
