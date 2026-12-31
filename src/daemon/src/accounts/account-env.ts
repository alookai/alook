import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, posix, win32 } from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { isAgyVersionAtLeast } from "@alook/agent-driver/host";
import {
  AccountStoreError, backendToAccountPool, isSafeContainedPath, lstatIfExists,
  type AccountEnvPatch, type AccountPool, type AccountStore, type ResolveAccountEnvFn,
} from "./account-store.js";
import {
  ACCOUNT_ROLLOVER_IMMEDIATE_GRACE_MS,
  type RolloverBackendSessionsOptions,
} from "../manager/manager-trace-types.js";
import { clampTimeoutMs } from "../util/security.js";

export const MIN_AGY_ACCOUNT_VERSION = [1, 5, 16] as const;
export const AGY_DEFAULT_ISOLATED_SESSION_SCOPE = "default:isolated";
export const AGY_DEFAULT_FALLBACK_APP_DATA_DIR = "sessions/alook-default";
const MAX_AGY_DEFAULT_CONFIG_BYTES = 1024 * 1024;
const AGY_EXPLICIT_HOME_ENV_KEYS = ["GEMINI_HOME", "AGY_GEMINI_DIR", "GEMINI_DIR", "AGY_APP_DATA_DIR"] as const;
const AGY_DEFAULT_LINK_DIRS = ["skills", "plugin_data"] as const;
const AGY_DEFAULT_LINK_FILES = ["settings.json", "installation_id"] as const;
const TRUTHY_ENV_FLAG_RE = /^(?:1|true|yes|on)$/i;

export function hasCustomEndpointProvider(runtimeConfig?: { provider?: unknown }): boolean {
  const kind = (runtimeConfig?.provider as { kind?: string } | undefined)?.kind;
  return kind === "custom" || kind === "custom_endpoint";
}
const SECRET_SETTING_KEY_RE = /(?:token|secret|api[_-]?key|auth|credential|password|cookie|session|gateway|modelProvider|selectedAuthType)/i;
function isRegularFile(p: string): boolean {
  const st = lstatIfExists(p);
  return Boolean(st && st.isFile() && !st.isSymbolicLink());
}

export function writePrivateFileAtomic(dst: string, content: string | Buffer, platform: NodeJS.Platform): void {
  if (lstatIfExists(dst)?.isSymbolicLink()) return;
  const tmp = join(dirname(dst), `.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    if (platform !== "win32") { try { chmodSync(tmp, 0o600); } catch {} }
    renameSync(tmp, dst);
    if (platform !== "win32") { try { chmodSync(dst, 0o600); } catch {} }
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

const copyPrivateFile = (src: string, dst: string, platform: NodeJS.Platform): void => {
  if (isRegularFile(src)) { try { writePrivateFileAtomic(dst, readFileSync(src), platform); } catch {} }
};

export function assertAgyIsolationSupported(getAgyVersion?: () => string | null): void {
  if (!getAgyVersion) return;
  const version = getAgyVersion();
  if (!version || !isAgyVersionAtLeast(version, MIN_AGY_ACCOUNT_VERSION)) {
    throw new AccountStoreError("AGY_VERSION_UNSUPPORTED", `Antigravity multi-account requires agy >= ${MIN_AGY_ACCOUNT_VERSION.join(".")}`);
  }
}

const CLAUDE_ISOLATION_STRIP_KEYS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
  "CLAUDE_CODE_CUSTOM_OAUTH_URL",
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
];
const CODEX_ISOLATION_STRIP_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_API_KEY",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
];
const AGY_ISOLATION_STRIP_KEYS = [
  "AGY_ENABLE_SHARED_SERVER",
  "AGY_ADC_AUTH",
  "AGY_ACP_ENABLE_GATEWAY_AUTH",
  "AGY_LLM_GATEWAY_URL",
  "AGY_APP_DATA_DIR",
  "AGY_GEMINI_DIR",
  "GEMINI_API_KEY",
  "GEMINI_DIR",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "GOOGLE_GEMINI_BASE_URL",
];
const AGY_ISOLATION_STRIP_PREFIXES = ["ANTIGRAVITY_", "JETSKI_", "GOOGLE_CLOUD_", "GCLOUD_"];

export function buildPoolIsolationEnv(
  pool: AccountPool,
  homeDir: string,
  opts: { mode?: "launch" | "probe" | "login"; platform?: NodeJS.Platform } = {},
): { env: Record<string, string>; stripKeys: string[]; stripPrefixes?: string[] } {
  const mode = opts.mode ?? "launch";
  const platform = opts.platform ?? process.platform;
  if (pool === "claude") {
    return {
      env: { CLAUDE_CONFIG_DIR: homeDir },
      stripKeys: mode === "login" ? [...CLAUDE_ISOLATION_STRIP_KEYS, "BROWSER"] : [...CLAUDE_ISOLATION_STRIP_KEYS],
    };
  }
  if (pool === "codex") return { env: { CODEX_HOME: homeDir }, stripKeys: [...CODEX_ISOLATION_STRIP_KEYS] };
  if (pool === "devin") {
    const dataDir = join(homeDir, "data");
    const stateDir = join(homeDir, "state");
    return {
      env: {
        ...(platform === "win32" ? { APPDATA: dataDir } : {}),
        XDG_DATA_HOME: dataDir,
        XDG_STATE_HOME: stateDir,
        ...(mode === "login" ? { XDG_CONFIG_HOME: join(homeDir, "config"), XDG_CACHE_HOME: join(homeDir, "cache") } : {}),
      },
      stripKeys: ["WINDSURF_API_KEY", "DEVIN_HOME"],
    };
  }
  if (pool === "opencode") {
    const dataDir = join(homeDir, "data");
    const stateDir = join(homeDir, "state");
    return {
      env: {
        XDG_DATA_HOME: dataDir,
        XDG_STATE_HOME: stateDir,
        OPENCODE_DB: "opencode.db",
        OPENCODE_AUTH_CONTENT: "",
        ...(mode === "login" ? {
          XDG_CONFIG_HOME: join(homeDir, "config"),
          XDG_CACHE_HOME: join(homeDir, "cache"),
          OPENCODE_CONFIG_DIR: join(homeDir, "config", "opencode"),
        } : {}),
      },
      stripKeys: ["OPENCODE_API_KEY"],
    };
  }
  return {
    env: {
      GEMINI_HOME: homeDir,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      ...(mode === "login" ? { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } : {}),
    },
    stripKeys: mode === "login" ? [...AGY_ISOLATION_STRIP_KEYS, "BROWSER"] : [...AGY_ISOLATION_STRIP_KEYS],
    stripPrefixes: [...AGY_ISOLATION_STRIP_PREFIXES],
  };
}

export function linkClaudeUserExtras(hostHomeDir: string, targetDir: string, platform = process.platform): void {
  for (const sub of ["skills", "commands"]) {
    const src = join(hostHomeDir, ".claude", sub);
    const link = join(targetDir, sub);
    try { if (existsSync(src) && !lstatIfExists(link)) symlinkSync(src, link, platform === "win32" ? "junction" : "dir"); } catch {}
  }
}

export function mirrorCodexConfigToml(hostHomeDir: string, targetCodexHome: string, platform = process.platform): void {
  const src = join(hostHomeDir, ".codex", "config.toml");
  const raw = (isRegularFile(src) ? readFileSync(src, "utf8") : "").replace(/^\uFEFF/, "");
  const cleaned = raw.replace(/^\s*cli_auth_credentials_store\s*=.*(?:\r?\n|$)/gm, "");
  const body = `cli_auth_credentials_store = "file"\n${cleaned}`;
  const target = join(targetCodexHome, "config.toml");
  const targetStat = lstatIfExists(target);
  const canReuseTarget = Boolean(
    targetStat
    && !targetStat.isSymbolicLink()
    && targetStat.isFile()
    && (platform === "win32" || (Number(targetStat.mode) & 0o777) === 0o600),
  );
  if (canReuseTarget) {
    try {
      if (readFileSync(target, "utf8") === body) return;
    } catch {}
  } else if (!targetStat) {
    mkdirSync(targetCodexHome, { recursive: true, mode: 0o700 });
  }
  try { writePrivateFileAtomic(target, body, platform); } catch {}
}

function scrubSettings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubSettings);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!SECRET_SETTING_KEY_RE.test(k)) out[k] = scrubSettings(v);
  }
  return out;
}

export function seedAgyNonSecretConfig(hostHomeDir: string, targetGeminiHome: string, platform = process.platform): void {
  const hostGemini = join(hostHomeDir, ".gemini");
  const targetCliDir = join(targetGeminiHome, "antigravity-cli");
  mkdirSync(targetCliDir, { recursive: true, mode: 0o700 });
  copyPrivateFile(join(hostGemini, "AGENTS.md"), join(targetGeminiHome, "AGENTS.md"), platform);
  copyPrivateFile(join(hostGemini, "antigravity-cli", "installation_id"), join(targetCliDir, "installation_id"), platform);
  const copyScrubbedJson = (src: string, dst: string) => {
    if (!isRegularFile(src)) return;
    try {
      const scrubbed = scrubSettings(JSON.parse(readFileSync(src, "utf8")));
      writePrivateFileAtomic(dst, JSON.stringify(scrubbed, null, 2) + "\n", platform);
    } catch {}
  };
  copyScrubbedJson(join(hostGemini, "settings.json"), join(targetGeminiHome, "settings.json"));
  copyScrubbedJson(join(hostGemini, "antigravity-cli", "settings.json"), join(targetCliDir, "settings.json"));
}

export function stripEnvKeysCaseInsensitive(
  env: Record<string, string | undefined>,
  keys: readonly string[],
  prefixes: readonly string[] = [],
): void {
  if (keys.length === 0 && prefixes.length === 0) return;
  const targets = new Set(keys.map((k) => k.toUpperCase()));
  const upperPrefixes = prefixes.map((p) => p.toUpperCase());
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (targets.has(upper) || upperPrefixes.some((p) => upper.startsWith(p))) delete env[key];
  }
}

export function applyAccountEnvToBase(
  baseEnv: NodeJS.ProcessEnv,
  patch: Pick<AccountEnvPatch, "env" | "stripKeys" | "stripPrefixes">,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  stripEnvKeysCaseInsensitive(next, [...patch.stripKeys, ...Object.keys(patch.env)], patch.stripPrefixes);
  return Object.assign(next, patch.env);
}

function readEnvValueCaseInsensitive(
  env: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!env) return undefined;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== upper || value === undefined) continue;
    const trimmed = value.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}

function readEnvAcrossLayers(
  name: string,
  baseEnv?: Readonly<Record<string, string | undefined>>,
  userEnv?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return readEnvValueCaseInsensitive(userEnv, name) ?? readEnvValueCaseInsensitive(baseEnv, name);
}

function hasExplicitAgyHomeOrAppDataEnv(
  baseEnv?: Readonly<Record<string, string | undefined>>,
  userEnv?: Readonly<Record<string, string | undefined>>,
): boolean {
  return AGY_EXPLICIT_HOME_ENV_KEYS.some((key) => Boolean(readEnvAcrossLayers(key, baseEnv, userEnv)));
}

function isHeadlessLinuxNoKeyring(
  platform: NodeJS.Platform,
  baseEnv?: Readonly<Record<string, string | undefined>>,
  userEnv?: Readonly<Record<string, string | undefined>>,
): boolean {
  if (platform !== "linux") return false;
  return !readEnvAcrossLayers("DISPLAY", baseEnv, userEnv)
    && !readEnvAcrossLayers("WAYLAND_DISPLAY", baseEnv, userEnv)
    && !readEnvAcrossLayers("DBUS_SESSION_BUS_ADDRESS", baseEnv, userEnv);
}

function hasAgyFileStoreTokens(hostGeminiDir: string): boolean {
  try {
    if (lstatIfExists(hostGeminiDir)?.isSymbolicLink()) return true;
    const hostCliDir = join(hostGeminiDir, "antigravity-cli");
    const cliStat = lstatIfExists(hostCliDir);
    if (!cliStat) return false;
    if (cliStat.isSymbolicLink() || !cliStat.isDirectory()) return true;
    return readdirSync(hostCliDir).some((entry) => entry.toLowerCase().startsWith("antigravity-oauth-token"));
  } catch {
    return true;
  }
}

export function computeDefaultAgyAppDataDir(
  hostGeminiDir: string,
  alookDataDir: string,
  platform: NodeJS.Platform = process.platform,
): { appDataDir: string; slotDir: string; fallback: boolean } {
  const useWin32 = platform === "win32"
    || /^[A-Za-z]:[\\/]/.test(hostGeminiDir)
    || /^[A-Za-z]:[\\/]/.test(alookDataDir);
  const pathApi = useWin32 ? win32 : posix;
  const slotAbsDir = pathApi.join(alookDataDir, "runtime-homes", "agy", "default");
  const rel = pathApi.relative(hostGeminiDir, slotAbsDir);
  if (!rel || rel === "." || pathApi.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
    return {
      appDataDir: AGY_DEFAULT_FALLBACK_APP_DATA_DIR,
      slotDir: pathApi.join(hostGeminiDir, "sessions", "alook-default"),
      fallback: true,
    };
  }
  return {
    appDataDir: rel.replaceAll("\\", "/"),
    slotDir: slotAbsDir,
    fallback: false,
  };
}

function seedAgyDefaultSlotConfig(
  hostGeminiDir: string,
  slotDir: string,
  baseBoundary: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    if (!isSafeContainedPath(baseBoundary, slotDir)) return false;
    mkdirSync(slotDir, { recursive: true, mode: 0o700 });
    if (platform !== "win32") { try { chmodSync(slotDir, 0o700); } catch {} }
    if (lstatIfExists(slotDir)?.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const hostCliDir = join(hostGeminiDir, "antigravity-cli");
  try {
    if (lstatIfExists(hostGeminiDir)?.isSymbolicLink()) return true;
    const cliStat = lstatIfExists(hostCliDir);
    if (!cliStat || cliStat.isSymbolicLink() || !cliStat.isDirectory()) return true;
  } catch {
    return true;
  }
  for (const name of AGY_DEFAULT_LINK_DIRS) {
    const src = join(hostCliDir, name);
    const dst = join(slotDir, name);
    try {
      if (lstatIfExists(dst)) continue;
      const st = lstatIfExists(src);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
      symlinkSync(src, dst, platform === "win32" ? "junction" : "dir");
    } catch {}
  }
  for (const name of AGY_DEFAULT_LINK_FILES) {
    const src = join(hostCliDir, name);
    const dst = join(slotDir, name);
    try {
      if (lstatIfExists(dst)) continue;
      const st = lstatIfExists(src);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_AGY_DEFAULT_CONFIG_BYTES) continue;
      try {
        symlinkSync(src, dst, "file");
      } catch {
        if (platform === "win32") {
          try { writePrivateFileAtomic(dst, readFileSync(src), platform); } catch {}
        }
      }
    } catch {}
  }
  return true;
}

export function resolveAgyDefaultEnvPatch(options: {
  hostHomeDir: string;
  alookDataDir: string;
  platform?: NodeJS.Platform;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  userEnv?: Readonly<Record<string, string | undefined>>;
}): AccountEnvPatch {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.baseEnv ?? process.env;
  const userEnv = options.userEnv;
  const empty: AccountEnvPatch = { pool: "agy", accountId: null, env: {}, stripKeys: [] };
  if (hasExplicitAgyHomeOrAppDataEnv(baseEnv, userEnv)) return empty;
  const forceFileStorage = readEnvAcrossLayers("AGY_CLI_FORCE_FILE_TOKEN_STORAGE", baseEnv, userEnv);
  if (forceFileStorage && TRUTHY_ENV_FLAG_RE.test(forceFileStorage)) return empty;
  if (isHeadlessLinuxNoKeyring(platform, baseEnv, userEnv)) return empty;
  const hostGeminiDir = join(options.hostHomeDir, ".gemini");
  if (hasAgyFileStoreTokens(hostGeminiDir)) return empty;
  const { appDataDir, slotDir, fallback } = computeDefaultAgyAppDataDir(
    hostGeminiDir,
    options.alookDataDir,
    platform,
  );
  const baseBoundary = fallback ? hostGeminiDir : options.alookDataDir;
  if (!seedAgyDefaultSlotConfig(hostGeminiDir, slotDir, baseBoundary, platform)) return empty;
  return {
    pool: "agy",
    accountId: null,
    sessionScope: AGY_DEFAULT_ISOLATED_SESSION_SCOPE,
    env: { AGY_APP_DATA_DIR: appDataDir },
    stripKeys: [],
  };
}

export function resolveAccountEnvPatch(
  store: AccountStore,
  backend: BuiltinBackendId,
  options: {
    hasCustomEndpoint?: boolean;
    hostHomeDir?: string;
    alookDataDir?: string;
    platform?: NodeJS.Platform;
    getAgyVersion?: () => string | null;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    userEnv?: Readonly<Record<string, string | undefined>>;
  } = {},
): AccountEnvPatch {
  const pool = backendToAccountPool(backend);
  if (!pool) return { pool: null, accountId: null, env: {}, stripKeys: [] };
  if (pool === "claude" && options.hasCustomEndpoint) {
    return { pool, accountId: null, env: {}, stripKeys: [] };
  }
  const active = store.getActiveAccount(pool);
  const hostHome = options.hostHomeDir ?? store.hostHomeDir;
  const platform = options.platform ?? process.platform;
  if (!active.accountId || !active.homeDir) {
    if (pool === "agy") {
      return resolveAgyDefaultEnvPatch({
        hostHomeDir: hostHome,
        alookDataDir: options.alookDataDir ?? store.alookDataDir,
        platform,
        baseEnv: options.baseEnv,
        userEnv: options.userEnv,
      });
    }
    return { pool, accountId: null, env: {}, stripKeys: [] };
  }
  if (pool === "claude") {
    mkdirSync(active.homeDir, { recursive: true, mode: 0o700 });
    linkClaudeUserExtras(hostHome, active.homeDir, platform);
  } else if (pool === "codex") {
    mirrorCodexConfigToml(hostHome, active.homeDir, platform);
  } else if (pool === "agy") {
    assertAgyIsolationSupported(options.getAgyVersion);
  } else {
    mkdirSync(join(active.homeDir, "data"), { recursive: true, mode: 0o700 });
    mkdirSync(join(active.homeDir, "state"), { recursive: true, mode: 0o700 });
  }
  return { pool, accountId: active.accountId, ...buildPoolIsolationEnv(pool, active.homeDir, { mode: "launch", platform }) };
}

export const createAccountEnvResolver = (
  store: AccountStore,
  options: {
    hostHomeDir?: string;
    alookDataDir?: string;
    platform?: NodeJS.Platform;
    getAgyVersion?: () => string | null;
    baseEnv?: Readonly<Record<string, string | undefined>>;
  } = {},
): ResolveAccountEnvFn => (backend, launchOpts) =>
  resolveAccountEnvPatch(store, backend, {
    ...options,
    ...(launchOpts?.baseEnv !== undefined ? { baseEnv: launchOpts.baseEnv } : {}),
    hasCustomEndpoint: launchOpts?.hasCustomEndpoint,
    userEnv: launchOpts?.userEnv,
  });

export type ActiveAccountIdForFn = (
  backendId: BuiltinBackendId,
  options?: { hasCustomEndpoint?: boolean },
) => string | null;

export function usesManagedAccountPool(
  backendId: string | undefined,
  targets: ReadonlySet<string>,
  runtimeConfig?: { provider?: unknown } | null,
  hasCustomEndpoint?: boolean,
): boolean {
  if (!backendId || !targets.has(backendId)) return false;
  return !(backendId === "claude" && (hasCustomEndpoint ?? hasCustomEndpointProvider(runtimeConfig ?? undefined)));
}

export type ActiveSessionScopeForFn = (
  backendId: BuiltinBackendId,
  options?: { hasCustomEndpoint?: boolean; userEnv?: Readonly<Record<string, string | undefined>> },
) => string | undefined;

export function tryActiveAccountId(
  activeAccountIdFor: ActiveAccountIdForFn | undefined,
  backendId: BuiltinBackendId,
  hasCustomEndpoint: boolean,
): string | null | undefined {
  if (!activeAccountIdFor) return undefined;
  try {
    return activeAccountIdFor(backendId, { hasCustomEndpoint });
  } catch {
    return undefined;
  }
}

export function tryActiveSessionScope(
  activeSessionScopeFor: ActiveSessionScopeForFn | undefined,
  backendId: BuiltinBackendId,
  options: { hasCustomEndpoint?: boolean; userEnv?: Readonly<Record<string, string | undefined>> },
): { ok: true; scope: string | undefined } | { ok: false } {
  if (!activeSessionScopeFor) return { ok: false };
  try {
    return { ok: true, scope: activeSessionScopeFor(backendId, options) };
  } catch {
    return { ok: false };
  }
}

export function isSessionAccountMismatch(
  recordedOwner: { sessionId?: string; accountId?: string | null; sessionScope?: string } | undefined,
  candidateSessionId: string,
  activeAccountId: string | null,
  activeSessionScope?: string,
): boolean {
  if (!recordedOwner || recordedOwner.accountId === undefined) {
    return activeAccountId !== null || activeSessionScope !== undefined;
  }
  return (recordedOwner.sessionId !== undefined && recordedOwner.sessionId !== candidateSessionId)
    || recordedOwner.accountId !== activeAccountId
    || recordedOwner.sessionScope !== activeSessionScope;
}

export interface RolloverTimerSlot {
  timer: ReturnType<typeof setTimeout>;
  deadlineAt: number;
}

export function clearRolloverTimer(slot: RolloverTimerSlot | null | undefined): void {
  if (slot) clearTimeout(slot.timer);
}

export function scheduleRolloverTimer(params: {
  existing: RolloverTimerSlot | null | undefined;
  baseGraceMs: number;
  nowMs: number;
  options?: RolloverBackendSessionsOptions;
  onTimeout: () => void;
  onInterrupt?: () => unknown;
}): RolloverTimerSlot {
  const defaultDelay = params.options?.immediate
    ? Math.min(params.baseGraceMs, ACCOUNT_ROLLOVER_IMMEDIATE_GRACE_MS)
    : params.baseGraceMs;
  const delayMs = Math.max(0, params.options?.graceMs ?? defaultDelay);
  const deadlineAt = params.nowMs + delayMs;
  let slot = params.existing ?? null;
  if (!slot || deadlineAt < slot.deadlineAt) {
    clearRolloverTimer(slot);
    const timer = setTimeout(params.onTimeout, clampTimeoutMs(delayMs));
    timer.unref?.();
    slot = { timer, deadlineAt };
  }
  if (params.options?.immediate && params.onInterrupt) {
    try {
      void Promise.resolve(params.onInterrupt()).catch(() => {});
    } catch {}
  }
  return slot;
}

export function pinLaunchAccountEnv(params: {
  backendId: BuiltinBackendId;
  hasCustomEndpoint: boolean;
  userEnv?: Readonly<Record<string, string | undefined>>;
  resolveAccountEnv?: ResolveAccountEnvFn;
  activeAccountIdFor?: ActiveAccountIdForFn;
}): { accountId: string | null; sessionScope?: string; hasError: boolean; resolveAccountEnv?: ResolveAccountEnvFn } {
  const opts = {
    hasCustomEndpoint: params.hasCustomEndpoint,
    ...(params.userEnv ? { userEnv: params.userEnv } : {}),
  };
  try {
    if (params.resolveAccountEnv) {
      const patch = params.resolveAccountEnv(params.backendId, opts);
      return {
        accountId: patch.accountId,
        ...(patch.sessionScope !== undefined ? { sessionScope: patch.sessionScope } : {}),
        hasError: false,
        resolveAccountEnv: () => patch,
      };
    }
    if (params.activeAccountIdFor) {
      return { accountId: params.activeAccountIdFor(params.backendId, opts), hasError: false };
    }
    return { accountId: null, hasError: false };
  } catch (err) {
    if (err instanceof AccountStoreError) {
      return { accountId: null, hasError: true, resolveAccountEnv: () => { throw err; } };
    }
    if (!params.resolveAccountEnv) {
      return { accountId: null, hasError: true };
    }
    throw err;
  }
}
