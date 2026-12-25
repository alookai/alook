import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

// Keep static SQL literals (zero bind params / no inArray) for SQLite planner & D1 bind safety.
export function isNotSystemMessageSql(column: SQLWrapper): SQL<boolean> {
  return sql<boolean>`COALESCE(${column}, 'default') NOT IN ('system', 'thread_created')`;
}
