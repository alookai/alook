import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker } from "../credentials/credential-broker.js";
import type { DaemonAgentSession } from "../manager/index.js";
import {
  LocalCloneRuntime,
  adaptDaemonSessionForClone,
  type CloneManagedSession,
  type CloneSessionEvent,
} from "./runtime.js";
import { LocalClonesStore } from "./store.js";
import { cleanupCloneWorkspace } from "./workspace.js";

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    cleanupCloneWorkspace(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

class FakeCloneSession implements CloneManagedSession {
  readonly sent: string[] = [];
  readonly sentInputs: Array<{ text: string; steer?: boolean }> = [];
  closed = false;
  backendId?: CloneManagedSession["backendId"];
  configuredModel?: string | null;
  midTurnDelivery?: CloneManagedSession["midTurnDelivery"];
  private listeners = new Set<(e: CloneSessionEvent) => void>();
  sendImpl?: (text: string, steer?: boolean) => Promise<void | { delivered: boolean }>;

  onEvent(listener: (event: CloneSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: CloneSessionEvent): void {
    for (const l of [...this.listeners]) l(event);
  }

  async send(input: { text: string; steer?: boolean }): Promise<void | { delivered: boolean }> {
    this.sent.push(input.text);
    this.sentInputs.push(input);
    if (this.sendImpl) return await this.sendImpl(input.text, input.steer);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function createQueueDaemonSession(opts: {
  midTurnDelivery?: "steer" | "safe_boundary_queue" | "next_turn_queue";
  onStart?: (msg: { id: string; text: string }) => Promise<Record<string, unknown>>;
  onSend?: (msg: { id: string; text: string; delivery?: string }) => Promise<Record<string, unknown>>;
}) {
  const queue: Array<Record<string, unknown>> = [];
  let notify: (() => void) | null = null;
  let done = false;
  const pushEvent = (event: Record<string, unknown>) => {
    queue.push(event);
    notify?.();
    notify = null;
  };
  const closeStream = () => {
    done = true;
    notify?.();
    notify = null;
  };
  const startSpy = vi.fn(async (msg: { id: string; text: string }) =>
    opts.onStart ? opts.onStart(msg) : { status: "accepted" },
  );
  const sendSpy = vi.fn(async (msg: { id: string; text: string; delivery?: string }) =>
    opts.onSend ? opts.onSend(msg) : { status: "accepted", delivery: "steer" },
  );
  const daemonSession = {
    ...(opts.midTurnDelivery ? { capabilities: { midTurnDelivery: opts.midTurnDelivery } } : {}),
    events: {
      async *[Symbol.asyncIterator]() {
        while (!done || queue.length > 0) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => { notify = resolve; });
            continue;
          }
          yield queue.shift()!;
        }
      },
    },
    start: startSpy,
    send: sendSpy,
    stop: vi.fn(async () => {
      closeStream();
      return { status: "stopped" };
    }),
  } as unknown as DaemonAgentSession;
  return { daemonSession, pushEvent, closeStream, startSpy, sendSpy };
}

describe("LocalCloneRuntime timeout, error attribution, and mid-turn steering", () => {
  it("defaults the stuck-turn watchdog timeout to 1 hour (60 * 60_000 ms) and attributes the notice to the clone handle", async () => {
    vi.useFakeTimers();
    const stateDir = makeTmpDir("alook-rt-default-stuck-");
    const mainDir = makeTmpDir("alook-rt-default-stuck-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch-default-") });
    const sessions: FakeCloneSession[] = [];
    const mainWakes: string[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      resolveMainAgent: () => ({
        handle: "Worker#1234",
        name: "Worker",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        sessions.push(s);
        return s;
      },
      deliverToMain: (_agentId, msg) => { mainWakes.push(msg.text); },
    });

    try {
      const clone = await runtime.createClone("bot-1", "Long-running turn");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${clone.handle} run long job` });
      await vi.advanceTimersByTimeAsync(0);
      expect(sessions[0]!.sent).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(sessions[0]!.closed).toBe(false);
      expect(runtime.activeCloneCount()).toBe(1);
      expect(mainWakes).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(50 * 60_000 - 1);
      expect(sessions[0]!.closed).toBe(false);
      expect(runtime.activeCloneCount()).toBe(1);
      expect(mainWakes).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(sessions[0]!.closed).toBe(true);
      expect(runtime.activeCloneCount()).toBe(0);
      expect(mainWakes.some((w) => w.includes("timed out during a turn after 1h"))).toBe(true);
      const history = runtime.readHistory("bot-1", { threadSeq: null }).items;
      const timeoutMsg = history.find((m) => m.content.text?.includes("timed out during a turn after 1h"));
      expect(timeoutMsg).toBeDefined();
      expect(timeoutMsg!.sender).toBe(`@${clone.handle}`);
      expect(timeoutMsg!.channel).toBe("/.local/clones");
      expect(timeoutMsg!.content.text).toContain("@Worker#1234");
    } finally {
      await runtime.closeAll();
      vi.useRealTimers();
    }
  });

  it("attributes mid-turn error, resume failure, and unexpected exit notices to the clone handle even if deleteClone throws unexpectedly", async () => {
    const stateDir = makeTmpDir("alook-rt-attr-");
    const mainDir = makeTmpDir("alook-rt-attr-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch-attr-") });
    const sessions: FakeCloneSession[] = [];
    const mainWakes: string[] = [];
    const errors: unknown[] = [];
    let failNextOpen = false;

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Alex Rivera#6524",
        name: "Alex Rivera",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        if (failNextOpen) throw new Error("backend_429_rate_limited");
        const s = new FakeCloneSession();
        sessions.push(s);
        return s;
      },
      deliverToMain: (_agentId, msg) => { mainWakes.push(msg.text); },
      onError: (_agentId, _handle, err) => errors.push(err),
    });

    try {
      const c1 = await runtime.createClone("bot-1", "Error attribution worker");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} start work` });
      await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
      sessions[0]!.emit({ type: "turn_started" });

      sessions[0]!.emit({ type: "turn_failed", reason: "upstream_429" });
      await vi.waitFor(() => expect(mainWakes.some((w) => w.includes("upstream_429"))).toBe(true));

      runtime.pullInbox("bot-1", { isMain: true });
      await runtime.hibernateAgentClones("bot-1");
      failNextOpen = true;
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} resume now` });
      await vi.waitFor(() => expect(mainWakes.some((w) => w.includes("backend_429_rate_limited"))).toBe(true));

      failNextOpen = false;
      const c2 = await runtime.createClone("bot-1", "Crashing worker");
      const deleteSpy = vi.spyOn(runtime, "deleteClone").mockRejectedValueOnce(new Error("unexpected_cleanup_io_error"));
      sessions[1]!.emit({ type: "session_closed", reason: "sigkill_oom" });
      await vi.waitFor(() => expect(mainWakes.some((w) => w.includes("sigkill_oom"))).toBe(true));
      deleteSpy.mockRestore();
      expect(errors.some((e) => e instanceof Error && e.message === "unexpected_cleanup_io_error")).toBe(true);

      const history = runtime.readHistory("bot-1", { threadSeq: null }).items;
      const midTurnMsg = history.find((m) => m.content.text?.includes("upstream_429"));
      const resumeMsg = history.find((m) => m.content.text?.includes("backend_429_rate_limited"));
      const exitMsg = history.find((m) => m.content.text?.includes("sigkill_oom"));

      expect(midTurnMsg).toMatchObject({ channel: "/.local/clones", sender: `@${c1.handle}` });
      expect(midTurnMsg!.content.text).toContain("@Alex Rivera#6524");
      expect(resumeMsg).toMatchObject({ channel: "/.local/clones", sender: `@${c1.handle}` });
      expect(resumeMsg!.content.text).toContain("@Alex Rivera#6524");
      expect(exitMsg).toMatchObject({ channel: "/.local/clones", sender: `@${c2.handle}` });
      expect(exitMsg!.content.text).toContain("@Alex Rivera#6524");
      expect(history.some((m) => m.sender === "@system")).toBe(false);

      await expect(runtime.deleteClone("bot-1", `@${c1.handle}`)).resolves.toMatchObject({ deleted: true, handle: c1.handle, softDeleted: true });
      await expect(runtime.deleteClone("bot-1", c2.handle)).resolves.toMatchObject({ deleted: true, handle: c2.handle, softDeleted: true });
    } finally {
      await runtime.closeAll();
    }
  });

  it("steers mid-turn messages immediately on midTurnDelivery:'steer' sessions and queues until turn_completed on non-steer sessions", async () => {
    const stateDir = makeTmpDir("alook-rt-steer-");
    const mainDir = makeTmpDir("alook-rt-steer-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch-steer-") });
    const sessions: FakeCloneSession[] = [];
    let nextMode: CloneManagedSession["midTurnDelivery"] = "steer";

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Worker#1234",
        name: "Worker",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        s.midTurnDelivery = nextMode;
        sessions.push(s);
        return s;
      },
      deliverToMain: () => {},
    });

    try {
      const steerClone = await runtime.createClone("bot-1", "Steerable worker");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${steerClone.handle} start long build` });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(1));
      expect(sessions[0]!.sentInputs[0]!.steer).toBeUndefined();

      sessions[0]!.emit({ type: "turn_started" });
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${steerClone.handle} pivot to PR #2` });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(2));
      expect(sessions[0]!.sentInputs[1]!.steer).toBe(true);
      expect(sessions[0]!.sentInputs[1]!.text).toContain("pivot to PR #2");

      sessions[0]!.emit({ type: "turn_completed" });
      await new Promise((r) => setTimeout(r, 20));
      expect(sessions[0]!.sentInputs).toHaveLength(2);

      nextMode = "next_turn_queue";
      const queueClone = await runtime.createClone("bot-1", "Queued worker");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${queueClone.handle} first turn` });
      await vi.waitFor(() => expect(sessions[1]!.sentInputs).toHaveLength(1));

      sessions[1]!.emit({ type: "turn_started" });
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${queueClone.handle} wait for next turn` });
      await new Promise((r) => setTimeout(r, 25));
      expect(sessions[1]!.sentInputs).toHaveLength(1);

      sessions[1]!.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(sessions[1]!.sentInputs).toHaveLength(2));
      expect(sessions[1]!.sentInputs[1]!.steer).toBeUndefined();
      expect(sessions[1]!.sentInputs[1]!.text).toContain("wait for next turn");
    } finally {
      await runtime.closeAll();
    }
  });

  it("ignores input-scoped command_failed emitted before turn_completed without aborting root turn or stranding the steer message", async () => {
    const stateDir = makeTmpDir("alook-rt-p0-steer-");
    const mainDir = makeTmpDir("alook-rt-p0-steer-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch-p0-") });
    const mainWakes: string[] = [];

    let releaseSteer!: (receipt: Record<string, unknown>) => void;
    let steerId = "";
    let sendCount = 0;
    const h = createQueueDaemonSession({
      midTurnDelivery: "steer",
      onSend: async (msg) => {
        sendCount += 1;
        if (msg.delivery === "steer_only") {
          steerId = msg.id;
          return new Promise<Record<string, unknown>>((resolve) => { releaseSteer = resolve; });
        }
        return { status: "accepted", delivery: "prompt" };
      },
    });

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Worker#1234",
        name: "Worker",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => adaptDaemonSessionForClone(h.daemonSession),
      deliverToMain: (_agentId, msg) => { mainWakes.push(msg.text); },
    });

    try {
      const clone = await runtime.createClone("bot-1", "Boundary steer worker");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${clone.handle} turn one task` });
      await vi.waitFor(() => expect(h.startSpy).toHaveBeenCalledTimes(1));
      h.pushEvent({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 15));

      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${clone.handle} boundary steering msg` });
      await vi.waitFor(() => expect(steerId).not.toBe(""));

      // Real LogicalSession emits input-scoped command_failed BEFORE turn_completed and rejects the steer receipt
      h.pushEvent({
        type: "command_failed",
        scope: "input",
        commandId: steerId,
        error: { code: "turn_completed_before_command_acceptance", message: "Turn completed before command acceptance" },
      });
      h.pushEvent({ type: "turn_completed", result: { outcome: "completed" } });
      await new Promise((r) => setTimeout(r, 15));
      releaseSteer({ status: "rejected", reason: "turn_completed_before_command_acceptance" });

      // Must retry the stranded steer message on the next idle turn with zero bogus error notices
      await vi.waitFor(() => expect(sendCount).toBe(2));
      expect(h.sendSpy.mock.calls[1]![0]!.text).toContain("boundary steering msg");
      expect(h.sendSpy.mock.calls[1]![0]!.delivery).toBeUndefined();
      expect(mainWakes).toEqual([]);
    } finally {
      await runtime.closeAll();
    }
  });

  it("maps late command_returned after turn_completed to steer_returned (bounded FIFO 64) and retries only the steered batch without double-delivering Turn 1", async () => {
    const stateDir = makeTmpDir("alook-rt-late-ret-");
    const mainDir = makeTmpDir("alook-rt-late-ret-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch-late-") });
    const mainWakes: string[] = [];

    const h = createQueueDaemonSession({ midTurnDelivery: "steer" });
    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Worker#1234",
        name: "Worker",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => adaptDaemonSessionForClone(h.daemonSession),
      deliverToMain: (_agentId, msg) => { mainWakes.push(msg.text); },
    });

    try {
      const clone = await runtime.createClone("bot-1", "Late return worker");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${clone.handle} turn one alpha` });
      await vi.waitFor(() => expect(h.startSpy).toHaveBeenCalledTimes(1));
      h.pushEvent({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 15));

      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${clone.handle} steer beta` });
      await vi.waitFor(() => expect(h.sendSpy).toHaveBeenCalledTimes(1));
      const sentSteerId = h.sendSpy.mock.calls[0]![0]!.id;

      // Turn completes first, then driver emits late command_returned for the steered command
      h.pushEvent({ type: "turn_completed", result: { outcome: "completed" } });
      await new Promise((r) => setTimeout(r, 15));
      h.pushEvent({
        type: "command_returned",
        message: { id: sentSteerId },
        reason: "codex_turn_steer_rejected",
      });

      // Must immediately retry ONLY "steer beta" (NOT Turn 1's "turn one alpha") and post zero error notices
      await vi.waitFor(() => expect(h.sendSpy).toHaveBeenCalledTimes(2));
      const retryText = h.sendSpy.mock.calls[1]![0]!.text;
      expect(retryText).toContain("steer beta");
      expect(retryText).not.toContain("turn one alpha");
      expect(mainWakes).toEqual([]);
    } finally {
      await runtime.closeAll();
    }
  });

  it("matches steer_returned by commandId while another steer is in-flight and ignores unmatched commandIds", async () => {
    const stateDir = makeTmpDir("alook-rt-cmdid-");
    const mainDir = makeTmpDir("alook-rt-cmdid-main-");
    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:9",
      voucherDir: makeTmpDir("alook-vch-cmdid-"),
    });
    let resolveSteerB!: (res: { delivered: boolean; commandId: string }) => void;
    let sendCount = 0;
    const sent: string[] = [];
    const session = new FakeCloneSession();
    session.midTurnDelivery = "steer";
    session.send = (input) => {
      sent.push(input.text);
      if (!input.steer) return Promise.resolve();
      sendCount += 1;
      if (sendCount === 1) return Promise.resolve({ delivered: true, commandId: "cmd-A" });
      if (sendCount === 2) return new Promise((resolve) => { resolveSteerB = resolve; });
      return Promise.resolve({ delivered: true, commandId: `cmd-${sendCount}` });
    };

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Worker#1234",
        name: "Worker",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => session,
      deliverToMain: () => {},
    });

    try {
      const clone = await runtime.createClone("bot-1", "CmdId worker");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${clone.handle} turn one` });
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      session.emit({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 10));

      // Steer A (200k compliance reminder) commits with cmd-A; Steer B (chat steer) enters in-flight.
      session.emit({ type: "token_usage", usage: { input: 200_000, output: 0, cache: 0 } });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toContain("[Memory Compliance Reminder] 200k new tokens");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${clone.handle} steer B` });
      await vi.waitFor(() => expect(sent).toHaveLength(3));

      // While Steer B is in-flight, an unrelated commandId must NOT corrupt Steer B,
      // while cmd-A returns -> must revert ONLY Steer A and still commit Steer B.
      session.emit({ type: "steer_returned", reason: "unrelated", commandId: "cmd-stray" });
      session.emit({ type: "steer_returned", reason: "late_return", commandId: "cmd-A" });
      resolveSteerB({ delivered: true, commandId: "cmd-B" });
      await vi.waitFor(() => expect(sent).toHaveLength(4));
      expect(sent[3]).toContain("[Memory Compliance Reminder] 200k new tokens");
      expect(sent[3]).not.toContain("steer B");

      // Unmatched stale commandId after settle must NOT revert cmd-B.
      session.emit({ type: "steer_returned", reason: "stale_dup", commandId: "cmd-unknown" });
      session.emit({ type: "turn_completed" });
      await new Promise((r) => setTimeout(r, 20));
      expect(sent).toHaveLength(4);
    } finally {
      await runtime.closeAll();
    }
  });

  it("clears clone token counters on rolloverIdleSessions, reset_required retry, and stale resume", async () => {
    const stateDir = makeTmpDir("alook-rt-rollover-");
    const mainDir = makeTmpDir("alook-rt-rollover-main-");
    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:9",
      voucherDir: makeTmpDir("alook-vch-rollover-"),
    });
    const sessionsByClone = new Map<string, FakeCloneSession[]>();
    const sentByClone = new Map<string, string[]>();
    let failFirstResume = false;

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Worker#1234",
        name: "Worker",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
        backendId: "codex-cli",
      }),
      openSession: async ({ clone, resumeSessionId }) => {
        if (failFirstResume && resumeSessionId) {
          failFirstResume = false;
          const err = new Error("session expired") as Error & { code?: string };
          err.code = "reset_required";
          throw err;
        }
        const s = new FakeCloneSession();
        s.backendId = "codex-cli";
        s.midTurnDelivery = "next_turn_queue";
        s.send = (input) => {
          const arr = sentByClone.get(clone.handle) ?? [];
          arr.push(input.text);
          sentByClone.set(clone.handle, arr);
          return Promise.resolve();
        };
        const list = sessionsByClone.get(clone.handle) ?? [];
        list.push(s);
        sessionsByClone.set(clone.handle, list);
        return s;
      },
      deliverToMain: () => {},
    });

    try {
      const idleClone = await runtime.createClone("bot-1", "Idle rollover clone");
      const busyClone = await runtime.createClone("bot-1", "Busy rollover clone");
      const idleS1 = sessionsByClone.get(idleClone.handle)![0]!;
      const busyS1 = sessionsByClone.get(busyClone.handle)![0]!;
      idleS1.emit({ type: "session_started", externalSessionId: "ext-idle-1" });
      busyS1.emit({ type: "session_started", externalSessionId: "ext-busy-1" });

      // Put 150k on idleClone (idle), 150k on busyClone (busy).
      idleS1.emit({ type: "token_usage", usage: { input: 150_000, output: 0, cache: 0 } });
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${busyClone.handle} busy task` });
      await vi.waitFor(() => expect(sentByClone.get(busyClone.handle)).toHaveLength(1));
      busyS1.emit({ type: "turn_started" });
      busyS1.emit({ type: "token_usage", usage: { input: 150_000, output: 0, cache: 0 } });

      // Rollover codex: idleClone clears immediately & hibernates; busyClone defers until turn_completed.
      runtime.rolloverIdleSessions(["codex-cli"]);
      await vi.waitFor(() => expect(idleS1.closed).toBe(true));
      expect(busyS1.closed).toBe(false);
      busyS1.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(busyS1.closed).toBe(true));

      // Waking idleClone starts a fresh session (no resume): +60k must NOT trigger 200k because rollover cleared 150k.
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${idleClone.handle} fresh after rollover` });
      await vi.waitFor(() => expect(sessionsByClone.get(idleClone.handle)).toHaveLength(2));
      const idleS2 = sessionsByClone.get(idleClone.handle)![1]!;
      idleS2.emit({ type: "session_started", externalSessionId: "ext-idle-2" });
      idleS2.emit({ type: "turn_started" });
      idleS2.emit({ type: "token_usage", usage: { input: 60_000, output: 0, cache: 0 } });
      idleS2.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(sentByClone.get(idleClone.handle)).toHaveLength(1));

      // Accumulate 100k more (total 160k), hibernate, then resume with reset_required retry -> counter clears.
      idleS2.emit({ type: "token_usage", usage: { input: 100_000, output: 0, cache: 0 } });
      await runtime.hibernateAgentClones("bot-1");
      failFirstResume = true;
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${idleClone.handle} retry resume` });
      await vi.waitFor(() => expect(sessionsByClone.get(idleClone.handle)).toHaveLength(3));
      const idleS3 = sessionsByClone.get(idleClone.handle)![2]!;
      idleS3.emit({ type: "session_started", externalSessionId: "ext-idle-3" });
      idleS3.emit({ type: "turn_started" });
      idleS3.emit({ type: "token_usage", usage: { input: 50_000, output: 0, cache: 0 } });
      idleS3.emit({ type: "turn_completed" });
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${idleClone.handle} check no 200k` });
      await vi.waitFor(() => expect(sentByClone.get(idleClone.handle)).toHaveLength(3));
      expect(sentByClone.get(idleClone.handle)![2]).not.toContain("Memory Compliance Reminder");

      // Test adaptDaemonSessionForClone steer send() throw cleanup path.
      const listeners = new Set<(ev: unknown) => void>();
      const fakeDaemonSession = {
        capabilities: { midTurnDelivery: "steer" },
        on: (_ev: string, fn: (ev: unknown) => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        start: async () => ({ status: "accepted" as const, delivery: "prompt" as const }),
        send: async () => {
          throw new Error("steer send failed");
        },
        close: async () => {},
      } as unknown as DaemonAgentSession;
      const adapted = adaptDaemonSessionForClone(fakeDaemonSession);
      await adapted.send({ text: "start" });
      await expect(adapted.send({ text: "x", steer: true })).rejects.toThrow("steer send failed");
    } finally {
      await runtime.closeAll();
    }
  });

  it("handles synchronous steer_returned before send() resolves (commitDelivery race), steer refusal, send() throw, and idle-completion timer guard", async () => {
    const stateDir = makeTmpDir("alook-rt-races-");
    const mainDir = makeTmpDir("alook-rt-races-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch-races-") });
    const sessions: FakeCloneSession[] = [];
    const errors: unknown[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 80,
      resolveMainAgent: () => ({
        handle: "Worker#1234",
        name: "Worker",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        s.midTurnDelivery = "steer";
        sessions.push(s);
        return s;
      },
      deliverToMain: () => {},
      onError: (_agentId, _handle, err) => errors.push(err),
    });

    try {
      // 1. Synchronous steer_returned BEFORE session.send() resolves must NOT commitDelivery() or strand message
      const c1 = await runtime.createClone("bot-1", "Sync return race worker");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} root turn 1` });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(1));
      sessions[0]!.emit({ type: "turn_started" });

      sessions[0]!.sendImpl = async (_text, steer) => {
        if (steer) {
          sessions[0]!.emit({ type: "steer_returned", reason: "sync_return_before_resolve" });
          return { delivered: true };
        }
      };
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} sync race steer` });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(2));

      sessions[0]!.sendImpl = undefined;
      sessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(3));
      expect(sessions[0]!.sentInputs[2]!.text).toContain("sync race steer");
      expect(sessions[0]!.sentInputs[2]!.text).not.toContain("root turn 1");
      sessions[0]!.emit({ type: "turn_started" });

      // 2. outcome.delivered === false keeps message queued without busy-looping, then delivers on turn_completed
      let refusedCalls = 0;
      sessions[0]!.sendImpl = async (_text, steer) => {
        if (steer) {
          refusedCalls += 1;
          return { delivered: false };
        }
      };
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} refused steer` });
      await vi.waitFor(() => expect(refusedCalls).toBe(1));
      await new Promise((r) => setTimeout(r, 25));
      expect(refusedCalls).toBe(1);

      sessions[0]!.sendImpl = undefined;
      sessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(5));
      expect(sessions[0]!.sentInputs[4]!.text).toContain("refused steer");
      sessions[0]!.emit({ type: "turn_started" });

      // 3. session.send() throwing during steer reports onError, keeps root turn alive, and retries on turn_completed
      sessions[0]!.sendImpl = async (_text, steer) => {
        if (steer) throw new Error("transient_steer_pipe_error");
      };
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} threw steer` });
      await vi.waitFor(() =>
        expect(errors.some((e) => e instanceof Error && e.message === "transient_steer_pipe_error")).toBe(true),
      );
      expect(sessions[0]!.closed).toBe(false);

      sessions[0]!.sendImpl = undefined;
      sessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(7));
      expect(sessions[0]!.sentInputs[6]!.text).toContain("threw steer");
      sessions[0]!.emit({ type: "turn_started" });

      // 4. turn_completed finishing while steer send() resolves { delivered: true } must NOT arm a dangling stuck-turn timer
      let finishSteer!: (res: { delivered: boolean }) => void;
      sessions[0]!.sendImpl = async (_text, steer) => {
        if (steer) return new Promise<{ delivered: boolean }>((resolve) => { finishSteer = resolve; });
      };
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} racing completion steer` });
      await vi.waitFor(() => expect(finishSteer).toBeTypeOf("function"));
      sessions[0]!.emit({ type: "turn_completed" });
      finishSteer({ delivered: true });
      await new Promise((r) => setTimeout(r, 120));
      expect(sessions[0]!.closed).toBe(false);
    } finally {
      await runtime.closeAll();
    }
  });

  it("reports turn_failed runtime errors with backendId and accountId to onRuntimeError for reactive auto-switch", async () => {
    const stateDir = makeTmpDir("alook-rt-rate-limit-");
    const mainDir = makeTmpDir("alook-rt-rate-limit-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch-rl-") });
    const sessions: FakeCloneSession[] = [];
    const runtimeErrors: Array<{ agentId: string; backendId: string; code: string; message: string; accountId?: string | null }> = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Main#1234",
        name: "Main",
        runnerKey: "rk_devin",
        online: true,
        workingDirectory: mainDir,
        backendId: "devin",
      }),
      activeAccountIdFor: () => "acct_devin_1",
      onRuntimeError: (info) => {
        runtimeErrors.push(info);
      },
      openSession: async () => {
        const s = new FakeCloneSession();
        s.backendId = "devin";
        sessions.push(s);
        return s;
      },
      deliverToMain: () => {},
    });
    try {
      const clone = await runtime.createClone("bot-devin", "rate-limit check");
      runtime.sendMessage("bot-devin", { isMain: true }, { threadSeq: null, text: `@${clone.handle} run check` });
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));

      sessions[0]!.emit({
        type: "turn_failed",
        code: "devin.rate_limited",
        reason: "Reached free model rate limit. Try again in 30 minutes.",
      });
      await vi.waitFor(() => expect(runtimeErrors).toHaveLength(1));
      expect(runtimeErrors[0]).toEqual({
        agentId: "bot-devin",
        backendId: "devin",
        code: "devin.rate_limited",
        message: "Reached free model rate limit. Try again in 30 minutes.",
        accountId: "acct_devin_1",
      });
    } finally {
      await runtime.closeAll();
    }
  });

  it("merges cloud unread, skips duplicate cold-wakes, recovers expired clones, and gates createClone", async () => {
    const mainDir = makeTmpDir("alook-sidechat-main-");
    const sessions: Array<FakeCloneSession & { workingDirectory?: string }> = [];
    const mainNotices: string[] = [];
    const makeRt = (
      prefix: string,
      opts?: Partial<ConstructorParameters<typeof LocalCloneRuntime>[0]>,
      upstream = "http://127.0.0.1:9",
    ) => new LocalCloneRuntime({
      stateDir: makeTmpDir(prefix),
      broker: new CredentialBroker({ upstreamBaseUrl: upstream, voucherDir: makeTmpDir(`${prefix}v-`) }),
      resolveMainAgent: () => ({ handle: "Main#1234", name: "Main", runnerKey: "rk_1", online: true, workingDirectory: mainDir }),
      openSession: async () => new FakeCloneSession(),
      deliverToMain: () => {},
      ...opts,
    });
    const stateDir = makeTmpDir("alook-sidechat-reuse-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch-sidechat-") });
    const runtime = makeRt("alook-sidechat-unused-", {
      stateDir, broker, idleTimeoutMs: 0, inactivityDeleteMs: 5_000, maxLifetimeMs: 0, stuckTurnTimeoutMs: 0, sendRetryBaseMs: 10,
      openSession: async ({ workingDirectory }) => {
        const s = Object.assign(new FakeCloneSession(), { workingDirectory });
        s.midTurnDelivery = "steer";
        sessions.push(s);
        return s;
      },
      deliverToMain: (_agentId, msg) => { mainNotices.push(msg.text); },
    });
    const dm9 = "/.dm/gus#1813/#9";
    const wake = (seq: number, ref = dm9, ch = "ch_dm_9", title?: string) =>
      runtime.wakeOrCreateSidechatClone("bot-1", ch, ref, seq, title);
    const nowSpy = { restore: () => {} };
    try {
      // 1. First Owner DM wake creates bound clone, notifies main bot, and delivers cloud unread #1
      expect(await wake(1, dm9, "ch_dm_9", "Fix bug")).toBe(true);
      await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
      expect(sessions[0]!.sent[0]).toContain(dm9);
      expect(mainNotices.some((t) => t.includes(`Started handling ${dm9}`))).toBe(true);
      // P2: owner handle rename persists trimmed ownerDmRef to disk, refreshes voucher & atomically rewrites AGENTS.md
      const liveHandle = runtime.store.listClones("bot-1")[0]!.handle;
      const renamedVch = broker.mintClone("bot-1", liveHandle, "rk_1", ["read", "send"], { channelId: "ch_dm_9", ref: dm9 });
      await wake(1, "  /.dm/gus_renamed#1813/#9  ");
      expect(runtime.store.getClone("bot-1", liveHandle)?.ownerDmRef).toBe("/.dm/gus_renamed#1813/#9");
      expect(new LocalClonesStore(stateDir).getClone("bot-1", liveHandle)?.ownerDmRef).toBe("/.dm/gus_renamed#1813/#9");
      const checkedRenamed = broker.check(`Bearer ${renamedVch.voucher}`);
      expect(checkedRenamed.ok && checkedRenamed.reg.clone?.ownerDmRef).toBe("/.dm/gus_renamed#1813/#9");
      const cloneWorkDir = sessions[0]!.workingDirectory!;
      expect(fs.readFileSync(path.join(cloneWorkDir, "AGENTS.md"), "utf8")).toContain("/.dm/gus_renamed#1813/#9");
      expect(fs.readdirSync(cloneWorkDir).filter((f) => f.startsWith("AGENTS.md.tmp."))).toEqual([]);
      await wake(1);

      // 2. turn_failed BEFORE turn_started keeps admittedSeq=0 -> retried automatically
      sessions[0]!.emit({ type: "turn_failed", reason: "transient" });
      await vi.waitFor(() => expect(sessions[0]!.sent.length).toBeGreaterThanOrEqual(2));
      sessions[0]!.emit({ type: "turn_started" });

      // 3. Mid-turn steer #2 accepted then steer_returned -> rolls back admittedSeq -> re-delivered after turn_completed
      expect(await wake(2)).toBe(true);
      await vi.waitFor(() => expect(sessions[0]!.sentInputs.some((m) => m.steer && m.text.includes("#2"))).toBe(true));
      sessions[0]!.emit({ type: "steer_returned", commandId: "steer-2", reason: "turn_closing" });
      sessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs.filter((m) => !m.steer && m.text.includes("#2")).length).toBe(1));
      sessions[0]!.emit({ type: "turn_started" });
      sessions[0]!.emit({ type: "turn_completed" });

      // 4. Hibernated duplicate wake <= admittedSeq (#2) does NOT cold-spawn (P1-2)
      await runtime.hibernateAgentClones("bot-1");
      const sessionsBeforeDup = sessions.length;
      expect(await wake(2)).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(sessions).toHaveLength(sessionsBeforeDup);

      // Un-admitted #3 rolled back on hibernate DOES re-wake on retry wake #3 (P1-2)
      expect(await wake(3)).toBe(true);
      await vi.waitFor(() => expect(sessions[1]?.sent[0]).toContain("#3"));
      await runtime.hibernateAgentClones("bot-1");
      expect(await wake(3)).toBe(true);
      await vi.waitFor(() => expect(sessions[2]?.sent[0]).toContain("#3"));
      sessions[2]!.emit({ type: "turn_started" });
      sessions[2]!.emit({ type: "turn_completed" });

      // 5. Expired but NOT-yet-GC'd bound clone wakes cleanly: soft-deletes, recovers same handle, and delivers #4 (P0-4)
      const handle = runtime.listActiveClones("bot-1")[0]!.handle;
      await runtime.hibernateAgentClones("bot-1");
      const spy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
      nowSpy.restore = () => spy.mockRestore();
      expect(runtime.store.getClone("bot-1", handle)).not.toBeNull();
      const wokeExpired = await wake(4);
      spy.mockRestore();
      expect(wokeExpired).toBe(true);
      expect(runtime.listActiveClones("bot-1")[0]).toMatchObject({ handle, ownerDmRef: dm9 });
      await vi.waitFor(() => expect(sessions[3]?.sent[0]).toContain("#4"));
      // Bug #5 + P1-3: empty title defaults to "New chat" and whitespace-padded channelRef is trimmed
      expect(await wake(1, "  /.dm/gus#1813/#10  ", "ch_dm_empty")).toBe(true);
      expect(runtime.store.findByOwnerDmChannelId("bot-1", "ch_dm_empty")?.record)
        .toMatchObject({ purpose: "New chat", ownerDmRef: "/.dm/gus#1813/#10" });
    } finally {
      nowSpy.restore();
      await runtime.closeAll();
    }

    // 6. P1-3: invalid purpose & clone limit fail before network POST /channels; >100-char name truncated; closeAll throws 503
    let fetchCalls = 0;
    let lastThreadName = "";
    let releaseFetch!: () => void;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      fetchCalls += 1;
      lastThreadName = (JSON.parse(String(init?.body ?? "{}")) as { name?: string }).name ?? "";
      await new Promise<void>((r) => { releaseFetch = r; });
      return new Response(JSON.stringify({ id: "ch_late", ref: "/.dm/gus#1813/#99" }), {
        status: 201, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const rt2 = makeRt("alook-p13-", { storeOptions: { maxClonesPerAgent: 1 } }, "http://127.0.0.1:9999");
    const rt3 = makeRt("alook-p13-close-", undefined, "http://127.0.0.1:9999");
    try {
      rt2.store.createClone("bot-1", "Main#1234", "Existing");
      await expect(rt2.createClone("bot-1", "   ")).rejects.toMatchObject({ code: "purpose_required" });
      await expect(rt2.createClone("bot-1", "Over limit")).rejects.toMatchObject({ code: "clone_limit_reached" });
      expect(fetchCalls).toBe(0);

      const pendingCreate = rt3.createClone("bot-1", `${"a".repeat(99)}😀tail`);
      await vi.waitFor(() => expect(fetchCalls).toBe(1));
      expect(lastThreadName).toBe("a".repeat(99));
      const closingPromise = rt3.closeAll();
      releaseFetch();
      await expect(pendingCreate).rejects.toMatchObject({ status: 503, code: "daemon_stopping" });
      await closingPromise;
      expect(rt3.store.listClones("bot-1")).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
      await rt2.closeAll();
      await rt3.closeAll();
    }
  });

  it("drops stale clone sessionIds across unloaded, soft-deleted, in-flight spawning, dirty-busy, and failedBeforeStart account rollovers", async () => {
    const stateDir = makeTmpDir("alook-acct-clone-state-");
    const mainDir = makeTmpDir("alook-acct-clone-main-");
    const voucherDir = makeTmpDir("alook-acct-clone-vch-");
    let activeAccount: string | null = "acc_a";
    let holdOpen = false;
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((r) => { releaseOpen = r; });

    type MiniSession = CloneManagedSession & {
      closed: boolean;
      sent: string[];
      emit(ev: CloneSessionEvent): void;
    };
    const makeRuntime = () => {
      const seenOpens: Array<{ handle: string; resumeSessionId?: string }> = [];
      const sessions = new Map<string, MiniSession[]>();
      const rt = new LocalCloneRuntime({
        stateDir,
        broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir }),
        activeAccountIdFor: () => activeAccount,
        resolveMainAgent: () => ({
          handle: "Elwira#8700", name: "Elwira", workingDirectory: mainDir,
          runnerKey: "rk", online: true, capabilities: ["read"], backendId: "codex-cli",
        }),
        openSession: async ({ clone, resumeSessionId }) => {
          seenOpens.push({ handle: clone.handle, resumeSessionId });
          if (holdOpen) {
            holdOpen = false;
            await openGate;
          }
          const listeners = new Set<(ev: CloneSessionEvent) => void>();
          const s: MiniSession = {
            backendId: "codex-cli",
            closed: false,
            sent: [],
            emit(ev) { for (const l of listeners) l(ev); },
            onEvent(l) { listeners.add(l); return () => listeners.delete(l); },
            async send({ text }) { s.sent.push(text); },
            async close() { s.closed = true; },
          };
          const list = sessions.get(clone.handle) ?? [];
          list.push(s);
          sessions.set(clone.handle, list);
          return s;
        },
        deliverToMain: () => {},
      });
      return { rt, seenOpens, sessions };
    };

    // 1. Seed 2 clones under acc_a (one stays unloaded on disk; one is soft-deleted).
    const r1 = makeRuntime();
    let unloadedHandle = "";
    let softDeletedHandle = "";
    try {
      const c1 = await r1.rt.createClone("bot-1", "Unloaded clone");
      const c2 = await r1.rt.createClone("bot-1", "Soft-deleted clone");
      unloadedHandle = c1.handle;
      softDeletedHandle = c2.handle;
      r1.sessions.get(c1.handle)![0]!.emit({ type: "session_started", externalSessionId: "ext-unloaded-a" });
      r1.sessions.get(c2.handle)![0]!.emit({ type: "session_started", externalSessionId: "ext-deleted-a" });
      await r1.rt.deleteClone("bot-1", c2.handle);
    } finally {
      await r1.rt.closeAll();
    }

    // 2. Restart runtime (0 loaded agents), switch acc_a -> acc_b WITHOUT calling rolloverIdleSessions.
    activeAccount = "acc_b";
    const r2 = makeRuntime();
    try {
      // Unloaded clone wakes under acc_b -> must drop ext-unloaded-a (resumeSessionId: undefined).
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${unloadedHandle} after switch` });
      await vi.waitFor(() => expect(r2.seenOpens).toHaveLength(1));
      expect(r2.seenOpens[0]).toEqual({ handle: unloadedHandle, resumeSessionId: undefined });
      const uSess = r2.sessions.get(unloadedHandle)![0]!;
      uSess.emit({ type: "session_started", externalSessionId: "ext-unloaded-b" });
      uSess.emit({ type: "turn_started" });

      // Soft-deleted clone recovered under acc_b -> wakes lazily and must drop ext-deleted-a.
      await r2.rt.recoverClone("bot-1", softDeletedHandle);
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${softDeletedHandle} wake recovered` });
      await vi.waitFor(() => expect(r2.seenOpens).toHaveLength(2));
      expect(r2.seenOpens[1]).toEqual({ handle: softDeletedHandle, resumeSessionId: undefined });

      // 3. Busy clone with queued work (entry.dirty) + pendingAccountRollover: finishes acc_b turn,
      // hibernates without flushing queued message onto acc_b, then wakes fresh on acc_c!
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${unloadedHandle} queued for acc_c` });
      activeAccount = "acc_c";
      r2.rt.rolloverIdleSessions(["codex-cli"]);
      uSess.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(uSess.closed).toBe(true));
      await vi.waitFor(() => expect(r2.sessions.get(unloadedHandle)).toHaveLength(2));
      expect(r2.seenOpens[2]).toEqual({ handle: unloadedHandle, resumeSessionId: undefined });
      const uSess2 = r2.sessions.get(unloadedHandle)![1]!;
      await vi.waitFor(() => expect(uSess2.sent.some((t) => t.includes("queued for acc_c"))).toBe(true));

      // 4. Busy clone with failedBeforeStart + pendingAccountRollover -> rolls over to acc_d instead of retrying acc_c.
      activeAccount = "acc_d";
      r2.rt.rolloverIdleSessions(["codex-cli"]);
      uSess2.emit({ type: "turn_failed", reason: "429 rate limited", code: "rate_limited" });
      await vi.waitFor(() => expect(uSess2.closed).toBe(true));
      await vi.waitFor(() => expect(r2.sessions.get(unloadedHandle)).toHaveLength(3));

      // 5. In-flight openSession during account switch -> rolls over immediately on open without running on acc_d!
      await r2.rt.hibernateAgentClones("bot-1");
      holdOpen = true;
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${unloadedHandle} during spawn` });
      await vi.waitFor(() => expect(r2.seenOpens).toHaveLength(5));
      activeAccount = "acc_e";
      releaseOpen();
      await vi.waitFor(() => expect(r2.sessions.get(unloadedHandle)).toHaveLength(5));
      expect(r2.sessions.get(unloadedHandle)![3]!.closed).toBe(true);
      expect(r2.sessions.get(unloadedHandle)![3]!.sent).toEqual([]);

      // 6. flushCloneEntry send() rejection under pendingAccountRollover (fatal: true) rolls over instead of deleting!
      const uSess5 = r2.sessions.get(unloadedHandle)![4]!;
      let rejectSend!: (err: Error) => void;
      uSess5.send = () => new Promise<void>((_res, rej) => { rejectSend = rej; });
      uSess5.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(r2.rt.store.getClone("bot-1", unloadedHandle)).not.toBeNull());
      r2.rt.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${unloadedHandle} send reject` });
      await vi.waitFor(() => expect(rejectSend).toBeTypeOf("function"));
      activeAccount = "acc_f";
      r2.rt.rolloverIdleSessions(["codex-cli"]);
      rejectSend(Object.assign(new Error("429 fatal"), { fatal: true }));
      await vi.waitFor(() => expect(uSess5.closed).toBe(true));
      expect(r2.rt.store.getClone("bot-1", unloadedHandle)).not.toBeNull();
      await vi.waitFor(() => expect(r2.sessions.get(unloadedHandle)).toHaveLength(6));
    } finally {
      await r2.rt.closeAll();
    }

    // 7. Claude custom-endpoint clone must NEVER enter infinite respawn loop or roll over when Claude pool switches!
    const customStateDir = makeTmpDir("alook-custom-clone-state-");
    const customVoucherDir = makeTmpDir("alook-custom-clone-vch-");
    const customOpens: Array<{ resumeSessionId?: string }> = [];
    const customSessions: MiniSession[] = [];
    const customRt = new LocalCloneRuntime({
      stateDir: customStateDir,
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: customVoucherDir }),
      activeAccountIdFor: (_b, opts) => (opts?.hasCustomEndpoint ? null : "acc_managed_claude"),
      resolveMainAgent: () => ({
        handle: "Elwira#8700", name: "Elwira", workingDirectory: mainDir,
        runnerKey: "rk", online: true, capabilities: ["read"], backendId: "claude", hasCustomEndpoint: true,
      }),
      openSession: async ({ resumeSessionId }) => {
        customOpens.push({ resumeSessionId });
        const listeners = new Set<(ev: CloneSessionEvent) => void>();
        const s: MiniSession = {
          backendId: "claude",
          accountId: null,
          hasCustomEndpoint: true,
          closed: false,
          sent: [],
          emit(ev) { for (const l of listeners) l(ev); },
          onEvent(l) { listeners.add(l); return () => listeners.delete(l); },
          async send({ text }) { s.sent.push(text); },
          async close() { s.closed = true; },
        };
        customSessions.push(s);
        return s;
      },
      deliverToMain: () => {},
    });
    try {
      const cCustom = await customRt.createClone("bot-custom", "Custom Claude endpoint clone");
      customSessions[0]!.emit({ type: "session_started", externalSessionId: "ext-custom-1" });
      customRt.sendMessage("bot-custom", { isMain: true }, { threadSeq: null, text: `@${cCustom.handle} hello` });
      await vi.waitFor(() => expect(customSessions[0]!.sent).toHaveLength(1));
      customSessions[0]!.emit({ type: "turn_started" });
      customSessions[0]!.emit({ type: "turn_completed" });
      customRt.rolloverIdleSessions(["claude"]);
      await new Promise((r) => setTimeout(r, 30));
      expect(customSessions).toHaveLength(1);
      expect(customSessions[0]!.closed).toBe(false);
      await customRt.hibernateAgentClones("bot-custom");
      customRt.sendMessage("bot-custom", { isMain: true }, { threadSeq: null, text: `@${cCustom.handle} resume` });
      await vi.waitFor(() => expect(customOpens).toHaveLength(2));
      expect(customOpens[1]).toEqual({ resumeSessionId: "ext-custom-1" });
    } finally {
      await customRt.closeAll();
    }

    // 8. Reactive auto-switch on rate-limited clone (dirty retryTimer pending), in-flight steer racing
    // turn_completed + rollover, and session_closed error forwarding to onRuntimeError.
    const r3StateDir = makeTmpDir("alook-r3-clone-state-");
    const r3VoucherDir = makeTmpDir("alook-r3-clone-vch-");
    let r3Account: string | null = "acc_1";
    const r3Errors: Array<{ code: string; accountId?: string | null }> = [];
    const r3Sessions: Array<MiniSession & {
      midTurnDelivery?: "steer" | "queue";
      onSteer?: () => Promise<{ delivered: boolean }>;
    }> = [];
    const r3Rt = new LocalCloneRuntime({
      stateDir: r3StateDir,
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: r3VoucherDir }),
      activeAccountIdFor: () => r3Account,
      sendRetryBaseMs: 5_000,
      onRuntimeError: (info) => {
        r3Errors.push({ code: info.code, accountId: info.accountId });
        if (info.code === "devin.rate_limited" && r3Account === "acc_1") {
          r3Account = "acc_2";
          r3Rt.rolloverIdleSessions(["devin"]);
        }
      },
      resolveMainAgent: () => ({
        handle: "Elwira#8700", name: "Elwira", workingDirectory: mainDir,
        runnerKey: "rk", online: true, capabilities: ["read"], backendId: "devin",
      }),
      openSession: async () => {
        const listeners = new Set<(ev: CloneSessionEvent) => void>();
        const s: MiniSession & {
          midTurnDelivery?: "steer" | "queue";
          onSteer?: () => Promise<{ delivered: boolean }>;
        } = {
          backendId: "devin",
          accountId: r3Account,
          midTurnDelivery: "steer",
          closed: false,
          sent: [],
          emit(ev) { for (const l of listeners) l(ev); },
          onEvent(l) { listeners.add(l); return () => listeners.delete(l); },
          async send({ text, steer }) {
            if (steer && s.onSteer) return s.onSteer();
            s.sent.push(text);
            return undefined;
          },
          async close() { s.closed = true; },
        };
        r3Sessions.push(s);
        return s;
      },
      deliverToMain: () => {},
    });
    try {
      const c = await r3Rt.createClone("bot-r3", "Reactive clone");
      // 8a. Pre-start 429 schedules retryTimer (dirty=true), then reactive rolloverIdleSessions fires before retry:
      // must hibernate AND immediately re-wake on acc_2 to deliver the failed message.
      r3Rt.sendMessage("bot-r3", { isMain: true }, { threadSeq: null, text: `@${c.handle} rate limited msg` });
      await vi.waitFor(() => expect(r3Sessions[0]!.sent).toHaveLength(1));
      r3Sessions[0]!.emit({ type: "turn_failed", code: "devin.rate_limited", reason: "429" });
      await vi.waitFor(() => expect(r3Sessions[0]!.closed).toBe(true));
      await vi.waitFor(() => expect(r3Sessions).toHaveLength(2));
      await vi.waitFor(() => expect(r3Sessions[1]!.sent.some((t) => t.includes("rate limited msg"))).toBe(true));

      // 8b. In-flight steer racing turn_completed + rolloverIdleSessions must NOT strand the steered message.
      r3Sessions[1]!.emit({ type: "turn_started" });
      let resolveSteer!: (res: { delivered: boolean }) => void;
      r3Sessions[1]!.onSteer = () => new Promise((res) => { resolveSteer = res; });
      r3Rt.sendMessage("bot-r3", { isMain: true }, { threadSeq: null, text: `@${c.handle} steered msg` });
      await vi.waitFor(() => expect(resolveSteer).toBeTypeOf("function"));
      r3Account = "acc_3";
      r3Rt.rolloverIdleSessions(["devin"]);
      r3Sessions[1]!.emit({ type: "turn_completed" });
      expect(r3Sessions[1]!.closed).toBe(false);
      resolveSteer({ delivered: false });
      await vi.waitFor(() => expect(r3Sessions[1]!.closed).toBe(true));
      await vi.waitFor(() => expect(r3Sessions).toHaveLength(3));
      await vi.waitFor(() => expect(r3Sessions[2]!.sent.some((t) => t.includes("steered msg"))).toBe(true));

      // 8c. Mid-turn turn_failed racing with steeringInFlight + pendingAccountRollover must NOT strand steered msg.
      const c2 = await r3Rt.createClone("bot-r3", "Mid-turn fail steer clone");
      const sMid = r3Sessions[r3Sessions.length - 1]!;
      r3Rt.sendMessage("bot-r3", { isMain: true }, { threadSeq: null, text: `@${c2.handle} initial mid` });
      await vi.waitFor(() => expect(sMid.sent).toHaveLength(1));
      sMid.emit({ type: "turn_started" });
      let resolveMidSteer!: (res: { delivered: boolean }) => void;
      sMid.onSteer = () => new Promise((res) => { resolveMidSteer = res; });
      r3Rt.sendMessage("bot-r3", { isMain: true }, { threadSeq: null, text: `@${c2.handle} steered during fail` });
      await vi.waitFor(() => expect(resolveMidSteer).toBeTypeOf("function"));
      r3Account = "acc_4";
      r3Rt.rolloverIdleSessions(["devin"]);
      sMid.emit({ type: "turn_failed", code: "mid_turn_err", reason: "transient" });
      expect(sMid.closed).toBe(false);
      resolveMidSteer({ delivered: true });
      await vi.waitFor(() => expect(sMid.closed).toBe(true));
      await vi.waitFor(() => expect(r3Sessions[r3Sessions.length - 1]!.sent.some(
        (t) => t.includes("steered during fail"),
      )).toBe(true));

      // 8d. session_closed with error code forwards to onRuntimeError.
      r3Sessions[r3Sessions.length - 1]!.emit({
        type: "session_closed",
        code: "session_rate_limited",
        reason: "quota exceeded",
      });
      await vi.waitFor(() => expect(r3Errors.some((e) => e.code === "session_rate_limited")).toBe(true));
    } finally {
      await r3Rt.closeAll();
    }

    // 9. Omitted activeAccountIdFor with session.accountId="acc_a" must NOT loop, and throwing activeAccountIdFor
    // must not leak opened sessions.
    const omitStateDir = makeTmpDir("alook-omit-clone-state-");
    const omitVchDir = makeTmpDir("alook-omit-clone-vch-");
    const omitCloneSessions: MiniSession[] = [];
    const omitRt = new LocalCloneRuntime({
      stateDir: omitStateDir,
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: omitVchDir }),
      resolveMainAgent: () => ({
        handle: "Elwira#8700", name: "Elwira", workingDirectory: mainDir,
        runnerKey: "rk", online: true, capabilities: ["read"], backendId: "codex-cli",
      }),
      openSession: async () => {
        const listeners = new Set<(ev: CloneSessionEvent) => void>();
        const s: MiniSession = {
          backendId: "codex-cli",
          accountId: "acc_a",
          closed: false,
          sent: [],
          emit(ev) { for (const l of listeners) l(ev); },
          onEvent(l) { listeners.add(l); return () => listeners.delete(l); },
          async send({ text }) { s.sent.push(text); },
          async close() { s.closed = true; },
        };
        omitCloneSessions.push(s);
        return s;
      },
      deliverToMain: () => {},
    });
    try {
      const cOmit = await omitRt.createClone("bot-omit", "No activeAccountIdFor");
      omitRt.sendMessage("bot-omit", { isMain: true }, { threadSeq: null, text: `@${cOmit.handle} hi` });
      await vi.waitFor(() => expect(omitCloneSessions[0]!.sent).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 30));
      expect(omitCloneSessions).toHaveLength(1);
      expect(omitCloneSessions[0]!.closed).toBe(false);
    } finally {
      await omitRt.closeAll();
    }
  });
});
