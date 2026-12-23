import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ComputerOperationSchema, ComputerSchemaDocument } from "@alook/computer-driver";
import { sanitizeChildEnv } from "@alook/shared/child-env";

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
}

const HOST_OP_SET = new Set<string>(HOST_COMPUTER_OPS);
const HOST_MUTATION_OPS = new Set<string>(["shell", "writeFile"]);

const SHELL_DEFAULT_TIMEOUT_MS = 15_000;
const SHELL_MAX_TIMEOUT_MS = 25_000;
const SHELL_DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const SHELL_MAX_OUTPUT_BYTES = 128 * 1024;
const SHELL_MAX_COMMAND_BYTES = 64 * 1024;
const SHELL_KILL_GRACE_MS = 1_500;
const READ_DEFAULT_MAX_BYTES = 64 * 1024;
const FILE_MAX_BYTES = 256 * 1024;
const LIST_DIR_DEFAULT_ENTRIES = 200;
const LIST_DIR_MAX_ENTRIES = 500;
const INLINE_SCREENSHOT_MAX_BYTES = 384 * 1024;
const INLINE_SCREENSHOT_TOTAL_BUDGET = 400 * 1024;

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
    summary: "Read a UTF-8 byte slice from a regular file on the target machine.",
    returns: "{ path, content, bytesRead, offsetBytes, totalBytes, truncated }",
    params: {
      path: "string (required, supports leading ~)",
      offsetBytes: "int >= 0? (default 0)",
      maxBytes: "int 1..262144? (default 65536)",
    },
    example: { path: "~/project/README.md", maxBytes: 16384 },
  },
  {
    op: "writeFile",
    kind: "mutation",
    summary: "Atomically write UTF-8 text to a file on the target machine (refuses symlinks, max 256 KiB).",
    returns: "{ path, bytesWritten }",
    params: {
      path: "string (required, supports leading ~)",
      content: "string (required, max 256 KiB UTF-8)",
      mkdirp: "boolean? (default false — create parent directories if missing)",
    },
    example: { path: "~/notes/status.txt", content: "ready\n", mkdirp: true },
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

export async function describeAllComputerSchemas(
  op?: string,
): Promise<
  | (Omit<ComputerSchemaDocument, "operations"> & {
      operations: readonly (ComputerOperationSchema | HostComputerOperationSchema)[];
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
  return {
    ...base,
    notes: [
      ...base.notes,
      "Pass `--machine <cm_id>` to `computer exec` (list IDs via `platform machine --list`) to execute host or GUI ops on another online machine over E2EE (zero cloud storage).",
    ],
    operations: [...base.operations, ...HOST_COMPUTER_OP_SCHEMAS],
  };
}

function hostOpError(code: "invalid_argument" | "permission_denied" | "action_timeout", message: string): Error {
  return Object.assign(new Error(message), { code });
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

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killShellTree(child, "SIGTERM");
      killEscalationTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) killShellTree(child, "SIGKILL");
      }, SHELL_KILL_GRACE_MS);
      killEscalationTimer.unref?.();
    }, timeoutMs);
    timeoutTimer.unref?.();

    const finish = (err: Error | null, exitCode?: number | null, signal?: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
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

    child.once("error", (err) => finish(err));
    child.once("close", (code, sig) => finish(null, code, sig));
  });
}

async function execReadFile(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const resolved = expandPath(params.path, "path");
  const offsetBytes = parseBoundedInt(params.offsetBytes, "offsetBytes", 0, Number.MAX_SAFE_INTEGER, 0);
  const maxBytes = parseBoundedInt(params.maxBytes, "maxBytes", 1, FILE_MAX_BYTES, READ_DEFAULT_MAX_BYTES);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(resolved);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw hostOpError(code === "EACCES" ? "permission_denied" : "invalid_argument", `readFile: cannot access ${resolved} (${code ?? "error"}).`);
  }
  if (!st.isFile()) throw hostOpError("invalid_argument", `readFile: path is not a regular file: ${resolved}`);
  const toRead = offsetBytes >= st.size ? 0 : Math.min(maxBytes, st.size - offsetBytes);
  let content = "";
  let bytesRead = 0;
  if (toRead > 0) {
    const handle = await fs.promises.open(resolved, "r");
    try {
      const buf = Buffer.allocUnsafe(toRead);
      const res = await handle.read(buf, 0, toRead, offsetBytes);
      bytesRead = res.bytesRead;
      content = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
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
  const resolved = expandPath(params.path, "path");
  if (typeof params.content !== "string") {
    throw hostOpError("invalid_argument", "writeFile: content must be a string.");
  }
  const bytes = Buffer.from(params.content, "utf8");
  if (bytes.byteLength > FILE_MAX_BYTES) {
    throw hostOpError("invalid_argument", `writeFile: content exceeds ${FILE_MAX_BYTES} byte limit.`);
  }
  if (params.mkdirp !== undefined && typeof params.mkdirp !== "boolean") {
    throw hostOpError("invalid_argument", "writeFile: mkdirp must be a boolean.");
  }
  try {
    const st = await fs.promises.lstat(resolved);
    if (st.isSymbolicLink()) throw hostOpError("permission_denied", `writeFile: refusing to overwrite symlink: ${resolved}`);
    if (st.isDirectory()) throw hostOpError("invalid_argument", `writeFile: path is a directory: ${resolved}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (params.mkdirp === true) {
    await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
  }
  const tmp = `${resolved}.alook-tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await fs.promises.writeFile(tmp, bytes, { flag: "wx" });
    await fs.promises.rename(tmp, resolved);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    const code = (err as NodeJS.ErrnoException).code;
    throw hostOpError(code === "EACCES" ? "permission_denied" : "invalid_argument", `writeFile: failed to write ${resolved} (${code ?? "error"}).`);
  }
  return { path: resolved, bytesWritten: bytes.byteLength };
}

async function execListDir(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const resolved = expandPath(params.path, "path", os.homedir());
  const maxEntries = parseBoundedInt(params.maxEntries, "maxEntries", 1, LIST_DIR_MAX_ENTRIES, LIST_DIR_DEFAULT_ENTRIES);
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(resolved, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw hostOpError(code === "EACCES" ? "permission_denied" : "invalid_argument", `listDir: cannot read ${resolved} (${code ?? "error"}).`);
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
    const code = (err as NodeJS.ErrnoException).code;
    throw hostOpError(code === "EACCES" ? "permission_denied" : "invalid_argument", `stat: cannot inspect ${resolved} (${code ?? "error"}).`);
  }
}

export async function executeHostComputerOp(op: HostComputerOp, rawParams?: unknown): Promise<unknown> {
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
      return execShell(params);
    case "readFile":
      return execReadFile(params);
    case "writeFile":
      return execWriteFile(params);
    case "listDir":
      return execListDir(params);
    case "stat":
      return execStat(params);
  }
}

export function collectComputerInputPiiTexts(steps: readonly { op: string; params?: unknown }[]): string[] {
  const out: string[] = [];
  for (const step of steps) {
    if (!isPlainObject(step.params)) continue;
    const field =
      step.op === "shell" ? step.params.command
        : step.op === "writeFile" ? step.params.content
          : step.op === "typeText" || step.op === "writeClipboard" ? step.params.text
            : step.op === "setValue" ? step.params.value
              : undefined;
    if (typeof field === "string" && field.length > 0) out.push(field);
  }
  return out;
}

export function collectComputerOutputPiiTexts(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 24 || value === null || value === undefined) return out;
  if (typeof value === "string") {
    if (value.length > 0) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectComputerOutputPiiTexts(item, out, depth + 1);
    return out;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "dataBase64") continue;
      collectComputerOutputPiiTexts(entry, out, depth + 1);
    }
  }
  return out;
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

export async function inlineRemoteScreenshots(value: unknown): Promise<void> {
  const shots: Record<string, unknown>[] = [];
  visitScreenshotObjects(value, (shot) => shots.push(shot));
  let usedBytes = 0;
  for (const shot of shots) {
    if (typeof shot.path !== "string" || !shot.path) continue;
    try {
      const st = await fs.promises.lstat(shot.path);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (st.size > INLINE_SCREENSHOT_MAX_BYTES || usedBytes + st.size > INLINE_SCREENSHOT_TOTAL_BUDGET) {
        delete shot.path;
        shot.hint = 'Screenshot exceeded 384 KiB inline tunnel limit; retry with format: "jpeg" or a smaller maxEdge.';
        continue;
      }
      const bytes = await fs.promises.readFile(shot.path);
      if (bytes.byteLength > INLINE_SCREENSHOT_MAX_BYTES || usedBytes + bytes.byteLength > INLINE_SCREENSHOT_TOTAL_BUDGET) {
        delete shot.path;
        shot.hint = 'Screenshot exceeded 384 KiB inline tunnel limit; retry with format: "jpeg" or a smaller maxEdge.';
        continue;
      }
      usedBytes += bytes.byteLength;
      shot.dataBase64 = bytes.toString("base64");
      delete shot.path;
    } catch {
      delete shot.path;
    }
  }
}

export function materializeRemoteScreenshots(value: unknown, tempDir = path.join(os.tmpdir(), "alook-remote-computer")): void {
  let dirReady = false;
  visitScreenshotObjects(value, (shot) => {
    if (typeof shot.dataBase64 !== "string" || !shot.dataBase64) return;
    const rawBase64 = shot.dataBase64;
    delete shot.dataBase64;
    const buf = Buffer.from(rawBase64, "base64");
    if (buf.byteLength === 0 || buf.byteLength > INLINE_SCREENSHOT_TOTAL_BUDGET) return;
    if (!dirReady) {
      fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        try { fs.chmodSync(tempDir, 0o700); } catch {}
      }
      dirReady = true;
    }
    const ext = shot.format === "jpeg" ? "jpg" : "png";
    const dest = path.join(tempDir, `remote-${randomUUID()}.${ext}`);
    fs.writeFileSync(dest, buf, { mode: 0o600, flag: "wx" });
    shot.path = dest;
  });
}
