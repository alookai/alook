import path from "node:path";
import type { RecentContextDiscoveryData, RecentContextDiscoveryRequest } from "../../contract.js";
import {
  discoverJsonlRecentContext,
  type JsonlRecentContextDependencies,
  readFirstLine,
} from "../../internal/recent-context.js";
import { asRecord, tryParseJsonRecord } from "../../internal/utils.js";
import { resolveCodexHomeRootFromEnv } from "./home.js";

function isChildSession(payload: Record<string, unknown>): boolean {
  if (payload.parentThreadId != null || payload.parent_thread_id != null) return true;
  const source = payload.source;
  if (typeof source === "string") return source.toLowerCase().startsWith("subagent");
  const sourceRecord = asRecord(source);
  return sourceRecord != null && ("subagent" in sourceRecord || "subAgent" in sourceRecord);
}

export async function discoverCodexRecentContext(
  request: RecentContextDiscoveryRequest,
  dependencies: JsonlRecentContextDependencies = {},
): Promise<RecentContextDiscoveryData> {
  const readHeader = dependencies.readHeader ?? readFirstLine;
  return discoverJsonlRecentContext(request, {
    root: path.resolve(dependencies.sessionsRoot ?? path.join(resolveCodexHomeRootFromEnv(), "sessions")),
    scanOptions: {
      readDirectory: dependencies.readDirectory,
      statPath: dependencies.statPath,
    },
    resolveProjectPath: async (filePath) => {
      const line = await readHeader(filePath);
      const header = line ? tryParseJsonRecord(line) : null;
      const payload = header ? asRecord(header.payload) : null;
      if (header?.type !== "session_meta" || !payload || isChildSession(payload)) return null;
      return payload.cwd;
    },
  });
}
