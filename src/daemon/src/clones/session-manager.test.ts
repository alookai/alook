import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker } from "../credentials/credential-broker.js";
import type { DaemonAgentSession } from "../manager/index.js";
import { buildCloneSystemPrompt } from "./prompt.js";
import {
  LocalCloneRuntime,
  adaptDaemonSessionForClone,
  type CloneActivityChangeEvent,
  type CloneManagedSession,
  type CloneSessionEvent,
  type CloneTokenUsageEvent,
} from "./runtime.js";
import { cleanupCloneWorkspace, prepareCloneWorkspace } from "./workspace.js";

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

  it("enforces idle timeout and stuck-turn watchdog and notifies main bot (P1-9)", async () => {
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

    // 1. Idle timeout
    await runtime.createClone("bot-1", "Idle clone");
    await vi.waitFor(() => {
      expect(sessions[0]!.closed).toBe(true);
      expect(mainWakes.some((w) => w.includes("idle timeout"))).toBe(true);
    });

    // 2. Stuck-turn watchdog (first ack the idle-timeout @system notice)
    runtime.pullInbox("bot-1", { isMain: true });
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
    expect(prompt).toContain("no body-size cap");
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
    expect(prompt).not.toContain("setting profile");
    expect(prompt).not.toContain("alook-doc.md");
    expect(prompt).not.toContain("alook-rich-format.md");
    expect(prompt).not.toContain("alook-local-clones.md");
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

  it("P0-1: deleteAllClones never kills or revokes a newly created post-reset clone during slow stop", async () => {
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

    await runtime.createClone("bot-1", "Pre-reset clone");
    const deleteAllPromise = runtime.deleteAllClones("bot-1");
    // While pre-reset clone's close() is suspended, post-reset session creates a fresh clone
    const postReset = await runtime.createClone("bot-1", "Post-reset clone");
    releaseSlowClose();
    await deleteAllPromise;

    // Post-reset clone and its voucher MUST still be live!
    expect(closeCalls).toBe(1);
    expect(runtime.store.getClone("bot-1", postReset.handle)).not.toBeNull();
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

    const c1 = await runtime.createClone("bot-1", "Task 1");
    const c2 = await runtime.createClone("bot-1", "Task 2");
    expect(runtime.hasWorkingClones("bot-1")).toBe(false);
    expect(runtime.workingCloneAgentIds()).toEqual([]);

    const root = runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: null, text: "Thread" });
    const rootSeq = Number(root.state === "sent" ? root.message.seq.slice(1) : 1);

    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: rootSeq, text: `@${c1.handle} step 1` });
    await vi.waitFor(() => expect(sessions[0]!.sent).toHaveLength(1));
    expect(runtime.hasWorkingClones("bot-1")).toBe(true);
    expect(runtime.workingCloneAgentIds()).toEqual(["bot-1"]);

    // Queue a second message for c1 while it is busy; completing turn 1 must roll straight into turn 2 without an idle flicker.
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: rootSeq, text: `@${c1.handle} step 2` });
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
        },
        working: true,
      },
    ]);

    // Start c2 while c1 is working, then finish c1 -> bot-1 still has working clones until c2 stops.
    runtime.sendMessage("bot-1", { isMain: true }, { threadSeq: rootSeq, text: `@${c2.handle} parallel` });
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
});
