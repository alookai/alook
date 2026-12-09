import { EventEmitter } from "node:events";
import { setImmediate as drainEventTasks } from "node:timers/promises";
import type {
  AgentEvent,
  AgentSession,
  AgentSessionResult,
  BuiltinBackendSpecs,
} from "@alook/agent-driver";
import type { AgentBackend as Driver } from "../drivers/index.js";
import type { Logger } from "../logger.js";

export type TestAgentSession = AgentSession<BuiltinBackendSpecs, "codex-cli">;

export interface FakeSession extends TestAgentSession {
  fire(evt: string, ...args: unknown[]): Promise<void>;
  pushAgentEvent(
    event: Omit<AgentEvent<BuiltinBackendSpecs, "codex-cli">, "sequence" | "sessionInstanceId" | "at">,
  ): Promise<void>;
  startResolver?: () => void;
  startRejector?: (err: unknown) => void;
}

export function stubLogger(): Logger & {
  calls: Record<"debug" | "info" | "warn" | "error", Array<[string, unknown[]]>>;
} {
  const calls: Record<"debug" | "info" | "warn" | "error", Array<[string, unknown[]]>> = {
    debug: [],
    info: [],
    warn: [],
    error: [],
  };
  const logger = {
    calls,
    debug: (m: string, ...d: unknown[]) => calls.debug.push([m, d]),
    info: (m: string, ...d: unknown[]) => calls.info.push([m, d]),
    warn: (m: string, ...d: unknown[]) => calls.warn.push([m, d]),
    error: (m: string, ...d: unknown[]) => calls.error.push([m, d]),
    child: () => logger,
  };
  return logger;
}

export function taggedStubLogger(): Logger & {
  calls: Record<"debug" | "info" | "warn" | "error", Array<[string, string, unknown[]]>>;
} {
  const calls: Record<"debug" | "info" | "warn" | "error", Array<[string, string, unknown[]]>> = {
    debug: [],
    info: [],
    warn: [],
    error: [],
  };
  function make(tag: string): Logger {
    const logger: Logger & { calls: typeof calls } = {
      calls,
      debug: (m: string, ...d: unknown[]) => calls.debug.push([tag, m, d]),
      info: (m: string, ...d: unknown[]) => calls.info.push([tag, m, d]),
      warn: (m: string, ...d: unknown[]) => calls.warn.push([tag, m, d]),
      error: (m: string, ...d: unknown[]) => calls.error.push([tag, m, d]),
      child: (childTag: string) => make(`${tag}:${childTag}`),
    };
    return logger;
  }
  return make("root") as ReturnType<typeof taggedStubLogger>;
}

export class FakeSocket {
  url: string;
  headers: Record<string, string>;
  sent: string[] = [];
  terminated = false;
  private handlers: Record<string, ((...a: unknown[]) => void)[]> = {};
  private frameWaiters: Array<{
    matches: (frame: Record<string, unknown>) => boolean;
    resolve: (frame: Record<string, unknown>) => void;
  }> = [];

  constructor(url = "", headers: Record<string, string> = {}) {
    this.url = url;
    this.headers = headers;
  }

  on(event: string, cb: (...a: unknown[]) => void): void {
    (this.handlers[event] ??= []).push(cb);
  }

  send(data: string): void {
    this.sent.push(data);
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    for (let index = this.frameWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.frameWaiters[index]!;
      if (!waiter.matches(frame)) continue;
      this.frameWaiters.splice(index, 1);
      waiter.resolve(frame);
    }
  }

  waitForFrame(matches: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    return new Promise((resolve) => this.frameWaiters.push({ matches, resolve }));
  }

  close(): void {
    this.emit("close");
  }

  terminate(): void {
    this.terminated = true;
    this.emit("close");
  }

  ping(): void {}

  emit(event: string, ...args: unknown[]): void {
    (this.handlers[event] ?? []).forEach((h) => h(...args));
  }

  frames(): Record<string, unknown>[] {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

export function fakeDriver(id: string): Driver {
  return {
    id,
    lifecycle: { kind: "per_turn", start: "immediate", exit: "natural", inFlightWake: "spawn_new" } as never,
    session: { recovery: "resume_or_fresh" } as never,
    model: { detectedModelsVerifiedAs: "launchable", toLaunchSpec: () => ({ args: [] }) } as never,
    supportsStdinNotification: false,
    busyDeliveryMode: "none",
    probe: () => ({ status: "healthy" as const, version: "test" }),
    spawn: async () => {
      const proc = Object.assign(new EventEmitter(), { kill: () => {} });
      return { process: proc as never };
    },
    parseLine: () => [],
    encodeStdinMessage: () => null,
    buildSystemPrompt: () => "",
  } as unknown as Driver;
}

export function fakeSession(
  options: string | {
    readonly sessionInstanceId?: string;
    readonly immediateStart?: boolean;
    readonly emitOnImmediateStart?: boolean;
    readonly defaultExitRequested?: boolean;
  } = "test-instance",
): FakeSession {
  const opts = typeof options === "string" ? { sessionInstanceId: options } : options;
  const sessionInstanceId = opts.sessionInstanceId ?? "test-instance";
  type Event = AgentEvent<BuiltinBackendSpecs, "codex-cli">;
  const queued: Event[] = [];
  const waiters: Array<(value: IteratorResult<Event>) => void> = [];
  let sequence = 0;
  let ended = false;
  let resolveClosed!: (result: AgentSessionResult) => void;
  const closed = new Promise<AgentSessionResult>((resolve) => { resolveClosed = resolve; });
  const push = (payload: Omit<Event, "sequence" | "sessionInstanceId" | "at">) => {
    if (ended) return;
    const event = {
      ...payload,
      sequence: ++sequence,
      sessionInstanceId,
      at: Date.now(),
    } as Event;
    const waiter = waiters.shift();
    if (waiter) waiter({ done: false, value: event });
    else queued.push(event);
  };
  const s = {
    backend: "codex-cli",
    capabilities: {} as TestAgentSession["capabilities"],
    sessionInstanceId,
    events: {
      maxBufferedBytes: 4_194_304 as const,
      [Symbol.asyncIterator]() {
        return {
          next: () => queued.length > 0
            ? Promise.resolve({ done: false as const, value: queued.shift()! })
            : ended
              ? Promise.resolve({ done: true as const, value: undefined })
              : new Promise<IteratorResult<Event>>((resolve) => waiters.push(resolve)),
        };
      },
    },
    closed,
    start(message: { id: string }) {
      if (opts.immediateStart) {
        if (opts.emitOnImmediateStart) {
          push({ type: "command_accepted", commandId: message.id, turnId: "test-turn", delivery: "prompt" } as never);
          push({ type: "turn_started", turnId: "test-turn", commandIds: [message.id] } as never);
        }
        return Promise.resolve({
          status: "accepted" as const,
          delivery: "prompt" as const,
          commandId: message.id,
          turnId: "test-turn",
        });
      }
      return new Promise((resolve, reject) => {
        s.startResolver = () => {
          push({ type: "command_accepted", commandId: message.id, turnId: "test-turn", delivery: "prompt" } as never);
          push({ type: "turn_started", turnId: "test-turn", commandIds: [message.id] } as never);
          resolve({
            status: "accepted",
            delivery: "prompt",
            commandId: message.id,
            turnId: "test-turn",
          });
        };
        s.startRejector = reject;
      });
    },
    async send(message: { id: string }) {
      if (!opts.immediateStart || opts.emitOnImmediateStart) {
        push({ type: "command_accepted", commandId: message.id, turnId: "test-turn", delivery: "steer" } as never);
        push({ type: "turn_started", turnId: "test-turn", commandIds: [message.id] } as never);
      }
      return {
        status: "accepted" as const,
        delivery: "steer" as const,
        commandId: message.id,
        turnId: "test-turn",
      };
    },
    async interrupt() { return { status: "not_running" as const }; },
    async stop(input: { reason?: string }) {
      if (input.reason === "shutdown") await s.fire("exit", { reason: "requested", code: 0 });
      return { status: "accepted" as const, requestId: "test-stop" };
    },
    snapshot() {
      return {
        sessionInstanceId,
        state: "working" as const,
        queuedCommands: [],
        lastEventSequence: sequence,
      };
    },
    async invokeExtension() {
      return { ok: false as const, error: { category: "internal" as const, code: "unsupported", message: "unsupported", retryable: false } };
    },
    async pushAgentEvent(event: Omit<Event, "sequence" | "sessionInstanceId" | "at">) {
      push(event as never);
      await Promise.resolve();
      await Promise.resolve();
    },
    async fire(evt: string, ...args: unknown[]) {
      if (evt === "runtime_event") {
        const event = args[0] as { kind: string; sessionId?: string; text?: string; name?: string; input?: unknown; code?: string; message?: string; source?: string; itemType?: string; payloadBytes?: number };
        const turnId = "test-turn";
        switch (event.kind) {
          case "session_init":
            push({ type: "session_started", backendSessionId: event.sessionId ?? "test-session" } as never);
            break;
          case "thinking": push({ type: "assistant_reasoning_completed", turnId, text: event.text ?? "", truncated: false } as never); break;
          case "text": push({ type: "assistant_message_completed", turnId, text: event.text ?? "", truncated: false } as never); break;
          case "tool_call": push({ type: "tool_started", turnId, name: event.name ?? "unknown", input: (event.input ?? null) as never } as never); break;
          case "tool_output": push({ type: "tool_finished", turnId, name: event.name ?? "unknown" } as never); break;
          case "compaction_started":
          case "compaction_finished":
          case "review_started":
          case "review_finished": push({ type: event.kind, turnId } as never); break;
          case "internal_progress": push({ type: "internal_progress", turnId, source: event.source, itemType: event.itemType, payloadBytes: event.payloadBytes } as never); break;
          case "error": push({ type: "session_failed", error: { category: "process", code: event.code ?? "runtime_error", message: event.message ?? "Runtime error", retryable: true } } as never); break;
          case "turn_end": push({ type: "turn_completed", turnId, commandIds: ["test-start"], result: { outcome: "success", backendSessionId: event.sessionId ?? "test-session" } } as never); break;
          default: push({ type: "internal_progress", turnId, source: "test", itemType: event.kind } as never);
        }
      } else if (evt === "error") {
        const error = args[0] as { code?: string; message?: string } | undefined;
        push({ type: "session_failed", error: { category: "process", code: error?.code ?? "spawn_error", message: error?.message ?? error?.code ?? "spawn error", retryable: true } } as never);
      } else if (evt === "stderr") {
        push({ type: "diagnostic", severity: "warning", source: "codex", message: String(args[0] ?? "") } as never);
      } else if (evt === "exit") {
        const info = args[0] as { code?: number | null; signal?: string | null; reason?: string } | undefined;
        const requested = info?.reason === "requested" || (info === undefined && opts.defaultExitRequested === true);
        const result: AgentSessionResult = requested
          ? { outcome: "stopped", requested: true, exitCode: info?.code ?? 0, signal: info?.signal ?? null, cleanup: { status: "released" } }
          : { outcome: "crashed", requested: false, exitCode: info?.code ?? null, signal: info?.signal ?? null, cleanup: { status: "released" } };
        if (!ended) {
          push({ type: "session_closed", result } as never);
          ended = true;
          for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
          resolveClosed(result);
        }
      }
      await Promise.resolve();
      await Promise.resolve();
      if (evt === "exit") await drainEventTasks();
    },
  } as unknown as FakeSession;
  return s;
}
