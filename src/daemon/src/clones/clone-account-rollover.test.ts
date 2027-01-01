import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { makeRuntimeConfig } from "@alook/shared";
import { createAccountEnvResolver } from "../accounts/account-env.js";
import { AccountStore } from "../accounts/account-store.js";
import { CredentialBroker } from "../credentials/credential-broker.js";
import {
  ACCOUNT_ROLLOVER_GRACE_MS,
  ACCOUNT_ROLLOVER_IMMEDIATE_GRACE_MS,
} from "../manager/manager-trace-types.js";
import { fakeSession, type FakeSession } from "../test-utils/daemon-test-harness.js";
import { FakeCloneDaemonSession, type CloneTestEvent } from "../test-utils/clone-test-session.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import { LocalCloneRuntime } from "./runtime.js";

const tmpDirs: string[] = [];
function makeTmp(prefix = "clone-rollover-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type MiniSession = FakeCloneDaemonSession & {
  accountId?: string | null;
  hasCustomEndpoint?: boolean;
  onSteer?: () => Promise<{ delivered: boolean }>;
  onInterrupt?: (reason: string) => Promise<void> | void;
  onClose?: () => Promise<void> | void;
  emit(ev: CloneTestEvent): void;
};

function makeMiniSession(opts: {
  backendId?: BuiltinBackendId;
  accountId?: string | null;
  hasCustomEndpoint?: boolean;
  midTurnDelivery?: "steer" | "safe_boundary_queue";
  omitInterrupt?: boolean;
} = {}): MiniSession {
  const s = new FakeCloneDaemonSession({
    backend: opts.backendId ?? "codex-cli",
    midTurnDelivery: opts.midTurnDelivery ?? "next_turn_queue",
    omitInterrupt: opts.omitInterrupt,
  }) as MiniSession;
  if (opts.accountId !== undefined) s.accountId = opts.accountId;
  if (opts.hasCustomEndpoint) s.hasCustomEndpoint = true;
  s.sendImpl = async (_text, sendOpts) => {
    if (sendOpts?.steer && s.onSteer) return s.onSteer();
    return undefined;
  };
  s.interruptImpl = async (intOpts) => {
    if (s.onInterrupt) await s.onInterrupt(intOpts.reason ?? "interrupt");
  };
  s.closeImpl = async () => {
    if (s.onClose) await s.onClose();
  };
  return s;
}

const NOOP_OWNER_DM_HTTP = {
  retryDelaysMs: [] as readonly number[],
  fetchImpl: async () => new Response(null, { status: 400 }),
};

function makeRolloverRuntime(opts: {
  prefix: string;
  getAcct: () => string | null;
  accountRolloverGraceMs?: number;
  activeSessionScopeFor?: ConstructorParameters<typeof LocalCloneRuntime>[0]["activeSessionScopeFor"];
  onRuntimeError?: ConstructorParameters<typeof LocalCloneRuntime>[0]["onRuntimeError"];
  resolveMainAgent?: ConstructorParameters<typeof LocalCloneRuntime>[0]["resolveMainAgent"];
  openSession?: (
    input: Parameters<ConstructorParameters<typeof LocalCloneRuntime>[0]["openSession"]>[0],
    sessions: Map<string, MiniSession[]>,
  ) => Promise<MiniSession>;
}) {
  const mainDir = makeTmp(`${opts.prefix}-main-`);
  const sessions = new Map<string, MiniSession[]>();
  const rt = new LocalCloneRuntime({
    stateDir: makeTmp(`${opts.prefix}-state-`),
    broker: new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:1",
      voucherDir: makeTmp(`${opts.prefix}-vch-`),
    }),
    ownerDmHttp: NOOP_OWNER_DM_HTTP,
    ...(opts.accountRolloverGraceMs !== undefined ? { accountRolloverGraceMs: opts.accountRolloverGraceMs } : {}),
    ...(opts.activeSessionScopeFor ? { activeSessionScopeFor: opts.activeSessionScopeFor } : {}),
    ...(opts.onRuntimeError ? { onRuntimeError: opts.onRuntimeError } : {}),
    activeAccountIdFor: (_b, o) => (o?.hasCustomEndpoint ? null : opts.getAcct()),
    resolveMainAgent: opts.resolveMainAgent ?? ((agentId) => ({
      handle: `${agentId}#6751`,
      name: "Maia",
      workingDirectory: mainDir,
      runnerKey: "rk",
      online: true,
      capabilities: ["read"],
      backendId: "agy",
    })),
    openSession: async (input) => {
      const s = opts.openSession
        ? await opts.openSession(input, sessions)
        : makeMiniSession({ backendId: "agy", accountId: opts.getAcct() });
      const list = sessions.get(input.clone.handle) ?? [];
      list.push(s);
      sessions.set(input.clone.handle, list);
      return s.asDaemonSession();
    },
    deliverToMain: () => {},
  });
  return { rt, sessions, mainDir };
}

describe("LocalCloneRuntime multi-account session rollover", () => {
  it("drops stale sessionIds across unloaded, soft-deleted, open-time, dirty-busy, and preserves a->b->a", async () => {
    const stateDir = makeTmp("clone-state-");
    const mainDir = makeTmp("clone-main-");
    const voucherDir = makeTmp("clone-vch-");
    let activeAccount: string | null = "acc_a";
    let holdOpen = false;
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((r) => { releaseOpen = r; });

    const makeRt = () => {
      const seenOpens: Array<{ handle: string; resumeSessionId?: string }> = [];
      const sessions = new Map<string, MiniSession[]>();
      const rt = new LocalCloneRuntime({
        stateDir,
        broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir }),
        ownerDmHttp: NOOP_OWNER_DM_HTTP,
        activeAccountIdFor: () => activeAccount,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          workingDirectory: mainDir,
          runnerKey: "rk",
          online: true,
          capabilities: ["read"],
          backendId: "codex-cli",
        }),
        openSession: async ({ clone, resumeSessionId }) => {
          seenOpens.push({ handle: clone.handle, resumeSessionId });
          if (holdOpen) {
            holdOpen = false;
            await openGate;
          }
          const s = makeMiniSession({ backendId: "codex-cli" });
          (sessions.get(clone.handle) ?? (() => {
            const list: MiniSession[] = [];
            sessions.set(clone.handle, list);
            return list;
          })()).push(s);
          return s.asDaemonSession();
        },
        deliverToMain: () => {},
      });
      return { rt, seenOpens, sessions };
    };

    const r1 = makeRt();
    let unloaded = "";
    let deleted = "";
    let bounced = "";
    try {
      const c1 = await r1.rt.createClone("bot-1", "Unloaded");
      const c2 = await r1.rt.createClone("bot-1", "Soft-deleted");
      const c3 = await r1.rt.createClone("bot-1", "Bounced");
      unloaded = c1.handle;
      deleted = c2.handle;
      bounced = c3.handle;
      r1.sessions.get(unloaded)![0]!.emit({ type: "session_started", externalSessionId: "ext-u-a" });
      r1.sessions.get(deleted)![0]!.emit({ type: "session_started", externalSessionId: "ext-d-a" });
      r1.sessions.get(bounced)![0]!.emit({ type: "session_started", externalSessionId: "ext-b-a" });
      await vi.waitFor(() => {
        expect(r1.rt.store.getClone("bot-1", unloaded)?.externalSessionId).toBe("ext-u-a");
        expect(r1.rt.store.getClone("bot-1", deleted)?.externalSessionId).toBe("ext-d-a");
        expect(r1.rt.store.getClone("bot-1", bounced)?.externalSessionId).toBe("ext-b-a");
      });
      await r1.rt.deleteClone("bot-1", deleted);
    } finally {
      await r1.rt.closeAll();
    }

    activeAccount = "acc_b";
    const r2 = makeRt();
    try {
      // Unloaded + recovered soft-deleted clones drop acc_a sessionId on acc_b.
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${unloaded} wake b` });
      await vi.waitFor(() => expect(r2.seenOpens).toHaveLength(1));
      expect(r2.seenOpens[0]).toEqual({ handle: unloaded, resumeSessionId: undefined });
      const u1 = r2.sessions.get(unloaded)![0]!;
      u1.emit({ type: "session_started", externalSessionId: "ext-u-b" });
      u1.emit({ type: "turn_started" });

      await r2.rt.recoverClone("bot-1", deleted);
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${deleted} wake recovered` });
      await vi.waitFor(() => expect(r2.seenOpens).toHaveLength(2));
      expect(r2.seenOpens[1]).toEqual({ handle: deleted, resumeSessionId: undefined });

      // Busy clone with queued work rolls over on turn_completed and delivers on acc_c.
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${unloaded} queued for c` });
      activeAccount = "acc_c";
      await r2.rt.rolloverIdleSessions(["codex-cli"]);
      u1.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(u1.closed).toBe(true));
      await vi.waitFor(() => expect(r2.sessions.get(unloaded)).toHaveLength(2));
      const u2 = r2.sessions.get(unloaded)![1]!;
      await vi.waitFor(() => expect(u2.sent.some((t) => t.includes("queued for c"))).toBe(true));

      // failedBeforeStart + pendingAccountRollover rolls over to acc_d.
      activeAccount = "acc_d";
      await r2.rt.rolloverIdleSessions(["codex-cli"]);
      u2.emit({ type: "turn_failed", reason: "429", code: "rate_limited" });
      await vi.waitFor(() => expect(u2.closed).toBe(true));
      await vi.waitFor(() => expect(r2.sessions.get(unloaded)).toHaveLength(3));

      // In-flight openSession during switch aborts before send and respawns on acc_e.
      await r2.rt.hibernateAgentClones("bot-1");
      const opensBeforeHold = r2.seenOpens.length;
      const sessionsBeforeHold = r2.sessions.get(unloaded)!.length;
      holdOpen = true;
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${unloaded} during open` });
      await vi.waitFor(() => expect(r2.seenOpens).toHaveLength(opensBeforeHold + 1));
      activeAccount = "acc_e";
      releaseOpen();
      await vi.waitFor(() => expect(r2.sessions.get(unloaded)).toHaveLength(sessionsBeforeHold + 2));
      expect(r2.sessions.get(unloaded)![sessionsBeforeHold]!.closed).toBe(true);
      expect(r2.sessions.get(unloaded)![sessionsBeforeHold]!.sent).toEqual([]);

      // Accidental bounce back to acc_a preserves bounced clone's acc_a sessionId!
      activeAccount = "acc_a";
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${bounced} back on a` });
      await vi.waitFor(() => expect(r2.seenOpens.some((o) => o.handle === bounced)).toBe(true));
      expect(r2.seenOpens.find((o) => o.handle === bounced)).toEqual({
        handle: bounced,
        resumeSessionId: "ext-b-a",
      });
    } finally {
      await r2.rt.closeAll();
    }
  });

  it("handles reactive 429 retry, steer/turn_failed races, session_closed errors, and custom Claude", async () => {
    const mainDir = makeTmp("clone-r2-main-");
    let acct: string | null = "acc_1";
    const errors: Array<{ code: string; accountId?: string | null }> = [];
    const sessions: MiniSession[] = [];
    const rt = new LocalCloneRuntime({
      stateDir: makeTmp("clone-r2-state-"),
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: makeTmp("clone-r2-vch-") }),
      ownerDmHttp: NOOP_OWNER_DM_HTTP,
      activeAccountIdFor: () => acct,
      onRuntimeError: (info) => {
        errors.push({ code: info.code, accountId: info.accountId });
        if (info.code === "devin.rate_limited" && acct === "acc_1") {
          acct = "acc_2";
          void rt.rolloverIdleSessions(["devin"]);
        }
      },
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        workingDirectory: mainDir,
        runnerKey: "rk",
        online: true,
        capabilities: ["read"],
        backendId: "devin",
      }),
      openSession: async () => {
        const s = makeMiniSession({ backendId: "devin", accountId: acct, midTurnDelivery: "steer" });
        sessions.push(s);
        return s.asDaemonSession();
      },
      deliverToMain: () => {},
    });

    try {
      // 1. Pre-start 429 + immediate reactive rolloverIdleSessions re-wakes on acc_2 without stranding message.
      const c1 = await rt.createClone("bot-r", "Reactive");
      rt.sendMessage("bot-r", { isMain: true }, { threadSeq: null, text: `@${c1.handle} rate limited` });
      await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
      sessions[0]!.emit({ type: "turn_failed", code: "devin.rate_limited", reason: "429" });
      await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));
      await vi.waitFor(() => expect(sessions).toHaveLength(2));
      await vi.waitFor(() => expect(sessions[1]!.sent.some((t) => t.includes("rate limited"))).toBe(true));

      // 2. In-flight steer racing turn_completed + rollover -> hibernates and delivers on acc_3.
      sessions[1]!.emit({ type: "turn_started" });
      let resSteer1!: (r: { delivered: boolean }) => void;
      sessions[1]!.onSteer = () => new Promise((res) => { resSteer1 = res; });
      rt.sendMessage("bot-r", { isMain: true }, { threadSeq: null, text: `@${c1.handle} steer-1` });
      await vi.waitFor(() => expect(resSteer1).toBeTypeOf("function"));
      acct = "acc_3";
      await rt.rolloverIdleSessions(["devin"]);
      sessions[1]!.emit({ type: "turn_completed" });
      expect(sessions[1]!.closed).toBe(false);
      resSteer1({ delivered: true });
      await vi.waitFor(() => expect(sessions[1]!.closed).toBe(true));
      await vi.waitFor(() => expect(sessions).toHaveLength(3));
      await vi.waitFor(() => expect(sessions[2]!.sent.some((t) => t.includes("steer-1"))).toBe(true));

      // 3. In-flight steer REJECTING after mid-turn turn_failed + rollover -> restores dirty & delivers on acc_4!
      sessions[2]!.emit({ type: "turn_started" });
      let rejSteer2!: (err: Error) => void;
      sessions[2]!.onSteer = () => new Promise((_res, rej) => { rejSteer2 = rej; });
      rt.sendMessage("bot-r", { isMain: true }, { threadSeq: null, text: `@${c1.handle} steer-reject` });
      await vi.waitFor(() => expect(rejSteer2).toBeTypeOf("function"));
      acct = "acc_4";
      await rt.rolloverIdleSessions(["devin"]);
      sessions[2]!.emit({ type: "turn_failed", code: "mid_err", reason: "boom" });
      rejSteer2(new Error("steer pipe closed"));
      await vi.waitFor(() => expect(sessions[2]!.closed).toBe(true));
      await vi.waitFor(() => expect(sessions).toHaveLength(4));
      await vi.waitFor(() => expect(sessions[3]!.sent.some((t) => t.includes("steer-reject"))).toBe(true));

      // 4. send() throw under pending rollover restores dirty & respawns cleanly on acc_5; session_closed forwards
      // to onRuntimeError.
      sessions[3]!.emit({ type: "turn_started" });
      sessions[3]!.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(rt.hasWorkingClones("bot-r")).toBe(false));
      rt.pullInbox("bot-r", { isMain: true });
      let rejSend!: (err: Error) => void;
      sessions[3]!.send = () => new Promise((_res, rej) => { rejSend = rej; });
      rt.sendMessage("bot-r", { isMain: true }, { threadSeq: null, text: `@${c1.handle} send-throw-rollover` });
      await vi.waitFor(() => expect(rejSend).toBeTypeOf("function"));
      acct = "acc_5";
      await rt.rolloverIdleSessions(["devin"]);
      rejSend(new Error("transient send pipe break"));
      await vi.waitFor(() => expect(sessions[3]!.closed).toBe(true));
      await vi.waitFor(() => expect(sessions).toHaveLength(5));
      await vi.waitFor(() => expect(sessions[4]!.sent.some((t) => t.includes("send-throw-rollover"))).toBe(true));

      sessions[4]!.emit({ type: "session_closed", code: "session_rate_limited", reason: "quota" });
      await vi.waitFor(() => expect(errors.some((e) => e.code === "session_rate_limited")).toBe(true));
    } finally {
      await rt.closeAll();
    }

    // 5. Legacy pre-upgrade .clones.json (no accountId field): Default (null) preserves externalSessionId,
    // while switching to managed acc_a fails closed (undefined).
    const legState = makeTmp("clone-legacy-state-");
    const legOpens: Array<{ handle: string; resumeSessionId: string | undefined }> = [];
    let legAcct: string | null = null;
    const makeLegacyRt = () => new LocalCloneRuntime({
      stateDir: legState,
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: makeTmp("clone-leg-vch-") }),
      ownerDmHttp: NOOP_OWNER_DM_HTTP,
      activeAccountIdFor: () => legAcct,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        workingDirectory: mainDir,
        runnerKey: "rk",
        online: true,
        capabilities: ["read"],
        backendId: "codex-cli",
      }),
      openSession: async (req) => {
        legOpens.push({ handle: req.clone.handle, resumeSessionId: req.resumeSessionId });
        return makeMiniSession({ backendId: "codex-cli", accountId: legAcct }).asDaemonSession();
      },
      deliverToMain: () => {},
    });
    const rtLeg1 = makeLegacyRt();
    const legDefault = await rtLeg1.createClone("bot-leg", "Legacy Default");
    const legManaged = await rtLeg1.createClone("bot-leg", "Legacy Managed");
    rtLeg1.sendMessage("bot-leg", { isMain: true }, { threadSeq: null, text: `@${legDefault.handle} seed` });
    rtLeg1.sendMessage("bot-leg", { isMain: true }, { threadSeq: null, text: `@${legManaged.handle} seed` });
    await vi.waitFor(() => expect(legOpens).toHaveLength(2));
    await rtLeg1.closeAll();
    legOpens.length = 0;
    const { readFileSync, writeFileSync } = await import("node:fs");
    const legFile = join(legState, "bot-leg.clones.json");
    const legJson = JSON.parse(readFileSync(legFile, "utf8")) as Array<{
      handle: string;
      backendId?: string;
      externalSessionId?: string;
      accountId?: string | null;
    }>;
    for (const c of legJson) {
      c.backendId = "codex-cli";
      c.externalSessionId = `legacy-sid-${c.handle}`;
      delete c.accountId;
    }
    writeFileSync(legFile, JSON.stringify(legJson, null, 2));
    const rtLeg2 = makeLegacyRt();
    try {
      legAcct = null;
      rtLeg2.sendMessage("bot-leg", { isMain: true }, { threadSeq: null, text: `@${legDefault.handle} stay default` });
      await vi.waitFor(() => expect(legOpens.some((o) => o.handle === legDefault.handle)).toBe(true));
      expect(legOpens.find((o) => o.handle === legDefault.handle)?.resumeSessionId).toBe(
        `legacy-sid-${legDefault.handle}`,
      );
      legAcct = "acc_a";
      rtLeg2.sendMessage("bot-leg", { isMain: true }, { threadSeq: null, text: `@${legManaged.handle} now managed` });
      await vi.waitFor(() => expect(legOpens.some((o) => o.handle === legManaged.handle)).toBe(true));
      expect(legOpens.find((o) => o.handle === legManaged.handle)?.resumeSessionId).toBeUndefined();
    } finally {
      await rtLeg2.closeAll();
    }

    // 6. createDaemonLocalCloneRuntime propagates hasCustomEndpoint: true for custom Claude clones and skips
    // managed claude pool rollover without stopping or respawning the live idle session.
    let spawnCount = 0;
    let stopCount = 0;
    let sentCount = 0;
    const seenActiveCustom: boolean[] = [];
    const seenEnvCustom: boolean[] = [];
    const daemonClones = createDaemonLocalCloneRuntime({
      stateRootDir: makeTmp("dcl-state-"),
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: makeTmp("dcl-vch-") }),
      capabilities: ["read"],
      agentCliPath: "/usr/local/bin/alook",
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
      getBot: () => ({ name: "Elwira", discriminator: "8700", runtime: "claude" } as never),
      getEnrolledKey: () => "rk_cu",
      workdirFor: () => mainDir,
      deliverLocalMessage: async () => true,
      getManager: () => ({
        hasLiveSession: () => true,
        agentRuntimeConfig: () => makeRuntimeConfig({
          runtime: "claude",
          provider: { kind: "custom", apiUrl: "https://custom.invalid", apiKey: "test-key" },
        }),
        agentBackendId: () => "claude",
        agentCurrentModel: () => null,
        snapshot: () => ({ agents: {} }),
        deliver: () => true,
      }) as never,
      activeAccountIdFor: (_b, opts) => {
        seenActiveCustom.push(Boolean(opts?.hasCustomEndpoint));
        return opts?.hasCustomEndpoint ? null : "acc_managed";
      },
      resolveAccountEnv: (_b, opts) => {
        seenEnvCustom.push(Boolean(opts?.hasCustomEndpoint));
        return {
          pool: "claude",
          accountId: opts?.hasCustomEndpoint ? null : "acc_managed",
          env: {},
          stripKeys: [],
        };
      },
      daemonSessionFactory: () => {
        spawnCount += 1;
        const s: FakeSession = fakeSession({ closeOnStop: true });
        const origStart = s.start.bind(s);
        const origSend = s.send.bind(s);
        const origStop = s.stop.bind(s);
        const complete = (commandId: string, turnId: string) => {
          sentCount += 1;
          queueMicrotask(() => {
            void s.pushAgentEvent({
              type: "turn_completed",
              turnId,
              commandIds: [commandId],
              result: { outcome: "success", backendSessionId: "cu-sid-1" },
            });
          });
        };
        s.start = async (input) => {
          const p = origStart(input);
          s.startResolver?.();
          const res = await p;
          complete(input.id, "t1");
          return res;
        };
        s.send = async (input) => {
          const res = await origSend(input);
          complete(input.id, "t2");
          return res;
        };
        s.stop = async (...args) => {
          stopCount += 1;
          return origStop(...args);
        };
        return s as never;
      },
    });
    daemonClones.setProxyUrl("http://127.0.0.1:1");
    try {
      const cCustom = await daemonClones.runtime.createClone("bot-cu", "Custom Claude");
      daemonClones.runtime.sendMessage("bot-cu", { isMain: true }, { threadSeq: null, text: `@${cCustom.handle} hi` });
      await vi.waitFor(() => expect(sentCount).toBe(1));
      expect(spawnCount).toBe(1);
      expect(seenActiveCustom).toContain(true);
      expect(seenEnvCustom).toContain(true);

      await daemonClones.runtime.rolloverIdleSessions(["claude"]);
      await new Promise((r) => setTimeout(r, 20));
      expect(stopCount).toBe(0);

      daemonClones.runtime.sendMessage(
        "bot-cu",
        { isMain: true },
        { threadSeq: null, text: `@${cCustom.handle} follow-up` },
      );
      await vi.waitFor(() => expect(sentCount).toBe(2));
      expect(spawnCount).toBe(1);
      expect(stopCount).toBe(0);
    } finally {
      await daemonClones.runtime.closeAll();
    }
  });

  it(
    "threads parent runtimeConfig.envVars into pinLaunchAccountEnv for default-AGY clones and same-runtime overrides",
    async () => {
    const hostHome = makeTmp("clone-agy-home-");
    const mainDir = makeTmp("clone-agy-main-");
    const store = new AccountStore({ alookHome: join(hostHome, ".alook"), hostHomeDir: hostHome });
    const resolveAccountEnv = createAccountEnvResolver(store, {
      hostHomeDir: hostHome,
      platform: "darwin",
      baseEnv: {},
    });
    const observedPatches: Array<Record<string, string>> = [];
    const observedUserEnvs: Array<Record<string, string> | undefined> = [];
    const observedModels: unknown[] = [];
    const daemonClones = createDaemonLocalCloneRuntime({
      stateRootDir: makeTmp("clone-agy-state-"),
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: makeTmp("clone-agy-vch-") }),
      capabilities: ["read"],
      agentCliPath: "/usr/local/bin/alook",
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
      getBot: () => ({ name: "Maia", discriminator: "6751", runtime: "agy" } as never),
      getEnrolledKey: () => "rk_agy",
      workdirFor: () => mainDir,
      deliverLocalMessage: async () => true,
      getManager: () => ({
        hasLiveSession: () => true,
        agentRuntimeConfig: () => makeRuntimeConfig({
          runtime: "agy",
          envVars: { GEMINI_HOME: "/custom/gemini" },
        }),
        agentBackendId: () => "agy",
        agentCurrentModel: () => null,
        snapshot: () => ({ agents: {} }),
        deliver: () => true,
      }) as never,
      activeAccountIdFor: () => null,
      resolveAccountEnv,
      daemonSessionFactory: ({ ctx, runtimeConfig }) => {
        observedUserEnvs.push(runtimeConfig.envVars);
        observedModels.push(runtimeConfig.model);
        observedPatches.push({ ...(ctx.resolveAccountEnv?.("agy")?.env ?? {}) });
        const s: FakeSession = fakeSession({ closeOnStop: true, immediateStart: true });
        return s as never;
      },
    });
    daemonClones.setProxyUrl("http://127.0.0.1:1");
    try {
      const inherited = await daemonClones.runtime.createClone("bot-agy", "Inherited AGY");
      daemonClones.runtime.sendMessage(
        "bot-agy",
        { isMain: true },
        { threadSeq: null, text: `@${inherited.handle} hi` },
      );
      await vi.waitFor(() => expect(observedPatches).toHaveLength(1));
      expect(observedUserEnvs[0]).toEqual({ GEMINI_HOME: "/custom/gemini" });
      expect(observedPatches[0]?.AGY_APP_DATA_DIR).toBeUndefined();

      const sameRuntimeOverride = await daemonClones.runtime.createClone("bot-agy", "Same Runtime Override", {
        backend: "agy",
        model: "gemini-3-pro",
      });
      daemonClones.runtime.sendMessage(
        "bot-agy",
        { isMain: true },
        { threadSeq: null, text: `@${sameRuntimeOverride.handle} hi` },
      );
      await vi.waitFor(() => expect(observedPatches).toHaveLength(2));
      expect(observedModels[1]).toEqual({ kind: "named", name: "gemini-3-pro" });
      expect(observedUserEnvs[1]).toEqual({ GEMINI_HOME: "/custom/gemini" });
      expect(observedPatches[1]?.AGY_APP_DATA_DIR).toBeUndefined();
    } finally {
      await daemonClones.runtime.closeAll();
    }
  });

  it("auto-recovers 429-errored live and hibernated clones once on account switch without looping", async () => {
    const mainDir = makeTmp("clone-429-main-");
    let acct: string | null = "acc_1";
    const seenOpens: Array<{ handle: string; resumeSessionId: string | undefined; acct: string | null }> = [];
    const sessions = new Map<string, MiniSession[]>();
    const rt = new LocalCloneRuntime({
      stateDir: makeTmp("clone-429-state-"),
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: makeTmp("clone-429-vch-") }),
      ownerDmHttp: NOOP_OWNER_DM_HTTP,
      activeAccountIdFor: () => acct,
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        workingDirectory: mainDir,
        runnerKey: "rk",
        online: true,
        capabilities: ["read"],
        backendId: "agy",
      }),
      openSession: async ({ clone, resumeSessionId }) => {
        seenOpens.push({ handle: clone.handle, resumeSessionId, acct });
        const s = makeMiniSession({ backendId: "agy", accountId: acct });
        (sessions.get(clone.handle) ?? (() => {
          const list: MiniSession[] = [];
          sessions.set(clone.handle, list);
          return list;
        })()).push(s);
        return s.asDaemonSession();
      },
      deliverToMain: () => {},
    });

    try {
      // 1. Live-idle clone hit mid-turn HTTP 429 -> account switch clears externalSessionId and auto-rewakes once.
      const cLive = await rt.createClone("bot-1", "Live 429");
      const cNonRl = await rt.createClone("bot-1", "Non rate limit");
      const cHib = await rt.createClone("bot-1", "Hibernated 429");
      rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cLive.handle} work-1` });
      rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cNonRl.handle} work-2` });
      rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cHib.handle} work-3` });
      await vi.waitFor(() => {
        expect(sessions.get(cLive.handle)?.[0]?.sent).toHaveLength(1);
        expect(sessions.get(cNonRl.handle)?.[0]?.sent).toHaveLength(1);
        expect(sessions.get(cHib.handle)?.[0]?.sent).toHaveLength(1);
      });
      const sLive1 = sessions.get(cLive.handle)![0]!;
      const sNonRl1 = sessions.get(cNonRl.handle)![0]!;
      const sHib1 = sessions.get(cHib.handle)![0]!;
      sLive1.emit({ type: "session_started", externalSessionId: "ext-live-1" });
      sLive1.emit({ type: "turn_started" });
      sLive1.emit({
        type: "turn_failed",
        code: "agy.prompt_failed",
        reason: "transport error (ResourceExhausted, HTTP 429): Individual quota reached.",
      });
      sNonRl1.emit({ type: "session_started", externalSessionId: "ext-nonrl-1" });
      sNonRl1.emit({ type: "turn_started" });
      sNonRl1.emit({ type: "turn_failed", code: "agy.prompt_failed", reason: "syntax error in script" });
      sHib1.emit({ type: "session_started", externalSessionId: "ext-hib-1" });
      sHib1.emit({ type: "turn_started" });
      sHib1.emit({ type: "turn_failed", code: "agy.prompt_failed", reason: "HTTP 429 quota exceeded" });

      // Hibernate cHib before switch to verify recovery survives idle hibernation.
      await rt.hibernateAgentClones("bot-1");
      rt.pullInbox("bot-1", { isMain: true });
      // Re-open cLive & cNonRl to test live-idle rollover path alongside hibernated cHib.
      rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cLive.handle} retry-1` });
      rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cNonRl.handle} retry-2` });
      await vi.waitFor(() => {
        expect(sessions.get(cLive.handle)?.[1]?.sent).toHaveLength(1);
        expect(sessions.get(cNonRl.handle)?.[1]?.sent).toHaveLength(1);
      });
      const sLive2 = sessions.get(cLive.handle)![1]!;
      const sNonRl2 = sessions.get(cNonRl.handle)![1]!;
      sLive2.emit({ type: "session_started", externalSessionId: "ext-live-2" });
      sLive2.emit({ type: "turn_started" });
      sLive2.emit({ type: "turn_failed", code: "agy.prompt_failed", reason: "RESOURCE_EXHAUSTED (code 429)" });
      sNonRl2.emit({ type: "session_started", externalSessionId: "ext-nonrl-2" });
      sNonRl2.emit({ type: "turn_started" });
      sNonRl2.emit({ type: "turn_failed", code: "agy.prompt_failed", reason: "unrelated failure" });
      await vi.waitFor(() => expect(rt.hasWorkingClones("bot-1")).toBe(false));

      // Switch acc_1 -> acc_2: cLive (live-idle) + cHib (hibernated) recover; cNonRl stays idle.
      acct = "acc_2";
      const res1 = await rt.rolloverIdleSessions(["agy"]);
      expect(res1).toEqual({ rolledOver: 2, deferred: 0, recovered: 2 });
      await vi.waitFor(() => {
        expect(sessions.get(cLive.handle)).toHaveLength(3);
        expect(sessions.get(cHib.handle)).toHaveLength(2);
      });
      const sLive3 = sessions.get(cLive.handle)![2]!;
      const sHib2 = sessions.get(cHib.handle)![1]!;
      await vi.waitFor(() => {
        expect(sLive3.sent).toHaveLength(1);
        expect(sHib2.sent).toHaveLength(1);
      });
      expect(sLive3.sent[0]).toContain("Account switched after a rate-limit error");
      expect(sHib2.sent[0]).toContain("Account switched after a rate-limit error");
      expect(seenOpens.filter((o) => o.handle === cLive.handle).at(-1)).toEqual({
        handle: cLive.handle,
        resumeSessionId: undefined,
        acct: "acc_2",
      });
      expect(seenOpens.filter((o) => o.handle === cHib.handle).at(-1)).toEqual({
        handle: cHib.handle,
        resumeSessionId: undefined,
        acct: "acc_2",
      });
      expect(sessions.get(cNonRl.handle)).toHaveLength(2);

      // Complete turns and switch again -> one-shot recovery does NOT loop (recovered: 0).
      sLive3.emit({ type: "turn_completed" });
      sHib2.emit({ type: "turn_completed" });
      acct = "acc_3";
      const res2 = await rt.rolloverIdleSessions(["agy"]);
      expect(res2.recovered).toBe(0);

      // 2. Manual parent wake before switch clears rate-limit flag; wipeAgent clears recovery maps.
      const cManual = await rt.createClone("bot-2", "Manual resume");
      rt.sendMessage("bot-2", { isMain: true }, { threadSeq: null, text: `@${cManual.handle} start` });
      await vi.waitFor(() => expect(sessions.get(cManual.handle)?.[0]?.sent).toHaveLength(1));
      const sMan = sessions.get(cManual.handle)![0]!;
      sMan.emit({ type: "turn_started" });
      sMan.emit({ type: "turn_failed", code: "agy.prompt_failed", reason: "HTTP 429 too many requests" });
      await vi.waitFor(() => expect(rt.hasWorkingClones("bot-2")).toBe(false));
      rt.pullInbox("bot-2", { isMain: true });
      rt.sendMessage("bot-2", { isMain: true }, { threadSeq: null, text: `@${cManual.handle} manual nudge` });
      await vi.waitFor(() => expect(sMan.sent).toHaveLength(2));
      sMan.emit({ type: "turn_started" });
      sMan.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(rt.hasWorkingClones("bot-2")).toBe(false));
      acct = "acc_4";
      expect((await rt.rolloverIdleSessions(["agy"])).recovered).toBe(0);

      // 3. send() throwing HTTP 429 marks clone rate-limited AND reports onRuntimeError.
      const cThrow = await rt.createClone("bot-3", "Send throw 429");
      const sThrow1 = sessions.get(cThrow.handle)![0]!;
      let threw429 = false;
      sThrow1.send = async () => {
        threw429 = true;
        throw new Error("HTTP 429 quota exceeded");
      };
      rt.sendMessage("bot-3", { isMain: true }, { threadSeq: null, text: `@${cThrow.handle} throw-429` });
      await vi.waitFor(() => expect(threw429).toBe(true));
      await new Promise((r) => setTimeout(r, 15));
      acct = "acc_5";
      expect((await rt.rolloverIdleSessions(["agy"])).recovered).toBe(1);

      await rt.wipeAgent("bot-1");
      await rt.wipeAgent("bot-2");
      await rt.wipeAgent("bot-3");
    } finally {
      await rt.closeAll();
    }
  });

  it(
    "prevents clone 2nd-429 recovery loops, forwards send() 429, and skips custom Claude / expired clones",
    async () => {
      const mainDir = makeTmp("clone-rl-edge-main-");
      let acct: string | null = "acc_1";
      const runtimeErrors: Array<{ code: string; message: string }> = [];
      const sessions = new Map<string, MiniSession[]>();
      const rt = new LocalCloneRuntime({
        stateDir: makeTmp("clone-rl-edge-state-"),
        broker: new CredentialBroker({
          upstreamBaseUrl: "http://127.0.0.1:1",
          voucherDir: makeTmp("clone-rl-edge-vch-"),
        }),
      ownerDmHttp: NOOP_OWNER_DM_HTTP,
      activeAccountIdFor: () => acct,
      onRuntimeError: (info) => {
        runtimeErrors.push({ code: info.code, message: info.message });
        if (info.code === "agy.send_429" && acct === "acc_3") {
          acct = "acc_4";
          void rt.rolloverIdleSessions(["agy"]);
        }
      },
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        workingDirectory: mainDir,
        runnerKey: "rk",
        online: true,
        capabilities: ["read"],
        backendId: "agy",
      }),
      openSession: async ({ clone }) => {
        const s = makeMiniSession({ backendId: "agy", accountId: acct });
        (sessions.get(clone.handle) ?? (() => {
          const list: MiniSession[] = [];
          sessions.set(clone.handle, list);
          return list;
        })()).push(s);
        return s.asDaemonSession();
      },
      deliverToMain: () => {},
    });

    try {
      // (a) Clone hitting a 2nd 429 immediately during auto-recovery does NOT re-arm (true one-shot).
      const cLoop = await rt.createClone("bot-loop", "Second 429");
      rt.sendMessage("bot-loop", { isMain: true }, { threadSeq: null, text: `@${cLoop.handle} initial` });
      await vi.waitFor(() => expect(sessions.get(cLoop.handle)?.[0]?.sent).toHaveLength(1));
      const s1 = sessions.get(cLoop.handle)![0]!;
      s1.emit({ type: "turn_started" });
      s1.emit({ type: "turn_failed", code: "agy.prompt_failed", reason: "HTTP 429 quota exceeded" });
      await vi.waitFor(() => expect(rt.hasWorkingClones("bot-loop")).toBe(false));

      acct = "acc_2";
      expect((await rt.rolloverIdleSessions(["agy"])).recovered).toBe(1);
      await vi.waitFor(() => expect(sessions.get(cLoop.handle)?.[1]?.sent).toHaveLength(1));
      const s2 = sessions.get(cLoop.handle)![1]!;
      expect(s2.sent[0]).toContain("Account switched after a rate-limit error");
      s2.emit({ type: "turn_started" });
      s2.emit({ type: "turn_failed", code: "agy.prompt_failed", reason: "HTTP 429 quota exceeded again" });
      await vi.waitFor(() => expect(rt.hasWorkingClones("bot-loop")).toBe(false));

      acct = "acc_3";
      expect((await rt.rolloverIdleSessions(["agy"])).recovered).toBe(0);

      // Real unread wake + turn_completed resets one-shot guard; send() 429 forwards onRuntimeError.
      rt.pullInbox("bot-loop", { isMain: true });
      rt.sendMessage("bot-loop", { isMain: true }, { threadSeq: null, text: `@${cLoop.handle} real resume` });
      await vi.waitFor(() => expect(sessions.get(cLoop.handle)).toHaveLength(3));
      const s3 = sessions.get(cLoop.handle)![2]!;
      await vi.waitFor(() => expect(s3.sent).toHaveLength(1));
      s3.emit({ type: "turn_started" });
      s3.emit({ type: "turn_completed" });
      let threw = false;
      s3.send = async () => {
        threw = true;
        throw Object.assign(new Error("HTTP 429 send failure"), { code: "agy.send_429" });
      };
      rt.sendMessage("bot-loop", { isMain: true }, { threadSeq: null, text: `@${cLoop.handle} trigger send 429` });
      await vi.waitFor(() => expect(threw).toBe(true));
      await vi.waitFor(() => {
        expect(runtimeErrors.some((e) => e.code === "agy.send_429")).toBe(true);
      });
      await vi.waitFor(() => expect(sessions.get(cLoop.handle)).toHaveLength(4));
      expect(sessions.get(cLoop.handle)![3]!.accountId).toBe("acc_4");
    } finally {
      await rt.closeAll();
    }

    // (b) Custom-endpoint Claude clone 429 is ignored; expired hibernated clone is not counted as recovered.
    const edgeSessions = new Map<string, MiniSession[]>();
    const rtEdge = new LocalCloneRuntime({
      stateDir: makeTmp("clone-exp-state-"),
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: makeTmp("clone-exp-vch-") }),
      ownerDmHttp: NOOP_OWNER_DM_HTTP,
      activeAccountIdFor: (_b, opts) => (opts?.hasCustomEndpoint ? null : acct),
      resolveMainAgent: (agentId) => ({
        handle: "Maia#6751",
        name: "Maia",
        workingDirectory: mainDir,
        runnerKey: "rk",
        online: true,
        capabilities: ["read"],
        backendId: "claude",
        ...(agentId === "bot-edge-custom" ? { hasCustomEndpoint: true } : {}),
      }),
      openSession: async ({ agentId, clone }) => {
        const isCustom = agentId === "bot-edge-custom";
        const s = makeMiniSession({
          backendId: "claude",
          accountId: isCustom ? null : acct,
          hasCustomEndpoint: isCustom,
        });
        (edgeSessions.get(clone.handle) ?? (() => {
          const list: MiniSession[] = [];
          edgeSessions.set(clone.handle, list);
          return list;
        })()).push(s);
        return s.asDaemonSession();
      },
      deliverToMain: () => {},
    });
    try {
      const cCustom = await rtEdge.createClone("bot-edge-custom", "Custom Claude 429");
      const cExp = await rtEdge.createClone("bot-edge", "Expired Clone 429");
      rtEdge.sendMessage("bot-edge-custom", { isMain: true }, { threadSeq: null, text: `@${cCustom.handle} work` });
      rtEdge.sendMessage("bot-edge", { isMain: true }, { threadSeq: null, text: `@${cExp.handle} work` });
      await vi.waitFor(() => {
        expect(edgeSessions.get(cCustom.handle)?.[0]?.sent).toHaveLength(1);
        expect(edgeSessions.get(cExp.handle)?.[0]?.sent).toHaveLength(1);
      });
      const sCustom = edgeSessions.get(cCustom.handle)![0]!;
      const sExp = edgeSessions.get(cExp.handle)![0]!;
      sCustom.emit({ type: "turn_started" });
      sCustom.emit({ type: "turn_failed", code: "claude.rate_limit", reason: "HTTP 429" });
      sExp.emit({ type: "turn_started" });
      sExp.emit({ type: "turn_failed", code: "claude.rate_limit", reason: "HTTP 429" });

      // Custom-endpoint Claude clone is NOT marked and NOT rolled over/recovered while live or hibernated.
      await rtEdge.hibernateAgentClones("bot-edge-custom");
      await rtEdge.hibernateAgentClones("bot-edge");
      acct = "acc_next";
      const futureNow = Date.now() + 7 * 60 * 60_000;
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(futureNow);
      try {
        expect(await rtEdge.rolloverIdleSessions(["claude"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
      } finally {
        nowSpy.mockRestore();
      }
      // Verify custom clone was never marked even at normal current time.
      expect(await rtEdge.rolloverIdleSessions(["claude"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
    } finally {
      await rtEdge.closeAll();
    }
  });

  it(
    "bounds busy clone rollover (8s manual / 1s 429 + escalation), handles steer/cloudUnread/bounce-back, and one-shot",
    async () => {
      vi.useFakeTimers();
      let acct: string | null = "acc_1";
      let omitInterrupt = false;
      let throwSyncInterrupt = false;
      let honorInterrupt = false;
      let midTurnDelivery: "steer" | undefined;
      const { rt, sessions } = makeRolloverRuntime({
        prefix: "clone-busy-force",
        getAcct: () => acct,
        openSession: async () => {
          const s = makeMiniSession({
            backendId: "agy",
            accountId: acct,
            omitInterrupt,
            ...(midTurnDelivery ? { midTurnDelivery } : {}),
          });
          if (throwSyncInterrupt) {
            s.interrupt = () => { throw new Error("sync interrupt boom"); };
          } else if (honorInterrupt) {
            s.onInterrupt = () => {
              queueMicrotask(() => s.emit({ type: "turn_completed", interrupted: true }));
            };
          }
          return s;
        },
      });

      try {
        // 1. Manual switch: 8s bounded grace force-rolls over busy clone & delivers account_switch recovery prompt.
        const cManual = await rt.createClone("bot-f", "Manual 8s");
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cManual.handle} long job` });
        await vi.advanceTimersByTimeAsync(0);
        const m1 = sessions.get(cManual.handle)![0]!;
        m1.emit({ type: "session_started", externalSessionId: "ext-m1" });
        m1.emit({ type: "turn_started" });

        // Clone already on active account is NOT interrupted or rolled over.
        expect(await rt.rolloverIdleSessions(["agy"], { immediate: true })).toEqual({
          rolledOver: 0,
          deferred: 0,
          recovered: 0,
        });
        expect(m1.interrupts).toEqual([]);

        acct = "acc_2";
        expect(await rt.rolloverIdleSessions(["agy"])).toEqual({ rolledOver: 0, deferred: 1, recovered: 0 });
        expect(m1.interrupts).toEqual([]);
        await vi.advanceTimersByTimeAsync(ACCOUNT_ROLLOVER_GRACE_MS - 1);
        expect(m1.closed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(m1.closed).toBe(true);
        expect(sessions.get(cManual.handle)).toHaveLength(2);
        const m2 = sessions.get(cManual.handle)![1]!;
        expect(m2.accountId).toBe("acc_2");
        expect(m2.sent[0]).toContain("interrupted (account_switch)");

        // 2. One-shot guard: 2nd switch while recovery turn is running force-closes without looping recovery.
        m2.emit({ type: "turn_started" });
        acct = "acc_3";
        await rt.rolloverIdleSessions(["agy"]);
        await vi.advanceTimersByTimeAsync(ACCOUNT_ROLLOVER_GRACE_MS);
        expect(m2.closed).toBe(true);
        expect(sessions.get(cManual.handle)).toHaveLength(2);

        // 3. Queued real message wins over synthetic recovery prompt on forced rollover.
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cManual.handle} real task` });
        await vi.advanceTimersByTimeAsync(0);
        const m3 = sessions.get(cManual.handle)![2]!;
        m3.emit({ type: "turn_started" });
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cManual.handle} queued follow-up` });
        acct = "acc_4";
        await rt.rolloverIdleSessions(["agy"]);
        await vi.advanceTimersByTimeAsync(ACCOUNT_ROLLOVER_GRACE_MS);
        expect(m3.closed).toBe(true);
        const m4 = sessions.get(cManual.handle)![3]!;
        expect(m4.accountId).toBe("acc_4");
        expect(m4.sent[0]).toContain("queued follow-up");
        expect(m4.sent[0]).not.toContain("interrupted (account_switch)");
        m4.emit({ type: "turn_started" });
        m4.emit({ type: "turn_completed" });
        // Idle clone already on active account acc_4 is NOT wiped/hibernated.
        expect(await rt.rolloverIdleSessions(["agy"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
        expect(m4.closed).toBe(false);

        // 4. Steered clone (deliveredSeqs advanced, cursors behind) MUST still get account_switch recovery prompt!
        midTurnDelivery = "steer";
        const cSteer = await rt.createClone("bot-f", "Steered clone");
        midTurnDelivery = undefined;
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cSteer.handle} base work` });
        await vi.advanceTimersByTimeAsync(0);
        const st1 = sessions.get(cSteer.handle)![0]!;
        st1.emit({ type: "turn_started" });
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cSteer.handle} mid-turn steer` });
        await vi.advanceTimersByTimeAsync(0);
        expect(st1.sent).toHaveLength(2);
        acct = "acc_4b";
        await rt.rolloverIdleSessions(["agy"]);
        await vi.advanceTimersByTimeAsync(ACCOUNT_ROLLOVER_GRACE_MS);
        expect(st1.closed).toBe(true);
        const st2 = sessions.get(cSteer.handle)![1]!;
        expect(st2.accountId).toBe("acc_4b");
        expect(st2.sent[0]).toContain("interrupted (account_switch)");
        st2.emit({ type: "turn_started" });
        st2.emit({ type: "turn_completed" });

        // 5. Sidechat clone with pending cloudUnread delivers cloudUnread instead of synthetic account_switch prompt.
        await rt.wakeOrCreateSidechatClone("bot-f", "dm_ch_1", "/.dm/gus#1813/#10", 1, "Sidechat");
        await vi.advanceTimersByTimeAsync(0);
        const sideHandle = rt.listActiveClones("bot-f").find((c) => c.ownerDmRef === "/.dm/gus#1813/#10")!.handle;
        const sc1 = sessions.get(sideHandle)![0]!;
        sc1.emit({ type: "turn_started" });
        await rt.wakeOrCreateSidechatClone("bot-f", "dm_ch_1", "/.dm/gus#1813/#10", 2, "Sidechat");
        acct = "acc_4c";
        await rt.rolloverIdleSessions(["agy"]);
        await vi.advanceTimersByTimeAsync(ACCOUNT_ROLLOVER_GRACE_MS);
        expect(sc1.closed).toBe(true);
        const sc2 = sessions.get(sideHandle)![1]!;
        expect(sc2.accountId).toBe("acc_4c");
        expect(sc2.sent[0]).toContain("/.dm/gus#1813/#10");
        expect(sc2.sent[0]).not.toContain("interrupted (account_switch)");
        sc2.emit({ type: "turn_started" });
        sc2.emit({ type: "turn_completed" });
        rt.pullInbox("bot-f", { isMain: true });

        // 6. 429 auto_rate_limit (immediate: true): fast interrupt via turn_completed { interrupted: true } + one-shot.
        honorInterrupt = true;
        const cFast = await rt.createClone("bot-f", "Fast 429");
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cFast.handle} fast 429 work` });
        await vi.advanceTimersByTimeAsync(0);
        const f1 = sessions.get(cFast.handle)![0]!;
        f1.emit({ type: "turn_started" });
        acct = "acc_5";
        await rt.rolloverIdleSessions(["agy"], { immediate: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(f1.interrupts).toEqual(["account_switch"]);
        expect(f1.closed).toBe(true);
        const f2 = sessions.get(cFast.handle)![1]!;
        expect(f2.accountId).toBe("acc_5");
        expect(f2.sent[0]).toContain("interrupted (account_switch)");
        f2.emit({ type: "turn_started" });
        acct = "acc_6";
        await rt.rolloverIdleSessions(["agy"], { immediate: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(f2.closed).toBe(true);
        expect(sessions.get(cFast.handle)).toHaveLength(2);
        honorInterrupt = false;

        // 7. Escalation (manual 8s -> 429 1s + interrupt) and anti-downgrade (429 1s -> manual 8s), plus safe throw.
        const cEsc = await rt.createClone("bot-f", "Escalate");
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cEsc.handle} escalate work` });
        await vi.advanceTimersByTimeAsync(0);
        const e1 = sessions.get(cEsc.handle)![0]!;
        e1.emit({ type: "turn_started" });
        acct = "acc_7";
        await rt.rolloverIdleSessions(["agy"]);
        await vi.advanceTimersByTimeAsync(500);
        expect(e1.closed).toBe(false);
        acct = "acc_8";
        await rt.rolloverIdleSessions(["agy"], { immediate: true });
        expect(e1.interrupts).toEqual(["account_switch"]);
        await vi.advanceTimersByTimeAsync(ACCOUNT_ROLLOVER_IMMEDIATE_GRACE_MS - 1);
        expect(e1.closed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(e1.closed).toBe(true);
        expect(sessions.get(cEsc.handle)![1]!.accountId).toBe("acc_8");
        sessions.get(cEsc.handle)![1]!.emit({ type: "turn_started" });
        sessions.get(cEsc.handle)![1]!.emit({ type: "turn_completed" });

        throwSyncInterrupt = true;
        const cNoDowngrade = await rt.createClone("bot-f", "No downgrade");
        throwSyncInterrupt = false;
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cNoDowngrade.handle} strong timer` });
        await vi.advanceTimersByTimeAsync(0);
        const n1 = sessions.get(cNoDowngrade.handle)![0]!;
        n1.emit({ type: "turn_started" });
        acct = "acc_9";
        await rt.rolloverIdleSessions(["agy"], { immediate: true });
        await vi.advanceTimersByTimeAsync(200);
        acct = "acc_10";
        await rt.rolloverIdleSessions(["agy"]);
        await vi.advanceTimersByTimeAsync(ACCOUNT_ROLLOVER_IMMEDIATE_GRACE_MS - 201);
        expect(n1.closed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(n1.closed).toBe(true);

        // 8. Bounce-back (explicit, silent timer fire, and silent idle flush via handleCloneIdleRollover).
        omitInterrupt = true;
        const cBounce = await rt.createClone("bot-f", "Bounce back");
        omitInterrupt = false;
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cBounce.handle} bounce work` });
        await vi.advanceTimersByTimeAsync(0);
        const b1 = sessions.get(cBounce.handle)![0]!;
        b1.emit({ type: "turn_started" });
        acct = "acc_11";
        await rt.rolloverIdleSessions(["agy"], { immediate: true });
        acct = "acc_10";
        await rt.rolloverIdleSessions(["agy"]);
        await vi.advanceTimersByTimeAsync(ACCOUNT_ROLLOVER_GRACE_MS + 1_000);
        expect(b1.closed).toBe(false);

        acct = "acc_12";
        await rt.rolloverIdleSessions(["agy"], { graceMs: 100 });
        acct = "acc_10";
        await vi.advanceTimersByTimeAsync(150);
        expect(b1.closed).toBe(false);

        // Silent bounce-back followed by natural turn_completed flushes queued dirty work on live acc_10 session.
        acct = "acc_13";
        await rt.rolloverIdleSessions(["agy"], { graceMs: 500 });
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cBounce.handle} stay-on-acc10` });
        acct = "acc_10";
        b1.emit({ type: "turn_completed" });
        await vi.advanceTimersByTimeAsync(600);
        expect(b1.closed).toBe(false);
        expect(b1.sent.some((t) => t.includes("stay-on-acc10"))).toBe(true);
        b1.emit({ type: "turn_started" });

        // 9. P1-1 bounce-back after account_switch interrupt:
        // (a) Silent bounce-back before turn_completed { interrupted: true } immediately resumes on live session,
        // and subsequent hibernation + later switch does NOT falsely rewake.
        acct = "acc_14";
        await rt.rolloverIdleSessions(["agy"], { immediate: true, graceMs: 500 });
        acct = "acc_10";
        b1.emit({ type: "turn_completed", interrupted: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(b1.closed).toBe(false);
        expect(b1.sent.at(-1)).toContain("interrupted (account_switch)");
        b1.emit({ type: "turn_started" });
        b1.emit({ type: "turn_completed" });
        await rt.hibernateAgentClones("bot-f");
        acct = "acc_15";
        expect(await rt.rolloverIdleSessions(["agy"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
        expect(sessions.get(cBounce.handle)).toHaveLength(1);

        // (b) Interrupt during session_activity="running" -> turn_completed { interrupted: true } arms
        // account_switch pending_switch -> explicit bounce-back immediately resumes on live session & clears state.
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cBounce.handle} bg run` });
        await vi.advanceTimersByTimeAsync(0);
        const b2 = sessions.get(cBounce.handle)![1]!;
        b2.emit({ type: "turn_started" });
        b2.emit({ type: "session_activity", observation: { status: "running", source: "agy.native" } });
        acct = "acc_16";
        await rt.rolloverIdleSessions(["agy"], { immediate: true, graceMs: 500 });
        b2.emit({ type: "turn_completed", interrupted: true });
        await vi.advanceTimersByTimeAsync(0);
        acct = "acc_15";
        expect(await rt.rolloverIdleSessions(["agy"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
        await vi.advanceTimersByTimeAsync(0);
        expect(b2.closed).toBe(false);
        expect(b2.sent.at(-1)).toContain("interrupted (account_switch)");
        b2.emit({ type: "turn_started" });
        b2.emit({ type: "turn_completed" });
        b2.emit({ type: "session_activity", observation: { status: "idle", source: "agy.native" } });
        await rt.hibernateAgentClones("bot-f");
        acct = "acc_17";
        expect(await rt.rolloverIdleSessions(["agy"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
        expect(sessions.get(cBounce.handle)).toHaveLength(2);

        // (c) Chat steer in-flight + turn_completed { interrupted: true } + bounce-back sets pending_prompt
        // so steer exit immediately resumes the interrupted turn (and 200k token_usage never mid-turn steers).
        midTurnDelivery = "steer";
        const cSteerBounce = await rt.createClone("bot-f", "Steer bounce");
        midTurnDelivery = undefined;
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cSteerBounce.handle} base` });
        await vi.advanceTimersByTimeAsync(0);
        const sb1 = sessions.get(cSteerBounce.handle)![0]!;
        sb1.emit({ type: "turn_started" });
        let resSteer: ((r: { delivered: boolean }) => void) | undefined;
        sb1.onSteer = () => new Promise((r) => { resSteer = r; });
        sb1.emit({ type: "token_usage", usage: { input: 200_000, output: 0, cache: 0 } });
        await vi.advanceTimersByTimeAsync(0);
        expect(resSteer).toBeUndefined();
        rt.sendMessage("bot-f", { isMain: true }, { threadSeq: null, text: `@${cSteerBounce.handle} steer-ping` });
        await vi.advanceTimersByTimeAsync(0);
        expect(resSteer).toBeTypeOf("function");
        rt.pullInbox("bot-f", { isMain: false, cloneHandle: cSteerBounce.handle });
        acct = "acc_18";
        await rt.rolloverIdleSessions(["agy"], { immediate: true, graceMs: 500 });
        sb1.emit({ type: "turn_completed", interrupted: true });
        await vi.advanceTimersByTimeAsync(0);
        acct = "acc_17";
        await rt.rolloverIdleSessions(["agy"]);
        resSteer!({ delivered: false });
        await vi.advanceTimersByTimeAsync(0);
        expect(sb1.closed).toBe(false);
        expect(sb1.sent.at(-1)).toContain("interrupted (account_switch)");
        sb1.emit({ type: "turn_started" });
        sb1.emit({ type: "turn_completed" });
        await rt.hibernateAgentClones("bot-f");
        acct = "acc_19";
        expect(await rt.rolloverIdleSessions(["agy"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
        expect(sessions.get(cSteerBounce.handle)).toHaveLength(1);
      } finally {
        await rt.closeAll();
        vi.useRealTimers();
      }
    },
  );

  it(
    "cleans up rollover timers & recovery on idle/delete/stop/missing-main/wipe/closeAll and adapts session.interrupt",
    async () => {
      vi.useFakeTimers();
      let acct: string | null = "acc_1";
      let holdCloseGate: Promise<void> | null = null;
      let mainAvailable = true;
      const { rt, sessions, mainDir } = makeRolloverRuntime({
        prefix: "clone-timer-clean",
        getAcct: () => acct,
        accountRolloverGraceMs: 200,
        resolveMainAgent: (agentId) => (mainAvailable
          ? {
              handle: `${agentId}#6751`,
              name: "Maia",
              workingDirectory: mainDir,
              runnerKey: "rk",
              online: true,
              capabilities: ["read"],
              backendId: "agy",
            }
          : null),
        openSession: async () => {
          const s = makeMiniSession({ backendId: "agy", accountId: acct });
          if (holdCloseGate) {
            const gate = holdCloseGate;
            s.onClose = () => gate;
          }
          return s;
        },
      });

      try {
        // (a) Idle completion before grace cancels timer (no recovery respawn after grace elapses).
        const cIdle = await rt.createClone("bot-c", "Idle early");
        rt.sendMessage("bot-c", { isMain: true }, { threadSeq: null, text: `@${cIdle.handle} quick` });
        await vi.advanceTimersByTimeAsync(0);
        const sIdle = sessions.get(cIdle.handle)![0]!;
        sIdle.emit({ type: "turn_started" });
        acct = "acc_2";
        await rt.rolloverIdleSessions(["agy"]);
        sIdle.emit({ type: "turn_completed" });
        await vi.advanceTimersByTimeAsync(300);
        expect(sIdle.closed).toBe(true);
        expect(sessions.get(cIdle.handle)).toHaveLength(1);

        // (b) deleteClone before grace fires cancels timer with zero respawn.
        const cDel = await rt.createClone("bot-c", "Delete early");
        rt.sendMessage("bot-c", { isMain: true }, { threadSeq: null, text: `@${cDel.handle} work` });
        await vi.advanceTimersByTimeAsync(0);
        sessions.get(cDel.handle)![0]!.emit({ type: "turn_started" });
        acct = "acc_3";
        await rt.rolloverIdleSessions(["agy"]);
        await rt.deleteClone("bot-c", cDel.handle);
        await vi.advanceTimersByTimeAsync(300);
        expect(sessions.get(cDel.handle)).toHaveLength(1);

        // (c) session_closed before grace fires cancels timer with zero respawn.
        const cExit = await rt.createClone("bot-c", "Exit early");
        rt.sendMessage("bot-c", { isMain: true }, { threadSeq: null, text: `@${cExit.handle} work` });
        await vi.advanceTimersByTimeAsync(0);
        const sExit = sessions.get(cExit.handle)![0]!;
        sExit.emit({ type: "turn_started" });
        acct = "acc_4";
        await rt.rolloverIdleSessions(["agy"]);
        sExit.emit({ type: "session_closed", reason: "crashed" });
        await vi.advanceTimersByTimeAsync(300);
        expect(sessions.get(cExit.handle)).toHaveLength(1);

        // (d) hibernateAgentClones racing async session.close() during forced rollover blocks zombie respawn &
        // clears stale pending_prompt; explicit clearRecovery clears hibernated 429 recovery too.
        let releaseClose!: () => void;
        holdCloseGate = new Promise<void>((r) => { releaseClose = r; });
        const cStop = await rt.createClone("bot-stop", "Stop race");
        holdCloseGate = null;
        rt.sendMessage("bot-stop", { isMain: true }, { threadSeq: null, text: `@${cStop.handle} work` });
        await vi.advanceTimersByTimeAsync(0);
        sessions.get(cStop.handle)![0]!.emit({ type: "turn_started" });
        acct = "acc_5";
        await rt.rolloverIdleSessions(["agy"]);
        await vi.advanceTimersByTimeAsync(200);
        const hibP = rt.hibernateAgentClones("bot-stop", { clearRecovery: true });
        releaseClose();
        await hibP;
        await vi.advanceTimersByTimeAsync(300);
        expect(sessions.get(cStop.handle)).toHaveLength(1);

        // Main disappearing BEFORE timer fires still hibernates the old-account busy clone without arming recovery.
        const cNoMainPre = await rt.createClone("bot-nomain-pre", "Main vanished pre-fire");
        rt.sendMessage("bot-nomain-pre", { isMain: true }, { threadSeq: null, text: `@${cNoMainPre.handle} work` });
        await vi.advanceTimersByTimeAsync(0);
        const sNoMainPre = sessions.get(cNoMainPre.handle)![0]!;
        sNoMainPre.emit({ type: "turn_started" });
        acct = "acc_5a";
        await rt.rolloverIdleSessions(["agy"]);
        mainAvailable = false;
        await vi.advanceTimersByTimeAsync(200);
        expect(sNoMainPre.closed).toBe(true);
        expect(sessions.get(cNoMainPre.handle)).toHaveLength(1);
        mainAvailable = true;

        // Main disappearing mid-close during forced rollover skips rewake & cleans up pending_prompt.
        let releaseClose2!: () => void;
        holdCloseGate = new Promise<void>((r) => { releaseClose2 = r; });
        const cNoMain = await rt.createClone("bot-nomain", "Main vanished");
        holdCloseGate = null;
        rt.sendMessage("bot-nomain", { isMain: true }, { threadSeq: null, text: `@${cNoMain.handle} work` });
        await vi.advanceTimersByTimeAsync(0);
        sessions.get(cNoMain.handle)![0]!.emit({ type: "turn_started" });
        acct = "acc_5b";
        await rt.rolloverIdleSessions(["agy"]);
        await vi.advanceTimersByTimeAsync(200);
        mainAvailable = false;
        releaseClose2();
        await vi.advanceTimersByTimeAsync(300);
        expect(sessions.get(cNoMain.handle)).toHaveLength(1);
        mainAvailable = true;

        // Explicit agent:stop (clearRecovery: true) clears hibernated 429 pending_switch so later switch won't wake.
        const cStop429 = await rt.createClone("bot-stop429", "Stop clears 429");
        rt.sendMessage("bot-stop429", { isMain: true }, { threadSeq: null, text: `@${cStop429.handle} work` });
        await vi.advanceTimersByTimeAsync(0);
        const sStop429 = sessions.get(cStop429.handle)![0]!;
        sStop429.emit({ type: "turn_started" });
        sStop429.emit({ type: "turn_failed", code: "agy.429", reason: "HTTP 429 quota exceeded" });
        await rt.hibernateAgentClones("bot-stop429", { clearRecovery: true });
        acct = "acc_5c";
        expect(await rt.rolloverIdleSessions(["agy"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
        await vi.advanceTimersByTimeAsync(300);
        expect(sessions.get(cStop429.handle)).toHaveLength(1);

        // (e) wipeAgent while grace timer armed cancels timer with zero respawn.
        const cWipe = await rt.createClone("bot-wipe", "Wipe early");
        rt.sendMessage("bot-wipe", { isMain: true }, { threadSeq: null, text: `@${cWipe.handle} work` });
        await vi.advanceTimersByTimeAsync(0);
        sessions.get(cWipe.handle)![0]!.emit({ type: "turn_started" });
        acct = "acc_6";
        await rt.rolloverIdleSessions(["agy"]);
        await rt.wipeAgent("bot-wipe");
        await vi.advanceTimersByTimeAsync(300);
        expect(sessions.get(cWipe.handle)).toHaveLength(1);

        // (f) closeAll while grace timer armed cancels timer with zero respawn.
        const cClose = await rt.createClone("bot-close", "Close early");
        rt.sendMessage("bot-close", { isMain: true }, { threadSeq: null, text: `@${cClose.handle} work` });
        await vi.advanceTimersByTimeAsync(0);
        sessions.get(cClose.handle)![0]!.emit({ type: "turn_started" });
        acct = "acc_7";
        await rt.rolloverIdleSessions(["agy"]);
        await rt.closeAll();
        await vi.advanceTimersByTimeAsync(300);
        expect(sessions.get(cClose.handle)).toHaveLength(1);
      } finally {
        await rt.closeAll();
        vi.useRealTimers();
      }

      // (g) Unified supervisor forwards interrupt("account_switch") with requestId and tolerates absent interrupt.
      const seenInterrupts: Array<{ requestId: string; reason?: string }> = [];
      let intAcct: string | null = "acc_1";
      let intOmit = false;
      const intRt = makeRolloverRuntime({
        prefix: "clone-int-fwd",
        getAcct: () => intAcct,
        accountRolloverGraceMs: 20,
        openSession: async () => {
          const s = makeMiniSession({ backendId: "agy", accountId: intAcct, omitInterrupt: intOmit });
          if (!intOmit) {
            s.interruptImpl = async (input) => { seenInterrupts.push(input); };
          }
          return s;
        },
      });
      try {
        const cInt = await intRt.rt.createClone("bot-int", "Interrupt forward");
        intRt.rt.sendMessage("bot-int", { isMain: true }, { threadSeq: null, text: `@${cInt.handle} run` });
        await vi.waitFor(() => expect(intRt.sessions.get(cInt.handle)?.[0]?.sent).toHaveLength(1));
        intRt.sessions.get(cInt.handle)![0]!.emit({ type: "turn_started" });
        intAcct = "acc_2";
        await intRt.rt.rolloverIdleSessions(["agy"], { immediate: true });
        await vi.waitFor(() => expect(seenInterrupts).toHaveLength(1));
        expect(seenInterrupts[0]?.reason).toBe("account_switch");
        expect(seenInterrupts[0]?.requestId).toBeTruthy();

        intOmit = true;
        const cNoInt = await intRt.rt.createClone("bot-int", "No interrupt");
        intRt.rt.sendMessage("bot-int", { isMain: true }, { threadSeq: null, text: `@${cNoInt.handle} run` });
        await vi.waitFor(() => expect(intRt.sessions.get(cNoInt.handle)?.[0]?.sent).toHaveLength(1));
        expect(intRt.sessions.get(cNoInt.handle)![0]!.asDaemonSession().interrupt).toBeUndefined();
      } finally {
        await intRt.rt.closeAll();
      }

      // (h) createDaemonLocalCloneRuntime.onBotCommand("stop") passes clearRecovery: true.
      let dAcct: string | null = "acc_1";
      const dSessions: FakeSession[] = [];
      const dClones = createDaemonLocalCloneRuntime({
        stateRootDir: makeTmp("dstop-state-"),
        broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: makeTmp("dstop-vch-") }),
        capabilities: ["read"],
        agentCliPath: "/usr/local/bin/alook",
        log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
        getBot: () => ({ name: "Maia", discriminator: "6751", runtime: "agy" } as never),
        getEnrolledKey: () => "rk_ds",
        workdirFor: () => mainDir,
        deliverLocalMessage: async () => true,
        getManager: () => ({
          hasLiveSession: () => true,
          agentRuntimeConfig: () => makeRuntimeConfig({ runtime: "agy" }),
          agentBackendId: () => "agy",
          agentCurrentModel: () => null,
          snapshot: () => ({ agents: {} }),
          deliver: () => true,
        }) as never,
        activeAccountIdFor: () => dAcct,
        daemonSessionFactory: () => {
          const s = fakeSession({ closeOnStop: true, immediateStart: true });
          dSessions.push(s);
          return s as never;
        },
      });
      dClones.setProxyUrl("http://127.0.0.1:1");
      try {
        const dc = await dClones.runtime.createClone("bot-ds", "Stop cmd 429");
        dClones.runtime.sendMessage("bot-ds", { isMain: true }, { threadSeq: null, text: `@${dc.handle} work` });
        await vi.waitFor(() => expect(dSessions).toHaveLength(1));
        await dSessions[0]!.pushAgentEvent({
          type: "turn_completed",
          turnId: "t1",
          commandIds: [],
          result: {
            outcome: "failed",
            error: { category: "protocol", code: "agy.429", message: "HTTP 429", retryable: true },
          },
        });
        await dClones.onBotCommand("bot-ds", "stop");
        dAcct = "acc_2";
        expect(await dClones.runtime.rolloverIdleSessions(["agy"])).toEqual({
          rolledOver: 0,
          deferred: 0,
          recovered: 0,
        });
      } finally {
        await dClones.runtime.closeAll();
      }
    },
  );

  it(
    "resolves dynamic main-bot runtime config for hibernated-clone 429 recovery (PR #3055 P2-2)",
    async () => {
      let acct: string | null = "acc_1";
      const mainConfig: Record<string, { backendId: BuiltinBackendId; hasCustomEndpoint?: boolean }> = {
        "bot-switch": { backendId: "agy" },
        "bot-custom": { backendId: "claude", hasCustomEndpoint: false },
        "bot-pinned": { backendId: "agy" },
      };
      const { rt, sessions, mainDir } = makeRolloverRuntime({
        prefix: "clone-dyn429",
        getAcct: () => acct,
        resolveMainAgent: (agentId) => {
          const cfg = mainConfig[agentId];
          if (!cfg) return null;
          return {
            handle: "Maia#6751",
            name: "Maia",
            workingDirectory: mainDir,
            runnerKey: "rk",
            online: true,
            capabilities: ["read"],
            backendId: cfg.backendId,
            ...(cfg.hasCustomEndpoint ? { hasCustomEndpoint: true } : {}),
          };
        },
        openSession: async ({ agentId, clone }) => {
          const cfg = mainConfig[agentId]!;
          const backendId = (clone.override?.backendId ?? cfg.backendId) as BuiltinBackendId;
          const hasCustomEndpoint = Boolean(
            cfg.hasCustomEndpoint && (!clone.override || clone.override.backendId === cfg.backendId),
          );
          return makeMiniSession({ backendId, accountId: hasCustomEndpoint ? null : acct, hasCustomEndpoint });
        },
      });

      try {
        // 1. Unpinned agy clone hits 429 -> hibernates -> main switches agy -> codex-cli -> stale recovery dropped.
        const cSwitch = await rt.createClone("bot-switch", "Dynamic switch");
        rt.sendMessage("bot-switch", { isMain: true }, { threadSeq: null, text: `@${cSwitch.handle} work` });
        await vi.waitFor(() => expect(sessions.get(cSwitch.handle)?.[0]?.sent).toHaveLength(1));
        const sSw = sessions.get(cSwitch.handle)![0]!;
        sSw.emit({ type: "turn_started" });
        sSw.emit({ type: "turn_failed", code: "agy.prompt_failed", reason: "HTTP 429 quota exceeded" });
        await rt.hibernateAgentClones("bot-switch");
        mainConfig["bot-switch"] = { backendId: "codex-cli" };

        // 2. Unpinned & same-runtime-pinned claude clones hit 429 -> hibernate -> main enables custom endpoint.
        const cCustom = await rt.createClone("bot-custom", "Dynamic custom");
        const cSamePin = await rt.createClone("bot-custom", "Same-runtime pinned", { backend: "claude" });
        rt.sendMessage("bot-custom", { isMain: true }, { threadSeq: null, text: `@${cCustom.handle} work` });
        rt.sendMessage("bot-custom", { isMain: true }, { threadSeq: null, text: `@${cSamePin.handle} work` });
        await vi.waitFor(() => {
          expect(sessions.get(cCustom.handle)?.[0]?.sent).toHaveLength(1);
          expect(sessions.get(cSamePin.handle)?.[0]?.sent).toHaveLength(1);
        });
        sessions.get(cCustom.handle)![0]!.emit({ type: "turn_started" });
        sessions.get(cCustom.handle)![0]!.emit({ type: "turn_failed", code: "claude.429", reason: "HTTP 429" });
        sessions.get(cSamePin.handle)![0]!.emit({ type: "turn_started" });
        sessions.get(cSamePin.handle)![0]!.emit({ type: "turn_failed", code: "claude.429", reason: "HTTP 429" });
        await rt.hibernateAgentClones("bot-custom");
        mainConfig["bot-custom"] = { backendId: "claude", hasCustomEndpoint: true };

        // 3. Pinned agy clone hits 429 -> hibernates -> main switches to codex-cli -> pinned clone STILL recovers!
        const cPin = await rt.createClone("bot-pinned", "Pinned agy", { backend: "agy" });
        rt.sendMessage("bot-pinned", { isMain: true }, { threadSeq: null, text: `@${cPin.handle} work` });
        await vi.waitFor(() => expect(sessions.get(cPin.handle)?.[0]?.sent).toHaveLength(1));
        sessions.get(cPin.handle)![0]!.emit({ type: "turn_started" });
        sessions.get(cPin.handle)![0]!.emit({ type: "turn_failed", code: "agy.429", reason: "HTTP 429" });
        await rt.hibernateAgentClones("bot-pinned");
        mainConfig["bot-pinned"] = { backendId: "codex-cli" };

        // Switch codex-cli first: neither stale bot-switch nor pinned agy clone recovers (pinned agy stays pending!).
        acct = "acc_2";
        expect(await rt.rolloverIdleSessions(["codex-cli"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
        expect(await rt.rolloverIdleSessions(["claude"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 0 });
        // Switch agy: ONLY pinned agy clone recovers; bot-switch stays hibernated.
        expect(await rt.rolloverIdleSessions(["agy"])).toEqual({ rolledOver: 0, deferred: 0, recovered: 1 });
        await vi.waitFor(() => expect(sessions.get(cPin.handle)?.[1]?.sent).toHaveLength(1));
        expect(sessions.get(cPin.handle)![1]!.sent[0]).toContain("Account switched after a rate-limit error");
        expect(sessions.get(cSwitch.handle)).toHaveLength(1);
        expect(sessions.get(cCustom.handle)).toHaveLength(1);
        expect(sessions.get(cSamePin.handle)).toHaveLength(1);
      } finally {
        await rt.closeAll();
      }
    },
  );

  it(
    "enforces sessionScope on resume/soft-delete/live rollover, awaits hibernation, and forwards resetsAt",
    async () => {
      const stateDir = makeTmp("clone-scope-state-");
      const mainDir = makeTmp("clone-scope-main-");
      const voucherDir = makeTmp("clone-scope-vch-");
      let activeScope: string | undefined = "default:isolated";
      let releaseClose!: () => void;
      let holdClose: Promise<void> | null = null;
      const seenOpens: Array<{ handle: string; resumeSessionId?: string }> = [];
      const sessions = new Map<string, MiniSession[]>();

      const makeRt = () => new LocalCloneRuntime({
        stateDir,
        broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir }),
        ownerDmHttp: NOOP_OWNER_DM_HTTP,
        activeAccountIdFor: () => null,
        activeSessionScopeFor: () => activeScope,
        resolveMainAgent: () => ({
          handle: "Maia#6751",
          name: "Maia",
          workingDirectory: mainDir,
          runnerKey: "rk",
          online: true,
          capabilities: ["read"],
          backendId: "agy",
        }),
        openSession: async ({ clone, resumeSessionId }) => {
          seenOpens.push({ handle: clone.handle, resumeSessionId });
          const s = makeMiniSession({ backendId: "agy", accountId: null });
          (s as { sessionScope?: string }).sessionScope = activeScope;
          if (holdClose) {
            const gate = holdClose;
            s.onClose = () => gate;
          }
          const list = sessions.get(clone.handle) ?? [];
          list.push(s);
          sessions.set(clone.handle, list);
          return s.asDaemonSession();
        },
        deliverToMain: () => {},
      });

      const rt1 = makeRt();
      let handleA = "";
      let handleB = "";
      try {
        const cA = await rt1.createClone("bot-scope", "Scope A");
        const cB = await rt1.createClone("bot-scope", "Scope B");
        handleA = cA.handle;
        handleB = cB.handle;
        sessions.get(handleA)![0]!.emit({ type: "session_started", externalSessionId: "ext-scope-a" });
        sessions.get(handleB)![0]!.emit({ type: "session_started", externalSessionId: "ext-scope-b" });
        await vi.waitFor(() => {
          expect(rt1.store.getClone("bot-scope", handleA)?.externalSessionId).toBe("ext-scope-a");
          expect(rt1.store.getClone("bot-scope", handleB)?.externalSessionId).toBe("ext-scope-b");
        });
        await rt1.deleteClone("bot-scope", handleB);
      } finally {
        await rt1.closeAll();
      }

      // Same sessionScope across restart + soft-delete recover preserves --resume!
      const rt2 = makeRt();
      try {
        await rt2.recoverClone("bot-scope", handleB);
        rt2.sendMessage("bot-scope", { isMain: true }, { threadSeq: null, text: `@${handleB} same scope` });
        await vi.waitFor(() => expect(seenOpens).toHaveLength(3));
        expect(seenOpens[2]).toEqual({ handle: handleB, resumeSessionId: "ext-scope-b" });

        // Live idle clone on stale sessionScope rolls over AND rolloverIdleSessions awaits close()!
        holdClose = new Promise<void>((r) => { releaseClose = r; });
        rt2.sendMessage("bot-scope", { isMain: true }, { threadSeq: null, text: `@${handleA} open live` });
        await vi.waitFor(() => expect(seenOpens).toHaveLength(4));
        holdClose = null;
        expect(seenOpens[3]).toEqual({ handle: handleA, resumeSessionId: "ext-scope-a" });
        const sLiveA = sessions.get(handleA)!.at(-1)!;
        await vi.waitFor(() => expect(sLiveA.sent).toHaveLength(1));
        sLiveA.emit({ type: "turn_started" });
        sLiveA.emit({ type: "turn_completed" });
        await vi.waitFor(() => expect(
          rt2.listCloneSnapshots("bot-scope").find((c) => c.handle === handleA)?.status,
        ).toBe("idle"));

        activeScope = undefined;
        let rolloverDone = false;
        const rolloverP = rt2.rolloverIdleSessions(["agy"]).then((res) => {
          rolloverDone = true;
          return res;
        });
        await new Promise((r) => setTimeout(r, 15));
        expect(rolloverDone).toBe(false);
        releaseClose();
        const res = await rolloverP;
        expect(rolloverDone).toBe(true);
        expect(res.rolledOver).toBeGreaterThanOrEqual(1);
        expect(sLiveA.closed).toBe(true);

        // Next wake after scope change drops stale --resume.
        rt2.sendMessage("bot-scope", { isMain: true }, { threadSeq: null, text: `@${handleA} fresh scope` });
        await vi.waitFor(() => expect(seenOpens).toHaveLength(5));
        expect(seenOpens[4]).toEqual({ handle: handleA, resumeSessionId: undefined });
      } finally {
        await rt2.closeAll();
      }

      // Unified supervisor forwards resetsAt across turn_completed, command_failed, session_failed, and send().
      const seenRuntimeErrors: Array<{ code: string; resetsAt?: string; hasCustomEndpoint?: boolean }> = [];
      const rtResets = makeRolloverRuntime({
        prefix: "clone-resets",
        getAcct: () => "acc_1",
        activeSessionScopeFor: () => "default:isolated",
        onRuntimeError: (info) => seenRuntimeErrors.push({
          code: info.code, resetsAt: info.resetsAt, hasCustomEndpoint: info.hasCustomEndpoint,
        }),
      });
      try {
        const cr = await rtResets.rt.createClone("bot-resets", "ResetsAt forward");
        rtResets.rt.sendMessage("bot-resets", { isMain: true }, { threadSeq: null, text: `@${cr.handle} hi` });
        await vi.waitFor(() => expect(rtResets.sessions.get(cr.handle)?.[0]?.sent).toHaveLength(1));
        const s0 = rtResets.sessions.get(cr.handle)![0]!;
        s0.emit({ type: "session_started", externalSessionId: "ext-resets-1" });
        s0.emit({ type: "turn_started" });
        s0.emit({
          type: "turn_failed", code: "rate_limited", reason: "HTTP 429", resetsAt: "2026-12-31T20:00:00.000Z",
        });
        s0.pushAgentEvent({
          type: "command_failed", commandId: "cmd-turn-1", scope: "turn",
          error: {
            category: "protocol", code: "cmd_429", message: "quota", retryable: true,
            details: { resetsAt: "2026-12-31T21:00:00.000Z" },
          },
        } as never);
        s0.pushAgentEvent({
          type: "session_failed",
          error: {
            category: "protocol", code: "sess_429", message: "quota", retryable: false,
            details: { resetsAt: "2026-12-31T22:00:00.000Z" },
          },
        } as never);
        await vi.waitFor(() => expect(seenRuntimeErrors).toHaveLength(3));
        expect(seenRuntimeErrors).toEqual(expect.arrayContaining([
          { code: "rate_limited", resetsAt: "2026-12-31T20:00:00.000Z", hasCustomEndpoint: false },
          { code: "cmd_429", resetsAt: "2026-12-31T21:00:00.000Z", hasCustomEndpoint: false },
          { code: "sess_429", resetsAt: "2026-12-31T22:00:00.000Z", hasCustomEndpoint: false },
        ]));

        const cr2 = await rtResets.rt.createClone("bot-resets", "ResetsAt reject send");
        rtResets.rt.pullInbox("bot-resets", { isMain: true });
        const s1 = rtResets.sessions.get(cr2.handle)![0]!;
        s1.sendImpl = async () => {
          throw Object.assign(new Error("HTTP 429"), { code: "send_429", resetsAt: "2026-12-31T23:00:00.000Z" });
        };
        rtResets.rt.sendMessage("bot-resets", { isMain: true }, { threadSeq: null, text: `@${cr2.handle} boom` });
        await vi.waitFor(() => expect(seenRuntimeErrors).toContainEqual(
          { code: "send_429", resetsAt: "2026-12-31T23:00:00.000Z", hasCustomEndpoint: false },
        ));
      } finally {
        await rtResets.rt.closeAll();
      }
    },
  );

  it(
    "P1-1: transient account/scope lookup errors preserve --resume and fresh launches do not false-rollover",
    async () => {
      const stateDir = makeTmp("clone-p1-state-");
      const mainDir = makeTmp("clone-p1-main-");
      const voucherDir = makeTmp("clone-p1-vch-");
      const seenOpens: Array<{ handle: string; resumeSessionId: string | undefined }> = [];
      const sessions = new Map<string, MiniSession[]>();
      const activeAccount: string | null = "acc_1";
      const activeScope: string | undefined = "default:isolated";
      let throwAccount = false;
      let throwScope = false;
      let omitSessionScope = false;

      const makeRt = () =>
        new LocalCloneRuntime({
          stateDir,
          broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir }),
          ownerDmHttp: NOOP_OWNER_DM_HTTP,
          resolveMainAgent: () => ({
            handle: "Main#0001",
            name: "Main",
            workingDirectory: mainDir,
            runnerKey: "rk",
            online: true,
            capabilities: ["read"],
            backendId: "agy",
          }),
          deliverToMain: () => {},
          activeAccountIdFor: () => {
            if (throwAccount) throw new Error("transient account store error");
            return activeAccount;
          },
          activeSessionScopeFor: () => {
            if (throwScope) throw new Error("transient scope store error");
            return activeScope;
          },
          openSession: async (params) => {
            seenOpens.push({ handle: params.clone.handle, resumeSessionId: params.resumeSessionId });
            const s = makeMiniSession({ backendId: "agy", accountId: activeAccount });
            if (!omitSessionScope) {
              (s as { sessionScope?: string }).sessionScope = activeScope;
            }
            const list = sessions.get(params.clone.handle) ?? [];
            list.push(s);
            sessions.set(params.clone.handle, list);
            return s.asDaemonSession();
          },
          idleTimeoutMs: 60_000,
          accountRolloverGraceMs: 30,
        });

      const rt1 = makeRt();
      let h1 = "";
      try {
        // 1. Fresh launch with session.sessionScope omitted MUST NOT false-trigger switchedDuringOpen!
        omitSessionScope = true;
        const c1 = await rt1.createClone("bot-p1", "Fresh scope test");
        h1 = c1.handle;
        const s1 = sessions.get(h1)![0]!;
        s1.emit({ type: "session_started", externalSessionId: "ext-p1-1" });
        s1.emit({ type: "turn_started" });
        s1.emit({ type: "turn_completed" });
        await new Promise((r) => setTimeout(r, 30));
        expect(s1.closed).toBe(false);

        // 2. Transient activeScope error on live clone MUST NOT falsely roll it over.
        throwScope = true;
        const roll = await rt1.rolloverIdleSessions(["agy"]);
        expect(roll.rolledOver).toBe(0);
        expect(s1.closed).toBe(false);
        throwScope = false;
      } finally {
        await rt1.closeAll();
      }

      // 3. Restart with transient activeAccountIdFor + activeSessionScopeFor errors MUST preserve --resume!
      omitSessionScope = false;
      throwAccount = true;
      throwScope = true;
      const rt2 = makeRt();
      try {
        rt2.sendMessage("bot-p1", { isMain: true }, { threadSeq: null, text: `@${h1} resume under transient err` });
        await vi.waitFor(() => expect(seenOpens).toHaveLength(2));
        expect(seenOpens[1]).toEqual({ handle: h1, resumeSessionId: "ext-p1-1" });
      } finally {
        await rt2.closeAll();
      }
    },
  );
});
