import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { makeRuntimeConfig } from "@alook/shared";
import { createAccountEnvResolver } from "../accounts/account-env.js";
import { AccountStore } from "../accounts/account-store.js";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { fakeSession, type FakeSession } from "../test-utils/daemon-test-harness.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import { LocalCloneRuntime } from "./runtime.js";
import type { CloneManagedSession, CloneSessionEvent } from "./workspace.js";

const tmpDirs: string[] = [];
function makeTmp(prefix = "clone-rollover-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type MiniSession = CloneManagedSession & {
  closed: boolean;
  sent: string[];
  midTurnDelivery?: "steer" | "safe_boundary_queue";
  onSteer?: () => Promise<{ delivered: boolean }>;
  emit(ev: CloneSessionEvent): void;
};

function makeMiniSession(opts: {
  backendId?: BuiltinBackendId;
  accountId?: string | null;
  midTurnDelivery?: "steer" | "safe_boundary_queue";
} = {}): MiniSession {
  const listeners = new Set<(ev: CloneSessionEvent) => void>();
  const s: MiniSession = {
    backendId: opts.backendId ?? "codex-cli",
    ...(opts.accountId !== undefined ? { accountId: opts.accountId } : {}),
    ...(opts.midTurnDelivery ? { midTurnDelivery: opts.midTurnDelivery } : {}),
    closed: false,
    sent: [],
    emit(ev) {
      for (const l of listeners) l(ev);
    },
    onEvent(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    async send({ text, steer }) {
      if (steer && s.onSteer) return s.onSteer();
      s.sent.push(text);
      return undefined;
    },
    async close() {
      s.closed = true;
    },
  };
  return s;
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
          return s;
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
      r2.rt.rolloverIdleSessions(["codex-cli"]);
      u1.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(u1.closed).toBe(true));
      await vi.waitFor(() => expect(r2.sessions.get(unloaded)).toHaveLength(2));
      const u2 = r2.sessions.get(unloaded)![1]!;
      await vi.waitFor(() => expect(u2.sent.some((t) => t.includes("queued for c"))).toBe(true));

      // failedBeforeStart + pendingAccountRollover rolls over to acc_d.
      activeAccount = "acc_d";
      r2.rt.rolloverIdleSessions(["codex-cli"]);
      u2.emit({ type: "turn_failed", reason: "429", code: "rate_limited" });
      await vi.waitFor(() => expect(u2.closed).toBe(true));
      await vi.waitFor(() => expect(r2.sessions.get(unloaded)).toHaveLength(3));

      // In-flight openSession during switch aborts before send and respawns on acc_e.
      await r2.rt.hibernateAgentClones("bot-1");
      holdOpen = true;
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${unloaded} during open` });
      await vi.waitFor(() => expect(r2.seenOpens).toHaveLength(5));
      activeAccount = "acc_e";
      releaseOpen();
      await vi.waitFor(() => expect(r2.sessions.get(unloaded)).toHaveLength(5));
      expect(r2.sessions.get(unloaded)![3]!.closed).toBe(true);
      expect(r2.sessions.get(unloaded)![3]!.sent).toEqual([]);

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
      activeAccountIdFor: () => acct,
      sendRetryBaseMs: 5_000,
      onRuntimeError: (info) => {
        errors.push({ code: info.code, accountId: info.accountId });
        if (info.code === "devin.rate_limited" && acct === "acc_1") {
          acct = "acc_2";
          rt.rolloverIdleSessions(["devin"]);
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
        return s;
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
      rt.rolloverIdleSessions(["devin"]);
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
      rt.rolloverIdleSessions(["devin"]);
      sessions[2]!.emit({ type: "turn_failed", code: "mid_err", reason: "boom" });
      rejSteer2(new Error("steer pipe closed"));
      await vi.waitFor(() => expect(sessions[2]!.closed).toBe(true));
      await vi.waitFor(() => expect(sessions).toHaveLength(4));
      await vi.waitFor(() => expect(sessions[3]!.sent.some((t) => t.includes("steer-reject"))).toBe(true));

      // 4. send() throw under pending rollover restores dirty & respawns cleanly on acc_5; session_closed forwards
      // to onRuntimeError.
      sessions[3]!.emit({ type: "turn_completed" });
      rt.pullInbox("bot-r", { isMain: true });
      let rejSend!: (err: Error) => void;
      sessions[3]!.send = () => new Promise((_res, rej) => { rejSend = rej; });
      rt.sendMessage("bot-r", { isMain: true }, { threadSeq: null, text: `@${c1.handle} send-throw-rollover` });
      await vi.waitFor(() => expect(rejSend).toBeTypeOf("function"));
      acct = "acc_5";
      rt.rolloverIdleSessions(["devin"]);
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
        return makeMiniSession({ backendId: "codex-cli", accountId: legAcct });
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

      daemonClones.runtime.rolloverIdleSessions(["claude"]);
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
});
