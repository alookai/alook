import {
  MachineAccountsErrorCodeSchema, type MachineAccountLoginFlow, type MachineAccountsErrorCode,
  type MachineAccountsManageCommand, type MachineAccountsResultFrame, type MachineAccountsSnapshot, type MachineAccountSummary,
} from "@alook/shared";
import type { AccountAutoSwitchCoordinator } from "./account-autoswitch.js";
import type { AccountLoginManager } from "./account-login.js";
import { ACCOUNT_POOLS, AccountStoreError, DEFAULT_ACCOUNT_ID, type AccountPool, type AccountStore, type AccountSwitchReason } from "./account-store.js";

export class MachineAccountsService {
  constructor(private readonly opts: {
    store: AccountStore; coordinator: AccountAutoSwitchCoordinator;
    loginManager: AccountLoginManager; onUnsolicitedResult?: (frame: MachineAccountsResultFrame) => void;
  }) {}

  shouldPushInitialSnapshot(): boolean {
    const { states } = this.opts.store.readAllPools();
    return ACCOUNT_POOLS.some((pool) => states[pool].accounts.length >= 1 || Boolean(this.opts.loginManager.getLoginFlow(pool)));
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
          const quota = this.opts.coordinator.getCachedQuota(pool, row.isDefault ? null : row.id)?.observation ?? undefined;
          const status: MachineAccountSummary["status"] = !row.isDefault && loginAcctId === row.id ? "logging_in"
            : row.signedOutAt || (quota?.status === "error" && quota.code === "unauthorized") ? "auth_required"
            : quota?.status === "error" ? "error" : "ready";
          return {
            id: row.id, label: row.label, isDefault: row.isDefault, order: Math.max(0, Math.min(100, idx)), status,
            ...(row.cooldownUntil ? { cooldownUntil: row.cooldownUntil } : {}),
            ...(quota ? { quota: quota as MachineAccountSummary["quota"] } : {}),
          };
        });
        return {
          poolId: pool, activeAccountId: list.activeAccountId, autoSwitchEnabled: list.autoSwitchEnabled,
          switchThresholdPercent: list.switchThresholdPercent, accounts, ...(loginFlow ? { loginFlow } : {}),
        };
      }),
    };
  }

  emitAutoSwitched(info: { pool: AccountPool; previousAccountId: string | null; nextAccountId: string | null; reason: AccountSwitchReason }): void {
    if (info.reason === "manual") return;
    this.opts.onUnsolicitedResult?.({
      type: "accounts_result", snapshot: this.buildSnapshot(),
      event: { kind: "auto_switched", poolId: info.pool, fromAccountId: info.previousAccountId, toAccountId: info.nextAccountId, reason: info.reason === "auto_rate_limit" ? "rate_limited" : "quota_threshold" },
    });
  }

  emitLoginProgress(pool: AccountPool, flow: MachineAccountLoginFlow): void {
    this.opts.onUnsolicitedResult?.({
      type: "accounts_result", snapshot: this.buildSnapshot({ [pool]: flow }), event: { kind: "login_progress", poolId: pool },
    });
  }

  private reply(requestId: string, error?: { code: MachineAccountsErrorCode; message: string }): MachineAccountsResultFrame {
    return { type: "accounts_result", requestId, snapshot: this.buildSnapshot(), ...(error ? { error: { code: error.code, message: error.message.slice(0, 300) } } : {}) };
  }

  async handleManage({ requestId, operation: op }: MachineAccountsManageCommand): Promise<MachineAccountsResultFrame> {
    const { store, coordinator, loginManager } = this.opts;
    try {
      switch (op.type) {
        case "list":
          if (op.refreshQuota) await Promise.all(ACCOUNT_POOLS.map((p) => coordinator.refreshPoolQuotas(p, { force: true })));
          return this.reply(requestId);
        case "switch": {
          const prevId = store.getState(op.poolId).activeAccountId;
          const nextId = op.accountId === DEFAULT_ACCOUNT_ID ? null : op.accountId;
          store.switchAccount(op.poolId, nextId, { expectedRevision: op.expectedRevision });
          await coordinator.notifyManualSwitch(op.poolId, prevId, nextId);
          return this.reply(requestId);
        }
        case "set_policy":
          store.setPolicy(op.poolId, { autoSwitchEnabled: op.autoSwitchEnabled, switchThresholdPercent: op.switchThresholdPercent }, { expectedRevision: op.expectedRevision });
          coordinator.clearManualPin(op.poolId);
          return this.reply(requestId);
        case "reorder":
          store.reorder(op.poolId, op.accountIds, { expectedRevision: op.expectedRevision });
          return this.reply(requestId);
        case "rename":
          store.rename(op.poolId, op.accountId, op.label, { expectedRevision: op.expectedRevision });
          return this.reply(requestId);
        case "remove": {
          if (loginManager.isLoginActive(op.poolId)) return this.reply(requestId, { code: "LOGIN_IN_PROGRESS", message: "Cannot remove an account while login is in progress" });
          const wasActive = store.getState(op.poolId).activeAccountId === op.accountId;
          await store.remove(op.poolId, op.accountId, { expectedRevision: op.expectedRevision });
          coordinator.clearCachedQuota(op.poolId, op.accountId);
          if (wasActive) await coordinator.notifyManualSwitch(op.poolId, op.accountId, null, { pinManual: false });
          return this.reply(requestId);
        }
        case "login_start": {
          const res = await loginManager.startLogin(op.poolId, { ...(op.accountId ? { accountId: op.accountId } : {}), ...(op.label ? { label: op.label } : {}) });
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
        return this.reply(requestId, { code: parsed.success ? parsed.data : "ACCOUNTS_UNAVAILABLE", message: err.message });
      }
      return this.reply(requestId, { code: "ACCOUNTS_UNAVAILABLE", message: "Account operation failed" });
    }
  }
}
