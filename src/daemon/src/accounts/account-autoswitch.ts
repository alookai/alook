import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { BuiltinBackendId, ProviderQuotaObservation } from "@alook/agent-driver";
import {
  classifyClaudeError,
  classifyDevinRateLimitError,
  readBuiltinProviderQuota,
  readCodexQuota,
  type QuotaReadOptions,
} from "@alook/agent-driver/host";
import { isReactiveOnlyAccountPool } from "@alook/shared";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import {
  applyAccountEnvToBase,
  assertAgyIsolationSupported,
  buildPoolIsolationEnv,
  resolveAgyDefaultEnvPatch,
} from "./account-env.js";
import { injectSystemProxyEnv } from "../daemon/system-proxy.js";
import {
  AccountStoreError, backendToAccountPool, DEFAULT_ACCOUNT_ID,
  type AccountPool, type AccountStore, type AccountSwitchReason, type CachedAccountQuota, type ManagedAccountView,
} from "./account-store.js";

const HYSTERESIS_MARGIN = 5;
const WARNING_MARGIN = 10;
const MAX_PROBE_CONCURRENCY = 6;
const MAX_GLOBAL_PROBE_CONCURRENCY = 8;
const MAX_RATE_LIMIT_COOLDOWN_MS = 14 * 24 * 60 * 60_000;
const RATE_LIMIT_RE = /(?:rate[ _-]?limit|usage[ _-]?limit|quota[ _-]?(?:exceeded|exhausted)|usage[ _-]?quota.{0,24}exhausted|too[ _-]?many[ _-]?requests|hit your (?:usage |rate )?limit|\b429\b)/i;

export type AccountProbeSample = {
  pool: AccountPool;
  observation: ProviderQuotaObservation | null;
  threw?: boolean;
  durationMs: number;
};

type InFlightProbeEntry = {
  promise: Promise<CachedAccountQuota>;
  force: boolean;
  started: boolean;
};

const matchesRateLimitText = (code: string, message: string): boolean =>
  RATE_LIMIT_RE.test(code) || RATE_LIMIT_RE.test(message);

export function isPoolRateLimitError(
  backendId: BuiltinBackendId,
  code: string,
  message: string,
  nowMs = Date.now(),
): boolean {
  const pool = backendToAccountPool(backendId);
  if (!pool) return false;
  if (pool === "devin" && classifyDevinRateLimitError(message, nowMs)) return true;
  return matchesRateLimitText(code, message);
}

export function deriveAccountSourceEpoch(accountId: string | null, baseEpoch: string): string {
  if (!accountId || accountId === DEFAULT_ACCOUNT_ID) return baseEpoch;
  return createHash("sha256").update(`${accountId}\0${baseEpoch}`, "utf8").digest("base64url").slice(0, 22);
}

const tagObservationForAccount = (accountId: string | null, obs: ProviderQuotaObservation): ProviderQuotaObservation => {
  const epoch = deriveAccountSourceEpoch(accountId, obs.sourceEpoch);
  return epoch === obs.sourceEpoch ? obs : { ...obs, sourceEpoch: epoch };
};

function summarizeQuotaObservation(obs: ProviderQuotaObservation | null): { minRemainingPercent: number | null; earliestResetAt: string | null } {
  if (!obs || obs.status !== "available" || obs.limits.length === 0) return { minRemainingPercent: null, earliestResetAt: null };
  let minRemaining = Number.POSITIVE_INFINITY;
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestResetAt: string | null = null;
  for (const limit of obs.limits) {
    minRemaining = Math.min(minRemaining, Math.max(0, Math.min(100, 100 - limit.usedPercent)));
    const parsed = limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN;
    if (Number.isFinite(parsed) && parsed < earliestMs) {
      earliestMs = parsed;
      earliestResetAt = limit.resetsAt!;
    }
  }
  return { minRemainingPercent: Number.isFinite(minRemaining) ? minRemaining : null, earliestResetAt };
}

type AccountQuotaProbeFn = (pool: AccountPool, accountId: string | null, options: QuotaReadOptions) => Promise<ProviderQuotaObservation | null>;
const cacheKey = (pool: AccountPool, id: string | null): string => `${pool}:${id ?? DEFAULT_ACCOUNT_ID}`;

export class AccountAutoSwitchCoordinator {
  private readonly probeQuota: AccountQuotaProbeFn;
  private readonly platform: NodeJS.Platform;
  private readonly inactiveTtlMs: number;
  private readonly defaultCooldownMs: number;
  private readonly now: () => number;
  private readonly quotaCache = new Map<string, CachedAccountQuota>();
  private readonly probeGenByKey = new Map<string, number>();
  private readonly inFlightProbes = new Map<string, InFlightProbeEntry>();
  private readonly inFlightSwitches = new Map<AccountPool, { reason: "auto_threshold" | "auto_rate_limit"; promise: Promise<boolean> }>();
  private readonly pendingRateLimitRetry = new Set<AccountPool>();
  private readonly manualPinnedAccountByPool = new Map<AccountPool, string | null>();
  private activeProbeCount = 0;
  private readonly probeWaitQueue: Array<() => void> = [];

  constructor(private readonly opts: {
    store: AccountStore;
    probeQuota?: AccountQuotaProbeFn;
    detectSystemProxy?: () => Promise<Record<string, string>>;
    platform?: NodeJS.Platform;
    getAgyVersion?: () => string | null;
    isPoolInstalled?: (pool: AccountPool) => boolean;
    inactiveTtlMs?: number;
    defaultCooldownMs?: number;
    now?: () => number;
    onAccountSwitched?: (event: {
      pool: AccountPool;
      previousAccountId: string | null;
      nextAccountId: string | null;
      reason: AccountSwitchReason;
      cachedObservation: ProviderQuotaObservation | null;
    }) => void | Promise<void>;
    onQuotaRefreshed?: (pool: AccountPool, accountId: string | null, observation: ProviderQuotaObservation | null) => void;
    onQuotaObserved?: (
      pool: AccountPool,
      accountId: string | null,
      observation: ProviderQuotaObservation | null,
      userInitiated?: boolean,
    ) => void;
  }) {
    this.probeQuota = opts.probeQuota ?? ((pool, _id, readOpts) => (pool === "codex" ? readCodexQuota(readOpts) : readBuiltinProviderQuota(pool, readOpts)));
    this.platform = opts.platform ?? process.platform;
    this.inactiveTtlMs = opts.inactiveTtlMs ?? 60_000;
    this.defaultCooldownMs = opts.defaultCooldownMs ?? 30 * 60_000;
    this.now = opts.now ?? (() => Date.now());
  }

  private resolveDefaultQuotaEnv(pool: AccountPool, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv | null {
    if (pool !== "agy") return null;
    const patch = resolveAgyDefaultEnvPatch({
      hostHomeDir: this.opts.store.hostHomeDir,
      alookDataDir: this.opts.store.alookDataDir,
      platform: this.platform,
      baseEnv,
    });
    return Object.keys(patch.env).length > 0 ? applyAccountEnvToBase(baseEnv, patch) : null;
  }

  private customHostHome(): string | undefined {
    return resolve(this.opts.store.hostHomeDir) !== resolve(homedir())
      ? this.opts.store.hostHomeDir
      : undefined;
  }

  buildQuotaReadOptions(pool: AccountPool, accountId: string | null): QuotaReadOptions {
    const baseEnv = sanitizeChildEnv(process.env);
    if (!accountId || accountId === DEFAULT_ACCOUNT_ID) {
      const env = this.resolveDefaultQuotaEnv(pool, baseEnv) ?? baseEnv;
      const home = this.customHostHome();
      return home ? { env, home } : { env };
    }
    if (pool === "agy") assertAgyIsolationSupported(this.opts.getAgyVersion);
    return {
      accountKey: cacheKey(pool, accountId),
      env: applyAccountEnvToBase(
        baseEnv,
        buildPoolIsolationEnv(pool, this.opts.store.accountHomeDir(pool, accountId), { mode: "probe", platform: this.platform }),
      ),
    };
  }

  resolveActiveQuotaReadTarget(backend: BuiltinBackendId):
    | { kind: "unmanaged" }
    | { kind: "blocked" }
    | { kind: "active"; accountId: string | null; readOptions?: QuotaReadOptions } {
    const pool = backendToAccountPool(backend);
    if (!pool || isReactiveOnlyAccountPool(pool)) return { kind: "unmanaged" };
    const activeId = this.opts.store.getActiveAccount(pool).accountId;
    if (!activeId) {
      const env = this.resolveDefaultQuotaEnv(pool, sanitizeChildEnv(process.env));
      const home = this.customHostHome();
      const readOptions: QuotaReadOptions | undefined = env || home
        ? { ...(env ? { env } : {}), ...(home ? { home } : {}) }
        : undefined;
      return readOptions
        ? { kind: "active", accountId: null, readOptions }
        : { kind: "active", accountId: null };
    }
    try { return { kind: "active", accountId: activeId, readOptions: this.buildQuotaReadOptions(pool, activeId) }; }
    catch { return { kind: "blocked" }; }
  }

  isActiveAccount(backend: BuiltinBackendId, accountId: string | null): boolean {
    const pool = backendToAccountPool(backend);
    return !pool || this.opts.store.getActiveAccount(pool).accountId === accountId;
  }

  tagObservation(backend: BuiltinBackendId, raw: ProviderQuotaObservation, accountId?: string | null): ProviderQuotaObservation {
    const pool = backendToAccountPool(backend);
    return pool ? tagObservationForAccount(accountId !== undefined ? accountId : this.opts.store.getActiveAccount(pool).accountId, raw) : raw;
  }

  isPoolInstalled(pool: AccountPool): boolean {
    return this.opts.isPoolInstalled ? this.opts.isPoolInstalled(pool) : true;
  }

  private bumpProbeGen(key: string): number {
    const next = (this.probeGenByKey.get(key) ?? 0) + 1;
    this.probeGenByKey.set(key, next);
    this.inFlightProbes.delete(key);
    return next;
  }

  getCachedQuota(pool: AccountPool, accountId: string | null): CachedAccountQuota | null { return this.quotaCache.get(cacheKey(pool, accountId)) ?? null; }
  clearCachedQuota(pool: AccountPool, accountId: string | null): void {
    const key = cacheKey(pool, accountId);
    this.bumpProbeGen(key);
    this.quotaCache.delete(key);
  }
  clearManualPin(pool: AccountPool): void { this.manualPinnedAccountByPool.delete(pool); }

  private recordObservation(pool: AccountPool, accountId: string | null, raw: ProviderQuotaObservation | null): CachedAccountQuota {
    const observation = raw ? tagObservationForAccount(accountId, raw) : null;
    const entry: CachedAccountQuota = { observation, ...summarizeQuotaObservation(observation), fetchedAt: this.now() };
    this.quotaCache.set(cacheKey(pool, accountId), entry);
    if (accountId !== null && observation?.status === "error" && observation.code === "unauthorized") {
      this.opts.store.markAccountStatus(pool, accountId, { signedOutAt: new Date(this.now()).toISOString() });
    } else if (accountId !== null && observation?.status === "available") {
      this.opts.store.markAccountStatus(pool, accountId, { signedOutAt: null });
    }
    return entry;
  }

  private acquireProbeSlot(): Promise<void> | null {
    if (this.activeProbeCount < MAX_GLOBAL_PROBE_CONCURRENCY) {
      this.activeProbeCount += 1;
      return null;
    }
    return new Promise<void>((resolve) => {
      this.probeWaitQueue.push(() => {
        this.activeProbeCount += 1;
        resolve();
      });
    });
  }

  private releaseProbeSlot(): void {
    this.activeProbeCount -= 1;
    const next = this.probeWaitQueue.shift();
    if (next) next();
  }

  async probeAccount(
    pool: AccountPool,
    rawId: string | null,
    opts?: {
      force?: boolean;
      retryErrors?: boolean;
      onProbeSample?: (sample: AccountProbeSample) => void;
    },
  ): Promise<CachedAccountQuota> {
    const empty = (): CachedAccountQuota => ({
      observation: null,
      minRemainingPercent: null,
      earliestResetAt: null,
      fetchedAt: this.now(),
    });
    if (isReactiveOnlyAccountPool(pool)) return empty();
    const accountId = rawId === DEFAULT_ACCOUNT_ID ? null : rawId;
    const key = cacheKey(pool, accountId);
    const cached = this.quotaCache.get(key);
    const isActive = this.opts.store.getState(pool).activeAccountId === accountId;
    const bypassForRetry = Boolean(
      opts?.retryErrors
      && cached
      && (cached.observation === null || (cached.observation.status === "error" && cached.observation.retryable)),
    );
    const effectiveTtlMs = cached?.observation?.status === "available"
      ? Math.min(this.inactiveTtlMs, Math.max(1, cached.observation.freshForSeconds) * 1_000)
      : this.inactiveTtlMs;
    if (!opts?.force && cached && !bypassForRetry && !isActive && this.now() - cached.fetchedAt < effectiveTtlMs) {
      return cached;
    }
    const existing = this.inFlightProbes.get(key);
    if (existing) {
      if (!opts?.force || existing.force) return existing.promise;
      if (!existing.started) {
        existing.force = true;
        return existing.promise;
      }
    }
    let readOptions: QuotaReadOptions;
    try { readOptions = this.buildQuotaReadOptions(pool, accountId); }
    catch {
      const fb = empty();
      this.quotaCache.set(key, fb);
      return fb;
    }
    const myGen = this.bumpProbeGen(key);
    const entry: InFlightProbeEntry = {
      promise: Promise.resolve(empty()),
      force: Boolean(opts?.force),
      started: false,
    };
    const task = (async () => {
      const wait = this.acquireProbeSlot();
      if (wait) await wait;
      entry.started = true;
      let raw: ProviderQuotaObservation | null;
      let startedAt = 0;
      try {
        if (this.probeGenByKey.get(key) !== myGen) return this.quotaCache.get(key) ?? empty();
        startedAt = this.now();
        if (readOptions.env) {
          await injectSystemProxyEnv(readOptions.env, this.platform, {
            detect: this.opts.detectSystemProxy,
            mirrorSocksToHttp: pool === "agy",
          });
        }
        raw = await this.probeQuota(
          pool,
          accountId,
          entry.force ? { ...readOptions, force: true } : readOptions,
        );
      } catch {
        if (this.probeGenByKey.get(key) !== myGen) return this.quotaCache.get(key) ?? empty();
        const durationMs = Math.max(0, Math.round(this.now() - startedAt));
        opts?.onProbeSample?.({ pool, observation: null, threw: true, durationMs });
        const fb = cached ?? empty();
        this.quotaCache.set(key, fb);
        return fb;
      } finally {
        this.releaseProbeSlot();
      }
      if (this.probeGenByKey.get(key) !== myGen) return this.quotaCache.get(key) ?? empty();
      const durationMs = Math.max(0, Math.round(this.now() - startedAt));
      opts?.onProbeSample?.({ pool, observation: raw, durationMs });
      try {
        return this.recordObservation(pool, accountId, raw);
      } catch {
        if (this.probeGenByKey.get(key) !== myGen) return this.quotaCache.get(key) ?? empty();
        const fb = cached ?? empty();
        this.quotaCache.set(key, fb);
        return fb;
      }
    })()
      .finally(() => {
        if (this.inFlightProbes.get(key) === entry) this.inFlightProbes.delete(key);
      });
    entry.promise = task;
    this.inFlightProbes.set(key, entry);
    return task;
  }

  async refreshPoolQuotas(
    pool: AccountPool,
    opts?: {
      force?: boolean;
      includeActive?: boolean;
      onAccountProbed?: (accountId: string | null, entry: CachedAccountQuota) => void;
      onProbeSample?: (sample: AccountProbeSample) => void;
    },
  ): Promise<Map<string, CachedAccountQuota>> {
    const results = new Map<string, CachedAccountQuota>();
    if (isReactiveOnlyAccountPool(pool)) return results;
    if (this.opts.isPoolInstalled && !this.opts.isPoolInstalled(pool)) return results;
    const targets = this.opts.store.list(pool).accounts.filter((row) => opts?.includeActive !== false || !row.active);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(MAX_PROBE_CONCURRENCY, targets.length) }, async () => {
      while (next < targets.length) {
        const row = targets[next++]!;
        const slotId = row.isDefault ? null : row.id;
        const entry = await this.probeAccount(pool, slotId, {
          force: opts?.force,
          onProbeSample: opts?.onProbeSample,
        });
        results.set(row.id, entry);
        opts?.onAccountProbed?.(slotId, entry);
      }
    }));
    return results;
  }

  async notifyLoginCompleted(pool: AccountPool, accountId: string): Promise<void> {
    const entry = await this.probeAccount(pool, accountId, { force: true });
    this.opts.onQuotaObserved?.(pool, accountId, entry.observation, true);
  }

  async notifyManualSwitch(
    pool: AccountPool,
    previousAccountId: string | null,
    nextAccountId: string | null,
    opts?: { pinManual?: boolean },
  ): Promise<void> {
    if (opts?.pinManual === false) this.manualPinnedAccountByPool.delete(pool);
    else this.manualPinnedAccountByPool.set(pool, nextAccountId);
    await this.opts.onAccountSwitched?.({ pool, previousAccountId, nextAccountId, reason: "manual", cachedObservation: this.getCachedQuota(pool, nextAccountId)?.observation ?? null });
    if (isReactiveOnlyAccountPool(pool)) return;
    void this.probeAccount(pool, nextAccountId, { force: true }).then((entry) => {
      if (this.opts.store.getActiveAccount(pool).accountId === nextAccountId) {
        this.opts.onQuotaRefreshed?.(pool, nextAccountId, entry.observation);
      }
      this.opts.onQuotaObserved?.(pool, nextAccountId, entry.observation, true);
    }).catch(() => {});
  }

  async observeActiveQuota(backend: BuiltinBackendId, raw: ProviderQuotaObservation, observedAccountId?: string | null): Promise<boolean> {
    const pool = backendToAccountPool(backend);
    if (!pool) return false;
    const state = this.opts.store.getState(pool);
    const targetId = observedAccountId !== undefined ? observedAccountId : state.activeAccountId;
    this.bumpProbeGen(cacheKey(pool, targetId));
    const entry = this.recordObservation(pool, targetId, raw);
    this.opts.onQuotaObserved?.(pool, targetId, entry.observation, false);
    if (targetId !== state.activeAccountId || !state.autoSwitchEnabled || entry.minRemainingPercent === null) return false;
    if (this.manualPinnedAccountByPool.has(pool) && this.manualPinnedAccountByPool.get(pool) === targetId) {
      if (entry.minRemainingPercent >= state.switchThresholdPercent + HYSTERESIS_MARGIN) this.manualPinnedAccountByPool.delete(pool);
      else return false;
    }
    if (entry.minRemainingPercent < state.switchThresholdPercent) return this.runSerializedSwitch(pool, "auto_threshold");
    if (entry.minRemainingPercent < state.switchThresholdPercent + WARNING_MARGIN) await this.refreshPoolQuotas(pool, { force: false, includeActive: false });
    return false;
  }

  async handleRuntimeError(info: {
    backendId: BuiltinBackendId;
    code: string;
    message: string;
    accountId?: string | null;
    resetsAt?: string;
    hasCustomEndpoint?: boolean;
  }): Promise<boolean> {
    if (info.hasCustomEndpoint) return false;
    const pool = backendToAccountPool(info.backendId);
    if (!pool) return false;
    const nowMs = this.now();
    const devinLimit = pool === "devin" ? classifyDevinRateLimitError(info.message, nowMs) : null;
    const claudeClass = pool === "claude" ? classifyClaudeError({ message: info.message, nowMs }) : null;
    const claudeLimit = claudeClass && (claudeClass.kind === "usage_limit" || claudeClass.kind === "rate_limit")
      ? claudeClass
      : null;
    if (!devinLimit && !claudeLimit && !matchesRateLimitText(info.code, info.message)) return false;
    const state = this.opts.store.getState(pool);
    if (info.accountId !== undefined && info.accountId !== state.activeAccountId) return false;
    const resetAt = info.resetsAt
      ?? claudeLimit?.resetsAt
      ?? devinLimit?.resetsAt
      ?? this.getCachedQuota(pool, state.activeAccountId)?.earliestResetAt;
    const resetMs = resetAt ? Date.parse(resetAt) : Number.NaN;
    const until = Number.isFinite(resetMs) && resetMs > nowMs
      ? Math.min(resetMs, nowMs + MAX_RATE_LIMIT_COOLDOWN_MS)
      : nowMs + this.defaultCooldownMs;
    this.opts.store.markAccountStatus(pool, state.activeAccountId, { cooldownUntil: new Date(until).toISOString() });
    if (!state.autoSwitchEnabled) return false;
    this.manualPinnedAccountByPool.delete(pool);
    return this.runSerializedSwitch(pool, "auto_rate_limit");
  }

  private runSerializedSwitch(pool: AccountPool, reason: "auto_threshold" | "auto_rate_limit"): Promise<boolean> {
    const existing = this.inFlightSwitches.get(pool);
    if (existing) {
      if (reason === "auto_rate_limit" && existing.reason === "auto_threshold") this.pendingRateLimitRetry.add(pool);
      return existing.promise;
    }
    const run = async (): Promise<boolean> => {
      const switched = await this.evaluateAndSwitch(pool, reason);
      if (!switched && this.pendingRateLimitRetry.delete(pool)) {
        return this.evaluateAndSwitch(pool, "auto_rate_limit");
      }
      this.pendingRateLimitRetry.delete(pool);
      return switched;
    };
    const promise = run().finally(() => {
      if (this.inFlightSwitches.get(pool)?.promise === promise) this.inFlightSwitches.delete(pool);
    });
    this.inFlightSwitches.set(pool, { reason, promise });
    return promise;
  }

  private async evaluateAndSwitch(pool: AccountPool, reason: "auto_threshold" | "auto_rate_limit"): Promise<boolean> {
    const initial = this.opts.store.getState(pool);
    if (!initial.autoSwitchEnabled) return false;
    const startPoolRev = initial.revision;
    await this.refreshPoolQuotas(pool, { force: false, includeActive: false });
    const current = this.opts.store.list(pool);
    if (current.poolRevision !== startPoolRev || !current.autoSwitchEnabled) return false;
    const chosen = this.selectNextCandidate(pool, current.accounts, current.switchThresholdPercent, reason === "auto_rate_limit");
    if (!chosen) return false;
    const nextId = chosen.isDefault ? null : chosen.id;
    try { this.opts.store.switchAccount(pool, nextId, { expectedPoolRevision: startPoolRev }); }
    catch (error) {
      if (error instanceof AccountStoreError && error.code === "ACCOUNTS_CONFLICT") return false;
      throw error;
    }
    this.manualPinnedAccountByPool.delete(pool);
    await this.opts.onAccountSwitched?.({ pool, previousAccountId: initial.activeAccountId, nextAccountId: nextId, reason, cachedObservation: this.getCachedQuota(pool, nextId)?.observation ?? null });
    return true;
  }

  private selectNextCandidate(pool: AccountPool, ordered: readonly ManagedAccountView[], threshold: number, allowUnknownFallback: boolean): ManagedAccountView | null {
    const activeIdx = ordered.findIndex((a) => a.active);
    if (ordered.length <= 1 || activeIdx < 0) return null;
    const nowMs = this.now();
    const minEligible = threshold + HYSTERESIS_MARGIN;
    let unknownFallback: ManagedAccountView | null = null;
    for (let offset = 1; offset < ordered.length; offset += 1) {
      const c = ordered[(activeIdx + offset) % ordered.length]!;
      if (c.signedOutAt || (c.cooldownUntil && Date.parse(c.cooldownUntil) > nowMs)) continue;
      const cached = this.getCachedQuota(pool, c.isDefault ? null : c.id);
      if (cached?.observation?.status === "error" && cached.observation.code === "unauthorized") continue;
      if (cached?.minRemainingPercent !== null && cached?.minRemainingPercent !== undefined) {
        if (cached.minRemainingPercent >= minEligible) return c;
        continue;
      }
      if (allowUnknownFallback) unknownFallback ??= c;
    }
    return allowUnknownFallback ? unknownFallback : null;
  }
}
