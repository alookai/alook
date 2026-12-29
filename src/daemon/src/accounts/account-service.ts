import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  agyAppDataDir,
  agyConfiguredGeminiDir,
  getObservedCodexAccountEmail,
  readEnvCaseInsensitive,
  resolveCodexHomeRootFromEnv,
} from "@alook/agent-driver/host";
import {
  isReactiveOnlyAccountPool,
  MachineAccountsErrorCodeSchema,
  type MachineAccountLoginFlow,
  type MachineAccountsErrorCode,
  type MachineAccountsManageCommand,
  type MachineAccountsResultFrame,
  type MachineAccountsSnapshot,
  type MachineAccountSummary,
} from "@alook/shared";
import type { AccountAutoSwitchCoordinator } from "./account-autoswitch.js";
import {
  AGY_TOKEN_SLOTS,
  readAgyTokenSlots,
  readClaudeEmail,
  readCodexAuthFile,
  resolveHomeSubdir,
  sanitizeAccountEmail,
  type CodexAuthFileInfo,
} from "./account-credentials.js";
import type { AccountLoginManager } from "./account-login.js";
import {
  ACCOUNT_POOLS,
  AccountStoreError,
  DEFAULT_ACCOUNT_ID,
  isSafeContainedPath,
  type AccountPool,
  type AccountStore,
  type AccountSwitchReason,
} from "./account-store.js";

const DEFAULT_AGY_STATUS_TTL_MS = 60_000;
const MAX_EMAIL_CACHE_ENTRIES = 32;
const CLAUDE_CUSTOM_AUTH_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;
const CLAUDE_GATEWAY_FLAG_ENV_KEYS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;
const TRUTHY_ENV_FLAG_RE = /^(?:1|true|yes|on)$/i;

function fileStatSig(filePath: string): string {
  try {
    const st = lstatSync(filePath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile()) return "";
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return "";
  }
}

export class MachineAccountsService {
  private readonly statCache = new Map<string, { sig: string; value: unknown }>();
  private agyStatusCache: { cacheKey: string; email?: string; fetchedAt: number } | null = null;
  private agyStatusInFlight: { cacheKey: string; promise: Promise<string | undefined> } | null = null;
  private readonly pendingListProbes = new Set<string>();

  constructor(private readonly opts: {
    store: AccountStore;
    coordinator: AccountAutoSwitchCoordinator;
    loginManager: AccountLoginManager;
    onUnsolicitedResult?: (frame: MachineAccountsResultFrame) => void;
    env?: () => NodeJS.ProcessEnv;
    now?: () => number;
    readDefaultAgyEmail?: (env: NodeJS.ProcessEnv) => Promise<string | undefined>;
    agyStatusTtlMs?: number;
  }) {}

  private readEnv(): NodeJS.ProcessEnv {
    return this.opts.env ? this.opts.env() : process.env;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private agyStatusTtlMs(): number {
    return this.opts.agyStatusTtlMs ?? DEFAULT_AGY_STATUS_TTL_MS;
  }

  private resolveAgyLocation(env: NodeJS.ProcessEnv): {
    geminiRoot: string;
    appDataDir: string;
    cacheKey: string;
  } {
    const geminiRoot = resolveHomeSubdir(agyConfiguredGeminiDir(env), this.opts.store.hostHomeDir, ".gemini");
    const appDataDir = agyAppDataDir(env);
    return { geminiRoot, appDataDir, cacheKey: `${geminiRoot}\0${appDataDir}` };
  }

  private readCachedByStat<T>(key: string, paths: readonly string[], read: () => T, missing: T): T {
    const sigs = paths.map(fileStatSig);
    const sig = sigs.join("|");
    const cached = this.statCache.get(key);
    if (cached && cached.sig === sig) return cached.value as T;
    const value = sigs.some(Boolean) ? read() : missing;
    if (!this.statCache.has(key) && this.statCache.size >= MAX_EMAIL_CACHE_ENTRIES) this.statCache.clear();
    this.statCache.set(key, { sig, value });
    return value;
  }

  private readAgyFileEmailCached(geminiRoot: string, appDataDir: string): string | undefined {
    const cliDir = resolve(geminiRoot, appDataDir);
    if (!isSafeContainedPath(geminiRoot, cliDir)) return undefined;
    const paths = AGY_TOKEN_SLOTS.map((slot) => join(cliDir, slot));
    return this.readCachedByStat(
      `agy:${geminiRoot}\0${appDataDir}`,
      paths,
      () => readAgyTokenSlots(geminiRoot, appDataDir).email,
      undefined,
    );
  }

  private emitSnapshotUpdate(): void {
    this.opts.onUnsolicitedResult?.({
      type: "accounts_result",
      snapshot: this.buildSnapshot(),
    });
  }

  private refreshDefaultAgyEmail(
    cacheKey: string,
    env: NodeJS.ProcessEnv,
    opts: { force?: boolean; emitOnChange?: boolean } = {},
  ): Promise<string | undefined> {
    if (!this.opts.coordinator.isPoolInstalled("agy")) return Promise.resolve(undefined);
    const cached = this.agyStatusCache;
    const isFresh = Boolean(
      cached && cached.cacheKey === cacheKey && this.now() - cached.fetchedAt < this.agyStatusTtlMs(),
    );
    if (!opts.force && isFresh) return Promise.resolve(cached!.email);
    if (this.agyStatusInFlight?.cacheKey === cacheKey) return this.agyStatusInFlight.promise;
    const prevEmail = cached?.cacheKey === cacheKey ? cached.email : undefined;
    const reader = this.opts.readDefaultAgyEmail ?? ((e) => this.opts.loginManager.readDefaultAgyLoginEmail(e));
    const task = (async () => reader(env))()
      .then((raw) => sanitizeAccountEmail(raw))
      .catch(() => undefined)
      .then((email) => {
        if (this.resolveAgyLocation(this.readEnv()).cacheKey !== cacheKey) return email;
        this.agyStatusCache = { cacheKey, ...(email ? { email } : {}), fetchedAt: this.now() };
        if (opts.emitOnChange && email !== prevEmail) this.emitSnapshotUpdate();
        return email;
      })
      .finally(() => {
        if (this.agyStatusInFlight?.promise === task) this.agyStatusInFlight = null;
      });
    this.agyStatusInFlight = { cacheKey, promise: task };
    return task;
  }

  resolveDefaultAccountEmail(pool: AccountPool, opts: { triggerAsyncAgy?: boolean } = {}): string | undefined {
    if (pool === "devin" || pool === "opencode") return undefined;
    const env = this.readEnv();
    const hostHome = this.opts.store.hostHomeDir;

    if (pool === "claude") {
      if (
        CLAUDE_CUSTOM_AUTH_ENV_KEYS.some((key) => Boolean(readEnvCaseInsensitive(env, key)))
        || CLAUDE_GATEWAY_FLAG_ENV_KEYS.some((key) => TRUTHY_ENV_FLAG_RE.test(readEnvCaseInsensitive(env, key) ?? ""))
      ) {
        return undefined;
      }
      const claudeDir = resolveHomeSubdir(readEnvCaseInsensitive(env, "CLAUDE_CONFIG_DIR"), hostHome);
      const statePath = join(claudeDir, ".claude.json");
      return this.readCachedByStat(`claude:${statePath}`, [statePath], () => readClaudeEmail(claudeDir), undefined);
    }

    if (pool === "codex") {
      if (readEnvCaseInsensitive(env, "OPENAI_API_KEY") || readEnvCaseInsensitive(env, "CODEX_API_KEY")) {
        return undefined;
      }
      const codexHome = resolveCodexHomeRootFromEnv(env, { defaultHomeDir: hostHome });
      const authPath = join(codexHome, "auth.json");
      const info = this.readCachedByStat<CodexAuthFileInfo>(
        `codex:${authPath}`,
        [authPath],
        () => readCodexAuthFile(codexHome),
        { kind: "missing" },
      );
      if (info.kind === "api_key") return undefined;
      if (info.kind === "oauth" && info.email) return info.email;
      return sanitizeAccountEmail(getObservedCodexAccountEmail(codexHome));
    }

    const { geminiRoot, appDataDir, cacheKey } = this.resolveAgyLocation(env);
    const fileEmail = this.readAgyFileEmailCached(geminiRoot, appDataDir);
    if (fileEmail) return fileEmail;
    const cached = this.agyStatusCache;
    const fresh = Boolean(
      cached && cached.cacheKey === cacheKey && this.now() - cached.fetchedAt < this.agyStatusTtlMs(),
    );
    if (fresh) return cached!.email;
    if (opts.triggerAsyncAgy !== false && this.opts.coordinator.isPoolInstalled("agy")) {
      void this.refreshDefaultAgyEmail(cacheKey, env, { emitOnChange: true });
    }
    return cached?.cacheKey === cacheKey ? cached.email : undefined;
  }

  private probeMissingActiveAndDefaultQuotas(): void {
    const { store, coordinator } = this.opts;
    for (const pool of ACCOUNT_POOLS) {
      if (isReactiveOnlyAccountPool(pool) || !coordinator.isPoolInstalled(pool)) continue;
      const activeId = store.getState(pool).activeAccountId;
      const slots: Array<string | null> = activeId === null ? [null] : [activeId, null];
      for (const slot of slots) {
        if (coordinator.getCachedQuota(pool, slot) !== null) continue;
        const key = `${pool}:${slot ?? DEFAULT_ACCOUNT_ID}`;
        if (this.pendingListProbes.has(key)) continue;
        this.pendingListProbes.add(key);
        const beforeEmail = slot === null
          ? this.resolveDefaultAccountEmail(pool, { triggerAsyncAgy: false })
          : undefined;
        void coordinator.probeAccount(pool, slot)
          .then((entry) => {
            const afterEmail = slot === null
              ? this.resolveDefaultAccountEmail(pool, { triggerAsyncAgy: false })
              : undefined;
            if (entry.observation !== null || afterEmail !== beforeEmail) {
              this.emitSnapshotUpdate();
            }
          })
          .catch(() => {})
          .finally(() => {
            this.pendingListProbes.delete(key);
          });
      }
    }
  }

  shouldPushInitialSnapshot(): boolean {
    const { states } = this.opts.store.readAllPools();
    return ACCOUNT_POOLS.some(
      (pool) => states[pool].accounts.length >= 1 || Boolean(this.opts.loginManager.getLoginFlow(pool)),
    );
  }

  buildSnapshot(flowOverrides?: Partial<Record<AccountPool, MachineAccountLoginFlow>>): MachineAccountsSnapshot {
    const { revision, states } = this.opts.store.readAllPools();
    return {
      revision,
      pools: ACCOUNT_POOLS.map((pool) => {
        const list = this.opts.store.formatPoolView(pool, states[pool], revision);
        const loginAcctId = this.opts.loginManager.getActiveAccountId(pool);
        const loginFlow = flowOverrides?.[pool] ?? this.opts.loginManager.getLoginFlow(pool);
        const accounts: MachineAccountSummary[] = list.accounts.map((row, idx) => {
          const quota = this.opts.coordinator.getCachedQuota(pool, row.isDefault ? null : row.id)?.observation
            ?? undefined;
          const email = sanitizeAccountEmail(
            row.isDefault ? this.resolveDefaultAccountEmail(pool) : row.email,
          );
          const status: MachineAccountSummary["status"] = !row.isDefault && loginAcctId === row.id
            ? "logging_in"
            : row.signedOutAt || (quota?.status === "error" && quota.code === "unauthorized")
              ? "auth_required"
              : quota?.status === "error" ? "error" : "ready";
          return {
            id: row.id,
            label: row.label,
            ...(email ? { email } : {}),
            isDefault: row.isDefault,
            order: Math.max(0, Math.min(100, idx)),
            status,
            ...(row.cooldownUntil ? { cooldownUntil: row.cooldownUntil } : {}),
            ...(quota ? { quota: quota as MachineAccountSummary["quota"] } : {}),
          };
        });
        return {
          poolId: pool,
          activeAccountId: list.activeAccountId,
          autoSwitchEnabled: list.autoSwitchEnabled,
          switchThresholdPercent: list.switchThresholdPercent,
          accounts,
          ...(loginFlow ? { loginFlow } : {}),
        };
      }),
    };
  }

  emitAutoSwitched(info: {
    pool: AccountPool;
    previousAccountId: string | null;
    nextAccountId: string | null;
    reason: AccountSwitchReason;
  }): void {
    if (info.reason === "manual") return;
    const reason = info.reason === "auto_rate_limit" ? "rate_limited" : "quota_threshold";
    this.opts.onUnsolicitedResult?.({
      type: "accounts_result",
      snapshot: this.buildSnapshot(),
      event: {
        kind: "auto_switched",
        poolId: info.pool,
        fromAccountId: info.previousAccountId,
        toAccountId: info.nextAccountId,
        reason,
      },
    });
  }

  emitLoginProgress(pool: AccountPool, flow: MachineAccountLoginFlow): void {
    this.opts.onUnsolicitedResult?.({
      type: "accounts_result",
      snapshot: this.buildSnapshot({ [pool]: flow }),
      event: { kind: "login_progress", poolId: pool },
    });
  }

  private reply(
    requestId: string,
    error?: { code: MachineAccountsErrorCode; message: string },
  ): MachineAccountsResultFrame {
    return {
      type: "accounts_result",
      requestId,
      snapshot: this.buildSnapshot(),
      ...(error ? { error: { code: error.code, message: error.message.slice(0, 300) } } : {}),
    };
  }

  async handleManage({ requestId, operation: op }: MachineAccountsManageCommand): Promise<MachineAccountsResultFrame> {
    const { store, coordinator, loginManager } = this.opts;
    try {
      switch (op.type) {
        case "list":
          if (op.refreshQuota) {
            const env = this.readEnv();
            const { geminiRoot, appDataDir, cacheKey } = this.resolveAgyLocation(env);
            const agyRefresh = this.readAgyFileEmailCached(geminiRoot, appDataDir)
              ? Promise.resolve(undefined)
              : this.refreshDefaultAgyEmail(cacheKey, env, { force: true });
            await Promise.all([
              ...ACCOUNT_POOLS.map((p) => coordinator.refreshPoolQuotas(p, { force: true })),
              agyRefresh,
            ]);
          } else {
            this.probeMissingActiveAndDefaultQuotas();
          }
          return this.reply(requestId);
        case "switch": {
          const prevId = store.getState(op.poolId).activeAccountId;
          const nextId = op.accountId === DEFAULT_ACCOUNT_ID ? null : op.accountId;
          store.switchAccount(op.poolId, nextId, { expectedRevision: op.expectedRevision });
          await coordinator.notifyManualSwitch(op.poolId, prevId, nextId);
          return this.reply(requestId);
        }
        case "set_policy":
          store.setPolicy(
            op.poolId,
            { autoSwitchEnabled: op.autoSwitchEnabled, switchThresholdPercent: op.switchThresholdPercent },
            { expectedRevision: op.expectedRevision },
          );
          coordinator.clearManualPin(op.poolId);
          return this.reply(requestId);
        case "reorder":
          store.reorder(op.poolId, op.accountIds, { expectedRevision: op.expectedRevision });
          return this.reply(requestId);
        case "rename":
          store.rename(op.poolId, op.accountId, op.label, { expectedRevision: op.expectedRevision });
          return this.reply(requestId);
        case "remove": {
          if (loginManager.isLoginActive(op.poolId)) {
            return this.reply(requestId, {
              code: "LOGIN_IN_PROGRESS",
              message: "Cannot remove an account while login is in progress",
            });
          }
          const wasActive = store.getState(op.poolId).activeAccountId === op.accountId;
          await store.remove(op.poolId, op.accountId, { expectedRevision: op.expectedRevision });
          coordinator.clearCachedQuota(op.poolId, op.accountId);
          if (wasActive) await coordinator.notifyManualSwitch(op.poolId, op.accountId, null, { pinManual: false });
          return this.reply(requestId);
        }
        case "login_start": {
          const res = await loginManager.startLogin(op.poolId, {
            ...(op.accountId ? { accountId: op.accountId } : {}),
            ...(op.label ? { label: op.label } : {}),
          });
          return this.reply(requestId, res.ok ? undefined : { code: res.code, message: res.error });
        }
        case "login_submit_code": {
          const res = loginManager.submitLoginCode(op.poolId, op.code, op.flowId);
          return this.reply(requestId, res.ok ? undefined : { code: res.code, message: res.error });
        }
        case "login_cancel": {
          const res = await loginManager.cancelLogin(op.poolId, op.flowId);
          return this.reply(requestId, res.ok ? undefined : { code: res.code, message: res.error });
        }
      }
    } catch (err) {
      if (err instanceof AccountStoreError) {
        const parsed = MachineAccountsErrorCodeSchema.safeParse(err.code);
        return this.reply(requestId, {
          code: parsed.success ? parsed.data : "ACCOUNTS_UNAVAILABLE",
          message: err.message,
        });
      }
      return this.reply(requestId, { code: "ACCOUNTS_UNAVAILABLE", message: "Account operation failed" });
    }
  }
}
