import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ComputerOperationSchema, ComputerSchemaDocument } from "@alook/computer-driver";
import { sanitizeChildEnv } from "@alook/shared";
import { ensurePrivateDir } from "../cli/private-json-file.js";
import { PII_ATTACHMENT_SCAN_TIMEOUT_MS, scanTextForPii } from "../pii/attachment-filter.js";
import { checkTextsForPii, type PiiProxy } from "../pii/proxy.js";
import { REMOTE_TRANSFER_MAX_BYTES } from "../server/contract.js";
import { atomicWriteBinaryFile, readBinaryFileForTransfer, sha256Hex } from "./remote-transfer.js";

export const HOST_COMPUTER_OPS = [
  "hostInfo",
  "shell",
  "readFile",
  "writeFile",
  "listDir",
  "stat",
] as const;

export type HostComputerOp = (typeof HOST_COMPUTER_OPS)[number];

export interface HostComputerOperationSchema {
  op: HostComputerOp;
  kind: "read" | "mutation";
  summary: string;
  returns: string;
  params: Readonly<Record<string, string>>;
  example?: Readonly<Record<string, unknown>>;
  binaryExample?: Readonly<Record<string, unknown>>;
}

const HOST_OP_SET = new Set<string>(HOST_COMPUTER_OPS);
const HOST_MUTATION_OPS = new Set<string>(["shell", "writeFile"]);

const SHELL_DEFAULT_TIMEOUT_MS = 15_000;
const SHELL_MAX_TIMEOUT_MS = 25_000;
const SHELL_DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const SHELL_MAX_OUTPUT_BYTES = 128 * 1024;
const SHELL_MAX_COMMAND_BYTES = 64 * 1024;
const SHELL_KILL_GRACE_MS = 1_500;
const SHELL_POST_KILL_SETTLE_MS = 300;
const READ_DEFAULT_MAX_BYTES = 64 * 1024;
const FILE_MAX_BYTES = 256 * 1024;
const LIST_DIR_DEFAULT_ENTRIES = 200;
const LIST_DIR_MAX_ENTRIES = 500;
const INLINE_SCREENSHOT_MAX_BYTES = 320 * 1024;
const INLINE_SCREENSHOT_TOTAL_BUDGET = 350 * 1024;
const REMOTE_SCREENSHOT_MAX_AGE_MS = 60 * 60_000;
const REMOTE_SCREENSHOT_MAX_FILES = 64;
const PII_LARGE_TEXT_THRESHOLD_CHARS = 16_384;

export const HOST_COMPUTER_OP_SCHEMAS: readonly HostComputerOperationSchema[] = [
  {
    op: "hostInfo",
    kind: "read",
    summary: "Return target machine OS, architecture, hostname, homeDir, cwd, tmpdir, and Node version.",
    returns: "{ platform, arch, hostname, homeDir, cwd, tmpdir, nodeVersion }",
    params: {},
  },
  {
    op: "shell",
    kind: "mutation",
    summary: "Run a bounded shell command on the target machine and return stdout, stderr, and exit status.",
    returns: "{ exitCode, signal, timedOut, stdout, stderr, stdoutTruncated, stderrTruncated, cwd }",
    params: {
      command: "string (required, max 64 KiB)",
      cwd: "string? (supports leading ~; defaults to target home directory)",
      timeoutMs: "int 100..25000? (default 15000)",
      maxOutputBytes: "int 1..131072? (default 65536 per stream)",
    },
    example: { command: "uname -a && ls -la", cwd: "~", timeoutMs: 10000 },
  },
  {
    op: "readFile",
    kind: "read",
    summary: "Read a UTF-8 text slice from a file, or transfer raw binary/large bytes (up to 25 MiB, E2EE) directly to local disk via `saveTo`.",
    returns: "{ path, content, bytesRead, offsetBytes, totalBytes, truncated } (or { path, savedTo, bytes, sha256 } when `saveTo` is set)",
    params: {
      path: "string (required, supports leading ~)",
      offsetBytes: "int >= 0? (default 0; text mode only)",
      maxBytes: "int 1..262144? (default 65536; text mode only)",
      saveTo: "string? (local destination file or directory path; transfers raw binary bytes up to 25 MiB over E2EE without returning base64 in stdout)",
      mkdirp: "boolean? (default false — create local parent directories when `saveTo` is set)",
    },
    example: { path: "~/project/README.md", maxBytes: 16384 },
    binaryExample: { path: "~/shot.png", saveTo: "./shot.png" },
  },
  {
    op: "writeFile",
    kind: "mutation",
    summary: "Atomically write UTF-8 text (`content`, max 256 KiB) or transfer a local binary/large file (`fromPath`, max 25 MiB, E2EE) to the target machine (refuses symlinks).",
    returns: "{ path, bytesWritten } (or { path, fromPath, bytesWritten, sha256 } when `fromPath` is set)",
    params: {
      path: "string (required, supports leading ~; may be an existing directory when `fromPath` is set)",
      content: "string? (required unless `fromPath` is set; max 256 KiB UTF-8, mutually exclusive with `fromPath`)",
      fromPath: "string? (local source file path; transfers raw binary bytes up to 25 MiB over E2EE, mutually exclusive with `content`)",
      mkdirp: "boolean? (default false — create parent directories if missing)",
    },
    example: { path: "~/notes/status.txt", content: "ready\n", mkdirp: true },
    binaryExample: { path: "~/app.zip", fromPath: "./app.zip", mkdirp: true },
  },
  {
    op: "listDir",
    kind: "read",
    summary: "List entries in a directory on the target machine.",
    returns: "{ path, entries: Array<{ name, kind }>, truncated }",
    params: {
      path: "string? (supports leading ~; defaults to target home directory)",
      maxEntries: "int 1..500? (default 200)",
    },
    example: { path: "~", maxEntries: 100 },
  },
  {
    op: "stat",
    kind: "read",
    summary: "Return file/directory metadata (lstat) on the target machine.",
    returns: "{ path, exists, kind?, size?, mtimeMs? }",
    params: {
      path: "string (required, supports leading ~)",
    },
    example: { path: "~/project" },
  },
];

const HOST_SCHEMA_BY_OP = new Map<string, HostComputerOperationSchema>(
  HOST_COMPUTER_OP_SCHEMAS.map((s) => [s.op, s]),
);

export function isHostComputerOp(op: string): op is HostComputerOp {
  return HOST_OP_SET.has(op);
}

export function isHostComputerMutationOp(op: string): boolean {
  return HOST_MUTATION_OPS.has(op);
}

export interface CompactComputerOperationSummary {
  op: string;
  kind: "read" | "mutation";
  summary: string;
}

export async function describeAllComputerSchemas(
  op?: string,
  options?: { full?: boolean },
): Promise<
  | (Omit<ComputerSchemaDocument, "operations"> & {
      operations: readonly (ComputerOperationSchema | HostComputerOperationSchema | CompactComputerOperationSummary)[];
    })
  | ComputerOperationSchema
  | HostComputerOperationSchema
> {
  const { describeComputerSchema } = await import("@alook/computer-driver");
  if (op !== undefined) {
    const hostSchema = HOST_SCHEMA_BY_OP.get(op.trim());
    if (hostSchema) return hostSchema;
    return describeComputerSchema(op);
  }
  const base = describeComputerSchema();
  const allOps = [...base.operations, ...HOST_COMPUTER_OP_SCHEMAS];
  return {
    ...base,
    notes: [
      ...base.notes,
      "Pass `--machine <cm_id>` to `computer exec` (list IDs via `platform machine --list`) to execute host or GUI ops on another online machine over E2EE (zero cloud storage).",
      "Run `alook computer schema <op>` to inspect full params, returns, and examples for one operation (or pass `--full` for all).",
    ],
    operations: options?.full
      ? allOps
      : allOps.map(({ op: name, kind, summary }) => ({ op: name, kind, summary })),
  };
}

function hostOpError(code: "invalid_argument" | "permission_denied" | "action_timeout", message: string): Error {
  return Object.assign(new Error(message), { code });
}

function mapFsError(op: string, target: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException).code;
  return hostOpError(
    code === "EACCES" || code === "EPERM" ? "permission_denied" : "invalid_argument",
    `${op}: cannot access ${target} (${code ?? "error"}).`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireParamsObject(op: string, params: unknown): Record<string, unknown> {
  if (params === undefined) return {};
  if (!isPlainObject(params)) throw hostOpError("invalid_argument", `${op}: params must be a JSON object.`);
  return params;
}

function expandPath(raw: unknown, field: string, fallback?: string): string {
  if (raw === undefined && fallback !== undefined) return path.resolve(fallback);
  if (typeof raw !== "string") throw hostOpError("invalid_argument", `${field} must be a non-empty string.`);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw hostOpError("invalid_argument", `${field} must be a valid non-empty path.`);
  }
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function parseBoundedInt(
  raw: unknown,
  field: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw hostOpError("invalid_argument", `${field} must be an integer between ${min} and ${max}.`);
  }
  return raw;
}

function entryKindFromStat(st: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }): string {
  if (st.isSymbolicLink()) return "symlink";
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return "other";
}

function killShellTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1) {
    try {
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
          env: sanitizeChildEnv(process.env),
        });
        killer.once("error", () => {
          try { child.kill(signal); } catch {}
        });
        killer.unref?.();
        return;
      }
      process.kill(-pid, signal);
      return;
    } catch {}
  }
  try { child.kill(signal); } catch {}
}

async function execShell(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const command = params.command;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
    throw hostOpError("invalid_argument", "shell: command must be a non-empty string.");
  }
  if (Buffer.byteLength(command, "utf8") > SHELL_MAX_COMMAND_BYTES) {
    throw hostOpError("invalid_argument", `shell: command exceeds ${SHELL_MAX_COMMAND_BYTES} byte limit.`);
  }
  const cwd = expandPath(params.cwd, "cwd", os.homedir());
  let cwdStat: fs.Stats;
  try {
    cwdStat = await fs.promises.stat(cwd);
  } catch {
    throw hostOpError("invalid_argument", `shell: cwd does not exist: ${cwd}`);
  }
  if (!cwdStat.isDirectory()) throw hostOpError("invalid_argument", `shell: cwd is not a directory: ${cwd}`);

  const timeoutMs = parseBoundedInt(params.timeoutMs, "timeoutMs", 100, SHELL_MAX_TIMEOUT_MS, SHELL_DEFAULT_TIMEOUT_MS);
  const maxOutputBytes = parseBoundedInt(
    params.maxOutputBytes,
    "maxOutputBytes",
    1,
    SHELL_MAX_OUTPUT_BYTES,
    SHELL_DEFAULT_MAX_OUTPUT_BYTES,
  );

  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      cwd,
      env: sanitizeChildEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
    let postKillSettleTimer: ReturnType<typeof setTimeout> | undefined;

    const appendChunk = (chunk: Buffer, target: Buffer[], current: number): { next: number; truncated: boolean } => {
      if (current >= maxOutputBytes) return { next: current, truncated: true };
      const remaining = maxOutputBytes - current;
      if (chunk.byteLength > remaining) {
        target.push(chunk.subarray(0, remaining));
        return { next: maxOutputBytes, truncated: true };
      }
      target.push(chunk);
      return { next: current + chunk.byteLength, truncated: false };
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      const res = appendChunk(chunk, outChunks, outBytes);
      outBytes = res.next;
      if (res.truncated) stdoutTruncated = true;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const res = appendChunk(chunk, errChunks, errBytes);
      errBytes = res.next;
      if (res.truncated) stderrTruncated = true;
    });

    const finish = (err: Error | null, exitCode?: number | null, signal?: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      if (postKillSettleTimer) clearTimeout(postKillSettleTimer);
      if (err) {
        reject(hostOpError("invalid_argument", `shell: failed to execute command (${err.message}).`));
        return;
      }
      resolve({
        exitCode: exitCode ?? null,
        signal: signal ?? null,
        timedOut,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        stdoutTruncated,
        stderrTruncated,
        cwd,
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killShellTree(child, "SIGTERM");
      killEscalationTimer = setTimeout(() => {
        if (settled) return;
        killShellTree(child, "SIGKILL");
        postKillSettleTimer = setTimeout(() => {
          if (settled) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null, child.exitCode, child.signalCode ?? "SIGKILL");
        }, SHELL_POST_KILL_SETTLE_MS);
        postKillSettleTimer.unref?.();
      }, SHELL_KILL_GRACE_MS);
      killEscalationTimer.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.once("error", (err) => finish(err));
    child.once("close", (code, sig) => finish(null, code, sig));
  });
}

async function execReadFile(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (params.saveTo !== undefined) {
    if (params.offsetBytes !== undefined || params.maxBytes !== undefined) {
      throw hostOpError("invalid_argument", "readFile: offsetBytes and maxBytes cannot be combined with saveTo.");
    }
    if (params.mkdirp !== undefined && typeof params.mkdirp !== "boolean") {
      throw hostOpError("invalid_argument", "readFile: mkdirp must be a boolean.");
    }
    const src = await readBinaryFileForTransfer(params.path, "path", "readFile", REMOTE_TRANSFER_MAX_BYTES);
    const written = await atomicWriteBinaryFile(params.saveTo, src.bytes, "saveTo", "readFile", {
      sourceFilename: path.basename(src.path),
      mkdirp: params.mkdirp === true,
    });
    return {
      path: src.path,
      savedTo: written.path,
      bytes: written.bytesWritten,
      sha256: src.sha256,
    };
  }
  if (params.mkdirp !== undefined) {
    throw hostOpError("invalid_argument", "readFile: mkdirp is only valid with saveTo.");
  }
  const resolved = expandPath(params.path, "path");
  const offsetBytes = parseBoundedInt(params.offsetBytes, "offsetBytes", 0, Number.MAX_SAFE_INTEGER, 0);
  const maxBytes = parseBoundedInt(params.maxBytes, "maxBytes", 1, FILE_MAX_BYTES, READ_DEFAULT_MAX_BYTES);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(resolved);
  } catch (err) {
    throw mapFsError("readFile", resolved, err);
  }
  if (!st.isFile()) throw hostOpError("invalid_argument", `readFile: path is not a regular file: ${resolved}`);
  const toRead = offsetBytes >= st.size ? 0 : Math.min(maxBytes, st.size - offsetBytes);
  let content = "";
  let bytesRead = 0;
  if (toRead > 0) {
    try {
      const handle = await fs.promises.open(resolved, "r");
      try {
        const buf = Buffer.allocUnsafe(toRead);
        const res = await handle.read(buf, 0, toRead, offsetBytes);
        bytesRead = res.bytesRead;
        content = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        await handle.close();
      }
    } catch (err) {
      throw mapFsError("readFile", resolved, err);
    }
  }
  return {
    path: resolved,
    content,
    bytesRead,
    offsetBytes,
    totalBytes: st.size,
    truncated: offsetBytes + bytesRead < st.size,
  };
}

async function execWriteFile(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (params.mkdirp !== undefined && typeof params.mkdirp !== "boolean") {
    throw hostOpError("invalid_argument", "writeFile: mkdirp must be a boolean.");
  }
  if (params.fromPath !== undefined) {
    if (params.content !== undefined) {
      throw hostOpError("invalid_argument", "writeFile: content and fromPath are mutually exclusive.");
    }
    const src = await readBinaryFileForTransfer(params.fromPath, "fromPath", "writeFile", REMOTE_TRANSFER_MAX_BYTES);
    const written = await atomicWriteBinaryFile(params.path, src.bytes, "path", "writeFile", {
      sourceFilename: path.basename(src.path),
      mkdirp: params.mkdirp === true,
    });
    return { path: written.path, fromPath: src.path, bytesWritten: written.bytesWritten, sha256: src.sha256 };
  }
  if (typeof params.content !== "string") {
    throw hostOpError("invalid_argument", "writeFile: content must be a string.");
  }
  const bytes = Buffer.from(params.content, "utf8");
  if (bytes.byteLength > FILE_MAX_BYTES) {
    throw hostOpError("invalid_argument", `writeFile: content exceeds ${FILE_MAX_BYTES} byte limit.`);
  }
  return atomicWriteBinaryFile(params.path, bytes, "path", "writeFile", { mkdirp: params.mkdirp === true });
}

async function execListDir(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const resolved = expandPath(params.path, "path", os.homedir());
  const maxEntries = parseBoundedInt(params.maxEntries, "maxEntries", 1, LIST_DIR_MAX_ENTRIES, LIST_DIR_DEFAULT_ENTRIES);
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(resolved, { withFileTypes: true });
  } catch (err) {
    throw mapFsError("listDir", resolved, err);
  }
  dirents.sort((a, b) => a.name.localeCompare(b.name));
  const truncated = dirents.length > maxEntries;
  const entries = dirents.slice(0, maxEntries).map((d) => ({ name: d.name, kind: entryKindFromStat(d) }));
  return { path: resolved, entries, truncated };
}

async function execStat(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const resolved = expandPath(params.path, "path");
  try {
    const st = await fs.promises.lstat(resolved);
    return {
      path: resolved,
      exists: true,
      kind: entryKindFromStat(st),
      size: st.size,
      mtimeMs: Math.trunc(st.mtimeMs),
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { path: resolved, exists: false };
    throw mapFsError("stat", resolved, err);
  }
}

function hostSchemaUsageHint(op: HostComputerOp): string {
  const schema = HOST_SCHEMA_BY_OP.get(op);
  const prefix = schema?.example ? `Pass --json '${JSON.stringify(schema.example)}' or run ` : "Run ";
  return `${prefix}\`alook computer schema ${op}\` to inspect required params.`;
}

export async function executeHostComputerOp(op: HostComputerOp, rawParams?: unknown): Promise<unknown> {
  try {
    const params = requireParamsObject(op, rawParams);
    switch (op) {
      case "hostInfo":
        return {
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname(),
          homeDir: os.homedir(),
          cwd: process.cwd(),
          tmpdir: os.tmpdir(),
          nodeVersion: process.version,
        };
      case "shell":
        return await execShell(params);
      case "readFile":
        return await execReadFile(params);
      case "writeFile":
        return await execWriteFile(params);
      case "listDir":
        return await execListDir(params);
      case "stat":
        return await execStat(params);
    }
  } catch (err) {
    const typed = err as { code?: unknown; hint?: unknown };
    if (typed && typed.code === "invalid_argument" && !typed.hint) {
      typed.hint = hostSchemaUsageHint(op);
    }
    throw err;
  }
}

export function collectComputerPiiTexts(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 24 || value === null || value === undefined) return out;
  if (typeof value === "string") {
    if (value.length > 0) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectComputerPiiTexts(item, out, depth + 1);
    return out;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "dataBase64") continue;
      collectComputerPiiTexts(entry, out, depth + 1);
    }
  }
  return out;
}

export async function checkComputerPii(
  piiProxy: PiiProxy,
  subjectId: string,
  texts: readonly string[],
): Promise<void> {
  if (texts.length === 0) return;
  const small: string[] = [];
  const large: string[] = [];
  for (const text of texts) {
    if (text.length > PII_LARGE_TEXT_THRESHOLD_CHARS) large.push(text);
    else small.push(text);
  }
  if (small.length > 0) await checkTextsForPii(piiProxy, subjectId, small);
  for (const text of large) {
    await scanTextForPii(piiProxy, subjectId, text, Date.now() + PII_ATTACHMENT_SCAN_TIMEOUT_MS);
  }
}

function visitScreenshotObjects(value: unknown, visit: (shot: Record<string, unknown>) => void, depth = 0): void {
  if (depth > 16 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) visitScreenshotObjects(item, visit, depth + 1);
    return;
  }
  const obj = value as Record<string, unknown>;
  if (isPlainObject(obj.screenshot)) visit(obj.screenshot);
  for (const [key, entry] of Object.entries(obj)) {
    if (key !== "screenshot") visitScreenshotObjects(entry, visit, depth + 1);
  }
}

export type RemoteScreenshotOverflowUploader = (
  bytes: Buffer,
) => Promise<{ transferId: string; bytes: number; sha256: string }>;

export type RemoteScreenshotOverflowDownloader = (
  meta: { transferId: string; bytes: number; sha256: string },
) => Promise<Buffer>;

export async function inlineRemoteScreenshots(
  value: unknown,
  allowInline = true,
  overflow?: { maxBytes: number; upload: RemoteScreenshotOverflowUploader },
): Promise<void> {
  const shots: Record<string, unknown>[] = [];
  visitScreenshotObjects(value, (shot) => shots.push(shot));
  let usedBytes = 0;
  let overflowUsed = false;
  for (const shot of shots) {
    if (typeof shot.path !== "string" || !shot.path) continue;
    const targetPath = shot.path;
    delete shot.path;
    if (!allowInline) continue;
    try {
      const st = await fs.promises.lstat(targetPath);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const maxReadable = overflow && !overflowUsed ? Math.max(INLINE_SCREENSHOT_MAX_BYTES, overflow.maxBytes) : INLINE_SCREENSHOT_MAX_BYTES;
      if (st.size > maxReadable || (st.size > INLINE_SCREENSHOT_MAX_BYTES && (!overflow || overflowUsed))) {
        shot.hint = 'Screenshot exceeded 320 KiB inline tunnel limit; retry with format: "jpeg" or a smaller maxEdge.';
        continue;
      }
      const bytes = await fs.promises.readFile(targetPath);
      if (bytes.byteLength <= INLINE_SCREENSHOT_MAX_BYTES && usedBytes + bytes.byteLength <= INLINE_SCREENSHOT_TOTAL_BUDGET) {
        usedBytes += bytes.byteLength;
        shot.dataBase64 = bytes.toString("base64");
      } else if (overflow && !overflowUsed && bytes.byteLength > 0 && bytes.byteLength <= overflow.maxBytes) {
        overflowUsed = true;
        shot.transferBlob = await overflow.upload(bytes);
      } else {
        shot.hint = 'Screenshot exceeded 320 KiB inline tunnel limit; retry with format: "jpeg" or a smaller maxEdge.';
      }
    } catch {
      // Unreadable screenshot file — path already stripped.
    }
  }
}

function pruneStaleRemoteScreenshots(dir: string, nowMs = Date.now()): void {
  try {
    const files: Array<{ name: string; mtimeMs: number }> = [];
    for (const name of fs.readdirSync(dir)) {
      if (!/^remote-[A-Za-z0-9-]+\.(?:png|jpg)$/.test(name)) continue;
      try {
        const st = fs.lstatSync(path.join(dir, name));
        if (!st.isFile() || st.isSymbolicLink()) continue;
        if (nowMs - st.mtimeMs > REMOTE_SCREENSHOT_MAX_AGE_MS) {
          fs.rmSync(path.join(dir, name), { force: true });
        } else {
          files.push({ name, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
    if (files.length > REMOTE_SCREENSHOT_MAX_FILES) {
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const stale of files.slice(0, files.length - REMOTE_SCREENSHOT_MAX_FILES)) {
        try { fs.rmSync(path.join(dir, stale.name), { force: true }); } catch {}
      }
    }
  } catch {}
}

function writeScreenshotTempFile(
  tempDir: string,
  dirState: { ready: boolean },
  format: unknown,
  buf: Buffer,
): string {
  if (!dirState.ready) {
    ensurePrivateDir(tempDir, { label: "remote screenshot cache", rejectWritable: true });
    pruneStaleRemoteScreenshots(tempDir);
    dirState.ready = true;
  }
  const ext = format === "jpeg" ? "jpg" : "png";
  const dest = path.join(tempDir, `remote-${randomUUID()}.${ext}`);
  fs.writeFileSync(dest, buf, { mode: 0o600, flag: "wx" });
  return dest;
}

export async function finalizeLocalScreenshot(
  value: unknown,
  saveTo?: { path: unknown; mkdirp?: boolean },
): Promise<void> {
  const shots: Record<string, unknown>[] = [];
  visitScreenshotObjects(value, (shot) => shots.push(shot));
  for (const shot of shots) {
    if (typeof shot.path !== "string" || !shot.path) continue;
    let bytes: Buffer;
    try {
      bytes = await fs.promises.readFile(shot.path);
    } catch (err) {
      if (saveTo) throw err;
      continue;
    }
    shot.bytes = bytes.byteLength;
    shot.sha256 = sha256Hex(bytes);
    if (saveTo) {
      const ext = shot.format === "jpeg" ? "jpg" : "png";
      const written = await atomicWriteBinaryFile(saveTo.path, bytes, "saveTo", "captureDisplay", {
        sourceFilename: `screenshot.${ext}`,
        mkdirp: saveTo.mkdirp === true,
      });
      shot.path = written.path;
    }
  }
}

export function materializeRemoteScreenshots(
  value: unknown,
  tempDir = path.join(os.homedir(), ".alook", "cache", "remote-computer"),
): void {
  const dirState = { ready: false };
  let usedBytes = 0;
  visitScreenshotObjects(value, (shot) => {
    if (typeof shot.dataBase64 !== "string" || !shot.dataBase64) return;
    const rawBase64 = shot.dataBase64;
    delete shot.dataBase64;
    const buf = Buffer.from(rawBase64, "base64");
    if (buf.byteLength === 0 || usedBytes + buf.byteLength > INLINE_SCREENSHOT_TOTAL_BUDGET) return;
    usedBytes += buf.byteLength;
    shot.path = writeScreenshotTempFile(tempDir, dirState, shot.format, buf);
    shot.bytes = buf.byteLength;
    shot.sha256 = sha256Hex(buf);
  });
}

export async function materializeRemoteScreenshotsAsync(
  value: unknown,
  opts?: {
    tempDir?: string;
    saveTo?: { path: unknown; mkdirp?: boolean };
    downloadOverflow?: RemoteScreenshotOverflowDownloader;
  },
): Promise<void> {
  const tempDir = opts?.tempDir ?? path.join(os.homedir(), ".alook", "cache", "remote-computer");
  const dirState = { ready: false };
  const shots: Record<string, unknown>[] = [];
  visitScreenshotObjects(value, (shot) => shots.push(shot));
  let usedInlineBytes = 0;
  for (const shot of shots) {
    let buf: Buffer | null = null;
    if (typeof shot.dataBase64 === "string" && shot.dataBase64) {
      const rawBase64 = shot.dataBase64;
      delete shot.dataBase64;
      const decoded = Buffer.from(rawBase64, "base64");
      if (decoded.byteLength > 0 && usedInlineBytes + decoded.byteLength <= INLINE_SCREENSHOT_TOTAL_BUDGET) {
        usedInlineBytes += decoded.byteLength;
        buf = decoded;
      }
    } else if (isPlainObject(shot.transferBlob)) {
      const raw = shot.transferBlob;
      delete shot.transferBlob;
      if (opts?.downloadOverflow && typeof raw.transferId === "string" && typeof raw.bytes === "number" && typeof raw.sha256 === "string") {
        const downloaded = await opts.downloadOverflow({ transferId: raw.transferId, bytes: raw.bytes, sha256: raw.sha256 });
        if (downloaded.byteLength > 0) buf = downloaded;
      }
    }
    if (!buf) continue;
    shot.bytes = buf.byteLength;
    shot.sha256 = sha256Hex(buf);
    if (opts?.saveTo) {
      const ext = shot.format === "jpeg" ? "jpg" : "png";
      const written = await atomicWriteBinaryFile(opts.saveTo.path, buf, "saveTo", "captureDisplay", {
        sourceFilename: `screenshot.${ext}`,
        mkdirp: opts.saveTo.mkdirp === true,
      });
      shot.path = written.path;
    } else {
      shot.path = writeScreenshotTempFile(tempDir, dirState, shot.format, buf);
    }
  }
}
