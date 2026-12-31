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

export interface HandleLookupInput {
  readonly name: string;
  readonly discriminator: string;
}

export function dedupAsciiHandles(handles: readonly HandleLookupInput[]): {
  uniqueHandles: HandleLookupInput[];
  indexToUniqueIdx: number[];
} {
  const uniqueHandles: HandleLookupInput[] = [];
  const keyToUniqueIdx = new Map<string, number>();
  const indexToUniqueIdx: number[] = new Array(handles.length);
  for (let i = 0; i < handles.length; i += 1) {
    const h = handles[i]!;
    const key = `${h.name.replace(/[A-Z]/g, (ch) => ch.toLowerCase())}\0${h.discriminator}`;
    let idx = keyToUniqueIdx.get(key);
    if (idx === undefined) {
      idx = uniqueHandles.length;
      keyToUniqueIdx.set(key, idx);
      uniqueHandles.push(h);
    }
    indexToUniqueIdx[i] = idx;
  }
  return { uniqueHandles, indexToUniqueIdx };
}

export function jsonHandleTargets(handles: readonly HandleLookupInput[]) {
  const encoded = JSON.stringify(handles.map((h) => [h.name, h.discriminator]));
  return {
    from: sql`json_each(${encoded}) AS handle_target`,
    handleKey: sql<number>`CAST(handle_target.key AS INTEGER)`.as("handle_key"),
    handleName: sql<string>`CAST(json_extract(handle_target.value, '$[0]') AS TEXT)`,
    handleDiscriminator: sql<string>`CAST(json_extract(handle_target.value, '$[1]') AS TEXT)`,
  };
}
