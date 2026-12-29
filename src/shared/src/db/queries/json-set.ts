import { eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Database } from "..";

export function jsonTextSet(db: Database, values: readonly string[]) {
  return db
    .select({ value: sql<string>`CAST(value AS TEXT)`.as("value") })
    .from(sql`json_each(${JSON.stringify(values)})`);
}

export function inJsonTextSetSql(col: SQLWrapper, values: readonly string[]): SQL {
  return values.length === 1
    ? eq(col, values[0]!)
    : sql`${col} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(values)}))`;
}
