import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRuntimeConfig } from "@alook/shared";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import { createDaemon } from "../daemon/create-daemon.js";
import type { DaemonAgentSession, SessionFactory } from "../manager/index.js";
import { cleanupCloneWorkspace } from "./workspace.js";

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

describe("createDaemon local clones E2E + single-point teardown (P0-2)", () => {
  it("runs full Main <-> Clone round-trip and tears down clones on commit reset, model_switch, agent:stop, and wipes JSONL on bot:removed", async () => {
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
      runtimeReport: [{ id: "codex", version: "1.0", status: "healthy" }],
      driverFor: () => ({ id: "codex" } as never),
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
      config: makeRuntimeConfig({ runtime: "codex", model: { kind: "explicit", name: "gpt-5" } }),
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

    // Main opens /.local/clones/#1 and mentions clone
    await mainApi.send({ channel: "/.local/clones", content: { text: "E2E task" } });
    await mainApi.send({ channel: "/.local/clones/#1", content: { text: `@${cloneHandle} report back` } });
    await vi.waitFor(() => expect(cloneSession.sentPrompts.length).toBe(1));
    const cloneBeacon = /\[ack:(l[0-9a-f]{3})\]/.exec(cloneSession.sentPrompts[0]!)![1]!;

    // Clone replies mentioning main bot -> main receives direct local wake with 0 extra cloud inbox pulls
    const pullsBeforeCloneReply = cloudInboxPulls;
    const cloneVoucher = fs.readFileSync(cloneSession.voucherFile, "utf8").trim();
    const cloneApi = createProxyServerApi({ proxyUrl: daemon.proxyUrl, voucher: cloneVoucher });
    await cloneApi.send({
      channel: "/.local/clones/#1",
      content: { text: "@Elwira#8700 all green" },
      ack: cloneBeacon,
    } as never);
    await vi.waitFor(() => expect(mainSession.sentPrompts.some((p) => p.includes("all green"))).toBe(true));
    expect(cloudInboxPulls).toBe(pullsBeforeCloneReply);

    // P0-2: local `alook commit` (reset: true) MUST stop & tear down active clones!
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
    await vi.waitFor(() => expect(cloneSession.stopped).toBe(true));
    // Persisted JSONL history survives reset!
    const jsonlPath = path.join(tmpDir, "state", "local-clones", "bot-e2e.jsonl");
    expect(fs.existsSync(jsonlPath)).toBe(true);

    // P0-2: agent:model_switch also tears down active clones!
    // Re-wake main bot after reset
    wsRef.ws!.pushFrame({
      type: "agent:wake",
      agentId: "bot-e2e",
      launchId: "launch-main-2",
      config: makeRuntimeConfig({ runtime: "codex", model: { kind: "explicit", name: "gpt-5" } }),
      unreadNotice: { channel: "/demo#1234/general", latestSeq: 2 },
    });
    await vi.waitFor(() => expect(sessions.length).toBe(3));
    const mainVoucher2 = fs.readFileSync(sessions[2]!.voucherFile, "utf8").trim();
    const c2Res = await fetch(`${daemon.proxyUrl}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher2}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "Before model switch" }),
    });
    expect(c2Res.status).toBe(200);
    await vi.waitFor(() => expect(sessions.length).toBe(4));
    const cloneSession2 = sessions[3]!;

    wsRef.ws!.pushFrame({
      type: "agent:model_switch",
      agentId: "bot-e2e",
      launchId: "launch-main-3",
      config: makeRuntimeConfig({ runtime: "codex", model: { kind: "explicit", name: "gpt-5.4" }, runtimeConfigRevision: 2 }),
    });
    await vi.waitFor(() => expect(cloneSession2.stopped).toBe(true));

    // P2-7: agent:stop frame tears down active clones while preserving JSONL
    await vi.waitFor(() => expect(sessions.length).toBe(5));
    const mainVoucher3 = fs.readFileSync(sessions[4]!.voucherFile, "utf8").trim();
    const c3Res = await fetch(`${daemon.proxyUrl}/__alook/local/clones`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher3}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "Before agent:stop" }),
    });
    expect(c3Res.status).toBe(200);
    await vi.waitFor(() => expect(sessions.length).toBe(6));
    const cloneSession3 = sessions[5]!;

    wsRef.ws!.pushFrame({ type: "agent:stop", agentId: "bot-e2e" });
    await vi.waitFor(() => expect(cloneSession3.stopped).toBe(true));
    expect(fs.existsSync(jsonlPath)).toBe(true);

    // bot:removed permanently wipes persisted JSONL file
    wsRef.ws!.pushFrame({ type: "bot:removed", botId: "bot-e2e" });
    await vi.waitFor(() => expect(fs.existsSync(jsonlPath)).toBe(false));
  });
});
