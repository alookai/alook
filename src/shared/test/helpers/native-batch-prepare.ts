type CompiledBatchQuery = { sql: string }
type NativeBatchStatement = {
  readonly reader: boolean
  run(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}
type NativeDatabase<Statement> = { prepare(sql: string): Statement }
type PrepareBatchHook = <Statement>(database: NativeDatabase<Statement>, query: object, sql?: string) => Statement

const prepareBatchHook = Symbol.for("db-query-check.prepare-batch")

export function prepareNativeBatchStatement(
  database: { prepare(sql: string): unknown },
  query: CompiledBatchQuery,
): NativeBatchStatement {
  const prepare = (globalThis as { [key: symbol]: PrepareBatchHook | undefined })[prepareBatchHook]
  return (prepare ? prepare(database, query) : database.prepare(query.sql)) as NativeBatchStatement
}

export function prepareNativeD1BatchStatement<Statement>(database: NativeDatabase<Statement>, prepared: object, sql: string): Statement {
  const prepare = (globalThis as { [key: symbol]: PrepareBatchHook | undefined })[prepareBatchHook]
  return prepare ? prepare(database, prepared, sql) : database.prepare(sql)
}
