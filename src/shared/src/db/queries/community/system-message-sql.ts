import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { NON_CHAT_SYSTEM_MESSAGE_TYPES } from "../../../community/message-types";

// Static SQL literals derived from NON_CHAT_SYSTEM_MESSAGE_TYPES (zero bind params / no inArray).
const NON_CHAT_SYSTEM_TYPES_SQL = sql.raw(
  NON_CHAT_SYSTEM_MESSAGE_TYPES.map((type) => `'${type}'`).join(", "),
);

export function isNotSystemMessageSql(column: SQLWrapper): SQL<boolean> {
  return sql<boolean>`COALESCE(${column}, 'default') NOT IN (${NON_CHAT_SYSTEM_TYPES_SQL})`;
}
