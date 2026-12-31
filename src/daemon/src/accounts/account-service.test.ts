import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderQuotaObservation } from "@alook/agent-driver";
import { readCodexQuota } from "@alook/agent-driver/host";
import {
  MACHINE_ACCOUNTS_CAPABILITY,
  MACHINE_ACCOUNTS_REACTIVE_CAPABILITY,
  MachineAccountsResultFrameSchema,
  type MachineAccountsResultFrame,
} from "@alook/shared";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import type { DaemonOpEvent } from "../telemetry/index.js";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import { AgentRouter } from "../manager/agent-router.js";
import { createDaemon } from "../daemon/create-daemon.js";
import { fakeDriver, FakeSocket, stubLogger } from "../test-utils/daemon-test-harness.js";
import { AccountAutoSwitchCoordinator } from "./account-autoswitch.js";
import { AccountLoginManager, type LoginChildProcess } from "./account-login.js";
import { MachineAccountsService } from "./account-service.js";
import { AccountStore } from "./account-store.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "account-service-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function quotaWithRemaining(remainingPercent: number, planName?: string): ProviderQuotaObservation {
  return {
    status: "available",
    sourceEpoch: "A".repeat(22),
    ...(planName ? { planName } : {}),
    freshForSeconds: 300,
    limits: [
      {
        bucket: {
          limitId: "five_hour",
          product: { kind: "reported", id: "claude", displayName: "Claude" },
          model: { kind: "not_applicable" },
          window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hour usage limit" },
        },
        usedPercent: 100 - remainingPercent,
      },
    ],
  };
}

function fakeLoginChild(): LoginChildProcess & { emitStdout: (text: string) => void; closeWith: (code: number) => void; writes: string[] } {
  const proc = new EventEmitter() as LoginChildProcess & {
    emitStdout: (text: string) => void;
    closeWith: (code: number) => void;
    writes: string[];
  };
  proc.writes = [];
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { destroyed: false, write: (c: string) => { proc.writes.push(c); return true; } };
  proc.kill = vi.fn(() => true);
  proc.emitStdout = (text: string) => { proc.stdout?.emit("data", Buffer.from(text)); };
  proc.closeWith = (code: number) => { proc.emit("close", code, null); };
  return proc;
}

function fakeCodexRpcSpawn(email: string) {
  return vi.fn(() => {
    const proc = new EventEmitter() as EventEmitter & {
      stdin: { write: ReturnType<typeof vi.fn>; destroyed: boolean };
      stdout: EventEmitter;
      stderr: EventEmitter;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: ReturnType<typeof vi.fn>;
    };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = vi.fn(() => {
      proc.exitCode = 0;
      proc.emit("exit", 0, null);
      return true;
    });
    const emit = (payload: unknown) => { proc.stdout.emit("data", Buffer.from(JSON.stringify(payload) + "\n")); };
    proc.stdin = {
      destroyed: false,
      write: vi.fn((chunk: string) => {
        for (const line of chunk.split("\n").map((l) => l.trim()).filter(Boolean)) {
          const msg = JSON.parse(line) as { id?: number; method?: string };
          queueMicrotask(() => {
            if (msg.method === "initialize") {
              emit({ id: msg.id, result: {} });
            } else if (msg.method === "account/read") {
              emit({ id: msg.id, result: { account: { type: "chatgpt", email } } });
            } else if (msg.method === "account/rateLimits/read") {
              emit({
                id: msg.id,
                result: { rateLimits: { planType: "plus", primary: { usedPercent: 12, windowDurationMins: 300 } } },
              });
            }
          });
        }
        return true;
      }),
    };
    return proc;
  });
}

describe("MachineAccountsService & WS contract", () => {
  it("handles all 9 accounts:manage operations with strict Zod contract parity and global revision conflicts", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const { account: a1 } = store.addOrUpdateAccount("claude", { id: "acc_1", label: "Work" });
    const { account: a2 } = store.addOrUpdateAccount("claude", { id: "acc_2", label: "Personal" });
    const probeQuota = vi.fn(async () => quotaWithRemaining(65));
    const unsolicited: MachineAccountsResultFrame[] = [];

    let service!: MachineAccountsService;
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota,
      onAccountSwitched: (ev) => { service.emitAutoSwitched(ev); },
    });
    const child = fakeLoginChild();
    const loginManager = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/claude",
      spawn: () => child,
      terminateProcess: vi.fn(),
      onUpdate: (pool, flow) => { service.emitLoginProgress(pool, flow); },
    });
    service = new MachineAccountsService({
      store,
      coordinator,
      loginManager,
      onUnsolicitedResult: (frame) => { unsolicited.push(MachineAccountsResultFrameSchema.parse(frame)); },
    });

    // 1. list with refreshQuota
    const listed = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_list",
      operation: { type: "list", refreshQuota: true },
    }));
    expect(listed.requestId).toBe("req_list");
    expect(listed.snapshot.revision).toBe(2);
    expect(probeQuota).toHaveBeenCalled();
    const claudePool = listed.snapshot.pools.find((p) => p.poolId === "claude")!;
    expect(claudePool.accounts.map((a) => a.id)).toEqual(["default", a1.id, a2.id]);
    expect(claudePool.accounts[1]?.quota?.status).toBe("available");

    // 2. switch + stale expectedRevision -> ACCOUNTS_CONFLICT with fresh snapshot
    const switched = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_sw",
      operation: { type: "switch", poolId: "claude", accountId: a1.id, expectedRevision: 2 },
    }));
    expect(switched.error).toBeUndefined();
    expect(switched.snapshot.revision).toBe(3);

    const conflict = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_conflict",
      operation: { type: "rename", poolId: "claude", accountId: a1.id, label: "Stale", expectedRevision: 2 },
    }));
    expect(conflict.error?.code).toBe("ACCOUNTS_CONFLICT");
    expect(conflict.snapshot.revision).toBe(3);

    // 3. set_policy across another pool bumps global revision
    const policyRes = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_pol",
      operation: { type: "set_policy", poolId: "codex", autoSwitchEnabled: true, switchThresholdPercent: 10, expectedRevision: 3 },
    }));
    expect(policyRes.snapshot.revision).toBe(4);

    // 4. reorder & 5. rename
    const reordered = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_ord",
      operation: { type: "reorder", poolId: "claude", accountIds: [a2.id, "default", a1.id], expectedRevision: 4 },
    }));
    expect(reordered.snapshot.pools.find((p) => p.poolId === "claude")?.accounts.map((a) => a.id)).toEqual([a2.id, "default", a1.id]);

    const renamed = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_ren",
      operation: { type: "rename", poolId: "claude", accountId: a2.id, label: "Alt Pro", expectedRevision: 5 },
    }));
    expect(renamed.snapshot.pools.find((p) => p.poolId === "claude")?.accounts[0]?.label).toBe("Alt Pro");

    // 6. login_start (including re-auth accountId guard), remove-while-logging-in guard, 7. login_submit_code, 8. login_cancel
    const started = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_ls",
      operation: { type: "login_start", poolId: "claude", label: "New One" },
    }));
    const flowId = started.snapshot.pools.find((p) => p.poolId === "claude")?.loginFlow?.flowId;
    expect(flowId).toBeTruthy();

    // Remove refused while login is in progress
    const remBlocked = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_rem_blocked",
      operation: { type: "remove", poolId: "claude", accountId: a1.id, expectedRevision: 6 },
    }));
    expect(remBlocked.error?.code).toBe("LOGIN_IN_PROGRESS");

    child.emitStdout("Open https://claude.ai/oauth/login and paste code:\n");
    expect(unsolicited.at(-1)?.event).toEqual({ kind: "login_progress", poolId: "claude" });
    expect(unsolicited.at(-1)?.snapshot.pools.find((p) => p.poolId === "claude")?.loginFlow?.status).toBe("awaiting_code");

    const submitted = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_code",
      operation: { type: "login_submit_code", poolId: "claude", flowId: flowId!, code: "CODE-123" },
    }));
    expect(submitted.error).toBeUndefined();
    expect(child.writes).toEqual(["CODE-123\n"]);

    const cancelled = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_cancel",
      operation: { type: "login_cancel", poolId: "claude", flowId: flowId! },
    }));
    expect(cancelled.error).toBeUndefined();
    expect(unsolicited.at(-1)?.snapshot.pools.find((p) => p.poolId === "claude")?.loginFlow?.status).toBe("cancelled");

    // In-place re-auth accepts existing accountId
    const reauthChild = fakeLoginChild();
    const reauthStarted = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_reauth",
      operation: { type: "login_start", poolId: "claude", accountId: a1.id },
    }));
    expect(reauthStarted.error).toBeUndefined();
    const reauthFlowId = reauthStarted.snapshot.pools.find((p) => p.poolId === "claude")?.loginFlow?.flowId;
    expect(reauthFlowId).toBeTruthy();
    await service.handleManage({
      type: "accounts:manage",
      requestId: "req_reauth_cancel",
      operation: { type: "login_cancel", poolId: "claude", flowId: reauthFlowId ?? "" },
    });
    void reauthChild;

    // 9. remove active account -> falls back to Default, clears removed quota cache, and does NOT pin Default
    const removed = MachineAccountsResultFrameSchema.parse(await service.handleManage({
      type: "accounts:manage",
      requestId: "req_rem",
      operation: { type: "remove", poolId: "claude", accountId: a1.id, expectedRevision: 6 },
    }));
    expect(removed.snapshot.pools.find((p) => p.poolId === "claude")?.activeAccountId).toBeNull();
    expect(coordinator.getCachedQuota("claude", a1.id)).toBeNull();
  });

  it("does not block switch reply on slow quota probe, pushes refreshed quota when probe settles, and pushes initial snapshot for active loginFlow", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    let resolveProbe!: (obs: ProviderQuotaObservation | null) => void;
    const delayedProbe = new Promise<ProviderQuotaObservation | null>((r) => { resolveProbe = r; });
    const onQuotaRefreshed = vi.fn();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: () => delayedProbe,
      onQuotaRefreshed,
    });
    const child = fakeLoginChild();
    const loginManager = new AccountLoginManager({
      store,
      hostHomeDir: root,
      resolveCommand: () => "/usr/local/bin/claude",
      spawn: () => child,
      terminateProcess: vi.fn(),
    });
    const service = new MachineAccountsService({ store, coordinator, loginManager });

    // Single-account idle machine does NOT push initial snapshot
    expect(service.shouldPushInitialSnapshot()).toBe(false);

    // Active loginFlow DOES trigger initial snapshot push
    await loginManager.startLogin("claude");
    expect(service.shouldPushInitialSnapshot()).toBe(true);
    await loginManager.cancelAll();

    // Switch reply resolves immediately without blocking on slow quota probe
    store.addOrUpdateAccount("claude", { id: "acc_1", label: "One" });
    const switched = await service.handleManage({
      type: "accounts:manage",
      requestId: "req_fast_sw",
      operation: { type: "switch", poolId: "claude", accountId: "acc_1", expectedRevision: 1 },
    });
    expect(switched.error).toBeUndefined();
    expect(switched.snapshot.pools.find((p) => p.poolId === "claude")?.activeAccountId).toBe("acc_1");

    // Once background probe resolves, onQuotaRefreshed fires immediately for telemetry sync
    resolveProbe(quotaWithRemaining(88));
    await vi.waitFor(() => {
      expect(onQuotaRefreshed).toHaveBeenCalledWith("claude", "acc_1", expect.objectContaining({ status: "available" }));
    });
  });

  it("emits unsolicited auto_switched accounts_result on proactive threshold switch", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("claude", { id: "acc_backup", label: "Backup" });
    store.setPolicy("claude", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    const unsolicited: MachineAccountsResultFrame[] = [];
    let service!: MachineAccountsService;
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: async () => quotaWithRemaining(80),
      onAccountSwitched: (ev) => { service.emitAutoSwitched(ev); },
    });
    const loginManager = new AccountLoginManager({ store, hostHomeDir: root, spawn: () => fakeLoginChild() });
    service = new MachineAccountsService({
      store,
      coordinator,
      loginManager,
      onUnsolicitedResult: (frame) => { unsolicited.push(MachineAccountsResultFrameSchema.parse(frame)); },
    });

    await expect(coordinator.observeActiveQuota("claude", quotaWithRemaining(2))).resolves.toBe(true);
    expect(unsolicited).toHaveLength(1);
    expect(unsolicited[0]?.requestId).toBeUndefined();
    expect(unsolicited[0]?.event).toEqual({
      kind: "auto_switched",
      poolId: "claude",
      fromAccountId: null,
      toAccountId: "acc_backup",
      reason: "quota_threshold",
    });
  });

  it("advertises MACHINE_ACCOUNTS_CAPABILITY in AgentRouter.buildReady() only when reportAccountsResult exists", () => {
    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("claude"),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      logger: stubLogger(),
    });
    const baseChannel = {
      onCommand: vi.fn(),
      reportReady: vi.fn(async () => {}),
      reportSessionError: vi.fn(),
      reportAgentActivity: vi.fn(),
      reportAgentSession: vi.fn(),
    };

    const withoutAccounts = new AgentRouter({ manager: mgr, channel: baseChannel as never, runtimeReport: [], logger: stubLogger() });
    expect(withoutAccounts.buildReady().capabilities).not.toContain(MACHINE_ACCOUNTS_CAPABILITY);
    expect(withoutAccounts.buildReady().capabilities).not.toContain(MACHINE_ACCOUNTS_REACTIVE_CAPABILITY);

    const withAccounts = new AgentRouter({
      manager: mgr,
      channel: { ...baseChannel, reportAccountsResult: vi.fn() } as never,
      runtimeReport: [],
      logger: stubLogger(),
    });
    expect(withAccounts.buildReady().capabilities).toContain(MACHINE_ACCOUNTS_CAPABILITY);
    expect(withAccounts.buildReady().capabilities).toContain(MACHINE_ACCOUNTS_REACTIVE_CAPABILITY);
  });

  it("pushes initial unsolicited accounts_result on WS connect only when a pool has >= 2 accounts and handles accounts:manage over WS", async () => {
    const root = makeTmp();
    const accountsDir = join(root, "accounts");
    const store = new AccountStore({ accountsDir, hostHomeDir: root });
    store.addOrUpdateAccount("claude", { id: "acc_multi", label: "Multi" });

    const sockets: FakeSocket[] = [];
    const daemon = await createDaemon({
      machineKey: "cmk_test",
      serverUrl: "http://127.0.0.1:9",
      serverWsUrl: "ws://127.0.0.1:9",
      webSocketFactory: (url, headers) => {
        const ws = new FakeSocket(url, headers);
        sockets.push(ws);
        return ws;
      },
      runtimeReport: [{ id: "claude", status: "healthy" }],
      driverFor: () => fakeDriver("claude"),
      capabilities: [],
      workingDirectoryBase: join(root, "work"),
      accountsDir,
      hostHomeDir: root,
      logger: stubLogger(),
    });

    try {
      const ws = sockets[0]!;
      const initialPush = ws.waitForFrame((f) => f.type === "accounts_result" && f.requestId === undefined);
      ws.emit("open");
      const pushed = MachineAccountsResultFrameSchema.parse(await initialPush);
      expect(pushed.snapshot.pools.find((p) => p.poolId === "claude")?.accounts).toHaveLength(2);

      // Verify ready frame advertises accounts-v1 and accounts-v1-reactive
      const readyFrames = ws.sent.map((s) => JSON.parse(s) as { type?: string; capabilities?: string[] }).filter((f) => f.type === "ready");
      expect(readyFrames.at(-1)?.capabilities).toContain(MACHINE_ACCOUNTS_CAPABILITY);
      expect(readyFrames.at(-1)?.capabilities).toContain(MACHINE_ACCOUNTS_REACTIVE_CAPABILITY);

      // Send accounts:manage over WS and receive matching accounts_result
      const replyPromise = ws.waitForFrame((f) => f.type === "accounts_result" && f.requestId === "ws_req_1");
      ws.emit("message", JSON.stringify({
        type: "accounts:manage",
        requestId: "ws_req_1",
        operation: { type: "list" },
      }));
      const reply = MachineAccountsResultFrameSchema.parse(await replyPromise);
      expect(reply.requestId).toBe("ws_req_1");
      expect(reply.snapshot.revision).toBe(1);
    } finally {
      await daemon.stop();
    }
  });

  it("exposes managed email after rename, resolves default emails with caches, and omits Devin/OpenCode", async () => {
    const root = makeTmp();
    const customClaudeDir = join(root, "custom-claude");
    const codexDir = join(root, ".codex");
    const geminiDir = join(root, ".gemini");
    mkdirSync(customClaudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(join(geminiDir, "antigravity-cli"), { recursive: true });
    mkdirSync(join(root, ".local", "share", "devin"), { recursive: true });
    mkdirSync(join(root, ".local", "share", "opencode"), { recursive: true });

    const claudeFile = join(root, ".claude.json");
    writeFileSync(claudeFile, JSON.stringify({ oauthAccount: { emailAddress: "default@claude.test" } }));
    writeFileSync(
      join(customClaudeDir, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "custom@claude.test" } }),
    );
    const jwtPayload = Buffer.from(JSON.stringify({ email: "file@codex.test" }), "utf8").toString("base64url");
    const codexAuthFile = join(codexDir, "auth.json");
    writeFileSync(
      codexAuthFile,
      JSON.stringify({ tokens: { access_token: "tok", id_token: `h.${jwtPayload}.s` } }),
    );
    writeFileSync(
      join(root, ".local", "share", "devin", "credentials.toml"),
      'windsurf_api_key = "sk-devin-secret"\n',
    );
    writeFileSync(
      join(root, ".local", "share", "opencode", "auth.json"),
      JSON.stringify({ opencode: { type: "api", key: "sk-opencode-secret" } }),
    );

    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("claude", { id: "acc_work", label: "work@claude.test", email: "work@claude.test" });
    store.rename("claude", "acc_work", "Work Primary");

    let env: NodeJS.ProcessEnv = {};
    let nowMs = 1_000_000;
    let resolveAgyEmail!: (email: string | undefined) => void;
    const agyReader = vi.fn(
      () => new Promise<string | undefined>((resolve) => { resolveAgyEmail = resolve; }),
    );
    const unsolicited: MachineAccountsResultFrame[] = [];
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: async (pool, _id, opts) => {
        if (pool === "codex") {
          return readCodexQuota({
            ...opts,
            command: "/usr/local/bin/codex",
            spawn: fakeCodexRpcSpawn("keychain@codex.test") as never,
            cleanup: async () => {},
          });
        }
        return quotaWithRemaining(82, "Pro");
      },
      isPoolInstalled: (pool) => pool === "claude" || pool === "codex" || pool === "agy",
    });
    expect(coordinator.buildQuotaReadOptions("codex", null).home).toBe(root);
    const loginManager = new AccountLoginManager({ store, hostHomeDir: root, spawn: () => fakeLoginChild() });
    const service = new MachineAccountsService({
      store,
      coordinator,
      loginManager,
      env: () => env,
      now: () => nowMs,
      readDefaultAgyEmail: agyReader,
      agyStatusTtlMs: 30_000,
      onUnsolicitedResult: (frame) => { unsolicited.push(MachineAccountsResultFrameSchema.parse(frame)); },
    });

    // Initial snapshot: Claude & Codex file emails + renamed managed email; AGY non-blocking; Devin/OpenCode undefined
    const snap1 = MachineAccountsResultFrameSchema.parse({
      type: "accounts_result",
      snapshot: service.buildSnapshot(),
    }).snapshot;
    const claude1 = snap1.pools.find((p) => p.poolId === "claude")!;
    expect(claude1.accounts.find((a) => a.isDefault)?.email).toBe("default@claude.test");
    expect(claude1.accounts.find((a) => a.id === "acc_work")).toMatchObject({
      label: "Work Primary",
      email: "work@claude.test",
    });
    expect(snap1.pools.find((p) => p.poolId === "codex")?.accounts[0]?.email).toBe("file@codex.test");
    expect(snap1.pools.find((p) => p.poolId === "agy")?.accounts[0]?.email).toBeUndefined();
    expect(snap1.pools.find((p) => p.poolId === "devin")?.accounts[0]?.email).toBeUndefined();
    expect(snap1.pools.find((p) => p.poolId === "opencode")?.accounts[0]?.email).toBeUndefined();
    expect(agyReader).toHaveBeenCalledTimes(1);

    // Concurrent buildSnapshot coalesces single-flight AGY status read
    service.buildSnapshot();
    expect(agyReader).toHaveBeenCalledTimes(1);

    // Resolving Keychain AGY email emits unsolicited snapshot and caches within TTL
    resolveAgyEmail("keychain@agy.test");
    await vi.waitFor(() => {
      expect(unsolicited).toHaveLength(1);
      expect(unsolicited[0]?.snapshot.pools.find((p) => p.poolId === "agy")?.accounts[0]?.email)
        .toBe("keychain@agy.test");
    });
    nowMs += 10_000;
    expect(service.resolveDefaultAccountEmail("agy")).toBe("keychain@agy.test");
    expect(agyReader).toHaveBeenCalledTimes(1);

    // P2-1: stale AGY probe must not clobber cache or emit after GEMINI_HOME changes mid-flight
    let resolveStaleAgy!: (email: string | undefined) => void;
    agyReader.mockImplementationOnce(
      () => new Promise<string | undefined>((resolve) => { resolveStaleAgy = resolve; }),
    );
    const altGeminiA = join(root, "gemini-a");
    const altGeminiB = join(root, "gemini-b");
    env = { GEMINI_HOME: altGeminiA };
    expect(service.resolveDefaultAccountEmail("agy")).toBeUndefined();
    env = { GEMINI_HOME: altGeminiB };
    const beforeStaleCount = unsolicited.length;
    resolveStaleAgy("stale@agy.test");
    await Promise.resolve();
    await Promise.resolve();
    expect(unsolicited).toHaveLength(beforeStaleCount);
    expect(service.resolveDefaultAccountEmail("agy", { triggerAsyncAgy: false })).toBeUndefined();

    // AGY reader throw is caught safely; file-first token slot overrides Keychain & skips status on refreshQuota
    agyReader.mockRejectedValueOnce(new Error("agy boom"));
    expect(service.resolveDefaultAccountEmail("agy")).toBeUndefined();
    await Promise.resolve();
    await Promise.resolve();

    env = {};
    nowMs += 60_000;
    writeFileSync(
      join(geminiDir, "antigravity-cli", "antigravity-oauth-token-unified"),
      JSON.stringify({ access_token: "ya29.tok", email: "file@agy.test" }),
    );
    expect(service.resolveDefaultAccountEmail("agy")).toBe("file@agy.test");
    const altAgyDir = join(root, "alt-agy-dir");
    mkdirSync(join(altAgyDir, "antigravity-cli"), { recursive: true });
    writeFileSync(
      join(altAgyDir, "antigravity-cli", "antigravity-oauth-token"),
      JSON.stringify({ access_token: "ya29.alt", email: "alt-dir@agy.test" }),
    );
    env = { AGY_GEMINI_DIR: altAgyDir };
    expect(service.resolveDefaultAccountEmail("agy")).toBe("alt-dir@agy.test");
    env = { GEMINI_DIR: altAgyDir };
    expect(service.resolveDefaultAccountEmail("agy")).toBe("alt-dir@agy.test");
    // P1-1: AGY_APP_DATA_DIR alone, combined with GEMINI_HOME, cache separation, and traversal guard
    mkdirSync(join(geminiDir, "sessions", "slot-a"), { recursive: true });
    writeFileSync(
      join(geminiDir, "sessions", "slot-a", "antigravity-oauth-token-unified"),
      JSON.stringify({ access_token: "ya29.slota", email: "slot-a@agy.test" }),
    );
    env = { AGY_APP_DATA_DIR: "sessions/slot-a" };
    expect(service.resolveDefaultAccountEmail("agy")).toBe("slot-a@agy.test");

    mkdirSync(join(altAgyDir, "sessions", "slot-b"), { recursive: true });
    writeFileSync(
      join(altAgyDir, "sessions", "slot-b", "antigravity-oauth-token-unified"),
      JSON.stringify({ access_token: "ya29.slotb", email: "slot-b@agy.test" }),
    );
    env = { GEMINI_HOME: altAgyDir, AGY_APP_DATA_DIR: "sessions/slot-b" };
    expect(service.resolveDefaultAccountEmail("agy")).toBe("slot-b@agy.test");

    // Traversal AGY_APP_DATA_DIR is rejected without leaking outside geminiRoot
    env = { AGY_APP_DATA_DIR: "../custom-claude" };
    expect(service.resolveDefaultAccountEmail("agy", { triggerAsyncAgy: false })).toBeUndefined();

    // Keychain AGY status cache separates entries when AGY_APP_DATA_DIR changes
    let resolveSlotKeychainA!: (email: string | undefined) => void;
    let resolveSlotKeychainB!: (email: string | undefined) => void;
    agyReader
      .mockImplementationOnce(() => new Promise<string | undefined>((r) => { resolveSlotKeychainA = r; }))
      .mockImplementationOnce(() => new Promise<string | undefined>((r) => { resolveSlotKeychainB = r; }));
    env = { AGY_APP_DATA_DIR: "kc-slot-a" };
    expect(service.resolveDefaultAccountEmail("agy")).toBeUndefined();
    resolveSlotKeychainA("kc-a@agy.test");
    await vi.waitFor(() => {
      expect(service.resolveDefaultAccountEmail("agy", { triggerAsyncAgy: false })).toBe("kc-a@agy.test");
    });
    env = { AGY_APP_DATA_DIR: "kc-slot-b" };
    expect(service.resolveDefaultAccountEmail("agy")).toBeUndefined();
    resolveSlotKeychainB("kc-b@agy.test");
    await vi.waitFor(() => {
      expect(service.resolveDefaultAccountEmail("agy", { triggerAsyncAgy: false })).toBe("kc-b@agy.test");
    });
    env = {};
    const forced = await service.handleManage({
      type: "accounts:manage",
      requestId: "req_force_agy_file",
      operation: { type: "list", refreshQuota: true },
    });
    expect(forced.snapshot.pools.find((p) => p.poolId === "agy")?.accounts[0]?.email).toBe("file@agy.test");

    // Claude mtime invalidation, CLAUDE_CONFIG_DIR override, and custom-auth / cloud-gateway suppression
    writeFileSync(claudeFile, JSON.stringify({ oauthAccount: { emailAddress: "updated@claude.test" } }));
    const futureDate = new Date(Date.now() + 5_000);
    utimesSync(claudeFile, futureDate, futureDate);
    expect(service.resolveDefaultAccountEmail("claude")).toBe("updated@claude.test");
    env = { CLAUDE_CONFIG_DIR: customClaudeDir };
    expect(service.resolveDefaultAccountEmail("claude")).toBe("custom@claude.test");
    for (const suppressedEnv of [
      { ANTHROPIC_API_KEY: "sk-ant-key" },
      { CLAUDE_CODE_OAUTH_TOKEN: "oauth-tok" },
      { CLAUDE_CODE_USE_BEDROCK: "1" },
      { CLAUDE_CODE_USE_VERTEX: "true" },
      { CLAUDE_CODE_USE_FOUNDRY: "1" },
    ]) {
      env = suppressedEnv;
      expect(service.resolveDefaultAccountEmail("claude")).toBeUndefined();
    }
    env = { CLAUDE_CODE_USE_BEDROCK: "0" };
    expect(service.resolveDefaultAccountEmail("claude")).toBe("updated@claude.test");

    // Codex OPENAI_API_KEY suppression (env & auth.json) and Keychain RPC fallback when auth.json is absent
    env = { OPENAI_API_KEY: "sk-openai-key" };
    expect(service.resolveDefaultAccountEmail("codex")).toBeUndefined();
    env = {};
    writeFileSync(codexAuthFile, JSON.stringify({ OPENAI_API_KEY: "sk-file-key" }));
    utimesSync(codexAuthFile, futureDate, futureDate);
    await coordinator.probeAccount("codex", null, { force: true });
    expect(service.resolveDefaultAccountEmail("codex")).toBeUndefined();

    rmSync(codexAuthFile);
    await coordinator.probeAccount("codex", null, { force: true });
    expect(service.resolveDefaultAccountEmail("codex")).toBe("keychain@codex.test");
  });

  it("auto-probes missing active/default quotas on list without blocking and coalesces opens", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("claude", { id: "acc_alt", label: "Alt", email: "alt@claude.test" });
    store.switchAccount("claude", "acc_alt");

    const resolvers = new Map<string, () => void>();
    const probeQuota = vi.fn(
      async (pool: string, accountId: string | null, opts: { env?: NodeJS.ProcessEnv; home?: string }) => {
      const key = `${pool}:${accountId ?? "default"}`;
      await new Promise<void>((resolve) => { resolvers.set(key, resolve); });
      if (pool === "codex") {
        return readCodexQuota({
          ...opts,
          command: "/usr/local/bin/codex",
          spawn: fakeCodexRpcSpawn("rpc@codex.test") as never,
          cleanup: async () => {},
        });
      }
      return quotaWithRemaining(88, "Max");
    });
    const unsolicited: MachineAccountsResultFrame[] = [];
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: probeQuota as never,
      isPoolInstalled: (pool) => pool === "claude" || pool === "codex",
    });
    const loginManager = new AccountLoginManager({ store, hostHomeDir: root, spawn: () => fakeLoginChild() });
    const service = new MachineAccountsService({
      store,
      coordinator,
      loginManager,
      onUnsolicitedResult: (frame) => { unsolicited.push(MachineAccountsResultFrameSchema.parse(frame)); },
    });

    // Two concurrent list opens return immediately and coalesce into a single probe per missing active/default slot
    const listOp = { type: "list" as const, refreshQuota: false };
    const [r1, r2] = await Promise.all([
      service.handleManage({ type: "accounts:manage", requestId: "req_1", operation: listOp }),
      service.handleManage({ type: "accounts:manage", requestId: "req_2", operation: listOp }),
    ]);
    expect(r1.requestId).toBe("req_1");
    expect(r2.requestId).toBe("req_2");
    // claude:acc_alt, claude:default, codex:default (agy uninstalled, devin/opencode reactive)
    expect(probeQuota).toHaveBeenCalledTimes(3);

    for (const resolve of resolvers.values()) resolve();
    await vi.waitFor(() => {
      expect(unsolicited.length).toBeGreaterThanOrEqual(1);
      const latest = unsolicited.at(-1)!.snapshot;
      const claude = latest.pools.find((p) => p.poolId === "claude")!;
      const codex = latest.pools.find((p) => p.poolId === "codex")!;
      expect(claude.accounts.find((a) => a.isDefault)?.quota).toMatchObject({ status: "available", planName: "Max" });
      expect(claude.accounts.find((a) => a.id === "acc_alt")?.quota).toMatchObject({
        status: "available",
        planName: "Max",
      });
      expect(codex.accounts[0]?.email).toBe("rpc@codex.test");
      expect(codex.accounts[0]?.quota).toMatchObject({ status: "available", planName: "Plus" });
    });

    // Subsequent list open with warm cache does not re-probe
    await service.handleManage({ type: "accounts:manage", requestId: "req_3", operation: listOp });
    expect(probeQuota).toHaveBeenCalledTimes(3);
  });

  it("probes all inactive extra accounts, null observations, retryable errors, and expired entries on open while suppressing unchanged unsolicited pushes", async () => {
    const root = makeTmp();
    let nowMs = Date.parse("2026-12-30T12:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => nowMs });
    store.addOrUpdateAccount("agy", { id: "acc_active", label: "Active", email: "active@agy.test" });
    store.addOrUpdateAccount("agy", { id: "acc_extra_1", label: "Extra 1", email: "extra1@agy.test" });
    store.addOrUpdateAccount("agy", { id: "acc_extra_2", label: "Extra 2", email: "extra2@agy.test" });
    store.switchAccount("agy", "acc_active");

    const callOrder: Array<string | null> = [];
    let extra1Attempt = 0;
    let extra2Attempt = 0;
    const probeQuota = vi.fn(async (_pool: string, accountId: string | null) => {
      callOrder.push(accountId);
      if (accountId === "acc_extra_1") {
        extra1Attempt += 1;
        return extra1Attempt === 1 ? null : quotaWithRemaining(66, "Pro");
      }
      if (accountId === "acc_extra_2") {
        extra2Attempt += 1;
        return extra2Attempt === 1
          ? ({ status: "error", sourceEpoch: "E".repeat(22), code: "network", retryable: true } as const)
          : quotaWithRemaining(77, "Pro");
      }
      return quotaWithRemaining(88, "Pro");
    });

    const unsolicited: MachineAccountsResultFrame[] = [];
    const openTelemetry: DaemonOpEvent[] = [];
    let serviceRef: MachineAccountsService | null = null;
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      now: () => nowMs,
      probeQuota: probeQuota as never,
      isPoolInstalled: (pool) => pool === "agy",
      onQuotaObserved: () => { serviceRef?.notifyQuotaObserved(); },
    });
    const loginManager = new AccountLoginManager({ store, hostHomeDir: root, spawn: () => fakeLoginChild() });
    const service = new MachineAccountsService({
      store,
      coordinator,
      loginManager,
      now: () => nowMs,
      coalesceMs: 10,
      onUnsolicitedResult: (frame) => { unsolicited.push(MachineAccountsResultFrameSchema.parse(frame)); },
      onOpTelemetry: (ev) => { openTelemetry.push(ev); },
    });
    serviceRef = service;

    // Before any manage op (outside active manage window), even with extra accounts,
    // daemon-telemetry observeActiveQuota emits ZERO unsolicited WS frames (0 WS-DO D1 writes)
    await coordinator.observeActiveQuota("agy", quotaWithRemaining(91, "Pro"), "acc_active");
    await new Promise((r) => setTimeout(r, 25));
    expect(unsolicited).toHaveLength(0);

    // Open Manage Accounts (refreshQuota: false) -> immediately includes telemetry active quota AND probes default + inactive extras
    const opened = await service.handleManage({
      type: "accounts:manage",
      requestId: "req_open_1",
      operation: { type: "list", refreshQuota: false },
    });
    const agyOpened = opened.snapshot.pools.find((p) => p.poolId === "agy")!;
    expect(agyOpened.accounts.find((a) => a.id === "acc_active")?.quota).toMatchObject({
      status: "available",
      limits: [expect.objectContaining({ usedPercent: 9 })],
    });

    // Wait for background fill of default + acc_extra_1 (null) + acc_extra_2 (retryable network error)
    await vi.waitFor(() => {
      expect(callOrder).toEqual([null, "acc_extra_1", "acc_extra_2"]);
      const latest = unsolicited.at(-1)!.snapshot.pools.find((p) => p.poolId === "agy")!;
      expect(latest.accounts.find((a) => a.isDefault)?.quota?.status).toBe("available");
      expect(latest.accounts.find((a) => a.id === "acc_extra_2")?.quota).toMatchObject({
        status: "error",
        code: "network",
      });
    });

    // Within active manage window, repeating identical observation emits ZERO redundant unsolicited frames,
    // while an actual quota change emits a coalesced update
    const countBeforeRepeat = unsolicited.length;
    await coordinator.observeActiveQuota("agy", quotaWithRemaining(91, "Pro"), "acc_active");
    await new Promise((r) => setTimeout(r, 25));
    expect(unsolicited).toHaveLength(countBeforeRepeat);

    await coordinator.observeActiveQuota("agy", quotaWithRemaining(55, "Pro"), "acc_active");
    await vi.waitFor(() => {
      expect(unsolicited.length).toBeGreaterThan(countBeforeRepeat);
    });

    // Re-opening retries null (acc_extra_1) and retryable error (acc_extra_2) without re-probing fresh active/default
    callOrder.length = 0;
    await service.handleManage({
      type: "accounts:manage",
      requestId: "req_open_2",
      operation: { type: "list", refreshQuota: false },
    });
    await vi.waitFor(() => {
      expect(callOrder).toEqual(["acc_extra_1", "acc_extra_2"]);
      const latest = unsolicited.at(-1)!.snapshot.pools.find((p) => p.poolId === "agy")!;
      expect(latest.accounts.find((a) => a.id === "acc_extra_1")?.quota?.status).toBe("available");
      expect(latest.accounts.find((a) => a.id === "acc_extra_2")?.quota?.status).toBe("available");
    });

    // Warm 0ms cache-hit open emits ZERO daemon.quota_probe telemetry events
    const telemetryCountBeforeWarmOpen = openTelemetry.length;
    await service.handleManage({
      type: "accounts:manage",
      requestId: "req_open_warm",
      operation: { type: "list", refreshQuota: false },
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(openTelemetry).toHaveLength(telemetryCountBeforeWarmOpen);

    // Advancing past freshForSeconds (300s) expires entries and triggers re-probe on open
    callOrder.length = 0;
    nowMs += 301_000;
    await service.handleManage({
      type: "accounts:manage",
      requestId: "req_open_expired",
      operation: { type: "list", refreshQuota: false },
    });
    await vi.waitFor(() => {
      expect(callOrder[0]).toBe("acc_active");
      expect(callOrder[1]).toBeNull();
      expect(callOrder).toHaveLength(4);
    });

    service.recordEmittedSnapshot(service.buildSnapshot());
    service.dispose();
  });

  it("streams unsolicited updates on refreshQuota: true without straggler blocking, bounds timeout with late tail push, and emits valid 0-PII telemetry", async () => {
    const root = makeTmp();
    let nowMs = Date.parse("2026-12-30T12:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => nowMs });
    store.addOrUpdateAccount("agy", {
      id: "acc_slow_secret",
      label: "Slow Account",
      email: "private.owner@example.com",
    });

    let releaseSlowAgy!: () => void;
    let releaseAgyEmail!: (email: string) => void;
    const slowAgyGate = new Promise<void>((r) => { releaseSlowAgy = r; });

    const probeQuota = vi.fn(async (pool: string, accountId: string | null) => {
      if (pool === "claude") {
        nowMs += 10;
        return quotaWithRemaining(80, "Max");
      }
      if (pool === "codex") {
        nowMs += 15;
        return quotaWithRemaining(65, "Plus");
      }
      if (pool === "agy" && accountId === "acc_slow_secret") {
        await slowAgyGate;
        nowMs += 50;
        return quotaWithRemaining(42, "Pro");
      }
      nowMs += 20;
      return quotaWithRemaining(90, "Pro");
    });

    const unsolicited: MachineAccountsResultFrame[] = [];
    const telemetryEvents: DaemonOpEvent[] = [];
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      now: () => nowMs,
      probeQuota: probeQuota as never,
      isPoolInstalled: (pool) => pool === "claude" || pool === "codex" || pool === "agy",
    });
    const loginManager = new AccountLoginManager({ store, hostHomeDir: root, spawn: () => fakeLoginChild() });
    const service = new MachineAccountsService({
      store,
      coordinator,
      loginManager,
      now: () => nowMs,
      coalesceMs: 10,
      refreshTimeoutMs: 250,
      readDefaultAgyEmail: () => new Promise<string>((r) => { releaseAgyEmail = r; }),
      onUnsolicitedResult: (frame) => { unsolicited.push(MachineAccountsResultFrameSchema.parse(frame)); },
      onOpTelemetry: (ev) => { telemetryEvents.push(ev); },
    });

    const refreshPromise = service.handleManage({
      type: "accounts:manage",
      requestId: "req_refresh_stream",
      operation: { type: "list", refreshQuota: true },
    });

    // Fast pools (Claude + Codex + default AGY) stream unsolicited frame (no requestId) BEFORE refresh finishes
    await vi.waitFor(() => {
      expect(unsolicited.length).toBeGreaterThanOrEqual(1);
      const streamed = unsolicited.at(-1)!;
      expect(streamed.requestId).toBeUndefined();
      expect(streamed.snapshot.pools.find((p) => p.poolId === "claude")?.accounts[0]?.quota?.status).toBe("available");
      expect(streamed.snapshot.pools.find((p) => p.poolId === "codex")?.accounts[0]?.quota?.status).toBe("available");
    });

    // Bounded refresh timeout settles final requestId frame even while slow AGY probe + AGY email are still pending
    const finalReply = await refreshPromise;
    expect(finalReply.requestId).toBe("req_refresh_stream");
    expect(finalReply.snapshot.pools.find((p) => p.poolId === "claude")?.accounts[0]?.quota?.status).toBe("available");
    const slowInFinal = finalReply.snapshot.pools
      .find((p) => p.poolId === "agy")
      ?.accounts.find((a) => a.id === "acc_slow_secret");
    expect(slowInFinal?.quota).toBeUndefined();

    // Late straggler finishes -> pushes unsolicited snapshot with its quota; AGY email finishes -> coalesced unsolicited email
    const beforeTailCount = unsolicited.length;
    releaseSlowAgy();
    await vi.waitFor(() => {
      expect(unsolicited.length).toBeGreaterThan(beforeTailCount);
      const latest = unsolicited.at(-1)!.snapshot;
      expect(
        latest.pools.find((p) => p.poolId === "agy")?.accounts.find((a) => a.id === "acc_slow_secret")?.quota,
      ).toMatchObject({ status: "available", limits: [expect.objectContaining({ usedPercent: 58 })] });
    });

    releaseAgyEmail("default.agy@example.com");
    await vi.waitFor(() => {
      expect(unsolicited.at(-1)!.snapshot.pools.find((p) => p.poolId === "agy")?.accounts[0]?.email)
        .toBe("default.agy@example.com");
    });

    // 0-PII WAE telemetry contract: bounded per-pool summary (<= 3 pool events + 1 refresh event)
    expect(telemetryEvents.filter((e) => e.name === "daemon.quota_probe")).toHaveLength(3);
    expect(telemetryEvents).toContainEqual(expect.objectContaining({
      kind: "operation",
      name: "daemon.accounts_refresh",
      surface: "manage_accounts",
      target: "refresh_all",
      outcome: "timeout",
      errorCode: "refresh_timeout",
    }));
    for (const ev of telemetryEvents) {
      const normalized = parseAnalyticsEvent(ev, { actorId: "u_test", clientType: "daemon", platform: "macos" });
      expect(normalized).not.toBeNull();
    }
    const serialized = JSON.stringify(telemetryEvents);
    expect(serialized).not.toContain("private.owner@example.com");
    expect(serialized).not.toContain("default.agy@example.com");
    expect(serialized).not.toContain("acc_slow_secret");
    expect(serialized).not.toContain(root);

    service.dispose();
  });

  it("bounds telemetry to <= 4 events for 30 accounts and prevents dispose() from spawning AGY email", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    for (let i = 1; i <= 9; i += 1) {
      store.addOrUpdateAccount("claude", { id: `cl_${i}`, label: `Claude ${i}` });
      store.addOrUpdateAccount("codex", { id: `cx_${i}`, label: `Codex ${i}` });
      store.addOrUpdateAccount("agy", { id: `ag_${i}`, label: `AGY ${i}` });
    }

    const telemetryEvents: DaemonOpEvent[] = [];
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: async () => quotaWithRemaining(80, "Pro"),
      isPoolInstalled: (pool) => pool === "claude" || pool === "codex" || pool === "agy",
    });
    const loginManager = new AccountLoginManager({ store, hostHomeDir: root, spawn: () => fakeLoginChild() });
    const service = new MachineAccountsService({
      store,
      coordinator,
      loginManager,
      coalesceMs: 10,
      readDefaultAgyEmail: async () => undefined,
      onOpTelemetry: (ev) => { telemetryEvents.push(ev); },
    });

    await service.handleManage({
      type: "accounts:manage",
      requestId: "req_30_accts",
      operation: { type: "list", refreshQuota: true },
    });
    // 30 accounts across 3 pools -> at most 3 daemon.quota_probe + 1 daemon.accounts_refresh = 4 events (<< 25 cap)
    expect(telemetryEvents).toHaveLength(4);
    expect(telemetryEvents.filter((e) => e.name === "daemon.quota_probe")).toHaveLength(3);
    expect(telemetryEvents).toContainEqual(expect.objectContaining({
      name: "daemon.accounts_refresh",
      outcome: "ok",
      value: 30,
    }));
    service.dispose();

    // dispose() while handleRefreshList is in flight unblocks immediately and never spawns readDefaultAgyEmail
    const agyEmailSpy = vi.fn(async () => "never@agy.test");
    const stuckStore = new AccountStore({ alookHome: join(makeTmp(), ".alook"), hostHomeDir: root });
    const stuckCoord = new AccountAutoSwitchCoordinator({
      store: stuckStore,
      probeQuota: () => new Promise(() => {}),
      isPoolInstalled: (pool) => pool === "claude",
    });
    const stuckService = new MachineAccountsService({
      store: stuckStore,
      coordinator: stuckCoord,
      loginManager,
      refreshTimeoutMs: 60_000,
      readDefaultAgyEmail: agyEmailSpy,
      onOpTelemetry: (ev) => { telemetryEvents.push(ev); },
    });
    const beforeDisposeTelemetry = telemetryEvents.length;
    const inFlightRefresh = stuckService.handleManage({
      type: "accounts:manage",
      requestId: "req_disposed_midflight",
      operation: { type: "list", refreshQuota: true },
    });
    stuckService.dispose();
    const afterDispose = await inFlightRefresh;
    expect(afterDispose.requestId).toBe("req_disposed_midflight");
    expect(agyEmailSpy).not.toHaveBeenCalled();
    expect(telemetryEvents).toHaveLength(beforeDisposeTelemetry);
  });

  it("enforces 15m manage window, activates on switch or login without prior list, and blocks probes after dispose", async () => {
    const root = makeTmp();
    let nowMs = Date.parse("2026-12-30T12:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => nowMs });
    store.addOrUpdateAccount("agy", { id: "acc_1", label: "Acc 1" });
    store.addOrUpdateAccount("agy", { id: "acc_2", label: "Acc 2" });

    const probeQuota = vi.fn(async () => quotaWithRemaining(82, "Pro"));
    const unsolicited: MachineAccountsResultFrame[] = [];
    let serviceRef: MachineAccountsService | null = null;
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      now: () => nowMs,
      probeQuota: probeQuota as never,
      isPoolInstalled: (pool) => pool === "agy",
      onQuotaObserved: (_p, _id, _obs, userInitiated) => {
        serviceRef?.notifyQuotaObserved({ userInitiated });
      },
    });
    const loginManager = new AccountLoginManager({ store, hostHomeDir: root, spawn: () => fakeLoginChild() });
    const service = new MachineAccountsService({
      store,
      coordinator,
      loginManager,
      now: () => nowMs,
      coalesceMs: 10,
      onUnsolicitedResult: (frame) => { unsolicited.push(MachineAccountsResultFrameSchema.parse(frame)); },
    });
    serviceRef = service;

    // 1. Before any manage op, background observeActiveQuota stays silent
    await coordinator.observeActiveQuota("agy", quotaWithRemaining(90, "Pro"), null);
    await new Promise((r) => setTimeout(r, 25));
    expect(unsolicited).toHaveLength(0);

    // 2. Direct switch WITHOUT prior list() opens the active manage window
    await service.handleManage({
      type: "accounts:manage",
      requestId: "req_switch_only",
      operation: { type: "switch", poolId: "agy", accountId: "acc_1", expectedRevision: store.getRevision() },
    });
    await vi.waitFor(() => {
      expect(unsolicited.length).toBeGreaterThanOrEqual(1);
    });
    const afterSwitchCount = unsolicited.length;
    await coordinator.observeActiveQuota("agy", quotaWithRemaining(75, "Pro"), "acc_1");
    await vi.waitFor(() => {
      expect(unsolicited.length).toBeGreaterThan(afterSwitchCount);
    });

    // 3. Advancing past the 15-minute window silences background observeActiveQuota (0 D1 writes)
    nowMs += 15 * 60_000 + 1;
    const beforeExpired = unsolicited.length;
    await coordinator.observeActiveQuota("agy", quotaWithRemaining(40, "Pro"), "acc_1");
    await new Promise((r) => setTimeout(r, 25));
    expect(unsolicited).toHaveLength(beforeExpired);

    // 4. User-initiated login completion re-opens the window and pushes quota without prior list()
    await coordinator.notifyLoginCompleted("agy", "acc_2");
    await vi.waitFor(() => {
      expect(unsolicited.length).toBeGreaterThan(beforeExpired);
    });

    // 5. After dispose(), list(refreshQuota: false) does not start any new background probes
    service.dispose();
    const probesBeforeDisposedList = probeQuota.mock.calls.length;
    await service.handleManage({
      type: "accounts:manage",
      requestId: "req_after_dispose",
      operation: { type: "list", refreshQuota: false },
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(probeQuota.mock.calls.length).toBe(probesBeforeDisposedList);
  });

  it("emits outcome ok without errorCode for no_credentials pools while preserving real provider errors", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    // Pool 1 (claude): default + extra, both return null without throwing (no credentials configured).
    store.addOrUpdateAccount("claude", { id: "cl_unconfigured", label: "Unconfigured" });
    // Pool 2 (codex): default returns null (no credentials), extra returns real provider error ("network").
    store.addOrUpdateAccount("codex", { id: "cx_err", label: "Broken" });
    // Pool 3 (agy): default returns null (no credentials), extra throws (unavailable).
    store.addOrUpdateAccount("agy", { id: "ag_throw", label: "Throws" });

    const telemetryEvents: DaemonOpEvent[] = [];
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      isPoolInstalled: (pool) => pool === "claude" || pool === "codex" || pool === "agy",
      probeQuota: async (pool, accountId) => {
        if (pool === "claude") return null;
        if (pool === "codex") {
          return accountId === "cx_err"
            ? { status: "error", sourceEpoch: "E".repeat(22), code: "network", retryable: true }
            : null;
        }
        if (pool === "agy" && accountId === "ag_throw") {
          throw new Error("probe crashed");
        }
        return null;
      },
    });
    const loginManager = new AccountLoginManager({ store, hostHomeDir: root, spawn: () => fakeLoginChild() });
    const service = new MachineAccountsService({
      store,
      coordinator,
      loginManager,
      readDefaultAgyEmail: async () => undefined,
      onOpTelemetry: (ev) => { telemetryEvents.push(ev); },
    });

    await service.handleManage({
      type: "accounts:manage",
      requestId: "req_no_creds_refresh",
      operation: { type: "list", refreshQuota: true },
    });

    const quotaEvents = telemetryEvents.filter((e) => e.name === "daemon.quota_probe");
    const claudeEv = quotaEvents.find((e) => e.target === "claude");
    const codexEv = quotaEvents.find((e) => e.target === "codex");
    const agyEv = quotaEvents.find((e) => e.target === "agy");

    expect(claudeEv).toMatchObject({
      kind: "operation",
      name: "daemon.quota_probe",
      surface: "accounts_refresh",
      target: "claude",
      outcome: "ok",
      value: 2,
    });
    expect(claudeEv?.errorCode).toBeUndefined();

    // Real provider error and thrown probe must NOT be masked by an earlier null no_credentials sample.
    expect(codexEv).toMatchObject({
      target: "codex",
      outcome: "error",
      errorCode: "network",
      value: 2,
    });
    expect(agyEv).toMatchObject({
      target: "agy",
      outcome: "error",
      errorCode: "unavailable",
      value: 2,
    });

    for (const ev of telemetryEvents) {
      expect(parseAnalyticsEvent(ev, { actorId: "u_test", clientType: "daemon", platform: "macos" })).not.toBeNull();
    }
    service.dispose();
  });
});
