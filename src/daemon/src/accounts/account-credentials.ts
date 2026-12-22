import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { claudeKeychainServiceName } from "@alook/agent-driver/host";
import { writePrivateFileAtomic } from "./account-env.js";
import { lstatIfExists, resolveNearestRealpath } from "./account-store.js";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const AGY_SEEDED_FILES = new Set(["settings.json", "AGENTS.md"]);
const AGY_CRED_KEY_RE = /^(?:access_token|refresh_token|id_token|token|oauth|credentials|accounts)$/i;
const DEVIN_API_KEY_RE = /^\s*windsurf_api_key\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)')/m;
const OPENCODE_PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const OPENCODE_RESERVED_PROVIDERS = new Set(["__proto__", "constructor", "prototype", "tostring", "valueof"]);
const MAX_OPENCODE_CREDENTIAL_LEN = 512;
const MAX_CREDENTIAL_FILE_BYTES = 16 * 1024 * 1024;

export type CredCheck = { ok: true; email?: string } | { ok: false; error: string };

const tryParseObj = (raw: string | null | undefined): Record<string, unknown> | null => {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
};

const parseJwtEmail = (jwt: unknown): string | undefined => {
  const part = typeof jwt === "string" ? jwt.split(".")[1] : undefined;
  const email = part ? tryParseObj(Buffer.from(part, "base64url").toString("utf8"))?.email : undefined;
  return typeof email === "string" && email.includes("@") ? email.trim() : undefined;
};

const hasClaudeToken = (raw: string | null | undefined): boolean => {
  const oauth = tryParseObj(raw)?.claudeAiOauth as { accessToken?: unknown } | undefined;
  return typeof oauth?.accessToken === "string" && oauth.accessToken.trim().length > 0;
};

export function isSafeStagingPath(rootDir: string, targetPath: string): boolean {
  const base = resolve(rootDir);
  const target = resolve(targetPath);
  const rel = relative(base, target);
  if (rel.startsWith("..") || isAbsolute(rel)) return false;
  if (lstatIfExists(base)?.isSymbolicLink()) return false;
  let cur = base;
  for (const seg of rel.split(sep).filter(Boolean)) {
    cur = join(cur, seg);
    if (lstatIfExists(cur)?.isSymbolicLink()) return false;
  }
  const rb = resolveNearestRealpath(base);
  const rt = resolveNearestRealpath(target);
  const realRel = relative(rb, rt);
  return !realRel.startsWith("..") && !isAbsolute(realRel);
}

function restrictPrivateFile(filePath: string, platform: NodeJS.Platform): void {
  if (platform !== "win32") { try { chmodSync(filePath, 0o600); } catch {} }
}

export function writePrivateAtomic(rootDir: string, filePath: string, content: string, platform: NodeJS.Platform): void {
  if (!isSafeStagingPath(rootDir, filePath)) throw new Error("Unsafe staging path");
  writePrivateFileAtomic(filePath, content, platform);
}

function isSafeCredentialFile(rootDir: string, filePath: string): boolean {
  if (!isSafeStagingPath(rootDir, filePath)) return false;
  const st = lstatIfExists(filePath);
  return Boolean(st && !st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= MAX_CREDENTIAL_FILE_BYTES);
}

export async function validateClaudeAuth(
  homeDir: string,
  platform: NodeJS.Platform,
  readKeychain: (s: string) => Promise<string | null> | string | null,
): Promise<CredCheck> {
  if (platform === "darwin") {
    try { if (hasClaudeToken(await readKeychain(claudeKeychainServiceName(homeDir)))) return { ok: true }; } catch {}
  }
  const credPath = join(homeDir, ".credentials.json");
  if (existsSync(credPath)) {
    try { if (hasClaudeToken(readFileSync(credPath, "utf8"))) return { ok: true }; } catch {}
  }
  return { ok: false, error: "Claude login finished without storing OAuth credentials" };
}

export function validateCodexAuth(dir: string): CredCheck {
  const authPath = join(dir, "auth.json");
  if (!existsSync(authPath)) return { ok: false, error: "Codex login finished without creating auth.json" };
  let p: Record<string, unknown> | null = null;
  try { p = tryParseObj(readFileSync(authPath, "utf8")); } catch {}
  if (!p) return { ok: false, error: "Codex auth.json is unreadable or malformed" };
  const t = p.tokens && typeof p.tokens === "object" ? (p.tokens as Record<string, unknown>) : undefined;
  if (![t?.access_token, t?.id_token, p.access_token].some((v) => typeof v === "string" && v.trim())) {
    return { ok: false, error: "Codex auth.json does not contain OAuth tokens" };
  }
  const email = parseJwtEmail(t?.id_token) ?? (typeof p.email === "string" && p.email.includes("@") ? p.email.trim() : undefined);
  return { ok: true, ...(email ? { email } : {}) };
}

export function validateAgyCreds(dir: string): CredCheck {
  let found = false;
  let email: string | undefined;
  for (const rel of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (AGY_SEEDED_FILES.has(rel)) continue;
    const fullPath = join(dir, rel);
    try {
      const st = lstatIfExists(fullPath);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0) continue;
    } catch { continue; }
    let parsed: Record<string, unknown> | null = null;
    if (rel.endsWith(".json")) {
      try { parsed = tryParseObj(readFileSync(fullPath, "utf8")); } catch {}
      if (!parsed || !Object.keys(parsed).some((k) => AGY_CRED_KEY_RE.test(k))) continue;
    } else if (!/(?:token|auth|cred|account)/i.test(rel)) {
      continue;
    }
    found = true;
    if (parsed && !email) {
      const raw = typeof parsed.email === "string" ? parsed.email : typeof parsed.active === "string" ? parsed.active : undefined;
      email = raw?.includes("@") ? raw.trim() : parseJwtEmail(parsed.id_token);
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
