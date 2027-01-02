import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { FakeCloneDaemonSession } from "../test-utils/clone-test-session.js";
import { LocalCloneRuntime } from "./runtime.js";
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

const FakeCloneSession = FakeCloneDaemonSession;
type FakeCloneSession = FakeCloneDaemonSession;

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
    midTurnDelivery?: "steer" | "safe_boundary_queue" | "next_turn_queue";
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
      const session = new FakeCloneDaemonSession({
        backend: (opts.mainAgent?.backendId ?? "codex-cli") as never,
        ...(opts.midTurnDelivery ? { midTurnDelivery: opts.midTurnDelivery } : {}),
      });
      session.workingDirectory = workingDirectory;
      sessions.push(session);
      return session.asDaemonSession();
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
      sessions[0]!.emit({ type: "session_started", sessionId: "s-long" });
      sessions[0]!.emit({ type: "turn_started" });
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(sessions[0]!.closed).toBe(false);
      expect(runtime.activeCloneCount()).toBe(1);
      expect(mainWakes).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(50 * 60_000 - 1_001);
      expect(sessions[0]!.closed).toBe(false);
      expect(runtime.activeCloneCount()).toBe(1);
      expect(mainWakes).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(2_000);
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
          return s.asDaemonSession();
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
    let nextMode: "steer" | "safe_boundary_queue" | "next_turn_queue" = "steer";
    const { runtime, sendMain } = createTestRuntime("alook-rt-steer-", {
      runtimeOpts: {
        openSession: async () => {
          const s = new FakeCloneDaemonSession({ midTurnDelivery: nextMode });
          sessions.push(s);
          return s.asDaemonSession();
        },
      },
    });

    try {
      const steerClone = await runtime.createClone("bot-1", "Steerable worker");
      sendMain(steerClone.handle, "start long build");
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(1));
      expect(sessions[0]!.sentInputs[0]!.steer).toBe(false);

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
      await vi.waitFor(() => expect(sessions[1]!.sentInputs).toHaveLength(2));
      expect(sessions[1]!.sentInputs[1]!.steer).toBe(false);
      expect(sessions[1]!.sentInputs[1]!.text).toContain("wait for next turn");
    } finally {
      await runtime.closeAll();
    }
  });

  it("ignores input-scoped command_failed emitted before turn_completed without aborting root turn or stranding the steer message", async () => {
    let releaseSteer!: (receipt: Record<string, unknown>) => void;
    let steerId = "";
    const s = new FakeCloneDaemonSession({ midTurnDelivery: "steer" });
    s.sendImpl = async (_text, opts) => {
      if (opts?.steer) {
        steerId = opts.id ?? "";
        return new Promise((resolve) => { releaseSteer = resolve as typeof releaseSteer; }) as never;
      }
    };
    const { runtime, mainWakes, sendMain } = createTestRuntime("alook-rt-p0-steer-", {
      runtimeOpts: { openSession: async () => s.asDaemonSession() },
    });

    try {
      const clone = await runtime.createClone("bot-1", "Boundary steer worker");
      sendMain(clone.handle, "turn one task");
      await vi.waitFor(() => expect(s.sentInputs).toHaveLength(1));
      s.emit({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 15));

      sendMain(clone.handle, "boundary steering msg");
      await vi.waitFor(() => expect(steerId).not.toBe(""));

      // Real LogicalSession emits input-scoped command_failed BEFORE turn_completed and rejects the steer receipt
      s.pushAgentEvent({
        type: "command_failed",
        scope: "input",
        commandId: steerId,
        error: {
          category: "protocol",
          code: "turn_completed_before_command_acceptance",
          message: "Turn completed before command acceptance",
          retryable: false,
        },
      });
      s.emit({ type: "turn_completed" });
      await new Promise((r) => setTimeout(r, 15));
      releaseSteer({ status: "rejected", reason: "turn_completed_before_command_acceptance" });

      // Must retry the stranded steer message on the next idle turn with zero bogus error notices
      await vi.waitFor(() => expect(s.sentInputs).toHaveLength(3));
      expect(s.sentInputs[2]!.text).toContain("boundary steering msg");
      expect(s.sentInputs[2]!.steer).toBe(false);
      expect(mainWakes).toEqual([]);
    } finally {
      await runtime.closeAll();
    }
  });

  it("maps late command_returned after turn_completed to steer_returned (bounded FIFO 64) and retries only the steered batch without double-delivering Turn 1", async () => {
    const s = new FakeCloneDaemonSession({ midTurnDelivery: "steer" });
    const { runtime, mainWakes, sendMain } = createTestRuntime("alook-rt-late-ret-", {
      runtimeOpts: { openSession: async () => s.asDaemonSession() },
    });

    try {
      const clone = await runtime.createClone("bot-1", "Late return worker");
      sendMain(clone.handle, "turn one alpha");
      await vi.waitFor(() => expect(s.sentInputs).toHaveLength(1));
      s.emit({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 15));

      sendMain(clone.handle, "steer beta");
      await vi.waitFor(() => expect(s.sentInputs).toHaveLength(2));
      const sentSteerId = s.sentInputs[1]!.id;

      // Turn completes first, then driver emits late command_returned for the steered command
      s.emit({ type: "turn_completed" });
      await new Promise((r) => setTimeout(r, 15));
      s.pushAgentEvent({
        type: "command_returned",
        input: { commandId: sentSteerId, attemptId: sentSteerId },
        message: { id: sentSteerId, kind: "user", text: "" },
        ordinal: 1,
        evidence: "native_reject",
        reason: "codex_turn_steer_rejected",
        retryable: true,
      } as never);

      // Must immediately retry ONLY "steer beta" (NOT Turn 1's "turn one alpha") and post zero error notices
      await vi.waitFor(() => expect(s.sentInputs).toHaveLength(3));
      const retryText = s.sentInputs[2]!.text;
      expect(retryText).toContain("steer beta");
      expect(retryText).not.toContain("turn one alpha");
      expect(mainWakes).toEqual([]);
    } finally {
      await runtime.closeAll();
    }
  });

  it("matches steer_returned by commandId while another steer is in-flight and ignores unmatched commandIds", async () => {
    let resolveSteerB!: (res: { delivered: boolean }) => void;
    let sendCount = 0;
    const sent: string[] = [];
    const steerIds: string[] = [];
    const session = new FakeCloneSession({ midTurnDelivery: "steer" });
    session.sendImpl = async (text, opts) => {
      sent.push(text);
      if (!opts?.steer) return undefined;
      sendCount += 1;
      steerIds.push(session.sentCalls.at(-1)!.id);
      if (sendCount === 1) return { delivered: true };
      if (sendCount === 2) return new Promise((resolve) => { resolveSteerB = resolve; });
      return { delivered: true };
    };
    const { runtime, sendMain } = createTestRuntime("alook-rt-cmdid-", {
      runtimeOpts: { openSession: async () => session.asDaemonSession() },
    });

    try {
      const clone = await runtime.createClone("bot-1", "CmdId worker");
      sendMain(clone.handle, "turn one");
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      session.emit({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 10));

      // Steer A (root) commits; Steer B (side thread — independent cursor) enters in-flight.
      sendMain(clone.handle, "steer A");
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      expect(sent[1]).toContain("steer A");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${clone.handle} steer B` });
      await vi.waitFor(() => expect(sent).toHaveLength(3));

      // While Steer B is in-flight, an unrelated commandId must NOT corrupt Steer B,
      // while cmd-A returns -> must revert ONLY Steer A and still commit Steer B.
      const pushReturn = (commandId: string, reason: string) => {
        session.pushAgentEvent({
          type: "command_returned",
          input: { commandId, attemptId: commandId },
          message: { id: commandId, kind: "user", text: "" },
          ordinal: 1,
          evidence: "native_reject",
          reason,
          retryable: true,
        } as never);
      };
      pushReturn("cmd-stray", "unrelated");
      pushReturn(steerIds[0]!, "late_return");
      resolveSteerB({ delivered: true });
      session.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(sent).toHaveLength(4));
      expect(sent[3]).toContain("steer A");
      expect(sent[3]).not.toContain("steer B");

      // Unmatched stale commandId after settle must NOT revert cmd-B.
      pushReturn("cmd-unknown", "stale_dup");
      session.emit({ type: "turn_completed" });
      await new Promise((r) => setTimeout(r, 20));
      expect(sent).toHaveLength(4);
    } finally {
      await runtime.closeAll();
    }
  });

  it("defers clone 200k compliance reminder to next fresh prompt turn even on midTurnDelivery:'steer' backends (never mid-turn steers)", async () => {
    const tokenTelemetry: Array<{ surface: string; target: string; outcome: string; value: number }> = [];
    const { runtime, sessions, sendMain } = createTestRuntime("alook-rt-compliance-next-turn-", {
      midTurnDelivery: "steer",
      runtimeOpts: {
        onMemoryTokenTelemetry: (ev) => tokenTelemetry.push(ev),
      },
    });

    try {
      const clone = await runtime.createClone("bot-1", "Steerable compliance worker");
      sendMain(clone.handle, "turn one");
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(1));
      sessions[0]!.emit({ type: "turn_started" });
      await new Promise((r) => setTimeout(r, 10));

      // Crossing 200k mid-turn must NOT mid-turn steer the clone.
      sessions[0]!.emit({ type: "token_usage", usage: { input: 200_000, output: 0, cache: 0 } });
      await new Promise((r) => setTimeout(r, 25));
      expect(sessions[0]!.sentInputs).toHaveLength(1);
      expect(tokenTelemetry).toHaveLength(0);

      // An unrelated mid-turn chat steer must stay clean (no compliance reminder injected mid-turn).
      sendMain(clone.handle, "urgent pivot");
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(2));
      expect(sessions[0]!.sentInputs[1]!.steer).toBe(true);
      expect(sessions[0]!.sentInputs[1]!.text).toContain("urgent pivot");
      expect(sessions[0]!.sentInputs[1]!.text).not.toContain("[Memory Compliance Reminder]");
      expect(tokenTelemetry).toHaveLength(0);

      // Turn completes idle with no unread -> must NOT wake an idle clone solely for compliance.
      sessions[0]!.emit({ type: "turn_completed" });
      await new Promise((r) => setTimeout(r, 25));
      expect(sessions[0]!.sentInputs).toHaveLength(2);

      // Next fresh prompt turn prepends the compliance reminder cleanly and emits target:'prepend' on accept.
      sendMain(clone.handle, "turn two");
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(3));
      expect(sessions[0]!.sentInputs[2]!.steer).toBe(false);
      expect(sessions[0]!.sentInputs[2]!.text).toContain("[Memory Compliance Reminder] 200k new tokens");
      expect(sessions[0]!.sentInputs[2]!.text).toContain("turn two");
      sessions[0]!.emit({ type: "turn_started" });
      await vi.waitFor(() => expect(tokenTelemetry).toEqual([
        { surface: "clone", target: "prepend", outcome: "ok", value: 200 },
      ]));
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
          const s = new FakeCloneSession({ backend: "codex-cli", midTurnDelivery: "next_turn_queue" });
          s.sendImpl = async (text) => {
            const arr = sentByClone.get(clone.handle) ?? [];
            arr.push(text);
            sentByClone.set(clone.handle, arr);
          };
          const list = sessionsByClone.get(clone.handle) ?? [];
          list.push(s);
          sessionsByClone.set(clone.handle, list);
          return s.asDaemonSession();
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
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(true));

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
      await new Promise((r) => setTimeout(r, 15));
      await runtime.hibernateAgentClones("bot-1");
      failFirstResume = true;
      sendMain(idleClone.handle, "retry resume");
      await vi.waitFor(() => expect(sessionsByClone.get(idleClone.handle)).toHaveLength(3));
      const idleS3 = sessionsByClone.get(idleClone.handle)![2]!;
      await vi.waitFor(() => expect(sentByClone.get(idleClone.handle)).toHaveLength(2));
      idleS3.emit({ type: "session_started", externalSessionId: "ext-idle-3" });
      idleS3.emit({ type: "turn_started" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(true));
      idleS3.emit({ type: "token_usage", usage: { input: 50_000, output: 0, cache: 0 } });
      idleS3.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));
      sendMain(idleClone.handle, "check no 200k");
      await vi.waitFor(() => expect(sentByClone.get(idleClone.handle)).toHaveLength(3));
      expect(sentByClone.get(idleClone.handle)![2]).not.toContain("Memory Compliance Reminder");

      // Verify steer send() rejection reverts unread cleanly via unified manager pipeline.
      idleS3.sendImpl = async (_t, opts) => {
        if (opts?.steer) throw new Error("steer send failed");
      };
      idleS3.emit({ type: "turn_started" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(true));
      sendMain(idleClone.handle, "steer throws");
      await vi.waitFor(() => expect(idleS3.sent.length).toBeGreaterThanOrEqual(3));
      idleS3.sendImpl = undefined;
      idleS3.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(idleS3.sent.at(-1)).toContain("steer throws"));
    } finally {
      await runtime.closeAll();
    }
  });

  it("handles synchronous steer_returned before send() resolves (commitDelivery race), steer refusal, send() throw, and idle-completion timer guard", async () => {
    const { runtime, sessions, sendMain } = createTestRuntime("alook-rt-races-", {
      midTurnDelivery: "steer",
    });

    try {
      // 1. Synchronous command_returned BEFORE session.send() resolves must NOT commitDelivery() or strand message
      const c1 = await runtime.createClone("bot-1", "Sync return race worker");
      sendMain(c1.handle, "root turn 1");
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(1), { interval: 5 });
      sessions[0]!.emit({ type: "turn_started" });
      await new Promise((r) => setImmediate(r));

      sessions[0]!.sendImpl = async (_text, opts) => {
        if (opts?.steer) {
          const cmdId = sessions[0]!.sentInputs.at(-1)!.id;
          sessions[0]!.pushAgentEvent({
            type: "command_returned",
            input: { commandId: cmdId, attemptId: cmdId },
            message: { id: cmdId, kind: "user", text: "" },
            ordinal: 1,
            evidence: "native_reject",
            reason: "sync_return_before_resolve",
            retryable: true,
          } as never);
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
      sessions[0]!.sendImpl = async (_text, opts) => {
        if (opts?.steer) {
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

      // 3. session.send() throwing during steer keeps root turn alive and retries on turn_completed
      sessions[0]!.sendImpl = async (_text, opts) => {
        if (opts?.steer) throw new Error("transient_steer_pipe_error");
      };
      sendMain(c1.handle, "threw steer");
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(6));
      expect(sessions[0]!.closed).toBe(false);

      sessions[0]!.sendImpl = undefined;
      sessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(7));
      expect(sessions[0]!.sentInputs[6]!.text).toContain("threw steer");
    } finally {
      await runtime.closeAll();
    }

    // 4. turn_completed finishing while steer send() resolves { delivered: true } must NOT arm a dangling stuck-turn timer
    const timerGuard = createTestRuntime("alook-rt-timer-guard-", {
      midTurnDelivery: "steer",
      runtimeOpts: { stuckTurnTimeoutMs: 80 },
    });
    try {
      const cGuard = await timerGuard.runtime.createClone("bot-1", "Timer guard worker");
      timerGuard.sendMain(cGuard.handle, "guard root");
      await vi.waitFor(() => expect(timerGuard.sessions[0]!.sentInputs).toHaveLength(1), { interval: 5 });
      timerGuard.sessions[0]!.emit({ type: "turn_started" });
      await new Promise((r) => setImmediate(r));

      let finishSteer!: (res: { delivered: boolean }) => void;
      timerGuard.sessions[0]!.sendImpl = async (_text, opts) => {
        if (opts?.steer) return new Promise<{ delivered: boolean }>((resolve) => { finishSteer = resolve; });
      };
      timerGuard.sendMain(cGuard.handle, "racing completion steer");
      await vi.waitFor(() => expect(finishSteer).toBeTypeOf("function"));
      timerGuard.sessions[0]!.emit({ type: "turn_completed" });
      finishSteer({ delivered: true });
      await new Promise((r) => setTimeout(r, 120));
      expect(timerGuard.sessions[0]!.closed).toBe(false);
    } finally {
      await timerGuard.runtime.closeAll();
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
          const s = new FakeCloneSession({ backend: "devin" });
          sessions.push(s);
          return s.asDaemonSession();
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
        isClone: true,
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

      // 2. command_returned BEFORE turn_started keeps admittedSeq=0 -> retried automatically
      const firstCmdId = sessions[0]!.sentInputs[0]!.id;
      sessions[0]!.pushAgentEvent({
        type: "command_returned",
        input: { commandId: firstCmdId, attemptId: firstCmdId },
        message: { id: firstCmdId, kind: "user", text: "" },
        ordinal: 1,
        evidence: "native_reject",
        reason: "transient",
        retryable: true,
      } as never);
      await vi.waitFor(() => expect(sessions[0]!.sent.length).toBeGreaterThanOrEqual(2));
      sessions[0]!.emit({ type: "turn_started" });

      // 3. Mid-turn steer #2 accepted then command_returned -> rolls back admittedSeq -> re-delivered after turn ends
      expect(await wake(2)).toBe(true);
      await vi.waitFor(() =>
        expect(sessions[0]!.sentInputs.some((m) => m.steer && m.text.includes("#2"))).toBe(true),
      );
      const steer2Id = sessions[0]!.sentInputs.at(-1)!.id;
      sessions[0]!.pushAgentEvent({
        type: "command_returned",
        input: { commandId: steer2Id, attemptId: steer2Id },
        message: { id: steer2Id, kind: "user", text: "" },
        ordinal: 1,
        evidence: "native_reject",
        reason: "turn_closing",
        retryable: true,
      } as never);
      sessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() =>
        expect(sessions[0]!.sentInputs.filter((m) => !m.steer && m.text.includes("#2")).length).toBe(1),
      );
      sessions[0]!.emit({ type: "turn_started" });
      sessions[0]!.emit({ type: "turn_completed" });
      await vi.waitFor(() => expect(runtime.hasWorkingClones("bot-1")).toBe(false));

      // 4. Hibernated duplicate wake <= admittedSeq (#2) does NOT cold-spawn (P1-2)
      await runtime.hibernateAgentClones("bot-1");
      const sessionsBeforeDup = sessions.length;
      expect(await wake(2)).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(sessions).toHaveLength(sessionsBeforeDup);

      // Un-admitted #3 rolled back on hibernate DOES re-wake on retry wake #3 (P1-2)
      expect(await wake(3)).toBe(true);
      await vi.waitFor(() => expect(sessions[1]?.sent[0]).toContain("#3"));
      const thirdCmdId = sessions[1]!.sentInputs[0]!.id;
      sessions[1]!.pushAgentEvent({
        type: "command_returned",
        input: { commandId: thirdCmdId, attemptId: thirdCmdId },
        message: { id: thirdCmdId, kind: "user", text: "" },
        ordinal: 1,
        evidence: "native_reject",
        reason: "hibernating",
        retryable: false,
      } as never);
      await new Promise((r) => setTimeout(r, 10));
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
          return new FakeCloneSession().asDaemonSession();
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
