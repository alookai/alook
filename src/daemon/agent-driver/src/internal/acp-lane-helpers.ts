import type { AgentDriverError } from "../contract.js";
import type { AdapterEvent, LaneStopInput, SpawnedProcessHandle } from "./adapter.js";
import type { JsonRecord } from "./acp-lane-base.js";
import { SESSION_STOP_GRACE_MS } from "./kill-tree.js";
import { asRecord } from "./utils.js";

const SESSION_CLOSE_TIMEOUT_MS = 1_000;

export function acpSettingsError(
  category: AgentDriverError["category"],
  code: string,
  message: string,
  retryable = false,
): AgentDriverError {
  return { category, code, message, retryable };
}

export function hasAcpCapability(value: unknown): boolean {
  return value === true || asRecord(value) !== null;
}

export async function closeAcpSession(options: {
  readonly spawnPromise?: Promise<unknown>;
  readonly getProcess: () => SpawnedProcessHandle | null;
  readonly canClose: boolean;
  readonly sessionId: string | null;
  readonly isClosed: () => boolean;
  readonly call: (method: string, params: JsonRecord, timeoutMs?: number) => Promise<unknown>;
  readonly rejectAllPending: (error: Error) => void;
  readonly killProcess: (proc: SpawnedProcessHandle, graceMs: number, signal?: LaneStopInput["signal"]) => Promise<void>;
  readonly label: string;
  readonly input: LaneStopInput;
}): Promise<void> {
  await options.spawnPromise?.catch(() => undefined);
  const proc = options.getProcess();
  if (!proc) return;
  const graceMs = options.input.forceAfterMs ?? SESSION_STOP_GRACE_MS;
  if (options.canClose && options.sessionId && !options.isClosed() && graceMs > 0) {
    await Promise.resolve()
      .then(() => options.call("session/close", { sessionId: options.sessionId }, Math.min(graceMs, SESSION_CLOSE_TIMEOUT_MS)))
      .catch(() => undefined);
  }
  options.rejectAllPending(new Error(`${options.label} lane stopped`));
  await options.killProcess(proc, graceMs, options.input.signal);
}

export class AcpToolCallTracker {
  private readonly open = new Map<string, string>();
  private readonly completed = new Set<string>();

  clear(): void {
    this.open.clear();
    this.completed.clear();
  }

  handleToolCall(
    update: JsonRecord,
    emit: (event: AdapterEvent) => void,
    onMalformed: () => void,
  ): void {
    if (typeof update.toolCallId !== "string" || typeof update.title !== "string") {
      onMalformed();
      return;
    }
    const id = update.toolCallId;
    if (this.completed.has(id)) return;
    if (!this.open.has(id)) {
      this.open.set(id, update.title);
      emit({ kind: "tool_call", callId: id, name: update.title, input: update.rawInput });
    }
    if (update.status === "completed" || update.status === "failed") {
      this.open.delete(id);
      this.completed.add(id);
      emit({
        kind: "tool_output",
        callId: id,
        name: update.title,
        outcome: update.status === "failed" ? "failed" : "success",
        output: update.rawOutput,
      });
    }
  }

  handleToolCallUpdate(update: JsonRecord, emit: (event: AdapterEvent) => void): void {
    if (typeof update.toolCallId !== "string" || (update.status !== "completed" && update.status !== "failed")) return;
    const name = this.open.get(update.toolCallId);
    if (!name) return;
    this.open.delete(update.toolCallId);
    this.completed.add(update.toolCallId);
    emit({
      kind: "tool_output",
      callId: update.toolCallId,
      outcome: update.status === "failed" ? "failed" : "success",
      output: update.rawOutput,
      name: typeof update.title === "string" ? update.title : name,
    });
  }

  finishOpen(emit: (event: AdapterEvent) => void): void {
    for (const [callId, name] of this.open) {
      this.completed.add(callId);
      emit({ kind: "tool_output", callId, name, outcome: "unknown" });
    }
    this.open.clear();
  }
}
