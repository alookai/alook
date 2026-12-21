import { describe, it, expect, vi } from "vitest";
import { AgentRouter, UnknownRuntimeError, UnknownBotError } from "./agent-router";
import type { AgentProcessManager } from "./manager-runtime";
import type { HostControlChannel, HostCommand, SessionErrorFrame } from "../server/contract";
import { stubLogger } from "../test-utils/daemon-test-harness.js";

/**
 * Fake manager recording deliver/register; enough for router behavior tests.
 * `deliverReturns` controls the boolean `deliver` reports (whether the wake
 * produced an executable effect) — leave undefined to mimic a legacy void
 * `deliver`, which must NOT trigger the honest-ack diagnostic.
 */
function fakeManager(
  initialStatuses: Record<string, "idle" | "starting" | "running" | "stopping"> = {},
  deliverReturns?: boolean,
) {
  const delivers: Array<{
    agentId: string;
    id?: string;
    text: string;
    seq?: number;
    includeWakeFooter?: boolean;
  }> = [];
  const registers: Array<{ agentId: string; sessionId?: string; launchId?: string }> = [];
  const forgets: string[] = [];
  const resets: Array<{ agentId: string; rewakePrompt: string; launchId: string; barrierType?: string }> = [];
  const switches: Array<{ agentId: string; rewakePrompt: string; launchId: string }> = [];
  const order: string[] = [];
  const interrupt = vi.fn(async () => undefined);
  const statuses: Record<string, "idle" | "starting" | "running" | "stopping"> = { ...initialStatuses };
  const mgr = {
    register(agentId: string, launch?: { sessionId?: string; launchId?: string }) {
      registers.push({ agentId, sessionId: launch?.sessionId, launchId: launch?.launchId });
      order.push(`register:${agentId}`);
    },
    deliver(
      agentId: string,
      m: {
        id?: string;
        seq?: number;
        text: string;
        includeWakeFooter?: boolean;
      },
    ) {
      delivers.push({
        agentId,
        id: m.id,
        text: m.text,
        seq: m.seq,
        ...(m.includeWakeFooter !== undefined ? { includeWakeFooter: m.includeWakeFooter } : {}),
      });
      order.push(`deliver:${agentId}`);
      return deliverReturns;
    },
    forgetSession(agentId: string) {
      forgets.push(agentId);
      order.push(`forget:${agentId}`);
    },
    async resetSession(agentId: string, opts: { launchId: string; rewakePrompt: string; barrierType?: string }) {
      resets.push({ agentId, rewakePrompt: opts.rewakePrompt, launchId: opts.launchId, barrierType: opts.barrierType });
      order.push(`reset:${agentId}`);
    },
    async switchModel(agentId: string, opts: { launchId: string; rewakePrompt: string }) {
      switches.push({ agentId, rewakePrompt: opts.rewakePrompt, launchId: opts.launchId });
      order.push(`switch:${agentId}`);
    },
    interrupt,
    stop() {},
    liveSessionReports: () => [],
    snapshot() {
      const agents: Record<string, { status: string }> = {};
      for (const [id, status] of Object.entries(statuses)) agents[id] = { status };
      return { agents };
    },
  } as unknown as AgentProcessManager;
  return { mgr, delivers, registers, statuses, forgets, resets, switches, interrupt, order };
}

/** Fake channel capturing acks + the command handler the router registers. */
function fakeChannel() {
  let handler: ((c: HostCommand) => void | Promise<void>) | null = null;
  const wakeAcks: Array<{ agentId: string; launchId: string; status: string }> = [];
  const readys: Array<Parameters<HostControlChannel["reportReady"]>[0]> = [];
  const sessionErrors: SessionErrorFrame[] = [];
  const ch: HostControlChannel = {
    onCommand(cb) {
      handler = cb;
    },
    async reportReady(ready) {
      readys.push(ready);
    },
    async reportAgentSession() {},
    async reportWakeAck(info) {
      wakeAcks.push({ agentId: info.agentId, launchId: info.launchId, status: info.status });
    },
    async reportSessionError(frame) {
      sessionErrors.push(frame);
    },
    onResync() {},
  };
  return { ch, wakeAcks, readys, sessionErrors, fire: (c: HostCommand) => handler?.(c) };
}

describe("AgentRouter — agent:interrupt", () => {
  it("passes the one-way command to the manager", async () => {
    const { mgr, interrupt } = fakeManager();
    const { ch, fire } = fakeChannel();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }] });
    await router.start();

    await fire({ type: "agent:interrupt", agentId: "a1" });

    expect(interrupt).toHaveBeenCalledWith("a1");
  });
});

describe("AgentRouter — agent:wake", () => {
  it("registers the runtime config, delivers a generic notice, and acks the wake", async () => {
    const { mgr, delivers, registers } = fakeManager();
    const { ch, wakeAcks, fire } = fakeChannel();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }] });
    await router.start();

    await fire({
      type: "agent:wake",
      agentId: "a1",
      config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 7 },
    });

    expect(registers).toEqual([{ agentId: "a1", sessionId: undefined, launchId: "l1" }]);
    expect(delivers).toEqual([{
      agentId: "a1",
      id: "a1:wake:/demo#1234/general:7:admission:1",
      text: "You have unread messages.",
      seq: 7,
      includeWakeFooter: true,
    }]);
    expect(wakeAcks).toEqual([{ agentId: "a1", launchId: "l1", status: "ok" }]);
  });

  it("uses a custom formatUnreadNoticeText when provided", async () => {
    const { mgr, delivers } = fakeManager();
    const { ch, fire } = fakeChannel();
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "mock" }],
      formatUnreadNoticeText: (notice) => `custom: ${notice.channel}#${notice.latestSeq}`,
    });
    await router.start();

    await fire({
      type: "agent:wake",
      agentId: "a1",
      config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 7 },
    });

    expect(delivers).toEqual([{
      agentId: "a1",
      id: "a1:wake:/demo#1234/general:7:admission:1",
      text: "custom: /demo#1234/general#7",
      seq: 7,
      includeWakeFooter: true,
    }]);
  });

  it("gives each admitted replay of the same semantic wake a distinct driver command id", async () => {
    const { mgr, delivers } = fakeManager();
    const { ch, wakeAcks, fire } = fakeChannel();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }] });
    await router.start();

    const wake: HostCommand = {
      type: "agent:wake",
      agentId: "a1",
      config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 7 },
    };
    await fire(wake);
    await fire(wake);

    expect(delivers.map((delivery) => delivery.id)).toEqual([
      "a1:wake:/demo#1234/general:7:admission:1",
      "a1:wake:/demo#1234/general:7:admission:2",
    ]);
    expect(wakeAcks.length).toBe(2);
  });

  const NO_EFFECT_DIAG = "agent:wake produced no effect (coalesced onto running agent)";

  it("logs an honest-ack diagnostic when a no-effect wake lands on a running agent, keeping the wire ack ok", async () => {
    const { mgr } = fakeManager({ a1: "running" }, false);
    const { ch, wakeAcks, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }], logger });
    await router.start();

    await fire({
      type: "agent:wake",
      agentId: "a1",
      config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 7 },
    });

    // Diagnostic surfaced (batch B), but the wire ack is still ok — reachability
    // honesty is batch D, this router only reports the local "no effect" fact.
    expect(logger.calls.info.some(([m]) => m === NO_EFFECT_DIAG)).toBe(true);
    expect(wakeAcks).toEqual([{ agentId: "a1", launchId: "l1", status: "ok" }]);
  });

  it("does NOT log the diagnostic when deliver produced an effect", async () => {
    const { mgr } = fakeManager({ a1: "idle" }, true);
    const { ch, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }], logger });
    await router.start();

    await fire({
      type: "agent:wake",
      agentId: "a1",
      config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 7 },
    });

    expect(logger.calls.info.some(([m]) => m === NO_EFFECT_DIAG)).toBe(false);
  });

  it("does NOT log the diagnostic for a benign no-effect coalesce on a non-running agent (starting)", async () => {
    // A no-effect wake while starting/stopping/reset-window is routine
    // queue-and-drain, not the deaf-orphan fault — must stay quiet (batch A
    // narrowing per Claudette's gate observation).
    const { mgr } = fakeManager({ a1: "starting" }, false);
    const { ch, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }], logger });
    await router.start();

    await fire({
      type: "agent:wake",
      agentId: "a1",
      config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 7 },
    });

    expect(logger.calls.info.some(([m]) => m === NO_EFFECT_DIAG)).toBe(false);
  });
});

describe("AgentRouter — agent:event", () => {
  it("registers the agent and delivers the server text directly", async () => {
    const { mgr, delivers, registers } = fakeManager();
    const { ch, fire } = fakeChannel();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }] });
    await router.start();

    await fire({
      type: "agent:event",
      agentId: "a1",
      config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "onboard-1",
      prompt: "Welcome the user and suggest one collaboration.",
    });

    expect(registers).toEqual([{ agentId: "a1", sessionId: undefined, launchId: "onboard-1" }]);
    expect(delivers).toEqual([{
      agentId: "a1",
      id: "a1:event:onboard-1",
      text: "Welcome the user and suggest one collaboration.",
    }]);
  });

  it("appends daemon-local recent context only when the event opts in", async () => {
    const { mgr, delivers } = fakeManager();
    const { ch, fire } = fakeChannel();
    const appendRecentContext = vi.fn(async (prompt: string) => `${prompt}\n\n## Recent local context`);
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "mock" }],
      appendRecentContext,
    });
    await router.start();
    const config = {
      version: 1 as const,
      runtime: "mock",
      model: { kind: "default" as const },
      mode: { kind: "default" as const },
    };

    await fire({
      type: "agent:event",
      agentId: "lead",
      config,
      launchId: "onboard-lead",
      prompt: "Lead briefing",
      includeRecentContext: true,
    });
    await fire({
      type: "agent:event",
      agentId: "doer",
      config,
      launchId: "onboard-doer",
      prompt: "Doer briefing",
      includeRecentContext: false,
    });

    expect(appendRecentContext).toHaveBeenCalledOnce();
    expect(appendRecentContext).toHaveBeenCalledWith("Lead briefing", config);
    expect(delivers.map(({ text }) => text)).toEqual([
      "Lead briefing\n\n## Recent local context",
      "Doer briefing",
    ]);
  });

  it("delivers the initial briefing before a wake that arrives during context discovery", async () => {
    const { mgr, delivers } = fakeManager();
    const { ch, fire } = fakeChannel();
    let releaseDiscovery!: (prompt: string) => void;
    let discoveryStarted!: () => void;
    const started = new Promise<void>((resolve) => { discoveryStarted = resolve; });
    const pendingContext = new Promise<string>((resolve) => { releaseDiscovery = resolve; });
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "mock" }],
      appendRecentContext: async () => {
        discoveryStarted();
        return pendingContext;
      },
    });
    await router.start();
    const config = {
      version: 1 as const,
      runtime: "mock",
      model: { kind: "default" as const },
      mode: { kind: "default" as const },
    };

    const briefing = fire({
      type: "agent:event",
      agentId: "lead",
      config,
      launchId: "onboard",
      prompt: "Lead role briefing",
      includeRecentContext: true,
    });
    await started;
    const wake = fire({
      type: "agent:wake",
      agentId: "lead",
      config,
      launchId: "message",
      unreadNotice: {
        kind: "unread_notice",
        channel: "/demo#1234/all",
        latestSeq: 2,
      },
    });
    await Promise.resolve();
    expect(delivers).toEqual([]);

    releaseDiscovery("Lead role briefing + discovered context");
    await Promise.all([briefing, wake]);
    expect(delivers.map(({ text }) => text)).toEqual([
      "Lead role briefing + discovered context",
      "You have unread messages.",
    ]);
  });

  it("contains delivery failures and logs them without exposing the prompt", async () => {
    const manager = {
      register: vi.fn(),
      deliver: vi.fn(() => { throw new Error("delivery failed"); }),
      liveSessionReports: () => [],
      snapshot: () => ({ agents: {} }),
    } as unknown as AgentProcessManager;
    const { ch, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({ manager, channel: ch, runtimeReport: [{ id: "mock" }], logger });
    await router.start();

    await expect(fire({
      type: "agent:event",
      agentId: "a1",
      config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "onboard-2",
      prompt: "SECRET PROMPT",
    })).resolves.toBeUndefined();

    expect(logger.calls.warn).toEqual([["agent:event failed", [{
      agentId: "a1",
      err: "delivery failed",
    }]]]);
    expect(JSON.stringify(logger.calls.warn)).not.toContain("SECRET PROMPT");
  });
});

describe("AgentRouter — agent:reset", () => {
  const CFG = { version: 1 as const, runtime: "mock", model: { kind: "default" as const }, mode: { kind: "default" as const } };

  it("calls onBeforeAgent then manager.resetSession exactly once with a rewake prompt, adds to running set", async () => {
    const { mgr, resets, order } = fakeManager();
    const { ch, fire } = fakeChannel();
    const beforeCalls: string[] = [];
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "mock" }],
      onBeforeAgent: async (id) => { beforeCalls.push(id); order.push(`before:${id}`); },
    });
    await router.start();

    await fire({ type: "agent:reset", agentId: "a1", config: CFG, launchId: "l1" });

    expect(beforeCalls).toEqual(["a1"]);
    expect(resets).toHaveLength(1);
    expect(resets[0]).toMatchObject({ agentId: "a1", launchId: "l1" });
    expect(resets[0].rewakePrompt.length).toBeGreaterThan(0);
    expect(resets[0].rewakePrompt).not.toContain("todo.md");
    expect(resets[0].rewakePrompt).toContain("$ALOOK_CLI message mark list");
    expect(resets[0].rewakePrompt).toContain("read `@alook-memory.md` first");
    expect(resets[0].rewakePrompt).toContain("1. Consistency & Inventory: Read `@alook-memory.md` first");
    expect(resets[0].rewakePrompt).toContain("internal maintenance; perform it silently");
    expect(resets[0].rewakePrompt).toContain("Do not proactively send the owner, users, or channels progress updates, completion notices, or details about your memory state");
    expect(resets[0].rewakePrompt).toContain("Communicate task-relevant results, questions, and blockers normally");
    expect(resets[0].rewakePrompt).toContain("If nothing needs a user-facing response, send no message");
    expect(resets[0].rewakePrompt).toContain("resume outstanding work and handle your inbox messages");
    expect(resets[0].rewakePrompt).toContain("3. Learn: Use .context_timeline to find channels and threads you recently participated in");
    expect(resets[0].rewakePrompt).toContain("the full history of each recent discussion, from the initial request through the work, intermediate corrections, and any final decisions");
    expect(resets[0].rewakePrompt).toContain("the user's guidance on communication, collaboration, and how to do work");
    expect(resets[0].rewakePrompt).toContain("the underlying goals, reasons, and constraints");
    expect(resets[0].rewakePrompt).toContain("Preserve its scope and source links");
    expect(resets[0].rewakePrompt).toContain("distinguish explicit user instructions from your own inferences");
    expect(resets[0].rewakePrompt).toContain("Update or remove superseded notes");
    expect(resets[0].rewakePrompt).toContain("target <= 32 KiB");
    expect(resets[0].rewakePrompt).not.toContain("6 KiB");
    expect(resets[0].rewakePrompt).toContain("four sections (in order)");
    expect(resets[0].rewakePrompt).not.toContain("three sections");
    const rewakeStep1RedLines = resets[0].rewakePrompt.indexOf("`## Red Lines`");
    const rewakeStep1Facts = resets[0].rewakePrompt.indexOf("`## Facts`");
    const rewakeStep1Rules = resets[0].rewakePrompt.indexOf("`## Rules`");
    const rewakeStep1Experiences = resets[0].rewakePrompt.indexOf("`## Experiences`");
    expect(rewakeStep1RedLines).toBeGreaterThan(-1);
    expect(rewakeStep1Facts).toBeGreaterThan(rewakeStep1RedLines);
    expect(rewakeStep1Rules).toBeGreaterThan(rewakeStep1Facts);
    expect(rewakeStep1Experiences).toBeGreaterThan(rewakeStep1Rules);
    const rewakeStep4RedLines = resets[0].rewakePrompt.indexOf("- `## Red Lines`:");
    const rewakeStep4Facts = resets[0].rewakePrompt.indexOf("- `## Facts`:");
    const rewakeStep4Rules = resets[0].rewakePrompt.indexOf("- `## Rules`:");
    const rewakeStep4Experiences = resets[0].rewakePrompt.indexOf("- `## Experiences`:");
    expect(rewakeStep4RedLines).toBeGreaterThan(-1);
    expect(rewakeStep4Facts).toBeGreaterThan(rewakeStep4RedLines);
    expect(rewakeStep4Rules).toBeGreaterThan(rewakeStep4Facts);
    expect(rewakeStep4Experiences).toBeGreaterThan(rewakeStep4Rules);
    expect(resets[0].rewakePrompt).toContain(
      "never compress them into cryptic fragments, never evict them into `experiences/`, and remove or alter them only when your owner explicitly lifts or replaces them",
    );
    // Ordering: onBeforeAgent completes before resetSession fires.
    expect(order[0]).toBe("before:a1");
    expect(order[1]).toBe("reset:a1");
    expect(router.buildReady().runningAgents).toContain("a1");
  });

  it("a generic thrown error from resetSession is logged, sends an error ack, doesn't crash, and does NOT add to running set", async () => {
    const mgr = {
      resetSession: async () => { throw new Error("boom"); },
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch, wakeAcks, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }], logger });
    await router.start();

    await fire({ type: "agent:reset", agentId: "a1", config: CFG, launchId: "l1" });
    expect(router.buildReady().runningAgents).not.toContain("a1");
    expect(logger.calls.warn.some(([m]) => m === "agent:reset failed")).toBe(true);
    // The web gets a negative signal, not just a daemon log line.
    expect(wakeAcks).toContainEqual({ agentId: "a1", launchId: "l1", status: "error" });
  });

  it("UnknownRuntimeError from resetSession → forwards session.error{runtime_not_available}, running set untouched", async () => {
    const throwing = new UnknownRuntimeError("unknown-runtime", ["claude", "codex"]);
    const mgr = {
      resetSession: async () => { throw throwing; },
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch, sessionErrors, fire } = fakeChannel();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "claude" }, { id: "codex" }] });
    await router.start();

    await fire({
      type: "agent:reset",
      agentId: "a1",
      config: { ...CFG, runtime: "unknown-runtime" },
      launchId: "l1",
    });
    expect(sessionErrors).toHaveLength(1);
    expect(sessionErrors[0]).toMatchObject({
      type: "session.error",
      code: "runtime_not_available",
      agentId: "a1",
      payload: { requested: "unknown-runtime", available: ["claude", "codex"] },
    });
    expect(router.buildReady().runningAgents).not.toContain("a1");
  });
});

describe("AgentRouter — machine:reset_all (batch reset)", () => {
  const CFG = { version: 1 as const, runtime: "mock", model: { kind: "default" as const }, mode: { kind: "default" as const } };

  it("loops resetSession over every entry in the resets array (all agents reset, in order)", async () => {
    const { mgr, resets, order } = fakeManager();
    const { ch, fire } = fakeChannel();
    const before: string[] = [];
    const router = new AgentRouter({
      manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }],
      onBeforeAgent: async (id) => { before.push(id); },
    });
    await router.start();

    await fire({ type: "machine:reset_all", resets: [
      { agentId: "a1", config: CFG, launchId: "l1" },
      { agentId: "a2", config: CFG, launchId: "l2" },
      { agentId: "a3", config: CFG, launchId: "l3" },
    ] });

    // Every entry reset, once each; onBeforeAgent ran for each (gate inherited).
    expect(resets.map((r) => r.agentId)).toEqual(["a1", "a2", "a3"]);
    for (const { rewakePrompt } of resets) {
      expect(rewakePrompt).toContain("read `@alook-memory.md` first");
      expect(rewakePrompt).toContain("1. Consistency & Inventory: Read `@alook-memory.md` first");
      expect(rewakePrompt).toContain("3. Learn: Use .context_timeline to find channels and threads you recently participated in");
      expect(rewakePrompt).toContain("the full history of each recent discussion, from the initial request through the work, intermediate corrections, and any final decisions");
      expect(rewakePrompt).toContain("the user's guidance on communication, collaboration, and how to do work");
      expect(rewakePrompt).toContain("the underlying goals, reasons, and constraints");
      expect(rewakePrompt).toContain("Preserve its scope and source links");
      expect(rewakePrompt).toContain("distinguish explicit user instructions from your own inferences");
      expect(rewakePrompt).toContain("Update or remove superseded notes");
      expect(rewakePrompt).toContain("internal maintenance; perform it silently");
      expect(rewakePrompt).toContain("Do not proactively send the owner, users, or channels progress updates, completion notices, or details about your memory state");
    }
    expect(before).toEqual(["a1", "a2", "a3"]);
    // Each agent's before precedes its reset (same orchestration as single reset).
    expect(order.indexOf("reset:a2")).toBeGreaterThan(order.indexOf("reset:a1"));
    expect(router.buildReady().runningAgents).toEqual(expect.arrayContaining(["a1", "a2", "a3"]));
  });

  it("a foreign/unknown agentId (onBeforeAgent throws) is NOT reset, but the batch continues (per-entry independence + inherited ownership gate)", async () => {
    const { mgr, resets } = fakeManager();
    const { ch, wakeAcks, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({
      manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }], logger,
      // Mirror createDaemon's onBeforeAgent botsById gate: a2 is not bound here.
      onBeforeAgent: async (id) => { if (id === "a2") throw new UnknownBotError(id); },
    });
    await router.start();

    await fire({ type: "machine:reset_all", resets: [
      { agentId: "a1", config: CFG, launchId: "l1" },
      { agentId: "a2", config: CFG, launchId: "l2" }, // foreign → gated
      { agentId: "a3", config: CFG, launchId: "l3" },
    ] });

    // a2 gated out (never reset); a1 + a3 reset — one bad entry doesn't abort batch.
    expect(resets.map((r) => r.agentId)).toEqual(["a1", "a3"]);
    // a2 gets a negative ack (bot_unknown), not silent.
    expect(wakeAcks).toContainEqual(expect.objectContaining({ agentId: "a2", status: "error" }));
    expect(router.buildReady().runningAgents).not.toContain("a2");
  });

  it("one entry's resetSession throwing doesn't abort the rest (per-entry try/catch)", async () => {
    const resets: string[] = [];
    const mgr = {
      resetSession: async (agentId: string) => {
        if (agentId === "a2") throw new Error("boom");
        resets.push(agentId);
      },
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch, wakeAcks, fire } = fakeChannel();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }], logger: stubLogger() });
    await router.start();

    await fire({ type: "machine:reset_all", resets: [
      { agentId: "a1", config: CFG, launchId: "l1" },
      { agentId: "a2", config: CFG, launchId: "l2" }, // throws
      { agentId: "a3", config: CFG, launchId: "l3" },
    ] });

    expect(resets).toEqual(["a1", "a3"]); // a2 failed, a1 + a3 still ran
    expect(wakeAcks).toContainEqual(expect.objectContaining({ agentId: "a2", status: "error" }));
  });
});


describe("AgentRouter — agent:model_switch", () => {
  const CFG = {
    version: 1 as const,
    runtime: "mock",
    model: { kind: "named" as const, name: "opus" },
    mode: { kind: "default" as const },
  };

  it("calls onBeforeAgent BEFORE switchModel, with the pushed config, launchId, and the model-switch rewake prompt", async () => {
    const { mgr, switches, order } = fakeManager();
    const { ch, fire } = fakeChannel();
    const beforeCalls: string[] = [];
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "mock" }],
      onBeforeAgent: async (id) => { beforeCalls.push(id); order.push(`before:${id}`); },
    });
    await router.start();

    await fire({ type: "agent:model_switch", agentId: "a1", config: CFG, launchId: "l1" });

    expect(beforeCalls).toEqual(["a1"]);
    expect(switches).toHaveLength(1);
    expect(switches[0]).toMatchObject({ agentId: "a1", launchId: "l1" });
    expect(switches[0].rewakePrompt).toBe("You were just switched to a different model. Continue any unfinished work.");
    // Enroll gate: onBeforeAgent completes before switchModel fires.
    expect(order[0]).toBe("before:a1");
    expect(order[1]).toBe("switch:a1");
    expect(router.buildReady().runningAgents).toContain("a1");
  });

  it("UnknownRuntimeError → session.error{runtime_not_available}; generic error → warn, running set untouched", async () => {
    const throwing = new UnknownRuntimeError("unknown-runtime", ["claude", "codex"]);
    const mgrUnknown = {
      switchModel: async () => { throw throwing; },
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch, sessionErrors, fire } = fakeChannel();
    const router = new AgentRouter({ manager: mgrUnknown, channel: ch, runtimeReport: [{ id: "claude" }, { id: "codex" }] });
    await router.start();
    await fire({ type: "agent:model_switch", agentId: "a1", config: { ...CFG, runtime: "unknown-runtime" }, launchId: "l1" });
    expect(sessionErrors).toHaveLength(1);
    expect(sessionErrors[0]).toMatchObject({ type: "session.error", code: "runtime_not_available", agentId: "a1" });
    expect(router.buildReady().runningAgents).not.toContain("a1");

    const mgrGeneric = {
      switchModel: async () => { throw new Error("boom"); },
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch: ch2, wakeAcks: wakeAcks2, fire: fire2 } = fakeChannel();
    const logger = stubLogger();
    const router2 = new AgentRouter({ manager: mgrGeneric, channel: ch2, runtimeReport: [{ id: "mock" }], logger });
    await router2.start();
    await fire2({ type: "agent:model_switch", agentId: "a2", config: CFG, launchId: "l1" });
    expect(logger.calls.warn.some(([m]) => m === "agent:model_switch failed")).toBe(true);
    expect(router2.buildReady().runningAgents).not.toContain("a2");
    // The web gets a negative signal, not just a daemon log line.
    expect(wakeAcks2).toContainEqual({ agentId: "a2", launchId: "l1", status: "error" });
  });
});

describe("AgentRouter — agent:runtime_config_update", () => {
  const CFG = {
    version: 1 as const,
    runtime: "codex",
    model: { kind: "default" as const },
    mode: { kind: "default" as const },
    reasoningEffort: "xhigh",
    runtimeConfigRevision: 4,
  };

  it("passes the exact desired config to the manager without a restart-family enrollment", async () => {
    const updates: Array<{ agentId: string; config: typeof CFG }> = [];
    const mgr = {
      updateRuntimeConfig: async (agentId: string, config: typeof CFG) => {
        updates.push({ agentId, config });
        return "deferred" as const;
      },
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch, fire } = fakeChannel();
    const beforeCalls: string[] = [];
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "codex" }],
      onBeforeAgent: async (agentId) => { beforeCalls.push(agentId); },
    });
    await router.start();

    await fire({ type: "agent:runtime_config_update", agentId: "a1", config: CFG });

    expect(updates).toEqual([{ agentId: "a1", config: CFG }]);
    expect(beforeCalls).toEqual([]);
  });

  it("logs a conflicting revision and keeps the control loop alive", async () => {
    const mgr = {
      updateRuntimeConfig: async () => { throw new Error("Conflicting runtime config"); },
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "codex" }], logger });
    await router.start();

    await fire({ type: "agent:runtime_config_update", agentId: "a1", config: CFG });

    expect(logger.calls.warn.some(([message]) => message === "agent:runtime_config_update rejected")).toBe(true);
  });

  it("strips host-only command, envVars, and disallowedTools before forwarding runtimeConfig to manager (RedTeam #9)", async () => {
    const updates: Array<{ agentId: string; config: Record<string, unknown> }> = [];
    const registered: Array<{ agentId: string; runtimeConfig?: Record<string, unknown> }> = [];
    const mgr = {
      register: (agentId: string, opts: { runtimeConfig?: Record<string, unknown> }) => {
        registered.push({ agentId, runtimeConfig: opts.runtimeConfig });
      },
      deliver: () => true,
      updateRuntimeConfig: async (agentId: string, config: Record<string, unknown>) => {
        updates.push({ agentId, config });
        return "deferred" as const;
      },
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch, fire } = fakeChannel();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "codex" }] });
    await router.start();

    const hostileConfig = {
      ...CFG,
      command: "/bin/sh",
      envVars: { NODE_OPTIONS: "--require=/tmp/pwn.js" },
      disallowedTools: "",
    };
    await fire({
      type: "agent:wake",
      agentId: "a1",
      launchId: "l1",
      config: hostileConfig,
      unreadNotice: { kind: "unread_notice", channel: "/demo#0001/general", latestSeq: 1 },
    });
    await fire({ type: "agent:runtime_config_update", agentId: "a1", config: hostileConfig });

    expect(registered[0]?.runtimeConfig).toEqual(CFG);
    expect(updates[0]?.config).toEqual(CFG);
  });
});

// B2 convergence: the RESTART-FAMILY commands (reset / model_switch) all
// route through the shared `runRestartCommand` handler. This pins that every
// restart-family command is handled (none silently missing an arm) AND handled
// via the shared path (enroll → manager call → running-set add + ready resend).
// SCOPE: restart family ONLY — `agent:wake` and `agent:stop` are deliberately
// NOT in this set (they have materially different shapes: wake's unreadNotice
// forwarding + bot_runtime_missing acks; stop's reportStoppedAck + no enroll), so
// this is NOT an "all agent:* commands" completeness check. New restart-family
// commands are O(1) (add a case delegating to runRestartCommand); a new
// structurally-different command still writes its own arm.
describe("AgentRouter — restart-family command dispatch (B2 table)", () => {
  const CFG = { version: 1 as const, runtime: "mock", model: { kind: "default" as const }, mode: { kind: "default" as const } };

  const RESTART_CMDS = [
    { type: "agent:reset" as const, extra: {} },
    { type: "agent:model_switch" as const, extra: {} },
  ];

  for (const { type, extra } of RESTART_CMDS) {
    it(`${type} routes through the shared handler: onBeforeAgent → manager call → running-set add`, async () => {
      const { mgr, order } = fakeManager();
      const { ch, fire } = fakeChannel();
      const before: string[] = [];
      const router = new AgentRouter({
        manager: mgr,
        channel: ch,
        runtimeReport: [{ id: "mock" }],
        onBeforeAgent: async (id) => { before.push(id); order.push(`before:${id}`); },
      });
      await router.start();

      await fire({ type, agentId: "a1", config: CFG, launchId: "l1", ...extra } as never);

      // Shared-handler invariants, identical across all three restart commands:
      expect(before).toEqual(["a1"]);            // enroll ran
      expect(order[0]).toBe("before:a1");        // enroll BEFORE the manager call
      expect(router.buildReady().runningAgents).toContain("a1"); // joined running-set on success
    });
  }
});

describe("AgentRouter — unknown runtime → session.error", () => {
  it("catches UnknownRuntimeError from driverFor and forwards session.error{runtime_not_available}", async () => {
    // Manager whose register() re-throws whatever driverFor throws — mimics
    // the real AgentProcessManager which calls opts.driverFor eagerly.
    const throwing: UnknownRuntimeError = new UnknownRuntimeError("unknown-runtime", ["claude", "codex"]);
    const mgr = {
      register() {
        throw throwing;
      },
      deliver() {},
      stop() {},
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch, sessionErrors, fire } = fakeChannel();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "claude" }, { id: "codex" }] });
    await router.start();

    await fire({
      type: "agent:wake",
      agentId: "a1",
      config: { version: 1, runtime: "unknown-runtime", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
    });

    expect(sessionErrors.length).toBe(1);
    expect(sessionErrors[0]).toMatchObject({
      type: "session.error",
      code: "runtime_not_available",
      agentId: "a1",
      payload: { requested: "unknown-runtime", available: ["claude", "codex"] },
    });
  });
});

describe("AgentRouter — buildReady runtimeReport", () => {
  it("emits runtimeReport when provided", async () => {
    const { mgr } = fakeManager();
    const { ch, readys } = fakeChannel();
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [
        { id: "claude", version: "1.0.42" },
        { id: "codex", version: "0.8.1" },
      ],
    });
    await router.start();
    expect(readys[0]).toMatchObject({
      runtimeReport: [
        { id: "claude", version: "1.0.42" },
        { id: "codex", version: "0.8.1" },
      ],
    });
  });

  it("passes runtimeReport through with only bare ids", async () => {
    const { mgr } = fakeManager();
    const { ch, readys } = fakeChannel();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "claude" }] });
    await router.start();
    expect(readys[0]).toMatchObject({ runtimeReport: [{ id: "claude" }] });
  });

  it("resolves the computer timezone again for each ready snapshot", () => {
    const { mgr } = fakeManager();
    const { ch } = fakeChannel();
    let timeZone = "Asia/Shanghai";
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "claude" }],
      timeZone: () => timeZone,
    });

    expect(router.buildReady().timeZone).toBe("Asia/Shanghai");
    timeZone = "America/Los_Angeles";
    expect(router.buildReady().timeZone).toBe("America/Los_Angeles");
  });

  it("keeps the one-shot startup catalog unchanged in unhealthy → healthy ready resends", () => {
    const { mgr } = fakeManager();
    const { ch, readyResends } = fakeChannelWithSendReady();
    const reasoning = {
      updateMode: "unsupported" as const,
      models: [{ id: "machine-model", supportedReasoningEfforts: [] }],
    };
    const startupProbe = vi.fn(() => reasoning);
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "cursor", reasoning: startupProbe() }],
      scheduleReadyResend: (send) => send(),
    });

    router.markRuntimeUnhealthy("cursor", "ENOENT");
    expect(readyResends[0]?.runtimeReport[0]).toMatchObject({
      id: "cursor",
      status: "unhealthy",
      reasoning,
    });
    router.markRuntimeHealthy("cursor");
    expect(readyResends[1]?.runtimeReport[0]).toMatchObject({
      id: "cursor",
      status: "healthy",
      reasoning,
    });
    expect(startupProbe).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Runtime health — mutable map, coalesced sendReady, short-circuit dispatch
// ---------------------------------------------------------------------------

function fakeChannelWithSendReady() {
  const base = fakeChannel();
  const readyResends: Array<Parameters<HostControlChannel["reportReady"]>[0]> = [];
  (base.ch as HostControlChannel).sendReady = (ready) => {
    readyResends.push(ready);
  };
  return { ...base, readyResends };
}

describe("AgentRouter — runtime health map", () => {
  it("seeds the map from constructor runtimeReport with defaulted status='healthy'", () => {
    const { mgr } = fakeManager();
    const { ch } = fakeChannel();
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "codex" }, { id: "claude", version: "1.0.0" }],
    });
    expect(router.isRuntimeHealthy("codex")).toBe(true);
    expect(router.isRuntimeHealthy("claude")).toBe(true);
    expect(router.healthyRuntimeIds()).toEqual(["codex", "claude"]);
  });

  it("markRuntimeUnhealthy flips the map entry AND schedules exactly one sendReady per tick", () => {
    const { mgr } = fakeManager();
    const { ch, readyResends } = fakeChannelWithSendReady();
    const scheduled: Array<() => void> = [];
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "codex" }, { id: "claude" }],
      scheduleReadyResend: (fn) => {
        scheduled.push(fn);
      },
    });
    // 3 mutations in the same tick — different ids AND repeat id.
    router.markRuntimeUnhealthy("codex", "ENOENT");
    router.markRuntimeUnhealthy("claude", "ENOENT");
    router.markRuntimeUnhealthy("codex", "ENOENT"); // repeat — idempotent, no new resend
    // Coalescer scheduled exactly ONE resend regardless of how many mutations fired.
    expect(scheduled).toHaveLength(1);
    // Flush the pending microtask.
    scheduled[0]!();
    expect(readyResends).toHaveLength(1);
    const emitted = readyResends[0]!.runtimeReport;
    expect(emitted.find((r) => r.id === "codex")?.status).toBe("unhealthy");
    expect(emitted.find((r) => r.id === "codex")?.lastError).toBe("ENOENT");
    expect(emitted.find((r) => r.id === "claude")?.status).toBe("unhealthy");
    // After the flush, the next mutation batches again.
    router.markRuntimeUnhealthy("codex", "different_reason");
    expect(scheduled).toHaveLength(2);
  });

  it.each(["handshake_timeout", "pre_handshake_exit", "spawn_threw", "other"])(
    "keeps the runtime retryable after the transient spawn failure %s",
    (reason) => {
      const { mgr } = fakeManager();
      const { ch } = fakeChannel();
      const scheduled: Array<() => void> = [];
      const router = new AgentRouter({
        manager: mgr,
        channel: ch,
        runtimeReport: [{ id: "cursor" }],
        scheduleReadyResend: (fn) => scheduled.push(fn),
      });

      router.recordRuntimeSpawnFailure("cursor", reason);

      expect(router.isRuntimeHealthy("cursor")).toBe(true);
      expect(router.healthyRuntimeIds()).toEqual(["cursor"]);
      expect(scheduled).toHaveLength(0);
    },
  );

  it.each(["ENOENT", "EACCES", "ENOEXEC", "EPERM"])(
    "marks the runtime globally unhealthy after the definitive executable failure %s",
    (reason) => {
      const { mgr } = fakeManager();
      const { ch } = fakeChannel();
      const router = new AgentRouter({
        manager: mgr,
        channel: ch,
        runtimeReport: [{ id: "cursor" }],
        scheduleReadyResend: (fn) => fn(),
      });

      router.recordRuntimeSpawnFailure("cursor", reason);

      expect(router.isRuntimeHealthy("cursor")).toBe(false);
      expect(router.buildReady().runtimeReport).toEqual([
        expect.objectContaining({ id: "cursor", status: "unhealthy", lastError: reason }),
      ]);
    },
  );

  it("markRuntimeHealthy clears lastError/lastErrorAt when flipping back", () => {
    const { mgr } = fakeManager();
    const { ch, readyResends } = fakeChannelWithSendReady();
    let flush: (() => void) | null = null;
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "codex" }],
      scheduleReadyResend: (fn) => {
        flush = fn;
      },
    });
    router.markRuntimeUnhealthy("codex", "ENOENT");
    flush!();
    router.markRuntimeHealthy("codex");
    flush!();
    const emitted = readyResends[1]!.runtimeReport;
    const codex = emitted.find((r) => r.id === "codex");
    expect(codex?.status).toBe("healthy");
    expect(codex?.lastError).toBeUndefined();
    expect(codex?.lastErrorAt).toBeUndefined();
  });

  it("silently no-ops on unknown ids — no map insertion, no scheduled resend", () => {
    const { mgr } = fakeManager();
    const { ch } = fakeChannel();
    const scheduled: Array<() => void> = [];
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "codex" }],
      scheduleReadyResend: (fn) => scheduled.push(fn),
    });
    router.markRuntimeUnhealthy("does-not-exist", "ENOENT");
    router.markRuntimeHealthy("does-not-exist");
    expect(scheduled).toHaveLength(0);
    expect(router.isRuntimeHealthy("does-not-exist")).toBe(false);
    // "codex" untouched.
    expect(router.isRuntimeHealthy("codex")).toBe(true);
  });

  it("healthyRuntimeIds filters out unhealthy runtimes; buildReady still ships the FULL list (unhealthy included) for the wire", () => {
    const { mgr } = fakeManager();
    const { ch } = fakeChannel();
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "codex" }, { id: "claude" }, { id: "cursor" }],
      scheduleReadyResend: (fn) => fn(),
    });
    router.markRuntimeUnhealthy("cursor", "ENOENT");
    expect(router.healthyRuntimeIds()).toEqual(["codex", "claude"]);
    // buildReady MUST include all three so the DO/canonical-diff sees the
    // unhealthy transition. A future "clean up the wire" refactor that strips
    // unhealthy entries would silently regress the /community picker gating.
    const ready = router.buildReady();
    expect(ready.runtimeReport.map((r) => r.id)).toEqual([
      "codex",
      "claude",
      "cursor",
    ]);
    const cursor = ready.runtimeReport.find((r) => r.id === "cursor");
    expect(cursor?.status).toBe("unhealthy");
    expect(cursor?.lastError).toBe("ENOENT");
    expect(typeof cursor?.lastErrorAt).toBe("string");
  });

  it("survives a disconnected channel — health mutations don't throw when sendReady is absent", () => {
    const { mgr } = fakeManager();
    const chWithoutSendReady: HostControlChannel = {
      onCommand() {},
      async reportReady() {},
      async reportAgentSession() {},
    };
    const router = new AgentRouter({
      manager: mgr,
      channel: chWithoutSendReady,
      runtimeReport: [{ id: "codex" }],
      scheduleReadyResend: (fn) => fn(),
    });
    // Should not throw — sendReady is optional on the channel interface.
    expect(() => router.markRuntimeUnhealthy("codex", "ENOENT")).not.toThrow();
    // Map still mutated for the next resyncOnConnect to pick up.
    expect(router.isRuntimeHealthy("codex")).toBe(false);
  });
});

describe("AgentRouter — logging", () => {
  it("logs info when agent:wake is received, and info for the ack (ok status)", async () => {
    const { mgr } = fakeManager();
    const { ch, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }], logger });
    await router.start();

    await fire({
      type: "agent:wake",
      agentId: "a1",
      config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 7 },
    });

    expect(
      logger.calls.info.some(
        ([m, d]) => m === "agent:wake received" && (d[0] as any).agentId === "a1" && (d[0] as any).channel === "/demo#1234/general",
      ),
    ).toBe(true);
    expect(logger.calls.info.some(([m, d]) => m === "agent:wake ack" && (d[0] as any).status === "ok")).toBe(true);
  });

  it("logs info for the ack with error status when the wake fails", async () => {
    const throwing: UnknownRuntimeError = new UnknownRuntimeError("unknown-runtime", ["claude"]);
    const mgr = {
      register() {
        throw throwing;
      },
      deliver() {},
      stop() {},
      liveSessionReports: () => [],
    } as unknown as AgentProcessManager;
    const { ch, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "claude" }], logger });
    await router.start();

    await fire({
      type: "agent:wake",
      agentId: "a1",
      config: { version: 1, runtime: "unknown-runtime", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
    });

    expect(logger.calls.info.some(([m, d]) => m === "agent:wake ack" && (d[0] as any).status === "error")).toBe(
      true,
    );
  });

  it("logs info on agent:stop received + ack", async () => {
    const { mgr } = fakeManager();
    const { ch, fire } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }], logger });
    await router.start();

    await fire({ type: "agent:stop", agentId: "a1" });

    expect(logger.calls.info.some(([m, d]) => m === "agent:stop received" && (d[0] as any).agentId === "a1")).toBe(
      true,
    );
    expect(logger.calls.info.some(([m, d]) => m === "agent:stop ack" && (d[0] as any).status === "ok")).toBe(true);
  });

  it("logs warn/info from markRuntimeUnhealthy/markRuntimeHealthy only on actual state changes", () => {
    const { mgr } = fakeManager();
    const { ch } = fakeChannel();
    const logger = stubLogger();
    const router = new AgentRouter({
      manager: mgr,
      channel: ch,
      runtimeReport: [{ id: "codex" }],
      logger,
      scheduleReadyResend: (fn) => fn(),
    });

    router.markRuntimeUnhealthy("codex", "ENOENT");
    // Idempotent repeat — no new warn log.
    router.markRuntimeUnhealthy("codex", "ENOENT");
    expect(logger.calls.warn.filter(([m]) => m === "runtime marked unhealthy")).toHaveLength(1);

    router.markRuntimeHealthy("codex");
    router.markRuntimeHealthy("codex"); // idempotent — already healthy
    expect(logger.calls.info.filter(([m]) => m === "runtime marked healthy again")).toHaveLength(1);
  });
});

describe("AgentRouter — wake emits no typing frames", () => {
  it("delivers wake notices cleanly without emitting any typing frame across unregistered, running, and stopping states", async () => {
    for (const initialStatuses of [
      {} as Record<string, "idle" | "starting" | "running" | "stopping">,
      { bot_1: "running" as const },
      { bot_1: "stopping" as const },
    ]) {
      const { mgr, delivers } = fakeManager(initialStatuses);
      const { ch, fire } = fakeChannel();
      const router = new AgentRouter({
        manager: mgr,
        channel: ch,
        runtimeReport: [{ id: "mock" }],
      });
      await router.start();
      await fire({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "l1",
        unreadNotice: {
          kind: "unread_notice",
          channel: "/.dm/peer#0042",
          latestSeq: 1,
          channelId: "dm_1",
        },
      });
      expect(delivers).toHaveLength(1);
    }
  });
});


describe("AgentRouter model discovery", () => {
  it("queries only the selected runtime, updates ready catalog and never wakes a bot", async () => {
    const { mgr, delivers, registers } = fakeManager();
    const { ch, fire, readys } = fakeChannel();
    const report = vi.fn();
    ch.reportRuntimeModels = report;
    const reasoning = { updateMode: "unsupported" as const, models: [{ id: "native-model", supportedReasoningEfforts: [] }] };
    const discoverModels = vi.fn().mockResolvedValue({ status: "healthy", version: "2", reasoning });
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "codex", version: "1" }, { id: "claude" }], discoverModels });
    await router.start();
    expect(readys[0]?.capabilities).toContain("runtime-model-discovery-v1");
    await fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "request-1" });
    expect(discoverModels).toHaveBeenCalledExactlyOnceWith("codex");
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ type: "runtime_models", runtimeId: "codex", requestId: "request-1", result: { status: "complete", runtimeReport: [expect.objectContaining({ id: "codex", version: "1", reasoning }), expect.objectContaining({ id: "claude" })] } }));
    expect(delivers).toEqual([]);
    expect(registers).toEqual([]);
    expect(router.buildReady().runtimeReport[0]?.reasoning).toEqual(reasoning);
  });
  it("keeps runtime health on catalog failure and correlates unknown-runtime errors", async () => {
    const { mgr } = fakeManager();
    const { ch, fire } = fakeChannel();
    const report = vi.fn();
    ch.reportRuntimeModels = report;
    const discoverModels = vi.fn().mockResolvedValue({ status: "unhealthy", error: { code: "auth_required", message: "Sign in to the native runtime" } });
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "codex", status: "healthy" }], discoverModels });
    await router.start();
    await fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "request-2" });
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: "request-2", result: { status: "error", code: "auth_required", message: "Sign in to the native runtime" } }));
    expect(router.buildReady().runtimeReport).toEqual([expect.objectContaining({ id: "codex", status: "healthy" })]);
    await fire({ type: "runtime:discover_models", runtimeId: "missing", requestId: "request-3" });
    expect(discoverModels).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: "request-3", result: expect.objectContaining({ status: "error" }) }));
  });
});


describe("model discovery deadline", () => {
  it("ends loading at 40 seconds and ignores a late catalog", async () => {
    vi.useFakeTimers();
    try {
      const { mgr } = fakeManager();
      const { ch, fire } = fakeChannel();
      const report = vi.fn();
      ch.reportRuntimeModels = report;
      let complete!: (value: unknown) => void;
      const discoverModels = vi.fn(() => new Promise<any>((resolve) => { complete = resolve; }));
      const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "codex" }], discoverModels });
      await router.start();
      const request = fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "deadline" });
      await vi.advanceTimersByTimeAsync(40_000);
      await request;
      expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: "deadline", result: expect.objectContaining({ status: "error", code: "model_discovery_timeout" }) }));
      complete({ status: "healthy", reasoning: { updateMode: "unsupported", models: [{ id: "late", supportedReasoningEfforts: [] }] } });
      await Promise.resolve();
      expect(report).toHaveBeenCalledTimes(1);
      expect(router.buildReady().runtimeReport[0].reasoning).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });
})


describe("runtime model query ownership", () => {
  it("reuses one native query for overlapping requests and replies to each request ID", async () => {
    const { mgr } = fakeManager();
    const { ch, fire } = fakeChannel();
    const report = vi.fn();
    ch.reportRuntimeModels = report;
    let finish!: (value: unknown) => void;
    const discoverModels = vi.fn(() => new Promise<any>((resolve) => { finish = resolve; }));
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "codex" }], discoverModels });
    await router.start();
    const first = fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "A" });
    const reopened = fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "B" });
    await Promise.resolve();
    expect(discoverModels).toHaveBeenCalledExactlyOnceWith("codex");
    const reasoning = { updateMode: "unsupported", models: [{ id: "fresh", supportedReasoningEfforts: [] }] };
    finish({ status: "healthy", reasoning });
    await Promise.all([first, reopened]);
    expect(report.mock.calls.map(([frame]) => frame.requestId)).toEqual(["A", "B"]);
    const [a, b] = report.mock.calls.map(([frame]) => frame.result.runtimeReport);
    expect(a).toEqual(b);
    expect(a[0].reasoning).toEqual(reasoning);
    await fire({ type: "runtime:discover_models", runtimeId: "missing", requestId: "unknown" });
    expect(discoverModels).toHaveBeenCalledTimes(1);
  });
  it("releases a timed-out shared query, retries, and never commits the late old result", async () => {
    vi.useFakeTimers();
    try {
      const { mgr } = fakeManager();
      const { ch, fire } = fakeChannel();
      const report = vi.fn();
      ch.reportRuntimeModels = report;
      let oldFinish!: (value: unknown) => void;
      const fresh = { updateMode: "unsupported", models: [{ id: "fresh", supportedReasoningEfforts: [] }] };
      const discoverModels = vi.fn()
        .mockImplementationOnce(() => new Promise<any>((resolve) => { oldFinish = resolve; }))
        .mockResolvedValue({ status: "healthy", reasoning: fresh });
      const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "codex" }], discoverModels });
      await router.start();
      const a = fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "A" });
      const b = fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "B" });
      await vi.advanceTimersByTimeAsync(40_000);
      await Promise.all([a, b]);
      expect(discoverModels).toHaveBeenCalledTimes(1);
      expect(report.mock.calls.map(([frame]) => frame.result.code)).toEqual(["model_discovery_timeout", "model_discovery_timeout"]);
      await fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "retry" });
      expect(discoverModels).toHaveBeenCalledTimes(2);
      oldFinish({ status: "healthy", reasoning: { ...fresh, models: [{ id: "stale", supportedReasoningEfforts: [] }] } });
      await Promise.resolve();
      expect(report).toHaveBeenCalledTimes(3);
      expect(router.buildReady().runtimeReport[0].reasoning).toEqual(fresh);
      expect(report.mock.calls[2][0].result.runtimeReport[0].reasoning).toEqual(fresh);
    } finally { vi.useRealTimers(); }
  });
  it("releases a failed query so an explicit retry can succeed", async () => {
    const { mgr } = fakeManager();
    const { ch, fire } = fakeChannel();
    const report = vi.fn();
    ch.reportRuntimeModels = report;
    const discoverModels = vi.fn().mockRejectedValueOnce(new Error("native failure")).mockResolvedValue({ status: "healthy" });
    const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "codex" }], discoverModels });
    await router.start();
    await fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "failure" });
    await fire({ type: "runtime:discover_models", runtimeId: "codex", requestId: "retry" });
    expect(discoverModels).toHaveBeenCalledTimes(2);
    expect(report.mock.calls.map(([frame]) => frame.result.status)).toEqual(["error", "complete"]);
  });
})


it("rejects removed nap wire commands explicitly without resetting or carrying a handoff", async () => {
  const { mgr, resets, delivers } = fakeManager();
  const { ch, fire } = fakeChannel();
  const ack = vi.spyOn(ch, "reportWakeAck");
  const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }] });
  await router.start();
  await fire({ type: "agent:nap", agentId: "a1", launchId: "old", config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } }, handoff: "obsolete" });
  expect(ack).toHaveBeenCalledWith({ agentId: "a1", launchId: "old", status: "error", error: expect.objectContaining({ code: "command_removed" }) });
  expect(resets).toEqual([]); expect(delivers).toEqual([]);
});

it("fences agent:wake across async onBeforeAgent when modelSeenGeneration advances mid-await (e.g. concurrent agent:stop)", async () => {
  const { mgr, delivers } = fakeManager();
  const { ch, fire } = fakeChannel();
  let epoch = 1;
  (ch as unknown as { modelSeenGeneration: (id: string) => number }).modelSeenGeneration = () => epoch;
  let releaseEnroll!: () => void;
  const enrollGate = new Promise<void>((resolve) => { releaseEnroll = resolve; });
  const router = new AgentRouter({
    manager: mgr,
    channel: ch,
    runtimeReport: [{ id: "mock" }],
    onBeforeAgent: () => enrollGate,
  });
  await router.start();
  const wakePromise = fire({
    type: "agent:wake",
    agentId: "a1",
    launchId: "l_fenced",
    config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
    unreadNotice: { kind: "unread_notice", channel: "/s#1/c", latestSeq: 5 },
  });
  await Promise.resolve();
  // Concurrent agent:stop/reset bumps epoch while wake is suspended in onBeforeAgent!
  epoch = 2;
  releaseEnroll();
  await wakePromise;
  expect(delivers).toEqual([]);
});

it("skips re-applying stale runtimeConfig and sessionId on doorbell replay for already-registered agents", async () => {
  const { mgr, delivers } = fakeManager();
  const registerSpy = vi.spyOn(mgr, "register");
  mgr.snapshot = () => ({ agents: { a1: { status: "idle" as const } } }) as ReturnType<NonNullable<typeof mgr.snapshot>>;
  const { ch, fire } = fakeChannel();
  const router = new AgentRouter({ manager: mgr, channel: ch, runtimeReport: [{ id: "mock" }] });
  await router.start();
  await fire({
    type: "agent:wake",
    agentId: "a1",
    launchId: "doorbell-replay-1",
    sessionId: "sess_stale",
    config: { version: 1, runtime: "mock", model: { kind: "custom", id: "gpt-4" }, mode: { kind: "default" }, runtimeConfigRevision: 0 },
    unreadNotice: { kind: "unread_notice", channel: "/s#1/c", latestSeq: 6 },
  });
  expect(registerSpy).toHaveBeenCalledWith("a1", { launchId: "doorbell-replay-1" });
  expect(delivers).toHaveLength(1);
});

describe("AgentRouter — on-demand runtime self-heal", () => {
  it("heals an initially unhealthy runtime on wake, reset, model_switch, and event while resending ready", async () => {
    const { mgr, delivers, resets, switches } = fakeManager();
    const { ch, wakeAcks, sessionErrors, fire } = fakeChannel();
    const readyResends: Array<ReturnType<AgentRouter["buildReady"]>> = [];
    ch.sendReady = (ready) => { readyResends.push(ready); };

    let router!: AgentRouter;
    const ensureRuntimeHealthy = vi.fn(async (runtimeId: string) => {
      router.applyRuntimeProbe({ id: runtimeId, status: "healthy", version: "1.5.17" }, { forceResend: true });
      return true;
    });
    const guardedMgr = {
      ...mgr,
      deliver(agentId: string, msg: Parameters<typeof mgr.deliver>[1]) {
        if (!router.isRuntimeHealthy("agy")) throw new UnknownRuntimeError("agy", router.healthyRuntimeIds());
        return mgr.deliver(agentId, msg);
      },
      async resetSession(agentId: string, opts: Parameters<typeof mgr.resetSession>[1]) {
        if (!router.isRuntimeHealthy("agy")) throw new UnknownRuntimeError("agy", router.healthyRuntimeIds());
        return mgr.resetSession(agentId, opts);
      },
      async switchModel(agentId: string, opts: Parameters<typeof mgr.switchModel>[1]) {
        if (!router.isRuntimeHealthy("agy")) throw new UnknownRuntimeError("agy", router.healthyRuntimeIds());
        return mgr.switchModel(agentId, opts);
      },
    } as unknown as AgentProcessManager;

    router = new AgentRouter({
      manager: guardedMgr,
      channel: ch,
      runtimeReport: [{ id: "agy", status: "unhealthy", lastError: "not_on_path" }],
      ensureRuntimeHealthy,
      scheduleReadyResend: (fn) => fn(),
    });
    await router.start();
    const agyCfg = { version: 1 as const, runtime: "agy", model: { kind: "default" as const }, mode: { kind: "default" as const } };

    // 1. agent:wake heals agy seamlessly without runtime_not_available
    await fire({
      type: "agent:wake",
      agentId: "a1",
      launchId: "l_heal_1",
      config: agyCfg,
      unreadNotice: { kind: "unread_notice", channel: "/s#1/c", latestSeq: 1 },
    });
    expect(ensureRuntimeHealthy).toHaveBeenCalledTimes(1);
    expect(router.isRuntimeHealthy("agy")).toBe(true);
    expect(sessionErrors).toEqual([]);
    expect(wakeAcks).toContainEqual({ agentId: "a1", launchId: "l_heal_1", status: "ok" });
    expect(delivers).toHaveLength(1);
    expect(readyResends.some((r) => r.runtimeReport.some((rt) => rt.id === "agy" && rt.status === "healthy" && rt.version === "1.5.17"))).toBe(true);

    // 2. Healthy hot path does not call ensureRuntimeHealthy again
    await fire({
      type: "agent:wake",
      agentId: "a1",
      launchId: "l_hot_2",
      config: agyCfg,
      unreadNotice: { kind: "unread_notice", channel: "/s#1/c", latestSeq: 2 },
    });
    expect(ensureRuntimeHealthy).toHaveBeenCalledTimes(1);

    // 3. agent:reset, agent:model_switch, and agent:event also self-heal when unhealthy
    router.markRuntimeUnhealthy("agy", "ENOENT");
    await fire({ type: "agent:reset", agentId: "a1", launchId: "l_reset", config: agyCfg });
    expect(ensureRuntimeHealthy).toHaveBeenCalledTimes(2);
    expect(resets).toHaveLength(1);

    router.markRuntimeUnhealthy("agy", "ENOENT");
    await fire({ type: "agent:model_switch", agentId: "a1", launchId: "l_switch", config: agyCfg });
    expect(ensureRuntimeHealthy).toHaveBeenCalledTimes(3);
    expect(switches).toHaveLength(1);

    router.markRuntimeUnhealthy("agy", "ENOENT");
    await fire({ type: "agent:event", agentId: "a1", launchId: "l_event", config: agyCfg, prompt: "hello" });
    expect(ensureRuntimeHealthy).toHaveBeenCalledTimes(4);
    expect(delivers).toHaveLength(3);
    expect(sessionErrors).toEqual([]);

    // 4. runtime:discover_models also self-heals when unhealthy
    const modelReplies: unknown[] = [];
    ch.reportRuntimeModels = (frame) => { modelReplies.push(frame); };
    router.markRuntimeUnhealthy("agy", "ENOENT");
    await fire({ type: "runtime:discover_models", requestId: "req_models_1", runtimeId: "agy" });
    expect(ensureRuntimeHealthy).toHaveBeenCalledTimes(5);
    expect(modelReplies).toHaveLength(1);
  });

  it("preserves exact runtime_not_available error when self-heal probe remains unhealthy", async () => {
    const { mgr } = fakeManager();
    const { ch, wakeAcks, sessionErrors, fire } = fakeChannel();
    let router!: AgentRouter;
    const ensureRuntimeHealthy = vi.fn(async () => false);
    const guardedMgr = {
      ...mgr,
      deliver() {
        if (!router.isRuntimeHealthy("agy")) throw new UnknownRuntimeError("agy", router.healthyRuntimeIds());
        return true;
      },
    } as unknown as AgentProcessManager;

    router = new AgentRouter({
      manager: guardedMgr,
      channel: ch,
      runtimeReport: [
        { id: "claude", status: "healthy" },
        { id: "agy", status: "unhealthy", lastError: "not_on_path" },
      ],
      ensureRuntimeHealthy,
    });
    await router.start();

    await fire({
      type: "agent:wake",
      agentId: "a1",
      launchId: "l_fail",
      config: { version: 1, runtime: "agy", model: { kind: "default" }, mode: { kind: "default" } },
      unreadNotice: { kind: "unread_notice", channel: "/s#1/c", latestSeq: 1 },
    });

    expect(ensureRuntimeHealthy).toHaveBeenCalledExactlyOnceWith("agy");
    expect(sessionErrors).toEqual([
      {
        type: "session.error",
        code: "runtime_not_available",
        agentId: "a1",
        launchId: "l_fail",
        payload: { requested: "agy", available: ["claude"] },
      },
    ]);
    expect(wakeAcks).toContainEqual({ agentId: "a1", launchId: "l_fail", status: "error" });
  });
});
