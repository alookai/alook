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

export function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writePrivateJsonViaTemp(
  filePath: string,
  value: object,
  commit: (tempPath: string, targetPath: string) => void,
): void {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(12).toString("hex")}.tmp`,
  );
  let fd: number | null = fs.openSync(tempPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tempPath, 0o600);
    commit(tempPath, filePath);
    syncDirectory(dir);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {  }
    }
    try { fs.unlinkSync(tempPath); } catch {  }
  }
}

export function writePrivateJsonAtomic(filePath: string, value: object): void {
  writePrivateJsonViaTemp(filePath, value, fs.renameSync);
}

export function writePrivateJsonExclusive(filePath: string, value: object): void {
  writePrivateJsonViaTemp(filePath, value, fs.linkSync);
}
