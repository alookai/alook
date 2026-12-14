import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker } from "../credentials/credential-broker.js";
import type { DaemonAgentSession } from "../manager/index.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import { buildCloneSystemPrompt } from "./prompt.js";
import {
  LocalCloneRuntime,
  adaptDaemonSessionForClone,
  type CloneActivityChangeEvent,
  type CloneManagedSession,
  type CloneSessionEvent,
  type CloneTokenUsageEvent,
} from "./runtime.js";
import {
  cleanupCloneWorkspace,
  cloneAgentWorkspaceDir,
  cloneWorkspaceDir,
  prepareCloneWorkspace,
} from "./workspace.js";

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
  closeImpl?: () => Promise<void>;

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
    if (this.closeImpl) await this.closeImpl();
    this.closed = true;
  }
}

describe("LocalCloneRuntime, workspace isolation, adapter & prompt", () => {
  it("copies memory.md/experiences/.commits.jsonl as read-only snapshots (0o444/0o555) and symlinks .context_timeline (P0-3)", () => {
    const mainDir = makeTmpDir("alook-main-wd-");
    const wsRoot = makeTmpDir("alook-clone-ws-");
    fs.writeFileSync(path.join(mainDir, "memory.md"), "# Original Memory\n");
    fs.writeFileSync(path.join(mainDir, ".commits.jsonl"), '{"no":1}\n');
    fs.mkdirSync(path.join(mainDir, "experiences"));
    fs.writeFileSync(path.join(mainDir, "experiences", "tips.md"), "tip 1\n");
    fs.mkdirSync(path.join(mainDir, ".context_timeline"));
    fs.writeFileSync(path.join(mainDir, ".context_timeline", "2026-01-01.jsonl"), "{}\n");

    const cloneDir = prepareCloneWorkspace(wsRoot, "bot-1", "Elwira#8700#1234", mainDir);

    // Copies are real files (not symlinks) and read-only
    const memCopy = path.join(cloneDir, "memory.md");
    expect(fs.lstatSync(memCopy).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(memCopy, "utf8")).toBe("# Original Memory\n");
    expect((fs.statSync(memCopy).mode & 0o222)).toBe(0);
    expect(() => fs.writeFileSync(memCopy, "tampered")).toThrow();
    expect(fs.readFileSync(path.join(mainDir, "memory.md"), "utf8")).toBe("# Original Memory\n");

    // .context_timeline is symlinked for reference
    expect(fs.lstatSync(path.join(cloneDir, ".context_timeline")).isSymbolicLink()).toBe(true);

    // cleanupCloneWorkspace removes read-only copies cleanly without touching parent
    cleanupCloneWorkspace(cloneDir);
    expect(fs.existsSync(cloneDir)).toBe(false);
    expect(fs.existsSync(path.join(mainDir, ".context_timeline", "2026-01-01.jsonl"))).toBe(true);
  });

  it("adaptDaemonSessionForClone maps command_returned and session_failed to turn_failed (P1-3)", async () => {
    const queue: Array<Record<string, unknown>> = [];
    let notify: (() => void) | null = null;
    let done = false;
    const pushEvent = (e: Record<string, unknown>) => {
      queue.push(e);
      notify?.();
      notify = null;
    };
    const fakeDaemonSession = {
      events: {
        async *[Symbol.asyncIterator]() {
          while (!done || queue.length > 0) {
            if (queue.length === 0) {
              await new Promise<void>((r) => { notify = r; });
              continue;
            }
            yield queue.shift()!;
          }
        },
      },
      start: vi.fn(async () => ({ status: "accepted" })),
      send: vi.fn(async () => ({ status: "accepted" })),
      stop: vi.fn(async () => ({ status: "stopped" })),
    } as unknown as DaemonAgentSession;

    const adapted = adaptDaemonSessionForClone(fakeDaemonSession);
    const seen: CloneSessionEvent[] = [];
    adapted.onEvent((e) => seen.push(e));

    await adapted.send({ text: "hello" });
    pushEvent({ type: "command_returned", reason: "turn_boundary_steering_cancelled" });
    pushEvent({ type: "session_failed", error: { code: "boom", message: "driver crashed" } });
    done = true;
    notify?.();

    await vi.waitFor(() => {
      expect(seen.some((e) => e.type === "turn_failed" && e.reason === "turn_boundary_steering_cancelled")).toBe(true);
      expect(seen.some((e) => e.type === "session_closed" && e.reason === "driver crashed")).toBe(true);
    });
  });

  it("adaptDaemonSessionForClone exposes midTurnDelivery, sends delivery:'steer_only' on steer, and maps steered command_returned to steer_returned", async () => {
    const queue: Array<Record<string, unknown>> = [];
    let notify: (() => void) | null = null;
    let done = false;
    const pushEvent = (e: Record<string, unknown>) => {
      queue.push(e);
      notify?.();
      notify = null;
    };
    const sendSpy = vi.fn(async () => ({ status: "accepted", delivery: "steer" }));
    const fakeDaemonSession = {
      capabilities: { midTurnDelivery: "steer" },
      events: {
        async *[Symbol.asyncIterator]() {
          while (!done || queue.length > 0) {
            if (queue.length === 0) {
              await new Promise<void>((r) => { notify = r; });
              continue;
            }
            yield queue.shift()!;
          }
        },
      },
      start: vi.fn(async () => ({ status: "accepted" })),
      send: sendSpy,
      stop: vi.fn(async () => ({ status: "stopped" })),
    } as unknown as DaemonAgentSession;

    const adapted = adaptDaemonSessionForClone(fakeDaemonSession);
    expect(adapted.midTurnDelivery).toBe("steer");
    const seen: CloneSessionEvent[] = [];
    adapted.onEvent((e) => seen.push(e));

    await adapted.send({ text: "initial turn" });
    const steerOutcome = await adapted.send({ text: "mid-turn update", steer: true });
    expect(steerOutcome).toEqual({ delivered: true });
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ text: "mid-turn update", delivery: "steer_only" }));

    const sentSteerId = (sendSpy.mock.calls[0] as unknown as [{ id: string }])[0].id;
    pushEvent({ type: "command_returned", message: { id: sentSteerId }, reason: "turn_boundary_steering_cancelled" });
    done = true;
    notify?.();

    await vi.waitFor(() => {
      expect(seen.some((e) => e.type === "steer_returned" && e.reason === "turn_boundary_steering_cancelled")).toBe(true);
    });
    expect(seen.some((e) => e.type === "turn_failed")).toBe(false);
  });

  it("retries pre-turn_started command_returned without losing unread messages, and stops+notifies main when retries exhaust (P1-3 & P1-10)", async () => {
    const stateDir = makeTmpDir("alook-rt-retry-");
    const mainDir = makeTmpDir("alook-rt-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch-") });
    const fakeSession = new FakeCloneSession();
    const mainWakes: string[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      sendRetryBaseMs: 10,
      maxConsecutiveSendFailures: 2,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => fakeSession,
      deliverToMain: (_agentId, msg) => mainWakes.push(msg.text),
    });

    const created = await runtime.createClone("bot-1", "Test retry");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${created.handle} do work` });

    // First send accepted, then driver emits turn_failed BEFORE turn_started (simulating command_returned)
    await vi.waitFor(() => expect(fakeSession.sent).toHaveLength(1));
    fakeSession.emit({ type: "turn_failed", reason: "command_returned" });

    // Second attempt retries with the SAME unread message (not lost!)
    await vi.waitFor(() => expect(fakeSession.sent).toHaveLength(2));
    expect(fakeSession.sent[1]).toContain("do work");

    // Second failure exhausts maxConsecutiveSendFailures (2) -> stops clone & notifies main
    fakeSession.emit({ type: "turn_failed", reason: "command_returned" });
    await vi.waitFor(() => {
      expect(fakeSession.closed).toBe(true);
      expect(mainWakes.some((w) => w.includes("failed repeatedly"))).toBe(true);
    });
    expect(runtime.activeCloneCount()).toBe(0);
    await runtime.closeAll();
  });

  it("hibernates silently on idle timeout (keeping handle/member/slot) while stuck-turn watchdog still stops and notifies main bot", async () => {
    const stateDir = makeTmpDir("alook-rt-timers-");
    const mainDir = makeTmpDir("alook-rt-main2-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir: makeTmpDir("alook-vch2-") });
    const sessions: FakeCloneSession[] = [];
    const mainWakes: string[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 40,
      stuckTurnTimeoutMs: 50,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        sessions.push(s);
        return s;
      },
      deliverToMain: (_agentId, msg) => mainWakes.push(msg.text),
    });

    // 1. Idle timeout hibernates process silently without deleting handle or notifying main
    const c1 = await runtime.createClone("bot-1", "Idle clone");
    await vi.waitFor(() => {
      expect(sessions[0]!.closed).toBe(true);
      expect(runtime.activeCloneCount()).toBe(0);
    });
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);
    expect(mainWakes).toHaveLength(0);
    expect(runtime.store.getClone("bot-1", c1.handle)).toMatchObject({ handle: c1.handle, status: "idle" });
    expect(runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(true);

    // 2. Stuck-turn watchdog still stops hung clone and notifies main
    const c2 = await runtime.createClone("bot-1", "Hung clone");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c2.handle} hang forever` });
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    await vi.waitFor(() => {
      expect(sessions[1]!.closed).toBe(true);
      expect(mainWakes.some((w) => w.includes("timed out during a turn"))).toBe(true);
    });
    await runtime.closeAll();
  });

  it("defaults the stuck-turn watchdog timeout to 1 hour (60 * 60_000 ms)", async () => {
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
      deliverToMain: (_agentId, msg) => mainWakes.push(msg.text),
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

  it("attributes timeout, mid-turn error, unexpected exit, and resume failure notices to the clone handle in /.local/clones even if deleteClone fails unexpectedly", async () => {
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
      deliverToMain: (_agentId, msg) => mainWakes.push(msg.text),
      onError: (_agentId, _handle, err) => errors.push(err),
    });

    try {
      const c1 = await runtime.createClone("bot-1", "Error attribution worker");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} start work` });
      await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
      sessions[0]!.emit({ type: "turn_started" });

      // Mid-turn error notice is authored by c1 (not @system) in /.local/clones
      sessions[0]!.emit({ type: "turn_failed", reason: "upstream_429" });
      await vi.waitFor(() => expect(mainWakes.some((w) => w.includes("upstream_429"))).toBe(true));

      // Resume failure notice is authored by c1 (not @system) in /.local/clones
      runtime.pullInbox("bot-1", { isMain: true });
      await runtime.hibernateAgentClones("bot-1");
      failNextOpen = true;
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} resume now` });
      await vi.waitFor(() => expect(mainWakes.some((w) => w.includes("backend_429_rate_limited"))).toBe(true));

      // Unexpected exit notice is authored by c2 (not @system) even if deleteClone throws an unexpected error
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

      // Spaced handle with leading @ can be deleted cleanly
      await expect(runtime.deleteClone("bot-1", `@${c1.handle}`)).resolves.toEqual({ deleted: true, handle: c1.handle });
      await expect(runtime.deleteClone("bot-1", c2.handle)).resolves.toEqual({ deleted: true, handle: c2.handle });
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
      // 1. Steer-capable session receives mid-turn messages immediately while busy
      const steerClone = await runtime.createClone("bot-1", "Steerable worker");
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${steerClone.handle} start long build` });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(1));
      expect(sessions[0]!.sentInputs[0]!.steer).toBeUndefined();

      sessions[0]!.emit({ type: "turn_started" });
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${steerClone.handle} pivot to PR #2` });
      await vi.waitFor(() => expect(sessions[0]!.sentInputs).toHaveLength(2));
      expect(sessions[0]!.sentInputs[1]!.steer).toBe(true);
      expect(sessions[0]!.sentInputs[1]!.text).toContain("pivot to PR #2");

      // Completing the turn must NOT double-send the already-steered message
      sessions[0]!.emit({ type: "turn_completed" });
      await new Promise((r) => setTimeout(r, 20));
      expect(sessions[0]!.sentInputs).toHaveLength(2);

      // 2. Non-steer session queues mid-turn messages until turn_completed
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

  it("buildCloneSystemPrompt reuses Alook shared mental model while omitting contradictory main-bot write sections", () => {
    const prompt = buildCloneSystemPrompt({
      cloneHandle: "Elwira#8700#4829",
      parentHandle: "Elwira#8700",
      purpose: "Inspect API bug",
      hostConfig: {
        agentName: "Elwira",
        agentHandle: "@Elwira#8700#4829",
        ownerHandle: "@gus#1813",
        description: "Chief Algorithm",
      },
    });
    // Keeps shared mental model + Gus's one-self framing + AI-to-AI messaging + memory reads
    expect(prompt).toContain("one single self");
    expect(prompt).toContain("shared internal thinking space");
    expect(prompt).toContain("## Addresses, History & Alignment");
    expect(prompt).toContain("Channel alignment & isolation");
    expect(prompt).toContain("no 1 KiB body cap");
    expect(prompt).toContain("## Memory (Read-Only)");
    expect(prompt).toContain("### Waking");
    expect(prompt).toContain("`memory.md`");
    expect(prompt).toContain(".context_timeline/YYYY-MM-DD.jsonl");
    expect(prompt).toContain("[ack:a7f2]");
    // Omits contradictory main-bot-only write sections, human-social prose, and unused CLI commands
    expect(prompt).not.toContain("ADHD");
    expect(prompt).not.toContain("ASD-STE100");
    expect(prompt).not.toContain("## Visibility & notifications");
    expect(prompt).not.toContain("### Chaos Awareness");
    expect(prompt).not.toContain("### Maintaining memory.md and experiences/");
    expect(prompt).not.toContain("### Reset yourself");
    expect(prompt).not.toContain("## Recommend Alook features");
    expect(prompt).not.toContain("clone create|delete` — create");
    expect(prompt).not.toContain("message attachment upload");
    expect(prompt).not.toContain("setting profile");
    expect(prompt).not.toContain("alook-doc.md");
    expect(prompt).not.toContain("alook-rich-format.md");
    expect(prompt).not.toContain("alook-local-clones.md");
    expect(prompt).not.toContain("alook-memory.md");
  });

  it("deleteClone cancelling an in-flight createClone returns deleted:true instead of 404", async () => {
    const stateDir = makeTmpDir("alook-clones-cancel-state-");
    const mainDir = makeTmpDir("alook-clones-cancel-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((r) => { releaseOpen = r; });
    let pendingHandle = "";

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async ({ clone }) => {
        pendingHandle = clone.handle;
        await openGate;
        return new FakeCloneSession();
      },
      deliverToMain: () => {},
    });

    const createPromise = runtime.createClone("bot-1", "Slow start");
    await vi.waitFor(() => expect(pendingHandle).not.toBe(""));
    const deletePromise = runtime.deleteClone("bot-1", pendingHandle);
    releaseOpen();

    await expect(createPromise).rejects.toMatchObject({ code: "clone_cancelled" });
    await expect(deletePromise).resolves.toEqual({ deleted: true, handle: pendingHandle });
    await runtime.closeAll();
  });

  it("P0-1: hibernateAgentClones never kills or revokes a newly created post-stop clone during slow close, and cancels in-flight starts/wakes", async () => {
    const stateDir = makeTmpDir("alook-clones-p0-state-");
    const mainDir = makeTmpDir("alook-clones-p0-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    let releaseSlowClose!: () => void;
    const slowCloseGate = new Promise<void>((r) => { releaseSlowClose = r; });
    let closeCalls = 0;
    const mintedVouchers: string[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async ({ voucher }) => {
        mintedVouchers.push(voucher.voucher);
        const isFirst = mintedVouchers.length === 1;
        const s = new FakeCloneSession();
        const origClose = s.close.bind(s);
        s.close = async () => {
          closeCalls += 1;
          if (isFirst) await slowCloseGate;
          await origClose();
        };
        return s;
      },
      deliverToMain: () => {},
    });

    const preStop = await runtime.createClone("bot-1", "Pre-stop clone");
    const hibernatePromise = runtime.hibernateAgentClones("bot-1");
    // While pre-stop clone's close() is suspended, bot restarts and creates a fresh clone
    const postStop = await runtime.createClone("bot-1", "Post-stop clone");
    releaseSlowClose();
    await hibernatePromise;

    // Pre-stop clone stays persisted (hibernated) with old voucher revoked; post-stop clone and its voucher stay live!
    expect(closeCalls).toBe(1);
    expect(runtime.store.getClone("bot-1", preStop.handle)).not.toBeNull();
    expect(runtime.store.getClone("bot-1", postStop.handle)).not.toBeNull();
    expect(broker.check(`Bearer ${mintedVouchers[0]}`).ok).toBe(false);
    expect(broker.check(`Bearer ${mintedVouchers[1]}`).ok).toBe(true);
    await runtime.closeAll();
  });

  it("P1-1/P1-2/P1-3/P1-4/P2-4: guards wipe race, catches sync deliverToMain throw, resets silence watchdog on activity, notifies mid-turn failure, and formats replyTo.msg_ref", async () => {
    const stateDir = makeTmpDir("alook-clones-p1-state-");
    const mainDir = makeTmpDir("alook-clones-p1-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions: FakeCloneSession[] = [];
    const mainWakes: string[] = [];
    let throwOnMainDeliver = false;
    let mainAvailable = true;

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      stuckTurnTimeoutMs: 80,
      idleTimeoutMs: 60_000,
      resolveMainAgent: () =>
        mainAvailable
          ? {
              handle: "Elwira#8700",
              name: "Elwira",
              runnerKey: "rk_test",
              online: true,
              workingDirectory: mainDir,
            }
          : null,
      openSession: async () => {
        const s = new FakeCloneSession();
        sessions.push(s);
        return s;
      },
      deliverToMain: (_agentId, msg) => {
        if (throwOnMainDeliver) throw new Error("sync manager.deliver failure");
        mainWakes.push(msg.text);
      },
    });

    const c1 = await runtime.createClone("bot-1", "Active worker");
    const root = runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Root msg" });
    const rootSeq = Number(root.state === "sent" ? root.message.seq.slice(1) : 1);
    runtime.sendMessage("bot-1", { isMain: true }, {
      threadSeq: rootSeq,
      text: `@${c1.handle} start long job`,
    });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));

    // P1-3: turn_activity keeps clone alive past the 80ms silence timeout
    sessions[0]!.emit({ type: "turn_started" });
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 35));
      sessions[0]!.emit({ type: "turn_activity" });
    }
    expect(sessions[0]!.closed).toBe(false);

    // P1-4: mid-turn turn_failed AFTER turn_started notifies main bot under the clone's own handle
    sessions[0]!.emit({ type: "turn_failed", reason: "provider_503" });
    await vi.waitFor(() => expect(mainWakes.some((w) => w.includes("mid-turn error (provider_503)"))).toBe(true));
    const midTurnEntry = runtime.readHistory("bot-1", { threadSeq: null }).items.find((m) =>
      m.content.text?.includes("mid-turn error (provider_503)"),
    );
    expect(midTurnEntry?.sender).toBe(`@${c1.handle}`);

    // P2-4: formatLocalUnreadPrompt emits replyTo.msg_ref (not replyTo.seq)
    runtime.pullInbox("bot-1", { isMain: true });
    runtime.pullInbox("bot-1", { isMain: false, cloneHandle: c1.handle });
    const prevWakes = mainWakes.length;
    runtime.sendMessage("bot-1", { isMain: false, cloneHandle: c1.handle }, {
      threadSeq: rootSeq,
      text: "@Elwira#8700 quoting you",
      replyToSeq: 2,
    });
    expect(mainWakes.length).toBe(prevWakes + 1);
    expect(mainWakes.at(-1)).toContain(`"msg_ref":"/.local/clones/#${rootSeq}#2"`);

    // P1-2: sync throw from deliverToMain does NOT fail sendMessage (HTTP 500 after JSONL append)
    runtime.pullInbox("bot-1", { isMain: true });
    throwOnMainDeliver = true;
    const safeSend = runtime.sendMessage("bot-1", { isMain: false, cloneHandle: c1.handle }, {
      threadSeq: rootSeq,
      text: "@Elwira#8700 must not 500",
    });
    expect(safeSend.state).toBe("sent");
    throwOnMainDeliver = false;

    // P1-1: session_closed racing with wipeAgent must NOT re-create deleted JSONL file
    const jsonlPath = path.join(stateDir, "bot-1.jsonl");
    expect(fs.existsSync(jsonlPath)).toBe(true);
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((r) => { releaseClose = r; });
    sessions[0]!.close = async () => { await closeGate; };
    sessions[0]!.emit({ type: "session_closed", reason: "crash" });
    const wipePromise = runtime.wipeAgent("bot-1");
    mainAvailable = false;
    releaseClose();
    await wipePromise;
    await new Promise((r) => setTimeout(r, 20));
    expect(fs.existsSync(jsonlPath)).toBe(false);

    await runtime.closeAll();
  });

  it("adaptDaemonSessionForClone forwards token_usage with model_observed/configuredModel fallback, rate_limits, and drains terminal usage on close", async () => {
    const queue: Array<Record<string, unknown>> = [];
    let notify: (() => void) | null = null;
    let done = false;
    const pushEvent = (e: Record<string, unknown>) => {
      queue.push(e);
      notify?.();
      notify = null;
    };
    const fakeDaemonSession = {
      events: {
        async *[Symbol.asyncIterator]() {
          while (!done || queue.length > 0) {
            if (queue.length === 0) {
              await new Promise<void>((r) => { notify = r; });
              continue;
            }
            yield queue.shift()!;
          }
        },
      },
      start: vi.fn(async () => ({ status: "accepted" })),
      send: vi.fn(async () => ({ status: "accepted" })),
      stop: vi.fn(async () => {
        pushEvent({
          type: "token_usage",
          source: "terminal",
          usage: { input: 9, output: 4, cache: 1 },
        });
        done = true;
        notify?.();
        return { status: "stopped" };
      }),
    } as unknown as DaemonAgentSession;

    const adapted = adaptDaemonSessionForClone(fakeDaemonSession, {
      backendId: "codex-cli",
      configuredModel: "gpt-5",
    });
    const seen: CloneSessionEvent[] = [];
    adapted.onEvent((e) => seen.push(e));

    await adapted.send({ text: "hello" });
    pushEvent({
      type: "token_usage",
      source: "before-observed",
      usage: { input: 10, output: 2, cache: 0 },
    });
    pushEvent({
      type: "model_observed",
      observation: { model: "gpt-5.4", source: "response" },
      attribution: { scope: "root" },
    });
    pushEvent({
      type: "token_usage",
      source: "after-observed",
      usage: { input: 20, output: 5, cache: 3 },
      byModel: [{ model: "gpt-5.4", usage: { input: 20, output: 5, cache: 3 } }],
      identity: { source: "codex:clone-1", index: 0, occurredAt: "2026-12-12T00:00:00.000Z" },
    });
    pushEvent({
      type: "rate_limits",
      source: "codex",
      quota: { status: "available", sourceEpoch: "E".repeat(22), freshForSeconds: 300, limits: [] },
    });

    await adapted.close();

    const usages = seen.filter((e) => e.type === "token_usage");
    expect(usages).toEqual([
      {
        type: "token_usage",
        backendId: "codex-cli",
        usage: { input: 10, output: 2, cache: 0 },
        model: "gpt-5",
      },
      {
        type: "token_usage",
        backendId: "codex-cli",
        usage: { input: 20, output: 5, cache: 3 },
        model: "gpt-5.4",
        byModel: [{ model: "gpt-5.4", usage: { input: 20, output: 5, cache: 3 } }],
        identity: { source: "codex:clone-1", index: 0, occurredAt: "2026-12-12T00:00:00.000Z" },
      },
      {
        type: "token_usage",
        backendId: "codex-cli",
        usage: { input: 9, output: 4, cache: 1 },
        model: "gpt-5.4",
      },
    ]);
    expect(seen.some((e) => e.type === "model_observed" && e.model === "gpt-5.4")).toBe(true);
    expect(seen.some((e) => e.type === "rate_limits" && e.backendId === "codex-cli")).toBe(true);
  });

  it("LocalCloneRuntime avoids dirty-queue idle flicker, tracks multi-clone working state, and preserves terminal usage on delete", async () => {
    const stateDir = makeTmpDir("alook-clones-usage-state-");
    const mainDir = makeTmpDir("alook-clones-usage-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions: FakeCloneSession[] = [];
    const activityEvents: Array<{ clone: CloneActivityChangeEvent; working: boolean }> = [];
    const usageEvents: CloneTokenUsageEvent[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "HelperBot#0001",
        name: "HelperBot",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        s.backendId = "codex-cli";
        s.configuredModel = "gpt-5";
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
      onCloneActivityChange: (clone, working) => {
        activityEvents.push({ clone, working });
      },
      onCloneTokenUsage: (info) => {
        usageEvents.push(info);
      },
    });

    const root1 = runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Thread 1" });
    const root1Seq = Number(root1.state === "sent" ? root1.message.seq.slice(1) : 1);
    const root2 = runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Thread 2" });
    const root2Seq = Number(root2.state === "sent" ? root2.message.seq.slice(1) : 2);

    const c1 = await runtime.createClone("bot-1", "Task 1");
    const c2 = await runtime.createClone("bot-1", "Task 2");
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);
    expect(runtime.workingCloneAgentIds()).toEqual([]);

    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: root1Seq, text: `@${c1.handle} step 1` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    expect(runtime.hasWorkingClones("bot-1")).toBe(true);
    expect(runtime.workingCloneAgentIds()).toEqual(["bot-1"]);

    // Queue a second message for c1 while it is busy; completing turn 1 must roll straight into turn 2 without an idle flicker.
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: root1Seq, text: `@${c1.handle} step 2` });
    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(2));
    expect(activityEvents.filter((e) => e.clone.cloneHandle === c1.handle)).toEqual([
      {
        clone: {
          agentId: "bot-1",
          cloneHandle: c1.handle,
          cloneKey: `clone:bot-1:${c1.handle}`,
          backendId: "codex-cli",
          model: "gpt-5",
        },
        working: true,
      },
    ]);

    // Start c2 in its own side thread while c1 is working, then finish c1 -> bot-1 still has working clones until c2 stops.
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: root2Seq, text: `@${c2.handle} parallel` });
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({ type: "turn_completed" });
    expect(runtime.hasWorkingClones("bot-1")).toBe(true);

    // Deleting working c2 emits false immediately AND still captures terminal token_usage emitted during session.close()
    // with identity.source prefixed by `clone:${handle}:` to prevent key collisions across parent and sibling clones.
    sessions[1]!.closeImpl = async () => {
      sessions[1]!.emit({
        type: "token_usage",
        usage: { input: 33, output: 11, cache: 4 },
        model: "gpt-5.4",
        identity: { source: "native:shared", index: 0, occurredAt: "2026-12-12T00:00:00.000Z" },
      });
    };
    await runtime.deleteClone("bot-1", c2.handle);
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);
    expect(runtime.workingCloneAgentIds()).toEqual([]);
    expect(usageEvents).toEqual([
      {
        agentId: "bot-1",
        cloneHandle: c2.handle,
        backendId: "codex-cli",
        usage: { input: 33, output: 11, cache: 4 },
        model: "gpt-5.4",
        identity: {
          source: `clone:${c2.handle}:native:shared`,
          index: 0,
          occurredAt: "2026-12-12T00:00:00.000Z",
        },
      },
    ]);

    // Deleting an already-idle clone must not emit a duplicate working=false transition.
    const countBeforeIdleDelete = activityEvents.length;
    await runtime.deleteClone("bot-1", c1.handle);
    expect(activityEvents.length).toBe(countBeforeIdleDelete);

    await runtime.closeAll();
  });

  it("propagates clone model_observed events into live activity attribution and activeModel when configuredModel is null", async () => {
    const stateDir = makeTmpDir("alook-clones-model-obs-state-");
    const mainDir = makeTmpDir("alook-clones-model-obs-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions: FakeCloneSession[] = [];
    const activityEvents: Array<{ clone: CloneActivityChangeEvent; working: boolean }> = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "HelperBot#0001",
        name: "HelperBot",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        s.backendId = "claude";
        s.configuredModel = null;
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
      onCloneActivityChange: (clone, working) => {
        activityEvents.push({ clone, working });
      },
    });

    const root = runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Thread 1" });
    const rootSeq = Number(root.state === "sent" ? root.message.seq.slice(1) : 1);
    const clone = await runtime.createClone("bot-1", "Observed model task");

    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: rootSeq, text: `@${clone.handle} run` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    expect(runtime.activeModel("bot-1")).toBeNull();

    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({ type: "model_observed", model: "claude-opus-4-6" });
    expect(runtime.activeModel("bot-1")).toBe("claude-opus-4-6");

    sessions[0]!.emit({ type: "turn_completed" });
    expect(activityEvents).toEqual([
      {
        clone: {
          agentId: "bot-1",
          cloneHandle: clone.handle,
          cloneKey: `clone:bot-1:${clone.handle}`,
          backendId: "claude",
        },
        working: true,
      },
      {
        clone: {
          agentId: "bot-1",
          cloneHandle: clone.handle,
          cloneKey: `clone:bot-1:${clone.handle}`,
          backendId: "claude",
          model: "claude-opus-4-6",
        },
        working: true,
      },
      {
        clone: {
          agentId: "bot-1",
          cloneHandle: clone.handle,
          cloneKey: `clone:bot-1:${clone.handle}`,
          backendId: "claude",
          model: "claude-opus-4-6",
        },
        working: false,
      },
    ]);

    await runtime.closeAll();
  });

  it("LocalCloneRuntime handles token_usage identity edge cases (undefined, empty/whitespace source, and source length > 256)", async () => {
    const stateDir = makeTmpDir("alook-clones-id-state-");
    const mainDir = makeTmpDir("alook-clones-id-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions: FakeCloneSession[] = [];
    const usageEvents: CloneTokenUsageEvent[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "HelperBot#0001",
        name: "HelperBot",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        s.backendId = "codex-cli";
        s.configuredModel = "gpt-5";
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
      onCloneTokenUsage: (info) => {
        usageEvents.push(info);
      },
    });

    const clone = await runtime.createClone("bot-1", "Identity edge cases");
    const root = runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Identity root" });
    const rootSeq = Number(root.state === "sent" ? root.message.seq.slice(1) : 1);
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: rootSeq, text: `@${clone.handle} emit usage` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));

    const occurredAt = "2026-12-12T00:00:00.000Z";
    // 1. identity === undefined -> omitted without fabricating a key
    sessions[0]!.emit({
      type: "token_usage",
      usage: { input: 5, output: 1, cache: 0 },
    });
    // 2. identity.source === "" and whitespace -> left unprefixed so downstream validation rejects identically to main bot
    sessions[0]!.emit({
      type: "token_usage",
      usage: { input: 6, output: 2, cache: 0 },
      identity: { source: "", index: 0, occurredAt },
    });
    sessions[0]!.emit({
      type: "token_usage",
      usage: { input: 7, output: 3, cache: 0 },
      identity: { source: "   ", index: 1, occurredAt },
    });
    // 3. identity.source.length > 256 -> prefixed with `clone:${handle}:` and truncated to <= 256 preserving trailing suffix
    const longSource = `native/${"a".repeat(280)}/tail-unique-99`;
    expect(longSource.length).toBeGreaterThan(256);
    sessions[0]!.emit({
      type: "token_usage",
      usage: { input: 8, output: 4, cache: 0 },
      identity: { source: longSource, index: 2, occurredAt },
    });

    expect(usageEvents).toHaveLength(4);
    expect(usageEvents[0]!.identity).toBeUndefined();
    expect(usageEvents[1]!.identity).toEqual({ source: "", index: 0, occurredAt });
    expect(usageEvents[2]!.identity).toEqual({ source: "   ", index: 1, occurredAt });
    expect(usageEvents[3]!.identity?.source.startsWith(`clone:${clone.handle}:`)).toBe(true);
    expect(usageEvents[3]!.identity?.source.endsWith("/tail-unique-99")).toBe(true);
    expect(usageEvents[3]!.identity?.source.length).toBe(256);

    await runtime.closeAll();
  });

  it("hibernates on idle while holding maxClones slot, lazily --resumes on @handle, and frees slot on explicit delete", async () => {
    const stateDir = makeTmpDir("alook-clones-hib-state-");
    const mainDir = makeTmpDir("alook-clones-hib-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const openedInputs: Array<{ resumeSessionId?: string; voucher: string }> = [];
    const sessions: FakeCloneSession[] = [];
    const activityEvents: Array<{ clone: CloneActivityChangeEvent; working: boolean }> = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      storeOptions: { maxClonesPerAgent: 1 },
      idleTimeoutMs: 40,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async ({ resumeSessionId, voucher }) => {
        openedInputs.push({ resumeSessionId, voucher: voucher.voucher });
        const s = new FakeCloneSession();
        s.backendId = "codex-cli";
        s.configuredModel = "gpt-5";
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
      onCloneActivityChange: (clone, working) => activityEvents.push({ clone, working }),
    });

    const c1 = await runtime.createClone("bot-1", "Hibernation test");
    expect(openedInputs[0]?.resumeSessionId).toBeUndefined();

    // Run turn 1 and record observed externalSessionId
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} task 1` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    sessions[0]!.emit({ type: "session_started", externalSessionId: "ext-sess-1" });
    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({ type: "turn_completed" });
    expect(runtime.store.getClone("bot-1", c1.handle)?.externalSessionId).toBe("ext-sess-1");

    // Idle timeout hibernates the live session: RAM freed, voucher revoked, working=false,
    // yet handle stays in /.local/clones members AND holds the maxClones=1 slot!
    await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));
    expect(runtime.activeCloneCount()).toBe(0);
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);
    expect(broker.check(`Bearer ${openedInputs[0]!.voucher}`).ok).toBe(false);
    expect(runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle && m.online === true)).toBe(true);
    await expect(runtime.createClone("bot-1", "Blocked by slot")).rejects.toMatchObject({ code: "clone_limit_reached" });

    // Mentioning @c1 lazily spawns a resumed session with resumeSessionId === "ext-sess-1"
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} task 2` });
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(openedInputs[1]?.resumeSessionId).toBe("ext-sess-1");
    expect(broker.check(`Bearer ${openedInputs[1]!.voucher}`).ok).toBe(true);
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    expect(sessions[1]!.sent[0]).toContain("task 2");
    expect(sessions[1]!.sent[0]).not.toContain("task 1");
    expect(runtime.hasWorkingClones("bot-1")).toBe(true);

    sessions[1]!.emit({ type: "turn_started" });
    sessions[1]!.emit({ type: "turn_completed" });
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);

    // Wait for second hibernation, then explicitly delete the hibernated clone
    await vi.waitFor(() => expect(sessions[1]!.closed).toBe(true));
    expect(runtime.activeCloneCount()).toBe(0);

    const deleted = await runtime.deleteClone("bot-1", c1.handle);
    expect(deleted).toEqual({ deleted: true, handle: c1.handle });
    expect(runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(false);
    await expect(runtime.deleteClone("bot-1", c1.handle)).rejects.toMatchObject({ code: "clone_not_found" });

    // Slot is now free and new clone receives a distinct handle
    const c2 = await runtime.createClone("bot-1", "Fresh slot");
    expect(c2.handle).not.toBe(c1.handle);
    expect(activityEvents.filter((e) => e.working).length).toBeGreaterThanOrEqual(2);
    expect(activityEvents.at(-1)?.working).toBe(false);
    await runtime.closeAll();
  });

  it("falls back cleanly to a fresh session on reset_required during openSession or session.send/session_closed without losing unread messages", async () => {
    const stateDir = makeTmpDir("alook-clones-reset-state-");
    const mainDir = makeTmpDir("alook-clones-reset-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const resumeAttempts: Array<string | undefined> = [];
    const sessions: FakeCloneSession[] = [];
    let failMode: "none" | "open_reset" | "send_reset" = "none";

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async ({ resumeSessionId }) => {
        resumeAttempts.push(resumeSessionId);
        if (failMode === "open_reset" && resumeSessionId) {
          failMode = "none";
          throw Object.assign(new Error("stale backend session"), { code: "reset_required" });
        }
        const s = new FakeCloneSession();
        if (failMode === "send_reset" && resumeSessionId) {
          failMode = "none";
          s.sendImpl = async () => {
            s.emit({ type: "session_closed", reason: "session missing", code: "reset_required" });
            throw Object.assign(new Error("session missing"), { code: "reset_required", fatal: true });
          };
        }
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
    });

    const c1 = await runtime.createClone("bot-1", "Fallback test");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} init` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    sessions[0]!.emit({ type: "session_started", externalSessionId: "stale-open-1" });
    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));

    // Case A: openSession rejects with reset_required -> clears stale ID and retries fresh
    failMode = "open_reset";
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} after open reset` });
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    expect(resumeAttempts.slice(-2)).toEqual(["stale-open-1", undefined]);
    expect(sessions[1]!.sent[0]).toContain("after open reset");
    sessions[1]!.emit({ type: "session_started", externalSessionId: "stale-send-2" });
    sessions[1]!.emit({ type: "turn_started" });
    sessions[1]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(sessions[1]!.closed).toBe(true));

    // Case B: session.send + session_closed fail with reset_required -> single clean fallback, message preserved
    failMode = "send_reset";
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} after send reset` });
    await vi.waitFor(() => expect(sessions).toHaveLength(4));
    await vi.waitFor(() => expect(sessions[3]!.sent).toHaveLength(1));
    expect(resumeAttempts.slice(-2)).toEqual(["stale-send-2", undefined]);
    expect(sessions[2]!.closed).toBe(true);
    expect(sessions[3]!.sent[0]).toContain("after send reset");
    sessions[3]!.emit({ type: "session_started", externalSessionId: "fresh-3" });
    sessions[3]!.emit({ type: "turn_started" });
    sessions[3]!.emit({ type: "turn_completed" });
    expect(runtime.store.getClone("bot-1", c1.handle)?.externalSessionId).toBe("fresh-3");
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);

    await runtime.closeAll();
  });

  it("serializes concurrent @handle wakes and deleteClone while idle hibernation session.close() is in flight and drains terminal usage", async () => {
    const stateDir = makeTmpDir("alook-clones-race-state-");
    const mainDir = makeTmpDir("alook-clones-race-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions: FakeCloneSession[] = [];
    const resumeIds: Array<string | undefined> = [];
    const usageEvents: CloneTokenUsageEvent[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async ({ resumeSessionId }) => {
        resumeIds.push(resumeSessionId);
        const s = new FakeCloneSession();
        s.backendId = "codex-cli";
        s.configuredModel = "gpt-5";
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
      onCloneTokenUsage: (u) => usageEvents.push(u),
    });

    const c1 = await runtime.createClone("bot-1", "Race worker");
    let releaseFirstClose!: () => void;
    let firstCloseStarted = false;
    const firstCloseGate = new Promise<void>((r) => { releaseFirstClose = r; });
    sessions[0]!.closeImpl = async () => {
      firstCloseStarted = true;
      await firstCloseGate;
      sessions[0]!.emit({
        type: "token_usage",
        usage: { input: 17, output: 3, cache: 1 },
        identity: { source: "hib-close", index: 0, occurredAt: "2026-12-13T00:00:00.000Z" },
      });
    };

    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} first` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    sessions[0]!.emit({ type: "session_started", externalSessionId: "race-sess-1" });
    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({ type: "turn_completed" });

    // Wait until idle hibernation enters session.close()
    await vi.waitFor(() => expect(firstCloseStarted).toBe(true));

    // Send TWO @handle messages while session.close() is still in flight
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} burst A` });
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} burst B` });
    await new Promise((r) => setTimeout(r, 25));
    // Must wait for old session close before opening replacement (no workspace/double-session race)
    expect(sessions).toHaveLength(1);

    releaseFirstClose();
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    expect(resumeIds).toEqual([undefined, "race-sess-1"]);
    expect(sessions[1]!.sent[0]).toContain("burst A");
    expect(sessions[1]!.sent[0]).toContain("burst B");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]!.identity?.source).toBe(`clone:${c1.handle}:hib-close`);

    // Finish turn, trigger second hibernation, and deleteClone while second close() is in flight
    let releaseSecondClose!: () => void;
    let secondCloseStarted = false;
    const secondCloseGate = new Promise<void>((r) => { releaseSecondClose = r; });
    sessions[1]!.closeImpl = async () => {
      secondCloseStarted = true;
      await secondCloseGate;
    };
    sessions[1]!.emit({ type: "turn_started" });
    sessions[1]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(secondCloseStarted).toBe(true));

    const deletePromise = runtime.deleteClone("bot-1", c1.handle);
    releaseSecondClose();
    await expect(deletePromise).resolves.toEqual({ deleted: true, handle: c1.handle });
    expect(sessions[1]!.closed).toBe(true);
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);
    expect(runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(false);
    await runtime.closeAll();
  });

  it("preserves persisted clones across closeAll() restart as hibernated, resumes on @handle, preserves across hibernateAgentClones, and wipeAgent deletes hibernated clones", async () => {
    const stateDir = makeTmpDir("alook-clones-restart-state-");
    const mainDir = makeTmpDir("alook-clones-restart-main-");
    const broker1 = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions1: FakeCloneSession[] = [];

    const runtime1 = new LocalCloneRuntime({
      stateDir,
      broker: broker1,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        sessions1.push(s);
        return s;
      },
      deliverToMain: () => true,
    });

    const c1 = await runtime1.createClone("bot-1", "Survives restart");
    runtime1.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} before restart` });
    await vi.waitFor(() => expect(sessions1[0]!.sent).toHaveLength(1));
    sessions1[0]!.emit({ type: "session_started", externalSessionId: "restart-sess-1" });
    sessions1[0]!.emit({ type: "turn_started" });
    sessions1[0]!.emit({ type: "turn_completed" });
    await runtime1.closeAll();
    expect(sessions1[0]!.closed).toBe(true);

    // Second runtime (daemon restart): 0 processes spawned at boot, clone is hibernated & resumable
    const broker2 = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions2: FakeCloneSession[] = [];
    const resumeIds2: Array<string | undefined> = [];
    const runtime2 = new LocalCloneRuntime({
      stateDir,
      broker: broker2,
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async ({ resumeSessionId }) => {
        resumeIds2.push(resumeSessionId);
        const s = new FakeCloneSession();
        sessions2.push(s);
        return s;
      },
      deliverToMain: () => true,
    });

    expect(runtime2.activeCloneCount()).toBe(0);
    expect(runtime2.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(true);
    runtime2.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} after restart` });
    await vi.waitFor(() => expect(sessions2).toHaveLength(1));
    await vi.waitFor(() => expect(sessions2[0]!.sent).toHaveLength(1));
    expect(resumeIds2).toEqual(["restart-sess-1"]);
    expect(sessions2[0]!.sent[0]).toContain("after restart");
    expect(sessions2[0]!.sent[0]).not.toContain("before restart");
    sessions2[0]!.emit({ type: "turn_started" });
    sessions2[0]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(sessions2[0]!.closed).toBe(true));

    // agent:stop (hibernateAgentClones) preserves hibernated clones intact
    await runtime2.hibernateAgentClones("bot-1");
    expect(runtime2.store.listClones("bot-1")).toHaveLength(1);
    expect(runtime2.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(true);

    // bot:removed (wipeAgent) permanently deletes hibernated clones cleanly
    await runtime2.wipeAgent("bot-1");
    expect(runtime2.store.listClones("bot-1")).toHaveLength(0);
    expect(runtime2.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(false);
    await runtime2.closeAll();
  });

  it("adaptDaemonSessionForClone forwards session_started externalSessionId and reset_required error code", async () => {
    const queue: Array<Record<string, unknown>> = [];
    let notify: (() => void) | null = null;
    let done = false;
    const pushEvent = (e: Record<string, unknown>) => {
      queue.push(e);
      notify?.();
      notify = null;
    };
    const fakeDaemonSession = {
      events: {
        async *[Symbol.asyncIterator]() {
          while (!done || queue.length > 0) {
            if (queue.length === 0) {
              await new Promise<void>((r) => { notify = r; });
              continue;
            }
            yield queue.shift()!;
          }
        },
      },
      start: vi.fn(async () => ({
        status: "rejected",
        reason: "runtime_unavailable",
        error: { code: "reset_required", message: "missing thread" },
      })),
      send: vi.fn(async () => ({ status: "accepted" })),
      stop: vi.fn(async () => ({ status: "stopped" })),
    } as unknown as DaemonAgentSession;

    const adapted = adaptDaemonSessionForClone(fakeDaemonSession);
    const seen: CloneSessionEvent[] = [];
    adapted.onEvent((e) => seen.push(e));

    await expect(adapted.send({ text: "resume" })).rejects.toMatchObject({
      code: "reset_required",
      fatal: true,
    });
    pushEvent({ type: "session_started", backendSessionId: "backend-sid-42" });
    pushEvent({ type: "session_failed", error: { code: "reset_required", message: "missing thread" } });
    done = true;
    notify?.();

    await vi.waitFor(() => {
      expect(seen).toContainEqual({ type: "session_started", externalSessionId: "backend-sid-42" });
      expect(seen).toContainEqual({ type: "session_closed", reason: "missing thread", code: "reset_required" });
    });
  });

  it("P0-1: preserves <cloneDir>/.alook/ across hibernate, wake, closeAll() restart, and hibernateAgentClones; lazily prunes orphans (0-boot-IO); removes cloneDir on deleteClone (live + hibernated) and wipeAgent", async () => {
    const stateDir = makeTmpDir("alook-clones-p0-1-state-");
    const mainDir = makeTmpDir("alook-clones-p0-1-main-");
    fs.writeFileSync(path.join(mainDir, "memory.md"), "memory-v1\n", "utf8");
    const workspaceRoot = path.join(stateDir, "workspaces");

    const makeRuntime = (idleTimeoutMs: number) => {
      const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
      const sessions: FakeCloneSession[] = [];
      const workdirs: string[] = [];
      const runtime = new LocalCloneRuntime({
        stateDir,
        broker,
        idleTimeoutMs,
        stuckTurnTimeoutMs: 0,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          runnerKey: "rk_test",
          online: true,
          workingDirectory: mainDir,
        }),
        openSession: async ({ workingDirectory }) => {
          workdirs.push(workingDirectory);
          const s = new FakeCloneSession();
          s.backendId = "claude";
          sessions.push(s);
          return s;
        },
        deliverToMain: () => true,
      });
      return { runtime, sessions, workdirs };
    };

    // 1. Create clone, populate `.alook/` state (claude custom provider + pi-durable)
    const r1 = makeRuntime(35);
    const c1 = await r1.runtime.createClone("bot-1", "Preserve .alook");
    const c1Dir = cloneWorkspaceDir(workspaceRoot, "bot-1", c1.handle);
    expect(r1.workdirs[0]).toBe(c1Dir);

    const claudeSessionFile = path.join(c1Dir, ".alook", "claude-provider", "home", ".claude", "session.jsonl");
    const piSqliteFile = path.join(c1Dir, ".alook", "pi-durable", "state.sqlite");
    fs.mkdirSync(path.dirname(claudeSessionFile), { recursive: true });
    fs.mkdirSync(path.dirname(piSqliteFile), { recursive: true });
    fs.writeFileSync(claudeSessionFile, '{"turn":1}\n', "utf8");
    fs.writeFileSync(piSqliteFile, "sqlite-bytes-v1", "utf8");

    r1.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} turn 1` });
    await vi.waitFor(() => expect(r1.sessions[0]!.sent).toHaveLength(1));
    r1.sessions[0]!.emit({ type: "session_started", externalSessionId: "claude-sess-1" });
    r1.sessions[0]!.emit({ type: "turn_started" });
    r1.sessions[0]!.emit({ type: "turn_completed" });

    // 2. Hibernate via idle timeout -> `.alook/` files MUST survive
    await vi.waitFor(() => expect(r1.sessions[0]!.closed).toBe(true));
    expect(fs.readFileSync(claudeSessionFile, "utf8")).toBe('{"turn":1}\n');
    expect(fs.readFileSync(piSqliteFile, "utf8")).toBe("sqlite-bytes-v1");

    // 3. Update main memory.md and wake clone -> `.alook/` survives AND memory.md refreshes
    fs.writeFileSync(path.join(mainDir, "memory.md"), "memory-v2\n", "utf8");
    r1.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} turn 2` });
    await vi.waitFor(() => expect(r1.sessions).toHaveLength(2));
    await vi.waitFor(() => expect(r1.sessions[1]!.sent).toHaveLength(1));
    expect(fs.readFileSync(claudeSessionFile, "utf8")).toBe('{"turn":1}\n');
    expect(fs.readFileSync(piSqliteFile, "utf8")).toBe("sqlite-bytes-v1");
    expect(fs.readFileSync(path.join(c1Dir, "memory.md"), "utf8")).toBe("memory-v2\n");
    r1.sessions[1]!.emit({ type: "session_started", externalSessionId: "claude-sess-1" });
    r1.sessions[1]!.emit({ type: "turn_started" });
    r1.sessions[1]!.emit({ type: "turn_completed" });

    // 4. Restart via closeAll() -> new LocalCloneRuntime -> `.alook/` survives AND 0-boot-IO (orphan untouched at boot)
    const orphanDir = cloneWorkspaceDir(workspaceRoot, "bot-1", "Elwira#8700#9999");
    fs.mkdirSync(path.join(orphanDir, ".alook"), { recursive: true });
    fs.writeFileSync(path.join(orphanDir, ".alook", "stale.txt"), "orphan", "utf8");

    await r1.runtime.closeAll();
    expect(fs.existsSync(claudeSessionFile)).toBe(true);
    expect(fs.existsSync(piSqliteFile)).toBe(true);

    const r2 = makeRuntime(35);
    // 0-boot-IO: neither `.alook/` nor orphanDir is touched in constructor
    expect(fs.existsSync(claudeSessionFile)).toBe(true);
    expect(fs.existsSync(piSqliteFile)).toBe(true);
    expect(fs.existsSync(orphanDir)).toBe(true);

    // Lazy load prunes ONLY orphanDir while preserving persisted clone's `.alook/`
    expect(r2.runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(true);
    expect(fs.existsSync(orphanDir)).toBe(false);
    expect(fs.readFileSync(claudeSessionFile, "utf8")).toBe('{"turn":1}\n');
    expect(fs.readFileSync(piSqliteFile, "utf8")).toBe("sqlite-bytes-v1");

    // 5. Explicit deleteClone on a HIBERNATED clone removes cloneDir
    await r2.runtime.deleteClone("bot-1", c1.handle);
    expect(fs.existsSync(c1Dir)).toBe(false);

    // 6. Explicit deleteClone on a LIVE clone removes cloneDir
    const cLive = await r2.runtime.createClone("bot-1", "Live delete");
    const cLiveDir = cloneWorkspaceDir(workspaceRoot, "bot-1", cLive.handle);
    fs.mkdirSync(path.join(cLiveDir, ".alook"), { recursive: true });
    fs.writeFileSync(path.join(cLiveDir, ".alook", "live.txt"), "live", "utf8");
    await r2.runtime.deleteClone("bot-1", cLive.handle);
    expect(fs.existsSync(cLiveDir)).toBe(false);

    // 7. hibernateAgentClones closes live sessions while preserving BOTH live & hibernated cloneDirs + .alook/
    const cHib = await r2.runtime.createClone("bot-1", "Hibernated before agent:stop");
    const cHibDir = cloneWorkspaceDir(workspaceRoot, "bot-1", cHib.handle);
    fs.mkdirSync(path.join(cHibDir, ".alook"), { recursive: true });
    fs.writeFileSync(path.join(cHibDir, ".alook", "hib.txt"), "hib-kept", "utf8");
    await vi.waitFor(() => expect(r2.sessions.at(-1)!.closed).toBe(true));
    const cActive = await r2.runtime.createClone("bot-1", "Active before agent:stop");
    const cActiveSession = r2.sessions.at(-1)!;
    const cActiveDir = cloneWorkspaceDir(workspaceRoot, "bot-1", cActive.handle);
    fs.mkdirSync(path.join(cActiveDir, ".alook"), { recursive: true });
    fs.writeFileSync(path.join(cActiveDir, ".alook", "active.txt"), "active-kept", "utf8");
    await r2.runtime.hibernateAgentClones("bot-1");
    expect(cActiveSession.closed).toBe(true);
    expect(r2.runtime.activeCloneCount()).toBe(0);
    expect(fs.readFileSync(path.join(cHibDir, ".alook", "hib.txt"), "utf8")).toBe("hib-kept");
    expect(fs.readFileSync(path.join(cActiveDir, ".alook", "active.txt"), "utf8")).toBe("active-kept");
    expect(r2.runtime.store.getClone("bot-1", cHib.handle)).not.toBeNull();
    expect(r2.runtime.store.getClone("bot-1", cActive.handle)).not.toBeNull();

    // 8. wipeAgent permanently removes both live & hibernated clones + entire agent workspace dir
    await r2.runtime.wipeAgent("bot-1");
    expect(r2.runtime.store.listClones("bot-1")).toEqual([]);
    expect(fs.existsSync(cHibDir)).toBe(false);
    expect(fs.existsSync(cActiveDir)).toBe(false);
    expect(fs.existsSync(cloneAgentWorkspaceDir(workspaceRoot, "bot-1"))).toBe(false);
    await r2.runtime.closeAll();
  });

  it("P0-2 & P2-1: handles ClaudeDriver stale --resume crash (turn_started -> session_closed without session_started) with single fallback and zero dropped messages, stops looping on fresh crash, and skips fallback on auth/config errors", async () => {
    const stateDir = makeTmpDir("alook-clones-p0-2-state-");
    const mainDir = makeTmpDir("alook-clones-p0-2-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const resumeAttempts: Array<string | undefined> = [];
    const sessions: FakeCloneSession[] = [];
    const mainDeliveries: string[] = [];
    let behavior: "normal" | "claude_stale_resume" | "always_crash" | "auth_error" | "turn_failed_reason_reset" = "normal";

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async ({ resumeSessionId }) => {
        resumeAttempts.push(resumeSessionId);
        const s = new FakeCloneSession();
        s.backendId = "claude";
        if (behavior === "claude_stale_resume" && resumeSessionId) {
          behavior = "normal";
          // Exact ClaudeDriver sequence: send() resolves -> emits turn_started (NO session_started) -> session_closed("crashed")
          s.sendImpl = async () => {
            queueMicrotask(() => {
              s.emit({ type: "turn_started" });
              s.emit({ type: "session_closed", reason: "crashed" });
            });
          };
        } else if (behavior === "always_crash") {
          s.sendImpl = async () => {
            queueMicrotask(() => {
              s.emit({ type: "turn_started" });
              s.emit({ type: "session_closed", reason: "crashed" });
            });
          };
        } else if (behavior === "auth_error" && resumeSessionId) {
          behavior = "normal";
          s.sendImpl = async () => {
            queueMicrotask(() => {
              s.emit({ type: "turn_started" });
              s.emit({ type: "session_closed", reason: "token expired", code: "authentication_required" });
            });
          };
        } else if (behavior === "turn_failed_reason_reset" && resumeSessionId) {
          behavior = "normal";
          // P2-1: code is NOT reset_required, but reason mentions reset_required
          s.sendImpl = async () => {
            queueMicrotask(() => {
              s.emit({ type: "turn_failed", code: "runtime_error", reason: "backend signaled reset_required" });
            });
          };
        }
        sessions.push(s);
        return s;
      },
      deliverToMain: (_agentId, msg) => {
        mainDeliveries.push(msg.text);
        return true;
      },
    });

    // Establish c1 with externalSessionId and hibernate it
    const c1 = await runtime.createClone("bot-1", "Claude stale resume");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} warm up` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    sessions[0]!.emit({ type: "session_started", externalSessionId: "claude-stale-1" });
    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));

    // Case 1 (P0-2): ClaudeDriver stale --resume -> falls back ONCE with resumeSessionId: undefined, delivers exact message
    behavior = "claude_stale_resume";
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} critical waking payload` });
    await vi.waitFor(() => expect(sessions).toHaveLength(3));
    await vi.waitFor(() => expect(sessions[2]!.sent).toHaveLength(1));
    expect(resumeAttempts.slice(-2)).toEqual(["claude-stale-1", undefined]);
    expect(runtime.store.getClone("bot-1", c1.handle)).not.toBeNull();
    expect(sessions[2]!.sent[0]).toContain("critical waking payload");
    sessions[2]!.emit({ type: "session_started", externalSessionId: "claude-fresh-2" });
    sessions[2]!.emit({ type: "turn_started" });
    sessions[2]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(sessions[2]!.closed).toBe(true));

    // Case 2 (P2-1): turn_failed with code != reset_required but reason containing reset_required triggers fallback
    behavior = "turn_failed_reason_reset";
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} reason reset payload` });
    await vi.waitFor(() => expect(sessions).toHaveLength(5));
    await vi.waitFor(() => expect(sessions[4]!.sent).toHaveLength(1));
    expect(resumeAttempts.slice(-2)).toEqual(["claude-fresh-2", undefined]);
    expect(sessions[4]!.sent[0]).toContain("reason reset payload");
    sessions[4]!.emit({ type: "session_started", externalSessionId: "claude-fresh-3" });
    sessions[4]!.emit({ type: "turn_started" });
    sessions[4]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(sessions[4]!.closed).toBe(true));

    // Case 3 (P0-2 boundedness): if fresh fallback ALSO crashes pre-handshake, terminates cleanly without looping
    behavior = "always_crash";
    const sessionsBeforeCrash = sessions.length;
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} double crash` });
    await vi.waitFor(() => expect(runtime.store.getClone("bot-1", c1.handle)).toBeNull());
    // Exactly 2 attempts: 1 resumed + 1 fresh fallback, then stopped (no loop)
    expect(sessions.length - sessionsBeforeCrash).toBe(2);
    expect(resumeAttempts.slice(-2)).toEqual(["claude-fresh-3", undefined]);
    await vi.waitFor(() => expect(mainDeliveries.some((m) => m.includes("exited unexpectedly"))).toBe(true));

    // Case 4 (P0-2 non-resume error): authentication_required on resumed pre-handshake does NOT fallback
    runtime.pullInbox("bot-1", { isMain: true });
    behavior = "normal";
    const c2 = await runtime.createClone("bot-1", "Auth fail");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c2.handle} init c2` });
    await vi.waitFor(() => expect(sessions.at(-1)!.sent).toHaveLength(1));
    const c2First = sessions.at(-1)!;
    c2First.emit({ type: "session_started", externalSessionId: "claude-auth-1" });
    c2First.emit({ type: "turn_started" });
    c2First.emit({ type: "turn_completed" });
    await vi.waitFor(() => expect(c2First.closed).toBe(true));

    behavior = "auth_error";
    const beforeAuth = sessions.length;
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c2.handle} auth check` });
    await vi.waitFor(() => expect(runtime.store.getClone("bot-1", c2.handle)).toBeNull());
    // Strictly 1 attempt (NO fresh retry on authentication_required)
    expect(sessions.length - beforeAuth).toBe(1);
    await runtime.closeAll();
  });

  it("P1-1: deleteClone removes clone from store synchronously before awaiting inFlightStarts so concurrent @mention cannot spawn a second session", async () => {
    const stateDir = makeTmpDir("alook-clones-p1-1-state-");
    const mainDir = makeTmpDir("alook-clones-p1-1-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    let openCalls = 0;
    const sessions: FakeCloneSession[] = [];
    const mintedVouchers: string[] = [];
    let pauseNextOpen = false;
    let openEntered!: () => void;
    const openEnteredPromise = new Promise<void>((r) => { openEntered = r; });
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((r) => { releaseOpen = r; });

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async ({ voucher }) => {
        openCalls += 1;
        mintedVouchers.push(voucher.voucher);
        if (pauseNextOpen) {
          pauseNextOpen = false;
          openEntered();
          await openGate;
        }
        const s = new FakeCloneSession();
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
    });

    const c1 = await runtime.createClone("bot-1", "Store race");
    await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));
    expect(openCalls).toBe(1);

    // Trigger lazy wake (inFlight1 paused inside openSession)
    openCalls = 0;
    pauseNextOpen = true;
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} wake 1` });
    await openEnteredPromise;
    expect(openCalls).toBe(1);

    // Call deleteClone while inFlight1 is paused in openSession
    const deletePromise = runtime.deleteClone("bot-1", c1.handle);

    // Release inFlight1 and IMMEDIATELY fire sendMessage mentioning @c1 in the same turn
    releaseOpen();
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} racing mention` });

    await expect(deletePromise).resolves.toEqual({ deleted: true, handle: c1.handle });
    await new Promise((r) => setTimeout(r, 25));

    // openSession for the lazy wake was called strictly ONCE (never respawned), 0 active clones/vouchers
    expect(openCalls).toBe(1);
    expect(runtime.activeCloneCount()).toBe(0);
    expect(runtime.store.getClone("bot-1", c1.handle)).toBeNull();
    for (const v of mintedVouchers) {
      expect(broker.check(`Bearer ${v}`).ok).toBe(false);
    }
    expect(fs.existsSync(cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", c1.handle))).toBe(false);
    await runtime.closeAll();
  });

  it("P2-2: concurrent deleteClone during inFlightHibernations returns 404 clone_not_found to the second caller", async () => {
    const stateDir = makeTmpDir("alook-clones-p2-2-state-");
    const mainDir = makeTmpDir("alook-clones-p2-2-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions: FakeCloneSession[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 30,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
    });

    const c1 = await runtime.createClone("bot-1", "Concurrent delete");
    let closeStarted = false;
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((r) => { releaseClose = r; });
    sessions[0]!.closeImpl = async () => {
      closeStarted = true;
      await closeGate;
    };

    await vi.waitFor(() => expect(closeStarted).toBe(true));

    // Fire TWO concurrent deleteClone calls while hibernation session.close() is in flight
    const p1 = runtime.deleteClone("bot-1", c1.handle);
    const p2 = runtime.deleteClone("bot-1", c1.handle);
    releaseClose();

    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe("fulfilled");
    expect(r1.status === "fulfilled" ? r1.value : null).toEqual({ deleted: true, handle: c1.handle });
    expect(r2.status).toBe("rejected");
    expect(r2.status === "rejected" ? r2.reason : null).toMatchObject({ status: 404, code: "clone_not_found" });
    await runtime.closeAll();
  });

  it("P1-2: clears stale externalSessionId and starts fresh when bot backend switches while parent is idle/restarted", async () => {
    const stateRootDir = makeTmpDir("alook-clones-p1-2-state-");
    const mainDir = makeTmpDir("alook-clones-p1-2-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    let activeBotRuntime = "codex-cli";
    const openedSessions: Array<{ sessionId?: string; runtime: string }> = [];

    const makeMockDaemonSession = (backendSessionId: string) => {
      const queue: Array<Record<string, unknown>> = [];
      let notify: (() => void) | null = null;
      let closed = false;
      const push = (ev: Record<string, unknown>) => {
        queue.push(ev);
        notify?.();
        notify = null;
      };
      return {
        events: {
          async *[Symbol.asyncIterator]() {
            while (!closed || queue.length > 0) {
              if (queue.length === 0) {
                await new Promise<void>((r) => { notify = r; });
                continue;
              }
              yield queue.shift()!;
            }
          },
        },
        start: vi.fn(async () => {
          queueMicrotask(() => {
            push({ type: "session_started", backendSessionId });
            push({ type: "turn_started" });
            push({ type: "turn_completed", result: { outcome: "completed" } });
          });
          return { status: "accepted" };
        }),
        send: vi.fn(async () => {
          queueMicrotask(() => {
            push({ type: "turn_started" });
            push({ type: "turn_completed", result: { outcome: "completed" } });
          });
          return { status: "accepted" };
        }),
        stop: vi.fn(async () => {
          closed = true;
          push({ type: "session_closed", result: { outcome: "stopped" } });
          return { status: "stopped" };
        }),
      } as unknown as DaemonAgentSession;
    };

    let seq = 0;
    const makeDaemonClones = () => createDaemonLocalCloneRuntime({
      stateRootDir,
      broker,
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: () => mainDir,
      daemonSessionFactory: async ({ ctx, runtimeConfig }) => {
        openedSessions.push({ sessionId: ctx.config.sessionId, runtime: runtimeConfig.runtime });
        seq += 1;
        const sid = runtimeConfig.runtime === "codex-cli" ? `th_codex_${seq}` : `claude_sid_${seq}`;
        return makeMockDaemonSession(sid);
      },
      getBot: () => ({
        name: "Elwira",
        discriminator: "8700",
        runtime: activeBotRuntime,
        modelName: activeBotRuntime === "codex-cli" ? "gpt-5" : "claude-sonnet-4-5",
      }),
      getEnrolledKey: () => "rk_test",
      deliverLocalMessage: async () => true,
      // Parent is idle/restarted (no live manager session)
      getManager: () => null,
      idleTimeoutMs: 30,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => ({}) as never }) } as never,
    });

    // 1. Create & run clone on codex-cli -> persists { externalSessionId: "th_codex_1", backendId: "codex-cli" }
    const d1 = makeDaemonClones();
    const c1 = await d1.runtime.createClone("bot-1", "Cross-backend test");
    d1.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} codex turn` });
    await vi.waitFor(() => {
      const rec = d1.runtime.store.getClone("bot-1", c1.handle);
      expect(rec?.externalSessionId).toBe("th_codex_1");
      expect(rec?.backendId).toBe("codex-cli");
    });
    await d1.runtime.closeAll();

    // 2. Switch bot runtime to "claude" while parent is idle/restarted, restart daemon runtime, wake clone
    activeBotRuntime = "claude";
    const d2 = makeDaemonClones();
    d2.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} claude turn` });
    await vi.waitFor(() => expect(openedSessions).toHaveLength(2));
    // MUST NOT pass codex sessionId to claude; launches fresh and saves backendId: "claude"
    expect(openedSessions[1]).toEqual({ sessionId: undefined, runtime: "claude" });
    await vi.waitFor(() => {
      const rec = d2.runtime.store.getClone("bot-1", c1.handle);
      expect(rec?.externalSessionId).toBe("claude_sid_2");
      expect(rec?.backendId).toBe("claude");
    });

    // 3. Hibernate and wake again on same backend ("claude") -> DOES pass resumeSessionId === "claude_sid_2"
    await vi.waitFor(() => expect(d2.runtime.activeCloneCount()).toBe(0));
    d2.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} claude resume` });
    await vi.waitFor(() => expect(openedSessions).toHaveLength(3));
    expect(openedSessions[2]).toEqual({ sessionId: "claude_sid_2", runtime: "claude" });
    await d2.runtime.closeAll();
  });

  it("auto-deletes clones on lastSpokeAt inactivity and maxLifetimeMs hard cap once idle, never kills busy clones mid-turn, and expires stale clones on restart", async () => {
    const stateDir = makeTmpDir("alook-clones-gc-state-");
    const mainDir = makeTmpDir("alook-clones-gc-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    let holdBusyTurn = false;
    let releaseBusyTurn: (() => void) | null = null;
    const opened: Array<{ handle: string; resumeSessionId?: string; workingDirectory: string }> = [];

    const makeRuntime = (inactivityDeleteMs: number, maxLifetimeMs: number, idleTimeoutMs = 30) =>
      new LocalCloneRuntime({
        stateDir,
        broker,
        storeOptions: { maxClonesPerAgent: 1 },
        idleTimeoutMs,
        inactivityDeleteMs,
        maxLifetimeMs,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          runnerKey: "rk_gc",
          online: true,
          workingDirectory: mainDir,
        }),
        openSession: async (input) => {
          opened.push({
            handle: input.clone.handle,
            resumeSessionId: input.resumeSessionId,
            workingDirectory: input.workingDirectory,
          });
          const s = new FakeCloneSession();
          const idx = opened.length;
          s.sendImpl = async () => {
            s.emit({ type: "session_started", externalSessionId: `gc-sid-${idx}` });
            s.emit({ type: "turn_started" });
            if (holdBusyTurn) {
              await new Promise<void>((r) => { releaseBusyTurn = r; });
            }
            s.emit({ type: "turn_completed" });
          };
          return s;
        },
        deliverToMain: () => true,
      });

    // 1. Silent clone auto-deletes after inactivityDeleteMs EVEN if woken by @handle/@everyone (never spoke -> lastSpokeAt unchanged)
    const rt1 = makeRuntime(150, 10_000, 30);
    const c1 = await rt1.createClone("bot-1", "Silent clone");
    const c1WorkDir = opened[0]!.workingDirectory;
    fs.mkdirSync(path.join(c1WorkDir, ".alook"), { recursive: true });
    fs.writeFileSync(path.join(c1WorkDir, ".alook", "state.json"), "ok", "utf8");
    const c1InitialSpokeAt = rt1.store.getClone("bot-1", c1.handle)!.lastSpokeAt;

    await vi.waitFor(() => expect(rt1.activeCloneCount()).toBe(0));
    expect(rt1.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(true);
    expect(fs.existsSync(c1WorkDir)).toBe(true);

    // Wake c1 with @handle + @everyone without c1 speaking -> lastSpokeAt does NOT move, so c1 still expires at 150ms
    rt1.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} @everyone silent wake` });
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(rt1.store.getClone("bot-1", c1.handle)?.lastSpokeAt).toBe(c1InitialSpokeAt);

    await vi.waitFor(() => {
      expect(rt1.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(false);
    }, { timeout: 2_000 });
    expect(fs.existsSync(c1WorkDir)).toBe(false);
    await rt1.closeAll();

    // 2. Speaking extends lastSpokeAt past inactivityDeleteMs, until maxLifetimeMs hard cap expires it once idle
    const rt2 = makeRuntime(160, 300, 40);
    const c2 = await rt2.createClone("bot-1", "Chatty clone hitting 72h cap");
    const c2CreatedAt = Date.parse(c2.createdAt);
    await new Promise((r) => setTimeout(r, 90));
    rt2.sendMessage("bot-1", { isMain: false, cloneHandle: c2.handle }, { threadSeq: null, text: "progress 1" });
    expect(rt2.store.getClone("bot-1", c2.handle)!.lastSpokeAt).toBeGreaterThan(c2CreatedAt);
    // Past original 160ms inactivity window -> still alive because clone spoke at +90ms!
    await new Promise((r) => setTimeout(r, 110));
    expect(rt2.listMembers("bot-1").members.some((m) => m.handle === c2.handle)).toBe(true);
    // Speak again at +200ms -> still capped by maxLifetimeMs (300ms) once idle
    rt2.sendMessage("bot-1", { isMain: false, cloneHandle: c2.handle }, { threadSeq: null, text: "progress 2" });
    await vi.waitFor(() => {
      expect(rt2.listMembers("bot-1").members.some((m) => m.handle === c2.handle)).toBe(false);
    }, { timeout: 2_000 });
    await rt2.closeAll();

    // 3. Active/busy clone is NEVER killed mid-turn past expiry, then auto-deletes right after turn_completed
    const rt3 = makeRuntime(100, 10_000, 30);
    const c3 = await rt3.createClone("bot-1", "Busy clone");
    holdBusyTurn = true;
    rt3.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c3.handle} long busy turn` });
    await vi.waitFor(() => expect(rt3.hasWorkingClones("bot-1")).toBe(true));
    await new Promise((r) => setTimeout(r, 160));
    expect(rt3.hasWorkingClones("bot-1")).toBe(true);
    expect(rt3.listMembers("bot-1").members.some((m) => m.handle === c3.handle)).toBe(true);
    // Release busy turn without speaking -> onCloneIdle immediately auto-deletes expired clone
    holdBusyTurn = false;
    releaseBusyTurn?.();
    await vi.waitFor(() => {
      expect(rt3.listMembers("bot-1").members.some((m) => m.handle === c3.handle)).toBe(false);
    }, { timeout: 2_000 });
    await rt3.closeAll();

    // 4. Persisted clone exceeding 6h silence OR 72h maxLifetime across daemon restart is lazily expired on reload (0-boot-IO)
    const rt4 = makeRuntime(6 * 60 * 60_000, 72 * 60 * 60_000, 15 * 60_000);
    const c4 = await rt4.createClone("bot-1", "Restart stale clone");
    const c4WorkDir = opened.at(-1)!.workingDirectory;
    await rt4.closeAll();
    expect(fs.existsSync(c4WorkDir)).toBe(true);

    const clonesFile = path.join(stateDir, "bot-1.clones.json");
    const saved = JSON.parse(fs.readFileSync(clonesFile, "utf8")) as Array<Record<string, unknown>>;
    saved[0]!.lastSpokeAt = Date.now() - 7 * 60 * 60_000;
    fs.writeFileSync(clonesFile, JSON.stringify(saved), "utf8");

    const rt5 = makeRuntime(6 * 60 * 60_000, 72 * 60 * 60_000, 15 * 60_000);
    expect(fs.existsSync(c4WorkDir)).toBe(true);
    expect(rt5.listMembers("bot-1").members.some((m) => m.handle === c4.handle)).toBe(false);
    expect(fs.existsSync(c4WorkDir)).toBe(false);
    const c5 = await rt5.createClone("bot-1", "Fresh after restart GC");
    expect(c5.handle).toMatch(/^Elwira#8700#\d{4}$/);
    await rt5.closeAll();
  });

  it("P1-1: sendMessage and wakeClone delete expired hibernated/idle clones instead of resurrecting them after clock jump (macOS sleep/wake)", async () => {
    const stateDir = makeTmpDir("alook-clones-r3-p1-1-state-");
    const mainDir = makeTmpDir("alook-clones-r3-p1-1-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions: FakeCloneSession[] = [];
    let openCalls = 0;

    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const SIX_HOURS_MS = 6 * 60 * 60_000;
      const runtime = new LocalCloneRuntime({
        stateDir,
        broker,
        idleTimeoutMs: 30,
        inactivityDeleteMs: SIX_HOURS_MS,
        maxLifetimeMs: 72 * 60 * 60_000,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          runnerKey: "rk_p1_1",
          online: true,
          workingDirectory: mainDir,
        }),
        openSession: async () => {
          openCalls += 1;
          const s = new FakeCloneSession();
          sessions.push(s);
          return s;
        },
        deliverToMain: () => true,
      });

      // 1. Hibernated clone past 6h without gcTimer firing -> sendMessage deletes it and never calls openSession
      const c1 = await runtime.createClone("bot-1", "Hibernated sleep-wake clone");
      const c1WorkDir = cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", c1.handle);
      await vi.waitFor(() => expect(runtime.activeCloneCount()).toBe(0));
      expect(openCalls).toBe(1);
      expect(fs.existsSync(c1WorkDir)).toBe(true);

      // Jump wall clock past 6h without firing gcTimer (simulates macOS sleep/wake)
      fakeNow += SIX_HOURS_MS + 1_000;
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} wake after sleep` });
      await new Promise((r) => setTimeout(r, 30));

      expect(openCalls).toBe(1);
      expect(runtime.store.getClone("bot-1", c1.handle)).toBeNull();
      expect(runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(false);
      expect(fs.existsSync(c1WorkDir)).toBe(false);

      // 2. Direct wakeClone on an expired hibernated clone deletes it without launching
      const c2 = await runtime.createClone("bot-1", "Direct wakeClone hibernated");
      await vi.waitFor(() => expect(runtime.activeCloneCount()).toBe(0));
      expect(openCalls).toBe(2);

      fakeNow += SIX_HOURS_MS + 1_000;
      runtime.wakeClone("bot-1", c2.handle);
      await vi.waitFor(() => expect(runtime.store.getClone("bot-1", c2.handle)).toBeNull());
      await new Promise((r) => setTimeout(r, 30));
      expect(openCalls).toBe(2);

      // 3. Direct wakeClone on an expired LIVE idle clone deletes it without flushing a turn
      const rtLive = new LocalCloneRuntime({
        stateDir: makeTmpDir("alook-clones-r3-p1-1-live-"),
        broker,
        idleTimeoutMs: 60_000,
        inactivityDeleteMs: SIX_HOURS_MS,
        maxLifetimeMs: 72 * 60 * 60_000,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          runnerKey: "rk_p1_1_live",
          online: true,
          workingDirectory: mainDir,
        }),
        openSession: async () => {
          const s = new FakeCloneSession();
          sessions.push(s);
          return s;
        },
        deliverToMain: () => true,
      });
      const c3 = await rtLive.createClone("bot-1", "Live idle expired");
      const c3Session = sessions.at(-1)!;
      fakeNow += SIX_HOURS_MS + 1_000;
      rtLive.wakeClone("bot-1", c3.handle);
      await vi.waitFor(() => expect(rtLive.store.getClone("bot-1", c3.handle)).toBeNull());
      await vi.waitFor(() => expect(c3Session.closed).toBe(true));
      expect(c3Session.sent).toHaveLength(0);

      await runtime.closeAll();
      await rtLive.closeAll();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("P1-2: re-arms gcTimer in launchCloneSession finally after resume openSession failure or transient null main agent", async () => {
    const stateDir = makeTmpDir("alook-clones-r3-p1-2-state-");
    const mainDir = makeTmpDir("alook-clones-r3-p1-2-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    let failNextOpen = false;
    let mainAvailable = true;

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 25,
      inactivityDeleteMs: 180,
      maxLifetimeMs: 60_000,
      resolveMainAgent: () => (mainAvailable ? {
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_p1_2",
        online: true,
        workingDirectory: mainDir,
      } : null),
      openSession: async () => {
        if (failNextOpen) {
          failNextOpen = false;
          throw new Error("transient spawn failure");
        }
        return new FakeCloneSession();
      },
      deliverToMain: () => true,
    });

    // Case A: lazy resume fails in openSession -> gcTimer must be re-armed and auto-delete after inactivityDeleteMs
    const c1 = await runtime.createClone("bot-1", "Resume fail GC");
    await vi.waitFor(() => expect(runtime.activeCloneCount()).toBe(0));
    failNextOpen = true;
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} wake fail` });
    await vi.waitFor(() => expect(failNextOpen).toBe(false));
    expect(runtime.store.getClone("bot-1", c1.handle)).not.toBeNull();
    await vi.waitFor(() => {
      expect(runtime.store.getClone("bot-1", c1.handle)).toBeNull();
    }, { timeout: 2_000 });

    // Case B: transient resolveMainAgent() === null during lazy wake -> gcTimer must be re-armed and auto-delete
    const c2 = await runtime.createClone("bot-1", "Null main GC");
    await vi.waitFor(() => expect(runtime.activeCloneCount()).toBe(0));
    mainAvailable = false;
    runtime.wakeClone("bot-1", c2.handle);
    await new Promise((r) => setTimeout(r, 20));
    mainAvailable = true;
    expect(runtime.store.getClone("bot-1", c2.handle)).not.toBeNull();
    await vi.waitFor(() => {
      expect(runtime.store.getClone("bot-1", c2.handle)).toBeNull();
    }, { timeout: 2_000 });

    await runtime.closeAll();
  });

  it("P1-3: hibernated side-thread participant wakes, receives unread, and aligns after daemon restart without @handle mention", async () => {
    const stateDir = makeTmpDir("alook-clones-r3-p1-3-state-");
    const mainDir = makeTmpDir("alook-clones-r3-p1-3-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const opened: Array<{ handle: string; resumeSessionId?: string; session: FakeCloneSession }> = [];

    const makeRuntime = () => new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 30,
      inactivityDeleteMs: 6 * 60 * 60_000,
      maxLifetimeMs: 72 * 60 * 60_000,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_p1_3",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async (input) => {
        const s = new FakeCloneSession();
        s.sendImpl = async () => {
          s.emit({ type: "session_started", externalSessionId: "sid-thread-1" });
          s.emit({ type: "turn_started" });
          s.emit({ type: "turn_completed" });
        };
        opened.push({ handle: input.clone.handle, resumeSessionId: input.resumeSessionId, session: s });
        return s;
      },
      deliverToMain: () => true,
    });

    // 1. Pre-restart: open root #1, create clone, mention clone in side thread /#1, let it run and hibernate
    const rt1 = makeRuntime();
    rt1.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Task root #1" });
    const c1 = await rt1.createClone("bot-1", "Side thread worker");
    rt1.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} start task` });
    await vi.waitFor(() => expect(opened[0]!.session.sent).toHaveLength(1));
    await vi.waitFor(() => expect(rt1.activeCloneCount()).toBe(0));
    await rt1.closeAll();

    // 2. Restart daemon (brand-new LocalCloneRuntime + LocalClonesStore)
    const rt2 = makeRuntime();
    // Main sends follow-up in /#1 WITHOUT @handle -> hibernated participant MUST wake and receive unread
    rt2.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: "Any update on step 2?" });
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[1]!.handle).toBe(c1.handle);
    expect(opened[1]!.resumeSessionId).toBe("sid-thread-1");
    await vi.waitFor(() => expect(opened[1]!.session.sent).toHaveLength(1));
    const wakePrompt = opened[1]!.session.sent[0]!;
    expect(wakePrompt).toContain("Any update on step 2?");
    const ackMatch = /\[ack:(l[0-9a-f]{3})\]/i.exec(wakePrompt);
    expect(ackMatch).not.toBeNull();

    // Alignment enforced on /#1: sending without --ack throws 409; sending with --ack succeeds
    expect(() =>
      rt2.sendMessage("bot-1", { isMain: false, cloneHandle: c1.handle }, { threadSeq: 1, text: "Blind reply" }),
    ).toThrow(/channel not aligned/);
    const sent = rt2.sendMessage(
      "bot-1",
      { isMain: false, cloneHandle: c1.handle },
      { threadSeq: 1, text: "Aligned reply", ack: ackMatch![1] },
    );
    expect(sent.state).toBe("sent");
    await rt2.closeAll();
  });

  it("P1-4: reserves deleting clone handle until async session.close() finishes so concurrent createClone never collides or gets wiped", async () => {
    const stateDir = makeTmpDir("alook-clones-r3-p1-4-state-");
    const mainDir = makeTmpDir("alook-clones-r3-p1-4-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const mintedVouchers = new Map<string, string>();
    const sessions = new Map<string, FakeCloneSession>();

    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const runtime = new LocalCloneRuntime({
        stateDir,
        broker,
        storeOptions: { maxClonesPerAgent: 1 },
        idleTimeoutMs: 60_000,
        inactivityDeleteMs: 1_000,
        maxLifetimeMs: 60_000,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          runnerKey: "rk_p1_4",
          online: true,
          workingDirectory: mainDir,
        }),
        openSession: async (input) => {
          mintedVouchers.set(input.clone.handle, input.voucher.voucher);
          const s = new FakeCloneSession();
          sessions.set(input.clone.handle, s);
          return s;
        },
        deliverToMain: () => true,
      });

      // 1. Create unreferenced live idle clone c1 and pause its session.close()
      const c1 = await runtime.createClone("bot-1", "Expiring live clone");
      const c1Session = sessions.get(c1.handle)!;
      let closeStarted = false;
      let releaseClose!: () => void;
      const closeGate = new Promise<void>((r) => { releaseClose = r; });
      c1Session.closeImpl = async () => {
        closeStarted = true;
        await closeGate;
      };

      // Force handle pressure: mark all OTHER 9,999 handles as used so only c1's handle would be free if not reserved
      const internals = (runtime.store as unknown as {
        agents: Map<string, { usedHandles: Set<string> }>;
      }).agents.get("bot-1")!;
      for (let i = 0; i < 10_000; i += 1) {
        const candidate = `elwira#8700#${String(i).padStart(4, "0")}`;
        if (candidate !== c1.handle.toLowerCase()) internals.usedHandles.add(candidate);
      }

      // Advance clock past inactivityDeleteMs so createClone triggers async deleteClone(c1) via expireInactiveClones
      fakeNow += 2_000;
      const c2 = await runtime.createClone("bot-1", "Replacement clone");
      await vi.waitFor(() => expect(closeStarted).toBe(true));

      // Even after rebuildUsedHandles runs on pass 2, c1's deleting handle MUST stay reserved and NOT be reallocated to c2
      expect(c2.handle.toLowerCase()).not.toBe(c1.handle.toLowerCase());
      expect(internals.usedHandles.has(c1.handle.toLowerCase())).toBe(true);
      const c2WorkDir = cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", c2.handle);
      const c2Voucher = mintedVouchers.get(c2.handle)!;
      expect(fs.existsSync(c2WorkDir)).toBe(true);
      expect(broker.check(`Bearer ${c2Voucher}`).ok).toBe(true);

      // Finish c1's async teardown -> c1 workspace gone, c2 completely untouched, and c1 handle released
      releaseClose();
      await vi.waitFor(() => expect(c1Session.closed).toBe(true));
      await new Promise((r) => setTimeout(r, 25));

      expect(fs.existsSync(cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", c1.handle))).toBe(false);
      expect(fs.existsSync(c2WorkDir)).toBe(true);
      expect(broker.check(`Bearer ${c2Voucher}`).ok).toBe(true);
      expect(runtime.store.getClone("bot-1", c2.handle)?.handle).toBe(c2.handle);
      expect(internals.usedHandles.has(c1.handle.toLowerCase())).toBe(false);

      // 2. Explicit deleteClone with paused session.close() ALSO reserves handle until teardown finishes
      const c2Session = sessions.get(c2.handle)!;
      let close2Started = false;
      let releaseClose2!: () => void;
      const close2Gate = new Promise<void>((r) => { releaseClose2 = r; });
      c2Session.closeImpl = async () => {
        close2Started = true;
        await close2Gate;
      };
      const del2 = runtime.deleteClone("bot-1", c2.handle);
      await vi.waitFor(() => expect(close2Started).toBe(true));
      for (let i = 0; i < 10_000; i += 1) {
        const candidate = `elwira#8700#${String(i).padStart(4, "0")}`;
        if (candidate !== c2.handle.toLowerCase()) internals.usedHandles.add(candidate);
      }
      const c3 = await runtime.createClone("bot-1", "Concurrent with explicit delete");
      expect(c3.handle.toLowerCase()).not.toBe(c2.handle.toLowerCase());
      expect(internals.usedHandles.has(c2.handle.toLowerCase())).toBe(true);
      const c3WorkDir = cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", c3.handle);
      const c3Voucher = mintedVouchers.get(c3.handle)!;

      releaseClose2();
      await expect(del2).resolves.toEqual({ deleted: true, handle: c2.handle });
      expect(fs.existsSync(c2WorkDir)).toBe(false);
      expect(fs.existsSync(c3WorkDir)).toBe(true);
      expect(broker.check(`Bearer ${c3Voucher}`).ok).toBe(true);
      expect(internals.usedHandles.has(c2.handle.toLowerCase())).toBe(false);

      await runtime.closeAll();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("P2-2: armGcTimer clamps delays > 2^31-1 ms so >24.85d lifetimes never spin-loop and still expire at full lifetime", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const stateDir = makeTmpDir("alook-clones-r3-p2-2-state-");
      const mainDir = makeTmpDir("alook-clones-r3-p2-2-main-");
      const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
      const THIRTY_DAYS_MS = 30 * 24 * 60 * 60_000;
      const MAX_32BIT_MS = 2_147_483_647;

      const runtime = new LocalCloneRuntime({
        stateDir,
        broker,
        idleTimeoutMs: 0,
        inactivityDeleteMs: THIRTY_DAYS_MS,
        maxLifetimeMs: 0,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          runnerKey: "rk_p2_2",
          online: true,
          workingDirectory: mainDir,
        }),
        openSession: async () => new FakeCloneSession(),
        deliverToMain: () => true,
      });

      const c1 = await runtime.createClone("bot-1", "Long lifetime clone");
      const gcDelays = setTimeoutSpy.mock.calls.map((call) => Number(call[1] ?? 0));
      expect(gcDelays).toContain(MAX_32BIT_MS);
      expect(gcDelays.every((ms) => ms <= MAX_32BIT_MS)).toBe(true);

      // Advance past first clamped chunk (24.85d): clone is still alive and re-arms for remaining ~5.15d
      await vi.advanceTimersByTimeAsync(MAX_32BIT_MS);
      expect(runtime.store.getClone("bot-1", c1.handle)).not.toBeNull();

      // Advance remaining time past 30 days: clone auto-deletes cleanly
      await vi.advanceTimersByTimeAsync(THIRTY_DAYS_MS - MAX_32BIT_MS + 1_000);
      expect(runtime.store.getClone("bot-1", c1.handle)).toBeNull();

      await runtime.closeAll();
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("hibernateAgentClones cancels in-flight wakes/starts, closes live CLI sessions, preserves handles/.clones.json/.alook/threads/maxClones/gcTimer, and lazy-resumes later", async () => {
    vi.useFakeTimers();
    try {
      const stateDir = makeTmpDir("alook-clones-hib-agent-state-");
      const mainDir = makeTmpDir("alook-clones-hib-agent-main-");
      const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
      const sessions: FakeCloneSession[] = [];
      const resumeIds: Array<string | undefined> = [];
      let pauseNextOpen = false;
      let releaseOpen!: () => void;
      const openGate = new Promise<void>((r) => { releaseOpen = r; });

      const runtime = new LocalCloneRuntime({
        stateDir,
        broker,
        storeOptions: { maxClonesPerAgent: 2 },
        idleTimeoutMs: 0,
        inactivityDeleteMs: 10_000,
        maxLifetimeMs: 60_000,
        stuckTurnTimeoutMs: 0,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          runnerKey: "rk_hib_agent",
          online: true,
          workingDirectory: mainDir,
        }),
        openSession: async ({ resumeSessionId }) => {
          resumeIds.push(resumeSessionId);
          if (pauseNextOpen) {
            pauseNextOpen = false;
            await openGate;
          }
          const s = new FakeCloneSession();
          sessions.push(s);
          return s;
        },
        deliverToMain: () => true,
      });

      // Open root threads #1 and #2, then create 2 clones filling maxClones = 2
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Thread #1 root" });
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Thread #2 root" });
      const cLive = await runtime.createClone("bot-1", "Live worker");
      const cWake = await runtime.createClone("bot-1", "In-flight wake worker");

      // Establish sessions & per-thread participation (#1 for cLive, #2 for cWake) + .alook/ files
      const cLiveDir = cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", cLive.handle);
      const cWakeDir = cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", cWake.handle);
      fs.mkdirSync(path.join(cLiveDir, ".alook"), { recursive: true });
      fs.writeFileSync(path.join(cLiveDir, ".alook", "live.state"), "live-ok", "utf8");
      fs.mkdirSync(path.join(cWakeDir, ".alook"), { recursive: true });
      fs.writeFileSync(path.join(cWakeDir, ".alook", "wake.state"), "wake-ok", "utf8");

      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${cLive.handle} boot live` });
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 2, text: `@${cWake.handle} boot wake` });
      await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
      await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
      sessions[0]!.emit({ type: "session_started", externalSessionId: "sid-live" });
      sessions[0]!.emit({ type: "turn_started" });
      sessions[1]!.emit({ type: "session_started", externalSessionId: "sid-wake" });
      sessions[1]!.emit({ type: "turn_started" });
      sessions[1]!.emit({ type: "turn_completed" });

      await runtime.hibernateAgentClones("bot-1");
      expect(sessions[0]!.closed).toBe(true);
      expect(sessions[1]!.closed).toBe(true);
      expect(runtime.activeCloneCount()).toBe(0);
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);

      // Re-wake cLive in thread #1 (completes open) and start an in-flight wake on cWake (paused in openSession)
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${cLive.handle} resume live` });
      await vi.waitFor(() => expect(sessions).toHaveLength(3));
      expect(resumeIds.at(-1)).toBe("sid-live");
      await vi.waitFor(() => expect(sessions[2]!.sent).toHaveLength(1));
      sessions[2]!.emit({ type: "turn_started" });

      pauseNextOpen = true;
      runtime.wakeClone("bot-1", cWake.handle);
      expect(runtime.activeCloneCount()).toBe(2);

      // Now call hibernateAgentClones while cLive is busy and cWake has an in-flight wake
      const hibPromise = runtime.hibernateAgentClones("bot-1");
      releaseOpen();
      await hibPromise;

      // Both CLI sessions closed, in-flight wake cancelled without deleting cWake
      expect(sessions[2]!.closed).toBe(true);
      expect(sessions[3]!.closed).toBe(true);
      expect(runtime.activeCloneCount()).toBe(0);
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);

      // Handles, .clones.json, .alook/, threads, and maxClones slot are ALL preserved!
      expect(runtime.store.listClones("bot-1").map((c) => c.handle).sort()).toEqual([cLive.handle, cWake.handle].sort());
      expect(fs.existsSync(path.join(stateDir, "bot-1.clones.json"))).toBe(true);
      expect(fs.readFileSync(path.join(cLiveDir, ".alook", "live.state"), "utf8")).toBe("live-ok");
      expect(fs.readFileSync(path.join(cWakeDir, ".alook", "wake.state"), "utf8")).toBe("wake-ok");
      await expect(runtime.createClone("bot-1", "Exceeds maxClones")).rejects.toMatchObject({ code: "clone_limit_reached" });

      // Side-thread replies without explicit @mention still wake & lazy-resume BOTH participants via preserved threads!
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: "Follow-up in thread #1" });
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 2, text: "Follow-up in thread #2" });
      await vi.waitFor(() => expect(sessions).toHaveLength(6));
      expect(resumeIds.slice(-2).sort()).toEqual(["sid-live", "sid-wake"]);
      sessions[4]!.emit({ type: "turn_started" });
      sessions[4]!.emit({ type: "turn_completed" });
      sessions[5]!.emit({ type: "turn_started" });
      sessions[5]!.emit({ type: "turn_completed" });

      // Hibernate again via agent:stop and verify gcTimer STILL fires after inactivityDeleteMs!
      await runtime.hibernateAgentClones("bot-1");
      expect(runtime.store.listClones("bot-1")).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10_500);
      expect(runtime.store.listClones("bot-1")).toHaveLength(0);

      await runtime.closeAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2 nit: cold-agent deleteClone clears gcTimer armed by onAgentLoaded so no stale timer remains", async () => {
    vi.useFakeTimers();
    try {
      const stateDir = makeTmpDir("alook-clones-cold-del-gc-state-");
      const mainDir = makeTmpDir("alook-clones-cold-del-gc-main-");
      const broker1 = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });

      const runtime1 = new LocalCloneRuntime({
        stateDir,
        broker: broker1,
        idleTimeoutMs: 0,
        inactivityDeleteMs: 60_000,
        maxLifetimeMs: 0,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          runnerKey: "rk_cold_gc",
          online: true,
          workingDirectory: mainDir,
        }),
        openSession: async () => new FakeCloneSession(),
        deliverToMain: () => true,
      });

      const c1 = await runtime1.createClone("bot-1", "Cold delete GC nit");
      await runtime1.closeAll();

      // Fresh cold runtime: agent is NOT loaded in memory yet, 0 timers armed
      const broker2 = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
      const runtime2 = new LocalCloneRuntime({
        stateDir,
        broker: broker2,
        idleTimeoutMs: 0,
        inactivityDeleteMs: 60_000,
        maxLifetimeMs: 0,
        resolveMainAgent: () => ({
          handle: "Elwira#8700",
          name: "Elwira",
          runnerKey: "rk_cold_gc",
          online: true,
          workingDirectory: mainDir,
        }),
        openSession: async () => new FakeCloneSession(),
        deliverToMain: () => true,
      });

      expect(vi.getTimerCount()).toBe(0);
      await expect(runtime2.deleteClone("bot-1", c1.handle)).resolves.toEqual({ deleted: true, handle: c1.handle });
      // onAgentLoaded armed a gcTimer during store.deleteClone; post-delete clearGcTimer MUST have cleared it!
      expect(vi.getTimerCount()).toBe(0);
      const gcTimers = (runtime2 as unknown as { gcTimers: Map<string, unknown> }).gcTimers;
      expect(gcTimers.size).toBe(0);

      await runtime2.closeAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports spaced mainHandle (Evan You#6524) end-to-end: wake on @Evan You#6524#XXXX in side thread, reply to @Evan You#6524, hibernate/restart lazy-resume, and delete", async () => {
    const stateDir = makeTmpDir("alook-clones-spaced-state-");
    const mainDir = makeTmpDir("alook-clones-spaced-main-");
    const mainHandle = "Evan You#6524";
    const broker1 = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions1: FakeCloneSession[] = [];
    const mainWakes1: string[] = [];

    const runtime1 = new LocalCloneRuntime({
      stateDir,
      broker: broker1,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: mainHandle,
        name: "Evan You",
        runnerKey: "rk_evan",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        sessions1.push(s);
        return s;
      },
      deliverToMain: (_agentId, msg) => {
        mainWakes1.push(msg.text);
        return true;
      },
    });

    runtime1.sendMessage("bot-evan", { isMain: true }, { threadSeq: null, text: "Task root #1" });
    const c1 = await runtime1.createClone("bot-evan", "Work on spaced-name fix");
    expect(c1.handle).toMatch(/^Evan You#6524#\d{4}$/);

    // Mention spaced clone in side thread #1 -> wakes clone session
    runtime1.sendMessage("bot-evan", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} run check` });
    await vi.waitFor(() => expect(sessions1[0]!.sent).toHaveLength(1));
    expect(sessions1[0]!.sent[0]).toContain("run check");
    const cloneBeacon = /\[ack:(l[0-9a-f]{3})\]/.exec(sessions1[0]!.sent[0]!)![1]!;
    sessions1[0]!.emit({ type: "session_started", externalSessionId: "evan-sess-1" });
    sessions1[0]!.emit({ type: "turn_started" });

    // Clone replies mentioning spaced mainHandle -> wakes main bot
    runtime1.sendMessage("bot-evan", { isMain: false, cloneHandle: c1.handle }, {
      threadSeq: 1,
      text: `@${mainHandle} all green`,
      ack: cloneBeacon,
    });
    expect(mainWakes1.some((w) => w.includes("all green"))).toBe(true);
    sessions1[0]!.emit({ type: "turn_completed" });
    await runtime1.closeAll();

    // Restart: follow-up in side thread #1 without @mention still lazy-resumes Evan You#6524#XXXX
    const broker2 = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions2: FakeCloneSession[] = [];
    const resumeIds2: Array<string | undefined> = [];
    const runtime2 = new LocalCloneRuntime({
      stateDir,
      broker: broker2,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: mainHandle,
        name: "Evan You",
        runnerKey: "rk_evan",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async ({ resumeSessionId }) => {
        resumeIds2.push(resumeSessionId);
        const s = new FakeCloneSession();
        sessions2.push(s);
        return s;
      },
      deliverToMain: () => true,
    });

    runtime2.sendMessage("bot-evan", { isMain: true }, { threadSeq: 1, text: "Follow-up after restart" });
    await vi.waitFor(() => expect(sessions2).toHaveLength(1));
    expect(resumeIds2).toEqual(["evan-sess-1"]);
    await vi.waitFor(() => expect(sessions2[0]!.sent).toHaveLength(1));
    expect(sessions2[0]!.sent[0]).toContain("Follow-up after restart");

    await expect(runtime2.deleteClone("bot-evan", c1.handle)).resolves.toEqual({ deleted: true, handle: c1.handle });
    expect(runtime2.store.listClones("bot-evan")).toEqual([]);
    await runtime2.closeAll();
  });

  it("R5 P1-1: wake arriving while hibernateAgentClones is cancelling an in-flight openSession re-wakes on new config once cancelled start winds down (and never resurrects deleted clones)", async () => {
    const stateDir = makeTmpDir("alook-clones-r5-p1-1-state-");
    const mainDir = makeTmpDir("alook-clones-r5-p1-1-main-");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    let currentBackend: "codex-cli" | "claude" = "codex-cli";
    const openCalls: Array<{ backendId: "codex-cli" | "claude"; resumeSessionId: string | undefined }> = [];
    const sessions: FakeCloneSession[] = [];
    let openGate: Promise<void> | null = null;
    let releaseOpen: (() => void) | null = null;
    let openEntered!: () => void;
    let openEnteredPromise = new Promise<void>((r) => { openEntered = r; });

    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_r5_p1_1",
        online: true,
        backendId: currentBackend,
        workingDirectory: mainDir,
      }),
      openSession: async ({ resumeSessionId }) => {
        const snapBackend = currentBackend;
        openCalls.push({ backendId: snapBackend, resumeSessionId });
        if (openGate) {
          const gate = openGate;
          openGate = null;
          openEntered();
          await gate;
        }
        const s = new FakeCloneSession();
        s.backendId = snapBackend;
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
    });

    // 1. Create clone on codex-cli, establish externalSessionId, then hibernate it
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Root #1" });
    const c1 = await runtime.createClone("bot-1", "In-flight cancel rewake test");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} turn 1` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    sessions[0]!.emit({ type: "session_started", externalSessionId: "codex-sid-1" });
    sessions[0]!.emit({ type: "turn_started" });
    sessions[0]!.emit({ type: "turn_completed" });
    await runtime.hibernateAgentClones("bot-1");
    expect(sessions[0]!.closed).toBe(true);

    // 2. Wake c1 on codex-cli, pausing openSession on a gate
    openGate = new Promise<void>((r) => { releaseOpen = r; });
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} msg before switch` });
    await openEnteredPromise;

    // 3. model_switch flips backend -> claude and calls hibernateAgentClones while openSession is still suspended
    currentBackend = "claude";
    const hibPromise = runtime.hibernateAgentClones("bot-1");

    // 4. New message arrives BEFORE cancelled openSession winds down -> must queue rewakeAfterCancel, NOT drop!
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} msg during cancel` });

    // 5. Release cancelled openSession -> old session closes cleanly AND clone re-wakes on claude (fresh session) receiving BOTH messages!
    releaseOpen!();
    await hibPromise;
    await vi.waitFor(() => expect(sessions).toHaveLength(3));
    expect(sessions[1]!.closed).toBe(true);
    expect(openCalls[1]).toEqual({ backendId: "codex-cli", resumeSessionId: "codex-sid-1" });
    expect(openCalls[2]).toEqual({ backendId: "claude", resumeSessionId: undefined });
    await vi.waitFor(() => expect(sessions[2]!.sent).toHaveLength(1));
    expect(sessions[2]!.sent[0]).toContain("msg before switch");
    expect(sessions[2]!.sent[0]).toContain("msg during cancel");
    sessions[2]!.emit({ type: "turn_started" });
    sessions[2]!.emit({ type: "turn_completed" });

    // 6. Negative guard: if deleteClone runs while a cancelled in-flight start is winding down, it must NOT re-wake!
    await runtime.hibernateAgentClones("bot-1");
    openEnteredPromise = new Promise<void>((r) => { openEntered = r; });
    openGate = new Promise<void>((r) => { releaseOpen = r; });
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} before delete` });
    await openEnteredPromise;

    const hib2 = runtime.hibernateAgentClones("bot-1");
    runtime.wakeClone("bot-1", c1.handle);
    const delPromise = runtime.deleteClone("bot-1", c1.handle);
    releaseOpen!();
    await Promise.all([hib2, delPromise]);
    await new Promise((r) => setTimeout(r, 25));

    // Only the cancelled openSession ran (openCalls length 4); zero post-delete re-wake!
    expect(openCalls).toHaveLength(4);
    expect(runtime.store.listClones("bot-1")).toEqual([]);
    await runtime.closeAll();
  });

  it("listCloneSnapshots tracks workingSince, sorts working clones before idle, and fires onClonesChanged on create/delete", async () => {
    const dir = makeTmpDir("alook-clone-snapshots-");
    const mainWorkDir = path.join(dir, "main-work");
    fs.mkdirSync(mainWorkDir, { recursive: true });
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:0" });
    const sessions: FakeCloneSession[] = [];
    const changedAgents: string[] = [];

    const runtime = new LocalCloneRuntime({
      stateDir: path.join(dir, "clones"),
      broker,
      resolveMainAgent: () => ({
        handle: "Evan#6524",
        name: "Evan",
        runnerKey: "rk-snap",
        online: true,
        workingDirectory: mainWorkDir,
        backendId: "codex-cli",
      }),
      openSession: async () => {
        const s = new FakeCloneSession();
        s.backendId = "codex-cli";
        s.configuredModel = "gpt-5.4";
        sessions.push(s);
        return s;
      },
      deliverToMain: () => true,
      onClonesChanged: (agentId) => {
        changedAgents.push(agentId);
      },
    });

    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Root #1" });
    const c1 = await runtime.createClone("bot-1", "Idle clone first");
    const c2 = await runtime.createClone("bot-1", "Working clone second");
    expect(changedAgents).toEqual(["bot-1", "bot-1"]);

    // Wake c2 so it becomes working while c1 stays idle
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c2.handle} start work` });
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));

    const snapshots = runtime.listCloneSnapshots("bot-1");
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toMatchObject({
      handle: c2.handle,
      purpose: "Working clone second",
      status: "working",
      model: "gpt-5.4",
    });
    expect(typeof snapshots[0]!.workingSince).toBe("string");
    expect(snapshots[1]).toMatchObject({
      handle: c1.handle,
      purpose: "Idle clone first",
      status: "idle",
      workingSince: null,
    });

    // Completing c2 clears workingSince
    sessions[1]!.emit({ type: "turn_started" });
    sessions[1]!.emit({ type: "turn_completed" });
    await vi.waitFor(() => {
      const afterIdle = runtime.listCloneSnapshots("bot-1");
      expect(afterIdle.every((c) => c.status === "idle" && c.workingSince === null)).toBe(true);
    });

    // Deleting idle c1 fires onClonesChanged and removes it from snapshots
    changedAgents.length = 0;
    await runtime.deleteClone("bot-1", c1.handle);
    expect(changedAgents).toEqual(["bot-1"]);
    expect(runtime.listCloneSnapshots("bot-1").map((c) => c.handle)).toEqual([c2.handle]);

    await runtime.closeAll();
  });
});
