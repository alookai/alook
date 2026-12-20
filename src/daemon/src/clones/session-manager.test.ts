import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentDriverSdk } from "@alook/agent-driver";
import { CredentialBroker } from "../credentials/credential-broker.js";
import type { DaemonAgentSession } from "../manager/index.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import { buildCloneSystemPrompt } from "./prompt.js";
import {
  LocalCloneRuntime,
  adaptDaemonSessionForClone,
  type CloneActivityChangeEvent,
  type CloneMachineRuntimeReader,
  type CloneManagedSession,
  type CloneSessionEvent,
  type CloneTokenUsageEvent,
  type LocalCloneRuntimeOptions,
  type MainAgentCloneContext,
  type OpenCloneSessionInput,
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
  closed = false;
  backendId?: CloneManagedSession["backendId"];
  configuredModel?: string | null;
  private listeners = new Set<(e: CloneSessionEvent) => void>();
  sendImpl?: (text: string) => Promise<void>;
  closeImpl?: () => Promise<void>;

  onEvent(listener: (event: CloneSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: CloneSessionEvent): void {
    for (const l of [...this.listeners]) l(event);
  }

  async send(input: { text: string }): Promise<void> {
    this.sent.push(input.text);
    if (this.sendImpl) await this.sendImpl(input.text);
  }

  async close(): Promise<void> {
    if (this.closeImpl) await this.closeImpl();
    this.closed = true;
  }
}

function createGate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function finishTurn(session: FakeCloneSession, externalSessionId?: string): void {
  if (externalSessionId !== undefined) {
    session.emit({ type: "session_started", externalSessionId });
  }
  session.emit({ type: "turn_started" });
  session.emit({ type: "turn_completed" });
}

function makeFakeDaemonSession(opts: {
  start?: (push: (event: Record<string, unknown>) => void) => Promise<unknown>;
  send?: (push: (event: Record<string, unknown>) => void) => Promise<unknown>;
  stop?: (push: (event: Record<string, unknown>) => void, end: () => void) => Promise<unknown>;
} = {}) {
  const queue: Array<Record<string, unknown>> = [];
  let notify: (() => void) | null = null;
  let done = false;
  const pushEvent = (event: Record<string, unknown>) => {
    queue.push(event);
    notify?.();
    notify = null;
  };
  const end = () => {
    done = true;
    notify?.();
    notify = null;
  };
  const session = {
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
    start: vi.fn(async () => (opts.start ? opts.start(pushEvent) : { status: "accepted" })),
    send: vi.fn(async () => (opts.send ? opts.send(pushEvent) : { status: "accepted" })),
    stop: vi.fn(async () => (opts.stop ? opts.stop(pushEvent, end) : { status: "stopped" })),
  } as unknown as DaemonAgentSession;
  return { session, pushEvent, end };
}

interface TestCloneRuntimeOptions {
  stateDir?: string;
  mainDir?: string;
  broker?: CredentialBroker;
  machineService?: CloneMachineRuntimeReader;
  voucherDir?: string;
  storeOptions?: LocalCloneRuntimeOptions["storeOptions"];
  sendRetryBaseMs?: number;
  maxConsecutiveSendFailures?: number;
  idleTimeoutMs?: number;
  inactivityDeleteMs?: number;
  maxLifetimeMs?: number;
  stuckTurnTimeoutMs?: number;
  softDeleteTtlMs?: number;
  softDeleteGcIntervalMs?: number;
  mainAgent?: Partial<MainAgentCloneContext>;
  resolveMainAgent?: LocalCloneRuntimeOptions["resolveMainAgent"];
  backendId?: CloneManagedSession["backendId"];
  configuredModel?: string | null;
  onSession?: (session: FakeCloneSession, input: OpenCloneSessionInput) => void | Promise<void>;
  openSession?: LocalCloneRuntimeOptions["openSession"];
  deliverToMain?: LocalCloneRuntimeOptions["deliverToMain"];
  onRuntimeSpawnFailed?: LocalCloneRuntimeOptions["onRuntimeSpawnFailed"];
  onRuntimeSessionEstablished?: LocalCloneRuntimeOptions["onRuntimeSessionEstablished"];
  onError?: LocalCloneRuntimeOptions["onError"];
}

function createTestCloneRuntime(opts: TestCloneRuntimeOptions = {}) {
  const stateDir = opts.stateDir ?? makeTmpDir("alook-clones-state-");
  const mainDir = opts.mainDir ?? makeTmpDir("alook-clones-main-");
  const broker = opts.broker ?? new CredentialBroker({
    upstreamBaseUrl: "http://127.0.0.1:1",
    ...(opts.voucherDir ? { voucherDir: opts.voucherDir } : {}),
  });
  const sessions: FakeCloneSession[] = [];
  const openedInputs: OpenCloneSessionInput[] = [];
  const mainWakes: string[] = [];
  const activityEvents: Array<{ clone: CloneActivityChangeEvent; working: boolean }> = [];
  const usageEvents: CloneTokenUsageEvent[] = [];
  const changedAgents: string[] = [];

  const runtime = new LocalCloneRuntime({
    stateDir,
    broker,
    machineService: opts.machineService,
    storeOptions: opts.storeOptions,
    sendRetryBaseMs: opts.sendRetryBaseMs,
    maxConsecutiveSendFailures: opts.maxConsecutiveSendFailures,
    idleTimeoutMs: opts.idleTimeoutMs,
    inactivityDeleteMs: opts.inactivityDeleteMs,
    maxLifetimeMs: opts.maxLifetimeMs,
    stuckTurnTimeoutMs: opts.stuckTurnTimeoutMs,
    softDeleteTtlMs: opts.softDeleteTtlMs,
    softDeleteGcIntervalMs: opts.softDeleteGcIntervalMs,
    onRuntimeSpawnFailed: opts.onRuntimeSpawnFailed,
    onRuntimeSessionEstablished: opts.onRuntimeSessionEstablished,
    onError: opts.onError,
    resolveMainAgent: opts.resolveMainAgent ?? (() => ({
      handle: "Elwira#8700",
      name: "Elwira",
      runnerKey: "rk_test",
      online: true,
      workingDirectory: mainDir,
      ...opts.mainAgent,
    })),
    openSession: opts.openSession ?? (async (input) => {
      openedInputs.push(input);
      const session = new FakeCloneSession();
      if (opts.backendId !== undefined) session.backendId = opts.backendId;
      if (opts.configuredModel !== undefined) session.configuredModel = opts.configuredModel;
      if (opts.onSession) await opts.onSession(session, input);
      sessions.push(session);
      return session;
    }),
    deliverToMain: opts.deliverToMain ?? ((_agentId, msg) => {
      mainWakes.push(msg.text);
      return true;
    }),
    onCloneActivityChange: (clone, working) => { activityEvents.push({ clone, working }); },
    onCloneTokenUsage: (info) => { usageEvents.push(info); },
    onClonesChanged: (agentId) => { changedAgents.push(agentId); },
  });

  return {
    runtime,
    stateDir,
    mainDir,
    broker,
    sessions,
    openedInputs,
    mainWakes,
    activityEvents,
    usageEvents,
    changedAgents,
  };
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
    const { session: fakeDaemonSession, pushEvent, end } = makeFakeDaemonSession();

    const adapted = adaptDaemonSessionForClone(fakeDaemonSession);
    const seen: CloneSessionEvent[] = [];
    adapted.onEvent((e) => seen.push(e));

    await adapted.send({ text: "hello" });
    pushEvent({ type: "command_returned", reason: "turn_boundary_steering_cancelled" });
    pushEvent({ type: "session_failed", error: { code: "boom", message: "driver crashed" } });
    end();

    await vi.waitFor(() => {
      expect(seen.some((e) => e.type === "turn_failed" && e.reason === "turn_boundary_steering_cancelled")).toBe(true);
      expect(seen.some((e) => e.type === "session_closed" && e.reason === "driver crashed")).toBe(true);
    });
  });

  it("retries pre-turn_started command_returned without losing unread messages, and stops+notifies main when retries exhaust (P1-3 & P1-10)", async () => {
    const fakeSession = new FakeCloneSession();
    const { runtime, mainWakes } = createTestCloneRuntime({
      voucherDir: makeTmpDir("alook-vch-"),
      sendRetryBaseMs: 10,
      maxConsecutiveSendFailures: 2,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      openSession: async () => fakeSession,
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
    const { runtime, sessions, mainWakes } = createTestCloneRuntime({
      voucherDir: makeTmpDir("alook-vch2-"),
      idleTimeoutMs: 40,
      stuckTurnTimeoutMs: 50,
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
    expect(prompt).toContain("[ack:l7f2]");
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
    const openGate = createGate();
    let pendingHandle = "";

    const { runtime } = createTestCloneRuntime({
      openSession: async ({ clone }) => {
        pendingHandle = clone.handle;
        await openGate.promise;
        return new FakeCloneSession();
      },
    });

    const createPromise = runtime.createClone("bot-1", "Slow start");
    await vi.waitFor(() => expect(pendingHandle).not.toBe(""));
    const deletePromise = runtime.deleteClone("bot-1", pendingHandle);
    openGate.release();

    await expect(createPromise).rejects.toMatchObject({ code: "clone_cancelled" });
    await expect(deletePromise).resolves.toMatchObject({ deleted: true, handle: pendingHandle, softDeleted: true });
    await runtime.closeAll();
  });

  it("P0-1: hibernateAgentClones never kills or revokes a newly created post-stop clone during slow close, and cancels in-flight starts/wakes", async () => {
    const slowCloseGate = createGate();
    let closeCalls = 0;

    const { runtime, broker, openedInputs } = createTestCloneRuntime({
      onSession: (s) => {
        const isFirst = openedInputs.length === 1;
        s.closeImpl = async () => {
          closeCalls += 1;
          if (isFirst) await slowCloseGate.promise;
        };
      },
    });

    const preStop = await runtime.createClone("bot-1", "Pre-stop clone");
    const hibernatePromise = runtime.hibernateAgentClones("bot-1");
    // While pre-stop clone's close() is suspended, bot restarts and creates a fresh clone
    const postStop = await runtime.createClone("bot-1", "Post-stop clone");
    slowCloseGate.release();
    await hibernatePromise;

    // Pre-stop clone stays persisted (hibernated) with old voucher revoked; post-stop clone and its voucher stay live!
    expect(closeCalls).toBe(1);
    expect(runtime.store.getClone("bot-1", preStop.handle)).not.toBeNull();
    expect(runtime.store.getClone("bot-1", postStop.handle)).not.toBeNull();
    expect(broker.check(`Bearer ${openedInputs[0]!.voucher.voucher}`).ok).toBe(false);
    expect(broker.check(`Bearer ${openedInputs[1]!.voucher.voucher}`).ok).toBe(true);
    await runtime.closeAll();
  });

  it("P1-1/P1-2/P1-3/P1-4/P2-4: guards wipe race, catches sync deliverToMain throw, resets silence watchdog on activity, notifies mid-turn failure, and formats replyTo.msg_ref", async () => {
    const mainDir = makeTmpDir("alook-clones-p1-main-");
    const mainWakes: string[] = [];
    let throwOnMainDeliver = false;
    let mainAvailable = true;

    const { runtime, stateDir, sessions } = createTestCloneRuntime({
      mainDir,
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

    // P1-4: mid-turn turn_failed AFTER turn_started notifies main bot with @system notice
    sessions[0]!.emit({ type: "turn_failed", reason: "provider_503" });
    await vi.waitFor(() => expect(mainWakes.some((w) => w.includes("mid-turn error (provider_503)"))).toBe(true));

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
    const closeGate = createGate();
    sessions[0]!.close = async () => { await closeGate.promise; };
    sessions[0]!.emit({ type: "session_closed", reason: "crash" });
    const wipePromise = runtime.wipeAgent("bot-1");
    mainAvailable = false;
    closeGate.release();
    await wipePromise;
    await new Promise((r) => setTimeout(r, 20));
    expect(fs.existsSync(jsonlPath)).toBe(false);

    await runtime.closeAll();
  });

  it("adaptDaemonSessionForClone forwards token_usage with model_observed/configuredModel fallback, rate_limits, and drains terminal usage on close", async () => {
    const { session: fakeDaemonSession, pushEvent } = makeFakeDaemonSession({
      stop: async (push, end) => {
        push({
          type: "token_usage",
          source: "terminal",
          usage: { input: 9, output: 4, cache: 1 },
        });
        end();
        return { status: "stopped" };
      },
    });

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
    const { runtime, sessions, activityEvents, usageEvents } = createTestCloneRuntime({
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      mainAgent: { handle: "HelperBot#0001", name: "HelperBot" },
      backendId: "codex-cli",
      configuredModel: "gpt-5",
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
    const { runtime, sessions, activityEvents } = createTestCloneRuntime({
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      mainAgent: { handle: "HelperBot#0001", name: "HelperBot" },
      backendId: "claude",
      configuredModel: null,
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
    const { runtime, sessions, usageEvents } = createTestCloneRuntime({
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      mainAgent: { handle: "HelperBot#0001", name: "HelperBot" },
      backendId: "codex-cli",
      configuredModel: "gpt-5",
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
    const { runtime, broker, sessions, openedInputs, activityEvents } = createTestCloneRuntime({
      storeOptions: { maxClonesPerAgent: 1 },
      idleTimeoutMs: 40,
      stuckTurnTimeoutMs: 0,
      backendId: "codex-cli",
      configuredModel: "gpt-5",
    });

    const c1 = await runtime.createClone("bot-1", "Hibernation test");
    expect(openedInputs[0]?.resumeSessionId).toBeUndefined();

    // Run turn 1 and record observed externalSessionId
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} task 1` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    finishTurn(sessions[0]!, "ext-sess-1");
    expect(runtime.store.getClone("bot-1", c1.handle)?.externalSessionId).toBe("ext-sess-1");

    // Idle timeout hibernates the live session: RAM freed, voucher revoked, working=false,
    // yet handle stays in /.local/clones members AND holds the maxClones=1 slot!
    await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));
    expect(runtime.activeCloneCount()).toBe(0);
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);
    expect(broker.check(`Bearer ${openedInputs[0]!.voucher.voucher}`).ok).toBe(false);
    expect(runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle && m.online === true)).toBe(true);
    await expect(runtime.createClone("bot-1", "Blocked by slot")).rejects.toMatchObject({ code: "clone_limit_reached" });

    // Mentioning @c1 lazily spawns a resumed session with resumeSessionId === "ext-sess-1"
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} task 2` });
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    expect(openedInputs[1]?.resumeSessionId).toBe("ext-sess-1");
    expect(broker.check(`Bearer ${openedInputs[1]!.voucher.voucher}`).ok).toBe(true);
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    expect(sessions[1]!.sent[0]).toContain("task 2");
    expect(sessions[1]!.sent[0]).not.toContain("task 1");
    expect(runtime.hasWorkingClones("bot-1")).toBe(true);

    finishTurn(sessions[1]!);
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);

    // Wait for second hibernation, then explicitly delete the hibernated clone
    await vi.waitFor(() => expect(sessions[1]!.closed).toBe(true));
    expect(runtime.activeCloneCount()).toBe(0);

    const deleted = await runtime.deleteClone("bot-1", c1.handle);
    expect(deleted).toMatchObject({ deleted: true, handle: c1.handle, softDeleted: true });
    expect(Number.isFinite(Date.parse(deleted.expiresAt))).toBe(true);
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
    let failMode: "none" | "open_reset" | "send_reset" = "none";

    const { runtime, sessions, openedInputs } = createTestCloneRuntime({
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
      onSession: (s, { resumeSessionId }) => {
        if (failMode === "open_reset" && resumeSessionId) {
          failMode = "none";
          throw Object.assign(new Error("stale backend session"), { code: "reset_required" });
        }
        if (failMode === "send_reset" && resumeSessionId) {
          failMode = "none";
          s.sendImpl = async () => {
            s.emit({ type: "session_closed", reason: "session missing", code: "reset_required" });
            throw Object.assign(new Error("session missing"), { code: "reset_required", fatal: true });
          };
        }
      },
    });
    const resumeAttempts = () => openedInputs.map((i) => i.resumeSessionId);

    const c1 = await runtime.createClone("bot-1", "Fallback test");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} init` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    finishTurn(sessions[0]!, "stale-open-1");
    await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));

    // Case A: openSession rejects with reset_required -> clears stale ID and retries fresh
    failMode = "open_reset";
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} after open reset` });
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    expect(resumeAttempts().slice(-2)).toEqual(["stale-open-1", undefined]);
    expect(sessions[1]!.sent[0]).toContain("after open reset");
    finishTurn(sessions[1]!, "stale-send-2");
    await vi.waitFor(() => expect(sessions[1]!.closed).toBe(true));

    // Case B: session.send + session_closed fail with reset_required -> single clean fallback, message preserved
    failMode = "send_reset";
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} after send reset` });
    await vi.waitFor(() => expect(sessions).toHaveLength(4));
    await vi.waitFor(() => expect(sessions[3]!.sent).toHaveLength(1));
    expect(resumeAttempts().slice(-2)).toEqual(["stale-send-2", undefined]);
    expect(sessions[2]!.closed).toBe(true);
    expect(sessions[3]!.sent[0]).toContain("after send reset");
    finishTurn(sessions[3]!, "fresh-3");
    expect(runtime.store.getClone("bot-1", c1.handle)?.externalSessionId).toBe("fresh-3");
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);

    await runtime.closeAll();
  });

  it("serializes concurrent @handle wakes and deleteClone while idle hibernation session.close() is in flight and drains terminal usage", async () => {
    const { runtime, sessions, openedInputs, usageEvents } = createTestCloneRuntime({
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
      backendId: "codex-cli",
      configuredModel: "gpt-5",
    });

    const c1 = await runtime.createClone("bot-1", "Race worker");
    let firstCloseStarted = false;
    const firstCloseGate = createGate();
    sessions[0]!.closeImpl = async () => {
      firstCloseStarted = true;
      await firstCloseGate.promise;
      sessions[0]!.emit({
        type: "token_usage",
        usage: { input: 17, output: 3, cache: 1 },
        identity: { source: "hib-close", index: 0, occurredAt: "2026-12-13T00:00:00.000Z" },
      });
    };

    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} first` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    finishTurn(sessions[0]!, "race-sess-1");

    // Wait until idle hibernation enters session.close()
    await vi.waitFor(() => expect(firstCloseStarted).toBe(true));

    // Send TWO @handle messages while session.close() is still in flight
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} burst A` });
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} burst B` });
    await new Promise((r) => setTimeout(r, 25));
    // Must wait for old session close before opening replacement (no workspace/double-session race)
    expect(sessions).toHaveLength(1);

    firstCloseGate.release();
    await vi.waitFor(() => expect(sessions).toHaveLength(2));
    await vi.waitFor(() => expect(sessions[1]!.sent).toHaveLength(1));
    expect(openedInputs.map((i) => i.resumeSessionId)).toEqual([undefined, "race-sess-1"]);
    expect(sessions[1]!.sent[0]).toContain("burst A");
    expect(sessions[1]!.sent[0]).toContain("burst B");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]!.identity?.source).toBe(`clone:${c1.handle}:hib-close`);

    // Finish turn, trigger second hibernation, and deleteClone while second close() is in flight
    let secondCloseStarted = false;
    const secondCloseGate = createGate();
    sessions[1]!.closeImpl = async () => {
      secondCloseStarted = true;
      await secondCloseGate.promise;
    };
    finishTurn(sessions[1]!);
    await vi.waitFor(() => expect(secondCloseStarted).toBe(true));

    const deletePromise = runtime.deleteClone("bot-1", c1.handle);
    secondCloseGate.release();
    await expect(deletePromise).resolves.toMatchObject({ deleted: true, handle: c1.handle, softDeleted: true });
    expect(sessions[1]!.closed).toBe(true);
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);
    expect(runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(false);
    await runtime.closeAll();
  });

  it("preserves persisted clones across closeAll() restart as hibernated, resumes on @handle, preserves across hibernateAgentClones, and wipeAgent deletes hibernated clones", async () => {
    const r1 = createTestCloneRuntime({ idleTimeoutMs: 0, stuckTurnTimeoutMs: 0 });

    const c1 = await r1.runtime.createClone("bot-1", "Survives restart");
    r1.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} before restart` });
    await vi.waitFor(() => expect(r1.sessions[0]!.sent).toHaveLength(1));
    finishTurn(r1.sessions[0]!, "restart-sess-1");
    await r1.runtime.closeAll();
    expect(r1.sessions[0]!.closed).toBe(true);

    // Second runtime (daemon restart): 0 processes spawned at boot, clone is hibernated & resumable
    const r2 = createTestCloneRuntime({
      stateDir: r1.stateDir,
      mainDir: r1.mainDir,
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
    });

    expect(r2.runtime.activeCloneCount()).toBe(0);
    expect(r2.runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(true);
    r2.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} after restart` });
    await vi.waitFor(() => expect(r2.sessions).toHaveLength(1));
    await vi.waitFor(() => expect(r2.sessions[0]!.sent).toHaveLength(1));
    expect(r2.openedInputs.map((i) => i.resumeSessionId)).toEqual(["restart-sess-1"]);
    expect(r2.sessions[0]!.sent[0]).toContain("after restart");
    expect(r2.sessions[0]!.sent[0]).not.toContain("before restart");
    finishTurn(r2.sessions[0]!);
    await vi.waitFor(() => expect(r2.sessions[0]!.closed).toBe(true));

    // agent:stop (hibernateAgentClones) preserves hibernated clones intact
    await r2.runtime.hibernateAgentClones("bot-1");
    expect(r2.runtime.store.listClones("bot-1")).toHaveLength(1);
    expect(r2.runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(true);

    // bot:removed (wipeAgent) permanently deletes hibernated clones cleanly
    await r2.runtime.wipeAgent("bot-1");
    expect(r2.runtime.store.listClones("bot-1")).toHaveLength(0);
    expect(r2.runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(false);
    await r2.runtime.closeAll();
  });

  it("adaptDaemonSessionForClone forwards session_started externalSessionId and reset_required error code", async () => {
    const { session: fakeDaemonSession, pushEvent, end } = makeFakeDaemonSession({
      start: async () => ({
        status: "rejected",
        reason: "runtime_unavailable",
        error: { code: "reset_required", message: "missing thread" },
      }),
    });

    const adapted = adaptDaemonSessionForClone(fakeDaemonSession);
    const seen: CloneSessionEvent[] = [];
    adapted.onEvent((e) => seen.push(e));

    await expect(adapted.send({ text: "resume" })).rejects.toMatchObject({
      code: "reset_required",
      fatal: true,
    });
    pushEvent({ type: "session_started", backendSessionId: "backend-sid-42" });
    pushEvent({ type: "session_failed", error: { code: "reset_required", message: "missing thread" } });
    end();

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

    const makeRuntime = (idleTimeoutMs: number) =>
      createTestCloneRuntime({ stateDir, mainDir, idleTimeoutMs, stuckTurnTimeoutMs: 0, backendId: "claude" });

    // 1. Create clone, populate `.alook/` state (claude custom provider + pi-durable)
    const r1 = makeRuntime(35);
    const c1 = await r1.runtime.createClone("bot-1", "Preserve .alook");
    const c1Dir = cloneWorkspaceDir(workspaceRoot, "bot-1", c1.handle);
    expect(r1.openedInputs[0]!.workingDirectory).toBe(c1Dir);

    const claudeSessionFile = path.join(c1Dir, ".alook", "claude-provider", "home", ".claude", "session.jsonl");
    const piSqliteFile = path.join(c1Dir, ".alook", "pi-durable", "state.sqlite");
    fs.mkdirSync(path.dirname(claudeSessionFile), { recursive: true });
    fs.mkdirSync(path.dirname(piSqliteFile), { recursive: true });
    fs.writeFileSync(claudeSessionFile, '{"turn":1}\n', "utf8");
    fs.writeFileSync(piSqliteFile, "sqlite-bytes-v1", "utf8");

    r1.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} turn 1` });
    await vi.waitFor(() => expect(r1.sessions[0]!.sent).toHaveLength(1));
    finishTurn(r1.sessions[0]!, "claude-sess-1");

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
    finishTurn(r1.sessions[1]!, "claude-sess-1");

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

    // 5. Explicit deleteClone on a HIBERNATED clone soft-deletes (preserves cloneDir/.alook/ for 72h recovery)
    await r2.runtime.deleteClone("bot-1", c1.handle);
    expect(fs.existsSync(c1Dir)).toBe(true);
    expect(fs.readFileSync(claudeSessionFile, "utf8")).toBe('{"turn":1}\n');

    // 6. Explicit deleteClone on a LIVE clone soft-deletes (preserves cloneDir/.alook/ until 72h hard-delete GC)
    const cLive = await r2.runtime.createClone("bot-1", "Live delete");
    const cLiveDir = cloneWorkspaceDir(workspaceRoot, "bot-1", cLive.handle);
    fs.mkdirSync(path.join(cLiveDir, ".alook"), { recursive: true });
    fs.writeFileSync(path.join(cLiveDir, ".alook", "live.txt"), "live", "utf8");
    await r2.runtime.deleteClone("bot-1", cLive.handle);
    expect(fs.existsSync(cLiveDir)).toBe(true);
    // Hard-delete GC at >=72h removes both soft-deleted workspaces
    const purged = r2.runtime.purgeExpiredDeletedClones(Date.now() + 72 * 60 * 60 * 1000 + 1, "bot-1");
    expect(purged.sort()).toEqual([c1.handle, cLive.handle].sort());
    expect(fs.existsSync(c1Dir)).toBe(false);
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
    let behavior: "normal" | "claude_stale_resume" | "always_crash" | "auth_error" | "turn_failed_reason_reset" = "normal";

    const { runtime, sessions, openedInputs, mainWakes: mainDeliveries } = createTestCloneRuntime({
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
      backendId: "claude",
      onSession: (s, { resumeSessionId }) => {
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
      },
    });
    const resumeAttempts = () => openedInputs.map((i) => i.resumeSessionId);

    // Establish c1 with externalSessionId and hibernate it
    const c1 = await runtime.createClone("bot-1", "Claude stale resume");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} warm up` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    finishTurn(sessions[0]!, "claude-stale-1");
    await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));

    // Case 1 (P0-2): ClaudeDriver stale --resume -> falls back ONCE with resumeSessionId: undefined, delivers exact message
    behavior = "claude_stale_resume";
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} critical waking payload` });
    await vi.waitFor(() => expect(sessions).toHaveLength(3));
    await vi.waitFor(() => expect(sessions[2]!.sent).toHaveLength(1));
    expect(resumeAttempts().slice(-2)).toEqual(["claude-stale-1", undefined]);
    expect(runtime.store.getClone("bot-1", c1.handle)).not.toBeNull();
    expect(sessions[2]!.sent[0]).toContain("critical waking payload");
    finishTurn(sessions[2]!, "claude-fresh-2");
    await vi.waitFor(() => expect(sessions[2]!.closed).toBe(true));

    // Case 2 (P2-1): turn_failed with code != reset_required but reason containing reset_required triggers fallback
    behavior = "turn_failed_reason_reset";
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} reason reset payload` });
    await vi.waitFor(() => expect(sessions).toHaveLength(5));
    await vi.waitFor(() => expect(sessions[4]!.sent).toHaveLength(1));
    expect(resumeAttempts().slice(-2)).toEqual(["claude-fresh-2", undefined]);
    expect(sessions[4]!.sent[0]).toContain("reason reset payload");
    finishTurn(sessions[4]!, "claude-fresh-3");
    await vi.waitFor(() => expect(sessions[4]!.closed).toBe(true));

    // Case 3 (P0-2 boundedness): if fresh fallback ALSO crashes pre-handshake, terminates cleanly without looping
    behavior = "always_crash";
    const sessionsBeforeCrash = sessions.length;
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} double crash` });
    await vi.waitFor(() => expect(runtime.store.getClone("bot-1", c1.handle)).toBeNull());
    // Exactly 2 attempts: 1 resumed + 1 fresh fallback, then stopped (no loop)
    expect(sessions.length - sessionsBeforeCrash).toBe(2);
    expect(resumeAttempts().slice(-2)).toEqual(["claude-fresh-3", undefined]);
    await vi.waitFor(() => expect(mainDeliveries.some((m) => m.includes("exited unexpectedly"))).toBe(true));

    // Case 4 (P0-2 non-resume error): authentication_required on resumed pre-handshake does NOT fallback
    runtime.pullInbox("bot-1", { isMain: true });
    behavior = "normal";
    const c2 = await runtime.createClone("bot-1", "Auth fail");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c2.handle} init c2` });
    await vi.waitFor(() => expect(sessions.at(-1)!.sent).toHaveLength(1));
    const c2First = sessions.at(-1)!;
    finishTurn(c2First, "claude-auth-1");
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
    let openCalls = 0;
    let pauseNextOpen = false;
    const openEntered = createGate();
    const openGate = createGate();

    const { runtime, stateDir, broker, sessions, openedInputs } = createTestCloneRuntime({
      idleTimeoutMs: 35,
      stuckTurnTimeoutMs: 0,
      onSession: async () => {
        openCalls += 1;
        if (pauseNextOpen) {
          pauseNextOpen = false;
          openEntered.release();
          await openGate.promise;
        }
      },
    });

    const c1 = await runtime.createClone("bot-1", "Store race");
    await vi.waitFor(() => expect(sessions[0]!.closed).toBe(true));
    expect(openCalls).toBe(1);

    // Trigger lazy wake (inFlight1 paused inside openSession)
    openCalls = 0;
    pauseNextOpen = true;
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} wake 1` });
    await openEntered.promise;
    expect(openCalls).toBe(1);

    // Call deleteClone while inFlight1 is paused in openSession
    const deletePromise = runtime.deleteClone("bot-1", c1.handle);

    // Release inFlight1 and IMMEDIATELY fire sendMessage mentioning @c1 in the same turn
    openGate.release();
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} racing mention` });

    await expect(deletePromise).resolves.toMatchObject({ deleted: true, handle: c1.handle, softDeleted: true });
    await new Promise((r) => setTimeout(r, 25));

    // openSession for the lazy wake was called strictly ONCE (never respawned), 0 active clones/vouchers
    expect(openCalls).toBe(1);
    expect(runtime.activeCloneCount()).toBe(0);
    expect(runtime.store.getClone("bot-1", c1.handle)).toBeNull();
    for (const input of openedInputs) {
      expect(broker.check(`Bearer ${input.voucher.voucher}`).ok).toBe(false);
    }
    expect(fs.existsSync(cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", c1.handle))).toBe(true);
    await runtime.closeAll();
  });

  it("P2-2: concurrent deleteClone during inFlightHibernations returns 404 clone_not_found to the second caller", async () => {
    const { runtime, sessions } = createTestCloneRuntime({ idleTimeoutMs: 30, stuckTurnTimeoutMs: 0 });

    const c1 = await runtime.createClone("bot-1", "Concurrent delete");
    let closeStarted = false;
    const closeGate = createGate();
    sessions[0]!.closeImpl = async () => {
      closeStarted = true;
      await closeGate.promise;
    };

    await vi.waitFor(() => expect(closeStarted).toBe(true));

    // Fire TWO concurrent deleteClone calls while hibernation session.close() is in flight
    const p1 = runtime.deleteClone("bot-1", c1.handle);
    const p2 = runtime.deleteClone("bot-1", c1.handle);
    closeGate.release();

    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status).toBe("fulfilled");
    expect(r1.status === "fulfilled" ? r1.value : null).toMatchObject({ deleted: true, handle: c1.handle, softDeleted: true });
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

    const makeMockDaemonSession = (backendSessionId: string) =>
      makeFakeDaemonSession({
        start: async (push) => {
          queueMicrotask(() => {
            push({ type: "session_started", backendSessionId });
            push({ type: "turn_started" });
            push({ type: "turn_completed", result: { outcome: "completed" } });
          });
          return { status: "accepted" };
        },
        send: async (push) => {
          queueMicrotask(() => {
            push({ type: "turn_started" });
            push({ type: "turn_completed", result: { outcome: "completed" } });
          });
          return { status: "accepted" };
        },
        stop: async (push, end) => {
          push({ type: "session_closed", result: { outcome: "stopped" } });
          end();
          return { status: "stopped" };
        },
      }).session;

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
      createTestCloneRuntime({
        stateDir,
        mainDir,
        broker,
        storeOptions: { maxClonesPerAgent: 1 },
        idleTimeoutMs,
        inactivityDeleteMs,
        maxLifetimeMs,
        mainAgent: { runnerKey: "rk_gc" },
        onSession: (s, input) => {
          opened.push({
            handle: input.clone.handle,
            resumeSessionId: input.resumeSessionId,
            workingDirectory: input.workingDirectory,
          });
          const idx = opened.length;
          s.sendImpl = async () => {
            s.emit({ type: "session_started", externalSessionId: `gc-sid-${idx}` });
            s.emit({ type: "turn_started" });
            if (holdBusyTurn) {
              await new Promise<void>((r) => { releaseBusyTurn = r; });
            }
            s.emit({ type: "turn_completed" });
          };
        },
      }).runtime;

    vi.useFakeTimers();
    try {
      // 1. Silent clone auto-deletes after inactivityDeleteMs EVEN if woken by @handle/@everyone (never spoke -> lastSpokeAt unchanged)
      const rt1 = makeRuntime(150, 10_000, 30);
      const c1 = await rt1.createClone("bot-1", "Silent clone");
      const c1WorkDir = opened[0]!.workingDirectory;
      fs.mkdirSync(path.join(c1WorkDir, ".alook"), { recursive: true });
      fs.writeFileSync(path.join(c1WorkDir, ".alook", "state.json"), "ok", "utf8");
      const c1InitialSpokeAt = rt1.store.getClone("bot-1", c1.handle)!.lastSpokeAt;

      await vi.advanceTimersByTimeAsync(40);
      expect(rt1.activeCloneCount()).toBe(0);
      expect(rt1.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(true);
      expect(fs.existsSync(c1WorkDir)).toBe(true);

      // Wake c1 with @handle + @everyone without c1 speaking -> lastSpokeAt does NOT move, so c1 still expires at 150ms
      rt1.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} @everyone silent wake` });
      await vi.advanceTimersByTimeAsync(10);
      expect(opened).toHaveLength(2);
      expect(rt1.store.getClone("bot-1", c1.handle)?.lastSpokeAt).toBe(c1InitialSpokeAt);

      await vi.advanceTimersByTimeAsync(150);
      expect(rt1.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(false);
      expect(fs.existsSync(c1WorkDir)).toBe(false);
      await rt1.closeAll();

      // 2. Speaking extends lastSpokeAt past inactivityDeleteMs, until maxLifetimeMs hard cap expires it once idle
      const rt2 = makeRuntime(160, 300, 40);
      const c2 = await rt2.createClone("bot-1", "Chatty clone hitting 72h cap");
      const c2CreatedAt = Date.parse(c2.createdAt);
      await vi.advanceTimersByTimeAsync(90);
      rt2.sendMessage("bot-1", { isMain: false, cloneHandle: c2.handle }, { threadSeq: null, text: "progress 1" });
      expect(rt2.store.getClone("bot-1", c2.handle)!.lastSpokeAt).toBeGreaterThan(c2CreatedAt);
      // Past original 160ms inactivity window -> still alive because clone spoke at +90ms!
      await vi.advanceTimersByTimeAsync(110);
      expect(rt2.listMembers("bot-1").members.some((m) => m.handle === c2.handle)).toBe(true);
      // Speak again at +200ms -> still capped by maxLifetimeMs (300ms) once idle
      rt2.sendMessage("bot-1", { isMain: false, cloneHandle: c2.handle }, { threadSeq: null, text: "progress 2" });
      await vi.advanceTimersByTimeAsync(150);
      expect(rt2.listMembers("bot-1").members.some((m) => m.handle === c2.handle)).toBe(false);
      await rt2.closeAll();

      // 3. Active/busy clone is NEVER killed mid-turn past expiry, then auto-deletes right after turn_completed
      const rt3 = makeRuntime(100, 10_000, 30);
      const c3 = await rt3.createClone("bot-1", "Busy clone");
      holdBusyTurn = true;
      rt3.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c3.handle} long busy turn` });
      await vi.advanceTimersByTimeAsync(10);
      expect(rt3.hasWorkingClones("bot-1")).toBe(true);
      await vi.advanceTimersByTimeAsync(160);
      expect(rt3.hasWorkingClones("bot-1")).toBe(true);
      expect(rt3.listMembers("bot-1").members.some((m) => m.handle === c3.handle)).toBe(true);
      // Release busy turn without speaking -> onCloneIdle immediately auto-deletes expired clone
      holdBusyTurn = false;
      releaseBusyTurn?.();
      await vi.advanceTimersByTimeAsync(20);
      expect(rt3.listMembers("bot-1").members.some((m) => m.handle === c3.handle)).toBe(false);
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
    } finally {
      vi.useRealTimers();
    }
  });

  it("P1-1: sendMessage and wakeClone delete expired hibernated/idle clones instead of resurrecting them after clock jump (macOS sleep/wake)", async () => {
    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const SIX_HOURS_MS = 6 * 60 * 60_000;
      const { runtime, stateDir, mainDir, broker, openedInputs } = createTestCloneRuntime({
        idleTimeoutMs: 30,
        inactivityDeleteMs: SIX_HOURS_MS,
        maxLifetimeMs: 72 * 60 * 60_000,
        mainAgent: { runnerKey: "rk_p1_1" },
      });

      // 1. Hibernated clone past 6h without gcTimer firing -> sendMessage deletes it and never calls openSession
      const c1 = await runtime.createClone("bot-1", "Hibernated sleep-wake clone");
      const c1WorkDir = cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", c1.handle);
      await vi.waitFor(() => expect(runtime.activeCloneCount()).toBe(0));
      expect(openedInputs).toHaveLength(1);
      expect(fs.existsSync(c1WorkDir)).toBe(true);

      // Jump wall clock past 6h without firing gcTimer (simulates macOS sleep/wake)
      fakeNow += SIX_HOURS_MS + 1_000;
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} wake after sleep` });
      await new Promise((r) => setTimeout(r, 30));

      expect(openedInputs).toHaveLength(1);
      expect(runtime.store.getClone("bot-1", c1.handle)).toBeNull();
      expect(runtime.listMembers("bot-1").members.some((m) => m.handle === c1.handle)).toBe(false);
      expect(fs.existsSync(c1WorkDir)).toBe(false);

      // 2. Direct wakeClone on an expired hibernated clone deletes it without launching
      const c2 = await runtime.createClone("bot-1", "Direct wakeClone hibernated");
      await vi.waitFor(() => expect(runtime.activeCloneCount()).toBe(0));
      expect(openedInputs).toHaveLength(2);

      fakeNow += SIX_HOURS_MS + 1_000;
      runtime.wakeClone("bot-1", c2.handle);
      await vi.waitFor(() => expect(runtime.store.getClone("bot-1", c2.handle)).toBeNull());
      await new Promise((r) => setTimeout(r, 30));
      expect(openedInputs).toHaveLength(2);

      // 3. Direct wakeClone on an expired LIVE idle clone deletes it without flushing a turn
      const live = createTestCloneRuntime({
        mainDir,
        broker,
        idleTimeoutMs: 60_000,
        inactivityDeleteMs: SIX_HOURS_MS,
        maxLifetimeMs: 72 * 60 * 60_000,
        mainAgent: { runnerKey: "rk_p1_1_live" },
      });
      const c3 = await live.runtime.createClone("bot-1", "Live idle expired");
      const c3Session = live.sessions.at(-1)!;
      fakeNow += SIX_HOURS_MS + 1_000;
      live.runtime.wakeClone("bot-1", c3.handle);
      await vi.waitFor(() => expect(live.runtime.store.getClone("bot-1", c3.handle)).toBeNull());
      await vi.waitFor(() => expect(c3Session.closed).toBe(true));
      expect(c3Session.sent).toHaveLength(0);

      await runtime.closeAll();
      await live.runtime.closeAll();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("P1-2: re-arms gcTimer in launchCloneSession finally after resume openSession failure or transient null main agent", async () => {
    const mainDir = makeTmpDir("alook-clones-r3-p1-2-main-");
    let failNextOpen = false;
    let mainAvailable = true;

    const { runtime } = createTestCloneRuntime({
      mainDir,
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
      onSession: () => {
        if (failNextOpen) {
          failNextOpen = false;
          throw new Error("transient spawn failure");
        }
      },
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

    const makeRuntime = () => createTestCloneRuntime({
      stateDir,
      mainDir,
      broker,
      idleTimeoutMs: 30,
      inactivityDeleteMs: 6 * 60 * 60_000,
      maxLifetimeMs: 72 * 60 * 60_000,
      mainAgent: { runnerKey: "rk_p1_3" },
      onSession: (s, input) => {
        s.sendImpl = async () => finishTurn(s, "sid-thread-1");
        opened.push({ handle: input.clone.handle, resumeSessionId: input.resumeSessionId, session: s });
      },
    }).runtime;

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
    // Idle clone wake uses atomic autoAck (no [ack:lxxx] beacon), so reply succeeds directly!
    expect(/\[ack:(l[0-9a-f]{3})\]/i.exec(wakePrompt)).toBeNull();
    const sent = rt2.sendMessage(
      "bot-1",
      { isMain: false, cloneHandle: c1.handle },
      { threadSeq: 1, text: "Aligned reply" },
    );
    expect(sent.state).toBe("sent");

    // Main pulls the reply, then sends a new constraint while clone's session stalls before turn_started -> 409 enforced!
    rt2.pullInbox("bot-1", { isMain: true });
    opened[1]!.session.sendImpl = async () => {};
    rt2.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: "Wait — new constraint!" });
    expect(() =>
      rt2.sendMessage("bot-1", { isMain: false, cloneHandle: c1.handle }, { threadSeq: 1, text: "Stale blind reply" }),
    ).toThrow(/channel not aligned/);
    await rt2.closeAll();
  });

  it("P1-4: reserves deleting clone handle until async session.close() finishes so concurrent createClone never collides or gets wiped", async () => {
    const mintedVouchers = new Map<string, string>();
    const sessionsByHandle = new Map<string, FakeCloneSession>();

    let fakeNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const { runtime, stateDir, broker } = createTestCloneRuntime({
        storeOptions: { maxClonesPerAgent: 1 },
        idleTimeoutMs: 60_000,
        inactivityDeleteMs: 1_000,
        maxLifetimeMs: 60_000,
        mainAgent: { runnerKey: "rk_p1_4" },
        onSession: (s, input) => {
          mintedVouchers.set(input.clone.handle, input.voucher.voucher);
          sessionsByHandle.set(input.clone.handle, s);
        },
      });

      // 1. Create unreferenced live idle clone c1 and pause its session.close()
      const c1 = await runtime.createClone("bot-1", "Expiring live clone");
      const c1Session = sessionsByHandle.get(c1.handle)!;
      let closeStarted = false;
      const closeGate = createGate();
      c1Session.closeImpl = async () => {
        closeStarted = true;
        await closeGate.promise;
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
      closeGate.release();
      await vi.waitFor(() => expect(c1Session.closed).toBe(true));
      await new Promise((r) => setTimeout(r, 25));

      expect(fs.existsSync(cloneWorkspaceDir(path.join(stateDir, "workspaces"), "bot-1", c1.handle))).toBe(false);
      expect(fs.existsSync(c2WorkDir)).toBe(true);
      expect(broker.check(`Bearer ${c2Voucher}`).ok).toBe(true);
      expect(runtime.store.getClone("bot-1", c2.handle)?.handle).toBe(c2.handle);
      expect(internals.usedHandles.has(c1.handle.toLowerCase())).toBe(false);

      // 2. Explicit deleteClone with paused session.close() ALSO reserves handle until teardown finishes
      const c2Session = sessionsByHandle.get(c2.handle)!;
      let close2Started = false;
      const close2Gate = createGate();
      c2Session.closeImpl = async () => {
        close2Started = true;
        await close2Gate.promise;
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

      close2Gate.release();
      await expect(del2).resolves.toMatchObject({ deleted: true, handle: c2.handle, softDeleted: true });
      // Soft-delete preserves c2 workspace & reserves handle for 72h until hard-delete GC runs
      expect(fs.existsSync(c2WorkDir)).toBe(true);
      expect(fs.existsSync(c3WorkDir)).toBe(true);
      expect(broker.check(`Bearer ${c3Voucher}`).ok).toBe(true);
      expect(internals.usedHandles.has(c2.handle.toLowerCase())).toBe(true);
      fakeNow += 72 * 60 * 60 * 1000;
      expect(runtime.purgeExpiredDeletedClones(fakeNow, "bot-1")).toEqual([c2.handle]);
      expect(fs.existsSync(c2WorkDir)).toBe(false);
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
      const THIRTY_DAYS_MS = 30 * 24 * 60 * 60_000;
      const MAX_32BIT_MS = 2_147_483_647;

      const { runtime } = createTestCloneRuntime({
        idleTimeoutMs: 0,
        inactivityDeleteMs: THIRTY_DAYS_MS,
        maxLifetimeMs: 0,
        mainAgent: { runnerKey: "rk_p2_2" },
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
      let pauseNextOpen = false;
      const openGate = createGate();

      const { runtime, stateDir, sessions, openedInputs } = createTestCloneRuntime({
        storeOptions: { maxClonesPerAgent: 2 },
        idleTimeoutMs: 0,
        inactivityDeleteMs: 10_000,
        maxLifetimeMs: 60_000,
        stuckTurnTimeoutMs: 0,
        mainAgent: { runnerKey: "rk_hib_agent" },
        onSession: async () => {
          if (pauseNextOpen) {
            pauseNextOpen = false;
            await openGate.promise;
          }
        },
      });
      const resumeIds = () => openedInputs.map((i) => i.resumeSessionId);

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
      finishTurn(sessions[1]!, "sid-wake");

      await runtime.hibernateAgentClones("bot-1");
      expect(sessions[0]!.closed).toBe(true);
      expect(sessions[1]!.closed).toBe(true);
      expect(runtime.activeCloneCount()).toBe(0);
      expect(runtime.hasWorkingClones("bot-1")).toBe(false);

      // Re-wake cLive in thread #1 (completes open) and start an in-flight wake on cWake (paused in openSession)
      runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${cLive.handle} resume live` });
      await vi.waitFor(() => expect(sessions).toHaveLength(3));
      expect(resumeIds().at(-1)).toBe("sid-live");
      await vi.waitFor(() => expect(sessions[2]!.sent).toHaveLength(1));
      sessions[2]!.emit({ type: "turn_started" });

      pauseNextOpen = true;
      runtime.wakeClone("bot-1", cWake.handle);
      expect(runtime.activeCloneCount()).toBe(2);

      // Now call hibernateAgentClones while cLive is busy and cWake has an in-flight wake
      const hibPromise = runtime.hibernateAgentClones("bot-1");
      openGate.release();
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
      expect(resumeIds().slice(-2).sort()).toEqual(["sid-live", "sid-wake"]);
      finishTurn(sessions[4]!);
      finishTurn(sessions[5]!);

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
      const r1 = createTestCloneRuntime({
        idleTimeoutMs: 0,
        inactivityDeleteMs: 60_000,
        maxLifetimeMs: 0,
        mainAgent: { runnerKey: "rk_cold_gc" },
      });

      const c1 = await r1.runtime.createClone("bot-1", "Cold delete GC nit");
      await r1.runtime.closeAll();

      // Fresh cold runtime: agent is NOT loaded in memory yet, 0 timers armed
      const r2 = createTestCloneRuntime({
        stateDir: r1.stateDir,
        mainDir: r1.mainDir,
        idleTimeoutMs: 0,
        inactivityDeleteMs: 60_000,
        maxLifetimeMs: 0,
        mainAgent: { runnerKey: "rk_cold_gc" },
      });

      expect(vi.getTimerCount()).toBe(0);
      await expect(r2.runtime.deleteClone("bot-1", c1.handle)).resolves.toMatchObject({ deleted: true, handle: c1.handle, softDeleted: true });
      // onAgentLoaded armed a gcTimer during store.softDeleteClone; post-delete clearGcTimer MUST have cleared it!
      expect(vi.getTimerCount()).toBe(0);
      const gcTimers = (r2.runtime as unknown as { gcTimers: Map<string, unknown> }).gcTimers;
      expect(gcTimers.size).toBe(0);

      await r2.runtime.closeAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports spaced mainHandle (Evan You#6524) end-to-end: wake on @Evan You#6524#XXXX in side thread, reply to @Evan You#6524, hibernate/restart lazy-resume, and delete", async () => {
    const mainHandle = "Evan You#6524";
    const evanMain = { handle: mainHandle, name: "Evan You", runnerKey: "rk_evan" };
    const r1 = createTestCloneRuntime({ idleTimeoutMs: 0, stuckTurnTimeoutMs: 0, mainAgent: evanMain });

    r1.runtime.sendMessage("bot-evan", { isMain: true }, { threadSeq: null, text: "Task root #1" });
    const c1 = await r1.runtime.createClone("bot-evan", "Work on spaced-name fix");
    expect(c1.handle).toMatch(/^Evan You#6524#\d{4}$/);

    // Mention spaced clone in side thread #1 -> wakes idle clone with autoAck (no [ack:lxxx] beacon)
    r1.runtime.sendMessage("bot-evan", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} run check` });
    await vi.waitFor(() => expect(r1.sessions[0]!.sent).toHaveLength(1));
    expect(r1.sessions[0]!.sent[0]).toContain("run check");
    expect(/\[ack:(l[0-9a-f]{3})\]/.exec(r1.sessions[0]!.sent[0]!)).toBeNull();
    r1.sessions[0]!.emit({ type: "session_started", externalSessionId: "evan-sess-1" });
    r1.sessions[0]!.emit({ type: "turn_started" });

    // Clone replies mentioning spaced mainHandle -> wakes main bot without needing --ack
    r1.runtime.sendMessage("bot-evan", { isMain: false, cloneHandle: c1.handle }, {
      threadSeq: 1,
      text: `@${mainHandle} all green`,
    });
    expect(r1.mainWakes.some((w) => w.includes("all green"))).toBe(true);
    r1.sessions[0]!.emit({ type: "turn_completed" });
    await r1.runtime.closeAll();

    // Restart: follow-up in side thread #1 without @mention still lazy-resumes Evan You#6524#XXXX
    const r2 = createTestCloneRuntime({
      stateDir: r1.stateDir,
      mainDir: r1.mainDir,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      mainAgent: evanMain,
    });

    r2.runtime.sendMessage("bot-evan", { isMain: true }, { threadSeq: 1, text: "Follow-up after restart" });
    await vi.waitFor(() => expect(r2.sessions).toHaveLength(1));
    expect(r2.openedInputs.map((i) => i.resumeSessionId)).toEqual(["evan-sess-1"]);
    await vi.waitFor(() => expect(r2.sessions[0]!.sent).toHaveLength(1));
    expect(r2.sessions[0]!.sent[0]).toContain("Follow-up after restart");

    await expect(r2.runtime.deleteClone("bot-evan", c1.handle)).resolves.toMatchObject({ deleted: true, handle: c1.handle, softDeleted: true });
    expect(r2.runtime.store.listClones("bot-evan")).toEqual([]);
    await r2.runtime.closeAll();
  });

  it("R5 P1-1: wake arriving while hibernateAgentClones is cancelling an in-flight openSession re-wakes on new config once cancelled start winds down (and never resurrects deleted clones)", async () => {
    const mainDir = makeTmpDir("alook-clones-r5-p1-1-main-");
    let currentBackend: "codex-cli" | "claude" = "codex-cli";
    const openCalls: Array<{ backendId: "codex-cli" | "claude"; resumeSessionId: string | undefined }> = [];
    let openGate: ReturnType<typeof createGate> | null = null;
    let openEntered = createGate();

    const { runtime, sessions } = createTestCloneRuntime({
      mainDir,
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
      onSession: async (s, { resumeSessionId }) => {
        const snapBackend = currentBackend;
        openCalls.push({ backendId: snapBackend, resumeSessionId });
        if (openGate) {
          const gate = openGate;
          openGate = null;
          openEntered.release();
          await gate.promise;
        }
        s.backendId = snapBackend;
      },
    });

    // 1. Create clone on codex-cli, establish externalSessionId, then hibernate it
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Root #1" });
    const c1 = await runtime.createClone("bot-1", "In-flight cancel rewake test");
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} turn 1` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    finishTurn(sessions[0]!, "codex-sid-1");
    await runtime.hibernateAgentClones("bot-1");
    expect(sessions[0]!.closed).toBe(true);

    // 2. Wake c1 on codex-cli, pausing openSession on a gate
    const firstGate = createGate();
    openGate = firstGate;
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} msg before switch` });
    await openEntered.promise;

    // 3. model_switch flips backend -> claude and calls hibernateAgentClones while openSession is still suspended
    currentBackend = "claude";
    const hibPromise = runtime.hibernateAgentClones("bot-1");

    // 4. New message arrives BEFORE cancelled openSession winds down -> must queue rewakeAfterCancel, NOT drop!
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} msg during cancel` });

    // 5. Release cancelled openSession -> old session closes cleanly AND clone re-wakes on claude (fresh session) receiving BOTH messages!
    firstGate.release();
    await hibPromise;
    await vi.waitFor(() => expect(sessions).toHaveLength(3));
    expect(sessions[1]!.closed).toBe(true);
    expect(openCalls[1]).toEqual({ backendId: "codex-cli", resumeSessionId: "codex-sid-1" });
    expect(openCalls[2]).toEqual({ backendId: "claude", resumeSessionId: undefined });
    await vi.waitFor(() => expect(sessions[2]!.sent).toHaveLength(1));
    expect(sessions[2]!.sent[0]).toContain("msg before switch");
    expect(sessions[2]!.sent[0]).toContain("msg during cancel");
    finishTurn(sessions[2]!);

    // 6. Negative guard: if deleteClone runs while a cancelled in-flight start is winding down, it must NOT re-wake!
    await runtime.hibernateAgentClones("bot-1");
    openEntered = createGate();
    const secondGate = createGate();
    openGate = secondGate;
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${c1.handle} before delete` });
    await openEntered.promise;

    const hib2 = runtime.hibernateAgentClones("bot-1");
    runtime.wakeClone("bot-1", c1.handle);
    const delPromise = runtime.deleteClone("bot-1", c1.handle);
    secondGate.release();
    await Promise.all([hib2, delPromise]);
    await new Promise((r) => setTimeout(r, 25));

    // Only the cancelled openSession ran (openCalls length 4); zero post-delete re-wake!
    expect(openCalls).toHaveLength(4);
    expect(runtime.store.listClones("bot-1")).toEqual([]);
    await runtime.closeAll();
  });

  it("listCloneSnapshots tracks workingSince, sorts working clones before idle, and fires onClonesChanged on create/delete", async () => {
    const { runtime, sessions, changedAgents } = createTestCloneRuntime({
      mainAgent: { handle: "Evan#6524", name: "Evan", runnerKey: "rk-snap", backendId: "codex-cli" },
      backendId: "codex-cli",
      configuredModel: "gpt-5.4",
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
      backend: "codex-cli",
      model: "gpt-5.4",
    });
    expect(typeof snapshots[0]!.workingSince).toBe("string");
    expect(snapshots[1]).toMatchObject({
      handle: c1.handle,
      purpose: "Idle clone first",
      status: "idle",
      backend: "codex-cli",
      workingSince: null,
    });

    // Completing c2 clears workingSince
    finishTurn(sessions[1]!);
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

  it("listCloneSnapshots emits explicit backend override for both live and hibernated idle clones", async () => {
    const { runtime, sessions } = createTestCloneRuntime({
      mainAgent: { handle: "Parent#1001", name: "Parent", runnerKey: "rk-backend", backendId: "agy" },
      onSession: (session, input) => {
        session.backendId = (input.clone.override?.backendId ?? "agy") as "agy" | "claude";
        session.configuredModel = input.clone.override?.model ?? "Gemini Neon (High)";
      },
    });

    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Root #1" });
    const claudeClone = await runtime.createClone("bot-1", "Claude override clone", {
      backend: "claude",
      model: "claude-sonnet-4-5-20250929",
    });
    const agyClone = await runtime.createClone("bot-1", "Inherited agy clone");

    // Wake claude clone so it becomes live working while inherited clone stays live idle
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: 1, text: `@${claudeClone.handle} run task` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));

    const liveSnapshots = runtime.listCloneSnapshots("bot-1");
    expect(liveSnapshots).toEqual([
      expect.objectContaining({
        handle: claudeClone.handle,
        status: "working",
        backend: "claude",
        model: "claude-sonnet-4-5-20250929",
      }),
      expect.objectContaining({
        handle: agyClone.handle,
        status: "idle",
        backend: "agy",
        model: "Gemini Neon (High)",
      }),
    ]);

    // Finish turn with session_started so both clones transition to idle and persist backendId
    finishTurn(sessions[0]!, "sess_claude_1");
    sessions[1]!.emit({ type: "session_started", externalSessionId: "sess_agy_1" });
    await vi.waitFor(() => {
      const idleSnapshots = runtime.listCloneSnapshots("bot-1");
      expect(idleSnapshots.every((c) => c.status === "idle")).toBe(true);
    });
    expect(runtime.listCloneSnapshots("bot-1")).toEqual(expect.arrayContaining([
      expect.objectContaining({ handle: claudeClone.handle, status: "idle", backend: "claude" }),
      expect.objectContaining({ handle: agyClone.handle, status: "idle", backend: "agy" }),
    ]));

    // Hibernate all live entries -> persisted idle clones still emit accurate backend
    await runtime.hibernateAgentClones("bot-1");
    expect(runtime.listCloneSnapshots("bot-1")).toEqual(expect.arrayContaining([
      expect.objectContaining({
        handle: claudeClone.handle,
        status: "idle",
        backend: "claude",
        model: "claude-sonnet-4-5-20250929",
      }),
      expect.objectContaining({
        handle: agyClone.handle,
        status: "idle",
        backend: "agy",
        model: null,
      }),
    ]));

    await runtime.closeAll();
  });

  it.skipIf(process.platform === "win32")("brand-new clone backed by real LogicalAgentSession survives transient empty-catalog cold start without deleting the clone", async () => {
    const fakeBinDir = makeTmpDir("alook-clones-transient-start-bin-");
    const counterFile = path.join(fakeBinDir, "attempt-count");
    const fakeCursor = path.join(fakeBinDir, "cursor-agent");
    fs.writeFileSync(fakeCursor, `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const counterFile = ${JSON.stringify(counterFile)};
const send = (payload) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\\n");
const modelOption = { value: "gpt-5.6-sol", name: "GPT 5.6" };
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: "cursor_login" }] } });
  } else if (msg.method === "authenticate") {
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    const attempt = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8").trim() || "0") : 0;
    fs.writeFileSync(counterFile, String(attempt + 1));
    send({
      id: msg.id,
      result: {
        sessionId: "cursor-clone-sess-" + attempt,
        configOptions: [{
          id: "model",
          type: "select",
          currentValue: attempt === 0 ? "" : "gpt-5.6-sol",
          options: attempt === 0 ? [] : [modelOption],
        }],
      },
    });
  } else if (msg.method === "session/set_config_option") {
    send({ id: msg.id, result: { configOptions: [{ id: "model", type: "select", currentValue: String(msg.params?.value), options: [modelOption] }] } });
  } else if (msg.method === "session/prompt") {
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, { mode: 0o755 });

    const errors: unknown[] = [];
    const sdk = createAgentDriverSdk();
    const { runtime, mainWakes: mainDeliveries } = createTestCloneRuntime({
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      mainAgent: { handle: "Alli#6011", name: "Alli", runnerKey: "rk_alli", backendId: "cursor" },
      openSession: async ({ workingDirectory, standingPrompt, clone }) => {
        const opened = await sdk.open({
          backend: "cursor",
          config: { command: fakeCursor, model: { kind: "named", name: "gpt-5.6-sol" } },
          launch: {
            workingDirectory,
            instructions: { format: "markdown", content: standingPrompt },
            launchId: `clone-${clone.handle}`,
          },
        });
        if (!opened.ok) throw new Error(opened.error.message);
        return adaptDaemonSessionForClone(opened.session as unknown as DaemonAgentSession, {
          backendId: "cursor",
          configuredModel: "gpt-5.6-sol",
        });
      },
      onError: (_agentId, _handle, err) => errors.push(err),
    });

    try {
      runtime.sendMessage("bot-alli", { isMain: true }, { threadSeq: null, text: "Root task" });
      const created = await runtime.createClone("bot-alli", "Transient cold start survival");
      runtime.sendMessage("bot-alli", { isMain: true }, { threadSeq: 1, text: `@${created.handle} run task` });

      await vi.waitFor(() => {
        const snap = runtime.listCloneSnapshots("bot-alli");
        expect(snap).toHaveLength(1);
        expect(snap[0]!.status).toBe("idle");
        expect(runtime.store.getClone("bot-alli", created.handle)?.externalSessionId).toBe("cursor-clone-sess-1");
      }, { timeout: 5_000 });

      expect(Number(fs.readFileSync(counterFile, "utf8").trim())).toBe(2);
      expect(errors).toEqual([]);
      expect(mainDeliveries).toEqual([]);
    } finally {
      await runtime.closeAll();
    }
  });

  function createRuntimeFixture(opts: {
    prefix: string;
    runnerKey: string;
    mainIdle?: () => boolean;
    mainExists?: () => boolean;
    deliverToMain?: (agentId: string, msg: { text: string }) => boolean | Promise<boolean>;
  }) {
    const stateDir = makeTmpDir(`${opts.prefix}-state-`);
    const mainDir = makeTmpDir(`${opts.prefix}-main-`);
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const sessions: FakeCloneSession[] = [];
    const sessionsByHandle = new Map<string, FakeCloneSession[]>();
    const mainWakes: string[] = [];
    const runtime = new LocalCloneRuntime({
      stateDir, broker, idleTimeoutMs: 0, stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => (opts.mainExists && !opts.mainExists() ? null : {
        handle: "Elwira#8700", name: "Elwira", runnerKey: opts.runnerKey,
        online: true, idle: opts.mainIdle ? opts.mainIdle() : false, workingDirectory: mainDir,
      }),
      openSession: async ({ clone }) => {
        const s = new FakeCloneSession();
        (s as { midTurnDelivery?: "steer" }).midTurnDelivery = "steer";
        sessions.push(s);
        const list = sessionsByHandle.get(clone.handle) ?? [];
        list.push(s);
        sessionsByHandle.set(clone.handle, list);
        return s;
      },
      deliverToMain: (agentId, msg) => { mainWakes.push(msg.text); return opts.deliverToMain ? opts.deliverToMain(agentId, msg) : true; },
    });
    const sendMain = (agentId: string, text: string) => runtime.sendMessage(agentId, { isMain: true }, { threadSeq: null, text });
    const sendClone = (agentId: string, cloneHandle: string, text: string, ack?: string) =>
      runtime.sendMessage(agentId, { isMain: false, cloneHandle }, { threadSeq: null, text, ...(ack ? { ack } : {}) });
    return { runtime, sessions, sessionsByHandle, mainWakes, sendMain, sendClone };
  }

  it("#391: never wakes hibernated or active clones on unmentioned root messages, uses autoAck on idle wakes, and keeps [ack:lxxx] on mid-turn steers", async () => {
    let mainIdle = true;
    const { runtime, sessionsByHandle, mainWakes, sendMain, sendClone } = createRuntimeFixture({
      prefix: "alook-clones-391", runnerKey: "rk_391", mainIdle: () => mainIdle,
    });
    try {
      const cB = await runtime.createClone("bot-391", "Hibernated Worker B");
      await runtime.hibernateAgentClones("bot-391");
      expect(sessionsByHandle.get(cB.handle)?.[0]?.closed).toBe(true);
      const cA = await runtime.createClone("bot-391", "Active Worker A");
      expect(sessionsByHandle.get(cA.handle)?.[0]?.closed).toBe(false);

      sendMain("bot-391", "Unmentioned root note");
      sendMain("bot-391", "@Elwira#8700#9999 nonexistent");
      await new Promise((r) => setTimeout(r, 30));
      expect(sessionsByHandle.get(cA.handle)![0]!.sent).toHaveLength(0);
      expect(sessionsByHandle.get(cB.handle)).toHaveLength(1);
      expect(sessionsByHandle.get(cB.handle)![0]!.sent).toHaveLength(0);

      // Mention ONLY active Clone A on root -> idle autoAck (no [ack:lxxx]), never wakes hibernated Clone B
      sendMain("bot-391", `@${cA.handle} start A`);
      const sA = sessionsByHandle.get(cA.handle)![0]!;
      await vi.waitFor(() => expect(sA.sent).toHaveLength(1));
      expect(sA.sent[0]).toContain("start A");
      expect(/\[ack:(l[0-9a-f]{3})\]/.exec(sA.sent[0]!)).toBeNull();
      expect(sessionsByHandle.get(cB.handle)).toHaveLength(1);
      sA.emit({ type: "session_started", externalSessionId: "sA-1" });
      sA.emit({ type: "turn_started" });

      // Mid-turn steer while Clone A is busy keeps [ack:lxxx] beacon and enforces 409
      sendMain("bot-391", `@${cA.handle} mid-turn steer`);
      await vi.waitFor(() => expect(sA.sent).toHaveLength(2));
      expect(sA.sent[1]).toContain("mid-turn steer");
      const steerBeacon = /\[ack:(l[0-9a-f]{3})\]/.exec(sA.sent[1]!);
      expect(steerBeacon).not.toBeNull();
      expect(() => sendClone("bot-391", cA.handle, "@Elwira#8700 blind")).toThrow(/channel not aligned/);

      // Main idle -> autoAck (no beacon, cursor advanced); main busy -> keeps [ack:lxxx]
      mainIdle = true;
      sendClone("bot-391", cA.handle, "@Elwira#8700 idle report", steerBeacon![1]!);
      expect(mainWakes[0]).toContain("idle report");
      expect(/\[ack:(l[0-9a-f]{3})\]/.exec(mainWakes[0]!)).toBeNull();
      expect(runtime.store.checkAlignment("bot-391", "Elwira#8700", null, true).blocked).toBe(false);

      mainIdle = false;
      sendClone("bot-391", cA.handle, "@Elwira#8700 busy report");
      expect(mainWakes[1]).toContain("busy report");
      expect(/\[ack:(l[0-9a-f]{3})\]/.exec(mainWakes[1]!)).not.toBeNull();
      expect(runtime.store.checkAlignment("bot-391", "Elwira#8700", null, true).blocked).toBe(true);
    } finally {
      await runtime.closeAll();
    }
  });

  it("P0-2 & P1-2 regressions: serializes async main wakes without duplication and blocks pre-handshake clone steer until session_started", async () => {
    let releaseFirstDeliver!: () => void;
    let deliverCount = 0;
    const { runtime, sessions, mainWakes, sendMain, sendClone } = createRuntimeFixture({
      prefix: "alook-clones-p02-p12", runnerKey: "rk_reg",
      deliverToMain: async () => {
        if (++deliverCount === 1) await new Promise<void>((r) => { releaseFirstDeliver = r; });
        return true;
      },
    });
    try {
      const c1 = await runtime.createClone("bot-reg", "Resumed Worker");
      sendMain("bot-reg", `@${c1.handle} init`);
      await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
      sessions[0]!.emit({ type: "session_started", externalSessionId: "res-sid-1" });
      sessions[0]!.emit({ type: "turn_started" });
      sessions[0]!.emit({ type: "turn_completed" });
      await runtime.hibernateAgentClones("bot-reg");

      // Resumed session emits turn_started BEFORE session_started -> msg #2 must wait for session_started
      sendMain("bot-reg", `@${c1.handle} resumed-msg-1`);
      await vi.waitFor(() => expect(sessions[1]?.sent).toHaveLength(1));
      const resumed = sessions[1]!;
      resumed.emit({ type: "turn_started" });
      sendMain("bot-reg", `@${c1.handle} resumed-msg-2`);
      await new Promise((r) => setTimeout(r, 25));
      expect(resumed.sent).toHaveLength(1);

      resumed.emit({ type: "session_started", externalSessionId: "res-sid-1" });
      await vi.waitFor(() => expect(resumed.sent).toHaveLength(2));
      expect(resumed.sent[1]).toContain("resumed-msg-2");
      expect(resumed.sent[1]).not.toContain("resumed-msg-1");
      const steerBeacon = /\[ack:(l[0-9a-f]{3})\]/.exec(resumed.sent[1]!);
      expect(steerBeacon).not.toBeNull();

      // P0-2: rapid clone messages while async deliverToMain is in flight serialize without duplicating msg #1
      sendClone("bot-reg", c1.handle, "@Elwira#8700 async-1", steerBeacon![1]!);
      sendClone("bot-reg", c1.handle, "@Elwira#8700 async-2");
      await new Promise((r) => setTimeout(r, 20));
      expect(mainWakes).toHaveLength(1);
      expect(mainWakes[0]).toContain("async-1");
      expect(mainWakes[0]).not.toContain("async-2");

      releaseFirstDeliver();
      await vi.waitFor(() => expect(mainWakes).toHaveLength(2));
      expect(mainWakes[1]).toContain("async-2");
      expect(mainWakes[1]).not.toContain("async-1");
    } finally {
      await runtime.closeAll();
    }
  });

  it("Cecilia P2-1 regression: wipeAgent while async wakeMainBot is in-flight clears mainWakeDirty and never resurrects store state", async () => {
    let releaseDeliver!: () => void;
    let deliverCount = 0;
    let mainExists = true;
    const { runtime, sendClone } = createRuntimeFixture({
      prefix: "alook-clones-r2-wipe", runnerKey: "rk-wipe", mainExists: () => mainExists,
      deliverToMain: () => (++deliverCount === 1 ? new Promise<boolean>((r) => { releaseDeliver = () => r(true); }) : true),
    });
    try {
      const c1 = await runtime.createClone("bot-wipe", "Wipe target");
      sendClone("bot-wipe", c1.handle, "@Elwira#8700 m1");
      sendClone("bot-wipe", c1.handle, "@Elwira#8700 m2");
      expect(deliverCount).toBe(1);

      mainExists = false;
      await runtime.wipeAgent("bot-wipe");
      releaseDeliver();
      await new Promise((r) => setTimeout(r, 30));
      expect(deliverCount).toBe(1);
      expect((runtime.store as unknown as { agents: Map<string, unknown> }).agents.has("bot-wipe")).toBe(false);
    } finally {
      await runtime.closeAll();
    }
  });

  it("soft-delete -> recover resumes EXACT prior externalSessionId + .alook/ across restart, blocks wakes while deleted, and GC hard-deletes at >=72h via periodic timer and wipeAgent", async () => {
    const stateDir = makeTmpDir("alook-clones-soft-del-state-");
    const mainDir = makeTmpDir("alook-clones-soft-del-main-");
    const workspaceRoot = path.join(stateDir, "workspaces");
    const baseOpts = {
      stateDir, mainDir, idleTimeoutMs: 0, inactivityDeleteMs: 6 * 60 * 60_000,
      maxLifetimeMs: 72 * 60 * 60_000, stuckTurnTimeoutMs: 0, softDeleteTtlMs: 10_000,
      backendId: "claude" as const, storeOptions: { maxClonesPerAgent: 1 },
    };

    const r1 = createTestCloneRuntime(baseOpts);
    const c1 = await r1.runtime.createClone("bot-1", "Long analysis");
    const c1Dir = cloneWorkspaceDir(workspaceRoot, "bot-1", c1.handle);
    const sessionFile = path.join(c1Dir, ".alook", "session.json");
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(sessionFile, '{"turn":1}', "utf8");

    r1.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} turn 1` });
    await vi.waitFor(() => expect(r1.sessions[0]!.sent).toHaveLength(1));
    finishTurn(r1.sessions[0]!, "claude-ctx-999");

    expect(await r1.runtime.deleteClone("bot-1", c1.handle)).toMatchObject({ deleted: true, handle: c1.handle, softDeleted: true });
    expect(r1.sessions[0]!.closed).toBe(true);
    expect(r1.runtime.activeCloneCount()).toBe(0);
    expect(r1.runtime.listCloneSnapshots("bot-1")).toEqual([]);
    expect(r1.runtime.listMembers("bot-1").members.map((m) => m.handle)).toEqual(["Elwira#8700"]);
    expect(r1.runtime.listDeletedClones("bot-1").map((c) => c.handle)).toEqual([c1.handle]);

    r1.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} @everyone do not wake` });
    await new Promise((r) => setTimeout(r, 25));
    expect(r1.openedInputs).toHaveLength(1);
    await r1.runtime.closeAll();

    const r2 = createTestCloneRuntime(baseOpts);
    expect(r2.runtime.listCloneSnapshots("bot-1")).toEqual([]);
    expect(r2.runtime.listDeletedClones("bot-1").map((c) => c.handle)).toEqual([c1.handle]);
    expect(r2.runtime.recoverClone("bot-1", c1.handle)).toMatchObject({ recovered: c1.handle, purpose: "Long analysis", status: "idle" });
    expect(r2.runtime.listCloneSnapshots("bot-1").map((s) => s.handle)).toEqual([c1.handle]);

    r2.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} continue after recover` });
    await vi.waitFor(() => expect(r2.openedInputs).toHaveLength(1));
    expect(r2.openedInputs[0]!.resumeSessionId).toBe("claude-ctx-999");
    expect(r2.openedInputs[0]!.workingDirectory).toBe(c1Dir);
    expect(fs.readFileSync(sessionFile, "utf8")).toBe('{"turn":1}');
    await vi.waitFor(() => expect(r2.sessions[0]!.sent).toHaveLength(1));
    expect(r2.sessions[0]!.sent[0]).toContain("continue after recover");
    expect(r2.sessions[0]!.sent[0]).not.toContain("do not wake");
    finishTurn(r2.sessions[0]!, "claude-ctx-999");

    await r2.runtime.deleteClone("bot-1", c1.handle);
    const cActive = await r2.runtime.createClone("bot-1", "Active alongside soft-deleted");
    const cActiveDir = cloneWorkspaceDir(workspaceRoot, "bot-1", cActive.handle);
    await r2.runtime.wipeAgent("bot-1");
    expect(r2.runtime.store.listClones("bot-1")).toEqual([]);
    expect(r2.runtime.store.listDeletedClones("bot-1")).toEqual([]);
    expect(fs.existsSync(c1Dir)).toBe(false);
    expect(fs.existsSync(cActiveDir)).toBe(false);
    await r2.runtime.closeAll();

    vi.useFakeTimers();
    try {
      const r3 = createTestCloneRuntime({
        stateDir: makeTmpDir("alook-clones-gc-timer-"), mainDir, idleTimeoutMs: 0,
        inactivityDeleteMs: 0, maxLifetimeMs: 0, stuckTurnTimeoutMs: 0, softDeleteTtlMs: 500, softDeleteGcIntervalMs: 200,
      });
      const cExp = await r3.runtime.createClone("bot-1", "Will expire via timer");
      const cExpDir = cloneWorkspaceDir(path.join(r3.stateDir, "workspaces"), "bot-1", cExp.handle);
      await r3.runtime.deleteClone("bot-1", cExp.handle);
      await vi.advanceTimersByTimeAsync(400);
      expect(fs.existsSync(cExpDir)).toBe(true);
      await vi.advanceTimersByTimeAsync(200);
      expect(fs.existsSync(cExpDir)).toBe(false);
      expect(r3.runtime.listDeletedClones("bot-1")).toEqual([]);
      expect(() => r3.runtime.recoverClone("bot-1", cExp.handle)).toThrow(/not found or expired/);
      const internals = (r3.runtime.store as unknown as { agents: Map<string, { usedHandles: Set<string> }> }).agents.get("bot-1")!;
      expect(internals.usedHandles.has(cExp.handle.toLowerCase())).toBe(false);
      await r3.runtime.closeAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("R1 P1-1/P1-2/P1-3/P2-1 regressions: isolates GC errors per agent, caps deletedClones at 64 (evicting oldest + workspace), protects create-in-flight delete->recover race, and re-arms GC timer on concurrent recover", async () => {
    const mainDir = makeTmpDir("alook-clones-r1-main-");

    // 1. P1-1: One failing agent file never throws or blocks purging another agent's expired clone (including inside setInterval)
    const gcErrors: Array<{ agentId: string; handle: string }> = [];
    const r1 = createTestCloneRuntime({
      stateDir: makeTmpDir("alook-clones-r1-gc-"),
      mainDir,
      idleTimeoutMs: 0,
      inactivityDeleteMs: 0,
      maxLifetimeMs: 0,
      stuckTurnTimeoutMs: 0,
      softDeleteTtlMs: 1_000,
      onError: (agentId, handle) => gcErrors.push({ agentId, handle }),
    });
    const cFail = await r1.runtime.createClone("bot-fail", "Will fail persist");
    await r1.runtime.createClone("bot-fail", "Keep clones.json non-empty so renameSync hits EISDIR");
    const cOk = await r1.runtime.createClone("bot-ok", "Will purge cleanly");
    const cOkDir = cloneWorkspaceDir(path.join(r1.stateDir, "workspaces"), "bot-ok", cOk.handle);
    await r1.runtime.deleteClone("bot-fail", cFail.handle);
    await r1.runtime.deleteClone("bot-ok", cOk.handle);
    // Replace bot-fail.clones.json with a directory so real fs.renameSync throws EISDIR/EPERM on bot-fail only
    const failFile = path.join(r1.stateDir, "bot-fail.clones.json");
    fs.rmSync(failFile, { force: true });
    fs.mkdirSync(failFile, { recursive: true });
    const purged = r1.runtime.purgeExpiredDeletedClones(Date.now() + 5_000);
    expect(purged).toEqual([cOk.handle]);
    expect(fs.existsSync(cOkDir)).toBe(false);
    expect(gcErrors.some((e) => e.agentId === "bot-fail" && e.handle === "soft-delete-gc")).toBe(true);
    fs.rmSync(failFile, { recursive: true, force: true });
    await r1.runtime.closeAll();

    // 2. P1-2: Default cap is 64; exceeding cap evicts oldest deletedAt entry, frees handle, and removes its workspace
    expect(r1.runtime.store.maxDeletedClonesPerAgent).toBe(64);
    let fakeNow = Date.parse("2026-12-18T00:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const rCap = createTestCloneRuntime({
        stateDir: makeTmpDir("alook-clones-r1-cap-"),
        mainDir,
        idleTimeoutMs: 0,
        inactivityDeleteMs: 0,
        maxLifetimeMs: 0,
        stuckTurnTimeoutMs: 0,
        storeOptions: { maxDeletedClonesPerAgent: 2 },
      });
      const wsRoot = path.join(rCap.stateDir, "workspaces");
      const c1 = await rCap.runtime.createClone("bot-1", "First");
      const c2 = await rCap.runtime.createClone("bot-1", "Second");
      const c3 = await rCap.runtime.createClone("bot-1", "Third");
      const d1 = cloneWorkspaceDir(wsRoot, "bot-1", c1.handle);
      const d2 = cloneWorkspaceDir(wsRoot, "bot-1", c2.handle);
      const d3 = cloneWorkspaceDir(wsRoot, "bot-1", c3.handle);
      await rCap.runtime.deleteClone("bot-1", c1.handle);
      fakeNow += 100;
      await rCap.runtime.deleteClone("bot-1", c2.handle);
      fakeNow += 100;
      await rCap.runtime.deleteClone("bot-1", c3.handle);

      expect(rCap.runtime.listDeletedClones("bot-1").map((c) => c.handle)).toEqual([c3.handle, c2.handle]);
      expect(fs.existsSync(d1)).toBe(false);
      expect(fs.existsSync(d2)).toBe(true);
      expect(fs.existsSync(d3)).toBe(true);
      const capInternals = (rCap.runtime.store as unknown as { agents: Map<string, { usedHandles: Set<string> }> }).agents.get("bot-1")!;
      expect(capInternals.usedHandles.has(c1.handle.toLowerCase())).toBe(false);
      await rCap.runtime.closeAll();
    } finally {
      nowSpy.mockRestore();
    }

    // 3. P1-3: create-in-flight -> delete -> recover -> original openSession rejects MUST NOT delete recovered clone or workspace
    const openGate = createGate();
    let pendingHandle = "";
    let pendingDir = "";
    const rRace = createTestCloneRuntime({
      stateDir: makeTmpDir("alook-clones-r1-race-"),
      mainDir,
      idleTimeoutMs: 0,
      inactivityDeleteMs: 0,
      maxLifetimeMs: 0,
      stuckTurnTimeoutMs: 0,
      openSession: async ({ clone, workingDirectory }) => {
        pendingHandle = clone.handle;
        pendingDir = workingDirectory;
        await openGate.promise;
        throw new Error("open_failed_after_recover");
      },
    });
    const createP = rRace.runtime.createClone("bot-1", "Race create");
    await vi.waitFor(() => expect(pendingHandle).not.toBe(""));
    const marker = path.join(pendingDir, ".alook", "kept.txt");
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, "survive", "utf8");
    const delP = rRace.runtime.deleteClone("bot-1", pendingHandle);
    expect(rRace.runtime.recoverClone("bot-1", pendingHandle)).toMatchObject({ recovered: pendingHandle, status: "idle" });
    openGate.release();
    await expect(createP).rejects.toThrow("open_failed_after_recover");
    await expect(delP).resolves.toMatchObject({ deleted: true, handle: pendingHandle, softDeleted: true });
    expect(rRace.runtime.store.getClone("bot-1", pendingHandle)?.handle).toBe(pendingHandle);
    expect(fs.readFileSync(marker, "utf8")).toBe("survive");
    await rRace.runtime.closeAll();

    // 4. P2-1: concurrent recover during slow soft-delete session.close() re-arms active GC timer once close finishes
    vi.useFakeTimers();
    try {
      const closeGate = createGate();
      let closeStarted = false;
      const rTimer = createTestCloneRuntime({
        stateDir: makeTmpDir("alook-clones-r1-timer-"),
        mainDir,
        idleTimeoutMs: 0,
        inactivityDeleteMs: 120,
        maxLifetimeMs: 0,
        stuckTurnTimeoutMs: 0,
        onSession: (s) => {
          s.closeImpl = async () => { closeStarted = true; await closeGate.promise; };
        },
      });
      const cT = await rTimer.runtime.createClone("bot-1", "Slow soft-delete close");
      const delTimerP = rTimer.runtime.deleteClone("bot-1", cT.handle);
      await vi.waitFor(() => expect(closeStarted).toBe(true));
      // Recover while session.close() is still in inFlightHibernations
      expect(rTimer.runtime.recoverClone("bot-1", cT.handle)).toMatchObject({ recovered: cT.handle, status: "idle" });
      closeGate.release();
      await delTimerP;
      expect(rTimer.runtime.store.getClone("bot-1", cT.handle)?.handle).toBe(cT.handle);
      // Active inactivityDeleteMs GC timer must now be armed and expire the recovered clone after 120ms
      await vi.advanceTimersByTimeAsync(150);
      expect(rTimer.runtime.store.getClone("bot-1", cT.handle)).toBeNull();
      // P1-1: setInterval GC callback isolates unexpected throws via onError instead of crashing
      const timerErrors: unknown[] = [];
      const rInterval = createTestCloneRuntime({
        stateDir: makeTmpDir("alook-clones-r1-int-"), mainDir, idleTimeoutMs: 0, inactivityDeleteMs: 0,
        maxLifetimeMs: 0, stuckTurnTimeoutMs: 0, softDeleteGcIntervalMs: 50,
        onError: (_a, _h, err) => timerErrors.push(err),
      });
      const spy = vi.spyOn(rInterval.runtime, "purgeExpiredDeletedClones").mockImplementationOnce(() => { throw new Error("boom_gc"); });
      await vi.advanceTimersByTimeAsync(60);
      expect(timerErrors.some((e) => e instanceof Error && e.message === "boom_gc")).toBe(true);
      spy.mockRestore();
      await rInterval.runtime.closeAll();
      await rTimer.runtime.closeAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates cross-agent create/recover overrides, preserves override across stale resume & cross-backend hibernation, and skips pinned in-flight clones on selective model_switch (P0-2/P1-2/P1-3)", async () => {
    const mainDir = makeTmpDir("alook-clones-xagent-main-");
    const runtimes = new Map<string, { id: string; status: "healthy" | "unhealthy"; lastError?: string }>([
      ["claude", { id: "claude", status: "healthy" }],
      ["codex-cli", { id: "codex-cli", status: "healthy" }],
      ["codex", { id: "codex", status: "healthy" }],
      ["antigravity", { id: "antigravity", status: "healthy" }],
      ["opencode", { id: "opencode", status: "healthy" }],
      ["agy", { id: "agy", status: "unhealthy", lastError: "ENOENT" }],
    ]);
    const machineService: CloneMachineRuntimeReader = {
      getRuntime: (id) => runtimes.get(id),
      listRuntimes: () => [...runtimes.values()],
    };
    const spawnFailures: Array<[string, string]> = [];
    const established: string[] = [];
    const pinOpenGate = createGate();
    let blockPinnedOpen = false;
    let parentBackendId = "claude";

    const r = createTestCloneRuntime({
      mainDir,
      machineService,
      idleTimeoutMs: 0,
      inactivityDeleteMs: 0,
      maxLifetimeMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        backendId: parentBackendId,
        model: "claude-opus-4-6",
        workingDirectory: mainDir,
      }),
      onSession: async (session, input) => {
        const effBackend = (input.clone.override?.backendId ?? parentBackendId) as CloneManagedSession["backendId"];
        session.backendId = effBackend;
        session.configuredModel = input.clone.override ? (input.clone.override.model ?? null) : "claude-opus-4-6";
        if (blockPinnedOpen && input.clone.override?.backendId === "codex-cli") {
          await pinOpenGate.promise;
        }
      },
      onRuntimeSpawnFailed: (id, reason) => { spawnFailures.push([id, reason]); },
      onRuntimeSessionEstablished: (id) => { established.push(id); },
    });

    // Validation failures allocate 0 handles
    await expect(r.runtime.createClone("bot-1", "x", { backend: "" })).rejects.toMatchObject({ status: 400, code: "invalid_backend" });
    await expect(r.runtime.createClone("bot-1", "x", { model: "  " })).rejects.toMatchObject({ status: 400, code: "invalid_model" });
    await expect(r.runtime.createClone("bot-1", "x", { backend: "codex" })).rejects.toMatchObject({
      status: 400, code: "backend_not_available", details: { availableBackends: ["claude", "codex-cli", "opencode"] },
    });
    await expect(r.runtime.createClone("bot-1", "x", { backend: "antigravity" })).rejects.toMatchObject({ status: 400, code: "backend_not_available" });
    await expect(r.runtime.createClone("bot-1", "x", { backend: "unknown-x" })).rejects.toMatchObject({ status: 400, code: "backend_not_available" });
    await expect(r.runtime.createClone("bot-1", "x", { backend: "agy" })).rejects.toMatchObject({
      status: 409, code: "backend_unhealthy", details: { lastError: "ENOENT", availableBackends: ["claude", "codex-cli", "opencode"] },
    });
    await expect(r.runtime.createClone("bot-1", "x", { backend: "opencode" })).rejects.toMatchObject({ status: 400, code: "model_required" });
    for (const badModel of ["--danger", "opus&calc.exe", "%COMSPEC%", "has space", "a".repeat(101)]) {
      await expect(r.runtime.createClone("bot-1", "x", { model: badModel }), badModel).rejects.toMatchObject({ status: 400, code: "invalid_model" });
    }
    expect(r.runtime.store.listClones("bot-1")).toEqual([]);

    // P1-2: --model only pins parentBackendId; --backend opencode with parentBackendId==="opencode" still requires --model
    const modelOnly = await r.runtime.createClone("bot-1", "Model pinned", { model: "claude-sonnet-4-6" });
    expect(modelOnly).toMatchObject({ backend: "claude", model: "claude-sonnet-4-6" });
    expect(r.runtime.store.getClone("bot-1", modelOnly.handle)?.override).toEqual({ backendId: "claude", model: "claude-sonnet-4-6" });

    parentBackendId = "opencode";
    await expect(r.runtime.createClone("bot-1", "Same backend missing model", { backend: "opencode" })).rejects.toMatchObject({ status: 400, code: "model_required" });
    parentBackendId = "claude";

    // P1-2 Problem B: same-backend default-model override (--backend claude without --model)
    // emits explicit model: null when token_usage omits model so recordTokenUsage never substitutes parent's named model!
    const sameDefault = await r.runtime.createClone("bot-1", "Same backend default", { backend: "claude" });
    const sameDefaultSess = r.sessions.at(-1)!;
    sameDefaultSess.emit({ type: "token_usage", usage: { input: 111, output: 22, cache: 0 } });
    expect(r.usageEvents.at(-1)).toMatchObject({
      cloneHandle: sameDefault.handle,
      backendId: "claude",
      model: null,
    });

    // Cross-backend clone establishes session -> onRuntimeSessionEstablished fires & externalSessionId is preserved across hibernate/wake
    const cross = await r.runtime.createClone("bot-1", "Codex audit", { backend: "codex-cli", model: "gpt-5.4" });
    expect(cross).toMatchObject({ backend: "codex-cli", model: "gpt-5.4" });
    const crossSess1 = r.sessions.at(-1)!;
    crossSess1.emit({ type: "session_started", externalSessionId: "sess_codex_keep" });
    expect(established).toContain("codex-cli");

    // Full hibernate -> hibernated snapshot preserves override.model while inheriting clone reports null;
    // P1-3: hibernated inheriting clone follows updated main.backendId instead of stale record.backendId!
    const inherit = await r.runtime.createClone("bot-1", "Inheriting helper");
    r.sessions.at(-1)!.emit({ type: "session_started", externalSessionId: "sess_inherit_claude" });
    await r.runtime.hibernateAgentClones("bot-1");
    expect(r.runtime.listCloneSnapshots("bot-1")).toEqual(expect.arrayContaining([
      expect.objectContaining({ handle: cross.handle, model: "gpt-5.4" }),
      expect.objectContaining({ handle: inherit.handle, model: null }),
    ]));
    expect(r.runtime.listActiveClones("bot-1")).toEqual(expect.arrayContaining([
      expect.objectContaining({ handle: cross.handle, backend: "codex-cli", model: "gpt-5.4" }),
      expect.objectContaining({ handle: inherit.handle, backend: "claude", model: "claude-opus-4-6" }),
    ]));
    parentBackendId = "codex-cli";
    expect(r.runtime.listActiveClones("bot-1")).toEqual(expect.arrayContaining([
      expect.objectContaining({ handle: cross.handle, backend: "codex-cli", model: "gpt-5.4" }),
      expect.objectContaining({ handle: inherit.handle, backend: "codex-cli", model: "claude-opus-4-6" }),
    ]));
    parentBackendId = "claude";

    // Lazy wake on cross-backend clone MUST pass resumeSessionId ("sess_codex_keep") even though main.backendId is "claude" (runtime-lifecycle.ts:113 fix!)
    const opensBeforeWake = r.openedInputs.length;
    r.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cross.handle} resume please` });
    await vi.waitFor(() => expect(r.openedInputs.length).toBe(opensBeforeWake + 1));
    const crossSess2 = r.sessions.at(-1)!;
    await vi.waitFor(() => expect(crossSess2.sent.length).toBe(1));
    expect(r.openedInputs.at(-1)?.resumeSessionId).toBe("sess_codex_keep");

    // Stale-resume failure emits onRuntimeSpawnFailed when coded, clears externalSessionId, and preserves override on retry!
    crossSess2.emit({ type: "session_closed", reason: "stale", code: "reset_required" });
    await vi.waitFor(() => expect(r.openedInputs.length).toBe(opensBeforeWake + 2));
    const crossSess3 = r.sessions.at(-1)!;
    await vi.waitFor(() => expect(crossSess3.sent.length).toBe(1));
    expect(r.openedInputs.at(-1)?.resumeSessionId).toBeUndefined();
    expect(r.openedInputs.at(-1)?.clone.override).toEqual({ backendId: "codex-cli", model: "gpt-5.4" });
    expect(spawnFailures).toContainEqual(["codex-cli", "reset_required"]);
    crossSess3.emit({ type: "session_started", externalSessionId: "sess_codex_fresh" });
    crossSess3.emit({ type: "turn_started" });
    crossSess3.emit({ type: "turn_completed" });

    // P0-2 regression: selective model_switch hibernation MUST NOT cancel an in-flight launching pinned clone
    // while hibernating inheriting clones!
    await r.runtime.hibernateAgentClones("bot-1");
    // Wake inheriting clone so it's live
    r.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${inherit.handle} start inherit` });
    await vi.waitFor(() => expect(r.sessions.at(-1)?.backendId).toBe("claude"));
    const inheritLiveSess = r.sessions.at(-1)!;
    inheritLiveSess.emit({ type: "turn_started" });
    inheritLiveSess.emit({ type: "turn_completed" });

    // Start waking pinned cross-backend clone and block it mid-open
    blockPinnedOpen = true;
    r.runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: `@${cross.handle} work during parent model switch` });
    await vi.waitFor(() => expect(r.openedInputs.at(-1)?.clone.handle).toBe(cross.handle));
    const sessionsBeforeSwitch = r.sessions.length;

    // Trigger selective model_switch hibernation while pinned clone is inFlight!
    await r.runtime.hibernateAgentClones("bot-1", { skipPinned: true });
    expect(inheritLiveSess.closed).toBe(true);

    // Release pinned open gate -> pinned clone MUST complete launch and NOT be cancelled!
    blockPinnedOpen = false;
    pinOpenGate.release();
    await vi.waitFor(() => expect(r.sessions.length).toBe(sessionsBeforeSwitch + 1));
    const pinnedLiveSess = r.sessions.at(-1)!;
    expect(pinnedLiveSess.closed).toBe(false);
    expect(pinnedLiveSess.backendId).toBe("codex-cli");
    pinnedLiveSess.emit({ type: "turn_started" });
    pinnedLiveSess.emit({ type: "turn_completed" });

    // Soft-delete cross-backend clone, mark codex-cli unhealthy -> recoverClone fails closed BEFORE mutating store
    await r.runtime.deleteClone("bot-1", cross.handle);
    runtimes.set("codex-cli", { id: "codex-cli", status: "unhealthy", lastError: "EACCES" });
    expect(() => r.runtime.recoverClone("bot-1", cross.handle)).toThrow(/unhealthy/);
    // Store was NOT mutated: clone remains in deletedClones
    expect(r.runtime.store.getClone("bot-1", cross.handle)).toBeNull();
    expect(r.runtime.listDeletedClones("bot-1").map((c) => c.handle)).toEqual([cross.handle]);

    // Mark codex-cli healthy again -> recoverClone succeeds with preserved backend & model
    runtimes.set("codex-cli", { id: "codex-cli", status: "healthy" });
    expect(r.runtime.recoverClone("bot-1", cross.handle)).toMatchObject({
      recovered: cross.handle, backend: "codex-cli", model: "gpt-5.4",
    });

    // Fallback validation when machineService is omitted and when host backendId is absent on --model only
    const rNoMachine = createTestCloneRuntime({
      mainDir,
      idleTimeoutMs: 0,
      inactivityDeleteMs: 0,
      maxLifetimeMs: 0,
      stuckTurnTimeoutMs: 0,
      resolveMainAgent: () => ({
        handle: "Elwira#8700",
        name: "Elwira",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
    });
    await expect(rNoMachine.runtime.createClone("bot-1", "x", { backend: "codex" })).rejects.toMatchObject({ status: 400, code: "backend_not_available" });
    await expect(rNoMachine.runtime.createClone("bot-1", "x", { backend: "not-a-backend" })).rejects.toMatchObject({ status: 400, code: "backend_not_available" });
    await expect(rNoMachine.runtime.createClone("bot-1", "x", { model: "gpt-5.4" })).rejects.toMatchObject({ status: 503, code: "agent_unavailable" });
    await rNoMachine.runtime.closeAll();

    await r.runtime.closeAll();
  });

  it("rejects dot-segment traversal and empty segments in clone workspace paths", () => {
    const wsRoot = makeTmpDir("alook-clones-seg-");
    for (const bad of ["", ".", "..", "..."]) {
      expect(() => cloneAgentWorkspaceDir(wsRoot, bad), `agentId=${bad}`).toThrow(/invalid clone workspace path segment/i);
      expect(() => cloneWorkspaceDir(wsRoot, "bot-1", bad), `cloneHandle=${bad}`).toThrow(/invalid clone workspace path segment/i);
    }
  });
});
