import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  DeliveryReceipt,
  InterruptResult,
  OpenSessionInput,
} from "@alook/agent-driver";
import { WorkUplinkFrameSchema, type WorkUplinkFrame } from "@alook/shared/community-cli-contract";
import { createDaemon } from "../daemon/create-daemon.js";
import { checkWorkCwd } from "./cwd-check.js";
import { WorkThreadManager, type WorkSession } from "./manager.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeSession {
  readonly startedMessages: Array<{ id: string; text: string }> = [];
  readonly sentMessages: Array<{ id: string; text: string }> = [];
  readonly settingsUpdates: Array<{ reasoningEffort?: string | null }> = [];
  readonly stops: string[] = [];
  interruptResult: InterruptResult = { status: "accepted", requestId: "r", turnId: "t" };
  private readonly queue: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  emit(event: Record<string, unknown>): void {
    this.queue.push(event as unknown as AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>);
    this.waiter?.();
    this.waiter = null;
  }

  closeStream(): void {
    this.closed = true;
    this.waiter?.();
    this.waiter = null;
  }

  asWorkSession(backend: BuiltinBackendId): WorkSession {
    return {
      backend,
      events: {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            while (this.queue.length === 0 && !this.closed) {
              await new Promise<void>((r) => { this.waiter = r; });
            }
            if (this.queue.length > 0) return { value: this.queue.shift()!, done: false };
            return { value: undefined as never, done: true };
          },
        }),
      },
      start: async (msg): Promise<DeliveryReceipt> => {
        this.startedMessages.push({ id: msg.id, text: msg.text });
        return { status: "accepted", delivery: "prompt", commandId: msg.id, turnId: msg.id };
      },
      send: async (msg): Promise<DeliveryReceipt> => {
        this.sentMessages.push({ id: msg.id, text: msg.text });
        return { status: "accepted", delivery: "prompt", commandId: msg.id, turnId: msg.id };
      },
      interrupt: async () => this.interruptResult,
      stop: async (input) => {
        this.stops.push(input.reason);
        this.closeStream();
        return { outcome: "stopped", requested: true, cleanup: { ok: true } };
      },
      updateSettings: async (input) => {
        this.settingsUpdates.push(input);
        return { status: "applied" };
      },
      snapshot: () => ({ state: "working" } as never),
    } as unknown as WorkSession;
  }
}

class MockSocket extends EventEmitter {
  readonly sent: Array<Record<string, unknown>> = [];
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(): void { this.emit("close"); }
  emitOpen(): void { this.emit("open"); }
  emitServerMessage(frame: Record<string, unknown>): void { this.emit("message", JSON.stringify(frame)); }
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("WorkThreadManager & cwd-check & createDaemon integration", () => {
  it("validates cwd + git worktree HEAD without creating directories, streams turns with attachments, and handles stop escalation", async () => {
    const repo = makeTempDir("alook-wt-repo-");
    fs.mkdirSync(path.join(repo, ".git"));
    fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feat/clean\n");
    const missing = path.join(repo, "nope");

    expect(checkWorkCwd(repo)).toMatchObject({ ok: true, exists: true, isGitRepo: true, gitBranch: "feat/clean" });
    expect(checkWorkCwd(missing)).toMatchObject({ ok: false, exists: false, isGitRepo: false });
    expect(fs.existsSync(missing)).toBe(false);

    const frames: WorkUplinkFrame[] = [];
    const openedInputs: Array<OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const fakes: FakeSession[] = [];
    const manager = new WorkThreadManager({
      scratchRootDir: makeTempDir("alook-wt-scratch-"),
      streamFlushMs: 0,
      stopGraceMs: 40,
      sendFrame: (f) => {
        expect(WorkUplinkFrameSchema.safeParse(f).success).toBe(true);
        frames.push(f);
      },
      openSession: async (input) => {
        openedInputs.push(input);
        const f = new FakeSession();
        fakes.push(f);
        return { ok: true, session: f.asWorkSession(input.backend), capabilities: {} as never };
      },
    });

    await manager.handleCommand({
      type: "work:send",
      channelId: "ch_1",
      turnId: "t_1",
      cwd: repo,
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: null,
      prompt: "Inspect screenshot",
      attachments: [{ id: "att_1", filename: "ui.png", contentType: "image/png", size: 512 }],
    });

    expect(openedInputs[0]?.launch.instructions.delivery).toBe("append_only");
    expect(openedInputs[0]?.launch.streamDeltas).toBe(true);
    expect(fakes[0]!.startedMessages[0]?.text).toContain("$ALOOK_CLI message attachment download --id att_1 --out <path>");

    // Early model_observed + session_started updates work:session with real model & gitBranch.
    fakes[0]!.emit({ type: "model_observed", observation: { model: "claude-sonnet-4-6", source: "response" }, attribution: { scope: "root" } });
    fakes[0]!.emit({ type: "session_started", backendSessionId: "cs_1" });
    fakes[0]!.emit({ type: "assistant_message_delta", turnId: "d1", text: "Looks good." });
    fakes[0]!.emit({ type: "turn_completed", turnId: "d1", commandIds: ["t_1"], result: { outcome: "success", backendSessionId: "cs_1" } });

    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_1")).toBe(true));
    expect(frames.find((f) => f.type === "work:turn_done" && f.turnId === "t_1")).toMatchObject({
      status: "completed",
      finalText: "Looks good.",
      resolvedModel: "claude-sonnet-4-6",
      gitBranch: "feat/clean",
      externalSessionId: "cs_1",
    });

    // Stop escalation force-stops an unresponsive backend after stopGraceMs.
    await manager.handleCommand({
      type: "work:send",
      channelId: "ch_1",
      turnId: "t_2",
      cwd: repo,
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: "cs_1",
      prompt: "Hang",
    });
    await manager.handleCommand({ type: "work:stop", channelId: "ch_1", turnId: "t_2" });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_2" && f.status === "interrupted")).toBe(true));
    expect(fakes[0]!.stops).toContain("owner_request");

    await manager.closeAll();
  });

  it("routes work:* over createDaemon WSControlChannel and buffers offline work:turn_done until reconnect", async () => {
    const httpServer = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url?.includes("/bots") ? { bots: [] } : {}));
    });
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const port = (httpServer.address() as { port: number }).port;

    const sockets: MockSocket[] = [];
    const fake = new FakeSession();
    const daemon = await createDaemon({
      machineId: "m_1",
      machineKey: "cmk_test",
      serverUrl: `http://127.0.0.1:${port}`,
      serverWsUrl: "ws://127.0.0.1:1/ws",
      webSocketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        queueMicrotask(() => s.emitOpen());
        return s;
      },
      runtimeReport: [{ id: "claude", status: "healthy" }],
      driverFor: () => { throw new Error("unused"); },
      capabilities: ["read", "send"],
      workingDirectoryBase: makeTempDir("alook-wt-daemon-"),
      workThreadOpenSession: async () => ({ ok: true, session: fake.asWorkSession("claude"), capabilities: {} as never }),
    });

    try {
      await vi.waitFor(() => expect(sockets[0]?.sent.some((f) => f.type === "ready")).toBe(true));
      const repo = makeTempDir("alook-wt-wsrepo-");
      sockets[0]!.emitServerMessage({ type: "work:check_cwd", requestId: "req_1", cwd: repo });
      await vi.waitFor(() => expect(sockets[0]!.sent.some((f) => f.type === "work:check_cwd_result" && f.requestId === "req_1")).toBe(true));

      sockets[0]!.emitServerMessage({
        type: "work:send",
        channelId: "ch_ws",
        turnId: "t_ws",
        cwd: repo,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "hi",
      });
      await vi.waitFor(() => expect(fake.startedMessages).toHaveLength(1));

      // Drop socket mid-turn, complete turn offline, reconnect -> work:turn_done replays!
      sockets[0]!.close();
      fake.emit({ type: "assistant_message_delta", turnId: "d", text: "Offline reply" });
      fake.emit({ type: "turn_completed", turnId: "d", commandIds: ["t_ws"], result: { outcome: "success", backendSessionId: "s_ws" } });

      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
      await vi.waitFor(() => expect(sockets[1]!.sent.some((f) => f.type === "work:turn_done" && f.turnId === "t_ws")).toBe(true));
    } finally {
      await daemon.stop();
      await new Promise<void>((r) => httpServer.close(() => r()));
    }
  });

  it("retries fresh on reset_required, honors stopGraceMs during admitting, preserves queued stops, and settles admitting turns on beginShutdown", async () => {
    const repo = makeTempDir("alook-wt-r1-");
    const frames: WorkUplinkFrame[] = [];
    const openedInputs: Array<string | undefined> = [];
    let attempt = 0;

    const mgr = new WorkThreadManager({
      sendFrame: (f) => frames.push(f),
      stopGraceMs: 25,
      streamFlushMs: 0,
      openSession: async (input) => {
        openedInputs.push(input.launch.resumeSessionId);
        attempt += 1;
        const fake = new FakeSession();
        if (attempt === 1) {
          // Simulate stale rollout -> reset_required rejection.
          const session = fake.asWorkSession("codex-app");
          session.start = async () => ({
            status: "rejected",
            reason: "runtime_unavailable",
            error: { category: "runtime_unavailable", code: "reset_required", message: "rollout missing", retryable: false },
          });
          return { ok: true, session, capabilities: {} as never };
        }
        if (attempt === 2) {
          setTimeout(() => {
            fake.emit({ type: "session_started", backendSessionId: "fresh_sid" });
            fake.emit({ type: "assistant_message_delta", turnId: "d", text: "Recovered!" });
            fake.emit({ type: "turn_completed", turnId: "d", commandIds: ["t_reset"], result: { outcome: "success", backendSessionId: "fresh_sid" } });
          }, 5);
          return { ok: true, session: fake.asWorkSession("codex-app"), capabilities: {} as never };
        }
        // Hanging admission for stop-during-admitting & beginShutdown checks.
        const session = fake.asWorkSession("claude");
        session.start = () => new Promise(() => {});
        return { ok: true, session, capabilities: {} as never };
      },
    });

    // 1. reset_required retries once without resumeSessionId.
    await mgr.handleCommand({
      type: "work:send", channelId: "ch_reset", turnId: "t_reset", cwd: repo,
      runtime: "codex-app", model: null, effort: null, externalSessionId: "stale_sid", prompt: "hello",
    });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_reset")).toBe(true));
    expect(openedInputs).toEqual(["stale_sid", undefined]);
    expect(frames.find((f) => f.type === "work:turn_done" && f.turnId === "t_reset")).toMatchObject({ status: "completed", finalText: "Recovered!", externalSessionId: "fresh_sid" });

    // 2. work:stop during hanging admitting escalates via stopGraceMs and emits interrupted.
    const hangSend = mgr.handleCommand({
      type: "work:send", channelId: "ch_hang", turnId: "t_hang", cwd: repo,
      runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "hang",
    });
    await vi.waitFor(() => expect(attempt).toBe(3));
    await mgr.handleCommand({ type: "work:stop", channelId: "ch_hang", turnId: "t_hang" });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_hang")).toBe(true));
    expect(frames.find((f) => f.type === "work:turn_done" && f.turnId === "t_hang")).toMatchObject({ status: "interrupted" });
    void hangSend;

    // 3. beginShutdown settles admitting turns immediately.
    const shutSend = mgr.handleCommand({
      type: "work:send", channelId: "ch_shut", turnId: "t_shut", cwd: repo,
      runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "shut",
    });
    await vi.waitFor(() => expect(attempt).toBe(4));
    mgr.beginShutdown();
    expect(frames.find((f) => f.type === "work:turn_done" && f.turnId === "t_shut")).toMatchObject({ status: "interrupted" });
    await mgr.closeAll();
    void shutSend;

    // 4. closeAll awaits stop/revoke of a session whose openSession resolves after beginShutdown.
    let resolveLateOpen!: () => void;
    let lateStopped = false;
    const mgr2 = new WorkThreadManager({
      sendFrame: () => {},
      openSession: async () => {
        await new Promise<void>((r) => { resolveLateOpen = r; });
        const fake = new FakeSession();
        const session = fake.asWorkSession("claude");
        session.stop = async () => {
          await new Promise((r) => setTimeout(r, 15));
          lateStopped = true;
          return { outcome: "stopped" as const, requested: true };
        };
        return { ok: true, session, capabilities: {} as never };
      },
    });
    const lateSend = mgr2.handleCommand({
      type: "work:send", channelId: "ch_late", turnId: "t_late", cwd: repo,
      runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "late",
    });
    await vi.waitFor(() => expect(resolveLateOpen).toBeDefined());
    const closingAll = mgr2.closeAll();
    resolveLateOpen();
    await closingAll;
    expect(lateStopped).toBe(true);
    await lateSend;

    // 5. Idle timeout firing during updateSettings does NOT kill the newly started turn.
    const idleFrames: WorkUplinkFrame[] = [];
    const idleFake = new FakeSession();
    const idleSession = idleFake.asWorkSession("claude");
    let updateCalls = 0;
    idleSession.updateSettings = async () => {
      updateCalls += 1;
      await new Promise((r) => setTimeout(r, 90));
      return { status: "applied" as const };
    };
    const mgr3 = new WorkThreadManager({
      sendFrame: (f) => idleFrames.push(f),
      idleTimeoutMs: 60,
      streamFlushMs: 0,
      openSession: async () => ({ ok: true, session: idleSession, capabilities: {} as never }),
    });
    await mgr3.handleCommand({
      type: "work:send", channelId: "ch_idle", turnId: "t_idle_1", cwd: repo,
      runtime: "claude", model: null, effort: "low", externalSessionId: null, prompt: "first",
    });
    idleFake.emit({ type: "turn_completed", turnId: "d", commandIds: ["t_idle_1"], result: { outcome: "success" } });
    await vi.waitFor(() => expect(idleFrames.some((f) => f.type === "work:turn_done" && f.turnId === "t_idle_1")).toBe(true), { interval: 5 });

    await mgr3.handleCommand({
      type: "work:send", channelId: "ch_idle", turnId: "t_idle_2", cwd: repo,
      runtime: "claude", model: null, effort: "high", externalSessionId: null, prompt: "second",
    });
    expect(updateCalls).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    expect(idleFrames.some((f) => f.type === "work:turn_done" && f.turnId === "t_idle_2")).toBe(false);
    idleFake.emit({ type: "turn_completed", turnId: "d", commandIds: ["t_idle_2"], result: { outcome: "success" } });
    await vi.waitFor(() => expect(idleFrames.some((f) => f.type === "work:turn_done" && f.turnId === "t_idle_2" && f.status === "completed")).toBe(true), { interval: 5 });
    await mgr3.closeAll();

    // 6. Default-model Turn 1 observing resolvedModel does NOT kill/reopen warm session when Turn 2 sends that observed model.
    const warmFrames: WorkUplinkFrame[] = [];
    const warmSessions: FakeSession[] = [];
    const mgr4 = new WorkThreadManager({
      sendFrame: (f) => warmFrames.push(f),
      streamFlushMs: 0,
      openSession: async () => {
        const s = new FakeSession();
        warmSessions.push(s);
        return { ok: true, session: s.asWorkSession("agy"), capabilities: {} as never };
      },
    });
    await mgr4.handleCommand({
      type: "work:send", channelId: "ch_warm", turnId: "t_w1", cwd: repo,
      runtime: "agy", model: null, effort: null, externalSessionId: null, prompt: "turn 1",
    });
    warmSessions[0]!.emit({ type: "session_started", backendSessionId: "agy_s1" });
    warmSessions[0]!.emit({ type: "model_observed", observation: { model: "gemini-4-neon", source: "session" }, attribution: { scope: "root" } });
    warmSessions[0]!.emit({ type: "turn_completed", turnId: "d", commandIds: ["t_w1"], result: { outcome: "success", backendSessionId: "agy_s1" } });
    await vi.waitFor(() => expect(warmFrames.some((f) => f.type === "work:turn_done" && f.turnId === "t_w1")).toBe(true));

    await mgr4.handleCommand({
      type: "work:send", channelId: "ch_warm", turnId: "t_w2", cwd: repo,
      runtime: "agy", model: "gemini-4-neon", effort: null, externalSessionId: "agy_s1", prompt: "turn 2",
    });
    expect(warmSessions).toHaveLength(1);
    expect(warmSessions[0]!.sentMessages).toEqual([{ id: "t_w2", text: "turn 2" }]);
    warmSessions[0]!.emit({ type: "turn_completed", turnId: "d", commandIds: ["t_w2"], result: { outcome: "success", backendSessionId: "agy_s1" } });
    await vi.waitFor(() => expect(warmFrames.some((f) => f.type === "work:turn_done" && f.turnId === "t_w2")).toBe(true));

    // Switching to a genuinely different model still resets & resumes.
    await mgr4.handleCommand({
      type: "work:send", channelId: "ch_warm", turnId: "t_w3", cwd: repo,
      runtime: "agy", model: "gemini-3-flash", effort: null, externalSessionId: "agy_s1", prompt: "turn 3",
    });
    expect(warmSessions).toHaveLength(2);
    await mgr4.closeAll();
  });
});
