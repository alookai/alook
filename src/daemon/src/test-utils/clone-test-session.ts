import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type {
  AgentDriverError, AgentEvent, AgentMessage, AgentSessionResult, AgentSessionSnapshot,
  BuiltinBackendId, BuiltinBackendSpecs, DeliveryReceipt, HostCleanupResult,
  ProviderQuotaObservation, StopReceipt, TokenUsageDelta, TokenUsageIdentity, TokenUsageModelDelta,
} from "@alook/agent-driver";
import { LocalCloneRuntime, type LocalCloneRuntimeOptions, type MainAgentCloneContext } from "../clones/runtime.js";
import { CredentialBroker } from "../credentials/credential-broker.js";
import type { DaemonAgentSession } from "../manager/manager-trace-types.js";
import { fakeSession, type FakeSession } from "./daemon-test-harness.js";

type InterruptOpts = { requestId: string; reason?: string };
type StopOpts = { reason?: string; forceAfterMs?: number };
type RawEv = AgentEvent<BuiltinBackendSpecs, BuiltinBackendId> extends infer E
  ? E extends unknown ? Omit<E, "sequence" | "sessionInstanceId" | "at"> : never : never;

export type CloneTestEvent =
  | { type: "session_started"; sessionId?: string; externalSessionId?: string; resumed?: boolean }
  | { type: "model_observed"; model: string }
  | { type: "turn_started" | "turn_activity"; turnId?: string }
  | { type: "turn_completed"; turnId?: string; interrupted?: boolean }
  | { type: "turn_failed"; turnId?: string; reason: string; code?: string; resetsAt?: string }
  | {
      type: "token_usage"; usage: TokenUsageDelta; model?: string | null;
      byModel?: readonly TokenUsageModelDelta[]; identity?: TokenUsageIdentity;
    }
  | { type: "token_usage_status"; status: "unavailable"; reason?: string }
  | { type: "rate_limits"; quota: ProviderQuotaObservation }
  | {
      type: "session_activity"; status?: "running" | "idle" | "unknown"; source?: string;
      observation?: { status: "running" | "idle" | "unknown"; source?: string };
    }
  | { type: "session_closed"; reason?: string; code?: string }
  | { type: "exited"; abnormal?: boolean; reason?: string };

export interface FakeCloneDaemonSessionOptions {
  backend?: BuiltinBackendId; midTurnDelivery?: "steer" | "safe_boundary_queue" | "next_turn_queue";
  configuredModel?: string | null; autoAccept?: boolean; autoAcceptPrompt?: boolean;
  omitInterrupt?: boolean; cleanupResult?: HostCleanupResult;
}

export class FakeCloneDaemonSession {
  backend: BuiltinBackendId;
  readonly sessionInstanceId = `fake-clone-session-${randomUUID()}`;
  readonly capabilities: DaemonAgentSession["capabilities"];
  readonly sent: string[] = [];
  readonly sentInputs: Array<{ text: string; steer: boolean; id: string }> = [];
  readonly interrupts: string[] = [];
  configuredModel: string | null;
  workingDirectory?: string;
  closed = false;
  closeDelay?: Promise<void>;
  sendImpl?: (
    text: string, opts?: { steer?: boolean; id?: string },
  ) => Promise<void | DeliveryReceipt | { delivered: boolean; commandId?: string }>;
  closeImpl?: (opts?: StopOpts) => Promise<void>;
  interruptImpl?: (opts: InterruptOpts) => Promise<void>;
  cleanupResult: HostCleanupResult;
  readonly closedPromise: Promise<AgentSessionResult>;
  readonly events: AsyncIterable<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>>;
  private readonly base: FakeSession;
  private readonly opts: FakeCloneDaemonSessionOptions;
  private state: AgentSessionSnapshot["state"] = "new";
  private inTurn = false;
  private currentTurnId: string | null = null;
  private pendingCommandIds: string[] = [];
  private returnedCommandIds = new Set<string>();
  private turnSeq = 0;
  private lastClosedError?: AgentDriverError;

  constructor(opts: FakeCloneDaemonSessionOptions = {}) {
    this.opts = opts;
    this.backend = opts.backend ?? "codex-cli";
    this.configuredModel = opts.configuredModel ?? null;
    this.cleanupResult = opts.cleanupResult ?? { status: "released" };
    this.capabilities = {
      modelSelection: "launchable", providerConfiguration: false, reasoningEffort: true, fastMode: false,
      disallowedTools: false, commandOverride: false, resume: "by_id", sessionLifetime: "persistent",
      midTurnDelivery: opts.midTurnDelivery ?? "steer", interrupt: !opts.omitInterrupt,
    } as DaemonAgentSession["capabilities"];
    this.base = fakeSession({ sessionInstanceId: this.sessionInstanceId, emitSessionClosedEvent: false });
    this.closedPromise = this.base.closed;
    this.events = this.base.events as AsyncIterable<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>>;
  }

  get backendId(): BuiltinBackendId { return this.backend; }
  set backendId(v: BuiltinBackendId | undefined) { if (v) this.backend = v; }
  get sentCalls() { return this.sentInputs; }

  asDaemonSession(): DaemonAgentSession {
    const getBackend = () => this.backend;
    return {
      get backend() { return getBackend(); },
      sessionInstanceId: this.sessionInstanceId, capabilities: this.capabilities,
      events: this.events, closed: this.closedPromise, snapshot: () => this.snapshot(),
      start: (m: AgentMessage) => this.start(m), send: (m: AgentMessage) => this.send(m),
      stop: (o?: StopOpts) => this.stop(o),
      ...(this.opts.omitInterrupt ? {} : { interrupt: (o?: InterruptOpts) => this.interrupt(o) }),
    } as unknown as DaemonAgentSession;
  }

  snapshot(): AgentSessionSnapshot {
    return {
      ...this.base.snapshot(), backend: this.backend, state: this.state, queuedCommands: 0,
    } as unknown as AgentSessionSnapshot;
  }

  pushAgentEvent(event: RawEv, instOverride?: string): void {
    if (event.type === "turn_started") [this.inTurn, this.currentTurnId] = [true, event.turnId];
    else if (event.type === "turn_completed") [this.inTurn, this.currentTurnId] = [false, null];
    else if (event.type === "command_returned") this.returnedCommandIds.add(event.input.commandId);
    void this.base.pushAgentEvent(event as never, instOverride);
  }

  emitStale(event: CloneTestEvent): void { this.emitWithInstance(event, `${this.sessionInstanceId}:stale`); }
  emit(event: CloneTestEvent): void { this.emitWithInstance(event); }

  private emitWithInstance(ev: CloneTestEvent, inst?: string): void {
    const push = (e: unknown) => this.pushAgentEvent(e as RawEv, inst);
    const tid = (id?: string) => id ?? this.currentTurnId ?? `turn-${++this.turnSeq}`;
    const crashed = (sig?: string): AgentSessionResult =>
      ({ outcome: "crashed", requested: false, exitCode: 1, signal: sig ?? null, cleanup: this.cleanupResult });
    switch (ev.type) {
      case "session_started":
        return push({ type: "session_started", backendSessionId: ev.sessionId ?? ev.externalSessionId ?? "" });
      case "model_observed":
        return push({
          type: "model_observed", observation: { model: ev.model, source: "response" }, attribution: { scope: "root" },
        });
      case "turn_started":
        return push({
          type: "turn_started", turnId: ev.turnId ?? `turn-${++this.turnSeq}`,
          commandIds: this.pendingCommandIds.splice(0),
        });
      case "turn_activity":
        return push({ type: "work_heartbeat", turnId: tid(ev.turnId), source: "test" });
      case "turn_completed":
        return push({
          type: "turn_completed", turnId: tid(ev.turnId), commandIds: this.pendingCommandIds.splice(0),
          result: { outcome: ev.interrupted ? "interrupted" : "completed" },
        });
      case "turn_failed":
        return push({
          type: "turn_completed", turnId: tid(ev.turnId), commandIds: this.pendingCommandIds.splice(0),
          result: {
            outcome: "failed",
            error: {
              category: "protocol", code: ev.code ?? "runtime_error", message: ev.reason, retryable: false,
              ...(ev.resetsAt ? { details: { resetsAt: ev.resetsAt } } : {}),
            },
          },
        });
      case "token_usage":
        return push({
          type: "token_usage", source: "test", usage: ev.usage, ...(ev.model !== undefined ? { model: ev.model } : {}),
          ...(ev.byModel ? { byModel: ev.byModel } : {}), ...(ev.identity ? { identity: ev.identity } : {}),
        });
      case "token_usage_status":
        return push({ type: "token_usage_status", source: "test", status: ev.status });
      case "rate_limits":
        return push({ type: "rate_limits", source: "test", quota: ev.quota });
      case "session_activity": {
        const obs = ev.observation ?? { status: ev.status ?? "idle", source: ev.source ?? "daemon_turn" };
        return push({ type: "session_activity", observation: { ...obs, observedAt: Date.now() } });
      }
      case "session_closed":
        return this.finishClosed(ev.code
          ? {
              outcome: "failed_to_start", requested: false, cleanup: this.cleanupResult,
              error: { category: "protocol", code: ev.code, message: ev.reason ?? ev.code, retryable: false },
            }
          : crashed(ev.reason));
      case "exited":
        return this.finishClosed(ev.abnormal !== false
          ? crashed(ev.reason)
          : { outcome: "stopped", requested: true, exitCode: 0, signal: null, cleanup: this.cleanupResult });
    }
  }

  async start(input: AgentMessage): Promise<DeliveryReceipt> {
    if (this.state === "closed" || this.state === "stopping") return { status: "rejected", reason: "closed" };
    this.state = "idle";
    return this.send(input);
  }

  async send(input: AgentMessage): Promise<DeliveryReceipt> {
    if (this.state === "closed" || this.state === "stopping") return { status: "rejected", reason: "closed" };
    const steer = this.inTurn && this.capabilities.midTurnDelivery === "steer";
    const autoAccept = this.opts.autoAccept ?? true;
    const text = input.text ?? "";
    const drop = () => { this.pendingCommandIds = this.pendingCommandIds.filter((id) => id !== input.id); };
    this.sent.push(text);
    this.sentInputs.push({ text, steer, id: input.id });
    if (autoAccept && !steer) this.pendingCommandIds.push(input.id);
    if (this.sendImpl) {
      try {
        const res = await this.sendImpl(text, { steer, id: input.id });
        if (res && "status" in res) {
          if (res.status !== "accepted") drop();
          return res;
        }
        if (res && res.delivered === false) {
          drop();
          return { status: "rejected", reason: "not_running" };
        }
      } catch (err) {
        drop();
        const e = err as { code?: string; resetsAt?: string } | undefined;
        return {
          status: "rejected", reason: "runtime_unavailable",
          error: {
            category: "protocol", code: e?.code ?? "send_failed",
            message: err instanceof Error ? err.message : String(err), retryable: false,
            ...(e?.resetsAt ? { details: { resetsAt: e.resetsAt } } : {}),
          },
        };
      }
    }
    const st = this.snapshot().state;
    if (st === "closed" || st === "stopping") {
      drop();
      return { status: "rejected", reason: "closed", ...(this.lastClosedError ? { error: this.lastClosedError } : {}) };
    }
    const turnId = this.currentTurnId ?? `turn-${this.turnSeq + 1}`;
    const delivery = steer ? "steer" : "prompt";
    if (autoAccept && (steer || this.opts.autoAcceptPrompt) && !this.returnedCommandIds.has(input.id)) {
      this.pushAgentEvent({ type: "command_accepted", commandId: input.id, turnId, delivery } as unknown as RawEv);
    }
    return { status: "accepted", commandId: input.id, delivery, turnId };
  }

  async interrupt(
    opts: InterruptOpts = { requestId: randomUUID() },
  ): Promise<{ status: "accepted"; requestId: string }> {
    this.interrupts.push(opts.reason ?? "interrupt");
    if (this.interruptImpl) await this.interruptImpl(opts);
    return { status: "accepted", requestId: opts.requestId };
  }

  async stop(opts: StopOpts = { reason: "shutdown" }): Promise<StopReceipt> {
    this.closed = true;
    this.state = "stopping";
    if (this.closeDelay) await this.closeDelay;
    if (this.closeImpl) await this.closeImpl(opts);
    this.finishClosed({ outcome: "stopped", requested: true, exitCode: 0, signal: null, cleanup: this.cleanupResult });
    return { status: "accepted", requestId: randomUUID() };
  }

  finishClosed(result: AgentSessionResult): void {
    if (result.outcome === "failed_to_start") this.lastClosedError = result.error;
    this.closed = true;
    this.state = "closed";
    this.base.finishClosed(result);
  }
}

export function createSimpleCloneRuntime(
  rootDir: string,
  overrides: Partial<LocalCloneRuntimeOptions> & { main?: Partial<MainAgentCloneContext> } = {},
): { runtime: LocalCloneRuntime; sessions: FakeCloneDaemonSession[] } {
  const sessions: FakeCloneDaemonSession[] = [];
  const { main, ...rest } = overrides;
  const backend = (main?.backendId ?? "codex-cli") as BuiltinBackendId;
  const runtime = new LocalCloneRuntime({
    stateDir: path.join(rootDir, "clones"),
    broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: path.join(rootDir, "vch") }),
    idleTimeoutMs: 0, inactivityDeleteMs: 0, maxLifetimeMs: 0, stuckTurnTimeoutMs: 0,
    ownerDmHttp: {
      retryDelaysMs: [],
      fetchImpl: async () => new Response(null, { status: 400 }),
    },
    deliverToMain: () => {},
    resolveMainAgent: () => ({
      handle: "Main#0001", name: "Main", runnerKey: "rk",
      workingDirectory: rootDir, online: true, backendId: backend, ...main,
    }),
    openSession: async () => {
      const s = new FakeCloneDaemonSession({ backend });
      sessions.push(s);
      return s.asDaemonSession();
    },
    ...rest,
  });
  return { runtime, sessions };
}
