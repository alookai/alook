import { open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { RecentContextDiscoveryData, RecentContextDiscoveryRequest } from "../../contract.js";
import {
  discoverJsonlRecentContext,
  isMissingPathError,
  type JsonlScanOptions,
} from "../../internal/recent-context.js";

const CLAUDE_PROJECT_PATH_CHUNK_BYTES = 16 * 1024;
const CLAUDE_PROJECT_PATH_MAX_LINE_BYTES = 64 * 1024;
const CLAUDE_PROJECT_PATH_MAX_SCAN_BYTES = 512 * 1024;
const MAX_CWD_KEY_CHARS = 32;
const MAX_CWD_VALUE_CHARS = 16 * 1024;

interface ClaudeRecentContextDependencies {
  readonly projectsRoot?: string;
  readonly readProjectPath?: (filePath: string) => Promise<string | null>;
  readonly readDirectory?: JsonlScanOptions["readDirectory"];
  readonly statPath?: JsonlScanOptions["statPath"];
}

function parseJsonString(raw: string): string | null {
  try {
    const parsed = JSON.parse(`"${raw}"`) as unknown;
    return typeof parsed === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function extractClaudeCwdFromLine(line: string): string | null {
  if (!line.includes('"cwd"')) return null;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (!record || typeof record !== "object") return null;
  const cwd = (record as Record<string, unknown>).cwd;
  return typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : null;
}

type TopLevelPhase = "start" | "keyOrEnd" | "colon" | "value" | "primitive" | "afterValue" | "nested";
type StringRole = "key" | "cwdValue" | "skip";

class TopLevelCwdScanner {
  private readonly decoder = new StringDecoder("utf8");
  private depth = 0;
  private phase: TopLevelPhase = "start";
  private inString = false;
  private escaped = false;
  private stringRole: StringRole = "skip";
  private keyIsCwd = false;
  private keyBuf = "";
  private valBuf = "";
  private invalid = false;

  write(chunk: Buffer): string | null {
    if (this.invalid || chunk.length === 0) return null;
    return this.feed(this.decoder.write(chunk));
  }

  end(): string | null {
    if (this.invalid) return null;
    const tail = this.decoder.end();
    return tail ? this.feed(tail) : null;
  }

  private feed(text: string): string | null {
    const len = text.length;
    for (let i = 0; i < len && !this.invalid; i += 1) {
      if (this.inString) {
        if (this.stringRole === "skip" && !this.escaped) {
          let j = i;
          while (j < len) {
            const c = text.charCodeAt(j);
            if (c === 34 || c === 92) break;
            j += 1;
          }
          if (j >= len) break;
          i = j;
        }
        const ch = text[i]!;
        if (this.escaped) {
          this.appendStringChar(ch);
          this.escaped = false;
          continue;
        }
        if (ch === "\\") {
          this.appendStringChar(ch);
          this.escaped = true;
          continue;
        }
        if (ch === '"') {
          this.inString = false;
          if (this.stringRole === "key") {
            const key = this.keyBuf.length <= MAX_CWD_KEY_CHARS
              ? (this.keyBuf.includes("\\") ? parseJsonString(this.keyBuf) : this.keyBuf)
              : null;
            this.keyIsCwd = key === "cwd";
            this.phase = "colon";
          } else if (this.stringRole === "cwdValue") {
            if (this.valBuf.length <= MAX_CWD_VALUE_CHARS) {
              const cwd = parseJsonString(this.valBuf);
              if (cwd && path.isAbsolute(cwd)) return cwd;
            }
            this.phase = "afterValue";
          } else if (this.depth === 1) {
            this.phase = "afterValue";
          }
          continue;
        }
        this.appendStringChar(ch);
        continue;
      }

      const ch = text[i]!;
      if (this.phase === "nested") {
        if (ch === '"') {
          this.inString = true;
          this.stringRole = "skip";
        } else if (ch === "{" || ch === "[") {
          this.depth += 1;
        } else if (ch === "}" || ch === "]") {
          this.depth -= 1;
          if (this.depth === 1) this.phase = "afterValue";
        }
        continue;
      }

      if (this.phase === "primitive") {
        if (ch === ",") this.phase = "keyOrEnd";
        else if (ch === "}") this.invalid = true;
        continue;
      }

      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") continue;

      if (this.phase === "start") {
        if (ch === "{") {
          this.depth = 1;
          this.phase = "keyOrEnd";
        } else {
          this.invalid = true;
        }
      } else if (this.phase === "keyOrEnd") {
        if (ch === '"') {
          this.inString = true;
          this.stringRole = "key";
          this.keyBuf = "";
        } else {
          this.invalid = true;
        }
      } else if (this.phase === "colon") {
        if (ch === ":") this.phase = "value";
        else this.invalid = true;
      } else if (this.phase === "value") {
        if (ch === '"') {
          this.inString = true;
          this.stringRole = this.keyIsCwd ? "cwdValue" : "skip";
          this.valBuf = "";
        } else if (ch === "{" || ch === "[") {
          this.depth = 2;
          this.phase = "nested";
        } else {
          this.phase = "primitive";
        }
      } else if (ch === ",") {
        this.phase = "keyOrEnd";
      } else {
        this.invalid = true;
      }
    }
    return null;
  }

  private appendStringChar(ch: string): void {
    if (this.stringRole === "key") {
      if (this.keyBuf.length <= MAX_CWD_KEY_CHARS) this.keyBuf += ch;
    } else if (this.stringRole === "cwdValue" && this.valBuf.length <= MAX_CWD_VALUE_CHARS) {
      this.valBuf += ch;
    }
  }
}

export async function readClaudeProjectPath(filePath: string): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, "r");
    const buffer = Buffer.allocUnsafe(CLAUDE_PROJECT_PATH_CHUNK_BYTES);
    let totalRead = 0;
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let longLineScanner: TopLevelCwdScanner | null = null;

    while (totalRead < CLAUDE_PROJECT_PATH_MAX_SCAN_BYTES) {
      const toRead = Math.min(CLAUDE_PROJECT_PATH_CHUNK_BYTES, CLAUDE_PROJECT_PATH_MAX_SCAN_BYTES - totalRead);
      const { bytesRead } = await fh.read(buffer, 0, toRead, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;

      let start = 0;
      while (start < bytesRead) {
        const nl = buffer.indexOf(0x0a, start);
        if (nl === -1 || nl >= bytesRead) break;
        const lineEnd = nl > start && buffer[nl - 1] === 0x0d ? nl - 1 : nl;
        if (longLineScanner) {
          const cwd = longLineScanner.write(buffer.subarray(start, lineEnd)) ?? longLineScanner.end();
          if (cwd) return cwd;
        } else {
          let line: string;
          if (pendingChunks.length === 0) {
            line = buffer.toString("utf8", start, lineEnd);
          } else {
            if (lineEnd > start) pendingChunks.push(buffer.subarray(start, lineEnd));
            const combined = Buffer.concat(pendingChunks);
            const trimEnd = combined.length > 0 && combined[combined.length - 1] === 0x0d
              ? combined.length - 1
              : combined.length;
            line = combined.toString("utf8", 0, trimEnd);
          }
          const cwd = extractClaudeCwdFromLine(line);
          if (cwd) return cwd;
        }
        pendingChunks = [];
        pendingBytes = 0;
        longLineScanner = null;
        start = nl + 1;
      }

      if (start < bytesRead) {
        const remaining = bytesRead - start;
        if (longLineScanner) {
          const cwd = longLineScanner.write(buffer.subarray(start, bytesRead));
          if (cwd) return cwd;
        } else if (pendingBytes + remaining > CLAUDE_PROJECT_PATH_MAX_LINE_BYTES) {
          const scanner = new TopLevelCwdScanner();
          for (const prev of pendingChunks) {
            const cwd = scanner.write(prev);
            if (cwd) return cwd;
          }
          const cwd = scanner.write(buffer.subarray(start, bytesRead));
          if (cwd) return cwd;
          pendingChunks = [];
          pendingBytes = 0;
          longLineScanner = scanner;
        } else {
          pendingChunks.push(Buffer.from(buffer.subarray(start, bytesRead)));
          pendingBytes += remaining;
        }
      }
    }

    if (longLineScanner) {
      return longLineScanner.end();
    }
    if (pendingBytes > 0) {
      const combined = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks);
      const trimEnd = combined.length > 0 && combined[combined.length - 1] === 0x0d
        ? combined.length - 1
        : combined.length;
      return extractClaudeCwdFromLine(combined.toString("utf8", 0, trimEnd));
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
