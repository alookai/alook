import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgentEvent,
  AgentInteractiveInputResponse,
  AgentInteractiveInputResponseResult,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  DeliveryReceipt,
  InterruptResult,
} from "@alook/agent-driver";
import type { WorkSession } from "./manager.js";

export function createTempDirFactory(registerCleanup: (cleanup: () => void) => void, defaultPrefix: string) {
  return (prefix = defaultPrefix): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    registerCleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
}

export class FakeWorkSession {
  readonly startedMessages: Array<{ id: string; text: string }> = [];
  readonly sentMessages: Array<{ id: string; text: string; delivery?: string }> = [];
  readonly inputResponses: AgentInteractiveInputResponse[] = [];
  readonly settingsUpdates: Array<{ reasoningEffort?: string | null }> = [];
  readonly stops: string[] = [];
  interruptCalls = 0;
  interruptResult: InterruptResult = { status: "accepted", requestId: "r", turnId: "t" };
  sendImpl?: (msg: { id: string; text: string; delivery?: string }) => Promise<DeliveryReceipt>;
  private readonly queue: Array<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>> = [];
  private waiter: (() => void) | null = null;
  private closed = false;

  get started() { return this.startedMessages; }
  get sent() { return this.sentMessages; }
  get responses() { return this.inputResponses; }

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

  asWorkSession(backend: BuiltinBackendId = "claude"): WorkSession {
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
      start: async (msg: { id: string; text: string }): Promise<DeliveryReceipt> => {
        this.startedMessages.push({ id: msg.id, text: msg.text });
        return { status: "accepted", delivery: "prompt", commandId: msg.id, turnId: msg.id };
      },
      send: async (msg: { id: string; text: string; delivery?: string }): Promise<DeliveryReceipt> => {
        this.sentMessages.push({ id: msg.id, text: msg.text, ...(msg.delivery ? { delivery: msg.delivery } : {}) });
        if (this.sendImpl) return this.sendImpl(msg);
        return {
          status: "accepted",
          delivery: msg.delivery === "auto" || msg.delivery === "steer_only" ? "steer" : "prompt",
          commandId: msg.id,
          turnId: msg.id,
        };
      },
      interrupt: async () => {
        this.interruptCalls += 1;
        return this.interruptResult;
      },
      respondToInput: async (input: AgentInteractiveInputResponse): Promise<AgentInteractiveInputResponseResult> => {
        this.inputResponses.push(input);
        return { status: "accepted" };
      },
      stop: async (input: { reason: string }) => {
        this.stops.push(input.reason);
        this.closeStream();
        return { outcome: "stopped", requested: true, cleanup: { ok: true } };
      },
      updateSettings: async (input: { reasoningEffort?: string | null }) => {
        this.settingsUpdates.push(input);
        return { status: "applied" };
      },
      snapshot: () => ({ state: "working" } as never),
    } as unknown as WorkSession;
  }
}

export class MockSocket extends EventEmitter {
  readonly sent: Array<Record<string, unknown>> = [];
  send(data: string): void { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close(): void { this.emit("close"); }
  emitOpen(): void { this.emit("open"); }
  emitServerMessage(frame: Record<string, unknown>): void { this.emit("message", JSON.stringify(frame)); }
}
