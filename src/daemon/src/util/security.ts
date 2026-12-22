import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

export const ALOOK_TOKEN_REDACTION_RE = /\b(?:cmk|cmt|cmbp|crk|vch|aac)_[A-Za-z0-9_-]+\b/g;

export function sanitizePathSegment(value: string, label = "path"): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!sanitized || /^\.+$/.test(sanitized)) {
    throw new Error(`Invalid ${label} segment`);
  }
  return sanitized;
}

export function readBoundedRegularFileUtf8(filePath: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.size > maxBytes) return null;
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return null;
    return buf.subarray(0, total).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}
