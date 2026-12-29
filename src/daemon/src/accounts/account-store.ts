import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { BuiltinBackendId, ProviderQuotaObservation } from "@alook/agent-driver";
import { claudeKeychainServiceName, scrubbedProbeEnv } from "@alook/agent-driver/host";
import { resolveMachineAccountPoolId, type MachineAccountPoolId } from "@alook/shared";
import { z } from "zod";

const execFileAsync = promisify(execFile);
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_WIN_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MARKER_FILE = ".alook-account";
export const MAX_ACCOUNTS = 32;
const MAX_LABEL_LEN = 64;
const MAX_VERIFIED_HOME_CACHE = 256;

export type AccountPool = MachineAccountPoolId;
export const ACCOUNT_POOLS: readonly AccountPool[] = ["claude", "codex", "agy", "devin", "opencode"] as const;
export const DEFAULT_ACCOUNT_ID = "default";
export const backendToAccountPool = (backend: string | undefined): AccountPool | null =>
  backend ? resolveMachineAccountPoolId(backend) : null;
export const poolToBackends = (pool: AccountPool): readonly BuiltinBackendId[] => {
  switch (pool) {
    case "claude": return ["claude"];
    case "codex": return ["codex-cli", "codex-app"];
    case "agy": return ["agy"];
    case "devin": return ["devin"];
    case "opencode": return ["opencode"];
  }
};

interface PersistedAccountEntry {
  id: string; label: string; email?: string; order: number; createdAt: string; signedOutAt?: string; cooldownUntil?: string;
}
export interface PersistedPoolState {
  revision: number; activeAccountId: string | null; autoSwitchEnabled: boolean; switchThresholdPercent: number;
  defaultOrder?: number; defaultCooldownUntil?: string; accounts: PersistedAccountEntry[];
}
export type ManagedAccountView = Omit<PersistedAccountEntry, "createdAt"> & { isDefault: boolean; active: boolean; createdAt?: string };
export interface AccountEnvPatch {
  readonly pool: AccountPool | null;
  readonly accountId: string | null;
  readonly sessionScope?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stripKeys: readonly string[];
  readonly stripPrefixes?: readonly string[];
}
export type ResolveAccountEnvFn = (
  backend: BuiltinBackendId,
  options?: {
    hasCustomEndpoint?: boolean;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    userEnv?: Readonly<Record<string, string | undefined>>;
  },
) => AccountEnvPatch;
export type AccountSwitchReason = "manual" | "auto_threshold" | "auto_rate_limit";
export interface CachedAccountQuota {
  observation: ProviderQuotaObservation | null; minRemainingPercent: number | null; earliestResetAt: string | null; fetchedAt: number;
}
export class AccountStoreError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AccountStoreError";
  }
}

const nonEmptyStr = z.string().transform((s) => s.trim()).pipe(z.string().min(1));
const RawAccountSchema = z.looseObject({
  id: z.string(), label: nonEmptyStr.optional(), email: nonEmptyStr.optional(),
  order: z.number().int().optional(), createdAt: z.string().optional(),
  signedOutAt: nonEmptyStr.optional(), cooldownUntil: nonEmptyStr.optional(),
});
const RawStateSchema = z.looseObject({
  revision: z.number().int().min(0).default(0), activeAccountId: z.string().nullable().default(null),
  autoSwitchEnabled: z.boolean().default(false), switchThresholdPercent: z.number().int().min(1).max(50).default(5),
  defaultOrder: z.number().int().default(0), defaultCooldownUntil: nonEmptyStr.optional(),
  accounts: z.array(z.unknown()).default([]),
});
const defaultState = (): PersistedPoolState => ({
  revision: 0, activeAccountId: null, autoSwitchEnabled: false, switchThresholdPercent: 5, defaultOrder: 0, accounts: [],
});

export function lstatIfExists(filePath: string): ReturnType<typeof lstatSync> | null {
  try { return lstatSync(filePath); }
  catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

export function resolveNearestRealpath(targetPath: string): string {
  let cur = resolve(targetPath);
  const tail: string[] = [];
  for (;;) {
    try { return tail.length ? join(realpathSync.native(cur), ...tail.reverse()) : realpathSync.native(cur); }
    catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(targetPath);
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

export function isSafeContainedPath(baseDir: string, targetPath: string): boolean {
  try {
    const base = resolve(baseDir);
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
  } catch {
    return false;
  }
}

const isWithin = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};
const isValidManagedId = (id: string): boolean => id !== DEFAULT_ACCOUNT_ID && ACCOUNT_ID_RE.test(id) && !RESERVED_WIN_NAME_RE.test(id);
function normalizeLabel(raw: string): string {
  const trimmed = raw.trim().replace(/[\r\n\t]+/g, " ");
  if (!trimmed || trimmed.length > MAX_LABEL_LEN) throw new AccountStoreError("INVALID_LABEL", `Account label must be 1..${MAX_LABEL_LEN} characters`);
  return trimmed;
}

function lstatBigIntIfExists(filePath: string) {
  try { return lstatSync(filePath, { bigint: true }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

function statSignature(stat: ReturnType<typeof lstatBigIntIfExists>): string | null {
  if (!stat) return "missing";
  if (stat.isSymbolicLink()) return null;
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function pathChainSignature(paths: readonly string[]): string | null {
  const parts: string[] = [];
  for (const p of paths) {
    const sig = statSignature(lstatBigIntIfExists(p));
    if (!sig) return null;
    parts.push(sig);
  }
  return parts.join("|");
}

function clonePoolState(state: PersistedPoolState): PersistedPoolState {
  return { ...state, accounts: state.accounts.map((a) => ({ ...a })) };
}

export class AccountStore {
  readonly accountsDir: string;
  readonly alookDataDir: string;
  readonly hostHomeDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly deleteKeychain: (serviceName: string) => Promise<void> | void;
  private readonly stateCache = new Map<AccountPool, { sig: string; state: PersistedPoolState }>();
  private readonly verifiedHomeCache = new Map<string, string>();

  constructor(opts: {
    alookHome?: string; accountsDir?: string; hostHomeDir?: string;
    platform?: NodeJS.Platform; now?: () => number;
    deleteClaudeKeychainItem?: (serviceName: string) => Promise<void> | void;
  } = {}) {
    this.hostHomeDir = resolve(opts.hostHomeDir ?? homedir());
    const explicitAlookHome = opts.alookHome?.trim();
    const alookHome = explicitAlookHome || process.env.ALOOK_HOME?.trim() || join(this.hostHomeDir, ".alook");
    this.accountsDir = resolve(opts.accountsDir?.trim() || join(alookHome, "accounts"));
    this.alookDataDir = explicitAlookHome ? resolve(explicitAlookHome) : dirname(this.accountsDir);
    this.platform = opts.platform ?? process.platform;
    this.now = opts.now ?? (() => Date.now());
    this.deleteKeychain = opts.deleteClaudeKeychainItem ?? (async (service) => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await execFileAsync("security", ["delete-generic-password", "-s", service], { timeout: 3_000, env: scrubbedProbeEnv() });
        } catch {
          break;
        }
      }
    });
  }

  private chmod(p: string, mode: number): void { if (this.platform !== "win32") { try { chmodSync(p, mode); } catch {} } }

  private assertSafePath(baseDir: string, targetPath: string): void {
    const base = resolve(baseDir);
    const target = resolve(targetPath);
    if (base !== target && !isWithin(base, target)) throw new AccountStoreError("UNSAFE_PATH", "Path escapes managed accounts directory");
    if (lstatIfExists(base)?.isSymbolicLink()) throw new AccountStoreError("UNSAFE_PATH", "Symlink not permitted in managed accounts directory");
    let cur = base;
    for (const seg of relative(base, target).split(sep).filter(Boolean)) {
      cur = join(cur, seg);
      if (lstatIfExists(cur)?.isSymbolicLink()) throw new AccountStoreError("UNSAFE_PATH", "Symlink escape rejected in managed accounts directory");
    }
    const rb = resolveNearestRealpath(base);
    const rt = resolveNearestRealpath(target);
    if (rb !== rt && !isWithin(rb, rt)) throw new AccountStoreError("UNSAFE_PATH", "Resolved path escapes managed accounts directory");
    for (const sub of [
      ".claude", ".codex", ".gemini",
      join(".local", "share", "devin"), join(".local", "share", "opencode"),
      join("AppData", "Roaming", "devin"), join("AppData", "Roaming", "opencode"),
    ]) {
      const nat = resolve(join(this.hostHomeDir, sub));
      const rnat = resolveNearestRealpath(nat);
      if (target === nat || isWithin(target, nat) || isWithin(nat, target) || rt === rnat || isWithin(rt, rnat) || isWithin(rnat, rt)) {
        throw new AccountStoreError("UNSAFE_PATH", "Managed account path overlaps native runtime directory");
      }
    }
  }

  private ensureDir(dirPath: string): void {
    this.assertSafePath(this.accountsDir, dirPath);
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    let cur = this.accountsDir;
    this.chmod(cur, 0o700);
    for (const seg of relative(this.accountsDir, resolve(dirPath)).split(sep).filter(Boolean)) {
      cur = join(cur, seg);
      if (lstatIfExists(cur)?.isSymbolicLink()) throw new AccountStoreError("UNSAFE_PATH", "Symlink not permitted in managed accounts directory");
      this.chmod(cur, 0o700);
    }
  }

  private writeAtomic(filePath: string, content: string): void {
    const dir = dirname(filePath);
    this.ensureDir(dir);
    if (lstatIfExists(filePath)?.isSymbolicLink()) throw new AccountStoreError("UNSAFE_PATH", "Refusing to overwrite symlink");
    const tmp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
      this.chmod(tmp, 0o600);
      renameSync(tmp, filePath);
      this.chmod(filePath, 0o600);
    } catch (err) {
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  private verifyMarker(pool: AccountPool, accountId: string, dir: string): void {
    const stat = lstatIfExists(join(dir, MARKER_FILE));
    if (!stat) throw new AccountStoreError("OWNERSHIP_MARKER_INVALID", "Missing managed account ownership marker");
    if (stat.isSymbolicLink()) throw new AccountStoreError("UNSAFE_PATH", "Ownership marker cannot be a symlink");
    let parsed: { version?: unknown; pool?: unknown; accountId?: unknown };
    try { parsed = JSON.parse(readFileSync(join(dir, MARKER_FILE), "utf8")) as typeof parsed; }
    catch { throw new AccountStoreError("OWNERSHIP_MARKER_INVALID", "Corrupt managed account ownership marker"); }
    if (parsed.version !== 1 || parsed.pool !== pool || parsed.accountId !== accountId) {
      throw new AccountStoreError("OWNERSHIP_MARKER_INVALID", "Managed account ownership marker mismatch");
    }
  }

  accountDir(pool: AccountPool, accountId: string): string {
    if (!isValidManagedId(accountId)) throw new AccountStoreError("INVALID_REQUEST", "Invalid managed account identifier");
    const dir = join(this.accountsDir, pool, accountId);
    this.assertSafePath(this.accountsDir, dir);
    return dir;
  }

  accountHomeDir(pool: AccountPool, accountId: string): string {
    if (!isValidManagedId(accountId)) throw new AccountStoreError("INVALID_REQUEST", "Invalid managed account identifier");
    const poolDir = join(this.accountsDir, pool);
    const dir = join(poolDir, accountId);
    const home = join(dir, "home");
    const sig = pathChainSignature([this.accountsDir, poolDir, dir, home]);
    if (sig && !sig.includes("missing") && this.verifiedHomeCache.get(home) === sig) return home;
    this.assertSafePath(this.accountsDir, dir);
    this.assertSafePath(this.accountsDir, home);
    if (sig && !sig.includes("missing")) {
      if (!this.verifiedHomeCache.has(home) && this.verifiedHomeCache.size >= MAX_VERIFIED_HOME_CACHE) {
        const oldest = this.verifiedHomeCache.keys().next().value;
        if (oldest !== undefined) this.verifiedHomeCache.delete(oldest);
      }
      this.verifiedHomeCache.set(home, sig);
    }
    return home;
  }

  generateAccountId(): string { return `acc_${randomBytes(6).toString("hex")}`; }

  prepareAccountDir(pool: AccountPool, accountId: string): { accountDir: string; homeDir: string } {
    const dir = this.accountDir(pool, accountId);
    this.ensureDir(dir);
    const markerPath = join(dir, MARKER_FILE);
    if (lstatIfExists(markerPath)) this.verifyMarker(pool, accountId, dir);
    else this.writeAtomic(markerPath, JSON.stringify({ version: 1, pool, accountId, createdAt: new Date(this.now()).toISOString() }, null, 2) + "\n");
    const homeDir = this.accountHomeDir(pool, accountId);
    this.ensureDir(homeDir);
    return { accountDir: dir, homeDir };
  }

  createStagingDir(pool: AccountPool): string {
    const stagingDir = join(this.accountsDir, pool, `.login-${randomBytes(8).toString("hex")}`);
    this.ensureDir(stagingDir);
    return stagingDir;
  }

  promoteStagingDir(pool: AccountPool, stagingDir: string, accountId: string): string {
    this.assertSafePath(join(this.accountsDir, pool), stagingDir);
    const { accountDir, homeDir } = this.prepareAccountDir(pool, accountId);
    this.verifyMarker(pool, accountId, accountDir);
    if (lstatIfExists(homeDir)) {
      this.assertSafePath(accountDir, homeDir);
      rmSync(homeDir, { recursive: true, force: true });
    }
    renameSync(stagingDir, homeDir);
    this.chmod(homeDir, 0o700);
    this.verifiedHomeCache.delete(homeDir);
    return homeDir;
  }

  removeAccountDirUnsafe(pool: AccountPool, accountId: string): void {
    const dir = this.accountDir(pool, accountId);
    this.verifiedHomeCache.delete(join(dir, "home"));
    if (!lstatIfExists(dir)) return;
    this.verifyMarker(pool, accountId, dir);
    rmSync(dir, { recursive: true, force: true });
  }

  getState(pool: AccountPool): PersistedPoolState {
    const poolDir = join(this.accountsDir, pool);
    const filePath = join(poolDir, "state.json");
    const baseSig = pathChainSignature([this.accountsDir, poolDir]);
    const fileStat = lstatBigIntIfExists(filePath);
    const fileSig = statSignature(fileStat);
    const sig = baseSig && fileSig ? `${baseSig}|${fileSig}` : null;
    if (sig) {
      const cached = this.stateCache.get(pool);
      if (cached && cached.sig === sig) return clonePoolState(cached.state);
    }
    this.assertSafePath(this.accountsDir, filePath);
    const cacheAndReturn = (state: PersistedPoolState): PersistedPoolState => {
      if (sig) this.stateCache.set(pool, { sig, state });
      return clonePoolState(state);
    };
    if (!fileStat) return cacheAndReturn(defaultState());
    let parsed: z.infer<typeof RawStateSchema>;
    try {
      const res = RawStateSchema.safeParse(JSON.parse(readFileSync(filePath, "utf8")));
      if (!res.success) return defaultState();
      parsed = res.data;
    } catch {
      return defaultState();
    }
    const accounts: PersistedAccountEntry[] = parsed.accounts.flatMap((item, idx) => {
      const r = RawAccountSchema.safeParse(item);
      if (!r.success || !isValidManagedId(r.data.id)) return [];
      const d = r.data;
      return [{
        id: d.id, label: (d.label ?? d.id).slice(0, MAX_LABEL_LEN), order: d.order ?? idx + 1,
        createdAt: d.createdAt ?? new Date(this.now()).toISOString(),
        ...(d.email ? { email: d.email } : {}), ...(d.signedOutAt ? { signedOutAt: d.signedOutAt } : {}),
        ...(d.cooldownUntil ? { cooldownUntil: d.cooldownUntil } : {}),
      }];
    });
    return cacheAndReturn({
      revision: parsed.revision, autoSwitchEnabled: parsed.autoSwitchEnabled,
      switchThresholdPercent: parsed.switchThresholdPercent, defaultOrder: parsed.defaultOrder,
      activeAccountId: parsed.activeAccountId && accounts.some((a) => a.id === parsed.activeAccountId) ? parsed.activeAccountId : null,
      ...(parsed.defaultCooldownUntil ? { defaultCooldownUntil: parsed.defaultCooldownUntil } : {}),
      accounts,
    });
  }

  readAllPools(): { revision: number; states: Record<AccountPool, PersistedPoolState> } {
    const states = {
      claude: this.getState("claude"),
      codex: this.getState("codex"),
      agy: this.getState("agy"),
      devin: this.getState("devin"),
      opencode: this.getState("opencode"),
    };
    const revision = ACCOUNT_POOLS.reduce((sum, pool) => sum + states[pool].revision, 0);
    return { revision, states };
  }
  getRevision(): number { return this.readAllPools().revision; }
  getPoolRevision(pool: AccountPool): number { return this.getState(pool).revision; }

  private persist(pool: AccountPool, state: PersistedPoolState): PersistedPoolState {
    const filePath = join(this.accountsDir, pool, "state.json");
    this.assertSafePath(this.accountsDir, filePath);
    this.stateCache.delete(pool);
    this.writeAtomic(filePath, JSON.stringify(state, null, 2) + "\n");
    return state;
  }

  private mutate(pool: AccountPool, opts: { expectedRevision?: number; expectedPoolRevision?: number } | undefined, fn: (s: PersistedPoolState) => void): PersistedPoolState {
    if (opts?.expectedRevision !== undefined && this.getRevision() !== opts.expectedRevision) throw new AccountStoreError("ACCOUNTS_CONFLICT", "Account state changed concurrently");
    const state = this.getState(pool);
    if (opts?.expectedPoolRevision !== undefined && state.revision !== opts.expectedPoolRevision) throw new AccountStoreError("ACCOUNTS_CONFLICT", "Account pool state changed concurrently");
    fn(state);
    state.revision += 1;
    return this.persist(pool, state);
  }

  formatPoolView(pool: AccountPool, state: PersistedPoolState, globalRevision: number) {
    const accounts: ManagedAccountView[] = [
      { id: DEFAULT_ACCOUNT_ID, label: "Default", isDefault: true, active: state.activeAccountId === null, order: state.defaultOrder ?? 0, ...(state.defaultCooldownUntil ? { cooldownUntil: state.defaultCooldownUntil } : {}) },
      ...state.accounts.map((e) => ({ ...e, isDefault: false, active: state.activeAccountId === e.id })),
    ].sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id)));
    return { pool, revision: globalRevision, poolRevision: state.revision, activeAccountId: state.activeAccountId, autoSwitchEnabled: state.autoSwitchEnabled, switchThresholdPercent: state.switchThresholdPercent, accounts };
  }

  list(pool: AccountPool) {
    const { revision, states } = this.readAllPools();
    return this.formatPoolView(pool, states[pool], revision);
  }

  getActiveAccount(pool: AccountPool): { accountId: string | null; homeDir: string | null } {
    const id = this.getState(pool).activeAccountId;
    return id ? { accountId: id, homeDir: this.accountHomeDir(pool, id) } : { accountId: null, homeDir: null };
  }

  addOrUpdateAccount(pool: AccountPool, input: { id?: string; label?: string; email?: string }) {
    const id = input.id ?? this.generateAccountId();
    let account!: PersistedAccountEntry;
    let homeDir = "";
    const state = this.mutate(pool, undefined, (s) => {
      const existing = s.accounts.find((a) => a.id === id);
      if (!existing && s.accounts.length + 1 >= MAX_ACCOUNTS) throw new AccountStoreError("ACCOUNT_LIMIT_REACHED", `Maximum ${MAX_ACCOUNTS} accounts reached`);
      homeDir = this.prepareAccountDir(pool, id).homeDir;
      const label = normalizeLabel(input.label ?? existing?.label ?? input.email?.trim() ?? `Account ${s.accounts.length + 1}`);
      const email = input.email?.trim() || existing?.email;
      const order = existing ? existing.order : Math.max(s.defaultOrder ?? 0, ...s.accounts.map((a) => a.order)) + 1;
      account = { id, label, ...(email ? { email } : {}), order, createdAt: existing?.createdAt ?? new Date(this.now()).toISOString() };
      s.accounts = existing ? s.accounts.map((a) => (a.id === id ? account : a)) : [...s.accounts, account];
    });
    return { state, account, homeDir };
  }

  switchAccount(pool: AccountPool, rawId: string | null, opts?: { expectedRevision?: number; expectedPoolRevision?: number }): PersistedPoolState {
    return this.mutate(pool, opts, (s) => {
      const target = rawId === null || rawId === DEFAULT_ACCOUNT_ID ? null : rawId;
      if (target !== null && !s.accounts.some((a) => a.id === target)) throw new AccountStoreError("ACCOUNT_NOT_FOUND", "Account not found");
      s.activeAccountId = target;
    });
  }

  setPolicy(pool: AccountPool, policy: { autoSwitchEnabled?: boolean; switchThresholdPercent?: number }, opts?: { expectedRevision?: number }): PersistedPoolState {
    return this.mutate(pool, opts, (s) => {
      if (policy.autoSwitchEnabled !== undefined) s.autoSwitchEnabled = policy.autoSwitchEnabled;
      if (policy.switchThresholdPercent !== undefined) {
        if (!Number.isInteger(policy.switchThresholdPercent) || policy.switchThresholdPercent < 1 || policy.switchThresholdPercent > 50) {
          throw new AccountStoreError("INVALID_REQUEST", "switchThresholdPercent must be an integer 1..50");
        }
        s.switchThresholdPercent = policy.switchThresholdPercent;
      }
    });
  }

  reorder(pool: AccountPool, orderedIds: readonly string[], opts?: { expectedRevision?: number }): PersistedPoolState {
    return this.mutate(pool, opts, (s) => {
      const unique = new Set(orderedIds);
      const hasDef = unique.has(DEFAULT_ACCOUNT_ID);
      if (unique.size !== orderedIds.length || orderedIds.length !== s.accounts.length + (hasDef ? 1 : 0)) {
        throw new AccountStoreError("INVALID_REORDER", "Reorder list must contain every managed account exactly once");
      }
      const byId = new Map(s.accounts.map((a) => [a.id, a]));
      let nextOrder = hasDef ? 0 : 1;
      if (!hasDef) s.defaultOrder = 0;
      const next: PersistedAccountEntry[] = [];
      for (const id of orderedIds) {
        if (id === DEFAULT_ACCOUNT_ID) {
          s.defaultOrder = nextOrder++;
          continue;
        }
        const entry = byId.get(id);
        if (!entry) throw new AccountStoreError("INVALID_REORDER", "Unknown account in reorder list");
        next.push({ ...entry, order: nextOrder++ });
      }
      s.accounts = next;
    });
  }

  rename(pool: AccountPool, accountId: string, label: string, opts?: { expectedRevision?: number }): PersistedPoolState {
    if (accountId === DEFAULT_ACCOUNT_ID) throw new AccountStoreError("DEFAULT_ACCOUNT_PROTECTED", "Default account cannot be renamed");
    const cleaned = normalizeLabel(label);
    return this.mutate(pool, opts, (s) => {
      if (!s.accounts.some((a) => a.id === accountId)) throw new AccountStoreError("ACCOUNT_NOT_FOUND", "Account not found");
      s.accounts = s.accounts.map((a) => (a.id === accountId ? { ...a, label: cleaned } : a));
    });
  }

  async remove(pool: AccountPool, accountId: string, opts?: { expectedRevision?: number }): Promise<PersistedPoolState> {
    if (accountId === DEFAULT_ACCOUNT_ID) throw new AccountStoreError("DEFAULT_ACCOUNT_PROTECTED", "Default account cannot be removed");
    let keychainHome: string | null = null;
    const state = this.mutate(pool, opts, (s) => {
      if (!s.accounts.some((a) => a.id === accountId)) throw new AccountStoreError("ACCOUNT_NOT_FOUND", "Account not found");
      const homeDir = this.accountHomeDir(pool, accountId);
      this.removeAccountDirUnsafe(pool, accountId);
      if (pool === "claude") keychainHome = homeDir;
      s.accounts = s.accounts.filter((a) => a.id !== accountId);
      if (s.activeAccountId === accountId) s.activeAccountId = null;
    });
    if (keychainHome) await this.cleanupClaudeKeychain(keychainHome);
    return state;
  }

  markAccountStatus(pool: AccountPool, accountId: string | null, patch: { email?: string; signedOutAt?: string | null; cooldownUntil?: string | null }): PersistedPoolState {
    const state = this.getState(pool);
    if (accountId === null || accountId === DEFAULT_ACCOUNT_ID) {
      if (patch.cooldownUntil === null) delete state.defaultCooldownUntil;
      else if (patch.cooldownUntil !== undefined) state.defaultCooldownUntil = patch.cooldownUntil;
      return this.persist(pool, state);
    }
    let changed = false;
    state.accounts = state.accounts.map((e) => {
      if (e.id !== accountId) return e;
      changed = true;
      const next: PersistedAccountEntry = { ...e };
      if (patch.email?.trim()) next.email = patch.email.trim();
      if (patch.signedOutAt === null) delete next.signedOutAt;
      else if (patch.signedOutAt !== undefined) next.signedOutAt = patch.signedOutAt;
      if (patch.cooldownUntil === null) delete next.cooldownUntil;
      else if (patch.cooldownUntil !== undefined) next.cooldownUntil = patch.cooldownUntil;
      return next;
    });
    return changed ? this.persist(pool, state) : state;
  }

  async cleanupClaudeKeychain(homeDir: string): Promise<void> {
    if (this.platform === "darwin") { try { await this.deleteKeychain(claudeKeychainServiceName(homeDir)); } catch {} }
  }
}
