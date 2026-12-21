import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  AgentInteractiveInputResponse,
  AgentInteractiveInputResponseResult,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  DeliveryReceipt,
  InterruptResult,
  OpenSessionInput,
} from "@alook/agent-driver";
import {
  buildWorkThreadSystemPromptAppend,
  WORK_THREAD_CLI_GUIDE_CONTENT,
  WORK_THREAD_MAX_SUBAGENTS,
  WorkUplinkFrameSchema,
  type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import { CredentialBroker } from "../credentials/index.js";
import { createDaemon } from "../daemon/create-daemon.js";
import {
  ALOOK_INLINE_HTML_GUIDE_CONTENT,
  ALOOK_INLINE_HTML_GUIDE_FILENAME,
  ALOOK_WORK_THREAD_GUIDE_FILENAME,
} from "../drivers/workspace-guides.js";
import { checkWorkCwd, resolveScratchDir } from "./cwd-check.js";
import { WorkThreadManager, type WorkSession } from "./manager.js";
import { formatWorkPrompt } from "./session-helpers.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeSession {
  readonly startedMessages: Array<{ id: string; text: string }> = [];
  readonly sentMessages: Array<{ id: string; text: string; delivery?: string }> = [];
  readonly inputResponses: AgentInteractiveInputResponse[] = [];
  readonly settingsUpdates: Array<{ reasoningEffort?: string | null }> = [];
  readonly stops: string[] = [];
  interruptResult: InterruptResult = { status: "accepted", requestId: "r", turnId: "t" };
  sendImpl?: (msg: { id: string; text: string; delivery?: string }) => Promise<DeliveryReceipt>;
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
        this.sentMessages.push({ id: msg.id, text: msg.text, ...(msg.delivery ? { delivery: msg.delivery } : {}) });
        if (this.sendImpl) return this.sendImpl(msg);
        return {
          status: "accepted",
          delivery: msg.delivery === "auto" || msg.delivery === "steer_only" ? "steer" : "prompt",
          commandId: msg.id,
          turnId: msg.id,
        };
      },
      interrupt: async () => this.interruptResult,
      respondToInput: async (input: AgentInteractiveInputResponse): Promise<AgentInteractiveInputResponseResult> => {
        this.inputResponses.push(input);
        return { status: "accepted" };
      },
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

    expect(await checkWorkCwd(repo)).toMatchObject({ ok: true, exists: true, isGitRepo: true, gitBranch: "feat/clean" });
    expect(await checkWorkCwd(missing)).toMatchObject({ ok: false, exists: false, isGitRepo: false });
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

  it("flushes offline work:turn_done BEFORE work:reconcile on reconnect, reports active/warm turns, and consumes work:steer/work:respond", async () => {
    const httpServer = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url?.includes("/bots") ? { bots: [] } : {}));
    });
    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    const port = (httpServer.address() as { port: number }).port;

    const sockets: MockSocket[] = [];
    const fakesByChannel = new Map<string, FakeSession>();
    const daemon = await createDaemon({
      machineId: "m_rec",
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
      workingDirectoryBase: makeTempDir("alook-wt-rec-daemon-"),
      workThreadOpenSession: async (input) => {
        const ch = input.launch.launchId.replace(/^work_/, "").replace(/_[^_]+$/, "");
        const f = new FakeSession();
        fakesByChannel.set(ch, f);
        return { ok: true, session: f.asWorkSession("claude"), capabilities: {} as never };
      },
    });

    try {
      await vi.waitFor(() => expect(sockets[0]?.sent.some((f) => f.type === "ready")).toBe(true));
      const repo = makeTempDir("alook-wt-rec-repo-");

      // Channel C: complete one turn so it stays warm & idle.
      sockets[0]!.emitServerMessage({
        type: "work:send", channelId: "ch_warm_idle", turnId: "t_c1", cwd: repo,
        runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "warm",
      });
      await vi.waitFor(() => expect(fakesByChannel.get("ch_warm_idle")?.startedMessages).toHaveLength(1));
      fakesByChannel.get("ch_warm_idle")!.emit({ type: "turn_completed", turnId: "d", commandIds: ["t_c1"], result: { outcome: "success", backendSessionId: "s_c" } });
      await vi.waitFor(() => expect(sockets[0]!.sent.some((f) => f.type === "work:turn_done" && f.turnId === "t_c1")).toBe(true));

      // Channel A (will finish offline) and Channel B (stays active with pendingInput, usage, subagent).
      sockets[0]!.emitServerMessage({
        type: "work:send", channelId: "ch_offline_done", turnId: "t_a1", cwd: repo,
        runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "finish offline",
      });
      sockets[0]!.emitServerMessage({
        type: "work:send", channelId: "ch_still_live", turnId: "t_b1", cwd: repo,
        runtime: "claude", model: "claude-sonnet-4-6", effort: "high", externalSessionId: null, prompt: "stay live",
      });
      await vi.waitFor(() => expect(fakesByChannel.get("ch_offline_done")?.startedMessages).toHaveLength(1));
      await vi.waitFor(() => expect(fakesByChannel.get("ch_still_live")?.startedMessages).toHaveLength(1));

      const fakeB = fakesByChannel.get("ch_still_live")!;
      fakeB.emit({ type: "assistant_message_delta", turnId: "d", text: "Working..." });
      fakeB.emit({ type: "token_usage", source: "claude", usage: { input: 600, output: 150, cache: 200, cacheRead: 200, cacheWrite: 0 } });
      fakeB.emit({ type: "activity", attribution: { scope: "child", parentCallId: "sub_1" }, kind: "tool_call", name: "Grep", input: { pattern: "auth" } });
      fakeB.emit({
        type: "input_requested",
        request: {
          requestId: "acp:7",
          kind: "question",
          title: "Choose option",
          toolName: "AskUserQuestion",
          target: "pnpm test",
          options: [{ id: "allow", label: "Proceed", kind: "option" }],
        },
      });
      await vi.waitFor(() => expect(sockets[0]!.sent.some((f) => f.type === "work:waiting_input" && f.channelId === "ch_still_live")).toBe(true));

      // Drop socket -> finish Channel A offline -> reconnect.
      sockets[0]!.close();
      fakesByChannel.get("ch_offline_done")!.emit({ type: "assistant_message_delta", turnId: "d", text: "Done offline" });
      fakesByChannel.get("ch_offline_done")!.emit({ type: "turn_completed", turnId: "d", commandIds: ["t_a1"], result: { outcome: "success", backendSessionId: "s_a" } });

      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
      await vi.waitFor(() => expect(sockets[1]!.sent.some((f) => f.type === "work:reconcile")).toBe(true));

      const doneIdx = sockets[1]!.sent.findIndex((f) => f.type === "work:turn_done" && f.turnId === "t_a1");
      const reconcileIdx = sockets[1]!.sent.findIndex((f) => f.type === "work:reconcile");
      expect(doneIdx).toBeGreaterThan(-1);
      expect(reconcileIdx).toBeGreaterThan(doneIdx);

      const reconcile = sockets[1]!.sent[reconcileIdx] as Extract<WorkUplinkFrame, { type: "work:reconcile" }>;
      expect(WorkUplinkFrameSchema.safeParse(reconcile).success).toBe(true);
      expect(reconcile.activeTurns).toHaveLength(1);
      expect(reconcile.activeTurns[0]).toMatchObject({
        channelId: "ch_still_live",
        turnId: "t_b1",
        sessionPhase: "waiting_input",
        blocks: [{ kind: "text", text: "Working..." }],
        pendingInput: expect.objectContaining({ requestId: "acp:7", kind: "question" }),
        usage: expect.objectContaining({ inputTokens: 600, outputTokens: 150, cacheReadTokens: 200 }),
        subagents: [expect.objectContaining({ id: "sub_1", status: "running", detail: "Grep" })],
      });
      expect(reconcile.warmChannelIds).toContain("ch_warm_idle");

      // Inbound work:respond and work:steer are consumed by workThreads and never reach AgentRouter.
      sockets[1]!.emitServerMessage({
        type: "work:respond", channelId: "ch_still_live", turnId: "t_b1", requestId: "acp:7", optionId: "allow",
      });
      await vi.waitFor(() => expect(fakeB.inputResponses).toEqual([{ requestId: "acp:7", optionId: "allow" }]));

      sockets[1]!.emitServerMessage({
        type: "work:steer", channelId: "ch_still_live", turnId: "t_b1", steerId: "st_1", prompt: "Focus on auth.ts",
      });
      await vi.waitFor(() => expect(fakeB.sentMessages).toEqual([{ id: "st_1", text: "Focus on auth.ts", delivery: "steer_only" }]));
    } finally {
      await daemon.stop();
      await new Promise<void>((r) => httpServer.close(() => r()));
    }
  });

  it("handles waiting_input (driver + AskUserQuestion/ExitPlanMode + stop cleanup), mid-turn steer races, and sessionPhase/usage/subagents", async () => {
    const repo = makeTempDir("alook-wt-feat-");
    const frames: WorkUplinkFrame[] = [];
    const openedInputs: Array<OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    let releaseStart!: () => void;
    let fake!: FakeSession;

    const mgr = new WorkThreadManager({
      streamFlushMs: 0,
      stopGraceMs: 40,
      sendFrame: (f) => {
        expect(WorkUplinkFrameSchema.safeParse(f).success).toBe(true);
        frames.push(f);
      },
      openSession: async (input) => {
        openedInputs.push(input);
        fake = new FakeSession();
        const session = fake.asWorkSession(input.backend);
        const origStart = session.start.bind(session);
        session.start = async (msg) => {
          await new Promise<void>((r) => { releaseStart = r; });
          return origStart(msg);
        };
        return { ok: true, session, capabilities: {} as never };
      },
    });

    // 1. Cold start emits sessionPhase:"starting", buffers steers during admitting in FIFO order, and transitions to "running".
    const sendPromise = mgr.handleCommand({
      type: "work:send", channelId: "ch_f", turnId: "t_f1", cwd: repo,
      runtime: "claude", model: "claude-sonnet-4-6", effort: "medium", externalSessionId: null, prompt: "Start",
    });
    await vi.waitFor(() => expect(releaseStart).toBeDefined());
    expect(openedInputs[0]?.launch.interactivePermissions).toBeUndefined();
    expect((openedInputs[0]?.config as { disallowedTools?: string }).disallowedTools).toBe("ScheduleWakeup,CronCreate,CronList,CronDelete");
    expect(frames.some((f) => f.type === "work:session" && f.sessionPhase === "starting")).toBe(true);
    // Reconcile during admitting reports starting turn cleanly.
    expect(mgr.buildReconcileFrame().activeTurns).toEqual([
      expect.objectContaining({ channelId: "ch_f", turnId: "t_f1", sessionPhase: "starting", streamSeq: -1 }),
    ]);

    // Queue two steers while admitting (plus duplicate steerId ignored).
    await mgr.handleCommand({ type: "work:steer", channelId: "ch_f", turnId: "t_f1", steerId: "s_1", prompt: "First steer" });
    await mgr.handleCommand({ type: "work:steer", channelId: "ch_f", turnId: "t_f1", steerId: "s_1", prompt: "Duplicate ignored" });
    await mgr.handleCommand({
      type: "work:steer", channelId: "ch_f", turnId: "t_f1", steerId: "s_2", prompt: "Second steer",
      attachments: [{ id: "att_2", filename: "spec.md", contentType: "text/markdown", size: 120 }],
    });
    expect(fake.sentMessages).toHaveLength(0);

    releaseStart();
    await sendPromise;
    await vi.waitFor(() => expect(fake.sentMessages).toHaveLength(2));
    expect(fake.sentMessages[0]).toEqual({ id: "s_1", text: "First steer", delivery: "steer_only" });
    expect(fake.sentMessages[1]?.id).toBe("s_2");
    expect(fake.sentMessages[1]?.delivery).toBe("steer_only");
    expect(fake.sentMessages[1]?.text).toContain("Second steer");
    expect(fake.sentMessages[1]?.text).toContain("--id att_2");
    expect(frames.some((f) => f.type === "work:session" && f.sessionPhase === "running")).toBe(true);

    // Rejected steer logs cleanly and does NOT abort the active turn.
    fake.sendImpl = async () => ({ status: "rejected", reason: "not_running" });
    await mgr.handleCommand({ type: "work:steer", channelId: "ch_f", turnId: "t_f1", steerId: "s_rej", prompt: "Try steer" });
    fake.sendImpl = undefined;
    expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_f1")).toBe(false);

    // 2. Compaction transitions sessionPhase: running -> compacting -> running.
    fake.emit({ type: "compaction_started", turnId: "d1" });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:session" && f.sessionPhase === "compacting")).toBe(true));
    fake.emit({ type: "compaction_finished", turnId: "d1" });
    await vi.waitFor(() => expect(frames.filter((f) => f.type === "work:session" && f.sessionPhase === "running").length).toBeGreaterThanOrEqual(2));

    // 3. AskUserQuestion tool triggers waiting_input, work:respond steers formatted answer via steer_only & clears waiting_input.
    fake.emit({
      type: "tool_started",
      turnId: "d1",
      callId: "q_call_1",
      name: "AskUserQuestion",
      input: {
        questions: [{
          question: "Which auth mode?",
          options: [{ label: "JWT", description: "Stateless" }, { label: "Session", description: "Cookie" }],
        }],
      },
    });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:waiting_input" && f.pendingInput?.kind === "question")).toBe(true));
    const qFrame = frames.find((f) => f.type === "work:waiting_input" && f.pendingInput?.kind === "question");
    const qReqId = qFrame?.type === "work:waiting_input" ? qFrame.pendingInput!.requestId : "";
    await mgr.handleCommand({ type: "work:respond", channelId: "ch_f", turnId: "t_f1", requestId: qReqId, optionId: "JWT", text: "with refresh" });
    expect(fake.sentMessages.at(-1)).toEqual({ id: `respond_${qReqId}`, text: "JWT\n\nwith refresh", delivery: "steer_only" });
    expect(frames.at(-1)).toMatchObject({ type: "work:waiting_input", pendingInput: null });

    // Stale duplicate respond is a no-op.
    const sentCountBefore = fake.sentMessages.length;
    await mgr.handleCommand({ type: "work:respond", channelId: "ch_f", turnId: "t_f1", requestId: qReqId, optionId: "JWT" });
    expect(fake.sentMessages).toHaveLength(sentCountBefore);

    // 4. ExitPlanMode emits plan waiting_input and auto-clears if tool_finished completes it.
    fake.emit({ type: "tool_started", turnId: "d1", callId: "plan_1", name: "ExitPlanMode", input: { plan: "1. Refactor\n2. Test" } });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:waiting_input" && f.pendingInput?.kind === "plan")).toBe(true));
    fake.emit({ type: "tool_finished", turnId: "d1", callId: "plan_1", name: "ExitPlanMode", outcome: "success", output: "ok" });
    await vi.waitFor(() => expect(frames.filter((f) => f.type === "work:waiting_input" && f.pendingInput === null).length).toBeGreaterThanOrEqual(2));

    // 5. Token usage accumulates across events, ignores negative/null noise, and only sets contextTokens/contextPercent on single-call sources.
    fake.emit({ type: "token_usage", source: "claude_result_model_usage", usage: { input: -5, output: null, cache: null } });
    fake.emit({ type: "token_usage", source: "claude_result_model_usage", usage: { input: 500, output: 100, cache: 1000, cacheRead: 800, cacheWrite: 200 } });
    fake.emit({ type: "token_usage", source: "claude_result_model_usage", usage: { input: 300, output: 200, cache: 1500, cacheRead: 1500, cacheWrite: 0 } });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:session" && f.usage?.inputTokens === 800)).toBe(true));
    const latestUsage = frames.filter((f) => f.type === "work:session" && f.usage).at(-1);
    expect(latestUsage?.type === "work:session" ? latestUsage.usage : null).toEqual({
      inputTokens: 800,
      outputTokens: 300,
      cacheReadTokens: 2300,
      cacheWriteTokens: 200,
    });

    // 6. Subagent tracking correlates root Agent labels, marks completion, and bounds list <= WORK_THREAD_MAX_SUBAGENTS.
    fake.emit({ type: "tool_started", turnId: "d1", callId: "root_agent_0", name: "Agent", input: { description: "Audit DB" } });
    fake.emit({ type: "activity", attribution: { scope: "child", parentCallId: "root_agent_0" }, kind: "tool_call", name: "read_file", input: { file_path: `${repo}/db.ts` } });
    fake.emit({ type: "tool_finished", turnId: "d1", callId: "root_agent_0", name: "Agent", outcome: "success" });
    for (let i = 1; i <= 10; i += 1) {
      fake.emit({ type: "activity", attribution: { scope: "child", agentId: `worker_${i}` }, kind: "tool_call", name: "Grep", input: { pattern: `p${i}` } });
    }
    await vi.waitFor(() => {
      const subFrame = frames.filter((f) => f.type === "work:session" && f.subagents?.length).at(-1);
      expect(subFrame?.type === "work:session" ? subFrame.subagents?.length : 0).toBe(WORK_THREAD_MAX_SUBAGENTS);
    });
    const completedRoot = frames.find((f) => f.type === "work:session" && f.subagents?.some((s) => s.id === "root_agent_0" && s.label === "Audit DB" && s.status === "completed"));
    expect(completedRoot).toBeDefined();

    // Complete turn -> usage lands on work:turn_done, and post-settlement steer is ignored.
    fake.emit({ type: "turn_completed", turnId: "d1", commandIds: ["t_f1"], result: { outcome: "success", backendSessionId: "cs_f1" } });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_f1")).toBe(true));
    const doneFrame = frames.find((f) => f.type === "work:turn_done" && f.turnId === "t_f1");
    expect(doneFrame?.type === "work:turn_done" ? doneFrame.usage?.inputTokens : 0).toBe(800);

    const beforeSettledSteer = fake.sentMessages.length;
    await mgr.handleCommand({ type: "work:steer", channelId: "ch_f", turnId: "t_f1", steerId: "s_late", prompt: "Too late" });
    expect(fake.sentMessages).toHaveLength(beforeSettledSteer);

    // 7. Stopping while driver interactive question is pending cancels driver input, clears pendingInput, and drops subsequent steers.
    await mgr.handleCommand({
      type: "work:send", channelId: "ch_f", turnId: "t_f2", cwd: repo,
      runtime: "claude", model: "claude-sonnet-4-6", effort: "medium", externalSessionId: "cs_f1", prompt: "Warm turn 2",
    });
    fake.emit({
      type: "input_requested",
      request: { requestId: "acp:stop_test", kind: "question", title: "Pick target", options: [{ id: "opt_a", label: "A", kind: "option" }] },
    });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:waiting_input" && f.pendingInput?.requestId === "acp:stop_test")).toBe(true));
    await mgr.handleCommand({ type: "work:stop", channelId: "ch_f", turnId: "t_f2" });
    expect(fake.inputResponses).toContainEqual({ requestId: "acp:stop_test" });
    expect(frames.some((f) => f.type === "work:waiting_input" && f.turnId === "t_f2" && f.pendingInput === null)).toBe(true);

    const beforeStoppedSteer = fake.sentMessages.length;
    await mgr.handleCommand({ type: "work:steer", channelId: "ch_f", turnId: "t_f2", steerId: "s_after_stop", prompt: "Ignore after stop" });
    expect(fake.sentMessages).toHaveLength(beforeStoppedSteer);

    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_f2" && f.status === "interrupted")).toBe(true));
    await mgr.closeAll();
  });

  it("handles concurrent pendingInputs FIFO, pre-open reconcile during reset, reset_required steer preservation, serialized steers, anonymous tool finish matching, and 512KiB reconcile cap", async () => {
    const repo = makeTempDir("alook-wt-p1p2-");
    const frames: WorkUplinkFrame[] = [];
    const fakes: FakeSession[] = [];
    let releaseResetStop!: () => void;
    let holdFirstStop = false;

    const mgr = new WorkThreadManager({
      streamFlushMs: 0,
      stopGraceMs: 40,
      sendFrame: (f) => {
        expect(WorkUplinkFrameSchema.safeParse(f).success).toBe(true);
        frames.push(f);
      },
      openSession: async (input) => {
        const f = new FakeSession();
        fakes.push(f);
        const session = f.asWorkSession(input.backend);
        const origStop = session.stop.bind(session);
        session.stop = async (stopInput) => {
          if (holdFirstStop && stopInput.reason === "reset") {
            holdFirstStop = false;
            await new Promise<void>((r) => { releaseResetStop = r; });
          }
          return origStop(stopInput);
        };
        return { ok: true, session, capabilities: {} as never };
      },
    });

    // 1. P1-1: Concurrent input_requested (question/plan) queues FIFO; responding to first immediately promotes second; stop cancels all remaining.
    await mgr.handleCommand({
      type: "work:send", channelId: "ch_q", turnId: "t_q1", cwd: repo,
      runtime: "agy", model: null, effort: null, externalSessionId: null, prompt: "concurrent questions",
    });
    const fake1 = fakes[0]!;
    fake1.emit({ type: "input_requested", request: { requestId: "acp:1", kind: "question", title: "Question 1", options: [{ id: "allow", label: "Option 1", kind: "option" }] } });
    fake1.emit({ type: "input_requested", request: { requestId: "acp:2", kind: "question", title: "Question 2", options: [{ id: "allow", label: "Option 2", kind: "option" }] } });
    await vi.waitFor(() => expect(frames.filter((f) => f.type === "work:waiting_input")).toHaveLength(1));
    expect(frames.find((f) => f.type === "work:waiting_input")).toMatchObject({ pendingInput: { requestId: "acp:1" } });

    // Respond to first -> immediately promotes acp:2 without dropping to null.
    await mgr.handleCommand({ type: "work:respond", channelId: "ch_q", turnId: "t_q1", requestId: "acp:1", optionId: "allow" });
    expect(fake1.inputResponses).toEqual([{ requestId: "acp:1", optionId: "allow" }]);
    expect(frames.filter((f) => f.type === "work:waiting_input").at(-1)).toMatchObject({ pendingInput: { requestId: "acp:2" } });
    expect(mgr.buildReconcileFrame().activeTurns[0]).toMatchObject({ sessionPhase: "waiting_input", pendingInput: { requestId: "acp:2" } });

    // Respond to second -> clears to null and returns to running.
    await mgr.handleCommand({ type: "work:respond", channelId: "ch_q", turnId: "t_q1", requestId: "acp:2", optionId: "allow" });
    expect(frames.filter((f) => f.type === "work:waiting_input").at(-1)).toMatchObject({ pendingInput: null });
    expect(mgr.buildReconcileFrame().activeTurns[0]).toMatchObject({ sessionPhase: "running", pendingInput: null });

    // P2-7: Anonymous tool-source pendingInput is NOT cleared by an unrelated tool_finished, only by matching tool name.
    fake1.emit({ type: "tool_started", turnId: "d1", name: "AskUserQuestion", input: { question: "Pick one" } });
    await vi.waitFor(() => expect(frames.filter((f) => f.type === "work:waiting_input").at(-1)).toMatchObject({ pendingInput: { kind: "question" } }));
    fake1.emit({ type: "tool_finished", turnId: "d1", name: "Bash", outcome: "success", output: "ok" });
    await new Promise((r) => setTimeout(r, 15));
    expect(mgr.buildReconcileFrame().activeTurns[0]?.pendingInput?.kind).toBe("question");
    fake1.emit({ type: "tool_finished", turnId: "d1", name: "AskUserQuestion", outcome: "success", output: "done" });
    await vi.waitFor(() => expect(mgr.buildReconcileFrame().activeTurns[0]?.pendingInput).toBeNull());

    // P2-5: Back-to-back mid-turn steers serialize strictly FIFO even when first send resolves asynchronously.
    const steerOrder: string[] = [];
    let releaseFirstSteer!: () => void;
    fake1.sendImpl = async (msg) => {
      steerOrder.push(`start:${msg.id}`);
      if (msg.id === "fifo_1") await new Promise<void>((r) => { releaseFirstSteer = r; });
      steerOrder.push(`end:${msg.id}`);
      return { status: "accepted", delivery: "steer", commandId: msg.id, turnId: "d1" };
    };
    const pSteer1 = mgr.handleCommand({ type: "work:steer", channelId: "ch_q", turnId: "t_q1", steerId: "fifo_1", prompt: "one" });
    await vi.waitFor(() => expect(releaseFirstSteer).toBeDefined());
    const pSteer2 = mgr.handleCommand({ type: "work:steer", channelId: "ch_q", turnId: "t_q1", steerId: "fifo_2", prompt: "two" });
    expect(steerOrder).toEqual(["start:fifo_1"]);
    releaseFirstSteer();
    await Promise.all([pSteer1, pSteer2]);
    await vi.waitFor(() => expect(steerOrder).toEqual(["start:fifo_1", "end:fifo_1", "start:fifo_2", "end:fifo_2"]));
    fake1.sendImpl = undefined;

    fake1.emit({ type: "turn_completed", turnId: "d1", commandIds: ["t_q1"], result: { outcome: "success", backendSessionId: "s_q1" } });
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_q1")).toBe(true));

    // 2. P1-2: Pre-open reconcile while handleSend is awaiting closeSession("reset") BEFORE openSession runs!
    holdFirstStop = true;
    const resetSend = mgr.handleCommand({
      type: "work:send", channelId: "ch_q", turnId: "t_q2", cwd: repo,
      runtime: "claude", model: "claude-sonnet-4-6", effort: null, externalSessionId: null, prompt: "switch runtime",
    });
    await vi.waitFor(() => expect(releaseResetStop).toBeDefined());
    expect(mgr.buildReconcileFrame().activeTurns).toContainEqual(expect.objectContaining({
      channelId: "ch_q",
      turnId: "t_q2",
      runtime: "claude",
      streamSeq: -1,
      sessionPhase: "starting",
    }));
    releaseResetStop();
    await resetSend;

    // Concurrent driver inputs cancelled cleanly on work:stop (both acp:stop1 & acp:stop2).
    const fake2 = fakes[1]!;
    fake2.emit({ type: "input_requested", request: { requestId: "acp:stop1", kind: "question", title: "S1", options: [{ id: "allow", label: "Option 1", kind: "option" }] } });
    fake2.emit({ type: "input_requested", request: { requestId: "acp:stop2", kind: "question", title: "S2", options: [{ id: "allow", label: "Option 2", kind: "option" }] } });
    await vi.waitFor(() => expect(mgr.buildReconcileFrame().activeTurns.some((t) => t.pendingInput?.requestId === "acp:stop1")).toBe(true));
    await mgr.handleCommand({ type: "work:stop", channelId: "ch_q", turnId: "t_q2" });
    expect(fake2.inputResponses).toEqual([
      { requestId: "acp:stop1" },
      { requestId: "acp:stop2" },
    ]);
    await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_q2")).toBe(true));

    // 3. P2-4: Buffered steer survives reset_required retry (attempt 0 -> attempt 1).
    let retryAttempt = 0;
    let releaseAttempt0!: () => void;
    let retryFake1!: FakeSession;
    const mgrRetry = new WorkThreadManager({
      streamFlushMs: 0,
      sendFrame: (f) => { expect(WorkUplinkFrameSchema.safeParse(f).success).toBe(true); },
      openSession: async (input) => {
        retryAttempt += 1;
        const f = new FakeSession();
        const session = f.asWorkSession(input.backend);
        if (retryAttempt === 1) {
          session.start = async () => {
            await new Promise<void>((r) => { releaseAttempt0 = r; });
            return {
              status: "rejected",
              reason: "runtime_unavailable",
              error: { category: "runtime_unavailable", code: "reset_required", message: "missing", retryable: false },
            };
          };
        } else {
          retryFake1 = f;
        }
        return { ok: true, session, capabilities: {} as never };
      },
    });
    const retrySend = mgrRetry.handleCommand({
      type: "work:send", channelId: "ch_r", turnId: "t_r1", cwd: repo,
      runtime: "codex-app", model: null, effort: null, externalSessionId: "stale", prompt: "hello",
    });
    await vi.waitFor(() => expect(releaseAttempt0).toBeDefined());
    await mgrRetry.handleCommand({ type: "work:steer", channelId: "ch_r", turnId: "t_r1", steerId: "st_survive", prompt: "survive retry" });
    releaseAttempt0();
    await retrySend;
    await vi.waitFor(() => expect(retryFake1.sentMessages).toEqual([{ id: "st_survive", text: "survive retry", delivery: "steer_only" }]));
    await mgrRetry.closeAll();

    // 4. P1-2 & P2-2: 32 active turns each with 200 tool_call blocks keep total work:reconcile frame <= 512 KiB UTF-8.
    const bigFakes: FakeSession[] = [];
    const mgrBig = new WorkThreadManager({
      maxSessions: 40,
      streamFlushMs: 0,
      sendFrame: () => {},
      openSession: async (input) => {
        const f = new FakeSession();
        bigFakes.push(f);
        return { ok: true, session: f.asWorkSession(input.backend), capabilities: {} as never };
      },
    });
    for (let i = 0; i < 32; i += 1) {
      await mgrBig.handleCommand({
        type: "work:send", channelId: `ch_big_${i}`, turnId: `t_big_${i}`, cwd: repo,
        runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "big",
      });
      for (let j = 0; j < 200; j += 1) {
        bigFakes[i]!.emit({ type: "tool_started", turnId: "d", callId: `tc_${i}_${j}`, name: "Edit", input: { file_path: `/repo/f${j}.ts` } });
      }
    }
    await vi.waitFor(() => expect(mgrBig.buildReconcileFrame().activeTurns.every((t) => t.streamSeq === 199)).toBe(true));
    const bigReconcile = mgrBig.buildReconcileFrame();
    expect(WorkUplinkFrameSchema.safeParse(bigReconcile).success).toBe(true);
    expect(bigReconcile.activeTurns).toHaveLength(32);
    expect(Buffer.byteLength(JSON.stringify(bigReconcile), "utf8")).toBeLessThanOrEqual(512 * 1024);
    await mgrBig.closeAll();

    // 5. P1-3(a,b,c) & P2-2:
    //    (a) Reconnect during reset_required closeSession still includes retrying turn in reconcile.
    //    (b) Concurrent work:send(T2) while T1 is opening does NOT overwrite T1 in reconcile.
    //    (c) beginShutdown() during reset_required closeSession emits zero post-shutdown work:session frames.
    let releaseOpenT1!: () => void;
    const mgrConcurrent = new WorkThreadManager({
      streamFlushMs: 0,
      sendFrame: () => {},
      openSession: async (input) => {
        await new Promise<void>((r) => { releaseOpenT1 = r; });
        return { ok: true, session: new FakeSession().asWorkSession(input.backend), capabilities: {} as never };
      },
    });
    const sendT1 = mgrConcurrent.handleCommand({
      type: "work:send", channelId: "ch_c", turnId: "t_c1", cwd: repo,
      runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "first",
    });
    await vi.waitFor(() => expect(releaseOpenT1).toBeDefined());
    const sendT2 = mgrConcurrent.handleCommand({
      type: "work:send", channelId: "ch_c", turnId: "t_c2", cwd: repo,
      runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "second",
    });
    // Head of FIFO pendingStartMeta stays T1 (not overwritten by T2).
    expect(mgrConcurrent.buildReconcileFrame().activeTurns).toContainEqual(
      expect.objectContaining({ channelId: "ch_c", turnId: "t_c1", sessionPhase: "starting" }),
    );
    releaseOpenT1();
    await Promise.all([sendT1, sendT2]);
    await mgrConcurrent.closeAll();

    let releaseResetClose!: () => void;
    let resetFramesAfterShutdown = 0;
    let shutdownTriggered = false;
    const mgrResetGap = new WorkThreadManager({
      streamFlushMs: 0,
      sendFrame: (f) => {
        if (shutdownTriggered && f.type === "work:session") resetFramesAfterShutdown += 1;
      },
      openSession: async (input) => {
        const f = new FakeSession();
        const session = f.asWorkSession(input.backend);
        session.start = async () => ({
          status: "rejected",
          reason: "runtime_unavailable",
          error: { category: "runtime_unavailable", code: "reset_required", message: "missing", retryable: false },
        });
        const origStop = session.stop.bind(session);
        session.stop = async (stopInput) => {
          if (stopInput.reason === "reset") await new Promise<void>((r) => { releaseResetClose = r; });
          return origStop(stopInput);
        };
        return { ok: true, session, capabilities: {} as never };
      },
    });
    const resetGapSend = mgrResetGap.handleCommand({
      type: "work:send", channelId: "ch_rg", turnId: "t_rg1", cwd: repo,
      runtime: "codex-app", model: null, effort: null, externalSessionId: "stale_rg", prompt: "retry",
    });
    await vi.waitFor(() => expect(releaseResetClose).toBeDefined());
    // Reconcile during reset_required closeSession still includes t_rg1 with zero gap.
    expect(mgrResetGap.buildReconcileFrame().activeTurns).toContainEqual(
      expect.objectContaining({ channelId: "ch_rg", turnId: "t_rg1", sessionPhase: "starting" }),
    );
    // beginShutdown during reset_required retry emits zero post-shutdown work:session frames.
    shutdownTriggered = true;
    mgrResetGap.beginShutdown();
    releaseResetClose();
    await resetGapSend;
    await mgrResetGap.closeAll();
    expect(resetFramesAfterShutdown).toBe(0);

    // P2-2: Overflow beyond 32 queued driver inputs cancels the 33rd immediately.
    const overflowFake = new FakeSession();
    const overflowFrames: WorkUplinkFrame[] = [];
    const mgrOverflow = new WorkThreadManager({
      streamFlushMs: 0,
      stopGraceMs: 200,
      sendFrame: (f) => { overflowFrames.push(f); },
      openSession: async (input) => ({ ok: true, session: overflowFake.asWorkSession(input.backend), capabilities: {} as never }),
    });
    await mgrOverflow.handleCommand({
      type: "work:send", channelId: "ch_ov", turnId: "t_ov1", cwd: repo,
      runtime: "agy", model: null, effort: null, externalSessionId: null, prompt: "overflow",
    });
    for (let i = 1; i <= 33; i += 1) {
      overflowFake.emit({
        type: "input_requested",
        request: { requestId: `acp:ov_${i}`, kind: "question", title: `Q${i}`, options: [{ id: "allow", label: "Opt", kind: "option" }] },
      });
    }
    await vi.waitFor(() => expect(overflowFake.inputResponses).toContainEqual({ requestId: "acp:ov_33" }));

    // Late input_requested & interactive tool_started after work:stop: immediately cancel driver input and emit zero waiting_input.
    await mgrOverflow.handleCommand({ type: "work:stop", channelId: "ch_ov", turnId: "t_ov1" });
    const waitFramesAfterStop = overflowFrames.filter((f) => f.type === "work:waiting_input").length;
    overflowFake.emit({
      type: "input_requested",
      request: { requestId: "acp:late_after_stop", kind: "approval", title: "Late", options: [{ id: "allow", label: "Allow", kind: "allow_once" }] },
    });
    overflowFake.emit({
      type: "tool_started",
      turnId: "d1",
      callId: "late_q",
      name: "AskUserQuestion",
      input: { question: "Late question?" },
    });
    await vi.waitFor(() => expect(overflowFake.inputResponses).toContainEqual({ requestId: "acp:late_after_stop" }));
    expect(overflowFrames.filter((f) => f.type === "work:waiting_input")).toHaveLength(waitFramesAfterStop);

    // Late input_requested when no active turn exists (!turn) immediately cancels without emitting waiting_input.
    overflowFake.emit({ type: "turn_completed", turnId: "d1", commandIds: ["t_ov1"], result: { outcome: "interrupted", backendSessionId: "s_ov" } });
    await vi.waitFor(() => expect(overflowFrames.some((f) => f.type === "work:turn_done" && f.turnId === "t_ov1")).toBe(true));
    overflowFake.emit({
      type: "input_requested",
      request: { requestId: "acp:after_idle", kind: "approval", title: "Idle perm", options: [{ id: "allow", label: "Allow", kind: "allow_once" }] },
    });
    await vi.waitFor(() => expect(overflowFake.inputResponses).toContainEqual({ requestId: "acp:after_idle" }));
    expect(overflowFrames.filter((f) => f.type === "work:waiting_input")).toHaveLength(waitFramesAfterStop);

    await mgrOverflow.closeAll();

    await mgr.closeAll();
  });

  it("preserves warm default-model sessions across null/observed-model transitions while resetting explicit switches", async () => {
    const repo = makeTempDir("alook-wt-warm-model-");
    const frames: WorkUplinkFrame[] = [];
    const sessions: FakeSession[] = [];
    const mgr = new WorkThreadManager({
      sendFrame: (f) => frames.push(f),
      streamFlushMs: 0,
      openSession: async (input) => {
        const fake = new FakeSession();
        sessions.push(fake);
        const session = fake.asWorkSession(input.backend);
        session.updateSettings = async () => ({ status: "applied" as const });
        return { ok: true, session, capabilities: {} as never };
      },
    });

    const completeTurn = async (fake: FakeSession, turnId: string, backendSessionId: string) => {
      fake.emit({ type: "turn_completed", turnId: `d_${turnId}`, commandIds: [turnId], result: { outcome: "success", backendSessionId } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === turnId)).toBe(true), { interval: 5 });
    };

    try {
      await mgr.handleCommand({
        type: "work:send", channelId: "ch_m", turnId: "t1", cwd: repo,
        runtime: "claude", model: null, effort: "low", externalSessionId: null, prompt: "turn 1",
      });
      sessions[0]!.emit({ type: "session_started", backendSessionId: "s_m1" });
      sessions[0]!.emit({ type: "model_observed", observation: { model: "gemini-4-neon", source: "session" }, attribution: { scope: "root" } });
      await completeTurn(sessions[0]!, "t1", "s_m1");
      expect(sessions).toHaveLength(1);

      await mgr.handleCommand({
        type: "work:send", channelId: "ch_m", turnId: "t2", cwd: repo,
        runtime: "claude", model: null, effort: "low", externalSessionId: "s_m1", prompt: "turn 2 null",
      });
      expect(sessions).toHaveLength(1);
      await completeTurn(sessions[0]!, "t2", "s_m1");

      await mgr.handleCommand({
        type: "work:send", channelId: "ch_m", turnId: "t3", cwd: repo,
        runtime: "claude", model: "gemini-4-neon", effort: "high", externalSessionId: "s_m1", prompt: "turn 3 hydrated",
      });
      expect(sessions).toHaveLength(1);
      await completeTurn(sessions[0]!, "t3", "s_m1");

      await mgr.handleCommand({
        type: "work:send", channelId: "ch_m", turnId: "t4", cwd: repo,
        runtime: "claude", model: null, effort: "high", externalSessionId: "s_m1", prompt: "turn 4 stale null",
      });
      expect(sessions).toHaveLength(1);
      await completeTurn(sessions[0]!, "t4", "s_m1");

      await mgr.handleCommand({
        type: "work:send", channelId: "ch_m", turnId: "t5", cwd: repo,
        runtime: "claude", model: "claude-sonnet", effort: "high", externalSessionId: "s_m1", prompt: "turn 5 explicit switch",
      });
      expect(sessions).toHaveLength(2);
      sessions[1]!.emit({ type: "session_started", backendSessionId: "s_m1" });
      await completeTurn(sessions[1]!, "t5", "s_m1");

      await mgr.handleCommand({
        type: "work:send", channelId: "ch_m", turnId: "t6", cwd: repo,
        runtime: "claude", model: null, effort: "high", externalSessionId: "s_m1", prompt: "turn 6 explicit back to default",
      });
      expect(sessions).toHaveLength(3);
      await completeTurn(sessions[2]!, "t6", "s_m1");
    } finally {
      await mgr.closeAll();
    }
  });

  it("P2-3: loops idle eviction under concurrent opens so capacity stays bounded and breaks cleanly when no idle candidate exists", async () => {
    const repo = makeTempDir("alook-wt-evict-loop-");
    const frames: WorkUplinkFrame[] = [];
    const fakesByChannel = new Map<string, FakeSession>();
    let releaseFirstEvictStop!: () => void;
    let firstEvictPaused = false;

    const mgr = new WorkThreadManager({
      maxSessions: 2,
      streamFlushMs: 0,
      sendFrame: (f) => frames.push(f),
      openSession: async (input) => {
        const fake = new FakeSession();
        const channelId = input.launch.launchId.replace(/^work_/, "").replace(/_[^_]+$/, "");
        fakesByChannel.set(channelId, fake);
        const session = fake.asWorkSession(input.backend);
        const origStop = session.stop.bind(session);
        session.stop = async (stopInput) => {
          if (channelId === "ch_cap_1" && stopInput.reason === "idle_timeout" && !firstEvictPaused) {
            firstEvictPaused = true;
            await new Promise<void>((r) => { releaseFirstEvictStop = r; });
          }
          return origStop(stopInput);
        };
        return { ok: true, session, capabilities: {} as never };
      },
    });

    const settle = async (channelId: string, turnId: string) => {
      fakesByChannel.get(channelId)!.emit({
        type: "turn_completed",
        turnId: `d_${turnId}`,
        commandIds: [turnId],
        result: { outcome: "success", backendSessionId: `s_${channelId}` },
      });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === turnId)).toBe(true), { interval: 5 });
    };

    try {
      // Fill capacity with 2 idle sessions (ch_cap_1 older than ch_cap_2).
      await mgr.handleCommand({
        type: "work:send", channelId: "ch_cap_1", turnId: "t_cap_1", cwd: repo,
        runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "one",
      });
      await settle("ch_cap_1", "t_cap_1");
      await new Promise((r) => setTimeout(r, 10));
      await mgr.handleCommand({
        type: "work:send", channelId: "ch_cap_2", turnId: "t_cap_2", cwd: repo,
        runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "two",
      });
      await settle("ch_cap_2", "t_cap_2");

      // ch_cap_3 starts evicting ch_cap_1 and pauses inside ch_cap_1.stop().
      const openCh3 = mgr.handleCommand({
        type: "work:send", channelId: "ch_cap_3", turnId: "t_cap_3", cwd: repo,
        runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "three",
      });
      await vi.waitFor(() => expect(releaseFirstEvictStop).toBeDefined(), { interval: 5 });

      // While ch_cap_1.stop() is awaiting, ch_cap_4 opens concurrently (sessions now {ch_cap_2, ch_cap_4}, size === maxSessions).
      await mgr.handleCommand({
        type: "work:send", channelId: "ch_cap_4", turnId: "t_cap_4", cwd: repo,
        runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "four",
      });
      expect(fakesByChannel.has("ch_cap_4")).toBe(true);

      // Release ch_cap_1.stop(): while-loop MUST re-check capacity and evict idle ch_cap_2 before opening ch_cap_3!
      releaseFirstEvictStop();
      await openCh3;

      expect(fakesByChannel.get("ch_cap_1")!.stops).toContain("idle_timeout");
      expect(fakesByChannel.get("ch_cap_2")!.stops).toContain("idle_timeout");
      const reconcile = mgr.buildReconcileFrame();
      expect(reconcile.activeTurns.map((t) => t.channelId).sort()).toEqual(["ch_cap_3", "ch_cap_4"]);
      expect(reconcile.warmChannelIds ?? []).toEqual([]);

      // When ALL sessions are active (no idle candidate), evictIdleIfAtCapacity breaks cleanly without hanging.
      await mgr.handleCommand({
        type: "work:send", channelId: "ch_cap_5", turnId: "t_cap_5", cwd: repo,
        runtime: "claude", model: null, effort: null, externalSessionId: null, prompt: "five",
      });
      expect(fakesByChannel.has("ch_cap_5")).toBe(true);
    } finally {
      await mgr.closeAll();
    }
  });

  it("forwards token_usage events with identity/attribution and passes runtime attribution on onActivityChange", async () => {
    const repo = makeTempDir("alook-work-usage-hook-");
    const frames: WorkUplinkFrame[] = [];
    const activityEvents: Array<{ channelId: string; active: boolean; backendId?: string; model?: string | null }> = [];
    const tokenUsageEvents: Array<{ channelId: string; backendId: string; model?: string | null; usage: unknown; identity?: unknown }> = [];
    let fakeSession!: FakeSession;

    const mgr = new WorkThreadManager({
      sendFrame: (f) => frames.push(f),
      streamFlushMs: 0,
      onActivityChange: (channelId, active, attribution) => {
        activityEvents.push({ channelId, active, backendId: attribution?.backendId, model: attribution?.model });
      },
      onTokenUsage: (info) => {
        tokenUsageEvents.push({
          channelId: info.channelId,
          backendId: info.backendId,
          model: info.model,
          usage: info.usage,
          identity: info.identity,
        });
      },
      openSession: async (input) => {
        fakeSession = new FakeSession();
        return { ok: true, session: fakeSession.asWorkSession(input.backend) };
      },
    });

    try {
      await mgr.handleCommand({
        type: "work:send",
        channelId: "ch_usage_1",
        turnId: "t_usage_1",
        cwd: repo,
        runtime: "claude",
        model: "claude-sonnet-4-6",
        effort: null,
        externalSessionId: null,
        prompt: "Run checks",
      });

      const identity = { source: "claude:sess-1", index: 0, occurredAt: "2026-12-13T01:00:00.000Z" };
      fakeSession.emit({
        type: "token_usage",
        source: "pi_message_end",
        model: "claude-opus-4-6",
        usage: { input: 600, output: 150, cache: 100, cacheRead: 80, cacheWrite: 20 },
        identity,
      });
      fakeSession.emit({
        type: "turn_completed",
        result: { outcome: "completed", backendSessionId: "sess-1" },
      });

      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_usage_1")).toBe(true));

      expect(activityEvents).toEqual([
        { channelId: "ch_usage_1", active: true, backendId: "claude", model: "claude-sonnet-4-6" },
        { channelId: "ch_usage_1", active: false, backendId: "claude", model: "claude-sonnet-4-6" },
      ]);
      expect(tokenUsageEvents).toEqual([
        {
          channelId: "ch_usage_1",
          backendId: "claude",
          model: "claude-opus-4-6",
          usage: { input: 600, output: 150, cache: 100, cacheRead: 80, cacheWrite: 20 },
          identity,
        },
      ]);
      expect(mgr.getThreadRuntimeAttribution("ch_usage_1")).toEqual({
        backendId: "claude",
        model: "claude-sonnet-4-6",
      });
    } finally {
      await mgr.closeAll();
    }
  });

  it("omits interactivePermissions, auto-allows driver approval callbacks, handles work:list_dirs, and emits durationMs + deduped/cleared attachmentIds", async () => {
    const repo = makeTempDir("alook-wt-qa-fixes-");
    let clock = 10_000;
    const frames: WorkUplinkFrame[] = [];
    const seenOpenInputs: Array<{ interactivePermissions?: boolean }> = [];
    let fake!: FakeSession;

    const mgr = new WorkThreadManager({
      streamFlushMs: 0,
      now: () => clock,
      sendFrame: (f) => {
        expect(WorkUplinkFrameSchema.safeParse(f).success).toBe(true);
        frames.push(f);
      },
      openSession: async (input) => {
        seenOpenInputs.push({ interactivePermissions: input.launch.interactivePermissions });
        fake = new FakeSession();
        return { ok: true, session: fake.asWorkSession(input.backend), capabilities: {} as never };
      },
    });

    try {
      await mgr.handleCommand({ type: "work:list_dirs", requestId: "ld_1", prefix: `${repo}/` });
      expect(frames.find((f) => f.type === "work:list_dirs_result" && f.requestId === "ld_1")).toMatchObject({
        ok: true,
        entries: [],
      });

      await mgr.handleCommand({
        type: "work:send",
        channelId: "ch_qa",
        turnId: "t_qa_1",
        cwd: repo,
        runtime: "agy",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "Upload files",
      });
      expect(seenOpenInputs[0]?.interactivePermissions).toBeUndefined();

      // Any unexpected driver approval callback is auto-allowed immediately and never emits work:waiting_input.
      fake.emit({
        type: "input_requested",
        request: {
          requestId: "acp:auto_1",
          kind: "approval",
          title: "Run bash",
          options: [{ id: "allow_1", label: "Allow once", kind: "allow_once" }],
        },
      });
      await vi.waitFor(() => expect(fake.inputResponses).toContainEqual({
        requestId: "acp:auto_1",
        optionId: "allow_1",
        approved: true,
      }));
      expect(frames.some((f) => f.type === "work:waiting_input")).toBe(false);

      // Record attachments (deduped + capped at 10) and advance clock before completing turn 1.
      for (const id of ["att_1", "att_1", "att_2", "att_3", "att_4", "att_5", "att_6", "att_7", "att_8", "att_9", "att_10", "att_11"]) {
        mgr.recordTurnAttachment("ch_qa", id);
      }
      clock = 13_500;
      fake.emit({ type: "assistant_message_completed", text: "Uploaded!" });
      fake.emit({ type: "turn_completed", turnId: "d1", commandIds: ["t_qa_1"], result: { outcome: "success", backendSessionId: "sess_qa" } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_qa_1")).toBe(true));

      const done1 = frames.find((f) => f.type === "work:turn_done" && f.turnId === "t_qa_1");
      expect(done1?.type === "work:turn_done" ? done1.durationMs : -1).toBe(3_500);
      expect(done1?.type === "work:turn_done" ? done1.attachmentIds : []).toEqual([
        "att_1", "att_2", "att_3", "att_4", "att_5", "att_6", "att_7", "att_8", "att_9", "att_10",
      ]);

      // Turn 2 must NOT inherit Turn 1's cleared attachmentIds.
      clock = 20_000;
      await mgr.handleCommand({
        type: "work:send",
        channelId: "ch_qa",
        turnId: "t_qa_2",
        cwd: repo,
        runtime: "agy",
        model: null,
        effort: null,
        externalSessionId: "sess_qa",
        prompt: "Second turn",
      });
      clock = 21_250;
      fake.emit({ type: "assistant_message_completed", text: "Clean!" });
      fake.emit({ type: "turn_completed", turnId: "d2", commandIds: ["t_qa_2"], result: { outcome: "success", backendSessionId: "sess_qa" } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_qa_2")).toBe(true));
      const done2 = frames.find((f) => f.type === "work:turn_done" && f.turnId === "t_qa_2");
      expect(done2?.type === "work:turn_done" ? done2.durationMs : -1).toBe(1_250);
      expect(done2?.type === "work:turn_done" ? done2.attachmentIds : undefined).toBeUndefined();
    } finally {
      await mgr.closeAll();
    }
  });

  it("materializes alook-inline-html.md outside project cwd, injects its absolute path identically across local-win & cloud turns, preserves warm session reuse, honors explicit overrides, and fails open when guidesDir is unwritable", async () => {
    const repo = makeTempDir("alook-wt-guide-repo-");
    const guidesDir = path.join(makeTempDir("alook-wt-guides-"), "guides");
    const frames: WorkUplinkFrame[] = [];
    const localFrames: WorkUplinkFrame[] = [];
    const openedInputs: Array<OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const fakes: FakeSession[] = [];

    const mgr = new WorkThreadManager({
      guidesDir,
      scratchRootDir: makeTempDir("alook-wt-guide-scratch-"),
      streamFlushMs: 0,
      sendFrame: (f) => frames.push(f),
      openSession: async (input) => {
        openedInputs.push(input);
        const f = new FakeSession();
        fakes.push(f);
        return { ok: true, session: f.asWorkSession(input.backend), capabilities: {} as never };
      },
    });
    const unsubscribeLocal = mgr.subscribeLocalEvents((f) => localFrames.push(f));

    try {
      // Turn 1: Local-Win dispatch (omits systemPromptAppend; daemon owns prompt assembly)
      const localRes = mgr.handleLocalSend({
        machineId: "m_guide",
        channelId: "ch_guide",
        turnId: "t_guide_1",
        cwd: repo,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "Build a chart",
      });
      expect(localRes).toEqual({ ok: true, turnId: "t_guide_1" });
      await vi.waitFor(() => expect(fakes[0]?.startedMessages).toHaveLength(1));

      const expectedGuidePath = path.resolve(guidesDir, ALOOK_INLINE_HTML_GUIDE_FILENAME);
      const expectedWorkGuidePath = path.resolve(guidesDir, ALOOK_WORK_THREAD_GUIDE_FILENAME);
      expect(fs.readFileSync(expectedGuidePath, "utf8")).toBe(ALOOK_INLINE_HTML_GUIDE_CONTENT);
      expect(fs.readFileSync(expectedWorkGuidePath, "utf8")).toBe(WORK_THREAD_CLI_GUIDE_CONTENT);
      expect(fs.readdirSync(repo)).toEqual([]);

      const prompt1 = openedInputs[0]?.launch.instructions.content ?? "";
      expect(prompt1).toBe(buildWorkThreadSystemPromptAppend({
        inlineHtmlGuidePath: expectedGuidePath,
        workThreadGuidePath: expectedWorkGuidePath,
        workThreadRef: "/.work/ch_guide",
        runtime: "claude",
      }));
      expect(prompt1).toContain("You are Work Agent (claude)");
      expect(prompt1).toContain(`read \`${expectedGuidePath}\``);
      expect(prompt1).toContain(`read \`${expectedWorkGuidePath}\``);
      expect(prompt1).toContain("[alook-html-preview](attachment-id)");
      expect(prompt1).not.toContain("[alook-html-preview](<attachmentId>)");

      fakes[0]!.emit({ type: "assistant_message_completed", text: "Done 1" });
      fakes[0]!.emit({ type: "turn_completed", turnId: "d1", commandIds: ["t_guide_1"], result: { outcome: "success", backendSessionId: "sess_guide" } });
      await vi.waitFor(() => expect(localFrames.some((f) => f.type === "work:turn_done" && f.turnId === "t_guide_1")).toBe(true));
      mgr.ackLocalTurnSync("ch_guide", "t_guide_1");

      // Turn 2: Cloud dispatch (omits systemPromptAppend) resolves identically and reuses the warm session
      await mgr.handleCommand({
        type: "work:send",
        channelId: "ch_guide",
        turnId: "t_guide_2",
        cwd: repo,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: "sess_guide",
        prompt: "Refine colors",
      });

      expect(openedInputs).toHaveLength(1);
      expect(fakes[0]!.sentMessages).toHaveLength(1);

      fakes[0]!.emit({ type: "assistant_message_completed", text: "Done 2" });
      fakes[0]!.emit({ type: "turn_completed", turnId: "d2", commandIds: ["t_guide_2"], result: { outcome: "success", backendSessionId: "sess_guide" } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "t_guide_2")).toBe(true));

      // Explicit custom systemPromptAppend override is still honored
      await mgr.handleCommand({
        type: "work:send",
        channelId: "ch_guide_custom",
        turnId: "t_guide_custom_1",
        cwd: repo,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "Custom prompt turn",
        systemPromptAppend: "Custom system instructions",
      });
      expect(openedInputs[1]?.launch.instructions.content).toBe("Custom system instructions");
    } finally {
      unsubscribeLocal();
      await mgr.closeAll();
    }

    // Fail-open when guidesDir cannot be created (path occupied by a regular file)
    const blockingFile = path.join(makeTempDir("alook-wt-guides-file-"), "not-a-dir");
    fs.writeFileSync(blockingFile, "occupied", "utf8");
    const fallbackInputs: Array<OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const fallbackFakes: FakeSession[] = [];
    const fallbackMgr = new WorkThreadManager({
      guidesDir: blockingFile,
      scratchRootDir: makeTempDir("alook-wt-guide-fallback-scratch-"),
      streamFlushMs: 0,
      sendFrame: () => {},
      openSession: async (input) => {
        fallbackInputs.push(input);
        const f = new FakeSession();
        fallbackFakes.push(f);
        return { ok: true, session: f.asWorkSession(input.backend), capabilities: {} as never };
      },
    });
    try {
      await fallbackMgr.handleCommand({
        type: "work:send",
        channelId: "ch_guide_failopen",
        turnId: "t_guide_failopen_1",
        cwd: repo,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "Still works",
      });
      expect(fallbackInputs).toHaveLength(1);
      expect(fallbackInputs[0]?.launch.instructions.content).toBe(buildWorkThreadSystemPromptAppend({
        workThreadRef: "/.work/ch_guide_failopen",
        runtime: "claude",
      }));
    } finally {
      await fallbackMgr.closeAll();
    }
  });

  it("formats owner/bot senders cleanly while preserving legacy formatting", () => {
    expect(formatWorkPrompt("plain prompt")).toBe("plain prompt");
    expect(formatWorkPrompt("check this", undefined, { role: "owner", handle: "gus#1813" }))
      .toBe("[Owner @gus#1813]\ncheck this");
    expect(formatWorkPrompt("DB audit done", undefined, { role: "bot", handle: "@Maia#6751" }))
      .toBe("[Bot @Maia#6751 — NOT the owner]\nDB audit done");
  });

  it("injects workThreadRef + ownerHandle, forwards owner/bot sender framing, and cleans scratch + vouchers on work:session_close", async () => {
    const scratchRoot = makeTempDir("alook-wt-wave2-scratch-");
    const guidesDir = makeTempDir("alook-wt-wave2-guides-");
    const voucherDir = path.join(makeTempDir("alook-wt-wave2-vouchers-"), "vouchers");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir });
    const openedInputs: Array<OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>> = [];
    const fakes: FakeSession[] = [];
    const frames: WorkUplinkFrame[] = [];

    const mgr = new WorkThreadManager({
      scratchRootDir: scratchRoot,
      guidesDir,
      streamFlushMs: 0,
      cliCredential: { broker, proxyUrl: "http://127.0.0.1:9", machineKey: "cmk_test" },
      sendFrame: (f) => frames.push(f),
      openSession: async (input) => {
        openedInputs.push(input);
        const f = new FakeSession();
        fakes.push(f);
        return { ok: true, session: f.asWorkSession(input.backend), capabilities: {} as never };
      },
    });

    try {
      // Turn 1 via cloud work:send with ownerHandle + owner sender
      await mgr.handleCommand({
        type: "work:send",
        channelId: "wt_chan_1",
        turnId: "turn_w2_1",
        cwd: null,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "Summarize Maia's findings",
        ownerHandle: "gus#1813",
        sender: { role: "owner", handle: "gus#1813" },
      });
      expect(fakes[0]?.startedMessages).toHaveLength(1);

      const expectedGuidePath = path.resolve(guidesDir, ALOOK_INLINE_HTML_GUIDE_FILENAME);
      const expectedWorkGuidePath = path.resolve(guidesDir, ALOOK_WORK_THREAD_GUIDE_FILENAME);
      expect(openedInputs[0]?.launch.instructions.content).toBe(buildWorkThreadSystemPromptAppend({
        inlineHtmlGuidePath: expectedGuidePath,
        workThreadGuidePath: expectedWorkGuidePath,
        workThreadRef: "/.work/wt_chan_1",
        ownerHandle: "gus#1813",
        runtime: "claude",
      }));
      expect(openedInputs[0]?.launch.instructions.content).toContain("You are Work Agent (claude)");
      expect(fakes[0]?.startedMessages[0]?.text).toBe("[Owner @gus#1813]\nSummarize Maia's findings");

      fakes[0]!.emit({ type: "assistant_message_completed", text: "Summary done" });
      fakes[0]!.emit({ type: "turn_completed", turnId: "d1", commandIds: ["turn_w2_1"], result: { outcome: "success", backendSessionId: "sess_w2" } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_w2_1")).toBe(true));

      // Turn 2 via cloud bot reply (omits ownerHandle; warm session reuses cached ownerHandle without reset!)
      await mgr.handleCommand({
        type: "work:send",
        channelId: "wt_chan_1",
        turnId: "turn_w2_2",
        cwd: null,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: "sess_w2",
        prompt: "API tests green",
        sender: { role: "bot", handle: "Cecilia#7971" },
      });
      expect(openedInputs).toHaveLength(1);
      expect(fakes[0]?.sentMessages[0]?.text).toBe("[Bot @Cecilia#7971 — NOT the owner]\nAPI tests green");
      fakes[0]!.emit({ type: "assistant_message_completed", text: "Noted" });
      fakes[0]!.emit({ type: "turn_completed", turnId: "d2", commandIds: ["turn_w2_2"], result: { outcome: "success", backendSessionId: "sess_w2" } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_w2_2")).toBe(true));

      // Archive / non-delete session_close (cleanupScratch omitted): revokes vouchers but PRESERVES scratch dir!
      const vchActive = broker.mintWorkThread("wt_chan_1", "cmk_test");
      const scratchDir = resolveScratchDir("wt_chan_1", scratchRoot);
      expect(fs.existsSync(scratchDir)).toBe(true);
      await mgr.handleCommand({ type: "work:session_close", channelId: "wt_chan_1" });
      expect(broker.check(`Bearer ${vchActive.voucher}`).ok).toBe(false);
      expect(fs.existsSync(scratchDir)).toBe(true);

      // Permanent delete session_close (cleanupScratch: true) on an ALREADY COLD session still revokes vouchers & removes scratch dir!
      const vchCold = broker.mintWorkThread("wt_chan_1", "cmk_test");
      await mgr.handleCommand({ type: "work:session_close", channelId: "wt_chan_1", cleanupScratch: true });
      expect(broker.check(`Bearer ${vchCold.voucher}`).ok).toBe(false);
      expect(fs.existsSync(scratchDir)).toBe(false);

      // P1-7 regression: Local-Win Turn 1 (ownerHandle omitted) -> Cloud/Bot Turn 2 (ownerHandle populated)
      // MUST preserve the warm session without triggering a session reset!
      await mgr.handleCommand({
        type: "work:send",
        channelId: "wt_local_then_cloud",
        turnId: "turn_lc_1",
        cwd: null,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "First turn via Local-Win",
        sender: { role: "owner", handle: "" },
      });
      expect(openedInputs).toHaveLength(2);
      const warmLocalFake = fakes[1]!;
      expect(warmLocalFake.startedMessages[0]?.text).toBe("[Owner]\nFirst turn via Local-Win");
      warmLocalFake.emit({ type: "assistant_message_completed", text: "Local reply" });
      warmLocalFake.emit({ type: "turn_completed", turnId: "d_lc1", commandIds: ["turn_lc_1"], result: { outcome: "success", backendSessionId: "sess_lc" } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_lc_1")).toBe(true));

      await mgr.handleCommand({
        type: "work:send",
        channelId: "wt_local_then_cloud",
        turnId: "turn_lc_2",
        cwd: null,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: "sess_lc",
        prompt: "Second turn via cloud bot with ownerHandle",
        ownerHandle: "gus#1813",
        sender: { role: "bot", handle: "Cecilia#7971" },
      });
      expect(openedInputs).toHaveLength(2);
      expect(warmLocalFake.sentMessages[0]?.text).toBe("[Bot @Cecilia#7971 — NOT the owner]\nSecond turn via cloud bot with ownerHandle");
      warmLocalFake.emit({ type: "assistant_message_completed", text: "Warm kept" });
      warmLocalFake.emit({ type: "turn_completed", turnId: "d_lc2", commandIds: ["turn_lc_2"], result: { outcome: "success", backendSessionId: "sess_lc" } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_lc_2")).toBe(true));

      // Attachment isolation: attachment IDs sent to another channel via message send are consumed and NOT double-attached to work:turn_done
      await mgr.handleCommand({
        type: "work:send",
        channelId: "wt_local_then_cloud",
        turnId: "turn_lc_3",
        cwd: null,
        runtime: "claude",
        model: null,
        effort: null,
        externalSessionId: "sess_lc",
        prompt: "Upload two files, send one externally, keep one for this reply",
      });
      mgr.recordTurnAttachment("wt_local_then_cloud", "att_external_1");
      mgr.recordTurnAttachment("wt_local_then_cloud", "att_reply_2");
      mgr.consumeTurnAttachments("wt_local_then_cloud", ["att_external_1"]);
      warmLocalFake.emit({ type: "assistant_message_completed", text: "Sent external file and kept local file" });
      warmLocalFake.emit({ type: "turn_completed", turnId: "d_lc3", commandIds: ["turn_lc_3"], result: { outcome: "success", backendSessionId: "sess_lc" } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_lc_3")).toBe(true));
      const doneFrame = frames.find((f) => f.type === "work:turn_done" && f.turnId === "turn_lc_3");
      expect(doneFrame && doneFrame.type === "work:turn_done" ? doneFrame.attachmentIds : undefined).toEqual(["att_reply_2"]);
    } finally {
      await mgr.closeAll();
    }
  });

  it("self-heals an initially unhealthy runtime on work:send and Local-Win ensureRuntimeHealthy, preserving error when still unhealthy", async () => {
    const scratchRoot = makeTempDir("alook-wt-selfheal-");
    const frames: WorkUplinkFrame[] = [];
    const fakes: FakeSession[] = [];
    let agyHealthy = false;
    let shouldHeal = true;
    const ensureRuntimeHealthy = vi.fn(async (backend: BuiltinBackendId) => {
      if (backend === "agy" && shouldHeal) {
        agyHealthy = true;
        return true;
      }
      return false;
    });

    const mgr = new WorkThreadManager({
      scratchRootDir: scratchRoot,
      sendFrame: (f) => { frames.push(f); },
      isRuntimeHealthy: (backend) => (backend === "agy" ? agyHealthy : false),
      ensureRuntimeHealthy,
      openSession: async (input) => {
        const fake = new FakeSession();
        fakes.push(fake);
        return { ok: true, session: fake.asWorkSession(input.backend) };
      },
      streamFlushMs: 0,
    });

    try {
      await mgr.handleCommand({
        type: "work:send",
        channelId: "wt_heal_1",
        turnId: "turn_heal_1",
        cwd: null,
        runtime: "agy",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "Ping agy after PATH heal",
      });
      expect(ensureRuntimeHealthy).toHaveBeenCalledExactlyOnceWith("agy");
      expect(fakes).toHaveLength(1);
      fakes[0]!.emit({ type: "assistant_message_completed", text: "healed" });
      fakes[0]!.emit({ type: "turn_completed", turnId: "d1", commandIds: ["turn_heal_1"], result: { outcome: "success", backendSessionId: "sess_agy" } });
      await vi.waitFor(() => expect(frames.some((f) => f.type === "work:turn_done" && f.turnId === "turn_heal_1" && f.status === "completed")).toBe(true));

      // Local-Win preflight ensureRuntimeHealthy also heals before handleLocalSend
      agyHealthy = false;
      expect(await mgr.ensureRuntimeHealthy("agy")).toBe(true);
      expect(agyHealthy).toBe(true);
      expect(ensureRuntimeHealthy).toHaveBeenCalledTimes(2);

      // Still-unhealthy runtime preserves exact error message
      agyHealthy = false;
      shouldHeal = false;
      await mgr.handleCommand({
        type: "work:send",
        channelId: "wt_heal_fail",
        turnId: "turn_heal_fail",
        cwd: null,
        runtime: "agy",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "Still missing",
      });
      expect(ensureRuntimeHealthy).toHaveBeenCalledTimes(3);
      expect(frames).toContainEqual(expect.objectContaining({
        type: "work:turn_done",
        channelId: "wt_heal_fail",
        turnId: "turn_heal_fail",
        status: "failed",
        error: 'Runtime "agy" is not available on this machine',
      }));
    } finally {
      await mgr.closeAll();
    }
  });
});
