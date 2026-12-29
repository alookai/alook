import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { getObservedCodexAccountEmail, resolveCodexHomeRootFromEnv } from "@alook/agent-driver/host";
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
  sanitizeAccountEmail,
  type CodexAuthFileInfo,
} from "./account-credentials.js";
import type { AccountLoginManager } from "./account-login.js";
import {
  ACCOUNT_POOLS,
  AccountStoreError,
  DEFAULT_ACCOUNT_ID,
  type AccountPool,
  type AccountStore,
  type AccountSwitchReason,
} from "./account-store.js";

const DEFAULT_AGY_STATUS_TTL_MS = 60_000;
const MAX_EMAIL_CACHE_ENTRIES = 32;

function readEnvVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value?.trim()) return value.trim();
  }
  return undefined;
}

function expandHomeDir(rawPath: string, hostHomeDir: string): string {
  return resolve(rawPath.replace(/^~(?=[/\\]|$)/, hostHomeDir));
}

function fileStatSig(filePath: string): string {
  try {
    const st = lstatSync(filePath, { bigint: true });
    if (st.isSymbolicLink()) return "symlink";
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "error";
  }
}

function isReadableFileSig(sig: string): boolean {
  return sig !== "missing" && sig !== "symlink" && sig !== "error";
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_EMAIL_CACHE_ENTRIES) map.clear();
  map.set(key, value);
}

export class MachineAccountsService {
  private readonly fileEmailCache = new Map<string, { sig: string; email?: string }>();
  private readonly codexAuthCache = new Map<string, { sig: string; info: CodexAuthFileInfo }>();
  private agyStatusCache: { geminiRoot: string; email?: string; fetchedAt: number } | null = null;
  private agyStatusInFlight: { geminiRoot: string; promise: Promise<string | undefined> } | null = null;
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

  private resolveAgyGeminiRoot(env: NodeJS.ProcessEnv): string {
    const hostHome = this.opts.store.hostHomeDir;
    const rawGeminiHome = readEnvVar(env, "GEMINI_HOME");
    return rawGeminiHome ? expandHomeDir(rawGeminiHome, hostHome) : join(hostHome, ".gemini");
  }

  private readAgyFileEmailCached(geminiRoot: string): string | undefined {
    const cliDir = join(geminiRoot, "antigravity-cli");
    const sigs = AGY_TOKEN_SLOTS.map((slot) => fileStatSig(join(cliDir, slot)));
    const sig = sigs.join("|");
    const key = `agy:${geminiRoot}`;
    const cached = this.fileEmailCache.get(key);
    if (cached && cached.sig === sig) return cached.email;
    const email = sigs.some(isReadableFileSig) ? readAgyTokenSlots(geminiRoot).email : undefined;
    setBounded(this.fileEmailCache, key, { sig, ...(email ? { email } : {}) });
    return email;
  }

  private emitSnapshotUpdate(): void {
    this.opts.onUnsolicitedResult?.({
      type: "accounts_result",
      snapshot: this.buildSnapshot(),
    });
  }

  private refreshDefaultAgyEmail(
    geminiRoot: string,
    env: NodeJS.ProcessEnv,
    opts: { force?: boolean; emitOnChange?: boolean } = {},
  ): Promise<string | undefined> {
    if (!this.opts.coordinator.isPoolInstalled("agy")) return Promise.resolve(undefined);
    const cached = this.agyStatusCache;
    const isFresh = Boolean(
      cached && cached.geminiRoot === geminiRoot && this.now() - cached.fetchedAt < this.agyStatusTtlMs(),
    );
    if (!opts.force && isFresh) return Promise.resolve(cached!.email);
    if (this.agyStatusInFlight?.geminiRoot === geminiRoot) return this.agyStatusInFlight.promise;
    const prevEmail = cached?.geminiRoot === geminiRoot ? cached.email : undefined;
    const reader = this.opts.readDefaultAgyEmail ?? ((e) => this.opts.loginManager.readDefaultAgyLoginEmail(e));
    const task = (async () => reader(env))()
      .then((raw) => sanitizeAccountEmail(raw))
      .catch(() => undefined)
      .then((email) => {
        this.agyStatusCache = { geminiRoot, ...(email ? { email } : {}), fetchedAt: this.now() };
        if (opts.emitOnChange && email !== prevEmail) this.emitSnapshotUpdate();
        return email;
      })
      .finally(() => {
        if (this.agyStatusInFlight?.promise === task) this.agyStatusInFlight = null;
      });
    this.agyStatusInFlight = { geminiRoot, promise: task };
    return task;
  }

  resolveDefaultAccountEmail(pool: AccountPool, opts: { triggerAsyncAgy?: boolean } = {}): string | undefined {
    if (pool === "devin" || pool === "opencode") return undefined;
    const env = this.readEnv();
    const hostHome = this.opts.store.hostHomeDir;

    if (pool === "claude") {
      if (
        readEnvVar(env, "ANTHROPIC_API_KEY")
        || readEnvVar(env, "ANTHROPIC_AUTH_TOKEN")
        || readEnvVar(env, "ANTHROPIC_BASE_URL")
      ) {
        return undefined;
      }
      const rawDir = readEnvVar(env, "CLAUDE_CONFIG_DIR");
      const claudeDir = rawDir ? expandHomeDir(rawDir, hostHome) : hostHome;
      const statePath = join(claudeDir, ".claude.json");
      const sig = fileStatSig(statePath);
      const key = `claude:${statePath}`;
      const cached = this.fileEmailCache.get(key);
      if (cached && cached.sig === sig) return cached.email;
      const email = isReadableFileSig(sig) ? readClaudeEmail(claudeDir) : undefined;
      setBounded(this.fileEmailCache, key, { sig, ...(email ? { email } : {}) });
      return email;
    }

    if (pool === "codex") {
      if (readEnvVar(env, "OPENAI_API_KEY") || readEnvVar(env, "CODEX_API_KEY")) return undefined;
      const rawCodexHome = readEnvVar(env, "CODEX_HOME");
      const codexHome = rawCodexHome
        ? expandHomeDir(rawCodexHome, hostHome)
        : resolveCodexHomeRootFromEnv(env, { defaultHomeDir: hostHome });
      const authPath = join(codexHome, "auth.json");
      const sig = fileStatSig(authPath);
      let entry = this.codexAuthCache.get(authPath);
      if (!entry || entry.sig !== sig) {
        const info: CodexAuthFileInfo = isReadableFileSig(sig) ? readCodexAuthFile(codexHome) : { kind: "missing" };
        entry = { sig, info };
        setBounded(this.codexAuthCache, authPath, entry);
      }
      if (entry.info.kind === "api_key") return undefined;
      if (entry.info.kind === "oauth" && entry.info.email) return entry.info.email;
      return sanitizeAccountEmail(
        this.opts.coordinator.getObservedEmail("codex", null) ?? getObservedCodexAccountEmail(codexHome),
      );
    }

    const geminiRoot = this.resolveAgyGeminiRoot(env);
    const fileEmail = this.readAgyFileEmailCached(geminiRoot);
    if (fileEmail) return fileEmail;
    const cached = this.agyStatusCache;
    const fresh = Boolean(
      cached && cached.geminiRoot === geminiRoot && this.now() - cached.fetchedAt < this.agyStatusTtlMs(),
    );
    if (fresh) return cached!.email;
    if (opts.triggerAsyncAgy !== false && this.opts.coordinator.isPoolInstalled("agy")) {
      void this.refreshDefaultAgyEmail(geminiRoot, env, { emitOnChange: true });
    }
    return cached?.geminiRoot === geminiRoot ? cached.email : undefined;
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
            const geminiRoot = this.resolveAgyGeminiRoot(env);
            const agyRefresh = this.readAgyFileEmailCached(geminiRoot)
              ? Promise.resolve(undefined)
              : this.refreshDefaultAgyEmail(geminiRoot, env, { force: true });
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
