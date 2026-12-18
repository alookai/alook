import { appendFileSync, mkdirSync } from "node:fs";
import { resolveProxyAuditOperation } from "../credentials/route-policy.js";
import type { Logger } from "../logger.js";
import type { ManagerTraceRecord } from "../manager/index.js";
import { createRotatingFileSink, type RotatingFileSink } from "../util/rotating-file-sink.js";
import { createTraceSampler, DEFAULT_TRACE_FILE_MAX_BYTES } from "../util/trace-sampler.js";

/** Per-file cap for opt-in raw runtime stdout trace (independent of FSM trace). */
const RUNTIME_RAW_TRACE_MAX_BYTES = 8 * 1024 * 1024;
export const RUNTIME_RAW_TRACE_AGENT_IDS_ENV = "ALOOK_RUNTIME_RAW_TRACE_AGENT_IDS";

export function parseRuntimeRawTraceAgentIds(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((agentId) => agentId.trim())
      .filter((agentId) => agentId.length > 0 && agentId !== "*"),
  );
}

export function createRuntimeRawLineTap(args: {
  traceDir?: string;
  enabledAgentIds: ReadonlySet<string>;
  logger: Pick<Logger, "warn">;
  maxBytes?: number;
}): ((agentId: string, line: string) => void) | undefined {
  if (!args.traceDir || args.enabledAgentIds.size === 0) return undefined;
  const traceDir = args.traceDir;
  const maxBytes = args.maxBytes ?? RUNTIME_RAW_TRACE_MAX_BYTES;
  const sinks = new Map<string, ReturnType<typeof createRotatingFileSink>>();
  const warned = new Set<string>();
  const warnOnce = (agentId: string, path: string, operation: string, error: unknown): void => {
    if (warned.has(agentId)) return;
    warned.add(agentId);
    args.logger.warn("runtime raw trace sink failed", {
      agentId,
      path,
      operation,
      error: error instanceof Error ? error.message : String(error),
    });
  };

  return (agentId, line) => {
    if (!args.enabledAgentIds.has(agentId)) return;
    const encodedAgentId = encodeURIComponent(agentId).replace(/\./g, "%2E");
    const path = `${traceDir}/runtime-raw-events-${encodedAgentId}.jsonl`;
    const serializedBytes = Buffer.byteLength(line, "utf8") + 1;
    if (serializedBytes > maxBytes) {
      warnOnce(
        agentId,
        path,
        "oversize",
        new Error(`raw line is ${serializedBytes} bytes; max is ${maxBytes}`),
      );
      return;
    }
    let sink = sinks.get(agentId);
    if (!sink) {
      try {
        mkdirSync(traceDir, { recursive: true });
      } catch (error) {
        warnOnce(agentId, path, "mkdir", error);
      }
      sink = createRotatingFileSink(path, maxBytes, {
        mode: 0o600,
        hardMaxBytes: true,
        onError: ({ operation, error }) => warnOnce(agentId, path, operation, error),
      });
      sinks.set(agentId, sink);
    }
    sink.write(line);
  };
}

export function deriveAuditLogSubcommand(pathname: string, method?: string): string | null {
  return resolveProxyAuditOperation(pathname, method);
}

const OPTIONAL_NULL_TRACE_KEYS = ["turnId", "backendTurnId", "nativeDeadlineAt", "lastNativeActivityKind", "launchIdSnapshot"] as const;
const OPTIONAL_ZERO_TRACE_KEYS = ["recoveryExtensionsUsed", "outstandingToolUses", "anonymousOutstandingToolUses", "toolLifecycleMismatchCount"] as const;
const SESSION_METRIC_TRACE_KEYS = [
  "physicalOpenCount", "turnCount", "commandAdmissionCount", "commandAdmissionLatencyTotalMs",
  "queueDwellCount", "queueDwellTotalMs", "sseReconnectCount", "outstandingToolUses",
  "anonymousOutstandingToolUses", "toolLifecycleMismatchCount", "resumeOutcome", "terminalOwnerKind",
] as const;

export function serializeFsmTraceRecord(rec: ManagerTraceRecord): string {
  if (rec.recordKind !== "fsm") return JSON.stringify(rec);
  const compact: Record<string, unknown> = { ...rec };
  for (const key of OPTIONAL_NULL_TRACE_KEYS) if (compact[key] === null) delete compact[key];
  for (const key of OPTIONAL_ZERO_TRACE_KEYS) if (compact[key] === 0) delete compact[key];
  if (rec.event === "tick" && rec.effects.length === 0) {
    for (const key of SESSION_METRIC_TRACE_KEYS) delete compact[key];
  }
  return JSON.stringify(compact);
}

export interface DiagnosticFsmTrace {
  source: RotatingFileSink | null;
  onFsmTransition?: (rec: ManagerTraceRecord) => void;
}

export function createDiagnosticFsmTrace(fsmTraceDir?: string): DiagnosticFsmTrace {
  const overridePath = process.env.ALOOK_FSM_TRACE;
  if (overridePath) {
    return {
      source: null,
      onFsmTransition: (rec: ManagerTraceRecord) => {
        try {
          appendFileSync(overridePath, JSON.stringify(rec) + "\n");
        } catch {
          /* never let tracing break the daemon */
        }
      },
    };
  }
  if (!fsmTraceDir) return { source: null };
  try {
    mkdirSync(fsmTraceDir, { recursive: true });
  } catch {
    /* best-effort: if the dir can't be made, sink writes just no-op */
  }
  const source = createRotatingFileSink(
    `${fsmTraceDir}/fsm-trace.jsonl`,
    DEFAULT_TRACE_FILE_MAX_BYTES,
  );
  const sampler = createTraceSampler((rec) => source.write(serializeFsmTraceRecord(rec as ManagerTraceRecord)));
  return {
    source,
    onFsmTransition: (rec: ManagerTraceRecord) => sampler.offer(rec),
  };
}
