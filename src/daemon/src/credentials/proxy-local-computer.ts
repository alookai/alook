import type * as http from "node:http";
import type { ComputerBatchResult, ComputerDriver, ComputerErrorCode } from "@alook/computer-driver";
import { createDaemonComputerDriver } from "../cli/computer-driver-factory.js";
import type { InternalRegistration } from "./credential-broker.js";
import { readBoundedRawBody, writeJson } from "./proxy-body-helpers.js";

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

export async function handleLocalComputerRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  reg: InternalRegistration,
  controller: ComputerProxyController,
): Promise<void> {
  const fail = (status: number, code: ComputerErrorCode, error: string, extra?: Record<string, unknown>) =>
    writeJson(res, status, { error, code, ...extra });

  if (reg.clone?.remoteLocalOnly) {
    req.resume();
    return fail(403, "permission_denied", "Remote local clones cannot access host desktop automation.");
  }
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

  const { COMPUTER_BATCH_MAX_STEPS, isComputerMutationOp, isKnownComputerOp } = await loadDriverModule();

  const validateStep = (entry: unknown, label: string): { ok: true; step: ComputerStepPayload } | { ok: false } => {
    if (!isPlainObject(entry)) {
      fail(400, "invalid_argument", `${label} must be a JSON object with a non-empty string \`op\`.`);
      return { ok: false };
    }
    const op = typeof entry.op === "string" ? entry.op.trim() : "";
    if (!op) {
      fail(400, "invalid_argument", `${label} requires a non-empty string \`op\`.`);
      return { ok: false };
    }
    if (!isKnownComputerOp(op)) {
      fail(400, "unsupported_operation", `Unknown computer operation "${op}".`);
      return { ok: false };
    }
    return { ok: true, step: entry.params !== undefined ? { op, params: entry.params } : { op } };
  };

  const isBatchArray = Array.isArray(parsed);
  const isBatchWrapper = !isBatchArray && isPlainObject(parsed) && "steps" in parsed;
  const actorKey = reg.clone ? `clone:${reg.clone.parentAgentId}:${reg.clone.cloneHandle}` : (reg.agentId || "default");

  try {
    if (isBatchArray || isBatchWrapper) {
      const rawSteps = isBatchArray ? parsed : (parsed as { steps: unknown }).steps;
      if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > COMPUTER_BATCH_MAX_STEPS) {
        return fail(
          400,
          "invalid_argument",
          `Computer batch must contain between 1 and ${COMPUTER_BATCH_MAX_STEPS} steps.`,
        );
      }
      const steps: ComputerStepPayload[] = [];
      for (let i = 0; i < rawSteps.length; i += 1) {
        const checked = validateStep(rawSteps[i], `Batch step ${i}`);
        if (!checked.ok) return;
        steps.push(checked.step);
      }
      const deniedMutation = !reg.capabilities.has("send") ? steps.find((s) => isComputerMutationOp(s.op)) : undefined;
      if (deniedMutation) {
        return fail(403, "permission_denied", `Voucher lacks write capability required for computer operation "${deniedMutation.op}".`);
      }
      const batch = await controller.executeBatch(actorKey, steps);
      if (res.destroyed || res.writableEnded) return;
      if (batch.ok) return writeJson(res, 200, { success: batch });
      const code = STATUS_BY_CODE.has(batch.error.code) ? batch.error.code : "accessibility_error";
      return fail(STATUS_BY_CODE.get(code) ?? 500, code as ComputerErrorCode, batch.error.message, {
        ...(batch.error.hint ? { hint: batch.error.hint } : {}),
        details: {
          stoppedAt: batch.stoppedAt,
          completed: batch.completed,
          total: batch.total,
          steps: batch.steps,
        },
      });
    }

    const checked = validateStep(parsed, "Computer command");
    if (!checked.ok) return;
    if (isComputerMutationOp(checked.step.op) && !reg.capabilities.has("send")) {
      return fail(403, "permission_denied", `Voucher lacks write capability required for computer operation "${checked.step.op}".`);
    }
    const result = await controller.execute(actorKey, checked.step);
    if (!res.destroyed && !res.writableEnded) writeJson(res, 200, { success: result });
  } catch (error) {
    if (res.destroyed || res.writableEnded) return;
    const err = error as { message?: unknown; code?: unknown; hint?: unknown; details?: unknown };
    const code = (typeof err?.code === "string" && STATUS_BY_CODE.has(err.code) ? err.code : "accessibility_error") as ComputerErrorCode;
    const message = typeof err?.message === "string" && err.message.trim() ? err.message : "Computer command failed.";
    const extra: Record<string, unknown> = {};
    if (typeof err?.hint === "string" && err.hint.trim()) extra.hint = err.hint;
    if (err?.details && typeof err.details === "object" && !Array.isArray(err.details)) extra.details = err.details;
    fail(STATUS_BY_CODE.get(code) ?? 500, code, message, extra);
  }
}
