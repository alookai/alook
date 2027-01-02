
import { ChildProcess } from "node:child_process";
import { randomUUID } from "crypto";

export function isChildProcessInstance(proc: unknown): proc is ChildProcess {
  return proc instanceof ChildProcess;
}

export interface StreamFlushGate {
  readonly ended: boolean;
  markEnded(): void;
  wait(timeoutMs: number): Promise<void>;
}

export function createStreamFlushGate(initiallyEnded: boolean): StreamFlushGate {
  let ended = initiallyEnded;
  const waiters: Array<() => void> = [];
  return {
    get ended() {
      return ended;
    },
    markEnded() {
      if (ended) return;
      ended = true;
      for (const notify of waiters.splice(0)) notify();
    },
    wait(timeoutMs: number): Promise<void> {
      if (ended) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        timer.unref?.();
        waiters.push(done);
      });
    },
  };
}

export function jsonRpcRequest(method: string, params: unknown, id?: string | number): string {
  return JSON.stringify({ jsonrpc: "2.0", id: id ?? randomUUID(), method, params });
}

export function tryParseJsonLine(line: string): unknown | null {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function tryParseJsonRecord(line: string): Record<string, unknown> | null {
  return asRecord(tryParseJsonLine(line));
}

export function readEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value?.trim()) return value.trim();
  }
  return undefined;
}
