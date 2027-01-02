import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BuiltinBackendId,
  RuntimeSettingsUpdate,
  RuntimeSettingsUpdateResult,
} from "@alook/agent-driver";
import { makeRuntimeConfig, resolveModelConfig } from "@alook/shared";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { AgentProcessManager, type DaemonAgentSession } from "../manager/index.js";
import { runtimeModelName, type RuntimeConfig } from "../runtime-config.js";
import { FakeCloneDaemonSession } from "../test-utils/clone-test-session.js";
import { applyCloneLifecycleTeardown, createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import { LocalCloneRuntime, type LocalCloneRuntimeOptions, type OpenCloneSessionInput } from "./runtime.js";

const tmpDirs: string[] = [];
const activeRuntimes: LocalCloneRuntime[] = [];
const activeManagers: AgentProcessManager[] = [];

const NOOP_OWNER_DM_HTTP = {
  fetchImpl: (async () => new Response(null, { status: 404 })) as typeof fetch,
  retryDelaysMs: [] as const,
};
const NOOP_LOG = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => ({}) } as never;

const mkBroker = () => new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function namedCfg(runtime: BuiltinBackendId, model: string, revision = 1, reasoningEffort?: string): RuntimeConfig {
  return makeRuntimeConfig({
    runtime,
    model: resolveModelConfig(model),
    runtimeConfigRevision: revision,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  });
}

function extractLocalBeacon(text: string | undefined): string | null {
  return text ? (/\[ack:(l[0-9a-f]{3})\]/.exec(text)?.[1] ?? null) : null;
}

function createGate<T = void>() {
  let release!: (val: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function withSettingsSpy(
  session: FakeCloneDaemonSession,
  mode: "applied" | "unsupported" = "applied",
): { daemonSession: DaemonAgentSession; settingsUpdates: RuntimeSettingsUpdate[] } {
  const settingsUpdates: RuntimeSettingsUpdate[] = [];
  const base = session.asDaemonSession();
  const daemonSession = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    updateSettings: async (update: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult> => {
      settingsUpdates.push(update);
      return mode === "applied" ? { status: "applied", observed: update } : { status: "unsupported" };
    },
  }) as DaemonAgentSession;
  return { daemonSession, settingsUpdates };
}

function createStandaloneRuntime(
  prefix: string,
  overrides: Partial<LocalCloneRuntimeOptions> & { mainIdle?: boolean; runnerKey?: string } = {},
) {
  const root = mkTmp(prefix);
  const mainDir = path.join(root, "main");
  fs.mkdirSync(mainDir, { recursive: true });
  const broker = mkBroker();
  const { mainIdle, runnerKey = "rk-standalone", ...rtOpts } = overrides;
  const runtime = new LocalCloneRuntime({
    stateDir: path.join(root, "clones"),
    broker,
    ownerDmHttp: NOOP_OWNER_DM_HTTP,
    idleTimeoutMs: 0,
    inactivityDeleteMs: 0,
    maxLifetimeMs: 0,
    resolveMainAgent: () => ({
      handle: "MainBot#0001",
      name: "MainBot",
      runnerKey,
      online: true,
      ...(mainIdle !== undefined ? { idle: mainIdle } : {}),
      workingDirectory: mainDir,
      backendId: "codex-cli",
      runtimeConfig: namedCfg("codex-cli", "gpt-5", 1),
    }),
    openSession: async () => new FakeCloneDaemonSession().asDaemonSession(),
    deliverToMain: () => true,
    ...rtOpts,
  });
  activeRuntimes.push(runtime);
  return { root, mainDir, broker, runtime };
}

interface DaemonCloneOpen {
  handle: string;
  model: string | null;
  s: FakeCloneDaemonSession;
  settingsUpdates: RuntimeSettingsUpdate[];
}

function createDaemonHarness(
  prefix: string,
  opts: {
    wireTeardown?: boolean;
    deliverLocalMessage?: (
      manager: AgentProcessManager,
      agentId: string,
      msg: Parameters<AgentProcessManager["deliver"]>[1],
    ) => Promise<boolean>;
    handshakeTimeoutMs?: number;
    onCloneOpen?: (open: DaemonCloneOpen) => void;
    initialCfg?: RuntimeConfig;
  } = {},
) {
  const root = mkTmp(prefix);
  const mainDir = path.join(root, "main");
  fs.mkdirSync(mainDir, { recursive: true });
  const broker = mkBroker();
  const parentSessions: FakeCloneDaemonSession[] = [];
  const cloneOpens: DaemonCloneOpen[] = [];
  let managerRef: AgentProcessManager | null = null;
  const initialCfg = opts.initialCfg ?? namedCfg("codex-cli", "gpt-5", 1);

  const daemonClones = createDaemonLocalCloneRuntime({
    stateRootDir: root,
    broker,
    capabilities: ["send"],
    agentCliPath: undefined,
    workdirFor: () => mainDir,
    daemonSessionFactory: async ({ ctx, runtimeConfig }) => {
      const s = new FakeCloneDaemonSession({
        backend: (runtimeConfig.runtime ?? "codex-cli") as BuiltinBackendId,
      });
      const handle = ctx.credentialProxy?.preMintedVoucher?.clone?.cloneHandle;
      if (handle) {
        const wrapped = withSettingsSpy(s, "applied");
        const entry: DaemonCloneOpen = {
          handle,
          model: runtimeModelName(runtimeConfig) ?? null,
          s,
          settingsUpdates: wrapped.settingsUpdates,
        };
        cloneOpens.push(entry);
        opts.onCloneOpen?.(entry);
        return wrapped.daemonSession;
      }
      parentSessions.push(s);
      return s.asDaemonSession();
    },
    getBot: () => ({ name: "MainBot", discriminator: "0001", runtime: "codex-cli", modelName: "gpt-5" }),
    getEnrolledKey: () => "rk-daemon",
    deliverLocalMessage: async (agentId, msg) =>
      opts.deliverLocalMessage ? opts.deliverLocalMessage(managerRef!, agentId, msg) : true,
    getManager: () => managerRef,
    idleTimeoutMs: 0,
    inactivityDeleteMs: 0,
    maxLifetimeMs: 0,
    log: NOOP_LOG,
  });
  activeRuntimes.push(daemonClones.runtime);

  const manager = new AgentProcessManager({
    driverFor: (_id, cfg) => ({ id: (cfg?.runtime ?? "codex-cli") as BuiltinBackendId }),
    baseContextFor: (agentId) => ({
      agentId,
      workingDirectory: mainDir,
      credentialProxy: { broker, proxyUrl: "", runnerKey: "rk-daemon", capabilities: ["send"] },
    }),
    sessionFactory: async ({ runtimeConfig }) => {
      const s = new FakeCloneDaemonSession({
        backend: (runtimeConfig.runtime ?? "codex-cli") as BuiltinBackendId,
      });
      parentSessions.push(s);
      return s.asDaemonSession();
    },
    idleTimeoutMs: 0,
    idleResetTimeoutMs: 0,
    ...(opts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: opts.handshakeTimeoutMs } : {}),
    ...(opts.wireTeardown !== false
      ? { onAgentTeardown: (agentId, reason) => applyCloneLifecycleTeardown(daemonClones.runtime, agentId, reason) }
      : {}),
  });
  managerRef = manager;
  activeManagers.push(manager);
  manager.register("bot-1", { runtimeConfig: initialCfg, launchId: "l-init" });
  return { root, mainDir, broker, manager, runtime: daemonClones.runtime, parentSessions, cloneOpens };
}

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    await activeRuntimes.pop()!.closeAll().catch(() => {});
  }
  while (activeManagers.length > 0) {
    await activeManagers.pop()!.stopAll().catch(() => {});
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Round 1.5 Surface C black-box liveness regressions (C-P0-1, C-P0-3, C-P1-1)", () => {
  it(
    "C-P0-1: rolls back sidechat cloudUnread on failure, steer-fail, crash, stall, stop, 429, and onSpawnFailed",
    async () => {
      let activeAccount = "acc-1";
      const sessions: Array<{ s: FakeCloneDaemonSession; resumeSessionId?: string }> = [];
      const { runtime } = createStandaloneRuntime("alook-r15-cp01-", {
        stuckTurnTimeoutMs: 120,
        activeAccountIdFor: () => activeAccount,
        openSession: async (input: OpenCloneSessionInput) => {
          const s = new FakeCloneDaemonSession({
            backend: (input.runtimeConfig?.runtime ?? "codex-cli") as BuiltinBackendId,
          });
          sessions.push({ s, resumeSessionId: input.resumeSessionId });
          return s.asDaemonSession();
        },
      });
      const wakeOwnerDm = (latestSeq: number) =>
        runtime.wakeOrCreateSidechatClone("bot-1", "ch_dm_1", "/.dm/owner#0001/#1", latestSeq, "Owner sidechat");

      // 1. Mid-turn provider failure on #5 -> no tight-loop self-rewake, but server retry for #5 DOES redeliver!
      expect(await wakeOwnerDm(5)).toBe(true);
      await vi.waitFor(() => expect(sessions[0]?.s.sent).toHaveLength(1));
      expect(sessions[0]!.s.sent[0]).toContain("/.dm/owner#0001/#1");
      expect(sessions[0]!.s.sent[0]).toContain("#5");
      sessions[0]!.s.emit({ type: "session_started", externalSessionId: "ext-sc-1" });
      sessions[0]!.s.emit({ type: "turn_started" });
      sessions[0]!.s.emit({ type: "turn_failed", code: "provider_500", reason: "upstream 500" });
      await new Promise((r) => setTimeout(r, 30));
      expect(sessions[0]!.s.sent).toHaveLength(1);

      expect(await wakeOwnerDm(5)).toBe(true);
      await vi.waitFor(() => expect(sessions[0]!.s.sent).toHaveLength(2));
      expect(sessions[0]!.s.sent[1]).toContain("#5");
      sessions[0]!.s.emit({ type: "turn_started" });
      sessions[0]!.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));

      // Clean completion confirmed #5 -> duplicate resync-wakes for #5 MUST NOT spuriously re-deliver.
      expect(await wakeOwnerDm(5)).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(sessions[0]!.s.sent).toHaveLength(2);

      // 2. Confirmed cloud reply protects #6 on post-reply failure; genuine mid-turn steer #8 rolls back & redelivers!
      const handle = runtime.store.listClones("bot-1")[0]!.handle;
      expect(await wakeOwnerDm(6)).toBe(true);
      await vi.waitFor(() => expect(sessions[0]!.s.sent).toHaveLength(3));
      sessions[0]!.s.emit({ type: "turn_started" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(true));
      runtime.touchCloneLastSpokeAt("bot-1", handle);
      sessions[0]!.s.emit({ type: "turn_failed", code: "post_reply_err", reason: "after reply" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));
      expect(await wakeOwnerDm(6)).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      expect(sessions[0]!.s.sent).toHaveLength(3);

      expect(await wakeOwnerDm(7)).toBe(true);
      await vi.waitFor(() => expect(sessions[0]!.s.sent).toHaveLength(4));
      sessions[0]!.s.emit({ type: "turn_started" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(true));
      runtime.touchCloneLastSpokeAt("bot-1", handle);
      expect(await wakeOwnerDm(8)).toBe(true);
      await vi.waitFor(() => expect(sessions[0]!.s.sentInputs).toHaveLength(5));
      expect(sessions[0]!.s.sentInputs[4]!.steer).toBe(true);
      expect(sessions[0]!.s.sentInputs[4]!.text).toContain("#8");
      await new Promise((r) => setTimeout(r, 15));
      sessions[0]!.s.emit({ type: "turn_failed", code: "mid_steer_err", reason: "failed after steer 8" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));
      expect(await wakeOwnerDm(8)).toBe(true);
      await vi.waitFor(() => expect(sessions[0]!.s.sent).toHaveLength(6));
      expect(sessions[0]!.s.sent[5]).toContain("#8");
      sessions[0]!.s.emit({ type: "turn_started" });
      sessions[0]!.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));

      // 3. Mid-turn crash on #10 -> retry opens fresh session and redelivers #10.
      expect(await wakeOwnerDm(10)).toBe(true);
      await vi.waitFor(() => expect(sessions[0]!.s.sent).toHaveLength(7));
      sessions[0]!.s.emit({ type: "turn_started" });
      sessions[0]!.s.emit({ type: "exited", abnormal: true, reason: "SIGSEGV" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));
      expect(await wakeOwnerDm(10)).toBe(true);
      await vi.waitFor(() => expect(sessions[1]?.s.sent[0]).toContain("#10"));
      sessions[1]!.s.emit({ type: "session_started", externalSessionId: "ext-sc-2" });
      sessions[1]!.s.emit({ type: "turn_started" });
      sessions[1]!.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));

      // 4. Mid-turn stall timeout on #11 -> watchdog stops clone, retry redelivers #11.
      expect(await wakeOwnerDm(11)).toBe(true);
      await vi.waitFor(() => expect(sessions[1]!.s.sent).toHaveLength(2));
      sessions[1]!.s.emit({ type: "turn_started" });
      await vi.waitFor(() => expect(sessions[1]!.s.closed).toBe(true), { timeout: 2_000 });
      expect(await wakeOwnerDm(11)).toBe(true);
      await vi.waitFor(() => expect(sessions[2]?.s.sent[0]).toContain("#11"));
      sessions[2]!.s.emit({ type: "session_started", externalSessionId: "ext-sc-3" });
      sessions[2]!.s.emit({ type: "turn_started" });
      sessions[2]!.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));

      // 5. Mid-turn explicit stop hibernation on #12 -> stays hibernated, retry redelivers #12.
      expect(await wakeOwnerDm(12)).toBe(true);
      await vi.waitFor(() => expect(sessions[2]!.s.sent).toHaveLength(2));
      sessions[2]!.s.emit({ type: "turn_started" });
      await runtime.hibernateAgentClones("bot-1", { clearRecovery: true });
      expect(sessions[2]!.s.closed).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(sessions).toHaveLength(3);
      expect(await wakeOwnerDm(12)).toBe(true);
      await vi.waitFor(() => expect(sessions[3]?.s.sent[0]).toContain("#12"));
      sessions[3]!.s.emit({ type: "session_started", externalSessionId: "ext-sc-4" });
      sessions[3]!.s.emit({ type: "turn_started" });
      sessions[3]!.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));

      // 6. 429 rate-limit on #20 -> account switch recovery delivers actual DM unread notice.
      expect(await wakeOwnerDm(20)).toBe(true);
      await vi.waitFor(() => expect(sessions[3]!.s.sent).toHaveLength(2));
      sessions[3]!.s.emit({ type: "turn_started" });
      sessions[3]!.s.emit({ type: "turn_failed", code: "rate_limit_exceeded", reason: "HTTP 429 quota exceeded" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));
      activeAccount = "acc-2";
      expect((await runtime.rolloverIdleSessions(["codex-cli"])).recovered).toBe(1);
      await vi.waitFor(() => expect(sessions[4]?.s.sent).toHaveLength(1));
      expect(sessions[4]!.resumeSessionId).toBeUndefined();
      expect(sessions[4]!.s.sent[0]).toContain("/.dm/owner#0001/#1");
      expect(sessions[4]!.s.sent[0]).toContain("#20");
      sessions[4]!.s.emit({ type: "session_started", externalSessionId: "ext-sc-5" });
      sessions[4]!.s.emit({ type: "turn_started" });
      sessions[4]!.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));

      // 7. Fail-if-reverted onSpawnFailed rollback (P1-3): prompt IS accepted (advancing admittedSeq to #22),
      //    then session hits handshake_timeout (onSessionClosed sees requested: true -> ONLY onSpawnFailed rolls back)!
      const hs = createDaemonHarness("alook-r15-cp01-hs-", { handshakeTimeoutMs: 60 });
      const wakeHs = (seq: number) =>
        hs.runtime.wakeOrCreateSidechatClone("bot-1", "ch_hs", "/.dm/owner#0001/#22", seq, "HS sidechat");
      expect(await wakeHs(20)).toBe(true);
      await vi.waitFor(() => expect(hs.cloneOpens[0]?.s.sent[0]).toContain("#20"));
      hs.cloneOpens[0]!.s.emit({ type: "session_started", externalSessionId: "hs-ext-1" });
      hs.cloneOpens[0]!.s.emit({ type: "turn_started" });
      hs.cloneOpens[0]!.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(hs.runtime.hasWorkingClones("bot-1")).toBe(false));
      await hs.runtime.hibernateAgentClones("bot-1");
      hs.runtime.pullInbox("bot-1", { isMain: true });

      // Wake #22: accept prompt (admittedSeq -> 22) without session_started -> hits handshake_timeout -> onSpawnFailed!
      expect(await wakeHs(22)).toBe(true);
      await vi.waitFor(() => expect(hs.cloneOpens.length).toBeGreaterThanOrEqual(2));
      await vi.waitFor(() => expect(hs.cloneOpens[1]!.s.sent[0]).toContain("#22"));
      await vi.waitFor(() => {
        const notices = hs.runtime.pullInbox("bot-1", { isMain: true }).messages.map((m) => m.content.text);
        expect(notices.some((t) => Boolean(t?.includes("failed to resume")))).toBe(true);
      }, { timeout: 2_000 });
      const opensBeforeRetry = hs.cloneOpens.length;
      // Retry #22: ONLY succeeds if onSpawnFailed rolled back admittedSeq from 22 -> 20!
      expect(await wakeHs(22)).toBe(true);
      await vi.waitFor(() => expect(hs.cloneOpens.length).toBeGreaterThan(opensBeforeRetry));
      const recovered = hs.cloneOpens[opensBeforeRetry]!;
      await vi.waitFor(() => expect(recovered.s.sent[0]).toContain("#22"));
      recovered.s.emit({ type: "session_started", externalSessionId: "hs-ext-ok" });
      recovered.s.emit({ type: "turn_started" });
      recovered.s.emit({ type: "turn_completed" });
    },
  );

  it(
    "C-P0-3: wakeMainBot retains [ack:lxxx], handles async teardown races, exhaustion & stop unwind",
    async () => {
      const cfg = namedCfg("codex-cli", "gpt-5", 1);
      const h = createDaemonHarness("alook-r15-cp03-", {
        initialCfg: cfg,
        deliverLocalMessage: async (mgr, agentId, msg) => {
          mgr.register(agentId, { runtimeConfig: cfg, launchId: "l-recover" });
          return mgr.deliver(agentId, msg);
        },
      });

      // 1. Warm up main bot into live idle state (main.idle === true).
      h.manager.deliver("bot-1", { id: "warmup", text: "warmup" });
      await vi.waitFor(() => expect(h.parentSessions).toHaveLength(1));
      h.parentSessions[0]!.emit({ type: "session_started", externalSessionId: "main-ext-1" });
      h.parentSessions[0]!.emit({ type: "turn_started" });
      h.parentSessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() =>
        expect(h.manager.snapshot().agents["bot-1"]).toMatchObject({ status: "running", turnActive: false }),
      );
      const clone = await h.runtime.createClone("bot-1", "Reporter clone");
      h.cloneOpens[0]!.s.emit({ type: "session_started", externalSessionId: "clone-ext-1" });

      // 2. Clone posts report while main is warm-idle -> MUST retain [ack:lxxx] and keep cursor un-advanced!
      h.runtime.sendMessage("bot-1", { isMain: false, cloneHandle: clone.handle }, {
        threadSeq: null,
        text: "@MainBot#0001 report that must survive crash/reset",
      });
      await vi.waitFor(() => expect(h.parentSessions[0]!.sent).toHaveLength(2));
      expect(h.parentSessions[0]!.sent[1]).toContain("report that must survive crash/reset");
      expect(extractLocalBeacon(h.parentSessions[0]!.sent[1])).not.toBeNull();
      expect(h.runtime.store.checkAlignment("bot-1", "MainBot#0001", null, true).blocked).toBe(true);

      // 3. Main bot crashes BEFORE acking [ack:lxxx] -> teardown rolls back deliveredSeqs & auto-redelivers!
      h.parentSessions[0]!.emit({ type: "exited", abnormal: true, reason: "SIGKILL" });
      await vi.waitFor(() => expect(h.parentSessions.length).toBeGreaterThanOrEqual(2), { timeout: 2_000 });
      await vi.waitFor(() => expect(h.parentSessions[1]!.sent[0]).toContain("report that must survive crash/reset"));
      const secondBeacon = extractLocalBeacon(h.parentSessions[1]!.sent[0]);
      expect(secondBeacon).not.toBeNull();
      expect(h.runtime.pullInbox("bot-1", { isMain: true }, { ack: secondBeacon! }).messages).toHaveLength(0);
      expect(h.runtime.store.checkAlignment("bot-1", "MainBot#0001", null, true).blocked).toBe(false);

      // 4. Failed deliverToMain (false -> sync throw -> async reject -> ok), runtime_config, reset/stop races!
      let attempts = 0;
      let holdGate: ReturnType<typeof createGate<boolean>> | null = null;
      const delivered: string[] = [];
      const { runtime: retryRt } = createStandaloneRuntime("alook-r15-cp03-retry-", {
        mainIdle: true,
        mainWakeRetryDelaysMs: [15, 15, 15, 15],
        deliverToMain: (_agentId, msg) => {
          attempts += 1;
          if (attempts === 1) return false;
          if (attempts === 2) throw new Error("transient sync throw");
          if (attempts === 3) return Promise.reject(new Error("transient async reject"));
          if (holdGate) {
            const g = holdGate;
            holdGate = null;
            return g.promise.then((ok) => {
              if (ok) delivered.push(msg.text);
              return ok;
            });
          }
          delivered.push(msg.text);
          return true;
        },
      });
      const cRetry = await retryRt.createClone("bot-r", "Retry worker");
      retryRt.sendMessage("bot-r", { isMain: false, cloneHandle: cRetry.handle }, {
        threadSeq: null,
        text: "@MainBot#0001 survives three deliverToMain failures",
      });
      await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 2_000 });
      expect(delivered[0]).toContain("survives three deliverToMain failures");
      expect(extractLocalBeacon(delivered[0])).not.toBeNull();
      expect(attempts).toBe(4);

      await applyCloneLifecycleTeardown(retryRt, "bot-r", "runtime_config");
      await vi.waitFor(() => expect(delivered).toHaveLength(2), { timeout: 2_000 });
      expect(delivered[1]).toContain("survives three deliverToMain failures");
      retryRt.pullInbox("bot-r", { isMain: true });

      const resetGate = createGate<boolean>();
      holdGate = resetGate;
      retryRt.sendMessage("bot-r", { isMain: false, cloneHandle: cRetry.handle }, {
        threadSeq: null,
        text: "@MainBot#0001 in-flight reset race",
      });
      await applyCloneLifecycleTeardown(retryRt, "bot-r", "reset");
      resetGate.release(true);
      await vi.waitFor(() => expect(delivered).toHaveLength(4), { timeout: 2_000 });
      expect(delivered[3]).toContain("in-flight reset race");
      retryRt.pullInbox("bot-r", { isMain: true });

      const stopGate = createGate<boolean>();
      holdGate = stopGate;
      retryRt.sendMessage("bot-r", { isMain: false, cloneHandle: cRetry.handle }, {
        threadSeq: null,
        text: "@MainBot#0001 in-flight stop race",
      });
      await applyCloneLifecycleTeardown(retryRt, "bot-r", "stop");
      stopGate.release(true);
      await new Promise((r) => setTimeout(r, 45));
      expect(delivered).toHaveLength(5);
      expect(retryRt.pullInbox("bot-r", { isMain: true }).messages.map((m) => m.content.text)).toEqual([
        "@MainBot#0001 in-flight stop race",
      ]);

      // 5. Retry-budget exhaustion recovery (reset + fresh wake) & post-stop wake queued during unwind!
      let exAttempts = 0;
      let failAll = true;
      let failOnce = false;
      let slowGate: ReturnType<typeof createGate<boolean>> | null = null;
      const exDelivered: string[] = [];
      const { runtime: exRt } = createStandaloneRuntime("alook-r15-cp03-ex-", {
        mainIdle: true,
        mainWakeRetryDelaysMs: [10, 10],
        deliverToMain: (_agentId, msg) => {
          exAttempts += 1;
          if (failAll) return false;
          if (failOnce) {
            failOnce = false;
            return false;
          }
          if (slowGate) {
            const g = slowGate;
            slowGate = null;
            return g.promise.then((ok) => {
              if (ok) exDelivered.push(msg.text);
              return ok;
            });
          }
          exDelivered.push(msg.text);
          return true;
        },
      });
      const cEx = await exRt.createClone("bot-e", "Exhaustion worker");
      exRt.sendMessage("bot-e", { isMain: false, cloneHandle: cEx.handle }, {
        threadSeq: null,
        text: "@MainBot#0001 exhausted-budget-reset",
      });
      await vi.waitFor(() => expect(exAttempts).toBe(3), { timeout: 2_000 });
      await new Promise((r) => setTimeout(r, 35));
      expect(exAttempts).toBe(3);
      failAll = false;
      await applyCloneLifecycleTeardown(exRt, "bot-e", "reset");
      await vi.waitFor(() => expect(exDelivered).toHaveLength(1), { timeout: 2_000 });
      expect(exDelivered[0]).toContain("exhausted-budget-reset");
      exRt.pullInbox("bot-e", { isMain: true });

      exAttempts = 0;
      failAll = true;
      exRt.sendMessage("bot-e", { isMain: false, cloneHandle: cEx.handle }, {
        threadSeq: null,
        text: "@MainBot#0001 exhausted-budget-fresh-1",
      });
      await vi.waitFor(() => expect(exAttempts).toBe(3), { timeout: 2_000 });
      await new Promise((r) => setTimeout(r, 35));
      failAll = false;
      failOnce = true;
      exRt.sendMessage("bot-e", { isMain: false, cloneHandle: cEx.handle }, {
        threadSeq: null,
        text: "@MainBot#0001 fresh-after-exhaust",
      });
      await vi.waitFor(() => expect(exDelivered).toHaveLength(2), { timeout: 2_000 });
      expect(exDelivered[1]).toContain("exhausted-budget-fresh-1");
      expect(exDelivered[1]).toContain("fresh-after-exhaust");
      exRt.pullInbox("bot-e", { isMain: true });

      const g = createGate<boolean>();
      slowGate = g;
      try {
        exRt.sendMessage("bot-e", { isMain: false, cloneHandle: cEx.handle }, {
          threadSeq: null,
          text: "@MainBot#0001 pre-stop-slow",
        });
        await applyCloneLifecycleTeardown(exRt, "bot-e", "stop");
        exRt.sendMessage("bot-e", { isMain: false, cloneHandle: cEx.handle }, {
          threadSeq: null,
          text: "@MainBot#0001 post-resume-during-unwind",
        });
        g.release(true);
        await vi.waitFor(() => expect(exDelivered).toHaveLength(4), { timeout: 2_000 });
        expect(exDelivered[3]).toContain("pre-stop-slow");
        expect(exDelivered[3]).toContain("post-resume-during-unwind");
      } finally {
        g.release(false);
      }
    },
  );

  it(
    "C-P1-1: switchModel NEW model respawn, safe config update, rapid A->B->A ABA, crash rewake & starting gap",
    async () => {
      const h = createDaemonHarness("alook-r15-cp11-", {
        initialCfg: namedCfg("codex-cli", "gpt-5", 1, "medium"),
      });
      h.manager.deliver("bot-1", { id: "init", text: "init" });
      await vi.waitFor(() => expect(h.parentSessions).toHaveLength(1));
      h.parentSessions[0]!.emit({ type: "session_started", externalSessionId: "m-ext-1" });
      h.parentSessions[0]!.emit({ type: "turn_started" });

      expect(
        await h.runtime.wakeOrCreateSidechatClone("bot-1", "ch_dm_sc", "/.dm/owner#0001/#9", 1, "Owner sidechat"),
      ).toBe(true);
      const scHandle = h.runtime.store.findByOwnerDmChannelId("bot-1", "ch_dm_sc")!.record.handle;
      const sc1 = h.cloneOpens.find((c) => c.handle === scHandle)!;
      await vi.waitFor(() => expect(sc1.s.sent).toHaveLength(1));
      sc1.s.emit({ type: "session_started", externalSessionId: "sc-ext-1" });
      sc1.s.emit({ type: "turn_started" });
      h.runtime.pullInbox("bot-1", { isMain: true });

      const taskClone = await h.runtime.createClone("bot-1", "Delegated task");
      const task1 = h.cloneOpens.find((c) => c.handle === taskClone.handle)!;
      task1.s.emit({ type: "session_started", externalSessionId: "t-ext-1" });
      h.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${taskClone.handle} long job` });
      await vi.waitFor(() => expect(task1.s.sent).toHaveLength(1));
      task1.s.emit({ type: "turn_started" });

      const pinnedClone = await h.runtime.createClone("bot-1", "Pinned", { backend: "claude" });
      const pin1 = h.cloneOpens.find((c) => c.handle === pinnedClone.handle)!;
      pin1.s.emit({ type: "session_started", externalSessionId: "p-ext-1" });
      h.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${pinnedClone.handle} stay pinned` });
      await vi.waitFor(() => expect(pin1.s.sent).toHaveLength(1));
      pin1.s.emit({ type: "turn_started" });

      // 1. REAL manager.switchModel("bot-1", gpt-5.4 rev 2): macrotask rewake launches BOTH unpinned clones on gpt-5.4!
      await h.manager.switchModel("bot-1", {
        runtimeConfig: namedCfg("codex-cli", "gpt-5.4", 2, "medium"),
        launchId: "ms-1",
        rewakePrompt: "switched",
      });
      expect(sc1.s.closed).toBe(true);
      expect(task1.s.closed).toBe(true);
      expect(pin1.s.closed).toBe(false);
      await vi.waitFor(() => expect(h.cloneOpens.filter((c) => c.handle === scHandle)).toHaveLength(2));
      await vi.waitFor(() => expect(h.cloneOpens.filter((c) => c.handle === taskClone.handle)).toHaveLength(2));
      const sc2 = h.cloneOpens.filter((c) => c.handle === scHandle)[1]!;
      const task2 = h.cloneOpens.filter((c) => c.handle === taskClone.handle)[1]!;
      expect(sc2.model).toBe("gpt-5.4");
      expect(task2.model).toBe("gpt-5.4");
      await vi.waitFor(() => expect(sc2.s.sent[0]).toContain("#1"));
      await vi.waitFor(() => expect(task2.s.sent[0]).toContain("[System Recovery]"));
      sc2.s.emit({ type: "session_started", externalSessionId: "sc-ext-2" });
      sc2.s.emit({ type: "turn_started" });
      task2.s.emit({ type: "session_started", externalSessionId: "t-ext-2" });
      task2.s.emit({ type: "turn_started" });

      // 2. Rapid A -> B -> A ABA config update (P1-2): medium(rev2) -> high(rev3) -> medium(rev4) while working!
      //    Hold B right AFTER sup.updateRuntimeConfig writes pending high(rev3), then apply A(rev4) concurrently:
      //    must NOT kill clones and must converge to final A ("medium"), NEVER stale B ("high")!
      const origUpdate = h.manager.updateRuntimeConfig.bind(h.manager);
      let holdB = true;
      const bEntered = createGate();
      const bRelease = createGate();
      const abaSpy = vi.spyOn(h.manager, "updateRuntimeConfig").mockImplementation((id, cfg) => {
        if (holdB && id.startsWith("clone:") && cfg.reasoningEffort === "high") {
          holdB = false;
          return origUpdate(id, cfg).then(async (res) => {
            bEntered.release();
            await bRelease.promise;
            return res;
          });
        }
        return origUpdate(id, cfg);
      });
      try {
        await h.manager.updateRuntimeConfig("bot-1", namedCfg("codex-cli", "gpt-5.4", 3, "high"));
        const hibB = applyCloneLifecycleTeardown(h.runtime, "bot-1", "model_switch");
        await bEntered.promise;
        await h.manager.updateRuntimeConfig("bot-1", namedCfg("codex-cli", "gpt-5.4", 4, "medium"));
        const hibA = applyCloneLifecycleTeardown(h.runtime, "bot-1", "model_switch");
        bRelease.release();
        await Promise.all([hibB, hibA]);
      } finally {
        bRelease.release();
        abaSpy.mockRestore();
      }
      expect(sc2.s.closed).toBe(false);
      expect(task2.s.closed).toBe(false);
      sc2.s.emit({ type: "turn_completed" });
      task2.s.emit({ type: "turn_completed" });
      pin1.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(h.runtime.hasWorkingClones("bot-1")).toBe(false));
      await new Promise((r) => setTimeout(r, 25));
      expect(sc2.settingsUpdates).not.toContainEqual({ reasoningEffort: "high" });
      expect(task2.settingsUpdates).not.toContainEqual({ reasoningEffort: "high" });
      expect(pin1.settingsUpdates).toHaveLength(0);

      // 3. updateRuntimeConfig failure MUST NOT poison workloadConfigs: fallback hibernation respawns on rev 5!
      expect(await h.runtime.wakeOrCreateSidechatClone("bot-1", "ch_dm_sc", "/.dm/owner#0001/#9", 2)).toBe(true);
      await vi.waitFor(() => expect(sc2.s.sent).toHaveLength(2));
      sc2.s.emit({ type: "turn_started" });
      await h.manager.updateRuntimeConfig("bot-1", namedCfg("codex-cli", "gpt-5.4-mini", 5, "high"));
      let failOnce = true;
      const failSpy = vi.spyOn(h.manager, "updateRuntimeConfig").mockImplementation((id, cfg) => {
        if (failOnce && id.startsWith("clone:")) {
          failOnce = false;
          return Promise.reject(new Error("transient update error"));
        }
        return origUpdate(id, cfg);
      });
      try {
        await applyCloneLifecycleTeardown(h.runtime, "bot-1", "model_switch");
      } finally {
        failSpy.mockRestore();
      }
      await vi.waitFor(() => expect(h.cloneOpens.filter((c) => c.handle === scHandle)).toHaveLength(3));
      const sc3 = h.cloneOpens.filter((c) => c.handle === scHandle)[2]!;
      expect(sc3.model).toBe("gpt-5.4-mini");
      await vi.waitFor(() => expect(sc3.s.sent[0]).toContain("#2"));
      sc3.s.emit({ type: "session_started", externalSessionId: "sc-ext-3" });
      sc3.s.emit({ type: "turn_started" });

      // 4. Main-bot crash teardown while working -> re-wakes working sidechat clone with #2!
      await applyCloneLifecycleTeardown(h.runtime, "bot-1", "crash");
      await vi.waitFor(() => expect(h.cloneOpens.filter((c) => c.handle === scHandle)).toHaveLength(4));
      const sc4 = h.cloneOpens.filter((c) => c.handle === scHandle)[3]!;
      await vi.waitFor(() => expect(sc4.s.sent[0]).toContain("#2"));
      sc4.s.emit({ type: "session_started", externalSessionId: "sc-ext-4" });
      sc4.s.emit({ type: "turn_started" });
      sc4.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(h.runtime.hasWorkingClones("bot-1")).toBe(false));

      // 5. status === "starting" gap + armed rewakeTimers cancellation (P1-3: stop, deleteClone, direct wake)!
      let openGate: ReturnType<typeof createGate<void>> | null = null;
      let openEntered = createGate();
      const startingSessions: FakeCloneDaemonSession[] = [];
      const { runtime: startingRt } = createStandaloneRuntime("alook-r15-starting-", {
        openSession: async () => {
          const s = new FakeCloneDaemonSession();
          startingSessions.push(s);
          if (openGate) {
            const g = openGate;
            openGate = null;
            openEntered.release();
            await g.promise;
          }
          return s.asDaemonSession();
        },
      });
      const wakeStart = (seq: number) =>
        startingRt.wakeOrCreateSidechatClone("bot-s", "ch_s", "/.dm/owner#0001/#3", seq, "Starting SC");
      expect(await wakeStart(1)).toBe(true);
      await vi.waitFor(() => expect(startingSessions[0]?.sent).toHaveLength(1));
      startingSessions[0]!.emit({ type: "session_started", externalSessionId: "st-ext-1" });
      startingSessions[0]!.emit({ type: "turn_started" });
      startingSessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(startingRt.hasWorkingClones("bot-s")).toBe(false));
      await startingRt.hibernateAgentClones("bot-s");

      const startGate = createGate();
      openGate = startGate;
      openEntered = createGate();
      try {
        const wakeStarting = wakeStart(2);
        await openEntered.promise;
        const hibStarting = applyCloneLifecycleTeardown(startingRt, "bot-s", "model_switch");
        startGate.release();
        await Promise.all([wakeStarting, hibStarting]);
      } finally {
        startGate.release();
      }
      await vi.waitFor(() => expect(startingSessions.length).toBeGreaterThanOrEqual(3));
      await vi.waitFor(() => expect(startingSessions[2]?.sent[0]).toContain("#2"));
      startingSessions[2]!.emit({ type: "session_started", externalSessionId: "st-ext-3" });
      startingSessions[2]!.emit({ type: "turn_started" });

      // Armed rewakeTimer cancelled BEFORE macrotask fires via direct wake (hits clearRewakeTimerInHost:123-124)!
      await applyCloneLifecycleTeardown(startingRt, "bot-s", "model_switch");
      // Direct wake synchronously cancels the armed macrotask timer and opens exactly 1 replacement session!
      expect(await wakeStart(2)).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      expect(startingSessions).toHaveLength(4);
      await vi.waitFor(() => expect(startingSessions[3]?.sent[0]).toContain("#2"));
      startingSessions[3]!.emit({ type: "session_started", externalSessionId: "st-ext-4" });
      startingSessions[3]!.emit({ type: "turn_started" });

      // Armed rewakeTimer cancelled BEFORE macrotask fires via "stop" -> 0 zombie spawns!
      await applyCloneLifecycleTeardown(startingRt, "bot-s", "model_switch");
      await applyCloneLifecycleTeardown(startingRt, "bot-s", "stop");
      await new Promise((r) => setTimeout(r, 30));
      expect(startingSessions).toHaveLength(4);

      // Re-wake #2, make working, arm rewakeTimer, then deleteClone before macrotask fires -> 0 zombie spawns!
      expect(await wakeStart(2)).toBe(true);
      await vi.waitFor(() => expect(startingSessions[4]?.sent[0]).toContain("#2"));
      startingSessions[4]!.emit({ type: "session_started", externalSessionId: "st-ext-5" });
      startingSessions[4]!.emit({ type: "turn_started" });
      const stHandle = startingRt.store.listClones("bot-s")[0]!.handle;
      await applyCloneLifecycleTeardown(startingRt, "bot-s", "model_switch");
      await startingRt.deleteClone("bot-s", stHandle);
      await new Promise((r) => setTimeout(r, 30));
      expect(startingSessions).toHaveLength(5);
    },
  );

  it(
    "C-P1-1 (P1-1/R2): clean-close pending_prompt rewake, staggered switchModel, & delete/wipe zombie guard",
    async () => {
      // 1. P1-1 fail-if-reverted: clean session close with armed pending_prompt MUST re-wake via onSessionClosed!
      const cleanSessions: FakeCloneDaemonSession[] = [];
      const { runtime: cleanRt } = createStandaloneRuntime("alook-r15-cleanclose-", {
        activeAccountIdFor: () => "acc-1",
        openSession: async () => {
          const s = new FakeCloneDaemonSession();
          cleanSessions.push(s);
          return s.asDaemonSession();
        },
      });
      const cClean = await cleanRt.createClone("bot-c", "Clean close recovery clone");
      cleanSessions[0]!.emit({ type: "session_started", externalSessionId: "cc-ext-1" });
      cleanRt.sendMessage("bot-c", { isMain: true }, { threadSeq: null, text: `@${cClean.handle} turn-1` });
      await vi.waitFor(() => expect(cleanSessions[0]!.sent).toHaveLength(1));
      cleanSessions[0]!.emit({ type: "turn_started" });
      cleanSessions[0]!.emit({ type: "turn_failed", code: "rate_limit_exceeded", reason: "HTTP 429" });
      await vi.waitFor(() => expect(cleanRt.hasWorkingClones("bot-c")).toBe(false));
      // Arm pending_prompt while session is still live-idle (isSteer skips RATE_LIMIT_PROMPT until session closes)!
      expect(cleanRt.recoverPendingRateLimitClones(["codex-cli"])).toBe(1);
      expect(cleanSessions).toHaveLength(1);
      // Clean EOF close -> onSessionClosed MUST re-wake via clone-workload.ts:323!
      cleanSessions[0]!.emit({ type: "exited", abnormal: false, reason: "clean_eof" });
      await vi.waitFor(() => expect(cleanSessions).toHaveLength(2), { timeout: 2_000 });
      await vi.waitFor(() => expect(cleanSessions[1]!.sent[0]).toContain("Account switched after a rate-limit error"));

      // 2. Staggered sibling stop & idle clone woken mid-switchModel (deterministic gate, no sleep race)!
      const st = createDaemonHarness("alook-r15-cp11-stagger-");
      const closeStarted = createGate();
      const closeGate = createGate();
      const cSlow = await st.runtime.createClone("bot-1", "Slow working sibling");
      const cIdle = await st.runtime.createClone("bot-1", "Idle sibling woken mid-switch");
      await st.runtime.hibernateAgentClones("bot-1");
      st.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cSlow.handle} slow task` });
      st.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cIdle.handle} warm task` });
      await vi.waitFor(() => expect(st.cloneOpens.filter((c) => c.handle === cSlow.handle)).toHaveLength(2));
      await vi.waitFor(() => expect(st.cloneOpens.filter((c) => c.handle === cIdle.handle)).toHaveLength(2));
      const slow2 = st.cloneOpens.filter((c) => c.handle === cSlow.handle)[1]!;
      const idle2 = st.cloneOpens.filter((c) => c.handle === cIdle.handle)[1]!;
      await vi.waitFor(() => expect(slow2.s.sent).toHaveLength(1));
      await vi.waitFor(() => expect(idle2.s.sent).toHaveLength(1));
      slow2.s.emit({ type: "session_started", externalSessionId: "slow-ext-2" });
      slow2.s.emit({ type: "turn_started" });
      idle2.s.emit({ type: "session_started", externalSessionId: "idle-ext-2" });
      idle2.s.emit({ type: "turn_started" });
      idle2.s.emit({ type: "turn_completed" });
      await vi.waitFor(() => {
        const active = st.runtime.listActiveClones("bot-1");
        expect(active.find((c) => c.handle === cSlow.handle)?.status).toBe("working");
        expect(active.find((c) => c.handle === cIdle.handle)?.status).toBe("idle");
      });
      slow2.s.closeImpl = async () => {
        closeStarted.release();
        await closeGate.promise;
      };
      try {
        const switchP = st.manager.switchModel("bot-1", {
          runtimeConfig: namedCfg("codex-cli", "gpt-5.4", 2),
          launchId: "l-st2",
          rewakePrompt: "model switched",
        });
        await closeStarted.promise;
        await vi.waitFor(() => expect(idle2.s.closed).toBe(true));
        st.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cIdle.handle} mid-switch` });
        closeGate.release();
        await switchP;
      } finally {
        closeGate.release();
      }
      await vi.waitFor(() => expect(st.cloneOpens.filter((c) => c.handle === cSlow.handle)).toHaveLength(3));
      await vi.waitFor(() => expect(st.cloneOpens.filter((c) => c.handle === cIdle.handle)).toHaveLength(3));
      expect(st.cloneOpens.filter((c) => c.handle === cSlow.handle)[2]!.model).toBe("gpt-5.4");
      const idle3 = st.cloneOpens.filter((c) => c.handle === cIdle.handle)[2]!;
      expect(idle3.model).toBe("gpt-5.4");
      await vi.waitFor(() => expect(idle3.s.sent[0]).toContain("mid-switch"));

      // 3. deleteClone & wipeAgent during suspended updateRuntimeConfig -> 0 zombie entries & no redundant stop!
      const z = createDaemonHarness("alook-r15-cp11-zombie-", { wireTeardown: false });
      const origZUpdate = z.manager.updateRuntimeConfig.bind(z.manager);
      let entered = createGate();
      let capturedWid = "";
      let updGate = createGate<"deferred">();
      const updSpy = vi.spyOn(z.manager, "updateRuntimeConfig").mockImplementation((id, cfg) => {
        if (id.startsWith("clone:")) {
          capturedWid = id;
          entered.release();
          return updGate.promise;
        }
        return origZUpdate(id, cfg);
      });
      const stopSpy = vi.spyOn(z.manager, "stop");
      try {
        const cDel = await z.runtime.createClone("bot-1", "Delete mid-config");
        const delSess = z.cloneOpens.find((c) => c.handle === cDel.handle)!;
        delSess.s.emit({ type: "session_started", externalSessionId: "z-ext-1" });
        z.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cDel.handle} working` });
        await vi.waitFor(() => expect(delSess.s.sent).toHaveLength(1));
        delSess.s.emit({ type: "turn_started" });
        await vi.waitFor(() => expect(z.runtime.hasWorkingClones("bot-1")).toBe(true));

        await z.manager.updateRuntimeConfig("bot-1", namedCfg("codex-cli", "gpt-5.4", 2));
        const hibP = applyCloneLifecycleTeardown(z.runtime, "bot-1", "model_switch");
        await entered.promise;
        const delWid = capturedWid;
        await z.runtime.deleteClone("bot-1", cDel.handle);
        stopSpy.mockClear();
        updGate.release("deferred");
        await hibP;
        expect(stopSpy.mock.calls.map((c) => c[0])).not.toContain(delWid);
        await z.runtime.hibernateAgentClones("bot-1");
        expect(stopSpy.mock.calls.map((c) => c[0])).not.toContain(delWid);
        expect(z.runtime.activeCloneCount()).toBe(0);
        expect(z.runtime.listActiveClones("bot-1")).toEqual([]);

        const cWipe = await z.runtime.createClone("bot-1", "Wipe mid-config");
        const wipeSess = z.cloneOpens.find((c) => c.handle === cWipe.handle)!;
        wipeSess.s.emit({ type: "session_started", externalSessionId: "z-ext-2" });
        z.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cWipe.handle} working` });
        await vi.waitFor(() => expect(wipeSess.s.sent).toHaveLength(1));
        wipeSess.s.emit({ type: "turn_started" });
        await vi.waitFor(() => expect(z.runtime.hasWorkingClones("bot-1")).toBe(true));

        await z.manager.updateRuntimeConfig("bot-1", namedCfg("codex-cli", "gpt-5.4-mini", 3));
        entered = createGate();
        capturedWid = "";
        updGate = createGate<"deferred">();
        const hibWipeP = applyCloneLifecycleTeardown(z.runtime, "bot-1", "model_switch");
        await entered.promise;
        const wipeWid = capturedWid;
        await z.runtime.wipeAgent("bot-1");
        stopSpy.mockClear();
        updGate.release("deferred");
        await hibWipeP;
        expect(stopSpy.mock.calls.map((c) => c[0])).not.toContain(wipeWid);
        await z.runtime.hibernateAgentClones("bot-1");
        expect(stopSpy.mock.calls.map((c) => c[0])).not.toContain(wipeWid);
        expect(z.runtime.activeCloneCount()).toBe(0);
        expect(z.runtime.listActiveClones("bot-1")).toEqual([]);
      } finally {
        updGate.release("deferred");
        stopSpy.mockRestore();
        updSpy.mockRestore();
      }
    },
  );
});
