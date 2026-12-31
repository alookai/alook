import { open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { RecentContextDiscoveryData, RecentContextDiscoveryRequest } from "../../contract.js";
import {
  discoverJsonlRecentContext,
  isMissingPathError,
  type JsonlScanOptions,
} from "../../internal/recent-context.js";

const CLAUDE_PROJECT_PATH_CHUNK_BYTES = 16 * 1024;
const CLAUDE_PROJECT_PATH_MAX_SCAN_BYTES = 512 * 1024;
// In JSON, ASCII "cwd" (0x63, 0x77, 0x64 — no hex A-F digits) can only appear
// literally as "cwd" or using lowercase \u0063 / \u0077 / \u0064 escapes.
const CWD_KEY_NEEDLES = [
  Buffer.from('"cwd"'),
  Buffer.from("\\u0063"),
  Buffer.from("\\u0077"),
  Buffer.from("\\u0064"),
];

interface ClaudeRecentContextDependencies {
  readonly projectsRoot?: string;
  readonly readProjectPath?: (filePath: string) => Promise<string | null>;
  readonly readDirectory?: JsonlScanOptions["readDirectory"];
  readonly statPath?: JsonlScanOptions["statPath"];
}

function bufferMayContainCwdKey(buf: Buffer, start: number, end: number): boolean {
  for (const needle of CWD_KEY_NEEDLES) {
    const idx = buf.indexOf(needle, start);
    if (idx !== -1 && idx + needle.length <= end) return true;
  }
  return false;
}

function extractClaudeCwdFromBuffer(buf: Buffer, start: number, end: number): string | null {
  const trimEnd = end > start && buf[end - 1] === 0x0d ? end - 1 : end;
  if (trimEnd <= start || !bufferMayContainCwdKey(buf, start, trimEnd)) return null;
  let record: unknown;
  try {
    record = JSON.parse(buf.toString("utf8", start, trimEnd));
  } catch {
    return null;
  }
  if (!record || typeof record !== "object") return null;
  const cwd = (record as Record<string, unknown>).cwd;
  return typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : null;
}

export async function readClaudeProjectPath(filePath: string): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const buffer = Buffer.allocUnsafe(CLAUDE_PROJECT_PATH_CHUNK_BYTES);
    let totalRead = 0;
    let pendingChunks: Buffer[] = [];

    while (totalRead < CLAUDE_PROJECT_PATH_MAX_SCAN_BYTES) {
      const toRead = Math.min(CLAUDE_PROJECT_PATH_CHUNK_BYTES, CLAUDE_PROJECT_PATH_MAX_SCAN_BYTES - totalRead);
      const { bytesRead } = await fh.read(buffer, 0, toRead, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;

      let start = 0;
      while (start < bytesRead) {
        const nl = buffer.indexOf(0x0a, start);
        if (nl === -1 || nl >= bytesRead) break;
        let cwd: string | null;
        if (pendingChunks.length === 0) {
          cwd = extractClaudeCwdFromBuffer(buffer, start, nl);
        } else {
          if (nl > start) pendingChunks.push(buffer.subarray(start, nl));
          const combined = Buffer.concat(pendingChunks);
          cwd = extractClaudeCwdFromBuffer(combined, 0, combined.length);
          pendingChunks = [];
        }
        if (cwd) return cwd;
        start = nl + 1;
      }

      if (start < bytesRead) {
        pendingChunks.push(Buffer.from(buffer.subarray(start, bytesRead)));
      }
    }

    if (pendingChunks.length > 0) {
      const combined = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks);
      return extractClaudeCwdFromBuffer(combined, 0, combined.length);
    }
    return null;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  } finally {
    if (fh) await fh.close();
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
