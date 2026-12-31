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
        await new Promise<void>((r) => {
          this.wakeWaiter = r;
        });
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
    const state = this.isClosed
      ? "closed"
      : this.init.autoComplete
        ? "running"
        : this.activeTurn
          ? "working"
          : "idle";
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

interface CloneDaemonOptions {
  bot?: {
    id: string;
    name: string;
    discriminator: string;
    description?: string;
    ownerName?: string;
    ownerDiscriminator?: string;
  };
  runnerKey?: string;
  machineKey?: string;
  autoComplete?: boolean;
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
  getFollows?: () => Record<string, DaemonFollowedChannelEntry[]> | unknown[];
  getMarkedBotIds?: () => string[];
  handleBotsHttp?: (res: http.ServerResponse) => void;
  channelFollowClock?: CreateDaemonOptions["channelFollowClock"];
  clockNow?: CreateDaemonOptions["clockNow"];
  beforeSessionOpen?: (args: { runtimeConfig?: ReturnType<typeof makeRuntimeConfig> }) => void;
  onSessionCreated?: (info: {
    session: ManualDaemonSession;
    handle?: string;
    runtimeConfig?: ReturnType<typeof makeRuntimeConfig>;
  }) => void;
  onCloneSessionCreated?: (session: ManualDaemonSession) => void;
}

async function setupManualCloneDaemon(options?: CloneDaemonOptions) {
  const bot = {
    id: "bot-parent",
    name: "HelperBot",
    discriminator: "0001",
    description: "Parent bot",
    ownerName: "owner",
    ownerDiscriminator: "0001",
    ...options?.bot,
  };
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

  const jsonRes = (res: http.ServerResponse, body: unknown) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === "/api/community/daemon/bots") {
      if (options?.handleBotsHttp) return options.handleBotsHttp(res);
      return jsonRes(res, { bots: [{ ...bot, runtime, modelName }] });
    }
    if (req.url === "/api/community/daemon/enroll-agent") {
      return jsonRes(res, { runnerKey: options?.runnerKey ?? "rk_parent" });
    }
    if (req.url === "/api/community/users/me/inbox/pull") {
      cloudPulls += 1;
      return jsonRes(res, {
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
      return jsonRes(res, { follows: options?.getFollows ? options.getFollows() : {} });
    }
    if (req.url === "/api/community/daemon/resync-wakes") {
      resyncWakesCalls += 1;
      return jsonRes(res, { attempted: 0, markedBotIds: options?.getMarkedBotIds ? options.getMarkedBotIds() : [] });
    }
    jsonRes(res, { ok: true });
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
    const s = new ManualDaemonSession({
      id: `${autoComplete ? "s" : "ms"}-${++seq}`,
      workingDirectory: ctx.workingDirectory,
      standingPrompt: ctx.standingPrompt,
      voucherFile,
      isClone: Boolean(preMinted?.clone),
      autoComplete,
      requestedResumeSessionId: ctx.config.sessionId,
      requestedBackend: activeCfg?.runtime,
      requestedModel: activeCfg?.model?.kind === "named" ? activeCfg.model.name : undefined,
    });
    options?.onSessionCreated?.({ session: s, handle: preMinted?.clone?.cloneHandle, runtimeConfig: activeCfg });
    if (preMinted?.clone) options?.onCloneSessionCreated?.(s);
    sessions.push(s);
    return s as unknown as DaemonAgentSession;
  };

  const workdirs = path.join(tmpDir, "workdirs");
  const statusFilePath = options?.statusFilePath ?? path.join(tmpDir, "status.json");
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
    (ws.sent as ActivityFrame[]).filter((f) => f.type === "agent_activity" && f.agentId === bot.id);

  currentWs().pushFrame({
    type: "agent:wake",
    agentId: bot.id,
    launchId: "launch-parent-1",
    config: options?.parentWakeConfig ?? makeRuntimeConfig({ runtime, model: { kind: "named", name: modelName } }),
    unreadNotice: { channel: "/demo#1234/general", latestSeq: 1 },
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
  const createClone = async (
    purpose: string,
    extra?: { backend?: string; model?: string },
    voucher = parentVoucher,
  ) => {
    const beforeLen = sessions.length;
    const res = await proxyFetch("clones", { method: "POST", body: JSON.stringify({ purpose, ...extra }) }, voucher);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { handle: string; backend: string | null; model: string | null };
    await vi.waitFor(() => expect(sessions.length).toBe(beforeLen + 1));
    return { ...body, session: sessions.at(-1)! };
  };
  const deleteClone = async (handle: string, voucher = parentVoucher) => {
    const res = await proxyFetch(`clones/${encodeURIComponent(handle)}`, { method: "DELETE" }, voucher);
    expect(res.status).toBe(200);
    return res.json();
  };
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
    parentVoucher, parentApi, voucherOf, apiFor, sendLocal, dispatchToClone, waitState, hasMember, activityFrames,
    proxyFetch, createClone, deleteClone, commitReset,
    getCloudPulls: () => cloudPulls,
    getFollowFetches: () => followFetches,
    getResyncWakesCalls: () => resyncWakesCalls,
  };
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
  let seq = 0;

  const sessionFactory: SessionFactory = async ({ ctx }) => {
    fs.mkdirSync(ctx.workingDirectory, { recursive: true });
    const preMinted = ctx.credentialProxy?.preMintedVoucher;
    const isClone = Boolean(preMinted?.clone);
    const failOpen = !isClone && (options.shouldFailParentOpen?.() ?? false);
    const voucherFile = preMinted
      ? preMinted.voucherFile
      : broker.mint(ctx.agentId, ctx.launchId ?? `l-${seq}`, ["read", "send"], "rk_parent").voucherFile;
    const s = new ManualDaemonSession({
      id: failOpen ? "parent-fail" : `${isClone ? "clone" : "parent"}-${++seq}`,
      workingDirectory: ctx.workingDirectory,
      standingPrompt: ctx.standingPrompt,
      voucherFile,
      isClone,
      autoComplete: options.autoComplete,
      requestedResumeSessionId: ctx.config.sessionId,
    });
    if (failOpen) {
      s.onStartReject = () => ({
        status: "rejected",
        reason: "failed_to_start",
        error: {
          category: "process",
          code: "failed_to_start",
          message: "simulated cold-spawn failure",
          retryable: false,
        },
      });
      return s as unknown as DaemonAgentSession;
    }
    (isClone ? cloneSessions : parentSessions).push(s);
    return s as unknown as DaemonAgentSession;
  };

  let manager!: AgentProcessManager;
  const workdirFor = (id: string) => (options.includeCredentialProxy ? path.join(tmpDir, "workdirs", id) : mainDir);
  const daemonLocalClones = createDaemonLocalCloneRuntime({
    stateRootDir: options.stateRootSubdir ? path.join(tmpDir, options.stateRootSubdir) : tmpDir,
    broker,
    capabilities: ["read", "send"],
    agentCliPath: undefined,
    workdirFor,
    daemonSessionFactory: sessionFactory,
    getBot: () => ({
      id: options.agentId,
      name: "HelperBot",
      discriminator: "0001",
      runtime: "codex-cli",
      modelName: "gpt-5",
    }),
    getEnrolledKey: () => "rk_parent",
    deliverLocalMessage: options.deliverToManager ? async (id, msg) => manager.deliver(id, msg) : async () => false,
    getManager: () => manager,
    idleTimeoutMs: options.idleTimeoutMs,
    log: noopLog as never,
  });

  const cfg = makeRuntimeConfig({ runtime: "codex-cli", model: { kind: "named", name: "gpt-5" } });
  manager = new AgentProcessManager({
    sessionFactory,
    driverFor: () =>
      ({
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
              broker,
              proxyUrl: "http://127.0.0.1:1",
              runnerKey: "rk_parent",
              capabilities: ["read", "send"],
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
      runtimeReport: [
        { id: "codex", version: "1.0", status: "healthy" },
        { id: "claude", version: "1.0", status: "healthy" },
      ],
    });
    const {
      tmpDir, sessions, currentWs, parentSession: mainSession,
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

    const expectCloneWake = async (
      session: ManualDaemonSession,
      expected: { backend?: string; model?: string; resumeId?: string; prompt: string },
    ) => {
      expect(session.isClone).toBe(true);
      if (expected.backend !== undefined) expect(session.requestedBackend).toBe(expected.backend);
      if (expected.model !== undefined) expect(session.requestedModel).toBe(expected.model);
      expect(session.requestedResumeSessionId).toBe(expected.resumeId);
      await vi.waitFor(() => expect(session.sentPrompts.some((p) => p.includes(expected.prompt))).toBe(true));
    };

    // 1. Local `alook commit` (reset: true) preserves live clones untouched!
    await commitReset("memory reviewed");
    await vi.waitFor(() => expect(mainSession.stopped).toBe(true));
    expect(cloneSession.stopped).toBe(false);
    const jsonlPath = path.join(tmpDir, "state", "local-clones", "bot-e2e.jsonl");
    const clonesJsonPath = path.join(tmpDir, "state", "local-clones", "bot-e2e.clones.json");
    expect(fs.existsSync(jsonlPath)).toBe(true);
    expect(fs.existsSync(clonesJsonPath)).toBe(true);
    expect(fs.readFileSync(cloneAlookMarker, "utf8")).toBe("clone-1-state");

    const pushE2eFrame = (type: string, extra: Record<string, unknown> = {}) =>
      currentWs().pushFrame({ type, agentId: "bot-e2e", ...extra });
    const namedCfg = (rt: string, name: string, rev?: number) =>
      makeRuntimeConfig({
        runtime: rt,
        model: { kind: "named", name },
        ...(rev !== undefined ? { runtimeConfigRevision: rev } : {}),
      });

    // 2. Re-wake main bot and run `agent:reset` -> live clone STILL untouched!
    pushE2eFrame("agent:wake", {
      launchId: "launch-main-2",
      config: namedCfg("codex", "gpt-5"),
      unreadNotice: { channel: "/demo#1234/general", latestSeq: 2 },
    });
    await vi.waitFor(() => expect(sessions.length).toBe(3));
    const mainSession2 = sessions[2]!;
    pushE2eFrame("agent:reset", { launchId: "launch-main-reset", config: namedCfg("codex", "gpt-5") });
    await vi.waitFor(() => expect(mainSession2.stopped).toBe(true));
    await vi.waitFor(() => expect(sessions.length).toBe(4));
    expect(cloneSession.stopped).toBe(false);

    // 3. Same-backend `agent:model_switch` hibernates live clone (old CLI stopped, handle + .alook/ preserved)
    //    and next wake lazily --resumes on the new model; newly created clones also inherit the new model!
    pushE2eFrame("agent:model_switch", { launchId: "launch-main-3", config: namedCfg("codex", "gpt-5.4", 2) });
    await vi.waitFor(() => expect(cloneSession.stopped).toBe(true));
    await vi.waitFor(() => expect(sessions.length).toBe(5));
    expect(fs.readFileSync(cloneAlookMarker, "utf8")).toBe("clone-1-state");
    const mainVoucher3 = voucherOf(sessions[4]!);
    const mainApi3 = apiFor(sessions[4]!);
    expect(await hasMember(cloneHandle, mainApi3)).toBe(true);

    // Main's idle local wake already auto-acked, so wake hibernated clone1 directly -> resumes with gpt-5.4!
    expect(/\[ack:(l[0-9a-f]{3})\]/.exec(mainSession.sentPrompts.at(-1)!)).toBeNull();
    await sendLocal("/.local/clones/#1", `@${cloneHandle} resume on gpt-5.4`, mainApi3);
    await vi.waitFor(() => expect(sessions.length).toBe(6));
    const resumedSameBackend = sessions[5]!;
    await expectCloneWake(resumedSameBackend, {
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
    pushE2eFrame("agent:model_switch", {
      launchId: "launch-main-4",
      config: namedCfg("claude", "claude-sonnet-4-6", 3),
    });
    await vi.waitFor(() => expect(resumedSameBackend.stopped).toBe(true));
    await vi.waitFor(() => expect(cloneSession2.stopped).toBe(true));
    await vi.waitFor(() => expect(sessions.length).toBe(8));
    const mainApi4 = apiFor(sessions[7]!);
    await sendLocal("/.local/clones/#1", `@${cloneHandle} wake on claude`, mainApi4);
    await vi.waitFor(() => expect(sessions.length).toBe(9));
    const wokeCrossBackend = sessions[8]!;
    await expectCloneWake(wokeCrossBackend, {
      backend: "claude",
      model: "claude-sonnet-4-6",
      resumeId: undefined,
      prompt: "wake on claude",
    });

    // 3c. `agent:runtime_config_update` (rev 4, claude-opus-4-6) also hibernates live clone and resumes on new model!
    pushE2eFrame("agent:runtime_config_update", { config: namedCfg("claude", "claude-opus-4-6", 4) });
    await vi.waitFor(() => expect(wokeCrossBackend.stopped).toBe(true));
    await sendLocal("/.local/clones/#1", `@${cloneHandle} wake on opus`, mainApi4);
    await vi.waitFor(() => expect(sessions.length).toBe(10));
    const resumedAfterConfigUpdate = sessions[9]!;
    await expectCloneWake(resumedAfterConfigUpdate, {
      backend: "claude",
      model: "claude-opus-4-6",
      resumeId: `bs-${wokeCrossBackend.id}`,
      prompt: "wake on opus",
    });

    // 4. `agent:stop` hibernates live clones (stops CLI sessions, preserves handles, .clones.json, .alook/)
    pushE2eFrame("agent:stop");
    await vi.waitFor(() => expect(resumedAfterConfigUpdate.stopped).toBe(true));
    expect(fs.existsSync(jsonlPath)).toBe(true);
    expect(fs.existsSync(clonesJsonPath)).toBe(true);
    expect(fs.readFileSync(cloneAlookMarker, "utf8")).toBe("clone-1-state");

    // Re-wake main bot after pause: both handles remain in members, and messaging clone1 lazy-resumes its session!
    pushE2eFrame("agent:wake", {
      launchId: "launch-main-5",
      config: namedCfg("claude", "claude-opus-4-6", 4),
      unreadNotice: { channel: "/demo#1234/general", latestSeq: 3 },
    });
    await vi.waitFor(() => expect(sessions.length).toBe(11));
    const mainApi5 = apiFor(sessions[10]!);
    expect(await hasMember(cloneHandle, mainApi5)).toBe(true);
    expect(await hasMember(clone2Handle, mainApi5)).toBe(true);

    await sendLocal("/.local/clones/#1", `@${cloneHandle} resume after agent:stop`, mainApi5);
    await vi.waitFor(() => expect(sessions.length).toBe(12));
    const resumedClone1 = sessions[11]!;
    await expectCloneWake(resumedClone1, {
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
    await vi.waitFor(() => expect(resumedClone1.stopped).toBe(true));
    await vi.waitFor(() => expect(fs.existsSync(jsonlPath)).toBe(false));
    await vi.waitFor(() => expect(fs.existsSync(clonesJsonPath)).toBe(false));
    await vi.waitFor(() => expect(fs.existsSync(agentWorkspaceDir)).toBe(false));
  });
});

describe("createDaemon — merge local clones working status and token usage into parent bot", () => {
  it("merges working status across parent + multiple clones, preserves cloud wake while parent is idle, and resyncs running on reconnect", async () => {
    const env = await setupManualCloneDaemon();
    const {
      parentSession, sendLocal, dispatchToClone, waitState, activityFrames, createClone, currentWs, sockets,
    } = env;
    const finishExpectingStillRunning = async (sess: ManualDaemonSession, ws: FakeWs) => {
      const before = activityFrames(ws).length;
      sess.finishTurn();
      await sess.waitEventsDrained();
      expect(activityFrames(ws).slice(before).some((f) => f.state === "idle")).toBe(false);
    };
    const reconnectWs = async () => {
      const prevCount = sockets.length;
      currentWs().close();
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(prevCount), { timeout: 4_000 });
      return currentWs();
    };
    const latestReady = (ws: FakeWs) =>
      (ws.sent as Array<{ type?: string; runningAgents?: string[] }>).filter((f) => f.type === "ready").at(-1);

    // 1. Parent finishes -> transitions to idle
    parentSession.finishTurn();
    await waitState("idle");

    // 2. Parent idle + clone 1 working -> parent reported as running
    await sendLocal("/.local/clones", "Task 1 root");
    await sendLocal("/.local/clones", "Task 2 root");
    const c1 = await createClone("Worker 1");
    const c2 = await createClone("Worker 2");
    await dispatchToClone("/.local/clones/#1", `@${c1.handle} start task 1`, c1.session);
    await waitState("running");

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

    const parentPromptsBeforeWake = parentSession.sentPrompts.length;
    const wakeParent = (launchId: string, latestSeq: number) => reconnectedWs.pushFrame({
      type: "agent:wake",
      agentId: "bot-parent",
      launchId,
      config: makeRuntimeConfig({ runtime: "codex-cli", model: { kind: "named", name: "gpt-5" } }),
      unreadNotice: { channel: "/demo#1234/general", latestSeq },
    });
    wakeParent("launch-parent-2", 2);
    await vi.waitFor(() => expect(parentSession.sentPrompts.length).toBe(parentPromptsBeforeWake + 1));

    // 5. Parent working + clone 1 working -> parent finishes first -> STILL running -> clone 1 finishes -> idle
    await finishExpectingStillRunning(parentSession, reconnectedWs);
    c1.session.finishTurn();
    await waitState("idle", reconnectedWs);

    // 6. Parent working + clone 1 working -> clone 1 finishes first -> STILL running -> parent finishes -> idle
    wakeParent("launch-parent-3", 3);
    await vi.waitFor(() => expect(parentSession.sentPrompts.length).toBe(parentPromptsBeforeWake + 2));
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
    const { parentSession, sendLocal, dispatchToClone, waitState, hasMember, createClone, deleteClone, currentWs } =
      await setupManualCloneDaemon();

    parentSession.finishTurn();
    await waitState("idle");
    await sendLocal("/.local/clones", "Teardown root");

    // Case A: working clone deleted explicitly
    const cDel = await createClone("Delete while busy");
    await dispatchToClone("/.local/clones/#1", `@${cDel.handle} run`, cDel.session);
    await waitState("running");
    await deleteClone(cDel.handle);
    await waitState("idle");

    // Case B: working clone crashes unexpectedly -> parent receives crash notice, finishes turn, returns cleanly to idle
    const cCrash = await createClone("Crash while busy");
    await dispatchToClone("/.local/clones/#1", `@${cCrash.handle} crash test`, cCrash.session);
    await waitState("running");
    const parentPromptsBeforeCrash = parentSession.sentPrompts.length;
    cCrash.session.crash("segfault");
    await vi.waitFor(() => expect(parentSession.sentPrompts.length).toBe(parentPromptsBeforeCrash + 1));
    parentSession.finishTurn();
    await waitState("idle");

    // Case C: working clone hibernated via agent:stop -> parent returns cleanly to idle while clone handle stays preserved
    const cStop = await createClone("Stop while busy");
    await dispatchToClone("/.local/clones/#1", `@${cStop.handle} stop test`, cStop.session);
    await waitState("running");
    currentWs().pushFrame({ type: "agent:stop", agentId: "bot-parent" });
    await vi.waitFor(() => expect(cStop.session.stopped).toBe(true));
    await waitState("idle");
    expect(await hasMember(cStop.handle)).toBe(true);
  });

  it("aggregates clone token usage with model attribution, identity dedup, and terminal delete/shutdown draining into parent bot", async () => {
    const env = await setupManualCloneDaemon();
    const {
      parentSession, sendLocal, dispatchToClone, waitState, activityFrames, createClone, deleteClone, tmpDir, daemon,
    } = env;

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
    c1.session.push({
      type: "token_usage",
      source: "codex_clone_1",
      usage: { input: 100, output: 20, cache: 10 },
      identity: sharedIdentity,
    });
    c1.session.finishTurn();

    // Clone 2 also emits the SAME raw identity source + index 0 (distinct from parent and c1),
    // then replays the exact same identity on c2 (must deduplicate and not double-count).
    for (const source of ["codex_clone_2", "codex_clone_2_replay"]) {
      c2.session.push({
        type: "token_usage",
        source,
        usage: { input: 200, output: 30, cache: 15 },
        byModel: [{ model: "gpt-5-mini", usage: { input: 200, output: 30, cache: 15 } }],
        identity: sharedIdentity,
      });
    }

    await parentSession.waitEventsDrained();
    await c1.session.waitEventsDrained();
    await c2.session.waitEventsDrained();
    expect(activityFrames().some((f) => f.state === "idle")).toBe(false);

    // Clone 2 finishes -> parent transitions to idle with exact aggregated usage across parent + c1 + c2
    const latestIdleUsage = () => activityFrames().filter((f) => f.state === "idle").at(-1)?.dailyUsage?.at(-1);
    c2.session.finishTurn();
    await vi.waitFor(() => {
      expect(latestIdleUsage()?.metrics).toMatchObject({ input: 350, output: 60, cache: 30 });
    });

    const firstIdleSnapshot = latestIdleUsage();
    expect(firstIdleSnapshot?.botId).toBe("bot-parent");
    expect(firstIdleSnapshot?.breakdowns).toEqual(expect.arrayContaining([
      expect.objectContaining({
        backendId: "codex-cli",
        model: "gpt-5",
        metrics: expect.objectContaining({ input: 50, output: 10, cache: 5 }),
      }),
      expect.objectContaining({
        backendId: "codex-cli",
        model: "gpt-5.4",
        metrics: expect.objectContaining({ input: 100, output: 20, cache: 10 }),
      }),
      expect.objectContaining({
        backendId: "codex-cli",
        model: "gpt-5-mini",
        metrics: expect.objectContaining({ input: 200, output: 30, cache: 15 }),
      }),
    ]));

    // Clone 3 emits terminal token_usage during deleteClone -> attributed & uploaded to parent bot
    const c3 = await createClone("Terminal delete usage");
    await dispatchToClone("/.local/clones/#3", `@${c3.handle} delete usage`, c3.session);
    await waitState("running");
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
      expect(latestIdleUsage()?.metrics).toMatchObject({ input: 392, output: 68, cache: 32 });
    });

    // Clone 4 emits terminal token_usage during daemon.stop() -> persisted cleanly before sealAndDrain()
    const c4 = await createClone("Terminal shutdown usage");
    await dispatchToClone("/.local/clones/#4", `@${c4.handle} shutdown usage`, c4.session);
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
      const { parentSession, sendLocal, dispatchToClone, activityFrames, createClone } = await setupManualCloneDaemon();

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
    const { parentSession, sendLocal, dispatchToClone, waitState, activityFrames, createClone } =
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
    await vi.waitFor(() => {
      const idle = activityFrames().filter((f) => f.state === "idle").at(-1);
      expect(idle?.dailyUsage?.at(-1)?.metrics).toMatchObject(unavailableMetrics);
    });

    // Clone opens, runs a turn, and finishes -> must NOT clear parent's tokenUsageAvailability
    await sendLocal("/.local/clones", "Availability root");
    const c1 = await createClone("Availability guard");
    await dispatchToClone("/.local/clones/#1", `@${c1.handle} work`, c1.session);
    await waitState("running");

    const idleCountBefore = activityFrames().filter((f) => f.state === "idle").length;
    c1.session.finishTurn();
    await vi.waitFor(() =>
      expect(activityFrames().filter((f) => f.state === "idle").length).toBeGreaterThan(idleCountBefore),
    );

    expect(
      activityFrames().filter((f) => f.state === "idle").at(-1)?.dailyUsage?.at(-1)?.metrics,
    ).toMatchObject(unavailableMetrics);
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
      parentSession,
      sendLocal,
      dispatchToClone,
      waitState,
      activityFrames,
      createClone,
      currentWs,
      sockets,
      getFollowFetches,
      getResyncWakesCalls,
    } = env;

    // 1. Parent finishes initial turn -> idle -> follow watchdog arms timer for followed channel
    parentSession.finishTurn();
    await waitState("idle");
    await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));

    // 2. Parent delegates work to a clone while parent remains idle -> watchdog pauses timer
    await sendLocal("/.local/clones", "Follow reconnect task");
    const c1 = await createClone("Follow reconnect worker");
    await dispatchToClone("/.local/clones/#1", `@${c1.handle} work on watched channel`, c1.session);
    await waitState("running");
    expect(activeTimers()).toHaveLength(0);

    // 3. Simulate prolonged >=2m WS disconnect + reconnect while parent is idle and clone is still working
    markedBotIds = ["bot-parent"];
    const promptsBeforeReconnect = parentSession.sentPrompts.length;
    const followFetchesBefore = getFollowFetches();
    const resyncCallsBefore = getResyncWakesCalls();
    const socketsBefore = sockets.length;

    currentWs().close();
    wsClockNow += 2 * 60_000;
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
    const socketsBeforeSecondReconnect = sockets.length;
    currentWs().close();
    wsClockNow += 2 * 60_000;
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
    const { parentSession, sendLocal, dispatchToClone, waitState, hasMember, commitReset, createClone, deleteClone } =
      env;

    parentSession.finishTurn();
    await waitState("idle");

    // 1. Create clone and complete turn 1 -> externalSessionId (`bs-ms-2`) saved
    await sendLocal("/.local/clones", "Hibernate E2E root");
    const c1 = await createClone("Hibernate E2E worker");
    await dispatchToClone("/.local/clones/#1", `@${c1.handle} first pass`, c1.session);
    await waitState("running");
    const firstExternalId = `bs-${c1.session.id}`;
    c1.session.finishTurn();
    await waitState("idle");

    // 2. Idle timeout stops the CLI session silently while keeping handle in /.local/clones members
    await vi.waitFor(() => expect(c1.session.stopped).toBe(true));
    expect(await hasMember(c1.handle, undefined, { online: true })).toBe(true);

    // 3. New @handle lazily wakes clone WITH ctx.config.sessionId === firstExternalId
    await sendLocal("/.local/clones/#1", `@${c1.handle} second pass`);
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(2));
    const resumed = cloneSessions[1]!;
    expect(resumed.requestedResumeSessionId).toBe(firstExternalId);
    await vi.waitFor(() => expect(resumed.sentPrompts).toHaveLength(1));
    expect(resumed.sentPrompts[0]).toContain("second pass");
    await waitState("running");
    const secondExternalId = `bs-${resumed.id}`;
    resumed.finishTurn();
    await waitState("idle");
    await vi.waitFor(() => expect(resumed.stopped).toBe(true));

    // 4. Stale resume returning reset_required falls back cleanly to a fresh session without losing message
    rejectNextResume = true;
    await sendLocal("/.local/clones/#1", `@${c1.handle} fallback pass`);
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(4));
    expect(cloneSessions[2]!.requestedResumeSessionId).toBe(secondExternalId);
    expect(cloneSessions[3]!.requestedResumeSessionId).toBeUndefined();
    await vi.waitFor(() => expect(cloneSessions[3]!.sentPrompts).toHaveLength(1));
    expect(cloneSessions[3]!.sentPrompts[0]).toContain("fallback pass");
    cloneSessions[3]!.finishTurn();
    await waitState("idle");
    await vi.waitFor(() => expect(cloneSessions[3]!.stopped).toBe(true));

    // 5. Explicit DELETE on hibernated clone succeeds and removes it from members
    await deleteClone(c1.handle);
    expect(await hasMember(c1.handle)).toBe(false);

    // 6. Parent commit(reset: true) preserves hibernated clones intact (and they can still lazy-resume!)
    const c2 = await createClone("Hibernated before reset");
    await dispatchToClone("/.local/clones/#1", `@${c2.handle} before reset`, c2.session);
    const c2ExternalId = `bs-${c2.session.id}`;
    c2.session.finishTurn();
    await vi.waitFor(() => expect(c2.session.stopped).toBe(true));
    expect(await hasMember(c2.handle)).toBe(true);

    await commitReset("reset preserves hibernated clones");
    await vi.waitFor(() => expect(parentSession.stopped).toBe(true));
    expect(await hasMember(c2.handle)).toBe(true);

    // Hibernated clone c2 still lazy-resumes after parent commit(reset: true)!
    const countBeforeResume = cloneSessions.length;
    await sendLocal("/.local/clones/#1", `@${c2.handle} after reset`);
    await vi.waitFor(() => expect(cloneSessions.length).toBe(countBeforeResume + 1));
    expect(cloneSessions.at(-1)!.requestedResumeSessionId).toBe(c2ExternalId);
    await vi.waitFor(() => expect(cloneSessions.at(-1)!.sentPrompts).toHaveLength(1));
    cloneSessions.at(-1)!.finishTurn();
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

    sendParent(1, `@${cA.handle} task A1`);
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(1));
    await vi.waitFor(() => expect(cloneSessions[0]!.sentPrompts).toHaveLength(1));
    const cASessionId = `bs-${cloneSessions[0]!.id}`;
    cloneSessions[0]!.finishTurn();
    await vi.waitFor(() => expect(cloneSessions[0]!.stopped).toBe(true));

    // 3. Spawn Clone B in its own thread #2 and keep it LIVE & WORKING while parent bot hits idle_stop
    const cB = await localClones.createClone("bot-parent", "Live working clone");
    sendParent(2, `@${cB.handle} long task B`);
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
    sendParent(1, `@${cA.handle} task A2`);
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(3));
    expect(cloneSessions[2]!.requestedResumeSessionId).toBe(cASessionId);
    await vi.waitFor(() => expect(cloneSessions[2]!.sentPrompts).toHaveLength(1));
    const cAResumedSessionId = `bs-${cloneSessions[2]!.id}`;
    cloneSessions[2]!.finishTurn();

    // 6. Clone B reports back to parent in thread #2 -> wakes sleeping parent bot cleanly
    const cBSessionId = `bs-${cloneSessions[1]!.id}`;
    const cBDir = cloneWorkspaceDir(wsRoot, "bot-parent", cB.handle);
    const cBStateFile = writeMarkerFile(path.join(cBDir, ".alook", "pi-durable", "state.sqlite"), "persisted-clone-b");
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

    // Subsequent message in thread #2 lazy-resumes Clone B with its saved session ID,
    // then onBotCommand("stop") hibernates it.
    localClones.pullInbox("bot-parent", { isMain: true });
    sendParent(2, `@${cB.handle} resume after model_switch`);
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
    expect(fs.existsSync(cloneAgentWorkspaceDir(wsRoot, "bot-parent"))).toBe(false);
  });

  it("R5 P1-2: deferred agent:runtime_config_update while main bot is mid-turn immediately launches woken clones on rev 2 and ignores duplicate rev 2", async () => {
    const cloneSessions: ManualDaemonSession[] = [];
    const { parentSession, sendLocal, dispatchToClone, createClone, currentWs } = await setupManualCloneDaemon({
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
    await sendLocal("/.local/clones/#1", `@${c1.handle} wake on deferred rev 2`);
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
    // 1. Cold main + failed spawn -> report MUST remain unread in LocalClonesStore
    runtime.sendMessage(
      "bot-cold",
      { isMain: false, cloneHandle: c1.handle },
      { threadSeq: null, text: "@HelperBot#0001 critical report must survive cold-spawn crash" },
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(parentSessions).toHaveLength(0);
    expect(runtime.store.checkAlignment("bot-cold", "HelperBot#0001", null, true)).toMatchObject({
      blocked: true,
      unreadCount: 1,
    });
    expect(runtime.pullInbox("bot-cold", { isMain: true }).messages.map((m) => m.content.text)).toEqual([
      "@HelperBot#0001 critical report must survive cold-spawn crash",
    ]);

    // 2. Live warm-idle main (status === "running" && !turnActive) -> autoAck: true (no beacon)
    failParentOpen = false;
    manager.deliver("bot-cold", { id: "warmup-1", text: "warmup" });
    await vi.waitFor(() => expect(parentSessions).toHaveLength(1));
    await vi.waitFor(() =>
      expect(manager.snapshot().agents["bot-cold"]).toMatchObject({ status: "running", turnActive: false }),
    );

    runtime.sendMessage(
      "bot-cold",
      { isMain: false, cloneHandle: c1.handle },
      { threadSeq: null, text: "@HelperBot#0001 warm-idle report" },
    );
    await vi.waitFor(() => expect(parentSessions[0]!.sentPrompts).toHaveLength(2));
    expect(parentSessions[0]!.sentPrompts[1]).toContain("warm-idle report");
    expect(/\[ack:(l[0-9a-f]{3})\]/.exec(parentSessions[0]!.sentPrompts[1]!)).toBeNull();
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

    env1.parentSession.finishTurn();
    await env1.waitState("idle");
    const c1 = await env1.createClone("Survive soft-delete");
    await env1.dispatchToClone("/.local/clones", `@${c1.handle} initial context`, c1.session);
    await env1.waitState("running");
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
    const deletedBody = (await (await env2.proxyFetch("clones/deleted")).json()) as {
      clones: Array<{ handle: string }>;
    };
    expect(deletedBody.clones.map((c) => c.handle)).toEqual([c1.handle]);

    const recRes = await env2.proxyFetch(`clones/${encodeURIComponent(c1.handle)}/recover`, { method: "POST" });
    expect(recRes.status).toBe(200);
    expect(await recRes.json()).toMatchObject({ recovered: c1.handle, status: "idle" });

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
    const c1Workdir = path.join(wsParentDir, c1.handle.replace(/[^A-Za-z0-9._-]/g, "_"));
    const c2Workdir = path.join(wsParentDir, c2.handle.replace(/[^A-Za-z0-9._-]/g, "_"));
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
      runtimeReport: [
        { id: "claude", version: "1.0", status: "healthy" },
        { id: "codex-cli", version: "1.0", status: "healthy" },
        { id: "agy", version: "1.0", status: "healthy" },
      ],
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
      sessions, parentSession, sendLocal, dispatchToClone, activityFrames, currentWs, proxyFetch, createClone,
    } = env;
    parentSession.finishTurn();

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
    currentWs().pushFrame({
      type: "agent:model_switch",
      agentId: "bot-parent",
      launchId: "launch-parent-switch",
      config: makeRuntimeConfig({
        runtime: "claude",
        model: { kind: "named", name: "claude-haiku-4-5" },
        runtimeConfigRevision: 2,
      }),
    });
    await vi.waitFor(() => expect(inheritCreated.session.stopped).toBe(true));
    expect(crossCreated.session.stopped).toBe(false);
    expect(sameCreated.session.stopped).toBe(false);

    // Hibernate a codex-cli clone before ENOENT to verify lazy wake fails closed without falling back to claude
    const cross2 = await createClone("Hibernated codex", { backend: "codex-cli" });
    currentWs().pushFrame({ type: "agent:stop", agentId: "bot-parent" });
    await vi.waitFor(() => expect(cross2.session.stopped).toBe(true));

    // Resume bot-parent so proxy local-clone writes pass the write fence while cross2 stays hibernated
    const parentSessionsBeforeResume = sessions.filter((s) => !s.isClone).length;
    currentWs().pushFrame({
      type: "agent:wake",
      agentId: "bot-parent",
      launchId: "launch-parent-resume",
      config: makeRuntimeConfig({
        runtime: "claude",
        model: { kind: "named", name: "claude-haiku-4-5" },
        runtimeConfigRevision: 2,
      }),
      unreadNotice: { channel: "/demo#1234/general", latestSeq: 2 },
    });
    await vi.waitFor(() =>
      expect(sessions.filter((s) => !s.isClone).length).toBeGreaterThan(parentSessionsBeforeResume),
    );
    const resumedParent = sessions.filter((s) => !s.isClone).at(-1)!;
    await vi.waitFor(() => expect(resumedParent.hasActiveTurn).toBe(true));
    resumedParent.finishTurn();

    // 6. Definitive ENOENT spawn failure on codex-cli marks runtime unhealthy host-wide
    failNextCodexOpenWithEnoent = true;
    const failedCreate = await proxyFetch("clones", {
      method: "POST",
      body: JSON.stringify({ purpose: "Hits ENOENT", backend: "codex-cli" }),
    });
    expect(failedCreate.status).toBe(500);
    const blockedAfterEnoent = await proxyFetch("clones", {
      method: "POST",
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
    const recCross = await proxyFetch(`clones/${encodeURIComponent(crossCreated.handle)}/recover`, {
      method: "POST",
    });
    expect(recCross.status).toBe(409);
    expect(await recCross.json()).toMatchObject({ code: "backend_unhealthy", lastError: "ENOENT" });

    // Lazy wake of hibernated cross2 while codex-cli is unhealthy fails closed (0 fallback clone sessions opened!)
    const cloneSessionsBeforeWake = sessions.filter((s) => s.isClone).length;
    await sendLocal("/.local/clones", `@${cross2.handle} wake while unhealthy`);
    await vi.waitFor(async () => {
      const res = await proxyFetch(`clones/messages?ref=${encodeURIComponent("/.local/clones")}&limit=10`);
      const history = (await res.json()) as { items: Array<{ content: { text: string } }> };
      expect(
        history.items.some(
          (m) => m.content.text.includes("failed to resume") && m.content.text.includes("unhealthy"),
        ),
      ).toBe(true);
    });
    expect(sessions.filter((s) => s.isClone).length).toBe(cloneSessionsBeforeWake);
  });

  it("routes bound owner DM thread wakes to the clone after owner handle rename even while botSync caches old handle", async () => {
    const { currentWs, sessions } = await setupManualCloneDaemon();
    const pushWake = (launchId: string, channel: string, latestSeq: number) => currentWs().pushFrame({
      type: "agent:wake",
      agentId: "bot-parent",
      launchId,
      config: makeRuntimeConfig({ runtime: "codex-cli" }),
      unreadNotice: { kind: "unread_notice", channel, channelId: "ch_dm_7", latestSeq },
    });
    const mainPromptCount = () =>
      sessions.filter((s) => !s.isClone).reduce((n, s) => n + s.sentPrompts.length, 0);

    // 1. Initial owner DM thread wake creates bound clone and posts 1 local notice to main bot
    pushWake("l-dm-1", "/.dm/owner#0001/#7", 1);
    await vi.waitFor(() =>
      expect(sessions.some((s) => s.isClone && s.sentPrompts[0]?.includes("/.dm/owner#0001/#7"))).toBe(true),
    );
    const bound = sessions.find((s) => s.isClone && s.sentPrompts[0]?.includes("/.dm/owner#0001/#7"))!;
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
    pushWake("l-dm-2", "/.dm/renamed#0001/#7", 2);
    await vi.waitFor(() =>
      expect(bound.sentPrompts.some((p) => p.includes("/.dm/renamed#0001/#7"))).toBe(true),
    );
    expect(mainPromptCount()).toBe(mainPromptsAfterCreate);
  });

  it("A-P1-2: hydrates bot:added runtime via ensureBotRuntime or cmd.config fallback on sidechat wake", async () => {
    let botsMode: "initial" | "fail_hydrate" | "hydrated" | "always_500" = "initial";
    let botsRequests = 0;
    const baseBot = {
      id: "bot-parent",
      name: "HelperBot",
      discriminator: "0001",
      description: "Parent bot",
      ownerName: "owner",
      ownerDiscriminator: "0001",
      runtime: "codex-cli",
      modelName: "gpt-5",
    };
    const freshBot = {
      id: "bot-fresh",
      name: "FreshBot",
      discriminator: "0002",
      description: "Added online",
      ownerName: "owner",
      ownerDiscriminator: "0001",
      runtime: "codex-cli",
      modelName: "gpt-5",
    };
    const { currentWs, sessions } = await setupManualCloneDaemon({
      handleBotsHttp: (res) => {
        botsRequests += 1;
        if (botsMode === "fail_hydrate") {
          botsMode = "hydrated";
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "transient_hydrate_error" }));
          return;
        }
        if (botsMode === "always_500") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "bots_endpoint_down" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            bots: botsMode === "hydrated" ? [baseBot, freshBot] : [baseBot],
          }),
        );
      },
    });

    // 1. bot:added arrives while hydrateAddedBot fails once (HTTP 500) -> runtime stays undefined.
    const reqsBeforeAdd = botsRequests;
    botsMode = "fail_hydrate";
    currentWs().pushFrame({
      type: "bot:added",
      botId: "bot-fresh",
      name: "FreshBot",
      discriminator: "0002",
      description: "Added online",
      ownerName: "owner",
      ownerDiscriminator: "0001",
    });
    await vi.waitFor(() => expect(botsRequests).toBeGreaterThan(reqsBeforeAdd));

    // Sidechat wake arrives: ensureBotRuntime re-fetches /bots, hydrates runtime, opens clone cleanly.
    currentWs().pushFrame({
      type: "agent:wake",
      agentId: "bot-fresh",
      launchId: "l-fresh-sc-1",
      config: makeRuntimeConfig({ runtime: "codex-cli" }),
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/owner#0001/#42",
        channelId: "ch_dm_fresh_42",
        latestSeq: 1,
      },
    });
    await vi.waitFor(() =>
      expect(
        sessions.some((s) => s.isClone && s.sentPrompts[0]?.includes("/.dm/owner#0001/#42")),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(currentWs().sent).toContainEqual(
        expect.objectContaining({
          type: "agent_wake_ack",
          agentId: "bot-fresh",
          launchId: "l-fresh-sc-1",
          status: "ok",
        }),
      ),
    );

    // 2. Second bot:added while /bots stays 500 -> cmd.config fallback still opens sidechat clone!
    botsMode = "always_500";
    currentWs().pushFrame({
      type: "bot:added",
      botId: "bot-fallback",
      name: "FallbackBot",
      discriminator: "0003",
      description: "Fallback online",
      ownerName: "owner",
      ownerDiscriminator: "0001",
    });
    currentWs().pushFrame({
      type: "agent:wake",
      agentId: "bot-fallback",
      launchId: "l-fallback-sc-1",
      config: makeRuntimeConfig({
        runtime: "codex-cli",
        model: { kind: "named", name: "gpt-5" },
      }),
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/owner#0001/#43",
        channelId: "ch_dm_fallback_43",
        latestSeq: 1,
      },
    });
    await vi.waitFor(() =>
      expect(
        sessions.some((s) => s.isClone && s.sentPrompts[0]?.includes("/.dm/owner#0001/#43")),
      ).toBe(true),
    );
    await vi.waitFor(() =>
      expect(currentWs().sent).toContainEqual(
        expect.objectContaining({
          type: "agent_wake_ack",
          agentId: "bot-fallback",
          launchId: "l-fallback-sc-1",
          status: "ok",
        }),
      ),
    );
  });

  it(
    "A-P1-2: direct createDaemonLocalCloneRuntime openSession invokes ensureBotRuntime and honors isStopping",
    async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-clone-ensure-rt-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      let hydrated = false;
      let stopping = false;
      const ensureBotRuntime = vi.fn(async () => {
        hydrated = true;
      });
      const opened: string[] = [];
      const localClones = createDaemonLocalCloneRuntime({
        stateRootDir: tmpDir,
        broker,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: (id) => path.join(tmpDir, "workdirs", id),
        daemonSessionFactory: async ({ agentId, ctx, runtimeConfig }) => {
          opened.push(`${agentId}:${runtimeConfig?.runtime ?? "none"}`);
          fs.mkdirSync(ctx.workingDirectory, { recursive: true });
          const preMinted = ctx.credentialProxy!.preMintedVoucher!;
          return new ManualDaemonSession({
            id: `direct-${opened.length}`,
            workingDirectory: ctx.workingDirectory,
            voucherFile: preMinted.voucherFile,
            isClone: true,
            autoComplete: true,
          }) as unknown as DaemonAgentSession;
        },
        getBot: () => ({
          name: "DirectBot",
          discriminator: "0009",
          description: "Direct",
          ownerName: "owner",
          ownerDiscriminator: "0001",
          ...(hydrated ? { runtime: "codex-cli", modelName: "gpt-5" } : {}),
        }),
        ensureBotRuntime,
        isStopping: () => stopping,
        getEnrolledKey: () => "rk_direct",
        deliverLocalMessage: async () => true,
        getManager: () => null,
        log: {
          debug: () => {},
          info: () => {},
          warn: () => {},
          error: () => {},
          child: function child() { return this; },
        },
      });
      localClones.setProxyUrl("http://127.0.0.1:1");

      // 1. Unhydrated bot triggers ensureBotRuntime inside openSession and succeeds.
      const ok = await localClones.runtime.wakeOrCreateSidechatClone(
        "bot-direct",
        "ch_direct_1",
        "/.dm/owner#0001/#99",
        1,
      );
      expect(ok).toBe(true);
      expect(ensureBotRuntime).toHaveBeenCalledWith("bot-direct");
      expect(opened).toEqual(["bot-direct:codex-cli"]);

      // 2. Stopping while ensureBotRuntime is awaiting aborts cleanly without opening a session.
      hydrated = false;
      ensureBotRuntime.mockImplementationOnce(async () => {
        stopping = true;
      });
      await expect(
        localClones.runtime.wakeOrCreateSidechatClone(
          "bot-direct",
          "ch_direct_2",
          "/.dm/owner#0001/#100",
          1,
        ),
      ).rejects.toThrow(/daemon stopping while opening local clone/);
      expect(opened).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("R1 P1-1: bot:removed mid-ensureBotRuntime fails sidechat wake with bot_unknown and 0 main fallback", async () => {
    let botsMode: "initial" | "fail_hydrate" | "hold_ensure" = "initial";
    let releaseHeldEnsure: (() => void) | null = null;
    let botsRequests = 0;
    const baseBot = {
      id: "bot-parent",
      name: "HelperBot",
      discriminator: "0001",
      description: "Parent bot",
      ownerName: "owner",
      ownerDiscriminator: "0001",
      runtime: "codex-cli",
      modelName: "gpt-5",
    };
    const { currentWs, sessions } = await setupManualCloneDaemon({
      handleBotsHttp: (res) => {
        botsRequests += 1;
        if (botsMode === "fail_hydrate") {
          botsMode = "hold_ensure";
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "hydrate_failed" }));
          return;
        }
        if (botsMode === "hold_ensure") {
          releaseHeldEnsure = () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ bots: [baseBot] }));
          };
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ bots: [baseBot] }));
      },
    });

    const reqsBeforeAdd = botsRequests;
    botsMode = "fail_hydrate";
    currentWs().pushFrame({
      type: "bot:added",
      botId: "bot-doomed",
      name: "DoomedBot",
      discriminator: "0004",
      description: "Removed mid-ensure",
      ownerName: "owner",
      ownerDiscriminator: "0001",
    });
    await vi.waitFor(() => expect(botsRequests).toBeGreaterThan(reqsBeforeAdd));

    const sessionsBeforeWake = sessions.length;
    currentWs().pushFrame({
      type: "agent:wake",
      agentId: "bot-doomed",
      launchId: "l-doomed-sc-1",
      config: makeRuntimeConfig({ runtime: "codex-cli" }),
      unreadNotice: {
        kind: "unread_notice",
        channel: "/.dm/owner#0001/#77",
        channelId: "ch_dm_doomed_77",
        latestSeq: 1,
      },
    });
    await vi.waitFor(() => expect(releaseHeldEnsure).not.toBeNull());

    // Remove the bot while ensureBotRuntime is in-flight, then release /bots response.
    currentWs().pushFrame({ type: "bot:removed", botId: "bot-doomed", reason: "deleted" });
    releaseHeldEnsure!();

    await vi.waitFor(() =>
      expect(currentWs().sent).toContainEqual(
        expect.objectContaining({
          type: "agent_wake_ack",
          agentId: "bot-doomed",
          launchId: "l-doomed-sc-1",
          status: "error",
          error: expect.objectContaining({ code: "bot_unknown" }),
        }),
      ),
    );
    expect(sessions).toHaveLength(sessionsBeforeWake);
  });
});
