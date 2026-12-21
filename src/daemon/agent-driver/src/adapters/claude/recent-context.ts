import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { RecentContextDiscoveryData, RecentContextDiscoveryRequest } from "../../contract.js";
import {
  discoverJsonlRecentContext,
  isMissingPathError,
  type JsonlScanOptions,
} from "../../internal/recent-context.js";

interface ClaudeRecentContextDependencies {
  readonly projectsRoot?: string;
  readonly readProjectPath?: (filePath: string) => Promise<string | null>;
  readonly readDirectory?: JsonlScanOptions["readDirectory"];
  readonly statPath?: JsonlScanOptions["statPath"];
}

export async function readClaudeProjectPath(filePath: string): Promise<string | null> {
  const input = createReadStream(filePath);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      let record: unknown;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (!record || typeof record !== "object") continue;
      const cwd = (record as Record<string, unknown>).cwd;
      if (typeof cwd === "string" && path.isAbsolute(cwd)) return cwd;
    }
    return null;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  } finally {
    lines.close();
    input.destroy();
  }
}

export async function discoverClaudeRecentContext(
  request: RecentContextDiscoveryRequest,
  dependencies: ClaudeRecentContextDependencies = {},
): Promise<RecentContextDiscoveryData> {
  return discoverJsonlRecentContext(request, {
    root: path.resolve(dependencies.projectsRoot
      ?? path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "projects")),
    scanOptions: {
      includeRootFiles: false,
      maxDepth: 1,
      readDirectory: dependencies.readDirectory,
      statPath: dependencies.statPath,
    },
    resolveProjectPath: dependencies.readProjectPath ?? readClaudeProjectPath,
  });
}
