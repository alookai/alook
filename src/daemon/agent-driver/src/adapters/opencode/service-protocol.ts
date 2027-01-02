import { createServer } from "node:net";
import type { JsonRecord } from "../../internal/acp-lane-base.js";
import type {
  AdapterLaunchContext,
  SpawnedProcess,
  SpawnedProcessHandle,
} from "../../internal/adapter.js";
import { isRuntimeAuthError, isRuntimeRateLimitError } from "../../internal/error-classification.js";
import { messageModelObservation } from "../../internal/model-observation.js";

export const HOST = "127.0.0.1";
export const START_TIMEOUT_MS = 15_000;
export const REQUEST_TIMEOUT_MS = 15_000;
export const RECONNECT_DELAY_MS = 100;
export const RECONNECT_MAX_DELAY_MS = 10_000;
export const RECONNECT_RESET_AFTER_MS = 10_000;
export const ACTIVE_POLL_MS = 50;
export const PORT_ATTEMPTS = 3;
export const HISTORY_PAGE_LIMIT = 100;

export const DEFAULT_REQUIRED_API_PATHS: readonly string[] = [
  "/api/session",
  "/api/session/active",
  "/api/session/{sessionID}/prompt",
  "/api/session/{sessionID}/event",
  "/api/session/{sessionID}/history",
  "/api/session/{sessionID}/interrupt",
  "/api/session/{sessionID}/model",
  "/api/session/{sessionID}/permission",
  "/api/session/{sessionID}/permission/{requestID}/reply",
  "/api/event",
];

export interface ServiceIdentity {
  readonly generation: number;
  readonly process: SpawnedProcessHandle;
  readonly pid: number;
}

export interface TurnOutcome {
  readonly seq: number;
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface ActiveRoot {
  readonly receipt: string;
  readonly baselineSeq: number;
  readonly frontier: Map<string, number>;
  readonly durableAdmissions: Map<string, number>;
  readonly observedAdmissions: Set<string>;
  readonly outcomes: TurnOutcome[];
  generation: number;
  pendingAdmissions: number;
  interrupted: boolean;
  interruptPending: boolean;
}

export interface StreamGate {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
}

export interface OpenCodeServiceLaneOptions {
  readonly onRawStdoutLine?: (line: string) => void;
  readonly fetch?: typeof fetch;
  readonly allocatePort?: () => Promise<number>;
  readonly startTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly streamReadyTimeoutMs?: number;
  readonly reconnectDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly reconnectResetAfterMs?: number;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly activePollMs?: number;
  readonly portAttempts?: number;
  readonly password?: string;
}

export interface OpenCodeServiceProcessFactory {
  spawnService(ctx: AdapterLaunchContext, port: number, password: string): Promise<SpawnedProcess>;
}

export class OpenCodeIncompatibleError extends Error {}
export class OpenCodeResetRequiredError extends Error {}
export class OpenCodePortBindError extends Error {}
export class OpenCodeProtocolError extends Error {}
export class OpenCodeStoppedError extends Error {}

export class OpenCodeHttpError extends Error {
  constructor(
    readonly status: number,
    operation: string,
  ) {
    super(`OpenCode ${operation} failed with HTTP ${status}`);
  }
}

export function record(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

export function safeLabel(value: unknown): string {
  return typeof value === "string" && /^[a-z0-9_.:-]{1,80}$/i.test(value) ? value : "unknown";
}

export function makeGate(): StreamGate {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

export function computeReconnectDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random,
): number {
  const safeBase = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? baseDelayMs : 0;
  if (safeBase === 0) return 0;
  const safeMax = Number.isFinite(maxDelayMs) && maxDelayMs > safeBase ? maxDelayMs : safeBase;
  const exponent = Math.min(Math.max(Math.floor(attempt) - 1, 0), 30);
  const ceiling = Math.min(safeMax, safeBase * (2 ** exponent));
  const half = ceiling / 2;
  const rawSample = random();
  const sample = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 0.5;
  return Math.max(0, Math.min(safeMax, Math.round(half + sample * (ceiling - half))));
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host: HOST, port: 0, exclusive: true }, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("OpenCode port allocation returned no TCP address")));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

export function parseModelRef(model: string | undefined): JsonRecord | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  if (slash < 1 || slash === model.length - 1) {
    throw new OpenCodeIncompatibleError("Configured OpenCode model must use provider/model form for the v2 API");
  }
  return { providerID: model.slice(0, slash), id: model.slice(slash + 1) };
}

const OPENCODE_MODEL_MAX_LENGTH = 256;
const OPENCODE_VARIANT_RE = /^[^\s#\u0000-\u001f\u007f]+$/;

function qualifyOpenCodeModel(
  model: string,
  provider?: string,
  variant?: unknown,
): string {
  let qualified = model;
  if (
    provider
    && !provider.includes("/")
    && !model.startsWith("/")
    && !model.startsWith(`${provider}/`)
  ) {
    const prefixed = `${provider}/${model}`;
    if (prefixed.length <= OPENCODE_MODEL_MAX_LENGTH) {
      qualified = prefixed;
    }
  }
  if (typeof variant === "string") {
    const trimmedVariant = variant.trim();
    if (
      trimmedVariant
      && OPENCODE_VARIANT_RE.test(trimmedVariant)
      && !qualified.includes("#")
    ) {
      const withVariant = `${qualified}#${trimmedVariant}`;
      if (withVariant.length <= OPENCODE_MODEL_MAX_LENGTH) {
        qualified = withVariant;
      }
    }
  }
  return qualified;
}

export function openCodeModelObservation(
  value: unknown,
  source: "response" | "session" = "response",
): ReturnType<typeof messageModelObservation> {
  const base = messageModelObservation(value);
  if (!base) return undefined;
  const message = record(value);
  const modelRecord = record(message?.model);
  const variant = modelRecord?.variant ?? message?.variant;
  return {
    ...base,
    observation: {
      ...base.observation,
      source,
      model: qualifyOpenCodeModel(base.observation.model, base.observation.provider, variant),
    },
  };
}

export function messageFromError(value: unknown): string {
  const payload = record(value);
  const message = typeof payload?.message === "string" && payload.message.trim()
    ? payload.message
    : undefined;
  return message ?? "OpenCode reported an inconsistent turn outcome";
}

export function codeFromError(value: unknown): string {
  const payload = record(value);
  const message = typeof payload?.message === "string" ? payload.message : undefined;
  if (isRuntimeAuthError(payload, message)) return "opencode.unauthorized";
  if (isRuntimeRateLimitError(payload, message)) return "opencode.rate_limited";
  return payload?.type === "unknown" ? "opencode.unknown" : "opencode.step_failed";
}

export function isProtocolOrClientHttpError(error: unknown): boolean {
  return error instanceof OpenCodeProtocolError
    || (error instanceof OpenCodeHttpError && error.status < 500);
}
