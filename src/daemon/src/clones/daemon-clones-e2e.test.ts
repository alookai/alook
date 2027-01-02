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

interface FakeSessionInit {
  id: string;
  workingDirectory: string;
  voucherFile: string;
  isClone: boolean;
  standingPrompt?: string;
  autoComplete?: boolean;
  requestedResumeSessionId?: string;
  requestedBackend?: string;
  requestedModel?: string;
}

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
  onStartReject?: () => {
    status: "rejected";
    reason: string;
    error?: { code: string; message: string; category?: string; retryable?: boolean };
  } | null;

  constructor(private readonly init: FakeSessionInit) {
    this.sessionInstanceId = init.autoComplete ? `si-${init.id}` : `si-manual-${init.id}`;
    this.closed = new Promise((r) => {
      this.closedResolve = r;
    });
  }

  get id() { return this.init.id; }
  get workingDirectory() { return this.init.workingDirectory; }
  get standingPrompt() { return this.init.standingPrompt ?? ""; }
  get voucherFile() { return this.init.voucherFile; }
  get isClone() { return this.init.isClone; }
  get requestedResumeSessionId() { return this.init.requestedResumeSessionId; }
  get requestedBackend() { return this.init.requestedBackend; }
  get requestedModel() { return this.init.requestedModel; }
  get hasActiveTurn() { return this.activeTurn !== null; }

  private async *iterateEvents() {
    while (!this.isClosed || this.eventsQueue.length > 0) {
      if (this.eventsQueue.length === 0) {
        await new Promise<void>((r) => { this.wakeWaiter = r; });
        continue;
      }
      yield this.eventsQueue.shift()!;
    }
  }

  get events() { return { [Symbol.asyncIterator]: () => this.iterateEvents() }; }

  push(ev: Record<string, unknown>) {
    this.eventsQueue.push({ sessionInstanceId: this.sessionInstanceId, ...ev });
    this.wakeWaiter?.();
    this.wakeWaiter = null;
  }

  snapshot() {
    let state: "closed" | "running" | "working" | "idle" = "idle";
    if (this.isClosed) state = "closed";
    else if (this.init.autoComplete) state = "running";
    else if (this.activeTurn) state = "working";
    return { sessionInstanceId: this.sessionInstanceId, state, diagnostics: { deliveryPhase: "idle" } };
  }

  async waitEventsDrained(): Promise<void> {
    await vi.waitFor(() => {
      expect(this.pendingTurnStart).toBeNull();
      expect(this.eventsQueue).toHaveLength(0);
      expect(this.wakeWaiter).not.toBeNull();
    });
    await new Promise<void>((r) => setImmediate(r));
  }

  private scheduleTurn(msg: { id: string; text: string }, isStart: boolean) {
    this.sentPrompts.push(msg.text);
    const turnId = `${this.init.autoComplete ? "t" : "mt"}-${this.sentPrompts.length}`;
    if (this.init.autoComplete) {
      queueMicrotask(() => {
        if (isStart) this.push({ type: "session_started", backendSessionId: `bs-${this.id}` });
        this.push({ type: "turn_started", turnId, commandIds: [msg.id] });
        this.push({ type: "turn_completed", turnId, commandIds: [msg.id], result: { outcome: "completed" } });
      });
      return { status: "accepted" };
    }
    this.activeTurn = { turnId, commandIds: [msg.id] };
    const emitStart = () => {
      if (this.pendingTurnStart !== emitStart) return;
      this.pendingTurnStart = null;
      if (isStart) this.push({ type: "session_started", backendSessionId: `bs-${this.id}` });
      this.push({ type: "turn_started", turnId, commandIds: [msg.id] });
    };
    this.pendingTurnStart = emitStart;
    queueMicrotask(emitStart);
    return { status: "accepted" };
  }

  private closeWith(result: Record<string, unknown>, failError?: Record<string, unknown>) {
    if (this.isClosed) return;
    this.isClosed = true;
    if (failError) this.push({ type: "session_failed", error: failError });
    this.push({ type: "session_closed", result });
    this.closedResolve(result);
  }

  async start(msg: { id: string; text: string }) {
    const rejected = this.onStartReject?.();
    if (rejected) {
      this.sentPrompts.push(msg.text);
      const error = rejected.error ?? { code: rejected.reason, message: rejected.reason };
      this.closeWith(
        { outcome: "failed_to_start", requested: false, error: rejected.error, cleanup: { status: "completed" } },
        error,
      );
      return rejected;
    }
    return this.scheduleTurn(msg, true);
  }

  async send(msg: { id: string; text: string }) {
    return this.scheduleTurn(msg, false);
  }

  finishTurn() {
    const turn = this.activeTurn;
    if (!turn) throw new Error(`No active turn on ${this.id}`);
    this.pendingTurnStart?.();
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
    this.closeWith(
      { outcome: "crashed", requested: false, exitCode: 1, signal: null, cleanup: { status: "completed" } },
      { code: reason, message: reason },
    );
  }

  async stop() {
    this.stopped = true;
    this.pendingTurnStart = null;
    this.activeTurn = null;
    if (!this.isClosed) this.onStopHook?.();
    this.closeWith({ outcome: "stopped", requested: true, cleanup: { status: "completed" } });
    return { status: "stopped" };
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const noopLog: Record<string, unknown> = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => noopLog,
};

function createTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    cleanupCloneWorkspace(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeMarkerFile(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

const DEFAULT_BOT: {
  id: string;
  name: string;
  discriminator: string;
  description: string;
  ownerName: string;
  ownerDiscriminator: string;
} = {
  id: "bot-parent",
  name: "HelperBot",
  discriminator: "0001",
  description: "Parent bot",
  ownerName: "owner",
  ownerDiscriminator: "0001",
};

const makeBot = (overrides: Record<string, unknown> = {}) => ({
  ...DEFAULT_BOT,
  runtime: "codex-cli",
  modelName: "gpt-5",
  ...overrides,
});

const namedCfg = (runtime: string, name: string, rev?: number) =>
  makeRuntimeConfig({
    runtime,
    model: { kind: "named", name },
    ...(rev !== undefined ? { runtimeConfigRevision: rev } : {}),
  });

const healthyRuntimes = (...ids: string[]) =>
  ids.map((id) => ({ id, version: "1.0", status: "healthy" as const }));

function writeJson(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function createFakeSessionFactory(opts: {
  autoComplete?: boolean;
  prefixFor?: (isClone: boolean) => string;
  mintFallback?: (ctx: Parameters<SessionFactory>[0]["ctx"], seq: number) => string;
  beforeOpen?: (args: { runtimeConfig?: ReturnType<typeof makeRuntimeConfig> }) => void;
  shouldFailParentOpen?: () => boolean;
  onCreated?: (info: {
    session: ManualDaemonSession;
    isClone: boolean;
    agentId: string;
    handle?: string;
    runtimeConfig?: ReturnType<typeof makeRuntimeConfig>;
  }) => void;
}): SessionFactory {
  let seq = 0;
  return async ({ ctx, runtimeConfig }) => {
    opts.beforeOpen?.({ runtimeConfig });
    fs.mkdirSync(ctx.workingDirectory, { recursive: true });
    const preMinted = ctx.credentialProxy?.preMintedVoucher;
    const isClone = Boolean(preMinted?.clone);
    const failOpen = !isClone && (opts.shouldFailParentOpen?.() ?? false);
    const voucherFile = preMinted
      ? preMinted.voucherFile
      : opts.mintFallback
        ? opts.mintFallback(ctx, seq)
        : ctx.credentialProxy!.broker.mint(
            ctx.agentId,
            ctx.launchId ?? `l-${seq}`,
            ctx.credentialProxy!.capabilities,
            ctx.credentialProxy!.runnerKey,
          ).voucherFile;
    const activeCfg = runtimeConfig ?? ctx.config.runtimeConfig;
    const prefix = opts.prefixFor ? opts.prefixFor(isClone) : (opts.autoComplete ? "s" : "ms");
    const session = new ManualDaemonSession({
      id: failOpen ? "parent-fail" : `${prefix}-${++seq}`,
      workingDirectory: ctx.workingDirectory,
      standingPrompt: ctx.standingPrompt,
      voucherFile,
      isClone,
      autoComplete: opts.autoComplete,
      requestedResumeSessionId: ctx.config.sessionId,
      requestedBackend: activeCfg?.runtime,
      requestedModel: activeCfg?.model?.kind === "named" ? activeCfg.model.name : undefined,
    });
    if (failOpen) {
      session.onStartReject = () => ({
        status: "rejected",
        reason: "failed_to_start",
        error: {
          category: "process",
          code: "failed_to_start",
          message: "simulated cold-spawn failure",
          retryable: false,
        },
      });
      return session as unknown as DaemonAgentSession;
    }
    opts.onCreated?.({
      session,
      isClone,
      agentId: ctx.agentId,
      handle: preMinted?.clone?.cloneHandle,
      runtimeConfig: activeCfg,
    });
    return session as unknown as DaemonAgentSession;
  };
}

type UsageMetrics = { input: number | null; output: number | null; cache: number | null; activeMs?: number | null };
type ActivityFrame = {
  type?: string;
  agentId?: string;
  state?: string;
  dailyUsage?: Array<{
    botId: string;
    day: string;
    metrics: UsageMetrics;
    breakdowns?: Array<{ backendId: string; model: string | null; metrics: UsageMetrics }>;
  }>;
};

type CloneDaemonOptions = Partial<Pick<
  CreateDaemonOptions,
  | "cloneIdleTimeoutMs"
  | "cloneSoftDeleteTtlMs"
  | "cloneSoftDeleteGcIntervalMs"
  | "runtimeReport"
  | "providerQuotaReader"
  | "channelFollowClock"
  | "clockNow"
>> & {
  bot?: Partial<typeof DEFAULT_BOT> & { id: string; name: string; discriminator: string };
  runnerKey?: string;
  machineKey?: string;
  autoComplete?: boolean;
  statusFilePath?: string;
  runtime?: string;
  modelName?: string;
  tmpDir?: string;
  parentWakeConfig?: ReturnType<typeof makeRuntimeConfig>;
  getFollows?: () => Record<string, DaemonFollowedChannelEntry[]> | unknown[];
  getMarkedBotIds?: () => string[];
  handleBotsHttp?: (res: http.ServerResponse) => void;
  beforeSessionOpen?: (args: { runtimeConfig?: ReturnType<typeof makeRuntimeConfig> }) => void;
  onSessionCreated?: (info: {
    session: ManualDaemonSession;
    handle?: string;
    runtimeConfig?: ReturnType<typeof makeRuntimeConfig>;
  }) => void;
  onCloneSessionCreated?: (session: ManualDaemonSession) => void;
};

async function setupManualCloneDaemon(options?: CloneDaemonOptions) {
  const bot = { ...DEFAULT_BOT, ...options?.bot };
  const tmpDir = options?.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "alook-clones-merged-"));
  const ownTmpDir = options?.tmpDir === undefined;
  const runtime = options?.runtime ?? "codex-cli";
  const modelName = options?.modelName ?? "gpt-5";
  const autoComplete = options?.autoComplete ?? false;
  const sockets: FakeWs[] = [];
  const sessions: ManualDaemonSession[] = [];
  let cloudPulls = 0;
  let followFetches = 0;
  let resyncWakesCalls = 0;

  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === "/api/community/daemon/bots") {
      if (options?.handleBotsHttp) return options.handleBotsHttp(res);
      return writeJson(res, { bots: [{ ...bot, runtime, modelName }] });
    }
    if (req.url === "/api/community/daemon/enroll-agent") {
      return writeJson(res, { runnerKey: options?.runnerKey ?? "rk_parent" });
    }
    if (req.url === "/api/community/users/me/inbox/pull") {
      cloudPulls += 1;
      return writeJson(res, {
        messages: [{
          seq: `#${cloudPulls}`,
          channel: "/demo#1234/general",
          sender: `@${bot.ownerName}#${bot.ownerDiscriminator}`,
          content: { text: `cloud-msg-${cloudPulls}` },
          time: new Date().toISOString(),
        }],
        hasMore: false,
        acked: 0,
        pulledAt: new Date().toISOString(),
        failed: [],
      });
    }
    if (req.url?.startsWith("/api/community/daemon/follow")) {
      followFetches += 1;
      return writeJson(res, { follows: options?.getFollows ? options.getFollows() : {} });
    }
    if (req.url === "/api/community/daemon/resync-wakes") {
      resyncWakesCalls += 1;
      return writeJson(res, { attempted: 0, markedBotIds: options?.getMarkedBotIds ? options.getMarkedBotIds() : [] });
    }
    writeJson(res, { ok: true });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  const sessionFactory = createFakeSessionFactory({
    autoComplete,
    beforeOpen: options?.beforeSessionOpen,
    onCreated: ({ session, isClone, handle, runtimeConfig }) => {
      options?.onSessionCreated?.({ session, handle, runtimeConfig });
      if (isClone) options?.onCloneSessionCreated?.(session);
      sessions.push(session);
    },
  });

  const workdirs = path.join(tmpDir, "workdirs");
  const statusFilePath = options?.statusFilePath ?? path.join(tmpDir, "status.json");
  const defaultRuntimes = runtime === "claude" ? [runtime] : [runtime, "claude"];
  const daemon = await createDaemon({
    machineKey: options?.machineKey ?? "cmk_merged",
    serverUrl: `http://127.0.0.1:${port}`,
    serverWsUrl: `ws://127.0.0.1:${port}/ws`,
    workingDirectoryBase: workdirs,
    fsmTraceDir: path.join(tmpDir, "state"),
    statusFilePath,
    cloneIdleTimeoutMs: options?.cloneIdleTimeoutMs,
    cloneSoftDeleteTtlMs: options?.cloneSoftDeleteTtlMs,
    cloneSoftDeleteGcIntervalMs: options?.cloneSoftDeleteGcIntervalMs,
    channelFollowClock: options?.channelFollowClock,
    ...(options?.clockNow ? { clockNow: options.clockNow } : {}),
    providerQuotaReader: options?.providerQuotaReader,
    detectSystemProxy: async () => ({}),
    capabilities: ["read", "send", "attach", "server", "friend", "profile"],
    runtimeReport: options?.runtimeReport ?? healthyRuntimes(...defaultRuntimes),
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
    (ws.sent as ActivityFrame[]).filter((f) => f.type === "agent_activity" && f.agentId === bot.id);
  const idleFrames = (ws = currentWs()) => activityFrames(ws).filter((f) => f.state === "idle");
  const latestIdleUsage = (ws = currentWs()) => idleFrames(ws).at(-1)?.dailyUsage?.at(-1);
  const pushFrame = (type: string, extra: Record<string, unknown> = {}, ws = currentWs()) =>
    ws.pushFrame({ type, agentId: bot.id, ...extra });
  const pushWake = (
    wake: {
      agentId?: string; launchId: string; config?: ReturnType<typeof makeRuntimeConfig>;
      channel?: string; channelId?: string; latestSeq?: number; kind?: string;
    },
    ws = currentWs(),
  ) => ws.pushFrame({
    type: "agent:wake",
    agentId: wake.agentId ?? bot.id,
    launchId: wake.launchId,
    config: wake.config ?? namedCfg(runtime, modelName),
    unreadNotice: {
      ...(wake.kind ? { kind: wake.kind } : {}),
      channel: wake.channel ?? "/demo#1234/general",
      ...(wake.channelId ? { channelId: wake.channelId } : {}),
      latestSeq: wake.latestSeq ?? 1,
    },
  });
  const pushSidechatWake = (
    agentId: string,
    launchId: string,
    channel: string,
    channelId: string,
    opts?: { config?: ReturnType<typeof makeRuntimeConfig>; latestSeq?: number },
  ) => pushWake({
    agentId, launchId, channel, channelId, kind: "unread_notice",
    config: opts?.config ?? makeRuntimeConfig({ runtime: "codex-cli" }),
    latestSeq: opts?.latestSeq,
  });
  const pushBotAdded = (added: { botId: string; name: string; discriminator: string; description: string }) =>
    currentWs().pushFrame({
      type: "bot:added",
      ownerName: bot.ownerName,
      ownerDiscriminator: bot.ownerDiscriminator,
      ...added,
    });
  const reconnectWs = async (afterClose?: () => void) => {
    const prevCount = sockets.length;
    currentWs().close();
    afterClose?.();
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(prevCount), { timeout: 4_000 });
    return currentWs();
  };
  const waitClonePrompt = async (substr: string) => {
    await vi.waitFor(() =>
      expect(sessions.some((s) => s.isClone && s.sentPrompts[0]?.includes(substr))).toBe(true),
    );
    return sessions.find((s) => s.isClone && s.sentPrompts[0]?.includes(substr))!;
  };
  const expectWakeAck = (agentId: string, launchId: string, status: string, errorCode?: string) =>
    vi.waitFor(() =>
      expect(currentWs().sent).toContainEqual(
        expect.objectContaining({
          type: "agent_wake_ack",
          agentId,
          launchId,
          status,
          ...(errorCode ? { error: expect.objectContaining({ code: errorCode }) } : {}),
        }),
      ),
    );

  pushWake({
    launchId: "launch-parent-1",
    config: options?.parentWakeConfig ?? namedCfg(runtime, modelName),
  });
  await vi.waitFor(() => expect(sessions.length).toBe(1));
  const parentSession = sessions[0]!;
  if (!autoComplete) {
    await vi.waitFor(() => {
      expect(parentSession.hasActiveTurn).toBe(true);
      expect(activityFrames().at(-1)?.state).toBe("running");
    });
  }

  const voucherOf = (session: ManualDaemonSession) => fs.readFileSync(session.voucherFile, "utf8").trim();
  const apiFor = (session: ManualDaemonSession) =>
    createProxyServerApi({ proxyUrl: daemon.proxyUrl, voucher: voucherOf(session) });
  const parentVoucher = voucherOf(parentSession);
  const parentApi = apiFor(parentSession);
  const sendLocal = (channel: string, text: string, api = parentApi) =>
    api.send({ agentId: "", channel, content: { text } });
  const dispatchToClone = async (
    channel: string,
    text: string,
    session: ManualDaemonSession,
    expectedPrompts = 1,
  ) => {
    await sendLocal(channel, text);
    await vi.waitFor(() => expect(session.sentPrompts).toHaveLength(expectedPrompts));
  };
  const waitState = (state: string, ws?: FakeWs) =>
    vi.waitFor(() => expect(activityFrames(ws).at(-1)?.state).toBe(state));
  const finishParentToIdle = async () => {
    parentSession.finishTurn();
    await waitState("idle");
  };
  const hasMember = async (handle: string, api = parentApi, opts?: { online?: boolean }) => {
    const res = await api.channelMember({ channel: "/.local/clones" });
    return privateMembers(res).some(
      (m) => m.handle === handle && (opts?.online === undefined || m.online === opts.online),
    );
  };
  const proxyFetch = (subPath: string, init: RequestInit = {}, voucher = parentVoucher) =>
    fetch(`${daemon.proxyUrl}/__alook/local/${subPath}`, {
      ...init,
      headers: {
        authorization: `Bearer ${voucher}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  const proxyJson = async <T = unknown>(
    subPath: string,
    init: RequestInit = {},
    expectedStatus = 200,
    voucher = parentVoucher,
  ): Promise<T> => {
    const res = await proxyFetch(subPath, init, voucher);
    expect(res.status).toBe(expectedStatus);
    return (await res.json()) as T;
  };
  const createClone = async (
    purpose: string,
    extra?: { backend?: string; model?: string },
    voucher = parentVoucher,
  ) => {
    const beforeLen = sessions.length;
    const body = await proxyJson<{ handle: string; backend: string | null; model: string | null }>(
      "clones",
      { method: "POST", body: JSON.stringify({ purpose, ...extra }) },
      200,
      voucher,
    );
    await vi.waitFor(() => expect(sessions.length).toBe(beforeLen + 1));
    return { ...body, session: sessions.at(-1)! };
  };
  const spawnBusyClone = async (
    purpose: string,
    text: string,
    opts?: { channel?: string; extra?: { backend?: string; model?: string }; waitRunning?: boolean },
  ) => {
    const clone = await createClone(purpose, opts?.extra);
    await dispatchToClone(opts?.channel ?? "/.local/clones/#1", `@${clone.handle} ${text}`, clone.session);
    if (opts?.waitRunning !== false) await waitState("running");
    return clone;
  };
  const deleteClone = (handle: string, voucher = parentVoucher) =>
    proxyJson(`clones/${encodeURIComponent(handle)}`, { method: "DELETE" }, 200, voucher);
  const recoverClone = (handle: string, expectedStatus = 200, voucher = parentVoucher) =>
    proxyJson(`clones/${encodeURIComponent(handle)}/recover`, { method: "POST" }, expectedStatus, voucher);
  const commitReset = async (log: string, voucher = parentVoucher) => {
    const res = await proxyFetch(
      "commit",
      { method: "POST", headers: { connection: "close" }, body: JSON.stringify({ log, reset: true }) },
      voucher,
    );
    expect(res.status).toBe(200);
    await res.text();
  };

  return {
    tmpDir, workdirs, statusFilePath, daemon, sockets, currentWs, sessions, parentSession,
    parentVoucher, parentApi, voucherOf, apiFor, sendLocal, dispatchToClone, waitState, finishParentToIdle,
    hasMember, activityFrames, idleFrames, latestIdleUsage, pushFrame, pushWake, pushSidechatWake, pushBotAdded,
    reconnectWs, waitClonePrompt, expectWakeAck, proxyFetch, proxyJson, createClone, spawnBusyClone, deleteClone,
    recoverClone, commitReset,
    getCloudPulls: () => cloudPulls,
    getFollowFetches: () => followFetches,
    getResyncWakesCalls: () => resyncWakesCalls,
  };
}

type DirectCloneRuntimeOpts = Parameters<typeof createDaemonLocalCloneRuntime>[0];

function createDirectCloneRuntime(
  opts: Partial<DirectCloneRuntimeOpts> & Pick<
    DirectCloneRuntimeOpts,
    "stateRootDir" | "broker" | "workdirFor" | "daemonSessionFactory" | "getBot"
  >,
) {
  return createDaemonLocalCloneRuntime({
    capabilities: ["read", "send"],
    agentCliPath: undefined,
    getEnrolledKey: () => "rk_parent",
    deliverLocalMessage: async () => true,
    getManager: () => null,
    log: noopLog as never,
    ...opts,
  });
}

function setupDirectCloneManager(options: {
  prefix: string;
  agentId: string;
  stateRootSubdir?: string;
  autoComplete?: boolean;
  idleTimeoutMs?: number;
  managerIdleTimeoutMs?: number;
  managerTickIntervalMs?: number;
  driverCaps?: Record<string, unknown>;
  includeCredentialProxy?: boolean;
  deliverToManager?: boolean;
  shouldFailParentOpen?: () => boolean;
}) {
  const tmpDir = createTmpDir(options.prefix);
  const mainDir = path.join(tmpDir, "main");
  fs.mkdirSync(mainDir, { recursive: true });
  const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
  const parentSessions: ManualDaemonSession[] = [];
  const cloneSessions: ManualDaemonSession[] = [];

  const sessionFactory = createFakeSessionFactory({
    autoComplete: options.autoComplete,
    prefixFor: (isClone) => (isClone ? "clone" : "parent"),
    mintFallback: (ctx, seq) =>
      broker.mint(ctx.agentId, ctx.launchId ?? `l-${seq}`, ["read", "send"], "rk_parent").voucherFile,
    shouldFailParentOpen: options.shouldFailParentOpen,
    onCreated: ({ session, isClone }) => {
      (isClone ? cloneSessions : parentSessions).push(session);
    },
  });

  let manager!: AgentProcessManager;
  const workdirFor = (id: string) => (options.includeCredentialProxy ? path.join(tmpDir, "workdirs", id) : mainDir);
  const daemonLocalClones = createDirectCloneRuntime({
    stateRootDir: options.stateRootSubdir ? path.join(tmpDir, options.stateRootSubdir) : tmpDir,
    broker,
    workdirFor,
    daemonSessionFactory: sessionFactory,
    getBot: () => makeBot({ id: options.agentId }),
    deliverLocalMessage: options.deliverToManager ? async (id, msg) => manager.deliver(id, msg) : async () => false,
    getManager: () => manager,
    idleTimeoutMs: options.idleTimeoutMs,
  });

  const cfg = namedCfg("codex-cli", "gpt-5");
  manager = new AgentProcessManager({
    sessionFactory,
    driverFor: () => ({
      id: "codex-cli",
      ...(options.driverCaps ? { capabilities: options.driverCaps } : {}),
    }) as never,
    baseContextFor: (agentId) => ({
      agentId,
      workingDirectory: workdirFor(agentId),
      standingPrompt: "Parent bot",
      prompt: "",
      ...(options.includeCredentialProxy
        ? {
            credentialProxy: {
              broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "rk_parent", capabilities: ["read", "send"],
            },
          }
        : {}),
      config: { runtimeConfig: cfg },
    }),
    idleTimeoutMs: options.managerIdleTimeoutMs,
    tickIntervalMs: options.managerTickIntervalMs,
    logger: noopLog as never,
  });
  manager.start();
  manager.register(options.agentId);
  cleanups.push(async () => {
    await daemonLocalClones.runtime.closeAll();
    await manager.stopAll();
  });

  return { tmpDir, manager, daemonLocalClones, localClones: daemonLocalClones.runtime, parentSessions, cloneSessions };
}

describe("createDaemon local clones E2E + simplified parent lifecycle", () => {
  it(
    "runs full Main <-> Clone round-trip, preserves clones across commit/reset, hibernates & switches " +
      "model/backend on model_switch/runtime_config_update and agent:stop, and wipes all state on bot:removed",
    async () => {
    const env = await setupManualCloneDaemon({
      bot: {
        id: "bot-e2e",
        name: "Elwira",
        discriminator: "8700",
        description: "Chief Algorithm",
        ownerName: "gus",
        ownerDiscriminator: "1813",
      },
      runnerKey: "rk_e2e",
      machineKey: "cmk_test",
      runtime: "codex",
      modelName: "gpt-5",
      autoComplete: true,
      getFollows: () => [],
      runtimeReport: healthyRuntimes("codex", "claude"),
    });
    const {
      tmpDir, sessions, currentWs, parentSession: mainSession, pushFrame, pushWake,
      apiFor, voucherOf, sendLocal, hasMember, createClone, commitReset, getCloudPulls,
    } = env;

    // Create clone via local proxy
    const { handle: cloneHandle, session: cloneSession } = await createClone("Investigate E2E");
    expect(cloneSession.isClone).toBe(true);
    expect(cloneSession.standingPrompt).toContain("one single self");
    expect(cloneSession.standingPrompt).toContain("## Memory");
    // No main guides synced into clone cwd
    expect(fs.existsSync(path.join(cloneSession.workingDirectory, "alook-doc.md"))).toBe(false);
    expect(fs.existsSync(path.join(cloneSession.workingDirectory, "alook-memory.md"))).toBe(false);

    // Main opens /.local/clones/#1 (unmentioned root does NOT spuriously wake clone) and mentions clone in #1
    await sendLocal("/.local/clones", "E2E task");
    await sendLocal("/.local/clones/#1", `@${cloneHandle} report back`);
    await vi.waitFor(() => expect(cloneSession.sentPrompts.some((p) => p.includes("report back"))).toBe(true));
    // Idle clone wake uses atomic autoAck (no [ack:lxxx] beacon), so clone replies directly without --ack
    expect(/\[ack:(l[0-9a-f]{3})\]/.exec(cloneSession.sentPrompts.at(-1)!)).toBeNull();

    // Clone replies mentioning main bot -> main receives direct local wake with 0 extra cloud inbox pulls
    const pullsBeforeCloneReply = getCloudPulls();
    await sendLocal("/.local/clones/#1", "@Elwira#8700 all green", apiFor(cloneSession));
    await vi.waitFor(() => expect(mainSession.sentPrompts.some((p) => p.includes("all green"))).toBe(true));
    expect(getCloudPulls()).toBe(pullsBeforeCloneReply);

    // Persist a marker file inside clone `.alook/` so we prove it survives reset/model_switch/agent:stop
    const cloneAlookMarker = writeMarkerFile(
      path.join(cloneSession.workingDirectory, ".alook", "persisted.txt"),
      "clone-1-state",
    );
    const jsonlPath = path.join(tmpDir, "state", "local-clones", "bot-e2e.jsonl");
    const clonesJsonPath = path.join(tmpDir, "state", "local-clones", "bot-e2e.clones.json");
    const expectStatePersisted = () => {
      expect(fs.existsSync(jsonlPath)).toBe(true);
      expect(fs.existsSync(clonesJsonPath)).toBe(true);
      expect(fs.readFileSync(cloneAlookMarker, "utf8")).toBe("clone-1-state");
    };
    const wakeAndAssertClone = async (
      api: ReturnType<typeof apiFor>,
      expectedCount: number,
      expected: { backend?: string; model?: string; resumeId?: string; prompt: string },
    ) => {
      await sendLocal("/.local/clones/#1", `@${cloneHandle} ${expected.prompt}`, api);
      await vi.waitFor(() => expect(sessions.length).toBe(expectedCount));
      const session = sessions[expectedCount - 1]!;
      expect(session.isClone).toBe(true);
      if (expected.backend !== undefined) expect(session.requestedBackend).toBe(expected.backend);
      if (expected.model !== undefined) expect(session.requestedModel).toBe(expected.model);
      expect(session.requestedResumeSessionId).toBe(expected.resumeId);
      await vi.waitFor(() => expect(session.sentPrompts.some((p) => p.includes(expected.prompt))).toBe(true));
      return session;
    };

    const expectStopped = (...stopped: ManualDaemonSession[]) =>
      Promise.all(stopped.map((s) => vi.waitFor(() => expect(s.stopped).toBe(true))));
    const waitSessions = (count: number) => vi.waitFor(() => expect(sessions.length).toBe(count));

    // 1. Local `alook commit` (reset: true) preserves live clones untouched!
    await commitReset("memory reviewed");
    await expectStopped(mainSession);
    expect(cloneSession.stopped).toBe(false);
    expectStatePersisted();

    // 2. Re-wake main bot and run `agent:reset` -> live clone STILL untouched!
    pushWake({ launchId: "launch-main-2", config: namedCfg("codex", "gpt-5"), latestSeq: 2 });
    await waitSessions(3);
    const mainSession2 = sessions[2]!;
    pushFrame("agent:reset", { launchId: "launch-main-reset", config: namedCfg("codex", "gpt-5") });
    await expectStopped(mainSession2);
    await waitSessions(4);
    expect(cloneSession.stopped).toBe(false);

    // 3. Same-backend `agent:model_switch` hibernates live clone (old CLI stopped, handle + .alook/ preserved)
    //    and next wake lazily --resumes on the new model; newly created clones also inherit the new model!
    pushFrame("agent:model_switch", { launchId: "launch-main-3", config: namedCfg("codex", "gpt-5.4", 2) });
    await expectStopped(cloneSession);
    await waitSessions(5);
    expect(fs.readFileSync(cloneAlookMarker, "utf8")).toBe("clone-1-state");
    const mainVoucher3 = voucherOf(sessions[4]!);
    const mainApi3 = apiFor(sessions[4]!);
    expect(await hasMember(cloneHandle, mainApi3)).toBe(true);

    // Main idle wake retains [ack:lxxx] until explicitly acked (C-P0-3), then wakes hibernated clone1 on gpt-5.4!
    const mainIdleBeacon = /\[ack:(l[0-9a-f]{3})\]/.exec(mainSession.sentPrompts.at(-1)!)?.[1] ?? null;
    expect(mainIdleBeacon).not.toBeNull();
    await mainApi3.inboxPull({ agentId: "", ack: mainIdleBeacon! });
    const resumedSameBackend = await wakeAndAssertClone(mainApi3, 6, {
      backend: "codex",
      model: "gpt-5.4",
      resumeId: `bs-${cloneSession.id}`,
      prompt: "resume on gpt-5.4",
    });

    // New clone created after model_switch also inherits gpt-5.4
    const { handle: clone2Handle, session: cloneSession2 } = await createClone(
      "After model switch",
      undefined,
      mainVoucher3,
    );
    expect(cloneSession2.isClone).toBe(true);
    expect(cloneSession2.requestedBackend).toBe("codex");
    expect(cloneSession2.requestedModel).toBe("gpt-5.4");

    // 3b. Cross-backend `agent:model_switch` (codex -> claude) hibernates live clones and wakes fresh on new backend!
    pushFrame("agent:model_switch", {
      launchId: "launch-main-4",
      config: namedCfg("claude", "claude-sonnet-4-6", 3),
    });
    await expectStopped(resumedSameBackend, cloneSession2);
    await waitSessions(8);
    const mainApi4 = apiFor(sessions[7]!);
    const wokeCrossBackend = await wakeAndAssertClone(mainApi4, 9, {
      backend: "claude",
      model: "claude-sonnet-4-6",
      resumeId: undefined,
      prompt: "wake on claude",
    });

    // 3c. `agent:runtime_config_update` (rev 4, claude-opus-4-6) also hibernates live clone and resumes on new model!
    pushFrame("agent:runtime_config_update", { config: namedCfg("claude", "claude-opus-4-6", 4) });
    await expectStopped(wokeCrossBackend);
    const resumedAfterConfigUpdate = await wakeAndAssertClone(mainApi4, 10, {
      backend: "claude",
      model: "claude-opus-4-6",
      resumeId: `bs-${wokeCrossBackend.id}`,
      prompt: "wake on opus",
    });

    // 4. `agent:stop` hibernates live clones (stops CLI sessions, preserves handles, .clones.json, .alook/)
    pushFrame("agent:stop");
    await expectStopped(resumedAfterConfigUpdate);
    expectStatePersisted();

    // Re-wake main bot after pause: both handles remain in members, and messaging clone1 lazy-resumes its session!
    pushWake({ launchId: "launch-main-5", config: namedCfg("claude", "claude-opus-4-6", 4), latestSeq: 3 });
    await waitSessions(11);
    const mainApi5 = apiFor(sessions[10]!);
    expect(await hasMember(cloneHandle, mainApi5)).toBe(true);
    expect(await hasMember(clone2Handle, mainApi5)).toBe(true);

    const resumedClone1 = await wakeAndAssertClone(mainApi5, 12, {
      resumeId: `bs-${resumedAfterConfigUpdate.id}`,
      prompt: "resume after agent:stop",
    });

    // 5. `bot:removed` permanently wipes live & hibernated clones, JSONL, .clones.json, and workspace dir
    const agentWorkspaceDir = cloneAgentWorkspaceDir(
      path.join(tmpDir, "state", "local-clones", "workspaces"),
      "bot-e2e",
    );
    expect(fs.existsSync(agentWorkspaceDir)).toBe(true);
    currentWs().pushFrame({ type: "bot:removed", botId: "bot-e2e", reason: "deleted" });
    await expectStopped(resumedClone1);
    for (const removedPath of [jsonlPath, clonesJsonPath, agentWorkspaceDir]) {
      await vi.waitFor(() => expect(fs.existsSync(removedPath)).toBe(false));
    }
  });
});

describe("createDaemon — merge local clones working status and token usage into parent bot", () => {
  it("merges working status across parent + multiple clones, preserves cloud wake while parent is idle, and resyncs running on reconnect", async () => {
    const env = await setupManualCloneDaemon();
    const {
      parentSession, sendLocal, dispatchToClone, waitState, finishParentToIdle,
      activityFrames, createClone, pushWake, reconnectWs,
    } = env;
    const finishExpectingStillRunning = async (sess: ManualDaemonSession, ws: FakeWs) => {
      const before = activityFrames(ws).length;
      sess.finishTurn();
      await sess.waitEventsDrained();
      expect(activityFrames(ws).slice(before).some((f) => f.state === "idle")).toBe(false);
    };
    const latestReady = (ws: FakeWs) =>
      (ws.sent as Array<{ type?: string; runningAgents?: string[] }>).filter((f) => f.type === "ready").at(-1);

    // 1. Parent finishes -> transitions to idle
    await finishParentToIdle();

    // 2. Parent idle + clone 1 working -> parent reported as running
    await sendLocal("/.local/clones", "Task 1 root");
    await sendLocal("/.local/clones", "Task 2 root");
    const c1 = await env.spawnBusyClone("Worker 1", "start task 1");
    const c2 = await createClone("Worker 2");

    // Verify WS reconnect resyncs parent as running while only clone 1 is working
    const reconnectedWs = await reconnectWs();
    await vi.waitFor(() => {
      expect(latestReady(reconnectedWs)?.runningAgents).toContain("bot-parent");
      expect(activityFrames(reconnectedWs).some((f) => f.state === "running")).toBe(true);
    }, { timeout: 4_000 });

    // 3. Parent idle + clone 1 & clone 2 working -> clone 1 finishes -> STILL running -> clone 2 finishes -> idle
    await dispatchToClone("/.local/clones/#2", `@${c2.handle} start task 2`, c2.session);
    await finishExpectingStillRunning(c1.session, reconnectedWs);

    c2.session.finishTurn();
    await waitState("idle", reconnectedWs);

    // 4. Parent idle + clone 1 working -> cloud agent:wake STILL wakes idle parent immediately
    await dispatchToClone("/.local/clones/#1", `@${c1.handle} overlap work`, c1.session, 2);
    await waitState("running", reconnectedWs);

    const wakeParent = async (launchId: string, latestSeq: number) => {
      const before = parentSession.sentPrompts.length;
      pushWake({ launchId, latestSeq }, reconnectedWs);
      await vi.waitFor(() => expect(parentSession.sentPrompts.length).toBe(before + 1));
    };
    await wakeParent("launch-parent-2", 2);

    // 5. Parent working + clone 1 working -> parent finishes first -> STILL running -> clone 1 finishes -> idle
    await finishExpectingStillRunning(parentSession, reconnectedWs);
    c1.session.finishTurn();
    await waitState("idle", reconnectedWs);

    // 6. Parent working + clone 1 working -> clone 1 finishes first -> STILL running -> parent finishes -> idle
    await wakeParent("launch-parent-3", 3);
    await waitState("running", reconnectedWs);

    await dispatchToClone("/.local/clones/#1", `@${c1.handle} third work`, c1.session, 3);
    await finishExpectingStillRunning(c1.session, reconnectedWs);

    parentSession.finishTurn();
    await waitState("idle", reconnectedWs);

    // Verify WS reconnect once parent & all clones are idle omits idle resident parent from ready.runningAgents
    const idleReconnectedWs = await reconnectWs();
    await vi.waitFor(() => {
      const readyAfterIdle = latestReady(idleReconnectedWs);
      expect(readyAfterIdle).toBeDefined();
      expect(readyAfterIdle?.runningAgents).not.toContain("bot-parent");
    }, { timeout: 4_000 });
  });

  it("returns parent cleanly to idle when a working clone is deleted, crashed, or stopped via agent:stop", async () => {
    const {
      parentSession, sendLocal, waitState, finishParentToIdle,
      hasMember, spawnBusyClone, deleteClone, pushFrame,
    } = await setupManualCloneDaemon();

    await finishParentToIdle();
    await sendLocal("/.local/clones", "Teardown root");

    // Case A: working clone deleted explicitly
    const cDel = await spawnBusyClone("Delete while busy", "run");
    await deleteClone(cDel.handle);
    await waitState("idle");

    // Case B: working clone crashes unexpectedly -> parent receives crash notice, finishes turn, returns cleanly to idle
    const cCrash = await spawnBusyClone("Crash while busy", "crash test");
    const parentPromptsBeforeCrash = parentSession.sentPrompts.length;
    cCrash.session.crash("segfault");
    await vi.waitFor(() => expect(parentSession.sentPrompts.length).toBe(parentPromptsBeforeCrash + 1));
    await finishParentToIdle();

    // Case C: working clone hibernated via agent:stop -> parent returns cleanly to idle while clone handle stays preserved
    const cStop = await spawnBusyClone("Stop while busy", "stop test");
    pushFrame("agent:stop");
    await vi.waitFor(() => expect(cStop.session.stopped).toBe(true));
    await waitState("idle");
    expect(await hasMember(cStop.handle)).toBe(true);
  });

  it("aggregates clone token usage with model attribution, identity dedup, and terminal delete/shutdown draining into parent bot", async () => {
    const env = await setupManualCloneDaemon();
    const {
      parentSession, sendLocal, dispatchToClone,
      idleFrames, latestIdleUsage, createClone, deleteClone, tmpDir, daemon,
    } = env;

    // Parent emits token usage during its own turn with shared identity source + index 0
    const sharedIdentity = { source: "native:shared", index: 0, occurredAt: new Date().toISOString() };
    const pushUsage = (
      session: ManualDaemonSession,
      source: string,
      usage: { input: number; output: number; cache: number },
      extra: Record<string, unknown> = {},
    ) => session.push({ type: "token_usage", source, usage, ...extra });
    const breakdown = (model: string, input: number, output: number, cache: number) =>
      expect.objectContaining({
        backendId: "codex-cli",
        model,
        metrics: expect.objectContaining({ input, output, cache }),
      });

    pushUsage(parentSession, "codex_parent", { input: 50, output: 10, cache: 5 }, {
      model: "gpt-5",
      identity: sharedIdentity,
    });

    for (let i = 1; i <= 4; i += 1) {
      await sendLocal("/.local/clones", `Usage root ${i}`);
    }
    const c1 = await createClone("Usage worker 1");
    const c2 = await createClone("Usage worker 2");
    await dispatchToClone("/.local/clones/#1", `@${c1.handle} compute A`, c1.session);
    await dispatchToClone("/.local/clones/#2", `@${c2.handle} compute B`, c2.session);

    // Parent finishes while clones are still working -> no idle frame yet
    parentSession.finishTurn();

    // Clone 1 observes a runtime model and emits usage with the SAME raw identity source + index 0 as parent
    // (`clone:${handle}:` prefix must prevent collision with parent and sibling clones).
    c1.session.push({
      type: "model_observed",
      observation: { model: "gpt-5.4", source: "response" },
      attribution: { scope: "root" },
    });
    pushUsage(c1.session, "codex_clone_1", { input: 100, output: 20, cache: 10 }, { identity: sharedIdentity });
    c1.session.finishTurn();

    // Clone 2 also emits the SAME raw identity source + index 0 (distinct from parent and c1),
    // then replays the exact same identity on c2 (must deduplicate and not double-count).
    for (const source of ["codex_clone_2", "codex_clone_2_replay"]) {
      const c2Usage = { input: 200, output: 30, cache: 15 };
      pushUsage(c2.session, source, c2Usage, {
        byModel: [{ model: "gpt-5-mini", usage: c2Usage }],
        identity: sharedIdentity,
      });
    }

    await parentSession.waitEventsDrained();
    await c1.session.waitEventsDrained();
    await c2.session.waitEventsDrained();
    expect(idleFrames()).toHaveLength(0);

    // Clone 2 finishes -> parent transitions to idle with exact aggregated usage across parent + c1 + c2
    c2.session.finishTurn();
    await vi.waitFor(() => {
      expect(latestIdleUsage()?.metrics).toMatchObject({ input: 350, output: 60, cache: 30 });
    });

    const firstIdleSnapshot = latestIdleUsage();
    expect(firstIdleSnapshot?.botId).toBe("bot-parent");
    expect(firstIdleSnapshot?.breakdowns).toEqual(expect.arrayContaining([
      breakdown("gpt-5", 50, 10, 5),
      breakdown("gpt-5.4", 100, 20, 10),
      breakdown("gpt-5-mini", 200, 30, 15),
    ]));

    // Clone 3 emits terminal token_usage during deleteClone -> attributed & uploaded to parent bot
    const c3 = await env.spawnBusyClone("Terminal delete usage", "delete usage", { channel: "/.local/clones/#3" });
    c3.session.onStopHook = () =>
      pushUsage(c3.session, "codex_clone_3_terminal", { input: 42, output: 8, cache: 2 }, { model: "gpt-5" });
    await deleteClone(c3.handle);
    await vi.waitFor(() => {
      expect(latestIdleUsage()?.metrics).toMatchObject({ input: 392, output: 68, cache: 32 });
    });

    // Clone 4 emits terminal token_usage during daemon.stop() -> persisted cleanly before sealAndDrain()
    const c4 = await env.spawnBusyClone(
      "Terminal shutdown usage",
      "shutdown usage",
      { channel: "/.local/clones/#4", waitRunning: false },
    );
    c4.session.onStopHook = () =>
      pushUsage(c4.session, "codex_clone_4_shutdown", { input: 11, output: 3, cache: 0 }, { model: "gpt-5" });
    await daemon.stop();

    const usageFile = JSON.parse(
      fs.readFileSync(path.join(tmpDir, "state", ".telemetry", "daily-token-usage.json"), "utf8"),
    ) as { bots: Record<string, Array<{ metrics: { input: number; output: number; cache: number } }>> };
    expect(usageFile.bots["bot-parent"]?.at(-1)?.metrics).toMatchObject({ input: 403, output: 71, cache: 32 });
  });

  it("accumulates additive per-worker activeMs across parent + concurrent clones and syncs dailyUsage on turn completion while another clone stays running", async () => {
    let clockOffsetMs = 0;
    const realDateNow = Date.now.bind(Date);
    const realPerfNow = performance.now.bind(performance);
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + clockOffsetMs);
    const perfNowSpy = vi.spyOn(performance, "now").mockImplementation(() => realPerfNow() + clockOffsetMs);
    try {
      const { parentSession, sendLocal, dispatchToClone, activityFrames, idleFrames, latestIdleUsage, createClone } =
        await setupManualCloneDaemon();

      await sendLocal("/.local/clones", "Active time root 1");
      await sendLocal("/.local/clones", "Active time root 2");
      const c1 = await createClone("Active worker 1");
      const c2 = await createClone("Active worker 2");

      await dispatchToClone("/.local/clones/#1", `@${c1.handle} work A`, c1.session);
      await dispatchToClone("/.local/clones/#2", `@${c2.handle} work B`, c2.session);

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
      expect(idleFrames()).toHaveLength(0);

      // Parent + c2 continue concurrently for another 5s, then both finish
      clockOffsetMs += 5_000;
      parentSession.finishTurn();
      c2.session.finishTurn();

      await vi.waitFor(() => {
        const totalActiveMs = latestIdleUsage()?.metrics.activeMs ?? 0;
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
    const { parentSession, sendLocal, idleFrames, latestIdleUsage, spawnBusyClone } =
      await setupManualCloneDaemon({
        runtime: "agy",
        modelName: "gemini-2.5-pro",
        providerQuotaReader: async () => null,
      });

    // Parent marks token usage unavailable for today
    parentSession.push({
      type: "token_usage_status",
      source: "agy.acp",
      status: "unavailable",
    });
    parentSession.finishTurn();
    const unavailableMetrics = { input: null, output: null, cache: null };
    await vi.waitFor(() => expect(latestIdleUsage()?.metrics).toMatchObject(unavailableMetrics));

    // Clone opens, runs a turn, and finishes -> must NOT clear parent's tokenUsageAvailability
    await sendLocal("/.local/clones", "Availability root");
    const c1 = await spawnBusyClone("Availability guard", "work");

    const idleCountBefore = idleFrames().length;
    c1.session.finishTurn();
    await vi.waitFor(() => expect(idleFrames().length).toBeGreaterThan(idleCountBefore));
    expect(latestIdleUsage()?.metrics).toMatchObject(unavailableMetrics);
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
    let wsClockNow = Date.now();

    const env = await setupManualCloneDaemon({
      getFollows: () => follows,
      getMarkedBotIds: () => markedBotIds,
      clockNow: () => wsClockNow,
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
      parentSession, sendLocal, waitState, finishParentToIdle, activityFrames,
      currentWs, reconnectWs, getFollowFetches, getResyncWakesCalls,
    } = env;

    // 1. Parent finishes initial turn -> idle -> follow watchdog arms timer for followed channel
    await finishParentToIdle();
    await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));

    // 2. Parent delegates work to a clone while parent remains idle -> watchdog pauses timer
    await sendLocal("/.local/clones", "Follow reconnect task");
    const c1 = await env.spawnBusyClone("Follow reconnect worker", "work on watched channel");
    expect(activeTimers()).toHaveLength(0);

    // 3. Simulate prolonged >=2m WS disconnect + reconnect while parent is idle and clone is still working
    markedBotIds = ["bot-parent"];
    const promptsBeforeReconnect = parentSession.sentPrompts.length;
    const followFetchesBefore = getFollowFetches();
    const resyncCallsBefore = getResyncWakesCalls();

    await reconnectWs(() => { wsClockNow += 2 * 60_000; });
    currentWs().pushFrame({ type: "pong" });
    await vi.waitFor(() => expect(getFollowFetches()).toBeGreaterThan(followFetchesBefore));
    await vi.waitFor(() => expect(getResyncWakesCalls()).toBeGreaterThan(resyncCallsBefore));
    await vi.waitFor(() => expect(activityFrames(currentWs()).some((f) => f.state === "running")).toBe(true));
    await new Promise((r) => setTimeout(r, 50));

    // Advance follow clock well past 1m + 5m while clone is still working:
    // 0 active follow timers, 0 spurious idle reminders, and 0 spurious marked recovery messages.
    followNow += 10 * 60_000;
    expect(activeTimers()).toHaveLength(0);
    expect(parentSession.sentPrompts).toHaveLength(promptsBeforeReconnect);

    // 4. Finish clone -> parent returns to idle -> watchdog resumes and arms timer -> reminder fires normally
    c1.session.finishTurn();
    await waitState("idle", currentWs());
    await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));

    const nextTimer = activeTimers()[0]!;
    followNow += nextTimer.delay;
    nextTimer.fired = true;
    nextTimer.callback();

    await vi.waitFor(() => expect(parentSession.sentPrompts).toHaveLength(promptsBeforeReconnect + 1));
    expect(parentSession.sentPrompts.at(-1)).toContain("/demo#1234/watch");

    // 5. Once parent finishes the reminder turn and has 0 working clones, a prolonged >=2m WS reconnect
    //    delivers markedReconnectMessage normally (proving suppression above was strictly due to the working clone).
    parentSession.finishTurn();
    await waitState("idle", currentWs());
    const promptsBeforeIdleReconnect = parentSession.sentPrompts.length;
    await reconnectWs(() => { wsClockNow += 2 * 60_000; });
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
    const {
      parentSession, sendLocal, waitState, finishParentToIdle,
      hasMember, commitReset, spawnBusyClone, deleteClone,
    } = env;

    await finishParentToIdle();

    // 1. Create clone and complete turn 1 -> externalSessionId (`bs-ms-2`) saved
    await sendLocal("/.local/clones", "Hibernate E2E root");
    const c1 = await spawnBusyClone("Hibernate E2E worker", "first pass");
    const firstExternalId = `bs-${c1.session.id}`;
    c1.session.finishTurn();
    await waitState("idle");

    // 2. Idle timeout stops the CLI session silently while keeping handle in /.local/clones members
    await vi.waitFor(() => expect(c1.session.stopped).toBe(true));
    expect(await hasMember(c1.handle, undefined, { online: true })).toBe(true);

    // 3. New @handle lazily wakes clone WITH ctx.config.sessionId === firstExternalId
    const wakeAndAssertPrompt = async (handle: string, text: string, expectedLen: number, expectedResume?: string) => {
      await sendLocal("/.local/clones/#1", `@${handle} ${text}`);
      await vi.waitFor(() => expect(cloneSessions).toHaveLength(expectedLen));
      const session = cloneSessions[expectedLen - 1]!;
      expect(session.requestedResumeSessionId).toBe(expectedResume);
      await vi.waitFor(() => expect(session.sentPrompts).toHaveLength(1));
      expect(session.sentPrompts[0]).toContain(text);
      return session;
    };
    const resumed = await wakeAndAssertPrompt(c1.handle, "second pass", 2, firstExternalId);
    await waitState("running");
    const secondExternalId = `bs-${resumed.id}`;
    resumed.finishTurn();
    await waitState("idle");
    await vi.waitFor(() => expect(resumed.stopped).toBe(true));

    // 4. Stale resume returning reset_required falls back cleanly to a fresh session without losing message
    rejectNextResume = true;
    const fallback = await wakeAndAssertPrompt(c1.handle, "fallback pass", 4, undefined);
    expect(cloneSessions[2]!.requestedResumeSessionId).toBe(secondExternalId);
    fallback.finishTurn();
    await waitState("idle");
    await vi.waitFor(() => expect(fallback.stopped).toBe(true));

    // 5. Explicit DELETE on hibernated clone succeeds and removes it from members
    await deleteClone(c1.handle);
    expect(await hasMember(c1.handle)).toBe(false);

    // 6. Parent commit(reset: true) preserves hibernated clones intact (and they can still lazy-resume!)
    const c2 = await spawnBusyClone("Hibernated before reset", "before reset", { waitRunning: false });
    const c2ExternalId = `bs-${c2.session.id}`;
    c2.session.finishTurn();
    await vi.waitFor(() => expect(c2.session.stopped).toBe(true));
    expect(await hasMember(c2.handle)).toBe(true);

    await commitReset("reset preserves hibernated clones");
    await vi.waitFor(() => expect(parentSession.stopped).toBe(true));
    expect(await hasMember(c2.handle)).toBe(true);

    // Hibernated clone c2 still lazy-resumes after parent commit(reset: true)!
    const resumedC2 = await wakeAndAssertPrompt(c2.handle, "after reset", cloneSessions.length + 1, c2ExternalId);
    resumedC2.finishTurn();
  });

  it("P2-3(b): parent idle_stop and reset preserve both hibernated and live clones; onBotCommand(model_switch|stop) hibernates live clones for lazy --resume; onBotCommand(removed) wipes everything", async () => {
    const { tmpDir, manager, daemonLocalClones, localClones, parentSessions, cloneSessions } =
      setupDirectCloneManager({
        prefix: "alook-parent-idle-stop-",
        agentId: "bot-parent",
        idleTimeoutMs: 40,
        managerIdleTimeoutMs: 60,
        managerTickIntervalMs: 15,
        deliverToManager: true,
      });

    const sendParent = (threadSeq: number | null, text: string) =>
      localClones.sendMessage("bot-parent", { isMain: true }, { threadSeq, text });
    const wakeClone = async (threadSeq: number, text: string, expectedCount: number) => {
      sendParent(threadSeq, text);
      await vi.waitFor(() => expect(cloneSessions).toHaveLength(expectedCount));
      const session = cloneSessions[expectedCount - 1]!;
      await vi.waitFor(() => expect(session.sentPrompts).toHaveLength(1));
      return session;
    };

    const getClone = (handle: string) => localClones.store.getClone("bot-parent", handle);

    // 1. Wake parent bot and complete its turn so parent becomes idle-eligible
    manager.deliver("bot-parent", { id: "m-parent-1", text: "boot parent" });
    await vi.waitFor(() => expect(parentSessions).toHaveLength(1));
    await vi.waitFor(() => expect(parentSessions[0]!.sentPrompts).toHaveLength(1));
    parentSessions[0]!.finishTurn();

    // 2. Spawn Clone A -> run 1 turn in thread #1 -> let Clone A idle-hibernate with saved externalSessionId + .alook/
    sendParent(null, "Thread A root");
    sendParent(null, "Thread B root");
    const cA = await localClones.createClone("bot-parent", "Hibernated clone");
    const wsRoot = path.join(tmpDir, "local-clones", "workspaces");
    const cADir = cloneWorkspaceDir(wsRoot, "bot-parent", cA.handle);
    const cAStateFile = writeMarkerFile(path.join(cADir, ".alook", "pi-durable", "state.sqlite"), "persisted-clone-a");

    const sA1 = await wakeClone(1, `@${cA.handle} task A1`, 1);
    const cASessionId = `bs-${sA1.id}`;
    sA1.finishTurn();
    await vi.waitFor(() => expect(sA1.stopped).toBe(true));

    // 3. Spawn Clone B in its own thread #2 and keep it LIVE & WORKING while parent bot hits idle_stop
    const cB = await localClones.createClone("bot-parent", "Live working clone");
    const sB1 = await wakeClone(2, `@${cB.handle} long task B`, 2);
    expect(localClones.hasWorkingClones("bot-parent")).toBe(true);

    // 4. Parent bot voluntarily hibernates via idle_stop
    await vi.waitFor(() => expect(parentSessions[0]!.stopped).toBe(true), { timeout: 3_000 });
    await vi.waitFor(() => expect(manager.hasLiveSession("bot-parent")).toBe(false));

    // Assert: idle_stop preserved BOTH hibernated Clone A and live Clone B
    expect(getClone(cA.handle)?.externalSessionId).toBe(cASessionId);
    expect(fs.readFileSync(cAStateFile, "utf8")).toBe("persisted-clone-a");
    expect(getClone(cB.handle)).not.toBeNull();
    expect(sB1.stopped).toBe(false);
    expect(localClones.hasWorkingClones("bot-parent")).toBe(true);

    // 5. While parent is asleep, waking hibernated Clone A in thread #1 still resumes with cASessionId
    const sA2 = await wakeClone(1, `@${cA.handle} task A2`, 3);
    expect(sA2.requestedResumeSessionId).toBe(cASessionId);
    const cAResumedSessionId = `bs-${sA2.id}`;
    sA2.finishTurn();

    // 6. Clone B reports back to parent in thread #2 -> wakes sleeping parent bot cleanly
    const cBSessionId = `bs-${sB1.id}`;
    const cBDir = cloneWorkspaceDir(wsRoot, "bot-parent", cB.handle);
    const cBStateFile = writeMarkerFile(path.join(cBDir, ".alook", "pi-durable", "state.sqlite"), "persisted-clone-b");
    const expectBothStateFiles = () => {
      expect(fs.readFileSync(cAStateFile, "utf8")).toBe("persisted-clone-a");
      expect(fs.readFileSync(cBStateFile, "utf8")).toBe("persisted-clone-b");
    };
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
    await vi.waitFor(() => expect(sA2.stopped).toBe(true));
    await manager.resetSession("bot-parent", { runtimeConfig: namedCfg("codex-cli", "gpt-5"), launchId: "reset-1" });
    expect(getClone(cA.handle)?.externalSessionId).toBe(cAResumedSessionId);
    expect(getClone(cB.handle)).not.toBeNull();
    expect(sB1.stopped).toBe(false);
    expectBothStateFiles();

    // 8. onBotCommand("model_switch") defers working Clone B until turn boundary (C-P1-1), then converges to gpt-5.4!
    await manager.switchModel("bot-parent", {
      runtimeConfig: namedCfg("codex-cli", "gpt-5.4", 2),
      launchId: "ms-1",
      rewakePrompt: "model switched",
    });
    await daemonLocalClones.onBotCommand("bot-parent", "model_switch");
    expect(sB1.stopped).toBe(false);
    sB1.finishTurn();
    await vi.waitFor(() => expect(sB1.stopped).toBe(true));
    expect(localClones.hasWorkingClones("bot-parent")).toBe(false);
    expect(localClones.store.listClones("bot-parent")).toHaveLength(2);
    expectBothStateFiles();

    // Subsequent message in thread #2 lazy-resumes Clone B with its saved session ID,
    // then onBotCommand("stop") hibernates it.
    localClones.pullInbox("bot-parent", { isMain: true });
    const sB2 = await wakeClone(2, `@${cB.handle} resume after model_switch`, 4);
    expect(sB2.requestedResumeSessionId).toBe(cBSessionId);

    await daemonLocalClones.onBotCommand("bot-parent", "stop");
    await manager.stop("bot-parent");
    expect(sB2.stopped).toBe(true);
    expect(localClones.store.listClones("bot-parent")).toHaveLength(2);

    // 9. onBotCommand("removed") permanently deletes all live & hibernated clones and agent workspace dir
    await daemonLocalClones.onBotCommand("bot-parent", "removed");
    expect(localClones.store.listClones("bot-parent")).toEqual([]);
    expect(fs.existsSync(cADir)).toBe(false);
    expect(fs.existsSync(cBDir)).toBe(false);
    expect(fs.existsSync(cloneAgentWorkspaceDir(wsRoot, "bot-parent"))).toBe(false);
  });

  it("R5 P1-2: deferred agent:runtime_config_update while main bot is mid-turn immediately launches woken clones on rev 2 and ignores duplicate rev 2", async () => {
    const cloneSessions: ManualDaemonSession[] = [];
    const { parentSession, sendLocal, dispatchToClone, createClone, pushFrame } = await setupManualCloneDaemon({
      runtime: "codex-cli",
      modelName: "gpt-5",
      onCloneSessionCreated: (s) => cloneSessions.push(s),
    });

    // 1. Keep parentSession LIVE & MID-TURN (do NOT call parentSession.finishTurn())!
    expect(parentSession.stopped).toBe(false);
    await sendLocal("/.local/clones", "Deferred config root");
    const c1 = await createClone("Mid-turn config switch worker");
    expect(c1.session.requestedBackend).toBe("codex-cli");
    expect(c1.session.requestedModel).toBe("gpt-5");

    // Complete 1 turn on c1 so externalSessionId is saved on codex-cli
    await dispatchToClone("/.local/clones/#1", `@${c1.handle} turn on rev 1`, c1.session);
    c1.session.finishTurn();

    // 2. Send agent:runtime_config_update (rev 2, claude / claude-sonnet-4-6) while main bot is STILL mid-turn!
    //    Main's live session defers applying rev 2, while c1 is hibernated immediately.
    const rev2Config = namedCfg("claude", "claude-sonnet-4-6", 2);
    pushFrame("agent:runtime_config_update", { config: rev2Config });
    await vi.waitFor(() => expect(c1.session.stopped).toBe(true));
    expect(parentSession.stopped).toBe(false);

    // 3. BEFORE main finishes its turn, wake c1 -> MUST launch on rev 2 (claude / claude-sonnet-4-6, fresh session)!
    await sendLocal("/.local/clones/#1", `@${c1.handle} wake on deferred rev 2`);
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(2));
    const wokeRev2 = cloneSessions[1]!;
    expect(wokeRev2.requestedBackend).toBe("claude");
    expect(wokeRev2.requestedModel).toBe("claude-sonnet-4-6");
    expect(wokeRev2.requestedResumeSessionId).toBeUndefined();
    await vi.waitFor(() => expect(wokeRev2.sentPrompts).toHaveLength(1));
    expect(wokeRev2.sentPrompts[0]).toContain("wake on deferred rev 2");

    // 4. Duplicate agent:runtime_config_update (same rev 2) while main is STILL mid-turn must NOT spuriously re-hibernate c1!
    pushFrame("agent:runtime_config_update", { config: rev2Config });
    await new Promise((r) => setTimeout(r, 40));
    expect(wokeRev2.stopped).toBe(false);
    expect(parentSession.stopped).toBe(false);
    wokeRev2.finishTurn();
    parentSession.finishTurn();
  });

  it("Cecilia P1-3 regression: failed cold spawn of main bot never advances LocalClonesStore read cursor, while warm-idle live main auto-acks", async () => {
    let failParentOpen = true;
    const { manager, localClones: runtime, parentSessions } = setupDirectCloneManager({
      prefix: "alook-clones-p1-3-",
      agentId: "bot-cold",
      stateRootSubdir: "state",
      autoComplete: true,
      driverCaps: { sessionLifetime: "persistent", midTurnDelivery: "steer" },
      includeCredentialProxy: true,
      shouldFailParentOpen: () => failParentOpen,
    });

    const c1 = await runtime.createClone("bot-cold", "Cold-spawn reporter");
    const sendFromClone = (text: string) =>
      runtime.sendMessage("bot-cold", { isMain: false, cloneHandle: c1.handle }, { threadSeq: null, text });
    // 1. Cold main + failed spawn -> report MUST remain unread in LocalClonesStore
    sendFromClone("@HelperBot#0001 critical report must survive cold-spawn crash");
    await new Promise((r) => setTimeout(r, 40));
    expect(parentSessions).toHaveLength(0);
    expect(runtime.store.checkAlignment("bot-cold", "HelperBot#0001", null, true)).toMatchObject({
      blocked: true,
      unreadCount: 1,
    });
    expect(runtime.pullInbox("bot-cold", { isMain: true }).messages.map((m) => m.content.text)).toEqual([
      "@HelperBot#0001 critical report must survive cold-spawn crash",
    ]);

    // 2. Live warm-idle main (status === "running" && !turnActive) also retains [ack:lxxx] on enqueue (C-P0-3)
    failParentOpen = false;
    manager.deliver("bot-cold", { id: "warmup-1", text: "warmup" });
    await vi.waitFor(() => expect(parentSessions).toHaveLength(1));
    await vi.waitFor(() =>
      expect(manager.snapshot().agents["bot-cold"]).toMatchObject({ status: "running", turnActive: false }),
    );

    sendFromClone("@HelperBot#0001 warm-idle report");
    await vi.waitFor(() => expect(parentSessions[0]!.sentPrompts).toHaveLength(2));
    expect(parentSessions[0]!.sentPrompts[1]).toContain("warm-idle report");
    const warmBeacon = /\[ack:(l[0-9a-f]{3})\]/.exec(parentSessions[0]!.sentPrompts[1]!)?.[1] ?? null;
    expect(warmBeacon).not.toBeNull();
    expect(runtime.store.checkAlignment("bot-cold", "HelperBot#0001", null, true).blocked).toBe(true);
    runtime.pullInbox("bot-cold", { isMain: true }, { ack: warmBeacon! });
    expect(runtime.store.checkAlignment("bot-cold", "HelperBot#0001", null, true).blocked).toBe(false);
  });

  it("createDaemon E2E: soft-delete hides from telemetry & persists across daemon restart, recover resumes exact sessionId, startup GC purges expired clones, and bot:removed wipes active + soft-deleted", async () => {
    const sharedDir = createTmpDir("alook-clones-soft-e2e-");
    const clonesStateDir = path.join(sharedDir, "state", "local-clones");
    const expiredWorkspace = path.join(clonesStateDir, "workspaces", "bot-expired", "OldBot_0001_9999");
    fs.mkdirSync(expiredWorkspace, { recursive: true });
    fs.writeFileSync(
      path.join(clonesStateDir, "bot-expired.clones.json"),
      JSON.stringify([{
        handle: "OldBot#0001#9999",
        purpose: "Expired",
        createdAt: "2026-12-01T00:00:00.000Z",
        deletedAt: Date.now() - 80 * 60 * 60 * 1000,
      }]),
    );

    const env1 = await setupManualCloneDaemon({ tmpDir: sharedDir, cloneSoftDeleteGcIntervalMs: 0 });
    expect(fs.existsSync(expiredWorkspace)).toBe(false);
    expect(fs.existsSync(path.join(clonesStateDir, "bot-expired.clones.json"))).toBe(false);

    await env1.finishParentToIdle();
    const c1 = await env1.spawnBusyClone("Survive soft-delete", "initial context", { channel: "/.local/clones" });
    c1.session.finishTurn();
    await env1.waitState("idle");

    expect(await env1.deleteClone(c1.handle)).toMatchObject({
      deleted: true,
      handle: c1.handle,
      softDeleted: true,
    });
    await vi.waitFor(() => expect(c1.session.stopped).toBe(true));
    const lastCloneFrame = [
      ...(env1.currentWs().sent as Array<{ type?: string; clones?: unknown[] }>),
    ].reverse().find((f) => f.type === "agent_clones" || Array.isArray(f.clones));
    expect(lastCloneFrame?.clones ?? []).toEqual([]);

    await env1.daemon.stop();
    const env2 = await setupManualCloneDaemon({ tmpDir: sharedDir, cloneSoftDeleteGcIntervalMs: 0 });
    env2.parentSession.finishTurn();
    const deletedBody = await env2.proxyJson<{ clones: Array<{ handle: string }> }>("clones/deleted");
    expect(deletedBody.clones.map((c) => c.handle)).toEqual([c1.handle]);
    expect(await env2.recoverClone(c1.handle)).toMatchObject({ recovered: c1.handle, status: "idle" });

    const beforeSessions = env2.sessions.length;
    await env2.sendLocal("/.local/clones", `@${c1.handle} continue with context`);
    await vi.waitFor(() => expect(env2.sessions.length).toBe(beforeSessions + 1));
    const resumedClone = env2.sessions.at(-1)!;
    expect(resumedClone.requestedResumeSessionId).toBe(`bs-${c1.session.id}`);
    await vi.waitFor(() => expect(resumedClone.hasActiveTurn).toBe(true));
    resumedClone.finishTurn();

    await env2.deleteClone(c1.handle);
    const c2 = await env2.createClone("Active at removal");
    const wsParentDir = path.join(clonesStateDir, "workspaces", "bot-parent");
    const workdirOf = (handle: string) => path.join(wsParentDir, handle.replace(/[^A-Za-z0-9._-]/g, "_"));
    const [c1Workdir, c2Workdir] = [workdirOf(c1.handle), workdirOf(c2.handle)];
    expect(fs.existsSync(c1Workdir)).toBe(true);
    expect(fs.existsSync(c2Workdir)).toBe(true);
    env2.currentWs().pushFrame({ type: "bot:removed", botId: "bot-parent", reason: "deleted" });
    await vi.waitFor(() => expect(fs.existsSync(c1Workdir)).toBe(false));
    await vi.waitFor(() => expect(fs.existsSync(c2Workdir)).toBe(false));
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
      runtimeReport: healthyRuntimes("claude", "codex-cli", "agy"),
      providerQuotaReader: async (backend) => {
        quotaPolls.push(backend);
        return null;
      },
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
      onSessionCreated: ({ handle, runtimeConfig }) => {
        capturedConfigs.push({ handle, runtimeConfig });
      },
    });
    const {
      sessions, parentSession, dispatchToClone, activityFrames,
      pushFrame, pushWake, proxyJson, createClone, recoverClone,
    } = env;
    parentSession.finishTurn();

    const assertIsolatedCfg = (
      handle: string,
      expected: { runtime: string; model: unknown; mode: unknown },
      extraCleared: ReadonlyArray<"command" | "envVars" | "disallowedTools"> = [],
    ) => {
      const cfg = capturedConfigs.find((c) => c.handle === handle)!.runtimeConfig!;
      expect(cfg.runtime).toBe(expected.runtime);
      expect(cfg.model).toEqual(expected.model);
      expect(cfg.mode).toEqual(expected.mode);
      for (const key of ["provider", "reasoningEffort", ...extraCleared] as const) {
        expect(cfg[key]).toBeUndefined();
      }
    };

    // 1. Cross-backend clone without --model: fresh RuntimeConfig (0 parent provider/mode/reasoningEffort/model!)
    const crossCreated = await createClone("Codex default", { backend: "codex-cli" });
    expect(crossCreated).toMatchObject({ backend: "codex-cli", model: null });
    assertIsolatedCfg(
      crossCreated.handle,
      { runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" } },
      ["command", "envVars", "disallowedTools"],
    );

    // 2. Same-backend --model override: keeps allowed parent mode, strips untrusted WS provider, clears reasoningEffort
    const sameCreated = await createClone("Sonnet check", { model: "claude-sonnet-4-6" });
    expect(sameCreated).toMatchObject({ backend: "claude", model: "claude-sonnet-4-6" });
    assertIsolatedCfg(sameCreated.handle, {
      runtime: "claude",
      model: { kind: "named", name: "claude-sonnet-4-6" },
      mode: { kind: "fast" },
    });

    // 3. Inheriting clone (no flags): inherits exact parent RuntimeConfig
    const inheritCreated = await createClone("Inherit default");

    // 4. Cross-backend clone turn emits token usage without model -> recorded under (codex-cli, null)
    await dispatchToClone("/.local/clones", `@${crossCreated.handle} run check`, crossCreated.session);
    crossCreated.session.push({ type: "token_usage", usage: { input: 777, output: 222, cache: 0 } });
    crossCreated.session.finishTurn();
    await vi.waitFor(() =>
      expect(
        activityFrames().some((f) =>
          f.dailyUsage?.some((d) =>
            d.breakdowns?.some((b) => b.backendId === "codex-cli" && b.model === null),
          ),
        ),
      ).toBe(true),
    );

    // Cross-backend quota-polling clone (agy) triggers refreshMachineQuota("agy") once when finishing a turn
    quotaPolls.length = 0;
    const agyCreated = await createClone("Agy quota check", { backend: "agy" });
    await dispatchToClone("/.local/clones", `@${agyCreated.handle} check`, agyCreated.session);
    agyCreated.session.finishTurn();
    await vi.waitFor(() => expect(quotaPolls.filter((b) => b === "agy")).toHaveLength(1));

    // 5. Parent model_switch hibernates ONLY inheriting clone; pinned cross-backend + model-pinned clones stay alive!
    const haikuRev2 = namedCfg("claude", "claude-haiku-4-5", 2);
    pushFrame("agent:model_switch", { launchId: "launch-parent-switch", config: haikuRev2 });
    await vi.waitFor(() => expect(inheritCreated.session.stopped).toBe(true));
    expect(crossCreated.session.stopped).toBe(false);
    expect(sameCreated.session.stopped).toBe(false);

    // Hibernate a codex-cli clone before ENOENT to verify lazy wake fails closed without falling back to claude
    const cross2 = await createClone("Hibernated codex", { backend: "codex-cli" });
    pushFrame("agent:stop");
    await vi.waitFor(() => expect(cross2.session.stopped).toBe(true));

    // Resume bot-parent so proxy local-clone writes pass the write fence while cross2 stays hibernated
    const parentSessionsBeforeResume = sessions.filter((s) => !s.isClone).length;
    pushWake({ launchId: "launch-parent-resume", config: haikuRev2, latestSeq: 2 });
    await vi.waitFor(() =>
      expect(sessions.filter((s) => !s.isClone).length).toBeGreaterThan(parentSessionsBeforeResume),
    );
    const resumedParent = sessions.filter((s) => !s.isClone).at(-1)!;
    await vi.waitFor(() => expect(resumedParent.hasActiveTurn).toBe(true));
    resumedParent.finishTurn();

    // 6. Definitive ENOENT spawn failure on codex-cli marks runtime unhealthy host-wide
    const postCodexClone = (purpose: string, expectedStatus: number) =>
      proxyJson("clones", { method: "POST", body: JSON.stringify({ purpose, backend: "codex-cli" }) }, expectedStatus);
    failNextCodexOpenWithEnoent = true;
    await postCodexClone("Hits ENOENT", 500);
    expect(await postCodexClone("Blocked after ENOENT", 409)).toMatchObject({
      code: "backend_unhealthy",
      lastError: "ENOENT",
      availableBackends: ["claude", "agy"],
    });

    // Soft-delete crossCreated and verify recover fails closed 409 without mutating store
    await env.deleteClone(crossCreated.handle);
    expect(await recoverClone(crossCreated.handle, 409)).toMatchObject({
      code: "backend_unhealthy",
      lastError: "ENOENT",
    });

    // Lazy wake of hibernated cross2 while codex-cli is unhealthy fails closed (0 fallback clone sessions opened!)
    const failNoticeBeacon = await vi.waitFor(() => {
      const m = /\[ack:(l[0-9a-f]{3})\]/.exec(resumedParent.sentPrompts.at(-1) ?? "");
      expect(m?.[1]).toBeTruthy();
      return m![1]!;
    });
    const cloneSessionsBeforeWake = sessions.filter((s) => s.isClone).length;
    await env.parentApi.send({
      agentId: "",
      channel: "/.local/clones",
      content: { text: `@${cross2.handle} wake while unhealthy` },
      ack: failNoticeBeacon,
    });
    await vi.waitFor(async () => {
      const history = await proxyJson<{ items: Array<{ content: { text: string } }> }>(
        `clones/messages?ref=${encodeURIComponent("/.local/clones")}&limit=10`,
      );
      expect(
        history.items.some(
          (m) => m.content.text.includes("failed to resume") && m.content.text.includes("unhealthy"),
        ),
      ).toBe(true);
    });
    expect(sessions.filter((s) => s.isClone).length).toBe(cloneSessionsBeforeWake);
  });

  it("routes bound owner DM thread wakes to the clone after owner handle rename even while botSync caches old handle", async () => {
    const { sessions, pushSidechatWake, waitClonePrompt } = await setupManualCloneDaemon();
    const mainPromptCount = () =>
      sessions.filter((s) => !s.isClone).reduce((n, s) => n + s.sentPrompts.length, 0);

    // 1. Initial owner DM thread wake creates bound clone and posts 1 local notice to main bot
    pushSidechatWake("bot-parent", "l-dm-1", "/.dm/owner#0001/#7", "ch_dm_7", { latestSeq: 1 });
    const bound = await waitClonePrompt("/.dm/owner#0001/#7");
    bound.finishTurn();
    await vi.waitFor(() =>
      expect(
        sessions.some((s) =>
          !s.isClone && s.sentPrompts.some((p) => p.includes("Started handling /.dm/owner#0001/#7")),
        ),
      ).toBe(true),
    );
    const mainPromptsAfterCreate = mainPromptCount();

    // 2. Owner renames (owner#0001 -> renamed#0001) before botSync refreshes: wake STILL routes to bound clone
    pushSidechatWake("bot-parent", "l-dm-2", "/.dm/renamed#0001/#7", "ch_dm_7", { latestSeq: 2 });
    await vi.waitFor(() =>
      expect(bound.sentPrompts.some((p) => p.includes("/.dm/renamed#0001/#7"))).toBe(true),
    );
    expect(mainPromptCount()).toBe(mainPromptsAfterCreate);
  });

  async function setupBotsHttpFailAdd(
    added: { botId: string; name: string; discriminator: string; description: string },
    onAfterFail: (res: http.ServerResponse, baseBot: ReturnType<typeof makeBot>) => void,
  ) {
    let botsMode: "initial" | "fail_hydrate" | "after_fail" = "initial";
    let botsRequests = 0;
    const baseBot = makeBot();
    const env = await setupManualCloneDaemon({
      handleBotsHttp: (res) => {
        botsRequests += 1;
        if (botsMode === "fail_hydrate") {
          botsMode = "after_fail";
          return writeJson(res, { error: "hydrate_failed" }, 500);
        }
        if (botsMode === "after_fail") return onAfterFail(res, baseBot);
        writeJson(res, { bots: [baseBot] });
      },
    });
    const reqsBeforeAdd = botsRequests;
    botsMode = "fail_hydrate";
    env.pushBotAdded(added);
    await vi.waitFor(() => expect(botsRequests).toBeGreaterThan(reqsBeforeAdd));
    return env;
  }

  it("A-P1-2: hydrates bot:added runtime via ensureBotRuntime or cmd.config fallback on sidechat wake", async () => {
    let always500 = false;
    const freshBot = makeBot({ id: "bot-fresh", name: "FreshBot", discriminator: "0002", description: "Added online" });
    const { pushSidechatWake, pushBotAdded, waitClonePrompt, expectWakeAck } = await setupBotsHttpFailAdd(
      { botId: "bot-fresh", name: "FreshBot", discriminator: "0002", description: "Added online" },
      (res, baseBot) => (
        always500 ? writeJson(res, { error: "bots_endpoint_down" }, 500) : writeJson(res, { bots: [baseBot, freshBot] })
      ),
    );

    // Sidechat wake arrives: ensureBotRuntime re-fetches /bots, hydrates runtime, opens clone cleanly.
    pushSidechatWake("bot-fresh", "l-fresh-sc-1", "/.dm/owner#0001/#42", "ch_dm_fresh_42");
    await waitClonePrompt("/.dm/owner#0001/#42");
    await expectWakeAck("bot-fresh", "l-fresh-sc-1", "ok");

    // 2. Second bot:added while /bots stays 500 -> cmd.config fallback still opens sidechat clone!
    always500 = true;
    pushBotAdded({ botId: "bot-fallback", name: "FallbackBot", discriminator: "0003", description: "Fallback online" });
    pushSidechatWake("bot-fallback", "l-fallback-sc-1", "/.dm/owner#0001/#43", "ch_dm_fallback_43", {
      config: namedCfg("codex-cli", "gpt-5"),
    });
    await waitClonePrompt("/.dm/owner#0001/#43");
    await expectWakeAck("bot-fallback", "l-fallback-sc-1", "ok");
  });

  it(
    "A-P1-2: direct createDaemonLocalCloneRuntime openSession invokes ensureBotRuntime and honors isStopping",
    async () => {
    const tmpDir = createTmpDir("alook-clone-ensure-rt-");
    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:1",
      voucherDir: path.join(tmpDir, "vouchers"),
    });
    let hydrated = false;
    let stopping = false;
    const ensureBotRuntime = vi.fn(async () => { hydrated = true; });
    const opened: string[] = [];
    const localClones = createDirectCloneRuntime({
      stateRootDir: tmpDir,
      broker,
      workdirFor: (id) => path.join(tmpDir, "workdirs", id),
      daemonSessionFactory: createFakeSessionFactory({
        autoComplete: true,
        prefixFor: () => "direct",
        onCreated: ({ agentId, runtimeConfig }) => {
          opened.push(`${agentId}:${runtimeConfig?.runtime ?? "none"}`);
        },
      }),
      getBot: () => makeBot({
        name: "DirectBot",
        discriminator: "0009",
        description: "Direct",
        ...(hydrated ? {} : { runtime: undefined, modelName: undefined }),
      }),
      ensureBotRuntime,
      isStopping: () => stopping,
      getEnrolledKey: () => "rk_direct",
    });
    localClones.setProxyUrl("http://127.0.0.1:1");
    const wakeSidechat = (chId: string, ch: string) =>
      localClones.runtime.wakeOrCreateSidechatClone("bot-direct", chId, ch, 1);

    // 1. Unhydrated bot triggers ensureBotRuntime inside openSession and succeeds.
    expect(await wakeSidechat("ch_direct_1", "/.dm/owner#0001/#99")).toBe(true);
    expect(ensureBotRuntime).toHaveBeenCalledWith("bot-direct");
    expect(opened).toEqual(["bot-direct:codex-cli"]);

    // 2. Stopping while ensureBotRuntime is awaiting aborts cleanly without opening a session.
    hydrated = false;
    ensureBotRuntime.mockImplementationOnce(async () => { stopping = true; });
    await expect(wakeSidechat("ch_direct_2", "/.dm/owner#0001/#100"))
      .rejects.toThrow(/daemon stopping while opening local clone/);
    expect(opened).toHaveLength(1);
  });

  it("R1 P1-1: bot:removed mid-ensureBotRuntime fails sidechat wake with bot_unknown and 0 main fallback", async () => {
    let releaseHeldEnsure: (() => void) | null = null;
    const { currentWs, sessions, pushSidechatWake, expectWakeAck } = await setupBotsHttpFailAdd(
      { botId: "bot-doomed", name: "DoomedBot", discriminator: "0004", description: "Removed mid-ensure" },
      (res, baseBot) => { releaseHeldEnsure = () => writeJson(res, { bots: [baseBot] }); },
    );

    const sessionsBeforeWake = sessions.length;
    pushSidechatWake("bot-doomed", "l-doomed-sc-1", "/.dm/owner#0001/#77", "ch_dm_doomed_77");
    await vi.waitFor(() => expect(releaseHeldEnsure).not.toBeNull());

    // Remove the bot while ensureBotRuntime is in-flight, then release /bots response.
    currentWs().pushFrame({ type: "bot:removed", botId: "bot-doomed", reason: "deleted" });
    releaseHeldEnsure!();

    await expectWakeAck("bot-doomed", "l-doomed-sc-1", "error", "bot_unknown");
    expect(sessions).toHaveLength(sessionsBeforeWake);
  });
});
