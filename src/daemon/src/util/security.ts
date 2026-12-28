import { sanitizeChildEnv } from "@alook/shared/child-env";
import { readPrivateRegularFile } from "../cli/private-json-file.js";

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
  const res = readPrivateRegularFile(filePath, maxBytes);
  return res.ok ? res.text : null;
}
