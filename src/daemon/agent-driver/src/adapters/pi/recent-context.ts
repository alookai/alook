import { homedir } from "node:os";
import path from "node:path";
import type { RecentContextDiscoveryData, RecentContextDiscoveryRequest } from "../../contract.js";
import {
  discoverJsonlRecentContext,
  type JsonlRecentContextDependencies,
  readFirstLine,
} from "../../internal/recent-context.js";
import { tryParseJsonRecord } from "../../internal/utils.js";

function expandTildePath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return value;
}

export async function discoverPiRecentContext(
  request: RecentContextDiscoveryRequest,
  dependencies: JsonlRecentContextDependencies = {},
): Promise<RecentContextDiscoveryData> {
  const customSessionDirectory = process.env.PI_CODING_AGENT_SESSION_DIR;
  const readHeader = dependencies.readHeader ?? readFirstLine;
  return discoverJsonlRecentContext(request, {
    root: path.resolve(expandTildePath(dependencies.sessionsRoot
      ?? customSessionDirectory
      ?? path.join(process.env.PI_CODING_AGENT_DIR || path.join(homedir(), ".pi", "agent"), "sessions"))),
    scanOptions: {
      includeRootFiles: dependencies.sessionsRoot == null && customSessionDirectory != null,
      maxDepth: 1,
      readDirectory: dependencies.readDirectory,
      statPath: dependencies.statPath,
    },
    resolveProjectPath: async (filePath) => {
      const line = await readHeader(filePath);
      const header = line ? tryParseJsonRecord(line) : null;
      if (!header || header.type !== "session" || header.parentSession != null) return null;
      return header.cwd;
    },
  });
}
