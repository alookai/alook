import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { sanitizeChildEnv } from "@alook/shared/child-env";

export const ALOOK_TOKEN_REDACTION_RE = /\b(?:cmk|cmt|crk|vch|aac)_[A-Za-z0-9_-]+\b/g;
export const MAX_TIMEOUT_MS = 2_147_483_647;

const STRICT_CHILD_ENV_STRIP_RE = new RegExp(
  "^(?:ALOOK_.*|NPM_CONFIG_PACKAGE|NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE"
    + "|LD_.*|DYLD_.*|BASH_ENV|ENV|ZDOTDIR|CDPATH|IFS|PERL5OPT|PYTHONSTARTUP|PYTHONPATH|RUBYOPT)$",
  "i",
);

export function scrubStrictChildEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  extra?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const scrubbed = sanitizeChildEnv(baseEnv);
  for (const key of Object.keys(scrubbed)) {
    if (STRICT_CHILD_ENV_STRIP_RE.test(key)) delete scrubbed[key];
  }
  return sanitizeChildEnv(scrubbed, extra);
}

export function clampTimeoutMs(delayMs: number): number {
  if (!Number.isFinite(delayMs) || delayMs <= 0) return 0;
  return Math.min(delayMs, MAX_TIMEOUT_MS);
}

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
