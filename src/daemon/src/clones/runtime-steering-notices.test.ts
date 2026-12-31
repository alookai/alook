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
  workingDirectory?: string;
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

type RuntimeOpts = Partial<ConstructorParameters<typeof LocalCloneRuntime>[0]>;

function createTestRuntime(
  prefix: string,
  opts: {
    mainAgent?: Partial<{
      handle: string;
      name: string;
      runnerKey: string;
      online: boolean;
      backendId: string;
    }>;
    upstream?: string;
    midTurnDelivery?: CloneManagedSession["midTurnDelivery"];
    runtimeOpts?: RuntimeOpts;
  } = {},
) {
  const stateDir = makeTmpDir(prefix);
  const mainDir = makeTmpDir(`${prefix}main-`);
  const broker = new CredentialBroker({
    upstreamBaseUrl: opts.upstream ?? "http://127.0.0.1:9",
    voucherDir: makeTmpDir(`${prefix}vch-`),
  });
  const sessions: FakeCloneSession[] = [];
  const mainWakes: string[] = [];
  const errors: unknown[] = [];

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
      ...opts.mainAgent,
    }),
    openSession: async ({ workingDirectory }) => {
      const session = new FakeCloneSession();
      session.workingDirectory = workingDirectory;
      if (opts.midTurnDelivery) session.midTurnDelivery = opts.midTurnDelivery;
      sessions.push(session);
      return session;
    },
    deliverToMain: (_agentId, msg) => { mainWakes.push(msg.text); },
    onError: (_agentId, _handle, err) => { errors.push(err); },
    ...opts.runtimeOpts,
  });

  const sendMain = (handle: string, text: string, botId = "bot-1") =>
    runtime.sendMessage(botId, { isMain: true }, { threadSeq: null, text: `@${handle} ${text}` });

  return { runtime, stateDir, mainDir, broker, sessions, mainWakes, errors, sendMain };
}

describe("LocalCloneRuntime timeout, error attribution, and mid-turn steering", () => {
  it("defaults the stuck-turn watchdog timeout to 1 hour (60 * 60_000 ms) and attributes the notice to the clone handle", async () => {
    vi.useFakeTimers();
    const { runtime, sessions, mainWakes, sendMain } = createTestRuntime("alook-rt-default-stuck-", {
      runtimeOpts: {
        idleTimeoutMs: undefined,
        stuckTurnTimeoutMs: undefined,
        ownerDmHttp: { retryDelaysMs: [] },
      },
    });

    try {
      const clone = await runtime.createClone("bot-1", "Long-running turn");
      sendMain(clone.handle, "run long job");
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
    let failNextOpen = false;
    const sessions: FakeCloneSession[] = [];
    const { runtime, mainWakes, errors, sendMain } = createTestRuntime("alook-rt-attr-", {
      mainAgent: { handle: "Alex Rivera#6524", name: "Alex Rivera" },
      runtimeOpts: {
        openSession: async () => {
          if (failNextOpen) throw new Error("backend_429_rate_limited");
          const s = new FakeCloneSession();
          sessions.push(s);
          return s;
        },
      },
    });

    try {
      const c1 = await runtime.createClone("bot-1", "Error attribution worker");
      sendMain(c1.handle, "start work");
      await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
      sessions[0]!.emit({ type: "turn_started" });

      sessions[0]!.emit({ type: "turn_failed", reason: "upstream_429" });
      await vi.waitFor(() => expect(mainWakes.some((w) => w.includes("upstream_429"))).toBe(true));

      runtime.pullInbox("bot-1", { isMain: true });
      await runtime.hibernateAgentClones("bot-1");
      failNextOpen = true;
      sendMain(c1.handle, "resume now");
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

      await expect(runtime.deleteClone("bot-1", `@${c1.handle}`)).resolves.toMatchObject({
        deleted: true,
        handle: c1.handle,
        softDeleted: true,
      });
      await expect(runtime.deleteClone("bot-1", c2.handle)).resolves.toMatchObject({
        deleted: true,
        handle: c2.handle,
        softDeleted: true,
      });
    } finally {
      await runtime.closeAll();
    }
  });

  it("steers mid-turn messages immediately on midTurnDelivery:'steer' sessions and queues until turn_completed on non-steer sessions", async () => {
    const sessions: FakeCloneSession[] = [];
    let nextMode: CloneManagedSession["midTurnDelivery"] = "steer";
    const { runtime, sendMain } = createTestRuntime("alook-rt-steer-", {
      runtimeOpts: {
        openSession: async () => {
          const s = new FakeCloneSession();
          s.midTurnDelivery = nextMode;
          sessions.push(s);
          return s;
        },
      },
    });

    try {
      const steerClone = await runtime.createClone("bot-1", "Steerable worker");
      sendMain(steerClone.handle, "start long build");
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(1));
      expect(sessions[0]!.sentInputs[0]!.steer).toBeUndefined();

      sessions[0]!.emit({ type: "turn_started" });
      sendMain(steerClone.handle, "pivot to PR #2");
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(2));
      expect(sessions[0]!.sentInputs[1]!.steer).toBe(true);
      expect(sessions[0]!.sentInputs[1]!.text).toContain("pivot to PR #2");

      sessions[0]!.emit({ type: "turn_completed" });
      await new Promise((r) => setTimeout(r, 20));
      expect(sessions[0]!.sentInputs).toHaveLength(2);

      nextMode = "next_turn_queue";
      const queueClone = await runtime.createClone("bot-1", "Queued worker");
      sendMain(queueClone.handle, "first turn");
      await vi.waitFor(() => expect(sessions[1]!.sentInputs).toHaveLength(1));

      sessions[1]!.emit({ type: "turn_started" });
      sendMain(queueClone.handle, "wait for next turn");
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
    const { runtime, mainWakes, sendMain } = createTestRuntime("alook-rt-p0-steer-", {
      runtimeOpts: { openSession: async () => adaptDaemonSessionForClone(h.daemonSession) },
    });

    try {
      const clone = await runtime.createClone("bot-1", "Boundary steer worker");
      sendMain(clone.handle, "turn one task");
      await vi.waitFor(() => expect(h.startSpy).toHaveBeenCalledTimes(1));
      h.pushEvent({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 15));

      sendMain(clone.handle, "boundary steering msg");
      await vi.waitFor(() => expect(steerId).not.toBe(""));

      // Real LogicalSession emits input-scoped command_failed BEFORE turn_completed and rejects the steer receipt
      h.pushEvent({
        type: "command_failed",
        scope: "input",
        commandId: steerId,
        error: {
          code: "turn_completed_before_command_acceptance",
          message: "Turn completed before command acceptance",
        },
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
    const h = createQueueDaemonSession({ midTurnDelivery: "steer" });
    const { runtime, mainWakes, sendMain } = createTestRuntime("alook-rt-late-ret-", {
      runtimeOpts: { openSession: async () => adaptDaemonSessionForClone(h.daemonSession) },
    });

    try {
      const clone = await runtime.createClone("bot-1", "Late return worker");
      sendMain(clone.handle, "turn one alpha");
      await vi.waitFor(() => expect(h.startSpy).toHaveBeenCalledTimes(1));
      h.pushEvent({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 15));

      sendMain(clone.handle, "steer beta");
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
    const { runtime, sendMain } = createTestRuntime("alook-rt-cmdid-", {
      runtimeOpts: { openSession: async () => session },
    });

    try {
      const clone = await runtime.createClone("bot-1", "CmdId worker");
      sendMain(clone.handle, "turn one");
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      session.emit({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 10));

      // Steer A (200k compliance reminder) commits with cmd-A; Steer B (chat steer) enters in-flight.
      session.emit({ type: "token_usage", usage: { input: 200_000, output: 0, cache: 0 } });
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toContain("[Memory Compliance Reminder] 200k new tokens");
      sendMain(clone.handle, "steer B");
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
    const sessionsByClone = new Map<string, FakeCloneSession[]>();
    const sentByClone = new Map<string, string[]>();
    let failFirstResume = false;
    const { runtime, sendMain } = createTestRuntime("alook-rt-rollover-", {
      mainAgent: { backendId: "codex-cli" },
      runtimeOpts: {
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
      },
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
      sendMain(busyClone.handle, "busy task");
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
      sendMain(idleClone.handle, "fresh after rollover");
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
      sendMain(idleClone.handle, "retry resume");
      await vi.waitFor(() => expect(sessionsByClone.get(idleClone.handle)).toHaveLength(3));
      const idleS3 = sessionsByClone.get(idleClone.handle)![2]!;
      idleS3.emit({ type: "session_started", externalSessionId: "ext-idle-3" });
      idleS3.emit({ type: "turn_started" });
      idleS3.emit({ type: "token_usage", usage: { input: 50_000, output: 0, cache: 0 } });
      idleS3.emit({ type: "turn_completed" });
      sendMain(idleClone.handle, "check no 200k");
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
    const { runtime, sessions, errors, sendMain } = createTestRuntime("alook-rt-races-", {
      midTurnDelivery: "steer",
      runtimeOpts: { stuckTurnTimeoutMs: 80 },
    });

    try {
      // 1. Synchronous steer_returned BEFORE session.send() resolves must NOT commitDelivery() or strand message
      const c1 = await runtime.createClone("bot-1", "Sync return race worker");
      sendMain(c1.handle, "root turn 1");
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(1));
      sessions[0]!.emit({ type: "turn_started" });

      sessions[0]!.sendImpl = async (_text, steer) => {
        if (steer) {
          sessions[0]!.emit({ type: "steer_returned", reason: "sync_return_before_resolve" });
          return { delivered: true };
        }
      };
      sendMain(c1.handle, "sync race steer");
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
      sendMain(c1.handle, "refused steer");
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
      sendMain(c1.handle, "threw steer");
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
      sendMain(c1.handle, "racing completion steer");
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
    const runtimeErrors: Array<{
      agentId: string;
      backendId: string;
      code: string;
      message: string;
      accountId?: string | null;
    }> = [];
    const { runtime, sessions, sendMain } = createTestRuntime("alook-rt-rate-limit-", {
      mainAgent: { handle: "Main#1234", name: "Main", runnerKey: "rk_devin", backendId: "devin" },
      runtimeOpts: {
        stuckTurnTimeoutMs: undefined,
        activeAccountIdFor: () => "acct_devin_1",
        onRuntimeError: (info) => { runtimeErrors.push(info); },
        openSession: async () => {
          const s = new FakeCloneSession();
          s.backendId = "devin";
          sessions.push(s);
          return s;
        },
      },
    });
    try {
      const clone = await runtime.createClone("bot-devin", "rate-limit check");
      sendMain(clone.handle, "run check", "bot-devin");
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
        hasCustomEndpoint: false,
      });
    } finally {
      await runtime.closeAll();
    }
  });

  it("merges cloud unread, skips duplicate cold-wakes, recovers expired clones, and gates createClone", async () => {
    const changedAgents: string[] = [];
    const { runtime, stateDir, broker, sessions, mainWakes: mainNotices } = createTestRuntime(
      "alook-sidechat-reuse-",
      {
        mainAgent: { handle: "Main#1234", name: "Main", runnerKey: "rk_1" },
        midTurnDelivery: "steer",
        runtimeOpts: {
          inactivityDeleteMs: 5_000,
          maxLifetimeMs: 0,
          sendRetryBaseMs: 10,
          onClonesChanged: (id) => { changedAgents.push(id); },
        },
      },
    );
    const dm9 = "/.dm/gus#1813/#9";
    const wake = (seq: number, ref = dm9, ch = "ch_dm_9", title?: string) =>
      runtime.wakeOrCreateSidechatClone("bot-1", ch, ref, seq, title);
    const nowSpy = { restore: () => {} };
    try {
      // 1. First Owner DM wake creates bound clone, notifies main bot, and delivers cloud unread #1
      expect(await wake(1, dm9, "ch_dm_9", "Fix bug")).toBe(true);
      await vi.waitFor(() => expect(sessions[0]?.sent).toHaveLength(1));
      expect(sessions[0]!.sent[0]).toContain(dm9);
      expect(
        mainNotices.some((t) =>
          t.includes(`Started handling ${dm9} (Fix bug) — let that clone own this thread without double-replying.`),
        ),
      ).toBe(true);
      // P2: owner handle rename persists trimmed ownerDmRef to disk & refreshes voucher,
      // while keeping live clone AGENTS.md static to preserve KV prefix cache.
      const liveHandle = runtime.store.listClones("bot-1")[0]!.handle;
      const renamedVch = broker.mintClone(
        "bot-1",
        liveHandle,
        "rk_1",
        ["read", "send"],
        { channelId: "ch_dm_9", ref: dm9 },
      );
      const cloneWorkDir = sessions[0]!.workingDirectory!;
      const initialAgentsMd = "# Initial clone prompt (must stay static for KV cache)\n";
      fs.writeFileSync(path.join(cloneWorkDir, "AGENTS.md"), initialAgentsMd, "utf8");
      await wake(1, "  /.dm/gus_renamed#1813/#9  ");
      expect(runtime.store.getClone("bot-1", liveHandle)?.ownerDmRef).toBe("/.dm/gus_renamed#1813/#9");
      expect(new LocalClonesStore(stateDir).getClone("bot-1", liveHandle)?.ownerDmRef).toBe(
        "/.dm/gus_renamed#1813/#9",
      );
      const checkedRenamed = broker.check(`Bearer ${renamedVch.voucher}`);
      expect(checkedRenamed.ok && checkedRenamed.reg.clone?.ownerDmRef).toBe("/.dm/gus_renamed#1813/#9");
      expect(fs.readFileSync(path.join(cloneWorkDir, "AGENTS.md"), "utf8")).toBe(initialAgentsMd);
      expect(fs.readdirSync(cloneWorkDir).filter((f) => f.startsWith("AGENTS.md.tmp."))).toEqual([]);
      await wake(1);

      // 2. turn_failed BEFORE turn_started keeps admittedSeq=0 -> retried automatically
      sessions[0]!.emit({ type: "turn_failed", reason: "transient" });
      await vi.waitFor(() => expect(sessions[0]!.sent.length).toBeGreaterThanOrEqual(2));
      sessions[0]!.emit({ type: "turn_started" });

      // 3. Mid-turn steer #2 accepted then steer_returned -> rolls back admittedSeq -> re-delivered after turn_completed
      expect(await wake(2)).toBe(true);
      await vi.waitFor(() =>
        expect(sessions[0]!.sentInputs.some((m) => m.steer && m.text.includes("#2"))).toBe(true),
      );
      sessions[0]!.emit({ type: "steer_returned", commandId: "steer-2", reason: "turn_closing" });
      sessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() =>
        expect(sessions[0]!.sentInputs.filter((m) => !m.steer && m.text.includes("#2")).length).toBe(1),
      );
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

      // Existing bound clone woken with an updated thread title persists purpose and notifies onClonesChanged
      // without rewriting AGENTS.md on disk (preserving live clone KV prefix cache).
      changedAgents.length = 0;
      const emptyClone = runtime.store.findByOwnerDmChannelId("bot-1", "ch_dm_empty")!.record;
      const emptyCloneDir = path.join(
        stateDir,
        "workspaces",
        "bot-1",
        emptyClone.handle.replace(/[^a-zA-Z0-9._-]/g, "_"),
      );
      const emptyCloneInitialAgentsMd = "# Static empty clone prompt\n";
      fs.writeFileSync(path.join(emptyCloneDir, "AGENTS.md"), emptyCloneInitialAgentsMd, "utf8");
      expect(await wake(2, emptyClone.ownerDmRef!, "ch_dm_empty", "Renamed via wake title")).toBe(true);
      expect(runtime.store.getClone("bot-1", emptyClone.handle)?.purpose).toBe("Renamed via wake title");
      expect(new LocalClonesStore(stateDir).getClone("bot-1", emptyClone.handle)?.purpose).toBe(
        "Renamed via wake title",
      );
      expect(changedAgents).toContain("bot-1");
      expect(fs.readFileSync(path.join(emptyCloneDir, "AGENTS.md"), "utf8")).toBe(emptyCloneInitialAgentsMd);

      // P2-1: stale seq <= latestSeq and default "New chat"/"sidechat" titles must NOT clobber custom purpose
      changedAgents.length = 0;
      expect(await wake(1, emptyClone.ownerDmRef!, "ch_dm_empty", "Stale seq title")).toBe(true);
      expect(await wake(2, emptyClone.ownerDmRef!, "ch_dm_empty", "Equal seq title")).toBe(true);
      expect(await wake(3, emptyClone.ownerDmRef!, "ch_dm_empty", "New chat")).toBe(true);
      expect(await wake(4, emptyClone.ownerDmRef!, "ch_dm_empty", "sidechat")).toBe(true);
      expect(runtime.store.getClone("bot-1", emptyClone.handle)?.purpose).toBe("Renamed via wake title");
      expect(changedAgents).toEqual([]);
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
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const { runtime: rt2 } = createTestRuntime("alook-p13-", {
      mainAgent: { handle: "Main#1234", name: "Main", runnerKey: "rk_1" },
      upstream: "http://127.0.0.1:9999",
      runtimeOpts: {
        idleTimeoutMs: undefined,
        stuckTurnTimeoutMs: undefined,
        storeOptions: { maxClonesPerAgent: 1 },
      },
    });
    const { runtime: rt3 } = createTestRuntime("alook-p13-close-", {
      mainAgent: { handle: "Main#1234", name: "Main", runnerKey: "rk_1" },
      upstream: "http://127.0.0.1:9999",
      runtimeOpts: { idleTimeoutMs: undefined, stuckTurnTimeoutMs: undefined },
    });
    try {
      rt2.store.createClone("bot-1", "Main#1234", "Existing");
      await expect(rt2.createClone("bot-1", "   ")).rejects.toMatchObject({ code: "purpose_required" });
      await expect(rt2.createClone("bot-1", "Over limit")).rejects.toMatchObject({ code: "clone_limit_reached" });
      expect(fetchCalls).toBe(0);

      const emojiPurpose = `${"a".repeat(99)}😀tail`;
      const pendingCreate = rt3.createClone("bot-1", emojiPurpose);
      await vi.waitFor(() => expect(fetchCalls).toBe(1));
      expect(lastThreadName).toBe(emojiPurpose);
      const closingPromise = rt3.closeAll();
      releaseFetch();
      await expect(pendingCreate).rejects.toMatchObject({ status: 503, code: "daemon_stopping" });
      await closingPromise;
      expect(rt3.store.listClones("bot-1")).toHaveLength(0);
      expect(rt3.store.listPendingOwnerDmDeletes("bot-1")).toEqual(["ch_late"]);
    } finally {
      globalThis.fetch = origFetch;
      await rt2.closeAll();
      await rt3.closeAll();
    }
  });

  it("Round 12 P1-2 Path A: hibernateAgentClones clears mainWakeDirty so agent:stop never resurrects main bot", async () => {
    let releaseFirstWake!: () => void;
    let wakeCalls = 0;
    const { runtime } = createTestRuntime("alook-r12-dirty-", {
      runtimeOpts: {
        deliverToMain: async () => {
          wakeCalls += 1;
          if (wakeCalls === 1) {
            await new Promise<void>((resolve) => { releaseFirstWake = resolve; });
          }
          return true;
        },
      },
    });
    try {
      const c1 = await runtime.createClone("bot-1", "Dirty wake worker");
      // 1st message starts in-flight wakeMainBot; 2nd message while in-flight marks mainWakeDirty.
      runtime.sendMessage(
        "bot-1",
        { isMain: false, cloneHandle: c1.handle },
        { threadSeq: null, text: "first report to @Alex Rivera#6524" },
      );
      await vi.waitFor(() => expect(releaseFirstWake).toBeTypeOf("function"));
      runtime.sendMessage(
        "bot-1",
        { isMain: false, cloneHandle: c1.handle },
        { threadSeq: null, text: "second report to @Alex Rivera#6524" },
      );
      // agent:stop calls hibernateAgentClones (skipPinned=false) -> must clear mainWakeDirty!
      await runtime.hibernateAgentClones("bot-1");
      releaseFirstWake();
      await new Promise((r) => setTimeout(r, 30));
      expect(wakeCalls).toBe(1);
    } finally {
      await runtime.closeAll();
    }
  });

  it(
    "Round 13 P1-3: hibernateAgentClones rolls back clone/workspace/Owner DM while preserving soft-delete",
    async () => {
    const deletedChannels: string[] = [];
    let dmSeq = 0;
    const ownerDmFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        dmSeq += 1;
        const id = dmSeq === 1 ? "ch_dm_cancel" : "ch_dm_soft";
        return new Response(JSON.stringify({ id, ref: `/.dm/gus#1813/#${dmSeq}` }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (init?.method === "DELETE") {
        deletedChannels.push(url.split("/").pop() ?? "");
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    let releaseOpen!: () => void;
    let openedWorkDir = "";
    let openedHandle = "";
    const changedAgents: string[] = [];
    const { runtime } = createTestRuntime("alook-r13-cancel-", {
      mainAgent: { handle: "Main#1234", name: "Main", runnerKey: "rk_1" },
      upstream: "http://127.0.0.1:9999",
      runtimeOpts: {
        idleTimeoutMs: undefined,
        stuckTurnTimeoutMs: undefined,
        onClonesChanged: (id) => { changedAgents.push(id); },
        ownerDmHttp: { fetchImpl: ownerDmFetch, retryDelaysMs: [] },
        openSession: async (req) => {
          openedWorkDir = req.workingDirectory;
          openedHandle = req.clone.handle;
          await new Promise<void>((resolve) => { releaseOpen = resolve; });
          return new FakeCloneSession();
        },
      },
    });

    try {
      // 1. agent:stop -> hibernateAgentClones during openSession MUST roll back active clone,
      //    workspace dir, and Owner DM thread, and emit onClonesChanged.
      const createP1 = runtime.createClone("bot-1", "Cancelled during openSession");
      await vi.waitFor(() => expect(openedHandle).not.toBe(""));
      const cancelledHandle = openedHandle;
      const cancelledWorkDir = openedWorkDir;
      expect(fs.existsSync(cancelledWorkDir)).toBe(true);
      expect(runtime.store.getClone("bot-1", cancelledHandle)).not.toBeNull();

      const hibP = runtime.hibernateAgentClones("bot-1");
      releaseOpen();
      await expect(createP1).rejects.toMatchObject({ status: 409, code: "clone_cancelled" });
      await hibP;

      expect(runtime.store.listClones("bot-1")).toHaveLength(0);
      expect(runtime.store.hasAnyPersistedClone("bot-1", cancelledHandle)).toBe(false);
      expect(fs.existsSync(cancelledWorkDir)).toBe(false);
      expect(changedAgents).toContain("bot-1");
      await vi.waitFor(() => expect(deletedChannels).toContain("ch_dm_cancel"));
      expect(runtime.store.listPendingOwnerDmDeletes("bot-1")).toEqual([]);

      // 2. Concurrent soft-delete (deleteClone with preserveOwnerDm) during openSession MUST
      //    preserve soft-deleted record, workspace dir, and Owner DM so recoverClone works.
      openedHandle = "";
      openedWorkDir = "";
      releaseOpen = undefined as unknown as () => void;
      const createP2 = runtime.createClone("bot-1", "Soft-deleted during openSession");
      await vi.waitFor(() => expect(openedHandle).not.toBe(""));
      const softHandle = openedHandle;
      const softWorkDir = openedWorkDir;

      const delP = runtime.deleteClone("bot-1", softHandle, { preserveOwnerDm: true });
      releaseOpen();
      await expect(createP2).rejects.toMatchObject({ status: 409, code: "clone_cancelled" });
      await delP;

      expect(runtime.store.getClone("bot-1", softHandle)).toBeNull();
      expect(runtime.store.getDeletedClone("bot-1", softHandle)).not.toBeNull();
      expect(fs.existsSync(softWorkDir)).toBe(true);
      expect(deletedChannels).not.toContain("ch_dm_soft");
      expect(runtime.store.listPendingOwnerDmDeletes("bot-1")).toEqual([]);

      const recovered = await runtime.recoverClone("bot-1", softHandle);
      expect(recovered.handle).toBe(softHandle);
      expect(runtime.store.getClone("bot-1", softHandle)).not.toBeNull();
    } finally {
      await runtime.closeAll();
    }
  },
  );
});
