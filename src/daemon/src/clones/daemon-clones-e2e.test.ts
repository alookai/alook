import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonFollowedChannelEntry } from "@alook/shared";
import { makeRuntimeConfig } from "@alook/shared";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import type { ChannelMemberResult } from "../server/contract.js";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { createDaemon, type CreateDaemonOptions } from "../daemon/create-daemon.js";
import { AgentProcessManager, type DaemonAgentSession, type SessionFactory } from "../manager/index.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import { cleanupCloneWorkspace, cloneAgentWorkspaceDir, cloneWorkspaceDir } from "./workspace.js";

function privateMembers(res: ChannelMemberResult) {
  if (res.visibility !== "private") throw new Error("expected private channel members");
  return res.members;
}

class FakeWs {
  readyState = 0;
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  readonly sent: unknown[] = [];

  constructor() {
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open");
    });
  }

  on(ev: string, fn: (...args: unknown[]) => void) {
    let set = this.listeners.get(ev);
    if (!set) { set = new Set(); this.listeners.set(ev, set); }
    set.add(fn);
  }

  send(data: string) {
    const parsed = JSON.parse(data) as { type?: string };
    this.sent.push(parsed);
  }

  close() {
    this.readyState = 3;
    this.emit("close", 1000, Buffer.from(""));
  }

  pushFrame(frame: unknown) {
    this.emit("message", JSON.stringify(frame));
  }

  private emit(ev: string, ...args: unknown[]) {
    for (const fn of [...(this.listeners.get(ev) ?? [])]) fn(...args);
  }
}

class ControlledDaemonSession {
  readonly sentPrompts: string[] = [];
  stopped = false;
  private eventsQueue: Array<Record<string, unknown>> = [];
  private wakeWaiter: (() => void) | null = null;
  private closedResolve!: (res: unknown) => void;
  readonly closed: Promise<unknown>;
  readonly sessionInstanceId: string;
  private isClosed = false;

  constructor(
    readonly id: string,
    readonly workingDirectory: string,
    readonly standingPrompt: string,
    readonly voucherFile: string,
    readonly isClone: boolean,
    readonly requestedBackend?: string,
    readonly requestedModel?: string,
    readonly requestedResumeSessionId?: string,
  ) {
    this.sessionInstanceId = `si-${id}`;
    this.closed = new Promise((r) => { this.closedResolve = r; });
  }

  private async *iterateEvents() {
    while (!this.isClosed || this.eventsQueue.length > 0) {
      if (this.eventsQueue.length === 0) {
        await new Promise<void>((r) => { this.wakeWaiter = r; });
        continue;
      }
      yield this.eventsQueue.shift()!;
    }
  }

  get events() {
    return { [Symbol.asyncIterator]: () => this.iterateEvents() };
  }

  push(ev: Record<string, unknown>) {
    this.eventsQueue.push({ sessionInstanceId: this.sessionInstanceId, ...ev });
    this.wakeWaiter?.();
    this.wakeWaiter = null;
  }

  snapshot() {
    return {
      state: this.isClosed ? "closed" : "running",
      diagnostics: { deliveryPhase: "idle" },
    };
  }

  async start(msg: { id: string; text: string }) {
    this.sentPrompts.push(msg.text);
    const turnId = `t-${this.sentPrompts.length}`;
    queueMicrotask(() => {
      this.push({ type: "session_started", backendSessionId: `bs-${this.id}` });
      this.push({ type: "turn_started", turnId, commandIds: [msg.id] });
      this.push({ type: "turn_completed", turnId, commandIds: [msg.id], result: { outcome: "completed" } });
    });
    return { status: "accepted" };
  }

  async send(msg: { id: string; text: string }) {
    this.sentPrompts.push(msg.text);
    const turnId = `t-${this.sentPrompts.length}`;
    queueMicrotask(() => {
      this.push({ type: "turn_started", turnId, commandIds: [msg.id] });
      this.push({ type: "turn_completed", turnId, commandIds: [msg.id], result: { outcome: "completed" } });
    });
    return { status: "accepted" };
  }

  async stop() {
    this.stopped = true;
    if (!this.isClosed) {
      this.isClosed = true;
      const result = { outcome: "stopped", requested: true, cleanup: { status: "completed" } };
      this.push({ type: "session_closed", result });
      this.closedResolve(result);
    }
    return { status: "stopped" };
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("createDaemon local clones E2E + simplified parent lifecycle", () => {
  it("runs full Main <-> Clone round-trip, preserves clones across commit/reset, hibernates & switches model/backend on model_switch/runtime_config_update and agent:stop, and wipes all state on bot:removed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-daemon-clones-e2e-"));
    const wsRef: { ws: FakeWs | null } = { ws: null };
    const sessions: ControlledDaemonSession[] = [];
    let cloudInboxPulls = 0;

    const server = http.createServer((req, res) => {
      req.resume();
      if (req.url === "/api/community/daemon/bots") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          bots: [{
            id: "bot-e2e",
            name: "Elwira",
            discriminator: "8700",
            description: "Chief Algorithm",
            ownerName: "gus",
            ownerDiscriminator: "1813",
            runtime: "codex",
            modelName: "gpt-5",
          }],
        }));
        return;
      }
      if (req.url === "/api/community/daemon/enroll-agent") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ runnerKey: "rk_e2e" }));
        return;
      }
      if (req.url === "/api/community/users/me/inbox/pull") {
        cloudInboxPulls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          messages: [{
            seq: `#${cloudInboxPulls}`,
            channel: "/demo#1234/general",
            sender: "@gus#1813",
            content: { text: `wake-${cloudInboxPulls}` },
            time: new Date().toISOString(),
          }],
          hasMore: false,
          acked: 0,
          pulledAt: new Date().toISOString(),
          failed: [],
        }));
        return;
      }
      if (req.url?.startsWith("/api/community/daemon/follows")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ follows: [] }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    let sessionSeq = 0;
    const sessionFactory: SessionFactory = async ({ ctx }) => {
      fs.mkdirSync(ctx.workingDirectory, { recursive: true });
      const preMinted = ctx.credentialProxy?.preMintedVoucher;
      const voucherFile = preMinted
        ? preMinted.voucherFile
        : ctx.credentialProxy!.broker.mint(
            ctx.agentId,
            ctx.launchId ?? `l-${sessionSeq}`,
            ctx.credentialProxy!.capabilities,
            ctx.credentialProxy!.runnerKey,
          ).voucherFile;
      const s = new ControlledDaemonSession(
        `s-${++sessionSeq}`,
        ctx.workingDirectory,
        ctx.standingPrompt,
        voucherFile,
        Boolean(preMinted?.clone),
        ctx.config.runtimeConfig?.runtime,
        ctx.config.runtimeConfig?.model?.kind === "named" ? ctx.config.runtimeConfig.model.name : undefined,
        ctx.config.sessionId,
      );
      sessions.push(s);
      return s as unknown as DaemonAgentSession;
    };

    const daemon = await createDaemon({
      machineKey: "cmk_test",
      serverUrl: `http://127.0.0.1:${port}`,
      serverWsUrl: `ws://127.0.0.1:${port}/ws`,
      workingDirectoryBase: path.join(tmpDir, "workdirs"),
      fsmTraceDir: path.join(tmpDir, "state"),
      capabilities: ["read", "send", "attach", "server", "friend", "profile"],
      runtimeReport: [
        { id: "codex", version: "1.0", status: "healthy" },
        { id: "claude", version: "1.0", status: "healthy" },
      ],
      driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "codex" } as never),
      sessionFactory,
      webSocketFactory: () => {
        wsRef.ws = new FakeWs();
        return wsRef.ws;
      },
    });

    cleanups.push(async () => {
      await daemon.stop();
      await new Promise<void>((r) => server.close(() => r()));
      cleanupCloneWorkspace(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Wake main bot so it enrolls and starts
    await vi.waitFor(() => expect(wsRef.ws).not.toBeNull());
    wsRef.ws!.pushFrame({
      type: "agent:wake",
      agentId: "bot-e2e",
      launchId: "launch-main-1",
      config: makeRuntimeConfig({ runtime: "codex", model: { kind: "named", name: "gpt-5" } }),
      unreadNotice: { channel: "/demo#1234/general", latestSeq: 1 },
    });

    await vi.waitFor(() => expect(sessions.length).toBe(1));
    const mainSession = sessions[0]!;
    const mainVoucher = fs.readFileSync(mainSession.voucherFile, "utf8").trim();
    const mainApi = createProxyServerApi({ proxyUrl: daemon.proxyUrl, voucher: mainVoucher });

    // Create clone via local proxy
    const createRes = await fetch(`${daemon.proxyUrl}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "Investigate E2E" }),
    });
    expect(createRes.status).toBe(200);
    const { handle: cloneHandle } = (await createRes.json()) as { handle: string };

    await vi.waitFor(() => expect(sessions.length).toBe(2));
    const cloneSession = sessions[1]!;
    expect(cloneSession.isClone).toBe(true);
    expect(cloneSession.standingPrompt).toContain("one single self");
    expect(cloneSession.standingPrompt).toContain("## Memory");
    // No main guides synced into clone cwd
    expect(fs.existsSync(path.join(cloneSession.workingDirectory, "alook-doc.md"))).toBe(false);
    expect(fs.existsSync(path.join(cloneSession.workingDirectory, "alook-memory.md"))).toBe(false);

    // Main opens /.local/clones/#1 (unmentioned root does NOT spuriously wake clone) and mentions clone in #1
    await mainApi.send({ agentId: "", channel: "/.local/clones", content: { text: "E2E task" } });
    await mainApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${cloneHandle} report back` },
    });
    await vi.waitFor(() => expect(cloneSession.sentPrompts.some((p) => p.includes("report back"))).toBe(true));
    // Idle clone wake uses atomic autoAck (no [ack:lxxx] beacon), so clone replies directly without --ack
    expect(/\[ack:(l[0-9a-f]{3})\]/.exec(cloneSession.sentPrompts.at(-1)!)).toBeNull();

    // Clone replies mentioning main bot -> main receives direct local wake with 0 extra cloud inbox pulls
    const pullsBeforeCloneReply = cloudInboxPulls;
    const cloneVoucher = fs.readFileSync(cloneSession.voucherFile, "utf8").trim();
    const cloneApi = createProxyServerApi({ proxyUrl: daemon.proxyUrl, voucher: cloneVoucher });
    await cloneApi.send({
      channel: "/.local/clones/#1",
      content: { text: "@Elwira#8700 all green" },
    } as never);
    await vi.waitFor(() => expect(mainSession.sentPrompts.some((p) => p.includes("all green"))).toBe(true));
    expect(cloudInboxPulls).toBe(pullsBeforeCloneReply);

    // Persist a marker file inside clone `.alook/` so we prove it survives reset/model_switch/agent:stop
    const cloneAlookMarker = path.join(cloneSession.workingDirectory, ".alook", "persisted.txt");
    fs.mkdirSync(path.dirname(cloneAlookMarker), { recursive: true });
    fs.writeFileSync(cloneAlookMarker, "clone-1-state", "utf8");

    // 1. Local `alook commit` (reset: true) preserves live clones untouched!
    const commitRes = await fetch(`${daemon.proxyUrl}/__alook/local/commit`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${mainVoucher}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify({ log: "memory reviewed", reset: true }),
    });
    expect(commitRes.status).toBe(200);
    await commitRes.text();
    await vi.waitFor(() => expect(mainSession.stopped).toBe(true));
    expect(cloneSession.stopped).toBe(false);
    const jsonlPath = path.join(tmpDir, "state", "local-clones", "bot-e2e.jsonl");
    const clonesJsonPath = path.join(tmpDir, "state", "local-clones", "bot-e2e.clones.json");
    expect(fs.existsSync(jsonlPath)).toBe(true);
    expect(fs.existsSync(clonesJsonPath)).toBe(true);
    expect(fs.readFileSync(cloneAlookMarker, "utf8")).toBe("clone-1-state");

    // 2. Re-wake main bot and run `agent:reset` -> live clone STILL untouched!
    wsRef.ws!.pushFrame({
      type: "agent:wake",
      agentId: "bot-e2e",
      launchId: "launch-main-2",
      config: makeRuntimeConfig({ runtime: "codex", model: { kind: "named", name: "gpt-5" } }),
      unreadNotice: { channel: "/demo#1234/general", latestSeq: 2 },
    });
    await vi.waitFor(() => expect(sessions.length).toBe(3));
    const mainSession2 = sessions[2]!;
    wsRef.ws!.pushFrame({
      type: "agent:reset",
      agentId: "bot-e2e",
      launchId: "launch-main-reset",
      config: makeRuntimeConfig({ runtime: "codex", model: { kind: "named", name: "gpt-5" } }),
    });
    await vi.waitFor(() => expect(mainSession2.stopped).toBe(true));
    await vi.waitFor(() => expect(sessions.length).toBe(4));
    expect(cloneSession.stopped).toBe(false);

    // 3. Same-backend `agent:model_switch` hibernates live clone (old CLI stopped, handle + .alook/ preserved)
    //    and next wake lazily --resumes on the new model; newly created clones also inherit the new model!
    wsRef.ws!.pushFrame({
      type: "agent:model_switch",
      agentId: "bot-e2e",
      launchId: "launch-main-3",
      config: makeRuntimeConfig({
        runtime: "codex",
        model: { kind: "named", name: "gpt-5.4" },
        runtimeConfigRevision: 2,
      }),
    });
    await vi.waitFor(() => expect(cloneSession.stopped).toBe(true));
    await vi.waitFor(() => expect(sessions.length).toBe(5));
    expect(fs.readFileSync(cloneAlookMarker, "utf8")).toBe("clone-1-state");
    const mainVoucher3 = fs.readFileSync(sessions[4]!.voucherFile, "utf8").trim();
    const mainApi3 = createProxyServerApi({ proxyUrl: daemon.proxyUrl, voucher: mainVoucher3 });
    const membersAfterModelSwitch = await mainApi3.channelMember({ channel: "/.local/clones" });
    expect(privateMembers(membersAfterModelSwitch).some((m) => m.handle === cloneHandle)).toBe(true);

    // Main's idle local wake already auto-acked, so wake hibernated clone1 directly -> resumes with gpt-5.4!
    expect(/\[ack:(l[0-9a-f]{3})\]/.exec(mainSession.sentPrompts.at(-1)!)).toBeNull();
    await mainApi3.send({
      channel: "/.local/clones/#1",
      content: { text: `@${cloneHandle} resume on gpt-5.4` },
    } as never);
    await vi.waitFor(() => expect(sessions.length).toBe(6));
    const resumedSameBackend = sessions[5]!;
    expect(resumedSameBackend.isClone).toBe(true);
    expect(resumedSameBackend.requestedBackend).toBe("codex");
    expect(resumedSameBackend.requestedModel).toBe("gpt-5.4");
    expect(resumedSameBackend.requestedResumeSessionId).toBe(`bs-${cloneSession.id}`);
    await vi.waitFor(() => expect(resumedSameBackend.sentPrompts.some((p) => p.includes("resume on gpt-5.4"))).toBe(true));

    // New clone created after model_switch also inherits gpt-5.4
    const c2Res = await fetch(`${daemon.proxyUrl}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher3}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "After model switch" }),
    });
    expect(c2Res.status).toBe(200);
    const { handle: clone2Handle } = (await c2Res.json()) as { handle: string };
    await vi.waitFor(() => expect(sessions.length).toBe(7));
    const cloneSession2 = sessions[6]!;
    expect(cloneSession2.isClone).toBe(true);
    expect(cloneSession2.requestedBackend).toBe("codex");
    expect(cloneSession2.requestedModel).toBe("gpt-5.4");

    // 3b. Cross-backend `agent:model_switch` (codex -> claude) hibernates live clones and wakes fresh on new backend!
    wsRef.ws!.pushFrame({
      type: "agent:model_switch",
      agentId: "bot-e2e",
      launchId: "launch-main-4",
      config: makeRuntimeConfig({
        runtime: "claude",
        model: { kind: "named", name: "claude-sonnet-4-6" },
        runtimeConfigRevision: 3,
      }),
    });
    await vi.waitFor(() => expect(resumedSameBackend.stopped).toBe(true));
    await vi.waitFor(() => expect(cloneSession2.stopped).toBe(true));
    await vi.waitFor(() => expect(sessions.length).toBe(8));
    const mainVoucher4 = fs.readFileSync(sessions[7]!.voucherFile, "utf8").trim();
    const mainApi4 = createProxyServerApi({ proxyUrl: daemon.proxyUrl, voucher: mainVoucher4 });
    await mainApi4.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${cloneHandle} wake on claude` },
    });
    await vi.waitFor(() => expect(sessions.length).toBe(9));
    const wokeCrossBackend = sessions[8]!;
    expect(wokeCrossBackend.isClone).toBe(true);
    expect(wokeCrossBackend.requestedBackend).toBe("claude");
    expect(wokeCrossBackend.requestedModel).toBe("claude-sonnet-4-6");
    expect(wokeCrossBackend.requestedResumeSessionId).toBeUndefined();
    await vi.waitFor(() => expect(wokeCrossBackend.sentPrompts.some((p) => p.includes("wake on claude"))).toBe(true));

    // 3c. `agent:runtime_config_update` (rev 4, claude-opus-4-6) also hibernates live clone and resumes on new model!
    wsRef.ws!.pushFrame({
      type: "agent:runtime_config_update",
      agentId: "bot-e2e",
      config: makeRuntimeConfig({
        runtime: "claude",
        model: { kind: "named", name: "claude-opus-4-6" },
        runtimeConfigRevision: 4,
      }),
    });
    await vi.waitFor(() => expect(wokeCrossBackend.stopped).toBe(true));
    await mainApi4.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${cloneHandle} wake on opus` },
    });
    await vi.waitFor(() => expect(sessions.length).toBe(10));
    const resumedAfterConfigUpdate = sessions[9]!;
    expect(resumedAfterConfigUpdate.isClone).toBe(true);
    expect(resumedAfterConfigUpdate.requestedBackend).toBe("claude");
    expect(resumedAfterConfigUpdate.requestedModel).toBe("claude-opus-4-6");
    expect(resumedAfterConfigUpdate.requestedResumeSessionId).toBe(`bs-${wokeCrossBackend.id}`);
    await vi.waitFor(() => expect(resumedAfterConfigUpdate.sentPrompts.some((p) => p.includes("wake on opus"))).toBe(true));

    // 4. `agent:stop` hibernates live clones (stops CLI sessions, preserves handles, .clones.json, .alook/ for lazy --resume!)
    wsRef.ws!.pushFrame({ type: "agent:stop", agentId: "bot-e2e" });
    await vi.waitFor(() => expect(resumedAfterConfigUpdate.stopped).toBe(true));
    expect(fs.existsSync(jsonlPath)).toBe(true);
    expect(fs.existsSync(clonesJsonPath)).toBe(true);
    expect(fs.readFileSync(cloneAlookMarker, "utf8")).toBe("clone-1-state");

    // Re-wake main bot after pause: both handles remain in members, and messaging clone1 lazy-resumes its session!
    wsRef.ws!.pushFrame({
      type: "agent:wake",
      agentId: "bot-e2e",
      launchId: "launch-main-5",
      config: makeRuntimeConfig({
        runtime: "claude",
        model: { kind: "named", name: "claude-opus-4-6" },
        runtimeConfigRevision: 4,
      }),
      unreadNotice: { channel: "/demo#1234/general", latestSeq: 3 },
    });
    await vi.waitFor(() => expect(sessions.length).toBe(11));
    const mainVoucher5 = fs.readFileSync(sessions[10]!.voucherFile, "utf8").trim();
    const mainApi5 = createProxyServerApi({ proxyUrl: daemon.proxyUrl, voucher: mainVoucher5 });
    const membersAfterStop = await mainApi5.channelMember({ channel: "/.local/clones" });
    expect(privateMembers(membersAfterStop).some((m) => m.handle === cloneHandle)).toBe(true);
    expect(privateMembers(membersAfterStop).some((m) => m.handle === clone2Handle)).toBe(true);

    await mainApi5.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${cloneHandle} resume after agent:stop` },
    });
    await vi.waitFor(() => expect(sessions.length).toBe(12));
    const resumedClone1 = sessions[11]!;
    expect(resumedClone1.isClone).toBe(true);
    expect(resumedClone1.requestedResumeSessionId).toBe(`bs-${resumedAfterConfigUpdate.id}`);
    await vi.waitFor(() => expect(resumedClone1.sentPrompts.some((p) => p.includes("resume after agent:stop"))).toBe(true));

    // 5. `bot:removed` permanently wipes live & hibernated clones, JSONL, .clones.json, and workspace dir
    const agentWorkspaceDir = cloneAgentWorkspaceDir(path.join(tmpDir, "state", "local-clones", "workspaces"), "bot-e2e");
    expect(fs.existsSync(agentWorkspaceDir)).toBe(true);
    wsRef.ws!.pushFrame({ type: "bot:removed", botId: "bot-e2e" });
    await vi.waitFor(() => expect(resumedClone1.stopped).toBe(true));
    await vi.waitFor(() => expect(fs.existsSync(jsonlPath)).toBe(false));
    await vi.waitFor(() => expect(fs.existsSync(clonesJsonPath)).toBe(false));
    await vi.waitFor(() => expect(fs.existsSync(agentWorkspaceDir)).toBe(false));
  });
});

class ManualDaemonSession {
  readonly sentPrompts: string[] = [];
  stopped = false;
  private eventsQueue: Array<Record<string, unknown>> = [];
  private wakeWaiter: (() => void) | null = null;
  private closedResolve!: (res: unknown) => void;
  readonly closed: Promise<unknown>;
  readonly sessionInstanceId: string;
  private isClosed = false;
  private activeTurn: { turnId: string; commandIds: string[] } | null = null;
  private pendingTurnStart: (() => void) | null = null;
  onStopHook?: () => void;
  onStartReject?: () => { status: "rejected"; reason: string; error?: { code: string; message: string } } | null;

  constructor(
    readonly id: string,
    readonly workingDirectory: string,
    readonly voucherFile: string,
    readonly isClone: boolean,
    readonly requestedResumeSessionId?: string,
    readonly requestedBackend?: string,
    readonly requestedModel?: string,
  ) {
    this.sessionInstanceId = `si-manual-${id}`;
    this.closed = new Promise((r) => { this.closedResolve = r; });
  }

  private async *iterateEvents() {
    while (!this.isClosed || this.eventsQueue.length > 0) {
      if (this.eventsQueue.length === 0) {
        await new Promise<void>((r) => { this.wakeWaiter = r; });
        continue;
      }
      yield this.eventsQueue.shift()!;
    }
  }

  get events() {
    return { [Symbol.asyncIterator]: () => this.iterateEvents() };
  }

  push(ev: Record<string, unknown>) {
    this.eventsQueue.push({ sessionInstanceId: this.sessionInstanceId, ...ev });
    this.wakeWaiter?.();
    this.wakeWaiter = null;
  }

  snapshot() {
    return {
      sessionInstanceId: this.sessionInstanceId,
      state: this.isClosed ? "closed" : this.activeTurn ? "working" : "idle",
      diagnostics: { deliveryPhase: "idle" },
    };
  }

  private flushPendingTurnStart() {
    this.pendingTurnStart?.();
  }

  async waitEventsDrained(): Promise<void> {
    await vi.waitFor(() => {
      expect(this.pendingTurnStart).toBeNull();
      expect(this.eventsQueue).toHaveLength(0);
      expect(this.wakeWaiter).not.toBeNull();
    });
    await new Promise<void>((r) => setImmediate(r));
  }

  async start(msg: { id: string; text: string }) {
    this.sentPrompts.push(msg.text);
    const rejected = this.onStartReject?.();
    if (rejected) {
      if (!this.isClosed) {
        this.isClosed = true;
        const result = { outcome: "failed_to_start", requested: false, error: rejected.error, cleanup: { status: "completed" } };
        this.push({ type: "session_failed", error: rejected.error ?? { code: rejected.reason, message: rejected.reason } });
        this.push({ type: "session_closed", result });
        this.closedResolve(result);
      }
      return rejected;
    }
    const turnId = `mt-${this.sentPrompts.length}`;
    this.activeTurn = { turnId, commandIds: [msg.id] };
    const emitStart = () => {
      if (this.pendingTurnStart !== emitStart) return;
      this.pendingTurnStart = null;
      this.push({ type: "session_started", backendSessionId: `bs-${this.id}` });
      this.push({ type: "turn_started", turnId, commandIds: [msg.id] });
    };
    this.pendingTurnStart = emitStart;
    queueMicrotask(emitStart);
    return { status: "accepted" };
  }

  async send(msg: { id: string; text: string }) {
    this.sentPrompts.push(msg.text);
    const turnId = `mt-${this.sentPrompts.length}`;
    this.activeTurn = { turnId, commandIds: [msg.id] };
    const emitStart = () => {
      if (this.pendingTurnStart !== emitStart) return;
      this.pendingTurnStart = null;
      this.push({ type: "turn_started", turnId, commandIds: [msg.id] });
    };
    this.pendingTurnStart = emitStart;
    queueMicrotask(emitStart);
    return { status: "accepted" };
  }

  finishTurn() {
    const turn = this.activeTurn;
    if (!turn) throw new Error(`No active turn on ${this.id}`);
    this.flushPendingTurnStart();
    this.activeTurn = null;
    this.push({
      type: "turn_completed",
      turnId: turn.turnId,
      commandIds: turn.commandIds,
      result: { outcome: "completed" },
    });
  }

  crash(reason = "unexpected_exit") {
    this.pendingTurnStart = null;
    this.activeTurn = null;
    if (!this.isClosed) {
      this.isClosed = true;
      const result = { outcome: "crashed", requested: false, exitCode: 1, signal: null, cleanup: { status: "completed" } };
      this.push({ type: "session_failed", error: { code: reason, message: reason } });
      this.push({ type: "session_closed", result });
      this.closedResolve(result);
    }
  }

  async stop() {
    this.stopped = true;
    this.pendingTurnStart = null;
    this.activeTurn = null;
    if (!this.isClosed) {
      this.onStopHook?.();
      this.isClosed = true;
      const result = { outcome: "stopped", requested: true, cleanup: { status: "completed" } };
      this.push({ type: "session_closed", result });
      this.closedResolve(result);
    }
    return { status: "stopped" };
  }
}

async function setupManualCloneDaemon(options?: {
  statusFilePath?: string;
  runtime?: string;
  modelName?: string;
  tmpDir?: string;
  cloneIdleTimeoutMs?: number;
  cloneSoftDeleteTtlMs?: number;
  cloneSoftDeleteGcIntervalMs?: number;
  runtimeReport?: CreateDaemonOptions["runtimeReport"];
  providerQuotaReader?: CreateDaemonOptions["providerQuotaReader"];
  parentWakeConfig?: ReturnType<typeof makeRuntimeConfig>;
  getFollows?: () => Record<string, DaemonFollowedChannelEntry[]>;
  getMarkedBotIds?: () => string[];
  channelFollowClock?: CreateDaemonOptions["channelFollowClock"];
  beforeSessionOpen?: (args: { runtimeConfig?: ReturnType<typeof makeRuntimeConfig> }) => void;
  onSessionCreated?: (info: { session: ManualDaemonSession; handle?: string; runtimeConfig?: ReturnType<typeof makeRuntimeConfig> }) => void;
  onCloneSessionCreated?: (session: ManualDaemonSession) => void;
}) {
  const tmpDir = options?.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "alook-clones-merged-"));
  const ownTmpDir = options?.tmpDir === undefined;
  const statusFilePath = options?.statusFilePath ?? path.join(tmpDir, "status.json");
  const runtime = options?.runtime ?? "codex-cli";
  const modelName = options?.modelName ?? "gpt-5";
  const sockets: FakeWs[] = [];
  const sessions: ManualDaemonSession[] = [];
  let cloudPulls = 0;
  let followFetches = 0;
  let resyncWakesCalls = 0;

  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === "/api/community/daemon/bots") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        bots: [{
          id: "bot-parent",
          name: "HelperBot",
          discriminator: "0001",
          description: "Parent bot",
          ownerName: "owner",
          ownerDiscriminator: "0001",
          runtime,
          modelName,
        }],
      }));
      return;
    }
    if (req.url === "/api/community/daemon/enroll-agent") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ runnerKey: "rk_parent" }));
      return;
    }
    if (req.url === "/api/community/users/me/inbox/pull") {
      cloudPulls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        messages: [{
          seq: `#${cloudPulls}`,
          channel: "/demo#1234/general",
          sender: "@owner#0001",
          content: { text: `cloud-msg-${cloudPulls}` },
          time: new Date().toISOString(),
        }],
        hasMore: false,
        acked: 0,
        pulledAt: new Date().toISOString(),
        failed: [],
      }));
      return;
    }
    if (req.url?.startsWith("/api/community/daemon/follow")) {
      followFetches += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ follows: options?.getFollows ? options.getFollows() : {} }));
      return;
    }
    if (req.url === "/api/community/daemon/resync-wakes") {
      resyncWakesCalls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ attempted: 0, markedBotIds: options?.getMarkedBotIds ? options.getMarkedBotIds() : [] }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  let seq = 0;
  const sessionFactory: SessionFactory = async ({ ctx, runtimeConfig }) => {
    options?.beforeSessionOpen?.({ runtimeConfig });
    fs.mkdirSync(ctx.workingDirectory, { recursive: true });
    const preMinted = ctx.credentialProxy?.preMintedVoucher;
    const voucherFile = preMinted
      ? preMinted.voucherFile
      : ctx.credentialProxy!.broker.mint(
          ctx.agentId,
          ctx.launchId ?? `l-${seq}`,
          ctx.credentialProxy!.capabilities,
          ctx.credentialProxy!.runnerKey,
        ).voucherFile;
    const activeCfg = runtimeConfig ?? ctx.config.runtimeConfig;
    const s = new ManualDaemonSession(
      `ms-${++seq}`,
      ctx.workingDirectory,
      voucherFile,
      Boolean(preMinted?.clone),
      ctx.config.sessionId,
      activeCfg?.runtime,
      activeCfg?.model?.kind === "named" ? activeCfg.model.name : undefined,
    );
    options?.onSessionCreated?.({ session: s, handle: preMinted?.clone?.cloneHandle, runtimeConfig: activeCfg });
    if (preMinted?.clone) options?.onCloneSessionCreated?.(s);
    sessions.push(s);
    return s as unknown as DaemonAgentSession;
  };

  const workdirs = path.join(tmpDir, "workdirs");
  const daemon = await createDaemon({
    machineKey: "cmk_merged",
    serverUrl: `http://127.0.0.1:${port}`,
    serverWsUrl: `ws://127.0.0.1:${port}/ws`,
    workingDirectoryBase: workdirs,
    fsmTraceDir: path.join(tmpDir, "state"),
    statusFilePath,
    ...(options?.cloneIdleTimeoutMs !== undefined ? { cloneIdleTimeoutMs: options.cloneIdleTimeoutMs } : {}),
    ...(options?.cloneSoftDeleteTtlMs !== undefined ? { cloneSoftDeleteTtlMs: options.cloneSoftDeleteTtlMs } : {}),
    ...(options?.cloneSoftDeleteGcIntervalMs !== undefined ? { cloneSoftDeleteGcIntervalMs: options.cloneSoftDeleteGcIntervalMs } : {}),
    ...(options?.channelFollowClock ? { channelFollowClock: options.channelFollowClock } : {}),
    ...(options?.providerQuotaReader ? { providerQuotaReader: options.providerQuotaReader } : {}),
    capabilities: ["read", "send", "attach", "server", "friend", "profile"],
    runtimeReport: options?.runtimeReport ?? [
      { id: runtime, version: "1.0", status: "healthy" },
      ...(runtime === "claude" ? [] : [{ id: "claude", version: "1.0", status: "healthy" as const }]),
    ],
    driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? runtime } as never),
    sessionFactory,
    webSocketFactory: () => {
      const ws = new FakeWs();
      sockets.push(ws);
      return ws;
    },
  });

  cleanups.push(async () => {
    await daemon.stop();
    await new Promise<void>((r) => server.close(() => r()));
    if (ownTmpDir) {
      cleanupCloneWorkspace(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(1));
  const currentWs = () => sockets.at(-1)!;
  const activityFrames = (ws = currentWs()) =>
    (ws.sent as Array<{ type?: string; agentId?: string; state?: string; dailyUsage?: Array<{ botId: string; day: string; metrics: { input: number | null; output: number | null; cache: number | null; activeMs?: number | null }; breakdowns?: Array<{ backendId: string; model: string | null; metrics: { input: number | null; output: number | null; cache: number | null } }> }> }>)
      .filter((f) => f.type === "agent_activity" && f.agentId === "bot-parent");

  // Wake parent once so it enrolls and starts
  currentWs().pushFrame({
    type: "agent:wake",
    agentId: "bot-parent",
    launchId: "launch-parent-1",
    config: options?.parentWakeConfig ?? makeRuntimeConfig({ runtime, model: { kind: "named", name: modelName } }),
    unreadNotice: { channel: "/demo#1234/general", latestSeq: 1 },
  });
  await vi.waitFor(() => expect(sessions.length).toBe(1));
  const parentSession = sessions[0]!;
  await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));

  const parentVoucher = fs.readFileSync(parentSession.voucherFile, "utf8").trim();
  const parentApi = createProxyServerApi({ proxyUrl: daemon.proxyUrl, voucher: parentVoucher });

  const createClone = async (purpose: string, extra?: { backend?: string; model?: string }) => {
    const beforeLen = sessions.length;
    const res = await fetch(`${daemon.proxyUrl}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${parentVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose, ...extra }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handle: string; backend: string | null; model: string | null };
    await vi.waitFor(() => expect(sessions.length).toBe(beforeLen + 1));
    return { ...body, session: sessions.at(-1)! };
  };

  const deleteClone = async (handle: string) => {
    const res = await fetch(`${daemon.proxyUrl}/__alook/local/clones/${encodeURIComponent(handle)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${parentVoucher}` },
    });
    expect(res.status).toBe(200);
  };

  return {
    tmpDir,
    workdirs,
    statusFilePath,
    daemon,
    sockets,
    currentWs,
    sessions,
    parentSession,
    parentVoucher,
    parentApi,
    activityFrames,
    createClone,
    deleteClone,
    getFollowFetches: () => followFetches,
    getResyncWakesCalls: () => resyncWakesCalls,
  };
}

describe("createDaemon — merge local clones working status and token usage into parent bot", () => {
  it("merges working status across parent + multiple clones, preserves cloud wake while parent is idle, and resyncs running on reconnect", async () => {
    const env = await setupManualCloneDaemon();
    const { parentSession, parentApi, activityFrames, createClone, currentWs, sockets } = env;

    // 1. Parent finishes -> transitions to idle
    parentSession.finishTurn();
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));

    // 2. Parent idle + clone 1 working -> parent reported as running
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Task 1 root" } });
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Task 2 root" } });
    const c1 = await createClone("Worker 1");
    const c2 = await createClone("Worker 2");
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${c1.handle} start task 1` },
    });
    await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));

    // Verify WS reconnect resyncs parent as running while only clone 1 is working
    const prevSocketCount = sockets.length;
    currentWs().close();
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(prevSocketCount), { timeout: 4_000 });
    const reconnectedWs = currentWs();
    await vi.waitFor(() => {
      const latestReady = (reconnectedWs.sent as Array<{ type?: string; runningAgents?: string[] }>)
        .filter((f) => f.type === "ready")
        .at(-1);
      expect(latestReady?.runningAgents).toContain("bot-parent");
      const resynced = activityFrames(reconnectedWs);
      expect(resynced.some((f) => f.state === "running")).toBe(true);
    }, { timeout: 4_000 });

    // 3. Parent idle + clone 1 & clone 2 working -> clone 1 finishes -> STILL running -> clone 2 finishes -> idle
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#2", content: { text: `@${c2.handle} start task 2` },
    });
    await vi.waitFor(() => expect(c2.session.sentPrompts).toHaveLength(1));

    const framesBeforeC1Done = activityFrames(reconnectedWs).length;
    c1.session.finishTurn();
    await c1.session.waitEventsDrained();
    expect(activityFrames(reconnectedWs).slice(framesBeforeC1Done).some((f) => f.state === "idle")).toBe(false);

    c2.session.finishTurn();
    await vi.waitFor(() => expect(activityFrames(reconnectedWs).at(-1)?.state).toBe("idle"));

    // 4. Parent idle + clone 1 working -> cloud agent:wake STILL wakes idle parent immediately (WakeCoordinator stays parent-only)
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${c1.handle} overlap work` },
    });
    await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(2));
    await vi.waitFor(() => expect(activityFrames(reconnectedWs).at(-1)?.state).toBe("running"));

    const parentPromptsBeforeWake = parentSession.sentPrompts.length;
    reconnectedWs.pushFrame({
      type: "agent:wake",
      agentId: "bot-parent",
      launchId: "launch-parent-2",
      config: makeRuntimeConfig({ runtime: "codex-cli", model: { kind: "named", name: "gpt-5" } }),
      unreadNotice: { channel: "/demo#1234/general", latestSeq: 2 },
    });
    await vi.waitFor(() => expect(parentSession.sentPrompts.length).toBe(parentPromptsBeforeWake + 1));

    // 5. Parent working + clone 1 working -> parent finishes first -> STILL running -> clone 1 finishes -> idle
    const framesBeforeParentDone = activityFrames(reconnectedWs).length;
    parentSession.finishTurn();
    await parentSession.waitEventsDrained();
    expect(activityFrames(reconnectedWs).slice(framesBeforeParentDone).some((f) => f.state === "idle")).toBe(false);

    c1.session.finishTurn();
    await vi.waitFor(() => expect(activityFrames(reconnectedWs).at(-1)?.state).toBe("idle"));

    // 6. Parent working + clone 1 working -> clone 1 finishes first -> STILL running -> parent finishes -> idle
    reconnectedWs.pushFrame({
      type: "agent:wake",
      agentId: "bot-parent",
      launchId: "launch-parent-3",
      config: makeRuntimeConfig({ runtime: "codex-cli", model: { kind: "named", name: "gpt-5" } }),
      unreadNotice: { channel: "/demo#1234/general", latestSeq: 3 },
    });
    await vi.waitFor(() => expect(parentSession.sentPrompts.length).toBe(parentPromptsBeforeWake + 2));
    await vi.waitFor(() => expect(activityFrames(reconnectedWs).at(-1)?.state).toBe("running"));

    await parentApi.send({ agentId: "", channel: "/.local/clones/#1", content: { text: `@${c1.handle} third work` } });
    await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(3));

    const framesBeforeCloneFirstDone = activityFrames(reconnectedWs).length;
    c1.session.finishTurn();
    await c1.session.waitEventsDrained();
    expect(activityFrames(reconnectedWs).slice(framesBeforeCloneFirstDone).some((f) => f.state === "idle")).toBe(false);

    parentSession.finishTurn();
    await vi.waitFor(() => expect(activityFrames(reconnectedWs).at(-1)?.state).toBe("idle"));

    // Verify WS reconnect once parent & all clones are idle omits idle resident parent from ready.runningAgents
    const socketCountAfterIdle = sockets.length;
    currentWs().close();
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(socketCountAfterIdle), { timeout: 4_000 });
    const idleReconnectedWs = currentWs();
    await vi.waitFor(() => {
      const readyAfterIdle = (idleReconnectedWs.sent as Array<{ type?: string; runningAgents?: string[] }>)
        .filter((f) => f.type === "ready")
        .at(-1);
      expect(readyAfterIdle).toBeDefined();
      expect(readyAfterIdle?.runningAgents).not.toContain("bot-parent");
    }, { timeout: 4_000 });
  });

  it("returns parent cleanly to idle when a working clone is deleted, crashed, or stopped via agent:stop", async () => {
    const env = await setupManualCloneDaemon();
    const { parentSession, parentApi, activityFrames, createClone, deleteClone, currentWs } = env;

    parentSession.finishTurn();
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Teardown root" } });

    // Case A: working clone deleted explicitly
    const cDel = await createClone("Delete while busy");
    await parentApi.send({ agentId: "", channel: "/.local/clones/#1", content: { text: `@${cDel.handle} run` } });
    await vi.waitFor(() => expect(cDel.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));
    await deleteClone(cDel.handle);
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));

    // Case B: working clone crashes unexpectedly -> parent receives crash notice, finishes turn, returns cleanly to idle
    const cCrash = await createClone("Crash while busy");
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${cCrash.handle} crash test` },
    });
    await vi.waitFor(() => expect(cCrash.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));
    const parentPromptsBeforeCrash = parentSession.sentPrompts.length;
    cCrash.session.crash("segfault");
    await vi.waitFor(() => expect(parentSession.sentPrompts.length).toBe(parentPromptsBeforeCrash + 1));
    parentSession.finishTurn();
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));

    // Case C: working clone hibernated via agent:stop -> parent returns cleanly to idle while clone handle stays preserved
    const cStop = await createClone("Stop while busy");
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${cStop.handle} stop test` },
    });
    await vi.waitFor(() => expect(cStop.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));
    currentWs().pushFrame({ type: "agent:stop", agentId: "bot-parent" });
    await vi.waitFor(() => expect(cStop.session.stopped).toBe(true));
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));
    const membersAfterStop = await parentApi.channelMember({ channel: "/.local/clones" });
    expect(privateMembers(membersAfterStop).some((m) => m.handle === cStop.handle)).toBe(true);
  });

  it("aggregates clone token usage with model attribution, identity dedup, and terminal delete/shutdown draining into parent bot", async () => {
    const env = await setupManualCloneDaemon();
    const { parentSession, parentApi, activityFrames, createClone, deleteClone, tmpDir, daemon } = env;

    // Parent emits token usage during its own turn with shared identity source + index 0
    const occurredAt = new Date().toISOString();
    const sharedIdentity = { source: "native:shared", index: 0, occurredAt };
    parentSession.push({
      type: "token_usage",
      source: "codex_parent",
      model: "gpt-5",
      usage: { input: 50, output: 10, cache: 5 },
      identity: sharedIdentity,
    });

    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Usage root 1" } });
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Usage root 2" } });
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Usage root 3" } });
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Usage root 4" } });
    const c1 = await createClone("Usage worker 1");
    const c2 = await createClone("Usage worker 2");
    await parentApi.send({ agentId: "", channel: "/.local/clones/#1", content: { text: `@${c1.handle} compute A` } });
    await parentApi.send({ agentId: "", channel: "/.local/clones/#2", content: { text: `@${c2.handle} compute B` } });
    await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(c2.session.sentPrompts).toHaveLength(1));

    // Parent finishes while clones are still working -> no idle frame yet
    parentSession.finishTurn();

    // Clone 1 observes a runtime model and emits usage with the SAME raw identity source + index 0 as parent
    // (`clone:${handle}:` prefix must prevent collision with parent and sibling clones).
    c1.session.push({
      type: "model_observed",
      observation: { model: "gpt-5.4", source: "response" },
      attribution: { scope: "root" },
    });
    c1.session.push({
      type: "token_usage",
      source: "codex_clone_1",
      usage: { input: 100, output: 20, cache: 10 },
      identity: sharedIdentity,
    });
    c1.session.finishTurn();

    // Clone 2 also emits the SAME raw identity source + index 0 (distinct from parent and c1),
    // then replays the exact same identity on c2 (must deduplicate and not double-count).
    c2.session.push({
      type: "token_usage",
      source: "codex_clone_2",
      usage: { input: 200, output: 30, cache: 15 },
      byModel: [{ model: "gpt-5-mini", usage: { input: 200, output: 30, cache: 15 } }],
      identity: sharedIdentity,
    });
    c2.session.push({
      type: "token_usage",
      source: "codex_clone_2_replay",
      usage: { input: 200, output: 30, cache: 15 },
      byModel: [{ model: "gpt-5-mini", usage: { input: 200, output: 30, cache: 15 } }],
      identity: sharedIdentity,
    });

    await parentSession.waitEventsDrained();
    await c1.session.waitEventsDrained();
    await c2.session.waitEventsDrained();
    expect(activityFrames().some((f) => f.state === "idle")).toBe(false);

    // Clone 2 finishes -> parent transitions to idle with exact aggregated usage across parent + c1 + c2
    c2.session.finishTurn();
    await vi.waitFor(() => {
      const idle = activityFrames().filter((f) => f.state === "idle").at(-1);
      expect(idle?.dailyUsage?.at(-1)?.metrics).toMatchObject({
        input: 350,
        output: 60,
        cache: 30,
      });
    });

    const firstIdleSnapshot = activityFrames().filter((f) => f.state === "idle").at(-1)?.dailyUsage?.at(-1);
    expect(firstIdleSnapshot?.botId).toBe("bot-parent");
    expect(firstIdleSnapshot?.breakdowns).toEqual(expect.arrayContaining([
      expect.objectContaining({ backendId: "codex-cli", model: "gpt-5", metrics: expect.objectContaining({ input: 50, output: 10, cache: 5 }) }),
      expect.objectContaining({ backendId: "codex-cli", model: "gpt-5.4", metrics: expect.objectContaining({ input: 100, output: 20, cache: 10 }) }),
      expect.objectContaining({ backendId: "codex-cli", model: "gpt-5-mini", metrics: expect.objectContaining({ input: 200, output: 30, cache: 15 }) }),
    ]));

    // Clone 3 emits terminal token_usage during deleteClone -> attributed & uploaded to parent bot
    const c3 = await createClone("Terminal delete usage");
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#3", content: { text: `@${c3.handle} delete usage` },
    });
    await vi.waitFor(() => expect(c3.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));
    c3.session.onStopHook = () => {
      c3.session.push({
        type: "token_usage",
        source: "codex_clone_3_terminal",
        model: "gpt-5",
        usage: { input: 42, output: 8, cache: 2 },
      });
    };
    await deleteClone(c3.handle);
    await vi.waitFor(() => {
      const idle = activityFrames().filter((f) => f.state === "idle").at(-1);
      expect(idle?.dailyUsage?.at(-1)?.metrics).toMatchObject({
        input: 392,
        output: 68,
        cache: 32,
      });
    });

    // Clone 4 emits terminal token_usage during daemon.stop() -> persisted cleanly before sealAndDrain()
    const c4 = await createClone("Terminal shutdown usage");
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#4", content: { text: `@${c4.handle} shutdown usage` },
    });
    await vi.waitFor(() => expect(c4.session.sentPrompts).toHaveLength(1));
    c4.session.onStopHook = () => {
      c4.session.push({
        type: "token_usage",
        source: "codex_clone_4_shutdown",
        model: "gpt-5",
        usage: { input: 11, output: 3, cache: 0 },
      });
    };
    await daemon.stop();

    const usageFile = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "state", ".telemetry", "daily-token-usage.json"), "utf8"),
    ) as { bots: Record<string, Array<{ metrics: { input: number; output: number; cache: number } }>> };
    expect(usageFile.bots["bot-parent"]?.at(-1)?.metrics).toMatchObject({
      input: 403,
      output: 71,
      cache: 32,
    });
  });

  it("accumulates additive per-worker activeMs across parent + concurrent clones and syncs dailyUsage on turn completion while another clone stays running", async () => {
    let clockOffsetMs = 0;
    const realDateNow = Date.now.bind(Date);
    const realPerfNow = performance.now.bind(performance);
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + clockOffsetMs);
    const perfNowSpy = vi.spyOn(performance, "now").mockImplementation(() => realPerfNow() + clockOffsetMs);
    try {
      const env = await setupManualCloneDaemon();
      const { parentSession, parentApi, activityFrames, createClone } = env;

      await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Active time root 1" } });
      await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Active time root 2" } });
      const c1 = await createClone("Active worker 1");
      const c2 = await createClone("Active worker 2");

      await parentApi.send({ agentId: "", channel: "/.local/clones/#1", content: { text: `@${c1.handle} work A` } });
      await parentApi.send({ agentId: "", channel: "/.local/clones/#2", content: { text: `@${c2.handle} work B` } });
      await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(1));
      await vi.waitFor(() => expect(c2.session.sentPrompts).toHaveLength(1));

      // All three workers (parent + c1 + c2) run concurrently for 10s
      clockOffsetMs += 10_000;
      c1.session.finishTurn();

      // c1 finishing must immediately sync dailyUsage on a `running` frame (no idle wait)
      await vi.waitFor(() => {
        const runningWithUsage = activityFrames()
          .filter((f) => f.state === "running" && (f.dailyUsage?.at(-1)?.metrics.activeMs ?? 0) >= 10_000)
          .at(-1);
        expect(runningWithUsage).toBeDefined();
      });
      expect(activityFrames().some((f) => f.state === "idle")).toBe(false);

      // Parent + c2 continue concurrently for another 5s, then both finish
      clockOffsetMs += 5_000;
      parentSession.finishTurn();
      c2.session.finishTurn();

      await vi.waitFor(() => {
        const idle = activityFrames().filter((f) => f.state === "idle").at(-1);
        const totalActiveMs = idle?.dailyUsage?.at(-1)?.metrics.activeMs ?? 0;
        // Parent (15s) + c1 (10s) + c2 (15s) = 40s additive sum (vs 15s wall clock union)
        expect(totalActiveMs).toBeGreaterThanOrEqual(40_000);
        expect(totalActiveMs).toBeLessThan(45_000);
      });
    } finally {
      dateNowSpy.mockRestore();
      perfNowSpy.mockRestore();
    }
  });

  it("never resets parent tokenUsageAvailability when clones open, run, or complete", async () => {
    const env = await setupManualCloneDaemon({
      runtime: "agy",
      modelName: "gemini-2.5-pro",
      providerQuotaReader: async () => null,
    });
    const { parentSession, parentApi, activityFrames, createClone } = env;

    // Parent marks token usage unavailable for today
    parentSession.push({
      type: "token_usage_status",
      source: "agy.acp",
      status: "unavailable",
    });
    parentSession.finishTurn();
    await vi.waitFor(() => {
      const idle = activityFrames().filter((f) => f.state === "idle").at(-1);
      expect(idle?.dailyUsage?.at(-1)?.metrics).toMatchObject({
        input: null,
        output: null,
        cache: null,
      });
    });

    // Clone opens, runs a turn, and finishes -> must NOT clear parent's tokenUsageAvailability
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Availability root" } });
    const c1 = await createClone("Availability guard");
    await parentApi.send({ agentId: "", channel: "/.local/clones/#1", content: { text: `@${c1.handle} work` } });
    await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));

    const idleCountBefore = activityFrames().filter((f) => f.state === "idle").length;
    c1.session.finishTurn();
    await vi.waitFor(() => expect(activityFrames().filter((f) => f.state === "idle").length).toBeGreaterThan(idleCountBefore));

    expect(activityFrames().filter((f) => f.state === "idle").at(-1)?.dailyUsage?.at(-1)?.metrics).toMatchObject({
      input: null,
      output: null,
      cache: null,
    });
  });

  it("keeps ChannelFollowWatchdog paused and suppresses marked reconnect recovery across WS reconnect while a clone is working, then resumes normally once idle", async () => {
    let followNow = Date.parse("2026-12-12T12:00:00.000Z");
    const timers: Array<{ callback: () => void; delay: number; cancelled: boolean; fired: boolean }> = [];
    const activeTimers = () => timers.filter((t) => !t.cancelled && !t.fired);
    const follows: Record<string, DaemonFollowedChannelEntry[]> = {
      "bot-parent": [{
        channelId: "ch_watch_1",
        channel: "/demo#1234/watch",
        updatedAt: "2026-12-12T11:59:00.000Z",
      }],
    };
    let markedBotIds: string[] = [];

    const env = await setupManualCloneDaemon({
      getFollows: () => follows,
      getMarkedBotIds: () => markedBotIds,
      channelFollowClock: {
        now: () => followNow,
        setTimer: (callback, delay) => {
          const record = { callback, delay, cancelled: false, fired: false };
          timers.push(record);
          return record as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: (timer) => {
          const record = timers.find((t) => t === (timer as unknown));
          if (record) record.cancelled = true;
        },
      },
    });
    const {
      parentSession,
      parentApi,
      activityFrames,
      createClone,
      currentWs,
      sockets,
      getFollowFetches,
      getResyncWakesCalls,
    } = env;

    // 1. Parent finishes initial turn -> idle -> follow watchdog arms timer for followed channel
    parentSession.finishTurn();
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));
    await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));

    // 2. Parent delegates work to a clone while parent remains idle -> watchdog pauses timer
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Follow reconnect task" } });
    const c1 = await createClone("Follow reconnect worker");
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${c1.handle} work on watched channel` },
    });
    await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));
    expect(activeTimers()).toHaveLength(0);

    // 3. Simulate transient WS disconnect + reconnect while parent is idle and clone is still working
    markedBotIds = ["bot-parent"];
    const promptsBeforeReconnect = parentSession.sentPrompts.length;
    const followFetchesBefore = getFollowFetches();
    const resyncCallsBefore = getResyncWakesCalls();
    const socketsBefore = sockets.length;

    currentWs().close();
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(socketsBefore), { timeout: 4_000 });
    currentWs().pushFrame({ type: "pong" });
    await vi.waitFor(() => expect(getFollowFetches()).toBeGreaterThan(followFetchesBefore));
    await vi.waitFor(() => expect(getResyncWakesCalls()).toBeGreaterThan(resyncCallsBefore));
    await vi.waitFor(() => {
      expect(activityFrames(currentWs()).some((f) => f.state === "running")).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 50));

    // Advance follow clock well past 1m + 5m while clone is still working:
    // 0 active follow timers, 0 spurious idle reminders, and 0 spurious marked recovery messages.
    followNow += 10 * 60_000;
    expect(activeTimers()).toHaveLength(0);
    expect(parentSession.sentPrompts).toHaveLength(promptsBeforeReconnect);

    // 4. Finish clone -> parent returns to idle -> watchdog resumes and arms timer -> reminder fires normally
    c1.session.finishTurn();
    await vi.waitFor(() => expect(activityFrames(currentWs()).at(-1)?.state).toBe("idle"));
    await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));

    const nextTimer = activeTimers()[0]!;
    followNow += nextTimer.delay;
    nextTimer.fired = true;
    nextTimer.callback();

    await vi.waitFor(() => expect(parentSession.sentPrompts).toHaveLength(promptsBeforeReconnect + 1));
    expect(parentSession.sentPrompts.at(-1)).toContain("/demo#1234/watch");

    // 5. Once parent finishes the reminder turn and has 0 working clones, a subsequent WS reconnect
    //    delivers markedReconnectMessage normally (proving suppression above was strictly due to the working clone).
    parentSession.finishTurn();
    await vi.waitFor(() => expect(activityFrames(currentWs()).at(-1)?.state).toBe("idle"));
    const promptsBeforeIdleReconnect = parentSession.sentPrompts.length;
    const socketsBeforeSecondReconnect = sockets.length;
    currentWs().close();
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(socketsBeforeSecondReconnect), { timeout: 4_000 });
    await vi.waitFor(() => expect(parentSession.sentPrompts).toHaveLength(promptsBeforeIdleReconnect + 1));
    expect(parentSession.sentPrompts.at(-1)).toContain("[System Recovery]");
  });

  it("E2E: idle-hibernates clone, lazily --resumes via ctx.config.sessionId (with reset_required fallback), deletes hibernated handle, preserves hibernated clones across parent reset/model_switch, and wipes on bot:removed", async () => {
    const cloneSessions: ManualDaemonSession[] = [];
    let rejectNextResume = false;
    const env = await setupManualCloneDaemon({
      cloneIdleTimeoutMs: 60,
      onCloneSessionCreated: (s) => {
        cloneSessions.push(s);
        if (rejectNextResume && s.requestedResumeSessionId) {
          rejectNextResume = false;
          s.onStartReject = () => ({
            status: "rejected",
            reason: "runtime_unavailable",
            error: { code: "reset_required", message: "session expired" },
          });
        }
      },
    });
    const { daemon, parentSession, parentApi, parentVoucher, activityFrames, createClone, deleteClone } = env;

    parentSession.finishTurn();
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));

    // 1. Create clone and complete turn 1 -> externalSessionId (`bs-ms-2`) saved
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Hibernate E2E root" } });
    const c1 = await createClone("Hibernate E2E worker");
    await parentApi.send({ agentId: "", channel: "/.local/clones/#1", content: { text: `@${c1.handle} first pass` } });
    await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));
    const firstExternalId = `bs-${c1.session.id}`;
    c1.session.finishTurn();
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));

    // 2. Idle timeout stops the CLI session silently while keeping handle in /.local/clones members
    await vi.waitFor(() => expect(c1.session.stopped).toBe(true));
    const membersAfterHib = await parentApi.channelMember({ channel: "/.local/clones" });
    expect(privateMembers(membersAfterHib).some((m) => m.handle === c1.handle && m.online === true)).toBe(true);

    // 3. New @handle lazily wakes clone WITH ctx.config.sessionId === firstExternalId
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${c1.handle} second pass` },
    });
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(2));
    const resumed = cloneSessions[1]!;
    expect(resumed.requestedResumeSessionId).toBe(firstExternalId);
    await vi.waitFor(() => expect(resumed.sentPrompts).toHaveLength(1));
    expect(resumed.sentPrompts[0]).toContain("second pass");
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));
    const secondExternalId = `bs-${resumed.id}`;
    resumed.finishTurn();
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));
    await vi.waitFor(() => expect(resumed.stopped).toBe(true));

    // 4. Stale resume returning reset_required falls back cleanly to a fresh session without losing message
    rejectNextResume = true;
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${c1.handle} fallback pass` },
    });
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(4));
    expect(cloneSessions[2]!.requestedResumeSessionId).toBe(secondExternalId);
    expect(cloneSessions[3]!.requestedResumeSessionId).toBeUndefined();
    await vi.waitFor(() => expect(cloneSessions[3]!.sentPrompts).toHaveLength(1));
    expect(cloneSessions[3]!.sentPrompts[0]).toContain("fallback pass");
    cloneSessions[3]!.finishTurn();
    await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("idle"));
    await vi.waitFor(() => expect(cloneSessions[3]!.stopped).toBe(true));

    // 5. Explicit DELETE on hibernated clone succeeds and removes it from members
    await deleteClone(c1.handle);
    const membersAfterDelete = await parentApi.channelMember({ channel: "/.local/clones" });
    expect(privateMembers(membersAfterDelete).some((m) => m.handle === c1.handle)).toBe(false);

    // 6. Parent commit(reset: true) preserves hibernated clones intact (and they can still lazy-resume!)
    const c2 = await createClone("Hibernated before reset");
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${c2.handle} before reset` },
    });
    await vi.waitFor(() => expect(c2.session.sentPrompts).toHaveLength(1));
    const c2ExternalId = `bs-${c2.session.id}`;
    c2.session.finishTurn();
    await vi.waitFor(() => expect(c2.session.stopped).toBe(true));
    const beforeResetMembers = await parentApi.channelMember({ channel: "/.local/clones" });
    expect(privateMembers(beforeResetMembers).some((m) => m.handle === c2.handle)).toBe(true);

    const commitRes = await fetch(`${daemon.proxyUrl}/__alook/local/commit`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${parentVoucher}`,
        "content-type": "application/json",
        connection: "close",
      },
      body: JSON.stringify({ log: "reset preserves hibernated clones", reset: true }),
    });
    expect(commitRes.status).toBe(200);
    await commitRes.text();
    await vi.waitFor(() => expect(parentSession.stopped).toBe(true));
    const afterReset = await parentApi.channelMember({ channel: "/.local/clones" });
    expect(privateMembers(afterReset).some((m) => m.handle === c2.handle)).toBe(true);

    // Hibernated clone c2 still lazy-resumes after parent commit(reset: true)!
    const countBeforeResume = cloneSessions.length;
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${c2.handle} after reset` },
    });
    await vi.waitFor(() => expect(cloneSessions.length).toBe(countBeforeResume + 1));
    expect(cloneSessions.at(-1)!.requestedResumeSessionId).toBe(c2ExternalId);
    await vi.waitFor(() => expect(cloneSessions.at(-1)!.sentPrompts).toHaveLength(1));
    cloneSessions.at(-1)!.finishTurn();
  });

  it("P2-3(b): parent idle_stop and reset preserve both hibernated and live clones; onBotCommand(model_switch|stop) hibernates live clones for lazy --resume; onBotCommand(removed) wipes everything", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-parent-idle-stop-"));
    cleanups.push(() => {
      cleanupCloneWorkspace(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const mainDir = path.join(tmpDir, "main");
    fs.mkdirSync(mainDir, { recursive: true });
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const parentSessions: ManualDaemonSession[] = [];
    const cloneSessions: ManualDaemonSession[] = [];
    let seq = 0;

    const sessionFactory: SessionFactory = async ({ ctx }) => {
      fs.mkdirSync(ctx.workingDirectory, { recursive: true });
      const preMinted = ctx.credentialProxy?.preMintedVoucher;
      const voucherFile = preMinted
        ? preMinted.voucherFile
        : broker.mint(ctx.agentId, ctx.launchId ?? `l-${seq}`, ["read", "send"], "rk_parent").voucherFile;
      const s = new ManualDaemonSession(
        `idle-${++seq}`,
        ctx.workingDirectory,
        voucherFile,
        Boolean(preMinted?.clone),
        ctx.config.sessionId,
      );
      if (preMinted?.clone) cloneSessions.push(s);
      else parentSessions.push(s);
      return s as unknown as DaemonAgentSession;
    };

    let manager!: AgentProcessManager;
    const noopLog = {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
      child: () => noopLog,
    };

    const daemonLocalClones = createDaemonLocalCloneRuntime({
      stateRootDir: tmpDir,
      broker,
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: () => mainDir,
      daemonSessionFactory: sessionFactory,
      getBot: () => ({
        name: "HelperBot",
        discriminator: "0001",
        runtime: "codex-cli",
        modelName: "gpt-5",
      }),
      getEnrolledKey: () => "rk_parent",
      deliverLocalMessage: async (agentId, msg) => manager.deliver(agentId, msg),
      getManager: () => manager,
      idleTimeoutMs: 40,
      log: noopLog as never,
    });
    const localClones = daemonLocalClones.runtime;

    manager = new AgentProcessManager({
      sessionFactory,
      driverFor: () => ({ id: "codex-cli" } as never),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: mainDir,
        standingPrompt: "Parent bot",
        prompt: "",
        config: { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) },
      }),
      idleTimeoutMs: 60,
      tickIntervalMs: 15,
      logger: noopLog as never,
    });
    manager.start();
    cleanups.push(async () => {
      await localClones.closeAll();
      await manager.stopAll();
    });

    // 1. Register & wake parent bot and complete its turn so parent becomes idle-eligible
    manager.register("bot-parent");
    manager.deliver("bot-parent", { id: "m-parent-1", text: "boot parent" });
    await vi.waitFor(() => expect(parentSessions).toHaveLength(1));
    await vi.waitFor(() => expect(parentSessions[0]!.sentPrompts).toHaveLength(1));
    parentSessions[0]!.finishTurn();

    // 2. Spawn Clone A -> run 1 turn in thread #1 -> let Clone A idle-hibernate with saved externalSessionId + .alook/ file
    localClones.sendMessage("bot-parent", { isMain: true }, { threadSeq: null, text: "Thread A root" });
    localClones.sendMessage("bot-parent", { isMain: true }, { threadSeq: null, text: "Thread B root" });
    const cA = await localClones.createClone("bot-parent", "Hibernated clone");
    const cADir = cloneWorkspaceDir(path.join(tmpDir, "local-clones", "workspaces"), "bot-parent", cA.handle);
    const cAStateFile = path.join(cADir, ".alook", "pi-durable", "state.sqlite");
    fs.mkdirSync(path.dirname(cAStateFile), { recursive: true });
    fs.writeFileSync(cAStateFile, "persisted-clone-a", "utf8");

    localClones.sendMessage("bot-parent", { isMain: true }, { threadSeq: 1, text: `@${cA.handle} task A1` });
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(1));
    await vi.waitFor(() => expect(cloneSessions[0]!.sentPrompts).toHaveLength(1));
    const cASessionId = `bs-${cloneSessions[0]!.id}`;
    cloneSessions[0]!.finishTurn();
    await vi.waitFor(() => expect(cloneSessions[0]!.stopped).toBe(true));

    // 3. Spawn Clone B in its own thread #2 and keep it LIVE & WORKING while parent bot hits idle_stop
    const cB = await localClones.createClone("bot-parent", "Live working clone");
    localClones.sendMessage("bot-parent", { isMain: true }, { threadSeq: 2, text: `@${cB.handle} long task B` });
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(2));
    await vi.waitFor(() => expect(cloneSessions[1]!.sentPrompts).toHaveLength(1));
    expect(localClones.hasWorkingClones("bot-parent")).toBe(true);

    // 4. Parent bot voluntarily hibernates via idle_stop
    await vi.waitFor(() => expect(parentSessions[0]!.stopped).toBe(true), { timeout: 3_000 });
    await vi.waitFor(() => expect(manager.hasLiveSession("bot-parent")).toBe(false));

    // Assert: idle_stop preserved BOTH hibernated Clone A and live Clone B
    expect(localClones.store.getClone("bot-parent", cA.handle)?.externalSessionId).toBe(cASessionId);
    expect(fs.readFileSync(cAStateFile, "utf8")).toBe("persisted-clone-a");
    expect(localClones.store.getClone("bot-parent", cB.handle)).not.toBeNull();
    expect(cloneSessions[1]!.stopped).toBe(false);
    expect(localClones.hasWorkingClones("bot-parent")).toBe(true);

    // 5. While parent is asleep, waking hibernated Clone A in thread #1 still resumes with cASessionId
    localClones.sendMessage("bot-parent", { isMain: true }, { threadSeq: 1, text: `@${cA.handle} task A2` });
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(3));
    expect(cloneSessions[2]!.requestedResumeSessionId).toBe(cASessionId);
    await vi.waitFor(() => expect(cloneSessions[2]!.sentPrompts).toHaveLength(1));
    const cAResumedSessionId = `bs-${cloneSessions[2]!.id}`;
    cloneSessions[2]!.finishTurn();

    // 6. Clone B reports back to parent in thread #2 -> wakes sleeping parent bot cleanly
    const cBSessionId = `bs-${cloneSessions[1]!.id}`;
    const cBDir = cloneWorkspaceDir(path.join(tmpDir, "local-clones", "workspaces"), "bot-parent", cB.handle);
    const cBStateFile = path.join(cBDir, ".alook", "pi-durable", "state.sqlite");
    fs.mkdirSync(path.dirname(cBStateFile), { recursive: true });
    fs.writeFileSync(cBStateFile, "persisted-clone-b", "utf8");
    // Idle wake already auto-acked Clone B's batch, so Clone B can send directly without a prior pullInbox
    const pulledB = localClones.pullInbox("bot-parent", { isMain: false, cloneHandle: cB.handle });
    expect(pulledB.messages).toHaveLength(0);
    localClones.sendMessage(
      "bot-parent",
      { isMain: false, cloneHandle: cB.handle },
      { threadSeq: 2, text: "@HelperBot#0001 task B done" },
    );
    await vi.waitFor(() => expect(parentSessions).toHaveLength(2));
    await vi.waitFor(() => expect(parentSessions[1]!.sentPrompts[0]).toContain("task B done"));
    // Cecilia P1-3: Cold-spawn main wake (after idle_stop, status === "idle") retains [ack:lxxx]
    // so a failed cold spawn never advances LocalClonesStore read cursors prematurely.
    expect(/\[ack:(l[0-9a-f]{3})\]/.exec(parentSessions[1]!.sentPrompts[0]!)).not.toBeNull();

    // 7. Parent resetSession preserves BOTH hibernated Clone A and live working Clone B
    await vi.waitFor(() => expect(cloneSessions[2]!.stopped).toBe(true));
    await manager.resetSession("bot-parent", {
      runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli", model: { kind: "named", name: "gpt-5" } }),
      launchId: "reset-1",
    });
    expect(localClones.store.getClone("bot-parent", cA.handle)?.externalSessionId).toBe(cAResumedSessionId);
    expect(localClones.store.getClone("bot-parent", cB.handle)).not.toBeNull();
    expect(cloneSessions[1]!.stopped).toBe(false);
    expect(fs.readFileSync(cAStateFile, "utf8")).toBe("persisted-clone-a");
    expect(fs.readFileSync(cBStateFile, "utf8")).toBe("persisted-clone-b");

    // 8. onBotCommand("model_switch") hibernates live Clone B while preserving BOTH clones + .alook/ + resumable sessions
    await manager.switchModel("bot-parent", {
      runtimeConfig: makeRuntimeConfig({
        runtime: "codex-cli",
        model: { kind: "named", name: "gpt-5.4" },
        runtimeConfigRevision: 2,
      }),
      launchId: "ms-1",
      rewakePrompt: "model switched",
    });
    await daemonLocalClones.onBotCommand("bot-parent", "model_switch");
    expect(cloneSessions[1]!.stopped).toBe(true);
    expect(localClones.hasWorkingClones("bot-parent")).toBe(false);
    expect(localClones.store.listClones("bot-parent")).toHaveLength(2);
    expect(fs.readFileSync(cAStateFile, "utf8")).toBe("persisted-clone-a");
    expect(fs.readFileSync(cBStateFile, "utf8")).toBe("persisted-clone-b");

    // Subsequent message in thread #2 lazy-resumes Clone B with its saved session ID, then onBotCommand("stop") hibernates it!
    localClones.pullInbox("bot-parent", { isMain: true });
    localClones.sendMessage("bot-parent", { isMain: true }, { threadSeq: 2, text: `@${cB.handle} resume after model_switch` });
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(4));
    expect(cloneSessions[3]!.requestedResumeSessionId).toBe(cBSessionId);
    await vi.waitFor(() => expect(cloneSessions[3]!.sentPrompts).toHaveLength(1));

    await daemonLocalClones.onBotCommand("bot-parent", "stop");
    await manager.stop("bot-parent");
    expect(cloneSessions[3]!.stopped).toBe(true);
    expect(localClones.store.listClones("bot-parent")).toHaveLength(2);

    // 9. onBotCommand("removed") permanently deletes all live & hibernated clones and agent workspace dir
    await daemonLocalClones.onBotCommand("bot-parent", "removed");
    expect(localClones.store.listClones("bot-parent")).toEqual([]);
    expect(fs.existsSync(cADir)).toBe(false);
    expect(fs.existsSync(cBDir)).toBe(false);
    expect(fs.existsSync(cloneAgentWorkspaceDir(path.join(tmpDir, "local-clones", "workspaces"), "bot-parent"))).toBe(false);
  });

  it("R5 P1-2: deferred agent:runtime_config_update while main bot is mid-turn immediately launches woken clones on rev 2 and ignores duplicate rev 2", async () => {
    const cloneSessions: ManualDaemonSession[] = [];
    const env = await setupManualCloneDaemon({
      runtime: "codex-cli",
      modelName: "gpt-5",
      onCloneSessionCreated: (s) => cloneSessions.push(s),
    });
    const { parentSession, parentApi, createClone, currentWs } = env;

    // 1. Keep parentSession LIVE & MID-TURN (do NOT call parentSession.finishTurn())!
    expect(parentSession.stopped).toBe(false);
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: "Deferred config root" } });
    const c1 = await createClone("Mid-turn config switch worker");
    expect(c1.session.requestedBackend).toBe("codex-cli");
    expect(c1.session.requestedModel).toBe("gpt-5");

    // Complete 1 turn on c1 so externalSessionId is saved on codex-cli
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${c1.handle} turn on rev 1` },
    });
    await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(1));
    c1.session.finishTurn();

    // 2. Send agent:runtime_config_update (rev 2, claude / claude-sonnet-4-6) while main bot is STILL mid-turn!
    //    Main's live session defers applying rev 2, while c1 is hibernated immediately.
    const rev2Config = makeRuntimeConfig({
      runtime: "claude",
      model: { kind: "named", name: "claude-sonnet-4-6" },
      runtimeConfigRevision: 2,
    });
    currentWs().pushFrame({
      type: "agent:runtime_config_update",
      agentId: "bot-parent",
      config: rev2Config,
    });
    await vi.waitFor(() => expect(c1.session.stopped).toBe(true));
    expect(parentSession.stopped).toBe(false);

    // 3. BEFORE main finishes its turn, wake c1 -> MUST launch on rev 2 (claude / claude-sonnet-4-6, fresh session)!
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones/#1", content: { text: `@${c1.handle} wake on deferred rev 2` },
    });
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(2));
    const wokeRev2 = cloneSessions[1]!;
    expect(wokeRev2.requestedBackend).toBe("claude");
    expect(wokeRev2.requestedModel).toBe("claude-sonnet-4-6");
    expect(wokeRev2.requestedResumeSessionId).toBeUndefined();
    await vi.waitFor(() => expect(wokeRev2.sentPrompts).toHaveLength(1));
    expect(wokeRev2.sentPrompts[0]).toContain("wake on deferred rev 2");

    // 4. Duplicate agent:runtime_config_update (same rev 2) while main is STILL mid-turn must NOT spuriously re-hibernate c1!
    currentWs().pushFrame({
      type: "agent:runtime_config_update",
      agentId: "bot-parent",
      config: rev2Config,
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(wokeRev2.stopped).toBe(false);
    expect(parentSession.stopped).toBe(false);
    wokeRev2.finishTurn();
    parentSession.finishTurn();
  });

  it("Cecilia P1-3 regression: failed cold spawn of main bot never advances LocalClonesStore read cursor, while warm-idle live main auto-acks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-clones-p1-3-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const parentSessions: ControlledDaemonSession[] = [];
    const noopLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child() { return this; } } as never;
    let failParentOpen = true;
    let cloneIdx = 0;

    const sessionFactory: SessionFactory = async ({ ctx }) => {
      fs.mkdirSync(ctx.workingDirectory, { recursive: true });
      const preMinted = ctx.credentialProxy?.preMintedVoucher;
      if (preMinted?.clone) {
        return new ControlledDaemonSession(`clone-${++cloneIdx}`, ctx.workingDirectory, ctx.standingPrompt, preMinted.voucherFile, true) as unknown as DaemonAgentSession;
      }
      const voucherFile = broker.mint(ctx.agentId, ctx.launchId ?? "l-p", ["read", "send"], "rk-p").voucherFile;
      const s = new ControlledDaemonSession(failParentOpen ? "parent-fail" : `parent-${parentSessions.length + 1}`, ctx.workingDirectory, ctx.standingPrompt, voucherFile, false);
      if (failParentOpen) {
        s.start = async () => ({
          status: "rejected",
          reason: "failed_to_start",
          error: { category: "process", code: "failed_to_start", message: "simulated cold-spawn failure", retryable: false },
        }) as never;
        return s as unknown as DaemonAgentSession;
      }
      parentSessions.push(s);
      return s as unknown as DaemonAgentSession;
    };

    const cfg = makeRuntimeConfig({ runtime: "codex-cli", model: { kind: "named", name: "gpt-5" } });
    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli", capabilities: { sessionLifetime: "persistent", midTurnDelivery: "steer" } } as never),
      sessionFactory,
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: path.join(tmpDir, "workdirs", agentId),
        standingPrompt: "parent prompt",
        prompt: "",
        credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "rk-p", capabilities: ["read", "send"] },
        config: { runtimeConfig: cfg },
      }),
      logger: noopLog,
    });
    manager.start();
    cleanups.push(() => manager.stopAll());
    manager.register("bot-cold");

    const { runtime } = createDaemonLocalCloneRuntime({
      stateRootDir: path.join(tmpDir, "state"),
      broker,
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: (id) => path.join(tmpDir, "workdirs", id),
      daemonSessionFactory: sessionFactory,
      getBot: () => ({ id: "bot-cold", name: "HelperBot", discriminator: "0001", runtime: "codex-cli", modelName: "gpt-5" }),
      getEnrolledKey: () => "rk-p",
      deliverLocalMessage: async () => false,
      getManager: () => manager,
      log: noopLog,
    });
    cleanups.push(() => runtime.closeAll());

    const c1 = await runtime.createClone("bot-cold", "Cold-spawn reporter");
    // 1. Cold main + failed spawn -> report MUST remain unread in LocalClonesStore
    runtime.sendMessage("bot-cold", { isMain: false, cloneHandle: c1.handle }, { threadSeq: null, text: "@HelperBot#0001 critical report must survive cold-spawn crash" });
    await new Promise((r) => setTimeout(r, 40));
    expect(parentSessions).toHaveLength(0);
    expect(runtime.store.checkAlignment("bot-cold", "HelperBot#0001", null, true)).toMatchObject({ blocked: true, unreadCount: 1 });
    expect(runtime.pullInbox("bot-cold", { isMain: true }).messages.map((m) => m.content.text)).toEqual(["@HelperBot#0001 critical report must survive cold-spawn crash"]);

    // 2. Live warm-idle main (status === "running" && !turnActive) -> autoAck: true (no beacon)
    failParentOpen = false;
    manager.deliver("bot-cold", { id: "warmup-1", text: "warmup" });
    await vi.waitFor(() => expect(parentSessions).toHaveLength(1));
    await vi.waitFor(() => expect(manager.snapshot().agents["bot-cold"]).toMatchObject({ status: "running", turnActive: false }));

    runtime.sendMessage("bot-cold", { isMain: false, cloneHandle: c1.handle }, { threadSeq: null, text: "@HelperBot#0001 warm-idle report" });
    await vi.waitFor(() => expect(parentSessions[0]!.sentPrompts).toHaveLength(2));
    expect(parentSessions[0]!.sentPrompts[1]).toContain("warm-idle report");
    expect(/\[ack:(l[0-9a-f]{3})\]/.exec(parentSessions[0]!.sentPrompts[1]!)).toBeNull();
    expect(runtime.store.checkAlignment("bot-cold", "HelperBot#0001", null, true).blocked).toBe(false);
  });

  it("createDaemon E2E: soft-delete hides from telemetry & persists across daemon restart, recover resumes exact sessionId, startup GC purges expired clones, and bot:removed wipes active + soft-deleted", async () => {
    const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-clones-soft-e2e-"));
    cleanups.push(() => { cleanupCloneWorkspace(sharedDir); fs.rmSync(sharedDir, { recursive: true, force: true }); });

    const clonesStateDir = path.join(sharedDir, "state", "local-clones");
    const expiredWorkspace = path.join(clonesStateDir, "workspaces", "bot-expired", "OldBot_0001_9999");
    fs.mkdirSync(expiredWorkspace, { recursive: true });
    fs.writeFileSync(
      path.join(clonesStateDir, "bot-expired.clones.json"),
      JSON.stringify([{ handle: "OldBot#0001#9999", purpose: "Expired", createdAt: "2026-12-01T00:00:00.000Z", deletedAt: Date.now() - 80 * 60 * 60 * 1000 }]),
    );

    const env1 = await setupManualCloneDaemon({ tmpDir: sharedDir, cloneSoftDeleteGcIntervalMs: 0 });
    expect(fs.existsSync(expiredWorkspace)).toBe(false);
    expect(fs.existsSync(path.join(clonesStateDir, "bot-expired.clones.json"))).toBe(false);

    env1.parentSession.finishTurn();
    await vi.waitFor(() => expect(env1.activityFrames().at(-1)?.state).toBe("idle"));
    const c1 = await env1.createClone("Survive soft-delete");
    await env1.parentApi.send({
      agentId: "",
      channel: "/.local/clones", content: { text: `@${c1.handle} initial context` },
    });
    await vi.waitFor(() => expect(c1.session.sentPrompts).toHaveLength(1));
    await vi.waitFor(() => expect(env1.activityFrames().at(-1)?.state).toBe("running"));
    c1.session.finishTurn();
    await vi.waitFor(() => expect(env1.activityFrames().at(-1)?.state).toBe("idle"));

    const delRes = await fetch(`${env1.daemon.proxyUrl}/__alook/local/clones/${encodeURIComponent(c1.handle)}`, {
      method: "DELETE", headers: { authorization: `Bearer ${env1.parentVoucher}` },
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({ deleted: true, handle: c1.handle, softDeleted: true });
    await vi.waitFor(() => expect(c1.session.stopped).toBe(true));
    const lastCloneFrame = [...(env1.currentWs().sent as Array<{ type?: string; clones?: unknown[] }>)].reverse().find((f) => f.type === "agent_clones" || Array.isArray(f.clones));
    expect(lastCloneFrame?.clones ?? []).toEqual([]);

    await env1.daemon.stop();
    const env2 = await setupManualCloneDaemon({ tmpDir: sharedDir, cloneSoftDeleteGcIntervalMs: 0 });
    env2.parentSession.finishTurn();
    const h2 = { authorization: `Bearer ${env2.parentVoucher}` };
    expect(((await (await fetch(`${env2.daemon.proxyUrl}/__alook/local/clones/deleted`, { headers: h2 })).json()) as { clones: Array<{ handle: string }> }).clones.map((c) => c.handle)).toEqual([c1.handle]);

    const recRes = await fetch(`${env2.daemon.proxyUrl}/__alook/local/clones/${encodeURIComponent(c1.handle)}/recover`, { method: "POST", headers: h2 });
    expect(recRes.status).toBe(200);
    expect(await recRes.json()).toMatchObject({ recovered: c1.handle, status: "idle" });

    const beforeSessions = env2.sessions.length;
    await env2.parentApi.send({
      agentId: "",
      channel: "/.local/clones", content: { text: `@${c1.handle} continue with context` },
    });
    await vi.waitFor(() => expect(env2.sessions.length).toBe(beforeSessions + 1));
    expect(env2.sessions.at(-1)!.requestedResumeSessionId).toBe(`bs-${c1.session.id}`);
    env2.sessions.at(-1)!.finishTurn();

    await env2.deleteClone(c1.handle);
    const c2 = await env2.createClone("Active at removal");
    const c1Workdir = path.join(clonesStateDir, "workspaces", "bot-parent", c1.handle.replace(/[^A-Za-z0-9._-]/g, "_"));
    const c2Workdir = path.join(clonesStateDir, "workspaces", "bot-parent", c2.handle.replace(/[^A-Za-z0-9._-]/g, "_"));
    expect(fs.existsSync(c1Workdir)).toBe(true);
    expect(fs.existsSync(c2Workdir)).toBe(true);
    env2.currentWs().pushFrame({ type: "bot:removed", botId: "bot-parent" });
    await vi.waitFor(() => expect(fs.existsSync(c1Workdir)).toBe(false));
    expect(fs.existsSync(c2Workdir)).toBe(false);
    expect(fs.existsSync(path.join(clonesStateDir, "bot-parent.clones.json"))).toBe(false);
  });

  it("createDaemon E2E: isolates cross-backend launch config, keeps same-backend provider/mode while clearing reasoningEffort, skips pinned clones on model_switch, and fails closed on unhealthy wake/recover", async () => {
    const capturedConfigs: Array<{ handle?: string; runtimeConfig?: ReturnType<typeof makeRuntimeConfig> }> = [];
    const quotaPolls: string[] = [];
    let failNextCodexOpenWithEnoent = false;

    const env = await setupManualCloneDaemon({
      runtime: "claude",
      modelName: "claude-opus-4-6",
      cloneIdleTimeoutMs: 0,
      cloneSoftDeleteGcIntervalMs: 0,
      runtimeReport: [
        { id: "claude", version: "1.0", status: "healthy" },
        { id: "codex-cli", version: "1.0", status: "healthy" },
        { id: "agy", version: "1.0", status: "healthy" },
      ],
      providerQuotaReader: async (backend) => { quotaPolls.push(backend); return null; },
      parentWakeConfig: makeRuntimeConfig({
        runtime: "claude",
        model: { kind: "named", name: "claude-opus-4-6" },
        mode: { kind: "fast" },
        reasoningEffort: "high",
        provider: { kind: "custom", apiUrl: "https://custom.anthropic.local", apiKey: "sk-parent-secret" },
        runtimeConfigRevision: 1,
      }),
      beforeSessionOpen: ({ runtimeConfig }) => {
        if (failNextCodexOpenWithEnoent && runtimeConfig?.runtime === "codex-cli") {
          failNextCodexOpenWithEnoent = false;
          throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
        }
      },
      onSessionCreated: ({ handle, runtimeConfig }) => { capturedConfigs.push({ handle, runtimeConfig }); },
    });
    const { daemon, sessions, parentSession, parentVoucher, parentApi, activityFrames, currentWs, createClone } = env;
    parentSession.finishTurn();
    const authHeaders = { authorization: `Bearer ${parentVoucher}`, "content-type": "application/json" };

    // 1. Cross-backend clone without --model: fresh RuntimeConfig (0 parent provider/mode/reasoningEffort/model!)
    const crossCreated = await createClone("Codex default", { backend: "codex-cli" });
    expect(crossCreated).toMatchObject({ backend: "codex-cli", model: null });
    const crossCfg = capturedConfigs.find((c) => c.handle === crossCreated.handle)!.runtimeConfig!;
    expect(crossCfg.runtime).toBe("codex-cli");
    expect(crossCfg.model).toEqual({ kind: "default" });
    expect(crossCfg.mode).toEqual({ kind: "default" });
    expect(crossCfg.provider).toBeUndefined();
    expect(crossCfg.reasoningEffort).toBeUndefined();
    expect(crossCfg.command).toBeUndefined();
    expect(crossCfg.envVars).toBeUndefined();
    expect(crossCfg.disallowedTools).toBeUndefined();

    // 2. Same-backend --model override: keeps allowed parent mode, strips untrusted WS provider, clears reasoningEffort
    const sameCreated = await createClone("Sonnet check", { model: "claude-sonnet-4-6" });
    expect(sameCreated).toMatchObject({ backend: "claude", model: "claude-sonnet-4-6" });
    const sameCfg = capturedConfigs.find((c) => c.handle === sameCreated.handle)!.runtimeConfig!;
    expect(sameCfg.runtime).toBe("claude");
    expect(sameCfg.model).toEqual({ kind: "named", name: "claude-sonnet-4-6" });
    expect(sameCfg.mode).toEqual({ kind: "fast" });
    expect(sameCfg.provider).toBeUndefined();
    expect(sameCfg.reasoningEffort).toBeUndefined();

    // 3. Inheriting clone (no flags): inherits exact parent RuntimeConfig
    const inheritCreated = await createClone("Inherit default");

    // 4. Cross-backend clone turn emits token usage without model -> recorded under (codex-cli, null), never claude-opus-4-6!
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones", content: { text: `@${crossCreated.handle} run check` },
    });
    await vi.waitFor(() => expect(crossCreated.session.sentPrompts).toHaveLength(1));
    crossCreated.session.push({ type: "token_usage", usage: { input: 777, output: 222, cache: 0 } });
    crossCreated.session.finishTurn();
    await vi.waitFor(() =>
      expect(activityFrames().some((f) => f.dailyUsage?.some((d) => d.breakdowns?.some((b) => b.backendId === "codex-cli" && b.model === null)))).toBe(true),
    );

    // Cross-backend quota-polling clone (agy) triggers refreshMachineQuota("agy") once when finishing a turn
    quotaPolls.length = 0;
    const agyCreated = await createClone("Agy quota check", { backend: "agy" });
    await parentApi.send({ agentId: "", channel: "/.local/clones", content: { text: `@${agyCreated.handle} check` } });
    await vi.waitFor(() => expect(agyCreated.session.sentPrompts).toHaveLength(1));
    agyCreated.session.finishTurn();
    await vi.waitFor(() => expect(quotaPolls.filter((b) => b === "agy")).toHaveLength(1));

    // 5. Parent model_switch hibernates ONLY inheriting clone; pinned cross-backend + model-pinned clones stay alive!
    currentWs().pushFrame({
      type: "agent:model_switch",
      agentId: "bot-parent",
      launchId: "launch-parent-switch",
      config: makeRuntimeConfig({ runtime: "claude", model: { kind: "named", name: "claude-haiku-4-5" }, runtimeConfigRevision: 2 }),
    });
    await vi.waitFor(() => expect(inheritCreated.session.stopped).toBe(true));
    expect(crossCreated.session.stopped).toBe(false);
    expect(sameCreated.session.stopped).toBe(false);

    // Hibernate a codex-cli clone before ENOENT to verify lazy wake fails closed without falling back to claude
    const cross2 = await createClone("Hibernated codex", { backend: "codex-cli" });
    currentWs().pushFrame({ type: "agent:stop", agentId: "bot-parent" });
    await vi.waitFor(() => expect(cross2.session.stopped).toBe(true));

    // 6. Definitive ENOENT spawn failure on codex-cli marks runtime unhealthy host-wide -> subsequent create, recover, AND lazy wake fail closed
    failNextCodexOpenWithEnoent = true;
    const failedCreate = await fetch(`${daemon.proxyUrl}/__alook/local/clones`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ purpose: "Hits ENOENT", backend: "codex-cli" }),
    });
    expect(failedCreate.status).toBe(500);
    const blockedAfterEnoent = await fetch(`${daemon.proxyUrl}/__alook/local/clones`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ purpose: "Blocked after ENOENT", backend: "codex-cli" }),
    });
    expect(blockedAfterEnoent.status).toBe(409);
    expect(await blockedAfterEnoent.json()).toMatchObject({
      code: "backend_unhealthy",
      lastError: "ENOENT",
      availableBackends: ["claude", "agy"],
    });

    // Soft-delete crossCreated and verify recover fails closed 409 without mutating store
    await env.deleteClone(crossCreated.handle);
    const recCross = await fetch(`${daemon.proxyUrl}/__alook/local/clones/${encodeURIComponent(crossCreated.handle)}/recover`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(recCross.status).toBe(409);
    expect(await recCross.json()).toMatchObject({ code: "backend_unhealthy", lastError: "ENOENT" });

    // Lazy wake of hibernated cross2 while codex-cli is unhealthy fails closed (notice sent to /.local/clones, 0 fallback clone sessions opened!)
    const cloneSessionsBeforeWake = sessions.filter((s) => s.isClone).length;
    await parentApi.send({
      agentId: "",
      channel: "/.local/clones", content: { text: `@${cross2.handle} wake while unhealthy` },
    });
    await vi.waitFor(async () => {
      const res = await fetch(`${daemon.proxyUrl}/__alook/local/clones/messages?ref=${encodeURIComponent("/.local/clones")}&limit=10`, { headers: authHeaders });
      const history = (await res.json()) as { items: Array<{ content: { text: string } }> };
      expect(history.items.some((m) => m.content.text.includes("failed to resume") && m.content.text.includes("unhealthy"))).toBe(true);
    });
    expect(sessions.filter((s) => s.isClone).length).toBe(cloneSessionsBeforeWake);
  });

  it("routes bound owner DM thread wakes to the clone after owner handle rename even while botSync caches old handle", async () => {
    const { currentWs, sessions } = await setupManualCloneDaemon();
    const pushWake = (launchId: string, channel: string, latestSeq: number) => currentWs().pushFrame({
      type: "agent:wake", agentId: "bot-parent", launchId, config: makeRuntimeConfig({ runtime: "codex-cli" }),
      unreadNotice: { kind: "unread_notice", channel, channelId: "ch_dm_7", latestSeq },
    });
    const mainPromptCount = () => sessions.filter((s) => !s.isClone).reduce((n, s) => n + s.sentPrompts.length, 0);

    // 1. Initial owner DM thread wake creates bound clone and posts 1 local notice to main bot
    pushWake("l-dm-1", "/.dm/owner#0001/#7", 1);
    await vi.waitFor(() => expect(sessions.some((s) => s.isClone && s.sentPrompts[0]?.includes("/.dm/owner#0001/#7"))).toBe(true));
    const bound = sessions.find((s) => s.isClone && s.sentPrompts[0]?.includes("/.dm/owner#0001/#7"))!;
    bound.finishTurn();
    await vi.waitFor(() =>
      expect(sessions.some((s) => !s.isClone && s.sentPrompts.some((p) => p.includes("Started handling /.dm/owner#0001/#7")))).toBe(true),
    );
    const mainPromptsAfterCreate = mainPromptCount();

    // 2. Owner renames (owner#0001 -> renamed#0001) before botSync refreshes: wake STILL routes to bound clone and heals ref
    pushWake("l-dm-2", "/.dm/renamed#0001/#7", 2);
    await vi.waitFor(() => expect(bound.sentPrompts.some((p) => p.includes("/.dm/renamed#0001/#7"))).toBe(true));
    expect(mainPromptCount()).toBe(mainPromptsAfterCreate);
  });
});
