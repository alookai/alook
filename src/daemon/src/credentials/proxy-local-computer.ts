import type * as http from "node:http";
import type { URL } from "node:url";
import type { ComputerBatchResult, ComputerDriver, ComputerErrorCode } from "@alook/computer-driver";
import { openAndSealTunnel, type MachineE2eeKeyPair } from "../clones/e2ee.js";
import {
  E2EE_KEY_MISMATCH_ACTIONABLE_ERROR,
  E2EE_KEY_PIN_MISMATCH_CODE,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_PIN_STORE_CORRUPT_ERROR,
  E2eeTrustStoreError,
  tunnelErrFrame,
  type PeerKeyPinStore,
  type TunnelReplayGuard,
} from "../clones/e2ee-trust.js";
import { createDaemonComputerDriver } from "../cli/computer-driver-factory.js";
import { PiiError } from "../pii/evaluator.js";
import { checkTextsForPii, writePiiError, type PiiProxy } from "../pii/proxy.js";
import { WORK_THREADS_PII_ID } from "../pii/store.js";
import {
  isValidLocalMachineId,
  type MachineTunnelReqFrame,
  type MachineTunnelResFrame,
} from "../server/contract.js";
import {
  collectComputerInputPiiTexts,
  collectComputerOutputPiiTexts,
  executeHostComputerOp,
  inlineRemoteScreenshots,
  isHostComputerMutationOp,
  isHostComputerOp,
  materializeRemoteScreenshots,
} from "./computer-host-ops.js";
import type { InternalRegistration } from "./credential-broker.js";
import { readBoundedRawBody, writeJson } from "./proxy-body-helpers.js";
import type { RemoteTunnelClient } from "./proxy-remote-tunnel.js";

const LOCAL_COMPUTER_BODY_MAX_BYTES = 1024 * 1024;
const MAX_ACTORS = 8;

const STATUS_GROUPS: ReadonlyArray<readonly [number, readonly ComputerErrorCode[]]> = [
  [400, ["invalid_argument", "unsupported_operation"]],
  [403, ["permission_denied", "app_blocked", "security_prompt_blocked", "system_shortcut_blocked"]],
  [404, ["app_not_found", "window_not_found", "element_not_found"]],
  [408, ["action_timeout", "wait_timeout"]],
  [409, [
    "window_stale", "window_not_focused", "background_unavailable",
    "element_not_clickable", "element_not_enabled", "action_not_supported", "value_not_settable",
  ]],
  [501, ["unsupported_platform", "unsupported_capability"]],
  [503, ["helper_unavailable"]],
  [500, ["verification_failed", "screenshot_failed", "accessibility_error"]],
];

const STATUS_BY_CODE = new Map<string, number>(
  STATUS_GROUPS.flatMap(([status, codes]) => codes.map((code) => [code, status] as const)),
);

let driverModulePromise: Promise<typeof import("@alook/computer-driver")> | undefined;
const loadDriverModule = () => (driverModulePromise ??= import("@alook/computer-driver"));

export type ComputerDriverFactory = () => ComputerDriver | Promise<ComputerDriver>;
export interface ComputerStepPayload { op: string; params?: unknown }

export interface ComputerProxyController {
  execute(actorKey: string, command: ComputerStepPayload): Promise<unknown>;
  executeBatch(actorKey: string, commands: readonly ComputerStepPayload[]): Promise<ComputerBatchResult>;
  dispose(): Promise<void>;
  isInitialized(): boolean;
}

export function createLazyComputerDriverController(
  factory: ComputerDriverFactory = () => createDaemonComputerDriver(),
  maxActors = MAX_ACTORS,
): ComputerProxyController {
  const actors = new Map<string, Promise<ComputerDriver>>();
  let disposed = false;

  const disposePending = async (pending: Promise<ComputerDriver>): Promise<void> => {
    const driver = await pending.catch(() => null);
    if (driver) await driver.dispose().catch(() => undefined);
  };

  const getDriver = (actorKey: string): Promise<ComputerDriver> => {
    if (disposed) {
      return Promise.reject(Object.assign(new Error("Daemon computer driver proxy is shutting down."), { code: "helper_unavailable" }));
    }
    const existing = actors.get(actorKey);
    if (existing) {
      actors.delete(actorKey);
      actors.set(actorKey, existing);
      return existing;
    }
    const created = Promise.resolve()
      .then(() => factory())
      .then(async (driver) => {
        if (!disposed) return driver;
        await driver.dispose().catch(() => undefined);
        throw Object.assign(new Error("Daemon computer driver proxy is shutting down."), { code: "helper_unavailable" });
      })
      .catch((err) => {
        if (actors.get(actorKey) === created) actors.delete(actorKey);
        throw err;
      });
    actors.set(actorKey, created);
    while (actors.size > maxActors) {
      const oldest = actors.keys().next().value;
      if (oldest === undefined) break;
      const evicted = actors.get(oldest)!;
      actors.delete(oldest);
      void disposePending(evicted);
    }
    return created;
  };

  return {
    isInitialized: () => actors.size > 0,
    execute: async (actorKey, command) => (await getDriver(actorKey)).execute(command),
    executeBatch: async (actorKey, commands) => (await getDriver(actorKey)).executeBatch(commands),
    dispose: async () => {
      disposed = true;
      const entries = [...actors.values()];
      actors.clear();
      await Promise.allSettled(entries.map(disposePending));
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

interface ComputerHttpResult {
  status: number;
  body: Record<string, unknown>;
}

function errorToHttpResult(error: unknown): ComputerHttpResult {
  if (error instanceof PiiError) {
    return {
      status: 422,
      body: {
        error: error.message,
        code: error.code,
        ...(error.pluginId ? { pluginId: error.pluginId } : {}),
        ...(error.hint ? { hint: error.hint } : {}),
        ...(error.triggeredFilters?.length ? { triggeredFilters: error.triggeredFilters } : {}),
      },
    };
  }
  const err = error as { message?: unknown; code?: unknown; hint?: unknown; details?: unknown };
  const code = (typeof err?.code === "string" && STATUS_BY_CODE.has(err.code) ? err.code : "accessibility_error") as ComputerErrorCode;
  const message = typeof err?.message === "string" && err.message.trim() ? err.message : "Computer command failed.";
  const body: Record<string, unknown> = { error: message, code };
  if (typeof err?.hint === "string" && err.hint.trim()) body.hint = err.hint;
  if (err?.details && typeof err.details === "object" && !Array.isArray(err.details)) body.details = err.details;
  return { status: STATUS_BY_CODE.get(code) ?? 500, body };
}

type ValidatedComputerPayload =
  | { ok: true; isBatch: false; step: ComputerStepPayload; steps: readonly ComputerStepPayload[] }
  | { ok: true; isBatch: true; steps: readonly ComputerStepPayload[] }
  | { ok: false; result: ComputerHttpResult };

async function validateComputerPayload(
  parsed: unknown,
  allowMutations: boolean,
): Promise<ValidatedComputerPayload> {
  const fail = (status: number, code: ComputerErrorCode, error: string): ValidatedComputerPayload => ({
    ok: false,
    result: { status, body: { error, code } },
  });
  const { COMPUTER_BATCH_MAX_STEPS, isComputerMutationOp, isKnownComputerOp } = await loadDriverModule();
  const isKnownOp = (op: string) => isHostComputerOp(op) || isKnownComputerOp(op);
  const isMutationOp = (op: string) => isHostComputerMutationOp(op) || isComputerMutationOp(op);

  const validateStep = (entry: unknown, label: string): { ok: true; step: ComputerStepPayload } | { ok: false; result: ComputerHttpResult } => {
    if (!isPlainObject(entry)) {
      return { ok: false, result: { status: 400, body: { error: `${label} must be a JSON object with a non-empty string \`op\`.`, code: "invalid_argument" } } };
    }
    const op = typeof entry.op === "string" ? entry.op.trim() : "";
    if (!op) {
      return { ok: false, result: { status: 400, body: { error: `${label} requires a non-empty string \`op\`.`, code: "invalid_argument" } } };
    }
    if (!isKnownOp(op)) {
      return { ok: false, result: { status: 400, body: { error: `Unknown computer operation "${op}".`, code: "unsupported_operation" } } };
    }
    return { ok: true, step: entry.params !== undefined ? { op, params: entry.params } : { op } };
  };

  const isBatchArray = Array.isArray(parsed);
  const isBatchWrapper = !isBatchArray && isPlainObject(parsed) && "steps" in parsed;

  if (isBatchArray || isBatchWrapper) {
    const rawSteps = isBatchArray ? parsed : (parsed as { steps: unknown }).steps;
    if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > COMPUTER_BATCH_MAX_STEPS) {
      return fail(400, "invalid_argument", `Computer batch must contain between 1 and ${COMPUTER_BATCH_MAX_STEPS} steps.`);
    }
    const steps: ComputerStepPayload[] = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const checked = validateStep(rawSteps[i], `Batch step ${i}`);
      if (!checked.ok) return checked;
      steps.push(checked.step);
    }
    const deniedMutation = !allowMutations ? steps.find((s) => isMutationOp(s.op)) : undefined;
    if (deniedMutation) {
      return fail(403, "permission_denied", `Voucher lacks write capability required for computer operation "${deniedMutation.op}".`);
    }
    return { ok: true, isBatch: true, steps };
  }

  const checked = validateStep(parsed, "Computer command");
  if (!checked.ok) return checked;
  if (isMutationOp(checked.step.op) && !allowMutations) {
    return fail(403, "permission_denied", `Voucher lacks write capability required for computer operation "${checked.step.op}".`);
  }
  return { ok: true, isBatch: false, step: checked.step, steps: [checked.step] };
}

function batchFailureResult(batch: Extract<ComputerBatchResult, { ok: false }>): ComputerHttpResult {
  const code = STATUS_BY_CODE.has(batch.error.code) ? batch.error.code : "accessibility_error";
  return {
    status: STATUS_BY_CODE.get(code) ?? 500,
    body: {
      error: batch.error.message,
      code,
      ...(batch.error.hint ? { hint: batch.error.hint } : {}),
      details: {
        stoppedAt: batch.stoppedAt,
        completed: batch.completed,
        total: batch.total,
        steps: batch.steps,
      },
    },
  };
}

export async function executeComputerPayload(
  parsed: unknown,
  opts: { actorKey: string; allowMutations: boolean; controller: ComputerProxyController },
): Promise<ComputerHttpResult> {
  const validated = await validateComputerPayload(parsed, opts.allowMutations);
  if (!validated.ok) return validated.result;

  try {
    if (!validated.isBatch) {
      const step = validated.step;
      const result = isHostComputerOp(step.op)
        ? await executeHostComputerOp(step.op, step.params)
        : await opts.controller.execute(opts.actorKey, step);
      return { status: 200, body: { success: result } };
    }

    const { steps } = validated;
    const hasHostStep = steps.some((s) => isHostComputerOp(s.op));
    if (!hasHostStep) {
      const batch = await opts.controller.executeBatch(opts.actorKey, steps);
      return batch.ok ? { status: 200, body: { success: batch } } : batchFailureResult(batch);
    }

    const completedSteps: Array<Record<string, unknown>> = [];
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;
      try {
        const result = isHostComputerOp(step.op)
          ? await executeHostComputerOp(step.op, step.params)
          : await opts.controller.execute(opts.actorKey, step);
        completedSteps.push({ index: i, op: step.op, ok: true, result });
      } catch (err) {
        const mapped = errorToHttpResult(err);
        const stepError = {
          code: String(mapped.body.code ?? "accessibility_error"),
          message: String(mapped.body.error ?? "Computer command failed."),
          ...(typeof mapped.body.hint === "string" ? { hint: mapped.body.hint } : {}),
        };
        completedSteps.push({ index: i, op: step.op, ok: false, error: stepError });
        return {
          status: mapped.status,
          body: {
            error: stepError.message,
            code: stepError.code,
            ...(stepError.hint ? { hint: stepError.hint } : {}),
            details: {
              stoppedAt: i,
              completed: i,
              total: steps.length,
              steps: completedSteps,
            },
          },
        };
      }
    }
    return {
      status: 200,
      body: {
        success: {
          ok: true,
          completed: steps.length,
          total: steps.length,
          steps: completedSteps,
        },
      },
    };
  } catch (error) {
    return errorToHttpResult(error);
  }
}

export async function handleLocalComputerRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reg: InternalRegistration,
  controller: ComputerProxyController,
  deps?: {
    requestUrl?: URL;
    selfMachineId?: string;
    remoteTunnel?: RemoteTunnelClient;
    piiProxy?: PiiProxy;
  },
): Promise<void> {
  const fail = (status: number, code: string, error: string, extra?: Record<string, unknown>) =>
    writeJson(res, status, { error, code, ...extra });

  const searchParams = deps?.requestUrl?.searchParams;
  if (searchParams) {
    for (const key of searchParams.keys()) {
      if (key !== "machine") {
        req.resume();
        return fail(405, "method_not_allowed", "method not allowed");
      }
    }
  }
  const rawMachine = searchParams?.get("machine")?.trim();
  if (rawMachine !== undefined && rawMachine !== "self" && !isValidLocalMachineId(rawMachine)) {
    req.resume();
    return fail(400, "invalid_machine", '--machine must be "self" or a valid machine ID (cm_<id>)');
  }
  const remoteMachineId =
    rawMachine && rawMachine !== "self" && rawMachine !== deps?.selfMachineId ? rawMachine : null;

  const raw = await readBoundedRawBody(req, LOCAL_COMPUTER_BODY_MAX_BYTES);
  if (res.destroyed || res.writableEnded) return;
  if (!raw.ok) {
    if (raw.reason === "too_large") fail(413, "invalid_argument", "Computer command payload exceeds size limit.");
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.body.toString("utf8"));
  } catch {
    return fail(400, "invalid_argument", "Computer command body must be valid JSON.");
  }

  const allowMutations = reg.capabilities.has("send") || Boolean(reg.clone);
  if (remoteMachineId) {
    const validated = await validateComputerPayload(parsed, allowMutations);
    if (!validated.ok) return writeJson(res, validated.result.status, validated.result.body);
    if (deps?.piiProxy) {
      const piiTexts = collectComputerInputPiiTexts(validated.steps);
      if (piiTexts.length > 0) {
        try {
          await checkTextsForPii(deps.piiProxy, reg.workThread ? WORK_THREADS_PII_ID : reg.agentId, piiTexts);
        } catch (err) {
          writePiiError(res, err);
          return;
        }
      }
    }
    if (!deps?.remoteTunnel) {
      return fail(503, "tunnel_unavailable", "remote machine E2EE tunnel unavailable");
    }
    const out = await deps.remoteTunnel.sendTunnelRpc(remoteMachineId, reg, {
      kind: "computer",
      payload: validated.isBatch ? validated.steps : validated.step,
    });
    if (res.destroyed || res.writableEnded) return;
    if (out.status === 200) materializeRemoteScreenshots(out.body);
    writeJson(res, out.status, out.body as Record<string, unknown>);
    return;
  }

  const actorKey = reg.clone
    ? `clone:${reg.clone.parentAgentId}:${reg.clone.cloneHandle}`
    : reg.workThread
      ? `work:${reg.workThread.channelId}`
      : (reg.agentId || "default");
  const result = await executeComputerPayload(parsed, { actorKey, allowMutations, controller });
  if (!res.destroyed && !res.writableEnded) writeJson(res, result.status, result.body);
}

export async function handleRemoteComputerTunnelReq(
  cmd: MachineTunnelReqFrame,
  deps: {
    selfMachineId?: string;
    e2eeKey?: MachineE2eeKeyPair;
    peerKeyPinStore?: PeerKeyPinStore;
    replayGuard?: TunnelReplayGuard;
    computerController: ComputerProxyController;
    piiProxy?: PiiProxy;
    hasLocalBot: (agentId: string) => boolean;
    logWarn?: (msg: string, fields?: Record<string, unknown>) => void;
  },
): Promise<MachineTunnelResFrame> {
  if (cmd.kind !== "rpc") {
    return tunnelErrFrame(cmd.requestId, 400, "INVALID_TUNNEL", "invalid tunnel rpc frame");
  }
  if (deps.hasLocalBot(cmd.agentId)) {
    return tunnelErrFrame(cmd.requestId, 400, "SELF_MACHINE_FORBIDDEN", "cannot tunnel to bot's own machine");
  }
  const { peerKeyPinStore, replayGuard } = deps;
  if (!peerKeyPinStore || !replayGuard) {
    return tunnelErrFrame(cmd.requestId, 503, "tunnel_unavailable", "remote E2EE trust store unavailable");
  }
  try {
    if (!peerKeyPinStore.check(cmd.agentId, cmd.sourceMachineId, cmd.sourcePubKey, true).ok) {
      deps.logWarn?.("rejected remote computer tunnel RPC due to E2EE key pin mismatch", {
        agentId: cmd.agentId,
        sourceMachineId: cmd.sourceMachineId,
      });
      return tunnelErrFrame(cmd.requestId, 403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
    }
  } catch (err) {
    deps.logWarn?.("rejected remote computer tunnel RPC due to unreadable E2EE pin store", {
      agentId: cmd.agentId,
      sourceMachineId: cmd.sourceMachineId,
      error: String(err),
    });
    return err instanceof E2eeTrustStoreError
      ? tunnelErrFrame(cmd.requestId, 503, err.code, err.message)
      : tunnelErrFrame(cmd.requestId, 503, E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);
  }

  return openAndSealTunnel<{ kind?: unknown; payload?: unknown }, { status: number; body: unknown }>({
    cmd,
    selfMachineId: deps.selfMachineId,
    e2eeKey: deps.e2eeKey,
    replayGuard,
    handle: async (inner) => {
      if (deps.hasLocalBot(cmd.agentId)) {
        return {
          status: 400,
          body: { error: "cannot tunnel to bot's own machine", code: "SELF_MACHINE_FORBIDDEN" },
        };
      }
      peerKeyPinStore.pin(cmd.agentId, cmd.sourceMachineId, cmd.sourcePubKey, true);
      if (!isPlainObject(inner) || inner.kind !== "computer" || inner.payload === undefined) {
        return {
          status: 400,
          body: {
            error: "unsupported remote tunnel payload",
            code: "unsupported_operation",
            hint: "Cross-machine clones were retired; use `alook computer exec --machine <cm_id>`.",
          },
        };
      }
      const out = await executeComputerPayload(inner.payload, {
        actorKey: `remote:${cmd.agentId}:${cmd.sourceMachineId}`,
        allowMutations: true,
        controller: deps.computerController,
      });
      if (out.status === 200 && deps.piiProxy) {
        const hasFilters = deps.piiProxy.hasEnabledFilters
          ? deps.piiProxy.hasEnabledFilters(WORK_THREADS_PII_ID)
          : true;
        if (hasFilters) {
          const texts = collectComputerOutputPiiTexts(out.body);
          if (texts.length > 0) {
            try {
              await checkTextsForPii(deps.piiProxy, WORK_THREADS_PII_ID, texts);
            } catch (err) {
              return errorToHttpResult(err);
            }
          }
        }
      }
      if (out.status === 200) {
        await inlineRemoteScreenshots(out.body);
      }
      return out;
    },
  });
}
