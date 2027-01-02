import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";

export interface EnsurePrivateDirOptions {
  label?: string;
  allowMissing?: boolean;
  rejectWritable?: boolean;
  createError?: (reason: "not_dir" | "owner" | "writable" | "mode", defaultMessage: string) => Error;
}

export function ensurePrivateDir(dir: string, options: EnsurePrivateDirOptions = {}): void {
  const label = options.label ?? "private directory";
  const fail = (reason: "not_dir" | "owner" | "writable" | "mode", message: string): never => {
    throw options.createError ? options.createError(reason, message) : new Error(message);
  };
  const verify = (stat: fs.Stats, tighten: boolean): void => {
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail("not_dir", `refusing non-directory ${label}: ${dir}`);
    if (process.platform === "win32" || typeof process.getuid !== "function") return;
    if (stat.uid !== process.getuid()) {
      fail("owner", `${label} is not owned by current user: ${dir}`);
    }
    if (options.rejectWritable && (stat.mode & 0o022) !== 0) {
      fail("writable", `refusing group/world-writable ${label}: ${dir}`);
    }
    if ((stat.mode & 0o077) !== 0) {
      if (!tighten) fail("mode", `${label} failed 0700 ownership check: ${dir}`);
      fs.chmodSync(dir, 0o700);
    }
  };

  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (existing) {
    verify(existing, true);
    return;
  }
  if (options.allowMissing) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  verify(fs.lstatSync(dir), false);
}

function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writePrivateContentViaTemp(
  filePath: string,
  content: string | Buffer,
  commit: (tempPath: string, targetPath: string) => void,
  consumesTemp: boolean,
): void {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(12).toString("hex")}.tmp`,
  );
  const openFlags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | null = fs.openSync(tempPath, openFlags, 0o600);
  let tempConsumed = false;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refusing non-regular temp file: ${tempPath}`);
    if (Buffer.isBuffer(content)) fs.writeFileSync(fd, content);
    else fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (process.platform !== "win32") fs.chmodSync(tempPath, 0o600);
    commit(tempPath, filePath);
    tempConsumed = consumesTemp;
    syncDirectory(dir);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {  }
    }
    if (!tempConsumed) {
      try { fs.unlinkSync(tempPath); } catch {  }
    }
  }
}

export function writePrivateBytesExclusive(filePath: string, data: Buffer): void {
  writePrivateContentViaTemp(filePath, data, fs.linkSync, false);
}

export function writePrivateTextAtomic(filePath: string, content: string): void {
  writePrivateContentViaTemp(filePath, content, fs.renameSync, true);
}

export function writePrivateJsonAtomic(filePath: string, value: object): void {
  writePrivateContentViaTemp(filePath, JSON.stringify(value), fs.renameSync, true);
}

export function writePrivateTextExclusive(filePath: string, content: string): void {
  const openFlags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, openFlags, 0o600);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refusing non-regular file: ${filePath}`);
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function writePrivateJsonExclusive(filePath: string, value: object): void {
  writePrivateContentViaTemp(filePath, JSON.stringify(value), fs.linkSync, false);
}

export type PrivateFileReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: "not_found" | "not_regular" | "too_large" | "io_error" };

export function readPrivateRegularFile(filePath: string, maxBytes: number): PrivateFileReadResult {
  let fd: number | null = null;
  try {
    if (!fs.lstatSync(filePath).isFile()) return { ok: false, reason: "not_regular" };
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: "not_regular" };
    if (st.size > maxBytes) return { ok: false, reason: "too_large" };
    const chunkSize = Math.max(1, Math.min(64 * 1024, maxBytes + 1));
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes + 1 - total);
      const buf = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, buf, 0, toRead, null);
      if (n <= 0) break;
      chunks.push(n === toRead ? buf : buf.subarray(0, n));
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: "too_large" };
    const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    return { ok: true, text: combined.toString("utf8") };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { ok: false, reason: "not_found" };
    if (code === "ELOOP") return { ok: false, reason: "not_regular" };
    return { ok: false, reason: "io_error" };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}
