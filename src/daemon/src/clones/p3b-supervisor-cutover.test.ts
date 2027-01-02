import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { DaemonSelfSleepScheduler } from "../daemon/daemon-self-sleep.js";
import { createDaemonTelemetry } from "../daemon/daemon-telemetry.js";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import type { DaemonAgentSession, DeliveryBatchPreparer } from "../manager/manager-trace-types.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { createSimpleCloneRuntime, FakeCloneDaemonSession } from "../test-utils/clone-test-session.js";
import { stubLogger } from "../test-utils/daemon-test-harness.js";
import { selectLocalUnreadBatch } from "./jsonl-log.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import type { LocalCloneRuntime, LocalCloneRuntimeOptions, MainAgentCloneContext } from "./runtime.js";
import { LocalClonesStore } from "./store.js";
import { cloneWorkspaceDir } from "./workspace.js";

const tmpDirs: string[] = [];
const closers: Array<() => Promise<void> | void> = [];
const mkTmp = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  tmpDirs.push(dir);
  return dir;
};
const mkRuntime = (
  prefix: string,
  overrides: Partial<LocalCloneRuntimeOptions> & { main?: Partial<MainAgentCloneContext> } = {},
) => {
  const ws = mkTmp(prefix);
  const res = createSimpleCloneRuntime(ws, overrides);
  closers.push(() => res.runtime.closeAll());
  return { rt: res.runtime, sessions: res.sessions, ws };
};
const mkManager = (
  ws: string, opts: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> = {}, autoClose = true,
) => {
  const manager = new AgentProcessManager({
    driverFor: () => ({ id: "codex-cli" }),
    baseContextFor: () => ({ agentId: "bot-1", workingDirectory: ws }),
    idleTimeoutMs: 0, idleResetTimeoutMs: 0, ...opts,
  });
  if (autoClose) closers.push(() => manager.stopAll());
  return manager;
};
const send = (rt: LocalCloneRuntime, agentId: string, handle: string, text: string) =>
  rt.sendMessage(agentId, { isMain: true }, { threadSeq: null, text: `@${handle} ${text}` });
const doneTurn = (s: FakeCloneDaemonSession, turnId: string, cmdId: string, backendSessionId: string) =>
  s.pushAgentEvent({
    type: "turn_completed", turnId, commandIds: [cmdId], result: { outcome: "success", backendSessionId },
  });

afterEach(async () => {
  let closerError: unknown;
  try {
    while (closers.length > 0) {
      try {
        await closers.pop()!();
      } catch (err) {
        closerError ??= err;
      }
    }
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
  if (closerError !== undefined) throw closerError;
});

describe("Pillar 3b unified AgentSupervisor local clone cutover", () => {
  it("preserves unread on steer command_failed, serializes busy steers, and prepares batches (P0-7a)", async () => {
    const s = new FakeCloneDaemonSession({ autoAccept: false });
    const { rt } = mkRuntime("p3b-steer", { openSession: async () => s.asDaemonSession() });
    const c = await rt.createClone("bot-1", "Steer test");
    send(rt, "bot-1", c.handle, "msg-1");
    await vi.waitFor(() => expect(s.sentInputs).toHaveLength(1));
    s.emit({ type: "session_started", sessionId: "ext-steer-1" });
    s.pushAgentEvent({ type: "turn_started", turnId: "t-1", commandIds: [s.sentInputs[0]!.id] });
    send(rt, "bot-1", c.handle, "msg-2-steer");
    send(rt, "bot-1", c.handle, "msg-3-coalesced");
    await vi.waitFor(() => expect(s.sentInputs).toHaveLength(2));
    expect(s.sentInputs[1]!.steer).toBe(true);
    s.pushAgentEvent({
      type: "command_failed", commandId: s.sentInputs[1]!.id,
      error: { category: "protocol", code: "steer_rejected", message: "busy", retryable: true },
    });
    doneTurn(s, "t-1", s.sentInputs[0]!.id, "ext-steer-1");
    await vi.waitFor(() => expect(s.sentInputs).toHaveLength(3));
    expect(s.sentInputs[2]!.text).toContain("msg-2-steer");
    expect(s.sentInputs[2]!.text).toContain("msg-3-coalesced");

    let preparer: DeliveryBatchPreparer | undefined;
    const bs = new FakeCloneDaemonSession({ midTurnDelivery: "safe_boundary_queue" });
    const { rt: rtB } = mkRuntime("p3b-batch", {
      sessionSupportsBatchPreparation: true,
      openSession: async (input) => {
        preparer = input.prepareDeliveryBatch;
        return bs.asDaemonSession();
      },
    });
    const cb = await rtB.createClone("bot-b", "Batch prep");
    send(rtB, "bot-b", cb.handle, "queued-batch-msg");
    await vi.waitFor(() => expect(bs.sentInputs).toHaveLength(1));
    const prepared = await preparer!(
      [{ id: bs.sentInputs[0]!.id, kind: "user", text: "wake" }], { delivery: "prompt" },
    );
    expect(prepared[0]!.text).toContain("queued-batch-msg");
  });

  it("propagates cleanup failure and drains mid-spawn clone openSession on stopAll (P0-5)", async () => {
    const ws = mkTmp("p3b-cleanup-ws");
    const manager = mkManager(ws, {}, false);
    const session = new FakeCloneDaemonSession({
      cleanupResult: {
        status: "failed",
        error: { category: "internal", code: "orphan_pgid", message: "child alive", retryable: false },
      },
    });
    const { rt } = mkRuntime("p3b-cleanup", {
      getSupervisor: () => manager, main: { workingDirectory: ws }, openSession: async () => session.asDaemonSession(),
    });
    const c = await rt.createClone("bot-1", "Cleanup");
    try {
      send(rt, "bot-1", c.handle, "run");
      await vi.waitFor(() => expect(session.sent).toHaveLength(1));
      await expect(manager.stopAll()).rejects.toThrow(/shutdown did not complete cleanly/i);
    } finally {
      await manager.stopAll().catch(() => {});
    }

    const mgr2 = mkManager(ws, {}, false);
    let resolveOpen: ((s: FakeCloneDaemonSession) => void) | undefined;
    let resolvedOpen = false;
    const { rt: rt2 } = mkRuntime("p3b-midspawn", {
      getSupervisor: () => mgr2, main: { workingDirectory: ws },
      openSession: () => new Promise((r) => {
        resolveOpen = (s) => {
          resolvedOpen = true;
          r(s.asDaemonSession());
        };
      }),
    });
    const createP = rt2.createClone("bot-2", "Mid-spawn").catch(() => null);
    try {
      await vi.waitFor(() => expect(resolveOpen).toBeDefined());
      const stopP = mgr2.stopAll();
      const late = new FakeCloneDaemonSession();
      resolveOpen!(late);
      await Promise.all([stopP, createP]);
      expect(late.closed).toBe(true);
    } finally {
      if (!resolvedOpen) resolveOpen?.(new FakeCloneDaemonSession());
      await mgr2.stopAll().catch(() => {});
    }
  });

  it("enforces handshakeTimeoutMs, tool-aware stall lease, single agent_turn, and stuck_turn (P0-4)", async () => {
    const spawnFailures: Array<{ runtimeId: string; reason: string }> = [];
    const hs = new FakeCloneDaemonSession();
    const { rt: rtHs } = mkRuntime("p3b-hs", {
      handshakeTimeoutMs: 40, openSession: async () => hs.asDaemonSession(),
      onRuntimeSpawnFailed: (runtimeId, reason) => spawnFailures.push({ runtimeId, reason }),
    });
    const c = await rtHs.createClone("bot-hs", "Handshake");
    send(rtHs, "bot-hs", c.handle, "hello");
    await vi.waitFor(() =>
      expect(spawnFailures).toContainEqual({ runtimeId: "codex-cli", reason: "handshake_timeout" }),
    );
    expect(hs.closed).toBe(true);

    vi.useFakeTimers();
    const notices: string[] = [];
    const ops: DaemonOpEvent[] = [];
    const dm = new FakeCloneDaemonSession();
    const { rt: rtStall } = mkRuntime("p3b-stall", {
      stuckTurnTimeoutMs: 100, openSession: async () => dm.asDaemonSession(),
      deliverToMain: (_id, msg) => { notices.push(msg.text); }, onOpTelemetry: (ev) => ops.push(ev),
    });
    await rtStall.wakeOrCreateSidechatClone("bot-dm", "ch-dm-1", "/.dm/owner#1/#9", 1, "Long Tool");
    await vi.advanceTimersByTimeAsync(10);
    dm.emit({ type: "session_started", sessionId: "ext-dm-1" });
    dm.emit({ type: "turn_started", turnId: "t-dm" });
    dm.pushAgentEvent({ type: "tool_started", turnId: "t-dm", callId: "tool-1", name: "bash", input: {} });
    await vi.advanceTimersByTimeAsync(500);
    expect(dm.closed).toBe(false);
    expect(rtStall.store.findByOwnerDmChannelId("bot-dm", "ch-dm-1")?.deleted).toBe(false);
    dm.pushAgentEvent({ type: "tool_finished", turnId: "t-dm", callId: "tool-1", name: "bash", outcome: "success" });
    await vi.advanceTimersByTimeAsync(200);
    expect(dm.closed).toBe(true);
    expect(rtStall.store.findByOwnerDmChannelId("bot-dm", "ch-dm-1")?.deleted).toBe(false);
    expect(notices.some((n) => n.includes("timed out during a turn"))).toBe(true);
    const turnOps = ops.filter((e) => e.kind === "operation" && e.name === "daemon.agent_turn");
    expect(turnOps).toHaveLength(1);
    expect(turnOps[0]).toMatchObject({ target: "clone_turn", errorCode: "stuck_turn", endReason: "stall_timeout" });
  });

  it("rolls over clones on sessionScope/shared supervisor and isolates custom-endpoint 429 (P1-3)", async () => {
    let scope = "slot-a";
    let customParent = false;
    const seenResumes: Array<string | undefined> = [];
    const runtimeErrors: Array<{ backendId: string; resetsAt?: string; hasCustomEndpoint?: boolean }> = [];
    const sessions: FakeCloneDaemonSession[] = [];
    const ws = mkTmp("p3b-scope-ws");
    const manager = mkManager(ws, {
      driverFor: () => ({ id: "agy" }), activeAccountIdFor: () => "acc-1", activeSessionScopeFor: () => scope,
      onRuntimeError: (info) => runtimeErrors.push(info),
    });
    const { rt } = mkRuntime("p3b-scope", {
      getSupervisor: () => manager,
      resolveMainAgent: () => ({
        handle: "Main#0001", name: "Main", runnerKey: "rk", workingDirectory: ws,
        online: true, backendId: "agy", hasCustomEndpoint: customParent,
      }),
      openSession: async (input) => {
        seenResumes.push(input.resumeSessionId);
        const s = new FakeCloneDaemonSession({ backend: "agy" });
        sessions.push(s);
        return s.asDaemonSession();
      },
    });
    const c = await rt.createClone("bot-1", "Scope rollover");
    send(rt, "bot-1", c.handle, "step-1");
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    sessions[0]!.emit({ type: "session_started", sessionId: "ext-scope-1" });
    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({
      type: "turn_failed", code: "rate_limit_exceeded", reason: "429", resetsAt: "2026-12-31T23:00:00Z",
    });
    await vi.waitFor(() => expect(runtimeErrors).toHaveLength(1));
    expect(runtimeErrors[0]).toMatchObject({ hasCustomEndpoint: false, resetsAt: "2026-12-31T23:00:00Z" });

    scope = "slot-b";
    expect((await rt.rolloverIdleSessions(["agy"])).rolledOver).toBe(1);
    rt.pullInbox("bot-1", { isMain: true });
    send(rt, "bot-1", c.handle, "step-2");
    await vi.waitFor(() => expect(sessions.length).toBeGreaterThanOrEqual(2));
    expect(seenResumes[1]).toBeUndefined();

    customParent = true;
    const cCustom = await rt.createClone("bot-1", "Custom 429");
    const customS = sessions[sessions.length - 1]!;
    send(rt, "bot-1", cCustom.handle, "run");
    await vi.waitFor(() => expect(customS.sent).toHaveLength(1));
    customS.emit({ type: "turn_started" });
    customS.emit({ type: "turn_failed", code: "rate_limit_exceeded", reason: "429", resetsAt: "2026-12-31T23:30:00Z" });
    await vi.waitFor(() => expect(runtimeErrors).toHaveLength(2));
    expect(runtimeErrors[1]).toMatchObject({ hasCustomEndpoint: true, resetsAt: "2026-12-31T23:30:00Z" });
  });

  it("unifies activity/self-sleep, keeps activeMainAgentIds main-only, settles late ack (P0-1/P0-3)", async () => {
    vi.useFakeTimers();
    const ws = mkTmp("p3b-eff-ws");
    let slept = 0;
    let sleepCb: (() => void) | null = null;
    const effectiveStates: Array<{ state: string; mainState: string }> = [];
    const sleep = new DaemonSelfSleepScheduler({
      onSleep: () => { slept += 1; },
      clock: {
        setTimer: (cb) => {
          sleepCb = cb;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: () => { sleepCb = null; },
      },
    });
    sleep.start();
    closers.push(() => sleep.stop());
    const manager = mkManager(ws, {
      onWorkloadActivity: ({ workloadId, state, effectiveState, mainState, effectiveSuppressed }) => {
        sleep.observeWorkloadActivity(workloadId, state === "running");
        if (!effectiveSuppressed) effectiveStates.push({ state: effectiveState, mainState });
      },
    });
    const session = new FakeCloneDaemonSession({ autoAccept: false });
    const { rt } = mkRuntime("p3b-eff", {
      getSupervisor: () => manager, main: { workingDirectory: ws }, openSession: async () => session.asDaemonSession(),
    });
    const telemetry = createDaemonTelemetry({
      workingDirectoryBase: ws, log: stubLogger(), opts: {}, getManager: () => manager, getChannel: () => null,
      getBot: () => undefined, listEnrolledBotIds: () => ["bot-1"], getLocalClones: () => rt,
    } as never);
    const c = await rt.createClone("bot-1", "Activity");
    send(rt, "bot-1", c.handle, "work");
    await vi.advanceTimersByTimeAsync(10);
    session.emit({ type: "session_started", sessionId: "ext-act-1" });
    session.pushAgentEvent({ type: "turn_started", turnId: "t-1", commandIds: [session.sentInputs[0]!.id] });
    await vi.advanceTimersByTimeAsync(20);
    expect(sleepCb).toBeNull();
    expect(manager.runningAgentCount()).toBe(1);
    expect(manager.liveAgentActivities()).toEqual([]);
    expect(telemetry.activeMainAgentIds()).toEqual([]);
    expect(telemetry.activeAgentIds()).toEqual(["bot-1"]);
    expect(effectiveStates).toContainEqual({ state: "running", mainState: "idle" });

    send(rt, "bot-1", c.handle, "late-steer");
    await vi.advanceTimersByTimeAsync(10);
    doneTurn(session, "t-1", session.sentInputs[0]!.id, "ext-act-1");
    session.pushAgentEvent({
      type: "command_accepted", commandId: session.sentInputs[1]!.id, turnId: "t-1", delivery: "steer",
    } as never);
    await vi.advanceTimersByTimeAsync(10);
    expect(manager.runningAgentCount()).toBe(0);
    expect(rt.store.getClone("bot-1", c.handle)?.status).toBe("idle");
    expect(effectiveStates[effectiveStates.length - 1]).toEqual({ state: "idle", mainState: "idle" });
    sleepCb!();
    expect(slept).toBe(1);
  });

  it("converges preopened config, retries reset_required, stops starting clone on delete (P0-2/6/7b)", async () => {
    let parentModel: string | null = null;
    const ws = mkTmp("p3b-p02-ws");
    const manager = mkManager(ws);
    const { rt, sessions } = mkRuntime("p3b-p02", {
      getSupervisor: () => manager,
      resolveMainAgent: () => ({
        handle: "Main#0001", name: "Main", runnerKey: "rk", workingDirectory: ws,
        online: true, backendId: "codex-cli", model: parentModel,
      }),
    });
    const c = await rt.createClone("bot-1", "Preopen config");
    parentModel = "claude-opus-4-6";
    send(rt, "bot-1", c.handle, "first-after-model-change");
    await vi.waitFor(() => expect(sessions.length).toBe(2));
    await vi.waitFor(() => expect(sessions[1]!.sent[0]).toContain("first-after-model-change"));

    const mgrReset = mkManager(ws);
    const { rt: rtReset, sessions: resetSessions } = mkRuntime("p3b-reset-preopen", { getSupervisor: () => mgrReset });
    const cReset = await rtReset.createClone("bot-1", "Preopen reset");
    await rtReset.hibernateAgentClones("bot-1");
    rtReset.store.setCloneExternalSessionId("bot-1", cReset.handle, "stale-ext");
    await mgrReset.preopenWorkload(`clone:bot-1:${cReset.handle.toLowerCase()}`);
    resetSessions[1]!.sendImpl = async () => ({
      status: "rejected", reason: "runtime_unavailable",
      error: { category: "protocol", code: "reset_required", message: "stale", retryable: false },
    });
    send(rtReset, "bot-1", cReset.handle, "must-not-drop");
    await vi.waitFor(() => expect(resetSessions.length).toBeGreaterThanOrEqual(3));
    await vi.waitFor(() => expect(resetSessions[2]!.sent[0]).toContain("must-not-drop"));

    let resolveStart: ((s: FakeCloneDaemonSession) => void) | undefined;
    let resolvedStart = false;
    const mgrDel = mkManager(ws);
    let openCount = 0;
    const { rt: rtDel } = mkRuntime("p3b-del-starting", {
      getSupervisor: () => mgrDel, main: { workingDirectory: ws },
      openSession: () => (++openCount === 1
        ? Promise.resolve(new FakeCloneDaemonSession().asDaemonSession())
        : new Promise((r) => {
            resolveStart = (s) => {
              resolvedStart = true;
              r(s.asDaemonSession());
            };
          })),
    });
    const cDel = await rtDel.createClone("bot-1", "Delete starting");
    await rtDel.hibernateAgentClones("bot-1");
    send(rtDel, "bot-1", cDel.handle, "wake-starting");
    try {
      await vi.waitFor(() => expect(resolveStart).toBeDefined());
      const deleteP = rtDel.deleteClone("bot-1", cDel.handle);
      const zombie = new FakeCloneDaemonSession();
      resolveStart!(zombie);
      await deleteP;
      expect(zombie.closed).toBe(true);
      expect(mgrDel.liveAgentActivities()).toEqual([]);
    } finally {
      if (!resolvedStart) resolveStart?.(new FakeCloneDaemonSession());
    }
  });

  it("guards selectLocalUnreadBatch against misaligned rowsBySeq entries", () => {
    const dir = mkTmp("p3b-rows-by-seq");
    const logPath = path.join(dir, "messages.jsonl");
    const mkLine = (seq: number, text: string) =>
      `${JSON.stringify({ seq, threadSeq: null, sender: "@Main#0001", text, time: "2026-01-01T00:00:00Z" })}\n`;
    const [l1, l3] = [mkLine(1, "a"), mkLine(3, "c")];
    fs.writeFileSync(logPath, l1 + l3, "utf8");
    const [b1, b3] = [Buffer.byteLength(l1, "utf8"), Buffer.byteLength(l3, "utf8")];
    const selected = selectLocalUnreadBatch({
      filePath: logPath, localLimit: 10, maxBytes: 32 * 1024, channelBase: "/.local/clones",
      unread: [
        { seq: 1, threadSeq: null, senderLower: "main#0001", senderRole: "main", offset: 0, length: b1 },
        { seq: 2, threadSeq: null, senderLower: "main#0001", senderRole: "main", offset: b1 + b3 + 99, length: 12 },
        { seq: 3, threadSeq: null, senderLower: "main#0001", senderRole: "main", offset: b1, length: b3 },
      ],
    });
    expect(selected.batch.map((e) => e.seq)).toEqual([1, 3]);
    expect(selected.messages.map((m) => m.seq)).toEqual(["#1", "#3"]);
  });

  it("preserves unread on batch-prep reset_required and avoids preopen spin-lock (R2 P0-1/P0-2)", async () => {
    const ws = mkTmp("p3b-r2-p0");
    const seenResumes: Array<string | undefined> = [];
    const batchSessions: FakeCloneDaemonSession[] = [];
    const mgr = mkManager(ws, { sessionSupportsBatchPreparation: true });
    const { rt } = mkRuntime("p3b-r2-p01", {
      getSupervisor: () => mgr,
      sessionSupportsBatchPreparation: true,
      main: { workingDirectory: ws },
      openSession: async (input) => {
        seenResumes.push(input.resumeSessionId);
        const s = new FakeCloneDaemonSession();
        if (batchSessions.length === 1) {
          s.sendImpl = async () => ({
            status: "rejected",
            reason: "runtime_unavailable",
            error: { category: "protocol", code: "reset_required", message: "gone", retryable: false },
          });
        }
        batchSessions.push(s);
        return s.asDaemonSession();
      },
    });
    const c = await rt.createClone("bot-1", "Batch reset");
    await rt.hibernateAgentClones("bot-1");
    rt.store.setCloneExternalSessionId("bot-1", c.handle, "stale-batch-ext");
    send(rt, "bot-1", c.handle, "batch-lossless-msg");
    await vi.waitFor(() => expect(batchSessions.length).toBeGreaterThanOrEqual(3));
    expect(seenResumes[1]).toBe("stale-batch-ext");
    expect(seenResumes[2]).toBeUndefined();
    expect(rt.store.hasUndeliveredForClone("bot-1", c.handle)).toBe(true);

    // P0-2: hibernateAgentClones + wakeClone during pending createClone never spin-locks event loop
    let resolvePreopen: ((s: FakeCloneDaemonSession) => void) | undefined;
    let resolvedPreopen = false;
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((r) => { releaseStop = r; });
    const { rt: rtSpin } = mkRuntime("p3b-r2-p02", {
      main: { workingDirectory: ws },
      openSession: () => new Promise((r) => {
        resolvePreopen = (s) => {
          resolvedPreopen = true;
          r(s.asDaemonSession());
        };
      }),
    });
    const createP = rtSpin.createClone("bot-spin", "Preopen race");
    try {
      await vi.waitFor(() => expect(resolvePreopen).toBeDefined());
      const pendingRecord = rtSpin.store.listClones("bot-spin")[0]!;
      const hibP = rtSpin.hibernateAgentClones("bot-spin");
      rtSpin.wakeClone("bot-spin", pendingRecord.handle);
      const sSpin = new FakeCloneDaemonSession();
      sSpin.closeDelay = stopGate;
      resolvePreopen!(sSpin);
      await new Promise((r) => setTimeout(r, 15));
      releaseStop();
      await expect(createP).rejects.toThrow(/clone_cancelled|stopped or removed/i);
      await hibP;
    } finally {
      releaseStop();
      if (!resolvedPreopen) resolvePreopen?.(new FakeCloneDaemonSession());
      await createP.catch(() => {});
    }
  });

  it("handles pre-start 429 recovery, delete-during-preopen, and concurrent closeAll (R2 P1-2/3/4)", async () => {
    const ws = mkTmp("p3b-r2-p1a");
    let acct = "acc-1";
    const errors: Array<{ code: string; resetsAt?: string }> = [];
    const sessions: FakeCloneDaemonSession[] = [];
    const { rt } = mkRuntime("p3b-r2-429", {
      main: { workingDirectory: ws },
      activeAccountIdFor: () => acct,
      onRuntimeError: (info) => errors.push({ code: info.code, resetsAt: info.resetsAt }),
      openSession: async () => {
        const s = new FakeCloneDaemonSession();
        if (sessions.length === 1) {
          s.sendImpl = async () => ({
            status: "rejected",
            reason: "runtime_unavailable",
            error: {
              category: "protocol",
              code: "rate_limit_exceeded",
              message: "429 too many requests",
              retryable: false,
              details: { resetsAt: "2027-01-01T01:00:00Z" },
            },
          });
        }
        sessions.push(s);
        return s.asDaemonSession();
      },
    });
    const c = await rt.createClone("bot-1", "Pre-start 429");
    await rt.hibernateAgentClones("bot-1");
    rt.store.setCloneExternalSessionId("bot-1", c.handle, "keep-on-429", "codex-cli", "acc-1");
    send(rt, "bot-1", c.handle, "hits-429");
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toEqual({ code: "rate_limit_exceeded", resetsAt: "2027-01-01T01:00:00Z" });
    expect(rt.store.getClone("bot-1", c.handle)?.externalSessionId).toBe("keep-on-429");
    acct = "acc-2";
    expect((await rt.rolloverIdleSessions(["codex-cli"])).recovered).toBe(1);
    await vi.waitFor(() => expect(sessions.length).toBeGreaterThanOrEqual(3));

    // P1-3: deleteClone during pending preopenWorkload awaits openSession and closes late session
    let resolvePre: ((s: FakeCloneDaemonSession) => void) | undefined;
    let resolvedPre = false;
    const { rt: rtPre } = mkRuntime("p3b-r2-pre-del", {
      main: { workingDirectory: ws },
      openSession: () => new Promise((r) => {
        resolvePre = (s) => {
          resolvedPre = true;
          r(s.asDaemonSession());
        };
      }),
    });
    const createPreP = rtPre.createClone("bot-pre", "Del preopen").catch(() => null);
    try {
      await vi.waitFor(() => expect(resolvePre).toBeDefined());
      const recPre = rtPre.store.listClones("bot-pre")[0]!;
      const delPreP = rtPre.deleteClone("bot-pre", recPre.handle);
      const latePre = new FakeCloneDaemonSession();
      resolvePre!(latePre);
      await Promise.all([delPreP, createPreP]);
      expect(latePre.closed).toBe(true);
    } finally {
      if (!resolvedPre) resolvePre?.(new FakeCloneDaemonSession());
      await createPreP;
    }

    // P1-4: concurrent closeAll awaits in-flight lifecycle and propagates cleanup error
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((r) => { releaseClose = r; });
    const mgrConc = mkManager(ws, {}, false);
    const sConc = new FakeCloneDaemonSession({
      cleanupResult: {
        status: "failed",
        error: { category: "internal", code: "orphan_pgid", message: "alive", retryable: false },
      },
    });
    sConc.closeDelay = closeGate;
    const { rt: rtConc } = mkRuntime("p3b-r2-conc", {
      getSupervisor: () => mgrConc,
      main: { workingDirectory: ws },
      openSession: async () => sConc.asDaemonSession(),
    });
    try {
      const cConc = await rtConc.createClone("bot-conc", "Concurrent close");
      send(rtConc, "bot-conc", cConc.handle, "go");
      await vi.waitFor(() => expect(sConc.sent).toHaveLength(1));
      const hibP = rtConc.hibernateAgentClones("bot-conc");
      await vi.waitFor(() => expect(sConc.closed).toBe(true));
      const closeAllP = rtConc.closeAll();
      releaseClose();
      await hibP;
      await expect(closeAllP).rejects.toThrow(/did not finish cleanly/i);
    } finally {
      releaseClose();
      await mgrConc.stopAll().catch(() => {});
    }
  });

  it("emits live model onWorkloadActivity, skips main hooks, dedups stall op (R2 P1-5/6/7)", async () => {
    const ws = mkTmp("p3b-r2-p1b");
    const observedModels: Array<string | null> = [];
    const mainHooksCalledWith: string[] = [];
    const ops: DaemonOpEvent[] = [];
    let parentModel: string | null = null;
    const manager = mkManager(ws, {
      onWorkloadActivity: (ev) => {
        if (ev.kind === "clone" && ev.state === "running") observedModels.push(ev.model);
      },
      onSessionBoundaryReset: (id) => mainHooksCalledWith.push(`boundary:${id}`),
      onAgentTeardown: (id) => { mainHooksCalledWith.push(`teardown:${id}`); },
      timeline: { fenceSession: (id: string) => { mainHooksCalledWith.push(`fence:${id}`); } } as never,
      onOpTelemetry: (ev) => ops.push(ev),
    });
    const { rt, sessions } = mkRuntime("p3b-r2-model", {
      getSupervisor: () => manager,
      resolveMainAgent: () => ({
        handle: "Main#0001", name: "Main", runnerKey: "rk", workingDirectory: ws,
        online: true, backendId: "codex-cli", model: parentModel,
      }),
    });
    const c = await rt.createClone("bot-1", "Model & hooks");
    parentModel = "claude-sonnet-4-6";
    send(rt, "bot-1", c.handle, "start-work");
    await vi.waitFor(() => expect(sessions.length).toBe(2));
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    expect(mainHooksCalledWith).toEqual([]);
    sessions[1]!.emit({ type: "session_started", sessionId: "ext-m-1" });
    sessions[1]!.emit({ type: "turn_started", turnId: "t-m" });
    sessions[1]!.emit({ type: "model_observed", model: "gpt-5.4-turbo" });
    await vi.waitFor(() => expect(observedModels).toContain("gpt-5.4-turbo"));

    // P1-7: turn_completed racing with terminate_stalled before session.closed emits 1 stuck_turn op
    vi.useFakeTimers();
    const stallOps: DaemonOpEvent[] = [];
    const sRace = new FakeCloneDaemonSession();
    let releaseRaceStop!: () => void;
    sRace.closeDelay = new Promise<void>((r) => { releaseRaceStop = r; });
    const { rt: rtRace } = mkRuntime("p3b-r2-stall-race", {
      stuckTurnTimeoutMs: 100,
      openSession: async () => sRace.asDaemonSession(),
      onOpTelemetry: (ev) => stallOps.push(ev),
    });
    try {
      const cRace = await rtRace.createClone("bot-race", "Stall race");
      send(rtRace, "bot-race", cRace.handle, "hang");
      await vi.advanceTimersByTimeAsync(10);
      sRace.emit({ type: "session_started", sessionId: "ext-race-1" });
      sRace.emit({ type: "turn_started", turnId: "t-race" });
      await vi.advanceTimersByTimeAsync(150);
      expect(sRace.closed).toBe(true);
      sRace.emit({ type: "turn_completed", turnId: "t-race" });
      releaseRaceStop();
      await vi.advanceTimersByTimeAsync(50);
      const turnOps = stallOps.filter((e) => e.kind === "operation" && e.name === "daemon.agent_turn");
      expect(turnOps).toHaveLength(1);
      expect(turnOps[0]).toMatchObject({ target: "clone_turn", errorCode: "stuck_turn", endReason: "stall_timeout" });
    } finally {
      releaseRaceStop();
    }
  });

  it("guards msg-429/handshake_timeout recovery and failed_to_start 429 clone retention (R3 P1-1/2)", async () => {
    const ws = mkTmp("p3b-r3-p1");
    let acct = "acc-1";
    const sessions: FakeCloneDaemonSession[] = [];
    const errors: Array<{ code: string; message: string }> = [];
    const { rt } = mkRuntime("p3b-r3-msg429", {
      main: { workingDirectory: ws },
      activeAccountIdFor: () => acct,
      onRuntimeError: (info) => errors.push({ code: info.code, message: info.message }),
      openSession: async () => {
        const s = new FakeCloneDaemonSession();
        if (sessions.length === 1) {
          s.sendImpl = async () => ({
            status: "rejected",
            reason: "runtime_unavailable",
            error: {
              category: "protocol",
              code: "runtime_error",
              message: "HTTP 429 Too Many Requests",
              retryable: false,
            },
          });
        }
        sessions.push(s);
        return s.asDaemonSession();
      },
    });
    const c = await rt.createClone("bot-1", "Msg 429");
    await rt.hibernateAgentClones("bot-1");
    rt.store.setCloneExternalSessionId("bot-1", c.handle, "keep-msg-429", "codex-cli", "acc-1");
    send(rt, "bot-1", c.handle, "hit-msg-429");
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(sessions).toHaveLength(2);
    expect(rt.store.getClone("bot-1", c.handle)?.externalSessionId).toBe("keep-msg-429");
    acct = "acc-2";
    expect((await rt.rolloverIdleSessions(["codex-cli"])).recovered).toBe(1);
    await vi.waitFor(() => expect(sessions.length).toBeGreaterThanOrEqual(3));

    // P1-1b: handshake_timeout on resumed clone must NOT wipe externalSessionId or double-spawn
    const hsSessions: FakeCloneDaemonSession[] = [];
    const hsFailures: string[] = [];
    const { rt: rtHs } = mkRuntime("p3b-r3-hs", {
      main: { workingDirectory: ws },
      handshakeTimeoutMs: 35,
      onRuntimeSpawnFailed: (_r, reason) => hsFailures.push(reason),
      openSession: async () => {
        const s = new FakeCloneDaemonSession();
        hsSessions.push(s);
        return s.asDaemonSession();
      },
    });
    const cHs = await rtHs.createClone("bot-hs", "Resume HS");
    await rtHs.hibernateAgentClones("bot-hs");
    rtHs.store.setCloneExternalSessionId("bot-hs", cHs.handle, "keep-on-hs");
    send(rtHs, "bot-hs", cHs.handle, "hang-hs");
    await vi.waitFor(() => expect(hsFailures).toContain("handshake_timeout"));
    await new Promise((r) => setTimeout(r, 30));
    expect(hsSessions).toHaveLength(2);
    expect(rtHs.store.getClone("bot-hs", cHs.handle)?.externalSessionId).toBe("keep-on-hs");

    // P1-2a/b: failed_to_start 429 on non-DM clone preserves clone + single onRuntimeError on pre-start session_failed
    let ftsAcct = "acc-a";
    const ftsErrors: string[] = [];
    const ftsSessions: FakeCloneDaemonSession[] = [];
    const { rt: rtFts } = mkRuntime("p3b-r3-fts429", {
      main: { workingDirectory: ws },
      activeAccountIdFor: () => ftsAcct,
      onRuntimeError: (info) => ftsErrors.push(info.code),
      openSession: async () => {
        const s = new FakeCloneDaemonSession();
        ftsSessions.push(s);
        return s.asDaemonSession();
      },
    });
    const cFts = await rtFts.createClone("bot-fts", "FTS 429");
    send(rtFts, "bot-fts", cFts.handle, "trigger-fts-429");
    await vi.waitFor(() => expect(ftsSessions[0]!.sent).toHaveLength(1));
    ftsSessions[0]!.pushAgentEvent({
      type: "session_failed",
      error: { category: "protocol", code: "rate_limit_exceeded", message: "429", retryable: false },
    } as never);
    ftsSessions[0]!.emit({ type: "session_closed", code: "rate_limit_exceeded", reason: "429" });
    await vi.waitFor(() => expect(ftsSessions[0]!.closed).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(ftsErrors).toEqual(["rate_limit_exceeded"]);
    expect(rtFts.store.getClone("bot-fts", cFts.handle)).not.toBeNull();
    ftsAcct = "acc-b";
    expect((await rtFts.rolloverIdleSessions(["codex-cli"])).recovered).toBe(1);
    await vi.waitFor(() => expect(ftsSessions.length).toBeGreaterThanOrEqual(2));
  });

  it("protects pending-lifecycle clones from GC expiry and drains stopAgent safely (R3 P1-3/4)", async () => {
    const ws = mkTmp("p3b-r3-p34");
    vi.useFakeTimers();
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((r) => { releaseClose = r; });
    const sDrain = new FakeCloneDaemonSession();
    const rawDrainStop = sDrain.stop.bind(sDrain);
    sDrain.stop = async (opts) => {
      sDrain.closed = true;
      void closeGate.then(() => rawDrainStop(opts));
      return { status: "accepted", requestId: "req-drain" };
    };
    const mgr = mkManager(ws, {}, false);
    try {
      const { rt } = mkRuntime("p3b-r3-gc", {
        getSupervisor: () => mgr,
        main: { workingDirectory: ws },
        inactivityDeleteMs: 100,
        openSession: async () => sDrain.asDaemonSession(),
      });
      const c = await rt.createClone("bot-1", "Drain GC");
      send(rt, "bot-1", c.handle, "work");
      await vi.advanceTimersByTimeAsync(10);
      expect(sDrain.sent).toHaveLength(1);
      const hibP = rt.hibernateAgentClones("bot-1");
      await vi.advanceTimersByTimeAsync(0);
      expect(sDrain.closed).toBe(true);
      const drainWid = `clone:bot-1:${c.handle.toLowerCase()}`;
      expect(mgr.workloadSnapshot(drainWid)).toMatchObject({ live: false, working: false, hasPendingLifecycle: true });
      // Advance virtual time past inactivityDeleteMs while sessionLifecycle is still draining
      await vi.advanceTimersByTimeAsync(150);
      expect(rt.listActiveClones("bot-1").map((x) => x.handle)).toContain(c.handle);
      releaseClose();
      await hibP;
      // Once lifecycle drain completes, re-armed GC timer expires the past-due idle clone
      await vi.advanceTimersByTimeAsync(10);
      expect(rt.store.getClone("bot-1", c.handle)).toBeNull();
    } finally {
      releaseClose();
      await mgr.stopAll().catch(() => {});
      vi.useRealTimers();
    }

    // P1-4: failed stop receipt on clone still deletes host.sessions and drains lifecycle before rejecting
    let releaseFail!: () => void;
    const failGate = new Promise<void>((r) => { releaseFail = r; });
    const sFail = new FakeCloneDaemonSession({
      cleanupResult: {
        status: "failed",
        error: { category: "internal", code: "orphan_pgid", message: "child alive", retryable: false },
      },
    });
    const rawStop = sFail.stop.bind(sFail);
    sFail.stop = async (opts) => {
      void failGate.then(() => rawStop(opts));
      return {
        status: "failed",
        requestId: "req-fail",
        error: { category: "internal", code: "stop_failed", message: "denied", retryable: false },
      };
    };
    const mgrFail = mkManager(ws, {}, false);
    const { rt: rtFail } = mkRuntime("p3b-r3-stopfail", {
      getSupervisor: () => mgrFail,
      main: { workingDirectory: ws },
      openSession: async () => sFail.asDaemonSession(),
    });
    try {
      const cFail = await rtFail.createClone("bot-f", "Stop fail");
      send(rtFail, "bot-f", cFail.handle, "run");
      await vi.waitFor(() => expect(sFail.sent).toHaveLength(1));
      const closeP = rtFail.closeAll();
      releaseFail();
      await expect(closeP).rejects.toThrow(/Agent stop failed|Agent session stop failed|did not finish cleanly/i);
      expect(sFail.closed).toBe(true);
      expect(mgrFail.hasLiveSession(`clone:bot-f:${cFail.handle.toLowerCase()}`)).toBe(false);
    } finally {
      releaseFail();
      await mgrFail.stopAll().catch(() => {});
    }
  });

  it("preserves recovered clone voucher and live state across concurrent deleteClone (R4 P1-1)", async () => {
    const ws = mkTmp("p3b-r4-p1");
    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:1",
      voucherDir: path.join(ws, "vch"),
    });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((r) => { releaseClose = r; });
    const minted: string[] = [];
    const created: FakeCloneDaemonSession[] = [];
    const { rt } = mkRuntime("p3b-r4-p1-rt", {
      broker,
      main: { workingDirectory: ws },
      openSession: async (input) => {
        minted.push(input.voucher.voucher);
        const s = new FakeCloneDaemonSession();
        if (created.length === 0) {
          s.stop = async () => {
            s.finishClosed({
              outcome: "stopped", requested: true, exitCode: 0, signal: null, cleanup: { status: "not_acquired" },
            });
            await closeGate;
            return { status: "accepted", requestId: "req-delayed-receipt" };
          };
        }
        created.push(s);
        return s.asDaemonSession();
      },
    });
    try {
      const c = await rt.createClone("bot-1", "Recover race");
      send(rt, "bot-1", c.handle, "turn-1");
      await vi.waitFor(() => expect(created[0]!.sent).toHaveLength(1));

      const delP = rt.deleteClone("bot-1", c.handle);
      await vi.waitFor(() => expect(created[0]!.closed).toBe(true));
      await rt.recoverClone("bot-1", c.handle);
      send(rt, "bot-1", c.handle, "after-recover");
      await vi.waitFor(() => expect(created).toHaveLength(2));
      await vi.waitFor(() => expect(created[1]!.sent).toHaveLength(1));

      releaseClose();
      await delP;

      expect(rt.store.getClone("bot-1", c.handle)).not.toBeNull();
      expect(broker.check(`Bearer ${minted[1]!}`).ok).toBe(true);
      created[1]!.emit({ type: "session_started", sessionId: "ext-rec-2" });
      created[1]!.emit({ type: "turn_started", turnId: "t-rec" });
      send(rt, "bot-1", c.handle, "follow-up-steer");
      await vi.waitFor(() => expect(created[1]!.sent).toHaveLength(2));
    } finally {
      releaseClose();
    }
  });

  it("delivers non-DM notice and arms Owner-DM GC on wedged force_exit without hanging (R4 P1-2)", async () => {
    vi.useFakeTimers();
    const ws = mkTmp("p3b-r4-p2");
    const delivered: string[] = [];
    const mgr = mkManager(ws, {
      tickIntervalMs: 15,
      stoppingStuckThresholdMs: 40,
    }, false);
    mgr.start();
    const wedgedSessions: FakeCloneDaemonSession[] = [];
    const makeWedged = () => {
      const s = new FakeCloneDaemonSession();
      s.stop = async () => {
        s.closed = true;
        return { status: "accepted", requestId: "req-wedged" };
      };
      wedgedSessions.push(s);
      return s;
    };
    try {
      const sessions: FakeCloneDaemonSession[] = [];
      const { rt } = mkRuntime("p3b-r4-p2-rt", {
        getSupervisor: () => mgr,
        main: { workingDirectory: ws },
        stuckTurnTimeoutMs: 40,
        inactivityDeleteMs: 40,
        deliverToMain: (_agentId, msg) => {
          delivered.push(typeof msg === "string" ? msg : msg.text);
        },
        openSession: async () => {
          const s = makeWedged();
          sessions.push(s);
          return s.asDaemonSession();
        },
      });
      const cNonDm = await rt.createClone("bot-1", "Wedged non-DM");
      send(rt, "bot-1", cNonDm.handle, "stuck");
      await vi.advanceTimersByTimeAsync(10);
      expect(sessions[0]!.sent).toHaveLength(1);
      sessions[0]!.emit({ type: "session_started", sessionId: "ext-w1" });
      sessions[0]!.emit({ type: "turn_started", turnId: "t-w1" });

      await vi.advanceTimersByTimeAsync(150);
      expect(delivered.some((m) => m.includes(cNonDm.handle))).toBe(true);
      expect(rt.store.getClone("bot-1", cNonDm.handle)).toBeNull();
      expect(mgr.workloadSnapshot(`clone:bot-1:${cNonDm.handle.toLowerCase()}`)).toBeNull();

      // Owner-DM clone: force_exit detaches wedged lifecycle & arms GC timer instead of hanging
      const dmSessions: FakeCloneDaemonSession[] = [];
      const { rt: rtDm } = mkRuntime("p3b-r4-p2-dm", {
        getSupervisor: () => mgr,
        main: { workingDirectory: ws },
        stuckTurnTimeoutMs: 40,
        inactivityDeleteMs: 200,
        ownerDmHttp: {
          retryDelaysMs: [],
          fetchImpl: async (_url, init) => init?.method === "POST"
            ? new Response(JSON.stringify({ id: "dm-wedge-1", ref: "/.dm/gus#1813/#77" }), { status: 200 })
            : new Response(null, { status: 204 }),
        },
        openSession: async () => {
          const s = makeWedged();
          dmSessions.push(s);
          return s.asDaemonSession();
        },
      });
      const cDm = await rtDm.createClone("bot-2", "Wedged Owner DM");
      send(rtDm, "bot-2", cDm.handle, "stuck-dm");
      await vi.advanceTimersByTimeAsync(10);
      expect(dmSessions[0]!.sent).toHaveLength(1);
      dmSessions[0]!.emit({ type: "session_started", sessionId: "ext-w2" });
      dmSessions[0]!.emit({ type: "turn_started", turnId: "t-w2" });

      const dmWid = `clone:bot-2:${cDm.handle.toLowerCase()}`;
      await vi.advanceTimersByTimeAsync(130);
      expect(mgr.workloadSnapshot(dmWid)?.hasPendingLifecycle).toBe(false);
      expect(rtDm.store.getClone("bot-2", cDm.handle)).not.toBeNull();
      await vi.advanceTimersByTimeAsync(100);
      expect(rtDm.store.getClone("bot-2", cDm.handle)).toBeNull();
      await mgr.stopAll();
    } finally {
      for (const s of wedgedSessions) {
        s.finishClosed({
          outcome: "stopped", requested: true, exitCode: 0, signal: null, cleanup: { status: "released" },
        });
      }
      await mgr.stopAll().catch(() => {});
    }
  });

  it("rolls back persisted clone, Owner DM, and pre-minted voucher on sync preopen throw (R4 P1-3/P2-1)", async () => {
    const ws = mkTmp("p3b-r4-p3");
    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:1",
      voucherDir: path.join(ws, "vch"),
    });
    const deletedDmUrls: string[] = [];
    const { rt } = mkRuntime("p3b-r4-p3-rt", {
      broker,
      main: { workingDirectory: ws },
      ownerDmHttp: {
        retryDelaysMs: [],
        fetchImpl: async (url, init) => {
          if (init?.method === "POST") {
            return new Response(JSON.stringify({ id: "dm-sync-1", ref: "/.dm/gus#1813/#88" }), { status: 200 });
          }
          if (init?.method === "DELETE") deletedDmUrls.push(String(url));
          return new Response(null, { status: 204 });
        },
      },
    });
    vi.spyOn(broker, "mintClone").mockImplementationOnce(() => {
      throw new Error("sync mint boom");
    });

    await expect(rt.createClone("bot-1", "Sync throw rollback")).rejects.toThrow(/sync mint boom/);
    expect(rt.store.listClones("bot-1")).toEqual([]);
    await vi.waitFor(() => expect(deletedDmUrls.some((u) => u.includes("dm-sync-1"))).toBe(true));

    // P2-1: abortSyncSpawn revokes preMintedVoucher when synchronous sessionFactory throws after baseContextFor()
    const mgr = mkManager(ws, {
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: ws,
        credentialProxy: {
          broker,
          proxyUrl: "",
          runnerKey: "rk",
          capabilities: [],
          preMintedVoucher: broker.mint(agentId, "launch-sync", [], "rk"),
        },
      }),
      sessionFactory: () => {
        throw new Error("sync factory boom");
      },
    });
    await expect(mgr.preopenWorkload("bot-sync")).rejects.toThrow(/sync factory boom/);
    expect(broker.size).toBe(0);
  });

  it("hydrates cold ensureBotRuntime before spawn so non-Codex backend/account/resume/rollover match (P0-1)", async () => {
    const ws = mkTmp("p3b-r1-p01");
    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:1",
      voucherDir: path.join(ws, "vch"),
    });
    let hydrated = false;
    const resolvedBackends: string[] = [];
    const opened: Array<{ backend: string; model: unknown; env: Record<string, string>; resume?: string }> = [];
    const sessions: FakeCloneDaemonSession[] = [];
    const activeAccounts: Record<string, string> = { claude: "acc-claude-1", "codex-cli": "acc-codex-1" };
    const resolveAccountEnv = vi.fn((backendId: string) => {
      resolvedBackends.push(backendId);
      const acct = activeAccounts[backendId] ?? `acc-${backendId}`;
      return {
        accountId: acct,
        sessionScope: `scope-${backendId}`,
        env: { BACKEND_TOKEN: `tok-${backendId}` },
      };
    });
    const manager = mkManager(ws, {
      driverFor: (_id, cfg) => ({ id: (cfg?.runtime ?? "codex-cli") as "claude" | "codex-cli" }),
      activeAccountIdFor: (backendId) => activeAccounts[backendId] ?? null,
      activeSessionScopeFor: (backendId) => `scope-${backendId}`,
    });
    const ensureBotRuntime = vi.fn(async () => {
      await Promise.resolve();
      hydrated = true;
    });
    const dlcr = createDaemonLocalCloneRuntime({
      stateRootDir: ws,
      broker,
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: (id) => path.join(ws, "main-ws", id),
      daemonSessionFactory: async ({ ctx, runtimeConfig }) => {
        const envPatch = ctx.resolveAccountEnv?.(runtimeConfig.runtime as never)?.env ?? {};
        opened.push({
          backend: runtimeConfig.runtime,
          model: runtimeConfig.model,
          env: Object.fromEntries(Object.entries(envPatch).filter((e): e is [string, string] => e[1] !== undefined)),
          resume: ctx.config.sessionId,
        });
        const s = new FakeCloneDaemonSession({ backend: runtimeConfig.runtime as "claude" });
        sessions.push(s);
        return s.asDaemonSession();
      },
      getBot: () => ({
        name: "ClaudeMain",
        discriminator: "0001",
        description: "Cold non-codex bot",
        ownerName: "owner",
        ownerDiscriminator: "0001",
        ...(hydrated ? { runtime: "claude", modelName: "claude-sonnet-4-6" } : {}),
      }),
      ensureBotRuntime,
      getEnrolledKey: () => "rk-cold-claude",
      deliverLocalMessage: async () => true,
      getManager: () => manager,
      activeAccountIdFor: (backendId) => activeAccounts[backendId] ?? null,
      resolveAccountEnv: resolveAccountEnv as never,
      log: stubLogger(),
    });
    closers.push(() => dlcr.runtime.closeAll());
    fs.mkdirSync(path.join(ws, "main-ws", "bot-cold"), { recursive: true });

    // 1. Cold createClone hydrates to claude BEFORE spawnAgentSession pins env/backend.
    const c = await dlcr.runtime.createClone("bot-cold", "Cold Claude clone");
    expect(ensureBotRuntime).toHaveBeenCalledTimes(1);
    expect(resolvedBackends).toEqual(["claude"]);
    expect(opened[0]).toMatchObject({
      backend: "claude",
      model: { kind: "named", name: "claude-sonnet-4-6" },
      env: { BACKEND_TOKEN: "tok-claude" },
    });

    send(dlcr.runtime, "bot-cold", c.handle, "first-claude-msg");
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    sessions[0]!.emit({ type: "session_started", sessionId: "ext-claude-1" });
    sessions[0]!.emit({ type: "turn_started", turnId: "t-c1" });
    sessions[0]!.emit({ type: "turn_completed", turnId: "t-c1" });
    await vi.waitFor(() =>
      expect(dlcr.runtime.store.getClone("bot-cold", c.handle)?.externalSessionId).toBe("ext-claude-1"),
    );

    // (b) Persisted backendId & accountId match claude.
    const persisted = dlcr.runtime.store.getClone("bot-cold", c.handle)!;
    expect(persisted.backendId).toBe("claude");
    expect(persisted.accountId).toBe("acc-claude-1");

    // (d) rolloverBackendSessions(["codex-cli"]) skips it; ["claude"] rolls it over.
    activeAccounts["codex-cli"] = "acc-codex-2";
    expect(await manager.rolloverBackendSessions(["codex-cli"])).toEqual({ immediate: 0, deferred: 0 });
    expect(sessions[0]!.closed).toBe(false);
    activeAccounts.claude = "acc-claude-2";
    expect(await manager.rolloverBackendSessions(["claude"])).toEqual({ immediate: 1, deferred: 0 });
    expect(sessions[0]!.closed).toBe(true);

    // (c) Cold wakeClone hydrates to claude BEFORE resolveResumeSession and resumes ext-claude-resume.
    dlcr.runtime.store.setCloneExternalSessionId(
      "bot-cold", c.handle, "ext-claude-resume", "claude", "acc-claude-2", "scope-claude",
    );
    hydrated = false;
    resolvedBackends.length = 0;
    send(dlcr.runtime, "bot-cold", c.handle, "resume-after-cold-restart");
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(sessions[1]!.sent[0]).toContain("resume-after-cold-restart"));
    expect(resolvedBackends).toEqual(["claude"]);
    expect(opened[1]).toMatchObject({
      backend: "claude",
      env: { BACKEND_TOKEN: "tok-claude" },
      resume: "ext-claude-resume",
    });
  });

  it("flushes queued wakes on unstarted preopened clone when account reverts A->B->A (P1-1)", async () => {
    const ws = mkTmp("p3b-r1-p11");
    let activeAccount = "acc-A";
    let releasePreopen: ((s: FakeCloneDaemonSession) => void) | undefined;
    let releasedPreopen = false;
    const sessions: FakeCloneDaemonSession[] = [];
    const manager = mkManager(ws, {
      activeAccountIdFor: () => activeAccount,
    });
    const { rt } = mkRuntime("p3b-r1-p11-rt", {
      getSupervisor: () => manager,
      main: { workingDirectory: ws },
      activeAccountIdFor: () => activeAccount,
      openSession: () => {
        if (sessions.length === 0) {
          return new Promise((resolve) => {
            releasePreopen = (s) => {
              releasedPreopen = true;
              sessions.push(s);
              resolve(s.asDaemonSession());
            };
          });
        }
        const s = new FakeCloneDaemonSession();
        sessions.push(s);
        return Promise.resolve(s.asDaemonSession());
      },
    });

    const createP = rt.createClone("bot-1", "Preopen A->B->A");
    try {
      await vi.waitFor(() => expect(releasePreopen).toBeDefined());
      // Switch A -> B while openSession is in flight so attach sets pendingAccountRollover on preopened clone.
      activeAccount = "acc-B";
      const preopened = new FakeCloneDaemonSession();
      releasePreopen!(preopened);
      const c = await createP;

      // Revert B -> A before first message: clone must wake immediately on the SAME preopened session.
      activeAccount = "acc-A";
      send(rt, "bot-1", c.handle, "wake-on-preopened-A");
      await vi.waitFor(() => expect(preopened.sent).toHaveLength(1));
      expect(preopened.sent[0]).toContain("wake-on-preopened-A");
      expect(sessions).toHaveLength(1);
      expect(preopened.closed).toBe(false);
    } finally {
      if (!releasedPreopen) releasePreopen?.(new FakeCloneDaemonSession());
      await createP.catch(() => {});
    }

    // Also verify desiredRevision <= appliedRevision short-circuit flushes queued wakes on preopened clone.
    const pre2 = new FakeCloneDaemonSession();
    const { rt: rtRev } = mkRuntime("p3b-r1-p11-rev", {
      getSupervisor: () => manager,
      main: { workingDirectory: ws },
      openSession: async () => pre2.asDaemonSession(),
    });
    const c2 = await rtRev.createClone("bot-2", "Preopen stale rev");
    const wid2 = `clone:bot-2:${c2.handle.toLowerCase()}`;
    const appliedCfg = manager.agentRuntimeConfig(wid2)!;
    (manager as unknown as { pendingRuntimeConfigUpdates: Map<string, unknown> })
      .pendingRuntimeConfigUpdates.set(wid2, appliedCfg);
    send(rtRev, "bot-2", c2.handle, "wake-after-stale-rev");
    await vi.waitFor(() => expect(pre2.sent).toHaveLength(1));
    expect(pre2.sent[0]).toContain("wake-after-stale-rev");
  });

  it("awaits inFlightPreopens on hardDeleteClone and wipeAgent when openSession rejects (P1-2)", async () => {
    const ws = mkTmp("p3b-r1-p12");
    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:1",
      voucherDir: path.join(ws, "vch"),
    });
    const revokeSpy = vi.spyOn(broker, "revokeClone");
    const manager = mkManager(ws);
    let rejectOpen: ((err: Error) => void) | undefined;
    let rejectedOpen = false;
    const { rt } = mkRuntime("p3b-r1-p12-rt", {
      broker,
      getSupervisor: () => manager,
      main: { workingDirectory: ws },
      openSession: () => new Promise((_res, rej) => {
        rejectOpen = (err) => {
          rejectedOpen = true;
          rej(err);
        };
      }),
    });

    const createP = rt.createClone("bot-1", "Hard-delete during rejecting preopen");
    try {
      await vi.waitFor(() => expect(rejectOpen).toBeDefined());
      const rec = rt.store.listClones("bot-1")[0]!;
      const wid = `clone:bot-1:${rec.handle.toLowerCase()}`;
      const actualWorkspaceDir = cloneWorkspaceDir(
        (rt as unknown as { workspaceRootDir: string }).workspaceRootDir,
        "bot-1",
        rec.handle,
      );
      // Confirm workspace exists on disk before concurrent rejection + hardDeleteClone.
      expect(fs.existsSync(actualWorkspaceDir)).toBe(true);

      // Reject openSession concurrently with hardDeleteClone.
      const hardDelP = (rt as unknown as { hardDeleteClone(a: string, h: string): Promise<unknown> })
        .hardDeleteClone("bot-1", rec.handle);
      rejectOpen!(new Error("preopen failed concurrently"));
      await expect(createP).rejects.toThrow(/preopen failed concurrently/);
      await hardDelP;

      expect(fs.existsSync(actualWorkspaceDir)).toBe(false);
      expect(revokeSpy).toHaveBeenCalledWith("bot-1", rec.handle);
      expect(manager.workloadSnapshot(wid)).toBeNull();
      expect(rt.activeCloneCount()).toBe(0);
      expect((rt as unknown as { workloadConfigs: Map<string, unknown> }).workloadConfigs.size).toBe(0);
      expect((rt as unknown as { inFlightPreopens: Map<string, unknown> }).inFlightPreopens.size).toBe(0);
    } finally {
      if (!rejectedOpen) rejectOpen?.(new Error("cleanup"));
      await createP.catch(() => {});
    }

    // Also verify wipeAgent awaits inFlightPreopens cleanly.
    let rejectWipeOpen: ((err: Error) => void) | undefined;
    let rejectedWipeOpen = false;
    const { rt: rtWipe } = mkRuntime("p3b-r1-p12-wipe", {
      getSupervisor: () => manager,
      main: { workingDirectory: ws },
      openSession: () => new Promise((_res, rej) => {
        rejectWipeOpen = (err) => {
          rejectedWipeOpen = true;
          rej(err);
        };
      }),
    });
    const createWipeP = rtWipe.createClone("bot-wipe", "Wipe during preopen");
    try {
      await vi.waitFor(() => expect(rejectWipeOpen).toBeDefined());
      const wipeP = rtWipe.wipeAgent("bot-wipe");
      rejectWipeOpen!(new Error("wipe preopen fail"));
      await expect(createWipeP).rejects.toThrow(/wipe preopen fail/);
      await wipeP;
      expect((rtWipe as unknown as { inFlightPreopens: Map<string, unknown> }).inFlightPreopens.size).toBe(0);
      expect((rtWipe as unknown as { workloadConfigs: Map<string, unknown> }).workloadConfigs.size).toBe(0);
    } finally {
      if (!rejectedWipeOpen) rejectWipeOpen?.(new Error("cleanup"));
      await createWipeP.catch(() => {});
    }
  });

  it("keeps billable token_usage on discarded clone session while skipping milestone pollution (P2-1)", async () => {
    const ws = mkTmp("p3b-r1-p21");
    let activeAccount = "acc-1";
    const usageEvents: Array<number | null> = [];
    const milestoneEvents: number[] = [];
    let releaseOldClose!: () => void;
    const oldCloseGate = new Promise<void>((r) => { releaseOldClose = r; });
    const sessions: FakeCloneDaemonSession[] = [];
    const manager = mkManager(ws, {
      activeAccountIdFor: () => activeAccount,
      onTokenUsage: (info) => {
        if (info.cloneHandle) usageEvents.push(info.usage.input);
      },
    });
    const { rt } = mkRuntime("p3b-r1-p21-rt", {
      getSupervisor: () => manager,
      main: { workingDirectory: ws },
      activeAccountIdFor: () => activeAccount,
      onMemoryTokenTelemetry: (ev) => milestoneEvents.push(ev.value),
      openSession: async () => {
        const s = new FakeCloneDaemonSession();
        if (sessions.length === 0) s.closeDelay = oldCloseGate;
        sessions.push(s);
        return s.asDaemonSession();
      },
    });

    try {
      const c = await rt.createClone("bot-1", "Late token_usage milestone guard");
      send(rt, "bot-1", c.handle, "turn-1");
      await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
      sessions[0]!.emit({ type: "session_started", sessionId: "ext-tok-1" });
      sessions[0]!.emit({ type: "turn_started", turnId: "t-1" });
      sessions[0]!.emit({ type: "turn_completed", turnId: "t-1" });
      await vi.waitFor(() => expect(rt.store.getClone("bot-1", c.handle)?.status).toBe("idle"));

      // Trigger account rollover (marks old owner discardEvents = true & clears tokenCounters).
      activeAccount = "acc-2";
      const rollP = rt.rolloverIdleSessions(["codex-cli"]);
      await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));
      // Emit late billable token_usage (>200k milestone) from the discarded session before it finishes closing.
      sessions[0]!.pushAgentEvent({
        type: "token_usage",
        usage: { input: 250_000, output: 5_000 },
        model: "gpt-5",
      } as never);
      releaseOldClose();
      await rollP;

      expect(usageEvents).toContain(250_000);
      // Next turn on fresh session must NOT receive a polluted memory token reminder from the discarded session.
      send(rt, "bot-1", c.handle, "turn-2-clean");
      await vi.waitFor(() => expect(sessions).toHaveLength(2));
      await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
      expect(sessions[1]!.sent[0]).toContain("turn-2-clean");
      expect(sessions[1]!.sent[0]).not.toMatch(/token|milestone|memory/i);
      expect(milestoneEvents).toEqual([]);
    } finally {
      releaseOldClose();
    }
  });

  it("fences beginShutdown across stopAll to preserve clones and roll back mid-shutdown creates (R2 P1-1)", async () => {
    const ws = mkTmp("p3b-r2-p11");
    const rtWs = mkTmp("p3b-r2-p11-rt");
    const notices: string[] = [];
    const manager = mkManager(ws, {}, false);
    const sessions: FakeCloneDaemonSession[] = [];
    let resolveLateOpen: ((s: DaemonAgentSession) => void) | undefined;
    let resolvedLateOpen = false;
    let releaseSurvivingClose: (() => void) | undefined;
    let openCalls = 0;
    const { runtime: rt } = createSimpleCloneRuntime(rtWs, {
      getSupervisor: () => manager,
      main: { workingDirectory: ws },
      deliverToMain: (_agentId, msg) => { notices.push(msg.text); },
      openSession: async () => {
        openCalls += 1;
        if (openCalls === 1) {
          const s = new FakeCloneDaemonSession();
          sessions.push(s);
          return s.asDaemonSession();
        }
        return new Promise<DaemonAgentSession>((res) => {
          resolveLateOpen = (s) => {
            resolvedLateOpen = true;
            res(s);
          };
        });
      },
    });

    try {
      // (1) Live non-DM clone whose session exits abnormally during manager.stopAll() must hibernate, NOT hard-delete.
      const surviving = await rt.createClone("bot-1", "Survive graceful shutdown");
      const survivingDir = cloneWorkspaceDir(
        (rt as unknown as { workspaceRootDir: string }).workspaceRootDir,
        "bot-1",
        surviving.handle,
      );
      expect(fs.existsSync(survivingDir)).toBe(true);
      send(rt, "bot-1", surviving.handle, "start-work");
      await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
      sessions[0]!.emit({ type: "session_started", sessionId: "ext-survive-1" });
      sessions[0]!.emit({ type: "turn_started", turnId: "t-survive" });
      // Delay close slightly so we can emit an abnormal exit mid-shutdown drain.
      sessions[0]!.closeDelay = new Promise<void>((r) => { releaseSurvivingClose = r; });

      // (2) Second createClone whose openSession resolves during manager.stopAll must reject 503 and roll back.
      const lateCreateP = rt.createClone("bot-1", "Create racing shutdown");
      await vi.waitFor(() => expect(resolveLateOpen).toBeDefined());
      const lateRec = rt.store.listClones("bot-1").find((c) => c.handle !== surviving.handle)!;
      const lateDir = cloneWorkspaceDir(
        (rt as unknown as { workspaceRootDir: string }).workspaceRootDir,
        "bot-1",
        lateRec.handle,
      );
      expect(fs.existsSync(lateDir)).toBe(true);

      // Mirror create-daemon.ts shutdown sequence: sync beginShutdown() on both, await stopAll(), then closeAll().
      manager.beginShutdown();
      rt.beginShutdown();
      const stopAllP = manager.stopAll();
      sessions[0]!.emit({ type: "exited", abnormal: true, reason: "shutdown_crash" });
      releaseSurvivingClose!();
      const lateSession = new FakeCloneDaemonSession();
      resolveLateOpen!(lateSession.asDaemonSession());
      await stopAllP;

      let closeResolved = false;
      const closeP = rt.closeAll().then(() => { closeResolved = true; });
      await expect(lateCreateP).rejects.toThrow(/daemon is shutting down/);
      await closeP;
      expect(closeResolved).toBe(true);
      expect((rt as unknown as { inFlightPreopens: Map<string, unknown> }).inFlightPreopens.size).toBe(0);

      // Reopen persisted store from disk: surviving clone preserved (not hard-deleted), late create rolled back.
      const reopened = new LocalClonesStore(
        path.dirname((rt as unknown as { workspaceRootDir: string }).workspaceRootDir),
      );
      try {
        expect(reopened.getClone("bot-1", surviving.handle)?.handle).toBe(surviving.handle);
        expect(reopened.getClone("bot-1", lateRec.handle)).toBeNull();
      } finally {
        reopened.closeAll();
      }
      expect(fs.existsSync(survivingDir)).toBe(true);
      expect(fs.existsSync(lateDir)).toBe(false);
      expect(notices).toEqual([]);
    } finally {
      releaseSurvivingClose?.();
      if (!resolvedLateOpen) resolveLateOpen?.(new FakeCloneDaemonSession().asDaemonSession());
      await manager.stopAll().catch(() => {});
      await rt.closeAll().catch(() => {});
    }
  });
});
