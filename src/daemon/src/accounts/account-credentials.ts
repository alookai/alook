import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { claudeKeychainServiceName, decodeMacKeychainSecret } from "@alook/agent-driver/host";
import type { MachineAccountsErrorCode } from "@alook/shared";
import { writePrivateFileAtomic } from "./account-env.js";
import { isSafeContainedPath, lstatIfExists } from "./account-store.js";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const LOGIN_CODE_INVALID_RE = /(?:invalid_grant|malformed auth code|invalid(?: authorization)? code|code.*(?:expired|invalid|rejected)|bad verification code)/i;
const LOGIN_NETWORK_ERROR_RE = /(?:network error|\beof\b|econnrefused|econnreset|etimedout|enotfound|ehostunreach|enetunreach|proxyconnect|tls:|x509:|fetch failed|dial tcp|socket hang up|connection reset)/i;
const AGY_SEEDED_FILES = new Set([
  "settings.json",
  "AGENTS.md",
  "antigravity-cli/settings.json",
  "antigravity-cli/installation_id",
  ".gemini/settings.json",
  ".gemini/AGENTS.md",
]);
export const AGY_TOKEN_SLOTS = ["antigravity-oauth-token-unified", "antigravity-oauth-token"] as const;
const AGY_SIGNED_IN_EMAIL_RE = /Signed in as\s+([^\s()]+@[^\s()]+)/i;
const AGY_CRED_CONTAINER_KEYS = ["token", "oauth", "credentials", "accounts"] as const;
const DEVIN_API_KEY_RE = /^\s*windsurf_api_key\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)')/m;
const OPENCODE_PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const OPENCODE_RESERVED_PROVIDERS = new Set(["__proto__", "constructor", "prototype", "tostring", "valueof"]);
const MAX_OPENCODE_CREDENTIAL_LEN = 512;
const MAX_CREDENTIAL_FILE_BYTES = 16 * 1024 * 1024;

export function sanitizeLoginDiagnostic(raw: string): string {
  return raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\b(?:Post|Get|Put|Delete)\s+"[a-z][a-z0-9+.-]*:\/\/[^"]+":\s*/gi, "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/\bBearer\s+[^\s"'<>]+/gi, "Bearer [redacted]")
    .replace(/\b(access_token|refresh_token|id_token|api[_-]?key|client_secret|authorization|password|secret|token|code)\s*[:=]\s*[^\s"'&,;<>]+/gi, "$1=[redacted]")
    .replace(/[^\s"'<>:@]+:[^\s"'<>@]+@[^\s"'<>]+/g, "[redacted]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{10,})?\b/g, "[redacted]")
    .replace(/\b[A-Za-z0-9/_+=.-]{24,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-240);
}

export function classifyLoginExitError(stderrTail: string, codeSubmitted: boolean): MachineAccountsErrorCode {
  if (LOGIN_CODE_INVALID_RE.test(stderrTail)) return "LOGIN_CODE_INVALID";
  if (LOGIN_NETWORK_ERROR_RE.test(stderrTail)) return "LOGIN_NETWORK_ERROR";
  return codeSubmitted ? "LOGIN_CODE_FAILED" : "LOGIN_START_FAILED";
}

export type CredCheck = { ok: true; email?: string } | { ok: false; error: string };

const tryParseObj = (raw: string | null | undefined): Record<string, unknown> | null => {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
};

export function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value?.trim()) return value.trim();
  }
  return undefined;
}

export function resolveHomeSubdir(
  rawPath: string | undefined,
  hostHomeDir: string,
  defaultSubdir?: string,
): string {
  if (rawPath) return resolve(rawPath.replace(/^~(?=[/\\]|$)/, hostHomeDir));
  return defaultSubdir ? join(hostHomeDir, defaultSubdir) : hostHomeDir;
}

export function sanitizeAccountEmail(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed.length > 320
    || !trimmed.includes("@")
    || CONTROL_CHAR_RE.test(trimmed)
    || /\s/.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

export function parseAgySignedInEmail(raw: string): string | undefined {
  return sanitizeAccountEmail(AGY_SIGNED_IN_EMAIL_RE.exec(raw)?.[1]);
}

const parseJwtEmail = (jwt: unknown): string | undefined => {
  const part = typeof jwt === "string" ? jwt.split(".")[1] : undefined;
  const email = part ? tryParseObj(Buffer.from(part, "base64url").toString("utf8"))?.email : undefined;
  return sanitizeAccountEmail(email);
};

const hasClaudeToken = (raw: string | null | undefined): boolean => {
  if (!raw) return false;
  const oauth = tryParseObj(decodeMacKeychainSecret(raw))?.claudeAiOauth as { accessToken?: unknown } | undefined;
  return typeof oauth?.accessToken === "string" && oauth.accessToken.trim().length > 0;
};

export const readClaudeEmail = (homeDir: string): string | undefined => {
  const statePath = join(homeDir, ".claude.json");
  if (!isSafeCredentialFile(homeDir, statePath)) return undefined;
  try {
    const oauthAccount = tryParseObj(readFileSync(statePath, "utf8"))?.oauthAccount as
      | { emailAddress?: unknown }
      | undefined;
    return sanitizeAccountEmail(oauthAccount?.emailAddress);
  } catch {
    return undefined;
  }
};

function restrictPrivateFile(filePath: string, platform: NodeJS.Platform): void {
  if (platform !== "win32") { try { chmodSync(filePath, 0o600); } catch {} }
}

export function writePrivateAtomic(rootDir: string, filePath: string, content: string, platform: NodeJS.Platform): void {
  if (!isSafeContainedPath(rootDir, filePath)) throw new Error("Unsafe staging path");
  writePrivateFileAtomic(filePath, content, platform);
}

function isSafeCredentialFile(rootDir: string, filePath: string): boolean {
  try {
    if (!isSafeContainedPath(rootDir, filePath)) return false;
    const st = lstatIfExists(filePath);
    return Boolean(st && !st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= MAX_CREDENTIAL_FILE_BYTES);
  } catch {
    return false;
  }
}

export async function validateClaudeAuth(
  homeDir: string,
  platform: NodeJS.Platform,
  readKeychain: (s: string) => Promise<string | null> | string | null,
): Promise<CredCheck> {
  let authed = false;
  if (platform === "darwin") {
    try {
      if (hasClaudeToken(await readKeychain(claudeKeychainServiceName(homeDir)))) authed = true;
    } catch {}
  }
  const credPath = join(homeDir, ".credentials.json");
  if (!authed && existsSync(credPath)) {
    try {
      if (hasClaudeToken(readFileSync(credPath, "utf8"))) authed = true;
    } catch {}
  }
  if (!authed) return { ok: false, error: "Claude login finished without storing OAuth credentials" };
  const email = readClaudeEmail(homeDir);
  return { ok: true, ...(email ? { email } : {}) };
}

export type CodexAuthFileInfo = { kind: "oauth"; email?: string } | { kind: "api_key" | "missing" };

function inspectCodexAuthObject(p: Record<string, unknown>): CodexAuthFileInfo {
  const t = p.tokens && typeof p.tokens === "object" ? (p.tokens as Record<string, unknown>) : undefined;
  if ([t?.access_token, t?.id_token, p.access_token].some((v) => typeof v === "string" && v.trim())) {
    const email = sanitizeAccountEmail(parseJwtEmail(t?.id_token) ?? p.email);
    return { kind: "oauth", ...(email ? { email } : {}) };
  }
  if (typeof p.OPENAI_API_KEY === "string" && p.OPENAI_API_KEY.trim()) {
    return { kind: "api_key" };
  }
  return { kind: "missing" };
}

export function readCodexAuthFile(dir: string): CodexAuthFileInfo {
  const authPath = join(dir, "auth.json");
  if (!isSafeCredentialFile(dir, authPath)) return { kind: "missing" };
  let parsed: Record<string, unknown> | null = null;
  try { parsed = tryParseObj(readFileSync(authPath, "utf8")); } catch {}
  return parsed ? inspectCodexAuthObject(parsed) : { kind: "missing" };
}

export function validateCodexAuth(dir: string): CredCheck {
  const authPath = join(dir, "auth.json");
  if (!existsSync(authPath)) return { ok: false, error: "Codex login finished without creating auth.json" };
  let p: Record<string, unknown> | null = null;
  try { p = tryParseObj(readFileSync(authPath, "utf8")); } catch {}
  if (!p) return { ok: false, error: "Codex auth.json is unreadable or malformed" };
  const info = inspectCodexAuthObject(p);
  if (info.kind !== "oauth") return { ok: false, error: "Codex auth.json does not contain OAuth tokens" };
  return { ok: true, ...(info.email ? { email: info.email } : {}) };
}

function hasNonEmptyCredValue(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (depth >= 3 || !value || typeof value !== "object") return false;
  const entries = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  return entries.some((item) => hasNonEmptyCredValue(item, depth + 1));
}

function extractAgyCredObject(parsed: Record<string, unknown>): { valid: boolean; email?: string } {
  const nestedToken = parsed.token && typeof parsed.token === "object" && !Array.isArray(parsed.token)
    ? (parsed.token as Record<string, unknown>)
    : undefined;
  const nonEmpty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  const hasToken =
    nonEmpty(parsed.access_token)
    || nonEmpty(parsed.refresh_token)
    || nonEmpty(parsed.id_token)
    || nonEmpty(nestedToken?.access_token)
    || nonEmpty(nestedToken?.refresh_token)
    || nonEmpty(nestedToken?.id_token)
    || AGY_CRED_CONTAINER_KEYS.some((key) => hasNonEmptyCredValue(parsed[key]));
  if (!hasToken) return { valid: false };
  const email = [parsed.id_token_email, parsed.email, parsed.active, nestedToken?.email]
    .map(sanitizeAccountEmail)
    .find(Boolean) ?? parseJwtEmail(parsed.id_token ?? nestedToken?.id_token);
  return { valid: true, ...(email ? { email } : {}) };
}

export function readAgyTokenSlots(dir: string): { found: boolean; email?: string } {
  const cliDir = join(dir, "antigravity-cli");
  for (const name of AGY_TOKEN_SLOTS) {
    const slotPath = join(cliDir, name);
    if (!isSafeCredentialFile(dir, slotPath)) continue;
    let parsed: Record<string, unknown> | null = null;
    try { parsed = tryParseObj(readFileSync(slotPath, "utf8")); } catch {}
    if (!parsed) continue;
    const extracted = extractAgyCredObject(parsed);
    if (extracted.valid) {
      return { found: true, ...(extracted.email ? { email: extracted.email } : {}) };
    }
  }
  return { found: false };
}

export function validateAgyCreds(dir: string): CredCheck {
  const slot = readAgyTokenSlots(dir);
  if (slot.found) return { ok: true, ...(slot.email ? { email: slot.email } : {}) };

  let found = false;
  let email: string | undefined;
  for (const rel of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const normalized = rel.replaceAll("\\", "/");
    const name = basename(normalized).toLowerCase();
    if (
      AGY_SEEDED_FILES.has(normalized)
      || normalized.endsWith(".tmp")
      || name.endsWith("-session")
      || name.startsWith("antigravity-oauth-token")
    ) {
      continue;
    }
    const fullPath = join(dir, rel);
    if (!isSafeCredentialFile(dir, fullPath)) continue;
    let parsed: Record<string, unknown> | null = null;
    try { parsed = tryParseObj(readFileSync(fullPath, "utf8")); } catch {}
    if (parsed) {
      const extracted = extractAgyCredObject(parsed);
      if (!extracted.valid) continue;
      found = true;
      email ??= extracted.email;
    } else if (normalized.endsWith(".json") || !/(?:token|auth|cred|account)/i.test(normalized)) {
      continue;
    } else {
      found = true;
    }
  }
  return found ? { ok: true, ...(email ? { email } : {}) } : { ok: false, error: "Antigravity login finished without creating isolated token file" };
}

export function validateDevinAuth(stagingDir: string, platform: NodeJS.Platform): CredCheck {
  const credPath = join(stagingDir, "data", "devin", "credentials.toml");
  if (!isSafeCredentialFile(stagingDir, credPath)) return { ok: false, error: "Devin login finished without saving credentials.toml" };
  let content = "";
  try { content = readFileSync(credPath, "utf8"); } catch { return { ok: false, error: "Devin credentials.toml is unreadable" }; }
  const match = DEVIN_API_KEY_RE.exec(content);
  const key = (match?.[1] ?? match?.[2] ?? "").trim();
  if (!key) return { ok: false, error: "Devin credentials.toml does not contain a valid windsurf_api_key" };
  restrictPrivateFile(credPath, platform);
  return { ok: true };
}

function isValidOpenCodeCredentialEntry(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const nonEmpty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
  if (entry.type === "api" || entry.type === "key") return nonEmpty(entry.key);
  if (entry.type === "oauth") return nonEmpty(entry.access);
  if (entry.type === "wellknown") return nonEmpty(entry.key) && nonEmpty(entry.token);
  return false;
}

export function parseOpenCodeCredentialInput(raw: string): { provider: string; key: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_OPENCODE_CREDENTIAL_LEN || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed) || /\s/.test(trimmed)) return null;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx >= 0) {
    const provider = trimmed.slice(0, colonIdx).toLowerCase();
    const key = trimmed.slice(colonIdx + 1);
    if (!provider || !key || !OPENCODE_PROVIDER_RE.test(provider) || OPENCODE_RESERVED_PROVIDERS.has(provider)) return null;
    return { provider, key };
  }
  return { provider: "opencode", key: trimmed };
}

export function validateOpenCodeAuthJson(stagingDir: string, platform: NodeJS.Platform): boolean {
  const authJsonPath = join(stagingDir, "data", "opencode", "auth.json");
  if (!isSafeCredentialFile(stagingDir, authJsonPath)) return false;
  let parsed: Record<string, unknown> | null = null;
  try { parsed = tryParseObj(readFileSync(authJsonPath, "utf8")); } catch {}
  if (!parsed) return false;
  const values = Object.values(parsed);
  if (values.length === 0 || !values.some(isValidOpenCodeCredentialEntry)) return false;
  restrictPrivateFile(authJsonPath, platform);
  return true;
}
