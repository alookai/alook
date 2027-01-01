import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord as isPlainObject } from "@alook/shared";
import { ensurePrivateDir } from "../cli/private-json-file.js";
import { scrubStrictChildEnv } from "../util/security.js";
import { REMOTE_TRANSFER_MAX_BYTES } from "../server/contract.js";
import {
  assertTransferPathAllowed,
  atomicWriteBinaryFile,
  expandTransferPath,
  mapTransferFsError,
  readBinaryFileForTransfer,
  sanitizeTransferFilename,
  sha256Hex,
  transferError,
  type TransferProtectedDirs,
} from "./remote-transfer.js";

export const HOST_COMPUTER_OPS = [
  "hostInfo",
  "shell",
  "readFile",
  "writeFile",
  "listDir",
  "stat",
] as const;

export type HostComputerOp = (typeof HOST_COMPUTER_OPS)[number];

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

export function isHostComputerOp(op: string): op is HostComputerOp {
  return HOST_OP_SET.has(op);
}

export function isHostComputerMutationOp(op: string): boolean {
  return HOST_MUTATION_OPS.has(op);
}

const hostOpError = transferError;
const mapFsError = mapTransferFsError;
const expandPath = expandTransferPath;

function requireParamsObject(op: string, params: unknown): Record<string, unknown> {
  if (params === undefined) return {};
  if (!isPlainObject(params)) throw hostOpError("invalid_argument", `${op}: params must be a JSON object.`);
  return params;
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
          env: scrubStrictChildEnv(process.env),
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

async function execShell(params: Record<string, unknown>, abortSignal?: AbortSignal): Promise<Record<string, unknown>> {
  const command = params.command;
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
    throw hostOpError("invalid_argument", "shell: command must be a non-empty string.");
  }
  if (Buffer.byteLength(command, "utf8") > SHELL_MAX_COMMAND_BYTES) {
    throw hostOpError("invalid_argument", `shell: command exceeds ${SHELL_MAX_COMMAND_BYTES} byte limit.`);
  }
  if (abortSignal?.aborted) {
    throw hostOpError("action_timeout", "shell: aborted before execution.");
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
    if (abortSignal?.aborted) {
      reject(hostOpError("action_timeout", "shell: aborted before execution."));
      return;
    }
    const child = spawn(command, {
      shell: true,
      cwd,
      env: scrubStrictChildEnv(process.env),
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
    let aborted = false;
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
      abortSignal?.removeEventListener("abort", onAbort);
      if (err) {
        reject(hostOpError("invalid_argument", `shell: failed to execute command (${err.message}).`));
        return;
      }
      if (aborted) {
        reject(hostOpError("action_timeout", "shell: aborted because parent computer script ended."));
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

    const terminateChild = () => {
      if (killEscalationTimer) return;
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
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.once("error", (err) => finish(err));
    child.once("close", (code, sig) => finish(null, code, sig));
  });
}

async function execReadFile(
  params: Record<string, unknown>,
  protectedDirs?: TransferProtectedDirs,
): Promise<Record<string, unknown>> {
  if (params.saveTo !== undefined) {
    if (params.offsetBytes !== undefined || params.maxBytes !== undefined) {
      throw hostOpError("invalid_argument", "readFile: offsetBytes and maxBytes cannot be combined with saveTo.");
    }
    if (params.mkdirp !== undefined && typeof params.mkdirp !== "boolean") {
      throw hostOpError("invalid_argument", "readFile: mkdirp must be a boolean.");
    }
    const src = await readBinaryFileForTransfer(
      params.path, "path", "readFile", REMOTE_TRANSFER_MAX_BYTES, undefined, protectedDirs,
    );
    const written = await atomicWriteBinaryFile(params.saveTo, src.bytes, "saveTo", "readFile", {
      sourceFilename: sanitizeTransferFilename(src.path),
      mkdirp: params.mkdirp === true,
      protectedDirs,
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
  const safePath = await assertTransferPathAllowed(resolved, "readFile", protectedDirs);
  const offsetBytes = parseBoundedInt(params.offsetBytes, "offsetBytes", 0, Number.MAX_SAFE_INTEGER, 0);
  const maxBytes = parseBoundedInt(params.maxBytes, "maxBytes", 1, FILE_MAX_BYTES, READ_DEFAULT_MAX_BYTES);
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(safePath);
  } catch (err) {
    throw mapFsError("readFile", resolved, err);
  }
  if (!st.isFile()) throw hostOpError("invalid_argument", `readFile: path is not a regular file: ${resolved}`);
  const toRead = offsetBytes >= st.size ? 0 : Math.min(maxBytes, st.size - offsetBytes);
  let content = "";
  let bytesRead = 0;
  if (toRead > 0) {
    try {
      const handle = await fs.promises.open(safePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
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

async function execWriteFile(
  params: Record<string, unknown>,
  protectedDirs?: TransferProtectedDirs,
): Promise<Record<string, unknown>> {
  if (params.mkdirp !== undefined && typeof params.mkdirp !== "boolean") {
    throw hostOpError("invalid_argument", "writeFile: mkdirp must be a boolean.");
  }
  if (params.fromPath !== undefined) {
    if (params.content !== undefined) {
      throw hostOpError("invalid_argument", "writeFile: content and fromPath are mutually exclusive.");
    }
    const src = await readBinaryFileForTransfer(
      params.fromPath, "fromPath", "writeFile", REMOTE_TRANSFER_MAX_BYTES, undefined, protectedDirs,
    );
    const written = await atomicWriteBinaryFile(params.path, src.bytes, "path", "writeFile", {
      sourceFilename: sanitizeTransferFilename(src.path),
      mkdirp: params.mkdirp === true,
      protectedDirs,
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
  return atomicWriteBinaryFile(params.path, bytes, "path", "writeFile", {
    mkdirp: params.mkdirp === true,
    protectedDirs,
  });
}

async function execListDir(
  params: Record<string, unknown>,
  protectedDirs?: TransferProtectedDirs,
): Promise<Record<string, unknown>> {
  const resolved = expandPath(params.path, "path", os.homedir());
  const safePath = await assertTransferPathAllowed(resolved, "listDir", protectedDirs);
  const maxEntries = parseBoundedInt(params.maxEntries, "maxEntries", 1, LIST_DIR_MAX_ENTRIES, LIST_DIR_DEFAULT_ENTRIES);
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(safePath, { withFileTypes: true });
  } catch (err) {
    throw mapFsError("listDir", resolved, err);
  }
  dirents.sort((a, b) => a.name.localeCompare(b.name));
  const truncated = dirents.length > maxEntries;
  const entries = dirents.slice(0, maxEntries).map((d) => ({ name: d.name, kind: entryKindFromStat(d) }));
  return { path: resolved, entries, truncated };
}

async function execStat(
  params: Record<string, unknown>,
  protectedDirs?: TransferProtectedDirs,
): Promise<Record<string, unknown>> {
  const resolved = expandPath(params.path, "path");
  await assertTransferPathAllowed(resolved, "stat", protectedDirs);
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

export async function executeHostComputerOp(
  op: HostComputerOp,
  rawParams?: unknown,
  opts?: { signal?: AbortSignal; protectedDirs?: TransferProtectedDirs },
): Promise<unknown> {
  if (opts?.signal?.aborted) {
    throw hostOpError("action_timeout", `${op}: aborted before execution.`);
  }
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
        return await execShell(params, opts?.signal);
      case "readFile":
        return await execReadFile(params, opts?.protectedDirs);
      case "writeFile":
        return await execWriteFile(params, opts?.protectedDirs);
      case "listDir":
        return await execListDir(params, opts?.protectedDirs);
      case "stat":
        return await execStat(params, opts?.protectedDirs);
    }
  } catch (err) {
    const typed = err as { code?: unknown; hint?: unknown };
    if (typed && typed.code === "invalid_argument" && !typed.hint) {
      typed.hint = "Run `alook computer schema` to inspect the TypeScript API.";
    }
    throw err;
  }
}

const MAX_SCREENSHOT_WALK_DEPTH = 28;

export function collectComputerPiiTexts(
  value: unknown,
  opts?: { skipInlinedScreenshotData?: boolean },
): string[] {
  const out: string[] = [];
  const skipShotData = opts?.skipInlinedScreenshotData === true;
  const seen = new Set<object>();
  const stack: Array<{ node: unknown; insideScreenshot: boolean; depth: number }> = [
    { node: value, insideScreenshot: false, depth: 0 },
  ];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const node = current.node;
    if (node === null || node === undefined) continue;
    if (typeof node === "string") {
      if (node.length > 0) out.push(node);
      continue;
    }
    if (typeof node === "number" && Number.isFinite(node)) {
      out.push(String(node));
      continue;
    }
    if (typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], insideScreenshot: false, depth: current.depth + 1 });
      }
      continue;
    }
    const entries = Object.entries(node as Record<string, unknown>);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [key, entry] = entries[i]!;
      if (key.length > 0) out.push(key);
      if (
        skipShotData
        && current.insideScreenshot
        && current.depth <= MAX_SCREENSHOT_WALK_DEPTH
        && key === "dataBase64"
        && typeof entry === "string"
      ) {
        continue;
      }
      stack.push({
        node: entry,
        insideScreenshot: key === "screenshot" && isPlainObject(entry),
        depth: current.depth + 1,
      });
    }
  }
  return out;
}

export function visitScreenshotObjects(
  value: unknown,
  visit: (shot: Record<string, unknown>) => void,
  opts?: { maxDepth?: number; onDepthExceeded?: () => void },
): void {
  const maxDepth = opts?.maxDepth ?? MAX_SCREENSHOT_WALK_DEPTH;
  const seen = new Set<object>();
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > maxDepth) {
      opts?.onDepthExceeded?.();
      continue;
    }
    if (!node || typeof node !== "object") continue;
    if (seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
      continue;
    }
    const obj = node as Record<string, unknown>;
    if (isPlainObject(obj.screenshot)) visit(obj.screenshot);
    for (const entry of Object.values(obj)) {
      if (entry && typeof entry === "object") {
        stack.push({ node: entry, depth: depth + 1 });
      }
    }
  }
}

export type RemoteScreenshotOverflowUploader = (
  bytes: Buffer,
) => Promise<{ transferId: string; bytes: number; sha256: string }>;

export type RemoteScreenshotOverflowDownloader = (
  meta: { transferId: string; bytes: number; sha256: string },
) => Promise<Buffer>;

export interface VerifiedScreenshotDigest {
  readonly sha256: string;
  readonly size: number;
}

export type VerifiedScreenshotReadResult =
  | { ok: true; bytes: Buffer; sha256: string; size: number }
  | { ok: false; reason: "unreadable" | "too_large" | "modified" };

export async function readVerifiedScreenshotFile(
  filePath: string,
  opts: { maxBytes: number; expected?: VerifiedScreenshotDigest },
): Promise<VerifiedScreenshotReadResult> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    const lstat = await fs.promises.lstat(filePath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return { ok: false, reason: "unreadable" };
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fh = await fs.promises.open(filePath, openFlags);
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, reason: "unreadable" };
    if (opts.expected && st.size !== opts.expected.size) return { ok: false, reason: "modified" };
    if (st.size > opts.maxBytes) return { ok: false, reason: "too_large" };
    const bytes = await fh.readFile();
    if (bytes.byteLength > opts.maxBytes) return { ok: false, reason: "too_large" };
    const digest = sha256Hex(bytes);
    if (opts.expected && (bytes.byteLength !== opts.expected.size || digest !== opts.expected.sha256)) {
      return { ok: false, reason: "modified" };
    }
    return { ok: true, bytes, sha256: digest, size: bytes.byteLength };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

export type ScreenshotBytesPiiScanner = (bytes: Buffer, filename: string) => Promise<void>;

export async function inlineRemoteScreenshots(
  value: unknown,
  allowInline = true,
  overflow?: { maxBytes: number; upload: RemoteScreenshotOverflowUploader },
  expectedHashes?: ReadonlyMap<string, VerifiedScreenshotDigest>,
  scanBytes?: ScreenshotBytesPiiScanner,
): Promise<void> {
  const shots: Record<string, unknown>[] = [];
  visitScreenshotObjects(value, (shot) => shots.push(shot), {
    onDepthExceeded: () => {
      throw hostOpError("invalid_argument", "Remote computer response exceeded maximum screenshot nesting depth.");
    },
  });
  let usedBytes = 0;
  let overflowUsed = false;
  for (const shot of shots) {
    delete shot.dataBase64;
    delete shot.transferBlob;
    if (typeof shot.path !== "string" || !shot.path) continue;
    const targetPath = shot.path;
    delete shot.path;
    if (!allowInline) continue;
    const expected = expectedHashes ? expectedHashes.get(targetPath) : undefined;
    if (expectedHashes && !expected) {
      shot.hint = "Screenshot file was not produced by the computer driver and was omitted.";
      continue;
    }
    const maxReadable = overflow && !overflowUsed
      ? Math.max(INLINE_SCREENSHOT_MAX_BYTES, overflow.maxBytes)
      : INLINE_SCREENSHOT_MAX_BYTES;
    const readRes = await readVerifiedScreenshotFile(targetPath, { maxBytes: maxReadable, expected });
    if (!readRes.ok) {
      if (readRes.reason === "modified") {
        shot.hint = "Screenshot file was modified after capture and was omitted.";
      } else if (readRes.reason === "too_large") {
        shot.hint = 'Screenshot exceeded 320 KiB inline tunnel limit; retry with format: "jpeg" or a smaller maxEdge.';
      }
      continue;
    }
    const bytes = readRes.bytes;
    if (bytes.byteLength > INLINE_SCREENSHOT_MAX_BYTES && (!overflow || overflowUsed)) {
      shot.hint = 'Screenshot exceeded 320 KiB inline tunnel limit; retry with format: "jpeg" or a smaller maxEdge.';
      continue;
    }
    if (scanBytes) {
      const ext = shot.format === "jpeg" ? "jpg" : "png";
      await scanBytes(bytes, `screenshot.${ext}`);
    }
    if (bytes.byteLength <= INLINE_SCREENSHOT_MAX_BYTES && usedBytes + bytes.byteLength <= INLINE_SCREENSHOT_TOTAL_BUDGET) {
      usedBytes += bytes.byteLength;
      shot.dataBase64 = bytes.toString("base64");
    } else if (overflow && !overflowUsed && bytes.byteLength > 0 && bytes.byteLength <= overflow.maxBytes) {
      overflowUsed = true;
      try {
        shot.transferBlob = await overflow.upload(bytes);
      } catch {
        shot.hint = 'Screenshot exceeded 320 KiB inline limit and ephemeral upload failed; retry with format: "jpeg" or a smaller maxEdge.';
      }
    } else {
      shot.hint = 'Screenshot exceeded 320 KiB inline tunnel limit; retry with format: "jpeg" or a smaller maxEdge.';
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

export async function materializeRemoteScreenshotsAsync(
  value: unknown,
  opts?: {
    tempDir?: string;
    downloadOverflow?: RemoteScreenshotOverflowDownloader;
    scanBytes?: ScreenshotBytesPiiScanner;
    assertWriteAlive?: () => boolean;
  },
): Promise<boolean> {
  const tempDir = opts?.tempDir ?? path.join(os.homedir(), ".alook", "cache", "remote-computer");
  const dirState = { ready: false };
  const shots: Record<string, unknown>[] = [];
  visitScreenshotObjects(value, (shot) => shots.push(shot), {
    onDepthExceeded: () => {
      throw hostOpError("invalid_argument", "Remote computer response exceeded maximum screenshot nesting depth.");
    },
  });
  let usedInlineBytes = 0;
  for (const shot of shots) {
    let buf: Buffer | null = null;
    const rawBase64 = shot.dataBase64;
    const rawBlob = shot.transferBlob;
    delete shot.dataBase64;
    delete shot.transferBlob;
    if (typeof rawBase64 === "string" && rawBase64) {
      const decoded = Buffer.from(rawBase64, "base64");
      if (decoded.byteLength > 0 && usedInlineBytes + decoded.byteLength <= INLINE_SCREENSHOT_TOTAL_BUDGET) {
        usedInlineBytes += decoded.byteLength;
        buf = decoded;
      }
    } else if (isPlainObject(rawBlob)) {
      if (
        opts?.downloadOverflow
        && typeof rawBlob.transferId === "string"
        && typeof rawBlob.bytes === "number"
        && typeof rawBlob.sha256 === "string"
      ) {
        if (opts.assertWriteAlive && !opts.assertWriteAlive()) return false;
        const downloaded = await opts.downloadOverflow({
          transferId: rawBlob.transferId,
          bytes: rawBlob.bytes,
          sha256: rawBlob.sha256,
        });
        if (downloaded.byteLength > 0) buf = downloaded;
      }
    }
    if (!buf) continue;
    if (opts?.scanBytes) {
      if (opts.assertWriteAlive && !opts.assertWriteAlive()) return false;
      const ext = shot.format === "jpeg" ? "jpg" : "png";
      await opts.scanBytes(buf, `screenshot.${ext}`);
    }
    if (opts?.assertWriteAlive && !opts.assertWriteAlive()) return false;
    shot.bytes = buf.byteLength;
    shot.sha256 = sha256Hex(buf);
    shot.path = writeScreenshotTempFile(tempDir, dirState, shot.format, buf);
  }
  return true;
}
